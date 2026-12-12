import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import type { CatalogEntry, ModelDetail } from "../api.js";
import { IndexerClient, type IndexerApi } from "../client.js";
import { createEngine, listFlag, WebTorrentEngine, type TorrentEngine } from "../engine/index.js";
import { sha256File } from "../hash.js";
import { downloadVerified } from "../download.js";
import { guessLfs, hfHubCache, hfRepoFolderName, installIntoHfCache } from "../hfcache.js";
import { cleanStaging, installGgufFiles, installRepoFolder, repoFolderName, stagingDir, type InstallResult, type InstallTarget, type VerifiedGgufFile } from "../install.js";
import { checkManifestFileOnDisk, licenseIsRedistributable, upstreamOf, verifyManifest, type ManifestFile, type ManifestKind, type SignedManifest } from "../manifest.js";
import { blobPath, DEFAULT_HOST, formatModelRef, installOllamaModel, modelsRoot, parseModelName } from "../ollama.js";
import { SOURCE_NOTE } from "../repos.js";
import { parseSourceSpec } from "../sources/index.js";
import { upstreamSource, type UpstreamSource } from "../upstream.js";
import { cmdGetFromSource } from "./get.js";
import { checkTorrent } from "./seed.js";

type Log = (msg: string) => void;

const FILES_ID = /^0x[0-9a-f]{64}$/;
/** Nobody claims to seed a file: give peers this long to send something before using the upstream. */
const NO_SEEDERS_STALL_MS = 15_000;

/** Most trusted first: upstream-verified, then most distinct attesters, then most seeders. */
export function rankEntries(entries: CatalogEntry[]): CatalogEntry[] {
  const score = (e: CatalogEntry) => (e.upstreamVerified === true ? 2 : e.upstreamVerified === null ? 1 : 0);
  return [...entries].sort((a, b) => score(b) - score(a) || b.attesters.length - a.attesters.length || b.seeders - a.seeders);
}

/** Resolve "<name>" or "<filesId>" to a catalog entry and its detail. */
export async function resolveModel(indexer: IndexerApi, query: string): Promise<{ entry: CatalogEntry; detail: ModelDetail; alternatives: number }> {
  let filesId: string;
  let alternatives = 0;
  if (FILES_ID.test(query.toLowerCase())) {
    filesId = query.toLowerCase();
  } else {
    const wanted = formatModelRef(parseModelName(query));
    const matches = (await indexer.catalog(query)).filter((e) => {
      try {
        return formatModelRef(parseModelName(e.name)) === wanted;
      } catch {
        return false;
      }
    });
    if (matches.length === 0) throw new Error(`no model named ${wanted} in the catalog`);
    const ranked = rankEntries(matches);
    filesId = ranked[0]!.filesId;
    alternatives = ranked.length - 1;
  }
  const detail = await indexer.model(filesId);
  if (!detail) throw new Error(`model ${filesId} is not in the catalog`);
  return { entry: detail.entry, detail, alternatives };
}

/** Pick a manifest that verifies locally and has the requested filesId. Never trust the indexer. */
export function pickManifest(detail: ModelDetail, filesId: string): SignedManifest {
  const valid = detail.manifests.filter((m) => {
    try {
      verifyManifest(m);
      return m.body.filesId.toLowerCase() === filesId.toLowerCase();
    } catch {
      return false;
    }
  });
  if (valid.length === 0) throw new Error(`no manifest for ${filesId} passed verification`);
  return (
    valid.find((m) => m.manifestHash === detail.entry.manifestHash && m.body.files.every((f) => f.torrent)) ??
    valid.sort((a, b) => Number(b.body.files.every((f) => f.torrent)) - Number(a.body.files.every((f) => f.torrent)) || b.body.createdAt - a.body.createdAt)[0]!
  );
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
  if (b.kind === "ollama" && target.kind !== "ollama") throw new Error(`${b.name} is an Ollama model; it can only be installed into Ollama`);
  if (b.kind === "files" && target.kind === "hf-cache") throw new Error(`${b.name} is a GGUF model: install it into Ollama or save it to a folder`);
  if (b.kind === "repo" && target.kind === "ollama") throw new Error(`${b.name} is a ${b.format} model repository: save it to the Hugging Face cache or a folder (Ollama can't load it directly)`);
  if (b.kind === "repo" && target.kind === "hf-cache" && b.upstream?.source !== "huggingface") {
    throw new Error(`${b.name} didn't come from Hugging Face, so it can't go into the Hugging Face cache: save it to a folder`);
  }
}

