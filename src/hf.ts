import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { groupGgufFiles, ggufModelName, quantFromName } from "./gguf.js";
import type { Upstream } from "./manifest.js";
import { MEDIA_MODEL, MEDIA_PROJECTOR } from "./ollama.js";
import { installGgufFiles, stagingDir, type InstallResult, type InstallTarget, type VerifiedGgufFile } from "./install.js";

/**
 * Download GGUF models straight from Hugging Face to this machine (nothing in between).
 * The tree API gives each LFS file's SHA-256 (lfs.oid) and size; we pin the resolved
 * commit, download from /resolve/<commit>/<path>, and refuse anything whose bytes don't
 * hash to that oid.
 */

export const HF_ORIGIN = "https://huggingface.co";
export type FetchImpl = typeof fetch;

const REPO = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;
const COMMIT = /^[0-9a-f]{40}$/;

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
  s = s.replace(/^https?:\/\//i, "").replace(/^(www\.)?(huggingface\.co|hf\.co)\//i, "");
  s = s.replace(/[?#].*$/, "").replace(/\/+$/, "");
  const at = s.indexOf("@");
  if (at > 0) {
    revision = s.slice(at + 1) || "main";
    s = s.slice(0, at);
  }
  const parts = s.split("/");
  if (parts.length >= 4 && (parts[2] === "tree" || parts[2] === "blob" || parts[2] === "resolve")) {
    revision = decodeURIComponent(parts[3]!);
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
  upstream: Upstream;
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

async function getJson<T>(url: string, fetchImpl: FetchImpl, signal?: AbortSignal): Promise<{ body: T; next: string | null }> {
  const res = await fetchImpl(url, { headers: { accept: "application/json" }, signal: signal ?? AbortSignal.timeout(20_000) });
  if (res.status === 401 || res.status === 403) throw new HfError("This model needs a Hugging Face login or licence approval, which the app can't do yet.", res.status);
  if (res.status === 404) throw new HfError("Hugging Face doesn't have that model or revision.", 404);
  if (!res.ok) throw new HfError(`Hugging Face answered ${res.status}.`, res.status);
  const link = res.headers.get("link");
  const next = link ? (/<([^>]+)>;\s*rel="next"/.exec(link)?.[1] ?? null) : null;
  return { body: (await res.json()) as T, next };
}

interface TreeEntry {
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
export function hfModelsFromFiles(repo: string, files: Array<Omit<HfFile, "mediaType">>): { models: HfGgufModel[]; incomplete: string[] } {
  const groups = groupGgufFiles(files.map((f) => ({ ...f, rel: f.path })));
  const models: HfGgufModel[] = [];
  const incomplete: string[] = [];
  for (const g of groups) {
    if (g.incomplete) {
      incomplete.push(`${g.dir ? `${g.dir}/` : ""}${g.stem}`);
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
  for (const m of models) if ((counts.get(m.suggestedName) ?? 0) > 1) m.suggestedName = ggufModelName(m.stem, repo).replace(/:[^:]+$/, `:${m.stem.replace(/[^A-Za-z0-9_.-]+/g, "-").slice(0, 80)}`);
  return { models, incomplete };
}

/** Resolve the revision to a commit and list the repo's GGUF models at that commit. */
export async function listHfGguf(ref: HfRef, fetchImpl: FetchImpl = fetch, signal?: AbortSignal): Promise<HfListing> {
  const { body: info } = await getJson<{ sha?: string; id?: string }>(`${HF_ORIGIN}/api/models/${ref.repo}/revision/${encodeURIComponent(ref.revision)}`, fetchImpl, signal);
  const commit = info.sha?.toLowerCase();
  if (!commit || !COMMIT.test(commit)) throw new HfError("Hugging Face didn't say which version that is.");
  const entries: TreeEntry[] = [];
  let url: string | null = `${HF_ORIGIN}/api/models/${ref.repo}/tree/${commit}?recursive=true`;
  for (let page = 0; url && page < 50; page++) {
    if (!url.startsWith(`${HF_ORIGIN}/`)) throw new HfError("Unexpected page link from Hugging Face.");
    const r: { body: TreeEntry[]; next: string | null } = await getJson<TreeEntry[]>(url, fetchImpl, signal);
    if (!Array.isArray(r.body)) throw new HfError("Unexpected answer from Hugging Face.");
    entries.push(...r.body);
    url = r.next;
  }
  const { models, incomplete } = hfModelsFromFiles(ref.repo, ggufFilesFromTree(entries));
  return { repo: ref.repo, revision: ref.revision, commit, models, incomplete, upstream: { hub: "huggingface", repo: ref.repo, commit } };
}

export function hfResolveUrl(repo: string, commit: string, path: string): string {
  return `${HF_ORIGIN}/${repo}/resolve/${commit}/${encodePath(path)}`;
}

export interface HfDownloadOptions {
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
  /** Bytes of this file downloaded so far (including resumed bytes). */
  onProgress?: (downloaded: number, total: number) => void;
}

async function hashExisting(path: string, hash: ReturnType<typeof createHash>): Promise<number> {
  let n = 0;
  for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 })) {
    hash.update(chunk as Buffer);
    n += (chunk as Buffer).length;
  }
  return n;
}

/**
 * Download one file into `dir/sha256-<hex>`, resuming a previous partial download, and
 * verify its size and SHA-256 against what the tree API reported. Returns the final path.
 */
export async function downloadHfFile(repo: string, commit: string, file: Pick<HfFile, "path" | "size" | "sha256">, dir: string, opts: HfDownloadOptions = {}): Promise<string> {
  if (!REPO.test(repo) || !COMMIT.test(commit) || !/^[0-9a-f]{64}$/.test(file.sha256)) throw new Error("bad download request");
  const fetchImpl = opts.fetchImpl ?? fetch;
  await mkdir(dir, { recursive: true });
  const final = join(dir, `sha256-${file.sha256}`);
  const part = `${final}.part`;
  if ((await stat(final).catch(() => null))?.size === file.size) {
    const hash = createHash("sha256");
    await hashExisting(final, hash);
    if (hash.digest("hex") === file.sha256) {
      opts.onProgress?.(file.size, file.size);
      return final;
    }
    await unlink(final);
  }

  const hash = createHash("sha256");
  let have = (await stat(part).catch(() => null))?.size ?? 0;
  if (have > file.size) {
    await unlink(part);
    have = 0;
  }
  if (have > 0) have = await hashExisting(part, hash);
  const headers: Record<string, string> = have > 0 ? { range: `bytes=${have}-` } : {};
  const res = await fetchImpl(hfResolveUrl(repo, commit, file.path), { headers, redirect: "follow", signal: opts.signal });
  if (res.status === 401 || res.status === 403) throw new HfError("This file needs a Hugging Face login or licence approval, which the app can't do yet.", res.status);
  if (!res.ok || !res.body) throw new HfError(`Download failed: Hugging Face answered ${res.status}.`, res.status);
  let fresh = hash;
  if (have > 0 && res.status !== 206) {
    // The server ignored the range: start over.
    have = 0;
    fresh = createHash("sha256");
  }
  const fh = await open(part, have > 0 ? "a" : "w");
  let downloaded = have;
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      downloaded += value.length;
      if (downloaded > file.size) throw new HfError("The download is bigger than Hugging Face said it would be.");
      fresh.update(value);
      await fh.write(value);
      opts.onProgress?.(downloaded, file.size);
    }
  } finally {
    await fh.close();
  }
  if (downloaded !== file.size) throw new HfError(`The download stopped early (${downloaded} of ${file.size} bytes). Try again to resume.`);
  const actual = fresh.digest("hex");
  if (actual !== file.sha256) {
    await unlink(part).catch(() => undefined);
    throw new HfError(`Refusing to install ${basename(file.path)}: its fingerprint doesn't match Hugging Face's (deleted the download).`);
  }
  await rename(part, final);
  return final;
}

export interface HfInstallOptions extends Omit<HfDownloadOptions, "onProgress"> {
  name?: string;
  onProgress?: (downloaded: number, total: number, file: string) => void;
}

/** Download every file of one listed model, verify it, and install it (Ollama by default). */
export async function downloadHfModel(listing: HfListing, model: HfGgufModel, target: InstallTarget, opts: HfInstallOptions = {}): Promise<InstallResult & { files: VerifiedGgufFile[] }> {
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
  const result = await installGgufFiles(verified, opts.name ?? model.suggestedName, target);
  const finalPath = (f: VerifiedGgufFile) => (target.kind === "ollama" ? join(target.root, "blobs", `sha256-${f.sha256}`) : join(target.dir, f.fileName));
  return { ...result, files: verified.map((f) => ({ ...f, path: finalPath(f) })) };
}
