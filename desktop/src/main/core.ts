/**
 * The ONLY file in the desktop app that imports the halo-models package. Everything
 * protocol-shaped (manifests, registry, torrents, seed claims, indexer client, pulling)
 * lives in ../../../src and is called from here; the rest of the app talks to `Core`.
 *
 * The package source is bundled into dist/main by esbuild (scripts/build.cjs), and its
 * npm dependencies are mirrored in desktop/package.json so electron-builder ships them.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { homedir, networkInterfaces, totalmem } from "node:os";
import { join } from "node:path";
import { formatEther, JsonRpcProvider, NonceManager, ZeroAddress, type Signer, type Wallet, type HDNodeWallet } from "ethers";
import type { CatalogEntry, ModelDetail } from "../../../src/api.js";
import { IndexerClient } from "../../../src/client.js";
import { publishModel } from "../../../src/commands/publish.js";
import { pullModel } from "../../../src/commands/pull.js";
import {
  buildSeedClaims,
  ggufFilesIdOfOllamaModel,
  SEED_CLAIM_INTERVAL_MS,
  seedableFiles,
  seedableOllamaModel,
  seedableRepo,
  torrentForFile,
  type SeedableModel,
} from "../../../src/commands/seed.js";
import { createEngine, type DownloadOptions, type TorrentEngine } from "../../../src/engine/index.js";
import { httpDownloadLimiter } from "../../../src/throttle.js";
import { detectModelFolders, HashCache, hashesKnown, hashModelFiles, scanGgufFolder, type LocalGgufModel } from "../../../src/folders.js";
import { downloadHfModel, HF_ORIGIN, hfAuthHeaders, hfResolveUrl, listHfGguf, parseHfRef, type HfListing } from "../../../src/hf.js";
import { fetchFollow } from "../../../src/download.js";
import { MODELSCOPE_ORIGIN, modelScopeResolveUrl } from "../../../src/sources/modelscope.js";
import { hfHubCache } from "../../../src/hfcache.js";
import { repoFolderName, type InstallTarget } from "../../../src/install.js";
import { buildOllamaManifest, computeFilesId, licenseIsRedistributable, upstreamOf, type GgufFileInput, type ModelManifestBody, type RepoUpstream, type SignedManifest, type Upstream } from "../../../src/manifest.js";
import { lookalikeWarning } from "../../../src/lookalike.js";
import { checkUpstream } from "../../../src/indexer/witness.js";
import { templateFromFile, templateFromPeers, templateFromUrl, upstreamGgufUrl } from "../../../src/template.js";
import {
  assess,
  checkOllamaLibrary,
  checkUpstreamMatch,
  findSource as findSourceByHash,
  trustedVouchers,
  trustLabel,
  trustMap,
  unverifiedExplanation,
  verifiedSet,
  type TrustMap,
  type UpstreamCheck,
} from "../../../src/trust.js";
import { hashRepoFiles, repoHashesKnown, scanRepoFolder, type LocalRepoModel } from "../../../src/repos.js";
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
import { readTorrent } from "../../../src/torrent.js";
import { isPrivateAddress, localIPv4, openRouterPort, routerHelp, type PortMapping } from "../../../src/reach.js";
import type {
  Activity,
  BalanceInfo,
  CatalogItem,
  CatalogResult,
  IndexerConsistency,
  MemoryFit,
  ModelDetailView,
  ModelFileView,
  ReadmeView,
  UpstreamRefView,
  SourceView,
  UpstreamCheckState,
  DetectedFolder,
  DownloadStatus,
  GetOptionView,
  GetSource,
  GetTarget,
  HfDownloadRequest,
  HfSearchRequest,
  HfSearchItem,
  HfSearchView,
  HfListingView,
  LocalModel,
  OllamaStatus,
  Reachability,
  Settings,
  ShareState,
  SourceDownloadRequest,
  SourceListingView,
  SourceLookupRequest,
  TransferStats,
} from "../shared/api.js";
import { modelFoldersOf } from "./settings.js";

type AppWallet = Wallet | HDNodeWallet;

/** Where a catalog download goes. "halo" is a per-model folder inside the download folder. */
export type CatalogTarget = { kind: "halo" } | { kind: "ollama" } | { kind: "hf-cache" } | { kind: "folder"; dir: string };

