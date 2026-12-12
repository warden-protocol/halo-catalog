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
import type { CatalogEntry } from "../../../src/api.js";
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
import { detectModelFolders, HashCache, hashesKnown, hashModelFiles, scanGgufFolder, type LocalGgufModel } from "../../../src/folders.js";
import { downloadHfModel, listHfGguf, parseHfRef, type HfListing } from "../../../src/hf.js";
import { hfHubCache } from "../../../src/hfcache.js";
import type { InstallTarget } from "../../../src/install.js";
import { buildOllamaManifest, computeFilesId, licenseIsRedistributable, type GgufFileInput, type RepoUpstream, type Upstream } from "../../../src/manifest.js";
import { hashRepoFiles, repoHashesKnown, scanRepoFolder, type LocalRepoModel } from "../../../src/repos.js";
import { adviseGguf, downloadOption, hfRefFromPaste, lookupSource, searchHf, type GetOption, type SourceListing } from "../../../src/sources/index.js";
import { blobPath, listLocalModels, MEDIA_MODEL, MEDIA_PROJECTOR, modelsRoot, parseModelName, readOllamaManifest } from "../../../src/ollama.js";
import { readTorrent } from "../../../src/torrent.js";
import { isPrivateAddress, localIPv4, openRouterPort, routerHelp, type PortMapping } from "../../../src/reach.js";
import type {
  Activity,
  BalanceInfo,
  CatalogItem,
  CatalogResult,
  DetectedFolder,
  DownloadStatus,
  GetOptionView,
  GetSource,
  HfDownloadRequest,
  HfSearchRequest,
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
} from "../shared/api.js";

