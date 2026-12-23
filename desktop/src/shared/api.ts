// Types shared by the main process, the preload bridge and the renderer.
// Keep this file free of runtime imports: the renderer bundles it as types only.

export type EngineChoice =
  | { kind: "builtin" }
  | { kind: "transmission"; rpcUrl: string; username?: string; password?: string };

export interface Settings {
  indexers: string[];
  rpcUrl: string;
  registry: string;
  /** A gas sponsor's URL: it pays the network fee to publish and vouch when the wallet has no ETH. Empty: the wallet always pays. */
  gasSponsor: string;
  engine: EngineChoice;
  listenPort: number;
  advertiseHost: string;
  startAtLogin: boolean;
  /** Ids of local models the user has switched "Share" on (an Ollama name, or "gguf:<path>"). Restored on every launch. */
  shared: string[];
  /** Extra folders scanned for plain .gguf files (LM Studio, Hugging Face downloads, …). The download folder is always scanned too, first. */
  modelFolders: string[];
  /**
   * Where downloads go by default (absolute path; default ~/Halo/Catalog, created when first
   * needed). Always one of the shared model folders. Changed only through chooseDownloadDir.
   */
  downloadDir: string;
  /** Publishers whose models count as verified (the app decides trust; indexers don't). */
  trusted: TrustedPublisher[];
  /** Built-in trusted publishers the user removed (so they aren't added back on the next start). */
  dismissedTrusted?: string[];
  /** Built-in indexers the user removed (so they aren't added back on the next start). */
  dismissedIndexers?: string[];
  /**
   * Saved settings that couldn't be read at start-up and were reset to their defaults, in plain
   * words ("listening port"). Set by the app, never saved; gone after the next save.
   */
  resetOnLoad?: string[];
  /** Find peers through the BitTorrent DHT too (built-in engine), so downloads work without indexers. */
  dht: boolean;
  /** All sharing is paused: the models stay switched on, nothing is uploaded, and this app isn't counted as a seeder meanwhile. */
  sharingPaused: boolean;
  /** Look for a newer version once a day. */
  checkForUpdates: boolean;
  /** Mac app: download a newer version by itself and install it on the next restart. Off: only say there is one. */
  autoInstallUpdates: boolean;
  /** Speed limits in bytes per second; 0 means no limit. The download limit covers peers and direct downloads together. */
  downloadLimit: number;
  uploadLimit: number;
  /** Auto Catalog: download popular models that aren't in the catalog yet, publish and share them. */
  autoCatalog: AutoCatalogSettings;
}

export interface AutoCatalogSettings {
  enabled: boolean;
  /** Per transaction execution fee limit, in ETH. Data fees are separate. */
  maxFeeEth: string;
  /** Largest model it takes, in GB. */
  maxModelGB: number;
  /** Disk space for the models it adds, in GB. */
  spaceGB: number;
  /** Delete a model it added once nobody has downloaded from this app for `pruneDays` days. */
  prune: boolean;
  pruneDays: number;
  format: "any" | "gguf" | "safetensors";
  origin: "any" | "original" | "quantized";
}

/** One model Auto Catalog added (or is adding). */
export interface AutoCatalogEntry {
  repo: string;
  /** The local model's id once downloaded (as in LocalModel.id). */
  modelId: string | null;
  /** The download's id while it runs. */
  downloadId?: string | null;
  bytes: number;
  license: string | null;
  state: "downloading" | "ready" | "publishing" | "needs-gas" | "shared" | "failed";
  message: string | null;
  addedAt: number;
  /** Last time someone downloaded from this app (ms), or null. */
  lastUploadAt: number | null;
  /** Bytes sent to other people in total. */
  uploaded: number;
}

export interface AutoCatalogStatus {
  enabled: boolean;
  /** What it is doing now, in a few words. */
  activity: "off" | "idle" | "looking" | "downloading" | "publishing" | "needs-gas" | "full" | "error";
  message: string | null;
  /** Bytes used by the models it added, and the space allowed. */
  usedBytes: number;
  spaceBytes: number;
  entries: AutoCatalogEntry[];
  /** Models waiting for ETH on Base to be published. */
  waitingForGas: number;
  lastRunAt: number | null;
  nextRunAt: number | null;
}

export interface TrustedPublisher {
  address: string;
  label: string;
  /** Comes with this build of the app (known/publishers.json or HALO_MODELS_DEFAULT_TRUSTED); set by the main process. */
  builtIn?: boolean;
}

export interface DetectedFolder {
  path: string;
  label: string;
  added: boolean;
}

export interface OllamaStatus {
  modelsDir: string;
  modelsDirExists: boolean;
  apiReachable: boolean;
  modelCount: number;
}

export interface WalletInfo {
  address: string;
  /** True when the passphrase is sealed by the system's secure storage or the server password. */
  keychainProtected: boolean;
}

export interface BalanceInfo {
  address: string;
  wei: string;
  eth: string;
  /** The wallet's own ETH pays for a publish. */
  enoughForPublish: boolean;
  /** The wallet can't pay, and the configured gas sponsor pays the fee instead. Never set when the wallet has enough. */
  sponsored?: boolean;
  error?: string;
}

/** The chain's name as the app says it: "Base", "Base Sepolia", else "chain <id>". */
export function chainName(chainId: number): string {
  return chainId === 8453 ? "Base" : chainId === 84532 ? "Base Sepolia" : `chain ${chainId}`;
}

/** "on Base", "on Base Sepolia", "on chain 31337"; "on-chain" while the chain isn't known. */
export function onChainText(chainId: number | null | undefined): string {
  return typeof chainId === "number" && chainId > 0 ? `on ${chainName(chainId)}` : "on-chain";
}

