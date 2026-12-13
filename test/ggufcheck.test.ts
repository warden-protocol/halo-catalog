import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseGgufBuffer } from "../src/gguf.js";
import { bufferPrefix, checkGgufWeights, GGUF_CHECK_STEPS, ggufMetadataFromPrefix, ggufSetProblem, httpPrefix, UnusableGgufError } from "../src/ggufcheck.js";
import { downloadHfModel, listHfGguf, parseHfRef, type FetchImpl } from "../src/hf.js";
import { downloadOption, lookupDirectLink, lookupHuggingFace } from "../src/sources/index.js";
import { ggufBytes } from "./gguf-fixture.js";

const REPO = "lab/Qwen4-35B-A3B-GGUF";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/**
 * A fake huggingface.co (no network): revision, tree, and resolve with real Range support
 * (206 + Content-Range), or ignoring Range like some servers. Records every resolve request
 * and how many bytes it sent, so tests can check that nothing big was downloaded.
 */
function fakeHub(files: Record<string, Buffer>, opts: { ignoreRange?: boolean; failResolve?: boolean } = {}) {
  const resolves: Array<{ path: string; range: string | null; sent: number }> = [];
  const tree = Object.entries(files).map(([path, buf]) => ({ type: "file", path, oid: "z", size: 134, lfs: { oid: sha(buf), size: buf.length } }));
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const fetchImpl: FetchImpl = async (input, init) => {
    const url = String(input);
    if (url === `https://huggingface.co/api/models/${REPO}/revision/main`) return json({ id: REPO, sha: COMMIT });
    if (url === `https://huggingface.co/api/models/${REPO}/tree/${COMMIT}?recursive=true`) return json(tree);
    const prefix = `https://huggingface.co/${REPO}/resolve/${COMMIT}/`;
    if (url.startsWith(prefix)) {
      const path = decodeURIComponent(url.slice(prefix.length));
      const buf = files[path];
      const range = new Headers(init?.headers).get("range");
      if (!buf) return new Response("no", { status: 404 });
      if (opts.failResolve) return new Response("busy", { status: 503 });
      const m = range && !opts.ignoreRange ? /^bytes=(\d+)-(\d*)$/.exec(range) : null;
      if (m) {
        const from = Number(m[1]);
        const to = m[2] ? Math.min(buf.length - 1, Number(m[2])) : buf.length - 1;
        if (from >= buf.length) return new Response(null, { status: 416 });
        const part = buf.subarray(from, to + 1);
        resolves.push({ path, range, sent: part.length });
        return new Response(new Uint8Array(part), { status: 206, headers: { "content-range": `bytes ${from}-${to}/${buf.length}` } });
      }
      resolves.push({ path, range, sent: buf.length });
      return new Response(new Uint8Array(buf), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, resolves };
}

const info = (b: Buffer) => parseGgufBuffer(b, b.length, { metadataOnly: true });

test("gguf check: what makes a set of weights unusable, in plain words", async () => {
  const one = await info(ggufBytes());
  const part1of2 = await info(ggufBytes({ split: { no: 0, count: 2 } }));
  const part2of2 = await info(ggufBytes({ split: { no: 1, count: 2 } }));
  assert.equal(ggufSetProblem([{ name: "a.gguf", info: one }]), null);
  assert.equal(ggufSetProblem([{ name: "a-00001-of-00002.gguf", info: part1of2 }, { name: "a-00002-of-00002.gguf", info: part2of2 }]), null);
  assert.match(ggufSetProblem([{ name: "a-00001-of-00002.gguf", info: part1of2 }])!, /a-00001-of-00002\.gguf is part 1 of 2 of a model split into 2 files, and the other part isn't available/);
  // The real case: a single file whose name says nothing, but whose header says part 2 of 2.
  assert.match(ggufSetProblem([{ name: "ngram/Qwen4-ngram-Q8_0.gguf", info: part2of2 }])!, /is part 2 of 2/);
  assert.match(ggufSetProblem([{ name: "x-00001-of-00003.gguf", info: await info(ggufBytes({ split: { no: 0, count: 3 } })) }])!, /other 2 parts aren't available/);
  assert.match(ggufSetProblem([{ name: "a2", info: part2of2 }, { name: "a1", info: part1of2 }])!, /don't belong together: a2 says it is part 2 of 2, but this download has it as part 1 of 2/);
  assert.match(ggufSetProblem([{ name: "a", info: one }, { name: "b", info: part2of2 }])!, /a doesn't say it's part of a split model/);
  assert.match(ggufSetProblem([{ name: "lora.gguf", info: await info(ggufBytes({ kind: "adapter" })) }])!, /LoRA adapter, not a model/);
  assert.match(ggufSetProblem([{ name: "mmproj-f16.gguf", info: await info(ggufBytes({ kind: "mmproj", arch: "clip" })) }])!, /vision projector \(mmproj\), not a model/);
  // Unreadable headers aren't judged.
  assert.equal(ggufSetProblem([{ name: "a", info: null }]), null);
  assert.equal(ggufSetProblem([{ name: "a", info: null }, { name: "b", info: part2of2 }]), null);
});

test("gguf check: the prefix grows only until the metadata is complete (split keys after a big vocabulary)", async () => {
  // About 1.6 MB of vocabulary before the split keys, like a large-vocabulary first part.
  const big = ggufBytes({ vocab: 100_000, split: { no: 0, count: 2 }, tensors: Array.from({ length: 2000 }, () => [4096, 4096]), dataBytes: 8 * 1024 * 1024 });
  const asked: number[] = [];
  const meta = await ggufMetadataFromPrefix(big.length, async (n) => (asked.push(n), big.subarray(0, n)));
  assert.equal(meta.splitNo, 0);
  assert.equal(meta.splitCount, 2);
  assert.deepEqual(asked, [GGUF_CHECK_STEPS[0], GGUF_CHECK_STEPS[1]], "512 KB wasn't enough, 4 MB was; the tensor index and data were never needed");

  // A small header answers from the first step.
  const small = ggufBytes({ split: { no: 1, count: 2 }, dataBytes: 4 * 1024 * 1024 });
  const asked2: number[] = [];
  await ggufMetadataFromPrefix(small.length, async (n) => (asked2.push(n), small.subarray(0, n)));
  assert.deepEqual(asked2, [GGUF_CHECK_STEPS[0]]);

  // A header bigger than the last step: the check steps aside (the caller downloads and checks after).
  await assert.rejects(ggufMetadataFromPrefix(big.length, bufferPrefix(big), [64 * 1024]), /truncated/);
  const r = await checkGgufWeights([{ name: "big.gguf", size: big.length, prefix: bufferPrefix(big) }], { steps: [64 * 1024] });
  assert.deepEqual(r.checked, []);
  assert.equal(r.skipped[0]!.name, "big.gguf");
});

test("gguf check: HTTP range reads ask only for new bytes, cope with servers that ignore Range, and fail soft", async () => {
  const big = ggufBytes({ vocab: 100_000, split: { no: 0, count: 2 }, dataBytes: 6 * 1024 * 1024 });
  const hub = fakeHub({ "x.gguf": big });
  const url = `https://huggingface.co/${REPO}/resolve/${COMMIT}/x.gguf`;
  const meta = await ggufMetadataFromPrefix(big.length, httpPrefix(url, { fetchImpl: hub.fetchImpl }));
  assert.equal(meta.splitCount, 2);
  assert.deepEqual(hub.resolves.map((r) => r.range), [`bytes=0-${512 * 1024 - 1}`, `bytes=${512 * 1024}-${4 * 1024 * 1024 - 1}`], "the second request continues where the first stopped");
  assert.ok(hub.resolves.reduce((n, r) => n + r.sent, 0) <= 4 * 1024 * 1024);

  // A server that ignores Range sends everything; only what's needed is read.
  const lazy = fakeHub({ "x.gguf": big }, { ignoreRange: true });
  assert.equal((await ggufMetadataFromPrefix(big.length, httpPrefix(url, { fetchImpl: lazy.fetchImpl }))).splitCount, 2);

  // A server error, or no answer: not judged, the download goes ahead.
  const down = fakeHub({ "x.gguf": big }, { failResolve: true });
  const r = await checkGgufWeights([{ name: "x.gguf", size: big.length, prefix: httpPrefix(url, { fetchImpl: down.fetchImpl }) }]);
  assert.deepEqual(r.checked, []);
  assert.match(r.skipped[0]!.reason, /503/);
  const hanging: FetchImpl = (_u, init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timeout"))));
  // (A real request keeps the process alive while it waits; this stand-in holds nothing open, and
  // on Node 22 a timeout signal alone doesn't either.)
  const alive = setInterval(() => {}, 20);
  const r2 = await checkGgufWeights([{ name: "x.gguf", size: big.length, prefix: httpPrefix(url, { fetchImpl: hanging, timeoutMs: 50 }) }]).finally(() => clearInterval(alive));
  assert.match(r2.skipped[0]!.reason, /timeout/);

  // Not a GGUF at all: refused.
  await assert.rejects(checkGgufWeights([{ name: "fake.gguf", size: 100, prefix: bufferPrefix(Buffer.from("<html>no</html>")) }]), (e: Error) => e instanceof UnusableGgufError && /fake\.gguf isn't a usable GGUF file/.test(e.message));
});

test("gguf check: Get a model lists a split set with missing parts as unavailable and refuses lone parts before downloading", async () => {
  // Like the real repo: quantizations listed only as part 1 of 2, and a single file whose header says part 2 of 2.
  const files = {
    "Qwen4-35B-A3B-IQ2_S-00001-of-00002.gguf": ggufBytes({ split: { no: 0, count: 2 }, dataBytes: 3 * 1024 * 1024 }),
    "ngram/Qwen4-35B-A3B-ngram-Q8_0.gguf": ggufBytes({ split: { no: 1, count: 2 }, dataBytes: 3 * 1024 * 1024 }),
    "Qwen4-35B-A3B-Q4_K_M.gguf": ggufBytes({ fileType: 15, dataBytes: 64 * 1024 }),
    "mmproj-Qwen4-35B-A3B-BF16.gguf": ggufBytes({ kind: "mmproj", arch: "clip", dataBytes: 64 * 1024 }),
  };
  const hub = fakeHub(files);
  const listing = await lookupHuggingFace(REPO, { fetchImpl: hub.fetchImpl });
  const byId = new Map(listing.options.map((o) => [o.id, o]));
  const lone = byId.get("Qwen4-35B-A3B-IQ2_S-00001-of-00002.gguf")!;
  assert.equal(lone.kind, "gguf");
  assert.equal(lone.kind === "gguf" && lone.unavailable, "Only 1 of its 2 parts is in the repository, so it can't be used.");
  const dir = await mkdtemp(join(tmpdir(), "halo-ggufcheck-"));
  await assert.rejects(downloadOption(listing, lone, { kind: "folder", dir }), /Only 1 of its 2 parts/);
  assert.equal(hub.resolves.length, 0, "nothing requested for an unavailable set");

  // The single file whose header says it's part 2 of 2: refused after reading its first 512 KB.
  const ngram = byId.get("ngram/Qwen4-35B-A3B-ngram-Q8_0.gguf")!;
  assert.equal(ngram.kind === "gguf" && ngram.unavailable, undefined, "its name doesn't say it's split");
  await assert.rejects(downloadOption(listing, ngram, { kind: "folder", dir }, { fetchImpl: hub.fetchImpl }), /Qwen4-35B-A3B-ngram-Q8_0\.gguf is part 2 of 2 of a model split into 2 files.*Nothing was downloaded\./);
  assert.ok(hub.resolves.every((r) => r.range !== null) && hub.resolves.reduce((n, r) => n + r.sent, 0) <= 512 * 1024, `only a range read: ${JSON.stringify(hub.resolves)}`);
  assert.deepEqual((await readdir(dir)).filter((n) => !n.startsWith(".")), []);

  // A complete model still downloads (its header is read first, then the file, then the projector).
  const good = byId.get("Qwen4-35B-A3B-Q4_K_M.gguf")!;
  const r = await downloadOption(listing, good, { kind: "folder", dir }, { fetchImpl: hub.fetchImpl });
  assert.equal(r.files.length, 2);

  // The legacy Hugging Face path checks the same way.
  const legacy = await listHfGguf(parseHfRef(REPO), hub.fetchImpl);
  assert.equal(legacy.incompleteModels?.[0]?.reason, "Only 1 of its 2 parts is in the repository, so it can't be used.");
  const ngramModel = legacy.models.find((m) => m.id === "ngram/Qwen4-35B-A3B-ngram-Q8_0.gguf")!;
  await assert.rejects(downloadHfModel(legacy, ngramModel, { kind: "folder", dir }, { fetchImpl: hub.fetchImpl }), /part 2 of 2/);
});

test("gguf check: a direct link to a vision projector is refused as the model", async () => {
  const mmproj = ggufBytes({ kind: "mmproj", arch: "clip", dataBytes: 64 * 1024 });
  const fetchImpl: FetchImpl = async (input, init) => {
    const url = String(input);
    if (init?.method === "HEAD") return new Response(null, { status: 200, headers: { "content-length": String(mmproj.length) } });
    if (url === "https://files.example.org/vision.gguf") return new Response(new Uint8Array(mmproj), { status: 200 });
    return new Response("no", { status: 404 });
  };
  const listing = await lookupDirectLink("https://files.example.org/vision.gguf", { fetchImpl });
  const dir = await mkdtemp(join(tmpdir(), "halo-ggufcheck-link-"));
  await assert.rejects(downloadOption(listing, listing.options[0]!, { kind: "folder", dir }, { fetchImpl }), /vision\.gguf is a vision projector/);
});

test("listing screen: a lone split part named like a normal file is marked unavailable before anyone picks it", async () => {
  const { screenGgufOptions } = await import("../src/sources/index.js");
  const lonePart = ggufBytes({ split: { no: 1, count: 2 }, dataBytes: 64 * 1024 });
  const whole = ggufBytes({ dataBytes: 64 * 1024 });
  const bodies: Record<string, Buffer> = { "https://hub.test/a.gguf": lonePart, "https://hub.test/b.gguf": whole };
  const fetchImpl: FetchImpl = async (url, init) => {
    const body = bodies[String(url)]!;
    const m = /bytes=(\d+)-(\d+)/.exec(String((init?.headers as Record<string, string> | undefined)?.range ?? ""));
    const slice = m ? body.subarray(Number(m[1]), Number(m[2]) + 1) : body;
    return new Response(new Uint8Array(slice), { status: m ? 206 : 200 });
  };
  const option = (id: string, url: string, size: number): { unavailable?: string } & Record<string, unknown> => ({
    kind: "gguf" as const, id, label: id, quant: "Q8_0", split: false, installName: id,
    files: [{ path: `${id}.gguf`, size, sha256: "0".repeat(64), url, role: "weights" as const, mediaType: "application/vnd.ollama.image.model" }],
    size, targets: ["folder" as const],
  });
  const listing = {
    source: "huggingface" as const, repo: "org/repo", revision: "main", pinned: "a".repeat(40),
    options: [option("a", "https://hub.test/a.gguf", lonePart.length), option("b", "https://hub.test/b.gguf", whole.length)],
    refused: [], incomplete: [],
  };
  await screenGgufOptions(listing as never, { fetchImpl });
  assert.match(String(listing.options[0]!.unavailable), /part 2 of 2 of a model split into 2 files/);
  assert.doesNotMatch(String(listing.options[0]!.unavailable), /Nothing was downloaded/);
  assert.equal(listing.options[1]!.unavailable, undefined);
});
