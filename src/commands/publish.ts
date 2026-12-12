import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { JsonRpcProvider, NonceManager, type Signer } from "ethers";
import { IndexerClient, type IndexerApi } from "../client.js";
import { listFlag } from "../engine/index.js";
import { HashCache, hashModelFiles, linkForSeeding, scanGgufFolder } from "../folders.js";
import { hashRepoFiles, scanRepoFolder } from "../repos.js";
import {
  buildFilesManifest,
  buildOllamaManifest,
  buildRepoManifest,
  type GgufFileInput,
  type GgufUpstream,
  type RepoFileInput,
  type RepoUpstream,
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
  upstream?: GgufUpstream;
  /** Kind "ollama": record this name instead of the local Ollama name (re-publishing under an existing listing's name). */
  nameAs?: string;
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
  await buildOllamaManifest(root, name, publisher, { license: opts.license, upstream: opts.upstream, nameAs: opts.nameAs, trustBlobNames: opts.fast, now });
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
    nameAs: opts.nameAs,
    trustBlobNames: true, // verified in pass 1
    torrents: refs,
    now,
  });
  return { signed: await signManifest(body, signer), torrents };
}

export interface PrepareFilesOptions extends PrepareOptions {
  /** The Ollama name the model installs under on the receiving side. */
  name: string;
  /** Where "sha256-<hex>" symlinks to the files are made (torrents are named after the hash). */
  linkDir: string;
}

/**
 * Plain GGUF files (LM Studio, Hugging Face cache, any folder): torrents straight from the
 * files in place (through a symlink, never a copy), then a signed kind "files" manifest.
 */
export async function prepareFilesModel(inputs: GgufFileInput[], signer: Signer, opts: PrepareFilesOptions): Promise<PreparedModel> {
  const publisher = await signer.getAddress();
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  // Pass 1: policy + hashes (unless fast and every hash is already known).
  const checked = await buildFilesManifest(inputs, publisher, { name: opts.name, license: opts.license, upstream: opts.upstream, trustHashes: opts.fast, now });
  const torrents = new Map<string, BlobTorrent>();
  for (const f of checked.files) {
    const input = inputs.find((i) => i.fileName === f.path)!;
    const dir = await linkForSeeding(opts.linkDir, input.path, f.sha256);
    torrents.set(f.sha256, await createBlobTorrent(join(dir, `sha256-${f.sha256}`), f.size, { announce: opts.trackers }));
  }
  const refs = new Map<string, TorrentRef>([...torrents].map(([h, t]) => [h, { infohash: t.infohash, pieceLength: t.pieceLength }]));
  const withHashes = inputs.map((i) => ({ ...i, sha256: checked.files.find((f) => f.path === i.fileName)!.sha256 }));
  const body = await buildFilesManifest(withHashes, publisher, {
    name: opts.name,
    license: opts.license,
    upstream: opts.upstream,
    trustHashes: true, // verified in pass 1
    torrents: refs,
    now,
  });
  return { signed: await signManifest(body, signer), torrents };
}

export interface PrepareRepoOptions extends Omit<PrepareOptions, "upstream"> {
  /** The repo name it is shared under ("org/name"). */
  name: string;
  upstream?: RepoUpstream;
  /** Where "sha256-<hex>" symlinks to the files are made. */
  linkDir: string;
}

/**
 * A model repository snapshot (safetensors weights, config, tokenizer, …): one torrent per
 * distinct file, straight from the files in place (through a symlink, never a copy), then a
 * signed kind "repo" manifest. Files shared with other models (the same tokenizer, the same
 * shard) are the same torrent.
 */
export async function prepareRepoModel(inputs: RepoFileInput[], signer: Signer, opts: PrepareRepoOptions): Promise<PreparedModel> {
  const publisher = await signer.getAddress();
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const checked = await buildRepoManifest(inputs, publisher, { name: opts.name, license: opts.license, upstream: opts.upstream, trustHashes: opts.fast, now });
  const torrents = new Map<string, BlobTorrent>();
  for (const f of checked.files) {
    if (torrents.has(f.sha256)) continue;
    const input = inputs.find((i) => i.path === f.path)!;
    const dir = await linkForSeeding(opts.linkDir, input.diskPath, f.sha256);
    torrents.set(f.sha256, await createBlobTorrent(join(dir, `sha256-${f.sha256}`), f.size, { announce: opts.trackers }));
  }
  const refs = new Map<string, TorrentRef>([...torrents].map(([h, t]) => [h, { infohash: t.infohash, pieceLength: t.pieceLength }]));
  const withHashes = inputs.map((i) => ({ ...i, sha256: checked.files.find((f) => f.path === i.path)!.sha256 }));
  const body = await buildRepoManifest(withHashes, publisher, { name: opts.name, license: opts.license, upstream: opts.upstream, trustHashes: true, torrents: refs, now });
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
  /** Publish these plain GGUF files (kind "files") instead of the Ollama model `name`. */
  gguf?: { files: GgufFileInput[]; linkDir: string };
  /** Publish this repository snapshot (kind "repo") under `name`. */
  repo?: { files: RepoFileInput[]; linkDir: string; upstream?: RepoUpstream };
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
  const prepared = opts.repo
    ? await prepareRepoModel(opts.repo.files, opts.signer, { ...opts, upstream: opts.repo.upstream, linkDir: opts.repo.linkDir })
    : opts.gguf
      ? await prepareFilesModel(opts.gguf.files, opts.signer, { ...opts, linkDir: opts.gguf.linkDir })
      : await prepareModel(opts.root, opts.name, opts.signer, opts);
  const txHash = await publishManifest(opts.registry, opts.signer, prepared.signed);
  const notUploaded = opts.indexer
    ? await uploadTorrents(opts.indexer, prepared.torrents.values(), { timeoutMs: opts.uploadTimeoutMs })
    : [...prepared.torrents.values()].map((t) => t.infohash);
  return { ...prepared, txHash, notUploaded };
}

