import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "../../../src/atomic.js";
import type { AutoCatalogEntry, AutoCatalogSettings, AutoCatalogStatus, DownloadStatus, GetOptionView, HfSearchItem, RepoOnHalo, ShareState, SourceListingView } from "../shared/api.js";

/**
 * Auto Catalog: catalogues what isn't catalogued yet. Now and then it reads Hugging Face's
 * popular models (with the person's filters), leaves out what the catalog already has, downloads
 * the first one that fits, publishes it with the licence its Hugging Face page states, and shares
 * it. One model at a time. Models it added are pruned when nobody downloads them.
 *
 * It only drives the core through `AutoHost`, so it is the same on the Mac, Windows and a server.
 */
export interface AutoHost {
  settings(): AutoCatalogSettings;
  popular(filters: Pick<AutoCatalogSettings, "format" | "origin">): Promise<HfSearchItem[]>;
  /** What the catalog already has from these repositories. */
  onCatalog(repos: string[]): Promise<Record<string, RepoOnHalo>>;
  /** The licence the repository's Hugging Face page states (an identifier), or null. */
  license(repo: string): Promise<string | null>;
  lookup(repo: string): Promise<SourceListingView>;
  /** Is this exact option already listed (by its files)? */
  listed(key: string, optionId: string): Promise<boolean>;
  /** Start downloading into the download folder; returns the download's id. */
  download(key: string, optionId: string): string;
  downloadStatus(id: string): DownloadStatus | undefined;
  resumeDownload(id: string): Promise<boolean>;
  /** Switch sharing on (remembered across restarts) and publish if new. Never asks: turning Auto Catalog on is the consent. */
  share(modelId: string, license: string): Promise<{ state: ShareState; message: string | null }>;
  /** Enough ETH on Base for a publish? */
  canPay(): Promise<boolean>;
  /** Bytes sent to others for this model since the app started. */
  uploaded(modelId: string): number;
  /** Stop sharing and delete the files for good. */
  remove(modelId: string): Promise<void>;
  /** Is the model still there? */
  exists(modelId: string): Promise<boolean>;
  notify(title: string, body: string): void;
  changed(): void;
  log(msg: string): void;
}

interface Skip {
  reason: string;
  until: number;
}

interface Saved {
  entries: AutoCatalogEntry[];
  skips: Record<string, Skip>;
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GB = 1024 ** 3;

export interface AutoTimings {
  /** Between looks when there's nothing to do. Default 6 hours. */
  idleMs?: number;
  /** After a model is added, before looking for the next. Default 1 minute. */
  nextMs?: number;
  /** While models wait for ETH, how often the balance is checked. Default 15 minutes. */
  gasMs?: number;
  /** How often a running download is checked. Default 5 seconds. */
  pollMs?: number;
  /** First look after start. Default 1 minute. */
  firstMs?: number;
  now?: () => number;
}

export class AutoCatalog {
  private entries: AutoCatalogEntry[] = [];
  private skips = new Map<string, Skip>();
  /** Each model's upload counter when last read (the engine's counters restart with the app). */
  private seen = new Map<string, number>();
  private readonly file: string;
  private loaded: Promise<void>;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private activity: AutoCatalogStatus["activity"] = "idle";
  private message: string | null = null;
  private lastRunAt: number | null = null;
  private nextRunAt: number | null = null;
  private gasNotified = false;
  private stopped = false;
  private readonly t: Required<AutoTimings>;

  constructor(
    dataDir: string,
    private readonly host: AutoHost,
    timings: AutoTimings = {},
  ) {
    this.t = { idleMs: 6 * HOUR, nextMs: 60_000, gasMs: 15 * 60_000, pollMs: 5000, firstMs: 60_000, now: Date.now, ...timings };
    this.file = join(dataDir, "auto-catalog.json");
    this.loaded = readFile(this.file, "utf8").then(
      (raw) => {
        const s = JSON.parse(raw) as Saved;
        if (Array.isArray(s.entries)) this.entries = s.entries.filter((e) => e && typeof e.repo === "string");
        for (const [k, v] of Object.entries(s.skips ?? {})) if (v && typeof v.until === "number") this.skips.set(k, v);
      },
      () => {},
    );
  }

