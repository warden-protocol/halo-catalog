import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, relative, sep } from "node:path";
import { writeFileAtomic } from "./atomic.js";
import { HF_ORIGIN, hfAuthHeaders, HF_REPO, type FetchImpl } from "./hf.js";
import { checkUpstream } from "./indexer/witness.js";
import { upstreamKey, upstreamOf, type ModelManifestBody, type OllamaUpstream, type RepoUpstream, type Upstream, type UpstreamInfo } from "./manifest.js";
import { DEFAULT_HOST, MEDIA_MANIFEST_V2, parseModelName, parseOllamaManifest } from "./ollama.js";
import { ollamaManifestUrl } from "./sources/ollama.js";

/**
 * Where a model's files came from, remembered by file SHA-256 so it survives renames, moves and
 * restarts: a download from Hugging Face, ModelScope or the Ollama library records its upstream
 * (the repo at its pinned commit, or the library name, tag and manifest digest) for every file it
 * verified. When the model is shared later, from wherever it ended up, the manifest names that
 * upstream, so every app and indexer can check it against the official release.
 *
 * Only confirmed upstreams go in: a download checked against the source's own hashes, or a
 * source inferred from where a file sits (Hugging Face cache, LM Studio, the download folder)
 * whose listing was then compared file by file.
 */

export type AnyUpstream = Upstream | RepoUpstream | OllamaUpstream;

interface StoreFile {
  version: 1;
  /** upstream key → the upstream as recorded. */
  upstreams: Record<string, UpstreamInfo & { at: number }>;
  /** file sha256 → keys of the upstreams it was confirmed against (newest last). */
  files: Record<string, string[]>;
}

const SHA = /^[0-9a-f]{64}$/;
const MAX_PER_FILE = 8;

export class ProvenanceStore {
  private data: StoreFile = { version: 1, upstreams: {}, files: {} };
  private loaded: Promise<void> | null = null;

  constructor(private readonly file: string | null) {}

  load(): Promise<void> {
    this.loaded ??= (async () => {
      if (!this.file) return;
      try {
        const raw = JSON.parse(await readFile(this.file, "utf8")) as StoreFile;
        if (raw && raw.version === 1 && raw.upstreams && raw.files) this.data = raw;
      } catch {
        // Missing or unreadable: start empty.
      }
    })();
    return this.loaded;
  }

  /** Remember that these files (by SHA-256) are byte-identical to files of this upstream. */
  async record(files: Array<{ sha256: string }>, upstream: AnyUpstream | UpstreamInfo): Promise<void> {
    await this.load();
    const info = "hub" in upstream || "source" in upstream ? toInfo(upstream as AnyUpstream) : null;
    if (!info || !files.length) return;
    const key = upstreamKey(info);
    this.data.upstreams[key] = { ...info, at: Date.now() };
    for (const f of files) {
      if (!SHA.test(f.sha256)) continue;
      const list = (this.data.files[f.sha256] ?? []).filter((k) => k !== key);
      list.push(key);
      this.data.files[f.sha256] = list.slice(-MAX_PER_FILE);
    }
    await this.save();
  }

  /** The latest upstream recorded for EVERY one of these files, or null. */
  async lookup(files: Array<{ sha256: string }>): Promise<UpstreamInfo | null> {
    await this.load();
    return this.lookupLoaded(files);
  }

  /** As lookup, once load() has finished (synchronous, for listings). */
  lookupLoaded(files: Array<{ sha256: string }>): UpstreamInfo | null {
    if (!files.length) return null;
    let common: string[] | null = null;
    for (const f of files) {
      const keys = this.data.files[f.sha256] ?? [];
      common = common === null ? [...keys] : common.filter((k) => keys.includes(k));
      if (!common.length) return null;
    }
    for (const key of [...(common ?? [])].reverse()) {
      const up = this.data.upstreams[key];
      if (up) {
        const { at: _at, ...info } = up;
        return info;
      }
    }
    return null;
  }

  private async save(): Promise<void> {
    if (!this.file) return;
    await mkdir(dirname(this.file), { recursive: true });
    await writeFileAtomic(this.file, JSON.stringify(this.data));
  }
}

