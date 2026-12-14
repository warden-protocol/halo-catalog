import { createHash } from "node:crypto";
import { writeFileAtomic } from "./atomic.js";
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { groupGgufFiles, ggufModelName, isGgufFile, type NamedGgufFile } from "./gguf.js";
import type { GgufFileInput } from "./manifest.js";
import { driveLinkDir, fsLinkOps, LinkError, placeLink, pruneLinksOnce, type LinkOps } from "./links.js";
import { MEDIA_MODEL, MEDIA_PROJECTOR } from "./ollama.js";

/**
 * Plain GGUF files outside Ollama: LM Studio's models folder, the Hugging Face cache, or
 * any folder the user adds. Files are shared where they are (never copied); the torrent
 * engine reaches them through a "sha256-<hex>" link (see linkForSeeding).
 */

export interface LocalGgufFile {
  fileName: string; // the name it is shared under
  path: string; // where it was found (may be a symlink, e.g. in an HF snapshot)
  realPath: string; // the actual bytes
  size: number;
  mtimeMs: number;
  /** Known without hashing: the Hugging Face cache names LFS blobs by their SHA-256. */
  sha256: string | null;
  mediaType: typeof MEDIA_MODEL | typeof MEDIA_PROJECTOR;
}

export interface LocalGgufModel {
  /** Stable id: "gguf:" + the real path of the first weights file. */
  id: string;
  stem: string;
  /** The configured folder it was found in. */
  folder: string;
  /** The directory holding the files. */
  dir: string;
  files: LocalGgufFile[]; // weights in load order, then projectors
  size: number;
  split: boolean;
  source: "huggingface" | "folder";
  /** Hugging Face repo + commit, when found in the HF cache. */
  upstream?: { repo: string; commit: string };
  /** Ollama name it would install as. */
  suggestedName: string;
}

export interface IncompleteGgufSet {
  dir: string;
  stem: string;
  have: number;
  expected: number;
}

export interface FolderScan {
  folder: string;
  exists: boolean;
  models: LocalGgufModel[];
  incomplete: IncompleteGgufSet[];
}

const HF_SNAPSHOT = /(?:^|\/)models--([^/]+?)--([^/]+)\/snapshots\/([0-9a-f]{40})\/(.+)$/;
const SKIP_DIRS = new Set(["node_modules", ".git", "blobs", ".locks", ".no_exist"]);
const MAX_DEPTH = 10;
const MAX_ENTRIES = 200_000;

interface Found extends NamedGgufFile {
  path: string;
  realPath: string;
  mtimeMs: number;
  sha256: string | null;
  hf?: { repo: string; commit: string };
}

/** Folders that commonly hold GGUF files on this machine and exist. */
export async function detectModelFolders(home = homedir()): Promise<Array<{ path: string; label: string }>> {
  const candidates = [
    { path: join(home, ".lmstudio", "models"), label: "LM Studio" },
    { path: join(home, ".cache", "lm-studio", "models"), label: "LM Studio (older versions)" },
    { path: process.env.HF_HUB_CACHE || join(process.env.HF_HOME || join(home, ".cache", "huggingface"), "hub"), label: "Hugging Face downloads" },
  ];
  const out: Array<{ path: string; label: string }> = [];
  for (const c of candidates) if ((await stat(c.path).catch(() => null))?.isDirectory()) out.push(c);
  return out;
}

/** Recursively find complete GGUF models in a folder. Symlinked files are followed; symlinked folders are not. */
export async function scanGgufFolder(folder: string): Promise<FolderScan> {
  const st = await stat(folder).catch(() => null);
  if (!st?.isDirectory()) return { folder, exists: false, models: [], incomplete: [] };
  const found: Found[] = [];
  let entries = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || entries > MAX_ENTRIES) return;
    const list = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const d of list) {
      if (++entries > MAX_ENTRIES) return;
      const full = join(dir, d.name);
      if (d.isDirectory()) {
        if (d.name.startsWith(".") || SKIP_DIRS.has(d.name)) continue;
        await walk(full, depth + 1);
        continue;
      }
      if (!/\.gguf$/i.test(d.name) || d.name.startsWith(".")) continue;
      if (!d.isFile() && !d.isSymbolicLink()) continue;
      const real = await realpath(full).catch(() => null);
      const rs = real ? await stat(real).catch(() => null) : null;
      if (!real || !rs?.isFile() || rs.size === 0) continue; // dangling link, or still downloading into an empty file
      const rel = relative(folder, full).split(sep).join("/");
      // Matched on the whole path, so a scan that starts inside a snapshot still knows the repo and commit.
      const hf = HF_SNAPSHOT.exec(full.split(sep).join("/"));
      const blobName = basename(real);
      found.push({
        rel,
        size: rs.size,
        path: full,
        realPath: real,
        mtimeMs: rs.mtimeMs,
        sha256: hf && /^[0-9a-f]{64}$/.test(blobName) ? blobName : null,
        ...(hf ? { hf: { repo: `${hf[1]}/${hf[2]}`, commit: hf[3]! } } : {}),
      });
    }
  };
  await walk(folder, 0);

  const models: LocalGgufModel[] = [];
  const incomplete: IncompleteGgufSet[] = [];
  const seen = new Set<string>();
  for (const g of groupGgufFiles(found)) {
    const dir = g.dir ? join(folder, ...g.dir.split("/")) : folder;
    if (g.incomplete) {
      incomplete.push({ dir, stem: g.stem, have: g.incomplete.have, expected: g.incomplete.expected });
      continue;
    }
    const all = [...g.weights, ...g.projectors];
    const key = g.weights.map((f) => f.realPath).join("\n");
    if (seen.has(key)) continue; // the same bytes reachable twice (e.g. two HF snapshots)
    let ok = true;
    for (const f of all) if (!(await isGgufFile(f.realPath))) ok = false;
    if (!ok) continue;
    seen.add(key);
    const hf = g.weights[0]!.hf;
    const files: LocalGgufFile[] = all.map((f) => ({
      fileName: basename(f.rel),
      path: f.path,
      realPath: f.realPath,
      size: f.size,
      mtimeMs: f.mtimeMs,
      sha256: f.sha256,
      mediaType: g.projectors.includes(f) ? MEDIA_PROJECTOR : MEDIA_MODEL,
    }));
    models.push({
      id: `gguf:${g.weights[0]!.realPath}`,
      stem: g.stem,
      folder,
      dir,
      files,
      size: files.reduce((n, f) => n + f.size, 0),
      split: g.split,
      source: hf ? "huggingface" : "folder",
      ...(hf ? { upstream: hf } : {}),
      suggestedName: ggufModelName(g.stem, hf?.repo),
    });
  }
  return { folder, exists: true, models, incomplete };
}