export interface CoreOptions {
  dataDir: string;
  settings: () => Settings;
  signer: () => Promise<AppWallet>;
  onModelsChanged: () => void;
  onDownload: (status: DownloadStatus) => void;
  /** Hugging Face token for gated models (sent to huggingface.co only). */
  hfToken?: () => string | undefined;
  /** Add a folder to the scanned model folders (after saving a model there). */
  addModelFolder?: (path: string) => Promise<void>;
  log?: (msg: string) => void;
}

/** A plain GGUF model installed into Ollama by this app (from peers or Hugging Face): how to share it as files again. */
interface GgufRecord {
  files: Array<{ fileName: string; sha256: string; size: number; mediaType: typeof MEDIA_MODEL | typeof MEDIA_PROJECTOR }>;
  upstream?: Upstream;
}

/** What a local model is shared as. */
type ShareSource =
  | { kind: "ollama"; id: string; name: string; size: number }
  | { kind: "files"; id: string; name: string; installName: string; size: number; upstream?: Upstream; folder?: LocalGgufModel; record?: GgufRecord }
  | { kind: "repo"; id: string; name: string; size: number; upstream?: RepoUpstream; repo: LocalRepoModel };

interface ShareEntry {
  state: ShareState;
  message: string | null;
  filesId: string | null;
  infohashes: string[];
}

