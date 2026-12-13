import { getAddress, isAddress, verifyTypedData, type Signer, type TypedDataDomain } from "ethers";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { canonicalHash, SHA256_HEX, sha256File } from "./hash.js";
import { isLicensePath } from "./license.js";
import { isPartialDownload, splitGgufName } from "./gguf.js";
import { checkFileOnDisk, checkPathSet, classifyFile, isWeightsMedia, MAX_REPO_FILES, MEDIA_SAFETENSORS, SMALL_FILE_MAX_BYTES, type FileRole } from "./safety.js";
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
 *   kind "repo"   — a multi-file model repository snapshot (safetensors weights, config,
 *                   tokenizer, chat template, licence): files keep their relative paths
 *                   ("config.json", "text_encoder/model.safetensors") and carry a role. It
 *                   installs into the Hugging Face cache or a folder.
 * Every file is still identified by its plain SHA-256, and its torrent is still named
 * "sha256-<hex>", so the same weights share one swarm whichever app holds them.
 */

export const MANIFEST_VERSION = 1 as const;
/**
 * Version 2 is version 1 plus optional fields: a hybrid torrent's SHA-256 values
 * (`files[i].torrent.infohashV2` and `.piecesRoot`) and the licence text by hash (`licenseFile`).
 * A manifest that uses none of them is still written as version 1, byte for byte as before;
 * readers of version 1 only skip version 2 manifests, as the protocol says they must.
 */
export const MANIFEST_VERSION_2 = 2 as const;
export type ManifestVersion = typeof MANIFEST_VERSION | typeof MANIFEST_VERSION_2;

/** The lowest version that can carry this body's fields. */
export function versionFor(body: { licenseFile?: unknown; files: Array<{ torrent?: { piecesRoot?: unknown; infohashV2?: unknown } }> }): ManifestVersion {
  return body.licenseFile !== undefined || body.files.some((f) => f.torrent?.piecesRoot !== undefined || f.torrent?.infohashV2 !== undefined) ? MANIFEST_VERSION_2 : MANIFEST_VERSION;
}

const MEDIA_LICENSE = "application/vnd.ollama.image.license";

export interface TorrentRef {
  infohash: string; // v1 SHA-1 infohash, 40 hex chars
  pieceLength: number;
  /**
   * Set together for a hybrid torrent (BitTorrent v1 and v2 in one, BEP 52); absent for the plain
   * v1 torrents of older listings. `infohashV2` is the SHA-256 of the same info dictionary (64
   * hex). `piecesRoot` is the top of the file's SHA-256 hash tree (64 hex): any piece can be
   * checked against it with a short proof, without the .torrent.
   */
  infohashV2?: string;
  piecesRoot?: string;
}

/** Exactly the fields of a torrent reference, from anything that carries them. */
export function torrentRefOf(t: TorrentRef): TorrentRef {
  return {
    infohash: t.infohash,
    pieceLength: t.pieceLength,
    ...(t.infohashV2 && t.piecesRoot ? { infohashV2: t.infohashV2, piecesRoot: t.piecesRoot } : {}),
  };
}

/**
 * The licence text the publisher states the files were released under, pinned by the SHA-256 of
 * the exact file (a LICENSE file of the source repo, or an Ollama model's licence layer). It turns
 * "the licence is X" into "the licence is this text". For kinds "ollama" and "repo" the text must
 * be one of the listing's own licence files, so it travels with the model.
 */
export interface LicenseFileRef {
  sha256: string;
  size: number;
}

/** A licence text is small. */
export const MAX_LICENSE_FILE_BYTES = 1024 * 1024;

export interface ManifestFile {
  /**
   * kind "ollama": "blobs/sha256-<hex>" (relative to the Ollama models root). kind "files": a
   * bare file name ending in .gguf. kind "repo": a safe relative path ("tokenizer/vocab.json").
   */
  path: string;
  size: number;
  sha256: string; // lowercase hex, no prefix
  mediaType: string;
  torrent?: TorrentRef;
}

/** Where kind "ollama" / "files" weights came from (a repo at a commit). */
export interface Upstream {
  hub: "huggingface" | "modelscope";
  repo: string;
  commit: string;
}

/**
 * An Ollama library model as the upstream of kind "ollama" / "files" manifests: `repo` is
 * "<namespace>/<model>" ("library/qwen"), `revision` the tag it was pulled at ("0.5b"), and
 * `manifestDigest` the SHA-256 of the registry manifest bytes at that time ("sha256:<hex>").
 * It sits inside the body, so manifestHash (and with it the signature) covers it. Older
 * manifests never carry it and verify as before.
 */
export interface OllamaUpstream {
  source: "ollama";
  repo: string;
  revision: string;
  manifestDigest: string;
}

/** Any upstream a kind "ollama" / "files" manifest may declare. */
export type GgufUpstream = Upstream | OllamaUpstream;

