import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { downloadVerified, type FetchImpl } from "../download.js";
import { splitGgufName } from "../gguf.js";
import { checkGgufWeights, httpPrefix, UnusableGgufError, type GgufCheckResult } from "../ggufcheck.js";
import { sha256File } from "../hash.js";
import { installIntoHfCache } from "../hfcache.js";
import { cleanStaging, installGgufFiles, installOllamaAsFiles, installRepoFolder, repoFolderName, stagingDir, type InstallResult, type InstallTarget, type VerifiedGgufFile } from "../install.js";
import type { GgufUpstream, RepoUpstream } from "../manifest.js";
import { blobPath, checkLayerPolicy, installOllamaModel, MEDIA_MODEL, MEDIA_PROJECTOR } from "../ollama.js";
import { SOURCE_NOTE } from "../repos.js";
import { checkFileOnDisk } from "../safety.js";
import { lookupHuggingFace } from "./huggingface.js";
import { lookupModelScope } from "./modelscope.js";
import { lookupOllamaLibrary } from "./ollama.js";
import { SOURCE_LABELS, type GetOption, type InstallTargetKind, type LookupOptions, type SourceFile, type SourceKind, type SourceListing } from "./types.js";
import { lookupDirectLink } from "./url.js";

export * from "./types.js";
export { lookupHuggingFace } from "./huggingface.js";
export { lookupModelScope, parseModelScopeRef } from "./modelscope.js";
export { lookupOllamaLibrary, parseOllamaLibraryRef } from "./ollama.js";
export { lookupDirectLink, parseDirectLink } from "./url.js";
import { directLinkGuard } from "./url.js";

/**
 * Turn a source spec into a source and its input:
 *   hf:org/repo[@rev] · huggingface.co/… links           → Hugging Face
 *   ollama:llama3.1:8b · ollama.com/library/… links     → the Ollama library
 *   modelscope:org/repo[@rev] · modelscope.cn/… links    → ModelScope
 *   https://… (anything else)                             → a direct link to one file
 * Returns null for a plain name (e.g. a catalog model name).
 */
