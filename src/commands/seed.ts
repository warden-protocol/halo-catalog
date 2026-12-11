import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Signer } from "ethers";
import { IndexerClient, type IndexerApi } from "../client.js";
import { createEngine, listFlag, type TorrentEngine } from "../engine/index.js";
import { buildOllamaManifest, verifyManifest, type ManifestFile } from "../manifest.js";
import { listLocalModels, modelsRoot } from "../ollama.js";
import { MAX_INFOHASHES_PER_CLAIM, signSeedClaim, type SignedSeedClaim } from "../protocol.js";
import { createBlobTorrent, readTorrent } from "../torrent.js";
import { loadSigner } from "../wallet.js";

export const SEED_CLAIM_INTERVAL_MS = 5 * 60 * 1000;

type Log = (msg: string) => void;

export interface SeedableModel {
  name: string;
  filesId: string;
  files: ManifestFile[]; // from a verified catalog manifest; carries torrent refs
}

/**
 * Local Ollama models whose content (filesId, computed from the local blobs) is in the
 * catalog, paired with the torrent refs from a manifest we verified ourselves.
 */
export async function findSeedableModels(root: string, indexer: IndexerApi, log: Log = () => {}): Promise<SeedableModel[]> {
  const out: SeedableModel[] = [];
  for (const m of await listLocalModels(root)) {
    let filesId: string;
    try {
      // Policy check + filesId from Ollama's content-addressed blob names (no re-hash; the engine verifies pieces).
      filesId = (await buildOllamaManifest(root, m.name, "0x0000000000000000000000000000000000000000", { license: "-", trustBlobNames: true })).filesId;
    } catch (err) {
      log(`skip ${m.name}: ${(err as Error).message}`);
      continue;
    }
    const detail = await indexer.model(filesId).catch((err: Error) => {
      log(`skip ${m.name}: ${err.message}`);
      return null;
    });
    if (!detail) {
      log(`skip ${m.name}: not in the catalog (filesId ${filesId})`);
      continue;
    }
    const verified = detail.manifests.filter((s) => {
      try {
        verifyManifest(s);
        return s.body.filesId === filesId;
      } catch {
        return false;
      }
    });
    if (verified.length === 0) {
      log(`skip ${m.name}: the indexer returned no valid manifest for ${filesId}`);
      continue;
    }
    // Prefer a manifest with torrent refs for every file, then the most recent.
    verified.sort(
      (a, b) =>
        Number(b.body.files.every((f) => f.torrent)) - Number(a.body.files.every((f) => f.torrent)) || b.body.createdAt - a.body.createdAt,
    );
    out.push({ name: m.name, filesId, files: verified[0]!.body.files });
  }
  return out;
}

/** Get a blob's .torrent from the indexers, or rebuild it locally (deterministic), and check it. */
export async function torrentForBlob(root: string, file: ManifestFile, indexer: IndexerApi, trackers: string[] = []): Promise<Buffer> {
  let buf = file.torrent ? await indexer.torrent(file.torrent.infohash).catch(() => null) : null;
  if (buf) {
    const ok = await checkTorrent(buf, file).then(
      () => true,
      () => false,
    );
    if (!ok) buf = null;
  }
  if (!buf) buf = (await createBlobTorrent(join(root, file.path), file.size, { announce: trackers })).torrent;
  await checkTorrent(buf, file);
  return buf;
}

/** A blob torrent must be single-file, named after the blob, of the right size, and match the manifest's ref. */
export async function checkTorrent(buf: Buffer, file: Pick<ManifestFile, "sha256" | "size" | "torrent">): Promise<string> {
  const info = await readTorrent(buf);
  if (info.name !== `sha256-${file.sha256}`) throw new Error(`torrent name ${info.name} != sha256-${file.sha256}`);
  if (info.length !== file.size) throw new Error(`torrent length ${info.length} != ${file.size}`);
  if (file.torrent && info.infohash !== file.torrent.infohash) throw new Error(`infohash ${info.infohash} != manifest ${file.torrent.infohash}`);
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
  const blobs = join(opts.root, "blobs");
  const endpoint = opts.engine.endpoint();
  if (!endpoint) throw new Error("the torrent engine has no reachable endpoint");
  const models = await findSeedableModels(opts.root, opts.indexer, log);
  const seeded = new Set<string>();
  for (const m of models) {
    for (const f of m.files) {
      try {
        const buf = await torrentForBlob(opts.root, f, opts.indexer, opts.trackers);
        const infohash = (await readTorrent(buf)).infohash;
        if (seeded.has(infohash)) continue;
        await opts.engine.seed(buf, blobs);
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
      for (const r of await opts.indexer.postSeeds(claim)) {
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
     [--peer host:port ...] [--tracker <announce-url> ...] [--keystore <path>] [--dht]`;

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
      dht: { type: "boolean", default: false },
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
    dht: values.dht,
  });
  const log = (m: string) => console.log(m);
  let seeder: Seeder | undefined;
  try {
    seeder = await startSeeder({ root: modelsRoot(), indexer, engine, signer, trackers: listFlag(values.tracker), log });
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
