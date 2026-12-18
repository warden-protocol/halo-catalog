import { createHash } from "node:crypto";
import { autoScope } from "./autoPublish.js";
import { existsSync } from "node:fs";
import { writeFileAtomic } from "../../../src/atomic.js";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { getAddress, isAddress } from "ethers";
import { parseTrustedList } from "../../../src/trust.js";
import type { AutoCatalogSettings, EngineChoice, Settings, TrustedPublisher } from "../shared/api.js";

// Build-time defaults, injected by scripts/known-defaults.cjs (esbuild `define`): the known
// publishers and indexers in the repository's known/*.json joined with HALO_MODELS_DEFAULT_*
// present when the app is built. They are undefined in unbundled runs (tests, tsx), hence the
// typeof guards.
declare const __HALO_DEFAULT_INDEXERS__: string | undefined;
declare const __HALO_DEFAULT_REGISTRY__: string | undefined;
declare const __HALO_DEFAULT_RPC__: string | undefined;
declare const __HALO_DEFAULT_TRUSTED__: string | undefined;
declare const __HALO_DEFAULT_GAS_SPONSOR__: string | undefined;
/** JSON {publishers: string[], indexers: string[]}: known entries withdrawn from the lists. */
declare const __HALO_WITHDRAWN__: string | undefined;

const built = {
  indexers: typeof __HALO_DEFAULT_INDEXERS__ === "string" ? __HALO_DEFAULT_INDEXERS__ : "",
  registry: typeof __HALO_DEFAULT_REGISTRY__ === "string" ? __HALO_DEFAULT_REGISTRY__ : "",
  rpc: typeof __HALO_DEFAULT_RPC__ === "string" ? __HALO_DEFAULT_RPC__ : "",
  trusted: typeof __HALO_DEFAULT_TRUSTED__ === "string" ? __HALO_DEFAULT_TRUSTED__ : "",
  gasSponsor: typeof __HALO_DEFAULT_GAS_SPONSOR__ === "string" ? __HALO_DEFAULT_GAS_SPONSOR__ : "",
};

/** Halo's facilitator pays catalog fees for wallets without ETH. Any sponsor that speaks the same API can replace it. */
export const FALLBACK_GAS_SPONSOR = "https://facilitator.runhalo.xyz";

/** HALO_MODELS_GAS_SPONSOR set but empty switches sponsorship off. */
function defaultGasSponsor(): string {
  const env = process.env.HALO_MODELS_GAS_SPONSOR;
  if (env !== undefined) return env.trim().replace(/\/+$/, "");
  return (built.gasSponsor.trim() || FALLBACK_GAS_SPONSOR).replace(/\/+$/, "");
}

export interface Withdrawn {
  publishers: string[];
  indexers: string[];
}

function readWithdrawn(text: string): Withdrawn {
  try {
    const w = JSON.parse(text) as Partial<Withdrawn>;
    return {
      publishers: Array.isArray(w.publishers) ? w.publishers.filter((a): a is string => typeof a === "string" && isAddress(a)) : [],
      indexers: Array.isArray(w.indexers) ? w.indexers.filter((u): u is string => typeof u === "string") : [],
    };
  } catch {
    return { publishers: [], indexers: [] };
  }
}

/** Known publishers and indexers withdrawn from the repository's lists (a lost key, a shut-down indexer): taken off installs. */
export const WITHDRAWN: Withdrawn = readWithdrawn(typeof __HALO_WITHDRAWN__ === "string" ? __HALO_WITHDRAWN__ : "{}");

/** mainnet.base.org rate-limits eth_getLogs ("request limit reached"), so default to a public node that doesn't. */
export const FALLBACK_RPC = "https://base-rpc.publicnode.com";

/** Precedence: runtime env > build-time default > fallback. Saved settings override all of these. */
function pick(runtime: string | undefined, buildTime: string, fallback: string): string {
  return runtime?.trim() || buildTime.trim() || fallback;
}