export function parseSourceSpec(spec: string): { source: SourceKind; input: string } | null {
  const s = spec.trim();
  const prefix = /^(hf|huggingface|ollama|modelscope|ms):(?!\/\/)(.+)$/i.exec(s);
  if (prefix) {
    const p = prefix[1]!.toLowerCase();
    const source: SourceKind = p === "hf" || p === "huggingface" ? "huggingface" : p === "ollama" ? "ollama" : "modelscope";
    return { source, input: prefix[2]! };
  }
  if (/^https?:\/\//i.test(s)) {
    let host = "";
    try {
      host = new URL(s).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      return { source: "url", input: s };
    }
    if (host === "huggingface.co" || host === "hf.co") {
      // A link to one file under /resolve/ is still a Hugging Face model (pinned, verified, token-aware).
      return { source: "huggingface", input: s };
    }
    if (host === "modelscope.cn" || host === "modelscope.ai") return { source: "modelscope", input: s };
    if (host === "ollama.com") return { source: "ollama", input: s };
    return { source: "url", input: s };
  }
  if (/^hf\.co\//i.test(s)) return { source: "huggingface", input: s };
  return null;
}

export async function lookupSource(source: SourceKind, input: string, opts: LookupOptions = {}): Promise<SourceListing> {
  switch (source) {
    case "huggingface":
      return lookupHuggingFace(input, opts);
    case "modelscope":
      return lookupModelScope(input, opts);
    case "ollama":
      return lookupOllamaLibrary(input, opts);
    case "url":
      return lookupDirectLink(input, opts);
  }
}

/** What to call a model downloaded from a source when it is shared (and the upstream to record). */
export type ShareHint =
  | { kind: "ollama"; name: string; upstream?: GgufUpstream }
  | { kind: "files"; name: string; dir: string; fileNames: string[]; upstream?: GgufUpstream }
  | { kind: "repo"; name: string; dir: string; upstream?: RepoUpstream }
  | { kind: "none"; reason: string };

export interface GetResult extends InstallResult {
  /** Final location of every file, with its verified SHA-256. */
  files: Array<{ path: string; sha256: string; size: number; diskPath: string }>;
  /** Other files written next to them (an Ollama model's Modelfile and chat template). */
  extras?: string[];
  share: ShareHint;
}

export interface GetOptions {
  /** Install name for GGUF models going into Ollama. */
  name?: string;
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
  onProgress?: (downloaded: number, total: number, file: string) => void;
  /** Read each GGUF weights file's header first and refuse an unusable set before downloading (default true). */
  checkGguf?: boolean;
  /** What the header check could and couldn't read. */
  onGgufCheck?: (r: GgufCheckResult) => void;
  /** A pasted link: how host names are resolved to check they are public (see LookupOptions.resolveHost). */
  resolveHost?: (host: string) => Promise<string[]>;
  /**
   * A SHA-256 the person gave (--sha256): one of the downloaded files must have it, whatever the
   * source. Refused before downloading when the source's own hashes already rule it out, and
   * after (with the download deleted) when it only shows once the bytes are here.
   */
  sha256?: string;
}

/** The SHA-256 a person typed, normalised; throws when it isn't one. */
export function parseExpectedSha256(value: string | undefined): string | null {
  const sha = value?.trim().toLowerCase().replace(/^sha256:/, "") || null;
  if (sha && !/^[0-9a-f]{64}$/.test(sha)) throw new Error("The expected SHA-256 should be 64 hexadecimal characters.");
  return sha;
}

/** The weights files of a GGUF option, in load order (projectors aren't models on their own). */
export function ggufWeightsOf(option: GetOption): SourceFile[] {
  if (option.kind === "file") return option.format === "gguf" ? option.files : [];
  if (option.kind === "gguf" || option.kind === "ollama") return option.files.filter((f) => f.mediaType === MEDIA_MODEL);
  return [];
}

/**
 * Read the start of each GGUF weights file and refuse up front when they can't make a usable
 * model (a part of a split set without the others, an adapter or projector as the model).
 * Throws UnusableGgufError; anything it can't read is left to the checks after the download.
 */
export async function checkOptionGguf(listing: SourceListing, option: GetOption, opts: Pick<GetOptions, "fetchImpl" | "resolveHost"> = {}): Promise<GgufCheckResult> {
  // A pasted link (and whatever it redirects to) must lead to a public host; the fixed sources are public by name.
  const guard = listing.source === "url" ? directLinkGuard(opts) : undefined;
  const weights = ggufWeightsOf(option);
  if (!weights.length) return { checked: [], skipped: [] };
  return checkGgufWeights(
    weights.map((f) => ({
      name: option.kind === "ollama" ? option.installName : f.path.split("/").at(-1)!,
      size: f.size,
      prefix: httpPrefix(f.url, { fetchImpl: opts.fetchImpl, headers: listing.auth?.headers, authOrigin: listing.auth?.origin, guard }),
    })),
  );
}

/**
 * Read the start of each GGUF option's weights (a few hundred KB each, in parallel) when a
 * listing opens, so files that can't make a model on their own (a lone split part, an adapter
 * or projector) are shown as unavailable before anyone picks them. File names alone can't tell.
 * Options that can't be checked in time stay available; the download checks them again.
 */
export async function screenGgufOptions(listing: SourceListing, opts: { fetchImpl?: FetchImpl; timeoutMs?: number; concurrency?: number } = {}): Promise<void> {
  const todo = listing.options.filter((o): o is Extract<GetOption, { kind: "gguf" }> => o.kind === "gguf" && !o.unavailable);
  const deadline = Date.now() + (opts.timeoutMs ?? 4000);
  let next = 0;
  const worker = async () => {
    while (next < todo.length && Date.now() < deadline) {
      const option = todo[next++]!;
      const left = Math.max(500, deadline - Date.now());
      try {
        await Promise.race([
          checkGgufWeightsOf(listing, option, opts.fetchImpl, [512 * 1024]),
          new Promise((resolve) => setTimeout(resolve, left)),
        ]);
      } catch (err) {
        if (err instanceof UnusableGgufError) option.unavailable = err.message.replace(/\s*Nothing was downloaded\.$/, "");
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? 10, todo.length) }, worker));
}