/** A transaction on Base: a publish or a vouch. The transaction is the on-chain proof. */
export interface ChainTxView {
  /** 0x + 64 hex. */
  txHash: string;
  /** Its Basescan page (basescan.org, or sepolia.basescan.org on Base Sepolia); null on other chains. Opened with openExplorer. */
  url: string | null;
  blockNumber: number | null;
  /** Unix seconds of its block (the chain's clock, not the publisher's claim); null until the indexer has read the block. */
  blockTime: number | null;
}

/** The initial submission of a listing: the transaction that first published the manifest shown. */
export interface ProofView extends ChainTxView {
  /** The address that signed the manifest. */
  publisher: string;
  /** Its Basescan address page, when the chain has one. */
  publisherUrl: string | null;
}

export type ShareState =
  | "off"
  | "checking"
  | "needs-gas"
  | "publishing"
  | "starting"
  | "sharing"
  /** Switched on, but all sharing is paused (Settings.sharingPaused): nothing is uploaded until it is resumed. */
  | "paused"
  | "error";

export type ModelSource = "ollama" | "folder" | "huggingface";
/** What the model's files are: GGUF (Ollama, LM Studio, llama.cpp) or a safetensors repository (transformers, MLX, vLLM). */
export type ModelFormat = "ollama" | "gguf" | "safetensors";

export interface LocalModel {
  /** Stable id used for sharing: the Ollama name, or "gguf:<path>" for a file in a folder. */
  id: string;
  /** Display name. */
  name: string;
  source: ModelSource;
  /** Where it lives, for display (e.g. "~/.lmstudio/models"). */
  location: string;
  /** Hugging Face repo it came from, when known. */
  upstream: string | null;
  /** Number of files (split parts and projectors count). */
  fileCount: number;
  format: ModelFormat;
  size: number;
  filesId: string | null;
  /** Why the model cannot be shared (file policy), or null if it can. */
  notShareable: string | null;
  inCatalog: boolean;
  shareState: ShareState;
  shareMessage: string | null;
  /** Added by Auto Catalog (and removed by it when pruning). */
  auto?: boolean;
  /** With shareState "error": the app tries again by itself, so a fixed cause heals without a restart. */
  shareRetrying?: boolean;
  /** With shareState "sharing": files are served, but the catalog doesn't count this app as a seeder (an outside engine). */
  shareUncounted?: boolean;
  /**
   * The source its files were confirmed against ("Hugging Face org/repo @ abc1234",
   * "the Ollama library (qwen:0.5b)"): remembered from the download, or found from where the files
   * sit and checked file by file. Null when unknown. Sharing it records this source.
   */
  officialSource?: string | null;
  /** Published but unverified, and its files match a known release: offer "Add its official source". */
  addSource?: { label: string } | null;
  /** Progress of "Add its official source". */
  sourceState?: "publishing" | "done" | "error" | null;
  sourceMessage?: string | null;
  /** Published from this app's wallet and listed by the indexer: the publish transaction. */
  proof?: ProofView | null;
  /** The transaction this app just sent for it (sharing it for the first time, or adding its source), until the indexer lists it. */
  sentTx?: (ChainTxView & { kind: "publish" | "source" }) | null;
  /** SHA-256 of its weight files (the largest three; `more` counts the rest), when known without reading them again. */
  fingerprints?: { files: Array<{ name: string; sha256: string }>; more: number } | null;
  /** The last "Verify" of this model in this session. */
  verify?: VerifyView | null;
  /** A "Verify" is waiting or running: what it is doing ("Reading the files… 40%"). */
  verifying?: string | null;
}

/**
 * How much room the models take, disk by disk. A disk holds other things too, so each one says
 * what the models use, what everything else uses, and what is free.
 */
export interface StorageView {
  /** Bytes of model files on this machine, each file counted once (two models that share a file don't count it twice). */
  libraryBytes: number;
  disks: StorageDisk[];
}

export interface FreeSpace {
  free: number;
  /** As in StorageDisk. */
  volume: string | null;
}

export interface StorageDisk {
  /** The volume's name when it has one ("Samsung T7"), the drive on Windows ("D:"); null for a Mac's startup disk or when unknown. */
  volume: string | null;
  /** A model folder on it, for display ("~/Halo/Catalog"). */
  path: string;
  total: number;
  free: number;
  /** Bytes of model files on this disk. */
  models: number;
  /** Everything else on it: total minus free minus models. */
  other: number;
}

/** What deleting a local model would do: shown to the person before anything is removed. */
export interface ModelRemovalView {
  id: string;
  name: string;
  /** Where its files are, for display ("~/Halo/Catalog/org/model"). */
  where: string;
  /** How many files go, and how much space that frees. */
  files: number;
  bytes: number;
  /** What stays and why ("a part is also used by another model in Ollama"), a few lines at most. */
  kept: string[];
  /** It is being shared right now: deleting it stops that first. */
  sharing: boolean;
}

/**
 * What "Verify" found for a local model, from its files' SHA-256 fingerprints alone (never its name):
 * "source": every file is identical to a named source (Hugging Face, ModelScope, the Ollama library).
 * "trusted": no source confirmed, but an address you trust published these exact files.
 * "listed": these exact files are in the Catalog, and nothing confirms where they come from.
 * "revoked": every listing of these files was withdrawn by its publisher.
 * "unknown": not in the catalog and not found at any source that was tried.
 * "error": the check couldn't run (the headline says why).
 */
