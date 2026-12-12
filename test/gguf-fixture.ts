import { createHash, randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** Writes small but structurally valid GGUF v3 files for tests. */

type Value = string | number | bigint | boolean | { array: "string"; items: string[] } | { array: "u32"; items: number[] };

function str(s: string): Buffer {
  const b = Buffer.from(s, "utf8");
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(b.length));
  return Buffer.concat([len, b]);
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
}

function u64(n: number | bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
}

function kv(key: string, v: Value): Buffer {
  if (typeof v === "string") return Buffer.concat([str(key), u32(8), str(v)]);
  if (typeof v === "boolean") return Buffer.concat([str(key), u32(7), Buffer.from([v ? 1 : 0])]);
  if (typeof v === "bigint") return Buffer.concat([str(key), u32(10), u64(v)]);
  if (typeof v === "number") return Buffer.concat([str(key), u32(4), u32(v)]);
  if (v.array === "string") return Buffer.concat([str(key), u32(9), u32(8), u64(v.items.length), ...v.items.map(str)]);
  return Buffer.concat([str(key), u32(9), u32(4), u64(v.items.length), ...v.items.map(u32)]);
}

export interface GgufSpec {
  arch?: string;
  fileType?: number;
  chatTemplate?: string;
  kind?: string;
  split?: { no: number; count: number };
  /** Tensor shapes; the parameter count is the sum of their products. */
  tensors?: number[][];
  /** Extra random bytes after the header, standing in for tensor data. */
  dataBytes?: number;
  vocab?: number;
  extra?: Record<string, Value>;
}

export function ggufBytes(spec: GgufSpec = {}): Buffer {
  const arch = spec.arch ?? "llama";
  const kvs: Buffer[] = [kv("general.architecture", arch), kv("general.name", "Test Model")];
  if (spec.kind) kvs.push(kv("general.type", spec.kind));
  if (spec.fileType !== undefined) kvs.push(kv("general.file_type", spec.fileType));
  kvs.push(kv(`${arch}.block_count`, spec.kind === "mmproj" ? 0 : 2));
  // A vocabulary array like real models have, which the reader must skip without keeping.
  kvs.push(kv("tokenizer.ggml.tokens", { array: "string", items: Array.from({ length: spec.vocab ?? 300 }, (_, i) => `tok${i}`) }));
  kvs.push(kv("tokenizer.ggml.token_type", { array: "u32", items: Array.from({ length: spec.vocab ?? 300 }, () => 1) }));
  if (spec.chatTemplate) kvs.push(kv("tokenizer.chat_template", spec.chatTemplate));
  if (spec.split) {
    kvs.push(Buffer.concat([str("split.no"), u32(2), Buffer.from([spec.split.no, 0])]));
    kvs.push(Buffer.concat([str("split.count"), u32(2), Buffer.from([spec.split.count, 0])]));
  }
  for (const [k, v] of Object.entries(spec.extra ?? {})) kvs.push(kv(k, v));
  const tensors = spec.tensors ?? [[64, 32], [32]];
  const infos = tensors.map((dims, i) => Buffer.concat([str(`t.${i}`), u32(dims.length), ...dims.map(u64), u32(0), u64(0)]));
  return Buffer.concat([
    Buffer.from("GGUF"),
    u32(3),
    u64(tensors.length),
    u64(kvs.length),
    ...kvs,
    ...infos,
    randomBytes(spec.dataBytes ?? 4096),
  ]);
}

export async function writeGguf(path: string, spec: GgufSpec = {}): Promise<{ path: string; sha256: string; size: number; bytes: Buffer }> {
  const bytes = ggufBytes(spec);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
  return { path, sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length, bytes };
}

export const CHATML = "{% for message in messages %}{{'<|im_start|>' + message['role'] + '\\n' + message['content'] + '<|im_end|>' + '\\n'}}{% endfor %}";