function checkGgufWeightsOf(listing: SourceListing, option: GetOption, fetchImpl: FetchImpl | undefined, steps: number[]): Promise<GgufCheckResult> {
  const weights = ggufWeightsOf(option);
  if (!weights.length) return Promise.resolve({ checked: [], skipped: [] });
  return checkGgufWeights(
    weights.map((f) => ({
      name: f.path.split("/").at(-1)!,
      size: f.size,
      prefix: httpPrefix(f.url, { fetchImpl, headers: listing.auth?.headers, authOrigin: listing.auth?.origin, timeoutMs: 3500 }),
    })),
    { steps },
  );
}

export function targetKind(t: InstallTarget): InstallTargetKind {
  return t.kind;
}

function friendlyTarget(t: InstallTargetKind): string {
  return t === "hf-cache" ? "the Hugging Face cache" : t === "ollama" ? "Ollama" : "a folder";
}

/** Download every file of one option, verify it, check its content, and install it at `target`. */
export async function downloadOption(listing: SourceListing, option: GetOption, target: InstallTarget, opts: GetOptions = {}): Promise<GetResult> {
  if (!option.targets.includes(target.kind)) {
    const why = option.kind === "snapshot" ? "Safetensors models go into the Hugging Face cache or a folder." : `This model can go into ${option.targets.map(friendlyTarget).join(" or ")}.`;
    throw new Error(`It can't be installed into ${friendlyTarget(target.kind)}. ${why}`);
  }
  if (option.kind === "snapshot" && option.incomplete) throw new Error(`This model is incomplete upstream (${option.incomplete}).`);
  if (option.kind === "gguf" && option.unavailable) throw new Error(option.unavailable);
  const expected = parseExpectedSha256(opts.sha256);
  if (expected && option.files.every((f) => f.sha256) && !option.files.some((f) => f.sha256 === expected)) {
    throw new Error(
      `Refusing to download: ${SOURCE_LABELS[listing.source]} gives ${option.files.length === 1 ? `SHA-256 ${option.files[0]!.sha256} for ${option.files[0]!.path}` : `no file here with that SHA-256`}, not the ${expected} you entered. Nothing was downloaded.`,
    );
  }
  if (opts.checkGguf !== false) {
    const check = await checkOptionGguf(listing, option, opts);
    opts.onGgufCheck?.(check);
  }
  const staging = stagingDir(target);
  const label = SOURCE_LABELS[listing.source];
  const total = option.size ?? 0;
  let base = 0;
  const got: Array<{ file: SourceFile; path: string; sha256: string; size: number; reused: boolean }> = [];
  try {
    for (const f of option.files) {
      // An Ollama blob we already have is reused as is.
      if (target.kind === "ollama" && f.sha256 && f.size !== null) {
        const existing = blobPath(target.root, `sha256:${f.sha256}`);
        if ((await sha256File(existing).catch(() => null)) === f.sha256) {
          got.push({ file: f, path: existing, sha256: f.sha256, size: f.size, reused: true });
          base += f.size;
          opts.onProgress?.(base, total, f.path);
          continue;
        }
      }
      const r = await downloadVerified({ url: f.url, size: f.size, sha256: f.sha256, gitOid: f.gitOid ?? null, name: f.path.split("/").at(-1)! }, staging, {
        fetchImpl: opts.fetchImpl,
        signal: opts.signal,
        headers: listing.auth?.headers,
        authOrigin: listing.auth?.origin,
        label: label.replace(/^the /, ""),
        ...(listing.source === "url" ? { label: "the website", expected: "the SHA-256 you entered", guard: directLinkGuard(opts) } : {}),
        onProgress: (n, t) => opts.onProgress?.(base + n, total || base + t, f.path),
      });
      base += r.size;
      got.push({ file: f, path: r.path, sha256: r.sha256, size: r.size, reused: false });
      // Content check before anything is installed: GGUF magic, safetensors header, JSON, layer policy.
      try {
        if (f.role === "ollama-layer" || f.mediaType === MEDIA_MODEL || f.mediaType === MEDIA_PROJECTOR) await checkLayerPolicy(r.path, { mediaType: f.mediaType, digest: `sha256:${r.sha256}`, size: r.size });
        else await checkFileOnDisk(r.path, { path: f.path, size: r.size, mediaType: f.mediaType, role: f.role });
      } catch (err) {
        await unlink(r.path).catch(() => undefined);
        throw new Error(`Refusing to install ${f.path}: ${(err as Error).message} (deleted the download).`);
      }
    }
    if (expected && !got.some((g) => g.sha256 === expected)) {
      for (const g of got) if (!g.reused) await unlink(g.path).catch(() => undefined);
      throw new Error(`Refusing to install: ${got.length === 1 ? `${got[0]!.file.path} has SHA-256 ${got[0]!.sha256}` : "none of the downloaded files has the SHA-256"}, not the ${expected} you entered (deleted the download).`);
    }
    const result = await install(listing, option, target, got, opts);
    await cleanStaging(target);
    return result;
  } catch (err) {
    await cleanStaging(target);
    throw err;
  }
}