/** Where a kind "repo" snapshot came from. `revision` is the pinned commit; `ref` the branch or tag it was resolved from. */
export interface RepoUpstream {
  source: "huggingface" | "modelscope";
  repo: string;
  revision: string;
  ref?: string;
}

export type ManifestKind = "ollama" | "files" | "repo";

interface ManifestBodyBase {
  version: ManifestVersion;
  kind: ManifestKind;
  /** The Ollama model name it installs as, e.g. "llama3.2:3b" or "hf.co/org/repo:Q4_K_M". kind "repo": the repo name, e.g. "Qwen/Qwen2.5-0.5B-Instruct". */
  name: string;
  license: string; // SPDX id or a well-known model licence id
  filesId: `0x${string}`;
  createdAt: number; // unix seconds
  publisher: string; // checksummed address
  /** The exact licence text, by hash. Absent from older manifests and when no text is known. */
  licenseFile?: LicenseFileRef;
}

export interface OllamaManifestBody extends ManifestBodyBase {
  kind: "ollama";
  format: "gguf";
  upstream?: GgufUpstream;
  files: ManifestFile[];
  ollamaManifest: string; // the raw Ollama manifest JSON, byte for byte
}

export interface FilesManifestBody extends ManifestBodyBase {
  kind: "files";
  format: "gguf";
  upstream?: GgufUpstream;
  files: ManifestFile[];
}

export interface RepoManifestFile extends ManifestFile {
  role: FileRole;
}

export interface RepoManifestBody extends ManifestBodyBase {
  kind: "repo";
  /** The weights' format: "safetensors" if any weights are safetensors, else "gguf". */
  format: "safetensors" | "gguf";
  upstream?: RepoUpstream;
  files: RepoManifestFile[];
}

export type ModelManifestBody = OllamaManifestBody | FilesManifestBody | RepoManifestBody;

export type UpstreamSourceKind = "huggingface" | "modelscope" | "ollama";

/** An upstream of any kind, in one shape. `manifestDigest` is set for the Ollama library only. */
export interface UpstreamInfo {
  source: UpstreamSourceKind;
  repo: string;
  revision: string;
  manifestDigest?: string;
}

/** The upstream of any kind, in one shape (null when none is declared). */
export function upstreamOf(body: { upstream?: Upstream | RepoUpstream | OllamaUpstream }): UpstreamInfo | null {
  const up = body.upstream;
  if (!up || typeof up !== "object") return null;
  if ("source" in up) {
    if (up.source === "ollama") return { source: "ollama", repo: up.repo, revision: up.revision, manifestDigest: (up as OllamaUpstream).manifestDigest };
    return { source: up.source, repo: up.repo, revision: up.revision };
  }
  return { source: up.hub, repo: up.repo, revision: up.commit };
}

/** "qwen:0.5b" for the library namespace, "user/model:tag" otherwise. */
export function ollamaUpstreamName(up: Pick<UpstreamInfo, "repo" | "revision">): string {
  const repo = up.repo.startsWith("library/") ? up.repo.slice("library/".length) : up.repo;
  return `${repo}:${up.revision}`;
}

/** "Hugging Face org/repo @ abc1234", "ModelScope org/repo @ abc1234", "the Ollama library (qwen:0.5b)". */
export function upstreamLabel(up: UpstreamInfo): string {
  if (up.source === "ollama") return `the Ollama library (${ollamaUpstreamName(up)})`;
  return `${up.source === "modelscope" ? "ModelScope" : "Hugging Face"} ${up.repo} @ ${up.revision.slice(0, 7)}`;
}

/** A stable key for an upstream (dedupe, storage). */
export function upstreamKey(up: UpstreamInfo): string {
  return `${up.source}:${up.repo}@${up.revision}${up.manifestDigest ? `#${up.manifestDigest}` : ""}`;
}

const OLLAMA_PART = /^[A-Za-z0-9][\w.-]{0,127}$/;

/** Structural rules for an Ollama library upstream. */
export function checkOllamaUpstream(up: unknown): void {
  const u = up as OllamaUpstream;
  if (!u || typeof u !== "object" || u.source !== "ollama") throw new Error("bad upstream");
  const parts = typeof u.repo === "string" ? u.repo.split("/") : [];
  if (parts.length !== 2 || !parts.every((p) => OLLAMA_PART.test(p))) throw new Error("bad upstream repo");
  if (typeof u.revision !== "string" || !OLLAMA_PART.test(u.revision)) throw new Error("bad upstream tag");
  if (typeof u.manifestDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(u.manifestDigest)) throw new Error("upstream manifestDigest must be sha256:<64 hex>");
  const extra = Object.keys(u).filter((k) => !["source", "repo", "revision", "manifestDigest"].includes(k));
  if (extra.length) throw new Error(`unexpected upstream field ${extra[0]}`);
}

/** The same upstream as a kind "repo" manifest names it (Hugging Face / ModelScope only). */
export function toRepoUpstream(up: UpstreamInfo | null | undefined): RepoUpstream | undefined {
  if (!up || up.source === "ollama") return undefined;
  return { source: up.source, repo: up.repo, revision: up.revision };
}