/** Gas a publish needs, generously: the manifest JSON goes on-chain as calldata. */
const PUBLISH_GAS_ALLOWANCE = 1_500_000n;
const OLLAMA_API = process.env.OLLAMA_HOST
  ? process.env.OLLAMA_HOST.startsWith("http")
    ? process.env.OLLAMA_HOST
    : `http://${process.env.OLLAMA_HOST}`
  : "http://127.0.0.1:11434";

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
  /** Speed tracking per download: last sample and the smoothed rate. */
  private speedById = new Map<string, { at: number; bytes: number; rate: number }>();
  private abortById = new Map<string, AbortController>();
  private uploadSample: { at: number; bytes: number; rate: number } | null = null;
  private announceTimer: NodeJS.Timeout | null = null;
  private readonly log: (msg: string) => void;
  private readonly hashCache: HashCache;
  private hashCacheLoaded: Promise<unknown>;
  private readonly linkDir: string;
  private readonly recordsFile: string;
  private records = new Map<string, GgufRecord>();
  private recordsLoaded: Promise<void>;
  private folderScan: { at: number; key: string; models: LocalGgufModel[]; repos: LocalRepoModel[]; missing: string[] } | null = null;
  private hfListings = new Map<string, HfListing>();
  private sourceListings = new Map<string, SourceListing>();

  constructor(private readonly opts: CoreOptions) {
    this.log = opts.log ?? ((m) => console.log(`[core] ${m}`));
    this.hashCache = new HashCache(join(opts.dataDir, "gguf-hashes.json"));
    this.hashCacheLoaded = this.hashCache.load();
    this.linkDir = join(opts.dataDir, "seed-links");
    this.recordsFile = join(opts.dataDir, "gguf-installs.json");
    this.upstreamFile = join(opts.dataDir, "upstream-checks.json");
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
    const tmp = `${this.recordsFile}.tmp`;
    await mkdir(this.opts.dataDir, { recursive: true });
    await writeFile(tmp, JSON.stringify(Object.fromEntries(this.records), null, 2));
    await rename(tmp, this.recordsFile);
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

  async listModels(): Promise<LocalModel[]> {
    await this.recordsLoaded;
    const local = await listLocalModels(this.root);
    const inCatalog = await this.catalogIds();
    const out: LocalModel[] = [];
    for (const m of local) {
      const id = await this.identify(m.name, m.size);
      const share = this.shares.get(m.name);
      const record = this.records.get(m.name);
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
        suggestedLicense: suggestLicense(record?.upstream?.repo.split("/")[1] ?? m.name),
      });
    }
    const { models } = await this.folderModels();
    for (const fm of models) {
      const filesId = await this.folderFilesId(fm);
      const share = this.shares.get(fm.id);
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
        suggestedLicense: suggestLicense((fm.upstream?.repo.split("/")[1] ?? fm.stem).toLowerCase()),
      });
    }
    for (const rm of (await this.folderModels()).repos) {
      // Hashing a big repository is left for when sharing is switched on (HF cache weights are named by hash anyway).
      const filesId = await this.repoFilesId(rm).catch(() => null);
      const share = this.shares.get(rm.id);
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
        suggestedLicense: suggestLicense((rm.name.split("/").pop() ?? rm.name).toLowerCase()),
      });
    }
    return out;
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
    const head = best ? { chainId: best.chainId, block: best.syncedBlock, at: Math.floor(Date.now() / 1000) } : null;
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

  /** Commit-pinned answers never change; "couldn't tell" is retried after 10 min, a moving Ollama tag after 6 h. */
  private checkFresh(v: { check: UpstreamCheck | null; at: number }, body: ModelManifestBody): boolean {
    const age = Date.now() - v.at;
    if (!v.check || v.check.match === null) return age < 10 * 60_000;
    if (!upstreamOf(body)) return age < 6 * 3600_000;
    return true;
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
        .then(async (check) => {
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
    const tmp = `${this.upstreamFile}.tmp`;
    await writeFile(tmp, JSON.stringify(Object.fromEntries(this.upstreamChecks)));
    await rename(tmp, this.upstreamFile);
  }

  /** The upstream check for a catalog entry's canonical manifest (fetches and verifies the detail first). */
  private async entryUpstream(e: CatalogEntry): Promise<UpstreamCheck | null> {
    const detail = await this.detail(e.filesId).catch(() => null);
    const a = detail ? assess(detail, e.filesId, this.trusted()) : null;
    if (!a?.manifest) {
      // Nothing we could verify: remember that briefly, so the list stops waiting for it.
      this.upstreamChecks.set(e.manifestHash.toLowerCase(), { check: null, at: Date.now() });
      return null;
    }
    return this.upstreamCheck(a.manifest);
  }

  private cachedUpstream(manifestHash: string): UpstreamCheck | null | undefined {
    return this.upstreamChecks.get(manifestHash.toLowerCase())?.check;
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
    const needCheck = entries.filter((e) => !e.revoked && trustedVouchers(e, trusted).length === 0 && (e.upstream || e.kind === "ollama" || e.kind === undefined));
    const pending = needCheck.filter((e) => this.cachedUpstream(e.manifestHash) === undefined).slice(0, 24);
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
    const items: CatalogItem[] = entries.map((e) => {
      // A trusted publisher names its own build.
      const named = e.manifests?.find((m) => !m.revoked && trusted.has(m.publisher)) ?? null;
      const by = e.revoked ? [] : trustedVouchers(e, trusted);
      const check = this.cachedUpstream(e.manifestHash);
      const hasUpstream = !!e.upstream || e.kind === "ollama" || e.kind === undefined;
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
            ? { kind: "verified-upstream", source: check!.source }
            : { kind: "unverified" };
      const name = named?.name ?? e.name;
      const source = named ?? e.manifests?.find((m) => m.manifestHash.toLowerCase() === e.manifestHash.toLowerCase()) ?? null;
      const publishedBlock = source?.blockNumber ?? null;
      const signedAt = this.detailCache.get(e.filesId.toLowerCase())?.detail.manifests.find((m) => m.manifestHash.toLowerCase() === (source?.manifestHash ?? e.manifestHash).toLowerCase())?.body.createdAt ?? null;
      return {
        filesId: e.filesId,
        name,
        format: e.kind === "files" ? "gguf" : e.kind === "repo" ? "safetensors" : "ollama",
        license: named?.license ?? e.license,
        licenseRedistributable: licenseIsRedistributable(named?.license ?? e.license),
        size: e.totalSize,
        seeders: e.seeders,
        claimedSeeders: e.claimedSeeders ?? 0,
        upstream: e.upstream ?? null,
        trust,
        verified: trust.kind === "trusted" || trust.kind === "verified-upstream",
        upstreamCheck,
        attesters: e.attesters.length,
        publishersDisagree: e.publishersDisagree ?? false,
        lookalike: lookalikeWarning(name, e.upstream?.replace(/^(huggingface|modelscope):/, "") ?? null),
        installed: installed.has(e.filesId.toLowerCase()),
        indexer: indexer?.urls[0] ?? "",
        fit: memoryFit(e.totalSize),
        publishedBlock,
        publishedAt: blockTime(head, publishedBlock) ?? signedAt,
        publisher: source?.publisher ?? null,
        publisherLabel: source && trusted.has(source.publisher) ? trusted.get(source.publisher)! : null,
        manifestCount: e.manifests?.length ?? e.publishers.length,
      };
    });
    // Trusted first, then confirmed official releases, then the rest; within each, people sharing, then name.
    const tier = (i: CatalogItem) => (i.trust.kind === "trusted" ? 0 : i.trust.kind === "verified-upstream" ? 1 : i.trust.kind === "unverified" ? 2 : 3);
    items.sort((a, b) => tier(a) - tier(b) || b.seeders - a.seeders || a.name.localeCompare(b.name));
    return { items, unreachable, consistency, memory: totalmem() };
  }

  /** Everything known about one catalog model, re-verified here: manifests, revocations, trust, upstream, chat template. */
  async modelDetail(filesId: string): Promise<ModelDetailView> {
    const detail = await this.detail(filesId, 10_000);
    if (!detail) throw new Error("The indexers don't know this model any more.");
    const trusted = this.trusted();
    const set = verifiedSet(detail, filesId);
    let a = assess(detail, filesId, trusted);
    if (!a.manifest) throw new Error("None of this model's signed manifests check out.");
    const upstream = a.reason === "trusted" || !(upstreamOf(a.manifest.body) || a.manifest.body.kind === "ollama") ? null : await this.upstreamCheck(a.manifest);
    a = assess(detail, filesId, trusted, upstream);
    const b = a.manifest!.body;
    const attesters = new Map((detail.entry.manifests ?? []).map((m) => [m.manifestHash.toLowerCase(), m.attesters]));
    const blocks = new Map((detail.entry.manifests ?? []).map((m) => [m.manifestHash.toLowerCase(), m.blockNumber]));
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
        upstream: up ? `${up.source === "modelscope" ? "ModelScope" : "Hugging Face"} ${up.repo} @ ${up.revision.slice(0, 7)}` : null,
        blockNumber: blocks.get(m.manifestHash.toLowerCase()) ?? null,
        createdAt: m.body.createdAt,
        canonical: m.manifestHash.toLowerCase() === canonicalHash,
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
        const where = await upstreamGgufUrl(b, { hfToken: this.opts.hfToken?.() }).catch(() => null);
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
      manifests,
      template,
      templateError,
      upstreamTemplate,
      templateDiffers: template && upstreamTemplate ? (template.text ?? "") !== (upstreamTemplate.text ?? "") : null,
      explanation: a.verified ? null : unverifiedExplanation(a),
      seeders: detail.entry.seeders,
      claimedSeeders: detail.entry.claimedSeeders ?? 0,
      format: b.kind === "files" ? "gguf" : b.kind === "repo" ? "safetensors" : "ollama",
      size,
      fit: memoryFit(size),
      memory: totalmem(),
      files,
      upstreamRef: upstreamRef(b),
      publisher: b.publisher,
      publisherTrusted: trusted.has(b.publisher) ? trusted.get(b.publisher)! : null,
      createdAt: b.createdAt,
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
    const ref = upstreamRef(a.manifest.body);
    if (!ref) return { upstream: null, markdown: null, meta: null, error: null };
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
  private async templateFor(f: { sha256: string; size: number; torrent?: { infohash: string } }, detail: ModelDetail): Promise<{ text: string | null; from: string }> {
    const key = `sha:${f.sha256}`;
    const hit = this.templateCache.get(key);
    if (hit) return { text: hit.text, from: "this Mac" };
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
      return { text, from: "this Mac" };
    }
    if (!f.torrent) throw new Error("It isn't on this Mac, and there's no torrent to read it from.");
    const buf = await this.indexer()?.torrent(f.torrent.infohash).catch(() => null);
    if (!buf) throw new Error("Couldn't get its torrent to read the template.");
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
    if (body) {
      const up = upstreamOf(body);
      const match = up ? await checkUpstream(body, fetch).catch(() => null) : await checkOllamaLibrary(body);
      const where = up ? `${up.source === "modelscope" ? "ModelScope" : "Hugging Face"} ${up.repo} @ ${up.revision.slice(0, 7)}` : `the Ollama library (${src.name})`;
      if (match === true) return { official: true, verdict: `Matches official release ${where}`, details: [`Every file has the same fingerprint as ${where}.`] };
      if (match === false) details.push(`It says it comes from ${where}, but its files don't match that release.`);
      else details.push(`Couldn't reach ${where} to compare.`);
    }
    const indexer = this.indexer();
    const weights = files.filter((f) => f.mediaType === MEDIA_MODEL || f.mediaType === "application/vnd.safetensors");
    if (indexer && weights[0]) {
      const r = await findSourceByHash(indexer, weights[0].sha256, { trusted: this.trusted(), hfToken: this.opts.hfToken?.() }).catch(() => null);
      if (r) {
        for (const m of r.matches.slice(0, 5)) {
          details.push(`Shared as ${m.name} by ${m.trustedLabel !== null ? trustLabel(this.trusted(), m.publisher) : m.publisher}${m.revoked ? " (revoked)" : ""}${m.upstream ? `: ${m.upstream.detail}` : ""}`);
        }
        if (r.verdict !== "No known source") return { official: !!r.official, verdict: r.verdict, details };
      }
    }
    return { official: false, verdict: "No known source", details };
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
      this.portMapping = await openRouterPort(port, { description: "Halo Catalog" });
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
    await this.applySpeedLimits(next);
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
    if (e) await e.stop().catch(() => {});
  }

  // ── Sharing ─────────────────────────────────────────────────────────────

  private setShareState(name: string, patch: Partial<ShareEntry>) {
    const prev = this.shares.get(name) ?? { state: "off" as ShareState, message: null, filesId: null, infohashes: [] };
    this.shares.set(name, { ...prev, ...patch });
    this.opts.onModelsChanged();
  }

  async balance(address: string): Promise<BalanceInfo> {
    const provider = new JsonRpcProvider(this.opts.settings().rpcUrl, undefined, { staticNetwork: true });
    try {
      const [wei, fee] = await Promise.all([provider.getBalance(address), provider.getFeeData()]);
      const gasPrice = fee.maxFeePerGas ?? fee.gasPrice ?? 0n;
      return {
        address,
        wei: wei.toString(),
        eth: formatEther(wei),
        enoughForPublish: wei > 0n && (gasPrice === 0n || wei >= gasPrice * PUBLISH_GAS_ALLOWANCE),
      };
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
  async share(id: string, license?: string): Promise<void> {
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
    let known = false;
    for (const f of filesIds) if (await indexer.model(f).catch(() => null)) known = true;
    if (!known) {
      const s = this.opts.settings();
      if (!s.registry) {
        this.setShareState(id, { state: "error", message: "This model is new to the network, and publishing isn't set up yet (no registry address in Settings)." });
        return;
      }
      const wallet = await this.opts.signer();
      const bal = await this.balance(wallet.address);
      if (!bal.enoughForPublish) {
        this.setShareState(id, {
          state: "needs-gas",
          message: bal.error ?? "This model is new to the network. Publishing it needs a tiny amount of ETH on Base to pay the network fee.",
        });
        return;
      }
      this.setShareState(id, { state: "publishing", message: "Publishing to the network… this can take a minute." });
      const provider = new JsonRpcProvider(s.rpcUrl, undefined, { staticNetwork: true });
      try {
        const signer = new NonceManager(wallet.connect(provider)) as unknown as Signer;
        const r = await publishModel({
          root: this.root,
          name: src.kind === "files" ? src.installName : src.name,
          signer,
          registry: s.registry,
          indexer,
          license: license || suggestLicense(src.name.toLowerCase()),
          upstream: src.kind === "files" ? src.upstream : undefined,
          fast: true,
          uploadTimeoutMs: 90_000,
          ...(src.kind === "files" ? { gguf: { files: inputs!, linkDir: this.linkDir } } : {}),
          ...(src.kind === "repo" ? { repo: { files: repoInputs!, linkDir: this.linkDir, upstream: src.upstream } } : {}),
        });
        this.log(`published ${src.name} tx ${r.txHash}`);
      } catch (err) {
        this.setShareState(id, { state: "error", message: `Publishing failed: ${shortError(err)}` });
        return;
      } finally {
        provider.destroy();
      }
    }
    await this.startSharing(id);
  }

  /** Seed one model that the catalog already knows, in place (Ollama blobs, or the folder through symlinks). */
  private async startSharing(id: string): Promise<void> {
    const indexer = this.indexer();
    if (!indexer) return;
    this.setShareState(id, { state: "starting", message: "Starting to share…" });
    try {
      const engine = await this.getEngine();
      const src = await this.shareSource(id);
      let seedable: SeedableModel | null;
      if (src.kind === "repo") {
        await this.hashCacheLoaded;
        seedable = await seedableRepo(src.repo, this.hashCache, indexer, this.linkDir, (m) => this.log(m));
      } else if (src.kind === "files" && src.folder) {
        seedable = await seedableFiles(id, await this.filesInputs(src), indexer, this.linkDir, (m) => this.log(m));
      } else {
        seedable = await seedableOllamaModel(this.root, src.name, indexer, (m) => this.log(m));
      }
      if (!seedable) {
        this.setShareState(id, { state: "error", message: "The network doesn't list this model yet. Try again in a minute." });
        return;
      }
      const infohashes: string[] = [];
      for (const f of seedable.files) {
        const dir = seedable.dirs.get(f.sha256)!;
        const buf = await torrentForFile(dir, f, indexer);
        await engine.seed(buf, dir);
        infohashes.push((await readTorrent(buf)).infohash);
      }
      this.setShareState(id, { state: "sharing", message: null, filesId: seedable.filesId, infohashes });
      await this.announce();
      this.ensureAnnounceLoop();
    } catch (err) {
      this.setShareState(id, { state: "error", message: shortError(err) });
    }
  }

  async unshare(name: string): Promise<void> {
    const entry = this.shares.get(name);
    this.shares.delete(name);
    if (entry && this.engine) {
      const stillUsed = new Set([...this.shares.values()].flatMap((s) => s.infohashes));
      for (const h of entry.infohashes) if (!stillUsed.has(h)) await this.engine.remove(h).catch(() => {});
    }
    this.opts.onModelsChanged();
  }

  /** Resume sharing for the models switched on in a previous session (catalog models only: no gas spent at startup). */
  restore(names: string[]): void {
    for (const n of names) void this.startSharing(n);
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
      for (const r of await indexer.postSeeds(claim)) if (!r.ok) this.log(`seed claim to ${r.url} failed: ${r.error}`);
    }
  }

  sharingSummary(): { models: number; peers: number } {
    const models = [...this.shares.values()].filter((s) => s.state === "sharing").length;
    return { models, peers: this.engineStats().peers };
  }

  /** Upload/peer counters, when the engine exposes them (duck-typed: not part of TorrentEngine yet). */
  private engineStats(): { uploaded: number; peers: number; byInfohash: Map<string, { uploaded: number; peers: number }> } {
    const e = this.engine as unknown as { stats?: () => Array<{ infohash: string; uploaded: number; peers: number }> } | null;
    const byInfohash = new Map<string, { uploaded: number; peers: number }>();
    let uploaded = 0;
    let peers = 0;
    try {
      for (const t of e?.stats?.() ?? []) {
        byInfohash.set(t.infohash, { uploaded: t.uploaded, peers: t.peers });
        uploaded += t.uploaded;
        peers += t.peers;
      }
    } catch {
      // Stats are best-effort.
    }
    return { uploaded, peers, byInfohash };
  }

  // ── Downloads ───────────────────────────────────────────────────────────

  downloads(): DownloadStatus[] {
    return [...this.downloadsById.values()];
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
    const speed = s.phase === "downloading" || s.phase === "finding" ? sample.rate : 0;
    const left = s.total > 0 ? s.total - s.downloaded : 0;
    const out: DownloadStatus = {
      ...s,
      startedAt,
      updatedAt: now,
      speed,
      etaSeconds: speed > 1024 && left > 0 ? Math.round(left / speed) : null,
      cancellable: !finished && this.abortById.has(s.filesId),
      ...(finished ? { finishedAt: s.finishedAt ?? prev?.finishedAt ?? now } : { finishedAt: undefined }),
    };
    if (finished) {
      this.speedById.delete(s.filesId);
      this.abortById.delete(s.filesId);
    }
    this.downloadsById.set(s.filesId, out);
    this.opts.onDownload(out);
  }

  /** Network totals for the Downloads screen; cheap enough to poll every second. */
  transferStats(): TransferStats {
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

  cancelDownload(id: string): void {
    const ctl = this.abortById.get(id);
    if (!ctl) throw new Error("This download can't be stopped.");
    ctl.abort();
  }

  /** Drop finished and failed downloads from the list; running ones stay. */
  clearDownloads(): DownloadStatus[] {
    for (const [id, d] of this.downloadsById) if (d.phase === "done" || d.phase === "error") this.downloadsById.delete(id);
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
    void (async () => {
      try {
        const detail = await this.detail(filesId, 10_000);
        if (!detail) throw new Error("The indexers don't know this model any more.");
        const trusted = this.trusted();
        let a = assess(detail, filesId, trusted);
        if (!a.verified && a.manifest && !a.revoked) a = assess(detail, filesId, trusted, await this.upstreamCheck(a.manifest));
        if (!a.verified && !allowUnverified) {
          emit({ phase: "error", needsConfirm: true, message: "This model is unverified. Confirm to download it anyway." });
          return;
        }
        const mb = a.manifest!.body;
        if (target.kind === "ollama" && mb.kind === "repo") throw new Error("Ollama can't load a safetensors model. Save it to your Halo Catalog folder or the Hugging Face cache.");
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
        const engine = await this.getEngine();
        // pullModel has no progress callback yet, so watch the engine's downloads instead.
        // A Proxy keeps `instanceof WebTorrentEngine` (used by pull to add seeders as peers) true.
        let done = 0;
        const watched = new Proxy(engine, {
          get(target, prop, receiver) {
            if (prop !== "download") return Reflect.get(target, prop, receiver);
            return async (buf: Buffer, dir: string, o: DownloadOptions = {}) => {
              emit({ phase: "downloading" });
              let blobBytes = 0;
              await target.download(buf, dir, {
                ...o,
                onProgress: (p) => {
                  blobBytes = p.total;
                  emit({ downloaded: done + p.downloaded, peers: p.peers });
                  o.onProgress?.(p);
                },
              });
              done += blobBytes;
              emit({ phase: "verifying", downloaded: done });
            };
          },
        });
        const result = await pullModel({ root: this.root, query: filesId, indexer, engine: watched, trusted, target: install, hfToken: this.opts.hfToken?.(), log: (m) => this.log(m) });
        this.filesIdCache.delete(result.name);
        const b = result.manifest.body;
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
            result.install.target === "ollama"
              ? "Installed in Ollama"
              : result.install.target === "hf-cache"
                ? "Saved to the Hugging Face cache"
                : `Saved to ${tilde(result.install.where)}`,
        });
        this.opts.onModelsChanged();
      } catch (err) {
        emit({ phase: "error", message: shortError(err) });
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
    void (async () => {
      try {
        const target: InstallTarget = toFolder ? { kind: "folder", dir: toFolder } : { kind: "ollama", root: this.root };
        if (!toFolder) emit(await this.ollamaAdvice(model.files.filter((f) => f.mediaType === MEDIA_MODEL).length > 1 ? SPLIT_GGUF_MIN_OLLAMA : GGUF_TEMPLATE_MIN_OLLAMA));
        const r = await downloadHfModel(listing, model, target, {
          token: this.opts.hfToken?.(),
          onProgress: (n, total) => emit({ phase: n >= total ? "installing" : "downloading", downloaded: n }),
        });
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
          ...(r.target === "folder" ? { savedTo: tilde(r.where) } : { shareId: r.where, suggestedLicense: suggestLicense(listing.repo.split("/")[1]!.toLowerCase()) }),
        });
        this.opts.onModelsChanged();
      } catch (err) {
        emit({ phase: "error", message: shortError(err) });
      }
    })();
  }

  // ── Get a model (Hugging Face, Ollama library, ModelScope, a link) ──────

  /** Search Hugging Face as the user types; empty words show popular models; a pasted id or link comes back as `ref`. */
  async hfSearch(req: HfSearchRequest): Promise<HfSearchView> {
    const query = req.query.trim();
    const ref = hfRefFromPaste(query);
    const spec = ref ? `${ref.repo}${ref.revision !== "main" ? `@${ref.revision}` : ""}${ref.file ? `#${ref.file}` : ""}` : null;
    // A pasted link opens straight away; a bare "org/name" may still be half-typed, so it's offered next to the results.
    if (spec && /^(https?:\/\/|hf:|(www\.)?(huggingface\.co|hf\.co)\/)/i.test(query)) return { ref: spec, suggest: null, popular: false, results: [] };
    const found = await searchHf({ query, format: req.format, sort: query ? "downloads" : "trending", limit: 24 }, { token: this.opts.hfToken?.() });
    const results = found.map(({ pipeline: _pipeline, ...r }) => ({ ...r, fit: r.sizeBytes === null ? "unknown" : memoryFit(r.sizeBytes) }) satisfies HfSearchItem);
    return { ref: null, suggest: spec, popular: !query, results };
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
          ...(shareId ? { shareId, suggestedLicense: suggestLicense((listing.repo.split("/").pop() ?? listing.repo).toLowerCase()) } : {}),
          ...(s.kind === "none" ? { shareNote: s.reason } : {}),
        });
        this.opts.onModelsChanged();
      } catch (err) {
        emit({ phase: "error", message: ctl.signal.aborted ? "Cancelled" : shortError(err) });
      }
    })();
  }

  // ── Activity ────────────────────────────────────────────────────────────

  async activity(address: string): Promise<Activity> {
    const stats = this.engineStats();
    const seeding = [...this.shares.entries()].map(([name, s]) => ({
      name,
      filesId: s.filesId,
      blobs: s.infohashes.length,
      uploaded: s.infohashes.reduce((n, h) => n + (stats.byInfohash.get(h)?.uploaded ?? 0), 0),
      peers: s.infohashes.reduce((n, h) => n + (stats.byInfohash.get(h)?.peers ?? 0), 0),
      state: s.state,
    }));
    const indexer = this.indexer();
    const indexerErrors: string[] = [];
    if (this.engineError) indexerErrors.push(this.engineError);
    let points: Activity["points"] = null;
    let challenges: Activity["challenges"] = [];
    if (indexer) {
      const me = address.toLowerCase();
      const [p, c] = await Promise.all([
        indexer.points().catch((e: Error) => {
          indexerErrors.push(`Points: ${e.message}`);
          return [];
        }),
        indexer.challenges(100).catch((e: Error) => {
          indexerErrors.push(`Challenges: ${e.message}`);
          return [];
        }),
      ]);
      const row = p.find((r) => r.address.toLowerCase() === me);
      points = row ? { points: row.points, passed: row.passed, failed: row.failed } : { points: 0, passed: 0, failed: 0 };
      challenges = c
        .filter((r) => r.address?.toLowerCase() === me)
        .slice(0, 20)
        .map((r) => ({ ok: r.ok, at: r.at ?? null, ms: r.ms, infohash: r.infohash, ...(r.error ? { error: r.error } : {}) }));
    }
    return {
      seeding,
      uploadedTotal: stats.uploaded,
      peersTotal: stats.peers,
      endpoint: this.announcedEndpoint(),
      reach: this.reach,
      points,
      challenges,
      indexerErrors,
    };
  }

  async stop(): Promise<void> {
    if (this.announceTimer) clearInterval(this.announceTimer);
    this.announceTimer = null;
    if (this.reachTimer) clearInterval(this.reachTimer);
    this.reachTimer = null;
    await this.stopEngine();
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

/** Destinations as the page shows them: the Halo Catalog folder first, then the Hugging Face cache, Ollama, another folder. */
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
  return p === home || p.startsWith(`${home}/`) ? `~${p.slice(home.length)}` : p;
}

