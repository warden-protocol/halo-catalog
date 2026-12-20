import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { HashCache, sha256WithProgress } from "./folders.js";
import { checkRepoUpstream, type RepoFileInput, type RepoUpstream } from "./manifest.js";
import { classifyFile, isWeightsMedia, MEDIA_SAFETENSORS, SMALL_FILE_MAX_BYTES, type FileRole } from "./safety.js";

/**
 * Multi-file model repositories on disk (safetensors models), shared as kind "repo":
 *   - Hugging Face cache snapshots: models--<org>--<name>/snapshots/<commit>/…, whose files
 *     are symlinks to blobs named by SHA-256 (LFS) or git blob id;
 *   - folders saved by this app (SOURCE_NOTE) and diffusers pipelines (model_index.json): the
 *     folder with everything under it, as the snapshot was downloaded;
 *   - other plain model folders (LM Studio's MLX models, a git clone): a folder with config.json
 *     (or Mistral's params.json) and at least one .safetensors file next to it.
 * Files are shared in place; only allowed file types are part of the share.
 */

export interface LocalRepoFile {
  path: string; // relative, "/"-separated
  diskPath: string;
  realPath: string;
  size: number;
  mtimeMs: number;
  /** Known without hashing (an HF cache LFS blob name). */
  sha256: string | null;
  /** Git blob id, when the HF cache names the blob by it (non-LFS files). */
  gitOid: string | null;
  mediaType: string;
  role: FileRole;
}

export interface LocalRepoModel {
  /** Stable id: "repo:" + the model folder. */
  id: string;
  /** "org/name" for Hugging Face snapshots; the folder name (with its parent org folder when it looks like one) otherwise. */
  name: string;
  folder: string;
  dir: string;
  files: LocalRepoFile[];
  /** Files left out, and why. */
  refused: Array<{ path: string; reason: string }>;
  size: number;
  format: "safetensors" | "gguf";
  source: "huggingface" | "folder";
  /** Where it came from: the Hugging Face cache path, or the note this app leaves in folders it saves (SOURCE_NOTE). */
  upstream?: RepoUpstream;
  /** Set when the folder is missing something (e.g. a weights shard named in the index). */
  incomplete?: string;
}

/** A hidden note this app writes into folders it saves a repository into: the upstream, so sharing it later records it. */
export const SOURCE_NOTE = ".halo-source.json";

async function readSourceNote(dir: string): Promise<RepoUpstream | undefined> {
  try {
    const up = JSON.parse(await readFile(join(dir, SOURCE_NOTE), "utf8")) as RepoUpstream;
    checkRepoUpstream(up);
    return up;
  } catch {
    return undefined;
  }
}

/** Which branch (if any) of an HF cache repo points at this commit. */
async function refFor(repoDir: string, commit: string): Promise<string | undefined> {
  for (const r of ["main", "master"]) {
    if ((await readFile(join(repoDir, "refs", r), "utf8").catch(() => "")).trim() === commit) return r;
  }
  return undefined;
}

const HF_REPO_DIR = /^models--([^/]+?)--([^/]+)$/;
const HF_SNAPSHOT_DIR = /(?:^|\/)models--([^/]+?)--([^/]+)\/snapshots\/([0-9a-f]{40})$/;
const COMMIT = /^[0-9a-f]{40}$/;
const MAX_DEPTH = 8;
const MAX_ENTRIES = 200_000;
const SKIP = new Set(["node_modules", ".git", "blobs", ".locks", ".no_exist", "refs"]);

async function filesUnder(root: string, maxDepth: number, recursive: boolean): Promise<Array<{ rel: string; full: string }>> {
  const out: Array<{ rel: string; full: string }> = [];
  const walk = async (dir: string, depth: number) => {
    if (depth > maxDepth || out.length > 5000) return;
    for (const d of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const full = join(dir, d.name);
      if (d.isDirectory()) {
        if (recursive && !d.name.startsWith(".")) await walk(full, depth + 1);
        continue;
      }
      if (d.isFile() || d.isSymbolicLink()) out.push({ rel: relative(root, full).split(sep).join("/"), full });
    }
  };
  await walk(root, 0);
  return out;
}