/** The same upstream as a kind "ollama" / "files" manifest names it. */
export function toGgufUpstream(up: UpstreamInfo | null | undefined): GgufUpstream | undefined {
  if (!up) return undefined;
  if (up.source === "ollama") return { source: "ollama", repo: up.repo, revision: up.revision, manifestDigest: up.manifestDigest ?? "" };
  return { hub: up.source, repo: up.repo, commit: up.revision };
}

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

/** Typed data for kind "repo" manifests: its own primary type that names the kind, like "files". */
export const EIP712_TYPES_REPO = {
  ModelRepoManifest: [
    { name: "manifestHash", type: "bytes32" },
    { name: "filesId", type: "bytes32" },
    { name: "kind", type: "string" },
    { name: "name", type: "string" },
    { name: "license", type: "string" },
  ],
};

export function eip712TypesFor(kind: ManifestKind) {
  return kind === "repo" ? EIP712_TYPES_REPO : kind === "files" ? EIP712_TYPES_FILES : EIP712_TYPES;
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
  if (body.kind === "files" || body.kind === "repo") return { manifestHash, filesId: body.filesId, kind: body.kind, name: body.name, license: body.license };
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
  upstream?: GgufUpstream;
  /** Kind "ollama": the name to record instead of the local Ollama name (re-publishing under an existing listing's name). */
  nameAs?: string;
  /** Trust Ollama's content-addressed blob names instead of re-hashing every file. */
  trustBlobNames?: boolean;
  now?: number;
  /** Torrent references by blob sha256 (hex); set as files[i].torrent. */
  torrents?: Map<string, TorrentRef>;
  /** The licence text by hash (see LicenseFileRef). */
  licenseFile?: LicenseFileRef;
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
      ...(torrent ? { torrent: torrentRefOf(torrent) } : {}),
    });
  }
  if (!manifest.layers.some((l) => l.mediaType === "application/vnd.ollama.image.model")) {
    throw new Error("model has no weights layer");
  }
  return {
    version: versionFor({ licenseFile: opts.licenseFile, files }),
    kind: "ollama",
    name: formatModelRef(opts.nameAs ? parseModelName(opts.nameAs) : ref),
    format: "gguf",
    license: opts.license,
    ...(opts.upstream ? { upstream: opts.upstream } : {}),
    ...(opts.licenseFile ? { licenseFile: { sha256: opts.licenseFile.sha256, size: opts.licenseFile.size } } : {}),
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
      ...(torrent ? { torrent: torrentRefOf(torrent) } : {}),
    });
  }
  const body: FilesManifestBody = {
    version: versionFor({ licenseFile: opts.licenseFile, files }),
    kind: "files",
    name: formatModelRef(parseModelName(opts.name)),
    format: "gguf",
    license: opts.license,
    ...(opts.upstream ? { upstream: opts.upstream } : {}),
    ...(opts.licenseFile ? { licenseFile: { sha256: opts.licenseFile.sha256, size: opts.licenseFile.size } } : {}),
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

// ── Strict shapes ────────────────────────────────────────────────────────────

/**
 * Characters that never belong in a name, licence, reason or path: control characters (newlines
 * and tabs included), bidirectional overrides and marks, zero-width characters, line and
 * paragraph separators. They let text look like something it isn't, or break out of a line.
 */
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

export function hasUnsafeText(s: string): boolean {
  return UNSAFE_TEXT.test(s);
}

export const MAX_NAME_LENGTH = 300;
export const MAX_LICENSE_LENGTH = 200;
export const MAX_PATH_LENGTH = 1024;
/** Files per manifest of kinds "ollama" and "files" (kind "repo" has its own cap). */
export const MAX_GGUF_FILES = 256;
export const MAX_OLLAMA_MANIFEST_BYTES = 1024 * 1024;
export const MAX_PIECE_LENGTH = 1 << 30;

function plainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function text(v: unknown, what: string, max: number, min = 1): string {
  if (typeof v !== "string") throw new Error(`${what} must be text`);
  if (v.length < min || v.length > max) throw new Error(`${what} must be ${min} to ${max} characters`);
  if (hasUnsafeText(v)) throw new Error(`${what} contains control, invisible or text-direction characters`);
  return v;
}

function onlyKeys(o: Record<string, unknown>, allowed: readonly string[], what: string): void {
  const extra = Object.keys(o).find((k) => !allowed.includes(k));
  if (extra !== undefined) throw new Error(`unexpected ${what} field ${JSON.stringify(extra.slice(0, 40))}`);
}

function checkUpstreamShape(up: unknown): void {
  if (!plainObject(up)) throw new Error("bad upstream");
  if ("source" in up) {
    onlyKeys(up, ["source", "repo", "revision", "ref", "manifestDigest"], "upstream");
    if (up.source !== "huggingface" && up.source !== "modelscope" && up.source !== "ollama") throw new Error("unknown upstream source");
    text(up.repo, "upstream repo", 200);
    text(up.revision, "upstream revision", 200);
    if (up.ref !== undefined) text(up.ref, "upstream ref", 100);
    if (up.manifestDigest !== undefined) text(up.manifestDigest, "upstream manifestDigest", 80);
    return;
  }
  // The first shape: { hub, repo, commit }.
  onlyKeys(up, ["hub", "repo", "commit"], "upstream");
  if (up.hub !== "huggingface" && up.hub !== "modelscope") throw new Error("unknown upstream hub");
  text(up.repo, "upstream repo", 200);
  text(up.commit, "upstream commit", 200);
}

const BODY_KEYS = ["version", "kind", "name", "format", "license", "licenseFile", "upstream", "files", "filesId", "createdAt", "publisher"] as const;

/**
 * The exact shape of a signed manifest, before anything else looks at it: every field has the
 * type and size it should, and nothing else is there. A manifest is public input that anyone can
 * put on-chain, so a field of the wrong type (a createdAt that is an object, an infohash that is
 * a list) must be refused here rather than surprise the code that stores or shows it.
 */
export function checkManifestShape(m: unknown): asserts m is SignedManifest {
  if (!plainObject(m)) throw new Error("not a manifest");
  onlyKeys(m, ["body", "manifestHash", "signature"], "manifest");
  // Their exact values are checked against the body afterwards (the hash must equal the body's, the signature must recover the publisher).
  if (typeof m.manifestHash !== "string" || m.manifestHash.length > 66) throw new Error("bad manifestHash");
  if (typeof m.signature !== "string" || m.signature.length > 200) throw new Error("bad signature");
  const b = m.body;
  if (!plainObject(b)) throw new Error("manifest has no body");
  if (b.version !== MANIFEST_VERSION && b.version !== MANIFEST_VERSION_2) throw new Error(`unsupported manifest version ${String(b.version).slice(0, 20)}`);
  const v2 = b.version === MANIFEST_VERSION_2;
  // The version says exactly which fields may be there: a version 1 manifest with a version 2 field is refused, and so is a version 2 manifest that needs none.
  if (!v2 && b.licenseFile !== undefined) throw new Error('unexpected manifest field "licenseFile"');
  if (b.kind !== "ollama" && b.kind !== "files" && b.kind !== "repo") throw new Error("unsupported manifest kind");
  // "ollamaManifest" on another kind is refused further on, with its own message.
  onlyKeys(b, [...BODY_KEYS, "ollamaManifest"], "manifest");
  text(b.name, "name", MAX_NAME_LENGTH);
  if (typeof b.format !== "string") throw new Error("unsupported manifest format");
  if (typeof b.license !== "string" || !b.license) throw new Error("manifest has no license");
  text(b.license, "license", MAX_LICENSE_LENGTH);
  if (typeof b.filesId !== "string" || !HASH32.test(b.filesId)) throw new Error("bad filesId");
  if (!Number.isSafeInteger(b.createdAt) || (b.createdAt as number) < 0) throw new Error("createdAt must be a whole number of seconds");
  if (typeof b.publisher !== "string" || !isAddress(b.publisher)) throw new Error("bad publisher address");
  if (b.kind === "ollama") {
    if (typeof b.ollamaManifest !== "string" || b.ollamaManifest.length > MAX_OLLAMA_MANIFEST_BYTES) throw new Error("bad embedded Ollama manifest");
  }
  if (b.upstream !== undefined) checkUpstreamShape(b.upstream);
  if (b.licenseFile !== undefined) {
    const l = b.licenseFile;
    if (!plainObject(l)) throw new Error("bad licence file reference");
    onlyKeys(l, ["sha256", "size"], "licence file");
    if (typeof l.sha256 !== "string" || !SHA256_HEX.test(l.sha256)) throw new Error("bad licence file reference");
    if (!Number.isSafeInteger(l.size) || (l.size as number) <= 0 || (l.size as number) > MAX_LICENSE_FILE_BYTES) throw new Error("bad licence file reference");
  }
  if (!Array.isArray(b.files)) throw new Error("manifest has no files");
  if (b.files.length === 0) throw new Error("manifest has no files");
  if (b.files.length > (b.kind === "repo" ? MAX_REPO_FILES : MAX_GGUF_FILES)) throw new Error("manifest has too many files");
  for (const f of b.files as unknown[]) {
    if (!plainObject(f)) throw new Error("bad file entry");
    onlyKeys(f, b.kind === "repo" ? ["path", "size", "sha256", "mediaType", "torrent", "role"] : ["path", "size", "sha256", "mediaType", "torrent"], "file");
    const path = text(f.path, "file path", MAX_PATH_LENGTH);
    if (!Number.isSafeInteger(f.size) || (f.size as number) < 0) throw new Error(`bad size for ${path}`);
    if (typeof f.sha256 !== "string" || !SHA256_HEX.test(f.sha256)) throw new Error(`bad sha256 for ${path}`);
    text(f.mediaType, "file type", 200);
    if (b.kind === "repo") text(f.role, "file role", 40);
    if (f.torrent !== undefined) {
      const t = f.torrent;
      if (!plainObject(t)) throw new Error(`bad torrent reference for ${path}`);
      onlyKeys(t, v2 ? ["infohash", "pieceLength", "infohashV2", "piecesRoot"] : ["infohash", "pieceLength"], "torrent");
      if (typeof t.infohash !== "string" || !/^[0-9a-f]{40}$/.test(t.infohash)) throw new Error(`bad torrent reference for ${path}`);
      if (!Number.isSafeInteger(t.pieceLength) || (t.pieceLength as number) <= 0 || (t.pieceLength as number) > MAX_PIECE_LENGTH) throw new Error(`bad torrent reference for ${path}`);
      // A hybrid torrent names both of its SHA-256 values or neither, and its pieces are a power of two of 16 KiB blocks.
      if (t.infohashV2 !== undefined || t.piecesRoot !== undefined) {
        if (typeof t.infohashV2 !== "string" || !SHA256_HEX.test(t.infohashV2)) throw new Error(`bad torrent reference for ${path}`);
        if (typeof t.piecesRoot !== "string" || !SHA256_HEX.test(t.piecesRoot)) throw new Error(`bad torrent reference for ${path}`);
        const pl = t.pieceLength as number;
        if (pl < 16 * 1024 || (pl & (pl - 1)) !== 0 || (f.size as number) <= 0) throw new Error(`bad torrent reference for ${path}`);
      }
    }
  }
}

/**
 * Verify everything that can be checked without the files: structure, policy,
 * consistency with the embedded Ollama manifest (kind "ollama"), both hashes, and the
 * signature. Returns the recovered publisher address.
 */
export function verifyManifest(m: SignedManifest): string {
  checkManifestShape(m);
  const b = m.body;
  if (b.version !== MANIFEST_VERSION && b.version !== MANIFEST_VERSION_2) throw new Error(`unsupported manifest version ${String(b.version)}`);
  if (b.version !== versionFor(b)) throw new Error(`a manifest with these fields must be version ${versionFor(b)}`);
  if (b.kind === "repo") {
    if (b.format !== "safetensors" && b.format !== "gguf") throw new Error("unsupported manifest format");
  } else if ((b.kind !== "ollama" && b.kind !== "files") || b.format !== "gguf") throw new Error("unsupported manifest kind");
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
  } else if (b.kind === "files") {
    if ("ollamaManifest" in b) throw new Error("a files manifest must not embed an Ollama manifest");
    checkFilesPolicy(b);
  } else {
    if ("ollamaManifest" in b) throw new Error("a repo manifest must not embed an Ollama manifest");
    checkRepoPolicy(b);
  }

  // A licence text named by hash travels with the model wherever the kind can carry one.
  if (b.licenseFile) {
    const lf = b.licenseFile;
    const own = b.files.filter((f) => (b.kind === "repo" ? isLicensePath(f.path) : f.mediaType === MEDIA_LICENSE));
    if (b.kind !== "files" && !own.some((f) => f.sha256 === lf.sha256 && f.size === lf.size)) throw new Error("the licence file is not one of the listing's licence files");
  }

  // The Ollama library as upstream (kinds "ollama" and "files") must be well formed. Older
  // upstream shapes ({hub, repo, commit}) were never checked here and still aren't.
  if (b.kind !== "repo" && b.upstream && typeof b.upstream === "object" && (b.upstream as { source?: unknown }).source === "ollama") checkOllamaUpstream(b.upstream);
  if (computeFilesId(b.files) !== b.filesId) throw new Error("filesId does not match files");
  if (computeManifestHash(b) !== m.manifestHash) throw new Error("manifestHash does not match body");
  const recovered = getAddress(verifyTypedData(EIP712_DOMAIN, eip712TypesFor(b.kind), typedValue(b, m.manifestHash), m.signature));
  if (recovered !== getAddress(b.publisher)) throw new Error(`signature is from ${recovered}, not the publisher`);
  return recovered;
}