/** Download one blob over BitTorrent, giving up when nothing arrives for `stallMs`. */
async function peerDownload(
  engine: TorrentEngine,
  source: Buffer | { name: string; length: number },
  infohash: string,
  dir: string,
  timeoutMs: number,
  stallMs: number | null,
): Promise<void> {
  let last = Date.now();
  let stalled = false;
  const timer = stallMs
    ? setInterval(() => {
        if (Date.now() - last > stallMs) {
          stalled = true;
          void engine.remove(infohash);
        }
      }, Math.min(5_000, stallMs))
    : undefined;
  try {
    const o = { timeoutMs, onProgress: () => (last = Date.now()) };
    if (Buffer.isBuffer(source)) await engine.download(source, dir, o);
    else if (engine instanceof WebTorrentEngine) await engine.downloadByInfohash(infohash, source, dir, o);
    else throw new Error("this torrent engine needs the .torrent file");
  } catch (err) {
    throw stalled ? new Error(`no data from peers for ${Math.round(stallMs! / 1000)} s`) : err;
  } finally {
    clearInterval(timer);
  }
}

export async function pullModel(opts: PullOptions): Promise<PullResult> {
  const log = opts.log ?? (() => {});
  const { entry, detail, alternatives } = await resolveModel(opts.indexer, opts.query);
  const manifest = pickManifest(detail, entry.filesId);
  const b = manifest.body;
  const hfCache = opts.hfCache ?? hfHubCache();
  const target: InstallTarget = opts.target ?? defaultTarget(b, opts.root, hfCache);
  checkTarget(b, target);
  const up = upstreamOf(b);
  log(
    `${b.name}  filesId ${b.filesId}  (${b.kind === "files" ? "plain GGUF" : b.kind === "repo" ? `${b.format} repository, ${b.files.length} files` : "Ollama model"})\n` +
      `  publisher ${b.publisher}  attesters ${entry.attesters.length}  seeders ${detail.seeders.length}` +
      `  upstream ${up ? `${up.source === "modelscope" ? "modelscope:" : ""}${up.repo}@${up.revision.slice(0, 12)} (${entry.upstreamVerified === true ? "verified" : entry.upstreamVerified === false ? "MISMATCH" : "unchecked"})` : "none"}` +
      (alternatives ? `\n  ${alternatives} other build(s) share this name; picked the most trusted` : ""),
  );
  if (!licenseIsRedistributable(b.license)) log(`warning: licence "${b.license}" is not on the redistributable list; check it before using or resharing`);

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
    const r = await downloadVerified(remote, staging, { fetchImpl: opts.fetchImpl, headers: src.headers, authOrigin: src.authOrigin, label: src.label });
    if ((await verifiedCopy(b.kind, r.path, f)) !== true) {
      await unlink(r.path).catch(() => undefined);
      throw new Error(`refusing to install: ${f.path} from ${src.label} does not pass the file checks (deleted the download)`);
    }
    fromUpstream.push(f.sha256);
    return r.path;
  };

  for (const f of b.files) {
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
    const seeders = infohash ? detail.seeders.filter((s) => s.infohashes.includes(infohash)) : [];
    if (!f.torrent) {
      const path = await fetchUpstream(f, "no torrent for it");
      if (!path) throw new Error(`manifest has no torrent reference for ${f.path}`);
      sources.set(digest, path);
      continue;
    }

    const buf = await opts.indexer.torrent(f.torrent.infohash).catch(() => null);
    const byInfohash = !buf && opts.engine instanceof WebTorrentEngine;
    if (!buf && !byInfohash) {
      const path = await fetchUpstream(f, "no indexer serves its .torrent");
      if (path) {
        sources.set(digest, path);
        continue;
      }
      throw new Error(`no indexer serves the .torrent for ${f.torrent.infohash}`);
    }
    // Without the .torrent (indexers offline), the built-in engine gets its metadata from peers on the DHT.
    if (byInfohash) log(`  no indexer serves the .torrent for ${f.path}; asking peers on the DHT`);
    const checked = buf ? await checkTorrent(buf, f) : f.torrent.infohash;
    if (opts.engine instanceof WebTorrentEngine) {
      for (const s of seeders) opts.engine.addPeer(s.endpoint);
    }
    log(`  fetching ${f.path} (${f.size} bytes)${seeders.length ? "" : " (nobody claims to share it right now)"}`);
    const staged = join(staging, `sha256-${f.sha256}`);
    // With an upstream to fall back on, don't wait long on peers that send nothing.
    const stallMs = mayUpstream ? (seeders.length ? (opts.stallMs ?? 120_000) : Math.min(opts.stallMs ?? 120_000, NO_SEEDERS_STALL_MS)) : null;
    let failure: string | null = null;
    try {
      await peerDownload(opts.engine, buf ?? { name: `sha256-${f.sha256}`, length: f.size }, checked, staging, opts.timeoutMs ?? 30 * 60 * 1000, byInfohash ? (stallMs ?? 10 * 60_000) : stallMs);
    } catch (err) {
      failure = `peers failed (${(err as Error).message})`;
    } finally {
      await opts.engine.remove(checked).catch(() => undefined); // release the file before hashing / moving it
    }
    if (!failure && (await verifiedCopy(b.kind, staged, f)) !== true) {
      await unlink(staged).catch(() => undefined);
      failure = `refusing to install: ${f.path} does not match the signed sha256 (deleted the download)`;
    }
    if (failure) {
      const path = mayUpstream ? await fetchUpstream(f, failure) : null;
      if (!path) throw new Error(failure.startsWith("peers failed (") ? failure.slice("peers failed (".length, -1) : failure);
      sources.set(digest, path);
      continue;
    }
    sources.set(digest, staged);
    downloaded.push(f.sha256);
  }

  let install: InstallResult;
  if (b.kind === "ollama") {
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

export const PULL_USAGE = `pull <name|filesId> --indexer <url>[,<url>...] [--engine webtorrent|transmission]
     [--peer host:port ...] [--tracker <announce-url> ...] [--port <n>] [--timeout <seconds>] [--no-dht]
     [--to <folder> | --hf-cache]   (where it goes; GGUF models default to Ollama, repositories to the HF cache)
     [--no-upstream] [--stall <seconds>]   (upstream fallback when peers are missing or stall; on by default)
  pull --from <source> [--get <quant|file>] [--include <glob> ...] [--exclude <glob> ...] [--list]
     [--to <folder> | --hf-cache | --ollama] [--name <ollama-name>] [--sha256 <hex>]
     sources: hf:org/repo[@rev]  ollama:llama3.1:8b  modelscope:org/repo[@rev]  https://…/file.gguf|.safetensors`;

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
    },
  });
  const query = positionals[0];
  const spec = values.from ?? (query && parseSourceSpec(query) ? query : undefined);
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
  if (!query) {
    console.error(`usage: ${PULL_USAGE}`);
    return 2;
  }
  const target = targetFromFlags(values);
  const indexerUrls = listFlag(values.indexer);
  const indexer = new IndexerClient(indexerUrls.length ? indexerUrls : undefined);
  const engine = await createEngine({
    engine: values.engine as "webtorrent" | "transmission",
    port: values.port ? Number(values.port) : undefined,
    peers: listFlag(values.peer),
    trackers: listFlag(values.tracker),
    dht: !values["no-dht"],
  });
  const stop = () => {
    engine.stop().finally(() => process.exit(130));
  };
  process.once("SIGINT", stop);
  try {
    await pullModel({
      root: modelsRoot(),
      query,
      indexer,
      engine,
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
