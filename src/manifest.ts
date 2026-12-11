import { getAddress, verifyTypedData, type Signer, type TypedDataDomain } from "ethers";
import { join } from "node:path";
import { canonicalHash, SHA256_HEX, sha256File } from "./hash.js";
import {
  blobFileName,
  checkLayerPolicy,
  digestHex,
  formatModelRef,
  parseModelName,
  parseOllamaManifest,
  readOllamaManifest,
  ALLOWED_MEDIA_TYPES,
  type ModelRef,
} from "./ollama.js";

/**
 * A ModelManifest is the trust root for a shared model. It lists every file by plain
 * SHA-256 (the same value Hugging Face exposes as lfs.sha256 and Ollama uses as the blob
 * name), and the publisher signs it with EIP-712.
 *
 *   filesId      = sha256(JCS(files as {sha256,size}, sorted)) — the content identity.
 *                  Two operators sharing identical bytes get the same filesId.
 *   manifestHash = sha256(JCS(body)) — everything else (name, license, transport) included.
 */

export const MANIFEST_VERSION = 1 as const;

export interface TorrentRef {
  infohash: string; // v1 SHA-1 infohash, 40 hex chars
  pieceLength: number;
}

export interface ManifestFile {
  path: string; // relative to the Ollama models root, always "blobs/sha256-<hex>"
  size: number;
  sha256: string; // lowercase hex, no prefix
  mediaType: string;
  torrent?: TorrentRef;
}

export interface Upstream {
  hub: "huggingface";
  repo: string;
  commit: string;
}

export interface ModelManifestBody {
  version: typeof MANIFEST_VERSION;
  kind: "ollama";
  name: string; // e.g. "llama3.2:3b"
  format: "gguf";
  license: string; // SPDX id or a well-known model licence id
  upstream?: Upstream;
  ollamaManifest: string; // the raw Ollama manifest JSON, byte for byte
  files: ManifestFile[];
  filesId: `0x${string}`;
  createdAt: number; // unix seconds
  publisher: string; // checksummed address
}

export interface SignedManifest {
  body: ModelManifestBody;
  manifestHash: `0x${string}`;
  signature: string;
}

export const EIP712_DOMAIN: TypedDataDomain = { name: "Halo Models", version: "1", chainId: 8453 };

export const EIP712_TYPES = {
  ModelManifest: [
    { name: "manifestHash", type: "bytes32" },
    { name: "filesId", type: "bytes32" },
    { name: "name", type: "string" },
    { name: "license", type: "string" },
  ],
};

/** Licences that clearly permit redistribution. Interfaces may hide anything else by default. */
export const REDISTRIBUTABLE_LICENSES = new Set([
  "Apache-2.0",
  "MIT",
  "BSD-3-Clause",
  "CC-BY-4.0",
  "llama3",
  "llama3.1",
  "llama3.2",
  "llama3.3",
  "llama4",
  "gemma",
  "qwen",
  "deepseek",
]);

export function computeFilesId(files: Pick<ManifestFile, "sha256" | "size">[]): `0x${string}` {
  const canonical = files
    .map((f) => ({ sha256: f.sha256, size: f.size }))
    .sort((a, b) => (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : a.size - b.size));
  return canonicalHash(canonical);
}

export function computeManifestHash(body: ModelManifestBody): `0x${string}` {
  return canonicalHash(body);
}

function typedValue(body: ModelManifestBody, manifestHash: string) {
  return { manifestHash, filesId: body.filesId, name: body.name, license: body.license };
}

export async function signManifest(body: ModelManifestBody, signer: Signer): Promise<SignedManifest> {
  const address = getAddress(await signer.getAddress());
  if (getAddress(body.publisher) !== address) throw new Error("publisher does not match signer");
  const manifestHash = computeManifestHash(body);
  const signature = await signer.signTypedData(EIP712_DOMAIN, EIP712_TYPES, typedValue(body, manifestHash));
  return { body, manifestHash, signature };
}

export interface BuildOptions {
  license: string;
  upstream?: Upstream;
  /** Trust Ollama's content-addressed blob names instead of re-hashing every file. */
  trustBlobNames?: boolean;
  now?: number;
  /** Torrent references by blob sha256 (hex); set as files[i].torrent. */
  torrents?: Map<string, TorrentRef>;
}