// ── kind "repo" ──────────────────────────────────────────────────────────────

/** "org/name" or a single name, with the same characters Hugging Face allows. */
export const REPO_NAME = /^[A-Za-z0-9][\w.-]{0,95}(\/[A-Za-z0-9][\w.-]{0,95})?$/;
const COMMIT_HEX = /^[0-9a-f]{40}$/;

export function checkRepoUpstream(up: unknown): void {
  const u = up as RepoUpstream;
  if (!u || typeof u !== "object") throw new Error("bad upstream");
  if (u.source !== "huggingface" && u.source !== "modelscope") throw new Error("unknown upstream source");
  if (typeof u.repo !== "string" || !REPO_NAME.test(u.repo) || !u.repo.includes("/")) throw new Error("bad upstream repo");
  if (typeof u.revision !== "string" || !COMMIT_HEX.test(u.revision)) throw new Error("upstream revision must be a 40-hex commit");
  if (u.ref !== undefined && (typeof u.ref !== "string" || !/^[\w.\-/]{1,100}$/.test(u.ref) || u.ref.includes(".."))) throw new Error("bad upstream ref");
  const extra = Object.keys(u).filter((k) => !["source", "repo", "revision", "ref"].includes(k));
  if (extra.length) throw new Error(`unexpected upstream field ${extra[0]}`);
}