/** Build a model from the files of one folder. Null if it has no safetensors weights. */
async function repoModel(folder: string, dir: string, recursive: boolean, hf?: RepoUpstream): Promise<LocalRepoModel | null> {
  const files: LocalRepoFile[] = [];
  const refused: LocalRepoModel["refused"] = [];
  const indexes: Array<{ path: string; full: string }> = [];
  for (const { rel, full } of await filesUnder(dir, 4, recursive)) {
    const c = classifyFile(rel);
    if (!c.ok) {
      if (c.kind !== "hidden") refused.push({ path: rel, reason: c.reason });
      continue;
    }
    if (c.mediaType !== MEDIA_SAFETENSORS && c.role === "weights") {
      // GGUF files are shared one model at a time (kind "files"), not inside a repo share.
      refused.push({ path: rel, reason: "GGUF files are shared on their own." });
      continue;
    }
    const real = await realpath(full).catch(() => null);
    const st = real ? await stat(real).catch(() => null) : null;
    if (!real || !st?.isFile() || st.size === 0) continue; // dangling link or still downloading
    if (!isWeightsMedia(c.mediaType) && st.size > SMALL_FILE_MAX_BYTES) {
      refused.push({ path: rel, reason: `Unusually large for a ${c.role} file.` });
      continue;
    }
    const blob = basename(real);
    files.push({
      path: rel,
      diskPath: full,
      realPath: real,
      size: st.size,
      mtimeMs: st.mtimeMs,
      sha256: hf && /^[0-9a-f]{64}$/.test(blob) ? blob : null,
      gitOid: hf && /^[0-9a-f]{40}$/.test(blob) ? blob : null,
      mediaType: c.mediaType,
      role: c.role,
    });
    if (rel.endsWith(".safetensors.index.json")) indexes.push({ path: rel, full: real });
  }
  if (!files.some((f) => f.mediaType === MEDIA_SAFETENSORS)) return null;
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  const have = new Set(files.map((f) => f.path));
  const missing: string[] = [];
  for (const ix of indexes) {
    try {
      const map = (JSON.parse(await readFile(ix.full, "utf8")) as { weight_map?: Record<string, unknown> }).weight_map ?? {};
      const prefix = ix.path.includes("/") ? ix.path.slice(0, ix.path.lastIndexOf("/") + 1) : "";
      for (const v of new Set(Object.values(map))) if (typeof v === "string" && !have.has(prefix + v)) missing.push(prefix + v);
    } catch {
      missing.push(ix.path);
    }
  }
  const parentDir = dirname(dir);
  const top = folder.replace(/\/+$/, "");
  const segs = (parentDir !== top && parentDir.startsWith(`${top}/`) ? [basename(parentDir), basename(dir)] : [basename(dir)]).map(
    (x) => x.replace(/[^\w.-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 96) || "model",
  );
  const note = hf ? undefined : await readSourceNote(dir);
  const upstream = hf ?? note;
  const name = upstream ? upstream.repo : segs.join("/");
  return {
    id: `repo:${dir}`,
    name,
    folder,
    dir,
    files,
    refused,
    size: files.reduce((n, f) => n + f.size, 0),
    format: "safetensors",
    source: hf ? "huggingface" : "folder",
    ...(upstream ? { upstream } : {}),
    ...(missing.length ? { incomplete: `missing ${missing.slice(0, 3).join(", ")}${missing.length > 3 ? "…" : ""}` } : {}),
  };
}

/** Find safetensors model repositories in a folder (Hugging Face cache snapshots and plain model folders). */
export async function scanRepoFolder(folder: string): Promise<{ folder: string; exists: boolean; models: LocalRepoModel[] }> {
  const st = await stat(folder).catch(() => null);
  if (!st?.isDirectory()) return { folder, exists: false, models: [] };
  const models: LocalRepoModel[] = [];
  let entries = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || entries > MAX_ENTRIES) return;
    const list = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries += list.length;
    // Pointed straight at one snapshot (…/models--org--name/snapshots/<commit>): the same model the cache scan finds.
    const snapshot = HF_SNAPSHOT_DIR.exec(dir.split(sep).join("/").replace(/\/+$/, ""));
    if (snapshot) {
      const ref = await refFor(dirname(dirname(dir)), snapshot[3]!);
      const m = await repoModel(folder, dir, true, { source: "huggingface", repo: `${snapshot[1]}/${snapshot[2]}`, revision: snapshot[3]!, ...(ref ? { ref } : {}) });
      if (m) models.push(m);
      return;
    }
    const hfRepo = HF_REPO_DIR.exec(basename(dir));
    if (hfRepo) {
      for (const snap of await readdir(join(dir, "snapshots"), { withFileTypes: true }).catch(() => [])) {
        if (!snap.isDirectory() || !COMMIT.test(snap.name)) continue;
        const ref = await refFor(dir, snap.name);
        const m = await repoModel(folder, join(dir, "snapshots", snap.name), true, { source: "huggingface", repo: `${hfRepo[1]}/${hfRepo[2]}`, revision: snap.name, ...(ref ? { ref } : {}) });
        if (m) models.push(m);
      }
      return;
    }
    const names = new Set(list.filter((d) => d.isFile() || d.isSymbolicLink()).map((d) => d.name));
    // A repository this app saved (it leaves SOURCE_NOTE) or a diffusers pipeline (model_index.json) is one model with
    // all its subfolders: the components of an image or video model, sentence-transformers' pooling config, extra
    // weights in original/. Without them, each component folder would show as a model of its own, or none at all.
    if (names.has(SOURCE_NOTE) || names.has("model_index.json")) {
      const m = await repoModel(folder, dir, true);
      if (m) {
        models.push(m);
        return;
      }
    }
    // Any other folder: config.json for transformers-style repos, params.json for Mistral's own format
    // (consolidated-*.safetensors), with the weights next to it. Only its own files: a folder of models isn't one model.
    if ((names.has("config.json") || names.has("params.json")) && [...names].some((n) => n.toLowerCase().endsWith(".safetensors"))) {
      const m = await repoModel(folder, dir, false);
      if (m) {
        models.push(m);
        return; // a model folder: don't look for models inside it
      }
    }
    for (const d of list) {
      if (!d.isDirectory() || d.name.startsWith(".") || SKIP.has(d.name)) continue;
      await walk(join(dir, d.name), depth + 1);
    }
  };
  await walk(folder, 0);
  return { folder, exists: true, models };
}

/** SHA-256 of every file: from the HF blob name, the hash cache, or by hashing (and caching). */
export async function hashRepoFiles(model: LocalRepoModel, cache: HashCache, onProgress?: (done: number, total: number) => void): Promise<RepoFileInput[]> {
  const total = model.size;
  let base = 0;
  const out: RepoFileInput[] = [];
  for (const f of model.files) {
    let sha = f.sha256 ?? cache.get(f);
    if (!sha) {
      sha = await sha256WithProgress(f.realPath, (n) => onProgress?.(base + n, total));
      cache.set(f, sha);
    }
    base += f.size;
    onProgress?.(base, total);
    out.push({ path: f.path, diskPath: f.realPath, size: f.size, sha256: sha });
  }
  await cache.save();
  return out;
}

export function repoHashesKnown(model: LocalRepoModel, cache: HashCache): boolean {
  return model.files.every((f) => f.sha256 ?? cache.get(f));
}
