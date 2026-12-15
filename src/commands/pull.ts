import { mkdir, mkdtemp, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { CatalogEntry, ModelDetail } from "../api.js";
import { IndexerClient, offlineIndexer, type IndexerApi } from "../client.js";
import { assess, attestersByHash, canonicalManifest, checkUpstreamMatch, describeAssessment, parseTrustedList, upstreamManifest, rankEntries, trustMap, unverifiedExplanation, verifiedSet, type Assessment, type TrustMap } from "../trust.js";
import { createEngine, listFlag, WebTorrentEngine, type TorrentEngine } from "../engine/index.js";
import type { DownloadOptions } from "../engine/types.js";
import { sha256File } from "../hash.js";
import { downloadVerified } from "../download.js";
import { guessLfs, hfHubCache, hfRepoFolderName, installIntoHfCache } from "../hfcache.js";
import { cleanStaging, installGgufFiles, installOllamaAsFiles, installRepoFolder, repoFolderName, stagingDir, type InstallResult, type InstallTarget, type VerifiedGgufFile } from "../install.js";
import { checkManifestFileOnDisk, licenseIsRedistributable, upstreamOf, verifyManifest, type ManifestFile, type ManifestKind, type SignedManifest } from "../manifest.js";
import { blobPath, DEFAULT_HOST, formatModelRef, installOllamaModel, MEDIA_MODEL, modelsRoot, parseModelName } from "../ollama.js";
import { checkGgufWeights, filePrefix, httpPrefix, type PrefixFetcher } from "../ggufcheck.js";
import { peerPrefix } from "../template.js";
import { readTorrent } from "../torrent.js";
import { SOURCE_NOTE } from "../repos.js";
import { parseSourceSpec } from "../sources/index.js";
import { upstreamSource, type UpstreamSource } from "../upstream.js";
import { cmdGetFromSource } from "./get.js";
import { checkTorrent } from "./seed.js";

type Log = (msg: string) => void;

const FILES_ID = /^0x[0-9a-f]{64}$/;
/** Nobody claims to seed a file: give peers this long to send something before using the upstream. */
const NO_SEEDERS_STALL_MS = 15_000;
/** The same with no upstream to use instead, when the DHT is the only way left to find someone. */
const NO_SEEDERS_NO_UPSTREAM_STALL_MS = 60_000;

export { rankEntries };

/** Resolve "<name>" or "<filesId>" to a catalog entry and its detail. Same-name builds: trusted publishers first, never by attester count. */
export async function resolveModel(indexer: IndexerApi, query: string, trusted: TrustMap = new Map()): Promise<{ entry: CatalogEntry; detail: ModelDetail; alternatives: number }> {
  let filesId: string;
  let alternatives = 0;
  if (FILES_ID.test(query.toLowerCase())) {
    filesId = query.toLowerCase();
  } else {
    const wanted = formatModelRef(parseModelName(query));
    const named = (n: string) => {
      try {
        return formatModelRef(parseModelName(n)) === wanted;
      } catch {
        return false;
      }
    };
    // Match the name the entry is listed under, or (for a trusted publisher) the name that publisher gave it.
    const matches = (await indexer.catalog(query)).filter((e) => named(e.name) || (e.manifests ?? []).some((m) => !m.revoked && trusted.has(m.publisher) && named(m.name)));
    if (matches.length === 0) throw new Error(`no model named ${wanted} in the catalog`);
    const ranked = rankEntries(matches, trusted);
    filesId = ranked[0]!.filesId;
    alternatives = ranked.length - 1;
  }
  const detail = await indexer.model(filesId);
  if (!detail) throw new Error(`model ${filesId} is not in the catalog`);
  return { entry: detail.entry, detail, alternatives };
}

/**
 * Pick the manifest that names and installs the model, from manifests verified here (never the
 * indexer's word): the first by a trusted publisher, else the first a trusted address attested,
 * else the earliest; revoked ones only if nothing else is left.
 */
export function pickManifest(detail: ModelDetail, filesId: string, trusted: TrustMap = new Map()): SignedManifest {
  const m = canonicalManifest(verifiedSet(detail, filesId), trusted, attestersByHash(detail.entry));
  if (!m) throw new Error(`no manifest for ${filesId} passed verification`);
  return m;
}

export interface PullOptions {
  /** The Ollama models root (also where Ollama blobs we already have are found). */
  root: string;
  query: string; // model name or filesId
  indexer: IndexerApi;
  engine: TorrentEngine;
  /**
   * Where the model goes. Default: Ollama at `root` for GGUF models (kinds "ollama" and
   * "files"); the Hugging Face cache for repo snapshots with a Hugging Face upstream.
   */
  target?: InstallTarget;
  /** The Hugging Face cache (default: HF_HUB_CACHE / ~/.cache/huggingface/hub). */
  hfCache?: string;
  /** Per-blob download timeout. Default 30 min. */
  timeoutMs?: number;
  /**
   * When a file has no seeders, or its download stalls or fails, fetch it straight from the
   * manifest's upstream (Hugging Face, ModelScope, the Ollama library) instead. Default true.
   */
  upstreamFallback?: boolean;
  /** No progress from peers for this long counts as stalled. Default 120 s. */
  stallMs?: number;
  /** For the upstream fallback. */
  fetchImpl?: typeof fetch;
  hfToken?: string;
  /** Publishers the user trusts (decides which manifest names the model, and what counts as verified). */
  trusted?: TrustMap;
  /**
   * Called with the assessment before anything is downloaded. Throw to stop (the CLI asks, or
   * needs --allow-unverified, for a model that isn't verified).
   */
  gate?: (a: Assessment, detail: ModelDetail) => Promise<void>;
  /**
   * Read the GGUF weights' headers first (a local copy, the upstream with a range request, or the
   * first torrent pieces) and refuse a set that can't make a usable model before downloading
   * anything. Default true.
   */
  checkGguf?: boolean;
  /** Install this signed manifest instead of looking the model up (works with no indexer: peers come from the DHT). */
  manifest?: SignedManifest;
  /** Stops the download: what is downloading is dropped (its data stays, to carry on later) and pullModel rejects. */
  signal?: AbortSignal;
  log?: Log;
}

export interface PullResult {
  name: string;
  filesId: string;
  manifest: SignedManifest;
  downloaded: string[]; // sha256 of blobs fetched over BitTorrent (others were already present)
  /** sha256 of files fetched from the upstream instead of peers. */
  fromUpstream: string[];
  install: InstallResult;
}

/** Read from `first`; if that fails, from what `next` gives (once). */
function orElse(first: PrefixFetcher, next: () => Promise<PrefixFetcher | null>): PrefixFetcher {
  let use = first;
  let switched = false;
  return async (bytes) => {
    try {
      return await use(bytes);
    } catch (err) {
      if (switched) throw err;
      switched = true;
      const other = await next();
      if (!other) throw err;
      use = other;
      return use(bytes);
    }
  };
}

/** An existing local file with the expected policy, size and SHA-256, or null. */
async function verifiedCopy(kind: ManifestKind, path: string, f: ManifestFile): Promise<boolean | null> {
  const have = await checkManifestFileOnDisk(kind, path, f).then(
    () => sha256File(path),
    () => null,
  );
  if (have === null) return null;
  return have === f.sha256;
}

/** The default install target for a manifest kind. */
export function defaultTarget(b: SignedManifest["body"], root: string, hfCache: string): InstallTarget {
  if (b.kind !== "repo") return { kind: "ollama", root };
  if (b.upstream?.source === "huggingface") return { kind: "hf-cache", cache: hfCache };
  throw new Error(`${b.name} is a model repository without a Hugging Face upstream: choose a folder to save it in (--to <folder>)`);
}

function checkTarget(b: SignedManifest["body"], target: InstallTarget): void {
  if (b.kind === "ollama" && target.kind === "hf-cache") throw new Error(`${b.name} is an Ollama model: install it into Ollama or save it to a folder (as a GGUF file with a Modelfile)`);
  if (b.kind === "files" && target.kind === "hf-cache") throw new Error(`${b.name} is a GGUF model: install it into Ollama or save it to a folder`);
  if (b.kind === "repo" && target.kind === "ollama") throw new Error(`${b.name} is a ${b.format} model repository: save it to the Hugging Face cache or a folder (Ollama can't load it directly)`);
  if (b.kind === "repo" && target.kind === "hf-cache" && b.upstream?.source !== "huggingface") {
    throw new Error(`${b.name} didn't come from Hugging Face, so it can't go into the Hugging Face cache: save it to a folder`);
  }
}

/** Thrown when peers sent nothing for the stall time (as opposed to a download that failed another way). */
export class PeersStalledError extends Error {}

/**
 * Download one blob over BitTorrent, giving up when nothing arrives for `stallMs`. The stall is
 * raced against the download, so it ends the wait whatever the engine is doing at that moment
 * (still looking for the torrent's metadata, for one); the torrent is dropped in the background.
 */
export async function peerDownload(
  engine: TorrentEngine,
  /** The .torrent, the file to ask peers for by infohash, or a download to run (another torrent's file). */
  source: Buffer | { name: string; length: number } | ((o: DownloadOptions) => Promise<void>),
  infohash: string,
  dir: string,
  timeoutMs: number,
  stallMs: number | null,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  let last = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const o = { timeoutMs, onProgress: () => (last = Date.now()) };
  const download: Promise<void> = typeof source === "function"
    ? source(o)
    : Buffer.isBuffer(source)
    ? engine.download(source, dir, o)
    : engine instanceof WebTorrentEngine
      ? engine.downloadByInfohash(infohash, source, dir, o)
      : Promise.reject(new Error("this torrent engine needs the .torrent file"));
  const stall = new Promise<never>((_, reject) => {
    if (!stallMs) return;
    timer = setInterval(
      () => {
        if (Date.now() - last <= stallMs) return;
        clearInterval(timer);
        reject(new PeersStalledError(`no data from peers for ${Math.round(stallMs / 1000)} s`));
        void engine.remove(infohash).catch(() => undefined);
      },
      Math.max(20, Math.min(5_000, stallMs / 4)),
    );
  });
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    if (!signal) return;
    onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error("stopped"));
      void engine.remove(infohash).catch(() => undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  download.catch(() => undefined); // when the stall wins, the dropped download's own rejection is nobody's business
  stopped.catch(() => undefined);
  try {
    await Promise.race([download, stall, stopped]);
  } finally {
    clearInterval(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * How long peers may send nothing before a file is given up on (null: wait for the whole timeout).
 * Nobody known to be there (no seeder whose last check passed): 15 s, whether or not there is an
 * upstream to use instead; 60 s when the DHT is the only way left to find someone. Live seeders:
 * the stall time when an upstream can take over, otherwise as long as the timeout allows.
 */
export function peerStallMs(o: { live: boolean; mayUpstream: boolean; byInfohash: boolean; dhtOn: boolean; stallMs?: number }): number | null {
  const stall = o.stallMs ?? 120_000;
  if (!o.live) return Math.min(stall, o.mayUpstream || !o.dhtOn ? NO_SEEDERS_STALL_MS : NO_SEEDERS_NO_UPSTREAM_STALL_MS);
  if (o.mayUpstream) return stall;
  return o.byInfohash ? 10 * 60_000 : null;
}

/** A seeder counts for the "is anyone there?" decision unless its latest challenge failed or it never passed one. */
export function isLive(s: ModelDetail["seeders"][number]): boolean {
  if (s.passed !== undefined) return s.passed;
  if (s.passedAt !== undefined) return s.passedAt !== null;
  return true; // an older indexer that doesn't say
}

export async function pullModel(opts: PullOptions): Promise<PullResult> {
  const log = opts.log ?? (() => {});
  opts.signal?.throwIfAborted();
  const trusted = opts.trusted ?? new Map();
  const { entry, detail, alternatives } = opts.manifest ? offlineDetail(opts.manifest) : await resolveModel(opts.indexer, opts.query, trusted);
  const assessment = assess(detail, entry.filesId, trusted);
  if (opts.gate) await opts.gate(assessment, detail);
  // Installed under the listing the trust decision rests on: when the files were confirmed against a
  // named source, that listing, not an earlier one someone else published under another name.
  const manifest = assessment.reason === "upstream" && assessment.manifest ? assessment.manifest : pickManifest(detail, entry.filesId, trusted);
  if (assessment.lookalike) log(`warning: ${assessment.lookalike}`);
  if (assessment.publishersDisagree) log("warning: publishers gave these files different names or licences; using the most trusted one");
  if (assessment.revoked) log("warning: its publisher has revoked it");
  const b = manifest.body;
  const hfCache = opts.hfCache ?? hfHubCache();
  const target: InstallTarget = opts.target ?? defaultTarget(b, opts.root, hfCache);
  checkTarget(b, target);
  const up = upstreamOf(b);
  log(
    `${b.name}  filesId ${b.filesId}  (${b.kind === "files" ? "plain GGUF" : b.kind === "repo" ? `${b.format} repository, ${b.files.length} files` : "Ollama model"})\n` +
      `  publisher ${b.publisher}${trusted.has(b.publisher) ? ` (trusted${trusted.get(b.publisher) ? `: ${trusted.get(b.publisher)}` : ""})` : ""}  seeders ${detail.seeders.length}` +
      `  source ${up ? `${up.source === "modelscope" ? "modelscope:" : up.source === "ollama" ? "ollama:" : ""}${up.repo}@${up.revision.slice(0, 12)}` : "none"}` +
      describeAssessment(assessment, trusted).map((l) => `\n  ${l}`).join("") +
      (alternatives ? `\n  ${alternatives} other build(s) share this name; picked the most trusted` : ""),
  );

  const staging = stagingDir(target);
  await mkdir(staging, { recursive: true });
  const sources = new Map<string, string>();
  const reused = new Set<string>();
  const downloaded: string[] = [];
  const fromUpstream: string[] = [];
  const repoDir = target.kind === "folder" && b.kind === "repo" ? join(target.dir, repoFolderName(b.name)) : null;
  let upstream: Promise<UpstreamSource | null> | null = null;
  // Decided without any network request; the upstream listing is only fetched once it's needed.
  const mayUpstream = opts.upstreamFallback !== false && (up !== null || (b.kind === "ollama" && parseModelName(b.name).host === DEFAULT_HOST));
  const getUpstream = () => (upstream ??= opts.upstreamFallback === false ? Promise.resolve(null) : upstreamSource(b, { fetchImpl: opts.fetchImpl, hfToken: opts.hfToken }).catch(() => null));

  const fetchUpstream = async (f: ManifestFile, why: string): Promise<string | null> => {
    const src = await getUpstream();
    const remote = src?.files.get(f.sha256);
    if (!src || !remote) return null;
    log(`  ${why}; fetching ${f.path} from ${src.label}`);
    const r = await downloadVerified(remote, staging, { fetchImpl: opts.fetchImpl, signal: opts.signal, headers: src.headers, authOrigin: src.authOrigin, label: src.label });
    if ((await verifiedCopy(b.kind, r.path, f)) !== true) {
      await unlink(r.path).catch(() => undefined);
      throw new Error(`refusing to install: ${f.path} from ${src.label} does not pass the file checks (deleted the download)`);
    }
    fromUpstream.push(f.sha256);
    return r.path;
  };

  const dhtOn = opts.engine instanceof WebTorrentEngine ? opts.engine.dhtEnabled : true;
  const staticPeers = opts.engine instanceof WebTorrentEngine ? opts.engine.knownPeers : 1;
  /**
   * Other BitTorrent clients passed a check on every file lately: the DHT will find someone. Not
   * said of a file that other torrents also hold: those clients may be in that torrent's swarm
   * instead, so this one gets the short wait and the other torrent is tried next.
   */
  const publicLive = (f: ManifestFile) => dhtOn && (entry.publicSeeders ?? 0) > 0 && !(detail.aliases ?? []).some((a) => a.sha256 === f.sha256);
  const seedersOf = (f: ManifestFile) => (f.torrent ? detail.seeders.filter((s) => s.infohashes.includes(f.torrent!.infohash)) : []);
  /** Set once peers have sent nothing for a whole stall: the rest of the model goes straight to the upstream. */
  let peersStalled = false;
  /** Why a file can't be had from anyone, in words a person can act on. */
  const nobodyHasIt = async (f: ManifestFile, live: boolean): Promise<string> => {
    const who = live ? "the people sharing it sent nothing" : "nobody is sharing it right now";
    if (!mayUpstream) {
      return opts.upstreamFallback === false
        ? `${f.path}: ${who}, and the source isn't used (--no-upstream). Nothing was installed.`
        : `${f.path}: ${who}, and this listing names no source to download it from instead. Nothing was installed; try again when someone is sharing it.`;
    }
    const src = await getUpstream();
    if (!src) return `${f.path}: ${who}, and its source couldn't be read. Nothing was installed.`;
    return b.kind === "ollama" && up && up.source !== "ollama"
      ? `${f.path} isn't a file of ${src.label}: Ollama made it when the model was installed there, so this listing can only come from people sharing it, and ${who}. Nothing was installed.`
      : `${f.path} isn't a file of ${src.label}, so it can only come from people sharing it, and ${who}. Nothing was installed.`;
  };
  /**
   * Fetch a file from the swarm of another torrent that holds it (an alias the indexer checked),
   * into `staged`. True when it arrived and matches the signed SHA-256. Needs the built-in engine
   * and the DHT (the only way to find that swarm's peers).
   */
  const fromAliases = async (f: ManifestFile, staged: string): Promise<boolean> => {
    const aliases = (detail.aliases ?? []).filter((a) => a.sha256 === f.sha256).slice(0, 3);
    const engine = opts.engine;
    if (!aliases.length || !(engine instanceof WebTorrentEngine) || (!dhtOn && staticPeers === 0)) return false;
    for (const a of aliases) {
      const buf = await opts.indexer.torrent(a.infohash).catch(() => null);
      if (!buf) continue;
      const work = await mkdtemp(join(staging, ".other-"));
      try {
        log(`  fetching ${f.path} from another torrent that holds the same file (${a.infohash})`);
        let landed = "";
        const run = (o: DownloadOptions) => engine.downloadFileOf(buf, a.fileIndex, f.size, work, o).then((p) => void (landed = p));
        await peerDownload(engine, run, a.infohash, work, opts.timeoutMs ?? 30 * 60 * 1000, opts.stallMs ?? 120_000, opts.signal);
        await rename(landed, staged);
        if ((await verifiedCopy(b.kind, staged, f)) === true) return true;
        await unlink(staged).catch(() => undefined);
        log(`  the other torrent's copy of ${f.path} does not match the signed sha256 (deleted it)`);
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        log(`  the other torrent failed for ${f.path}: ${(err as Error).message}`);
      } finally {
        await engine.remove(a.infohash).catch(() => undefined);
        await rm(work, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    return false;
  };
  /** After a stall: stop now if a file that is still needed has neither a live seeder nor a copy at the upstream. */
  const checkReachable = async (stalledFile: ManifestFile): Promise<void> => {
    if (!mayUpstream) return;
    const src = await getUpstream();
    if (!src) return;
    // The endpoints that just sent nothing count as absent for the other files too, unless a check says they're live.
    const silent = new Set(seedersOf(stalledFile).map((s) => s.endpoint));
    for (const f of b.files) {
      if (sources.has(`sha256:${f.sha256}`) || src.files.has(f.sha256)) continue;
      if (f !== stalledFile) {
        if (staticPeers > 0 || seedersOf(f).some((s) => isLive(s) || !silent.has(s.endpoint))) continue;
        if ((await verifiedCopy(b.kind, blobPath(opts.root, `sha256:${f.sha256}`), f)) === true) continue;
      }
      throw new Error(await nobodyHasIt(f, f === stalledFile ? seedersOf(f).some(isLive) || staticPeers > 0 : false));
    }
  };

  // Before anything big is downloaded: do the GGUF weights make a usable model?
  const weights = b.kind === "repo" ? [] : b.files.filter((f) => f.mediaType === MEDIA_MODEL);
  if (weights.length && opts.checkGguf !== false) {
    const prefixFor = async (f: ManifestFile): Promise<PrefixFetcher> => {
      const local = [blobPath(opts.root, `sha256:${f.sha256}`), ...(target.kind === "folder" && b.kind === "files" ? [join(target.dir, f.path)] : [])];
      for (const p of local) if ((await stat(p).catch(() => null))?.size === f.size) return filePrefix(p);
      // Peers first, like the download itself; the upstream when nobody is sharing it.
      const infohash = f.torrent?.infohash;
      const endpoints = infohash ? detail.seeders.filter((s) => s.infohashes.includes(infohash)).map((s) => s.endpoint) : [];
      const buf = infohash && endpoints.length ? await opts.indexer.torrent(infohash).catch(() => null) : null;
      // Only the torrent the listing names (its hash tree included) may vouch for pieces read from peers.
      const info = buf && (await checkTorrent(buf, f).then(() => true, () => false)) ? await readTorrent(buf).catch(() => null) : null;
      const fromUpstream = async (): Promise<PrefixFetcher | null> => {
        const remote = mayUpstream ? await getUpstream() : null;
        const r = remote?.files.get(f.sha256);
        return r ? httpPrefix(r.url, { fetchImpl: opts.fetchImpl, headers: remote!.headers, authOrigin: remote!.authOrigin }) : null;
      };
      if (info && info.infohash === infohash && info.length === f.size) return orElse(peerPrefix(endpoints, info), fromUpstream);
      return (
        (await fromUpstream()) ??
        (async () => {
          throw new Error("no copy to read it from yet");
        })
      );
    };
    const check = await checkGgufWeights(await Promise.all(weights.map(async (f) => ({ name: b.kind === "ollama" ? b.name : f.path.split("/").at(-1)!, size: f.size, prefix: await prefixFor(f) }))));
    for (const s of check.skipped) log(`  couldn't read the header of ${s.name} before downloading (${s.reason}); the finished file is checked instead`);
  }

  for (const f of b.files) {
    opts.signal?.throwIfAborted();
    const digest = `sha256:${f.sha256}`;
    if (sources.has(digest)) continue; // the same bytes twice in one repo
    // Already here? An Ollama blob with this hash, the file in the target folder, or an HF cache blob.
    const candidates = [blobPath(opts.root, digest)];
    if (target.kind === "folder" && b.kind === "files") candidates.push(join(target.dir, f.path));
    if (repoDir) candidates.push(join(repoDir, ...f.path.split("/")));
    if (target.kind === "hf-cache" && b.kind === "repo" && b.upstream) candidates.push(join(target.cache, hfRepoFolderName(b.upstream.repo), "blobs", f.sha256));
    let found: string | null = null;
    for (const c of candidates) {
      const ok = await verifiedCopy(b.kind, c, f);
      if (ok === true) {
        found = c;
        break;
      }
      if (ok === false && c === candidates[0] && target.kind === "ollama") {
        throw new Error(`${c} exists with the right size but the wrong sha256; remove it and retry`);
      }
    }
    if (found) {
      sources.set(digest, found);
      reused.add(digest);
      continue;
    }

    const infohash = f.torrent?.infohash;
    const seeders = seedersOf(f);
    if (!f.torrent) {
      const path = await fetchUpstream(f, "no torrent for it");
      if (!path) throw new Error(`manifest has no torrent reference for ${f.path}`);
      sources.set(digest, path);
      continue;
    }
    // Peers already sent nothing for an earlier file of this model: don't wait on them again for each one.
    if (peersStalled && mayUpstream) {
      const path = await fetchUpstream(f, "peers sent nothing for an earlier file");
      if (path) {
        sources.set(digest, path);
        continue;
      }
    }

    let buf = await opts.indexer.torrent(f.torrent.infohash).catch(() => null);
    // A .torrent that isn't the one this listing names (a wrong hash tree, say) is no .torrent at all:
    // the file is then asked for by infohash, or fetched from the source, and checked whole either way.
    if (buf) {
      const problem = await checkTorrent(buf, f).then(
        () => null,
        (e: Error) => e.message,
      );
      if (problem) {
        log(`  the .torrent an indexer serves for ${f.path} doesn't match its listing (${problem}); not using it`);
        buf = null;
      }
    }
    const byInfohash = !buf && opts.engine instanceof WebTorrentEngine;
    if (!buf && !byInfohash) {
      const path = await fetchUpstream(f, "no indexer serves its .torrent");
      if (path) {
        sources.set(digest, path);
        continue;
      }
      throw new Error(`no indexer serves the .torrent for ${f.torrent.infohash}`);
    }
    const live = seeders.some(isLive) || staticPeers > 0 || publicLive(f);
    // Without the .torrent (indexers offline), the built-in engine gets its metadata from peers.
    if (byInfohash) log(`  no indexer serves the .torrent for ${f.path}; asking ${dhtOn ? "peers on the DHT" : live ? "the peers it knows" : "peers on this network"}`);
    const checked = buf ? await checkTorrent(buf, f) : f.torrent.infohash;
    if (opts.engine instanceof WebTorrentEngine) {
      for (const s of seeders) opts.engine.addPeer(s.endpoint);
    }
    log(`  fetching ${f.path} (${f.size} bytes)${seeders.length ? (live ? "" : " (its seeders haven't passed a check lately)") : publicLive(f) ? " (from other BitTorrent clients)" : " (nobody claims to share it right now)"}`);
    const staged = join(staging, `sha256-${f.sha256}`);
    const stallMs = peerStallMs({ live, mayUpstream, byInfohash, dhtOn, stallMs: opts.stallMs });
    let failure: string | null = null;
    let stalled = false;
    try {
      await peerDownload(opts.engine, buf ?? { name: `sha256-${f.sha256}`, length: f.size }, checked, staging, opts.timeoutMs ?? 30 * 60 * 1000, stallMs, opts.signal);
    } catch (err) {
      // Stopped: not a failure to work around, so nothing is fetched from the source instead.
      if (opts.signal?.aborted) throw err;
      stalled = err instanceof PeersStalledError;
      failure = `peers failed (${(err as Error).message})`;
    } finally {
      await opts.engine.remove(checked).catch(() => undefined); // release the file before hashing / moving it
    }
    if (!failure && (await verifiedCopy(b.kind, staged, f)) !== true) {
      await unlink(staged).catch(() => undefined);
      failure = `refusing to install: ${f.path} does not match the signed sha256 (deleted the download)`;
    }
    if (failure) {
      if (stalled) {
        peersStalled = true;
        await unlink(staged).catch(() => undefined);
      }
      // Another torrent that holds the same file (an alias): its swarm may have what this one lacks.
      if (await fromAliases(f, staged)) {
        sources.set(digest, staged);
        downloaded.push(f.sha256);
        continue;
      }
      // Before fetching anything big from the upstream: can every file still missing come from somewhere?
      if (stalled) await checkReachable(f);
      const path = mayUpstream ? await fetchUpstream(f, failure) : null;
      if (!path) {
        if (stalled) throw new Error(await nobodyHasIt(f, live));
        throw new Error(failure.startsWith("peers failed (") ? failure.slice("peers failed (".length, -1) : failure);
      }
      sources.set(digest, path);
      continue;
    }
    sources.set(digest, staged);
    downloaded.push(f.sha256);
  }

  let install: InstallResult;
  if (b.kind === "ollama" && target.kind === "folder") {
    // Without Ollama: the GGUF weights under a readable name, and a Modelfile with Ollama's template and settings.
    const saved = await installOllamaAsFiles(
      parseModelName(b.name),
      b.name,
      b.files.map((f) => {
        const digest = `sha256:${f.sha256}`;
        return { mediaType: f.mediaType, sha256: f.sha256, size: f.size, path: sources.get(digest)!, keepSource: reused.has(digest) };
      }),
      target.dir,
    );
    install = { target: "folder", where: saved.where };
  } else if (b.kind === "ollama") {
    await installOllamaModel(opts.root, parseModelName(b.name), b.ollamaManifest, sources, { move: true });
    install = { target: "ollama", where: b.name, runCommand: `ollama run ${b.name}` };
  } else if (b.kind === "files") {
    const files: VerifiedGgufFile[] = b.files.map((f) => {
      const digest = `sha256:${f.sha256}`;
      return { fileName: f.path, sha256: f.sha256, size: f.size, mediaType: f.mediaType, path: sources.get(digest)!, keepSource: reused.has(digest) };
    });
    install = await installGgufFiles(files, b.name, target);
  } else {
    // A file listed twice (same bytes at two paths) is copied for every path but the last.
    const lastUse = new Map(b.files.map((f, i) => [f.sha256, i]));
    const keep = (f: ManifestFile, i: number) => reused.has(`sha256:${f.sha256}`) || lastUse.get(f.sha256) !== i;
    if (target.kind === "hf-cache") {
      const upRepo = b.upstream!;
      const snapshot = await installIntoHfCache(
        target.cache,
        upRepo.repo,
        upRepo.revision,
        b.files.map((f, i) => ({ path: f.path, size: f.size, sha256: f.sha256, lfs: guessLfs(f.path, f.size), src: sources.get(`sha256:${f.sha256}`)!, keepSource: keep(f, i) })),
        // Peers' copies never move an existing branch pointer; they only create one that is missing.
        upRepo.ref ? { ref: upRepo.ref } : {},
      );
      install = { target: "hf-cache", where: snapshot };
    } else {
      const dir = await installRepoFolder(
        b.files.map((f, i) => ({ path: f.path, sha256: f.sha256, size: f.size, src: sources.get(`sha256:${f.sha256}`)!, keepSource: keep(f, i) })),
        repoDir!,
      );
      if (b.upstream) await writeFile(join(dir, SOURCE_NOTE), `${JSON.stringify(b.upstream)}\n`).catch(() => undefined);
      install = { target: "folder", where: dir };
    }
  }
  await cleanStaging(target);
  log(install.target === "ollama" ? `installed ${b.name}` : install.target === "hf-cache" ? `saved ${b.name} to the Hugging Face cache (${install.where})` : `saved ${b.name} to ${install.where}`);
  if (fromUpstream.length) log(`  ${fromUpstream.length} file(s) came from the upstream, ${downloaded.length} from peers`);
  return { name: b.name, filesId: b.filesId, manifest, downloaded, fromUpstream, install };
}

/** A detail built from a manifest file alone (no indexer). */
function offlineDetail(m: SignedManifest): { entry: CatalogEntry; detail: ModelDetail; alternatives: number } {
  verifyManifest(m);
  const entry: CatalogEntry = {
    filesId: m.body.filesId,
    name: m.body.name,
    kind: m.body.kind,
    license: m.body.license,
    licenseRedistributable: licenseIsRedistributable(m.body.license),
    totalSize: m.body.files.reduce((n, f) => n + f.size, 0),
    manifestHash: m.manifestHash,
    publishers: [m.body.publisher],
    attesters: [m.body.publisher],
    upstreamVerified: null,
    seeders: 0,
  };
  return { entry, detail: { entry, manifests: [m], seeders: [], torrents: [] }, alternatives: 0 };
}

export const PULL_USAGE = `pull <name|filesId> --indexer <url>[,<url>...] [--engine webtorrent|transmission]
     [--peer host:port ...] [--tracker <announce-url> ...] [--port <n>] [--timeout <seconds>] [--no-dht] [--no-lsd]
     [--to <folder> | --hf-cache]   (where it goes; GGUF models default to Ollama, repositories to the HF cache)
     [--no-upstream] [--stall <seconds>]   (upstream fallback when peers are missing or stall; on by default)
     [--trusted <0xaddr[:label],...>]       (publishers you trust; or HALO_MODELS_TRUSTED)
     [--allow-unverified]                   (install a model nobody you trust vouches for and that doesn't match
                                             its upstream; otherwise you're asked, or it stops when not interactive)
  pull --manifest <signed.json> [...]       (install from a signed manifest file; works with every indexer offline)
                                            (a name the indexer lists wins, even one that looks like a source,
                                             e.g. hf.co/org/repo:Q4_K_M; --from and get always go to the source)
  pull --from <source> [--get <quant|file>] [--include <glob> ...] [--exclude <glob> ...] [--list]
     [--to <folder> | --hf-cache | --ollama] [--name <ollama-name>] [--sha256 <hex>]
     sources: hf:org/repo[@rev]  ollama:llama3.1:8b  modelscope:org/repo[@rev]  https://…/file.gguf|.safetensors`;

/**
 * The CLI's install gate: verified models go ahead; for anything else the upstream is checked
 * from here first, then the user is asked (or, when not interactive, --allow-unverified is needed).
 */
async function cliGate(a: Assessment, detail: ModelDetail, trusted: TrustMap, allow: boolean): Promise<void> {
  if (!a.verified && !a.revoked && a.manifest) {
    // The listing whose source is checked: the one shown, or another that names the source (see upstreamManifest).
    const checked = upstreamManifest(verifiedSet(detail, a.manifest.body.filesId), a.manifest) ?? a.manifest;
    const up = await checkUpstreamMatch(checked.body, { hfToken: process.env.HF_TOKEN }).catch(() => null);
    if (up) {
      Object.assign(a, assess(detail, a.manifest.body.filesId, trusted, up));
    }
  }
  if (a.verified) return;
  const why = unverifiedExplanation(a);
  if (allow) {
    console.warn(`warning: installing an unverified model (--allow-unverified)\n${why}`);
    return;
  }
  if (process.stdin.isTTY && process.stdout.isTTY) {
    console.log(`\nThis model is unverified.\n${why}\n`);
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const answer = (await rl.question("Install it anyway? [y/N] ")).trim().toLowerCase();
      if (answer === "y" || answer === "yes") return;
    } finally {
      rl.close();
    }
    throw new Error("not installed");
  }
  throw new Error(`refusing to install an unverified model.\n${why}\nPass --allow-unverified to install it anyway, or --trusted <publisher address> if you trust its publisher.`);
}

function sameModelName(a: string, b: string): boolean {
  try {
    return formatModelRef(parseModelName(a)) === formatModelRef(parseModelName(b));
  } catch {
    return a === b;
  }
}

/**
 * Where `pull <query>` goes: the source spec to download from, or undefined for the catalog.
 * --from is always the source. A query that reads as a source spec AND as a model name
 * ("hf.co/org/repo:Q4_K_M" is how Ollama names a Hugging Face model) is a catalog name when an
 * indexer lists it; when none does, or none can be asked, it is the source as before.
 */
export async function routeQuery(query: string | undefined, from: string | undefined, listed: (name: string) => Promise<boolean>): Promise<string | undefined> {
  if (from) return from;
  if (!query || !parseSourceSpec(query)) return undefined;
  // Explicit forms (hf:…, ollama:…, https://…) are never catalog names.
  if (/^[a-z]+:/i.test(query) && !/^hf\.co\//i.test(query)) return query;
  if (await listed(query).catch(() => false)) return undefined;
  return query;
}

function targetFromFlags(values: { to?: string; "hf-cache"?: boolean; ollama?: boolean }): InstallTarget | undefined {
  const picked = [values.to ? 1 : 0, values["hf-cache"] ? 1 : 0, values.ollama ? 1 : 0].reduce((a, b) => a + b, 0);
  if (picked > 1) throw new Error("pick one of --to <folder>, --hf-cache, --ollama");
  if (values.to) return { kind: "folder", dir: resolve(values.to) };
  if (values["hf-cache"]) return { kind: "hf-cache", cache: hfHubCache() };
  if (values.ollama) return { kind: "ollama", root: modelsRoot() };
  return undefined;
}

export async function cmdPull(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      indexer: { type: "string", multiple: true },
      engine: { type: "string", default: "webtorrent" },
      peer: { type: "string", multiple: true },
      tracker: { type: "string", multiple: true },
      port: { type: "string" },
      timeout: { type: "string" },
      "no-dht": { type: "boolean", default: false },
      "no-lsd": { type: "boolean", default: false },
      to: { type: "string" },
      "hf-cache": { type: "boolean", default: false },
      ollama: { type: "boolean", default: false },
      "no-upstream": { type: "boolean", default: false },
      stall: { type: "string" },
      from: { type: "string" },
      get: { type: "string" },
      include: { type: "string", multiple: true },
      exclude: { type: "string", multiple: true },
      list: { type: "boolean", default: false },
      name: { type: "string" },
      sha256: { type: "string" },
      trusted: { type: "string", multiple: true },
      "allow-unverified": { type: "boolean", default: false },
      manifest: { type: "string" },
    },
  });
  const query = positionals[0];
  const indexerUrls = listFlag(values.indexer);
  const haveIndexer = indexerUrls.length > 0 || !!process.env.HALO_MODELS_INDEXERS;
  const spec = await routeQuery(query, values.from, async (name) => {
    if (!haveIndexer) return false;
    return (await new IndexerClient(indexerUrls.length ? indexerUrls : undefined).catalog(name)).some((e) => sameModelName(e.name, name) || (e.manifests ?? []).some((m) => !m.revoked && sameModelName(m.name, name)));
  });
  if (spec) {
    return cmdGetFromSource(spec, {
      get: values.get,
      include: listFlag(values.include),
      exclude: listFlag(values.exclude),
      list: values.list,
      name: values.name,
      sha256: values.sha256,
      target: targetFromFlags(values),
    });
  }
  const manifest = values.manifest ? (JSON.parse(await readFile(values.manifest, "utf8")) as SignedManifest) : undefined;
  if (!query && !manifest) {
    console.error(`usage: ${PULL_USAGE}`);
    return 2;
  }
  const target = targetFromFlags(values);
  const indexer: IndexerApi = indexerUrls.length || process.env.HALO_MODELS_INDEXERS || !manifest ? new IndexerClient(indexerUrls.length ? indexerUrls : undefined) : offlineIndexer();
  const trusted = trustMap(parseTrustedList([...(values.trusted ?? []), process.env.HALO_MODELS_TRUSTED ?? ""].join(",")));
  const engine = await createEngine({
    engine: values.engine as "webtorrent" | "transmission",
    port: values.port ? Number(values.port) : undefined,
    peers: listFlag(values.peer),
    trackers: listFlag(values.tracker),
    // Left to the environment (HALO_MODELS_DHT, HALO_MODELS_LSD) unless the flag turns it off.
    dht: values["no-dht"] ? false : undefined,
    lsd: values["no-lsd"] ? false : undefined,
  });
  const stop = () => {
    engine.stop().finally(() => process.exit(130));
  };
  process.once("SIGINT", stop);
  try {
    await pullModel({
      root: modelsRoot(),
      query: query ?? manifest!.body.filesId,
      indexer,
      engine,
      trusted,
      ...(manifest ? { manifest } : {}),
      gate: (a, detail) => cliGate(a, detail, trusted, values["allow-unverified"]),
      timeoutMs: values.timeout ? Number(values.timeout) * 1000 : undefined,
      ...(target ? { target } : {}),
      upstreamFallback: !values["no-upstream"],
      ...(values.stall ? { stallMs: Number(values.stall) * 1000 } : {}),
      log: (m) => console.log(m),
    });
    return 0;
  } finally {
    process.removeListener("SIGINT", stop);
    await engine.stop();
  }
}