/**
 * Structural rules for kind "repo": safe relative paths (no "..", no hidden segments, sane
 * characters, no case-insensitive duplicates), only allowed file types with the media type
 * and role their names imply, small files capped, at least one weights file, and a format
 * that matches the weights.
 */
export function checkRepoPolicy(b: RepoManifestBody): void {
  if (!REPO_NAME.test(b.name)) throw new Error(`bad repo name: ${b.name}`);
  if (b.files.length === 0) throw new Error("manifest has no files");
  if (b.files.length > MAX_REPO_FILES) throw new Error("manifest has too many files");
  for (const f of b.files) {
    const c = classifyFile(f.path);
    if (!c.ok) throw new Error(`unsafe or unexpected file: ${f.path} (${c.reason})`);
    if (c.mediaType !== f.mediaType) throw new Error(`file type not allowed: ${f.mediaType} for ${f.path}`);
    if (c.role !== f.role) throw new Error(`wrong role for ${f.path}: ${String(f.role)}`);
    if (!Number.isSafeInteger(f.size) || f.size <= 0) throw new Error(`bad size for ${f.path}`);
    if (!isWeightsMedia(f.mediaType) && f.size > SMALL_FILE_MAX_BYTES) throw new Error(`${f.path} is too large for a ${c.role} file`);
  }
  checkPathSet(b.files.map((f) => f.path));
  const weights = b.files.filter((f) => f.role === "weights");
  if (weights.length === 0) throw new Error("model has no weights file");
  const format = weights.some((f) => f.mediaType === MEDIA_SAFETENSORS) ? "safetensors" : "gguf";
  if (b.format !== format) throw new Error(`format should be ${format}`);
  if (b.upstream !== undefined) checkRepoUpstream(b.upstream);
}

