/**
 * The ONLY file in the desktop app that imports the halo-models package. Everything
 * protocol-shaped (manifests, registry, torrents, seed claims, indexer client, pulling)
 * lives in ../../../src and is called from here; the rest of the app talks to `Core`.
 *
 * The package source is bundled into dist/main by esbuild (scripts/build.cjs), and its
 * npm dependencies are mirrored in desktop/package.json so electron-builder ships them.
 */
import { constants, existsSync } from "node:fs";
import { writeFileAtomic } from "../../../src/atomic.js";
import { access, mkdir, readdir, readFile, realpath, rename, rm, rmdir, stat, statfs, writeFile } from "node:fs/promises";
import { homedir, networkInterfaces, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Contract, formatEther, toUtf8Bytes, getAddress, JsonRpcProvider, NonceManager, ZeroAddress, type Signer, type Wallet, type HDNodeWallet } from "ethers";
import type { CatalogEntry, ModelDetail } from "../../../src/api.js";
import { IndexerClient, type IndexerApi } from "../../../src/client.js";
import { publishModel } from "../../../src/commands/publish.js";
import { pullModel } from "../../../src/commands/pull.js";
import {
  buildSeedClaims,
  checkTorrent,
  ggufFilesIdOfOllamaModel,
  SEED_CLAIM_INTERVAL_MS,
  seedableFiles,
  seedableOllamaModel,
  seedableRepo,
  torrentForFile,
  type SeedableModel,
} from "../../../src/commands/seed.js";
import { createEngine, type DownloadOptions, type PeerInfo, type TorrentEngine } from "../../../src/engine/index.js";
import { httpDownloadLimiter } from "../../../src/throttle.js";
import { detectModelFolders, HashCache, hashesKnown, hashModelFiles, scanGgufFolder, type LocalGgufModel } from "../../../src/folders.js";
import { downloadHfModel, HF_ORIGIN, hfAuthHeaders, hfResolveUrl, listHfGguf, parseHfRef, type HfListing } from "../../../src/hf.js";
import { fetchFollow, isRetryable } from "../../../src/download.js";
import { MODELSCOPE_ORIGIN, modelScopeLicense, modelScopeResolveUrl } from "../../../src/sources/modelscope.js";
import { executeRemoval, isInside, planBytes, planFileRemoval, planOllamaRemoval, seedingLinksOf, type RemovalPlan } from "./remove.js";
import { hfHubCache } from "../../../src/hfcache.js";
import { repoFolderName, stagingDir, type InstallTarget } from "../../../src/install.js";
import {
  buildOllamaManifest,
  computeFilesId,
  hasUnsafeText,
  ollamaUpstreamName,
  toGgufUpstream,
  toRepoUpstream,
  upstreamLabel,
  upstreamOf,
  verifyManifest,
  type GgufFileInput,
  type GgufUpstream,
  type ManifestFile,
  type ModelManifestBody,
  type RepoUpstream,
  type SignedManifest,
  type UpstreamInfo,
} from "../../../src/manifest.js";
import { confirmHfFiles, hfRepoFingerprints, confirmOllamaLibrary, confirmUpstream, ProvenanceStore, suggestHfRepo, type AnyUpstream } from "../../../src/provenance.js";
import { estimateRegistryFee, publishArgs, sendRegistryCall, type FeePlan } from "../../../src/registry.js";
import { NoGasError, SponsorDirectory, WALLET_CAN_PAY, type SponsoredMethod, type SponsorInfo } from "../../../src/sponsor.js";
import { lookalikeOrg, lookalikeWarning } from "../../../src/lookalike.js";
import { identifyOnHf, namesDiffer, searchWords } from "../../../src/identify.js";
import { readGgufInfo } from "../../../src/gguf.js";
import { witnessUpstream } from "../../../src/indexer/witness.js";
import { familyGroup, modelBrand, OTHER_FAMILY, POPULAR_FAMILIES } from "../shared/brands.js";
import { baseModelOf, matchesOrigin, sourceStanding, standingLabel, type SourceStanding } from "../../../src/standing.js";
import { AutoPublishSigner, autoScope } from "./autoPublish.js";
import { AutoCatalog, type AutoHost, type AutoTimings } from "./autocatalog.js";
import { cardLicenseOf, licenseFromText, licenseTerms, MATCH_NOTE, sameLicense } from "../../../src/license.js";
import { templateFromFile, templateFromPeers, templateFromUrl, upstreamGgufUrl } from "../../../src/template.js";
import {
  assess,
  checkOllamaLibrary,
  checkUpstreamMatch,
  isOfficialSource,
  nameAgreesWithUpstream,
  sourceRef,
  findSource as findSourceByHash,
  trustedVouchers,
  trustLabel,
  trustMap,
  unverifiedExplanation,
  upstreamManifest,
  verifiedSet,
  type TrustMap,
  type UpstreamCheck,
} from "../../../src/trust.js";
import { hashRepoFiles, repoHashesKnown, scanRepoFolder, SOURCE_NOTE, type LocalRepoModel } from "../../../src/repos.js";
import { driveLinkDir } from "../../../src/links.js";
import { adviseGguf, downloadOption, hfRefFromPaste, lookupSource, screenGgufOptions, quantGroup, searchHf, type GetOption, type InstallTargetKind, type SourceListing } from "../../../src/sources/index.js";
import {
  blobPath,
  DEFAULT_HOST,
  digestHex,
  listLocalModels,
  MEDIA_MODEL,
  MEDIA_PROJECTOR,
  modelsRoot,
  ollamaVersionWarning,
  parseModelName,
  readOllamaManifest,
  requiredOllamaVersion,
  GGUF_TEMPLATE_MIN_OLLAMA,
  SPLIT_GGUF_MIN_OLLAMA,
} from "../../../src/ollama.js";
import { formatOf, readTorrent } from "../../../src/torrent.js";
import { sourceLicenseFile } from "../../../src/sources/licensetext.js";
import { isPrivateAddress, localIPv4, openRouterPort, routerHelp, type PortMapping } from "../../../src/reach.js";
import type {
  Activity,
  BalanceInfo,
  CatalogItem,
  ChainTxView,
  ProofView,
  CatalogResult,
  IndexerConsistency,
  MemoryFit,
  ModelDetailView,
  ModelFileView,
  ReadmeView,
  UpstreamRefView,
  SourceLicenseView,
  SourceView,
  VerifyView,
  UpstreamCheckState,
  DetectedFolder,
  DownloadStatus,
  GetOptionView,
  GetSource,
  GetTarget,
  FreeSpace,
  HfDownloadRequest,
  HfSearchRequest,
  HfSearchItem,
  HfSearchView,
  RepoOnHalo,
  HfListingView,
  LocalModel,
  ModelRemovalView,
  StorageDisk,
  StorageView,
  PeerRow,
  OllamaStatus,
  Reachability,
  Settings,
  ShareState,
  SourceDownloadRequest,
  SourceListingView,
  SourceLookupRequest,
  TransferStats,
  DownloadCatalogStatus,
  TransferSample,
  VouchStatus,
  VouchView,
} from "../shared/api.js";
import { chainName, TRANSFER_HISTORY_SECONDS, type ConfirmFact } from "../shared/api.js";
import { modelFoldersOf } from "./settings.js";

type AppWallet = Wallet | HDNodeWallet;

/** Where a catalog download goes. "halo" is a per-model folder inside the download folder. */
export type CatalogTarget = { kind: "halo" } | { kind: "ollama" } | { kind: "hf-cache" } | { kind: "folder"; dir: string };

/** How messages name the machine this runs on: "this Mac" or "this PC" in the app, "this server" in a container. */
let THIS_DEVICE = process.platform === "win32" ? "this PC" : "this Mac";
export function setDeviceName(name: string): void {
  THIS_DEVICE = name;
}

export interface CoreOptions {
  dataDir: string;
  settings: () => Settings;
  signer: () => Promise<AppWallet>;
  onModelsChanged: () => void;
  onDownload: (status: DownloadStatus) => void;
  /** Progress of a vouch (an on-chain attestation from this app's wallet). */
  onVouch?: (status: VouchStatus) => void;
  /** Hugging Face token for gated models (sent to huggingface.co only). */
  hfToken?: () => string | undefined;
  /** Add a folder to the scanned model folders (after saving a model there). */
  addModelFolder?: (path: string) => Promise<void>;
  /**
   * Asked before every transaction this app's wallet sends (a first publish, adding a source, a
   * vouch), with what will be signed and about what it costs. The app answers with a native
   * dialog in the main process, so the page alone can never spend. Resolve false to stop:
   * nothing is sent. Without one (tests driving the core directly) nothing is asked.
   */
  confirmSpend?: (req: SpendRequest) => Promise<boolean>;
  /** Remember a model as switched on or off for sharing (Settings.shared), for Auto Catalog. */
  setShared?: (id: string, on: boolean) => Promise<void>;
  /** A system notification (the Mac and Windows apps); a server has none and shows it on screen only. */
  notify?: (title: string, body: string) => void;
  /** Auto Catalog's waits (tests shorten them). */
  autoTimings?: AutoTimings;
  /** Waits before the app resumes a stopped download by itself (tests shorten them). */
  resumeTimings?: { firstMs?: number; afterStartMs?: number };
  /** How often a listing this app just published is looked for on the indexers (tests shorten it). Default 10 s. */
  listingPollMs?: number;
  /** First wait before a failed share is tried again (it doubles, up to five minutes; tests shorten it). Default 30 s. */
  shareRetryMs?: number;
  log?: (msg: string) => void;
}

/** "5.9 GB": the same sizes the interface shows (formatBytes in the renderer). */
/** Everyone sharing a listing who passed a check lately: this network's seeders and other BitTorrent clients the indexer found. */
function sharing(e: CatalogEntry): number {
  return e.seeders + (e.publicSeeders ?? 0);
}

