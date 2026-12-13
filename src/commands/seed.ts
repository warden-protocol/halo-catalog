import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Signer } from "ethers";
import { IndexerClient, type IndexerApi } from "../client.js";
import { createEngine, listFlag, type TorrentEngine } from "../engine/index.js";
import { homedir } from "node:os";
import { HashCache, hashModelFiles, linkForSeeding, scanGgufFolder, type LocalGgufModel } from "../folders.js";
import { hashRepoFiles, scanRepoFolder, type LocalRepoModel } from "../repos.js";
import { buildOllamaManifest, computeFilesId, verifyManifest, type GgufFileInput, type ManifestFile, type SignedManifest } from "../manifest.js";
import { digestHex, listLocalModels, MEDIA_MODEL, MEDIA_PROJECTOR, modelsRoot, parseModelName, readOllamaManifest, type OllamaManifest } from "../ollama.js";
import { MAX_INFOHASHES_PER_CLAIM, signSeedClaim, type SignedSeedClaim } from "../protocol.js";
import { createBlobTorrent, formatOf, readTorrent } from "../torrent.js";
import { loadSigner } from "../wallet.js";

export const SEED_CLAIM_INTERVAL_MS = 5 * 60 * 1000;
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

type Log = (msg: string) => void;

export interface SeedableModel {
  /** The local name: the Ollama model name, or a folder model's id ("gguf:<path>", "repo:<folder>"). */
  name: string;
  filesId: string;
  kind: "ollama" | "files" | "repo";
  files: ManifestFile[]; // from a verified catalog manifest; carries torrent refs
  /** Directory holding "sha256-<hex>" for each file, by sha256 (Ollama blobs dir, or a link dir). */
  dirs: Map<string, string>;
}

/** Plain GGUF models and model repositories found in folders, and how to reach them for seeding. */
export interface FolderSources {
  models: LocalGgufModel[];
  /** Safetensors repositories (Hugging Face cache snapshots, model folders). */
  repos?: LocalRepoModel[];
  hashCache: HashCache;
  /** Where "sha256-<hex>" symlinks to the real files are made. */
  linkDir: string;
}

/** The kind "files" identity of an Ollama model: its GGUF weights and projectors only. */
export function ggufFilesIdOfOllamaModel(manifest: OllamaManifest): { filesId: string; files: OllamaManifest["layers"] } | null {
  const layers = manifest.layers.filter((l) => l.mediaType === MEDIA_MODEL || l.mediaType === MEDIA_PROJECTOR);
  if (!layers.some((l) => l.mediaType === MEDIA_MODEL)) return null;
  return { filesId: computeFilesId(layers.map((l) => ({ sha256: digestHex(l.digest), size: l.size }))), files: layers };
}

/** Verified catalog manifests for a filesId, best first (torrent refs for every file, then newest). */
async function catalogManifests(indexer: IndexerApi, filesId: string, label: string, log: Log): Promise<SignedManifest[]> {
  const detail = await indexer.model(filesId).catch((err: Error) => {
    log(`skip ${label}: ${err.message}`);
    return null;
  });
  if (!detail) return [];
  const verified = detail.manifests.filter((s) => {
    try {
      verifyManifest(s);
      return s.body.filesId === filesId;
    } catch {
      return false;
    }
  });
  if (verified.length === 0) log(`skip ${label}: the indexer returned no valid manifest for ${filesId}`);
  return verified.sort(
    (a, b) => Number(b.body.files.every((f) => f.torrent)) - Number(a.body.files.every((f) => f.torrent)) || b.body.createdAt - a.body.createdAt,
  );
}

/**
 * The files to seed for a model: the best listing's, and then every other torrent the standing
 * listings name for the same bytes. Listings for the same files can name different torrents (an
 * older v1 one and a newer hybrid one), and a downloader follows whichever listing it trusts, so
 * a seeder joins all of those swarms. It is the same file on disk each time.
 */
function everyTorrentForm(manifests: SignedManifest[]): ManifestFile[] {
  const best = manifests[0]!;
  const files = [...best.body.files];
  const seen = new Set(files.map((f) => `${f.sha256}:${f.torrent?.infohash ?? ""}`));
  const mine = new Map(best.body.files.map((f) => [f.sha256, f.size]));
  for (const m of manifests.slice(1)) {
    if (m.body.kind !== best.body.kind) continue;
    for (const f of m.body.files) {
      const key = `${f.sha256}:${f.torrent?.infohash ?? ""}`;
      if (!f.torrent || seen.has(key) || mine.get(f.sha256) !== f.size) continue;
      seen.add(key);
      files.push(f);
    }
  }
  return files;
}

