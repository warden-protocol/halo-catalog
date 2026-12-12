import type { FetchImpl } from "../download.js";
import type { OllamaUpstream, RepoUpstream, Upstream } from "../manifest.js";
import type { ModelRef } from "../ollama.js";
import type { FileRole } from "../safety.js";

/**
 * A source is somewhere a model can be downloaded from directly: a Hugging Face repo, the
 * Ollama library, a ModelScope repo, or a plain HTTPS link. Each lists a model's files
 * (path, size, SHA-256 when the source provides it, a direct URL), pinned to an immutable
 * revision where the source has one, and says which files it refuses and why.
 */

export type SourceKind = "huggingface" | "modelscope" | "ollama" | "url";

export const SOURCE_LABELS: Record<SourceKind, string> = {
  huggingface: "Hugging Face",
  modelscope: "ModelScope",
  ollama: "the Ollama library",
  url: "the link",
};

export interface SourceFile {
  /** Relative path in the repo (kind "ollama": "blobs/sha256-<hex>"; a link: the file name). */
  path: string;
  /** Expected size, or null when unknown (a link). */
  size: number | null;
  /** Expected SHA-256, or null when the source doesn't give one (we compute it). */
  sha256: string | null;
  /** Git blob id for Hugging Face files stored without LFS: checked on download. */
  gitOid?: string;
  /** Stored with Git LFS upstream (decides the Hugging Face cache blob name). */
  lfs?: boolean;
  url: string;
  role: FileRole | "ollama-layer";
  mediaType: string;
}

export interface RefusedFile {
  path: string;
  size: number | null;
  reason: string;
  kind: "pickle" | "code" | "unknown" | "path" | "size" | "unverifiable";
}

export type InstallTargetKind = "ollama" | "hf-cache" | "folder";

interface OptionBase {
  /** Unique within the listing. */
  id: string;
  label: string;
  files: SourceFile[];
  /** Total size, or null when unknown. */
  size: number | null;
  /** Where it can be installed, best first. */
  targets: InstallTargetKind[];
}

/** One GGUF model (a single file or a split set, plus projectors). */
export interface GgufOption extends OptionBase {
  kind: "gguf";
  quant: string | null;
  split: boolean;
  /** Ollama name it installs as. */
  installName: string;
  /** Why it can't be downloaded (e.g. split parts missing from the repo). Shown, never offered. */
  unavailable?: string;
}

/** A whole repository snapshot (safetensors models): every allowed file. */
export interface SnapshotOption extends OptionBase {
  kind: "snapshot";
  format: "safetensors" | "gguf";
  /** Something missing (e.g. a weights shard named in the index but not in the repo). */
  incomplete?: string;
}

/** An Ollama library model: its manifest and layers. */
export interface OllamaOption extends OptionBase {
  kind: "ollama";
  ref: ModelRef;
  rawManifest: string;
  installName: string;
}

/** A single file from a link. */
export interface FileOption extends OptionBase {
  kind: "file";
  format: "gguf" | "safetensors";
  installName: string;
}

export type GetOption = GgufOption | SnapshotOption | OllamaOption | FileOption;

export interface SourceListing {
  source: SourceKind;
  /** "org/name", the Ollama model name, or the URL. */
  repo: string;
  /** The revision as asked ("main", a tag, "latest"). */
  revision: string;
  /** The immutable revision it resolved to: a commit, or the Ollama manifest's sha256. Empty for a link. */
  pinned: string;
  options: GetOption[];
  refused: RefusedFile[];
  /** GGUF split sets with parts missing (not offered). */
  incomplete: string[];
  /** Upstream to record when a GGUF from here is shared (kind "files"). */
  ggufUpstream?: Upstream;
  /** Upstream to record when a snapshot from here is shared (kind "repo"). */
  repoUpstream?: RepoUpstream;
  /** Upstream to record when an Ollama library model from here is shared (kind "ollama", or "files" when saved to a folder). */
  ollamaUpstream?: OllamaUpstream;
  /** Request headers for downloads (a token) and the only origin they may be sent to. Never shown or logged. */
  auth?: { headers: Record<string, string>; origin: string };
}

export interface LookupOptions {
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
  /** Hugging Face token (gated repos). */
  hfToken?: string;
  /** Snapshot filters (globs). */
  include?: string[];
  exclude?: string[];
  /** A link: the expected SHA-256, if known. */
  sha256?: string;
  /**
   * A link: how host names are resolved to check they are public (src/netguard.ts). Default: the
   * system resolver, unless `fetchImpl` is given (then nothing is resolved unless this is set).
   */
  resolveHost?: (host: string) => Promise<string[]>;
}
