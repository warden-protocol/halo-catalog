import type { ModelManifestBody } from "../manifest.js";

export const WEIGHTS_MEDIA_TYPE = "application/vnd.ollama.image.model";
export const HF_API = "https://huggingface.co/api/models";

export type FetchImpl = typeof fetch;

/**
 * Upstream witness: ask Hugging Face whether the manifest's weights are byte-identical to
 * files in the declared repo at the declared commit (HF exposes LFS files' sha256).
 *   kind "ollama": the weights layer must be in the repo (the other layers are Ollama's own).
 *   kind "files":  EVERY file (all split parts and projectors) must be in the repo.
 *   true  → the hashes are among siblings[].lfs.sha256
 *   false → the listing was fetched but the hash is not in it
 *   null  → no upstream declared, or the check could not be completed
 */
export async function checkUpstream(body: ModelManifestBody, fetchImpl: FetchImpl, timeoutMs = 10_000): Promise<boolean | null> {
  const up = body.upstream;
  if (!up || up.hub !== "huggingface") return null;
  const wanted = body.kind === "files" ? body.files.map((f) => f.sha256) : body.files.filter((f) => f.mediaType === WEIGHTS_MEDIA_TYPE).slice(0, 1).map((f) => f.sha256);
  if (wanted.length === 0) return null;
  if (!/^[\w.-]+\/[\w.-]+$/.test(up.repo) || !/^[0-9a-f]{40}$/.test(up.commit)) return null;
  const url = `${HF_API}/${up.repo}/revision/${up.commit}?blobs=true`;
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
    if (!res.ok) return null;
    const json = (await res.json()) as { siblings?: { lfs?: { sha256?: string } }[] };
    if (!Array.isArray(json.siblings)) return null;
    const have = new Set(json.siblings.map((s) => s?.lfs?.sha256?.toLowerCase()).filter(Boolean));
    return wanted.every((h) => have.has(h));
  } catch {
    return null;
  }
}
