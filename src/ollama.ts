import { createHash } from "node:crypto";
import { copyFile, mkdir, open, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { humanNumber, readGgufInfo, type GgufInfo } from "./gguf.js";

/**
 * Ollama keeps every model as an OCI-style manifest plus content-addressed blobs:
 *   <root>/manifests/<host>/<namespace>/<model>/<tag>   (JSON)
 *   <root>/blobs/sha256-<hex>                            (the file whose SHA-256 is <hex>)
 * Because blob names already are their SHA-256, a model can be identified, seeded in
 * place, and installed elsewhere without re-importing.
 */

export const DEFAULT_HOST = "registry.ollama.ai";
export const DEFAULT_NAMESPACE = "library";

export const MEDIA_CONFIG = "application/vnd.docker.container.image.v1+json";
export const MEDIA_MODEL = "application/vnd.ollama.image.model";
export const MEDIA_PROJECTOR = "application/vnd.ollama.image.projector";
export const MEDIA_MANIFEST_V2 = "application/vnd.docker.distribution.manifest.v2+json";

/** Layer media types we are willing to share. Anything else is rejected. */
export const ALLOWED_MEDIA_TYPES = new Set([
  "application/vnd.docker.container.image.v1+json", // config
  "application/vnd.ollama.image.model", // GGUF weights
  "application/vnd.ollama.image.projector", // GGUF vision projector
  "application/vnd.ollama.image.adapter", // GGUF LoRA adapter
  "application/vnd.ollama.image.template",
  "application/vnd.ollama.image.system",
  "application/vnd.ollama.image.params",
  "application/vnd.ollama.image.license",
  "application/vnd.ollama.image.messages",
]);

/** Layers that must be GGUF (checked by magic bytes, which rules out pickle and other executables). */
export const GGUF_MEDIA_TYPES = new Set([
  "application/vnd.ollama.image.model",
  "application/vnd.ollama.image.projector",
  "application/vnd.ollama.image.adapter",
]);

/** Small text/JSON layers are capped so they cannot smuggle large payloads. */
export const SMALL_LAYER_MAX_BYTES = 1024 * 1024;

export interface OllamaLayer {
  mediaType: string;
  digest: string; // "sha256:<hex>"
  size: number;
}

export interface OllamaManifest {
  schemaVersion: number;
  mediaType?: string;
  config: OllamaLayer;
  layers: OllamaLayer[];
}

export interface ModelRef {
  host: string;
  namespace: string;
  model: string;
  tag: string;
}

export function modelsRoot(): string {
  return process.env.OLLAMA_MODELS || join(homedir(), ".ollama", "models");
}

/** Parse "llama3.2", "llama3.2:3b", "user/model:tag" or "host/ns/model:tag". */
export function parseModelName(name: string): ModelRef {
  if (typeof name !== "string" || name.length > 300) throw new Error("invalid model name");
  const colon = name.lastIndexOf(":");
  const slashAfterColon = colon >= 0 && name.indexOf("/", colon) >= 0;
  const [path, tag] = colon >= 0 && !slashAfterColon ? [name.slice(0, colon), name.slice(colon + 1)] : [name, "latest"];
  const parts = path.split("/");
  for (const p of [...parts, tag]) {
    // No backslashes, control characters (newlines included), spaces, or invisible and text-direction characters.
    if (!p || p === "." || p === ".." || /[\\\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\s]/.test(p)) throw new Error(`invalid model name: ${JSON.stringify(name.slice(0, 80))}`);
  }
  if (parts.length === 1) return { host: DEFAULT_HOST, namespace: DEFAULT_NAMESPACE, model: parts[0]!, tag };
  if (parts.length === 2) return { host: DEFAULT_HOST, namespace: parts[0]!, model: parts[1]!, tag };
  if (parts.length === 3) return { host: parts[0]!, namespace: parts[1]!, model: parts[2]!, tag };
  throw new Error(`invalid model name: ${name}`);
}

export function formatModelRef(ref: ModelRef): string {
  const short =
    ref.host === DEFAULT_HOST
      ? ref.namespace === DEFAULT_NAMESPACE
        ? ref.model
        : `${ref.namespace}/${ref.model}`
      : `${ref.host}/${ref.namespace}/${ref.model}`;
  return `${short}:${ref.tag}`;
}

export function manifestPath(root: string, ref: ModelRef): string {
  return join(root, "manifests", ref.host, ref.namespace, ref.model, ref.tag);
}

export function blobFileName(digest: string): string {
  return digest.replace(":", "-");
}

export function blobPath(root: string, digest: string): string {
  return join(root, "blobs", blobFileName(digest));
}

/** "sha256:<hex>" → "<hex>", throwing on anything else. */
export function digestHex(digest: string): string {
  const m = /^sha256:([0-9a-f]{64})$/.exec(digest);
  if (!m) throw new Error(`unsupported digest: ${digest}`);
  return m[1]!;
}

export function parseOllamaManifest(raw: string): OllamaManifest {
  const m = JSON.parse(raw) as OllamaManifest;
  if (!m || typeof m !== "object" || !m.config || !Array.isArray(m.layers)) {
    throw new Error("not an Ollama manifest");
  }
  for (const layer of [m.config, ...m.layers]) {
    if (typeof layer.digest !== "string" || typeof layer.size !== "number" || typeof layer.mediaType !== "string") {
      throw new Error("malformed Ollama manifest layer");
    }
    digestHex(layer.digest);
  }
  return m;
}

export async function readOllamaManifest(root: string, ref: ModelRef): Promise<{ raw: string; manifest: OllamaManifest }> {
  const raw = await readFile(manifestPath(root, ref), "utf8");
  return { raw, manifest: parseOllamaManifest(raw) };
}

/** Enumerate every locally installed model by walking the manifests tree. */
export async function listLocalModels(root: string): Promise<Array<{ ref: ModelRef; name: string; size: number }>> {
  const out: Array<{ ref: ModelRef; name: string; size: number }> = [];
  const base = join(root, "manifests");
  const dirs = async (p: string) =>
    (await readdir(p, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory()).map((d) => d.name);
  for (const host of await dirs(base)) {
    for (const namespace of await dirs(join(base, host))) {
      for (const model of await dirs(join(base, host, namespace))) {
        const tags = await readdir(join(base, host, namespace, model), { withFileTypes: true }).catch(() => []);
        for (const t of tags) {
          if (!t.isFile()) continue;
          const ref = { host, namespace, model, tag: t.name };
          try {
            const { manifest } = await readOllamaManifest(root, ref);
            const size = [manifest.config, ...manifest.layers].reduce((s, l) => s + l.size, 0);
            out.push({ ref, name: formatModelRef(ref), size });
          } catch {
            // Skip anything that is not a readable manifest.
          }
        }
      }
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Check one layer against the sharing policy and the bytes on disk (size + GGUF magic). Hashing is separate. */
export async function checkLayerPolicy(path: string, layer: OllamaLayer): Promise<void> {
  if (!ALLOWED_MEDIA_TYPES.has(layer.mediaType)) throw new Error(`layer type not allowed: ${layer.mediaType}`);
  const st = await stat(path);
  if (st.size !== layer.size) throw new Error(`size mismatch for ${layer.digest}: ${st.size} != ${layer.size}`);
  if (GGUF_MEDIA_TYPES.has(layer.mediaType)) {
    const fh = await open(path, "r");
    try {
      const { buffer } = await fh.read(Buffer.alloc(4), 0, 4, 0);
      if (buffer.toString("latin1") !== "GGUF") throw new Error(`${layer.digest} is not a GGUF file`);
    } finally {
      await fh.close();
    }
  } else if (layer.size > SMALL_LAYER_MAX_BYTES) {
    throw new Error(`${layer.mediaType} layer too large: ${layer.size} bytes`);
  }
}

/**
 * Install a verified package into an Ollama models root: move blobs into place, then
 * write the manifest last so Ollama never sees a model with missing blobs.
 * `sourceBlobs` maps digest → path of an already hash-verified file.
 */
export async function installOllamaModel(
  root: string,
  ref: ModelRef,
  rawManifest: string,
  sourceBlobs: Map<string, string>,
  opts: { move?: boolean } = {},
): Promise<void> {
  const manifest = parseOllamaManifest(rawManifest);
  await mkdir(join(root, "blobs"), { recursive: true });
  for (const layer of [manifest.config, ...manifest.layers]) {
    const dest = blobPath(root, layer.digest);
    const existing = await stat(dest).catch(() => null);
    if (existing?.size === layer.size) continue;
    const src = sourceBlobs.get(layer.digest);
    if (!src) throw new Error(`missing blob ${layer.digest}`);
    if (src === dest) continue;
    if (opts.move) await rename(src, dest).catch(() => copyFile(src, dest));
    else await copyFile(src, dest);
  }
  const mPath = manifestPath(root, ref);
  await mkdir(dirname(mPath), { recursive: true });
  await writeFile(mPath, rawManifest);
}

// ── Installing plain GGUF files ───────────────────────────────────────────────

/** Ollama refuses split GGUF models below this version (server/create_split_gguf.go). */
export const SPLIT_GGUF_MIN_OLLAMA = "0.35.0";
/** Before this, Ollama ignores a GGUF's own chat template when the model has no Go template, and chats badly. */
export const GGUF_TEMPLATE_MIN_OLLAMA = "0.30.0";

/** Compare dotted versions ("0.30.2" vs "0.35.0"); pre-release suffixes are ignored. */
export function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(/[-+]/)[0]!.split(".").map((x) => Number(x) || 0);
  const pb = b.replace(/^v/, "").split(/[-+]/)[0]!.split(".").map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/**
 * The Ollama version a model installed by this tool needs: 0.35 for a split GGUF, 0.30 for a
 * plain GGUF (it relies on the GGUF's own chat template), nothing extra for an Ollama model
 * copied with its own manifest.
 */
export function requiredOllamaVersion(kind: "ollama" | "files" | "repo", weightsFiles: number): string | null {
  if (kind === "ollama") return null;
  return weightsFiles > 1 ? SPLIT_GGUF_MIN_OLLAMA : GGUF_TEMPLATE_MIN_OLLAMA;
}

/** A plain warning when the running Ollama is older than `required`; null when fine or unknown. */
export function ollamaVersionWarning(running: string | null, required: string | null): string | null {
  if (!required || !running) return null;
  if (compareVersions(running, required) >= 0) return null;
  return `Your Ollama is version ${running}; this model needs Ollama ${required} or later to run properly. Update Ollama from ollama.com/download.`;
}

/**
 * The config blob `ollama create` writes for a GGUF model (types/model/config.go ConfigV2,
 * filled in server/create.go createModel). Field order follows the Go struct.
 */
export interface OllamaGgufConfig {
  model_format: "gguf";
  model_family: string;
  model_families: string[];
  model_type: string; // parameter size, e.g. "3.2B"
  file_type: string; // quantization, e.g. "Q4_K_M"
  renderer?: string;
  parser?: string;
  requires?: string;
}

export interface GgufInstallFile {
  sha256: string;
  size: number;
  mediaType: string; // MEDIA_MODEL or MEDIA_PROJECTOR
  /** An already hash-verified file on disk. */
  path: string;
}

/**
 * Describe GGUF weights (one file, or the parts of a split set in order) the way
 * `ollama create` does, and the extra params it adds for some architectures.
 */
export async function ollamaConfigForGguf(weightPaths: string[]): Promise<{ config: OllamaGgufConfig; params: Record<string, unknown> | null; infos: GgufInfo[] }> {
  if (weightPaths.length === 0) throw new Error("no weights file");
  const infos: GgufInfo[] = [];
  for (const p of weightPaths) infos.push(await readGgufInfo(p));
  const primary = infos[0]!;
  if (primary.kind === "adapter") throw new Error("this GGUF is a LoRA adapter, not a model");
  if (infos.length > 1) {
    infos.forEach((info, i) => {
      if (info.splitCount !== infos.length || info.splitNo !== i) throw new Error("the split parts don't match their own metadata");
      if (info.architecture !== primary.architecture) throw new Error("the split parts are from different models");
    });
  } else if ((primary.splitCount ?? 1) > 1) {
    throw new Error(`this file is part ${(primary.splitNo ?? 0) + 1} of ${primary.splitCount} of a split model; the other parts are needed too`);
  }
  const arch = primary.architecture;
  const config: OllamaGgufConfig = {
    model_format: "gguf",
    model_family: arch,
    model_families: [arch],
    model_type: humanNumber(infos.reduce((n, i) => n + i.parameterCount, 0)),
    file_type: primary.fileTypeName,
  };
  let params: Record<string, unknown> | null = null;
  // Same architecture switch as createModel: these use a built-in renderer/parser.
  if (arch === "gemma4") {
    config.renderer = "gemma4";
    config.parser = "gemma4";
    params = { stop: ["<turn|>"] };
  } else if (arch === "laguna") {
    config.renderer = "laguna";
    config.parser = "laguna";
  } else if (arch === "nemotron_h" || arch === "nemotron_h_moe" || arch === "nemotron_h_omni") {
    config.renderer = "nemotron-3-nano";
    config.parser = "nemotron-3-nano";
  }
  if (infos.length > 1) config.requires = SPLIT_GGUF_MIN_OLLAMA;
  return { config, params, infos };
}

/** Write a small JSON blob the way Go's json.Encoder does (trailing newline); returns its layer. */
async function writeJsonBlob(root: string, value: unknown, mediaType: string): Promise<OllamaLayer> {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const dest = blobPath(root, digest);
  if ((await stat(dest).catch(() => null))?.size !== bytes.length) {
    await mkdir(dirname(dest), { recursive: true });
    const tmp = `${dest}.tmp-${process.pid}`;
    await writeFile(tmp, bytes);
    await rename(tmp, dest);
  }
  return { mediaType, digest, size: bytes.length };
}

/**
 * Install verified plain GGUF files as an Ollama model WITHOUT Ollama running: the weights
 * (and any projector) become blobs under their SHA-256, then we write the config blob and
 * the manifest, exactly the shape `ollama create` produces for a GGUF. No template layer is
 * written: Ollama 0.30+ uses the GGUF's own tokenizer.chat_template when there is none.
 * Returns the raw manifest written.
 */
export async function installGgufIntoOllama(
  root: string,
  name: string,
  files: GgufInstallFile[],
  opts: { move?: boolean } = {},
): Promise<{ raw: string; config: OllamaGgufConfig }> {
  const weights = files.filter((f) => f.mediaType === MEDIA_MODEL);
  const projectors = files.filter((f) => f.mediaType === MEDIA_PROJECTOR);
  if (weights.length + projectors.length !== files.length) throw new Error("only GGUF weights and projectors can be installed");
  const { config, params } = await ollamaConfigForGguf(weights.map((f) => f.path));
  await mkdir(join(root, "blobs"), { recursive: true });
  const configLayer = await writeJsonBlob(root, config, MEDIA_CONFIG);
  const layers: OllamaLayer[] = [...weights, ...projectors].map((f) => ({ mediaType: f.mediaType, digest: `sha256:${f.sha256}`, size: f.size }));
  if (params) layers.push(await writeJsonBlob(root, params, "application/vnd.ollama.image.params"));
  const raw = JSON.stringify({ schemaVersion: 2, mediaType: MEDIA_MANIFEST_V2, config: configLayer, layers });
  const sources = new Map(files.map((f) => [`sha256:${f.sha256}`, f.path]));
  await installOllamaModel(root, parseModelName(name), raw, sources, opts);
  return { raw, config };
}
