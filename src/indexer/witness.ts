import { createHash } from "node:crypto";
import { fetchFollow } from "../download.js";
import { cardLicenseOf, licensePathsFirst } from "../license.js";
import { baseModelOf, type BaseModel } from "../standing.js";
import { MAX_LICENSE_FILE_BYTES, upstreamOf, type LicenseFileRef, type ModelManifestBody, type UpstreamInfo } from "../manifest.js";
import { MEDIA_MANIFEST_V2, parseOllamaManifest } from "../ollama.js";
import { listModelScopeFiles, modelScopeLicense, ModelScopeGone } from "../sources/modelscope.js";
import { ollamaFileType, ollamaManifestUrlFor } from "../sources/ollama.js";

export const WEIGHTS_MEDIA_TYPE = "application/vnd.ollama.image.model";
export const HF_API = "https://huggingface.co/api/models";
const HF_ORIGIN = "https://huggingface.co";

export type FetchImpl = typeof fetch;

/**
 * Small files a witness downloads to hash (repo snapshots' non-LFS files, which Hugging Face lists without a SHA-256).
 * Up to the size a listing allows for a non-weights file, so a big tokenizer.json (Llama 3, DeepSeek: ~9 MiB) or a
 * long shard index can be compared; the budget covers repos with many components (image and video pipelines).
 */
export const WITNESS_SMALL_FILE_MAX = 64 * 1024 * 1024;
export const WITNESS_DOWNLOAD_BUDGET = 256 * 1024 * 1024;

/** Ollama layer types that no weights repository can account for: they are written by whoever built the model. */
export const NEVER_UPSTREAM_MEDIA_TYPES = new Set([
  "application/vnd.ollama.image.adapter",
  "application/vnd.ollama.image.system",
  "application/vnd.ollama.image.messages",
]);

export interface WitnessResult {
  /**
   * true  → EVERY file of the manifest is byte-identical to a file of the named source at the pinned revision
   * false → the source answered and a file is not there (or differs)
   * null  → no upstream declared, or the check could not be completed (see `reason`)
   */
  match: boolean | null;
  /** Why it is false or null, in plain words. */
  reason?: string;
  /** The source answered that the repo or revision is not there (removed, made private, or never existed). */
  gone?: boolean;
  /** The source didn't answer (network trouble, a server error): worth trying again soon. */
  unreachable?: boolean;
  /** The source's model card says the repo is gated (its terms must be accepted there). Absent when unknown. */
  gated?: boolean;
  /** The licence the source's model card states ("apache-2.0"). Absent when unknown. */
  license?: string;
  /** The model the source says it was made from: null when it names none, absent when that couldn't be read. */
  base?: BaseModel | null;
  /**
   * For a manifest that pins a licence text by hash: true when that exact text is a licence file
   * of the source at the pinned revision, false when the source answered and it is not. Absent
   * when the manifest pins none or the source's licence files couldn't be read.
   */
  licenseText?: boolean;
  /** An Ollama release's precision from its config layer ("Q4_K_M", "F16"): null when it couldn't be read, absent for other sources. */
  fileType?: string | null;
}

/**
 * Upstream witness: ask the declared upstream whether the manifest's files are byte-identical
 * to files in that repo at that commit. A manifest is upstream-verified only when EVERY file in
 * it is accounted for by the named source at the pinned revision:
 *   kind "files":  every file (all split parts and projectors) must be in the repo.
 *   kind "repo":   every file must be in the repo AT ITS PATH with the same size and SHA-256.
 *                  Hugging Face lists LFS files' SHA-256; small non-LFS files are fetched
 *                  (within a size budget) and hashed. ModelScope lists every file's SHA-256.
 *   kind "ollama" with a Hugging Face / ModelScope upstream: every layer (config, weights,
 *                  template, params, …) must be a file of the repo, byte for byte. A weights
 *                  repo does not hold Ollama's config layer, and can never hold an adapter,
 *                  system prompt or messages layer, so this is "couldn't tell" (null), never
 *                  verified: the extra layers change what the model does and nothing vouches
 *                  for them. (Share the weights as kind "files" to have them checked.)
 *   The Ollama library ({source: "ollama", repo, revision: tag, manifestDigest}): the registry
 *   manifest is fetched (by digest when the registry serves that, else by tag); kind "ollama"
 *   must have exactly its layers (digest and size), kind "files" only files that are layers.
 */