type AppWallet = Wallet | HDNodeWallet;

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
  private catalogCache: { at: number; key: string; entries: CatalogEntry[]; unreachable: string[] } | null = null;
  private downloadsById = new Map<string, DownloadStatus>();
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

  async detectFolders(): Promise<DetectedFolder[]> {
    const added = new Set(this.opts.settings().modelFolders);
    return (await detectModelFolders()).map((f) => ({ ...f, added: added.has(f.path) }));
  }

  /** Scan the configured folders (cached briefly: a walk of a big folder is not free). */
  private async folderModels(maxAgeMs = 20_000): Promise<{ models: LocalGgufModel[]; repos: LocalRepoModel[]; missing: string[] }> {
    const folders = this.opts.settings().modelFolders;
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

  private async fetchCatalog(q: string, maxAgeMs = 15_000): Promise<{ entries: CatalogEntry[]; unreachable: string[] }> {
    const indexer = this.indexer();
    if (!indexer) return { entries: [], unreachable: [] };
    const key = `${indexer.urls.join(",")}|${q}`;
    if (this.catalogCache && this.catalogCache.key === key && Date.now() - this.catalogCache.at < maxAgeMs) {
      return this.catalogCache;
    }
    // Ask each indexer separately so one being down is reported, not fatal.
    const health = await indexer.health();
    const up = health.filter((h) => h.ok).map((h) => h.url);
    const unreachable = health.filter((h) => !h.ok).map((h) => h.url);
    const entries = up.length ? await new IndexerClient(up, 10_000).catalog(q || undefined).catch(() => []) : [];
    this.catalogCache = { at: Date.now(), key, entries, unreachable };
    return { entries, unreachable };
  }

  private async catalogIds(): Promise<Set<string>> {
    const { entries } = await this.fetchCatalog("", 30_000).catch(() => ({ entries: [] as CatalogEntry[] }));
    return new Set(entries.map((e) => e.filesId.toLowerCase()));
  }

  async catalog(query: string): Promise<CatalogResult> {
    const indexer = this.indexer();
    const { entries, unreachable } = await this.fetchCatalog(query.trim(), 5_000);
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
    const items: CatalogItem[] = entries.map((e) => ({
      filesId: e.filesId,
      name: e.name,
      format: e.kind === "files" ? "gguf" : e.kind === "repo" ? "safetensors" : "ollama",
      license: e.license,
      licenseRedistributable: e.licenseRedistributable ?? licenseIsRedistributable(e.license),
      size: e.totalSize,
      seeders: e.seeders,
      upstream: e.upstream ?? null,
      trust:
        e.upstreamVerified === true
          ? { kind: "verified-upstream" }
          : e.attesters.length >= 2
            ? { kind: "vouched", operators: e.attesters.length }
            : { kind: "unverified" },
      installed: installed.has(e.filesId.toLowerCase()),
      indexer: indexer?.urls[0] ?? "",
    }));
    items.sort((a, b) => b.seeders - a.seeders || a.name.localeCompare(b.name));
    return { items, unreachable };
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
            : await createEngine({ engine: "webtorrent", port: s.listenPort, advertise: this.advertiseHost() });
        this.engine = engine;
        this.engineError = null;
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
      this.portMapping = await openRouterPort(port, { description: "Halo Models" });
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
  async applySettings(prev: Settings, next: Settings): Promise<void> {
    this.catalogCache = null;
    const engineKey = (s: Settings) => JSON.stringify([s.engine, s.listenPort, s.advertiseHost]);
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
    this.downloadsById.set(s.filesId, s);
    this.opts.onDownload(s);
  }

  /** Download from peers into Ollama, or (plain GGUF models) into `toFolder`. */
  download(filesId: string, toFolder?: string): void {
    const entry = this.catalogCache?.entries.find((e) => e.filesId.toLowerCase() === filesId.toLowerCase());
    const name = entry?.name ?? filesId.slice(0, 10);
    const total = entry?.totalSize ?? 0;
    const current = this.downloadsById.get(filesId);
    if (current && current.phase !== "done" && current.phase !== "error") return;
    const indexer = this.indexer();
    let last: DownloadStatus = { filesId, name, source: "peers", phase: "finding", downloaded: 0, total, peers: 0 };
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
        // Repositories default to the Hugging Face cache (when they came from Hugging Face); GGUF models to Ollama.
        const target: InstallTarget | undefined = toFolder ? { kind: "folder", dir: toFolder } : entry?.kind === "repo" ? undefined : { kind: "ollama", root: this.root };
        const result = await pullModel({ root: this.root, query: filesId, indexer, engine: watched, ...(target ? { target } : {}), hfToken: this.opts.hfToken?.(), log: (m) => this.log(m) });
        this.filesIdCache.delete(result.name);
        const b = result.manifest.body;
        if (b.kind === "files" && result.install.target === "ollama") {
          await this.rememberGguf(b.name, {
            files: b.files.map((f) => ({ fileName: f.path, sha256: f.sha256, size: f.size, mediaType: f.mediaType as typeof MEDIA_MODEL })),
            ...(b.upstream ? { upstream: b.upstream } : {}),
          });
        }
        if (result.install.target !== "ollama") {
          await this.opts.addModelFolder?.(result.install.target === "hf-cache" ? hfHubCache() : toFolder!).catch(() => undefined);
          this.folderScan = null;
        }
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
    const results = await searchHf({ query, format: req.format, sort: query ? "downloads" : "trending", limit: 24 }, { token: this.opts.hfToken?.() });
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
    const key = `${listing.source}:${listing.repo}@${listing.pinned || "-"}`;
    this.sourceListings.set(key, listing);
    if (req.source === "huggingface" && !wantFile) wantFile = parseHfRef(input).file;
    const memory = totalmem();
    const gguf = listing.options.filter((o): o is Extract<GetOption, { kind: "gguf" }> => o.kind === "gguf");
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
        targets: o.targets,
        ...("installName" in o ? { installName: o.installName, installed: local.has(o.installName) } : {}),
        ...(o.kind === "gguf" ? { quant: o.quant } : {}),
        ...(a ? { group: a.group, fit: a.fit, hint: a.hint, recommended: picked ? picked.id === o.id : a.recommended } : {}),
        ...(o.kind === "snapshot" && o.incomplete ? { incomplete: o.incomplete } : {}),
      };
    });
    return { key, source: listing.source, repo: listing.repo, pinned: listing.pinned, options, refused: listing.refused, incomplete: listing.incomplete, memory };
  }

  /** Download one option of a looked-up listing and install it; offers sharing when done. */
  sourceDownload(req: SourceDownloadRequest, folder?: string): void {
    const listing = this.sourceListings.get(req.key);
    const option = listing?.options.find((o) => o.id === req.optionId);
    if (!listing || !option) throw new Error("Look the model up again, then download.");
    if (!option.targets.includes(req.target)) throw new Error("That destination isn't available for this model.");
    const id = `get:${req.key}:${req.optionId}`;
    const current = this.downloadsById.get(id);
    if (current && current.phase !== "done" && current.phase !== "error") return;
    const name = "installName" in option ? option.installName : listing.repo;
    let last: DownloadStatus = { filesId: id, name, source: listing.source as GetSource, phase: "downloading", downloaded: 0, total: option.size ?? 0, peers: 0 };
    const emit = (patch: Partial<DownloadStatus>) => {
      last = { ...last, ...patch };
      this.emitDownload(last);
    };
    emit({});
    void (async () => {
      try {
        const target: InstallTarget = req.target === "ollama" ? { kind: "ollama", root: this.root } : req.target === "hf-cache" ? { kind: "hf-cache", cache: hfHubCache() } : { kind: "folder", dir: folder! };
        const r = await downloadOption(listing, option, target, {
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
          await this.opts.addModelFolder?.(r.target === "hf-cache" ? hfHubCache() : folder!).catch(() => undefined);
          this.folderScan = null;
          shareId = s.kind === "repo" ? `repo:${s.dir}` : `gguf:${await realpath(join(s.dir, s.fileNames[0]!)).catch(() => join(s.dir, s.fileNames[0]!))}`;
        }
        emit({
          phase: "done",
          downloaded: option.size ?? last.downloaded,
          message: r.target === "ollama" ? "Installed in Ollama" : r.target === "hf-cache" ? "Saved to the Hugging Face cache" : `Saved to ${tilde(r.where)}`,
          ...(r.runCommand ? { runCommand: r.runCommand } : {}),
          ...(r.target !== "ollama" ? { savedTo: tilde(r.where) } : {}),
          ...(shareId ? { shareId, suggestedLicense: suggestLicense((listing.repo.split("/").pop() ?? listing.repo).toLowerCase()) } : {}),
          ...(s.kind === "none" ? { shareNote: s.reason } : {}),
        });
        this.opts.onModelsChanged();
      } catch (err) {
        emit({ phase: "error", message: shortError(err) });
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
