import { createHash } from "node:crypto";
import { fetchFollow } from "../download.js";
import { upstreamOf, type ModelManifestBody } from "../manifest.js";
import { listModelScopeFiles } from "../sources/modelscope.js";

export const WEIGHTS_MEDIA_TYPE = "application/vnd.ollama.image.model";
export const HF_API = "https://huggingface.co/api/models";
const HF_ORIGIN = "https://huggingface.co";

export type FetchImpl = typeof fetch;

/** Small files a witness downloads to hash (repo snapshots' non-LFS files, which Hugging Face lists without a SHA-256). */
export const WITNESS_SMALL_FILE_MAX = 8 * 1024 * 1024;
export const WITNESS_DOWNLOAD_BUDGET = 32 * 1024 * 1024;

/**
 * Upstream witness: ask the declared upstream whether the manifest's files are byte-identical
 * to files in that repo at that commit.
 *   kind "ollama": the weights layer must be in the repo (the other layers are Ollama's own).
 *   kind "files":  EVERY file (all split parts and projectors) must be in the repo.
 *   kind "repo":   EVERY file must be in the repo AT ITS PATH with the same size and SHA-256.
 *                  Hugging Face lists LFS files' SHA-256; small non-LFS files are fetched
 *                  (within a size budget) and hashed. ModelScope lists every file's SHA-256.
 *   true  → every hash matches
 *   false → the listing was fetched and something doesn't match
 *   null  → no upstream declared, or the check could not be completed
 */
export async function checkUpstream(body: ModelManifestBody, fetchImpl: FetchImpl, timeoutMs = 10_000): Promise<boolean | null> {
  const up = upstreamOf(body);
  if (!up) return null;
  if (!/^[\w.-]+\/[\w.-]+$/.test(up.repo) || !/^[0-9a-f]{40}$/.test(up.revision)) return null;
  try {
    if (up.source === "modelscope") return await checkModelScope(body, up.repo, up.revision, fetchImpl, timeoutMs);
    if (up.source !== "huggingface") return null;
    if (body.kind === "repo") return await checkHfRepo(body, up.repo, up.revision, fetchImpl, timeoutMs);
    const wanted = body.kind === "files" ? body.files.map((f) => f.sha256) : body.files.filter((f) => f.mediaType === WEIGHTS_MEDIA_TYPE).slice(0, 1).map((f) => f.sha256);
    if (wanted.length === 0) return null;
    const siblings = await hfSiblings(up.repo, up.revision, fetchImpl, timeoutMs);
    if (!siblings) return null;
    const have = new Set(siblings.map((s) => s?.lfs?.sha256?.toLowerCase()).filter(Boolean));
    return wanted.every((h) => have.has(h));
  } catch {
    return null;
  }
}

interface Sibling {
  rfilename?: string;
  size?: number;
  blobId?: string;
  lfs?: { sha256?: string; size?: number };
}

async function hfSiblings(repo: string, commit: string, fetchImpl: FetchImpl, timeoutMs: number): Promise<Sibling[] | null> {
  const res = await fetchImpl(`${HF_API}/${repo}/revision/${commit}?blobs=true`, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
  if (!res.ok) return null;
  const json = (await res.json()) as { siblings?: Sibling[] };
  return Array.isArray(json.siblings) ? json.siblings : null;
}

async function sha256Of(url: string, fetchImpl: FetchImpl, timeoutMs: number, max: number): Promise<string | null> {
  const res = await fetchFollow(url, { signal: AbortSignal.timeout(timeoutMs) }, fetchImpl);
  if (!res.ok || !res.body) return null;
  const h = createHash("sha256");
  let n = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    h.update(value);
  }
  return h.digest("hex");
}

async function checkHfRepo(body: Extract<ModelManifestBody, { kind: "repo" }>, repo: string, commit: string, fetchImpl: FetchImpl, timeoutMs: number): Promise<boolean | null> {
  const siblings = await hfSiblings(repo, commit, fetchImpl, timeoutMs);
  if (!siblings) return null;
  const byPath = new Map(siblings.filter((s) => typeof s?.rfilename === "string").map((s) => [s.rfilename!, s]));
  let budget = WITNESS_DOWNLOAD_BUDGET;
  let unchecked = false;
  for (const f of body.files) {
    const s = byPath.get(f.path);
    if (!s) return false;
    const size = s.lfs?.size ?? s.size;
    if (typeof size === "number" && size !== f.size) return false;
    if (s.lfs) {
      if (s.lfs.sha256?.toLowerCase() !== f.sha256) return false;
      continue;
    }
    // Not in LFS: Hugging Face only gives the git blob id, so fetch the (small) file and hash it.
    if (f.size > WITNESS_SMALL_FILE_MAX || f.size > budget) {
      unchecked = true;
      continue;
    }
    budget -= f.size;
    const sha = await sha256Of(`${HF_ORIGIN}/${repo}/resolve/${commit}/${f.path.split("/").map(encodeURIComponent).join("/")}`, fetchImpl, timeoutMs, WITNESS_SMALL_FILE_MAX);
    if (sha === null) unchecked = true;
    else if (sha !== f.sha256) return false;
  }
  return unchecked ? null : true;
}

async function checkModelScope(body: ModelManifestBody, repo: string, commit: string, fetchImpl: FetchImpl, timeoutMs: number): Promise<boolean | null> {
  const files = await listModelScopeFiles(repo, commit, fetchImpl, AbortSignal.timeout(timeoutMs));
  const byPath = new Map(files.filter((f) => f.Type === "blob" && typeof f.Path === "string").map((f) => [f.Path!, f]));
  const hashes = new Set(files.map((f) => f.Sha256?.toLowerCase()).filter(Boolean));
  if (body.kind === "repo") {
    return body.files.every((f) => {
      const m = byPath.get(f.path);
      return !!m && m.Size === f.size && m.Sha256?.toLowerCase() === f.sha256;
    });
  }
  const wanted = body.kind === "files" ? body.files.map((f) => f.sha256) : body.files.filter((f) => f.mediaType === WEIGHTS_MEDIA_TYPE).slice(0, 1).map((f) => f.sha256);
  if (wanted.length === 0) return null;
  return wanted.every((h) => hashes.has(h));
}