export interface VerifyView {
  result: "source" | "trusted" | "listed" | "revoked" | "unknown" | "error";
  /** One line: "Identical to huggingface.co/org/repo @ abc1234". */
  headline: string;
  /** With "source": that source's account is a lab's own, or the Ollama library. */
  officialOrg: boolean;
  /** With "source": original, variant or unofficial. */
  standing?: SourceStanding | null;
  /** Names these exact files are published under in the Catalog (newest first, a few). */
  listedAs: string[];
  /** The name here differs from the name at the source or in the catalog: what it is called there. */
  realName: string | null;
  /** What was (and wasn't) checked, and what a result does and doesn't mean. */
  details: string[];
  /** Things to look at before trusting the result (an account whose name imitates a well-known one). */
  warnings?: string[];
  checkedAt: number;
}

/**
 * "trusted": an address you trust published or vouched for it ("Verified · <label>").
 * "matches-source": this Mac confirmed EVERY file is identical to the source the listing names
 * ("Matches <ref>"). That says nothing about who runs the source: `officialOrg` is a separate mark.
 * "source-gone": it matched on `matchedAt`, and the source has since disappeared.
 * Everything else is unverified (still listed).
 */
export type TrustLevel =
  | { kind: "trusted"; by: string[] }
  | { kind: "matches-source"; source: string; ref: string; officialOrg: boolean; standing?: SourceStanding; checkedAt: number | null }
  | { kind: "source-gone"; ref: string; matchedAt: number | null }
  | { kind: "unverified" }
  | { kind: "revoked" };

export { GATED_NOTE, LICENSE_STATEMENT_NOTE, LICENSE_TERMS_LABEL, LICENSE_TERMS_NOTE, MATCH_NOTE, NO_WARRANTY_NOTE, OFFICIAL_ORG_NOTE, UNOFFICIAL_ORG_NOTE } from "../../../src/license.js";
export { matchesOrigin, standingLabel, type OriginFilter, type SourceStanding } from "../../../src/standing.js";
import type { OriginFilter, SourceStanding } from "../../../src/standing.js";

/** The licence to pre-fill when publishing: only what the model's source itself states, never a guess. */
export interface SourceLicenseView {
  /** The licence the source's model card (or licence text) states, or null when unknown. */
  license: string | null;
  /** Where that came from, for the label ("huggingface.co/org/repo"). Null when unknown. */
  from: string | null;
}

/** The app's own comparison with the upstream release. */
export type UpstreamCheckState = "match" | "mismatch" | "unknown" | "checking" | "none";

export interface CatalogItem {
  filesId: string;
  name: string;
  /** Plain GGUF files (can also be saved into a folder), an Ollama model, or a safetensors repository. */
  format: "gguf" | "ollama" | "safetensors";
  /** The publisher's own statement of the licence (signed, unchecked). */
  license: string;
  /** What the source's model card says, when known. */
  sourceLicense: string | null;
  /** The two differ. */
  licenseDiffers: boolean;
  /** What the stated licence broadly allows, read from its identifier alone: a reading aid, never a finding. */
  licenseTerms: "open" | "conditions" | "noncommercial" | "unknown";
  /** The source is gated: its terms must be accepted there. */
  gated: boolean;
  /** Why the source couldn't be confirmed, when it couldn't. */
  upstreamReason: string | null;
  size: number;
  seeders: number;
  /** Where it was published originally; downloads fall back to it when nobody is sharing. */
  upstream: string | null;
  trust: TrustLevel;
  verified: boolean;
  upstreamCheck: UpstreamCheckState;
  /** Distinct addresses that vouched on-chain. Shown for information only: addresses are free, so this never decides trust. */
  attesters: number;
  /** People with a proven address who haven't passed a sharing check yet. */
  claimedSeeders: number;
  publishersDisagree: boolean;
  /** "looks like X" warning, or null. */
  lookalike: string | null;
  installed: boolean;
  indexer: string;
  /** How its size compares with this Mac's memory (same rule as Get a model). */
  fit: MemoryFit;
  /** Block of the manifest the name comes from, when the indexer says. */
  publishedBlock: number | null;
  /** When it was published (unix seconds): estimated from the block on Base, else the signed manifest's date if known. */
  publishedAt: number | null;
  /** Address of the manifest the name comes from (null when the indexer doesn't list manifests). */
  publisher: string | null;
  /** That publisher's label when you trust them ("" when trusted without a label), else null. */
  publisherLabel: string | null;
  /** Number of signed manifests (publishers) for these files. */
  manifestCount: number;
  /** The transaction that first published the listing shown, when the indexer reports it. */
  proof?: ProofView | null;
  /** This app's wallet vouched for it and the indexers don't list that yet (it already counts here). */
  vouchPending?: boolean;
}

export type MemoryFit = "fits" | "tight" | "too-big" | "unknown";

export interface IndexerConsistency {
  /** False when two indexers report different contents at the same block. */
  agree: boolean;
  block: number;
  indexers: Array<{ url: string; syncedBlock: number; fingerprint: string | null }>;
}

export interface CatalogResult {
  items: CatalogItem[];
  /** Indexers that could not be reached, so the UI can say so plainly. */
  unreachable: string[];
  /** Null with fewer than two indexers that report fingerprints. */
  consistency: IndexerConsistency | null;
  /** This Mac's memory in bytes, for the size hints. */
  memory: number;
}

export interface ManifestView {
  manifestHash: string;
  publisher: string;
  /** Label of a trusted publisher ("" when trusted without a label), null if not trusted. */
  publisherTrusted: string | null;
  name: string;
  license: string;
  revoked: boolean;
  revokeReason: string | null;
  attesters: number;
  trustedAttesters: string[];
  upstream: string | null;
  /** Chain position, when the indexer lists it. */
  blockNumber: number | null;
  /** The date the publisher signed (unix seconds; their claim, not the chain's). */
  createdAt: number;
  /** The manifest the name, licence and install come from. */
  canonical: boolean;
  /** The transaction that published it, when the indexer reports it. */
  tx?: ChainTxView | null;
  /** The transaction of the revocation that withdrew it, when revoked and reported. */
  revokeTx?: ChainTxView | null;
}

