import { createHash } from "node:crypto";
import type { FetchImpl } from "../download.js";
import { ALLOWED_MEDIA_TYPES, DEFAULT_HOST, formatModelRef, MEDIA_MANIFEST_V2, MEDIA_MODEL, MEDIA_PROJECTOR, parseModelName, parseOllamaManifest, SMALL_LAYER_MAX_BYTES, type ModelRef } from "../ollama.js";
import type { OllamaUpstream } from "../manifest.js";
import type { LookupOptions, OllamaOption, RefusedFile, SourceListing } from "./types.js";

/**
 * The Ollama library, without the Ollama app: the registry is a plain OCI distribution API.
 *   GET https://registry.ollama.ai/v2/<namespace>/<model>/manifests/<tag>
 *       (Accept: application/vnd.docker.distribution.manifest.v2+json) → the manifest
 *   GET https://registry.ollama.ai/v2/<namespace>/<model>/blobs/sha256:<hex>  → a layer
 * Layers are named by their SHA-256, so every byte is checked; the same layer policy as
 * shared Ollama models applies (allowed media types, GGUF weights, small text layers).
 */

export const OLLAMA_REGISTRY = `https://${DEFAULT_HOST}`;

/** Accept "llama3.1:8b", "ollama:llama3.1:8b", "user/model:tag" and ollama.com/library links. */
export function parseOllamaLibraryRef(input: string): ModelRef {
  let s = input.trim().replace(/^ollama:/i, "");
  s = s.replace(/^https?:\/\//i, "").replace(/^(www\.)?ollama\.com\//i, "").replace(/^library\//, "");
  s = s.replace(/[?#].*$/, "").replace(/\/+$/, "");
  if (s.startsWith(`${DEFAULT_HOST}/`)) s = s.slice(DEFAULT_HOST.length + 1);
  if (!/^[A-Za-z0-9][\w.\-/]*(:[\w.\-]+)?$/.test(s)) throw new Error("Type an Ollama library model like llama3.2:3b (or its ollama.com link).");
  const ref = parseModelName(s);
  if (ref.host !== DEFAULT_HOST) throw new Error("Only models from the Ollama library (ollama.com) can be downloaded here.");
  for (const p of [ref.namespace, ref.model, ref.tag]) if (!/^[A-Za-z0-9][\w.\-]{0,127}$/.test(p)) throw new Error("That model name isn't valid.");
  return ref;
}

export function ollamaManifestUrl(ref: ModelRef): string {
  return `${OLLAMA_REGISTRY}/v2/${ref.namespace}/${ref.model}/manifests/${ref.tag}`;
}

/** A registry manifest by "<namespace>/<model>" and a tag or a "sha256:<hex>" digest. */
export function ollamaManifestUrlFor(repo: string, reference: string): string {
  return `${OLLAMA_REGISTRY}/v2/${repo}/manifests/${reference}`;
}

/** The upstream a model pulled from the library records: its repo, the tag, and the manifest bytes' SHA-256. */
export function ollamaLibraryUpstream(ref: Pick<ModelRef, "namespace" | "model" | "tag">, rawManifest: string): OllamaUpstream {
  return { source: "ollama", repo: `${ref.namespace}/${ref.model}`, revision: ref.tag, manifestDigest: `sha256:${createHash("sha256").update(rawManifest).digest("hex")}` };
}

/**
 * A release's precision as its config layer states it ("Q4_K_M", "F16"): the `file_type` that
 * `ollama create` writes. The config is fetched by its digest and hashed, so it is the one the
 * release names. Null when it can't be read.
 */
export async function ollamaFileType(repo: string, config: { digest: string; size: number }, fetchImpl: FetchImpl, timeoutMs = 10_000): Promise<string | null> {
  const hex = /^sha256:([0-9a-f]{64})$/.exec(config.digest)?.[1];
  if (!hex || config.size > 64 * 1024 || !/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(repo)) return null;
  try {
    const res = await fetchImpl(`${OLLAMA_REGISTRY}/v2/${repo}/blobs/sha256:${hex}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return null;
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length !== config.size || createHash("sha256").update(bytes).digest("hex") !== hex) return null;
    const ft = (JSON.parse(bytes.toString("utf8")) as { file_type?: unknown }).file_type;
    return typeof ft === "string" && /^[A-Za-z0-9_]{1,16}$/.test(ft) && ft.toLowerCase() !== "unknown" ? ft.toUpperCase() : null;
  } catch {
    return null;
  }
}

export function ollamaBlobUrl(ref: Pick<ModelRef, "namespace" | "model">, sha256: string): string {
  return `${OLLAMA_REGISTRY}/v2/${ref.namespace}/${ref.model}/blobs/sha256:${sha256}`;
}

/** Turn a registry manifest into a download option, refusing layers outside the policy. */
export function ollamaOptionFromManifest(ref: ModelRef, raw: string): { option: OllamaOption | null; refused: RefusedFile[] } {
  const m = parseOllamaManifest(raw);
  const refused: RefusedFile[] = [];
  const files = [];
  for (const layer of [m.config, ...m.layers]) {
    const sha = layer.digest.slice("sha256:".length);
    const path = `blobs/sha256-${sha}`;
    if (!ALLOWED_MEDIA_TYPES.has(layer.mediaType)) {
      refused.push({ path: layer.mediaType, size: layer.size, reason: "A kind of layer that isn't allowed.", kind: "unknown" });
      continue;
    }
    const gguf = layer.mediaType === MEDIA_MODEL || layer.mediaType === MEDIA_PROJECTOR || layer.mediaType.endsWith(".adapter");
    if (!gguf && layer.size > SMALL_LAYER_MAX_BYTES) {
      refused.push({ path: layer.mediaType, size: layer.size, reason: "Unusually large for a small layer.", kind: "size" });
      continue;
    }
    files.push({ path, size: layer.size, sha256: sha, url: ollamaBlobUrl(ref, sha), role: "ollama-layer" as const, mediaType: layer.mediaType });
  }
  if (!m.layers.some((l) => l.mediaType === MEDIA_MODEL)) refused.push({ path: "weights", size: null, reason: "The model has no GGUF weights.", kind: "unknown" });
  if (refused.length) return { option: null, refused };
  const name = formatModelRef(ref);
  return {
    option: {
      kind: "ollama",
      id: name,
      label: name,
      ref,
      rawManifest: raw,
      installName: name,
      files,
      size: files.reduce((n, f) => n + f.size, 0),
      targets: ["ollama", "folder"],
    },
    refused,
  };
}

export async function lookupOllamaLibrary(input: string | ModelRef, opts: LookupOptions = {}): Promise<SourceListing> {
  const ref = typeof input === "string" ? parseOllamaLibraryRef(input) : input;
  const fetchImpl: FetchImpl = opts.fetchImpl ?? fetch;
  const res = await fetchImpl(ollamaManifestUrl(ref), { headers: { accept: MEDIA_MANIFEST_V2 }, signal: opts.signal ?? AbortSignal.timeout(20_000) });
  if (res.status === 404) throw new Error(`The Ollama library has no model called ${formatModelRef(ref)}.`);
  if (!res.ok) throw new Error(`The Ollama library answered ${res.status}.`);
  const raw = await res.text();
  if (raw.length > 1024 * 1024) throw new Error("Unexpected answer from the Ollama library.");
  const { option, refused } = ollamaOptionFromManifest(ref, raw);
  return {
    source: "ollama",
    repo: formatModelRef(ref),
    revision: ref.tag,
    pinned: createHash("sha256").update(raw).digest("hex"),
    options: option ? [option] : [],
    refused,
    incomplete: [],
    ollamaUpstream: ollamaLibraryUpstream(ref, raw),
  };
}
