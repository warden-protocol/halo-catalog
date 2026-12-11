import type { ModelManifestBody } from "../manifest.js";

export const WEIGHTS_MEDIA_TYPE = "application/vnd.ollama.image.model";
export const HF_API = "https://huggingface.co/api/models";

export type FetchImpl = typeof fetch;

/**
 * Upstream witness: ask Hugging Face whether the manifest's weights file is byte-identical
 * to a file in the declared repo at the declared commit (HF exposes LFS files' sha256).
 *   true  → the weights' sha256 is among siblings[].lfs.sha256
 *   false → the listing was fetched but the hash is not in it
 *   null  → no upstream declared, or the check could not be completed
 */
export async function checkUpstream(body: ModelManifestBody, fetchImpl: FetchImpl, timeoutMs = 10_000): Promise<boolean | null> {
  const up = body.upstream;
  if (!up || up.hub !== "huggingface") return null;
  const weights = body.files.find((f) => f.mediaType === WEIGHTS_MEDIA_TYPE);
  if (!weights) return null;
  if (!/^[\w.-]+\/[\w.-]+$/.test(up.repo) || !/^[0-9a-f]{40}$/.test(up.commit)) return null;
  const url = `${HF_API}/${up.repo}/revision/${up.commit}?blobs=true`;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
    if (!res.ok) return null;
    const json = (await res.json()) as { siblings?: { lfs?: { sha256?: string } }[] };
    if (!Array.isArray(json.siblings)) return null;
    return json.siblings.some((s) => s?.lfs?.sha256?.toLowerCase() === weights.sha256);
  } catch {
    return null;
  }
}