/**
 * Where downloads go unless changed: ~/Halo/Catalog. Not under Documents or Desktop, which iCloud
 * may sync, so multi-gigabyte models stay on this Mac (HALO_MODELS_DOWNLOAD_DIR overrides it, for tests).
 */
export function defaultDownloadDir(): string {
  const env = process.env.HALO_MODELS_DOWNLOAD_DIR?.trim();
  return env && isAbsolute(env) ? normalize(env) : join(homedir(), "Halo", "Catalog");
}

/** The server build's default sharing port (HALO_CATALOG_SHARE_PORT); what is saved in Settings wins. */
export function sharePort(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new Error("HALO_CATALOG_SHARE_PORT must be a port number from 1024 to 65535.");
  return n;
}

/**
 * Auto Catalog's defaults: off, originals in any format, up to 20 GB a model and 100 GB in all,
 * pruned after 14 days without a download. Only a confirmed settings save enables it. A server sets
 * HALO_CATALOG_AUTO_MAX_MODEL_GB, HALO_CATALOG_AUTO_SPACE_GB, HALO_CATALOG_AUTO_PRUNE_DAYS
 * (0 = never prune), HALO_CATALOG_AUTO_FORMAT and HALO_CATALOG_AUTO_ORIGIN; Settings wins once saved.
 */
export function defaultAutoCatalog(env: NodeJS.ProcessEnv = process.env): AutoCatalogSettings {
  const num = (v: string | undefined, d: number) => (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : d);
  const pruneDays = num(env.HALO_CATALOG_AUTO_PRUNE_DAYS, 14);
  return validateAutoCatalog({
    enabled: false,
    maxFeeEth: env.HALO_CATALOG_AUTO_MAX_FEE_ETH,
    maxModelGB: num(env.HALO_CATALOG_AUTO_MAX_MODEL_GB, 20),
    spaceGB: num(env.HALO_CATALOG_AUTO_SPACE_GB, 100),
    prune: pruneDays > 0,
    pruneDays: pruneDays > 0 ? pruneDays : 14,
    format: env.HALO_CATALOG_AUTO_FORMAT ?? "any",
    origin: env.HALO_CATALOG_AUTO_ORIGIN ?? "original",
  });
}

export const MAX_AUTO_GB = 100_000;

export function validateAutoCatalog(v: unknown): AutoCatalogSettings {
  const a = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const gb = (x: unknown, d: number, what: string) => {
    const n = x === undefined || x === null || x === "" ? d : Number(x);
    if (!Number.isFinite(n) || n <= 0 || n > MAX_AUTO_GB) throw new Error(`Auto Catalog's ${what} should be a number of GB.`);
    return Math.round(n * 10) / 10;
  };
  const maxFeeEth = a.maxFeeEth ?? "0.0001";
  if (typeof maxFeeEth !== "string" || !/^(?:0|[1-9]\d{0,8})(?:\.\d{1,18})?$/.test(maxFeeEth) || Number(maxFeeEth) <= 0) {
    throw new Error("Auto Catalog's maximum execution fee should be a positive ETH amount with at most 18 decimal places.");
  }
  const maxModelGB = gb(a.maxModelGB, 20, "largest model");
  const spaceGB = gb(a.spaceGB, 100, "space");
  if (maxModelGB > spaceGB) throw new Error("Auto Catalog's largest model can't be bigger than its space.");
  const days = a.pruneDays === undefined || a.pruneDays === null || a.pruneDays === "" ? 14 : Number(a.pruneDays);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error("Auto Catalog's pruning should be a number of days from 1 to 365.");
  return {
    enabled: a.enabled === true,
    maxFeeEth,
    maxModelGB,
    spaceGB,
    prune: a.prune !== false,
    pruneDays: days,
    format: a.format === "gguf" || a.format === "safetensors" ? a.format : "any",
    origin: a.origin === "any" || a.origin === "quantized" ? a.origin : "original",
  };
}

