import { mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { CatalogEntry, ModelDetail } from "../api.js";
import { IndexerClient, type IndexerApi } from "../client.js";
import { createEngine, listFlag, WebTorrentEngine, type TorrentEngine } from "../engine/index.js";
import { sha256File } from "../hash.js";
import { installGgufFiles, stagingDir, type InstallResult, type InstallTarget, type VerifiedGgufFile } from "../install.js";
import { fileLayer, licenseIsRedistributable, verifyManifest, type ManifestFile, type SignedManifest } from "../manifest.js";
import { blobPath, checkLayerPolicy, formatModelRef, installOllamaModel, modelsRoot, parseModelName } from "../ollama.js";
import { checkTorrent } from "./seed.js";

type Log = (msg: string) => void;

const FILES_ID = /^0x[0-9a-f]{64}$/;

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
  /** Where a plain-GGUF (kind "files") model goes. Default: install into Ollama at `root`. */
  target?: InstallTarget;
  /** Per-blob download timeout. Default 30 min. */
  timeoutMs?: number;
  log?: Log;
}

export interface PullResult {
  name: string;
  filesId: string;
  manifest: SignedManifest;
  downloaded: string[]; // sha256 of blobs fetched over BitTorrent (others were already present)
  install: InstallResult;
}

/** An existing local file with the expected policy, size and SHA-256, or null. */
async function verifiedCopy(path: string, f: ManifestFile): Promise<boolean | null> {
  const have = await checkLayerPolicy(path, fileLayer(f)).then(
    () => sha256File(path),
    () => null,
  );
  if (have === null) return null;
  return have === f.sha256;
}

export async function pullModel(opts: PullOptions): Promise<PullResult> {
  const log = opts.log ?? (() => {});
  const target: InstallTarget = opts.target ?? { kind: "ollama", root: opts.root };
  const { entry, detail, alternatives } = await resolveModel(opts.indexer, opts.query);
  const manifest = pickManifest(detail, entry.filesId);
  const b = manifest.body;
  if (b.kind === "ollama" && target.kind !== "ollama") throw new Error(`${b.name} is an Ollama model; it can only be installed into Ollama`);
  log(
    `${b.name}  filesId ${b.filesId}  (${b.kind === "files" ? "plain GGUF" : "Ollama model"})\n` +
      `  publisher ${b.publisher}  attesters ${entry.attesters.length}  seeders ${detail.seeders.length}` +
      `  upstream ${b.upstream ? `${b.upstream.repo}@${b.upstream.commit.slice(0, 12)} (${entry.upstreamVerified === true ? "verified" : entry.upstreamVerified === false ? "MISMATCH" : "unchecked"})` : "none"}` +
      (alternatives ? `\n  ${alternatives} other build(s) share this name; picked the most trusted` : ""),
  );
  if (!licenseIsRedistributable(b.license)) log(`warning: licence "${b.license}" is not on the redistributable list; check it before using or resharing`);

  const staging = stagingDir(target);
  await mkdir(staging, { recursive: true });
  const sources = new Map<string, string>();
  const reused = new Set<string>();
  const downloaded: string[] = [];

  for (const f of b.files) {
    const digest = `sha256:${f.sha256}`;
    // Already here? An Ollama blob with this hash, or (folder target) the file itself.
    const candidates = [blobPath(opts.root, digest), ...(target.kind === "folder" && b.kind === "files" ? [join(target.dir, f.path)] : [])];
    let found: string | null = null;
    for (const c of candidates) {
      const ok = await verifiedCopy(c, f);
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
    if (!f.torrent) throw new Error(`manifest has no torrent reference for ${f.path}`);

    const buf = await opts.indexer.torrent(f.torrent.infohash);
    if (!buf) throw new Error(`no indexer serves the .torrent for ${f.torrent.infohash}`);
    const infohash = await checkTorrent(buf, f);
    if (opts.engine instanceof WebTorrentEngine) {
      for (const s of detail.seeders) if (s.infohashes.includes(infohash)) opts.engine.addPeer(s.endpoint);
    }
    log(`  fetching ${f.path} (${f.size} bytes)`);
    const staged = join(staging, `sha256-${f.sha256}`);
    try {
      await opts.engine.download(buf, staging, { timeoutMs: opts.timeoutMs ?? 30 * 60 * 1000 });
    } finally {
      await opts.engine.remove(infohash); // release the file before hashing / moving it
    }
    if ((await verifiedCopy(staged, f)) !== true) {
      await unlink(staged).catch(() => undefined);
      throw new Error(`refusing to install: ${f.path} does not match the signed sha256 (deleted the download)`);
    }
    sources.set(digest, staged);
    downloaded.push(f.sha256);
  }

  let install: InstallResult;
  if (b.kind === "ollama") {
    await installOllamaModel(opts.root, parseModelName(b.name), b.ollamaManifest, sources, { move: true });
    install = { target: "ollama", where: b.name, runCommand: `ollama run ${b.name}` };
  } else {
    const files: VerifiedGgufFile[] = b.files.map((f) => {
      const digest = `sha256:${f.sha256}`;
      return { fileName: f.path, sha256: f.sha256, size: f.size, mediaType: f.mediaType, path: sources.get(digest)!, keepSource: reused.has(digest) };
    });
    install = await installGgufFiles(files, b.name, target);
  }
  log(install.target === "ollama" ? `installed ${b.name}` : `saved ${b.name} to ${install.where}`);
  return { name: b.name, filesId: b.filesId, manifest, downloaded, install };
}

export const PULL_USAGE = `pull <name|filesId> --indexer <url>[,<url>...] [--engine webtorrent|transmission]
     [--peer host:port ...] [--tracker <announce-url> ...] [--port <n>] [--timeout <seconds>] [--dht]
     [--to <folder>]   (plain GGUF models: save the files in a folder instead of installing into Ollama)`;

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
      dht: { type: "boolean", default: false },
      to: { type: "string" },
    },
  });
  const query = positionals[0];
  if (!query) {
    console.error(`usage: ${PULL_USAGE}`);
    return 2;
  }
  const indexerUrls = listFlag(values.indexer);
  const indexer = new IndexerClient(indexerUrls.length ? indexerUrls : undefined);
  const engine = await createEngine({
    engine: values.engine as "webtorrent" | "transmission",
    port: values.port ? Number(values.port) : undefined,
    peers: listFlag(values.peer),
    trackers: listFlag(values.tracker),
    dht: values.dht,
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
      ...(values.to ? { target: { kind: "folder" as const, dir: values.to } } : {}),
      log: (m) => console.log(m),
    });
    return 0;
  } finally {
    process.removeListener("SIGINT", stop);
    await engine.stop();
  }
}