export interface ModelFileView {
  path: string;
  size: number;
  sha256: string;
  mediaType: string;
  /** Plain description: "Weights (GGUF)", "Vision projector", "Tokenizer", … */
  role: string;
  /** BitTorrent v1 infohash, when the file has a torrent. */
  infohash: string | null;
  /** A hybrid torrent's SHA-256 values (BitTorrent v2): its infohash and the top of the file's hash tree. null for older, v1-only torrents. */
  infohashV2: string | null;
  piecesRoot: string | null;
  /** Proven people sharing this file right now (per the indexers). */
  peers: number;
}

export interface UpstreamRefView {
  source: "huggingface" | "modelscope" | "ollama";
  repo: string;
  revision: string;
  /** The repository page at that revision (huggingface.co / modelscope.cn), or the model's ollama.com page. For Ollama, repo is "name:tag". */
  url: string;
}

export interface ReadmeView {
  upstream: UpstreamRefView | null;
  /** README.md at the signed revision, front matter removed. Null when there is none or it couldn't be read. */
  markdown: string | null;
  /** A few fields from the README's front matter, for tags. */
  meta: { tags: string[]; pipeline: string | null; library: string | null; baseModel: string[]; languages: string[]; license: string | null } | null;
  /** Why there's no README, in plain words. */
  error: string | null;
}

export interface ModelDetailView {
  filesId: string;
  name: string;
  license: string;
  verified: boolean;
  reason: "trusted" | "upstream" | null;
  trustedBy: string[];
  revoked: boolean;
  publishersDisagree: boolean;
  lookalike: string | null;
  upstream: { match: boolean | null; source: string; detail: string; ref?: string; officialOrg?: boolean; standing?: SourceStanding; checkedAt?: number; matchedAt?: number; gone?: boolean; gated?: boolean; sourceLicense?: string; reason?: string } | null;
  /** The publisher's licence statement differs from the source's model card. */
  licenseDiffers: boolean;
  licenseTerms: "open" | "conditions" | "noncommercial" | "unknown";
  /** The exact licence text the listing pins by hash, and whether an indexer found that text at the named source (null: not told). */
  licenseFile: { sha256: string; size: number; atSource: boolean | null } | null;
  manifests: ManifestView[];
  /** The GGUF's own chat template (read-only), when it could be read. */
  template: { text: string | null; from: string } | null;
  templateError: string | null;
  upstreamTemplate: { text: string | null; label: string } | null;
  /** True when both templates are known and differ. */
  templateDiffers: boolean | null;
  /** Plain explanation shown before installing it, when unverified. */
  explanation: string | null;
  seeders: number;
  claimedSeeders: number;
  format: "gguf" | "ollama" | "safetensors";
  size: number;
  fit: MemoryFit;
  memory: number;
  files: ModelFileView[];
  upstreamRef: UpstreamRefView | null;
  /** Publisher of the canonical manifest, and its trusted label (null if not trusted). */
  publisher: string;
  publisherTrusted: string | null;
  createdAt: number;
  /** Vouches for the manifest shown, and whether this app's wallet can add one. */
  vouch: VouchView;
  /** The transaction that first published the manifest shown (its calldata holds the signed manifest), when the indexer reports it. */
  proof?: ProofView | null;
}

export interface VoucherView {
  address: string;
  /** Label when you trust this address (null when not trusted or trusted without a name). */
  label: string | null;
  trusted: boolean;
  /** This app's own wallet. */
  you: boolean;
  /** Sent from this app and confirmed on Base, not listed by the indexer yet. */
  pending: boolean;
  /** The vouch's transaction, when known. */
  tx?: ChainTxView | null;
}

export interface VouchView {
  /** The manifest a vouch would be for (the one the page shows). */
  manifestHash: string;
  /** True when this app's wallet can vouch now. */
  available: boolean;
  /** Why it can't, in plain words (null when it can). */
  reason: string | null;
  wallet: string | null;
  /** Your own wallet is on your trusted list, so your vouch makes it Verified for you. */
  walletTrusted: boolean;
  mine: "none" | "pending" | "confirmed" | "published";
  /** Addresses that vouched for this manifest: trusted first. At most a few; `others` counts the rest. */
  vouchedBy: VoucherView[];
  others: number;
}

export interface VouchStatus {
  filesId: string;
  manifestHash: string;
  phase: "checking" | "sending" | "confirming" | "done" | "error";
  txHash?: string;
  /** The transaction's Basescan page, when the chain has one. */
  txUrl?: string | null;
  message?: string;
}

/** "Where did this come from?" for a local model. */
export interface SourceView {
  /** Every file is identical to a named source. */
  matched: boolean;
  /** That source's account is a well-known org (a separate mark). */
  officialOrg: boolean;
  verdict: string;
  details: string[];
}

export type DownloadPhase = "queued" | "finding" | "downloading" | "verifying" | "installing" | "done" | "error";