/** A file of a kind "repo" manifest, as found on disk. */
export interface RepoFileInput {
  /** Relative path recorded in the manifest. */
  path: string;
  /** Where it is on disk now. */
  diskPath: string;
  size: number;
  /** Known SHA-256 (e.g. a Hugging Face cache blob name, or a hash cache). Re-hashed unless trustHashes. */
  sha256?: string;
}

export interface RepoBuildOptions extends Omit<BuildOptions, "trustBlobNames" | "upstream"> {
  name: string;
  upstream?: RepoUpstream;
  trustHashes?: boolean;
}

/** Build an unsigned kind "repo" manifest. Files are sorted by path; every file is checked on disk. */
export async function buildRepoManifest(inputs: RepoFileInput[], publisher: string, opts: RepoBuildOptions): Promise<RepoManifestBody> {
  const files: RepoManifestFile[] = [];
  for (const f of [...inputs].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const c = classifyFile(f.path);
    if (!c.ok) throw new Error(`${f.path}: ${c.reason}`);
    const entry = { path: f.path, size: f.size, mediaType: c.mediaType, role: c.role };
    await checkFileOnDisk(f.diskPath, entry);
    const actual = opts.trustHashes && f.sha256 ? f.sha256 : await sha256File(f.diskPath);
    if (f.sha256 && actual !== f.sha256) throw new Error(`${f.path} does not match its expected sha256 (got ${actual})`);
    const torrent = opts.torrents?.get(actual);
    files.push({
      path: f.path,
      size: f.size,
      sha256: actual,
      mediaType: c.mediaType,
      role: c.role,
      ...(torrent ? { torrent: torrentRefOf(torrent) } : {}),
    });
  }
  const body: RepoManifestBody = {
    version: versionFor({ licenseFile: opts.licenseFile, files }),
    kind: "repo",
    name: opts.name,
    format: files.some((f) => f.mediaType === MEDIA_SAFETENSORS) ? "safetensors" : "gguf",
    license: opts.license,
    ...(opts.upstream ? { upstream: opts.upstream } : {}),
    ...(opts.licenseFile ? { licenseFile: { sha256: opts.licenseFile.sha256, size: opts.licenseFile.size } } : {}),
    files,
    filesId: computeFilesId(files),
    createdAt: opts.now ?? Math.floor(Date.now() / 1000),
    publisher: getAddress(publisher),
  };
  checkRepoPolicy(body);
  return body;
}

/** Check one file on disk against the policy of its manifest kind (size, type, magic/header). Hashing is separate. */
export async function checkManifestFileOnDisk(kind: ManifestKind, path: string, f: ManifestFile): Promise<void> {
  if (kind === "repo") return checkFileOnDisk(path, f as RepoManifestFile);
  return checkLayerPolicy(path, fileLayer(f));
}