async function install(
  listing: SourceListing,
  option: GetOption,
  target: InstallTarget,
  got: Array<{ file: SourceFile; path: string; sha256: string; size: number; reused: boolean }>,
  opts: GetOptions,
): Promise<GetResult> {
  const ref = listing.revision && listing.revision !== listing.pinned ? { ref: listing.revision, overwriteRef: true } : {};

  if (option.kind === "ollama") {
    if (target.kind === "ollama") {
      const sources = new Map(got.map((g) => [`sha256:${g.sha256}`, g.path]));
      await installOllamaModel(target.root, option.ref, option.rawManifest, sources, { move: true });
      return {
        target: "ollama",
        where: option.installName,
        runCommand: `ollama run ${option.installName}`,
        files: got.map((g) => ({ path: g.file.path, sha256: g.sha256, size: g.size, diskPath: blobPath(target.root, `sha256:${g.sha256}`) })),
        share: { kind: "ollama", name: option.installName, ...(listing.ollamaUpstream ? { upstream: listing.ollamaUpstream } : {}) },
      };
    }
    // To a folder: the GGUF weights (and projector) under readable names, and a Modelfile with Ollama's template and settings.
    const dir = (target as { dir: string }).dir;
    const saved = await installOllamaAsFiles(
      option.ref,
      option.installName,
      got.map((g) => ({ mediaType: g.file.mediaType, sha256: g.sha256, size: g.size, path: g.path, keepSource: g.reused })),
      dir,
    );
    const weightsAndProjectors = saved.files.filter((f) => f.mediaType === MEDIA_MODEL || f.mediaType === MEDIA_PROJECTOR);
    return {
      target: "folder",
      where: dir,
      files: saved.files.map((f) => ({ path: f.fileName, sha256: f.sha256, size: f.size, diskPath: f.diskPath })),
      extras: saved.extras,
      share: { kind: "files", name: option.installName, dir, fileNames: weightsAndProjectors.map((f) => f.fileName), ...(listing.ollamaUpstream ? { upstream: listing.ollamaUpstream } : {}) },
    };
  }

  if (option.kind === "gguf" || (option.kind === "file" && option.format === "gguf")) {
    const name = opts.name ?? option.installName;
    if (target.kind === "hf-cache") {
      const snapshot = await installIntoHfCache(
        target.cache,
        listing.repo,
        listing.pinned,
        got.map((g) => ({ path: g.file.path, size: g.size, sha256: g.sha256, lfs: true, src: g.path, keepSource: g.reused })),
        ref,
      );
      return {
        target: "hf-cache",
        where: snapshot,
        files: got.map((g) => ({ path: g.file.path, sha256: g.sha256, size: g.size, diskPath: join(snapshot, ...g.file.path.split("/")) })),
        share: { kind: "files", name, dir: snapshot, fileNames: got.map((g) => g.file.path), ...(listing.ggufUpstream ? { upstream: listing.ggufUpstream } : {}) },
      };
    }
    const files: VerifiedGgufFile[] = got.map((g) => ({
      fileName: g.file.path.split("/").at(-1)!,
      sha256: g.sha256,
      size: g.size,
      mediaType: g.file.mediaType,
      path: g.path,
      keepSource: g.reused,
    }));
    // A projector next to one weights file is fine; several weights files must be one split set.
    const weightFiles = files.filter((f) => f.mediaType === MEDIA_MODEL);
    if (weightFiles.length > 1 && weightFiles.some((f) => !splitGgufName(f.fileName))) throw new Error("several weights files must form one split set");
    const r = await installGgufFiles(files, name, target);
    const finalPath = (f: VerifiedGgufFile) => (target.kind === "ollama" ? blobPath(target.root, `sha256:${f.sha256}`) : join((target as { dir: string }).dir, f.fileName));
    return {
      ...r,
      files: files.map((f) => ({ path: f.fileName, sha256: f.sha256, size: f.size, diskPath: finalPath(f) })),
      share:
        target.kind === "ollama"
          ? { kind: "ollama", name: r.where }
          : { kind: "files", name, dir: r.where, fileNames: files.map((f) => f.fileName), ...(listing.ggufUpstream ? { upstream: listing.ggufUpstream } : {}) },
    };
  }

  // A repository snapshot, or a single safetensors file.
  if (target.kind === "hf-cache") {
    const snapshot = await installIntoHfCache(
      target.cache,
      listing.repo,
      listing.pinned,
      got.map((g) => ({ path: g.file.path, size: g.size, sha256: g.sha256, lfs: g.file.lfs ?? true, ...(g.file.gitOid ? { gitOid: g.file.gitOid } : {}), src: g.path, keepSource: g.reused })),
      ref,
    );
    return {
      target: "hf-cache",
      where: snapshot,
      files: got.map((g) => ({ path: g.file.path, sha256: g.sha256, size: g.size, diskPath: join(snapshot, ...g.file.path.split("/")) })),
      share: { kind: "repo", name: listing.repo, dir: snapshot, ...(listing.repoUpstream ? { upstream: listing.repoUpstream } : {}) },
    };
  }
  if (target.kind !== "folder") throw new Error("Safetensors models go into the Hugging Face cache or a folder.");
  const dir = option.kind === "file" ? target.dir : join(target.dir, repoFolderName(listing.repo));
  await installRepoFolder(
    got.map((g) => ({ path: g.file.path, sha256: g.sha256, size: g.size, src: g.path, keepSource: g.reused })),
    dir,
  );
  if (option.kind === "snapshot" && listing.repoUpstream) await writeFile(join(dir, SOURCE_NOTE), `${JSON.stringify(listing.repoUpstream)}\n`).catch(() => undefined);
  return {
    target: "folder",
    where: dir,
    files: got.map((g) => ({ path: g.file.path, sha256: g.sha256, size: g.size, diskPath: join(dir, ...g.file.path.split("/")) })),
    share:
      option.kind === "file"
        ? { kind: "none", reason: "A single safetensors file isn't a complete model. Put it in a folder with its config and tokenizer to share it." }
        : { kind: "repo", name: listing.repo, dir, ...(listing.repoUpstream ? { upstream: listing.repoUpstream } : {}) },
  };
}

/** Pick an option by id, quant label or file name (CLI convenience). */
export function findOption(listing: SourceListing, want: string | undefined): GetOption | undefined {
  if (!want) return undefined;
  const w = want.toLowerCase();
  const base = (p: string) => p.split("/").at(-1)!.toLowerCase();
  return (
    listing.options.find((o) => o.id.toLowerCase() === w || o.files.some((f) => f.path.toLowerCase() === w)) ??
    listing.options.find((o) => o.kind === "gguf" && o.quant?.toLowerCase() === w) ??
    // A bare file name finds the file in whatever subfolder it sits (as `hf --get` does).
    listing.options.find((o) => o.kind !== "snapshot" && o.files.some((f) => base(f.path) === w)) ??
    listing.options.find((o) => o.label.toLowerCase().includes(w)) ??
    listing.options.find((o) => o.kind !== "snapshot" && base(o.id).includes(w))
  );
}
export { adviseGguf, hfRefFromPaste, hfSearchUrl, parseHfSearch, quantGroup, searchHf, type HfSearchResult, type VariantAdvice } from "./hfsearch.js";