/** One local Ollama model, matched as itself, then as plain GGUF weights. Null if neither is in the catalog. */
export async function seedableOllamaModel(root: string, name: string, indexer: IndexerApi, log: Log = () => {}): Promise<SeedableModel | null> {
  const blobs = join(root, "blobs");
  let filesId: string;
  try {
    // Policy check + filesId from Ollama's content-addressed blob names (no re-hash; the engine verifies pieces).
    filesId = (await buildOllamaManifest(root, name, ZERO_ADDRESS, { license: "-", trustBlobNames: true })).filesId;
  } catch (err) {
    log(`skip ${name}: ${(err as Error).message}`);
    return null;
  }
  const all = await catalogManifests(indexer, filesId, name, log);
  const best = all[0];
  if (best) return { name, filesId, kind: "ollama", files: everyTorrentForm(all), dirs: new Map(best.body.files.map((f) => [f.sha256, blobs])) };
  const { manifest } = await readOllamaManifest(root, parseModelName(name));
  const gguf = ggufFilesIdOfOllamaModel(manifest);
  const allAsFiles = gguf ? await catalogManifests(indexer, gguf.filesId, name, () => {}) : [];
  const asFiles = allAsFiles[0];
  if (asFiles) return { name, filesId: gguf!.filesId, kind: "files", files: everyTorrentForm(allAsFiles), dirs: new Map(asFiles.body.files.map((f) => [f.sha256, blobs])) };
  log(`skip ${name}: not in the catalog (filesId ${filesId})`);
  return null;
}

/** Files on disk with known hashes (plain GGUF, or a repository's files). */
export interface HashedFile {
  /** Where the bytes are. */
  path: string;
  size: number;
  sha256: string;
}

/** Files with known hashes, matched by filesId against the catalog (kind "files" or "repo"); links them into linkDir for seeding. */
export async function seedableFiles(name: string, inputs: Array<HashedFile | GgufFileInput>, indexer: IndexerApi, linkDir: string, log: Log = () => {}): Promise<SeedableModel | null> {
  const filesId = computeFilesId(inputs.map((f) => ({ sha256: f.sha256!, size: f.size })));
  const all = await catalogManifests(indexer, filesId, name, log);
  const best = all[0];
  if (!best) {
    log(`skip ${name}: not in the catalog (filesId ${filesId})`);
    return null;
  }
  const dirs = new Map<string, string>();
  for (const f of inputs) dirs.set(f.sha256!, await linkForSeeding(linkDir, f.path, f.sha256!));
  return { name, filesId, kind: best.body.kind === "repo" ? "repo" : "files", files: everyTorrentForm(all), dirs };
}

/** A repository on disk as seedable files. */
export async function seedableRepo(m: LocalRepoModel, hashCache: HashCache, indexer: IndexerApi, linkDir: string, log: Log = () => {}): Promise<SeedableModel | null> {
  const inputs = await hashRepoFiles(m, hashCache);
  return seedableFiles(m.id, inputs.map((f) => ({ path: f.diskPath, size: f.size, sha256: f.sha256! })), indexer, linkDir, log);
}

/**
 * Local models whose content (filesId, computed from local files) is in the catalog,
 * paired with the torrent refs from a manifest we verified ourselves. An Ollama model is
 * matched both as itself and as plain GGUF weights (so a GGUF published from LM Studio can
 * be seeded from Ollama, and vice versa); folder models are matched as plain GGUF.
 */
export async function findSeedableModels(root: string, indexer: IndexerApi, log: Log = () => {}, folders?: FolderSources): Promise<SeedableModel[]> {
  const out: SeedableModel[] = [];
  for (const m of await listLocalModels(root)) {
    const s = await seedableOllamaModel(root, m.name, indexer, log);
    if (s) out.push(s);
  }
  for (const fm of folders?.models ?? []) {
    try {
      const s = await seedableFiles(fm.id, await hashModelFiles(fm, folders!.hashCache), indexer, folders!.linkDir, log);
      if (s) out.push(s);
    } catch (err) {
      log(`skip ${fm.id}: ${(err as Error).message}`);
    }
  }
  for (const rm of folders?.repos ?? []) {
    if (rm.incomplete) {
      log(`skip ${rm.id}: incomplete (${rm.incomplete})`);
      continue;
    }
    try {
      const s = await seedableRepo(rm, folders!.hashCache, indexer, folders!.linkDir, log);
      if (s) out.push(s);
    } catch (err) {
      log(`skip ${rm.id}: ${(err as Error).message}`);
    }
  }
  return out;
}

