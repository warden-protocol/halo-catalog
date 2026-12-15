import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GgufTruncatedError, parseGgufBuffer, readGgufInfo } from "../src/gguf.js";
import { parseSafetensorsHeader, readSafetensorsHeader } from "../src/safety.js";
import { CHATML, ggufBytes } from "./gguf-fixture.js";

/**
 * Property tests for the two parsers that read untrusted bytes before any hash is known: the
 * GGUF header reader and the safetensors header check. Random, truncated, bit-flipped and
 * hostile-length inputs must either parse or throw an Error quickly; never hang, never throw
 * something else, never allocate in proportion to a declared (rather than actual) length.
 */

/** Small deterministic PRNG (mulberry32) so a failure can be replayed. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n >>> 0);
  return b;
}
function u64(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt.asUintN(64, n));
  return b;
}
function str(s: string): Buffer {
  return Buffer.concat([u64(BigInt(Buffer.byteLength(s))), Buffer.from(s)]);
}

async function expectCleanGguf(buf: Buffer, label: string, ms = 2000): Promise<void> {
  const started = Date.now();
  try {
    await parseGgufBuffer(buf);
  } catch (err) {
    assert.ok(err instanceof Error, `${label}: threw a non-Error`);
    assert.ok(!(err instanceof RangeError) || /GGUF/.test(err.message), `${label}: unguarded RangeError ${err.message}`);
  }
  assert.ok(Date.now() - started < ms, `${label}: took ${Date.now() - started} ms`);
}

const HEADER = (tensors: bigint, kvs: bigint) => Buffer.concat([Buffer.from("GGUF"), u32(3), u64(tensors), u64(kvs)]);

test("fuzz gguf: hostile lengths and counts throw quickly without big allocations", async () => {
  const before = process.memoryUsage().arrayBuffers;
  const cases: Array<[string, Buffer]> = [
    ["empty", Buffer.alloc(0)],
    ["magic only", Buffer.from("GGUF")],
    ["bad version", Buffer.concat([Buffer.from("GGUF"), u32(99), u64(0n), u64(0n)])],
    ["huge tensor count", HEADER(1n << 62n, 0n)],
    ["huge kv count", HEADER(0n, 1n << 62n)],
    ["huge key length", Buffer.concat([HEADER(0n, 1n), u64((1n << 63n) - 1n)])],
    ["key length just under the cap, nothing behind it", Buffer.concat([HEADER(0n, 1n), u64(60n * 1024n * 1024n)])],
    ["huge string value", Buffer.concat([HEADER(0n, 1n), str("general.name"), u32(8), u64(1n << 40n)])],
    ["unknown value type", Buffer.concat([HEADER(0n, 1n), str("x"), u32(77)])],
    ["huge fixed array", Buffer.concat([HEADER(0n, 1n), str("x"), u32(9), u32(4), u64(1n << 62n)])],
    ["fixed array that overflows n*size", Buffer.concat([HEADER(0n, 1n), str("x"), u32(9), u32(12), u64(BigInt(Number.MAX_SAFE_INTEGER))])],
    ["huge string array", Buffer.concat([HEADER(0n, 1n), str("x"), u32(9), u32(8), u64(1n << 62n)])],
    ["string array with a truncated element", Buffer.concat([HEADER(0n, 1n), str("x"), u32(9), u32(8), u64(3n), str("a"), u64(1n << 30n)])],
    ["unknown array type", Buffer.concat([HEADER(0n, 1n), str("x"), u32(9), u32(55), u64(1n)])],
    ["tensor with too many dims", Buffer.concat([HEADER(1n, 0n), str("t"), u32(1000)])],
    ["tensor dims past the end", Buffer.concat([HEADER(1n, 0n), str("t"), u32(4), u64(7n)])],
  ];
  // Arrays of arrays nested deeper than any real file.
  let nested = Buffer.concat([u32(9), u64(1n)]);
  for (let i = 0; i < 2000; i++) nested = Buffer.concat([u32(9), u64(1n), nested]);
  cases.push(["deeply nested arrays", Buffer.concat([HEADER(0n, 1n), str("x"), u32(9), nested])]);
  // Many empty strings: bounded by the bytes actually present.
  cases.push(["a long array of empty strings", Buffer.concat([HEADER(0n, 1n), str("x"), u32(9), u32(8), u64(200_000n), Buffer.alloc(200_000 * 8)])]);
  for (const [label, buf] of cases) await expectCleanGguf(buf, label);
  await assert.rejects(parseGgufBuffer(Buffer.concat([HEADER(0n, 1n), str("x"), u32(9), nested])), /nested too deeply/);
  // Declared sizes never turn into allocations: memory stays flat across all of the above.
  assert.ok(process.memoryUsage().arrayBuffers - before < 64 * 1024 * 1024, "allocated in proportion to a declared length");
});

test("fuzz gguf: every truncation of a valid file throws cleanly, and a prefix asks for more bytes", async () => {
  const full = ggufBytes({ arch: "qwen2", fileType: 15, chatTemplate: CHATML, vocab: 50, dataBytes: 64 });
  const info = await parseGgufBuffer(full);
  assert.equal(info.chatTemplate, CHATML);
  const headerEnd = full.length - 64;
  for (let n = 0; n < headerEnd; n += n < 64 ? 1 : 7) await expectCleanGguf(full.subarray(0, n), `truncated at ${n}`);
  // The same prefix, but the full file size is known: "truncated" means fetch more.
  await assert.rejects(parseGgufBuffer(full.subarray(0, 100), full.length), (e: unknown) => e instanceof GgufTruncatedError);
  assert.equal((await parseGgufBuffer(full.subarray(0, headerEnd), full.length)).chatTemplate, CHATML);
});

test("fuzz gguf: random bytes and bit flips of a valid header never hang or escape", async () => {
  const rand = rng(1234);
  const valid = ggufBytes({ arch: "llama", fileType: 7, chatTemplate: "{{ x }}", vocab: 20, dataBytes: 32 });
  for (let i = 0; i < 400; i++) {
    const len = Math.floor(rand() * 600);
    const buf = Buffer.alloc(len);
    for (let j = 0; j < len; j++) buf[j] = Math.floor(rand() * 256);
    if (len >= 4 && rand() < 0.5) buf.write("GGUF", 0, "latin1");
    if (len >= 8 && rand() < 0.5) buf.writeUInt32LE(3, 4);
    await expectCleanGguf(buf, `random #${i}`);
  }
  for (let i = 0; i < 400; i++) {
    const buf = Buffer.from(valid);
    const flips = 1 + Math.floor(rand() * 4);
    for (let k = 0; k < flips; k++) {
      const pos = 4 + Math.floor(rand() * (buf.length - 4));
      buf[pos] = rand() < 0.3 ? 0xff : buf[pos]! ^ (1 << Math.floor(rand() * 8));
    }
    await expectCleanGguf(buf, `flipped #${i}`);
  }
});

test("fuzz gguf: the file reader agrees with the buffer reader and rejects hostile files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "halo-fuzz-"));
  const good = ggufBytes({ arch: "gemma3", fileType: 15, chatTemplate: CHATML });
  await writeFile(join(dir, "good.gguf"), good);
  assert.deepEqual(await readGgufInfo(join(dir, "good.gguf")), await parseGgufBuffer(good));
  await writeFile(join(dir, "bad.gguf"), Buffer.concat([HEADER(0n, 1n), str("x"), u32(9), u32(8), u64(1n << 62n)]));
  await assert.rejects(readGgufInfo(join(dir, "bad.gguf")), Error);
  await writeFile(join(dir, "short.gguf"), "GG");
  await assert.rejects(readGgufInfo(join(dir, "short.gguf")), /not a GGUF/);
});

function st(header: string | Buffer, dataBytes = 0, declared?: bigint): Buffer {
  const h = Buffer.isBuffer(header) ? header : Buffer.from(header);
  return Buffer.concat([u64(declared ?? BigInt(h.length)), h, Buffer.alloc(dataBytes)]);
}

function expectCleanSafetensors(buf: Buffer, label: string): void {
  const started = Date.now();
  try {
    const h = parseSafetensorsHeader(buf, buf.length);
    assert.ok(8 + h.headerLength + h.dataLength <= buf.length, `${label}: accepted tensors past the end`);
  } catch (err) {
    assert.ok(err instanceof Error, `${label}: threw a non-Error`);
  }
  assert.ok(Date.now() - started < 1000, `${label}: slow`);
}

test("fuzz safetensors: hostile headers are refused, valid ones accepted", async () => {
  const ok = st(JSON.stringify({ w: { dtype: "F16", shape: [2, 2], data_offsets: [0, 8] }, __metadata__: { format: "pt" } }), 8);
  assert.equal(parseSafetensorsHeader(ok, ok.length).tensors, 1);
  // Some exporters write "__metadata__": null; the reference reader accepts it as no metadata.
  const nullMeta = st(JSON.stringify({ __metadata__: null, w: { dtype: "F32", shape: [1, 2], data_offsets: [0, 8] } }), 8);
  const nh = parseSafetensorsHeader(nullMeta, nullMeta.length);
  assert.equal(nh.tensors, 1);
  assert.equal(nh.metadata, null);
  const cases: Array<[string, Buffer]> = [
    ["empty", Buffer.alloc(0)],
    ["length only", u64(2n)],
    ["huge declared length", st("{}", 0, 1n << 62n)],
    ["declared longer than the file", st("{}", 0, 1000n)],
    ["not json", st("{nope")],
    ["array", st("[1,2]")],
    ["tensor past the end", st(JSON.stringify({ w: { dtype: "F16", shape: [1], data_offsets: [0, 1e12] } }))],
    ["negative offsets", st(JSON.stringify({ w: { dtype: "F16", shape: [1], data_offsets: [-1, 2] } }), 4)],
    ["reversed offsets", st(JSON.stringify({ w: { dtype: "F16", shape: [1], data_offsets: [4, 2] } }), 4)],
    ["unsafe integers", st(JSON.stringify({ w: { dtype: "F16", shape: [1e300], data_offsets: [0, 2] } }), 4)],
    ["metadata not strings", st(JSON.stringify({ __metadata__: { a: 1 } }))],
    ["metadata a string", st(JSON.stringify({ __metadata__: "pt" }))],
    ["proto key", st('{"__proto__": {"dtype":"F16","shape":[1],"data_offsets":[0,2]}}', 2)],
    ["deep json", st("[".repeat(5000) + "]".repeat(5000))],
  ];
  for (const [label, buf] of cases) expectCleanSafetensors(buf, label);
  assert.throws(() => parseSafetensorsHeader(cases[2]![1], cases[2]![1].length), /bad header length/);

  const rand = rng(99);
  for (let i = 0; i < 500; i++) {
    const buf = Buffer.from(ok);
    for (let k = 0; k < 1 + Math.floor(rand() * 3); k++) buf[Math.floor(rand() * buf.length)] = Math.floor(rand() * 256);
    expectCleanSafetensors(buf, `flipped #${i}`);
    expectCleanSafetensors(buf.subarray(0, Math.floor(rand() * buf.length)), `truncated #${i}`);
  }

  // On disk: a declared 64 GiB header in a tiny file is never allocated.
  const dir = await mkdtemp(join(tmpdir(), "halo-fuzz-st-"));
  await writeFile(join(dir, "big.safetensors"), st("{}", 0, 64n << 30n));
  await assert.rejects(readSafetensorsHeader(join(dir, "big.safetensors")), /bad header length|longer than the file|too short/);
  await writeFile(join(dir, "tiny.safetensors"), Buffer.from([1, 2, 3]));
  await assert.rejects(readSafetensorsHeader(join(dir, "tiny.safetensors")), Error);
});