export interface DownloadStatus {
  /** The catalog filesId, "hf:<repo>@<commit>:<file>" for a Hugging Face download, or "get:<listing>:<option>" from Get a model. */
  filesId: string;
  name: string;
  source?: "peers" | "huggingface" | "modelscope" | "ollama" | "url";
  phase: DownloadPhase;
  downloaded: number;
  total: number;
  peers: number;
  message?: string;
  runCommand?: string;
  /** Folder the files were saved into (when not installed into Ollama). */
  savedTo?: string;
  /** After a download into Ollama: the local model id to share. */
  shareId?: string;
  /** Why the download can't be shared as is. */
  shareNote?: string;
  /** Something to know before running it (e.g. Ollama too old). */
  warning?: string;
  /** Information, not a problem (e.g. which Ollama version it needs, when Ollama isn't running to check). */
  note?: string;
  /** The download stopped because the model is unverified and wasn't confirmed. */
  needsConfirm?: boolean;
  /** Where it's going ("Ollama", "Hugging Face cache", a folder). */
  destination?: string;
  /** Epoch ms. */
  startedAt?: number;
  finishedAt?: number;
  updatedAt?: number;
  /** Smoothed download speed in bytes per second while downloading. */
  speed?: number;
  /** Estimated seconds left, when the speed and total are known. */
  etaSeconds?: number | null;
  /** True while the download is running and can be paused or cancelled. */
  cancellable?: boolean;
  /** Stopped with Pause: what was downloaded is kept, and Resume carries on from it. */
  paused?: boolean;
  /** Stopped partway and the app will resume it by itself at this time (ms). */
  resumeAt?: number;
  /** The last word about a download that was cancelled: it is gone from the list, and so is what it had downloaded. */
  removed?: boolean;
  /** A download that stopped before the end and can carry on from the data already on disk (after a restart too). */
  resumable?: boolean;
  /** Whether these files are in the catalog, and whether anyone is sharing them now. Absent until asked. */
  catalog?: DownloadCatalogStatus;
}

/**
 * What the indexers say about a download's files:
 *   "listed"    a listing has these files (`seeders` people are sharing them now);
 *   "unlisted"  no listing has them;
 *   "unknown"   couldn't tell: no indexer answered.
 */
export interface DownloadCatalogStatus {
  state: "listed" | "unlisted" | "unknown";
  seeders?: number;
  /** People who say they are sharing it but haven't been checked yet. */
  claimedSeeders?: number;
  /** The listing, when listed. */
  filesId?: string;
  name?: string;
  /** Epoch ms. */
  checkedAt: number;
}

/**
 * What is known about a newer version:
 *   "off"          the daily look is switched off
 *   "unknown"      not looked yet, or the look failed
 *   "current"      this is the latest
 *   "available"    `latest` is newer; `url` is its release page
 *   "downloading"  the Mac app is fetching it
 *   "ready"        the Mac app has it and installs it on restart
 */
export interface UpdateStatus {
  current: string;
  latest: string | null;
  url: string | null;
  state: "off" | "unknown" | "current" | "available" | "downloading" | "ready";
  /** Epoch ms of the last look that got an answer. */
  checkedAt: number | null;
}

/** Live network totals for the Activity screen and the sidebar meter. */
export interface TransferStats {
  /** Bytes per second, all running downloads. */
  downloadRate: number;
  /** Bytes per second sent to other testers. */
  uploadRate: number;
  uploadedTotal: number;
  peers: number;
  active: number;
  /** The configured limits in bytes per second (0 = none). */
  downloadLimit: number;
  uploadLimit: number;
  /**
   * Download and upload speed, one sample a second, oldest first, for the last
   * TRANSFER_HISTORY_SECONDS. Kept by the engine, not by the screen, so the graph is still there
   * after leaving the Activity screen or reloading the page.
   */
  history: TransferSample[];
  /** The highest speeds seen since the last time nothing was downloading or uploading for a whole graph. */
  peakDownload: number;
  peakUpload: number;
}

export const TRANSFER_HISTORY_SECONDS = 90;

export interface TransferSample {
  down: number;
  up: number;
}

export interface HfModelView {
  id: string; // path of the (first) weights file in the repo
  label: string;
  quant: string | null;
  size: number;
  fileCount: number;
  split: boolean;
  installName: string;
  installed: boolean;
}

export interface HfListingView {
  repo: string;
  commit: string;
  models: HfModelView[];
  incomplete: string[];
}

export interface HfDownloadRequest {
  repo: string;
  commit: string;
  modelId: string;
  /** "ollama" (default) installs into Ollama; "folder" asks for a folder and saves the files there. */
  target: "ollama" | "folder";
}

// ── Get a model ─────────────────────────────────────────────────────────────

export type GetSource = "huggingface" | "ollama" | "modelscope" | "url";
/** Where a download goes: the Catalog download folder (default), the Hugging Face cache, Ollama, or another folder (picked in the main process). */
export type GetTarget = "halo" | "hf-cache" | "ollama" | "folder";

export interface HfSearchRequest {
  query: string;
  format: "gguf" | "safetensors" | "any";
  /** Only a lab's own repositories, or only quantizations of somebody else's model. Default: everything. */
  origin?: OriginFilter;
  /** The order. "auto" (the default): trending before you type, most downloaded once you search. */
  sort?: HfSort;
  /** Only this model family (an id from POPULAR_FAMILIES in brands.ts), or "other" for every family not among them. */
  family?: string;
}

export type HfSort = "auto" | "trending" | "downloads" | "likes" | "newest" | "updated";

export interface HfSearchItem {
  id: string;
  author: string;
  /** The account is a lab's own (not a converter's). */
  official: boolean;
  /** Original, variant or unofficial, from the account and the base model the repository declares. */
  standing: SourceStanding;
  /** The well-known org this author's name imitates, if any. */
  lookalikeOf?: string;
  downloads: number;
  likes: number;
  lastModified: string | null;
  gated: boolean;
  formats: Array<"gguf" | "safetensors">;
  /** Number of model parameters, when known. */
  params: number | null;
  /** Rough download size: Q4_K_M for GGUF repos ("q4"), the stored weights for safetensors ("weights"). */
  sizeBytes: number | null;
  sizeBasis: "q4" | "weights" | null;
  /** How that size compares with this Mac's memory. */
  fit: MemoryFit;
}

/**
 * What the catalog already has from a repository: listings holding one of its weight files (matched
 * by fingerprint), or naming it as their source. Withdrawn listings and failed source checks are left out.
 */
