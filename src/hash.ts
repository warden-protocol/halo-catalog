import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import canonicalizeModule from "canonicalize";

// The package is CJS with `export default`; under NodeNext its type is the module namespace.
const canonicalize = canonicalizeModule as unknown as (value: unknown) => string | undefined;

/** Streaming SHA-256 of a file, lowercase hex without prefix. */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 })) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

/** SHA-256 over the RFC 8785 (JCS) canonical JSON form, as a 0x-prefixed bytes32. */
export function canonicalHash(value: unknown): `0x${string}` {
  const json = canonicalize(value);
  if (json === undefined) throw new Error("value cannot be canonicalized");
  return `0x${createHash("sha256").update(json, "utf8").digest("hex")}`;
}

export const SHA256_HEX = /^[0-9a-f]{64}$/;
