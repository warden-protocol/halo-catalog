import { copyFile, mkdir, readdir, rename, rmdir, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sha256File } from "./hash.js";
import { GGUF_FILE_NAME } from "./manifest.js";
import { installGgufIntoOllama, type OllamaGgufConfig } from "./ollama.js";
import { checkRelativePath } from "./safety.js";

/**
 * Where a downloaded model goes:
 *   - "ollama": the Ollama models folder (GGUF models; Ollama doesn't need to be running);
 *   - "hf-cache": the Hugging Face cache, in huggingface_hub's own layout (transformers, vLLM,
 *     MLX, LM Studio and others find it there);
 *   - "folder": any folder, keeping the original file names and relative paths.
 */
export type InstallTarget = { kind: "ollama"; root: string } | { kind: "hf-cache"; cache: string } | { kind: "folder"; dir: string };

export interface VerifiedGgufFile {
  fileName: string;
  sha256: string;
  size: number;
  mediaType: string;
  /** Hash-verified file on disk (usually in a staging folder). */
  path: string;
  /** The file belongs somewhere else (e.g. an Ollama blob we reuse): copy it, never move it. */
  keepSource?: boolean;
}

export interface InstallResult {
  target: InstallTarget["kind"];
  /** Ollama model name, or the folder the files are in (for the Hugging Face cache: the snapshot folder). */
  where: string;
  /** "ollama run <name>" for an Ollama install. */
  runCommand?: string;
  config?: OllamaGgufConfig;
}

/** Staging folder on the same disk as the target, so finished files are moved, not copied. */
export function stagingDir(target: InstallTarget): string {
  if (target.kind === "ollama") return join(target.root, ".halo-staging");
  if (target.kind === "hf-cache") return join(target.cache, ".halo-staging");
  return join(target.dir, ".halo-downloads");
}

/** Remove the staging folder if nothing is left in it. */
export async function cleanStaging(target: InstallTarget): Promise<void> {
  const dir = stagingDir(target);
  if ((await readdir(dir).catch(() => ["x"])).length === 0) await rmdir(dir).catch(() => undefined);
}

export interface VerifiedRepoFile {
  /** Relative path to install at. */
  path: string;
  sha256: string;
  size: number;
  /** Hash-verified file on disk. */
  src: string;
  keepSource?: boolean;
}

/** Place verified files under `dir` at their relative paths (moved from staging, or copied when keepSource). */
export async function installRepoFolder(files: VerifiedRepoFile[], dir: string): Promise<string> {
  for (const f of files) checkRelativePath(f.path);
  await mkdir(dir, { recursive: true });
  for (const f of files) {
    const dest = join(dir, ...f.path.split("/"));
    await mkdir(dirname(dest), { recursive: true });
    const existing = await stat(dest).catch(() => null);
    if (existing) {
      if (existing.size === f.size && (await sha256File(dest)) === f.sha256) {
        if (f.src !== dest && !f.keepSource) await unlink(f.src).catch(() => undefined);
        continue;
      }
      throw new Error(`a different file named ${f.path} is already in ${dir}`);
    }
    if (f.keepSource) {
      await copyFile(f.src, `${dest}.halo-tmp`);
      await rename(`${dest}.halo-tmp`, dest);
      continue;
    }
    await rename(f.src, dest).catch(async () => {
      await copyFile(f.src, dest);
      await unlink(f.src).catch(() => undefined);
    });
  }
  return dir;
}

/** A folder name for a repo saved into a user folder: "Qwen2.5-0.5B-Instruct" for "Qwen/Qwen2.5-0.5B-Instruct". */
export function repoFolderName(repo: string): string {
  const last = repo.split("/").filter(Boolean).at(-1) ?? "model";
  return last.replace(/[^\w.-]/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 120) || "model";
}

export async function installGgufFiles(files: VerifiedGgufFile[], name: string, target: InstallTarget): Promise<InstallResult> {
  if (target.kind === "hf-cache") throw new Error("GGUF files go into the Hugging Face cache with their repo and commit (installIntoHfCache)");
  if (target.kind === "ollama") {
    // Blobs already in place are skipped; files that live elsewhere are copied, never moved.
    const { config } = await installGgufIntoOllama(target.root, name, files, { move: !files.some((f) => f.keepSource) });
    return { target: "ollama", where: name, runCommand: `ollama run ${name}`, config };
  }
  await mkdir(target.dir, { recursive: true });
  for (const f of files) {
    if (!GGUF_FILE_NAME.test(f.fileName)) throw new Error(`unsafe file name: ${f.fileName}`);
    const dest = join(target.dir, f.fileName);
    const existing = await stat(dest).catch(() => null);
    if (existing) {
      if (existing.size === f.size && (await sha256File(dest)) === f.sha256) {
        if (f.path !== dest && !f.keepSource) await unlink(f.path).catch(() => undefined);
        continue;
      }
      throw new Error(`a different file named ${f.fileName} is already in ${target.dir}`);
    }
    if (f.keepSource) {
      const tmp = `${dest}.halo-tmp`;
      await copyFile(f.path, tmp);
      await rename(tmp, dest);
      continue;
    }
    await rename(f.path, dest).catch(async () => {
      await copyFile(f.path, dest);
      await unlink(f.path).catch(() => undefined);
    });
  }
  return { target: "folder", where: target.dir };
}