/** Build an unsigned manifest for a locally installed Ollama model, enforcing the file policy. */
export async function buildOllamaManifest(
  root: string,
  name: string,
  publisher: string,
  opts: BuildOptions,
): Promise<ModelManifestBody> {
  const ref: ModelRef = parseModelName(name);
  const { raw, manifest } = await readOllamaManifest(root, ref);
  const files: ManifestFile[] = [];
  for (const layer of [manifest.config, ...manifest.layers]) {
    const expected = digestHex(layer.digest);
    const path = join(root, "blobs", blobFileName(layer.digest));
    await checkLayerPolicy(path, layer);
    const actual = opts.trustBlobNames ? expected : await sha256File(path);
    if (actual !== expected) throw new Error(`blob ${layer.digest} is corrupt on disk (sha256 ${actual})`);
    const torrent = opts.torrents?.get(actual);
    files.push({
      path: `blobs/${blobFileName(layer.digest)}`,
      size: layer.size,
      sha256: actual,
      mediaType: layer.mediaType,
      ...(torrent ? { torrent: { infohash: torrent.infohash, pieceLength: torrent.pieceLength } } : {}),
    });
  }
  if (!manifest.layers.some((l) => l.mediaType === "application/vnd.ollama.image.model")) {
    throw new Error("model has no weights layer");
  }
  return {
    version: MANIFEST_VERSION,
    kind: "ollama",
    name: formatModelRef(ref),
    format: "gguf",
    license: opts.license,
    ...(opts.upstream ? { upstream: opts.upstream } : {}),
    ollamaManifest: raw,
    files,
    filesId: computeFilesId(files),
    createdAt: opts.now ?? Math.floor(Date.now() / 1000),
    publisher: getAddress(publisher),
  };
}

/**
 * Verify everything that can be checked without the files: structure, policy,
 * consistency with the embedded Ollama manifest, both hashes, and the signature.
 * Returns the recovered publisher address.
 */
export function verifyManifest(m: SignedManifest): string {
  const b = m.body;
  if (b.version !== MANIFEST_VERSION) throw new Error(`unsupported manifest version ${String(b.version)}`);
  if (b.kind !== "ollama" || b.format !== "gguf") throw new Error("unsupported manifest kind");
  if (!b.license || typeof b.license !== "string") throw new Error("manifest has no license");
  parseModelName(b.name);

  const ollama = parseOllamaManifest(b.ollamaManifest);
  const layers = [ollama.config, ...ollama.layers];
  if (layers.length !== b.files.length) throw new Error("files do not match the Ollama manifest");
  const byDigest = new Map(layers.map((l) => [l.digest, l]));
  for (const f of b.files) {
    if (!SHA256_HEX.test(f.sha256)) throw new Error(`bad sha256 for ${f.path}`);
    if (f.path !== `blobs/sha256-${f.sha256}`) throw new Error(`unsafe or unexpected path: ${f.path}`);
    if (!ALLOWED_MEDIA_TYPES.has(f.mediaType)) throw new Error(`layer type not allowed: ${f.mediaType}`);
    const layer = byDigest.get(`sha256:${f.sha256}`);
    if (!layer || layer.size !== f.size || layer.mediaType !== f.mediaType) {
      throw new Error(`file ${f.path} does not match the Ollama manifest`);
    }
    if (f.torrent && (!/^[0-9a-f]{40}$/.test(f.torrent.infohash) || !(f.torrent.pieceLength > 0))) {
      throw new Error(`bad torrent reference for ${f.path}`);
    }
  }

  if (computeFilesId(b.files) !== b.filesId) throw new Error("filesId does not match files");
  if (computeManifestHash(b) !== m.manifestHash) throw new Error("manifestHash does not match body");
  const recovered = getAddress(verifyTypedData(EIP712_DOMAIN, EIP712_TYPES, typedValue(b, m.manifestHash), m.signature));
  if (recovered !== getAddress(b.publisher)) throw new Error(`signature is from ${recovered}, not the publisher`);
  return recovered;
}

/** Re-hash files on disk against a verified manifest. Returns the paths that failed. */
export async function verifyFilesOnDisk(m: SignedManifest, root: string): Promise<string[]> {
  const ollama = parseOllamaManifest(m.body.ollamaManifest);
  const layers = new Map([ollama.config, ...ollama.layers].map((l) => [l.digest, l]));
  const failed: string[] = [];
  for (const f of m.body.files) {
    const path = join(root, f.path);
    try {
      await checkLayerPolicy(path, layers.get(`sha256:${f.sha256}`)!);
      if ((await sha256File(path)) !== f.sha256) failed.push(f.path);
    } catch {
      failed.push(f.path);
    }
  }
  return failed;
}

export function licenseIsRedistributable(license: string): boolean {
  return REDISTRIBUTABLE_LICENSES.has(license);
}