/** Get a blob's .torrent from the indexers, or rebuild it locally (deterministic), and check it. */
export async function torrentForFile(dir: string, file: ManifestFile, indexer: IndexerApi, trackers: string[] = []): Promise<Buffer> {
  let buf = file.torrent ? await indexer.torrent(file.torrent.infohash).catch(() => null) : null;
  if (buf) {
    const ok = await checkTorrent(buf, file).then(
      () => true,
      () => false,
    );
    if (!ok) buf = null;
  }
  // Rebuilt in the form the listing was made in: hybrid for new listings, plain v1 for older ones.
  if (!buf) buf = (await createBlobTorrent(join(dir, `sha256-${file.sha256}`), file.size, { announce: trackers, format: formatOf(file.torrent) })).torrent;
  await checkTorrent(buf, file);
  return buf;
}

/** torrentForFile for a file of an Ollama model (in `<root>/blobs`). */
export function torrentForBlob(root: string, file: ManifestFile, indexer: IndexerApi, trackers: string[] = []): Promise<Buffer> {
  return torrentForFile(join(root, "blobs"), file, indexer, trackers);
}

/** A blob torrent must be single-file, named after the blob, of the right size, and match the manifest's ref. */
export async function checkTorrent(buf: Buffer, file: Pick<ManifestFile, "sha256" | "size" | "torrent">): Promise<string> {
  const info = await readTorrent(buf);
  if (info.name !== `sha256-${file.sha256}`) throw new Error(`torrent name ${info.name} != sha256-${file.sha256}`);
  if (info.length !== file.size) throw new Error(`torrent length ${info.length} != ${file.size}`);
  if (file.torrent && info.infohash !== file.torrent.infohash) throw new Error(`infohash ${info.infohash} != manifest ${file.torrent.infohash}`);
  // A listing that names a SHA-256 hash tree is only matched by a torrent that carries exactly that tree.
  if (file.torrent?.piecesRoot) {
    if (!info.v2) throw new Error("the listing names a SHA-256 hash tree and this torrent has none");
    if (info.v2.piecesRoot !== file.torrent.piecesRoot) throw new Error(`pieces root ${info.v2.piecesRoot} != manifest ${file.torrent.piecesRoot}`);
    if (info.v2.infohash !== file.torrent.infohashV2) throw new Error(`v2 infohash ${info.v2.infohash} != manifest ${String(file.torrent.infohashV2)}`);
    if (info.pieceLength !== file.torrent.pieceLength) throw new Error("piece length differs from the manifest");
  }
  return info.infohash;
}

export async function buildSeedClaims(signer: Signer, endpoint: string, infohashes: string[], now = Math.floor(Date.now() / 1000)) {
  const address = await signer.getAddress();
  const claims: SignedSeedClaim[] = [];
  for (let i = 0; i < infohashes.length; i += MAX_INFOHASHES_PER_CLAIM) {
    const chunk = infohashes.slice(i, i + MAX_INFOHASHES_PER_CLAIM);
    claims.push(await signSeedClaim({ type: "halo-models/seed-claim", version: 1, address, endpoint, infohashes: chunk, timestamp: now }, signer));
  }
  return claims;
}

export interface SeederOptions {
  root: string;
  indexer: IndexerApi;
  engine: TorrentEngine;
  signer: Signer;
  trackers?: string[];
  /** Re-post seed claims this often (default 5 min). 0 = only once. */
  claimIntervalMs?: number;
  /** Plain GGUF models in folders to seed too. */
  folders?: FolderSources;
  log?: Log;
}

export interface Seeder {
  models: SeedableModel[];
  infohashes: string[];
  endpoint: string;
  /** Post signed seed claims now. Returns the infohashes accepted by at least one indexer. */
  announce(): Promise<string[]>;
  /** Stop re-announcing (does not stop the engine). */
  stop(): void;
}