export interface RepoOnHalo {
  listings: number;
  /** Names of up to three of them. */
  names: string[];
  /** Which of the repository's sizes those are ("Q4_K_M"), when matched by fingerprint. Up to four. */
  sizes: string[];
  /** How many GGUF sizes the repository offers, and how many of them are listed (by fingerprint). Absent when it has none or they couldn't be read. */
  total?: number;
  listed?: number;
}

export interface HfSearchView {
  /** Set when the input was a link: open it directly. */
  ref: string | null;
  /** Set when the input looks like a repo id ("org/name"): offered as "Open org/name", next to the search results. */
  suggest: string | null;
  /** True when no search words were given and these are popular models. */
  popular: boolean;
  results: HfSearchItem[];
  /** With an origin or family filter: how many search results were looked through to find these. */
  lookedAt?: number;
}

export interface SourceLookupRequest {
  source: GetSource;
  input: string;
  /** Direct link: the expected SHA-256, if known. */
  sha256?: string;
}

export interface GetFileView {
  path: string;
  size: number | null;
  role: string;
}

export interface GetOptionView {
  id: string;
  kind: "gguf" | "snapshot" | "ollama" | "file";
  label: string;
  size: number | null;
  files: GetFileView[];
  targets: GetTarget[];
  installName?: string;
  quant?: string | null;
  /** GGUF: quant family for grouping ("Q4", "Q8", "Full precision"). */
  group?: string;
  recommended?: boolean;
  fit?: "fits" | "tight" | "too-big" | "unknown";
  hint?: string;
  incomplete?: string;
  /** Why this variant can't be downloaded (e.g. split parts missing from the repo). Shown greyed out, never picked. */
  unavailable?: string;
  installed?: boolean;
}

export interface SourceListingView {
  key: string;
  source: GetSource;
  repo: string;
  /** Pinned commit / digest, for display. */
  pinned: string;
  options: GetOptionView[];
  refused: Array<{ path: string; size: number | null; reason: string }>;
  incomplete: string[];
  /** This Mac's memory, for the variant hints. */
  memory: number;
}

export interface SourceDownloadRequest {
  key: string;
  optionId: string;
  target: GetTarget;
}

/** One line of a confirmation: what it is, and its value. */
export interface ConfirmFact {
  label: string;
  value: string;
  /** Hashes and addresses: set in the monospace face and allowed to wrap anywhere. */
  mono?: boolean;
  /** Said on hover. */
  hint?: string;
}

/**
 * What a person is asked to allow (a transaction, showing the wallet's backup), laid out for a
 * human: the essentials up front, hashes and addresses folded under Details.
 */
export interface ConfirmView {
  title: string;
  /** The thing it is about (a model name), shown large. */
  subject?: string;
  facts: ConfirmFact[];
  /** One calm sentence about consequences. */
  note?: string;
  /** Folded away: what exactly is signed and where it goes. */
  details: ConfirmFact[];
  button: string;
  tone: "normal" | "danger";
}

export interface SeedingRow {
  name: string;
  filesId: string | null;
  blobs: number;
  uploaded: number;
  peers: number;
  state: ShareState;
  /** Of the connected peers: how many already have the whole file, and how many are downloading it. */
  seeds?: number;
  downloaders?: number;
  /** Peers heard of on the BitTorrent network for these files since the app started, connected or not (built-in engine). */
  known?: number;
  /** Bytes per second going to the connected peers for these files now. */
  uploadSpeed?: number;
}

/**
 * Someone this app is connected to for a model it shares: any BitTorrent client, not only Halo
 * Catalog. The address is shortened before it leaves the main process.
 */
export interface PeerRow {
  /** Stable for the list: never an address. */
  id: string;
  model: string;
  /** "203.0.113.x": enough to tell peers apart, not enough to find one. */
  address: string;
  /** "Transmission 4.1.4", or "" when the client doesn't say. */
  client: string;
  /** Runs this project's app or command line. */
  halo: boolean;
  /** How much of the file it has, 0 to 1, or null. */
  progress: number | null;
  /** Bytes sent to it this session. */
  uploaded: number;
  /** Bytes per second now (0 when no longer connected). */
  uploadSpeed: number;
  connected: boolean;
  /** When it was last seen connected (ms). */
  lastSeen: number;
}

/** This wallet's results among the spot checks the indexer lists (its most recent ones). */
export interface SpotCheckTotals {
  passed: number;
  missed: number;
}

export interface ChallengeRow {
  ok: boolean;
  at: number | null;
  ms: number;
  infohash: string;
  error?: string;
}

/** Can other testers open a connection to this Mac? */
export interface Reachability {
  /** checking: test running · reachable: others can connect · blocked: router refuses incoming · unknown: no indexer answered */
  state: "checking" | "reachable" | "blocked" | "unknown";
  /** The port other testers dial. */
  port: number | null;
  /** Public IP as the indexer sees it. */
  publicIp: string | null;
  /** This Mac's address on the local network (what a router's port-forwarding page asks for). */
  lanIp: string | null;
  /** True when the router accepted the automatic (UPnP / NAT-PMP) port-forwarding request. */
  routerOpened: boolean;
  /** Steps to forward the port by hand, shown when blocked. */
  help: string | null;
  checkedAt: number | null;
}

export interface Activity {
  /** All sharing is paused (see Settings.sharingPaused). */
  sharingPaused: boolean;
  seeding: SeedingRow[];
  /** Why sharing from here isn't counted as a seeder in the catalog (files are still served), or null. */
  notCounted?: string | null;
  /** Connected peers first, then the ones seen earlier this session that were sent something. */
  peers?: PeerRow[];
  uploadedTotal: number;
  peersTotal: number;
  endpoint: string | null;
  reach: Reachability;
  /** null when no indexer is set. */
  spotChecks: SpotCheckTotals | null;
  challenges: ChallengeRow[];
  indexerErrors: string[];
}

