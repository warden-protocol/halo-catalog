/**
 * Deleting a model from this machine: working out exactly which files go, and removing them.
 *
 * The plan is made first and is the only thing that is ever removed, so what the person is asked
 * to confirm is what happens. Rules:
 *   - Only files inside the model folders (the download folder, the folders added in Settings,
 *     Ollama's models folder) are touched. Anything else is left and named in `kept`.
 *   - A file another model still needs is left: an Ollama layer another model uses, a Hugging Face
 *     cache blob another snapshot links to.
 *   - A link goes; what it points at goes only when it is a Hugging Face cache blob (see above).
 *   - Folders are removed only when they end up empty.
 * How a file is removed is the host's choice: the Mac app moves it to the Trash, a server deletes it.
 */
import { lstat, readdir, readlink, realpath, rm, rmdir, stat, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { blobPath, listLocalModels, manifestPath, parseModelName, readOllamaManifest } from "../../../src/ollama.js";
import { SOURCE_NOTE } from "../../../src/repos.js";

export interface RemovalPlan {
  /** Files (and links) to remove, each with the bytes it frees (0 for a link). */
  remove: Array<{ path: string; bytes: number }>;
  /** What stays, and why, in plain words. */
  kept: Array<{ path: string; why: string }>;
  /** Folders to remove afterwards when they are empty, deepest first. Never one of the model folders themselves. */
  prune: string[];
  /** Seeding links (`sha256-<hex>` in a links folder) to remove first, so a hard link doesn't keep the bytes on disk. */
  links: string[];
}

export function planBytes(plan: RemovalPlan): number {
  return plan.remove.reduce((n, f) => n + f.bytes, 0);
}

/** Is `path` inside `root` (and not the root itself)? Both are compared as given: resolve them first. */
export function isInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** The real path of a file's folder plus its name: where the entry itself lives, whatever it points at. */
async function entryPath(path: string): Promise<string> {
  const dir = await realpath(dirname(path)).catch(() => resolve(dirname(path)));
  return join(dir, basename(path));
}

async function realRoots(roots: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const r of roots) if (r) out.push(await realpath(r).catch(() => resolve(r)));
  return [...new Set(out)];
}

/** The folders from `dir` up to (not including) the model folder it is in, deepest first. */
function parentsWithin(dir: string, roots: string[]): string[] {
  const root = roots.filter((r) => isInside(dir, r)).sort((a, b) => b.length - a.length)[0];
  if (!root) return [];
  const out: string[] = [];
  for (let d = dir; isInside(d, root); d = dirname(d)) out.push(d);
  return out;
}

/** The Hugging Face cache repository folder ("…/models--org--name") a path is in, when it is in one. */
function hfRepoDir(path: string): string | null {
  const parts = path.split(sep);
  const i = parts.findIndex((p, n) => /^models--/.test(p) && (parts[n + 1] === "blobs" || parts[n + 1] === "snapshots"));
  return i < 0 ? null : parts.slice(0, i + 1).join(sep);
}

/** Every link under a Hugging Face cache repository's snapshots, with the blob it resolves to. */
async function snapshotLinks(repoDir: string): Promise<Array<{ link: string; target: string }>> {
  const out: Array<{ link: string; target: string }> = [];
  const walk = async (dir: string): Promise<void> => {
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isSymbolicLink()) out.push({ link: p, target: await realpath(p).catch(async () => resolve(dir, await readlink(p).catch(() => ""))) });
    }
  };
  await walk(join(repoDir, "snapshots"));
  return out;
}

export interface FileToRemove {
  /** Where the entry is (it may be a link). */
  path: string;
  /** The bytes it stands for. */
  realPath: string;
  size: number;
}

/**
 * The plan for model files that sit in folders: a GGUF model's files, or a repository snapshot's.
 * `extras` are small files the app wrote next to them (its source note), removed along with the model.
 */
export async function planFileRemoval(files: FileToRemove[], modelFolders: string[], extras: string[] = []): Promise<RemovalPlan> {
  const roots = await realRoots(modelFolders);
  const plan: RemovalPlan = { remove: [], kept: [], prune: [], links: [] };
  const allowed = (p: string) => roots.some((r) => isInside(p, r));
  const going = new Set<string>();
  const blobs = new Map<string, number>(); // Hugging Face cache blobs these links point at, with their size
  for (const f of files) {
    const entry = await entryPath(f.path);
    const st = await lstat(entry).catch(() => null);
    if (!st) continue; // already gone
    if (!allowed(entry)) {
      plan.kept.push({ path: entry, why: "it is outside your model folders" });
      continue;
    }
    if (going.has(entry)) continue;
    going.add(entry);
    if (!st.isSymbolicLink()) {
      plan.remove.push({ path: entry, bytes: st.size });
      continue;
    }
    plan.remove.push({ path: entry, bytes: 0 });
    const target = await realpath(entry).catch(() => null);
    if (!target) continue;
    const repo = hfRepoDir(target);
    if (repo && dirname(target) === join(repo, "blobs") && allowed(target)) blobs.set(target, (await stat(target).catch(() => null))?.size ?? f.size);
    else plan.kept.push({ path: target, why: "only a link to it is in this model's folder" });
  }
  // A cache blob goes only when no other snapshot of that repository still links to it.
  const byRepo = new Map<string, Array<{ link: string; target: string }>>();
  for (const [blob, bytes] of blobs) {
    const repo = hfRepoDir(blob)!;
    if (!byRepo.has(repo)) byRepo.set(repo, await snapshotLinks(repo));
    const others = byRepo.get(repo)!.filter((l) => l.target === blob && !going.has(l.link));
    if (others.length) plan.kept.push({ path: blob, why: "another download of the same repository still uses it" });
    else plan.remove.push({ path: blob, bytes });
  }
  for (const x of extras) {
    const entry = await entryPath(x);
    const st = await lstat(entry).catch(() => null);
    if (st?.isFile() && allowed(entry) && !going.has(entry)) {
      going.add(entry);
      plan.remove.push({ path: entry, bytes: st.size });
    }
  }
  const dirs = new Set<string>();
  for (const r of plan.remove) for (const d of parentsWithin(dirname(r.path), roots)) dirs.add(d);
  plan.prune = [...dirs].sort((a, b) => b.length - a.length);
  return plan;
}