const LICENSE_GUESSES: Array<[RegExp, string]> = [
  [/^llama3\.3/, "llama3.3"],
  [/^llama3\.2/, "llama3.2"],
  [/^llama3\.1/, "llama3.1"],
  [/^llama3/, "llama3"],
  [/^llama4/, "llama4"],
  [/^gemma/, "gemma"],
  [/^qwen/, "qwen"],
  [/^deepseek/, "deepseek"],
  [/^(mistral|mixtral|phi|granite|olmo|smollm)/, "Apache-2.0"],
];

export function suggestLicense(name: string): string {
  const base = name.split("/").pop() ?? name;
  for (const [re, id] of LICENSE_GUESSES) if (re.test(base)) return id;
  return "Apache-2.0";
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
  if (source === "huggingface" && /login|licence|token/i.test(msg) && !hasToken) return "This model is gated: it needs a Hugging Face token. Add one in Settings, and accept the model's licence on huggingface.co.";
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
}

/** Same rule as Get a model: a model "fits" under 75% of memory, "tight" in the top fifth of that. */
export function memoryFit(size: number, memory = totalmem()): MemoryFit {
  if (!size || size <= 0) return "unknown";
  const budget = memory * 0.75;
  return size > budget ? "too-big" : size > budget * 0.8 ? "tight" : "fits";
}

/** Base and Base Sepolia make a block every 2 seconds, so a block's age is known closely enough for "3 d ago". */
function blockTime(head: ChainHead | null, block: number | null): number | null {
  if (!head || block === null || block > head.block || (head.chainId !== 8453 && head.chainId !== 84532)) return null;
  return head.at - Math.max(0, head.block - block) * 2;
}

function upstreamRef(body: ModelManifestBody): UpstreamRefView | null {
  const up = upstreamOf(body);
  if (!up) return null;
  const url = up.source === "huggingface" ? `${HF_ORIGIN}/${up.repo}/tree/${up.revision}` : `${MODELSCOPE_ORIGIN}/models/${up.repo}/files?revision=${up.revision}`;
  return { source: up.source, repo: up.repo, revision: up.revision, url };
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
const HUB_HOSTS = new Set(["huggingface.co", "hf.co", "www.modelscope.cn", "modelscope.cn"]);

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

const README_MAX_BYTES = 512 * 1024;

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
