import { copyFile, mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { sha256File } from "./hash.js";
import { GGUF_FILE_NAME } from "./manifest.js";
import { ollamaSafe } from "./gguf.js";
import { installGgufIntoOllama, MEDIA_MODEL, MEDIA_PROJECTOR, type OllamaGgufConfig } from "./ollama.js";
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

// ── An Ollama model as plain files ─────────────────────────────────────────

/** One verified layer of an Ollama model, on disk. */
export interface OllamaLayerFile {
  mediaType: string;
  sha256: string;
  size: number;
  path: string;
  /** The file belongs somewhere else (an Ollama blob we reuse): copy it, never move it. */
  keepSource?: boolean;
}

const MEDIA_ADAPTER = "application/vnd.ollama.image.adapter";
const MEDIA_TEMPLATE = "application/vnd.ollama.image.template";
const MEDIA_SYSTEM = "application/vnd.ollama.image.system";
const MEDIA_PARAMS = "application/vnd.ollama.image.params";
const MEDIA_LICENSE = "application/vnd.ollama.image.license";
const MEDIA_MESSAGES = "application/vnd.ollama.image.messages";

/** The file stem an Ollama model is saved under: "llama3.2-3b" for llama3.2:3b. */
export function ollamaFileStem(model: string, tag: string): string {
  return `${ollamaSafe(model)}-${ollamaSafe(tag)}`;
}

/** A value a Modelfile can't hold without changing its meaning. The model is not saved as files; nothing is written. */
export class ModelfileError extends Error {}

/**
 * A Modelfile value in triple quotes (Ollama's multi-line form). The format has no way to escape
 * a quote inside one: the value ends at the first run of three quotes, and whatever follows is
 * read as new instructions (FROM, ADAPTER, SYSTEM …). So a value that contains three quotes in
 * a row, or begins or ends with a quote (which would join the delimiters), or holds a NUL, is
 * refused outright rather than written in a form that reads as something else.
 */
export function modelfileQuoted(text: string, what: string): string {
  if (text.includes('"""') || text.startsWith('"') || text.endsWith('"') || text.includes("\0")) {
    throw new ModelfileError(
      `This model's ${what} contains text a Modelfile can't hold safely (three quotes in a row, a quote at its very start or end, or a NUL), so it wasn't saved as files. Install it into Ollama instead; it works there unchanged.`,
    );
  }
  return `"""${text}"""`;
}

/** One PARAMETER line, or null for a value that isn't a plain number, boolean or string. */
export function modelfileParam(key: string, v: unknown): string | null {
  if (!/^[a-z_]{1,64}$/i.test(key)) return null;
  if (typeof v === "number") return Number.isFinite(v) ? `PARAMETER ${key} ${v}` : null;
  if (typeof v === "boolean") return `PARAMETER ${key} ${v}`;
  if (typeof v !== "string") return null;
  // In plain double quotes, as Ollama writes them, when the value has no quote, backslash or control character;
  // anything else goes in triple quotes, which have no escapes (see modelfileQuoted).
  if (!/["\\\u0000-\u001f\u007f]/.test(v)) return `PARAMETER ${key} "${v}"`;
  return `PARAMETER ${key} ${modelfileQuoted(v, `"${key}" setting`)}`;
}

/**
 * Save an Ollama model (Ollama library or shared) as files any app can open: the GGUF weights
 * and projector under readable names, plus a Modelfile that keeps Ollama's chat template,
 * system prompt, parameters and licence, so nothing is lost and `ollama create <name> -f
 * Modelfile` rebuilds the same model later. The chat template is also written on its own
 * (<stem>.template) for other tools. Ollama itself isn't needed. Small layers are read from
 * disk (they are capped at 1 MiB by the layer policy); the config layer is Ollama's own and is
 * dropped.
 */
export async function installOllamaAsFiles(
  ref: { model: string; tag: string },
  ollamaName: string,
  layers: OllamaLayerFile[],
  dir: string,
): Promise<{ where: string; files: Array<VerifiedGgufFile & { diskPath: string }>; extras: string[] }> {
  const stem = ollamaFileStem(ref.model, ref.tag);
  const weights = layers.filter((l) => l.mediaType === MEDIA_MODEL);
  const projectors = layers.filter((l) => l.mediaType === MEDIA_PROJECTOR);
  const adapters = layers.filter((l) => l.mediaType === MEDIA_ADAPTER);
  if (!weights.length) throw new Error("the model has no GGUF weights");
  const name = (i: number, n: number, base: string) => (n > 1 ? `${base}-${String(i + 1).padStart(5, "0")}-of-${String(n).padStart(5, "0")}.gguf` : `${base}.gguf`);
  const ggufs: VerifiedGgufFile[] = [
    ...weights.map((l, i) => ({ fileName: name(i, weights.length, stem), sha256: l.sha256, size: l.size, mediaType: MEDIA_MODEL, path: l.path, keepSource: l.keepSource })),
    ...projectors.map((l, i) => ({ fileName: `mmproj-${stem}${projectors.length > 1 ? `-${i + 1}` : ""}.gguf`, sha256: l.sha256, size: l.size, mediaType: MEDIA_PROJECTOR, path: l.path, keepSource: l.keepSource })),
    ...adapters.map((l, i) => ({ fileName: `adapter-${stem}${adapters.length > 1 ? `-${i + 1}` : ""}.gguf`, sha256: l.sha256, size: l.size, mediaType: MEDIA_ADAPTER, path: l.path, keepSource: l.keepSource })),
  ];
  const text = async (mediaType: string) => {
    const l = layers.find((x) => x.mediaType === mediaType);
    return l ? (await readFile(l.path, "utf8")).slice(0, 1024 * 1024) : null;
  };
  const template = await text(MEDIA_TEMPLATE);
  const system = await text(MEDIA_SYSTEM);
  const license = await text(MEDIA_LICENSE);
  const paramsRaw = await text(MEDIA_PARAMS);
  const messagesRaw = await text(MEDIA_MESSAGES);

  // The Modelfile is worked out before anything is moved: a value it can't hold safely stops the save with nothing written.
  const lines = [`# ${ollamaName}, saved by Halo Catalog. To use it in Ollama: ollama create ${ollamaName} -f Modelfile`, `FROM ./${ggufs[0]!.fileName}`];
  for (const g of ggufs.filter((x) => x.mediaType === MEDIA_PROJECTOR)) lines.push(`FROM ./${g.fileName}`);
  for (const g of ggufs.filter((x) => x.mediaType === MEDIA_ADAPTER)) lines.push(`ADAPTER ./${g.fileName}`);
  if (template !== null) lines.push(`TEMPLATE ${modelfileQuoted(template, "chat template")}`);
  if (system !== null) lines.push(`SYSTEM ${modelfileQuoted(system, "system prompt")}`);
  if (paramsRaw !== null) {
    try {
      for (const [k, v] of Object.entries(JSON.parse(paramsRaw) as Record<string, unknown>)) {
        for (const item of Array.isArray(v) ? v : [v]) {
          const line = modelfileParam(k, item);
          if (line) lines.push(line);
        }
      }
    } catch (err) {
      if (err instanceof ModelfileError) throw err;
      // Unreadable params are left out; the model still loads.
    }
  }
  if (messagesRaw !== null) {
    try {
      for (const m of JSON.parse(messagesRaw) as Array<{ role?: unknown; content?: unknown }>) {
        if (typeof m?.role === "string" && typeof m.content === "string" && /^(system|user|assistant)$/.test(m.role)) lines.push(`MESSAGE ${m.role} ${modelfileQuoted(m.content, "preset messages")}`);
      }
    } catch (err) {
      if (err instanceof ModelfileError) throw err;
      // Same: optional.
    }
  }
  if (license !== null) lines.push(`LICENSE ${modelfileQuoted(license, "licence text")}`);

  await installGgufFiles(ggufs, ollamaName, { kind: "folder", dir });
  // The small layers came from staging (or are someone else's blobs): their content now lives in the Modelfile.
  for (const l of layers) if (!ggufs.some((g) => g.sha256 === l.sha256) && !l.keepSource) await unlink(l.path).catch(() => undefined);

  const extras: string[] = [];
  const put = async (file: string, content: string) => {
    const dest = join(dir, file);
    await writeFile(`${dest}.halo-tmp`, content);
    await rename(`${dest}.halo-tmp`, dest);
    extras.push(file);
  };
  await put("Modelfile", `${lines.join("\n")}\n`);
  if (template !== null) await put(`${stem}.template`, template);
  return { where: dir, files: ggufs.map((g) => ({ ...g, diskPath: join(dir, g.fileName) })), extras };
}