export interface ShareRequest {
  /** LocalModel.id */
  name: string;
  on: boolean;
  /** Licence for a first-time publish. Ignored when the model is already in the catalog. */
  license?: string;
}

export interface BackupInfo {
  address: string;
  privateKey: string;
  mnemonic: string | null;
}

/** The bridge exposed on window.haloModels by the preload script. */
export interface HaloModelsApi {
  version(): Promise<string>;
  ollamaStatus(): Promise<OllamaStatus>;
  openOllamaDownload(): Promise<void>;
  wallet(): Promise<WalletInfo>;
  balance(): Promise<BalanceInfo>;
  showBackup(): Promise<BackupInfo | null>;
  /** Use a wallet the person already has (a private key or a recovery phrase) in place of this app's. Asks first. */
  replaceWallet(secret: string): Promise<WalletInfo>;
  listModels(): Promise<LocalModel[]>;
  /** Pause or resume all sharing. Models stay switched on; while paused nothing is uploaded. Remembered across restarts. */
  setSharingPaused(paused: boolean): Promise<LocalModel[]>;
  /** The size of the library and the room left on the disks it is on. */
  storage(): Promise<StorageView>;
  /** Room left on the disk a download to `target` would land on; null for a folder not picked yet. */
  freeSpace(target: GetTarget): Promise<FreeSpace | null>;
  /**
   * Delete a local model: stop sharing it and remove its files from this machine (to the Trash on
   * a Mac, for good on a server). Asks the person first, in the main process. Returns the models left.
   */
  removeModel(id: string): Promise<LocalModel[]>;
  setShare(req: ShareRequest): Promise<LocalModel[]>;
  catalog(query: string): Promise<CatalogResult>;
  /**
   * Download from peers (or the upstream) to `target`: the Catalog folder, the Hugging Face
   * cache (safetensors from Hugging Face), Ollama, or another folder (the main process asks which).
   * An unverified model needs allowUnverified (after the user confirmed).
   */
  download(filesId: string, target: GetTarget, allowUnverified?: boolean): Promise<void>;
  /** Everything known about a catalog model: publishers, trust, upstream check, chat template. */
  modelDetail(filesId: string): Promise<ModelDetailView>;
  /** The model card: README.md of the signed upstream release (Hugging Face or ModelScope), fetched by the main process. */
  modelReadme(filesId: string): Promise<ReadmeView>;
  /** Open a Hugging Face or ModelScope page in the browser (other addresses are refused). */
  openHubLink(url: string): Promise<void>;
  /** Open a Basescan transaction or address page in the browser (anything else is refused). */
  openExplorer(url: string): Promise<void>;
  /** The chain the indexers (or the RPC) are on, to build Basescan links; null when unknown. */
  chainId(): Promise<number | null>;
  /** Check where a local model's files come from. */
  findSource(modelId: string): Promise<SourceView>;
  /**
   * Verify local models against the Catalog and the sources they could come from: one model,
   * or every model (null). Returns at once; progress and results arrive with the models list.
   */
  verifyModels(modelId: string | null): Promise<LocalModel[]>;
  hfList(input: string): Promise<HfListingView>;
  hfDownload(req: HfDownloadRequest): Promise<void>;
  detectFolders(): Promise<DetectedFolder[]>;
  /** Opens a folder picker in the main process; returns the updated settings (unchanged if cancelled). */
  addFolder(path?: string): Promise<Settings>;
  removeFolder(path: string): Promise<Settings>;
  /** Pick a new download folder (native picker in the main process); returns the updated settings (unchanged if cancelled). */
  chooseDownloadDir(): Promise<Settings>;
  /** Open the download folder in Finder (created if it doesn't exist yet). */
  showDownloadDir(): Promise<void>;
  /** True when the download folder syncs to iCloud (Desktop & Documents Folders). */
  downloadDirSyncsToICloud(): Promise<boolean>;
  downloads(): Promise<DownloadStatus[]>;
  activity(): Promise<Activity>;
  getSettings(): Promise<Settings>;
  saveSettings(settings: Settings): Promise<Settings>;
  copy(text: string): Promise<void>;
  onModelsChanged(cb: (models: LocalModel[]) => void): () => void;
  onDownload(cb: (status: DownloadStatus) => void): () => void;
  /** A halo-catalog://model/<filesId> link was opened: show that model. */
  onOpenModel(cb: (filesId: string) => void): () => void;
  /** A model link that arrived before the page was ready (or null). */
  takeOpenModel(): Promise<string | null>;
  /** Network totals (cheap; poll about once a second). */
  transferStats(): Promise<TransferStats>;
  /** Stop a running download (Get a model downloads). */
  /** Stop a running download and keep what it has, to carry on later with resumeDownload. */
  pauseDownload(id: string): Promise<void>;
  /** Stop a download (running, paused or unfinished), delete what it downloaded so far, and drop it from the list. */
  cancelDownload(id: string): Promise<DownloadStatus[]>;
  /** Remove finished and failed downloads from the list. */
  clearDownloads(): Promise<DownloadStatus[]>;
  /** Whether a newer version is known, and how far along it is. */
  /** The main process asks the window to show a section (from the menu bar panel). */
  onOpenTab(cb: (tab: string) => void): () => void;
  /** From the menu bar panel: open the main window (on Activity, for "activity") or quit the app. */
  trayAction(action: "open" | "activity" | "quit"): Promise<void>;
  updateStatus(): Promise<UpdateStatus>;
  /** Look for a newer version now. */
  checkUpdate(): Promise<UpdateStatus>;
  /** Mac app, when a newer version is known: fetch it now (it then offers to restart). */
  downloadUpdate(): Promise<void>;
  /** Mac app, when an update is ready: restart into it. */
  installUpdate(): Promise<void>;
  /** Open the new version's release page. */
  openRelease(): Promise<void>;
  onUpdate(cb: (s: UpdateStatus) => void): () => void;
  /** Carry on an unfinished download from what is already on disk. Returns the list as it is now. */
  resumeDownload(id: string): Promise<DownloadStatus[]>;
  /** Forget an unfinished download and delete its partial data. Returns the list as it is now. */
  removeDownload(id: string): Promise<DownloadStatus[]>;
  /** Re-run the router port opening and the reachability test. */
  checkReach(): Promise<Reachability>;
  /** Search Hugging Face (empty query: popular models). A pasted repo id or link comes back as `ref`. */
  hfSearch(req: HfSearchRequest): Promise<HfSearchView>;
  sourceLookup(req: SourceLookupRequest): Promise<SourceListingView>;
  /** Starts a download (progress through onDownload). "folder" asks for the folder in the main process. */
  sourceDownload(req: SourceDownloadRequest): Promise<void>;
  /** Before downloading from a source: are these files already in the catalog, and is anyone sharing them? */
  sourceCatalogStatus(req: { key: string; optionId: string }): Promise<DownloadCatalogStatus>;
  /** The same answer for every size of a result at once, by option id. Sizes whose files aren't known by fingerprint are left out. */
  sourceCatalogStatuses(req: { key: string }): Promise<Record<string, DownloadCatalogStatus>>;
  /** Which of these Hugging Face repositories already have listings in the catalog, by repository id. */
  hfOnHalo(ids: string[]): Promise<Record<string, RepoOnHalo>>;
  /**
   * Vouch for the manifest shown on a model page: an attestation on Base from this app's wallet
   * (one small transaction). Progress arrives through onVouch; resolves when it's confirmed.
   */
  vouch(filesId: string, manifestHash: string): Promise<{ txHash: string }>;
  onVouch(cb: (status: VouchStatus) => void): () => void;
  /** "Add its source" for a published, unverified local model (progress through the model list). */
  addSource(modelId: string): Promise<LocalModel[]>;
  /** What the model's own source says its licence is (for the publish form). Never a guess. */
  sourceLicense(modelId: string): Promise<SourceLicenseView>;
  /** What Auto Catalog is doing, and the models it added. */
  autoCatalogStatus(): Promise<AutoCatalogStatus>;
  /** Look for the next model now instead of at the next scheduled run. */
  autoCatalogRun(): Promise<AutoCatalogStatus>;
  /** Whether a Hugging Face token is saved (the token itself never comes back to the page). */
  hfTokenSet(): Promise<boolean>;
  setHfToken(token: string | null): Promise<boolean>;
}