function sizeText(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / 1024 ** i;
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

/** What a confirmation dialog shows before the wallet signs a transaction. */
export interface SpendRequest {
  kind: "publish" | "source" | "vouch";
  /** One line: what is about to happen. */
  title: string;
  /** The model it is about. */
  subject: string;
  /** What a person needs to decide (size, licence, source). */
  facts: ConfirmFact[];
  /** What exactly is signed (ids, hashes), folded away on screen. */
  details: ConfirmFact[];
  /** One sentence on what it means (public, permanent). */
  note: string;
  /** About what it costs in wei (a floor; Base adds a small data fee). Null when unknown. */
  feeWei: bigint | null;
  /** The wallet that signs (and pays, unless a sponsor does). */
  from: string;
  /** Set when a gas sponsor pays the fee: its host. */
  sponsoredBy?: string;
  /** The registry contract it goes to, and the chain. */
  registry: string;
  chainId: number | null;
}

/** The person said no in the confirmation dialog. Nothing was sent. */
export class SpendDeclined extends Error {
  constructor() {
    super("You cancelled it. Nothing was sent.");
  }
}

/** Nobody answered the confirmation (no page open, or not in time). Nothing was sent. */
export class SpendUnanswered extends Error {
  constructor(why: string) {
    super(`${why} Nothing was sent.`);
  }
}

/** A plain GGUF model installed into Ollama by this app (from peers or Hugging Face): how to share it as files again. */
interface GgufRecord {
  files: Array<{ fileName: string; sha256: string; size: number; mediaType: typeof MEDIA_MODEL | typeof MEDIA_PROJECTOR }>;
  upstream?: GgufUpstream;
}

/** What a local model is shared as. */
type ShareSource =
  | { kind: "ollama"; id: string; name: string; size: number }
  | { kind: "files"; id: string; name: string; installName: string; size: number; upstream?: GgufUpstream; folder?: LocalGgufModel; record?: GgufRecord }
  | { kind: "repo"; id: string; name: string; size: number; upstream?: RepoUpstream; repo: LocalRepoModel };

/**
 * Where a download from the catalog really came from, for its row: people on Halo, the listing's
 * source when nobody sharing could be reached, or both. Empty when every file was already here.
 */
export function cameFromText(fromPeers: number, fromSource: number, source?: string): string {
  const where = source === "huggingface" ? "Hugging Face" : source === "modelscope" ? "ModelScope" : source === "ollama" ? "the Ollama library" : "its source";
  const files = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
  if (fromPeers > 0 && fromSource > 0) return `. ${files(fromPeers)} came from people on Halo and ${files(fromSource)} from ${where}.`;
  if (fromSource > 0) return `. It came from ${where}: nobody sharing it could be reached.`;
  if (fromPeers > 0) return ". It came from people on Halo.";
  return "";
}

/** What an unfinished download's row says until it is resumed. */
const UNFINISHED_MESSAGE = "Not finished. Resume carries on from what is already downloaded.";

const FOUND_MESSAGE = "Unfinished data from an earlier download was found in this folder. Resume looks the model up again and carries on from it.";

/** Enough to start a download again where it stopped: how it was asked for, and the partial files it left. */
interface UnfinishedDownload {
  id: string;
  name: string;
  source?: DownloadStatus["source"];
  total: number;
  destination?: string;
  startedAt: number;
  how:
    | { kind: "peers"; filesId: string; target: CatalogTarget; allowUnverified: boolean }
    | { kind: "source"; lookup: SourceLookupRequest; optionId: string; target: GetTarget; folder?: string; sha256?: string };
  /** Staging files of this download (whole and partial), to count and to delete. */
  parts: string[];
  /** Stopped with Pause: it stays stopped across a restart, until Resume. */
  paused?: boolean;
}

/**
 * A download that stops partway (the network went, the server was busy, the app restarted) is
 * resumed by itself after these waits, doubling up to the last; tries that bring nothing new in a
 * row stop it after RESUME_TRIES, until someone presses Resume.
 */
const RESUME_FIRST_MS = 60_000;
const RESUME_MAX_MS = 30 * 60_000;
const RESUME_TRIES = 8;
/** After a start, before unfinished downloads are resumed (the network may still be coming up). */
const RESUME_AFTER_START_MS = 20_000;

/** A download's "in the catalog? anyone sharing?" answer is asked again after this long. */
const CATALOG_STATUS_MAX_AGE_MS = 60_000;
/** Only the most recent downloads are brought up to date when the Activity screen opens. */
const CATALOG_STATUS_ROWS = 30;

/** Re-send .torrent files to indexers every this many seed-claim rounds (indexers may restart empty). */
const TORRENT_RESEND_ROUNDS = 6;

interface ShareEntry {
  state: ShareState;
  message: string | null;
  filesId: string | null;
  infohashes: string[];
  /** The publish transaction this app sent for it (shown until the indexer lists it). */
  sentTx?: ChainTxView | null;
  /** In "error": this app tries again by itself. */
  retrying?: boolean;
}

/** Inside the download folder: the links an outside engine seeds through. Dot-named, so no model scan reads it. */
const SEED_LINKS_FOLDER = ".halo-seed-links";
/** Shown wherever sharing through Transmission is reported as working. */
const NOT_COUNTED_WITH_TRANSMISSION =
  "You are sharing through Transmission. People can download from you, but indexers can only confirm an address with the built-in engine, so the catalog doesn't count you as a seeder: a model only you share shows 0 seeders there. Switch to Built-in in Settings to be counted.";
const SHARE_RETRY_MS = 30_000;
const PEER_SAMPLE_MS = 5000;
/** A peer that left is still listed this long, when something was sent to it. */
const PEER_LOG_KEEP_MS = 6 * 3600 * 1000;
const PEER_LOG_MAX = 500;
const PEER_ROWS_MAX = 100;

/** "203.0.113.x" or "2001:db8:1:…": tells peers apart on the screen without publishing where one is. */
function shortAddress(address: string): string {
  const host = address.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").replace(/^::ffff:/i, "");
  const v4 = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/.exec(host);
  if (v4) return `${v4[1]}.x`;
  const groups = host.split(":").filter(Boolean);
  return groups.length ? `${groups.slice(0, 3).join(":")}:…` : "unknown";
}
const SHARE_RETRY_MAX_MS = 5 * 60_000;

/** Gas a publish needs, generously: the manifest JSON goes on-chain as calldata. */
const PUBLISH_GAS_ALLOWANCE = 1_500_000n;
/** Gas an attestation (a vouch) needs, generously: two hashes, one event. */
const ATTEST_GAS_ALLOWANCE = 120_000n;

/**
 * A vouch this app's wallet sent: counted at once, shown as pending until an indexer lists it,
 * and kept a while after that, because answers cached from before the indexer had it would
 * otherwise show "not vouched" again for a few seconds.
 */
interface MyVouch {
  filesId: string;
  manifestHash: string;
  txHash: string;
  at: number;
  /** When an indexer first listed it. */
  confirmedAt?: number;
}
/** How long a confirmed vouch is still remembered here (longer than any cache in this file). */
const VOUCH_KEEP_MS = 60 * 60 * 1000;

const INDEXER_UNREACHABLE = "The indexer can't be reached right now, so the listing can't be checked. Try again in a minute.";

/** Shown while a listing this app published isn't on the indexers yet (they read up to Base's safe block). */
export const WAITING_FOR_FINALITY = "Waiting for Base to finalise… other people will see it in a few minutes.";
const STILL_WAITING_FOR_INDEXER = "The indexer hasn't listed it yet. Sharing stays on; it can take a few more minutes.";
/** After this long the wording changes and the indexers are asked less often; sharing never stops for it. */
const LISTING_WAIT_MS = 5 * 60 * 1000;

/** A file of a local model, as the upstream checks need it. */
type ModelFile = { path: string; sha256: string; size: number; mediaType: string };
const OLLAMA_API = process.env.OLLAMA_HOST
  ? process.env.OLLAMA_HOST.startsWith("http")
    ? process.env.OLLAMA_HOST
    : `http://${process.env.OLLAMA_HOST}`
  : "http://127.0.0.1:11434";

/** Below this a file is a config or template, not weights. */
/** The SHA-256 of a model's weight files, largest first (three at most), for display: what to compare with a source's page. */
function weightFingerprints(files: ModelFile[]): { files: Array<{ name: string; sha256: string }>; more: number } | null {
  const isWeight = (f: ModelFile) => f.mediaType === MEDIA_MODEL || f.mediaType === "application/vnd.safetensors" || /\.(gguf|safetensors)$/i.test(f.path);
  const weights = files.filter(isWeight);
  const pick = (weights.length ? weights : files).filter((f) => /^[0-9a-f]{64}$/i.test(f.sha256)).sort((a, b) => b.size - a.size);
  if (!pick.length) return null;
  // An Ollama layer has no file name of its own (it is stored under its hash).
  const name = (f: ModelFile) => (/^blobs\/sha256-/.test(f.path) ? "weights" : f.path.replace(/^.*\//, ""));
  return { files: pick.slice(0, 3).map((f) => ({ name: name(f), sha256: f.sha256.toLowerCase() })), more: Math.max(0, pick.length - 3) };
}

const WEIGHT_MIN_BYTES = 16 * 1024 * 1024;

/** Where a source stands, from its address alone ("huggingface.co/org/repo @ abc1234"): for checks made before the base model was read. */
function standingFromRef(ref: string): SourceStanding {
  const m = /^(huggingface\.co|modelscope\.cn|ollama\.com)\/(\S+)/.exec(ref);
  if (!m) return { kind: "unofficial" };
  return sourceStanding({ source: m[1] === "ollama.com" ? "ollama" : m[1] === "modelscope.cn" ? "modelscope" : "huggingface", repo: m[2]! });
}

/** The quantization in a GGUF file's name ("Q4_K_M"), or null: a projector, or a file that names none. */
function quantLabel(path: string): string | null {
  const name = path.replace(/^.*\//, "");
  if (!/\.gguf$/i.test(name) || /mmproj/i.test(name)) return null;
  const q = /[-_.]((?:I?Q\d[0-9A-Z_]*|BF16|FP?16|FP?32))(?=[-_.])/i.exec(name);
  return q ? q[1]!.toUpperCase() : null;
}

export class Core {
  private engine: TorrentEngine | null = null;
  private engineStarting: Promise<TorrentEngine> | null = null;
  private engineError: string | null = null;
  private portMapping: PortMapping | null = null;
  private reach: Reachability = { state: "unknown", port: null, publicIp: null, lanIp: null, routerOpened: false, help: null, checkedAt: null };
  private reachRun: Promise<Reachability> | null = null;
  private reachTimer: NodeJS.Timeout | null = null;
  private shares = new Map<string, ShareEntry>();
  private filesIdCache = new Map<string, { size: number; filesId: string | null; ggufFilesId: string | null; notShareable: string | null }>();
  private catalogCache: { at: number; key: string; entries: CatalogEntry[]; unreachable: string[]; consistency: IndexerConsistency | null; head: ChainHead | null } | null = null;
  private readmeCache = new Map<string, { at: number; view: ReadmeView }>();
  /** The app's own upstream checks, by manifestHash (commit-pinned results are kept; "couldn't tell" expires). */
  private upstreamChecks = new Map<string, { check: UpstreamCheck | null; at: number }>();
  private upstreamRunning = new Map<string, Promise<UpstreamCheck | null>>();
  private readonly upstreamFile: string;
  private upstreamLoaded: Promise<void>;
  private detailCache = new Map<string, { at: number; detail: ModelDetail }>();
  private templateCache = new Map<string, { text: string | null; at: number }>();
  private downloadsById = new Map<string, DownloadStatus>();
  /** .torrent files of what this app seeds, by infohash (sent to indexers with seed claims). */
  private torrentFiles = new Map<string, Buffer>();
  private announceRound = 0;
  /** Speed tracking per download: last sample and the smoothed rate. */
  private speedById = new Map<string, { at: number; bytes: number; rate: number }>();
  private abortById = new Map<string, AbortController>();
  private uploadSample: { at: number; bytes: number; rate: number } | null = null;
  private announceTimer: NodeJS.Timeout | null = null;
  /** What to ask the indexers about each download (a listing id, or the hash of its largest file), and the last answer. */
  private catalogKeyById = new Map<string, { filesId: string } | { sha256: string }>();
  private catalogById = new Map<string, DownloadCatalogStatus>();
  private catalogAsking = new Set<string>();
  /** One speed sample a second for the Downloads graph, kept here so it outlives the screen. */
  private transferHistory: TransferSample[] = [];
  private transferPeaks = { down: 0, up: 0 };
  private transferTimer: NodeJS.Timeout | null = null;
  private readonly log: (msg: string) => void;
  private readonly hashCache: HashCache;
  private hashCacheLoaded: Promise<unknown>;
  /** Where seeding links go with the built-in engine: this app's own data folder. */
  private readonly ownLinkDir: string;
  /** Each indexer's latest answer to "is the announced address really this wallet's?". */
  private seedProofs = new Map<string, "proven" | "pending" | "failed">();
  private peerLog = new Map<string, PeerInfo & { id: string; uploaded: number; connected: boolean; lastSeen: number }>();
  private peerSeq = 0;
  private peersSampledAt = 0;
  private samplingPeers = false;
  private peerTimer: ReturnType<typeof setInterval> | null = null;
  private shareRetries = new Map<string, { timer: ReturnType<typeof setTimeout>; attempt: number }>();
  private readonly recordsFile: string;
  private records = new Map<string, GgufRecord>();
  private recordsLoaded: Promise<void>;
  private folderScan: { at: number; key: string; models: LocalGgufModel[]; repos: LocalRepoModel[]; missing: string[] } | null = null;
  private hfListings = new Map<string, HfListing>();
  private sourceListings = new Map<string, SourceListing>();
  /** What was typed to find each listing, so an unfinished download can look it up again. */
  private lookupByKey = new Map<string, SourceLookupRequest>();
  /** Downloads that started and haven't finished, kept on disk so they can carry on after a restart. */
  private unfinished = new Map<string, UnfinishedDownload>();
  /** Downloads stopped with Pause: they read "Paused", not "Not finished", and aren't resumed by themselves. */
  private pausedIds = new Set<string>();
  /** Downloads whose last stop was the connection's (not a refusal or wrong data): worth resuming by themselves. */
  private retryableIds = new Set<string>();
  /** Resumes planned by the app itself, by download. */
  private resumePlans = new Map<string, { timer: NodeJS.Timeout | null; tries: number; reached: number }>();
  /** Set by startResuming(): the app resumes unfinished downloads by itself. Off in tests that drive downloads by hand. */
  private resuming = false;
  private unfinishedFile: string;
  private unfinishedLoaded: Promise<void>;
  private unfinishedSaving: Promise<void> = Promise.resolve();
  /** Confirmed upstreams by file SHA-256 (downloads, and sources inferred and checked by hash). */
  private readonly provenance: ProvenanceStore;
  /** Local models whose source was looked for this session (inferred in the background, once). */
  private inferTried = new Set<string>();
  /** "Verify" results per local model (this session), what a running one is doing, and the queue they run in. */
  private verdicts = new Map<string, VerifyView>();
  private verifyingNow = new Map<string, string>();
  private weightsCache: { at: number; key: string; map: Map<string, { filesId: string; name: string }> } | null = null;
  private repoWeightsCache = new Map<string, { at: number; files: Array<{ path: string; sha256: string }> }>();
  private hfSlowUntil = 0;
  private verifyChain: Promise<void> = Promise.resolve();
  /** Which manifest's upstream a catalog entry was checked against (filesId → manifestHash). */
  private upstreamHashByFiles = new Map<string, string>();
  /** "Add its official source" progress per local model. */
  private sourceStates = new Map<string, { state: "publishing" | "done" | "error"; message: string | null; tx?: ChainTxView | null }>();
  /** Chain of the indexers (from /health) or of the RPC used to send; picks the Basescan host for links. */
  private chainId: number | null = null;
  private readonly vouchesFile: string;
  private myVouches = new Map<string, MyVouch>();
  private vouchesLoaded: Promise<void>;
  private vouching = new Set<string>();
  private walletAddress: string | null = null;
  private autoApprovalRevision = 0;
  /**
   * Listings this app's wallet published that the indexers don't list yet, by filesId. They are
   * seeded from at once (the manifest was built and signed here), and remembered across a restart.
   */
  private ownListings = new Map<string, { signed: SignedManifest; at: number }>();
  private readonly ownListingsFile: string;
  private ownListingsLoaded: Promise<void>;
  private listingWatchers = new Map<string, NodeJS.Timeout>();
  private stopped = false;
  /** Auto Catalog: catalogues popular models that aren't in the catalog yet. Started by the app with auto.start(). */
  readonly auto: AutoCatalog;

  constructor(private readonly opts: CoreOptions) {
    this.log = opts.log ?? ((m) => console.log(`[core] ${m}`));
    this.auto = new AutoCatalog(opts.dataDir, this.autoHost(), opts.autoTimings);
    this.transferTimer = setInterval(() => this.sampleTransfer(), 1000);
    this.transferTimer.unref?.();
    this.peerTimer = setInterval(() => void this.samplePeers(), PEER_SAMPLE_MS);
    this.peerTimer.unref?.();
    this.unfinishedFile = join(opts.dataDir, "unfinished-downloads.json");
    this.unfinishedLoaded = this.loadUnfinished();
    this.hashCache = new HashCache(join(opts.dataDir, "gguf-hashes.json"));
    this.hashCacheLoaded = this.hashCache.load();
    this.ownLinkDir = join(opts.dataDir, "seed-links");
    this.recordsFile = join(opts.dataDir, "gguf-installs.json");
    this.upstreamFile = join(opts.dataDir, "upstream-checks.json");
    this.provenance = new ProvenanceStore(join(opts.dataDir, "sources.json"));
    void this.provenance.load();
    this.vouchesFile = join(opts.dataDir, "vouches.json");
    this.vouchesLoaded = readFile(this.vouchesFile, "utf8").then(
      (raw) => {
        for (const v of Object.values(JSON.parse(raw) as Record<string, MyVouch>)) if (v && typeof v.manifestHash === "string") this.myVouches.set(v.manifestHash.toLowerCase(), v);
      },
      () => {},
    );
    this.ownListingsFile = join(opts.dataDir, "own-listings.json");
    this.ownListingsLoaded = readFile(this.ownListingsFile, "utf8").then(
      (raw) => {
        for (const v of Object.values(JSON.parse(raw) as Record<string, { signed: SignedManifest; at: number }>)) {
          try {
            if (v && typeof v.at === "number" && sameAddress(verifyManifest(v.signed), v.signed.body.publisher)) this.ownListings.set(v.signed.body.filesId.toLowerCase(), v);
          } catch {
            // Not a valid signed listing: ignore it.
          }
        }
      },
      () => {},
    );
    this.upstreamLoaded = readFile(this.upstreamFile, "utf8").then(
      (raw) => {
        for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, { check: UpstreamCheck | null; at: number }>)) {
          if (v && typeof v.at === "number") this.upstreamChecks.set(k, v);
        }
      },
      () => {},
    );
    this.recordsLoaded = readFile(this.recordsFile, "utf8").then(
      (raw) => {
        const obj = JSON.parse(raw) as Record<string, GgufRecord>;
        for (const [k, v] of Object.entries(obj)) if (v && Array.isArray(v.files)) this.records.set(k, v);
      },
      () => {},
    );
  }

  private async saveRecords(): Promise<void> {
    await mkdir(this.opts.dataDir, { recursive: true });
    await writeFileAtomic(this.recordsFile, JSON.stringify(Object.fromEntries(this.records), null, 2));
  }

  private async rememberGguf(name: string, record: GgufRecord): Promise<void> {
    await this.recordsLoaded;
    this.records.set(name, record);
    this.filesIdCache.delete(name);
    await this.saveRecords().catch((e: Error) => this.log(`saving install records: ${e.message}`));
  }

  private get root(): string {
    return modelsRoot();
  }

  private indexer(): IndexerClient | null {
    const urls = this.opts.settings().indexers;
    return urls.length ? new IndexerClient(urls, 10_000) : null;
  }

  private trusted(): TrustMap {
    return trustMap(this.opts.settings().trusted ?? []);
  }

  /** The running Ollama's version, or null when it isn't running. */
  private async ollamaVersion(): Promise<string | null> {
    return fetch(`${OLLAMA_API}/api/version`, { signal: AbortSignal.timeout(1500) })
      .then((r) => (r.ok ? (r.json() as Promise<{ version?: string }>) : null))
      .then((j) => (typeof j?.version === "string" ? j.version : null))
      .catch(() => null);
  }

  /**
   * For a download going into Ollama only: a warning when the running Ollama is too old, or (when
   * it isn't running, which is fine) a note saying which version it needs. Never asked otherwise.
   */
  private async ollamaAdvice(required: string | null): Promise<{ warning?: string; note?: string }> {
    if (!required) return {};
    const running = await this.ollamaVersion();
    if (running) {
      const warning = ollamaVersionWarning(running, required);
      return warning ? { warning } : {};
    }
    return { note: `To run it, Ollama needs to be version ${required} or later. Ollama isn't running right now, so its version wasn't checked.` };
  }

  // ── Ollama ──────────────────────────────────────────────────────────────

  async ollamaStatus(): Promise<OllamaStatus> {
    const modelsDir = this.root;
    const modelsDirExists = existsSync(modelsDir);
    const apiReachable = await fetch(`${OLLAMA_API}/api/version`, { signal: AbortSignal.timeout(1500) })
      .then((r) => r.ok)
      .catch(() => false);
    const modelCount = modelsDirExists ? (await listLocalModels(modelsDir)).length : 0;
    return { modelsDir, modelsDirExists, apiReachable, modelCount };
  }

  /** filesId + file-policy check, from Ollama's content-addressed blob names (no re-hash). */
  private async identify(name: string, size: number) {
    const cached = this.filesIdCache.get(name);
    if (cached && cached.size === size) return cached;
    let value: { size: number; filesId: string | null; ggufFilesId: string | null; notShareable: string | null };
    try {
      const body = await buildOllamaManifest(this.root, name, ZeroAddress, { license: "-", trustBlobNames: true });
      const { manifest } = await readOllamaManifest(this.root, parseModelName(name));
      value = { size, filesId: body.filesId, ggufFilesId: ggufFilesIdOfOllamaModel(manifest)?.filesId ?? null, notShareable: null };
    } catch (err) {
      value = { size, filesId: null, ggufFilesId: null, notShareable: friendlyPolicyError((err as Error).message) };
    }
    this.filesIdCache.set(name, value);
    return value;
  }

  // ── Folders with plain GGUF files ───────────────────────────────────────

  /** The download folder or the model folders changed: rescan on the next listing. */
  foldersChanged(): void {
    this.folderScan = null;
  }

  /** The download folder, as set (created when something is first saved there). */
  downloadDir(): string {
    return this.opts.settings().downloadDir;
  }

  async detectFolders(): Promise<DetectedFolder[]> {
    const added = new Set(modelFoldersOf(this.opts.settings()));
    return (await detectModelFolders()).map((f) => ({ ...f, added: added.has(f.path) }));
  }

  /** Scan the configured folders (cached briefly: a walk of a big folder is not free). */
  private async folderModels(maxAgeMs = 20_000): Promise<{ models: LocalGgufModel[]; repos: LocalRepoModel[]; missing: string[] }> {
    // The download folder is always one of them (it may not exist yet: that's just an empty folder).
    const folders = modelFoldersOf(this.opts.settings());
    const key = folders.join("\n");
    if (this.folderScan && this.folderScan.key === key && Date.now() - this.folderScan.at < maxAgeMs) return this.folderScan;
    const scans = await Promise.all(folders.map((f) => scanGgufFolder(f)));
    const repoScans = await Promise.all(folders.map((f) => scanRepoFolder(f)));
    const value = {
      at: Date.now(),
      key,
      models: scans.flatMap((x) => x.models),
      repos: repoScans.flatMap((x) => x.models),
      missing: scans.filter((x) => !x.exists).map((x) => x.folder),
    };
    this.folderScan = value;
    return value;
  }

  /** filesId of a folder model, when every hash is already known (HF cache, or hashed before). */
  private async folderFilesId(m: LocalGgufModel): Promise<string | null> {
    await this.hashCacheLoaded;
    if (!hashesKnown(m, this.hashCache)) return null;
    const inputs = await hashModelFiles(m, this.hashCache);
    return computeFilesId(inputs.map((f) => ({ sha256: f.sha256!, size: f.size })));
  }

  /** filesId of a repository, when every hash is already known (HF cache LFS blobs, or hashed before). */
  private async repoFilesId(m: LocalRepoModel): Promise<string | null> {
    await this.hashCacheLoaded;
    if (!repoHashesKnown(m, this.hashCache)) return null;
    const inputs = await hashRepoFiles(m, this.hashCache);
    return computeFilesId(inputs.map((f) => ({ sha256: f.sha256!, size: f.size })));
  }

  private recordInputs(name: string, record: GgufRecord): GgufFileInput[] {
    return record.files.map((f) => ({ ...f, path: blobPath(this.root, `sha256:${f.sha256}`) }));
  }

  // ── Where files came from ───────────────────────────────────────────────

  /** The app now signs as another wallet: forget what was worked out for the old address. */
  walletChanged(): void {
    this.autoApprovalRevision++;
    this.walletAddress = null;
    this.detailCache.clear();
    this.catalogCache = null;
  }

  private async myAddress(): Promise<string> {
    this.walletAddress ??= getAddress((await this.opts.signer()).address);
    return this.walletAddress;
  }

  /** Remember a confirmed upstream for these files (by SHA-256). Never throws. */
  private async rememberSource(files: Array<{ sha256: string }>, upstream: AnyUpstream | UpstreamInfo | undefined | null): Promise<void> {
    if (!upstream || !files.length) return;
    await this.provenance.record(files, upstream).catch((e: Error) => this.log(`saving sources: ${e.message}`));
  }

  /**
   * A local model's files with their SHA-256. Free for Ollama models, app installs, Hugging Face
   * cache blobs and files hashed before; other files are only hashed when `hash` is set (null otherwise).
   */
  private async modelFiles(src: ShareSource, hash: boolean): Promise<ModelFile[] | null> {
    if (src.kind === "ollama") {
      const { manifest } = await readOllamaManifest(this.root, parseModelName(src.name));
      return [manifest.config, ...manifest.layers].map((l) => ({ path: `blobs/sha256-${digestHex(l.digest)}`, sha256: digestHex(l.digest), size: l.size, mediaType: l.mediaType }));
    }
    await this.hashCacheLoaded;
    if (src.kind === "files") {
      if (!src.record && !hash && !hashesKnown(src.folder!, this.hashCache)) return null;
      return (await this.filesInputs(src)).map((f) => ({ path: f.fileName, sha256: f.sha256!, size: f.size, mediaType: f.mediaType }));
    }
    if (!hash && !repoHashesKnown(src.repo, this.hashCache)) return null;
    return (await this.repoInputs(src)).map((f) => ({ path: f.path, sha256: f.sha256!, size: f.size, mediaType: "" }));
  }

  /**
   * A confirmed upstream for a local model: one remembered for every one of its files (downloads
   * made by this app record theirs), else, with `infer`, one suggested by where it sits and then
   * checked file by file against that release: the Hugging Face cache (org/name@commit), LM Studio
   * or the download folder (<org>/<repo>/…, at the repo's current commit), the Ollama library (by
   * name). Nothing unconfirmed is ever returned or recorded.
   */
  private async resolveSource(src: ShareSource, files: ModelFile[], infer: boolean): Promise<UpstreamInfo | null> {
    if (!files.length) return null;
    const known = await this.provenance.lookup(files);
    if (known && !(src.kind === "repo" && known.source === "ollama")) return known;
    if (src.kind === "files" && src.record?.upstream) {
      // Installed into Ollama by this app, checked against that source at the time.
      await this.rememberSource(files, src.record.upstream);
      return upstreamOf({ upstream: src.record.upstream });
    }
    if (!infer) return null;
    const token = this.opts.hfToken?.();
    let found: AnyUpstream | null = null;
    try {
      if (src.kind === "ollama") found = await confirmOllamaLibrary(src.name, files);
      else if (src.kind === "files" && src.folder) {
        const fm = src.folder;
        if (fm.upstream) {
          const up: AnyUpstream = { hub: "huggingface", repo: fm.upstream.repo, commit: fm.upstream.commit };
          if (await confirmUpstream("files", files, up, { hfToken: token })) found = up;
        } else {
          const repo = suggestHfRepo(fm.folder, fm.dir);
          if (repo) found = await confirmHfFiles(repo, "main", files, { hfToken: token });
        }
      } else if (src.kind === "repo" && src.upstream) {
        if (await confirmUpstream("repo", files, src.upstream, { hfToken: token })) found = src.upstream;
      }
    } catch (err) {
      this.log(`source check for ${src.id}: ${(err as Error).message}`);
    }
    if (!found) return null;
    await this.rememberSource(files, found);
    return upstreamOf({ upstream: found });
  }

  /** Look for a published, unverified local model's official source in the background (once per session). */
  private inferSourceLater(id: string): void {
    if (this.inferTried.has(id)) return;
    this.inferTried.add(id);
    void (async () => {
      const src = await this.shareSource(id);
      const files = await this.modelFiles(src, false);
      if (!files) return;
      const found = await this.resolveSource(src, files, true);
      if (found) {
        this.log(`${id}: matches ${upstreamLabel(found)}`);
        this.opts.onModelsChanged();
      }
    })().catch((err: Error) => this.log(`source check for ${id}: ${err.message}`));
  }

  // ── Vouches from this app's wallet ──────────────────────────────────────

  private async saveVouches(): Promise<void> {
    await mkdir(this.opts.dataDir, { recursive: true });
    await writeFileAtomic(this.vouchesFile, JSON.stringify(Object.fromEntries(this.myVouches), null, 2));
  }

  /**
   * Count this wallet's own vouches before the indexers list them (marked pending). A vouch an
   * indexer lists is confirmed and no longer needs remembering.
   */
  private withMyVouches(e: CatalogEntry, me: string | null): { entry: CatalogEntry; pending: Set<string> } {
    const pending = new Set<string>();
    if (!me || !e.manifests?.length || this.myVouches.size === 0) return { entry: e, pending };
    let changed = false;
    let added = false;
    const manifests = e.manifests.map((m) => {
      const key = m.manifestHash.toLowerCase();
      const mine = this.myVouches.get(key);
      if (!mine) return m;
      if (m.attesters.some((a) => sameAddress(a, me)) || sameAddress(m.publisher, me)) {
        // Listed: confirmed. Remembered a while longer for answers cached from before it was listed.
        if (!mine.confirmedAt) {
          mine.confirmedAt = Date.now();
          changed = true;
        } else if (Date.now() - mine.confirmedAt > VOUCH_KEEP_MS) {
          this.myVouches.delete(key);
          changed = true;
        }
        return m;
      }
      // Not in this answer. Pending until an indexer has listed it once; after that this answer is just an older one.
      if (!mine.confirmedAt) pending.add(key);
      added = true;
      return { ...m, attesters: [...m.attesters, me] };
    });
    if (changed) void this.saveVouches().catch(() => undefined);
    return { entry: { ...e, manifests, attesters: added ? [...new Set([...e.attesters, me])] : e.attesters }, pending };
  }

  private withMyVouchesDetail(d: ModelDetail, me: string | null): { detail: ModelDetail; pending: Set<string> } {
    const { entry, pending } = this.withMyVouches(d.entry, me);
    return { detail: { ...d, entry }, pending };
  }

  /** The chain the indexers report (cached from /health), for Basescan links. */
  private async knownChainId(): Promise<number | null> {
    if (this.chainId) return this.chainId;
    const health = await this.indexer()?.health().catch(() => []);
    const id = health?.find((h) => h.ok && h.value?.chainId)?.value?.chainId ?? null;
    if (id) this.chainId = id;
    return id;
  }

  /** For Basescan links in the page: the indexers' chain, else the configured RPC's. */
  async linkChainId(): Promise<number | null> {
    const known = await this.knownChainId();
    if (known) return known;
    const provider = new JsonRpcProvider(this.opts.settings().rpcUrl, undefined, { staticNetwork: true });
    try {
      return await Promise.race([this.sendChainId(provider), new Promise<null>((r) => setTimeout(() => r(null), 5000))]);
    } finally {
      provider.destroy();
    }
  }

  /** The chain of the RPC a transaction was sent through. */
  private async sendChainId(provider: JsonRpcProvider): Promise<number | null> {
    const id = Number((await provider.getNetwork().catch(() => ({ chainId: 0n }))).chainId) || null;
    if (id && !this.chainId) this.chainId = id;
    return id ?? this.chainId;
  }

  async listModels(): Promise<LocalModel[]> {
    await this.recordsLoaded;
    const local = await listLocalModels(this.root);
    const inCatalog = await this.catalogIds();
    const out: LocalModel[] = [];
    /** Files whose hashes are known without reading them, per model id (for its source). */
    const known = new Map<string, { files: ModelFile[]; kind: "ollama" | "files" | "repo"; record?: GgufRecord }>();
    for (const m of local) {
      const id = await this.identify(m.name, m.size);
      const share = this.shares.get(m.name);
      const record = this.records.get(m.name);
      if (record) known.set(m.name, { kind: "files", record, files: record.files.map((f) => ({ path: f.fileName, sha256: f.sha256, size: f.size, mediaType: f.mediaType })) });
      else if (id.filesId) {
        const layers = await readOllamaManifest(this.root, parseModelName(m.name)).then(({ manifest }) => [manifest.config, ...manifest.layers], () => []);
        known.set(m.name, { kind: "ollama", files: layers.map((l) => ({ path: `blobs/sha256-${digestHex(l.digest)}`, sha256: digestHex(l.digest), size: l.size, mediaType: l.mediaType })) });
      }
      const listed = [id.filesId, id.ggufFilesId].find((x) => x && inCatalog.has(x.toLowerCase())) ?? null;
      out.push({
        id: m.name,
        name: m.name,
        source: record?.upstream ? "huggingface" : "ollama",
        location: "Ollama",
        upstream: record?.upstream ? record.upstream.repo : null,
        fileCount: 0,
        format: record ? "gguf" : "ollama",
        size: m.size,
        filesId: share?.filesId ?? listed ?? (record ? id.ggufFilesId : id.filesId),
        notShareable: id.notShareable,
        inCatalog: listed !== null,
        shareState: share?.state ?? "off",
        shareMessage: share?.message ?? null,
        shareRetrying: share?.state === "error" && share.retrying === true,
        shareUncounted: share?.state === "sharing" && this.opts.settings().engine.kind === "transmission",
      });
    }
    const { models } = await this.folderModels();
    for (const fm of models) {
      const filesId = await this.folderFilesId(fm);
      const share = this.shares.get(fm.id);
      if (filesId) known.set(fm.id, { kind: "files", files: (await hashModelFiles(fm, this.hashCache)).map((f) => ({ path: f.fileName, sha256: f.sha256!, size: f.size, mediaType: f.mediaType })) });
      out.push({
        id: fm.id,
        name: fm.stem,
        source: fm.source,
        location: tilde(fm.dir),
        upstream: fm.upstream?.repo ?? null,
        fileCount: fm.files.length,
        format: "gguf",
        size: fm.size,
        filesId: share?.filesId ?? filesId,
        notShareable: null,
        inCatalog: filesId ? inCatalog.has(filesId.toLowerCase()) : false,
        shareState: share?.state ?? "off",
        shareMessage: share?.message ?? null,
        shareRetrying: share?.state === "error" && share.retrying === true,
        shareUncounted: share?.state === "sharing" && this.opts.settings().engine.kind === "transmission",
      });
    }
    for (const rm of (await this.folderModels()).repos) {
      // Hashing a big repository is left for when sharing is switched on (HF cache weights are named by hash anyway).
      const filesId = await this.repoFilesId(rm).catch(() => null);
      const share = this.shares.get(rm.id);
      if (filesId) known.set(rm.id, { kind: "repo", files: (await hashRepoFiles(rm, this.hashCache)).map((f) => ({ path: f.path, sha256: f.sha256!, size: f.size, mediaType: "" })) });
      out.push({
        id: rm.id,
        name: rm.name,
        source: rm.source,
        location: tilde(rm.dir),
        upstream: rm.upstream ? `${rm.upstream.source === "modelscope" ? "ModelScope " : ""}${rm.upstream.repo}` : null,
        fileCount: rm.files.length,
        format: "safetensors",
        size: rm.size,
        filesId: share?.filesId ?? filesId,
        notShareable: rm.incomplete ? `Some files are missing (${rm.incomplete}).` : null,
        inCatalog: filesId ? inCatalog.has(filesId.toLowerCase()) : false,
        shareState: share?.state ?? "off",
        shareMessage: share?.message ?? null,
        shareRetrying: share?.state === "error" && share.retrying === true,
        shareUncounted: share?.state === "sharing" && this.opts.settings().engine.kind === "transmission",
      });
    }
    // Where each model came from (confirmed only), and whether its listing could gain its official source.
    await this.provenance.load();
    await this.upstreamLoaded;
    await this.vouchesLoaded;
    const fetched = await this.fetchCatalog("", 30_000).catch(() => ({ entries: [] as CatalogEntry[], head: null as ChainHead | null }));
    const entries = new Map(fetched.entries.map((e) => [e.filesId.toLowerCase(), e]));
    const chain = fetched.head?.chainId ?? this.chainId;
    const me = await this.myAddress().catch(() => null);
    const trusted = this.trusted();
    const autoIds = this.auto.ids();
    for (const lm of out) {
      const k = known.get(lm.id);
      let source: UpstreamInfo | null = null;
      if (k) {
        source = this.provenance.lookupLoaded(k.files);
        if (k.kind === "repo" && source?.source === "ollama") source = null;
        if (!source && k.record?.upstream) source = upstreamOf({ upstream: k.record.upstream });
      }
      const st = this.sourceStates.get(lm.id);
      lm.fingerprints = k ? weightFingerprints(k.files) : null;
      lm.officialSource = source ? upstreamLabel(source) : null;
      lm.addSource = null;
      lm.sourceState = st?.state ?? null;
      lm.sourceMessage = st?.message ?? null;
      lm.verify = this.verdicts.get(lm.id) ?? null;
      lm.verifying = this.verifyingNow.get(lm.id) ?? null;
      const entry = lm.inCatalog && lm.filesId ? entries.get(lm.filesId.toLowerCase()) : undefined;
      // Published from this wallet and listed: its first publish transaction is the proof.
      const own = entry && me ? (entry.manifests ?? []).find((m) => sameAddress(m.publisher, me) && m.txHash) : undefined;
      lm.proof = own ? proofOf(chain, entry!, own) : null;
      // A transaction just sent from here, until the indexer lists it.
      const sent = this.shares.get(lm.id)?.sentTx ?? null;
      const sentSource = st?.tx ?? null;
      const listed = (h: string) => !!entry?.manifests?.some((m) => m.txHash?.toLowerCase() === h.toLowerCase());
      lm.sentTx = sentSource && !listed(sentSource.txHash) ? { ...sentSource, kind: "source" } : sent && !listed(sent.txHash) ? { ...sent, kind: "publish" } : null;
      if (autoIds.has(lm.id)) lm.auto = true;
      if (!entry || entry.revoked || !k) continue;
      const verified = this.entryVerified(this.withMyVouches(entry, me).entry, trusted);
      if (verified || entry.upstream) continue;
      if (source) lm.addSource = { label: upstreamLabel(source) };
      else this.inferSourceLater(lm.id);
    }
    return out;
  }

  /** Verified for this user, from what's cached (trusted vouchers, or this Mac's upstream check). */
  private entryVerified(e: CatalogEntry, trusted: TrustMap): boolean {
    if (e.revoked) return false;
    if (trustedVouchers(e, trusted).length) return true;
    return this.cachedUpstream(e)?.match === true;
  }

  // ── Catalog ─────────────────────────────────────────────────────────────

  private async fetchCatalog(q: string, maxAgeMs = 15_000): Promise<{ entries: CatalogEntry[]; unreachable: string[]; consistency: IndexerConsistency | null; head: ChainHead | null }> {
    const indexer = this.indexer();
    if (!indexer) return { entries: [], unreachable: [], consistency: null, head: null };
    const key = `${indexer.urls.join(",")}|${q}`;
    if (this.catalogCache && this.catalogCache.key === key && Date.now() - this.catalogCache.at < maxAgeMs) {
      return this.catalogCache;
    }
    // Ask each indexer separately so one being down is reported, not fatal.
    const health = await indexer.health();
    const up = health.filter((h) => h.ok).map((h) => h.url);
    const unreachable = health.filter((h) => !h.ok).map((h) => h.url);
    const client = up.length ? new IndexerClient(up, 10_000) : null;
    const entries = client ? await client.catalog(q || undefined).catch(() => []) : [];
    const consistency = client ? await this.consistency(client, health).catch(() => null) : null;
    const best = health.filter((h) => h.ok && h.value).sort((a, b) => b.value!.syncedBlock - a.value!.syncedBlock)[0]?.value;
    const head = best ? { chainId: best.chainId, block: best.syncedBlock, at: Math.floor(Date.now() / 1000), blockSeconds: typeof best.blockSeconds === "number" && best.blockSeconds > 0 ? best.blockSeconds : null } : null;
    if (head?.chainId) this.chainId = head.chainId;
    this.catalogCache = { at: Date.now(), key, entries, unreachable, consistency, head };
    return { entries, unreachable, consistency, head };
  }

  /**
   * Do the indexers agree? Each reports a fingerprint of what it derived from the chain up to
   * its synced block. Compare them at the lowest block they all reached (asking the ones ahead
   * for their fingerprint at that block).
   */
  private async consistency(client: IndexerClient, health: Awaited<ReturnType<IndexerClient["health"]>>): Promise<IndexerConsistency | null> {
    const withFp = health.filter((h) => h.ok && h.value?.fingerprint && typeof h.value.fingerprintBlock === "number");
    if (withFp.length < 2) return null;
    const block = Math.min(...withFp.map((h) => h.value!.fingerprintBlock!));
    const indexers = await Promise.all(
      withFp.map(async (h) => {
        const fp = h.value!.fingerprintBlock === block ? h.value!.fingerprint! : await client.fingerprintAt(h.url, block).then((r) => r.fingerprint, () => null);
        return { url: h.url, syncedBlock: h.value!.syncedBlock, fingerprint: fp };
      }),
    );
    const known = new Set(indexers.map((i) => i.fingerprint).filter(Boolean));
    return { agree: known.size <= 1, block, indexers };
  }

  // ── Trust ───────────────────────────────────────────────────────────────

  private async detail(filesId: string, maxAgeMs = 60_000): Promise<ModelDetail | null> {
    const hit = this.detailCache.get(filesId.toLowerCase());
    if (hit && Date.now() - hit.at < maxAgeMs) return hit.detail;
    const indexer = this.indexer();
    if (!indexer) return null;
    const detail = await indexer.model(filesId);
    if (detail) this.detailCache.set(filesId.toLowerCase(), { at: Date.now(), detail });
    return detail;
  }

  /**
   * "Couldn't tell" is retried after 10 min, a moving Ollama tag after 6 h. A match is checked again
   * after a day, so "checked <date>" stays current and a source that has gone is noticed; a mismatch
   * at a pinned commit never changes.
   */
  private checkFresh(v: { check: UpstreamCheck | null; at: number }, body: ModelManifestBody): boolean {
    const age = Date.now() - v.at;
    if (!v.check || v.check.match === null) return age < (v.check?.gone ? 24 * 3600_000 : 10 * 60_000);
    if (!upstreamOf(body)) return age < 6 * 3600_000;
    return v.check.match === false || age < 24 * 3600_000;
  }

  /** The app's own comparison of a verified manifest with its upstream (cached on disk). */
  private async upstreamCheck(m: SignedManifest): Promise<UpstreamCheck | null> {
    await this.upstreamLoaded;
    const key = m.manifestHash.toLowerCase();
    const cached = this.upstreamChecks.get(key);
    if (cached && this.checkFresh(cached, m.body)) return cached.check;
    let running = this.upstreamRunning.get(key);
    if (!running) {
      running = checkUpstreamMatch(m.body, { hfToken: this.opts.hfToken?.() })
        .catch(() => null)
        .then(async (fresh) => {
          let check = fresh;
          const before = cached?.check;
          const matchedBefore = before?.match === true ? before.checkedAt : before?.matchedAt;
          if (matchedBefore && (!fresh || fresh.match === null)) {
            // It matched before. A source that has gone is a state of its own ("matched on <date>");
            // one that merely couldn't be reached leaves the earlier answer standing.
            check = fresh?.gone ? { ...fresh, matchedAt: matchedBefore } : before!;
          }
          this.upstreamChecks.set(key, { check, at: Date.now() });
          this.upstreamRunning.delete(key);
          await this.saveUpstreamChecks().catch(() => undefined);
          return check;
        });
      this.upstreamRunning.set(key, running);
    }
    return running;
  }

  private async saveUpstreamChecks(): Promise<void> {
    await mkdir(this.opts.dataDir, { recursive: true });
    await writeFileAtomic(this.upstreamFile, JSON.stringify(Object.fromEntries(this.upstreamChecks)));
  }

  /**
   * The upstream check for a catalog entry (fetches and verifies the detail first): against the
   * canonical manifest's upstream, or a later manifest's when only that one names the official source.
   */
  private async entryUpstream(e: CatalogEntry): Promise<UpstreamCheck | null> {
    const detail = await this.detail(e.filesId).catch(() => null);
    const a = detail ? assess(detail, e.filesId, this.trusted()) : null;
    const m = a?.manifest && detail ? upstreamManifest(verifiedSet(detail, e.filesId), a.manifest) : null;
    if (!m) {
      // Nothing we could verify or check: remember that briefly, so the list stops waiting for it.
      this.upstreamChecks.set(e.manifestHash.toLowerCase(), { check: null, at: Date.now() });
      this.upstreamHashByFiles.delete(e.filesId.toLowerCase());
      return null;
    }
    this.upstreamHashByFiles.set(e.filesId.toLowerCase(), m.manifestHash.toLowerCase());
    return this.upstreamCheck(m);
  }

  private cachedUpstream(e: CatalogEntry): UpstreamCheck | null | undefined {
    const key = this.upstreamHashByFiles.get(e.filesId.toLowerCase()) ?? e.manifestHash.toLowerCase();
    return this.upstreamChecks.get(key)?.check;
  }

  /** Could a manifest of this entry name an upstream? (Older indexers only report the naming manifest's.) */
  private mayHaveUpstream(e: CatalogEntry): boolean {
    return !!e.upstream || e.kind === "ollama" || e.kind === undefined || (e.manifests?.length ?? 0) > 1;
  }

  private async catalogIds(): Promise<Set<string>> {
    const { entries } = await this.fetchCatalog("", 30_000).catch(() => ({ entries: [] as CatalogEntry[] }));
    return new Set(entries.map((e) => e.filesId.toLowerCase()));
  }

  async catalog(query: string): Promise<CatalogResult> {
    const indexer = this.indexer();
    const { entries, unreachable, consistency, head } = await this.fetchCatalog(query.trim(), 5_000);
    await this.upstreamLoaded;
    const trusted = this.trusted();
    // Upstream checks for entries no trusted address vouches for: run in the background, waiting
    // briefly so most of the list arrives already checked. Results are cached on disk.
    await this.vouchesLoaded;
    const me = await this.myAddress().catch(() => null);
    const pendingVouch = new Set<string>();
    const mine = entries.map((e) => {
      const r = this.withMyVouches(e, me);
      if (r.pending.size) pendingVouch.add(e.filesId.toLowerCase());
      return r.entry;
    });
    const needCheck = mine.filter((e) => !e.revoked && trustedVouchers(e, trusted).length === 0 && this.mayHaveUpstream(e));
    const pending = needCheck.filter((e) => this.cachedUpstream(e) === undefined).slice(0, 24);
    if (pending.length) {
      const all = Promise.all(pending.map((e) => this.entryUpstream(e).catch(() => null)));
      await Promise.race([all, new Promise((r) => setTimeout(r, 3_000))]);
    }
    const installed = new Set<string>();
    for (const m of await listLocalModels(this.root)) {
      const id = await this.identify(m.name, m.size);
      for (const x of [id.filesId, id.ggufFilesId]) if (x) installed.add(x.toLowerCase());
    }
    const scanned = await this.folderModels();
    for (const fm of scanned.models) {
      const x = await this.folderFilesId(fm);
      if (x) installed.add(x.toLowerCase());
    }
    for (const rm of scanned.repos) {
      const x = await this.repoFilesId(rm).catch(() => null);
      if (x) installed.add(x.toLowerCase());
    }
    const items: CatalogItem[] = mine.map((e) => {
      const by = e.revoked ? [] : trustedVouchers(e, trusted);
      const check = this.cachedUpstream(e);
      // A trusted publisher names its own build. Otherwise, when this Mac confirmed the files against
      // a source, the listing named after that source names them (never an earlier, untrusted listing).
      const checkedHash = this.upstreamHashByFiles.get(e.filesId.toLowerCase());
      const checkedSummary = check?.match === true && !by.length ? (e.manifests?.find((m) => !m.revoked && m.manifestHash.toLowerCase() === checkedHash) ?? null) : null;
      const named =
        e.manifests?.find((m) => !m.revoked && trusted.has(m.publisher)) ??
        e.manifests?.find((m) => !m.revoked && m.attesters.some((a) => trusted.has(a))) ??
        (checkedSummary && summaryAgreesWithUpstream(checkedSummary, e.kind ?? "ollama") ? checkedSummary : null);
      const hasUpstream = this.mayHaveUpstream(e);
      const upstreamCheck: UpstreamCheckState = !hasUpstream
        ? "none"
        : check === undefined
          ? by.length
            ? "none"
            : "checking"
          : check === null || check.match === null
            ? check === null && !e.upstream
              ? "none"
              : "unknown"
            : check.match
              ? "match"
              : "mismatch";
      const trust: CatalogItem["trust"] = e.revoked
        ? { kind: "revoked" }
        : by.length
          ? { kind: "trusted", by: by.map((a) => trustLabel(trusted, a)) }
          : upstreamCheck === "match"
            ? { kind: "matches-source", source: check!.source, ref: check!.ref ?? check!.source, officialOrg: check!.officialOrg === true, standing: check!.standing ?? standingFromRef(check!.ref ?? ""), checkedAt: check!.checkedAt ?? null }
            : check?.gone && check.matchedAt
              ? { kind: "source-gone", ref: check.ref ?? check.source, matchedAt: check.matchedAt }
              : { kind: "unverified" };
      // What the source's model card says: this Mac's own check first, else the indexer's (a hint).
      const shownLicense = named?.license ?? e.license;
      const sourceLicense = check?.sourceLicense ?? e.witness?.sourceLicense ?? null;
      const name = named?.name ?? e.name;
      const source = named ?? e.manifests?.find((m) => m.manifestHash.toLowerCase() === e.manifestHash.toLowerCase()) ?? null;
      const publishedBlock = source?.blockNumber ?? null;
      const proof = proofOf(head?.chainId ?? this.chainId, e, source);
      const signedAt = this.detailCache.get(e.filesId.toLowerCase())?.detail.manifests.find((m) => m.manifestHash.toLowerCase() === (source?.manifestHash ?? e.manifestHash).toLowerCase())?.body.createdAt ?? null;
      return {
        filesId: e.filesId,
        name,
        format: e.kind === "files" ? "gguf" : e.kind === "repo" ? "safetensors" : "ollama",
        license: shownLicense,
        sourceLicense,
        licenseDiffers: !!sourceLicense && !sameLicense(sourceLicense, shownLicense),
        licenseTerms: licenseTerms(shownLicense),
        gated: (check?.gated ?? e.witness?.sourceGated) === true,
        upstreamReason: check && check.match !== true ? (check.reason ?? null) : null,
        size: e.totalSize,
        seeders: sharing(e),
        claimedSeeders: e.claimedSeeders ?? 0,
        upstream: e.upstream ?? null,
        trust,
        verified: trust.kind === "trusted" || trust.kind === "matches-source",
        upstreamCheck,
        attesters: e.attesters.length,
        publishersDisagree: e.publishersDisagree ?? false,
        lookalike: lookalikeWarning(name, e.upstream ?? null),
        ...(pendingVouch.has(e.filesId.toLowerCase()) ? { vouchPending: true } : {}),
        installed: installed.has(e.filesId.toLowerCase()),
        indexer: indexer?.urls[0] ?? "",
        fit: memoryFit(e.totalSize),
        publishedBlock,
        // The block's own timestamp when the indexer reports it; else estimated from the block number.
        publishedAt: proof?.blockTime ?? blockTime(head, publishedBlock) ?? signedAt,
        publisher: source?.publisher ?? null,
        publisherLabel: source && trusted.has(source.publisher) ? trusted.get(source.publisher)! : null,
        manifestCount: e.manifests?.length ?? e.publishers.length,
        proof,
      };
    });
    // Trusted first, then models confirmed against their source, then the rest; within each, people sharing, then name.
    const tier = (i: CatalogItem) => (i.trust.kind === "trusted" ? 0 : i.trust.kind === "matches-source" ? 1 : i.trust.kind === "revoked" ? 3 : 2);
    items.sort((a, b) => tier(a) - tier(b) || b.seeders - a.seeders || a.name.localeCompare(b.name));
    return { items, unreachable, consistency, memory: totalmem() };
  }

  /** Everything known about one catalog model, re-verified here: manifests, revocations, trust, upstream, chat template. */
  async modelDetail(filesId: string): Promise<ModelDetailView> {
    const fetched = await this.detail(filesId, 10_000);
    if (!fetched) throw new Error("The indexers don't know this model any more.");
    await this.vouchesLoaded;
    const me = await this.myAddress().catch(() => null);
    const { detail, pending: pendingVouches } = this.withMyVouchesDetail(fetched, me);
    const trusted = this.trusted();
    const set = verifiedSet(detail, filesId);
    let a = assess(detail, filesId, trusted);
    if (!a.manifest) throw new Error("None of this model's signed manifests check out.");
    // The upstream is checked on the manifest that names one (a later one may have added the official source).
    const um = upstreamManifest(set, a.manifest);
    const upstream = a.reason === "trusted" || !um ? null : await this.upstreamCheck(um);
    if (um) this.upstreamHashByFiles.set(filesId.toLowerCase(), um.manifestHash.toLowerCase());
    a = assess(detail, filesId, trusted, upstream);
    const b = a.manifest!.body;
    const refBody = upstreamOf(b) ? b : (um?.body ?? b);
    const attesters = new Map((detail.entry.manifests ?? []).map((m) => [m.manifestHash.toLowerCase(), m.attesters]));
    const blocks = new Map((detail.entry.manifests ?? []).map((m) => [m.manifestHash.toLowerCase(), m.blockNumber]));
    const summaries = new Map((detail.entry.manifests ?? []).map((m) => [m.manifestHash.toLowerCase(), m]));
    const chain = await this.knownChainId();
    const canonicalHash = a.manifest!.manifestHash.toLowerCase();
    const manifests = set.manifests.map((m) => {
      const att = attesters.get(m.manifestHash.toLowerCase()) ?? [];
      const rev = set.revocations.find((r) => r.body.publisher === m.body.publisher && r.body.revokes.includes(m.manifestHash.toLowerCase() as `0x${string}`));
      const up = upstreamOf(m.body);
      return {
        manifestHash: m.manifestHash,
        publisher: m.body.publisher,
        publisherTrusted: trusted.has(m.body.publisher) ? trusted.get(m.body.publisher)! : null,
        name: m.body.name,
        license: m.body.license,
        revoked: set.revoked.has(m.manifestHash.toLowerCase()),
        revokeReason: rev ? rev.body.reason || "No reason given." : null,
        attesters: att.length,
        trustedAttesters: att.filter((x) => trusted.has(x)).map((x) => trustLabel(trusted, x)),
        upstream: up ? upstreamLabel(up) : null,
        blockNumber: blocks.get(m.manifestHash.toLowerCase()) ?? null,
        createdAt: m.body.createdAt,
        canonical: m.manifestHash.toLowerCase() === canonicalHash,
        tx: txView(chain, summaries.get(m.manifestHash.toLowerCase()) ?? {}),
        revokeTx: rev ? txView(chain, detail.onChain?.revocations.find((x) => x.manifestHash.toLowerCase() === rev.manifestHash.toLowerCase()) ?? {}) : null,
      };
    });
    // Files as signed, with who is sharing each one (proven endpoints only).
    const files: ModelFileView[] = b.files.map((f) => {
      const infohash = f.torrent?.infohash ?? null;
      return {
        path: f.path,
        size: f.size,
        sha256: f.sha256,
        mediaType: f.mediaType,
        role: fileRole(f.mediaType, "role" in f ? String((f as { role?: string }).role ?? "") : "", f.path),
        infohash,
        infohashV2: f.torrent?.piecesRoot ? (f.torrent.infohashV2 ?? null) : null,
        piecesRoot: f.torrent?.piecesRoot ?? null,
        peers: infohash ? detail.seeders.filter((x) => x.infohashes.includes(infohash)).length : 0,
      };
    });
    const size = b.files.reduce((n, f) => n + f.size, 0);

    // The chat template: GGUF models only, read from this Mac's copy, else from people sharing it.
    let template: ModelDetailView["template"] = null;
    let templateError: string | null = null;
    let upstreamTemplate: ModelDetailView["upstreamTemplate"] = null;
    const weights = b.files.find((f) => f.mediaType === MEDIA_MODEL);
    if (weights) {
      const t = await this.templateFor(weights, detail).catch((err: Error) => {
        templateError = err.message;
        return null;
      });
      template = t;
      if (upstream?.match === true) {
        upstreamTemplate = { text: template?.text ?? null, label: upstream.source };
      } else if (template) {
        const where = await upstreamGgufUrl(refBody, { hfToken: this.opts.hfToken?.() }).catch(() => null);
        if (where?.size) {
          const key = `up:${where.url}`;
          const hit = this.templateCache.get(key);
          const text = hit ? hit.text : await templateFromUrl(where.url, where.size, { headers: where.headers, authOrigin: where.authOrigin }).catch(() => undefined);
          if (text !== undefined) {
            this.templateCache.set(key, { text, at: Date.now() });
            upstreamTemplate = { text, label: where.label };
          }
        }
      }
    }
    return {
      filesId,
      name: b.name,
      license: b.license,
      verified: a.verified,
      reason: a.reason,
      trustedBy: a.trustedBy.map((x) => trustLabel(trusted, x)),
      revoked: a.revoked,
      publishersDisagree: a.publishersDisagree,
      lookalike: a.lookalike,
      upstream,
      licenseDiffers: !!upstream?.sourceLicense && !sameLicense(upstream.sourceLicense, b.license),
      licenseTerms: licenseTerms(b.license),
      licenseFile: b.licenseFile
        ? {
            sha256: b.licenseFile.sha256,
            size: b.licenseFile.size,
            // The indexer's finding is about one manifest: only that one's is shown.
            atSource: detail.entry.witness?.manifestHash.toLowerCase() === a.manifest!.manifestHash.toLowerCase() ? (detail.entry.witness.licenseTextAtSource ?? null) : null,
          }
        : null,
      manifests,
      template,
      templateError,
      upstreamTemplate,
      templateDiffers: template && upstreamTemplate ? (template.text ?? "") !== (upstreamTemplate.text ?? "") : null,
      explanation: a.verified ? null : unverifiedExplanation(a),
      seeders: sharing(detail.entry),
      claimedSeeders: detail.entry.claimedSeeders ?? 0,
      format: b.kind === "files" ? "gguf" : b.kind === "repo" ? "safetensors" : "ollama",
      size,
      fit: memoryFit(size),
      memory: totalmem(),
      files,
      upstreamRef: upstreamRef(refBody),
      publisher: b.publisher,
      publisherTrusted: trusted.has(b.publisher) ? trusted.get(b.publisher)! : null,
      createdAt: b.createdAt,
      vouch: this.vouchView(detail, a.manifest!, a.revoked, me, pendingVouches, trusted, chain),
      proof: proofOf(chain, detail.entry, summaries.get(canonicalHash) ?? null),
    };
  }

  /** Who vouched for the manifest shown, and whether this app's wallet can vouch for it. */
  private vouchView(detail: ModelDetail, m: SignedManifest, revoked: boolean, me: string | null, pending: Set<string>, trusted: TrustMap, chain: number | null = this.chainId): VouchView {
    const key = m.manifestHash.toLowerCase();
    const summary = detail.entry.manifests?.find((x) => x.manifestHash.toLowerCase() === key);
    const attesters = summary?.attesters ?? [];
    const label = (a: string) => (trusted.has(getAddress(a)) ? trusted.get(getAddress(a)) || null : null);
    const people = attesters
      .map((a) => {
        const you = !!me && sameAddress(a, me);
        const listed = detail.onChain?.vouches.find((v) => v.manifestHash.toLowerCase() === key && sameAddress(v.attester, a));
        const mine = you ? this.myVouches.get(key) : undefined;
        const tx = txView(chain, listed ?? (mine ? { txHash: mine.txHash } : {}));
        return { address: getAddress(a), label: label(a), trusted: trusted.has(getAddress(a)), you, pending: you && pending.has(key), tx };
      })
      .sort((x, y) => Number(y.trusted) - Number(x.trusted) || Number(y.you) - Number(x.you));
    const shown = people.slice(0, 8);
    const published = !!me && sameAddress(m.body.publisher, me);
    const vouched = people.some((p) => p.you);
    const allDown = !!this.catalogCache && this.catalogCache.unreachable.length > 0 && this.catalogCache.unreachable.length >= (this.indexer()?.urls.length ?? 0);
    const reason = revoked
      ? "Its publisher revoked it, so it can't be vouched for."
      : published
        ? "This app's wallet published it, which already counts as a vouch."
        : vouched
          ? pending.has(key)
            ? "You vouched for it. Waiting for the indexer to list it."
            : "You already vouched for it."
          : this.vouching.has(key)
            ? "Vouching…"
            : !this.opts.settings().registry
              ? "Vouching isn't set up: there's no registry address in Settings."
              : allDown
                ? "The indexer can't be reached right now, so vouching is paused."
                : null;
    return {
      manifestHash: m.manifestHash,
      available: reason === null,
      reason,
      wallet: me,
      walletTrusted: !!me && trusted.has(me),
      mine: published ? "published" : vouched ? (pending.has(key) ? "pending" : "confirmed") : "none",
      vouchedBy: shown,
      others: people.length - shown.length,
    };
  }

  /**
   * The model card: README.md of the release the signed manifest names, at its pinned commit.
   * The Hugging Face token goes to huggingface.co only (fetchFollow drops it on redirects to
   * other hosts). The text is capped and returned as plain Markdown; the page renders it
   * sanitized, without loading anything remote.
   */
  async modelReadme(filesId: string): Promise<ReadmeView> {
    const detail = await this.detail(filesId, 60_000);
    if (!detail) throw new Error("The indexers don't know this model any more.");
    const a = assess(detail, filesId, this.trusted());
    if (!a.manifest) throw new Error("None of this model's signed manifests check out.");
    const um = upstreamManifest(verifiedSet(detail, filesId), a.manifest);
    const ref = upstreamRef(upstreamOf(a.manifest.body) ? a.manifest.body : (um?.body ?? a.manifest.body));
    if (!ref || ref.source === "ollama") return { upstream: ref, markdown: null, meta: null, error: null };
    const key = `${ref.source}:${ref.repo}@${ref.revision}`;
    const hit = this.readmeCache.get(key);
    if (hit && (hit.view.markdown !== null || Date.now() - hit.at < 10 * 60_000)) return hit.view;
    const hf = ref.source === "huggingface";
    const url = hf ? hfResolveUrl(ref.repo, ref.revision, "README.md") : modelScopeResolveUrl(ref.repo, ref.revision, "README.md");
    const token = hf ? this.opts.hfToken?.() : undefined;
    let view: ReadmeView;
    try {
      const res = await fetchFollow(url, { headers: hfAuthHeaders(token), authOrigin: hf ? HF_ORIGIN : MODELSCOPE_ORIGIN, signal: AbortSignal.timeout(20_000) }, fetch);
      if (res.status === 404) {
        await res.body?.cancel().catch(() => undefined);
        view = { upstream: ref, markdown: null, meta: null, error: "This release has no README." };
      } else if (res.status === 401 || res.status === 403) {
        await res.body?.cancel().catch(() => undefined);
        view = { upstream: ref, markdown: null, meta: null, error: hf && !token ? "This model is gated: add a Hugging Face token in Settings to read its card." : "The model's page refused to share its README." };
      } else if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        view = { upstream: ref, markdown: null, meta: null, error: `Couldn't read the README (HTTP ${res.status}).` };
      } else {
        const { front, body } = splitFrontMatter(await readCapped(res, README_MAX_BYTES));
        view = { upstream: ref, markdown: body, meta: front ? readmeMeta(front) : null, error: null };
      }
    } catch (err) {
      view = { upstream: ref, markdown: null, meta: null, error: `Couldn't reach ${hf ? "Hugging Face" : "ModelScope"}: ${shortError(err)}` };
    }
    this.readmeCache.set(key, { at: Date.now(), view });
    return view;
  }

  /** A GGUF's chat template: from a local copy (Ollama blob or a folder file), else from peers' pieces. */
  private async templateFor(f: ManifestFile, detail: ModelDetail): Promise<{ text: string | null; from: string }> {
    const key = `sha:${f.sha256}`;
    const hit = this.templateCache.get(key);
    if (hit) return { text: hit.text, from: THIS_DEVICE };
    await this.hashCacheLoaded;
    // Only copies whose hash is already known: never hash a big file just to show a template.
    const local = [
      blobPath(this.root, `sha256:${f.sha256}`),
      ...(await this.folderModels()).models.flatMap((m) => m.files.filter((x) => x.size === f.size && (x.sha256 ?? this.hashCache.get(x)) === f.sha256).map((x) => x.path)),
    ];
    for (const p of local) {
      if (!existsSync(p)) continue;
      const text = await templateFromFile(p);
      this.templateCache.set(key, { text, at: Date.now() });
      return { text, from: THIS_DEVICE };
    }
    if (!f.torrent) throw new Error(`It isn't on ${THIS_DEVICE}, and there's no torrent to read it from.`);
    const buf = await this.indexer()?.torrent(f.torrent.infohash).catch(() => null);
    if (!buf) throw new Error("Couldn't get its torrent to read the template.");
    // Only the torrent the listing names (its hash tree included) may vouch for pieces read from peers.
    await checkTorrent(buf, f).catch(() => {
      throw new Error("The torrent doesn't match the signed file.");
    });
    const info = await readTorrent(buf);
    if (info.infohash !== f.torrent.infohash || info.length !== f.size) throw new Error("The torrent doesn't match the signed file.");
    const endpoints = detail.seeders.filter((s) => s.infohashes.includes(info.infohash)).map((s) => s.endpoint);
    const text = await templateFromPeers(endpoints, info, { timeoutMs: 20_000 });
    this.templateCache.set(key, { text, at: Date.now() });
    return { text, from: "people sharing it" };
  }

  /**
   * Where does a local model come from? If it records its upstream (Hugging Face cache, a
   * download made by this app), its files are compared with that release from here. Otherwise
   * (or as well) the indexers are asked which shared models contain its weights, and each answer
   * is verified here.
   */
  async findSource(id: string): Promise<SourceView> {
    await this.recordsLoaded;
    const src = await this.shareSource(id);
    const details: string[] = [];
    let files: Array<{ path: string; sha256: string; size: number; mediaType: string }>;
    let body: ModelManifestBody | null = null;
    if (src.kind === "ollama") {
      const { manifest } = await readOllamaManifest(this.root, parseModelName(src.name));
      files = [manifest.config, ...manifest.layers].map((l) => ({ path: `blobs/sha256-${digestHex(l.digest)}`, sha256: digestHex(l.digest), size: l.size, mediaType: l.mediaType }));
      if (parseModelName(src.name).host === DEFAULT_HOST) body = { kind: "ollama", name: src.name, files } as unknown as ModelManifestBody;
    } else if (src.kind === "files") {
      const inputs = await this.filesInputs(src);
      files = inputs.map((f) => ({ path: f.fileName, sha256: f.sha256!, size: f.size, mediaType: f.mediaType }));
      if (src.upstream) body = { kind: "files", name: src.installName, files, upstream: src.upstream } as unknown as ModelManifestBody;
    } else {
      const inputs = await this.repoInputs(src);
      files = inputs.map((f) => ({ path: f.path, sha256: f.sha256!, size: f.size, mediaType: f.path.endsWith(".safetensors") ? "application/vnd.safetensors" : "" }));
      if (src.upstream) body = { kind: "repo", name: src.name, files, upstream: src.upstream } as unknown as ModelManifestBody;
    }
    // A source remembered for these exact files (a download made here, or one confirmed before) comes first.
    const remembered = await this.provenance.lookup(files);
    if (remembered && !(src.kind === "repo" && remembered.source === "ollama")) body = { kind: src.kind, name: src.name, files, upstream: src.kind === "repo" ? toRepoUpstream(remembered) : toGgufUpstream(remembered) } as unknown as ModelManifestBody;
    if (body) {
      const up = upstreamOf(body);
      const match = up ? (await witnessUpstream(body, fetch).catch(() => ({ match: null }))).match : await checkOllamaLibrary(body);
      const where = up ? upstreamLabel(up) : `the Ollama library (${src.name})`;
      const ref = up ? sourceRef(up) : `ollama.com/library/${src.name}`;
      if (match === true) return { matched: true, officialOrg: up ? isOfficialSource(up) : true, verdict: `Matches ${ref}`, details: [`Every file has the same fingerprint as ${where}.`, MATCH_NOTE] };
      if (match === false) details.push(`It says it comes from ${where}, but its files don't match that source.`);
      else details.push(`Couldn't confirm it against ${where}.`);
    }
    const indexer = this.indexer();
    const weights = files.filter((f) => f.mediaType === MEDIA_MODEL || f.mediaType === "application/vnd.safetensors");
    if (indexer && weights[0]) {
      const r = await findSourceByHash(indexer, weights[0].sha256, { trusted: this.trusted(), hfToken: this.opts.hfToken?.() }).catch(() => null);
      if (r) {
        for (const m of r.matches.slice(0, 5)) {
          details.push(`Shared as ${m.name} by ${m.trustedLabel !== null ? trustLabel(this.trusted(), m.publisher) : m.publisher}${m.revoked ? " (revoked)" : ""}${m.upstream ? `: ${m.upstream.detail}` : ""}`);
        }
        if (r.verdict !== "No known source") return { matched: !!r.matched, officialOrg: r.matched?.officialOrg === true, verdict: r.verdict, details: r.matched ? [...details, MATCH_NOTE] : details };
      }
    }
    return { matched: false, officialOrg: false, verdict: "No known source", details };
  }

  // ── Verify my models ────────────────────────────────────────────────────

  /**
   * Verify one local model, or all of them: read each one's files, then look for those exact
   * fingerprints in the Catalog and at the sources they could come from. Runs one model at a
   * time in the background; progress and results arrive with the models list.
   */
  async verifyModels(id: string | null): Promise<LocalModel[]> {
    const ids = id ? [id] : (await this.listModels()).map((m) => m.id);
    for (const x of ids) {
      if (this.verifyingNow.has(x)) continue;
      this.verifyingNow.set(x, "Waiting for its turn…");
      this.verifyChain = this.verifyChain.then(async () => {
        try {
          this.verdicts.set(x, await this.verifyOne(x));
        } catch (err) {
          this.verdicts.set(x, { result: "error", headline: `Couldn't verify: ${(err as Error).message}`, officialOrg: false, listedAs: [], realName: null, details: [], checkedAt: Date.now() });
        }
        this.verifyingNow.delete(x);
        this.opts.onModelsChanged();
      });
    }
    return this.listModels();
  }

  private setVerifying(id: string, message: string): void {
    if (this.verifyingNow.get(id) === message) return;
    this.verifyingNow.set(id, message);
    this.opts.onModelsChanged();
  }

  /**
   * What these exact files are. The name is never evidence: it only suggests where to look, and
   * every answer rests on SHA-256 fingerprints compared on this machine.
   */
  private async verifyOne(id: string): Promise<VerifyView> {
    await this.recordsLoaded;
    await this.hashCacheLoaded;
    const src = await this.shareSource(id);
    const reading = (done: number, total: number) => this.setVerifying(id, `Reading the files… ${total ? Math.floor((done / total) * 20) * 5 : 100}%`);
    this.setVerifying(id, "Reading the files…");
    let files: ModelFile[];
    if (src.kind === "files" && !src.record) files = (await hashModelFiles(src.folder!, this.hashCache, reading)).map((f) => ({ path: f.fileName, sha256: f.sha256!, size: f.size, mediaType: f.mediaType }));
    else if (src.kind === "repo") files = (await hashRepoFiles(src.repo, this.hashCache, reading)).map((f) => ({ path: f.path, sha256: f.sha256!, size: f.size, mediaType: f.path.endsWith(".safetensors") ? "application/vnd.safetensors" : "" }));
    else files = (await this.modelFiles(src, true)) ?? [];
    if (!files.length) throw new Error("It has no files to check.");
    const token = this.opts.hfToken?.();
    const details: string[] = [];
    const warnings: string[] = [];
    let realName: string | null = null;

    // A source remembered for these files, one suggested by where they sit, or the Ollama library by name.
    this.setVerifying(id, "Comparing with the sources it could come from…");
    let source = await this.resolveSource(src, files, true);
    let headline = source ? `Identical to ${sourceRef(source)}` : "";
    let officialOrg = source ? isOfficialSource(source) : false;
    let standing: SourceStanding | null = null;

    // The Catalog first: it is asked by fingerprint, so no name is involved. Which listings contain these files. Each answer is verified here (signatures, and the source a listing names).
    this.setVerifying(id, "Looking for these files in the Catalog…");
    const indexer = this.indexer();
    const trusted = this.trusted();
    const probe = files.find((f) => f.mediaType === MEDIA_MODEL || f.mediaType === "application/vnd.safetensors") ?? files[0]!;
    const found = indexer ? await findSourceByHash(indexer, probe.sha256, { trusted, hfToken: token }).catch(() => null) : null;
    const live = (found?.matches ?? []).filter((m) => !m.revoked);
    const listedAs = [...new Set(live.map((m) => m.name))].slice(0, 3);
    if (!source && found?.matched) {
      // A listing names a source and its files match it. That speaks for this model only when the listing is these same files.
      const own = computeFilesId(files.map((f) => ({ sha256: f.sha256, size: f.size })));
      const m = found.matches.find((x) => x.upstream?.match === true && (files.length === 1 || x.filesId.toLowerCase() === own.toLowerCase()));
      if (m) {
        headline = `Identical to ${found.matched.ref}`;
        officialOrg = found.matched.officialOrg;
        standing = found.matched.standing ?? standingFromRef(found.matched.ref);
      }
    }
    if (!realName && files.length === 1) {
      const other = live.find((m) => m.path && namesDiffer(files[0]!.path, m.path));
      if (other && !live.some((m) => m.path && !namesDiffer(files[0]!.path, m.path))) realName = other.path.replace(/^.*\//, "");
    }
    // GGUF files that nothing above placed: search Hugging Face by name, settle by fingerprint. Skipped when the
    // catalog already answered, since that lookup is by fingerprint alone and a name can point the search the wrong way.
    let searched: string | null = null;
    if (!headline && src.kind === "files") {
      const first = src.folder?.files[0];
      const inside = first ? await readGgufInfo(first.realPath).catch(() => null) : null;
      this.setVerifying(id, "Looking for these files on Hugging Face…");
      const r = await identifyOnHf(files, searchWords(first?.fileName ?? src.name, inside), { hfToken: token });
      if (r.found) {
        await this.rememberSource(files, r.found.upstream);
        source = upstreamOf({ upstream: r.found.upstream });
        headline = source ? `Identical to ${sourceRef(source)}` : "";
        officialOrg = r.found.official;
        standing = r.found.standing;
        const there = files.length === 1 ? (r.found.paths[files[0]!.sha256] ?? []) : [];
        if (there.length && there.every((t) => namesDiffer(files[0]!.path, t))) realName = there.slice(0, 2).map((t) => t.replace(/^.*\//, "")).join(" and ");
      } else {
        searched = r.limited
          ? "Hugging Face asked us to slow down, so the search there wasn't finished. Try again in a few minutes."
          : !r.reached
            ? "Hugging Face couldn't be reached, so nothing was compared there."
            : r.compared
              ? `Compared with ${r.compared} Hugging Face ${r.compared === 1 ? "repository" : "repositories"} with a similar name: none holds these files.`
              : "No Hugging Face repository with a similar name was found.";
      }
    }

    const org = source && source.source !== "ollama" ? source.repo.split("/")[0]! : null;
    const imitates = org ? lookalikeOrg(org) : null;

    let result: VerifyView["result"];
    if (headline) {
      result = "source";
      details.push(MATCH_NOTE);
      if (imitates) warnings.push(`Careful: the account "${org}" has a name close to "${imitates}", but it is a different account.`);
      standing ??= source ? await this.standingOf(source) : { kind: "unofficial" };
      // What the label means: an original needs no caveat; a variant or an unknown account does.
      if (!imitates && standing.kind !== "original" && standing.kind !== "library") details.push(`${standingLabel(standing).note} The files are exactly what that account published.`);
    } else if (live.some((m) => m.trustedLabel !== null)) {
      const by = live.find((m) => m.trustedLabel !== null)!;
      result = "trusted";
      headline = `Published by ${by.trustedLabel || by.publisher}, whom you trust`;
    } else if (live.length) {
      result = "listed";
      headline = "In the Catalog, with no confirmed source";
      details.push("Other people share these exact files, but no listing names a source that they match. Nothing confirms where they come from.");
    } else if (found?.matches.length) {
      result = "revoked";
      headline = "Withdrawn from the Catalog by its publisher";
      details.push("These exact files were listed, and every listing was later withdrawn by the address that published it.");
    } else {
      result = "unknown";
      headline = "No match";
      details.push(!indexer ? "No indexer is set, so the Catalog wasn't checked." : found ? "These files aren't in the Catalog." : "The Catalog couldn't be reached.");
    }
    if (searched && result !== "source") details.push(searched);
    if (result === "unknown") details.push("Nothing confirms what this file is. A model someone converted or changed themselves also ends up here, so this isn't proof of anything wrong.");
    return { result, headline, officialOrg: result === "source" && officialOrg, standing: result === "source" ? standing : null, listedAs, realName, details, warnings, checkedAt: Date.now() };
  }

  // ── Torrent engine ──────────────────────────────────────────────────────

  private advertiseHost(): string {
    const s = this.opts.settings();
    if (s.advertiseHost) return s.advertiseHost;
    for (const list of Object.values(networkInterfaces())) {
      for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
    }
    return "127.0.0.1";
  }

  private getEngine(): Promise<TorrentEngine> {
    if (this.engine) return Promise.resolve(this.engine);
    this.engineStarting ??= (async () => {
      const s = this.opts.settings();
      try {
        const engine =
          s.engine.kind === "transmission"
            ? await createEngine({
                engine: "transmission",
                transmissionUrl: s.engine.rpcUrl,
                transmissionUser: s.engine.username,
                transmissionPass: s.engine.password,
                advertise: this.advertiseHost(),
              })
            : await createEngine({
                engine: "webtorrent",
                port: s.listenPort,
                advertise: this.advertiseHost(),
                dht: s.dht !== false && process.env.HALO_MODELS_DHT !== "0",
                // Answers indexers' "is this address really yours?" check with this app's wallet.
                proofSigner: {
                  getAddress: async () => (await this.opts.signer()).address,
                  signMessage: async (m: string) => (await this.opts.signer()).signMessage(m),
                },
              });
        this.engine = engine;
        this.engineError = null;
        await this.applySpeedLimits(s);
        void this.checkReach();
        return engine;
      } catch (err) {
        this.engineError = friendlyEngineError((err as Error).message, s);
        throw new Error(this.engineError);
      } finally {
        this.engineStarting = null;
      }
    })();
    return this.engineStarting;
  }

  // ── Reachability ────────────────────────────────────────────────────────
  // Other testers can only download from this Mac if they can connect to it. The
  // engine listens on a LAN address (192.168.x.x), so: ask the router to forward the
  // port (UPnP / NAT-PMP), learn the public IP from the indexers, and have them try
  // to connect back. Seed claims advertise the public address only once it's proven
  // reachable; until then the LAN address still works for testers on the same network.

  /** The "host:port" put in seed claims. */
  private announcedEndpoint(): string | null {
    const local = this.engine?.endpoint() ?? null;
    if (!local || this.opts.settings().advertiseHost) return local;
    if (this.reach.state === "reachable" && this.reach.publicIp && this.reach.port) {
      const host = this.reach.publicIp.includes(":") ? `[${this.reach.publicIp}]` : this.reach.publicIp;
      return `${host}:${this.reach.port}`;
    }
    return local;
  }

  /** Open the router port (once per engine) and test reachability. Concurrent calls share one run. */
  checkReach(): Promise<Reachability> {
    this.reachRun ??= this.runReachCheck().finally(() => {
      this.reachRun = null;
    });
    if (!this.reachTimer) {
      this.reachTimer = setInterval(() => void this.checkReach(), 10 * 60_000);
      this.reachTimer.unref?.();
    }
    return this.reachRun;
  }

  private async runReachCheck(): Promise<Reachability> {
    const local = this.engine?.endpoint();
    const port = local ? Number(local.slice(local.lastIndexOf(":") + 1)) : NaN;
    const lanIp = localIPv4();
    if (!Number.isInteger(port) || port <= 0) {
      this.reach = { state: "unknown", port: null, publicIp: null, lanIp, routerOpened: false, help: null, checkedAt: Date.now() };
      return this.reach;
    }
    const before = this.announcedEndpoint();
    this.reach = { ...this.reach, state: "checking", port, lanIp };

    // Transmission maps its own port; only the built-in engine needs us to ask the router.
    if (!this.portMapping && this.opts.settings().engine.kind !== "transmission") {
      this.portMapping = await openRouterPort(port, { description: "Catalog" });
      this.log(this.portMapping.mapped ? `router opened port ${port}` : `router did not open port ${port} (no UPnP / NAT-PMP)`);
    }
    const routerOpened = Boolean(this.portMapping?.mapped);

    let publicIp: string | null = null;
    let reachable: boolean | null = null;
    const indexer = this.indexer();
    if (indexer) {
      const results = await indexer.reach(port).catch(() => []);
      for (const r of results) {
        if (!r.ok || !r.value) continue;
        if (!isPrivateAddress(r.value.ip)) publicIp ??= r.value.ip;
        reachable = Boolean(reachable) || r.value.reachable;
        if (r.value.reachable && !isPrivateAddress(r.value.ip)) publicIp = r.value.ip;
      }
    }
    publicIp ??= this.portMapping?.externalIp ?? null;

    const state: Reachability["state"] = reachable === null ? "unknown" : reachable && publicIp ? "reachable" : "blocked";
    this.reach = { state, port, publicIp, lanIp, routerOpened, help: state === "blocked" ? routerHelp(port, lanIp) : null, checkedAt: Date.now() };
    // Re-announce straight away when the address others should dial changed.
    if (this.announcedEndpoint() !== before) void this.announce().catch((e: Error) => this.log(`announce: ${e.message}`));
    return this.reach;
  }

  /** Called after Settings are saved: restart the engine if anything it depends on changed. */
  /** Apply the speed limits to direct downloads and the torrent engine. Never throws. */
  async applySpeedLimits(s: Settings = this.opts.settings()): Promise<void> {
    httpDownloadLimiter.setRate(s.downloadLimit ?? 0);
    await this.engine?.setSpeedLimits?.(s.downloadLimit ?? 0, s.uploadLimit ?? 0).catch((err: Error) => console.error(`speed limits: ${err.message}`));
  }

  async applySettings(prev: Settings, next: Settings): Promise<void> {
    if (autoScope(prev) !== autoScope(next)) this.autoApprovalRevision++;
    await this.applySpeedLimits(next);
    this.auto.settingsChanged(prev.autoCatalog, next.autoCatalog);
    this.catalogCache = null;
    this.detailCache.clear();
    const engineKey = (s: Settings) => JSON.stringify([s.engine, s.listenPort, s.advertiseHost, s.dht]);
    if (engineKey(prev) !== engineKey(next) && this.engine) {
      const names = [...this.shares.keys()];
      await this.stopEngine();
      for (const n of names) void this.startSharing(n);
    }
  }

  private async stopEngine() {
    const e = this.engine;
    this.engine = null;
    const mapping = this.portMapping;
    this.portMapping = null;
    await mapping?.close();
    this.reach = { ...this.reach, state: "unknown", routerOpened: false, checkedAt: null };
    for (const s of this.shares.values()) s.infohashes = [];
    this.seedProofs.clear();
    for (const [key, p] of this.peerLog) this.peerLog.set(key, { ...p, connected: false, uploadSpeed: 0 });
    if (e) await e.stop().catch(() => {});
  }

  // ── Sharing ─────────────────────────────────────────────────────────────

  /**
   * The folder that holds the "sha256-<hex>" links files are seeded through. The built-in engine
   * reads this app's own data folder. An outside engine (Transmission) may run with another view
   * of the disk and never sees that folder, so its links go inside the download folder: the one
   * place it must reach anyway, to download.
   */
  private async seedLinkDir(): Promise<string> {
    if (this.opts.settings().engine.kind !== "transmission") return this.ownLinkDir;
    const dir = join(this.downloadDir(), SEED_LINKS_FOLDER);
    try {
      await mkdir(dir, { recursive: true });
      await access(dir, constants.W_OK);
      return dir;
    } catch (err) {
      this.log(`seeding links: can't use ${dir} (${(err as Error).message}); using ${this.ownLinkDir}`);
      return this.ownLinkDir;
    }
  }

  /** A share that failed for a reason that can pass (the engine can't read a folder, is unreachable, the listing isn't indexed yet) is tried again by itself. */
  private scheduleShareRetry(id: string): void {
    if (this.stopped) return;
    const prev = this.shareRetries.get(id);
    if (prev) clearTimeout(prev.timer);
    const attempt = (prev?.attempt ?? 0) + 1;
    const delay = Math.min(SHARE_RETRY_MAX_MS, (this.opts.shareRetryMs ?? SHARE_RETRY_MS) * 2 ** (attempt - 1));
    const timer = setTimeout(() => {
      if (this.stopped || this.shares.get(id)?.state !== "error") return void this.shareRetries.delete(id);
      void this.startSharing(id, true);
    }, delay);
    timer.unref?.();
    this.shareRetries.set(id, { timer, attempt });
  }

  private cancelShareRetry(id: string): void {
    const r = this.shareRetries.get(id);
    if (r) clearTimeout(r.timer);
    this.shareRetries.delete(id);
  }

  private setShareState(name: string, patch: Partial<ShareEntry>) {
    const prev = this.shares.get(name) ?? { state: "off" as ShareState, message: null, filesId: null, infohashes: [] };
    this.shares.set(name, { ...prev, ...patch });
    this.opts.onModelsChanged();
  }

  private sponsors = new SponsorDirectory();

  /** The configured gas sponsor, when it pays for this call on the configured registry. */
  private async sponsorFor(method: SponsoredMethod): Promise<SponsorInfo | null> {
    const s = this.opts.settings();
    if (!s.gasSponsor || !s.registry) return null;
    const info = await this.sponsors.info(s.gasSponsor);
    if (!info?.methods[method] || !sameAddress(info.registry, s.registry)) return null;
    return info;
  }

  async balance(address: string, allowance: bigint = PUBLISH_GAS_ALLOWANCE, method: SponsoredMethod = "publish"): Promise<BalanceInfo> {
    const provider = new JsonRpcProvider(this.opts.settings().rpcUrl, undefined, { staticNetwork: true });
    try {
      const [wei, fee] = await Promise.all([provider.getBalance(address), provider.getFeeData()]);
      const gasPrice = fee.maxFeePerGas ?? fee.gasPrice ?? 0n;
      const enough = wei > 0n && (gasPrice === 0n || wei >= gasPrice * allowance);
      // The sponsor is for wallets that can't pay: one with enough ETH pays its own fee.
      const sponsored = !enough && !!(await this.sponsorFor(method));
      return { address, wei: wei.toString(), eth: formatEther(wei), enoughForPublish: enough, ...(sponsored ? { sponsored: true } : {}) };
    } catch (err) {
      return { address, wei: "0", eth: "0", enoughForPublish: false, error: `Couldn't reach the network: ${(err as Error).message}` };
    } finally {
      provider.destroy();
    }
  }

  /** Work out what a local model id is shared as. */
  private async shareSource(id: string): Promise<ShareSource> {
    await this.recordsLoaded;
    if (id.startsWith("repo:")) {
      const rm = (await this.folderModels(0)).repos.find((m) => m.id === id);
      if (!rm) throw new Error("This model is no longer in its folder.");
      if (rm.incomplete) throw new Error(`Some of its files are missing (${rm.incomplete}).`);
      return { kind: "repo", id, name: rm.name, size: rm.size, upstream: rm.upstream, repo: rm };
    }
    if (id.startsWith("gguf:")) {
      const fm = (await this.folderModels(0)).models.find((m) => m.id === id);
      if (!fm) throw new Error("This file is no longer in its folder.");
      return { kind: "files", id, name: fm.stem, installName: fm.suggestedName, size: fm.size, upstream: fm.upstream ? { hub: "huggingface", ...fm.upstream } : undefined, folder: fm };
    }
    const model = (await listLocalModels(this.root)).find((m) => m.name === id);
    if (!model) throw new Error(`${id} is no longer in Ollama.`);
    const record = this.records.get(id);
    if (record) return { kind: "files", id, name: id, installName: id, size: model.size, upstream: record.upstream, record };
    return { kind: "ollama", id, name: id, size: model.size };
  }

  /** Hashes of a "files" source: free for HF cache and app installs, otherwise hashed once (with progress) and cached. */
  private async filesInputs(src: Extract<ShareSource, { kind: "files" }>): Promise<GgufFileInput[]> {
    if (src.record) return this.recordInputs(src.id, src.record);
    await this.hashCacheLoaded;
    const fm = src.folder!;
    let lastPct = -1;
    return hashModelFiles(fm, this.hashCache, (done, total) => {
      const pct = total ? Math.floor((done / total) * 100) : 100;
      if (pct !== lastPct && !hashesKnown(fm, this.hashCache)) {
        lastPct = pct;
        this.setShareState(src.id, { state: "checking", message: `Checking the files… ${pct}%` });
      }
    });
  }

  /** Hashes of a repository: free for HF cache weights, otherwise hashed once (with progress) and cached. */
  private async repoInputs(src: Extract<ShareSource, { kind: "repo" }>) {
    await this.hashCacheLoaded;
    let lastPct = -1;
    return hashRepoFiles(src.repo, this.hashCache, (done, total) => {
      const pct = total ? Math.floor((done / total) * 100) : 100;
      if (pct !== lastPct && !repoHashesKnown(src.repo, this.hashCache)) {
        lastPct = pct;
        this.setShareState(src.id, { state: "checking", message: `Checking the files… ${pct}%` });
      }
    });
  }

  /**
   * Switch sharing on for one local model. If its content is already in the catalog we
   * just seed (no transaction). Otherwise we publish a signed manifest first, which costs
   * a little gas on Base.
   */
  /**
   * What the model's own source says its licence is, for the publish form: the model card on
   * Hugging Face or ModelScope, or a well-known licence text carried by an Ollama model. Never a
   * guess from the name: when the source doesn't say, the person publishing has to choose.
   */
  async sourceLicense(id: string): Promise<SourceLicenseView> {
    const none: SourceLicenseView = { license: null, from: null };
    const src = await this.shareSource(id).catch(() => null);
    if (!src) return none;
    try {
      const files = (await this.modelFiles(src, false).catch(() => null)) ?? [];
      let up = files.length ? await this.resolveSource(src, files, false).catch(() => null) : null;
      if (!up && src.kind !== "ollama") up = upstreamOf({ upstream: src.upstream ?? (src.kind === "files" ? src.record?.upstream : undefined) });
      // Model files from anywhere: look for these exact files on Hugging Face (found by name, settled by fingerprint), as Verify does.
      if (!up && src.kind === "files" && files.length) {
        const first = src.folder?.files[0];
        const inside = first ? await readGgufInfo(first.realPath).catch(() => null) : null;
        const r = await identifyOnHf(files, searchWords(first?.fileName ?? src.name, inside), { hfToken: this.opts.hfToken?.() }).catch(() => null);
        if (r?.found) {
          await this.rememberSource(files, r.found.upstream);
          up = upstreamOf({ upstream: r.found.upstream });
        }
      }
      if (up?.source === "huggingface" && /^[\w.-]+\/[\w.-]+$/.test(up.repo)) {
        const rev = /^[0-9a-f]{40}$/.test(up.revision) ? `/revision/${up.revision}` : "";
        const res = await fetch(`${HF_ORIGIN}/api/models/${up.repo}${rev}`, { headers: { accept: "application/json", ...hfAuthHeaders(this.opts.hfToken?.()) }, signal: AbortSignal.timeout(10_000) });
        const license = res.ok ? cardLicenseOf(((await res.json()) as { cardData?: { license?: unknown; license_name?: unknown } }).cardData) : undefined;
        return license ? { license, from: `huggingface.co/${up.repo}` } : none;
      }
      if (up?.source === "modelscope") {
        const license = await modelScopeLicense(up.repo).catch(() => null);
        return license ? { license, from: `modelscope.cn/${up.repo}` } : none;
      }
      if (src.kind === "ollama") {
        // An Ollama model carries its licence as text (a layer), not as an identifier.
        const { manifest } = await readOllamaManifest(this.root, parseModelName(src.name));
        const layer = manifest.layers.find((l) => l.mediaType === "application/vnd.ollama.image.license");
        if (layer && layer.size <= 1024 * 1024) {
          const license = licenseFromText(await readFile(blobPath(this.root, layer.digest), "utf8"));
          if (license) return { license, from: up?.source === "ollama" ? `ollama.com/${up.repo}` : "the licence text inside the model" };
        }
      }
    } catch (err) {
      this.log(`licence lookup for ${id}: ${(err as Error).message}`);
    }
    return none;
  }

  /** Original, variant or unofficial for a source: reads the base model a Hugging Face repository declares (kept half an hour). */
  private async standingOf(up: Pick<UpstreamInfo, "source" | "repo">): Promise<SourceStanding> {
    if (up.source !== "huggingface" || !/^[\w.-]+\/[\w.-]+$/.test(up.repo)) return sourceStanding(up);
    const key = up.repo.toLowerCase();
    const hit = this.standingCache.get(key);
    if (hit && Date.now() - hit.at < 30 * 60_000) return hit.standing;
    try {
      const res = await fetch(`${HF_ORIGIN}/api/models/${up.repo}`, { headers: { accept: "application/json", ...hfAuthHeaders(this.opts.hfToken?.()) }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return sourceStanding(up);
      }
      const standing = sourceStanding(up, baseModelOf((await res.json()) as { tags?: unknown }));
      this.standingCache.set(key, { at: Date.now(), standing });
      return standing;
    } catch {
      return sourceStanding(up);
    }
  }
  private standingCache = new Map<string, { at: number; standing: SourceStanding }>();

  /** Ask before the wallet signs a transaction (see CoreOptions.confirmSpend). Throws SpendDeclined on "no". */
  private async confirmSpend(req: Omit<SpendRequest, "chainId" | "title"> & { title: (where: string) => string }): Promise<void> {
    if (!this.opts.confirmSpend) return;
    const chainId = await this.knownChainId().catch(() => null);
    // The title names the chain the indexers report, not always "Base" (a test network, a local chain).
    const ok = await this.opts.confirmSpend({ ...req, title: req.title(chainId !== null ? `on ${chainName(chainId)}` : "on the configured network"), chainId });
    if (!ok) throw new SpendDeclined();
  }

  /** What a confirmation shows for a listing about to be published. */
  private listingConfirm(signed: SignedManifest): Pick<SpendRequest, "subject" | "facts" | "details" | "note"> {
    const b = signed.body;
    const up = upstreamOf(b);
    const bytes = b.files.reduce((n, f) => n + f.size, 0);
    return {
      subject: b.name,
      facts: [
        { label: "Size", value: `${sizeText(bytes)} · ${b.files.length} file${b.files.length === 1 ? "" : "s"}`, hint: `${bytes.toLocaleString("en-US")} bytes` },
        { label: "Licence", value: b.license, hint: "Your statement of the licence" },
        { label: "Source", value: up ? upstreamLabel(up) : "none named" },
      ],
      details: [
        { label: "Files ID", value: b.filesId, mono: true },
        { label: "Listing hash", value: signed.manifestHash, mono: true },
        ...(b.licenseFile ? [{ label: "Licence text (SHA-256)", value: b.licenseFile.sha256, mono: true }] : []),
      ],
      note: "Public and permanent. It can be marked revoked later, never deleted.",
    };
  }

  /** What a confirmation shows for a listing before it is built: the same facts, without the listing's hash. */
  private draftConfirm(name: string, files: ModelFile[], license: string, source: UpstreamInfo | null, filesId: string, licenseSha?: string): Pick<SpendRequest, "subject" | "facts" | "details" | "note"> {
    const bytes = files.reduce((n, f) => n + f.size, 0);
    return {
      subject: name,
      facts: [
        { label: "Size", value: `${sizeText(bytes)} · ${files.length} file${files.length === 1 ? "" : "s"}`, hint: `${bytes.toLocaleString("en-US")} bytes` },
        { label: "Licence", value: license, hint: "Your statement of the licence" },
        { label: "Source", value: source ? upstreamLabel(source) : "none named" },
      ],
      details: [{ label: "Files ID", value: filesId, mono: true }, ...(licenseSha ? [{ label: "Licence text (SHA-256)", value: licenseSha, mono: true }] : [])],
      note: "Public and permanent. It can be marked revoked later, never deleted.",
    };
  }

  /**
   * Who pays a publish: the sponsor when it covers this listing, else the wallet. `confirm` asks the
   * person (attended only) with the cost it will have; a sponsor that declines after that is
   * followed by a second question with the wallet paying. A wallet without ETH stops with NoGasError.
   */
  private publishFees(
    sponsor: SponsorInfo | null,
    ownFunds: boolean,
    confirm: ((signed: SignedManifest, sponsoredBy: string | undefined) => Promise<void>) | null,
  ): { beforeSend: (signed: SignedManifest) => Promise<void>; fees: (signed: SignedManifest) => FeePlan } {
    const covers = (signed: SignedManifest) => !!sponsor && toUtf8Bytes(JSON.stringify(signed)).length <= sponsor.maxManifestBytes;
    return {
      beforeSend: async (signed) => {
        const sponsored = covers(signed);
        if (!sponsored && !ownFunds) throw new NoGasError();
        await confirm?.(signed, sponsored ? sponsorHost(sponsor!) : undefined);
      },
      fees: (signed) => ({
        sponsor: covers(signed) ? sponsor : null,
        log: (m) => this.log(`gas sponsor: ${m}`),
        beforeSelfPay: async (declined) => {
          if (!covers(signed)) return;
          // The sponsor saw ETH enough for this transaction: pay it, though the app's allowance is larger.
          if (!ownFunds && declined?.code !== WALLET_CAN_PAY) throw new NoGasError();
          await confirm?.(signed, undefined);
        },
      }),
    };
  }

  private sharing = new Set<string>();

  /** Share a local model. Idempotent: a second call while one is running does nothing, and a listing this wallet already published is reused, never published again. */
  async share(id: string, license?: string, unattended = false): Promise<void> {
    if (this.sharing.has(id)) return;
    this.sharing.add(id);
    try {
      await this.shareOnce(id, license, unattended);
    } finally {
      this.sharing.delete(id);
    }
  }

  /** `unattended`: Auto Catalog publishing; switching it on was the person's consent, so nothing is asked. */
  private async shareOnce(id: string, license?: string, unattended = false): Promise<void> {
    const revision = this.autoApprovalRevision;
    const src = await this.shareSource(id);
    const indexer = this.indexer();
    if (!indexer) throw new Error("Add at least one indexer in Settings first, so other people can find what you share.");
    this.setShareState(id, { state: "checking", message: "Checking the catalog…" });
    let filesIds: string[];
    let inputs: GgufFileInput[] | null = null;
    let repoInputs: Awaited<ReturnType<typeof hashRepoFiles>> | null = null;
    if (src.kind === "ollama") {
      const ident = await this.identify(src.name, src.size);
      if (!ident.filesId) throw new Error(ident.notShareable ?? "This model can't be shared.");
      filesIds = [ident.filesId, ...(ident.ggufFilesId ? [ident.ggufFilesId] : [])];
    } else if (src.kind === "repo") {
      repoInputs = await this.repoInputs(src);
      filesIds = [computeFilesId(repoInputs.map((f) => ({ sha256: f.sha256!, size: f.size })))];
      this.setShareState(id, { state: "checking", message: "Checking the catalog…" });
    } else {
      inputs = await this.filesInputs(src);
      filesIds = [computeFilesId(inputs.map((f) => ({ sha256: f.sha256!, size: f.size })))];
      this.setShareState(id, { state: "checking", message: "Checking the catalog…" });
    }
    this.setShareState(id, { filesId: filesIds[0]! });
    this.catalogCache = null;
    await this.ownListingsLoaded;
    let known = false;
    // Listed by an indexer, or published from here a moment ago and not read by them yet.
    for (const f of filesIds) if (this.ownListings.has(f.toLowerCase()) || (await indexer.model(f).catch(() => null))) known = true;
    if (!known) {
      const s = this.opts.settings();
      if (!s.registry) {
        this.setShareState(id, { state: "error", message: "This model is new to the network, and publishing isn't set up yet (no registry address in Settings)." });
        return;
      }
      // The licence is the publisher's own statement, signed and permanent: never defaulted, never guessed.
      if (!license || !license.trim() || hasUnsafeText(license)) {
        this.setShareState(id, { state: "error", message: "Choose the licence these files were released under first. It is your statement, signed and permanent." });
        return;
      }
      const wallet = await this.opts.signer();
      const bal = await this.balance(wallet.address);
      if (!bal.enoughForPublish && !bal.sponsored) {
        this.setShareState(id, {
          state: "needs-gas",
          message: bal.error ?? "This model is new to the network. Publishing it needs a tiny amount of ETH on Base to pay the network fee.",
        });
        return;
      }
      const sponsor = bal.sponsored ? await this.sponsorFor("publish") : null;
      // The official source: remembered from the download, or found from where it sits and checked file by file.
      this.setShareState(id, { state: "checking", message: "Checking where it comes from…" });
      const files =
        src.kind === "files"
          ? inputs!.map((f) => ({ path: f.fileName, sha256: f.sha256!, size: f.size, mediaType: f.mediaType }))
          : src.kind === "repo"
            ? repoInputs!.map((f) => ({ path: f.path, sha256: f.sha256!, size: f.size, mediaType: "" }))
            : ((await this.modelFiles(src, false)) ?? []);
      const source = await this.resolveSource(src, files, true);
      if (source) this.log(`${id}: matches ${upstreamLabel(source)}`);
      // Plain GGUF files carry no licence text: pin the source's own, by hash, when it has one.
      const licenseFile = src.kind === "files" && source ? await sourceLicenseFile(source, { hfToken: this.opts.hfToken?.() }) : null;
      const name = src.kind === "files" ? src.installName : src.name;
      const provider = new JsonRpcProvider(s.rpcUrl, undefined, { staticNetwork: true });
      try {
        const signer = (unattended
          ? new AutoPublishSigner(wallet.connect(provider), s, () => {
              // A pause followed by restarting with identical limits must still retire this signer.
              if (revision !== this.autoApprovalRevision) throw new Error("Auto Catalog approval changed.");
              return this.opts.settings();
            })
          : new NonceManager(wallet.connect(provider))) as unknown as Signer;
        // Ask first, from what is already known, and build the torrents after: building them reads every
        // byte of the model, which takes minutes on a slow disk. The answer covers who pays as asked;
        // if that changes once the listing is signed (the sponsor won't take it), the person is asked again.
        let approved: { sponsoredBy: string | undefined } | null = null;
        if (!unattended) {
          const sponsoredBy = sponsor ? sponsorHost(sponsor) : undefined;
          this.setShareState(id, { state: "checking", message: "Waiting for you to confirm…" });
          await this.confirmSpend({
            kind: "publish",
            title: (where) => `Publish "${name}" ${where}?`,
            ...this.draftConfirm(name, files, license, source, filesIds[0]!, licenseFile?.sha256),
            feeWei: sponsoredBy ? null : await estimateRegistryFee(s.registry, signer, "publish", draftPublishArgs(filesIds[0]!, files)),
            from: wallet.address,
            registry: s.registry,
            ...(sponsoredBy ? { sponsoredBy } : {}),
          });
          approved = { sponsoredBy };
        }
        this.setShareState(id, { state: "publishing", message: "Preparing the files… this can take a few minutes for a large model." });
        const paying = this.publishFees(sponsor, bal.enoughForPublish, async (signed, sponsoredBy) => {
          this.setShareState(id, { state: "publishing", message: "Publishing to the network…" });
          if (unattended || approved?.sponsoredBy === sponsoredBy) return;
          await this.confirmSpend({ kind: "publish", title: (where) => `Publish "${signed.body.name}" ${where}?`, ...this.listingConfirm(signed), feeWei: sponsoredBy ? null : await estimateRegistryFee(s.registry, signer, "publish", publishArgs(signed)), from: wallet.address, registry: s.registry, ...(sponsoredBy ? { sponsoredBy } : {}) });
        });
        const r = await publishModel({
          root: this.root,
          name,
          signer,
          registry: s.registry,
          indexer,
          license,
          ...(licenseFile ? { licenseFile: { sha256: licenseFile.sha256, size: licenseFile.size } } : {}),
          upstream: src.kind !== "repo" ? toGgufUpstream(source) : undefined,
          fast: true,
          uploadTimeoutMs: 90_000,
          beforeSend: paying.beforeSend,
          fees: paying.fees,
          ...(src.kind === "files" ? { gguf: { files: inputs!, linkDir: await this.seedLinkDir() } } : {}),
          ...(src.kind === "repo" ? { repo: { files: repoInputs!, linkDir: await this.seedLinkDir(), upstream: toRepoUpstream(source) } } : {}),
        });
        this.log(r.reused ? `${src.name} was already published by this wallet${r.txHash ? ` (tx ${r.txHash})` : ""}; nothing sent` : `published ${src.name} tx ${r.txHash}${r.sponsored ? " (fee paid by the gas sponsor)" : ""}`);
        // Sharing starts from this signed listing at once; the indexers list it once Base has finalised the block.
        this.ownListings.set(r.signed.body.filesId.toLowerCase(), { signed: r.signed, at: Date.now() });
        await this.saveOwnListings().catch((e: Error) => this.log(`saving own listings: ${e.message}`));
        const chain = await this.sendChainId(provider);
        if (r.txHash) this.setShareState(id, { sentTx: txView(chain, { txHash: r.txHash }) });
      } catch (err) {
        if (err instanceof NoGasError) {
          this.setShareState(id, { state: "needs-gas", message: "This model is new to the network. Publishing it needs a tiny amount of ETH on Base to pay the network fee." });
          return;
        }
        this.setShareState(id, { state: "error", message: err instanceof SpendDeclined || err instanceof SpendUnanswered ? `Not published. ${err.message}` : `Publishing failed: ${shortError(err)}` });
        return;
      } finally {
        provider.destroy();
      }
    }
    await this.startSharing(id);
  }

  private setSourceState(id: string, state: "publishing" | "done" | "error", message: string | null, tx: ChainTxView | null = null): void {
    this.sourceStates.set(id, { state, message, tx });
    this.opts.onModelsChanged();
  }

  /**
   * "Add its official source": the model is already listed, unverified, and its files match a known
   * release. Publish one more signed manifest for the same files, with the same name and licence as
   * the listing shows, now naming that release, from this app's wallet. Name and licence can't be
   * changed this way (the catalog keeps taking them from the earliest manifest); only the files
   * become checkable, and so verified for everyone once the upstream confirms them.
   * Progress and errors arrive through the model list (sourceState / sourceMessage).
   */
  async addSource(id: string): Promise<void> {
    if (this.sourceStates.get(id)?.state === "publishing") return;
    // A model that isn't here (any more) is the caller's mistake, not progress to show on a row: throw.
    const src = await this.shareSource(id);
    this.setSourceState(id, "publishing", "Checking its files against the official release…");
    let sentTx: ChainTxView | null = null;
    try {
      const indexer = this.indexer();
      if (!indexer) throw new Error("Add an indexer in Settings first.");
      const s = this.opts.settings();
      if (!s.registry) throw new Error("Publishing isn't set up: there's no registry address in Settings.");
      let inputs: GgufFileInput[] | null = null;
      let repoInputs: Awaited<ReturnType<typeof hashRepoFiles>> | null = null;
      let filesIds: string[];
      if (src.kind === "ollama") {
        const ident = await this.identify(src.name, src.size);
        if (!ident.filesId) throw new Error(ident.notShareable ?? "This model can't be shared.");
        filesIds = [ident.filesId];
      } else if (src.kind === "repo") {
        repoInputs = await this.repoInputs(src);
        filesIds = [computeFilesId(repoInputs.map((f) => ({ sha256: f.sha256!, size: f.size })))];
      } else {
        inputs = await this.filesInputs(src);
        filesIds = [computeFilesId(inputs.map((f) => ({ sha256: f.sha256!, size: f.size })))];
      }
      const files = (await this.modelFiles(src, true)) ?? [];
      const source = await this.resolveSource(src, files, true);
      if (!source) throw new Error("Its files couldn't be matched to an official release, so there's no source to add.");
      const filesId = filesIds[0]!;
      const fetched = await indexer.model(filesId).catch(() => {
        throw new Error(INDEXER_UNREACHABLE);
      });
      if (!fetched) throw new Error("The indexer doesn't list this model yet, so there's no listing to add a source to. If you just published it, try again in a few minutes.");
      this.detailCache.set(filesId.toLowerCase(), { at: Date.now(), detail: fetched });
      const set = verifiedSet(fetched, filesId);
      const a = assess(fetched, filesId, this.trusted());
      if (!a.manifest) throw new Error("None of this model's signed manifests check out.");
      if (a.revoked) throw new Error("Its publisher revoked it.");
      const named = upstreamManifest(set, a.manifest);
      if (named && upstreamOf(named.body)) throw new Error(`Its listing already names a source (${upstreamLabel(upstreamOf(named.body)!)}).`);
      const canon = a.manifest.body;
      if (canon.kind !== src.kind) throw new Error(`The listing is ${canon.kind === "ollama" ? "an Ollama model" : canon.kind === "repo" ? "a repository" : "plain GGUF files"}, and this copy is stored differently, so it can't republish it.`);
      const wallet = await this.opts.signer();
      const bal = await this.balance(wallet.address);
      if (!bal.enoughForPublish && !bal.sponsored) throw new Error(bal.error ?? noGasMessage(wallet.address, "Publishing"));
      const sponsor = bal.sponsored ? await this.sponsorFor("publish") : null;
      const licenseFile = src.kind === "files" ? await sourceLicenseFile(source, { hfToken: this.opts.hfToken?.() }) : null;
      this.setSourceState(id, "publishing", `Publishing the same files with their source, ${upstreamLabel(source)}… this can take a minute.`);
      const provider = new JsonRpcProvider(s.rpcUrl, undefined, { staticNetwork: true });
      try {
        const signer = new NonceManager(wallet.connect(provider)) as unknown as Signer;
        const paying = this.publishFees(sponsor, bal.enoughForPublish, async (signed, sponsoredBy) =>
          this.confirmSpend({ kind: "source", title: (where) => `Publish the source of "${signed.body.name}" ${where}?`, ...this.listingConfirm(signed), feeWei: sponsoredBy ? null : await estimateRegistryFee(s.registry, signer, "publish", publishArgs(signed)), from: wallet.address, registry: s.registry, ...(sponsoredBy ? { sponsoredBy } : {}) }),
        );
        const r = await publishModel({
          root: this.root,
          // Same name and licence as the listing shows.
          name: src.kind === "ollama" ? src.name : canon.name,
          nameAs: canon.name,
          signer,
          registry: s.registry,
          indexer,
          license: canon.license,
          ...(licenseFile ? { licenseFile: { sha256: licenseFile.sha256, size: licenseFile.size } } : {}),
          // The same torrents as the listing it adds to, so everyone sharing these files stays in one swarm.
          torrentFormat: formatOf(canon.files.find((f) => f.torrent)?.torrent),
          upstream: src.kind !== "repo" ? toGgufUpstream(source) : undefined,
          fast: true,
          uploadTimeoutMs: 90_000,
          beforeSend: paying.beforeSend,
          fees: paying.fees,
          ...(src.kind === "files" ? { gguf: { files: inputs!, linkDir: await this.seedLinkDir() } } : {}),
          ...(src.kind === "repo" ? { repo: { files: repoInputs!, linkDir: await this.seedLinkDir(), upstream: toRepoUpstream(source) } } : {}),
        });
        if (r.signed.body.filesId.toLowerCase() !== filesId.toLowerCase()) throw new Error("The files changed while publishing.");
        this.log(`added source ${upstreamLabel(source)} to ${canon.name}: tx ${r.txHash}`);
        sentTx = txView(await this.sendChainId(provider), { txHash: r.txHash });
      } finally {
        provider.destroy();
      }
      this.catalogCache = null;
      this.detailCache.delete(filesId.toLowerCase());
      this.upstreamChecks.delete((this.upstreamHashByFiles.get(filesId.toLowerCase()) ?? "").toLowerCase());
      this.upstreamHashByFiles.delete(filesId.toLowerCase());
      this.setSourceState(id, "done", `Published with its official source, ${upstreamLabel(source)}. It shows as verified once the indexer has it (about a minute).`, sentTx);
    } catch (err) {
      this.setSourceState(id, "error", err instanceof NoGasError ? noGasMessage(undefined, "Publishing") : friendlyChainError(err, undefined, "Publishing"));
    }
  }

  /**
   * Vouch for a listing: an on-chain attestation from this app's wallet that these exact files
   * match it. It makes the model verified for people who trust this wallet's address, and counts
   * for nothing for anyone else. Progress arrives through onVouch; throws a plain message.
   */
  async vouch(filesId: string, manifestHash: string): Promise<{ txHash: string }> {
    const key = manifestHash.toLowerCase();
    const emit = (phase: VouchStatus["phase"], extra: Partial<VouchStatus> = {}) => this.opts.onVouch?.({ filesId, manifestHash: key, phase, ...extra });
    if (this.vouching.has(key)) throw new Error("Already sending this vouch.");
    this.vouching.add(key);
    let me = "";
    try {
      emit("checking");
      const s = this.opts.settings();
      if (!s.registry) throw new Error("Vouching isn't set up: there's no registry address in Settings.");
      const indexer = this.indexer();
      if (!indexer) throw new Error("Add an indexer in Settings first.");
      const detail = await indexer.model(filesId).catch(() => {
        throw new Error(INDEXER_UNREACHABLE);
      });
      if (!detail) throw new Error("The indexer doesn't list this model, so there's nothing to vouch for. If it was just published, try again in a few minutes.");
      this.detailCache.set(filesId.toLowerCase(), { at: Date.now(), detail });
      const set = verifiedSet(detail, filesId);
      const m = set.manifests.find((x) => x.manifestHash.toLowerCase() === key);
      if (!m) throw new Error("That listing's signature doesn't check out, so it can't be vouched for.");
      if (set.revoked.has(key)) throw new Error("Its publisher revoked this listing.");
      const wallet = await this.opts.signer();
      me = getAddress(wallet.address);
      await this.vouchesLoaded;
      const summary = detail.entry.manifests?.find((x) => x.manifestHash.toLowerCase() === key);
      if (sameAddress(m.body.publisher, me)) throw new Error("This app's wallet published it, which already counts as a vouch.");
      if (summary?.attesters.some((a) => sameAddress(a, me)) || this.myVouches.has(key)) throw new Error("This app's wallet already vouched for it.");
      const bal = await this.balance(me, ATTEST_GAS_ALLOWANCE, "attest");
      if (bal.error) throw new Error(bal.error);
      if (!bal.enoughForPublish && !bal.sponsored) throw new Error(noGasMessage(me));
      const sponsor = bal.sponsored ? await this.sponsorFor("attest") : null;
      emit("sending");
      const provider = new JsonRpcProvider(s.rpcUrl, undefined, { staticNetwork: true });
      try {
        const signer = new NonceManager(wallet.connect(provider)) as unknown as Signer;
        const confirmVouch = async (sponsoredBy: string | undefined) => this.confirmSpend({
          kind: "vouch",
          title: (where) => `Vouch for "${m.body.name}" ${where}?`,
          subject: m.body.name,
          facts: [
            { label: "Licence", value: m.body.license, hint: "The publisher's statement of the licence" },
            { label: "Publisher", value: m.body.publisher, mono: true },
          ],
          details: [
            { label: "Files ID", value: m.body.filesId, mono: true },
            { label: "Listing hash", value: m.manifestHash, mono: true },
          ],
          note: "Your address states that these exact files match this listing. Public and permanent.",
          feeWei: sponsoredBy ? null : await estimateRegistryFee(s.registry, signer, "attest", [m.body.filesId, m.manifestHash]),
          from: me,
          registry: s.registry,
          ...(sponsoredBy ? { sponsoredBy } : {}),
        });
        await confirmVouch(sponsor ? sponsorHost(sponsor) : undefined);
        const receipt = await sendRegistryCall(s.registry, signer, "attest", [m.body.filesId, m.manifestHash], {
          sponsor,
          log: (msg) => this.log(`gas sponsor: ${msg}`),
          onSent: (txHash) => emit("confirming", { txHash }),
          beforeSelfPay: async (declined) => {
            if (!sponsor) return;
            if (!bal.enoughForPublish && declined?.code !== WALLET_CAN_PAY) throw new Error(noGasMessage(me));
            await confirmVouch(undefined);
          },
        });
        this.myVouches.set(key, { filesId: filesId.toLowerCase(), manifestHash: key, txHash: receipt.hash, at: Date.now() });
        await this.saveVouches().catch((e: Error) => this.log(`saving vouches: ${e.message}`));
        this.catalogCache = null;
        this.detailCache.delete(filesId.toLowerCase());
        this.log(`vouched for ${m.body.name} (${key}): tx ${receipt.hash}`);
        emit("done", { txHash: receipt.hash, txUrl: explorerUrl(await this.sendChainId(provider), "tx", receipt.hash) });
        return { txHash: receipt.hash };
      } finally {
        provider.destroy();
      }
    } catch (err) {
      const message = friendlyChainError(err, me || undefined);
      emit("error", { message });
      throw new Error(message);
    } finally {
      this.vouching.delete(key);
    }
  }

  /** Seed one model that the catalog already knows, in place (Ollama blobs, or the folder through links). */
  private async startSharing(id: string, retry = false): Promise<void> {
    const real = this.indexer();
    if (!real) return;
    // Paused: the model stays switched on and waits. Nothing is checked, linked or uploaded until sharing is resumed.
    if (this.opts.settings().sharingPaused) {
      this.cancelShareRetry(id);
      this.setShareState(id, { state: "paused", message: null, infohashes: [], retrying: false });
      return;
    }
    // A try the person asked for starts the waiting times over; an automatic one keeps counting.
    if (!retry) this.cancelShareRetry(id);
    await this.ownListingsLoaded;
    const { api: indexer, local } = this.withOwnListings(real);
    this.setShareState(id, { state: "starting", message: "Starting to share…", retrying: false });
    try {
      const engine = await this.getEngine();
      const src = await this.shareSource(id);
      let seedable: SeedableModel | null;
      if (src.kind === "repo") {
        await this.hashCacheLoaded;
        seedable = await seedableRepo(src.repo, this.hashCache, indexer, await this.seedLinkDir(), (m) => this.log(m));
      } else if (src.kind === "files" && src.folder) {
        seedable = await seedableFiles(id, await this.filesInputs(src), indexer, await this.seedLinkDir(), (m) => this.log(m));
      } else {
        seedable = await seedableOllamaModel(this.root, src.name, indexer, (m) => this.log(m));
      }
      if (!seedable) {
        this.scheduleShareRetry(id);
        this.setShareState(id, { state: "error", message: "The network doesn't list this model yet.", retrying: true });
        return;
      }
      const infohashes: string[] = [];
      const seeded = new Set<string>();
      for (const f of seedable.files) {
        const dir = seedable.dirs.get(f.sha256)!;
        // A file can be listed with more than one torrent (an older listing's and a newer one's).
        // The first is the one this model is shared by; the others are joined when they can be.
        const extra = seeded.has(f.sha256);
        try {
          const buf = await torrentForFile(dir, f, indexer);
          await engine.seed(buf, dir);
          const ih = (await readTorrent(buf)).infohash;
          infohashes.push(ih);
          this.torrentFiles.set(ih, buf);
          seeded.add(f.sha256);
        } catch (err) {
          if (!extra) throw err;
          this.log(`${id}: couldn't also join another listing's torrent for ${f.path}: ${(err as Error).message}`);
        }
      }
      // Seeded from a listing published here that the indexers haven't read yet: say so, and keep sharing.
      const waiting = local.has(seedable.filesId.toLowerCase());
      this.cancelShareRetry(id);
      this.setShareState(id, { state: "sharing", message: waiting ? WAITING_FOR_FINALITY : null, filesId: seedable.filesId, infohashes });
      if (waiting) this.watchListing(id, seedable.filesId);
      await this.announce();
      this.ensureAnnounceLoop();
    } catch (err) {
      // Still switched on: the cause (a folder the engine can't see, an engine that isn't running) can be fixed without touching this app.
      this.scheduleShareRetry(id);
      this.setShareState(id, { state: "error", message: friendlyEngineError(shortError(err), this.opts.settings()), retrying: true });
    }
  }

  private async saveOwnListings(): Promise<void> {
    await mkdir(this.opts.dataDir, { recursive: true });
    await writeFileAtomic(this.ownListingsFile, JSON.stringify(Object.fromEntries(this.ownListings), null, 2));
  }

  /**
   * The indexers, plus the listings this app published that they don't list yet: a lookup they
   * can't answer falls back to the signed manifest built here (`local` records which did).
   */
  private withOwnListings(real: IndexerClient): { api: IndexerApi; local: Set<string> } {
    const local = new Set<string>();
    const api: IndexerApi = {
      urls: real.urls,
      health: () => real.health(),
      catalog: (q) => real.catalog(q),
      model: async (filesId) => {
        let failure: unknown = null;
        const listed = await real.model(filesId).catch((err: unknown) => {
          failure = err;
          return null;
        });
        if (listed) return listed;
        const own = this.ownListings.get(filesId.toLowerCase());
        if (!own) {
          if (failure) throw failure;
          return null;
        }
        local.add(filesId.toLowerCase());
        return ownListingDetail(own.signed);
      },
      torrent: (infohash) => real.torrent(infohash),
      postTorrent: (t) => real.postTorrent(t),
      postSeeds: (claim, tokenFor) => real.postSeeds(claim, tokenFor),
      points: () => real.points(),
      challenges: (limit) => real.challenges(limit),
      files: (sha256) => real.files(sha256),
    };
    return { api, local };
  }

  /**
   * A model is being shared from a listing published here that the indexers don't list yet.
   * Ask them now and then; once one lists it, drop the note and announce again (seed claims and
   * .torrent files are only accepted for listings an indexer knows). Sharing never stops for this.
   */
  private watchListing(id: string, filesId: string): void {
    const key = filesId.toLowerCase();
    const old = this.listingWatchers.get(id);
    if (old) clearTimeout(old);
    const started = Date.now();
    const poll = this.opts.listingPollMs ?? 10_000;
    const tick = async () => {
      this.listingWatchers.delete(id);
      const share = this.shares.get(id);
      if (this.stopped || !share || share.state !== "sharing" || share.filesId?.toLowerCase() !== key) return;
      const listed = await this.indexer()?.model(filesId).catch(() => null);
      const now = this.shares.get(id);
      if (this.stopped || !now || now.state !== "sharing" || now.filesId?.toLowerCase() !== key) return;
      if (listed) {
        this.ownListings.delete(key);
        await this.saveOwnListings().catch(() => undefined);
        this.catalogCache = null;
        this.detailCache.delete(key);
        this.setShareState(id, { message: null });
        this.log(`${id}: listed by the indexer`);
        this.announceRound = 0; // send the .torrent files again, now that the indexer accepts them
        await this.announce().catch((e: Error) => this.log(`announce: ${e.message}`));
        return;
      }
      const late = Date.now() - started > LISTING_WAIT_MS;
      if (late && now.message !== STILL_WAITING_FOR_INDEXER) this.setShareState(id, { message: STILL_WAITING_FOR_INDEXER });
      schedule(late ? Math.max(poll, 30_000) : poll);
    };
    const schedule = (ms: number) => {
      const t = setTimeout(() => void tick(), ms);
      t.unref?.();
      this.listingWatchers.set(id, t);
    };
    schedule(poll);
  }

  async unshare(name: string): Promise<void> {
    const entry = this.shares.get(name);
    this.shares.delete(name);
    this.cancelShareRetry(name);
    const watcher = this.listingWatchers.get(name);
    if (watcher) clearTimeout(watcher);
    this.listingWatchers.delete(name);
    if (entry && this.engine) {
      const stillUsed = new Set([...this.shares.values()].flatMap((s) => s.infohashes));
      for (const h of entry.infohashes) if (!stillUsed.has(h)) await this.engine.remove(h).catch(() => {});
    }
    this.opts.onModelsChanged();
  }

  /** Room left on the disk a download to `target` would land on (the folder may not exist yet). */
  async freeSpace(target: GetTarget): Promise<FreeSpace | null> {
    let dir = target === "halo" ? this.downloadDir() : target === "ollama" ? this.root : target === "hf-cache" ? hfHubCache() : null;
    if (!dir) return null;
    while (!(await stat(dir).catch(() => null)) && dirname(dir) !== dir) dir = dirname(dir);
    const fsInfo = await statfs(dir).catch(() => null);
    if (!fsInfo) return null;
    return { free: fsInfo.bavail * fsInfo.bsize, volume: diskName(await realpath(dir).catch(() => dir)) };
  }

  /**
   * The size of the library and the room on the disks it is on. Every model file is counted once,
   * by where its bytes really are: an Ollama layer two models share, or a Hugging Face cache file
   * two snapshots link to, is one file. The disk the download folder is on is always listed, so
   * the free space shows before there is any model.
   */
  async storage(): Promise<StorageView> {
    const files = new Map<string, number>(); // real path → bytes
    for (const m of await listLocalModels(this.root).catch(() => [])) {
      const man = await readOllamaManifest(this.root, m.ref).then((r) => r.manifest, () => null);
      for (const l of man ? [man.config, ...man.layers] : []) files.set(blobPath(this.root, l.digest), l.size);
    }
    const scan = await this.folderModels().catch(() => ({ models: [], repos: [] }));
    for (const fm of scan.models) for (const f of fm.files) files.set(f.realPath, f.size);
    for (const rm of scan.repos) for (const f of rm.files) files.set(f.realPath, f.size);

    const disks = new Map<number, StorageDisk>();
    const diskOf = async (path: string): Promise<StorageDisk | null> => {
      const st = await stat(path).catch(() => null);
      if (!st) return null;
      let d = disks.get(st.dev);
      if (!d) {
        const fsInfo = await statfs(path).catch(() => null);
        if (!fsInfo) return null;
        const total = fsInfo.blocks * fsInfo.bsize;
        const free = fsInfo.bavail * fsInfo.bsize;
        const real = await realpath(path).catch(() => path);
        d = { volume: diskName(real), path: tilde(st.isDirectory() ? path : dirname(path)), total, free, models: 0, other: 0 };
        disks.set(st.dev, d);
      }
      return d;
    };
    // The download folder's disk first: it is where new models land.
    // (The folder may not exist yet: its nearest folder that does is on the same disk.)
    let home = this.downloadDir();
    while (!(await stat(home).catch(() => null)) && dirname(home) !== home) home = dirname(home);
    await diskOf(home);
    let libraryBytes = 0;
    for (const [path, size] of files) {
      const d = await diskOf(path);
      if (!d) continue; // the file is gone
      d.models += size;
      libraryBytes += size;
    }
    for (const d of disks.values()) d.other = Math.max(0, d.total - d.free - d.models);
    return { libraryBytes, disks: [...disks.values()] };
  }

  /**
   * What deleting a local model would remove (see remove.ts): made the same way for the question
   * the person is asked and for the removal itself.
   */
  private async removalPlanFor(id: string): Promise<{ name: string; where: string; plan: RemovalPlan }> {
    await this.recordsLoaded;
    await this.hashCacheLoaded;
    const s = this.opts.settings();
    const folders = [this.downloadDir(), ...s.modelFolders];
    const linkDirs = (realPath: string) => [this.ownLinkDir, join(this.downloadDir(), SEED_LINKS_FOLDER), driveLinkDir(realPath)];
    if (id.startsWith("gguf:") || id.startsWith("repo:")) {
      const scan = await this.folderModels(0);
      const fm = id.startsWith("gguf:") ? scan.models.find((m) => m.id === id) : undefined;
      const rm = id.startsWith("repo:") ? scan.repos.find((m) => m.id === id) : undefined;
      if (!fm && !rm) throw new Error("This model is no longer in its folder.");
      const files = fm
        ? fm.files.map((f) => ({ path: f.path, realPath: f.realPath, size: f.size, sha256: f.sha256 ?? this.hashCache.get(f) }))
        : rm!.files.map((f) => ({ path: f.diskPath, realPath: f.realPath, size: f.size, sha256: f.sha256 ?? this.hashCache.get(f) }));
      const dir = fm ? fm.dir : rm!.dir;
      const plan = await planFileRemoval(files, folders, [join(dir, SOURCE_NOTE)]);
      for (const f of files) plan.links.push(...(await seedingLinksOf(f.realPath, f.sha256, linkDirs(f.realPath))));
      return { name: fm ? fm.stem : rm!.name, where: tilde(dir), plan };
    }
    if (!(await listLocalModels(this.root)).some((m) => m.name === id)) throw new Error(`${id} is no longer in Ollama.`);
    const plan = await planOllamaRemoval(this.root, id);
    for (const f of plan.remove) {
      const sha = /sha256-([0-9a-f]{64})$/.exec(f.path)?.[1] ?? null;
      plan.links.push(...(await seedingLinksOf(f.path, sha, linkDirs(f.path))));
    }
    return { name: id, where: `Ollama (${tilde(this.root)})`, plan };
  }

  /** What deleting a local model would do, in the words shown before it happens. */
  async removalSummary(id: string): Promise<ModelRemovalView> {
    const { name, where, plan } = await this.removalPlanFor(id);
    const share = this.shares.get(id);
    return {
      id,
      name,
      where,
      files: plan.remove.filter((f) => f.bytes > 0).length || plan.remove.length,
      bytes: planBytes(plan),
      kept: plan.kept.map((k) => `${k.path.replace(/^.*[\\/]/, "")}: ${k.why}`).slice(0, 6),
      sharing: !!share && share.state !== "off",
    };
  }

  /**
   * Delete a local model: stop sharing it, remove its files (the host decides how: to the Trash on
   * a Mac, for good on a server), and forget what was remembered about it. Its listing, if it has
   * one, stays in the catalog: listings are permanent, and other people who hold the files can keep sharing them.
   */
  async removeModel(id: string, removeFile: (path: string) => Promise<void>): Promise<{ removed: number; bytes: number }> {
    const { plan } = await this.removalPlanFor(id);
    await this.unshare(id);
    this.verdicts.delete(id);
    const done = await executeRemoval(plan, removeFile);
    if (this.records.delete(id)) await this.saveRecords().catch((e: Error) => this.log(`saving install records: ${e.message}`));
    this.folderScan = null;
    this.log(`removed ${id}: ${done.removed} files, ${done.bytes} bytes`);
    this.opts.onModelsChanged();
    return done;
  }

  /** Resume sharing for the models switched on in a previous session (catalog models only: no gas spent at startup). */
  /**
   * Start sharing again what was shared before. One model at a time, so starting many doesn't pile
   * every file check and indexer call into the same moment; a model that takes long doesn't hold
   * the rest for more than a few seconds.
   */
  async restore(names: string[]): Promise<void> {
    for (const n of names) {
      const started = this.startSharing(n).catch(() => undefined);
      await Promise.race([started, new Promise((r) => setTimeout(r, 6000).unref?.())]);
    }
  }

  private ensureAnnounceLoop() {
    if (this.announceTimer) return;
    this.announceTimer = setInterval(() => void this.announce().catch((e: Error) => this.log(`announce: ${e.message}`)), SEED_CLAIM_INTERVAL_MS);
    this.announceTimer.unref?.();
  }

  private async announce(): Promise<void> {
    const indexer = this.indexer();
    const endpoint = this.announcedEndpoint();
    const infohashes = [...new Set([...this.shares.values()].flatMap((s) => (s.state === "sharing" ? s.infohashes : [])))];
    if (!indexer || !endpoint || infohashes.length === 0) return;
    const signer = (await this.opts.signer()) as unknown as Signer;
    for (const claim of await buildSeedClaims(signer, endpoint, infohashes)) {
      for (const r of await indexer.postSeeds(claim, (url) => this.engine?.proofToken?.(url))) {
        if (!r.ok) this.log(`seed claim to ${r.url} failed: ${r.error}`);
        // Whether that indexer could confirm the announced address belongs to this wallet: only then is this app counted as a seeder.
        else if (r.value?.accepted.length && r.value.proof) this.seedProofs.set(r.url, r.value.proof);
      }
    }
    // Hand indexers the .torrent metadata of what we seed (only metadata, never the files), so
    // magnet and .torrent downloads from the catalog page can start without waiting on peers.
    // Sent on the first round and then every few rounds, because an indexer can restart empty.
    if (this.announceRound++ % TORRENT_RESEND_ROUNDS === 0) {
      for (const ih of infohashes) {
        const buf = this.torrentFiles.get(ih);
        if (!buf) continue;
        for (const r of await indexer.postTorrent(buf).catch(() => [])) if (!r.ok) this.log(`torrent upload to ${r.url} failed: ${r.error}`);
      }
    }
  }

  /**
   * Why sharing from here isn't counted as a seeder in the catalog, in plain words, or null when
   * it is (or nothing is shared). Files are served either way; this is about being listed.
   */
  private notCountedReason(): string | null {
    if (![...this.shares.values()].some((s) => s.state === "sharing")) return null;
    if (this.opts.settings().engine.kind === "transmission") return NOT_COUNTED_WITH_TRANSMISSION;
    const answers = [...this.seedProofs.values()];
    if (answers.length > 0 && answers.every((a) => a === "failed")) {
      return "Indexers couldn't confirm that the address you announce is yours, so the catalog doesn't count you as a seeder yet. People who find you another way can still download from you. Check the connection status above.";
    }
    return null;
  }

  sharingSummary(): { models: number; peers: number; paused: boolean } {
    const models = [...this.shares.values()].filter((s) => s.state === "sharing").length;
    return { models, peers: this.engineStats().peers, paused: this.opts.settings().sharingPaused === true };
  }

  /**
   * Bring sharing in line with the pause switch (Settings.sharingPaused). Pausing takes every
   * shared file out of the engine, so uploads stop at once and no seed claim is sent; the models
   * stay switched on. Resuming starts them again, one at a time.
   */
  async applySharingPause(): Promise<void> {
    if (this.opts.settings().sharingPaused) {
      for (const [name, entry] of [...this.shares]) {
        if (entry.state === "off" || entry.state === "paused" || entry.state === "publishing" || entry.state === "checking") continue;
        this.cancelShareRetry(name);
        if (this.engine) for (const h of entry.infohashes) await this.engine.remove(h).catch(() => {});
        this.shares.set(name, { ...entry, state: "paused", message: null, infohashes: [], retrying: false });
      }
      this.opts.onModelsChanged();
      return;
    }
    const waiting = [...this.shares].filter(([, e]) => e.state === "paused").map(([name]) => name);
    if (!this.indexer()) {
      // Nothing to start against: say so, don't leave them reading "paused".
      for (const name of waiting) this.setShareState(name, { state: "error", message: "No indexer is set, so sharing can't start. Add one in Settings." });
      return;
    }
    await this.restore(waiting);
  }

  /** Upload/peer counters, when the engine exposes them (duck-typed: not part of TorrentEngine yet). */
  private engineStats(): { uploaded: number; peers: number; byInfohash: Map<string, { uploaded: number; peers: number; known?: number }> } {
    const e = this.engine as unknown as { stats?: () => Array<{ infohash: string; uploaded: number; peers: number; known?: number }> } | null;
    const byInfohash = new Map<string, { uploaded: number; peers: number; known?: number }>();
    let uploaded = 0;
    let peers = 0;
    try {
      for (const t of e?.stats?.() ?? []) {
        byInfohash.set(t.infohash, { uploaded: t.uploaded, peers: t.peers, known: t.known });
        uploaded += t.uploaded;
        peers += t.peers;
      }
    } catch {
      // Stats are best-effort.
    }
    return { uploaded, peers, byInfohash };
  }

  // ── Downloads ───────────────────────────────────────────────────────────

  // ── Unfinished downloads ────────────────────────────────────────────────

  /** Read what was still downloading when the app last stopped, and list each as unfinished. */
  private async loadUnfinished(): Promise<void> {
    const raw = await readFile(this.unfinishedFile, "utf8").catch(() => null);
    let list: unknown = [];
    try {
      if (raw) list = JSON.parse(raw);
    } catch {
      // A damaged file: the partial data on disk is still found below.
    }
    for (const r of (Array.isArray(list) ? list : []) as UnfinishedDownload[]) {
      if (!r || typeof r.id !== "string" || !r.how || (r.how.kind !== "peers" && r.how.kind !== "source") || !Array.isArray(r.parts)) continue;
      this.unfinished.set(r.id, r);
    }
    await this.adoptOrphanParts().catch((e: Error) => this.log(`looking for unfinished downloads: ${e.message}`));
    for (const r of [...this.unfinished.values()]) {
      // A record whose data is gone (deleted by hand) has nothing to carry on from.
      if (r.how.kind === "source" && r.parts.length > 0 && (await this.partBytes(r)) === 0) {
        this.unfinished.delete(r.id);
        continue;
      }
      if (this.downloadsById.has(r.id)) continue;
      if (r.paused) this.pausedIds.add(r.id);
      // When it stopped: the last time anything was written to its files.
      let stoppedAt = 0;
      for (const p of r.parts) stoppedAt = Math.max(stoppedAt, (await stat(p).catch(() => null))?.mtimeMs ?? 0);
      const row: DownloadStatus = {
        filesId: r.id,
        name: String(r.name),
        ...(r.source ? { source: r.source } : {}),
        phase: "error",
        downloaded: Math.min(await this.partBytes(r), r.total || Number.MAX_SAFE_INTEGER),
        total: Number(r.total) || 0,
        peers: 0,
        message: r.paused ? "Paused" : r.id.startsWith("found:") ? FOUND_MESSAGE : UNFINISHED_MESSAGE,
        resumable: true,
        paused: !!r.paused,
        ...(r.destination ? { destination: r.destination } : {}),
        startedAt: r.startedAt,
        finishedAt: Math.round(stoppedAt) || r.startedAt,
        updatedAt: Date.now(),
      };
      this.downloadsById.set(r.id, row);
      this.opts.onDownload(row);
    }
  }

  /**
   * Partial data in the download folder that no record names: left by a version that didn't keep
   * records, or after the data folder was lost. The folder says which model it is
   * (<org>/<repo>/.halo-downloads), and the file's name is its SHA-256, which finds the variant
   * again when it is resumed.
   */
  private async adoptOrphanParts(): Promise<void> {
    const root = this.downloadDir();
    const named = new Set([...this.unfinished.values()].flatMap((r) => r.parts));
    const dirs = async (d: string) => (await readdir(d, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name);
    let adopted = 0;
    for (const org of await dirs(root)) {
      if (org === "Ollama library" || org === "Links") continue;
      for (const repo of await dirs(join(root, org))) {
        const staging = join(root, org, repo, ".halo-downloads");
        const shas = (await readdir(staging).catch(() => [])).map((n) => /^sha256-([0-9a-f]{64})\.part$/.exec(n)?.[1]).filter((x): x is string => !!x);
        for (const sha of shas) {
          const part = join(staging, `sha256-${sha}.part`);
          if (named.has(part)) continue;
          const id = `found:${org}/${repo}:${sha}`;
          const r: UnfinishedDownload = {
            id,
            name: `${org}/${repo}`,
            source: "huggingface",
            total: 0,
            destination: tilde(join(root, org, repo)),
            startedAt: (await stat(part).catch(() => null))?.mtimeMs ?? Date.now(),
            how: { kind: "source", lookup: { source: "huggingface", input: `${org}/${repo}` }, optionId: "", target: "halo", sha256: sha },
            parts: [join(staging, `sha256-${sha}`), part],
          };
          this.unfinished.set(id, r);
          if (++adopted >= 200) break;
        }
      }
    }
    if (adopted) await this.saveUnfinished();
  }

  /** Bytes of this download already on disk (finished files waiting to be installed, and partial ones). */
  private async partBytes(r: UnfinishedDownload): Promise<number> {
    let n = 0;
    for (const p of r.parts) n += (await stat(p).catch(() => null))?.size ?? 0;
    return n;
  }

  private async saveUnfinished(): Promise<void> {
    // One write at a time, each with the list as it is when its turn comes.
    this.unfinishedSaving = this.unfinishedSaving
      .then(async () => {
        await mkdir(this.opts.dataDir, { recursive: true });
        await writeFileAtomic(this.unfinishedFile, JSON.stringify([...this.unfinished.values()], null, 1));
      })
      .catch((e: Error) => this.log(`unfinished downloads not saved: ${e.message}`));
    await this.unfinishedSaving;
  }

  private rememberUnfinished(r: UnfinishedDownload): void {
    this.unfinished.set(r.id, r);
    void this.saveUnfinished();
  }

  private forgetUnfinished(id: string): void {
    if (this.unfinished.delete(id)) void this.saveUnfinished();
  }

  /** Carry on an unfinished download. The data already on disk is checked and kept; only the rest is fetched. */
  async resumeDownload(id: string): Promise<DownloadStatus[]> {
    await this.resumeTo(id);
    return this.downloads();
  }

  /** Resume a download; returns its id afterwards (a newer revision of the model gets a new one). */
  private async resumeTo(id: string): Promise<string> {
    await this.unfinishedLoaded;
    const r = this.unfinished.get(id);
    if (!r) throw new Error("This download can't be resumed. Start it again from where you found the model.");
    this.pausedIds.delete(id);
    if (r.paused) {
      r.paused = false;
      void this.saveUnfinished();
    }
    const current = this.downloadsById.get(id);
    if (current && current.phase !== "done" && current.phase !== "error") return id;
    if (r.how.kind === "peers") {
      // The catalog cache names it and sizes it; fill it when this is the first thing done after a restart.
      if (!this.catalogCache) await this.fetchCatalog("", 30_000).catch(() => undefined);
      this.download(r.how.filesId, r.how.target, r.how.allowUnverified);
      return id;
    }
    // The listing is looked up again: it holds the links, and they may have changed.
    let how = r.how;
    let view = await this.sourceLookup(how.lookup).catch(async (err: Error) => {
      // Partial data found on disk doesn't say where it came from: the same folder layout is used for ModelScope.
      if (!how.sha256 || how.lookup.source !== "huggingface") throw err;
      return this.sourceLookup({ ...how.lookup, source: "modelscope" });
    });
    if (how.sha256 && !how.optionId) {
      const byHash = (v: SourceListingView) => this.sourceListings.get(v.key)?.options.find((o) => o.files.some((f) => f.sha256 === how.sha256))?.id;
      let optionId = byHash(view);
      if (!optionId && how.lookup.source === "huggingface") {
        const other = await this.sourceLookup({ ...how.lookup, source: "modelscope" }).catch(() => null);
        if (other && byHash(other)) {
          view = other;
          optionId = byHash(other);
        }
      }
      if (!optionId) throw new Error("Couldn't tell which model this unfinished data belongs to: no file where it is published has this fingerprint any more. Remove it and get the model again.");
      how = { ...how, optionId };
    }
    if (!view.options.some((o) => o.id === how.optionId)) throw new Error("This model has changed where it is published, so the download can't carry on. Remove it and get the model again.");
    const next = `get:${view.key}:${how.optionId}`;
    this.sourceDownload({ key: view.key, optionId: how.optionId, target: how.target }, how.folder);
    if (next !== id) {
      // A newer revision: the files that didn't change still carry on from their partial data.
      this.forgetUnfinished(id);
      this.downloadsById.delete(id);
    }
    return next;
  }

  /**
   * From now on, resume stopped downloads without being asked: the ones a restart cut off (after a
   * moment for the network to come up) and the ones whose connection gave up. Not the ones paused
   * by hand, Auto Catalog's own (it resumes them itself), or data found on disk without a record.
   */
  startResuming(): void {
    if (this.resuming) return;
    this.resuming = true;
    void Promise.all([this.unfinishedLoaded, this.auto.ready()]).then(() => {
      if (this.stopped) return;
      for (const id of this.unfinished.keys()) {
        const d = this.downloadsById.get(id);
        if (d && d.phase === "error") this.retryableIds.add(id);
        if (d && d.phase === "error") {
          const at = this.planResume(d, this.opts.resumeTimings?.afterStartMs ?? RESUME_AFTER_START_MS);
          if (at) this.downloadsById.set(id, { ...d, resumeAt: at });
          const row = this.downloadsById.get(id);
          if (row) this.opts.onDownload(row);
        }
      }
    });
  }

  /** Plan the next resume of a stopped download, when it should have one; returns when. */
  private planResume(d: DownloadStatus, waitMs?: number): number | undefined {
    const id = d.filesId;
    if (!this.resuming || this.stopped) return undefined;
    if (!this.unfinished.has(id) || this.pausedIds.has(id) || !this.retryableIds.has(id) || id.startsWith("found:") || d.message === "Cancelled") return undefined;
    if (this.auto.owns(id)) return undefined;
    const plan = this.resumePlans.get(id) ?? { timer: null, tries: 0, reached: 0 };
    if (d.downloaded > plan.reached) plan.tries = 0;
    plan.reached = Math.max(plan.reached, d.downloaded);
    if (plan.tries >= RESUME_TRIES) {
      this.log(`download ${d.name}: not resumed again after ${RESUME_TRIES} tries without getting further`);
      this.resumePlans.delete(id);
      return undefined;
    }
    const wait = waitMs ?? Math.min(RESUME_MAX_MS, (this.opts.resumeTimings?.firstMs ?? RESUME_FIRST_MS) * 2 ** plan.tries);
    plan.tries++;
    if (plan.timer) clearTimeout(plan.timer);
    plan.timer = setTimeout(() => void this.resumeByItself(id), wait);
    plan.timer.unref?.();
    this.resumePlans.set(id, plan);
    this.log(`download ${d.name}: resuming in ${Math.round(wait / 1000)} s`);
    return Date.now() + wait;
  }

  private async resumeByItself(id: string): Promise<void> {
    const plan = this.resumePlans.get(id);
    if (plan) plan.timer = null;
    const d = this.downloadsById.get(id);
    if (this.stopped || !d || d.phase !== "error" || this.pausedIds.has(id) || !this.unfinished.has(id)) return;
    try {
      const next = await this.resumeTo(id);
      if (next !== id && plan) {
        this.resumePlans.delete(id);
        this.resumePlans.set(next, plan);
        this.retryableIds.add(next);
      }
    } catch (err) {
      // Couldn't even start (the source can't be reached yet, say): try again later.
      this.log(`download ${d.name}: resuming: ${(err as Error).message}`);
      const at = this.planResume(d);
      const row = this.downloadsById.get(id);
      if (row && row.phase === "error") {
        const out = { ...row, resumeAt: at };
        this.downloadsById.set(id, out);
        this.opts.onDownload(out);
      }
    }
  }

  private dropResumePlan(id: string): void {
    const plan = this.resumePlans.get(id);
    if (plan?.timer) clearTimeout(plan.timer);
    this.resumePlans.delete(id);
  }

  /** Forget an unfinished download and delete the partial data it left. Finished models are never touched. */
  async removeDownload(id: string): Promise<DownloadStatus[]> {
    await this.unfinishedLoaded;
    const r = this.unfinished.get(id);
    if (!r) throw new Error("This download isn't unfinished.");
    const current = this.downloadsById.get(id);
    if (current && current.phase !== "done" && current.phase !== "error") throw new Error("Stop the download first.");
    const dirs = new Set<string>();
    for (const p of r.parts) {
      // Only the staging files this app names itself, inside a staging folder.
      if (!/[\\/]\.halo-(downloads|staging)[\\/](sha256-[0-9a-f]{64}|url-[0-9a-f]{32})(\.part)?$/.test(p)) continue;
      await rm(p, { force: true }).catch(() => undefined);
      dirs.add(dirname(p));
    }
    for (const d of dirs) {
      await rmdir(d).catch(() => undefined); // only when empty
      // The folders made for this model ("org/model") go too when nothing else is in them; never the download folder itself.
      const root = resolve(this.downloadDir());
      for (let up = dirname(d); isInside(resolve(up), root); up = dirname(up)) {
        if ((await readdir(up).catch(() => ["?"])).length > 0) break;
        await rmdir(up).catch(() => undefined);
      }
    }
    this.forgetUnfinished(id);
    this.dropResumePlan(id);
    this.downloadsById.delete(id);
    this.catalogKeyById.delete(id);
    this.catalogById.delete(id);
    return this.downloads();
  }

  downloads(): DownloadStatus[] {
    // Opening the Activity screen brings "is anyone sharing it now?" up to date for what it shows.
    for (const id of [...this.downloadsById.keys()].slice(-CATALOG_STATUS_ROWS)) void this.refreshCatalogStatus(id);
    return [...this.downloadsById.values()];
  }

  /**
   * Start telling a download's row whether its files are in the catalog. `key` is the listing it
   * comes from, or the files the source says it has (the largest one with a hash is looked up).
   */
  private watchCatalogStatus(id: string, key: { filesId: string } | { files: Array<{ sha256: string | null; size: number | null }> }): void {
    if ("filesId" in key) this.catalogKeyById.set(id, { filesId: key.filesId });
    else {
      const hashed = key.files.filter((f): f is { sha256: string; size: number | null } => typeof f.sha256 === "string" && /^[0-9a-f]{64}$/i.test(f.sha256));
      const largest = hashed.sort((a, b) => (b.size ?? 0) - (a.size ?? 0))[0];
      if (!largest) return;
      this.catalogKeyById.set(id, { sha256: largest.sha256.toLowerCase() });
    }
    void this.refreshCatalogStatus(id, true);
  }

  /** Ask the indexers again when the last answer is older than a minute (or `force`), and tell the row. */
  private async refreshCatalogStatus(id: string, force = false): Promise<void> {
    const key = this.catalogKeyById.get(id);
    if (!key || this.catalogAsking.has(id) || this.stopped) return;
    const prev = this.catalogById.get(id);
    if (!force && prev && Date.now() - prev.checkedAt < CATALOG_STATUS_MAX_AGE_MS) return;
    this.catalogAsking.add(id);
    try {
      const status = await this.catalogStatus(key).catch((): DownloadCatalogStatus => ({ state: "unknown", checkedAt: Date.now() }));
      // An indexer that can't be reached right now doesn't erase what was known a minute ago.
      const next = status.state === "unknown" && prev && prev.state !== "unknown" ? { ...prev, checkedAt: Date.now() } : status;
      this.catalogById.set(id, next);
      const d = this.downloadsById.get(id);
      if (d && !this.stopped) {
        const out = { ...d, catalog: next };
        this.downloadsById.set(id, out);
        this.opts.onDownload(out);
      }
    } finally {
      this.catalogAsking.delete(id);
    }
  }

  /** For a result in Get a model, before anything is downloaded: is its largest file already in the catalog? */
  async sourceCatalogStatus(req: { key: string; optionId: string }): Promise<DownloadCatalogStatus> {
    const option = this.sourceListings.get(req.key)?.options.find((o) => o.id === req.optionId);
    const largest = (option?.files ?? []).filter((f) => typeof f.sha256 === "string" && /^[0-9a-f]{64}$/i.test(f.sha256)).sort((a, b) => (b.size ?? 0) - (a.size ?? 0))[0];
    if (!largest) return { state: "unknown", checkedAt: Date.now() };
    return this.catalogStatus({ sha256: largest.sha256!.toLowerCase() }).catch((): DownloadCatalogStatus => ({ state: "unknown", checkedAt: Date.now() }));
  }

  /** The same question for every size of a result, a few at a time. A size nobody could answer for is left out. */
  async sourceCatalogStatuses(req: { key: string }): Promise<Record<string, DownloadCatalogStatus>> {
    const options = (this.sourceListings.get(req.key)?.options ?? []).filter((o) => !("unavailable" in o && o.unavailable)).slice(0, 60);
    const out: Record<string, DownloadCatalogStatus> = {};
    let next = 0;
    const worker = async () => {
      for (let o = options[next++]; o; o = options[next++]) {
        const s = await this.sourceCatalogStatus({ key: req.key, optionId: o.id });
        if (s.state !== "unknown") out[o.id] = s;
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
    return out;
  }

  /**
   * Which of these Hugging Face repositories the catalog already has something from. Two ways in:
   * a listing names the repository as its source, or (the usual case, since many listings name no
   * source) a listing holds a weight file with the same fingerprint as one the repository publishes.
   */
  async hfOnHalo(ids: string[]): Promise<Record<string, RepoOnHalo>> {
    const { entries } = await this.fetchCatalog("", 60_000).catch(() => ({ entries: [] as CatalogEntry[] }));
    const live = entries.filter((e) => !e.revoked);
    const asked = new Map(ids.map((id) => [id.toLowerCase(), id]));
    const found = new Map<string, { ids: Set<string>; names: string[]; sizes: string[] }>();
    const add = (id: string, e: { filesId: string; name: string }, size?: string) => {
      const m = found.get(id) ?? { ids: new Set<string>(), names: [], sizes: [] };
      found.set(id, m);
      m.ids.add(e.filesId.toLowerCase());
      if (m.names.length < 3 && !m.names.includes(e.name)) m.names.push(e.name);
      if (size && m.sizes.length < 4 && !m.sizes.includes(size)) m.sizes.push(size);
    };
    for (const e of live) {
      // A listing whose files don't match the source it names says nothing about that repository.
      if (e.upstreamVerified === false || !e.upstream?.startsWith("huggingface:")) continue;
      const id = asked.get(e.upstream.slice("huggingface:".length).toLowerCase());
      if (id) add(id, e);
    }
    const weights = live.length ? await this.catalogWeights(live) : new Map<string, { filesId: string; name: string }>();
    /** Of a repository's GGUF sizes, how many are listed. */
    const coverage = new Map<string, { total: number; listed: number }>();
    if (weights.size) {
      let next = 0;
      const worker = async () => {
        for (let id = ids[next++]; id; id = ids[next++]) {
          const all = new Set<string>();
          const hit = new Set<string>();
          for (const f of await this.repoWeights(id)) {
            const q = quantLabel(f.path);
            if (q) all.add(q);
            const e = weights.get(f.sha256);
            if (!e) continue;
            // Only a real size is named: a projector or a file without a quantization in its name isn't one.
            add(id, e, q ?? undefined);
            if (q) hit.add(q);
          }
          if (hit.size) coverage.set(id, { total: all.size, listed: hit.size });
        }
      };
      await Promise.all(Array.from({ length: 4 }, worker));
    }
    return Object.fromEntries([...found].map(([id, m]) => [id, { listings: m.ids.size, names: m.names, sizes: m.sizes, ...coverage.get(id) }]));
  }

  /** Fingerprint of every weight file in the catalog's live listings, with the listing it is in. Kept five minutes. */
  private async catalogWeights(live: CatalogEntry[]): Promise<Map<string, { filesId: string; name: string }>> {
    const key = live.map((e) => e.filesId).join(",");
    if (this.weightsCache && this.weightsCache.key === key && Date.now() - this.weightsCache.at < 5 * 60_000) return this.weightsCache.map;
    const map = new Map<string, { filesId: string; name: string }>();
    const list = live.slice(0, 400);
    let next = 0;
    const worker = async () => {
      for (let e = list[next++]; e; e = list[next++]) {
        const d = await this.detail(e.filesId, 5 * 60_000).catch(() => null);
        for (const m of d?.manifests ?? []) {
          for (const f of (m.body as { files?: Array<{ sha256?: string; size?: number }> }).files ?? []) {
            // Small files (configs, templates) are shared between unrelated models: only weights identify one.
            if (typeof f.sha256 === "string" && typeof f.size === "number" && f.size >= WEIGHT_MIN_BYTES && !map.has(f.sha256.toLowerCase())) map.set(f.sha256.toLowerCase(), { filesId: e.filesId, name: e.name });
          }
        }
      }
    };
    await Promise.all(Array.from({ length: 6 }, worker));
    this.weightsCache = { at: Date.now(), key, map };
    return map;
  }

  /** The weight files a Hugging Face repository publishes, with their fingerprints. Kept half an hour; nothing while Hugging Face asks us to slow down. */
  private async repoWeights(repo: string): Promise<Array<{ path: string; sha256: string }>> {
    const hit = this.repoWeightsCache.get(repo.toLowerCase());
    if (hit && Date.now() - hit.at < 30 * 60_000) return hit.files;
    if (Date.now() < this.hfSlowUntil) return [];
    const r = await hfRepoFingerprints(repo, { hfToken: this.opts.hfToken?.(), timeoutMs: 10_000 });
    if (r.state === "limited") this.hfSlowUntil = Date.now() + 5 * 60_000;
    if (r.state !== "ok") return [];
    const files = r.files.filter((f) => /\.(gguf|safetensors)$/i.test(f.path) && (f.size ?? 0) >= WEIGHT_MIN_BYTES).map((f) => ({ path: f.path, sha256: f.sha256 }));
    if (this.repoWeightsCache.size > 500) this.repoWeightsCache.clear();
    this.repoWeightsCache.set(repo.toLowerCase(), { at: Date.now(), files });
    return files;
  }

  private async catalogStatus(key: { filesId: string } | { sha256: string }): Promise<DownloadCatalogStatus> {
    const indexer = this.indexer();
    const checkedAt = Date.now();
    if (!indexer) return { state: "unknown", checkedAt };
    if ("filesId" in key) {
      const detail = await this.detail(key.filesId, CATALOG_STATUS_MAX_AGE_MS / 2);
      if (!detail) return { state: "unlisted", checkedAt };
      return { state: "listed", seeders: sharing(detail.entry), claimedSeeders: detail.entry.claimedSeeders ?? 0, filesId: detail.entry.filesId, name: detail.entry.name, checkedAt };
    }
    const ids = [...new Set((await indexer.files(key.sha256)).filter((m) => !m.revoked).map((m) => m.filesId))].slice(0, 4);
    if (ids.length === 0) return { state: "unlisted", checkedAt };
    // The same file can be in several listings: show the one with the most people sharing.
    const details = (await Promise.all(ids.map((f) => this.detail(f, CATALOG_STATUS_MAX_AGE_MS / 2).catch(() => null)))).filter((d) => d !== null);
    const best = details.sort((a, b) => sharing(b.entry) - sharing(a.entry) || (b.entry.claimedSeeders ?? 0) - (a.entry.claimedSeeders ?? 0))[0];
    if (!best) return { state: "listed", filesId: ids[0]!, checkedAt };
    return { state: "listed", seeders: sharing(best.entry), claimedSeeders: best.entry.claimedSeeders ?? 0, filesId: best.entry.filesId, name: best.entry.name, checkedAt };
  }

  private emitDownload(s: DownloadStatus) {
    const now = Date.now();
    const prev = this.downloadsById.get(s.filesId);
    const fresh = !prev || prev.phase === "done" || prev.phase === "error";
    const startedAt = fresh && s.startedAt === undefined ? now : (s.startedAt ?? prev?.startedAt ?? now);
    const finished = s.phase === "done" || s.phase === "error";
    // Exponentially smoothed speed over samples at least half a second apart.
    let sample = this.speedById.get(s.filesId);
    if (fresh || !sample) sample = { at: now, bytes: s.downloaded, rate: 0 };
    else if (now - sample.at >= 500) {
      const inst = Math.max(0, (s.downloaded - sample.bytes) / ((now - sample.at) / 1000));
      sample = { at: now, bytes: s.downloaded, rate: sample.rate ? sample.rate * 0.6 + inst * 0.4 : inst };
    }
    this.speedById.set(s.filesId, sample);
    // Finished: nothing left to carry on. Stopped before it began (unverified and not confirmed, or
    // a peer download that received nothing): nothing on disk to carry on from either.
    const u = this.unfinished.get(s.filesId);
    if (u && (s.phase === "done" || (s.phase === "error" && (s.needsConfirm || (u.how.kind === "peers" && s.downloaded === 0))))) this.forgetUnfinished(s.filesId);
    const speed = s.phase === "downloading" || s.phase === "finding" ? sample.rate : 0;
    const left = s.total > 0 ? s.total - s.downloaded : 0;
    const out: DownloadStatus = {
      ...s,
      startedAt,
      updatedAt: now,
      speed,
      etaSeconds: speed > 1024 && left > 0 ? Math.round(left / speed) : null,
      cancellable: !finished && this.abortById.has(s.filesId),
      ...(this.catalogById.has(s.filesId) ? { catalog: this.catalogById.get(s.filesId)! } : {}),
      resumable: s.phase === "error" && this.unfinished.has(s.filesId),
      // Stopped with Pause, and there is something on disk to carry on from.
      ...(s.phase === "error" && this.unfinished.has(s.filesId) && this.pausedIds.has(s.filesId) ? { paused: true, message: "Paused" } : { paused: false }),
      ...(finished ? { finishedAt: s.finishedAt ?? prev?.finishedAt ?? now } : { finishedAt: undefined }),
    };
    if (finished) {
      this.speedById.delete(s.filesId);
      this.abortById.delete(s.filesId);
    }
    if (prev?.phase !== out.phase && (fresh || finished)) {
      this.log(`download ${out.name}: ${out.phase === "done" ? "finished" : finished ? `stopped at ${out.downloaded} of ${out.total} bytes: ${out.message ?? "no reason given"}` : "started"}`);
    }
    if (out.phase === "error" && prev?.phase !== "error") {
      const at = this.planResume(out);
      if (at) out.resumeAt = at;
    } else if (!finished) this.retryableIds.delete(s.filesId);
    if (out.phase === "done") this.dropResumePlan(s.filesId);
    this.downloadsById.set(s.filesId, out);
    this.opts.onDownload(out);
    // While it runs the answer is kept at most a minute old; when it ends it is asked once more.
    void this.refreshCatalogStatus(s.filesId, finished && prev?.phase !== s.phase);
  }

  /** Add this second's speeds to the graph's history (also called by tests). */
  sampleTransfer(): void {
    const now = this.currentTransfer();
    this.transferHistory.push({ down: now.downloadRate, up: now.uploadRate });
    if (this.transferHistory.length > TRANSFER_HISTORY_SECONDS) this.transferHistory.splice(0, this.transferHistory.length - TRANSFER_HISTORY_SECONDS);
    // Peaks belong to the traffic on the graph: once a whole graph has gone by with nothing moving, they start again.
    if (this.transferHistory.every((s) => s.down < 1 && s.up < 1)) this.transferPeaks = { down: 0, up: 0 };
    this.transferPeaks = { down: Math.max(this.transferPeaks.down, now.downloadRate), up: Math.max(this.transferPeaks.up, now.uploadRate) };
  }

  /**
   * Who is connected for the models shared from here, remembered for the session so that someone
   * who downloaded and left still shows. Never throws; an engine that can't say leaves the list as it was.
   */
  private async samplePeers(): Promise<void> {
    if (this.samplingPeers || !this.engine?.connectedPeers) return;
    this.samplingPeers = true;
    try {
      const now = Date.now();
      const dt = this.peersSampledAt ? Math.min(30, (now - this.peersSampledAt) / 1000) : 0;
      this.peersSampledAt = now;
      const live = await this.engine.connectedPeers();
      const seen = new Set<string>();
      for (const p of live) {
        const key = `${p.infohash}|${p.address}`;
        seen.add(key);
        const prev = this.peerLog.get(key);
        // An engine without a per-peer count (Transmission) is estimated from the speed it reports.
        const uploaded = p.uploaded ?? (prev?.uploaded ?? 0) + p.uploadSpeed * dt;
        this.peerLog.set(key, { ...p, id: prev?.id ?? `p${++this.peerSeq}`, uploaded, connected: true, lastSeen: now });
      }
      for (const [key, p] of this.peerLog) {
        if (seen.has(key)) continue;
        // Gone: kept while there is something to show for it, dropped otherwise.
        if (p.uploaded <= 0 || now - p.lastSeen > PEER_LOG_KEEP_MS) this.peerLog.delete(key);
        else if (p.connected) this.peerLog.set(key, { ...p, connected: false, uploadSpeed: 0 });
      }
      if (this.peerLog.size > PEER_LOG_MAX) {
        const gone = [...this.peerLog.entries()].filter(([, p]) => !p.connected).sort((a, b) => a[1].lastSeen - b[1].lastSeen);
        for (const [key] of gone.slice(0, this.peerLog.size - PEER_LOG_MAX)) this.peerLog.delete(key);
      }
    } catch (err) {
      this.log(`peers: ${(err as Error).message}`);
    } finally {
      this.samplingPeers = false;
    }
  }

  private peerRows(): PeerRow[] {
    const modelOf = new Map<string, string>();
    for (const [name, s] of this.shares) for (const h of s.infohashes) if (!modelOf.has(h)) modelOf.set(h, name);
    return [...this.peerLog.values()]
      .filter((p) => modelOf.has(p.infohash))
      .sort((a, b) => Number(b.connected) - Number(a.connected) || b.uploadSpeed - a.uploadSpeed || b.uploaded - a.uploaded)
      .slice(0, PEER_ROWS_MAX)
      .map((p) => ({ id: p.id, model: modelOf.get(p.infohash)!, address: shortAddress(p.address), client: p.client, halo: p.halo, progress: p.progress, uploaded: Math.round(p.uploaded), uploadSpeed: Math.round(p.uploadSpeed), connected: p.connected, lastSeen: p.lastSeen }));
  }

  /** Network totals for the Activity screen; cheap enough to poll every second. */
  transferStats(): TransferStats {
    return { ...this.currentTransfer(), history: [...this.transferHistory], peakDownload: this.transferPeaks.down, peakUpload: this.transferPeaks.up };
  }

  private currentTransfer(): Omit<TransferStats, "history" | "peakDownload" | "peakUpload"> {
    const now = Date.now();
    let downloadRate = 0;
    let active = 0;
    for (const d of this.downloadsById.values()) {
      if (d.phase === "done" || d.phase === "error") continue;
      active++;
      // A download that hasn't reported for 3 s isn't moving.
      if (d.updatedAt && now - d.updatedAt < 3000) downloadRate += d.speed ?? 0;
    }
    const stats = this.engineStats();
    const prev = this.uploadSample;
    if (!prev || stats.uploaded < prev.bytes) this.uploadSample = { at: now, bytes: stats.uploaded, rate: 0 };
    else if (now - prev.at >= 500) {
      const inst = (stats.uploaded - prev.bytes) / ((now - prev.at) / 1000);
      this.uploadSample = { at: now, bytes: stats.uploaded, rate: prev.rate ? prev.rate * 0.6 + inst * 0.4 : inst };
    }
    const s = this.opts.settings();
    return {
      downloadRate,
      uploadRate: this.uploadSample?.rate ?? 0,
      uploadedTotal: stats.uploaded,
      peers: stats.peers,
      active,
      downloadLimit: s.downloadLimit ?? 0,
      uploadLimit: s.uploadLimit ?? 0,
    };
  }

  /** Stop a running download and keep what it has on disk: it shows as paused and Resume carries on from there. */
  pauseDownload(id: string): void {
    const ctl = this.abortById.get(id);
    if (!ctl) throw new Error("This download can't be paused.");
    this.pausedIds.add(id);
    this.dropResumePlan(id);
    const r = this.unfinished.get(id);
    if (r) {
      r.paused = true;
      void this.saveUnfinished();
    }
    ctl.abort();
  }

  /**
   * Cancel a download: stop it if it is running, delete what it downloaded so far, and drop it
   * from the list. Works on a running, a paused and an unfinished download alike.
   */
  async cancelDownload(id: string): Promise<DownloadStatus[]> {
    await this.unfinishedLoaded;
    if (!this.downloadsById.has(id) && !this.unfinished.has(id)) throw new Error("This download can't be stopped.");
    const ctl = this.abortById.get(id);
    if (ctl) {
      ctl.abort();
      // Wait for it to let go of its files before they are deleted.
      for (let i = 0; i < 150; i++) {
        const d = this.downloadsById.get(id);
        if (!d || d.phase === "done" || d.phase === "error") break;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    this.dropResumePlan(id);
    const last = this.downloadsById.get(id);
    if (last?.phase === "done") return this.downloads(); // it finished before it could be stopped
    if (last && last.phase !== "error") throw new Error("The download didn't stop. Try again in a moment.");
    this.pausedIds.delete(id);
    if (this.unfinished.has(id)) await this.removeDownload(id);
    else {
      this.downloadsById.delete(id);
      this.catalogKeyById.delete(id);
      this.catalogById.delete(id);
    }
    // Every screen that was showing it hears that it is gone.
    this.opts.onDownload({ ...(last ?? { filesId: id, name: "", downloaded: 0, total: 0, peers: 0 }), phase: "error", message: "Cancelled", cancellable: false, resumable: false, paused: false, removed: true });
    return this.downloads();
  }

  /** Drop finished and failed downloads from the list; running ones stay. */
  clearDownloads(): DownloadStatus[] {
    // Unfinished downloads stay: their partial data is on disk until they are resumed or removed.
    for (const [id, d] of this.downloadsById) if ((d.phase === "done" || d.phase === "error") && !this.unfinished.has(id)) this.downloadsById.delete(id);
    return this.downloads();
  }

  /**
   * Download from peers (or the upstream) to `target`: by default a folder for this model inside
   * the download folder, else Ollama, the Hugging Face cache (safetensors from Hugging Face) or a
   * folder the user picked. An unverified model is only downloaded with allowUnverified (the page
   * asks first); this is checked here too.
   */
  download(filesId: string, target: CatalogTarget = { kind: "halo" }, allowUnverified = false): void {
    const entry = this.catalogCache?.entries.find((e) => e.filesId.toLowerCase() === filesId.toLowerCase());
    const name = entry?.name ?? filesId.slice(0, 10);
    const total = entry?.totalSize ?? 0;
    const current = this.downloadsById.get(filesId);
    if (current && current.phase !== "done" && current.phase !== "error") return;
    const indexer = this.indexer();
    const ctl = new AbortController();
    this.abortById.set(filesId, ctl);
    let last: DownloadStatus = {
      filesId,
      name,
      source: "peers",
      phase: "finding",
      downloaded: 0,
      total,
      peers: 0,
      needsConfirm: false,
      message: undefined,
      warning: undefined,
      note: undefined,
      destination: targetLabel(target, this.downloadDir()),
    };
    const emit = (patch: Partial<DownloadStatus>) => {
      last = { ...last, ...patch };
      this.emitDownload(last);
    };
    emit({});
    if (!indexer) {
      emit({ phase: "error", message: "Add an indexer in Settings first." });
      return;
    }
    this.watchCatalogStatus(filesId, { filesId });
    this.rememberUnfinished({ id: filesId, name, source: "peers", total, startedAt: Date.now(), how: { kind: "peers", filesId, target, allowUnverified }, parts: [] });
    void (async () => {
      try {
        const fetched = await this.detail(filesId, 10_000);
        if (!fetched) throw new Error("The indexers don't know this model any more.");
        await this.vouchesLoaded;
        const { detail } = this.withMyVouchesDetail(fetched, await this.myAddress().catch(() => null));
        const trusted = this.trusted();
        let a = assess(detail, filesId, trusted);
        const um = a.manifest ? upstreamManifest(verifiedSet(detail, filesId), a.manifest) : null;
        const upCheck = um && !a.revoked && (!a.verified || upstreamOf(um.body)) ? await this.upstreamCheck(um) : null;
        if (!a.verified && a.manifest && !a.revoked) a = assess(detail, filesId, trusted, upCheck);
        if (!a.verified && !allowUnverified) {
          emit({ phase: "error", needsConfirm: true, message: "This model is unverified. Confirm to download it anyway." });
          return;
        }
        const mb = a.manifest!.body;
        if (target.kind === "ollama" && mb.kind === "repo") throw new Error("Ollama can't load a safetensors model. Save it to your Catalog folder or the Hugging Face cache.");
        if (target.kind === "hf-cache" && !(mb.kind === "repo" && mb.upstream?.source === "huggingface")) throw new Error("Only safetensors models from Hugging Face go into the Hugging Face cache.");
        if (target.kind === "ollama") emit(await this.ollamaAdvice(requiredOllamaVersion(mb.kind, mb.files.filter((f) => f.mediaType === MEDIA_MODEL).length)));
        // Where it goes. For a repository the installer adds the repo's own folder name.
        const halo = target.kind === "halo" ? catalogSubdir(this.downloadDir(), mb) : null;
        if (halo) emit({ destination: tilde(halo.modelDir) });
        const install: InstallTarget =
          target.kind === "ollama"
            ? { kind: "ollama", root: this.root }
            : target.kind === "hf-cache"
              ? { kind: "hf-cache", cache: hfHubCache() }
              : { kind: "folder", dir: halo ? halo.installDir : (target as { dir: string }).dir };
        // Where its partial data goes, so Remove can delete it after the download is stopped.
        const staging = stagingDir(install);
        const unfinished = this.unfinished.get(filesId);
        if (unfinished) this.rememberUnfinished({ ...unfinished, parts: mb.files.flatMap((f) => [join(staging, `sha256-${f.sha256}`), join(staging, `sha256-${f.sha256}.part`)]) });
        const engine = await this.getEngine();
        // pullModel has no progress callback yet, so watch the engine's downloads instead.
        // A Proxy keeps `instanceof WebTorrentEngine` (used by pull to add seeders as peers) true.
        let done = 0;
        const watched = new Proxy(engine, {
          get(target, prop, receiver) {
            if (prop !== "download") return Reflect.get(target, prop, receiver);
            return async (buf: Buffer, dir: string, o: DownloadOptions = {}) => {
              if (!ctl.signal.aborted) emit({ phase: "downloading" });
              let blobBytes = 0;
              await target.download(buf, dir, {
                ...o,
                onProgress: (p) => {
                  blobBytes = p.total;
                  // A stopped download may still report once more; it mustn't look as if it's running again.
                  if (!ctl.signal.aborted) emit({ downloaded: done + p.downloaded, peers: p.peers });
                  o.onProgress?.(p);
                },
              });
              done += blobBytes;
              if (!ctl.signal.aborted) emit({ phase: "verifying", downloaded: done });
            };
          },
        });
        const result = await pullModel({ root: this.root, query: filesId, indexer, engine: watched, trusted, target: install, hfToken: this.opts.hfToken?.(), signal: ctl.signal, log: (m) => this.log(m) });
        this.filesIdCache.delete(result.name);
        const b = result.manifest.body;
        // This Mac confirmed the files are that release: remember it, so sharing them names it.
        if (um && upCheck?.match === true && upstreamOf(um.body)) await this.rememberSource(b.files, upstreamOf(um.body));
        if (b.kind === "files" && result.install.target === "ollama") {
          await this.rememberGguf(b.name, {
            files: b.files.map((f) => ({ fileName: f.path, sha256: f.sha256, size: f.size, mediaType: f.mediaType as typeof MEDIA_MODEL })),
            ...(b.upstream ? { upstream: b.upstream } : {}),
          });
        }
        // The download folder is always scanned; a folder picked elsewhere (or the HF cache) is added to the model folders.
        if (target.kind === "folder" || target.kind === "hf-cache") await this.opts.addModelFolder?.(target.kind === "hf-cache" ? hfHubCache() : target.dir).catch(() => undefined);
        this.folderScan = null;
        emit({
          name: result.name,
          phase: "done",
          downloaded: last.total || last.downloaded,
          ...(result.install.runCommand ? { runCommand: result.install.runCommand } : {}),
          ...(result.install.target !== "ollama" ? { savedTo: tilde(result.install.where) } : {}),
          message:
            (result.install.target === "ollama"
              ? "Installed in Ollama"
              : result.install.target === "hf-cache"
                ? "Saved to the Hugging Face cache"
                : `Saved to ${tilde(result.install.where)}`) + cameFromText(result.downloaded.length, result.fromUpstream.length, upstreamOf(b)?.source ?? (b.kind === "ollama" ? "ollama" : undefined)),
        });
        this.opts.onModelsChanged();
      } catch (err) {
        emit({ phase: "error", message: ctl.signal.aborted ? "Cancelled" : shortError(err) });
      }
    })();
  }

  // ── Hugging Face ────────────────────────────────────────────────────────

  /** Look up a Hugging Face repo's GGUF files (pinned to the current commit). Called from the main process only. */
  async hfList(input: string): Promise<HfListingView> {
    const ref = parseHfRef(input);
    const listing = await listHfGguf(ref, fetch, AbortSignal.timeout(30_000), this.opts.hfToken?.()).catch((err: Error) => {
      throw new Error(/fetch failed|ENOTFOUND|ECONNREFUSED|timeout/i.test(err.message) ? "Couldn't reach Hugging Face. Check your internet connection." : err.message);
    });
    this.hfListings.set(`${listing.repo}@${listing.commit}`, listing);
    const local = new Set((await listLocalModels(this.root)).map((m) => m.name));
    return {
      repo: listing.repo,
      commit: listing.commit,
      incomplete: listing.incomplete,
      models: listing.models.map((m) => ({
        id: m.id,
        label: m.dir ? `${m.dir}/${m.stem}` : m.stem,
        quant: m.quant,
        size: m.size,
        fileCount: m.files.length,
        split: m.split,
        installName: m.suggestedName,
        installed: local.has(m.suggestedName),
      })),
    };
  }

  hfDownload(req: HfDownloadRequest, toFolder?: string): void {
    const listing = this.hfListings.get(`${req.repo}@${req.commit}`);
    const model = listing?.models.find((m) => m.id === req.modelId);
    if (!listing || !model) throw new Error("Look the model up again, then download.");
    const key = `hf:${listing.repo}@${listing.commit}:${model.id}`;
    const current = this.downloadsById.get(key);
    if (current && current.phase !== "done" && current.phase !== "error") return;
    let last: DownloadStatus = { filesId: key, name: model.suggestedName, source: "huggingface", phase: "downloading", downloaded: 0, total: model.size, peers: 0 };
    const emit = (patch: Partial<DownloadStatus>) => {
      last = { ...last, ...patch };
      this.emitDownload(last);
    };
    emit({});
    this.watchCatalogStatus(key, { files: model.files });
    void (async () => {
      try {
        const target: InstallTarget = toFolder ? { kind: "folder", dir: toFolder } : { kind: "ollama", root: this.root };
        if (!toFolder) emit(await this.ollamaAdvice(model.files.filter((f) => f.mediaType === MEDIA_MODEL).length > 1 ? SPLIT_GGUF_MIN_OLLAMA : GGUF_TEMPLATE_MIN_OLLAMA));
        const r = await downloadHfModel(listing, model, target, {
          token: this.opts.hfToken?.(),
          onProgress: (n, total) => emit({ phase: n >= total ? "installing" : "downloading", downloaded: n }),
        });
        await this.rememberSource(r.files, listing.upstream);
        if (r.target === "ollama") {
          await this.rememberGguf(r.where, {
            files: r.files.map((f) => ({ fileName: f.fileName, sha256: f.sha256, size: f.size, mediaType: f.mediaType as typeof MEDIA_MODEL })),
            upstream: listing.upstream,
          });
        } else {
          this.folderScan = null;
        }
        emit({
          phase: "done",
          downloaded: model.size,
          message: r.target === "ollama" ? "Installed in Ollama" : `Saved to ${tilde(r.where)}`,
          ...(r.runCommand ? { runCommand: r.runCommand } : {}),
          ...(r.target === "folder" ? { savedTo: tilde(r.where) } : { shareId: r.where }),
        });
        this.opts.onModelsChanged();
      } catch (err) {
        emit({ phase: "error", message: shortError(err) });
      }
    })();
  }

  // ── Auto Catalog ─────────────────────────────────────────────────────────

  /** The licence a Hugging Face repository's page states (its card's licence field), or null. Never a guess. */
  async hfLicense(repo: string): Promise<string | null> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return null;
    const res = await fetch(`${HF_ORIGIN}/api/models/${repo}`, { headers: { accept: "application/json", ...hfAuthHeaders(this.opts.hfToken?.()) }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    return cardLicenseOf(((await res.json()) as { cardData?: { license?: unknown; license_name?: unknown } }).cardData) ?? null;
  }

  /** What Auto Catalog drives: the same steps a person takes in Get a model and My models. */
  private autoHost(): AutoHost {
    return {
      settings: () => this.opts.settings().autoCatalog,
      popular: async (f) => (await this.hfSearch({ query: "", format: f.format, origin: f.origin, sort: "trending" })).results,
      onCatalog: (repos) => this.hfOnHalo(repos),
      license: (repo) => this.hfLicense(repo),
      lookup: (repo) => this.sourceLookup({ source: "huggingface", input: repo }),
      listed: async (key, optionId) => (await this.sourceCatalogStatus({ key, optionId })).state === "listed",
      download: (key, optionId) => {
        this.sourceDownload({ key, optionId, target: "halo" });
        return `get:${key}:${optionId}`;
      },
      downloadStatus: (id) => this.downloadsById.get(id),
      resumeDownload: (id) => this.resumeTo(id),
      cancelDownload: async (id) => {
        await this.cancelDownload(id);
      },
      share: async (id, license) => {
        await this.opts.setShared?.(id, true);
        await this.share(id, license, true);
        const e = this.shares.get(id);
        return { state: e?.state ?? "off", message: e?.message ?? null };
      },
      canPay: async () => {
        const b = await this.balance((await this.opts.signer()).address);
        return b.enoughForPublish || !!b.sponsored;
      },
      uploaded: (id) => {
        const stats = this.engineStats();
        return (this.shares.get(id)?.infohashes ?? []).reduce((n, h) => n + (stats.byInfohash.get(h)?.uploaded ?? 0), 0);
      },
      remove: async (id) => {
        await this.opts.setShared?.(id, false);
        // For good, not to the Trash: the point is to free the space.
        await this.removeModel(id, (path) => rm(path, { force: true }));
      },
      exists: async (id) => {
        const path = id.replace(/^(gguf|repo):/, "");
        return path === id ? true : !!(await stat(path).catch(() => null));
      },
      notify: (title, body) => this.opts.notify?.(title, body),
      changed: () => this.opts.onModelsChanged(),
      log: (m) => this.log(m),
    };
  }

  // ── Get a model (Hugging Face, Ollama library, ModelScope, a link) ──────

  /** Search Hugging Face as the user types; empty words show popular models; a pasted id or link comes back as `ref`. */
  async hfSearch(req: HfSearchRequest): Promise<HfSearchView> {
    const query = req.query.trim();
    const ref = hfRefFromPaste(query);
    const spec = ref ? `${ref.repo}${ref.revision !== "main" ? `@${ref.revision}` : ""}${ref.file ? `#${ref.file}` : ""}` : null;
    // A pasted link opens straight away; a bare "org/name" may still be half-typed, so it's offered next to the results.
    if (spec && /^(https?:\/\/|hf:|(www\.)?(huggingface\.co|hf\.co)\/)/i.test(query)) return { ref: spec, suggest: null, popular: false, results: [] };
    // Hugging Face can't be asked for "originals only" or for a model family, so with those filters more results
    // are fetched (its most per request) and sorted through here. A family is found by its word, then checked by name.
    const origin = req.origin ?? "any";
    const family = POPULAR_FAMILIES.find((f) => f.id === req.family) ?? null;
    // "Other": no word to search by, so the results are kept when their family isn't a popular one.
    const other = req.family === OTHER_FAMILY;
    const filtered = origin !== "any" || family !== null || other;
    const order = { auto: query ? "downloads" : "trending", trending: "trending", downloads: "downloads", likes: "likes", newest: "created", updated: "updated" } as const;
    const words = family && !query.toLowerCase().includes(family.search) ? `${family.search} ${query}`.trim() : query;
    const all = await searchHf({ query: words, format: req.format, sort: order[req.sort ?? "auto"], limit: filtered ? 50 : 24 }, { token: this.opts.hfToken?.() });
    const found = all.filter((r) => matchesOrigin(r.standing, origin) && (!family || modelBrand(r.id)?.id === family.id) && (!other || familyGroup(modelBrand(r.id)?.id) === OTHER_FAMILY)).slice(0, 24);
    const results = found.map(({ pipeline: _pipeline, ...r }) => ({ ...r, fit: r.sizeBytes === null ? "unknown" : memoryFit(r.sizeBytes) }) satisfies HfSearchItem);
    return { ref: null, suggest: spec, popular: !query && !family && !other && (req.sort ?? "auto") === "auto", results, ...(filtered ? { lookedAt: all.length } : {}) };
  }

  /** List what can be downloaded from a source, with the variant advice for this Mac. */
  async sourceLookup(req: SourceLookupRequest): Promise<SourceListingView> {
    let input = req.input.trim();
    let wantFile: string | undefined;
    if (req.source === "huggingface" && input.includes("#")) [input, wantFile] = input.split("#", 2) as [string, string];
    const listing = await lookupSource(req.source, input, { hfToken: this.opts.hfToken?.(), sha256: req.sha256, signal: AbortSignal.timeout(45_000) }).catch((err: Error) => {
      throw new Error(friendlySourceError(req.source, err.message, !!this.opts.hfToken?.()));
    });
    // Read the start of each GGUF so lone split parts and adapters show as unavailable up front.
    await screenGgufOptions(listing).catch(() => undefined);
    const key = `${listing.source}:${listing.repo}@${listing.pinned || "-"}`;
    this.sourceListings.set(key, listing);
    this.lookupByKey.set(key, { source: req.source, input: req.input.trim(), ...(req.sha256 ? { sha256: req.sha256 } : {}) });
    if (req.source === "huggingface" && !wantFile) wantFile = parseHfRef(input).file;
    const memory = totalmem();
    // Split sets with parts missing are listed (with the reason) but never advised or picked.
    const gguf = listing.options.filter((o): o is Extract<GetOption, { kind: "gguf" }> => o.kind === "gguf" && !o.unavailable);
    const advice = new Map(adviseGguf(gguf, memory).map((a) => [a.id, a]));
    // A pasted file link picks that variant.
    const picked = wantFile ? gguf.find((o) => o.files.some((f) => f.path === wantFile)) : undefined;
    const local = new Set((await listLocalModels(this.root)).map((m) => m.name));
    const options: GetOptionView[] = listing.options.map((o) => {
      const a = advice.get(o.id);
      return {
        id: o.id,
        kind: o.kind,
        label: o.label,
        size: o.size,
        files: o.files.map((f) => ({ path: f.path, size: f.size, role: f.role })),
        targets: viewTargets(o.targets),
        ...("installName" in o ? { installName: o.installName, installed: local.has(o.installName) } : {}),
        ...(o.kind === "gguf" ? { quant: o.quant } : {}),
        ...(a ? { group: a.group, fit: a.fit, hint: a.hint, recommended: picked ? picked.id === o.id : a.recommended } : {}),
        ...(o.kind === "snapshot" && o.incomplete ? { incomplete: o.incomplete } : {}),
        ...(o.kind === "gguf" && o.unavailable ? { unavailable: o.unavailable, group: quantGroup(o.quant), recommended: false, hint: o.unavailable } : {}),
      };
    });
    return { key, source: listing.source, repo: listing.repo, pinned: listing.pinned, options, refused: listing.refused, incomplete: listing.incomplete, memory };
  }

  /**
   * Download one option of a looked-up listing and save it: by default into a folder for this
   * model inside the download folder; or the Hugging Face cache, Ollama, or `folder` (picked by
   * the user). Offers sharing when done.
   */
  sourceDownload(req: SourceDownloadRequest, folder?: string): void {
    const listing = this.sourceListings.get(req.key);
    const option = listing?.options.find((o) => o.id === req.optionId);
    if (!listing || !option) throw new Error("Look the model up again, then download.");
    const kind: InstallTargetKind = req.target === "halo" ? "folder" : req.target;
    if (!option.targets.includes(kind)) throw new Error("That destination isn't available for this model.");
    if (req.target === "folder" && !folder) throw new Error("Pick a folder first.");
    const id = `get:${req.key}:${req.optionId}`;
    const current = this.downloadsById.get(id);
    if (current && current.phase !== "done" && current.phase !== "error") return;
    const name = "installName" in option ? option.installName : listing.repo;
    const ctl = new AbortController();
    this.abortById.set(id, ctl);
    const halo = req.target === "halo" ? sourceSubdir(this.downloadDir(), listing, option) : null;
    const destination = req.target === "ollama" ? "Ollama" : req.target === "hf-cache" ? "Hugging Face cache" : tilde(halo ? halo.modelDir : folder!);
    let last: DownloadStatus = { filesId: id, name, source: listing.source as GetSource, phase: "downloading", downloaded: 0, total: option.size ?? 0, peers: 0, destination };
    const emit = (patch: Partial<DownloadStatus>) => {
      last = { ...last, ...patch };
      this.emitDownload(last);
    };
    emit({});
    this.watchCatalogStatus(id, { files: option.files });
    const lookup = this.lookupByKey.get(req.key);
    if (lookup) {
      const staging = stagingDir(req.target === "ollama" ? { kind: "ollama", root: this.root } : req.target === "hf-cache" ? { kind: "hf-cache", cache: hfHubCache() } : { kind: "folder", dir: halo ? halo.installDir : folder! });
      const parts = option.files.filter((f) => typeof f.sha256 === "string" && /^[0-9a-f]{64}$/.test(f.sha256)).flatMap((f) => [join(staging, `sha256-${f.sha256}`), join(staging, `sha256-${f.sha256}.part`)]);
      this.rememberUnfinished({ id, name, source: listing.source as GetSource, total: option.size ?? 0, destination, startedAt: Date.now(), how: { kind: "source", lookup, optionId: req.optionId, target: req.target, ...(folder ? { folder } : {}) }, parts });
    }
    void (async () => {
      try {
        const target: InstallTarget =
          req.target === "ollama" ? { kind: "ollama", root: this.root } : req.target === "hf-cache" ? { kind: "hf-cache", cache: hfHubCache() } : { kind: "folder", dir: halo ? halo.installDir : folder! };
        if (req.target === "ollama" && option.kind !== "ollama") {
          emit(await this.ollamaAdvice(option.files.filter((f) => f.mediaType === MEDIA_MODEL).length > 1 ? SPLIT_GGUF_MIN_OLLAMA : GGUF_TEMPLATE_MIN_OLLAMA));
        }
        const r = await downloadOption(listing, option, target, {
          signal: ctl.signal,
          onProgress: (n, total) => emit({ phase: option.size !== null && n >= option.size ? "installing" : "downloading", downloaded: n, total: option.size ?? total }),
        });
        // Every file was just checked against the source's own fingerprints: remember where it came from,
        // whatever folder it ends up in, so sharing it later names that release.
        const source = option.kind === "ollama" ? listing.ollamaUpstream : option.kind === "snapshot" ? listing.repoUpstream : option.kind === "gguf" ? listing.ggufUpstream : undefined;
        await this.rememberSource(r.files, source);
        // A source that gave no hashes up front (a plain link): the files have them now.
        if (!this.catalogKeyById.has(id)) this.watchCatalogStatus(id, { files: r.files });
        let shareId: string | undefined;
        const s = r.share;
        if (s.kind === "ollama") {
          shareId = s.name;
          this.filesIdCache.delete(s.name);
          if (option.kind !== "ollama") {
            // A GGUF installed into Ollama is shared as plain GGUF files, with its upstream.
            await this.rememberGguf(s.name, {
              files: r.files.map((f, i) => ({ fileName: f.path.split("/").pop()!, sha256: f.sha256, size: f.size, mediaType: option.files[i]!.mediaType as typeof MEDIA_MODEL })),
              ...(listing.ggufUpstream ? { upstream: listing.ggufUpstream } : {}),
            });
          }
        } else if (s.kind === "files" || s.kind === "repo") {
          // The download folder is always scanned; another folder (or the HF cache) is added to the model folders.
          if (req.target !== "halo") await this.opts.addModelFolder?.(r.target === "hf-cache" ? hfHubCache() : folder!).catch(() => undefined);
          this.folderScan = null;
          shareId = s.kind === "repo" ? `repo:${s.dir}` : `gguf:${await realpath(join(s.dir, s.fileNames[0]!)).catch(() => join(s.dir, s.fileNames[0]!))}`;
        }
        emit({
          phase: "done",
          downloaded: option.size ?? last.downloaded,
          message:
            r.target === "ollama"
              ? "Installed in Ollama"
              : r.target === "hf-cache"
                ? "Saved to the Hugging Face cache"
                : `Saved to ${tilde(r.where)}${r.extras?.includes("Modelfile") ? ", with a Modelfile for Ollama" : ""}`,
          ...(r.runCommand ? { runCommand: r.runCommand } : {}),
          ...(r.target !== "ollama" ? { savedTo: tilde(r.where) } : {}),
          ...(shareId ? { shareId } : {}),
          ...(s.kind === "none" ? { shareNote: s.reason } : {}),
        });
        this.opts.onModelsChanged();
      } catch (err) {
        if (!ctl.signal.aborted && isRetryable(err)) this.retryableIds.add(id);
        emit({ phase: "error", message: ctl.signal.aborted ? "Cancelled" : shortError(err) });
      }
    })();
  }

  // ── Activity ────────────────────────────────────────────────────────────

  async activity(address: string): Promise<Activity> {
    const stats = this.engineStats();
    await this.samplePeers();
    const live = [...this.peerLog.values()].filter((p) => p.connected);
    const sharingPaused = this.opts.settings().sharingPaused === true;
    const seeding = [...this.shares.entries()].map(([name, s]) => ({
      name,
      filesId: s.filesId,
      blobs: s.infohashes.length,
      uploaded: s.infohashes.reduce((n, h) => n + (stats.byInfohash.get(h)?.uploaded ?? 0), 0),
      peers: Math.max(s.infohashes.reduce((n, h) => n + (stats.byInfohash.get(h)?.peers ?? 0), 0), live.filter((p) => s.infohashes.includes(p.infohash)).length),
      state: s.state,
      seeds: live.filter((p) => s.infohashes.includes(p.infohash) && p.progress === 1).length,
      downloaders: live.filter((p) => s.infohashes.includes(p.infohash) && p.progress !== 1).length,
      uploadSpeed: Math.round(live.filter((p) => s.infohashes.includes(p.infohash)).reduce((n, p) => n + p.uploadSpeed, 0)),
      ...(s.infohashes.some((h) => stats.byInfohash.get(h)?.known !== undefined) ? { known: Math.max(...s.infohashes.map((h) => stats.byInfohash.get(h)?.known ?? 0)) } : {}),
    }));
    const indexer = this.indexer();
    const indexerErrors: string[] = [];
    if (this.engineError) indexerErrors.push(this.engineError);
    let spotChecks: Activity["spotChecks"] = null;
    let challenges: Activity["challenges"] = [];
    if (indexer) {
      const me = address.toLowerCase();
      const mine = (
        await indexer.challenges(500).catch((e: Error) => {
          indexerErrors.push(`Spot checks: ${e.message}`);
          return [];
        })
      ).filter((r) => r.address?.toLowerCase() === me);
      const passed = mine.filter((r) => r.ok).length;
      spotChecks = { passed, missed: mine.length - passed };
      challenges = mine
        .slice(0, 20)
        // Newer indexers publish who, whether and when only (no infohash or error text, so wallets can't be tied to endpoints).
        .map((r) => {
          const legacy = r as typeof r & { infohash?: string; error?: string };
          return { ok: r.ok, at: r.at ?? null, ms: r.ms, infohash: legacy.infohash ?? "", ...(legacy.error ? { error: legacy.error } : {}) };
        });
    }
    return {
      sharingPaused,
      seeding,
      notCounted: this.notCountedReason(),
      peers: this.peerRows(),
      uploadedTotal: stats.uploaded,
      peersTotal: stats.peers,
      endpoint: this.announcedEndpoint(),
      reach: this.reach,
      spotChecks,
      challenges,
      indexerErrors,
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.auto.stop();
    for (const id of [...this.resumePlans.keys()]) this.dropResumePlan(id);
    for (const r of this.shareRetries.values()) clearTimeout(r.timer);
    this.shareRetries.clear();
    for (const t of this.listingWatchers.values()) clearTimeout(t);
    this.listingWatchers.clear();
    if (this.announceTimer) clearInterval(this.announceTimer);
    this.announceTimer = null;
    if (this.reachTimer) clearInterval(this.reachTimer);
    this.reachTimer = null;
    if (this.transferTimer) clearInterval(this.transferTimer);
    this.transferTimer = null;
    if (this.peerTimer) clearInterval(this.peerTimer);
    this.peerTimer = null;
    await this.stopEngine();
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

/** What an indexer would answer for a listing it doesn't have yet: just the signed manifest, nobody sharing. */
function ownListingDetail(m: SignedManifest): ModelDetail {
  const entry: CatalogEntry = {
    filesId: m.body.filesId,
    name: m.body.name,
    kind: m.body.kind,
    license: m.body.license,
    licenseRedistributable: false,
    totalSize: m.body.files.reduce((n, f) => n + f.size, 0),
    manifestHash: m.manifestHash,
    publishers: [m.body.publisher],
    attesters: [m.body.publisher],
    upstreamVerified: null,
    seeders: 0,
  };
  return { entry, manifests: [m], seeders: [], torrents: [] };
}

/** Destinations as the page shows them: the Catalog folder first, then the Hugging Face cache, Ollama, another folder. */
export function viewTargets(t: InstallTargetKind[]): GetTarget[] {
  const out: GetTarget[] = [];
  if (t.includes("folder")) out.push("halo");
  if (t.includes("hf-cache")) out.push("hf-cache");
  if (t.includes("ollama")) out.push("ollama");
  if (t.includes("folder")) out.push("folder");
  return out;
}

/** One safe folder name. */
function seg(part: string): string {
  return part.replace(/[^\w.+-]+/g, "-").replace(/^[-.]+/, "").replace(/-+$/, "").slice(0, 120) || "model";
}

/** Where a model goes inside the download folder: `modelDir` is its own folder; `installDir` is what the installer is given (a repository adds its own name). */
interface Subdir {
  modelDir: string;
  installDir: string;
}

/**
 * The per-model folder for Get a model downloads, laid out like LM Studio's (publisher/model):
 *   Hugging Face, ModelScope: <org>/<repo>      Ollama library: Ollama library/<model>-<tag>
 *   a direct link: Links/<file name without extension>
 */
export function sourceSubdir(root: string, listing: Pick<SourceListing, "source" | "repo">, option: GetOption): Subdir {
  if (listing.source === "ollama" && option.kind === "ollama") {
    const { namespace, model, tag } = option.ref;
    const dir = join(root, "Ollama library", ...(namespace === "library" ? [] : [seg(namespace)]), `${seg(model)}-${seg(tag)}`);
    return { modelDir: dir, installDir: dir };
  }
  if (listing.source === "url") {
    const stem = option.label.replace(/\.(gguf|safetensors)$/i, "");
    const dir = join(root, "Links", seg(stem));
    return { modelDir: dir, installDir: dir };
  }
  const [org, repo] = listing.repo.split("/");
  const orgDir = join(root, seg(org ?? "model"));
  const modelDir = join(orgDir, seg(repo ?? org ?? "model"));
  // A snapshot is saved into <installDir>/<repo name>.
  return option.kind === "snapshot" ? { modelDir: join(orgDir, repoFolderName(listing.repo)), installDir: orgDir } : { modelDir, installDir: modelDir };
}

/** The per-model folder for a catalog download, from its signed manifest (upstream repo when it has one, else its name). */
export function catalogSubdir(root: string, body: ModelManifestBody): Subdir {
  if (body.kind === "repo") {
    const parts = body.name.split("/");
    const orgDir = join(root, parts.length > 1 ? seg(parts[0]!) : "Catalog");
    return { modelDir: join(orgDir, repoFolderName(body.name)), installDir: orgDir };
  }
  const up = upstreamOf(body);
  let parts: string[];
  if (up) parts = up.repo.split("/").map(seg);
  else {
    const ref = parseModelName(body.name);
    if (body.kind === "ollama" && ref.host === DEFAULT_HOST) parts = ["Ollama library", ...(ref.namespace === "library" ? [] : [seg(ref.namespace)]), `${seg(ref.model)}-${seg(ref.tag)}`];
    else if (/^(hf\.co|huggingface\.co|modelscope\.cn)$/i.test(ref.host)) parts = [seg(ref.namespace), seg(ref.model)];
    else parts = ["Catalog", `${seg(ref.model)}-${seg(ref.tag)}`];
  }
  const dir = join(root, ...parts);
  return { modelDir: dir, installDir: dir };
}

function targetLabel(t: CatalogTarget, downloadDir: string): string {
  return t.kind === "ollama" ? "Ollama" : t.kind === "hf-cache" ? "Hugging Face cache" : tilde(t.kind === "halo" ? downloadDir : t.dir);
}

function tilde(p: string): string {
  const home = homedir();
  return p === home || p.startsWith(`${home}/`) || (process.platform === "win32" && p.startsWith(`${home}\\`)) ? `~${p.slice(home.length)}` : p;
}

/** The disk a path is on, as people name it: an external volume's name on a Mac, the drive ("D:") on Windows; null for the system disk on a Mac. */
function diskName(real: string): string | null {
  if (process.platform === "win32") return /^([A-Za-z]):/.exec(real)?.[1]?.toUpperCase().concat(":") ?? null;
  return /^\/Volumes\/([^/]+)/.exec(real)?.[1] ?? null;
}

function friendlyPolicyError(msg: string): string {
  if (/not a GGUF/.test(msg)) return "Its weights aren't in the safe GGUF format.";
  if (/layer type not allowed/.test(msg)) return "It contains a kind of file that isn't allowed for sharing.";
  if (/too large/.test(msg)) return "One of its small files is unusually large, so it isn't shared.";
  if (/no weights/.test(msg)) return "It has no model weights.";
  if (/ENOENT|size mismatch/.test(msg)) return "Some of its files are missing or incomplete on disk.";
  return msg;
}

function friendlySourceError(source: GetSource, msg: string, hasToken: boolean): string {
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|timeout|aborted/i.test(msg)) {
    return `Couldn't reach ${source === "huggingface" ? "Hugging Face" : source === "modelscope" ? "ModelScope" : source === "ollama" ? "the Ollama library" : "that website"}. Check your internet connection.`;
  }
  if (source === "huggingface" && /login|licence approval/i.test(msg) && !hasToken) return "This model is gated: it needs a Hugging Face token. Add one in Settings, and accept the model's licence on huggingface.co.";
  if (/answered 429/.test(msg)) return "Too many requests right now. Wait a minute and try again.";
  return msg;
}

function friendlyEngineError(msg: string, s: Settings): string {
  if (/EADDRINUSE/.test(msg)) return `Port ${s.listenPort} is already used by another program. Pick another port in Settings.`;
  if (/ECONNREFUSED|fetch failed/.test(msg) && s.engine.kind === "transmission") {
    return "Couldn't reach Transmission. Make sure it's running with remote access turned on, or switch back to Built-in in Settings.";
  }
  return msg;
}

/** publish() arguments the size a listing of these files will about have, to estimate its fee before it is built. */
function draftPublishArgs(filesId: string, files: ModelFile[]): unknown[] {
  // Each file carries its path, hash, size and torrent; the rest is the publisher, licence and signature.
  const bytes = 1500 + files.reduce((n, f) => n + 260 + toUtf8Bytes(f.path).length, 0);
  return [filesId, `0x${"7b".repeat(32)}`, new Uint8Array(bytes).fill(0x7b)];
}

function shortError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/insufficient funds/i.test(msg)) return "Not enough ETH on Base to pay the network fee.";
  return msg.length > 300 ? `${msg.slice(0, 300)}…` : msg;
}

// ── Catalog helpers ───────────────────────────────────────────────────────

interface ChainHead {
  chainId: number;
  block: number;
  /** Unix seconds when that block was reported. */
  at: number;
  /** Seconds per block, as the indexer measured it from the chain's own timestamps. Null when it doesn't say (an older indexer). */
  blockSeconds: number | null;
}

/** Is a manifest summary's name the one its declared source implies? (See nameAgreesWithUpstream.) */
function summaryAgreesWithUpstream(m: { name: string; upstream?: string }, kind: "ollama" | "files" | "repo"): boolean {
  const u = /^(huggingface|modelscope|ollama):([^@]+)@(.+)$/.exec(m.upstream ?? "");
  if (!u) return false;
  const upstream = u[1] === "ollama" ? { source: "ollama", repo: u[2], revision: u[3], manifestDigest: `sha256:${"0".repeat(64)}` } : kind === "repo" ? { source: u[1], repo: u[2], revision: u[3] } : { hub: u[1], repo: u[2], commit: u[3] };
  return nameAgreesWithUpstream({ kind, name: m.name, upstream } as unknown as ModelManifestBody);
}

/** Same rule as Get a model: a model "fits" under 75% of memory, "tight" in the top fifth of that. */
export function memoryFit(size: number, memory = totalmem()): MemoryFit {
  if (!size || size <= 0) return "unknown";
  const budget = memory * 0.75;
  return size > budget ? "too-big" : size > budget * 0.8 ? "tight" : "fits";
}

/**
 * A block's time when the indexer hasn't read its header yet: estimated from the synced block and
 * the block time the indexer measured from the chain (never an assumed constant). Null without one.
 */
function blockTime(head: ChainHead | null, block: number | null): number | null {
  if (!head || block === null || block > head.block || head.blockSeconds === null) return null;
  return Math.round(head.at - Math.max(0, head.block - block) * head.blockSeconds);
}

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** A Basescan page for a transaction or an address on Base (8453) or Base Sepolia (84532); null for anything else. */
export function explorerUrl(chainId: number | null | undefined, kind: "tx" | "address", value: string): string | null {
  const base = chainId === 8453 ? "https://basescan.org" : chainId === 84532 ? "https://sepolia.basescan.org" : null;
  if (!base || typeof value !== "string" || !(kind === "tx" ? TX_HASH : ADDRESS).test(value)) return null;
  return `${base}/${kind}/${kind === "tx" ? value.toLowerCase() : value}`;
}

/**
 * The only pages openExplorer opens: https://basescan.org (or sepolia.basescan.org) /tx/<0x + 64 hex>
 * or /address/<0x + 40 hex>, nothing else in the URL. Returns the normalised URL, or null.
 */
export function explorerLink(raw: string): string | null {
  if (typeof raw !== "string" || raw.length > 200) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port || u.search || u.hash || raw.includes("?") || raw.includes("#")) return null;
  if (u.hostname !== "basescan.org" && u.hostname !== "sepolia.basescan.org") return null;
  if (!/^\/(tx\/0x[0-9a-fA-F]{64}|address\/0x[0-9a-fA-F]{40})$/.test(u.pathname)) return null;
  return `https://${u.hostname}${u.pathname}`;
}

/** A transaction as the UI shows it, or null when the hash isn't a valid one. */
function txView(chainId: number | null, ref: { txHash?: string | null; blockNumber?: number | null; blockTime?: number | null }): ChainTxView | null {
  if (!ref.txHash || !TX_HASH.test(ref.txHash)) return null;
  return {
    txHash: ref.txHash.toLowerCase(),
    url: explorerUrl(chainId, "tx", ref.txHash),
    blockNumber: typeof ref.blockNumber === "number" ? ref.blockNumber : null,
    blockTime: typeof ref.blockTime === "number" ? ref.blockTime : null,
  };
}

/**
 * The publish transaction of the listing shown: the shown manifest's own transaction, else the
 * indexer's proof when it is for that same manifest. Null when the indexer doesn't report it.
 */
function proofOf(chainId: number | null, e: CatalogEntry, shown: { manifestHash: string; publisher: string; txHash?: string; blockNumber: number; blockTime?: number | null } | null): ProofView | null {
  const p = shown?.txHash ? shown : e.proof && (!shown || e.proof.manifestHash.toLowerCase() === shown.manifestHash.toLowerCase()) ? e.proof : null;
  const t = p ? txView(chainId, p) : null;
  if (!p || !t) return null;
  return { ...t, publisher: p.publisher, publisherUrl: ADDRESS.test(p.publisher) ? explorerUrl(chainId, "address", p.publisher) : null };
}

function upstreamRef(body: ModelManifestBody): UpstreamRefView | null {
  const up = upstreamOf(body);
  if (!up) return null;
  if (up.source === "ollama") {
    const name = ollamaUpstreamName(up);
    return { source: "ollama", repo: name, revision: up.revision, url: `https://ollama.com/${up.repo.startsWith("library/") ? "library/" : ""}${name}` };
  }
  const url = up.source === "huggingface" ? `${HF_ORIGIN}/${up.repo}/tree/${up.revision}` : `${MODELSCOPE_ORIGIN}/models/${up.repo}/files?revision=${up.revision}`;
  return { source: up.source, repo: up.repo, revision: up.revision, url };
}

/** A sponsor as the app names it: its host. */
function sponsorHost(info: SponsorInfo): string {
  try {
    return new URL(info.url).host;
  } catch {
    return info.url;
  }
}

function noGasMessage(address?: string, what = "Vouching"): string {
  return `${what} costs a tiny network fee in ETH on Base, and this app's wallet doesn't have enough. Send a small amount (0.0002 ETH is plenty) to the wallet address shown in Settings${address ? ` (${address})` : ""}, then try again.`;
}

/** Plain words for a failed transaction: no ETH for gas, rejected, or the network's own message. */
function friendlyChainError(err: unknown, address?: string, what = "Vouching"): string {
  const e = err as { code?: string; shortMessage?: string; message?: string };
  const msg = e?.shortMessage ?? e?.message ?? String(err);
  if (e?.code === "INSUFFICIENT_FUNDS" || /insufficient funds/i.test(msg)) return noGasMessage(address, what);
  return shortError(err);
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

const MEDIA_ROLE: Record<string, string> = {
  [MEDIA_MODEL]: "Weights (GGUF)",
  [MEDIA_PROJECTOR]: "Vision projector (GGUF)",
  "application/vnd.ollama.image.template": "Chat template",
  "application/vnd.ollama.image.params": "Parameters",
  "application/vnd.ollama.image.system": "System prompt",
  "application/vnd.ollama.image.license": "Licence",
  "application/vnd.ollama.image.adapter": "Adapter",
  "application/vnd.ollama.image.messages": "Messages",
  "application/vnd.docker.container.image.v1+json": "Ollama config",
  "application/vnd.safetensors": "Weights (safetensors)",
};
const REPO_ROLE: Record<string, string> = { weights: "Weights", config: "Config", tokenizer: "Tokenizer", template: "Chat template", docs: "Docs" };

function fileRole(mediaType: string, role: string, path: string): string {
  if (MEDIA_ROLE[mediaType]) return MEDIA_ROLE[mediaType]!;
  if (REPO_ROLE[role]) return REPO_ROLE[role]!;
  return path.endsWith(".gguf") ? "Weights (GGUF)" : mediaType || "File";
}

/** Hosts the page may ask to open in the browser: the model hubs a manifest can name. */
const HUB_HOSTS = new Set(["huggingface.co", "hf.co", "www.modelscope.cn", "modelscope.cn", "ollama.com"]);

/** A Hugging Face or ModelScope https link, normalised, or null if it's anything else. */
export function hubLink(raw: string): string | null {
  if (raw.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port || !HUB_HOSTS.has(u.hostname)) return null;
  return u.href;
}

/** A model card is cut at this size before it reaches the page (which caps and guards it again). */
const README_MAX_BYTES = 200 * 1024;

/** Read a response body up to `max` bytes (the rest is dropped), as UTF-8. */
async function readCapped(res: Response, max: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = max - n;
    chunks.push(value.byteLength > room ? value.subarray(0, room) : value);
    n += Math.min(value.byteLength, room);
    if (n >= max) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(Buffer.concat(chunks));
}

/** Split YAML front matter ("---" … "---") from a README. */
export function splitFrontMatter(text: string): { front: string | null; body: string } {
  const t = text.replace(/^\uFEFF/, "");
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(t);
  return m ? { front: m[1]!, body: t.slice(m[0].length) } : { front: null, body: t };
}

/** The few front-matter fields shown as tags, read line by line (scalars and simple lists only). */
export function readmeMeta(front: string): NonNullable<ReadmeView["meta"]> {
  const fields = new Map<string, string[]>();
  let current: string | null = null;
  for (const line of front.split(/\r?\n/)) {
    const key = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (key) {
      current = key[1]!;
      const v = key[2]!.trim();
      if (v.startsWith("[") && v.endsWith("]")) fields.set(current, v.slice(1, -1).split(",").map(clean).filter(Boolean));
      else fields.set(current, v ? [clean(v)] : []);
      continue;
    }
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && current) fields.get(current)?.push(clean(item[1]!));
    else if (!/^\s/.test(line)) current = null;
  }
  const list = (k: string, max = 12) => (fields.get(k) ?? []).filter((x) => x && x.length <= 80).slice(0, max);
  return {
    tags: list("tags", 16),
    pipeline: list("pipeline_tag")[0] ?? null,
    library: list("library_name")[0] ?? null,
    baseModel: list("base_model", 4),
    languages: list("language", 12),
    license: list("license")[0] ?? null,
  };
}

function clean(v: string): string {
  return v.trim().replace(/^["']|["']$/g, "").trim();
}