/** The plan for a model kept by Ollama: its manifest, and the layers no other model uses. */
export async function planOllamaRemoval(root: string, name: string): Promise<RemovalPlan> {
  const [realRoot] = await realRoots([root]);
  const plan: RemovalPlan = { remove: [], kept: [], prune: [], links: [] };
  const ref = parseModelName(name);
  const { manifest } = await readOllamaManifest(root, ref);
  const inUse = new Set<string>();
  for (const other of await listLocalModels(root)) {
    if (other.name === name) continue;
    const m = await readOllamaManifest(root, other.ref).then((r) => r.manifest, () => null);
    for (const l of m ? [m.config, ...m.layers] : []) inUse.add(l.digest);
  }
  const file = await entryPath(manifestPath(root, ref));
  if (isInside(file, realRoot!)) plan.remove.push({ path: file, bytes: (await stat(file).catch(() => null))?.size ?? 0 });
  let shared = 0;
  const seen = new Set<string>();
  for (const l of [manifest.config, ...manifest.layers]) {
    if (seen.has(l.digest)) continue;
    seen.add(l.digest);
    if (inUse.has(l.digest)) {
      shared++;
      continue;
    }
    const blob = await entryPath(blobPath(root, l.digest));
    const st = await lstat(blob).catch(() => null);
    if (st?.isFile() && isInside(blob, realRoot!)) plan.remove.push({ path: blob, bytes: st.size });
  }
  if (shared) plan.kept.push({ path: join(realRoot!, "blobs"), why: `${shared} ${shared === 1 ? "part is" : "parts are"} also used by another model in Ollama` });
  // The manifest's own folders ("…/library/<model>") go when empty; never Ollama's "manifests" or "blobs" folders.
  const stop = join(realRoot!, "manifests");
  for (let d = dirname(file); isInside(d, stop); d = dirname(d)) plan.prune.push(d);
  return plan;
}

/**
 * Carry a plan out. Seeding links first (a hard link would keep the bytes), then the files, then
 * the folders left empty. Returns what was removed; a file that can't be removed is an error, and
 * what was removed before it stays removed.
 */
export async function executeRemoval(plan: RemovalPlan, removeFile: (path: string) => Promise<void>): Promise<{ removed: number; bytes: number }> {
  for (const link of plan.links) await unlink(link).catch(() => undefined);
  let removed = 0;
  let bytes = 0;
  for (const f of plan.remove) {
    if (!(await lstat(f.path).catch(() => null))) continue;
    await removeFile(f.path);
    removed++;
    bytes += f.bytes;
  }
  for (const dir of plan.prune) {
    const left = await readdir(dir).catch(() => null);
    if (!left) continue;
    // What the Finder and this app leave behind doesn't keep a folder alive.
    const litter = left.filter((n) => n === ".DS_Store" || n === SOURCE_NOTE);
    if (litter.length !== left.length) {
      // A Hugging Face cache repository with no snapshot left is only bookkeeping: its refs and its empty blobs folder.
      if (/^models--/.test(basename(dir)) && !left.includes("snapshots")) {
        const blobsLeft = await readdir(join(dir, "blobs")).catch(() => [] as string[]);
        if (blobsLeft.length === 0 && left.every((n) => ["refs", "blobs", ".no_exist", ".DS_Store"].includes(n))) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
      continue;
    }
    for (const n of litter) await unlink(join(dir, n)).catch(() => undefined);
    await rmdir(dir).catch(() => undefined);
  }
  return { removed, bytes };
}

/**
 * The seeding links of a file: `sha256-<hex>` in each links folder, when it is a link to (or a
 * hard link of) that very file. Looked up before the file is removed.
 */
export async function seedingLinksOf(realPath: string, sha256: string | null, linkDirs: string[]): Promise<string[]> {
  if (!sha256) return [];
  const file = await stat(realPath).catch(() => null);
  const out: string[] = [];
  for (const dir of new Set(linkDirs)) {
    const link = join(dir, `sha256-${sha256}`);
    const st = await lstat(link).catch(() => null);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      const to = await realpath(link).catch(() => null);
      if (!to || to === (await realpath(realPath).catch(() => realPath))) out.push(link);
    } else if (file && st.ino === file.ino && st.dev === file.dev) out.push(link);
  }
  return out;
}