export const IPC = {
  version: "hm:version",
  ollamaStatus: "hm:ollama-status",
  openOllamaDownload: "hm:open-ollama-download",
  wallet: "hm:wallet",
  balance: "hm:balance",
  showBackup: "hm:show-backup",
  replaceWallet: "hm:replace-wallet",
  listModels: "hm:list-models",
  setSharingPaused: "hm:set-sharing-paused",
  storage: "hm:storage",
  freeSpace: "hm:free-space",
  removeModel: "hm:remove-model",
  setShare: "hm:set-share",
  catalog: "hm:catalog",
  download: "hm:download",
  modelDetail: "hm:model-detail",
  modelReadme: "hm:model-readme",
  openHubLink: "hm:open-hub-link",
  openExplorer: "hm:open-explorer",
  chainId: "hm:chain-id",
  findSource: "hm:find-source",
  verifyModels: "hm:verify-models",
  hfList: "hm:hf-list",
  hfDownload: "hm:hf-download",
  detectFolders: "hm:detect-folders",
  addFolder: "hm:add-folder",
  removeFolder: "hm:remove-folder",
  chooseDownloadDir: "hm:choose-download-dir",
  showDownloadDir: "hm:show-download-dir",
  downloadDirICloud: "hm:download-dir-icloud",
  downloads: "hm:downloads",
  activity: "hm:activity",
  checkReach: "hm:check-reach",
  getSettings: "hm:get-settings",
  saveSettings: "hm:save-settings",
  copy: "hm:copy",
  hfSearch: "hm:hf-search",
  sourceLookup: "hm:source-lookup",
  sourceDownload: "hm:source-download",
  sourceCatalogStatus: "hm:source-catalog-status",
  sourceCatalogStatuses: "hm:source-catalog-statuses",
  hfOnHalo: "hm:hf-on-halo",
  hfTokenSet: "hm:hf-token-set",
  setHfToken: "hm:set-hf-token",
  modelsChanged: "hm:models-changed",
  downloadEvent: "hm:download-event",
  openModel: "hm:open-model",
  openTab: "hm:open-tab",
  takeOpenModel: "hm:take-open-model",
  transferStats: "hm:transfer-stats",
  cancelDownload: "hm:cancel-download",
  pauseDownload: "hm:pause-download",
  clearDownloads: "hm:clear-downloads",
  updateStatus: "hm:update-status",
  trayAction: "hm:tray-action",
  checkUpdate: "hm:check-update",
  downloadUpdate: "hm:download-update",
  installUpdate: "hm:install-update",
  openRelease: "hm:open-release",
  updateEvent: "hm:update-event",
  resumeDownload: "hm:resume-download",
  removeDownload: "hm:remove-download",
  vouch: "hm:vouch",
  vouchEvent: "hm:vouch-event",
  addSource: "hm:add-source",
  sourceLicense: "hm:source-license",
  autoCatalogStatus: "hm:auto-catalog-status",
  autoCatalogRun: "hm:auto-catalog-run",
} as const;

export const OLLAMA_DOWNLOAD_URL = "https://ollama.com/download";
