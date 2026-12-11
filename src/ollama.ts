import { copyFile, mkdir, open, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Ollama keeps every model as an OCI-style manifest plus content-addressed blobs:
 *   <root>/manifests/<host>/<namespace>/<model>/<tag>   (JSON)
 *   <root>/blobs/sha256-<hex>                            (the file whose SHA-256 is <hex>)
 * Because blob names already are their SHA-256, a model can be identified, seeded in
 * place, and installed elsewhere without re-importing.
 */

export const DEFAULT_HOST = "registry.ollama.ai";
export const DEFAULT_NAMESPACE = "library";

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
  const colon = name.lastIndexOf(":");
  const slashAfterColon = colon >= 0 && name.indexOf("/", colon) >= 0;
  const [path, tag] = colon >= 0 && !slashAfterColon ? [name.slice(0, colon), name.slice(colon + 1)] : [name, "latest"];
  const parts = path.split("/");
  for (const p of [...parts, tag]) {
    if (!p || p === "." || p === ".." || /[\\\0]/.test(p)) throw new Error(`invalid model name: ${name}`);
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