/** The Ollama-style layer (media type, digest, size) a manifest file is checked as. */
export function fileLayer(f: ManifestFile) {
  return { mediaType: f.mediaType, digest: `sha256:${f.sha256}`, size: f.size };
}

/**
 * Re-hash files on disk against a verified manifest. Returns the paths that failed.
 * kind "ollama": `root` is the Ollama models root. kind "files" / "repo": `root` is the
 * folder holding the files under their manifest paths.
 */
export async function verifyFilesOnDisk(m: SignedManifest, root: string): Promise<string[]> {
  const failed: string[] = [];
  for (const f of m.body.files) {
    const path = join(root, f.path);
    try {
      await checkManifestFileOnDisk(m.body.kind, path, f);
      if ((await sha256File(path)) !== f.sha256) failed.push(f.path);
    } catch {
      failed.push(f.path);
    }
  }
  return failed;
}

const REDISTRIBUTABLE_LOWER = new Set([...REDISTRIBUTABLE_LICENSES].map((l) => l.toLowerCase()));

/** On the fixed list, whatever the case ("apache-2.0" is how model cards write "Apache-2.0"). */
/**
 * Re-hash a manifest's files wherever that kind of model lives on this machine, and say what was
 * found. Each file is looked for in `places` in order (the first that exists is the one checked):
 *   kind "ollama": the Ollama models root (blobs/sha256-<hex>);
 *   kind "files":  the folder given, else the Ollama blob with that hash (a GGUF installed into Ollama);
 *   kind "repo":   the folder given (or its <name> subfolder), else the Hugging Face cache snapshot.
 */
export async function verifyManifestFiles(
  m: SignedManifest,
  where: { root: string; folder?: string; hfCache?: string },
): Promise<{ ok: string[]; failed: string[]; missing: string[]; searched: string[] }> {
  const b = m.body;
  const ok: string[] = [];
  const failed: string[] = [];
  const missing: string[] = [];
  const up = upstreamOf(b);
  const repoLeaf = b.name.split("/").filter(Boolean).at(-1) ?? "";
  const snapshot = b.kind === "repo" && where.hfCache && up?.source === "huggingface" && /^[\w.-]+\/[\w.-]+$/.test(up.repo) ? join(where.hfCache, `models--${up.repo.split("/").join("--")}`, "snapshots", up.revision) : null;
  const searched = b.kind === "ollama" ? [where.root] : [...(where.folder ? [where.folder] : []), ...(b.kind === "files" ? [join(where.root, "blobs")] : snapshot ? [snapshot] : [])];
  for (const f of b.files) {
    const rel = f.path.split("/");
    const places =
      b.kind === "ollama"
        ? [join(where.root, ...rel)]
        : b.kind === "files"
          ? [...(where.folder ? [join(where.folder, ...rel)] : []), join(where.root, "blobs", `sha256-${f.sha256}`)]
          : [...(where.folder ? [join(where.folder, ...rel), join(where.folder, repoLeaf, ...rel)] : []), ...(snapshot ? [join(snapshot, ...rel)] : [])];
    let found: string | null = null;
    for (const p of places) {
      if (await stat(p).then((st) => st.isFile(), () => false)) {
        found = p;
        break;
      }
    }
    if (!found) {
      missing.push(f.path);
      continue;
    }
    try {
      await checkManifestFileOnDisk(b.kind, found, f);
      if ((await sha256File(found)) === f.sha256) ok.push(f.path);
      else failed.push(f.path);
    } catch {
      failed.push(f.path);
    }
  }
  return { ok, failed, missing, searched };
}

export function licenseIsRedistributable(license: string): boolean {
  return REDISTRIBUTABLE_LOWER.has(license.trim().toLowerCase());
}

// ── Revocations (kind "revoke") ──────────────────────────────────────────────

/**
 * A publisher withdraws manifests it signed earlier. There is no delete in the registry: a
 * revocation is just another signed message published with `publish(filesId, manifestHash,
 * manifest)`, where filesId is the model's and manifestHash is the revocation's own hash.
 * Indexers and apps mark a manifest revoked only when the revocation's signer is that
 * manifest's publisher, so nobody can revoke someone else's manifest. The files stay listed
 * (no delisting); interfaces show "Revoked by publisher" and stop treating them as verified.
 */
export interface RevocationBody {
  version: typeof MANIFEST_VERSION;
  kind: "revoke";
  /** The model whose manifests are revoked. */
  filesId: `0x${string}`;
  /** manifestHashes (by this publisher, for this filesId) that are withdrawn. */
  revokes: `0x${string}`[];
  /** A short, plain reason shown to users ("wrong licence", "corrupted upload"). */
  reason: string;
  createdAt: number;
  publisher: string;
}

