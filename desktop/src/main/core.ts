/**
 * The ONLY file in the desktop app that imports the halo-models package. Everything
 * protocol-shaped (manifests, registry, torrents, seed claims, indexer client, pulling)
 * lives in ../../../src and is called from here; the rest of the app talks to `Core`.
 *
 * The package source is bundled into dist/main by esbuild (scripts/build.cjs), and its
 * npm dependencies are mirrored in desktop/package.json so electron-builder ships them.
 */
import { existsSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { formatEther, JsonRpcProvider, NonceManager, ZeroAddress, type Signer, type Wallet, type HDNodeWallet } from "ethers";
import type { CatalogEntry } from "../../../src/api.js";
import { IndexerClient } from "../../../src/client.js";
import { publishModel } from "../../../src/commands/publish.js";
import { pullModel } from "../../../src/commands/pull.js";
import { buildSeedClaims, findSeedableModels, SEED_CLAIM_INTERVAL_MS, torrentForBlob } from "../../../src/commands/seed.js";
import { createEngine, type DownloadOptions, type TorrentEngine } from "../../../src/engine/index.js";
import { buildOllamaManifest, licenseIsRedistributable } from "../../../src/manifest.js";
import { listLocalModels, modelsRoot } from "../../../src/ollama.js";
import { readTorrent } from "../../../src/torrent.js";
import type {
  Activity,
  BalanceInfo,
  CatalogItem,
  CatalogResult,
  DownloadStatus,
  LocalModel,
  OllamaStatus,
  Settings,
  ShareState,
} from "../shared/api.js";

type AppWallet = Wallet | HDNodeWallet;

export interface CoreOptions {
  dataDir: string;
  settings: () => Settings;
  signer: () => Promise<AppWallet>;
  onModelsChanged: () => void;
  onDownload: (status: DownloadStatus) => void;
  log?: (msg: string) => void;
}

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
  private shares = new Map<string, ShareEntry>();
  private filesIdCache = new Map<string, { size: number; filesId: string | null; notShareable: string | null }>();
  private catalogCache: { at: number; key: string; entries: CatalogEntry[]; unreachable: string[] } | null = null;
  private downloadsById = new Map<string, DownloadStatus>();
  private announceTimer: NodeJS.Timeout | null = null;
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: CoreOptions) {
    this.log = opts.log ?? ((m) => console.log(`[core] ${m}`));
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
    let value: { size: number; filesId: string | null; notShareable: string | null };
    try {
      const body = await buildOllamaManifest(this.root, name, ZeroAddress, { license: "-", trustBlobNames: true });
      value = { size, filesId: body.filesId, notShareable: null };
    } catch (err) {
      value = { size, filesId: null, notShareable: friendlyPolicyError((err as Error).message) };
    }
    this.filesIdCache.set(name, value);
    return value;
  }

  async listModels(): Promise<LocalModel[]> {
    const local = await listLocalModels(this.root);
    const inCatalog = await this.catalogIds();
    const out: LocalModel[] = [];
    for (const m of local) {
      const id = await this.identify(m.name, m.size);
      const share = this.shares.get(m.name);
      out.push({
        name: m.name,
        size: m.size,
        filesId: id.filesId,
        notShareable: id.notShareable,
        inCatalog: id.filesId ? inCatalog.has(id.filesId) : false,
        shareState: share?.state ?? "off",
        shareMessage: share?.message ?? null,
        suggestedLicense: suggestLicense(m.name),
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
      if (id.filesId) installed.add(id.filesId.toLowerCase());
    }
    const items: CatalogItem[] = entries.map((e) => ({
      filesId: e.filesId,
      name: e.name,
      license: e.license,
      licenseRedistributable: e.licenseRedistributable ?? licenseIsRedistributable(e.license),
      size: e.totalSize,
      seeders: e.seeders,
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

  /**
   * Switch sharing on for one local model. If its content is already in the catalog we
   * just seed (no transaction). Otherwise we publish a signed manifest first, which costs
   * a little gas on Base.
   */
  async share(name: string, license?: string): Promise<void> {
    const model = (await listLocalModels(this.root)).find((m) => m.name === name);
    if (!model) throw new Error(`${name} is no longer in Ollama.`);
    const id = await this.identify(model.name, model.size);
    if (!id.filesId) throw new Error(id.notShareable ?? "This model can't be shared.");
    const indexer = this.indexer();
    if (!indexer) throw new Error("Add at least one indexer in Settings first, so other people can find what you share.");

    this.setShareState(name, { state: "checking", message: "Checking the catalog…", filesId: id.filesId });
    this.catalogCache = null;
    const known = await indexer.model(id.filesId).catch(() => null);
    if (!known) {
      const s = this.opts.settings();
      if (!s.registry) {
        this.setShareState(name, { state: "error", message: "This model is new to the network, and publishing isn't set up yet (no registry address in Settings)." });
        return;
      }
      const wallet = await this.opts.signer();
      const bal = await this.balance(wallet.address);
      if (!bal.enoughForPublish) {
        this.setShareState(name, {
          state: "needs-gas",
          message: bal.error ?? "This model is new to the network. Publishing it needs a tiny amount of ETH on Base to pay the network fee.",
        });
        return;
      }
      this.setShareState(name, { state: "publishing", message: "Publishing to the network… this can take a minute." });
      const provider = new JsonRpcProvider(s.rpcUrl, undefined, { staticNetwork: true });
      try {
        const signer = new NonceManager(wallet.connect(provider)) as unknown as Signer;
        const r = await publishModel({
          root: this.root,
          name,
          signer,
          registry: s.registry,
          indexer,
          license: license || suggestLicense(name),
          fast: true,
          uploadTimeoutMs: 90_000,
        });
        this.log(`published ${name} tx ${r.txHash}`);
      } catch (err) {
        this.setShareState(name, { state: "error", message: `Publishing failed: ${shortError(err)}` });
        return;
      } finally {
        provider.destroy();
      }
    }
    await this.startSharing(name);
  }

  /** Seed one model that the catalog already knows, in place from the Ollama blobs folder. */
  private async startSharing(name: string): Promise<void> {
    const indexer = this.indexer();
    if (!indexer) return;
    this.setShareState(name, { state: "starting", message: "Starting to share…" });
    try {
      const engine = await this.getEngine();
      const seedable = (await findSeedableModels(this.root, indexer, (m) => this.log(m))).find((m) => m.name === name);
      if (!seedable) {
        this.setShareState(name, { state: "error", message: "The network doesn't list this model yet. Try again in a minute." });
        return;
      }
      const blobs = join(this.root, "blobs");
      const infohashes: string[] = [];
      for (const f of seedable.files) {
        const buf = await torrentForBlob(this.root, f, indexer);
        await engine.seed(buf, blobs);
        infohashes.push((await readTorrent(buf)).infohash);
      }
      this.setShareState(name, { state: "sharing", message: null, filesId: seedable.filesId, infohashes });
      await this.announce();
      this.ensureAnnounceLoop();
    } catch (err) {
      this.setShareState(name, { state: "error", message: shortError(err) });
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
    const endpoint = this.engine?.endpoint();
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

  download(filesId: string): void {
    const entry = this.catalogCache?.entries.find((e) => e.filesId.toLowerCase() === filesId.toLowerCase());
    const name = entry?.name ?? filesId.slice(0, 10);
    const total = entry?.totalSize ?? 0;
    const current = this.downloadsById.get(filesId);
    if (current && current.phase !== "done" && current.phase !== "error") return;
    const indexer = this.indexer();
    let last: DownloadStatus = { filesId, name, phase: "finding", downloaded: 0, total, peers: 0 };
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
        const result = await pullModel({ root: this.root, query: filesId, indexer, engine: watched, log: (m) => this.log(m) });
        this.filesIdCache.delete(result.name);
        emit({
          name: result.name,
          phase: "done",
          downloaded: last.total || last.downloaded,
          runCommand: `ollama run ${result.name}`,
          message: "Installed in Ollama",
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
      endpoint: this.engine?.endpoint() ?? null,
      points,
      challenges,
      indexerErrors,
    };
  }

  async stop(): Promise<void> {
    if (this.announceTimer) clearInterval(this.announceTimer);
    this.announceTimer = null;
    await this.stopEngine();
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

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