/** Seed every local model the catalog knows, in place, and keep posting seed claims. */
export async function startSeeder(opts: SeederOptions): Promise<Seeder> {
  const log = opts.log ?? (() => {});
  const endpoint = opts.engine.endpoint();
  if (!endpoint) throw new Error("the torrent engine has no reachable endpoint");
  const models = await findSeedableModels(opts.root, opts.indexer, log, opts.folders);
  const seeded = new Set<string>();
  for (const m of models) {
    for (const f of m.files) {
      try {
        const dir = m.dirs.get(f.sha256)!;
        const buf = await torrentForFile(dir, f, opts.indexer, opts.trackers);
        const infohash = (await readTorrent(buf)).infohash;
        if (seeded.has(infohash)) continue;
        await opts.engine.seed(buf, dir);
        seeded.add(infohash);
      } catch (err) {
        log(`cannot seed ${f.path} of ${m.name}: ${(err as Error).message}`);
      }
    }
    log(`seeding ${m.name} (${m.filesId})`);
  }
  const infohashes = [...seeded];

  const announce = async (): Promise<string[]> => {
    if (infohashes.length === 0) return [];
    const accepted = new Set<string>();
    for (const claim of await buildSeedClaims(opts.signer, endpoint, infohashes)) {
      for (const r of await opts.indexer.postSeeds(claim, (url) => opts.engine.proofToken?.(url))) {
        if (r.ok) r.value!.accepted.forEach((h) => accepted.add(h));
        else log(`seed claim to ${r.url} failed: ${r.error}`);
      }
    }
    return [...accepted];
  };

  let timer: NodeJS.Timeout | undefined;
  const interval = opts.claimIntervalMs ?? SEED_CLAIM_INTERVAL_MS;
  if (interval > 0) {
    timer = setInterval(() => {
      announce().catch((err: Error) => log(`announce failed: ${err.message}`));
    }, interval);
  }
  const accepted = await announce().catch((err: Error) => {
    log(`announce failed: ${err.message}`);
    return [];
  });
  log(`claimed ${infohashes.length} torrent(s) at ${endpoint}; ${accepted.length} accepted`);
  return { models, infohashes, endpoint, announce, stop: () => clearInterval(timer) };
}

export const SEED_USAGE = `seed --indexer <url>[,<url>...] [--engine webtorrent|transmission] [--port <n>] [--advertise <host>]
     [--peer host:port ...] [--tracker <announce-url> ...] [--keystore <path>] [--no-dht] [--no-lsd]
     [--folder <dir> ...]   (also seed .gguf files and safetensors model folders found here, e.g. ~/.lmstudio/models
                             or ~/.cache/huggingface/hub)`;

/** Hash cache and symlink folder for the CLI (the desktop app keeps its own in its data folder). */
export async function cliFolderSources(folders: string[]): Promise<FolderSources | undefined> {
  if (folders.length === 0) return undefined;
  const base = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "halo-models");
  const models = (await Promise.all(folders.map((f) => scanGgufFolder(f)))).flatMap((s) => s.models);
  const repos = (await Promise.all(folders.map((f) => scanRepoFolder(f)))).flatMap((s) => s.models);
  return { models, repos, hashCache: await new HashCache(join(base, "hashes.json")).load(), linkDir: join(base, "seed-links") };
}

export async function cmdSeed(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      indexer: { type: "string", multiple: true },
      engine: { type: "string", default: "webtorrent" },
      port: { type: "string" },
      advertise: { type: "string" },
      peer: { type: "string", multiple: true },
      tracker: { type: "string", multiple: true },
      keystore: { type: "string" },
      "no-dht": { type: "boolean", default: false },
      "no-lsd": { type: "boolean", default: false },
      folder: { type: "string", multiple: true },
    },
  });
  const indexerUrls = listFlag(values.indexer);
  const indexer = new IndexerClient(indexerUrls.length ? indexerUrls : undefined);
  const signer = await loadSigner(values.keystore);
  const engine = await createEngine({
    engine: values.engine as "webtorrent" | "transmission",
    port: values.port ? Number(values.port) : undefined,
    advertise: values.advertise,
    peers: listFlag(values.peer),
    trackers: listFlag(values.tracker),
    dht: values["no-dht"] ? false : undefined,
    lsd: values["no-lsd"] ? false : undefined,
    proofSigner: signer,
  });
  const log = (m: string) => console.log(m);
  let seeder: Seeder | undefined;
  try {
    const folders = await cliFolderSources(listFlag(values.folder));
    seeder = await startSeeder({ root: modelsRoot(), indexer, engine, signer, trackers: listFlag(values.tracker), folders, log });
  } catch (err) {
    await engine.stop();
    throw err;
  }
  if (seeder.infohashes.length === 0) console.warn("nothing to seed: no local model is in the catalog");
  console.log(`seeding as ${await signer.getAddress()} at ${seeder.endpoint}; Ctrl-C to stop`);
  await new Promise<void>((resolve) => {
    const onSignal = () => resolve();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
  });
  seeder.stop();
  await engine.stop();
  return 0;
}
