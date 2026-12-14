import { createHash } from "node:crypto";
import { writeFileAtomic } from "./atomic.js";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fsLinkOps, placeLink, type LinkOps } from "./links.js";
import { checkRelativePath } from "./safety.js";

/**
 * The Hugging Face cache, laid out exactly like huggingface_hub does, so transformers, vLLM,
 * MLX, LM Studio and anything else built on it find the model without downloading it again:
 *
 *   <cache>/models--<org>--<name>/blobs/<etag>                  the bytes
 *   <cache>/models--<org>--<name>/snapshots/<commit>/<path>     relative symlink to ../../blobs/<etag> (a hard link where symlinks are not allowed)
 *   <cache>/models--<org>--<name>/refs/<branch>                 the commit, no newline
 *
 * The etag is the file's SHA-256 for Git LFS files and its git blob id (sha1) otherwise,
 * which is what huggingface_hub compares against when it checks for updates.
 */

/** HF_HUB_CACHE, else $HF_HOME/hub, else ~/.cache/huggingface/hub. */
export function hfHubCache(home = homedir()): string {
  return process.env.HF_HUB_CACHE || join(process.env.HF_HOME || join(home, ".cache", "huggingface"), "hub");
}

const HF_REPO = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;

export function hfRepoFolderName(repo: string): string {
  if (!HF_REPO.test(repo)) throw new Error(`not a Hugging Face repo name: ${repo}`);
  return `models--${repo.split("/").join("--")}`;
}

export interface HfCacheFile {
  /** Path inside the repo. */
  path: string;
  size: number;
  sha256: string;
  /** Stored with Git LFS upstream: named by SHA-256 in blobs/. Otherwise by git blob id. */
  lfs: boolean;
  /** Known git blob id (computed from the file when missing and not LFS). */
  gitOid?: string;
  /** A hash-verified file on disk. */
  src: string;
  /** Copy instead of move (the file belongs somewhere else, e.g. an Ollama blob we reuse). */
  keepSource?: boolean;
}

/** Big binary files are stored with Git LFS on the Hub; small text files are not. A guess for files that didn't come from the Hub. */
export function guessLfs(path: string, size: number): boolean {
  return /\.(safetensors|gguf|model|tiktoken)$/i.test(path) || size > 10 * 1024 * 1024;
}

async function gitOidOfFile(path: string, size: number): Promise<string> {
  const h = createHash("sha1").update(`blob ${size}\0`);
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}

export interface HfCacheInstallOptions {
  /** Branch or tag to point at the commit (e.g. "main"). */
  ref?: string;
  /** Replace an existing ref that points elsewhere (true after a fresh download from the Hub). */
  overwriteRef?: boolean;
}

/** Put verified files into the cache layout. Returns the snapshot folder. */
export async function installIntoHfCache(cache: string, repo: string, commit: string, files: HfCacheFile[], opts: HfCacheInstallOptions = {}, ops: LinkOps = fsLinkOps): Promise<string> {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error("the Hugging Face cache needs a 40-hex commit");
  const repoDir = join(cache, hfRepoFolderName(repo));
  const snapshot = join(repoDir, "snapshots", commit);
  await mkdir(join(repoDir, "blobs"), { recursive: true });
  for (const f of files) {
    checkRelativePath(f.path);
    const etag = f.lfs ? f.sha256 : (f.gitOid ?? (await gitOidOfFile(f.src, f.size)));
    const blob = join(repoDir, "blobs", etag);
    if ((await stat(blob).catch(() => null))?.size !== f.size) {
      if (f.keepSource) {
        await copyFile(f.src, `${blob}.incomplete`);
        await rename(`${blob}.incomplete`, blob);
      } else {
        await rename(f.src, blob).catch(async () => {
          await copyFile(f.src, `${blob}.incomplete`);
          await rename(`${blob}.incomplete`, blob);
          await unlink(f.src).catch(() => undefined);
        });
      }
    } else if (!f.keepSource && f.src !== blob) {
      await unlink(f.src).catch(() => undefined);
    }
    const link = join(snapshot, ...f.path.split("/"));
    await mkdir(dirname(link), { recursive: true });
    const target = relative(dirname(link), blob);
    // A relative symlink, as huggingface_hub makes; a hard link to the blob where symlinks need
    // rights the user doesn't have (Windows without Developer Mode). Same folder tree, same drive.
    await placeLink(link, target, blob, ops);
  }
  if (opts.ref) {
    if (!/^[\w.\-/]{1,100}$/.test(opts.ref) || opts.ref.includes("..")) throw new Error("bad ref name");
    const refFile = join(repoDir, "refs", ...opts.ref.split("/"));
    const existing = await readFile(refFile, "utf8").catch(() => null);
    if (existing === null || (opts.overwriteRef && existing.trim() !== commit)) {
      await mkdir(dirname(refFile), { recursive: true });
      await writeFileAtomic(refFile, commit);
    }
  }
  return snapshot;
}