export async function witnessUpstream(body: ModelManifestBody, fetchImpl: FetchImpl, timeoutMs = 10_000): Promise<WitnessResult> {
  const up = upstreamOf(body);
  if (!up) return { match: null, reason: "no source is named" };
  if (up.source === "ollama") return checkOllamaRegistryDetailed(body, up, fetchImpl, timeoutMs).catch(() => ({ match: null, unreachable: true, reason: "the Ollama library couldn't be reached" }));
  if (!/^[\w.-]+\/[\w.-]+$/.test(up.repo) || !/^[0-9a-f]{40}$/.test(up.revision)) return { match: null, reason: "the source isn't pinned to a commit" };
  try {
    if (up.source === "modelscope") return await checkModelScope(body, up.repo, up.revision, fetchImpl, timeoutMs);
    if (up.source !== "huggingface") return { match: null, reason: "unknown source" };
    const info = await hfRevision(up.repo, up.revision, fetchImpl, timeoutMs);
    if (info.gone) return { match: null, gone: true, reason: "the source is no longer available" };
    const cardOnly = { ...(info.gated !== undefined ? { gated: info.gated } : {}), ...(info.license ? { license: info.license } : {}), ...(info.base !== undefined ? { base: info.base } : {}) };
    if (!info.siblings) return { match: null, unreachable: true, reason: "Hugging Face couldn't be reached", ...cardOnly };
    const licenseText = body.licenseFile ? await hfLicenseText(body.licenseFile, up.repo, up.revision, info.siblings, fetchImpl, timeoutMs).catch(() => undefined) : undefined;
    const card = { ...cardOnly, ...(licenseText !== undefined ? { licenseText } : {}) };
    if (body.kind === "repo") return { ...(await checkHfRepo(body, up.repo, up.revision, info.siblings, fetchImpl, timeoutMs)), ...card };
    const lfs = new Map<string, number | undefined>();
    for (const s of info.siblings) if (s?.lfs?.sha256) lfs.set(s.lfs.sha256.toLowerCase(), s.lfs.size ?? s.size);
    return { ...everyFileListed(body, (sha) => (lfs.has(sha) ? { size: lfs.get(sha) } : null), "Hugging Face"), ...card };
  } catch (err) {
    if (err instanceof ModelScopeGone) return { match: null, gone: true, reason: "the source is no longer available" };
    return { match: null, unreachable: true, reason: "the source couldn't be reached" };
  }
}

/** The verdict alone (see witnessUpstream). */
export async function checkUpstream(body: ModelManifestBody, fetchImpl: FetchImpl, timeoutMs = 10_000): Promise<boolean | null> {
  return (await witnessUpstream(body, fetchImpl, timeoutMs)).match;
}

/**
 * Kinds "ollama" and "files" against a repo listing by SHA-256: every file of the manifest must
 * be listed with the same size. For kind "ollama" the weights decide a mismatch; layers the repo
 * doesn't hold make it "couldn't tell".
 */