/** "org/repo@<commit>" (Hugging Face), or "hf:…" / "modelscope:org/repo@<commit>". */
export function parseUpstream(value: string | undefined): Upstream | undefined {
  if (!value) return undefined;
  const m = /^(?:(hf|huggingface|modelscope|ms):)?(.+)$/i.exec(value.trim())!;
  const hub = m[1] && /^(modelscope|ms)$/i.test(m[1]) ? "modelscope" : "huggingface";
  const rest = m[2]!;
  const at = rest.lastIndexOf("@");
  if (at <= 0) throw new Error("--upstream must look like org/repo@<commit>");
  const repo = rest.slice(0, at);
  const commit = rest.slice(at + 1);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error("--upstream must look like org/repo@<40-hex commit>");
  }
  return { hub, repo, commit };
}

export function repoUpstreamFrom(u: Upstream | undefined): RepoUpstream | undefined {
  return u ? { source: u.hub, repo: u.repo, revision: u.commit } : undefined;
}

export const PUBLISH_USAGE = `publish <model> --license <id> --rpc <url> --registry <address> --indexer <url>[,<url>...]
        [--keystore <path>] [--upstream org/repo@<commit>] [--fast] [--tracker <announce-url> ...]
  publish --gguf <file.gguf> [--name <ollama-name>] --license <id> ... (a plain GGUF file or split set, shared in place)
  publish --repo <folder> [--name org/name] --license <id> ... (a safetensors model folder or Hugging Face cache snapshot, shared in place)`;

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
      gguf: { type: "string" },
      repo: { type: "string" },
      name: { type: "string" },
    },
  });
  const base = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "halo-models");
  let repo: PublishOptions["repo"];
  let repoName: string | undefined;
  if (values.repo) {
    const dir = resolve(values.repo);
    const model = (await scanRepoFolder(dir)).models.find((m) => m.dir === dir) ?? (await scanRepoFolder(dirname(dir))).models.find((m) => m.dir === dir);
    if (!model) throw new Error(`${values.repo} is not a safetensors model folder (it needs config.json and .safetensors files), nor a Hugging Face cache snapshot`);
    if (model.incomplete) throw new Error(`${values.repo} is incomplete: ${model.incomplete}`);
    for (const r of model.refused) console.warn(`not shared: ${r.path} (${r.reason})`);
    repo = { files: await hashRepoFiles(model, await new HashCache(join(base, "hashes.json")).load()), linkDir: join(base, "seed-links"), upstream: repoUpstreamFrom(parseUpstream(values.upstream)) ?? model.upstream };
    repoName = values.name ?? model.name;
  }
  let gguf: PublishOptions["gguf"];
  let ggufName: string | undefined;
  let ggufUpstream: Upstream | undefined;
  if (values.gguf) {
    const file = resolve(values.gguf);
    const model = (await scanGgufFolder(dirname(file))).models.find((m) => m.files.some((f) => f.path === file && f.mediaType.endsWith("model")));
    if (!model) throw new Error(`${values.gguf} is not a complete GGUF model (all parts of a split set must be next to it)`);
    gguf = { files: await hashModelFiles(model, await new HashCache(join(base, "hashes.json")).load()), linkDir: join(base, "seed-links") };
    ggufName = values.name ?? model.suggestedName;
    ggufUpstream = model.upstream ? { hub: "huggingface", ...model.upstream } : undefined;
  }
  const name = positionals[0] ?? ggufName ?? repoName;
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
      upstream: parseUpstream(values.upstream) ?? ggufUpstream,
      fast: values.fast || !!gguf || !!repo, // folder hashes were just computed (or come from the HF cache)
      trackers: listFlag(values.tracker),
      gguf,
      repo,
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
