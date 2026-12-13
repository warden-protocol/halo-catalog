import { basename, join } from "node:path";
import { DownloadError, downloadVerified } from "./download.js";
import { groupGgufFiles, ggufModelName, quantFromName } from "./gguf.js";
import { checkGgufWeights, httpPrefix } from "./ggufcheck.js";
import type { Upstream } from "./manifest.js";
import { MEDIA_MODEL, MEDIA_PROJECTOR } from "./ollama.js";
import { installIntoHfCache } from "./hfcache.js";
import { cleanStaging, installGgufFiles, stagingDir, type InstallResult, type InstallTarget, type VerifiedGgufFile } from "./install.js";

/**
 * Download GGUF models straight from Hugging Face to this machine (nothing in between).
 * The tree API gives each LFS file's SHA-256 (lfs.oid) and size; we pin the resolved
 * commit, download from /resolve/<commit>/<path>, and refuse anything whose bytes don't
 * hash to that oid. (Whole-repo snapshots, e.g. safetensors models, are in sources/huggingface.ts.)
 *
 * Gated repos need a token: pass one, or set HF_TOKEN. It is sent to huggingface.co only
 * (never to the CDN a download redirects to) and never logged.
 */

export const HF_ORIGIN = "https://huggingface.co";
export type FetchImpl = typeof fetch;

export const HF_REPO = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;
const REPO = HF_REPO;
const COMMIT = /^[0-9a-f]{40}$/;

/** The token to use: an explicit one, else HF_TOKEN / HUGGING_FACE_HUB_TOKEN. Empty means none. */
export function hfToken(explicit?: string | null): string | undefined {
  const t = (explicit ?? process.env.HF_TOKEN ?? process.env.HUGGING_FACE_HUB_TOKEN ?? "").trim();
  return t || undefined;
}

export function hfAuthHeaders(token?: string): Record<string, string> {
  return token ? { authorization: `Bearer ${token}` } : {};
}

function hfAuthHint(token?: string): string {
  return token
    ? "Hugging Face refused this model with your token. Accept the model's licence on huggingface.co first, or check the token."
    : "This model needs a Hugging Face login or licence approval. Add a Hugging Face token (Settings, or HF_TOKEN) and accept the licence on huggingface.co.";
}

/** What "RepoNotFound" means: Hugging Face doesn't say whether a repo is missing or private. */
export const HF_NOT_FOUND = "Hugging Face has no model with that name, or it is private. Check the spelling; a private model needs a token that can read it (HF_TOKEN).";

export interface HfRef {
  repo: string;
  revision: string; // branch, tag or commit; default "main"
  /** A file picked in the pasted link (…/blob/<rev>/<file>), if any. */
  file?: string;
}

