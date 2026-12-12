import { copyFile, mkdir, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { sha256File } from "./hash.js";
import { GGUF_FILE_NAME } from "./manifest.js";
import { installGgufIntoOllama, type OllamaGgufConfig } from "./ollama.js";

/**
 * Where a downloaded plain-GGUF model goes. Installing into Ollama is the default and does
 * not need Ollama to be running; a folder keeps the original file names (LM Studio,
 * llama.cpp and others can load it from there).
 */
export type InstallTarget = { kind: "ollama"; root: string } | { kind: "folder"; dir: string };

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
  /** Ollama model name, or the folder the files are in. */
  where: string;
  /** "ollama run <name>" for an Ollama install. */
  runCommand?: string;
  config?: OllamaGgufConfig;
}

/** Staging folder on the same disk as the target, so finished files are moved, not copied. */
export function stagingDir(target: InstallTarget): string {
  return target.kind === "ollama" ? join(target.root, ".halo-staging") : join(target.dir, ".halo-downloads");
}

export async function installGgufFiles(files: VerifiedGgufFile[], name: string, target: InstallTarget): Promise<InstallResult> {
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