function everyFileListed(body: Exclude<ModelManifestBody, { kind: "repo" }>, find: (sha256: string) => { size?: number } | null, hub: string): WitnessResult {
  if (body.files.length === 0) return { match: null, reason: "the listing has no files" };
  const listed = (f: { sha256: string; size: number }) => {
    const hit = find(f.sha256);
    return !!hit && (typeof hit.size !== "number" || hit.size === f.size);
  };
  if (body.kind === "files") {
    const missing = body.files.find((f) => !listed(f));
    return missing ? { match: false, reason: `${missing.path} is not a file of that ${hub} repo` } : { match: true };
  }
  const weights = body.files.filter((f) => f.mediaType === WEIGHTS_MEDIA_TYPE);
  const badWeights = weights.find((f) => !listed(f));
  if (badWeights) return { match: false, reason: `the weights are not a file of that ${hub} repo` };
  const never = body.files.find((f) => NEVER_UPSTREAM_MEDIA_TYPES.has(f.mediaType));
  if (never) return { match: null, reason: `it carries ${layerWord(never.mediaType)} that no weights repo can account for` };
  const extra = body.files.filter((f) => !listed(f));
  if (extra.length) {
    return { match: null, reason: `only the weights are in that ${hub} repo; ${extra.length === 1 ? "one other layer" : `${extra.length} other layers`} (${[...new Set(extra.map((f) => layerWord(f.mediaType)))].join(", ")}) can't be checked against it` };
  }
  return weights.length ? { match: true } : { match: null, reason: "it has no weights layer" };
}

function layerWord(mediaType: string): string {
  const t = mediaType.replace(/^application\/vnd\.ollama\.image\./, "");
  if (mediaType === "application/vnd.docker.container.image.v1+json") return "Ollama's config";
  if (t === "adapter") return "an adapter";
  if (t === "system") return "a system prompt";
  if (t === "messages") return "preset messages";
  if (t === "template") return "a chat template";
  if (t === "params") return "parameters";
  if (t === "projector") return "a projector";
  if (t === "license") return "a licence text";
  return t;
}

interface Sibling {
  rfilename?: string;
  size?: number;
  blobId?: string;
  lfs?: { sha256?: string; size?: number };
}

interface HfRevisionInfo {
  siblings: Sibling[] | null;
  gone?: boolean;
  gated?: boolean;
  license?: string;
  base?: BaseModel | null;
}

