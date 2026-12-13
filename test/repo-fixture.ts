import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** A valid safetensors file: 8-byte LE header length, JSON header, then the tensor bytes. */
export function safetensorsBytes(opts: { tensors?: Array<[string, number]>; fill?: number; metadata?: Record<string, string> } = {}): Buffer {
  const tensors = opts.tensors ?? [["w", 256]];
  const header: Record<string, unknown> = opts.metadata ? { __metadata__: opts.metadata } : {};
  let offset = 0;
  for (const [name, bytes] of tensors) {
    header[name] = { dtype: "U8", shape: [bytes], data_offsets: [offset, offset + bytes] };
    offset += bytes;
  }
  let json = Buffer.from(JSON.stringify(header), "utf8");
  // Real writers pad the header with spaces to an 8-byte boundary.
  const pad = (8 - (json.length % 8)) % 8;
  json = Buffer.concat([json, Buffer.alloc(pad, 0x20)]);
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(json.length));
  return Buffer.concat([len, json, Buffer.alloc(offset, opts.fill ?? 1)]);
}

export const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** The files of a tiny safetensors model repo. */
export function tinyRepoFiles(fill = 1): Record<string, Buffer> {
  return {
    "config.json": Buffer.from(JSON.stringify({ model_type: "llama", hidden_size: 8 })),
    "generation_config.json": Buffer.from(JSON.stringify({ max_new_tokens: 16 })),
    "tokenizer.json": Buffer.from(JSON.stringify({ version: "1.0", model: { type: "BPE" } })),
    "tokenizer_config.json": Buffer.from(JSON.stringify({ chat_template: "{{ messages }}" })),
    "chat_template.jinja": Buffer.from("{% for m in messages %}{{ m.content }}{% endfor %}"),
    "model.safetensors": safetensorsBytes({ tensors: [["a", 2048], ["b", 1024]], fill }),
    "LICENSE": Buffer.from("Apache License 2.0\n"),
  };
}

export async function writeTree(root: string, files: Record<string, Buffer>): Promise<void> {
  for (const [p, b] of Object.entries(files)) {
    await mkdir(dirname(join(root, p)), { recursive: true });
    await writeFile(join(root, p), b);
  }
}