function toInfo(up: AnyUpstream): UpstreamInfo | null {
  return upstreamOf({ upstream: up });
}

// ── Inferring a source from where files sit, confirmed by hash ──────────────

/** Folder names in the download folder that hold models from other sources, not "<org>/<repo>". */
const NOT_REPO_DIRS = new Set(["Ollama library", "Links", "Catalog"]);

/**
 * The Hugging Face repo a folder layout suggests: "<folder>/<org>/<repo>/…" (LM Studio's models
 * folder, the Halo Catalog download folder). Only a suggestion: it must be confirmed by hash.
 */
export function suggestHfRepo(folder: string, dir: string): string | null {
  const rel = relative(folder, dir);
  if (!rel || rel.startsWith("..")) return null;
  const parts = rel.split(sep);
  if (parts.length < 2 || NOT_REPO_DIRS.has(parts[0]!)) return null;
  const repo = `${parts[0]}/${parts[1]}`;
  return HF_REPO.test(repo) ? repo : null;
}

export interface ConfirmOptions {
  fetchImpl?: FetchImpl;
  hfToken?: string;
  timeoutMs?: number;
}

/** What comparing a set of files with a Hugging Face repo found. */
export type HfFileMatch =
  | { state: "match"; upstream: Upstream; /** sha256 → what that file is called in the repo (one file can be there under several names). */ paths: Record<string, string[]> }
  | { state: "different" }
  /** Hugging Face asked us to slow down: nothing was compared. */
  | { state: "limited" }
  | { state: "unreachable" };

/**
 * Compare files (by SHA-256 and size) with a Hugging Face repo at `revision` (a branch, tag or
 * commit): the revision is resolved to its commit and every file looked up among the repo's LFS
 * fingerprints. "match" only when every file is there; it then also says what each file is called
 * in the repo.
 */
export async function matchHfFiles(repo: string, revision: string, files: Array<{ sha256: string; size: number }>, opts: ConfirmOptions = {}): Promise<HfFileMatch> {
  if (!HF_REPO.test(repo) || !files.length || !/^[\w.\-/]{1,200}$/.test(revision) || revision.includes("..")) return { state: "different" };
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(`${HF_ORIGIN}/api/models/${repo}/revision/${encodeURIComponent(revision)}?blobs=true`, {
      headers: { accept: "application/json", ...hfAuthHeaders(opts.hfToken) },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { state: res.status === 429 ? "limited" : "unreachable" };
    }
    const json = (await res.json()) as { sha?: string; siblings?: Array<{ rfilename?: string; lfs?: { sha256?: string; size?: number } }> };
    const commit = json.sha?.toLowerCase();
    if (!commit || !/^[0-9a-f]{40}$/.test(commit) || !Array.isArray(json.siblings)) return { state: "unreachable" };
    const lfs = new Map<string, { size: number | undefined; paths: string[] }>();
    for (const s of json.siblings) {
      const sha = s?.lfs?.sha256?.toLowerCase();
      if (!sha || !SHA.test(sha)) continue;
      const row = lfs.get(sha) ?? { size: s.lfs?.size, paths: [] };
      if (typeof s.rfilename === "string" && row.paths.length < 8) row.paths.push(s.rfilename.slice(0, 500));
      lfs.set(sha, row);
    }
    const all = files.every((f) => lfs.has(f.sha256) && (lfs.get(f.sha256)!.size === undefined || lfs.get(f.sha256)!.size === f.size));
    if (!all) return { state: "different" };
    return { state: "match", upstream: { hub: "huggingface", repo, commit }, paths: Object.fromEntries(files.map((f) => [f.sha256, lfs.get(f.sha256)!.paths])) };
  } catch {
    return { state: "unreachable" };
  }
}

/** The fingerprints a Hugging Face repo publishes for its large files, at its main branch. */
export type HfRepoFingerprints =
  | { state: "ok"; files: Array<{ path: string; sha256: string; size: number | null }> }
  | { state: "limited" }
  | { state: "unreachable" };

