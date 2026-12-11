import { join } from "node:path";
import { parseArgs } from "node:util";
import { JsonRpcProvider, NonceManager, type Signer } from "ethers";
import { IndexerClient, type IndexerApi } from "../client.js";
import { listFlag } from "../engine/index.js";
import {
  buildOllamaManifest,
  licenseIsRedistributable,
  signManifest,
  type SignedManifest,
  type TorrentRef,
  type Upstream,
} from "../manifest.js";
import { blobFileName, digestHex, modelsRoot, parseModelName, readOllamaManifest } from "../ollama.js";
import { publishManifest } from "../registry.js";
import { createBlobTorrent, type BlobTorrent } from "../torrent.js";
import { loadSigner } from "../wallet.js";

export interface PrepareOptions {
  license: string;
  upstream?: Upstream;
  /** Trust Ollama's blob names instead of re-hashing (torrent creation still reads every byte). */
  fast?: boolean;
  /** Announce URLs written into the .torrent files (outside the info dict; infohash unchanged). */
  trackers?: string[];
  now?: number;
}

export interface PreparedModel {
  signed: SignedManifest;
  /** Blob torrents by sha256 hex. */
  torrents: Map<string, BlobTorrent>;
}

/** Build the blob torrents for a local model, then build and sign its manifest with the torrent refs. */
export async function prepareModel(root: string, name: string, signer: Signer, opts: PrepareOptions): Promise<PreparedModel> {
  const publisher = await signer.getAddress();
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  // Pass 1 enforces the file policy (and hashes, unless --fast) before we spend time on torrents.
  await buildOllamaManifest(root, name, publisher, { license: opts.license, upstream: opts.upstream, trustBlobNames: opts.fast, now });
  const { manifest } = await readOllamaManifest(root, parseModelName(name));
  const torrents = new Map<string, BlobTorrent>();
  for (const layer of [manifest.config, ...manifest.layers]) {
    const hex = digestHex(layer.digest);
    if (torrents.has(hex)) continue;
    torrents.set(hex, await createBlobTorrent(join(root, "blobs", blobFileName(layer.digest)), layer.size, { announce: opts.trackers }));
  }
  const refs = new Map<string, TorrentRef>([...torrents].map(([h, t]) => [h, { infohash: t.infohash, pieceLength: t.pieceLength }]));
  const body = await buildOllamaManifest(root, name, publisher, {
    license: opts.license,
    upstream: opts.upstream,
    trustBlobNames: true, // verified in pass 1
    torrents: refs,
    now,
  });
  return { signed: await signManifest(body, signer), torrents };
}

/**
 * POST every .torrent to the indexers. An indexer only accepts a torrent once it has
 * indexed a manifest that references it, so retry until each is accepted by at least one
 * indexer or the deadline passes. Returns the infohashes still not accepted anywhere.
 */
export async function uploadTorrents(
  indexer: IndexerApi,
  torrents: Iterable<BlobTorrent>,
  opts: { timeoutMs?: number; intervalMs?: number } = {},
): Promise<string[]> {
  let pending = [...torrents];
  const deadline = Date.now() + (opts.timeoutMs ?? 60_000);
  for (;;) {
    const still: BlobTorrent[] = [];
    for (const t of pending) {
      const results = await indexer.postTorrent(t.torrent);
      if (!results.some((r) => r.ok)) still.push(t);
    }
    pending = still;
    if (pending.length === 0 || Date.now() >= deadline) return pending.map((t) => t.infohash);
    await new Promise((r) => setTimeout(r, opts.intervalMs ?? 2000));
  }
}

export interface PublishOptions extends PrepareOptions {
  root: string;
  name: string;
  signer: Signer; // connected to the chain; wrap in a NonceManager
  registry: string;
  indexer?: IndexerApi;
  uploadTimeoutMs?: number;
}

export interface PublishResult extends PreparedModel {
  txHash: string;
  notUploaded: string[];
}

export async function publishModel(opts: PublishOptions): Promise<PublishResult> {
  const prepared = await prepareModel(opts.root, opts.name, opts.signer, opts);
  const txHash = await publishManifest(opts.registry, opts.signer, prepared.signed);
  const notUploaded = opts.indexer
    ? await uploadTorrents(opts.indexer, prepared.torrents.values(), { timeoutMs: opts.uploadTimeoutMs })
    : [...prepared.torrents.values()].map((t) => t.infohash);
  return { ...prepared, txHash, notUploaded };
}

export function parseUpstream(value: string | undefined): Upstream | undefined {
  if (!value) return undefined;
  const at = value.lastIndexOf("@");
  if (at <= 0) throw new Error("--upstream must look like org/repo@<commit>");
  const repo = value.slice(0, at);
  const commit = value.slice(at + 1);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error("--upstream must look like org/repo@<40-hex commit>");
  }
  return { hub: "huggingface", repo, commit };
}

export const PUBLISH_USAGE = `publish <model> --license <id> --rpc <url> --registry <address> --indexer <url>[,<url>...]
        [--keystore <path>] [--upstream org/repo@<commit>] [--fast] [--tracker <announce-url> ...]`;

export async function cmdPublish(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      license: { type: "string" },
      rpc: { type: "string", default: process.env.HALO_MODELS_RPC },
      registry: { type: "string", default: process.env.HALO_MODELS_REGISTRY },
      indexer: { type: "string", multiple: true },
      keystore: { type: "string" },
      upstream: { type: "string" },
      fast: { type: "boolean", default: false },
      tracker: { type: "string", multiple: true },
    },
  });
  const name = positionals[0];
  if (!name || !values.license || !values.rpc || !values.registry) {
    console.error(`usage: ${PUBLISH_USAGE}`);
    return 2;
  }
  if (!licenseIsRedistributable(values.license)) {
    console.warn(`warning: licence "${values.license}" is not on the redistributable list; interfaces may hide it`);
  }
  const indexerUrls = listFlag(values.indexer);
  const indexer = indexerUrls.length || process.env.HALO_MODELS_INDEXERS ? new IndexerClient(indexerUrls.length ? indexerUrls : undefined) : undefined;
  if (!indexer) console.warn("warning: no --indexer given; torrents will not be uploaded");

  const provider = new JsonRpcProvider(values.rpc);
  try {
    const wallet = await loadSigner(values.keystore);
    const signer = new NonceManager(wallet.connect(provider));
    console.log(`publisher ${await signer.getAddress()}, building torrents for ${name}...`);
    const r = await publishModel({
      root: modelsRoot(),
      name,
      signer,
      registry: values.registry,
      indexer,
      license: values.license,
      upstream: parseUpstream(values.upstream),
      fast: values.fast,
      trackers: listFlag(values.tracker),
    });
    console.log(`name         ${r.signed.body.name}`);
    console.log(`filesId      ${r.signed.body.filesId}`);
    console.log(`manifestHash ${r.signed.manifestHash}`);
    console.log(`tx           ${r.txHash}`);
    for (const f of r.signed.body.files) console.log(`  ${f.torrent?.infohash ?? "-".repeat(40)}  ${f.path}  ${f.size}`);
    if (indexer) {
      if (r.notUploaded.length) {
        console.warn(`warning: ${r.notUploaded.length} torrent(s) not accepted by any indexer yet: ${r.notUploaded.join(", ")}`);
        return 1;
      }
      console.log(`uploaded ${r.torrents.size} torrent(s) to ${indexer.urls.join(", ")}`);
    }
    return 0;
  } finally {
    provider.destroy();
  }
}