  /** Start the schedule (after the app is up). */
  start(): void {
    this.schedule(this.t.firstMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Settings changed: switching on (or changing the filters) looks again soon. */
  settingsChanged(prev: AutoCatalogSettings, next: AutoCatalogSettings): void {
    if (!next.enabled) {
      this.activity = "off";
      this.message = null;
      this.host.changed();
      return;
    }
    if (!prev.enabled || prev.format !== next.format || prev.origin !== next.origin || next.maxModelGB > prev.maxModelGB || next.spaceGB > prev.spaceGB) {
      // New filters can change what was "too big" or "nothing fits".
      for (const [k, v] of this.skips) if (v.reason === "too big") this.skips.delete(k);
      this.schedule(2000);
    }
  }

  /** Model ids it added, for the "Auto" mark. */
  ids(): Set<string> {
    return new Set(this.entries.map((e) => e.modelId).filter((id): id is string => !!id));
  }

  async status(): Promise<AutoCatalogStatus> {
    await this.loaded;
    const s = this.host.settings();
    return {
      enabled: s.enabled,
      activity: s.enabled ? this.activity : "off",
      message: s.enabled ? this.message : null,
      usedBytes: this.used(),
      spaceBytes: s.spaceGB * GB,
      entries: [...this.entries].sort((a, b) => b.addedAt - a.addedAt),
      waitingForGas: this.entries.filter((e) => e.state === "needs-gas").length,
      lastRunAt: this.lastRunAt,
      nextRunAt: s.enabled ? this.nextRunAt : null,
    };
  }

  /** Look now. Resolves when this round is done (a download keeps going after). */
  async runNow(): Promise<AutoCatalogStatus> {
    await this.run();
    return this.status();
  }

  private schedule(ms: number): void {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.nextRunAt = this.t.now() + ms;
    this.timer = setTimeout(() => void this.run(), ms);
    this.timer.unref?.();
  }

  private run(): Promise<void> {
    if (!this.running) {
      this.running = this.round()
        .catch((err: Error) => {
          this.set("error", err.message);
          this.host.log(`auto catalog: ${err.message}`);
          this.schedule(HOUR);
        })
        .finally(() => {
          this.running = null;
        });
    }
    return this.running;
  }

  private set(activity: AutoCatalogStatus["activity"], message: string | null): void {
    this.activity = activity;
    this.message = message;
    this.host.changed();
  }

  private used(): number {
    return this.entries.reduce((n, e) => n + e.bytes, 0);
  }

  private async save(): Promise<void> {
    const saved: Saved = { entries: this.entries, skips: Object.fromEntries(this.skips) };
    await writeFileAtomic(this.file, JSON.stringify(saved, null, 2)).catch((e: Error) => this.host.log(`auto catalog: saving: ${e.message}`));
  }

  private skip(repo: string, reason: string, days: number): void {
    this.skips.set(repo.toLowerCase(), { reason, until: this.t.now() + days * DAY });
  }

  private async round(): Promise<void> {
    await this.loaded;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const s = this.host.settings();
    if (!s.enabled || this.stopped) {
      this.activity = "off";
      this.nextRunAt = null;
      return;
    }
    this.lastRunAt = this.t.now();
    for (const [k, v] of this.skips) if (v.until <= this.lastRunAt) this.skips.delete(k);

    await this.forgetMissing();
    this.countUploads();
    if (s.prune) await this.prune(s);

    // A download in progress (also one interrupted by a restart): follow it, one model at a time.
    const busy = this.entries.find((e) => e.state === "downloading");
    if (busy) {
      await this.save();
      void this.follow(busy);
      return;
    }
    await this.publishWaiting();
    await this.save();
    if (this.entries.some((e) => e.state === "needs-gas")) {
      // Downloading more that can't be published yet only fills the disk.
      this.set("needs-gas", "Waiting for ETH on Base to publish.");
      this.schedule(this.t.gasMs);
      return;
    }
    const started = await this.startNext(s);
    await this.save();
    if (!started) this.schedule(this.t.idleMs);
  }

  /** Models deleted by hand stop counting against the space. */
  private async forgetMissing(): Promise<void> {
    const kept: AutoCatalogEntry[] = [];
    for (const e of this.entries) {
      if (e.modelId && e.state !== "downloading" && !(await this.host.exists(e.modelId).catch(() => true))) {
        this.host.log(`auto catalog: ${e.repo} was removed`);
        continue;
      }
      kept.push(e);
    }
    this.entries = kept;
  }

  private countUploads(): void {
    for (const e of this.entries) {
      if (!e.modelId) continue;
      const now = this.host.uploaded(e.modelId);
      const before = this.seen.get(e.modelId) ?? 0;
      const delta = now >= before ? now - before : now;
      this.seen.set(e.modelId, now);
      if (delta > 0) {
        e.uploaded += delta;
        e.lastUploadAt = this.t.now();
      }
    }
  }

  /** Delete models it added that nobody downloaded from here in `pruneDays` (and ones it couldn't publish). */
  private async prune(s: AutoCatalogSettings): Promise<void> {
    const cutoff = this.t.now() - s.pruneDays * DAY;
    for (const e of [...this.entries]) {
      if (!e.modelId || (e.state !== "shared" && e.state !== "failed")) continue;
      if (Math.max(e.addedAt, e.lastUploadAt ?? 0) > cutoff) continue;
      try {
        await this.host.remove(e.modelId);
        this.entries = this.entries.filter((x) => x !== e);
        // Not again soon: nobody wanted it from here.
        this.skip(e.repo, "pruned", 30);
        this.host.log(`auto catalog: pruned ${e.repo}`);
      } catch (err) {
        this.host.log(`auto catalog: pruning ${e.repo}: ${(err as Error).message}`);
      }
    }
  }

  private async publishWaiting(): Promise<void> {
    const waiting = this.entries.filter((e) => e.state === "needs-gas" && e.modelId && e.license);
    if (!waiting.length || !(await this.host.canPay().catch(() => false))) return;
    for (const e of waiting) await this.publish(e);
  }

  /** Find the next model and start downloading it. False when there's nothing to add. */
  private async startNext(s: AutoCatalogSettings): Promise<boolean> {
    this.set("looking", null);
    const max = s.maxModelGB * GB;
    const room = s.spaceGB * GB - this.used();
    if (room < Math.min(max, GB)) {
      this.set("full", "Its space is full.");
      return false;
    }
    const popular = await this.host.popular({ format: s.format, origin: s.origin });
    const mine = new Set(this.entries.map((e) => e.repo.toLowerCase()));
    const fresh = popular.filter((r) => {
      const k = r.id.toLowerCase();
      if (mine.has(k) || this.skips.has(k)) return false;
      if (r.gated) return this.skip(r.id, "gated", 30), false;
      if (r.sizeBytes !== null && r.sizeBytes > max) return this.skip(r.id, "too big", 30), false;
      return true;
    });
    if (!fresh.length) {
      this.set("idle", "Everything popular that fits is in the catalog.");
      return false;
    }
    const onCatalog = await this.host.onCatalog(fresh.map((r) => r.id)).catch(() => ({}) as Record<string, RepoOnHalo>);
    for (const r of fresh) {
      if (onCatalog[r.id]?.listings) {
        this.skip(r.id, "in the catalog", 7);
        continue;
      }
      const license = await this.host.license(r.id).catch(() => null);
      if (!license) {
        this.skip(r.id, "no licence on Hugging Face", 7);
        continue;
      }
      const listing = await this.host.lookup(r.id).catch((err: Error) => {
        this.host.log(`auto catalog: looking up ${r.id}: ${err.message}`);
        return null;
      });
      if (!listing) {
        this.skip(r.id, "couldn't be looked up", 1);
        continue;
      }
      const option = pickOption(listing.options, s.format, max);
      if (!option) {
        this.skip(r.id, listing.options.some((o) => (o.size ?? 0) > max) ? "too big" : "nothing to download", 7);
        continue;
      }
      // Fits the limit but not the space left: wait for pruning (or more space) rather than skip it.
      if ((option.size ?? 0) > room) {
        this.set("full", "Its space is full.");
        return false;
      }
      if (await this.host.listed(listing.key, option.id).catch(() => false)) {
        this.skip(r.id, "in the catalog", 7);
        continue;
      }
      const downloadId = this.host.download(listing.key, option.id);
      const entry: AutoCatalogEntry = { repo: r.id, modelId: null, downloadId, bytes: option.size ?? 0, license, state: "downloading", message: null, addedAt: this.t.now(), lastUploadAt: null, uploaded: 0 };
      this.entries.push(entry);
      this.host.log(`auto catalog: downloading ${r.id} (${option.label}, ${license})`);
      void this.follow(entry);
      return true;
    }
    this.set("idle", "Everything popular that fits is in the catalog.");
    return false;
  }

  /** Wait for an entry's download, then publish it. */
  private async follow(e: AutoCatalogEntry): Promise<void> {
    const id = e.downloadId ?? "";
    this.set("downloading", e.repo);
    let st = this.host.downloadStatus(id);
    // Interrupted by a restart: carry on from the parts already on disk.
    if (!st && !(await this.host.resumeDownload(id).catch(() => false))) {
      return this.fail(e, "The download was interrupted.");
    }
    for (;;) {
      if (this.stopped) return;
      st = this.host.downloadStatus(id);
      if (st?.phase === "done" || st?.phase === "error" || !st) break;
      await new Promise((r) => setTimeout(r, this.t.pollMs).unref?.());
    }
    if (st?.phase !== "done" || !st.shareId) return this.fail(e, st?.phase === "error" ? (st.message ?? "The download failed.") : st?.shareNote ?? "The download can't be shared.");
    e.modelId = st.shareId;
    e.downloadId = null;
    e.bytes = st.total || e.bytes;
    await this.publish(e);
    await this.save();
    this.schedule(e.state === "needs-gas" ? this.t.gasMs : this.t.nextMs);
  }

  private async fail(e: AutoCatalogEntry, message: string): Promise<void> {
    e.state = "failed";
    e.message = message;
    this.skip(e.repo, "failed", 7);
    if (!e.modelId) this.entries = this.entries.filter((x) => x !== e);
    this.host.log(`auto catalog: ${e.repo}: ${message}`);
    await this.save();
    this.schedule(this.t.nextMs);
  }

  private async publish(e: AutoCatalogEntry): Promise<void> {
    this.set("publishing", e.repo);
    const r = await this.host.share(e.modelId!, e.license!).catch((err: Error) => ({ state: "error" as ShareState, message: err.message }));
    if (r.state === "needs-gas") {
      e.state = "needs-gas";
      e.message = r.message;
      this.set("needs-gas", "Waiting for ETH on Base to publish.");
      if (!this.gasNotified) {
        this.gasNotified = true;
        this.host.notify("Auto Catalog needs ETH", "Models are downloaded and waiting to be published. Add a little ETH on Base to the app's wallet.");
      }
      return;
    }
    if (r.state === "error") {
      e.state = "failed";
      e.message = r.message;
      this.skip(e.repo, "failed", 7);
      this.set("idle", null);
      return;
    }
    e.state = "shared";
    e.message = null;
    this.gasNotified = false;
    this.set("idle", null);
    this.host.log(`auto catalog: published and sharing ${e.repo}`);
  }
}

/** The download it takes from a repository: the full model when wanted, else the advised GGUF size, within `max` bytes. */
export function pickOption(options: GetOptionView[], format: AutoCatalogSettings["format"], max: number): GetOptionView | null {
  const ok = options.filter((o) => !o.unavailable && !o.incomplete && o.size !== null && o.size > 0 && o.size <= max && o.targets.includes("halo"));
  const full = ok.find((o) => o.kind === "snapshot") ?? null;
  const gguf = ok.filter((o) => o.kind === "gguf");
  const advised = gguf.find((o) => o.recommended) ?? [...gguf].sort((a, b) => (b.size ?? 0) - (a.size ?? 0))[0] ?? null;
  if (format === "safetensors") return full;
  if (format === "gguf") return advised;
  return full ?? advised;
}