/** Accept "org/repo", "org/repo@rev", "hf.co/org/repo", and huggingface.co links (…/tree/<rev>, …/blob/<rev>/<file>). */
export function parseHfRef(input: string): HfRef {
  let s = input.trim();
  let revision = "main";
  let file: string | undefined;
  s = s.replace(/^https?:\/\//i, "").replace(/^(www\.)?(huggingface\.co|hf\.co)\//i, "").replace(/^models\//, "");
  const query = /\?([^#]*)/.exec(s)?.[1];
  const qRev = query ? new URLSearchParams(query).get("revision") : null;
  if (qRev) revision = qRev;
  s = s.replace(/[?#].*$/, "").replace(/\/+$/, "");
  const at = s.indexOf("@");
  if (at > 0) {
    revision = s.slice(at + 1) || "main";
    s = s.slice(0, at);
  }
  const parts = s.split("/");
  if (parts.length >= 4 && (parts[2] === "tree" || parts[2] === "blob" || parts[2] === "resolve")) {
    revision = qRev ?? decodeURIComponent(parts[3]!);
    if (parts[2] !== "tree" && parts.length > 4) file = parts.slice(4).map(decodeURIComponent).join("/");
    s = `${parts[0]}/${parts[1]}`;
  } else if (parts.length !== 2) {
    throw new Error("Paste a Hugging Face model like org/model-name, or its huggingface.co link.");
  }
  if (!REPO.test(s)) throw new Error("That doesn't look like a Hugging Face model name (org/model-name).");
  if (!/^[\w.\-/]{1,200}$/.test(revision) || revision.includes("..")) throw new Error("That revision name isn't valid.");
  return { repo: s, revision, ...(file ? { file } : {}) };
}

export interface HfFile {
  path: string; // path inside the repo
  fileName: string;
  size: number;
  sha256: string;
  mediaType: typeof MEDIA_MODEL | typeof MEDIA_PROJECTOR;
}

export interface HfGgufModel {
  /** Unique within the listing: the weights' repo path (first part for a split set). */
  id: string;
  stem: string;
  dir: string;
  quant: string | null;
  files: HfFile[]; // weights in load order, then projectors
  size: number;
  split: boolean;
  suggestedName: string;
}

export interface HfListing {
  repo: string;
  revision: string;
  commit: string;
  models: HfGgufModel[];
  /** Split sets with parts missing from the repo (not offered). */
  incomplete: string[];
  /** The same split sets in detail, to show them as unavailable with the reason. */
  incompleteModels?: HfIncompleteModel[];
  upstream: Upstream;
}

/** A split set the repo lists only some parts of: shown, never downloadable. */
export interface HfIncompleteModel extends HfGgufModel {
  have: number;
  expected: number;
  /** Plain reason, e.g. "Only 1 of its 2 parts is in the repository, so it can't be used." */
  reason: string;
}

/** Why a split set with missing parts can't be downloaded. */
export function missingPartsReason(have: number, expected: number): string {
  return `Only ${have} of its ${expected} parts ${have === 1 ? "is" : "are"} in the repository, so it can't be used.`;
}

export class HfError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

function encodePath(p: string): string {
  return p.split("/").map(encodeURIComponent).join("/");
}

async function getJson<T>(url: string, fetchImpl: FetchImpl, signal?: AbortSignal, token?: string): Promise<{ body: T; next: string | null }> {
  const res = await fetchImpl(url, { headers: { accept: "application/json", ...hfAuthHeaders(token) }, signal: signal ?? AbortSignal.timeout(20_000) });
  if (res.status === 401 || res.status === 403) {
    // Hugging Face answers 401 for a repo that doesn't exist as well as for a private one, and says
    // which case it is in a header: only a gated repo is a matter of logging in and accepting terms.
    const code = res.headers.get("x-error-code") ?? "";
    if (code === "RepoNotFound") throw new HfError(HF_NOT_FOUND, res.status);
    throw new HfError(hfAuthHint(token), res.status);
  }
  if (res.status === 404) throw new HfError("Hugging Face doesn't have that model or revision.", 404);
  if (!res.ok) throw new HfError(`Hugging Face answered ${res.status}.`, res.status);
  const link = res.headers.get("link");
  const next = link ? (/<([^>]+)>;\s*rel="next"/.exec(link)?.[1] ?? null) : null;
  return { body: (await res.json()) as T, next };
}

export interface TreeEntry {
  type: "file" | "directory";
  path: string;
  size?: number;
  oid?: string;
  lfs?: { oid?: string; size?: number };
}

/** Parse tree entries into GGUF files we can verify (LFS files with a SHA-256 oid only). */
export function ggufFilesFromTree(entries: TreeEntry[]): Array<Omit<HfFile, "mediaType">> {
  const out: Array<Omit<HfFile, "mediaType">> = [];
  for (const e of entries) {
    if (e?.type !== "file" || typeof e.path !== "string" || !/\.gguf$/i.test(e.path)) continue;
    const sha = e.lfs?.oid?.toLowerCase().replace(/^sha256:/, "");
    const size = e.lfs?.size ?? e.size;
    if (!sha || !/^[0-9a-f]{64}$/.test(sha) || typeof size !== "number" || size <= 0) continue;
    out.push({ path: e.path, fileName: basename(e.path), size, sha256: sha });
  }
  return out;
}

/** Group a repo's GGUF files into downloadable models and give each a unique Ollama name. */
export function hfModelsFromFiles(repo: string, files: Array<Omit<HfFile, "mediaType">>): { models: HfGgufModel[]; incomplete: string[]; incompleteModels: HfIncompleteModel[] } {
  const groups = groupGgufFiles(files.map((f) => ({ ...f, rel: f.path })));
  const models: HfGgufModel[] = [];
  const incomplete: string[] = [];
  const incompleteModels: HfIncompleteModel[] = [];
  for (const g of groups) {
    if (g.incomplete) {
      incomplete.push(`${g.dir ? `${g.dir}/` : ""}${g.stem}`);
      const present = g.weights.map((f) => ({ path: f.path, fileName: f.fileName, size: f.size, sha256: f.sha256, mediaType: MEDIA_MODEL as typeof MEDIA_MODEL }));
      incompleteModels.push({
        id: g.weights[0]!.path,
        stem: g.stem,
        dir: g.dir,
        quant: quantFromName(g.stem),
        files: present,
        size: present.reduce((n, f) => n + f.size, 0),
        split: true,
        suggestedName: ggufModelName(g.stem, repo),
        have: g.incomplete.have,
        expected: g.incomplete.expected,
        reason: missingPartsReason(g.incomplete.have, g.incomplete.expected),
      });
      continue;
    }
    const files: HfFile[] = [
      ...g.weights.map((f) => ({ path: f.path, fileName: f.fileName, size: f.size, sha256: f.sha256, mediaType: MEDIA_MODEL as typeof MEDIA_MODEL })),
      ...g.projectors.map((f) => ({ path: f.path, fileName: f.fileName, size: f.size, sha256: f.sha256, mediaType: MEDIA_PROJECTOR as typeof MEDIA_PROJECTOR })),
    ];
    models.push({
      id: g.weights[0]!.path,
      stem: g.stem,
      dir: g.dir,
      quant: quantFromName(g.stem),
      files,
      size: files.reduce((n, f) => n + f.size, 0),
      split: g.split,
      suggestedName: ggufModelName(g.stem, repo),
    });
  }
  // Two files with the same quant label would install under one name: fall back to the stem.
  const counts = new Map<string, number>();
  for (const m of models) counts.set(m.suggestedName, (counts.get(m.suggestedName) ?? 0) + 1);
  const tagged = (tag: string) => ggufModelName("x", repo).replace(/:[^:]+$/, `:${tag.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^[^A-Za-z0-9_]+/, "").slice(-80) || "model"}`);
  for (const m of models) if ((counts.get(m.suggestedName) ?? 0) > 1) m.suggestedName = tagged(m.stem);
  // Still the same name: the same file name in several subfolders (three "ggml-model-f16.gguf" in one repo). The subfolder tells them apart.
  const again = new Map<string, number>();
  for (const m of models) again.set(m.suggestedName, (again.get(m.suggestedName) ?? 0) + 1);
  for (const m of models) if ((again.get(m.suggestedName) ?? 0) > 1 && m.dir) m.suggestedName = tagged(`${m.dir}-${m.stem}`);
  return { models, incomplete, incompleteModels };
}

/** Resolve the revision to a commit and list every file of the repo at that commit (paged tree API). */
export async function listHfTree(ref: HfRef, fetchImpl: FetchImpl = fetch, signal?: AbortSignal, token?: string): Promise<{ commit: string; entries: TreeEntry[] }> {
  const { body: info } = await getJson<{ sha?: string; id?: string }>(`${HF_ORIGIN}/api/models/${ref.repo}/revision/${encodeURIComponent(ref.revision)}`, fetchImpl, signal, token);
  const commit = info.sha?.toLowerCase();
  if (!commit || !COMMIT.test(commit)) throw new HfError("Hugging Face didn't say which version that is.");
  const entries: TreeEntry[] = [];
  let url: string | null = `${HF_ORIGIN}/api/models/${ref.repo}/tree/${commit}?recursive=true`;
  for (let page = 0; url && page < 50; page++) {
    if (!url.startsWith(`${HF_ORIGIN}/`)) throw new HfError("Unexpected page link from Hugging Face.");
    const r: { body: TreeEntry[]; next: string | null } = await getJson<TreeEntry[]>(url, fetchImpl, signal, token);
    if (!Array.isArray(r.body)) throw new HfError("Unexpected answer from Hugging Face.");
    entries.push(...r.body);
    url = r.next;
  }
  // Gated repos hide the LFS fingerprints ("**********") until you're logged in and accepted the licence.
  if (entries.some((e) => typeof e?.lfs?.oid === "string" && /^\*+$/.test(e.lfs.oid))) throw new HfError(hfAuthHint(token), 401);
  return { commit, entries };
}

/** Resolve the revision to a commit and list the repo's GGUF models at that commit. */
export async function listHfGguf(ref: HfRef, fetchImpl: FetchImpl = fetch, signal?: AbortSignal, token?: string): Promise<HfListing> {
  const { commit, entries } = await listHfTree(ref, fetchImpl, signal, token);
  return hfListingFromTree(ref, commit, entries);
}

export function hfListingFromTree(ref: HfRef, commit: string, entries: TreeEntry[]): HfListing {
  const { models, incomplete, incompleteModels } = hfModelsFromFiles(ref.repo, ggufFilesFromTree(entries));
  return { repo: ref.repo, revision: ref.revision, commit, models, incomplete, incompleteModels, upstream: { hub: "huggingface", repo: ref.repo, commit } };
}

export function hfResolveUrl(repo: string, commit: string, path: string): string {
  return `${HF_ORIGIN}/${repo}/resolve/${commit}/${encodePath(path)}`;
}

export interface HfDownloadOptions {
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
  /** Hugging Face token for gated repos (sent to huggingface.co only). */
  token?: string;
  /** Bytes of this file downloaded so far (including resumed bytes). */
  onProgress?: (downloaded: number, total: number) => void;
}

/**
 * Download one file into `dir/sha256-<hex>`, resuming a previous partial download, and
 * verify its size and SHA-256 against what the tree API reported. Returns the final path.
 */
export async function downloadHfFile(repo: string, commit: string, file: Pick<HfFile, "path" | "size" | "sha256">, dir: string, opts: HfDownloadOptions = {}): Promise<string> {
  if (!REPO.test(repo) || !COMMIT.test(commit) || !/^[0-9a-f]{64}$/.test(file.sha256)) throw new Error("bad download request");
  try {
    const r = await downloadVerified({ url: hfResolveUrl(repo, commit, file.path), size: file.size, sha256: file.sha256, name: basename(file.path) }, dir, {
      fetchImpl: opts.fetchImpl,
      signal: opts.signal,
      headers: hfAuthHeaders(opts.token),
      authOrigin: HF_ORIGIN,
      label: "Hugging Face",
      authHint: hfAuthHint(opts.token),
      onProgress: opts.onProgress,
    });
    return r.path;
  } catch (err) {
    if (err instanceof DownloadError) throw new HfError(err.message, err.status);
    throw err;
  }
}

export interface HfInstallOptions extends Omit<HfDownloadOptions, "onProgress"> {
  name?: string;
  /** Read the weights' headers first and refuse an unusable set before downloading (default true). */
  checkGguf?: boolean;
  onProgress?: (downloaded: number, total: number, file: string) => void;
}

/** Download every file of one listed model, verify it, and install it (Ollama by default). */
export async function downloadHfModel(listing: HfListing, model: HfGgufModel, target: InstallTarget, opts: HfInstallOptions = {}): Promise<InstallResult & { files: VerifiedGgufFile[] }> {
  if (opts.checkGguf !== false) {
    const headers = hfAuthHeaders(opts.token);
    await checkGgufWeights(
      model.files
        .filter((f) => f.mediaType === MEDIA_MODEL)
        .map((f) => ({ name: f.fileName, size: f.size, prefix: httpPrefix(hfResolveUrl(listing.repo, listing.commit, f.path), { fetchImpl: opts.fetchImpl, headers, authOrigin: HF_ORIGIN }) })),
    );
  }
  const staging = stagingDir(target);
  const total = model.size;
  let base = 0;
  const verified: VerifiedGgufFile[] = [];
  for (const f of model.files) {
    const path = await downloadHfFile(listing.repo, listing.commit, f, staging, {
      ...opts,
      onProgress: (n) => opts.onProgress?.(base + n, total, f.fileName),
    });
    base += f.size;
    verified.push({ fileName: f.fileName, sha256: f.sha256, size: f.size, mediaType: f.mediaType, path });
  }
  if (target.kind === "hf-cache") {
    const snapshot = await installIntoHfCache(
      target.cache,
      listing.repo,
      listing.commit,
      model.files.map((f, i) => ({ path: f.path, size: f.size, sha256: f.sha256, lfs: true, src: verified[i]!.path })),
      listing.revision !== listing.commit ? { ref: listing.revision, overwriteRef: true } : {},
    );
    await cleanStaging(target);
    return { target: "hf-cache", where: snapshot, files: verified.map((f, i) => ({ ...f, path: join(snapshot, ...model.files[i]!.path.split("/")) })) };
  }
  const result = await installGgufFiles(verified, opts.name ?? model.suggestedName, target);
  const finalPath = (f: VerifiedGgufFile) => (target.kind === "ollama" ? join(target.root, "blobs", `sha256-${f.sha256}`) : join(target.dir, f.fileName));
  return { ...result, files: verified.map((f) => ({ ...f, path: finalPath(f) })) };
}