export interface SignedRevocation {
  body: RevocationBody;
  manifestHash: `0x${string}`;
  signature: string;
}

export const MAX_REVOKES = 64;
export const MAX_REVOKE_REASON = 280;

/** Its own primary type naming the kind, listing what is revoked, so a wallet shows exactly that. */
export const EIP712_TYPES_REVOKE = {
  ModelRevocation: [
    { name: "manifestHash", type: "bytes32" },
    { name: "filesId", type: "bytes32" },
    { name: "kind", type: "string" },
    { name: "revokes", type: "bytes32[]" },
    { name: "reason", type: "string" },
  ],
};

const HASH32 = /^0x[0-9a-f]{64}$/;

function revocationTyped(b: RevocationBody, manifestHash: string) {
  return { manifestHash, filesId: b.filesId, kind: b.kind, revokes: b.revokes, reason: b.reason };
}

export function buildRevocation(filesId: string, revokes: string[], publisher: string, reason = "", now?: number): RevocationBody {
  const body: RevocationBody = {
    version: MANIFEST_VERSION,
    kind: "revoke",
    filesId: filesId.toLowerCase() as `0x${string}`,
    revokes: [...new Set(revokes.map((h) => h.toLowerCase() as `0x${string}`))].sort(),
    reason: reason.trim(),
    createdAt: now ?? Math.floor(Date.now() / 1000),
    publisher: getAddress(publisher),
  };
  checkRevocation(body);
  return body;
}

function checkRevocation(b: RevocationBody): void {
  if (!plainObject(b)) throw new Error("not a revocation");
  if (b.version !== MANIFEST_VERSION || b.kind !== "revoke") throw new Error("not a revocation");
  if (typeof b.filesId !== "string" || !HASH32.test(b.filesId)) throw new Error("bad filesId");
  if (!Array.isArray(b.revokes) || b.revokes.length === 0 || b.revokes.length > MAX_REVOKES) throw new Error("a revocation names 1 to 64 manifests");
  for (const h of b.revokes) if (typeof h !== "string" || !HASH32.test(h)) throw new Error(`bad manifestHash ${String(h)}`);
  if (new Set(b.revokes).size !== b.revokes.length) throw new Error("duplicate manifestHash");
  if (typeof b.reason !== "string" || b.reason.length > MAX_REVOKE_REASON) throw new Error("reason is too long");
  if (hasUnsafeText(b.reason)) throw new Error("reason contains control, invisible or text-direction characters");
  if (!Number.isSafeInteger(b.createdAt) || b.createdAt < 0) throw new Error("bad createdAt");
  if (typeof b.publisher !== "string" || !isAddress(b.publisher)) throw new Error("bad publisher address");
  const extra = Object.keys(b).filter((k) => !["version", "kind", "filesId", "revokes", "reason", "createdAt", "publisher"].includes(k));
  if (extra.length) throw new Error(`unexpected field ${extra[0]}`);
}

export async function signRevocation(body: RevocationBody, signer: Signer): Promise<SignedRevocation> {
  const address = getAddress(await signer.getAddress());
  if (getAddress(body.publisher) !== address) throw new Error("publisher does not match signer");
  checkRevocation(body);
  const manifestHash = canonicalHash(body);
  const signature = await signer.signTypedData(EIP712_DOMAIN, EIP712_TYPES_REVOKE, revocationTyped(body, manifestHash));
  return { body, manifestHash, signature };
}

/** Verify a revocation's structure, hash and signature. Returns the publisher (signer) address. */
export function verifyRevocation(r: SignedRevocation): string {
  if (!plainObject(r)) throw new Error("not a revocation");
  if (typeof r.manifestHash !== "string" || !HASH32.test(r.manifestHash)) throw new Error("bad manifestHash");
  if (typeof r.signature !== "string" || !/^0x[0-9a-fA-F]{128,130}$/.test(r.signature)) throw new Error("bad signature");
  const b = r.body;
  checkRevocation(b);
  if (canonicalHash(b) !== r.manifestHash) throw new Error("manifestHash does not match body");
  const recovered = getAddress(verifyTypedData(EIP712_DOMAIN, EIP712_TYPES_REVOKE, revocationTyped(b, r.manifestHash), r.signature));
  if (recovered !== getAddress(b.publisher)) throw new Error(`signature is from ${recovered}, not the publisher`);
  return recovered;
}

export function isRevocation(m: unknown): m is SignedRevocation {
  return !!m && typeof m === "object" && (m as SignedRevocation).body?.kind === "revoke";
}

/** Does this verified revocation withdraw this manifest? Only its own publisher can. */
export function revokes(r: SignedRevocation, m: { manifestHash: string; body: { filesId: string; publisher: string } }): boolean {
  return (
    getAddress(r.body.publisher) === getAddress(m.body.publisher) &&
    r.body.filesId.toLowerCase() === m.body.filesId.toLowerCase() &&
    r.body.revokes.includes(m.manifestHash.toLowerCase() as `0x${string}`)
  );
}
