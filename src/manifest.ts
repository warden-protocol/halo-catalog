import { getAddress, verifyTypedData, type Signer, type TypedDataDomain } from "ethers";
import { join } from "node:path";
import { canonicalHash, SHA256_HEX, sha256File } from "./hash.js";
import { isPartialDownload, splitGgufName } from "./gguf.js";
import {
  blobFileName,
  checkLayerPolicy,
  digestHex,
  formatModelRef,
  parseModelName,
  parseOllamaManifest,
  readOllamaManifest,
  ALLOWED_MEDIA_TYPES,
  MEDIA_MODEL,
  MEDIA_PROJECTOR,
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
 *
 * Two kinds share one schema:
 *   kind "ollama" — an Ollama model: files are its blobs ("blobs/sha256-<hex>") and the raw
 *                   Ollama manifest is embedded byte for byte.
 *   kind "files"  — plain GGUF files as found in LM Studio, the Hugging Face cache or any
 *                   folder: files are named by their original file name ("model-Q4_K_M.gguf",
 *                   or the parts of a split set). No Ollama manifest; the receiver writes one.
 * Every file is still identified by its plain SHA-256, and its torrent is still named
 * "sha256-<hex>", so the same weights share one swarm whichever app holds them.
 */

export const MANIFEST_VERSION = 1 as const;

export interface TorrentRef {
  infohash: string; // v1 SHA-1 infohash, 40 hex chars
  pieceLength: number;
}

export interface ManifestFile {
  /** kind "ollama": "blobs/sha256-<hex>" (relative to the Ollama models root). kind "files": a bare file name ending in .gguf. */
  path: string;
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

export type ManifestKind = "ollama" | "files";

interface ManifestBodyBase {
  version: typeof MANIFEST_VERSION;
  kind: ManifestKind;
  /** The Ollama model name it installs as, e.g. "llama3.2:3b" or "hf.co/org/repo:Q4_K_M". */
  name: string;
  format: "gguf";
  license: string; // SPDX id or a well-known model licence id
  upstream?: Upstream;
  files: ManifestFile[];
  filesId: `0x${string}`;
  createdAt: number; // unix seconds
  publisher: string; // checksummed address
}

export interface OllamaManifestBody extends ManifestBodyBase {
  kind: "ollama";
  ollamaManifest: string; // the raw Ollama manifest JSON, byte for byte
}

export interface FilesManifestBody extends ManifestBodyBase {
  kind: "files";
}

export type ModelManifestBody = OllamaManifestBody | FilesManifestBody;

export interface SignedManifest {
  body: ModelManifestBody;
  manifestHash: `0x${string}`;
  signature: string;
}

export const EIP712_DOMAIN: TypedDataDomain = { name: "Halo Models", version: "1", chainId: 8453 };

/** Typed data for kind "ollama" manifests. Unchanged since the first release, so old signatures stay valid. */
export const EIP712_TYPES = {
  ModelManifest: [
    { name: "manifestHash", type: "bytes32" },
    { name: "filesId", type: "bytes32" },
    { name: "name", type: "string" },
    { name: "license", type: "string" },
  ],
};

/**
 * Typed data for kind "files" manifests. A separate primary type that also names the kind,
 * so a signature over one kind can never be replayed as the other (manifestHash already
 * covers the whole body; this makes it visible in the wallet prompt too).
 */
export const EIP712_TYPES_FILES = {
  ModelFilesManifest: [
    { name: "manifestHash", type: "bytes32" },
    { name: "filesId", type: "bytes32" },
    { name: "kind", type: "string" },
    { name: "name", type: "string" },
    { name: "license", type: "string" },
  ],
};

export function eip712TypesFor(kind: ManifestKind) {
  return kind === "files" ? EIP712_TYPES_FILES : EIP712_TYPES;
}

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
  if (body.kind === "files") return { manifestHash, filesId: body.filesId, kind: body.kind, name: body.name, license: body.license };
  return { manifestHash, filesId: body.filesId, name: body.name, license: body.license };
}

export async function signManifest(body: ModelManifestBody, signer: Signer): Promise<SignedManifest> {
  const address = getAddress(await signer.getAddress());
  if (getAddress(body.publisher) !== address) throw new Error("publisher does not match signer");
  const manifestHash = computeManifestHash(body);
  const signature = await signer.signTypedData(EIP712_DOMAIN, eip712TypesFor(body.kind), typedValue(body, manifestHash));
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
): Promise<OllamaManifestBody> {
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

/** A file of a kind "files" manifest, as found on disk. */
export interface GgufFileInput {
  /** The file name recorded in the manifest (must end in .gguf). */
  fileName: string;
  /** Where it is on disk now. */
  path: string;
  size: number;
  mediaType: typeof MEDIA_MODEL | typeof MEDIA_PROJECTOR;
  /** Known SHA-256 (e.g. the Hugging Face cache blob name, or a hash cache). Re-hashed unless trustHashes. */
  sha256?: string;
}

export interface FilesBuildOptions extends Omit<BuildOptions, "trustBlobNames"> {
  name: string;
  /** Trust the given sha256 values instead of re-hashing. */
  trustHashes?: boolean;
}

/** Build an unsigned kind "files" manifest for plain GGUF files (weights in load order, then projectors). */
export async function buildFilesManifest(inputs: GgufFileInput[], publisher: string, opts: FilesBuildOptions): Promise<FilesManifestBody> {
  const files: ManifestFile[] = [];
  const ordered = [...inputs.filter((f) => f.mediaType === MEDIA_MODEL), ...inputs.filter((f) => f.mediaType === MEDIA_PROJECTOR)];
  for (const f of ordered) {
    const layer = { mediaType: f.mediaType, digest: `sha256:${"0".repeat(64)}`, size: f.size };
    await checkLayerPolicy(f.path, layer);
    const actual = opts.trustHashes && f.sha256 ? f.sha256 : await sha256File(f.path);
    if (f.sha256 && actual !== f.sha256) throw new Error(`${f.fileName} does not match its expected sha256 (got ${actual})`);
    const torrent = opts.torrents?.get(actual);
    files.push({
      path: f.fileName,
      size: f.size,
      sha256: actual,
      mediaType: f.mediaType,
      ...(torrent ? { torrent: { infohash: torrent.infohash, pieceLength: torrent.pieceLength } } : {}),
    });
  }
  const body: FilesManifestBody = {
    version: MANIFEST_VERSION,
    kind: "files",
    name: formatModelRef(parseModelName(opts.name)),
    format: "gguf",
    license: opts.license,
    ...(opts.upstream ? { upstream: opts.upstream } : {}),
    files,
    filesId: computeFilesId(files),
    createdAt: opts.now ?? Math.floor(Date.now() / 1000),
    publisher: getAddress(publisher),
  };
  checkFilesPolicy(body);
  return body;
}

/** A bare, harmless file name: no directories, no hidden files, .gguf only. */
export const GGUF_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,250}\.gguf$/;

/** Structural rules for kind "files": safe names, GGUF-only media types, one model (or one complete split set). */
export function checkFilesPolicy(b: FilesManifestBody): void {
  if (b.files.length === 0) throw new Error("manifest has no files");
  const names = new Set<string>();
  const hashes = new Set<string>();
  for (const f of b.files) {
    if (!GGUF_FILE_NAME.test(f.path) || isPartialDownload(f.path)) throw new Error(`unsafe or unexpected file name: ${f.path}`);
    if (names.has(f.path.toLowerCase())) throw new Error(`duplicate file name: ${f.path}`);
    names.add(f.path.toLowerCase());
    if (hashes.has(f.sha256)) throw new Error(`duplicate file: ${f.path}`);
    hashes.add(f.sha256);
    if (f.mediaType !== MEDIA_MODEL && f.mediaType !== MEDIA_PROJECTOR) throw new Error(`file type not allowed: ${f.mediaType}`);
    if (!Number.isSafeInteger(f.size) || f.size <= 0) throw new Error(`bad size for ${f.path}`);
  }
  const weights = b.files.filter((f) => f.mediaType === MEDIA_MODEL);
  if (weights.length === 0) throw new Error("model has no weights file");
  const firstProjector = b.files.findIndex((f) => f.mediaType === MEDIA_PROJECTOR);
  if (firstProjector >= 0 && firstProjector < weights.length) throw new Error("weights must come before projectors");
  if (weights.length > 1) {
    const parts = weights.map((f) => splitGgufName(f.path));
    const first = parts[0];
    if (!first || first.count !== weights.length) throw new Error("several weights files must form one complete split set");
    parts.forEach((p, i) => {
      if (!p || p.prefix !== first.prefix || p.count !== first.count || p.index !== i + 1) throw new Error("split set parts are missing, mixed or out of order");
    });
  }
}

/**
 * Verify everything that can be checked without the files: structure, policy,
 * consistency with the embedded Ollama manifest (kind "ollama"), both hashes, and the
 * signature. Returns the recovered publisher address.
 */
export function verifyManifest(m: SignedManifest): string {
  const b = m.body;
  if (b.version !== MANIFEST_VERSION) throw new Error(`unsupported manifest version ${String(b.version)}`);
  if ((b.kind !== "ollama" && b.kind !== "files") || b.format !== "gguf") throw new Error("unsupported manifest kind");
  if (!b.license || typeof b.license !== "string") throw new Error("manifest has no license");
  if (!Array.isArray(b.files)) throw new Error("manifest has no files");
  parseModelName(b.name);

  for (const f of b.files) {
    if (!SHA256_HEX.test(f.sha256)) throw new Error(`bad sha256 for ${f.path}`);
    if (f.torrent && (!/^[0-9a-f]{40}$/.test(f.torrent.infohash) || !(f.torrent.pieceLength > 0))) {
      throw new Error(`bad torrent reference for ${f.path}`);
    }
  }
  if (b.kind === "ollama") {
    const ollama = parseOllamaManifest(b.ollamaManifest);
    const layers = [ollama.config, ...ollama.layers];
    if (layers.length !== b.files.length) throw new Error("files do not match the Ollama manifest");
    const byDigest = new Map(layers.map((l) => [l.digest, l]));
    for (const f of b.files) {
      if (f.path !== `blobs/sha256-${f.sha256}`) throw new Error(`unsafe or unexpected path: ${f.path}`);
      if (!ALLOWED_MEDIA_TYPES.has(f.mediaType)) throw new Error(`layer type not allowed: ${f.mediaType}`);
      const layer = byDigest.get(`sha256:${f.sha256}`);
      if (!layer || layer.size !== f.size || layer.mediaType !== f.mediaType) {
        throw new Error(`file ${f.path} does not match the Ollama manifest`);
      }
    }
  } else {
    if ("ollamaManifest" in b) throw new Error("a files manifest must not embed an Ollama manifest");
    checkFilesPolicy(b);
  }

  if (computeFilesId(b.files) !== b.filesId) throw new Error("filesId does not match files");
  if (computeManifestHash(b) !== m.manifestHash) throw new Error("manifestHash does not match body");
  const recovered = getAddress(verifyTypedData(EIP712_DOMAIN, eip712TypesFor(b.kind), typedValue(b, m.manifestHash), m.signature));
  if (recovered !== getAddress(b.publisher)) throw new Error(`signature is from ${recovered}, not the publisher`);
  return recovered;
}

/** The Ollama-style layer (media type, digest, size) a manifest file is checked as. */
export function fileLayer(f: ManifestFile) {
  return { mediaType: f.mediaType, digest: `sha256:${f.sha256}`, size: f.size };
}

/**
 * Re-hash files on disk against a verified manifest. Returns the paths that failed.
 * kind "ollama": `root` is the Ollama models root. kind "files": `root` is the folder
 * holding the files under their manifest names.
 */
export async function verifyFilesOnDisk(m: SignedManifest, root: string): Promise<string[]> {
  const failed: string[] = [];
  for (const f of m.body.files) {
    const path = join(root, f.path);
    try {
      await checkLayerPolicy(path, fileLayer(f));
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