async function hfRevision(repo: string, commit: string, fetchImpl: FetchImpl, timeoutMs: number): Promise<HfRevisionInfo> {
  const res = await fetchImpl(`${HF_API}/${repo}/revision/${commit}?blobs=true`, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    // Hugging Face answers 401 for a repo that doesn't exist or went private, 404 for a missing revision.
    return { siblings: null, gone: res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410 };
  }
  const json = (await res.json()) as { siblings?: Sibling[]; gated?: unknown; tags?: unknown; cardData?: { license?: unknown; license_name?: unknown; base_model?: unknown; base_model_relation?: unknown } };
  const license = cardLicenseOf(json.cardData);
  return {
    siblings: Array.isArray(json.siblings) ? json.siblings : null,
    ...(json.gated !== undefined ? { gated: json.gated === true || json.gated === "auto" || json.gated === "manual" } : {}),
    ...(license ? { license } : {}),
    base: baseModelOf(json),
  };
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

/** How many licence files of a source are fetched to compare with a pinned licence text. */
const MAX_LICENSE_FILES_FETCHED = 4;

/** Is the pinned licence text one of the repo's licence files at that commit? undefined when it couldn't be told. */
async function hfLicenseText(pinned: LicenseFileRef, repo: string, commit: string, siblings: Sibling[], fetchImpl: FetchImpl, timeoutMs: number): Promise<boolean | undefined> {
  const paths = licensePathsFirst(siblings.map((s) => s?.rfilename).filter((n): n is string => typeof n === "string")).slice(0, MAX_LICENSE_FILES_FETCHED);
  let unread = 0;
  for (const path of paths) {
    const s = siblings.find((x) => x.rfilename === path)!;
    const size = s.lfs?.size ?? s.size;
    if (typeof size === "number" && size !== pinned.size) continue;
    if (s.lfs?.sha256) {
      if (s.lfs.sha256.toLowerCase() === pinned.sha256) return true;
      continue;
    }
    const sha = await sha256Of(`${HF_ORIGIN}/${repo}/resolve/${commit}/${encodeURIComponent(path)}`, fetchImpl, timeoutMs, MAX_LICENSE_FILE_BYTES);
    if (sha === null) unread++;
    else if (sha === pinned.sha256) return true;
  }
  return unread ? undefined : false;
}

async function checkHfRepo(body: Extract<ModelManifestBody, { kind: "repo" }>, repo: string, commit: string, siblings: Sibling[], fetchImpl: FetchImpl, timeoutMs: number): Promise<WitnessResult> {
  const byPath = new Map(siblings.filter((s) => typeof s?.rfilename === "string").map((s) => [s.rfilename!, s]));
  let budget = WITNESS_DOWNLOAD_BUDGET;
  let unchecked = 0;
  let tooBig = 0;
  const differs = (path: string): WitnessResult => ({ match: false, reason: `${path} is not the file at that commit` });
  for (const f of body.files) {
    const s = byPath.get(f.path);
    if (!s) return differs(f.path);
    const size = s.lfs?.size ?? s.size;
    if (typeof size === "number" && size !== f.size) return differs(f.path);
    if (s.lfs) {
      if (s.lfs.sha256?.toLowerCase() !== f.sha256) return differs(f.path);
      continue;
    }
    // Not in LFS: Hugging Face only gives the git blob id, so fetch the (small) file and hash it.
    if (f.size > WITNESS_SMALL_FILE_MAX || f.size > budget) {
      tooBig++;
      continue;
    }
    budget -= f.size;
    const sha = await sha256Of(`${HF_ORIGIN}/${repo}/resolve/${commit}/${f.path.split("/").map(encodeURIComponent).join("/")}`, fetchImpl, timeoutMs, WITNESS_SMALL_FILE_MAX);
    if (sha === null) unchecked++;
    else if (sha !== f.sha256) return differs(f.path);
  }
  if (unchecked) return { match: null, unreachable: true, reason: `${unchecked} small file${unchecked === 1 ? "" : "s"} couldn't be fetched to compare` };
  // Over the limits: trying again in a few minutes wouldn't change that, so it waits for the daily recheck.
  if (tooBig) return { match: null, reason: `${tooBig} file${tooBig === 1 ? " is" : "s are"} too large to fetch and compare` };
  return { match: true };
}

async function checkModelScope(body: ModelManifestBody, repo: string, commit: string, fetchImpl: FetchImpl, timeoutMs: number): Promise<WitnessResult> {
  const files = await listModelScopeFiles(repo, commit, fetchImpl, AbortSignal.timeout(timeoutMs));
  // The card's licence is a second request; the verdict never depends on it.
  const license = await modelScopeLicense(repo, fetchImpl, AbortSignal.timeout(timeoutMs)).catch(() => null);
  const blobs = files.filter((f) => f.Type === "blob" && typeof f.Path === "string");
  // ModelScope lists every file's SHA-256, so a pinned licence text is compared without a download.
  const pinned = body.licenseFile;
  const licenseText = pinned ? blobs.some((f) => licensePathsFirst([f.Path!]).length === 1 && f.Sha256?.toLowerCase() === pinned.sha256 && f.Size === pinned.size) : undefined;
  const card = { ...(license ? { license } : {}), ...(licenseText !== undefined ? { licenseText } : {}) };
  if (body.kind === "repo") {
    const byPath = new Map(blobs.map((f) => [f.Path!, f]));
    const bad = body.files.find((f) => {
      const m = byPath.get(f.path);
      return !(m && m.Size === f.size && m.Sha256?.toLowerCase() === f.sha256);
    });
    return bad ? { match: false, reason: `${bad.path} is not the file at that commit`, ...card } : { match: true, ...card };
  }
  const bySha = new Map<string, number | undefined>();
  for (const f of blobs) if (f.Sha256) bySha.set(f.Sha256.toLowerCase(), f.Size);
  return { ...everyFileListed(body, (sha) => (bySha.has(sha) ? { size: bySha.get(sha) } : null), "ModelScope"), ...card };
}

const MAX_OLLAMA_MANIFEST = 1024 * 1024;

async function fetchOllamaManifest(url: string, fetchImpl: FetchImpl, timeoutMs: number): Promise<{ text: string | null; status: number }> {
  const res = await fetchImpl(url, { headers: { accept: MEDIA_MANIFEST_V2 }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return { text: null, status: res.status };
  }
  const text = await res.text();
  return { text: text.length > MAX_OLLAMA_MANIFEST ? null : text, status: res.status };
}

/**
 * The Ollama library as upstream. The registry manifest pinned by `manifestDigest` is asked for
 * by digest first; the public registry only serves tags, so then by tag. When the bytes hash to
 * the pinned digest the layers decide (true / false). When the tag has moved on since, a layer
 * match still confirms the files (true), but a mismatch can't tell an old release from a fake one
 * (null). Every layer counts: kind "ollama" must have exactly the registry manifest's layers
 * (digest and size, nothing more, nothing less); kind "files" only files that are layers.
 */
export async function checkOllamaRegistryDetailed(body: ModelManifestBody, up: UpstreamInfo, fetchImpl: FetchImpl, timeoutMs = 10_000): Promise<WitnessResult> {
  if (body.kind === "repo" || !up.manifestDigest || !/^sha256:[0-9a-f]{64}$/.test(up.manifestDigest)) return { match: null, reason: "the source isn't pinned to a manifest digest" };
  if (!/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(up.repo) || !/^[A-Za-z0-9][\w.-]{0,127}$/.test(up.revision)) return { match: null, reason: "the source name isn't valid" };
  const first = await fetchOllamaManifest(ollamaManifestUrlFor(up.repo, up.manifestDigest), fetchImpl, timeoutMs).catch(() => ({ text: null, status: 0 }));
  let raw = first.text;
  let pinned = raw !== null && `sha256:${createHash("sha256").update(raw).digest("hex")}` === up.manifestDigest;
  if (!pinned) {
    const byTag = await fetchOllamaManifest(ollamaManifestUrlFor(up.repo, up.revision), fetchImpl, timeoutMs);
    raw = byTag.text;
    if (raw === null) return byTag.status === 404 ? { match: null, gone: true, reason: "the source is no longer available" } : { match: null, unreachable: true, reason: "the Ollama library couldn't be reached" };
    pinned = `sha256:${createHash("sha256").update(raw).digest("hex")}` === up.manifestDigest;
  }
  const moved = "the tag has moved on since, so the pinned release can't be fetched to compare";
  let layers: Array<{ digest: string; size: number; mediaType?: string }>;
  let config: { digest: string; size: number };
  try {
    const m = parseOllamaManifest(raw!);
    config = m.config;
    layers = [m.config, ...m.layers];
  } catch {
    return pinned ? { match: false, reason: "the registry manifest can't be read" } : { match: null, reason: moved };
  }
  const bySha = new Map(layers.map((l) => [l.digest.replace(/^sha256:/, ""), l.size]));
  const filesMatch = body.files.every((f) => bySha.get(f.sha256) === f.size);
  const match = body.kind === "ollama" ? filesMatch && bySha.size === body.files.length : filesMatch && body.files.length > 0;
  // The library has no licence identifier, only (sometimes) a licence text layer: a pinned
  // licence text is compared with the release's licence layers.
  const pinnedText = body.licenseFile;
  const licenseText = pinnedText ? layers.some((l) => l.mediaType === "application/vnd.ollama.image.license" && l.digest === `sha256:${pinnedText.sha256}` && l.size === pinnedText.size) : undefined;
  // Its precision, from the release's config layer: full precision is an original, anything else a quantization.
  if (match) return { match: true, fileType: await ollamaFileType(up.repo, config, fetchImpl, timeoutMs), ...(licenseText !== undefined ? { licenseText } : {}) };
  return pinned ? { match: false, reason: "its layers are not the ones of that release" } : { match: null, reason: moved };
}

export async function checkOllamaRegistry(body: ModelManifestBody, up: UpstreamInfo, fetchImpl: FetchImpl, timeoutMs = 10_000): Promise<boolean | null> {
  return (await checkOllamaRegistryDetailed(body, up, fetchImpl, timeoutMs)).match;
}
