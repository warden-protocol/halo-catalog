import type { RemoteFile } from "./download.js";
import { HF_ORIGIN, hfAuthHeaders, hfResolveUrl, hfToken, listHfTree, type FetchImpl } from "./hf.js";
import { upstreamOf, type ModelManifestBody } from "./manifest.js";
import { DEFAULT_HOST, parseModelName } from "./ollama.js";
import { listModelScopeFiles, modelScopeResolveUrl } from "./sources/modelscope.js";
import { ollamaBlobUrl } from "./sources/ollama.js";

/**
 * Where else a shared model's files can be downloaded from when peers are missing or slow:
 * the upstream the manifest declares (a Hugging Face or ModelScope repo at a commit), or the
 * Ollama library for a library model. Halo hosts nothing; every byte is still checked against
 * the signed SHA-256 before it is used.
 */

export interface UpstreamSource {
  /** Remote file by sha256 (only for files the upstream actually has, when that can be told). */
  files: Map<string, RemoteFile>;
  label: string;
  headers?: Record<string, string>;
  authOrigin?: string;
}

export interface UpstreamOptions {
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
  hfToken?: string;
}

/** Work out direct download URLs for a verified manifest's files. Null when it has no usable upstream. */
export async function upstreamSource(body: ModelManifestBody, opts: UpstreamOptions = {}): Promise<UpstreamSource | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const files = new Map<string, RemoteFile>();
  const remote = (url: string, f: { sha256: string; size: number; path: string }): RemoteFile => ({ url, size: f.size, sha256: f.sha256, name: f.path.split("/").at(-1)! });

  const up = upstreamOf(body);
  if (up?.source === "ollama" && body.kind !== "repo" && /^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(up.repo)) {
    // The library serves a repository's blobs by digest, whatever the tag points at now.
    const [namespace, model] = up.repo.split("/") as [string, string];
    for (const f of body.files) files.set(f.sha256, remote(ollamaBlobUrl({ namespace, model }, f.sha256), f));
    return { files, label: "the Ollama library" };
  }
  if (up && up.source !== "ollama" && /^[0-9a-f]{40}$/.test(up.revision) && /^[\w.-]+\/[\w.-]+$/.test(up.repo)) {
    if (body.kind === "repo") {
      for (const f of body.files) {
        const url = up.source === "huggingface" ? hfResolveUrl(up.repo, up.revision, f.path) : modelScopeResolveUrl(up.repo, up.revision, f.path);
        files.set(f.sha256, remote(url, f));
      }
    } else if (up.source === "huggingface") {
      // GGUF files are named by file name only; find their paths in the repo by SHA-256.
      const token = hfToken(opts.hfToken);
      const { entries } = await listHfTree({ repo: up.repo, revision: up.revision }, fetchImpl, opts.signal, token).catch(() => ({ entries: [] }));
      const bySha = new Map(entries.filter((e) => e.lfs?.oid).map((e) => [e.lfs!.oid!.toLowerCase().replace(/^sha256:/, ""), e.path]));
      for (const f of body.files) {
        const path = bySha.get(f.sha256);
        if (path) files.set(f.sha256, remote(hfResolveUrl(up.repo, up.revision, path), f));
      }
    } else {
      const list = await listModelScopeFiles(up.repo, up.revision, fetchImpl, opts.signal).catch(() => []);
      const bySha = new Map(list.filter((e) => e.Sha256 && e.Path).map((e) => [e.Sha256!.toLowerCase(), e.Path!]));
      for (const f of body.files) {
        const path = bySha.get(f.sha256);
        if (path) files.set(f.sha256, remote(modelScopeResolveUrl(up.repo, up.revision, path), f));
      }
    }
    if (files.size) {
      const token = up.source === "huggingface" ? hfToken(opts.hfToken) : undefined;
      return {
        files,
        label: up.source === "huggingface" ? "Hugging Face" : "ModelScope",
        ...(token ? { headers: hfAuthHeaders(token), authOrigin: HF_ORIGIN } : {}),
      };
    }
  }

  if (body.kind === "ollama") {
    const ref = parseModelName(body.name);
    if (ref.host !== DEFAULT_HOST) return null;
    // The registry serves a repository's blobs by digest; any blob it doesn't have just fails.
    for (const f of body.files) files.set(f.sha256, remote(ollamaBlobUrl(ref, f.sha256), f));
    return { files, label: "the Ollama library" };
  }
  return null;
}