export const DEFAULT_SETTINGS: Settings = {
  indexers: pick(process.env.HALO_MODELS_INDEXERS, built.indexers, "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  rpcUrl: pick(process.env.HALO_MODELS_RPC, built.rpc, FALLBACK_RPC),
  registry: pick(process.env.HALO_MODELS_REGISTRY, built.registry, ""),
  gasSponsor: defaultGasSponsor(),
  engine: { kind: "builtin" },
  listenPort: sharePort(process.env.HALO_CATALOG_SHARE_PORT) ?? 6881,
  advertiseHost: "",
  startAtLogin: false,
  shared: [],
  modelFolders: [],
  downloadDir: defaultDownloadDir(),
  // Comma-separated "0xaddress[:label]" (HALO_MODELS_TRUSTED at run time, HALO_MODELS_DEFAULT_TRUSTED at build time).
  trusted: parseTrustedList(pick(process.env.HALO_MODELS_TRUSTED, built.trusted, "")),
  dht: process.env.HALO_MODELS_DHT !== "0",
  sharingPaused: false,
  checkForUpdates: process.env.HALO_CATALOG_UPDATE_CHECK !== "0",
  autoInstallUpdates: true,
  downloadLimit: 0,
  uploadLimit: 0,
  autoCatalog: defaultAutoCatalog(),
};

/** Highest accepted limit: 10 GB/s, effectively none. */
export const MAX_SPEED_LIMIT = 10_000_000_000;

function validLimit(v: unknown, what: string): number {
  const n = v === undefined || v === null || v === "" ? 0 : Number(v);
  if (!Number.isFinite(n) || n < 0 || n > MAX_SPEED_LIMIT) throw new Error(`The ${what} limit should be a number of MB/s, or empty for no limit.`);
  return Math.round(n);
}

export const MAX_TRUSTED = 100;

/**
 * Keep the built-in trusted publishers (this build's defaults) on the list: add the ones a saved
 * settings file from an earlier build doesn't have yet, unless the user removed them, fill in a
 * missing label from the default, and mark them built in (for Settings). Addresses withdrawn from
 * the known list come off, whoever added them.
 */
export function withDefaultTrusted(s: Settings, defaults: TrustedPublisher[] = DEFAULT_SETTINGS.trusted, withdrawn: string[] = WITHDRAWN.publishers): Settings {
  const dismissed = new Set((s.dismissedTrusted ?? []).map((a) => a.toLowerCase()));
  const gone = new Set(withdrawn.map((a) => a.toLowerCase()));
  const byAddr = new Map(defaults.map((d) => [d.address.toLowerCase(), d]));
  const trusted = s.trusted.filter((t) => !gone.has(t.address.toLowerCase())).map((t) => {
    const d = byAddr.get(t.address.toLowerCase());
    return d ? { address: t.address, label: t.label || d.label, builtIn: true } : { address: t.address, label: t.label };
  });
  for (const d of defaults) {
    if (gone.has(d.address.toLowerCase()) || dismissed.has(d.address.toLowerCase()) || trusted.some((t) => t.address.toLowerCase() === d.address.toLowerCase())) continue;
    trusted.push({ address: d.address, label: d.label, builtIn: true });
  }
  return { ...s, trusted };
}

/** Built-in publishers missing from a saved list were removed by the user: remember that. */
export function dismissedDefaults(prev: Settings, next: Settings, defaults: TrustedPublisher[] = DEFAULT_SETTINGS.trusted): string[] {
  const has = new Set(next.trusted.map((t) => t.address.toLowerCase()));
  const out = new Set((prev.dismissedTrusted ?? []).map((a) => a.toLowerCase()));
  for (const d of defaults) {
    if (has.has(d.address.toLowerCase())) out.delete(d.address.toLowerCase());
    else out.add(d.address.toLowerCase());
  }
  return [...out].map((a) => getAddress(a));
}

function sameUrl(a: string, b: string): boolean {
  return a.replace(/\/+$/, "").toLowerCase() === b.replace(/\/+$/, "").toLowerCase();
}

/**
 * The same for indexers: add the built-in ones (known/indexers.json and the release's own) that a
 * saved list doesn't have yet, unless the user removed them, and take withdrawn ones off.
 */
export function withDefaultIndexers(s: Settings, defaults: string[] = DEFAULT_SETTINGS.indexers, withdrawn: string[] = WITHDRAWN.indexers): Settings {
  const dismissed = s.dismissedIndexers ?? [];
  const indexers = s.indexers.filter((u) => !withdrawn.some((w) => sameUrl(u, w)));
  for (const d of defaults) {
    if (withdrawn.some((w) => sameUrl(d, w)) || dismissed.some((x) => sameUrl(x, d)) || indexers.some((u) => sameUrl(u, d))) continue;
    indexers.push(d);
  }
  return { ...s, indexers };
}

/** Built-in indexers missing from a saved list were removed by the user: remember that. */
export function dismissedIndexerDefaults(prev: Settings, next: Settings, defaults: string[] = DEFAULT_SETTINGS.indexers): string[] {
  const out = (prev.dismissedIndexers ?? []).filter((x) => !next.indexers.some((u) => sameUrl(u, x)));
  for (const d of defaults) {
    if (!next.indexers.some((u) => sameUrl(u, d)) && !out.some((x) => sameUrl(x, d))) out.push(d);
  }
  return out;
}

/** Built-in publishers and indexers on, withdrawn ones off. */
export function withDefaults(s: Settings): Settings {
  return withDefaultIndexers(withDefaultTrusted(s));
}

function validateTrusted(input: unknown): TrustedPublisher[] {
  if (!Array.isArray(input)) return [];
  const out: TrustedPublisher[] = [];
  for (const t of input.slice(0, MAX_TRUSTED * 2)) {
    const address = String((t as TrustedPublisher)?.address ?? "").trim();
    if (!isAddress(address)) throw new Error(`"${String(address).slice(0, 60)}" isn't a valid 0x… address.`);
    const label = String((t as TrustedPublisher)?.label ?? "").trim().slice(0, 60);
    const a = getAddress(address);
    if (!out.some((x) => x.address === a)) out.push({ address: a, label });
  }
  if (out.length > MAX_TRUSTED) throw new Error(`At most ${MAX_TRUSTED} trusted publishers.`);
  return out;
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/** A download folder: an absolute path, normalised (no trailing slash). Missing means the default. */
export function validDownloadDir(v: unknown): string {
  if (v === undefined || v === null || v === "") return defaultDownloadDir();
  if (typeof v !== "string" || v.length > 1024 || v.includes("\0") || !isAbsolute(v)) throw new Error(`The download folder should be a full path, like ${process.platform === "win32" ? "C:\\Users\\you\\Halo\\Catalog" : "/Users/you/Halo/Catalog"}.`);
  const p = normalize(v).replace(/(.)\/+$/, "$1");
  if (p === "/") throw new Error("Pick a folder for downloads, not the whole disk.");
  return p;
}

/** Every folder scanned for models: the download folder first, then the ones the user added. */
export function modelFoldersOf(s: Pick<Settings, "downloadDir" | "modelFolders">): string[] {
  return [s.downloadDir, ...s.modelFolders.filter((f) => f !== s.downloadDir)];
}

/** Validate untrusted settings from the renderer. Throws a friendly message on the first problem. */
export function validateSettings(input: unknown): Settings {
  if (!input || typeof input !== "object") throw new Error("Settings are missing.");
  const s = input as Record<string, unknown>;
  const indexers = Array.isArray(s.indexers) ? s.indexers.map((u) => String(u).trim().replace(/\/+$/, "")).filter(Boolean) : [];
  for (const u of indexers) if (!isHttpUrl(u)) throw new Error(`"${u}" is not a valid indexer address (it should start with http:// or https://).`);
  if (!isHttpUrl(s.rpcUrl)) throw new Error("The network (RPC) address should start with http:// or https://.");
  const registry = String(s.registry ?? "").trim();
  if (registry && !isAddress(registry)) throw new Error("The registry address doesn't look like an 0x… address.");
  const gasSponsor = s.gasSponsor === undefined ? DEFAULT_SETTINGS.gasSponsor : String(s.gasSponsor).trim().replace(/\/+$/, "");
  if (gasSponsor && !isHttpUrl(gasSponsor)) throw new Error("The gas sponsor address should start with https:// (or leave it empty).");
  const port = Number(s.listenPort);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("The listening port should be a number between 1024 and 65535.");
  const advertiseHost = String(s.advertiseHost ?? "").trim();
  if (advertiseHost && !/^[A-Za-z0-9.\-]+$|^\[[0-9a-fA-F:]+\]$/.test(advertiseHost)) {
    throw new Error("The public address should be a host name or IP address, without a port.");
  }
  const e = (s.engine ?? {}) as Record<string, unknown>;
  let engine: EngineChoice;
  if (e.kind === "transmission") {
    if (!isHttpUrl(e.rpcUrl)) throw new Error("The Transmission address should look like http://127.0.0.1:9091/transmission/rpc.");
    engine = {
      kind: "transmission",
      rpcUrl: e.rpcUrl,
      ...(typeof e.username === "string" && e.username ? { username: e.username.slice(0, 256) } : {}),
      ...(typeof e.password === "string" && e.password ? { password: e.password.slice(0, 256) } : {}),
    };
  } else {
    engine = { kind: "builtin" };
  }
  const shared = Array.isArray(s.shared) ? s.shared.filter((n): n is string => typeof n === "string" && n.length < 4096) : [];
  const modelFolders = Array.isArray(s.modelFolders)
    ? s.modelFolders.filter((p): p is string => typeof p === "string" && p.length < 4096 && isAbsolute(p) && !p.includes("\0")).slice(0, 20)
    : [];
  return {
    indexers: [...new Set(indexers)],
    rpcUrl: s.rpcUrl,
    registry,
    gasSponsor,
    engine,
    listenPort: port,
    advertiseHost,
    startAtLogin: s.startAtLogin === true,
    shared: [...new Set(shared)],
    modelFolders: [...new Set(modelFolders)],
    downloadDir: validDownloadDir(s.downloadDir),
    trusted: validateTrusted(s.trusted),
    dht: s.dht !== false,
    sharingPaused: s.sharingPaused === true,
    checkForUpdates: s.checkForUpdates !== false,
    autoInstallUpdates: s.autoInstallUpdates !== false,
    downloadLimit: validLimit(s.downloadLimit, "download"),
    uploadLimit: validLimit(s.uploadLimit, "upload"),
    autoCatalog: s.autoCatalog === undefined ? DEFAULT_SETTINGS.autoCatalog : validateAutoCatalog(s.autoCatalog),
    dismissedTrusted: Array.isArray(s.dismissedTrusted) ? s.dismissedTrusted.filter((a): a is string => typeof a === "string" && isAddress(a)).slice(0, MAX_TRUSTED).map((a) => getAddress(a)) : [],
    dismissedIndexers: Array.isArray(s.dismissedIndexers) ? [...new Set(s.dismissedIndexers.filter(isHttpUrl).map((u) => u.replace(/\/+$/, "")))].slice(0, 100) : [],
  };
}

/**
 * Older test builds saved a temporary Cloudflare quick-tunnel address as the indexer. Those
 * addresses stop working when the tunnel restarts, so drop them on load, and fall back to the
 * built-in indexers when nothing usable is left. Also move off the rate-limited public Base RPC.
 */
export function migrateIndexers(s: Settings): Settings {
  const kept = s.indexers.filter((u) => {
    try {
      return !new URL(u).hostname.endsWith(".trycloudflare.com");
    } catch {
      return false;
    }
  });
  // Older builds also defaulted to mainnet.base.org, which rate-limits the log queries the app needs.
  const rpcUrl = /^https:\/\/mainnet\.base\.org\/?$/.test(s.rpcUrl) ? DEFAULT_SETTINGS.rpcUrl : s.rpcUrl;
  return { ...s, indexers: kept.length ? kept : [...DEFAULT_SETTINGS.indexers], rpcUrl };
}

/** What Settings calls each saved field, for "these were reset". */
const FIELD_LABELS: Record<keyof Settings, string> = {
  indexers: "indexers",
  rpcUrl: "network (RPC) address",
  registry: "registry address",
  gasSponsor: "gas sponsor",
  engine: "torrent engine",
  listenPort: "listening port",
  advertiseHost: "public address",
  startAtLogin: "start at login",
  shared: "shared models",
  modelFolders: "model folders",
  downloadDir: "download folder",
  trusted: "trusted publishers",
  dht: "DHT",
  sharingPaused: "paused sharing",
  checkForUpdates: "update check",
  autoInstallUpdates: "automatic updates",
  downloadLimit: "download limit",
  uploadLimit: "upload limit",
  autoCatalog: "Auto Catalog",
  dismissedTrusted: "removed built-in publishers",
  dismissedIndexers: "removed built-in indexers",
  resetOnLoad: "",
};
/** Lists where one bad entry costs only that entry, not the list. */
const LIST_FIELDS = new Set<keyof Settings>(["indexers", "trusted"]);

/**
 * Read a saved settings file field by field: every field that validates is kept, and one that
 * doesn't falls back to its default (a list loses only its bad entries). One bad value never
 * costs the rest, in particular not the shared models, model folders or trusted publishers.
 * `reset` names what was reset, in Settings' words.
 */
export function recoverSettings(raw: unknown, defaults: Settings = DEFAULT_SETTINGS): { settings: Settings; reset: string[] } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { settings: validateSettings({ ...defaults }), reset: ["everything (the settings file couldn't be read)"] };
  const saved = raw as Record<string, unknown>;
  let acc = validateSettings({ ...defaults });
  const reset: string[] = [];
  for (const key of Object.keys(FIELD_LABELS) as Array<keyof Settings>) {
    if (key === "resetOnLoad" || !(key in saved)) continue;
    const attempt = (value: unknown): Settings | null => {
      try {
        return validateSettings({ ...acc, [key]: value });
      } catch {
        return null;
      }
    };
    const whole = attempt(saved[key]);
    if (whole) {
      acc = whole;
      continue;
    }
    const value = saved[key];
    if (LIST_FIELDS.has(key) && Array.isArray(value)) {
      const good = value.filter((el) => attempt([el]) !== null);
      const kept = attempt(good);
      if (kept) {
        acc = kept;
        const dropped = value.length - good.length;
        reset.push(`${FIELD_LABELS[key]} (${dropped} entr${dropped === 1 ? "y" : "ies"} dropped)`);
        continue;
      }
    }
    reset.push(FIELD_LABELS[key]);
  }
  return { settings: acc, reset };
}

// This records which settings were confirmed, so earlier versions, resets and changing wallets
// require a fresh decision. The local settings file itself is trusted, like the rest of the profile.
function consentFor(s: Settings, address: string): string {
  return createHash("sha256").update(JSON.stringify([1, address, autoScope(s)])).digest("hex");
}

export class SettingsStore {
  private current: Settings = { ...DEFAULT_SETTINGS };
  private readonly file: string;
  /** What the last load() had to reset (shown in Settings until the next save). */
  private reset: string[] = [];

  private consent?: string;
  private writes = Promise.resolve();

  constructor(dir: string, private readonly walletAddress?: () => Promise<string>) {
    this.file = join(dir, "settings.json");
  }

  async load(): Promise<Settings> {
    this.reset = [];
    this.consent = undefined;
    const text = await readFile(this.file, "utf8").catch(() => null);
    if (text === null) {
      // No settings yet: a first run.
      this.current = withDefaults({ ...DEFAULT_SETTINGS });
      return this.get();
    }
    let raw: unknown = null;
    try {
      raw = JSON.parse(text);
    } catch {
      // Not JSON at all: recoverSettings reports it.
    }
    const { settings, reset } = recoverSettings(raw);
    this.current = withDefaults(migrateIndexers(settings));
    if (this.current.autoCatalog.enabled) {
      const saved = (raw as { autoCatalogConsent?: unknown }).autoCatalogConsent;
      const address = typeof saved === "string" ? await this.walletAddress?.().catch(() => undefined) : undefined;
      if (address && typeof saved === "string" && saved === consentFor(this.current, address)) {
        this.consent = saved;
      } else {
        this.current.autoCatalog.enabled = false;
        this.reset.push("Auto Catalog paused until you confirm it in Settings");
      }
    }
    this.reset.push(...reset);
    if (reset.length) {
      // Keep what was there, so nothing is lost when the next save overwrites the file.
      await copyFile(this.file, `${this.file}.invalid`).catch(() => undefined);
      console.warn(`settings: reset to default: ${reset.join(", ")} (the file as it was is kept as settings.json.invalid)`);
    }
    return this.get();
  }

  /** What the last load() reset, in Settings' words. Empty after a save. */
  resetOnLoad(): string[] {
    return [...this.reset];
  }

  get(): Settings {
    const s = structuredClone(this.current);
    return this.reset.length ? { ...s, resetOnLoad: [...this.reset] } : s;
  }

  async save(next: Settings, confirmAuto?: (s: Settings, address: string) => Promise<boolean>): Promise<Settings> {
    const valid = validateSettings(next);
    const prev = this.current;
    let consent = this.consent;
    if (!valid.autoCatalog.enabled) {
      consent = undefined;
    } else if (!consent || autoScope(prev) !== autoScope(valid)) {
      if (!confirmAuto || !this.walletAddress) throw new Error("Confirm Auto Catalog in Settings.");
      const address = await this.walletAddress();
      if (!(await confirmAuto(valid, address))) throw new Error("Cancelled.");
      if (address !== (await this.walletAddress()) || this.current !== prev) throw new Error("Settings changed. Confirm Auto Catalog again.");
      consent = consentFor(valid, address);
    }
    this.reset = [];
    this.consent = consent;
    this.current = withDefaults({ ...valid, dismissedTrusted: dismissedDefaults(prev, valid), dismissedIndexers: dismissedIndexerDefaults(prev, valid) });
    const text = JSON.stringify({ ...this.current, autoCatalogConsent: consent }, null, 2);
    // Keep an older in-flight write from restoring permission after a pause.
    this.writes = this.writes.catch(() => {}).then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      await writeFileAtomic(this.file, text, { mode: 0o600 });
    });
    const saving = this.current;
    try {
      await this.writes;
    } catch (error) {
      // Do not continue unattended with settings the person was told could not be saved.
      if (this.current === saving && saving.autoCatalog.enabled) {
        this.current = { ...saving, autoCatalog: { ...saving.autoCatalog, enabled: false } };
        this.consent = undefined;
      }
      throw error;
    }
    return this.get();
  }
}

/**
 * Does this folder sync to iCloud? With "Desktop & Documents Folders" on, macOS keeps a copy of
 * ~/Documents and ~/Desktop in iCloud Drive, and multi-gigabyte models would upload there too.
 */
export function syncsToICloud(dir: string, home: string = homedir()): boolean {
  const inside = (base: string) => dir === base || dir.startsWith(base + "/");
  const synced = (name: string) => existsSync(join(home, "Library", "Mobile Documents", "com~apple~CloudDocs", name));
  return (inside(join(home, "Documents")) && synced("Documents")) || (inside(join(home, "Desktop")) && synced("Desktop"));
}