// ── Hashing with a cache ──────────────────────────────────────────────────────

interface CacheRow {
  size: number;
  mtimeMs: number;
  sha256: string;
}

/** SHA-256 per real path, invalidated by size or modification time. Persisted as JSON. */
export class HashCache {
  private rows: Record<string, CacheRow> = {};
  private dirty = false;

  constructor(private readonly file: string | null) {}

  async load(): Promise<this> {
    if (!this.file) return this;
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8")) as Record<string, CacheRow>;
      if (raw && typeof raw === "object") this.rows = raw;
    } catch {
      this.rows = {};
    }
    return this;
  }

  get(f: Pick<LocalGgufFile, "realPath" | "size" | "mtimeMs">): string | null {
    const r = this.rows[f.realPath];
    return r && r.size === f.size && r.mtimeMs === f.mtimeMs && /^[0-9a-f]{64}$/.test(r.sha256) ? r.sha256 : null;
  }

  set(f: Pick<LocalGgufFile, "realPath" | "size" | "mtimeMs">, sha256: string): void {
    this.rows[f.realPath] = { size: f.size, mtimeMs: f.mtimeMs, sha256 };
    this.dirty = true;
  }

  async save(): Promise<void> {
    if (!this.file || !this.dirty) return;
    await mkdir(dirname(this.file), { recursive: true });
    this.dirty = false;
    try {
      await writeFileAtomic(this.file, JSON.stringify(this.rows));
    } catch (err) {
      this.dirty = true;
      throw err;
    }
  }
}

/** Streaming SHA-256 with progress (bytes hashed so far). */
export async function sha256WithProgress(path: string, onBytes?: (n: number) => void, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  let n = 0;
  for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 })) {
    if (signal?.aborted) throw new Error("cancelled");
    hash.update(chunk as Buffer);
    n += (chunk as Buffer).length;
    onBytes?.(n);
  }
  return hash.digest("hex");
}

/** The SHA-256 of every file, from the HF blob name, the cache, or by hashing (and caching). */
export async function hashModelFiles(
  model: LocalGgufModel,
  cache: HashCache,
  onProgress?: (done: number, total: number) => void,
): Promise<GgufFileInput[]> {
  const total = model.size;
  let base = 0;
  const out: GgufFileInput[] = [];
  for (const f of model.files) {
    let sha = f.sha256 ?? cache.get(f);
    if (!sha) {
      sha = await sha256WithProgress(f.realPath, (n) => onProgress?.(base + n, total));
      cache.set(f, sha);
    }
    base += f.size;
    onProgress?.(base, total);
    out.push({ fileName: f.fileName, path: f.realPath, size: f.size, mediaType: f.mediaType, sha256: sha });
  }
  await cache.save();
  return out;
}

/** True if every file's hash is known without reading the file. */
export function hashesKnown(model: LocalGgufModel, cache: HashCache): boolean {
  return model.files.every((f) => f.sha256 ?? cache.get(f));
}

/**
 * Make a file reachable as `<dir>/sha256-<hex>` so any torrent engine seeds it in place
 * (torrents are named after the hash). A link, never a copy: a symlink, or a hard link where
 * symlinks need rights the user doesn't have (Windows without Developer Mode; see links.ts).
 * Returns the folder the link is in: linkDir, or a folder on the file's own drive when only a
 * hard link works and the file is on another drive.
 */
export async function linkForSeeding(linkDir: string, realPath: string, sha256: string, ops: LinkOps = fsLinkOps, otherDrive = driveLinkDir): Promise<string> {
  const name = `sha256-${sha256}`;
  await mkdir(linkDir, { recursive: true });
  await pruneLinksOnce(linkDir);
  try {
    await placeLink(join(linkDir, name), realPath, realPath, ops);
    return linkDir;
  } catch (err) {
    if (!(err instanceof LinkError && err.code === "EXDEV")) throw err;
  }
  const dir = otherDrive(realPath);
  await mkdir(dir, { recursive: true });
  await pruneLinksOnce(dir);
  await placeLink(join(dir, name), realPath, realPath, ops);
  return dir;
}
