import { LICENSE_STATEMENT_NOTE, licensePathsFirst, licenseStatement } from "../license.js";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { getAddress, JsonRpcProvider, NonceManager, toUtf8String, type Signer } from "ethers";
import { canonicalHash } from "../hash.js";
import { verifiedSet } from "../trust.js";
import { IndexerClient, type IndexerApi } from "../client.js";
import { listFlag } from "../engine/index.js";
import { HashCache, hashModelFiles, linkForSeeding, scanGgufFolder } from "../folders.js";
import { hashRepoFiles, scanRepoFolder } from "../repos.js";
import {
  buildFilesManifest,
  buildOllamaManifest,
  buildRepoManifest,
  isRevocation,
  MAX_LICENSE_FILE_BYTES,
  torrentRefOf,
  upstreamOf,
  type LicenseFileRef,
  verifyManifest,
  verifyRevocation,
  type GgufFileInput,
  type GgufUpstream,
  type RepoFileInput,
  type RepoUpstream,
  signManifest,
  type SignedManifest,
  type TorrentRef,
  type Upstream,
} from "../manifest.js";
import { blobFileName, digestHex, formatModelRef, manifestPath, modelsRoot, parseModelName, readOllamaManifest } from "../ollama.js";
import { requireAddress } from "../errors.js";
import { stat } from "node:fs/promises";
import { latestBlock, measureBlockSeconds, publishArgs, registryInterface, sendRegistryCall, type FeePlan } from "../registry.js";
import { fetchSponsorInfo, sponsorCovers, walletCanPay } from "../sponsor.js";
import { sourceLicenseFile } from "../sources/licensetext.js";
import { createBlobTorrent, formatOf, type BlobTorrent, type TorrentFormat } from "../torrent.js";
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
  /**
   * "hybrid" (default) or "v1". A listing published again for files that already have one keeps
   * that listing's form, so everyone sharing the files stays in one swarm.
   */
  torrentFormat?: TorrentFormat;
  /**
   * Asked once the files are known, when `torrentFormat` isn't given: the form to use for this
   * filesId (the form of the listing these files already have), or undefined for the default.
   */
  formatFor?: (filesId: string) => Promise<TorrentFormat | undefined>;
  /** Kind "files" only: the licence text at the source, by hash (the other kinds carry their own). */
  licenseFile?: LicenseFileRef;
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
  const first = await buildOllamaManifest(root, name, publisher, { license: opts.license, upstream: opts.upstream, nameAs: opts.nameAs, trustBlobNames: opts.fast, now });
  const format = opts.torrentFormat ?? (await opts.formatFor?.(first.filesId));
  const { manifest } = await readOllamaManifest(root, parseModelName(name));
  const torrents = new Map<string, BlobTorrent>();
  for (const layer of [manifest.config, ...manifest.layers]) {
    const hex = digestHex(layer.digest);
    if (torrents.has(hex)) continue;
    torrents.set(hex, await createBlobTorrent(join(root, "blobs", blobFileName(layer.digest)), layer.size, { announce: opts.trackers, format }));
  }
  const refs = new Map<string, TorrentRef>([...torrents].map(([h, t]) => [h, torrentRefOf(t)]));
  // The licence text the model carries, pinned by hash.
  const licenseLayer = manifest.layers.find((l) => l.mediaType === "application/vnd.ollama.image.license" && l.size > 0 && l.size <= MAX_LICENSE_FILE_BYTES);
  const body = await buildOllamaManifest(root, name, publisher, {
    license: opts.license,
    ...(licenseLayer ? { licenseFile: { sha256: digestHex(licenseLayer.digest), size: licenseLayer.size } } : {}),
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
  /** Where "sha256-<hex>" links to the files are made (torrents are named after the hash). */
  linkDir: string;
}

/**
 * Plain GGUF files (LM Studio, Hugging Face cache, any folder): torrents straight from the
 * files in place (through a link, never a copy), then a signed kind "files" manifest.
 */
export async function prepareFilesModel(inputs: GgufFileInput[], signer: Signer, opts: PrepareFilesOptions): Promise<PreparedModel> {
  const publisher = await signer.getAddress();
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  // Pass 1: policy + hashes (unless fast and every hash is already known).
  const checked = await buildFilesManifest(inputs, publisher, { name: opts.name, license: opts.license, upstream: opts.upstream, trustHashes: opts.fast, now });
  const format = opts.torrentFormat ?? (await opts.formatFor?.(checked.filesId));
  const torrents = new Map<string, BlobTorrent>();
  for (const f of checked.files) {
    const input = inputs.find((i) => i.fileName === f.path)!;
    const dir = await linkForSeeding(opts.linkDir, input.path, f.sha256);
    torrents.set(f.sha256, await createBlobTorrent(join(dir, `sha256-${f.sha256}`), f.size, { announce: opts.trackers, format }));
  }
  const refs = new Map<string, TorrentRef>([...torrents].map(([h, t]) => [h, torrentRefOf(t)]));
  const withHashes = inputs.map((i) => ({ ...i, sha256: checked.files.find((f) => f.path === i.fileName)!.sha256 }));
  const body = await buildFilesManifest(withHashes, publisher, {
    name: opts.name,
    license: opts.license,
    ...(opts.licenseFile ? { licenseFile: opts.licenseFile } : {}),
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
  /** Where "sha256-<hex>" links to the files are made. */
  linkDir: string;
}

/**
 * A model repository snapshot (safetensors weights, config, tokenizer, …): one torrent per
 * distinct file, straight from the files in place (through a link, never a copy), then a
 * signed kind "repo" manifest. Files shared with other models (the same tokenizer, the same
 * shard) are the same torrent.
 */
export async function prepareRepoModel(inputs: RepoFileInput[], signer: Signer, opts: PrepareRepoOptions): Promise<PreparedModel> {
  const publisher = await signer.getAddress();
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  const checked = await buildRepoManifest(inputs, publisher, { name: opts.name, license: opts.license, upstream: opts.upstream, trustHashes: opts.fast, now });
  const format = opts.torrentFormat ?? (await opts.formatFor?.(checked.filesId));
  const torrents = new Map<string, BlobTorrent>();
  for (const f of checked.files) {
    if (torrents.has(f.sha256)) continue;
    const input = inputs.find((i) => i.path === f.path)!;
    const dir = await linkForSeeding(opts.linkDir, input.diskPath, f.sha256);
    torrents.set(f.sha256, await createBlobTorrent(join(dir, `sha256-${f.sha256}`), f.size, { announce: opts.trackers, format }));
  }
  const refs = new Map<string, TorrentRef>([...torrents].map(([h, t]) => [h, torrentRefOf(t)]));
  const withHashes = inputs.map((i) => ({ ...i, sha256: checked.files.find((f) => f.path === i.path)!.sha256 }));
  // The repo's own licence text (LICENSE first), pinned by hash.
  const licensePath = licensePathsFirst(checked.files.map((f) => f.path))[0];
  const licenseEntry = checked.files.find((f) => f.path === licensePath && f.size <= MAX_LICENSE_FILE_BYTES);
  const body = await buildRepoManifest(withHashes, publisher, {
    name: opts.name,
    license: opts.license,
    ...(licenseEntry ? { licenseFile: { sha256: licenseEntry.sha256, size: licenseEntry.size } } : {}),
    upstream: opts.upstream,
    trustHashes: true,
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
  /** Publish these plain GGUF files (kind "files") instead of the Ollama model `name`. */
  gguf?: { files: GgufFileInput[]; linkDir: string };
  /** Publish this repository snapshot (kind "repo") under `name`. */
  repo?: { files: RepoFileInput[]; linkDir: string; upstream?: RepoUpstream };
  signer: Signer; // connected to the chain; wrap in a NonceManager
  registry: string;
  indexer?: IndexerApi;
  uploadTimeoutMs?: number;
  /** Send a new transaction even when this wallet already published the same listing. Default false. */
  republish?: boolean;
  /**
   * Called with the signed listing just before the transaction is sent (never when an existing
   * listing is reused). Throw to stop: nothing is sent. The app asks the person here.
   */
  beforeSend?: (signed: SignedManifest) => Promise<void>;
  /** Who pays the network fee for the signed listing (a sponsor, else the wallet). Default: the wallet. */
  fees?: (signed: SignedManifest) => FeePlan;
}

export interface PublishResult extends PreparedModel {
  /** A sponsor paid the network fee of this run's transaction. */
  sponsored?: boolean;
  /** The transaction that published it: this run's, or the earlier one when the listing already existed. */
  txHash: string;
  notUploaded: string[];
  /** The same listing by this wallet was already on-chain, so nothing was sent. */
  reused?: boolean;
}

/**
 * A manifest body with everything that says "the same listing": without the time it was signed,
 * and without the licence text's hash and the version that field brings. A listing published
 * before clients pinned the licence text is still the same listing, and is reused as it is.
 */
function listingKey(body: SignedManifest["body"]): string {
  const { createdAt: _createdAt, licenseFile: _licenseFile, version: _version, ...rest } = body;
  return canonicalHash(rest);
}

/** How far back the chain itself is asked for this wallet's own recent listings (in seconds, turned into blocks from measured block times). */
export const DUPLICATE_LOOKBACK_SECONDS = 3600;
const DUPLICATE_CHUNK = 2000;
const DUPLICATE_MAX_CHUNKS = 12;

/**
 * Has this wallet already published this exact listing (same files, name, licence, source and
 * torrents; only the signing time may differ)? Looks at the indexers, and at the chain's recent
 * logs for that filesId, which covers a listing the indexers haven't read yet. Revoked listings
 * don't count. Best effort: when neither can be asked, the answer is "no" and the listing is
 * published as before.
 */
export async function findEquivalentListing(
  body: SignedManifest["body"],
  opts: { registry: string; signer: Signer; indexer?: IndexerApi; lookbackSeconds?: number },
): Promise<{ signed: SignedManifest; txHash: string | null } | null> {
  const key = listingKey(body);
  const publisher = getAddress(body.publisher);
  const mine = (m: SignedManifest): boolean => {
    try {
      return getAddress(m.body.publisher) === publisher && verifyManifest(m) === publisher && listingKey(m.body) === key;
    } catch {
      return false;
    }
  };
  if (opts.indexer) {
    const detail = await opts.indexer.model(body.filesId).catch(() => null);
    if (detail) {
      const set = verifiedSet(detail, body.filesId);
      const hit = set.manifests.find((m) => mine(m) && !set.revoked.has(m.manifestHash.toLowerCase()));
      if (hit) {
        const tx = detail.entry.manifests?.find((x) => x.manifestHash.toLowerCase() === hit.manifestHash.toLowerCase())?.txHash ?? null;
        return { signed: hit, txHash: tx };
      }
    }
  }
  const provider = opts.signer.provider;
  if (!provider) return null;
  try {
    const head = await latestBlock(provider);
    const blockSeconds = await measureBlockSeconds(provider, head, 1000).catch(() => null);
    const want = blockSeconds && blockSeconds > 0 ? Math.ceil((opts.lookbackSeconds ?? DUPLICATE_LOOKBACK_SECONDS) / blockSeconds) : DUPLICATE_CHUNK;
    const span = Math.min(want, DUPLICATE_CHUNK * DUPLICATE_MAX_CHUNKS);
    const topics = [registryInterface.getEvent("Published")!.topicHash, body.filesId];
    const revokedHashes = new Set<string>();
    let found: { signed: SignedManifest; txHash: string } | null = null;
    for (let to = head; to > head - span && to >= 0; to -= DUPLICATE_CHUNK) {
      const from = Math.max(0, to - DUPLICATE_CHUNK + 1, head - span + 1);
      const logs = await provider.getLogs({ address: opts.registry, topics, fromBlock: from, toBlock: to });
      for (const log of [...logs].reverse()) {
        const parsed = registryInterface.parseLog(log);
        if (!parsed) continue;
        let m: unknown;
        try {
          m = JSON.parse(toUtf8String(parsed.args.manifest));
        } catch {
          continue;
        }
        if (isRevocation(m)) {
          try {
            if (verifyRevocation(m) === publisher) for (const h of m.body.revokes) revokedHashes.add(h.toLowerCase());
          } catch {
            // Not a valid revocation: ignore it.
          }
        } else if (!found && mine(m as SignedManifest)) found = { signed: m as SignedManifest, txHash: log.transactionHash };
      }
    }
    if (found && !revokedHashes.has(found.signed.manifestHash.toLowerCase())) return found;
  } catch {
    // The RPC wouldn't serve these logs; publish as before.
  }
  return null;
}

/**
 * The torrent form of the listing these files already have: the earliest standing manifest's
 * (the one a reader with no trusted publisher follows). Undefined when the files are new, the
 * indexer can't be asked, or that listing names no torrents.
 */
export async function standingTorrentFormat(indexer: IndexerApi, filesId: string): Promise<TorrentFormat | undefined> {
  const detail = await indexer.model(filesId).catch(() => null);
  if (!detail) return undefined;
  const set = verifiedSet(detail, filesId);
  const first = set.manifests.find((m) => !set.revoked.has(m.manifestHash.toLowerCase()) && m.body.files.some((f) => f.torrent));
  return first ? formatOf(first.body.files.find((f) => f.torrent)!.torrent) : undefined;
}

export async function publishModel(input: PublishOptions): Promise<PublishResult> {
  // Files that already have a listing keep its torrent form, so everyone sharing them stays in one swarm.
  const indexer = input.indexer;
  const opts: PublishOptions = input.torrentFormat || input.formatFor || !indexer ? input : { ...input, formatFor: (filesId) => standingTorrentFormat(indexer, filesId) };
  const prepared = opts.repo
    ? await prepareRepoModel(opts.repo.files, opts.signer, { ...opts, upstream: opts.repo.upstream, linkDir: opts.repo.linkDir })
    : opts.gguf
      ? await prepareFilesModel(opts.gguf.files, opts.signer, { ...opts, linkDir: opts.gguf.linkDir })
      : await prepareModel(opts.root, opts.name, opts.signer, opts);
  // Publishing is idempotent: the same listing by the same wallet is reused, never sent again.
  const existing = opts.republish ? null : await findEquivalentListing(prepared.signed.body, opts);
  const signed = existing?.signed ?? prepared.signed;
  if (!existing) await opts.beforeSend?.(prepared.signed);
  const sent = existing ? null : await sendRegistryCall(opts.registry, opts.signer, "publish", publishArgs(prepared.signed), opts.fees?.(prepared.signed));
  const txHash = existing ? (existing.txHash ?? "") : sent!.hash;
  const notUploaded = opts.indexer
    ? await uploadTorrents(opts.indexer, prepared.torrents.values(), { timeoutMs: opts.uploadTimeoutMs })
    : [...prepared.torrents.values()].map((t) => t.infohash);
  return { ...prepared, signed, txHash, notUploaded, ...(existing ? { reused: true } : {}), ...(sent?.sponsored ? { sponsored: true } : {}) };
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
        [--keystore <path>] [--upstream org/repo@<commit>] [--fast] [--tracker <announce-url> ...] [--gas-sponsor <url>]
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
      "gas-sponsor": { type: "string", default: process.env.HALO_MODELS_GAS_SPONSOR },
    },
  });
  const base = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "halo-models");
  let repo: PublishOptions["repo"];
  let repoName: string | undefined;
  // Hashes read off Hugging Face cache blob names are confirmed by hashing before the source is recorded (unless --fast).
  let repoFromHf = false;
  let ggufFromHf = false;
  if (values.repo) {
    const dir = resolve(values.repo);
    const model = (await scanRepoFolder(dir)).models.find((m) => m.dir === dir) ?? (await scanRepoFolder(dirname(dir))).models.find((m) => m.dir === dir);
    if (!model) throw new Error(`${values.repo} is not a safetensors model folder (it needs config.json and .safetensors files), nor a Hugging Face cache snapshot`);
    if (model.incomplete) throw new Error(`${values.repo} is incomplete: ${model.incomplete}`);
    for (const r of model.refused) console.warn(`not shared: ${r.path} (${r.reason})`);
    repo = { files: await hashRepoFiles(model, await new HashCache(join(base, "hashes.json")).load()), linkDir: join(base, "seed-links"), upstream: repoUpstreamFrom(parseUpstream(values.upstream)) ?? model.upstream };
    repoName = values.name ?? model.name;
    repoFromHf = model.source === "huggingface";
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
    ggufFromHf = model.source === "huggingface";
  }
  const name = positionals[0] ?? ggufName ?? repoName;
  if (!name || !values.license || !values.rpc || !values.registry) {
    console.error(`usage: ${PUBLISH_USAGE}`);
    return 2;
  }
  requireAddress(values.registry, "--registry");
  if (!gguf && !repo) {
    const ref = parseModelName(name);
    if (!(await stat(manifestPath(modelsRoot(), ref)).then(() => true, () => false))) {
      throw new Error(`no Ollama model called ${formatModelRef(ref)} under ${modelsRoot()}. Run "halo-share scan" to list what can be shared (--gguf <file> and --repo <folder> share models outside Ollama).`);
    }
  }
  console.log(`${licenseStatement(values.license)}. ${LICENSE_STATEMENT_NOTE}`);
  const indexerUrls = listFlag(values.indexer);
  const indexer = indexerUrls.length || process.env.HALO_MODELS_INDEXERS ? new IndexerClient(indexerUrls.length ? indexerUrls : undefined) : undefined;
  if (!indexer) console.warn("warning: no --indexer given; torrents will not be uploaded");

  const provider = new JsonRpcProvider(values.rpc);
  try {
    const wallet = await loadSigner(values.keystore);
    const signer = new NonceManager(wallet.connect(provider));
    // Before minutes are spent building torrents: can this wallet, or a sponsor, pay for the transaction at all?
    // The sponsor is only for a wallet that can't pay its own fee.
    const needsSponsor = !!values["gas-sponsor"] && !(await walletCanPay(provider, wallet.address, "publish"));
    const sponsor = needsSponsor ? await fetchSponsorInfo(values["gas-sponsor"]!) : null;
    if (needsSponsor && !sponsor) console.warn(`warning: ${values["gas-sponsor"]} doesn't sponsor catalog fees; the wallet pays`);
    const chainId = Number((await provider.getNetwork()).chainId);
    if (!sponsorCovers(sponsor, "publish", values.registry, chainId) && (await provider.getBalance(wallet.address)) === 0n) {
      throw new Error(`The wallet ${wallet.address} has no ETH on this chain, so it can't pay the network fee to publish. Send it a little ETH (or pass --gas-sponsor <url>) and run this again. Nothing was built or sent.`);
    }
    console.log(`publisher ${await signer.getAddress()}, building torrents for ${name}...`);
    // Plain GGUF files carry no licence text: pin the source's own, by hash, when it has one (as the app does).
    const ggufSource = gguf ? upstreamOf({ upstream: parseUpstream(values.upstream) ?? ggufUpstream }) : null;
    const licenseFile = ggufSource ? await sourceLicenseFile(ggufSource, { hfToken: process.env.HF_TOKEN }) : null;
    const r = await publishModel({
      ...(licenseFile ? { licenseFile: { sha256: licenseFile.sha256, size: licenseFile.size } } : {}),
      root: modelsRoot(),
      name,
      signer,
      registry: values.registry,
      indexer,
      license: values.license,
      upstream: parseUpstream(values.upstream) ?? ggufUpstream,
      // Folder hashes were just computed; ones that come from Hugging Face cache blob names are checked again.
      fast: values.fast || (!!gguf && !ggufFromHf) || (!!repo && !repoFromHf),
      trackers: listFlag(values.tracker),
      gguf,
      repo,
      fees: () => ({ sponsor, log: (m) => console.warn(`${m} The wallet pays instead.`) }),
    });
    console.log(`name         ${r.signed.body.name}`);
    console.log(`filesId      ${r.signed.body.filesId}`);
    console.log(`manifestHash ${r.signed.manifestHash}`);
    console.log(r.reused ? `already published by this wallet${r.txHash ? ` in tx ${r.txHash}` : ""}; nothing was sent` : `tx           ${r.txHash}${r.sponsored ? " (fee paid by the sponsor)" : ""}`);
    if (r.signed.body.licenseFile) console.log(`licence text ${r.signed.body.licenseFile.sha256} (SHA-256, ${r.signed.body.licenseFile.size} bytes)`);
    for (const f of r.signed.body.files) {
      console.log(`  ${f.torrent?.infohash ?? "-".repeat(40)}  ${f.path}  ${f.size}`);
      if (f.torrent?.piecesRoot) console.log(`    SHA-256 infohash ${f.torrent.infohashV2}\n    pieces root      ${f.torrent.piecesRoot}`);
    }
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