/** One request: every large file of a repo with its SHA-256. Nothing is downloaded. */
export async function hfRepoFingerprints(repo: string, opts: ConfirmOptions = {}): Promise<HfRepoFingerprints> {
  if (!HF_REPO.test(repo)) return { state: "unreachable" };
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${HF_ORIGIN}/api/models/${repo}/revision/main?blobs=true`, {
      headers: { accept: "application/json", ...hfAuthHeaders(opts.hfToken) },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { state: res.status === 429 ? "limited" : "unreachable" };
    }
    const json = (await res.json()) as { siblings?: Array<{ rfilename?: string; lfs?: { sha256?: string; size?: number } }> };
    if (!Array.isArray(json.siblings)) return { state: "unreachable" };
    const files: Array<{ path: string; sha256: string; size: number | null }> = [];
    for (const s of json.siblings.slice(0, 5000)) {
      const sha = s?.lfs?.sha256?.toLowerCase();
      if (!sha || !SHA.test(sha) || typeof s.rfilename !== "string") continue;
      files.push({ path: s.rfilename.slice(0, 500), sha256: sha, size: typeof s.lfs?.size === "number" ? s.lfs.size : null });
    }
    return { state: "ok", files };
  } catch {
    return { state: "unreachable" };
  }
}

/**
 * Do these files (GGUF weights and projectors, by SHA-256 and size) all exist in this Hugging Face
 * repo at `revision`? Returns the upstream pinned to that commit only when every file matches;
 * null otherwise (including when Hugging Face can't be reached).
 */
export async function confirmHfFiles(repo: string, revision: string, files: Array<{ sha256: string; size: number }>, opts: ConfirmOptions = {}): Promise<Upstream | null> {
  const r = await matchHfFiles(repo, revision, files, opts);
  return r.state === "match" ? r.upstream : null;
}

/**
 * Is this local Ollama model the Ollama library's model of that name, exactly? Every layer digest
 * and size of the library's current manifest must match. Returns the upstream (with the digest of
 * the manifest compared against) or null.
 */
export async function confirmOllamaLibrary(name: string, layers: Array<{ sha256: string; size: number }>, opts: ConfirmOptions = {}): Promise<OllamaUpstream | null> {
  let ref;
  try {
    ref = parseModelName(name);
  } catch {
    return null;
  }
  if (ref.host !== DEFAULT_HOST || !layers.length) return null;
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(ollamaManifestUrl(ref), { headers: { accept: MEDIA_MANIFEST_V2 }, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const raw = await res.text();
    if (raw.length > 1024 * 1024) return null;
    const m = parseOllamaManifest(raw);
    const theirs = new Map([m.config, ...m.layers].map((l) => [l.digest.replace(/^sha256:/, ""), l.size]));
    if (theirs.size !== layers.length || !layers.every((l) => theirs.get(l.sha256) === l.size)) return null;
    return { source: "ollama", repo: `${ref.namespace}/${ref.model}`, revision: ref.tag, manifestDigest: `sha256:${createHash("sha256").update(raw).digest("hex")}` };
  } catch {
    return null;
  }
}

/**
 * Confirm a candidate upstream for a set of files with the same check an indexer's witness runs
 * (Hugging Face / ModelScope listings at the pinned commit, the Ollama registry by digest).
 * True only when every file matches.
 */
export async function confirmUpstream(
  kind: "files" | "repo" | "ollama",
  files: Array<{ path: string; sha256: string; size: number; mediaType: string }>,
  upstream: AnyUpstream,
  opts: ConfirmOptions = {},
): Promise<boolean> {
  const body = { kind, name: "x", files, upstream } as unknown as ModelManifestBody;
  const fetchImpl = opts.hfToken ? withHfToken(opts.fetchImpl ?? fetch, opts.hfToken) : (opts.fetchImpl ?? fetch);
  return (await checkUpstream(body, fetchImpl, opts.timeoutMs ?? 15_000).catch(() => null)) === true;
}

function withHfToken(fetchImpl: FetchImpl, token: string): FetchImpl {
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(`${HF_ORIGIN}/`)) return fetchImpl(input, init);
    return fetchImpl(input, { ...init, headers: { ...(init?.headers as Record<string, string>), ...hfAuthHeaders(token) } });
  }) as FetchImpl;
}
