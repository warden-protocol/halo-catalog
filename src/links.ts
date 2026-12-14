import { link as hardLink, lstat, mkdir, readdir, readlink, stat, symlink, unlink } from "node:fs/promises";
import { join, parse } from "node:path";

/**
 * Pointing one path at a file that lives somewhere else, without copying it.
 *
 * A symlink is the first choice. On Windows, though, a normal user can only make one with
 * Developer Mode turned on, so there a hard link is made instead: NTFS allows those without any
 * special right, as long as both names are on the same drive. A hard link is a second name for
 * the same bytes, not a pointer, so two things differ from a symlink:
 *   - it can't cross drives: for seeding, the link then goes in a folder on the file's own drive;
 *   - deleting the original no longer frees the space while the link exists, so links whose
 *     original is gone are pruned (pruneLinks).
 */

/** The file system calls used here; tests swap them to act like Windows without Developer Mode. */
export interface LinkOps {
  symlink: (target: string, path: string) => Promise<void>;
  link: (existing: string, path: string) => Promise<void>;
}

export const fsLinkOps: LinkOps = { symlink: (t, p) => symlink(t, p), link: (e, p) => hardLink(e, p) };

function code(err: unknown): string {
  return String((err as { code?: unknown })?.code ?? "");
}

/** Both paths name the same file on disk (the same bytes, through a hard link or not). */
export async function sameFile(a: string, b: string): Promise<boolean> {
  const [sa, sb] = await Promise.all([stat(a, { bigint: true }).catch(() => null), stat(b, { bigint: true }).catch(() => null)]);
  return !!sa && !!sb && sa.dev === sb.dev && sa.ino === sb.ino && sa.ino !== 0n;
}

/** `path` already reaches `realPath`, through a symlink to `target` or as a hard link. */
async function linkedAlready(path: string, target: string, realPath: string): Promise<boolean> {
  const current = await readlink(path).catch(() => null);
  if (current !== null) return current === target;
  return sameFile(path, realPath);
}

async function clear(path: string): Promise<void> {
  if (await lstat(path).catch(() => null)) await unlink(path).catch(() => undefined);
}

export class LinkError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

/**
 * Make `path` reach `realPath`: a symlink to `target` (which may be relative to path's folder),
 * else a hard link to `realPath`. Nothing is done when it already does. Throws a LinkError with
 * code "EXDEV" when only a hard link could work and the two are on different drives.
 */
export async function placeLink(path: string, target: string, realPath: string, ops: LinkOps = fsLinkOps): Promise<"symlink" | "hardlink" | "exists"> {
  if (await linkedAlready(path, target, realPath)) return "exists";
  await clear(path);
  let symlinkErr: unknown;
  try {
    await ops.symlink(target, path);
    return "symlink";
  } catch (err) {
    symlinkErr = err;
  }
  try {
    await ops.link(realPath, path);
    return "hardlink";
  } catch (err) {
    const c = code(err);
    if (c === "EXDEV") throw new LinkError(`${realPath} is on another drive than ${path}, and a link to it can't be made across drives`, "EXDEV");
    throw new LinkError(
      `can't link ${path} to ${realPath} (symlink: ${code(symlinkErr) || (symlinkErr as Error)?.message}; hard link: ${c || (err as Error)?.message}). ` +
        (process.platform === "win32"
          ? "The drive may be FAT32 or exFAT, which allow neither: keep models on an NTFS drive, or turn on Developer Mode in Windows Settings."
          : "The folder may be on a file system that allows no links."),
      c || "ELINK",
    );
  }
}

/** For seeding: where links go when the file is on another drive than the usual link folder. */
export function driveLinkDir(realPath: string): string {
  return join(parse(realPath).root, ".halo-catalog-seed-links");
}

const SEED_LINK = /^sha256-[0-9a-f]{64}$/;

/**
 * Remove seeding links that no longer reach anything: a symlink whose file is gone, or a hard
 * link that is the last name left for its bytes (the model was deleted where it came from, and
 * only this link kept the space in use). Only "sha256-<hex>" entries are touched.
 */
export async function pruneLinks(dir: string): Promise<number> {
  const names = await readdir(dir).catch(() => [] as string[]);
  let removed = 0;
  for (const name of names) {
    if (!SEED_LINK.test(name)) continue;
    const path = join(dir, name);
    const l = await lstat(path).catch(() => null);
    if (!l) continue;
    const gone = l.isSymbolicLink() ? !(await stat(path).catch(() => null)) : l.isFile() && l.nlink === 1;
    if (gone && (await unlink(path).then(() => true).catch(() => false))) removed++;
  }
  return removed;
}

const pruned = new Set<string>();

/** pruneLinks once per folder for the life of the process. */
export async function pruneLinksOnce(dir: string): Promise<void> {
  if (pruned.has(dir)) return;
  pruned.add(dir);
  await pruneLinks(dir).catch(() => undefined);
}
