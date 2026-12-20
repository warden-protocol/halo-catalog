import { fetchFollow } from "../download.js";
import { HF_ORIGIN, hfAuthHeaders, hfListingFromTree, hfResolveUrl, hfToken, listHfTree, parseHfRef, type HfGgufModel, type HfRef, type TreeEntry } from "../hf.js";
import { classifyFile, matchesFilters, MEDIA_SAFETENSORS, SMALL_FILE_MAX_BYTES, isWeightsMedia } from "../safety.js";
import type { GgufOption, LookupOptions, RefusedFile, SnapshotOption, SourceFile, SourceListing } from "./types.js";

/**
 * Hugging Face, any repo. GGUF repos offer one option per quantization (as before); repos
 * with safetensors weights offer a whole-repo snapshot: config, tokenizer, chat template,
 * licence and every *.safetensors shard, pinned to the resolved commit.
 *
 * LFS files are verified against lfs.oid (their SHA-256). Small files kept in git without
 * LFS have no SHA-256 in the API, only the git blob id (sha1 of "blob <len>\0" + content):
 * the download checks that, and computes the SHA-256 for the manifest.
 */

/** Turn tree entries into snapshot files (allowed types only) and refused files with reasons. */
export function snapshotFilesFromTree(
  repo: string,
  commit: string,
  entries: TreeEntry[],
  opts: { include?: string[]; exclude?: string[] } = {},
): { files: SourceFile[]; refused: RefusedFile[] } {
  const files: SourceFile[] = [];
  const refused: RefusedFile[] = [];
  const include = opts.include ?? [];
  // GGUF files are offered one quantization at a time, not as part of a snapshot, unless asked for.
  const exclude = [...(opts.exclude ?? []), ...(include.some((g) => /gguf/i.test(g)) ? [] : ["*.gguf"])];
  // Two names that differ only in letter case (README.md and README.MD) are one file on macOS and Windows, and a
  // listing can't hold both: the first in order is kept.
  const seen = new Map<string, string>();
  for (const e of [...entries].sort((a, b) => (String(a?.path) < String(b?.path) ? -1 : 1))) {
    if (e?.type !== "file" || typeof e.path !== "string") continue;
    const size = e.lfs?.size ?? e.size ?? null;
    const c = classifyFile(e.path);
    if (!c.ok) {
      if (c.kind !== "hidden") refused.push({ path: e.path, size, reason: c.reason, kind: c.kind });
      continue;
    }
    if (!matchesFilters(e.path, include, exclude)) continue;
    if (typeof size !== "number" || size <= 0) continue; // empty placeholder files
    if (!isWeightsMedia(c.mediaType) && size > SMALL_FILE_MAX_BYTES) {
      refused.push({ path: e.path, size, reason: `Unusually large for a ${c.role} file.`, kind: "size" });
      continue;
    }
    const lfsSha = e.lfs?.oid?.toLowerCase().replace(/^sha256:/, "");
    const lfs = !!e.lfs;
    if (lfs && (!lfsSha || !/^[0-9a-f]{64}$/.test(lfsSha))) {
      refused.push({ path: e.path, size, reason: "Hugging Face gives no fingerprint for it.", kind: "unverifiable" });
      continue;
    }
    const gitOid = !lfs && typeof e.oid === "string" && /^[0-9a-f]{40}$/.test(e.oid) ? e.oid : undefined;
    if (!lfs && !gitOid) {
      refused.push({ path: e.path, size, reason: "Hugging Face gives no fingerprint for it.", kind: "unverifiable" });
      continue;
    }
    const twin = seen.get(e.path.toLowerCase());
    if (twin) {
      refused.push({ path: e.path, size, reason: `Same name as ${twin} apart from letter case: only one of them is kept.`, kind: "path" });
      continue;
    }
    seen.set(e.path.toLowerCase(), e.path);
    files.push({
      path: e.path,
      size,
      sha256: lfs ? lfsSha! : null,
      ...(gitOid ? { gitOid } : {}),
      lfs,
      url: hfResolveUrl(repo, commit, e.path),
      role: c.role,
      mediaType: c.mediaType,
    });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { files, refused };
}

/** Shards named by a *.safetensors.index.json that are not in the listing. */
export function missingShards(paths: string[], indexes: Array<{ path: string; json: unknown }>): string[] {
  const have = new Set(paths);
  const missing = new Set<string>();
  for (const ix of indexes) {
    const map = (ix.json as { weight_map?: Record<string, unknown> })?.weight_map;
    if (!map || typeof map !== "object") continue;
    const dir = ix.path.includes("/") ? ix.path.slice(0, ix.path.lastIndexOf("/") + 1) : "";
    for (const v of Object.values(map)) if (typeof v === "string" && !have.has(dir + v)) missing.add(dir + v);
  }
  return [...missing];
}

export function snapshotOption(files: SourceFile[], missing: string[]): SnapshotOption | null {
  const weights = files.filter((f) => f.role === "weights");
  if (weights.length === 0) return null;
  return {
    kind: "snapshot",
    id: "snapshot",
    label: "Whole model",
    files,
    size: files.every((f) => f.size !== null) ? files.reduce((n, f) => n + f.size!, 0) : null,
    format: weights.some((f) => f.mediaType === MEDIA_SAFETENSORS) ? "safetensors" : "gguf",
    targets: ["hf-cache", "folder"],
    ...(missing.length ? { incomplete: `Missing from the repo: ${missing.slice(0, 3).join(", ")}${missing.length > 3 ? "…" : ""}` } : {}),
  };
}

/** One option per GGUF model, plus split sets with missing parts as unavailable options (with the reason). */
export function ggufOptions(listing: Pick<ReturnType<typeof hfListingFromTree>, "models" | "incompleteModels">, urlFor: (path: string) => string): GgufOption[] {
  const option = (m: HfGgufModel, unavailable?: string): GgufOption => ({
    kind: "gguf",
    id: m.id,
    label: m.dir ? `${m.dir}/${m.stem}` : m.stem,
    quant: m.quant,
    split: m.split,
    installName: m.suggestedName,
    size: m.size,
    files: m.files.map((f) => ({ path: f.path, size: f.size, sha256: f.sha256, lfs: true, url: urlFor(f.path), role: "weights" as const, mediaType: f.mediaType })),
    targets: ["ollama", "folder", "hf-cache"],
    ...(unavailable ? { unavailable } : {}),
  });
  return [...listing.models.map((m) => option(m)), ...(listing.incompleteModels ?? []).map((m) => option(m, m.reason))];
}

/** List a Hugging Face repo: GGUF variants and/or a whole-repo snapshot, pinned to a commit. */
export async function lookupHuggingFace(input: string | HfRef, opts: LookupOptions = {}): Promise<SourceListing> {
  const ref = typeof input === "string" ? parseHfRef(input) : input;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const token = hfToken(opts.hfToken);
  const { commit, entries } = await listHfTree(ref, fetchImpl, opts.signal, token);
  const gguf = hfListingFromTree(ref, commit, entries);
  const { files, refused } = snapshotFilesFromTree(ref.repo, commit, entries, opts);
  const indexes: Array<{ path: string; json: unknown }> = [];
  for (const f of files.filter((x) => x.path.endsWith(".safetensors.index.json"))) {
    // Small JSON; fetched to check that every shard it names is in the repo.
    const res = await fetchFollow(f.url, { headers: hfAuthHeaders(token), authOrigin: HF_ORIGIN, signal: opts.signal ?? AbortSignal.timeout(20_000) }, fetchImpl).catch(() => null);
    if (res?.ok) indexes.push({ path: f.path, json: await res.json().catch(() => null) });
  }
  const snap = snapshotOption(files, missingShards(files.map((f) => f.path), indexes));
  const options = [...(snap ? [snap] : []), ...ggufOptions(gguf, (p) => hfResolveUrl(ref.repo, commit, p))];
  return {
    source: "huggingface",
    repo: ref.repo,
    revision: ref.revision,
    pinned: commit,
    options,
    refused,
    incomplete: gguf.incomplete,
    ggufUpstream: gguf.upstream,
    repoUpstream: { source: "huggingface", repo: ref.repo, revision: commit, ...(ref.revision !== commit ? { ref: ref.revision } : {}) },
    ...(token ? { auth: { headers: hfAuthHeaders(token), origin: HF_ORIGIN } } : {}),
  };
}
