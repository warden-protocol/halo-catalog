// A tiny but valid Ollama models root: one GGUF "model" with a config layer.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A minimal GGUF v3 header (no tensors, one key: general.architecture), like a real model's start. */
function ggufHeader(arch) {
  const str = (s) => {
    const b = Buffer.from(s, "utf8");
    const len = Buffer.alloc(8);
    len.writeBigUInt64LE(BigInt(b.length));
    return Buffer.concat([len, b]);
  };
  const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  const u64 = (n) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(n));
    return b;
  };
  return Buffer.concat([Buffer.from("GGUF"), u32(3), u64(0), u64(1), str("general.architecture"), u32(8), str(arch)]);
}

export function makeOllamaFixture(root) {
  const blobs = join(root, "blobs");
  mkdirSync(blobs, { recursive: true });
  const put = (buf, mediaType) => {
    const hex = createHash("sha256").update(buf).digest("hex");
    writeFileSync(join(blobs, `sha256-${hex}`), buf);
    return { mediaType, digest: `sha256:${hex}`, size: buf.length };
  };
  const weights = put(Buffer.concat([ggufHeader("tiny"), Buffer.alloc(64 * 1024, 7)]), "application/vnd.ollama.image.model");
  const config = put(Buffer.from(JSON.stringify({ model_format: "gguf", model_family: "tiny" })), "application/vnd.docker.container.image.v1+json");
  const manifest = { schemaVersion: 2, mediaType: "application/vnd.docker.distribution.manifest.v2+json", config, layers: [weights] };
  const dir = join(root, "manifests", "registry.ollama.ai", "library", "tiny");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "latest"), JSON.stringify(manifest));
  return { name: "tiny:latest", size: weights.size + config.size };
}
