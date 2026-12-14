import { existsSync } from "node:fs";
import { writeFileAtomic } from "../../../src/atomic.js";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, normalize } from "node:path";
import { getAddress, isAddress } from "ethers";
import { parseTrustedList } from "../../../src/trust.js";
import type { EngineChoice, Settings, TrustedPublisher } from "../shared/api.js";

// Build-time defaults for a tester round, injected by scripts/build.cjs (esbuild `define`)
// from HALO_MODELS_DEFAULT_{INDEXERS,REGISTRY,RPC} present when the app is built. They are
// undefined in unbundled runs (tests, tsx), hence the typeof guards.
declare const __HALO_DEFAULT_INDEXERS__: string | undefined;
declare const __HALO_DEFAULT_REGISTRY__: string | undefined;
declare const __HALO_DEFAULT_RPC__: string | undefined;
declare const __HALO_DEFAULT_TRUSTED__: string | undefined;

const built = {
  indexers: typeof __HALO_DEFAULT_INDEXERS__ === "string" ? __HALO_DEFAULT_INDEXERS__ : "",
  registry: typeof __HALO_DEFAULT_REGISTRY__ === "string" ? __HALO_DEFAULT_REGISTRY__ : "",
  rpc: typeof __HALO_DEFAULT_RPC__ === "string" ? __HALO_DEFAULT_RPC__ : "",
  trusted: typeof __HALO_DEFAULT_TRUSTED__ === "string" ? __HALO_DEFAULT_TRUSTED__ : "",
};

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

export const DEFAULT_SETTINGS: Settings = {
  indexers: pick(process.env.HALO_MODELS_INDEXERS, built.indexers, "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  rpcUrl: pick(process.env.HALO_MODELS_RPC, built.rpc, FALLBACK_RPC),
  registry: pick(process.env.HALO_MODELS_REGISTRY, built.registry, ""),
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
 * missing label from the default, and mark them built in (for Settings).
 */
export function withDefaultTrusted(s: Settings, defaults: TrustedPublisher[] = DEFAULT_SETTINGS.trusted): Settings {
  const dismissed = new Set((s.dismissedTrusted ?? []).map((a) => a.toLowerCase()));
  const byAddr = new Map(defaults.map((d) => [d.address.toLowerCase(), d]));
  const trusted = s.trusted.map((t) => {
    const d = byAddr.get(t.address.toLowerCase());
    return d ? { address: t.address, label: t.label || d.label, builtIn: true } : { address: t.address, label: t.label };
  });
  for (const d of defaults) {
    if (dismissed.has(d.address.toLowerCase()) || trusted.some((t) => t.address.toLowerCase() === d.address.toLowerCase())) continue;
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
  if (typeof v !== "string" || v.length > 1024 || v.includes("\0") || !isAbsolute(v)) throw new Error("The download folder should be a full path, like /Users/you/Halo Catalog.");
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
    dismissedTrusted: Array.isArray(s.dismissedTrusted) ? s.dismissedTrusted.filter((a): a is string => typeof a === "string" && isAddress(a)).slice(0, MAX_TRUSTED).map((a) => getAddress(a)) : [],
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
  dismissedTrusted: "removed built-in publishers",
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

export class SettingsStore {
  private current: Settings = { ...DEFAULT_SETTINGS };
  private readonly file: string;
  /** What the last load() had to reset (shown in Settings until the next save). */
  private reset: string[] = [];

  constructor(dir: string) {
    this.file = join(dir, "settings.json");
  }

  async load(): Promise<Settings> {
    this.reset = [];
    const text = await readFile(this.file, "utf8").catch(() => null);
    if (text === null) {
      // No settings yet: a first run.
      this.current = withDefaultTrusted({ ...DEFAULT_SETTINGS });
      return this.get();
    }
    let raw: unknown = null;
    try {
      raw = JSON.parse(text);
    } catch {
      // Not JSON at all: recoverSettings reports it.
    }
    const { settings, reset } = recoverSettings(raw);
    this.current = withDefaultTrusted(migrateIndexers(settings));
    this.reset = reset;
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

  async save(next: Settings): Promise<Settings> {
    const valid = validateSettings(next);
    this.reset = [];
    this.current = withDefaultTrusted({ ...valid, dismissedTrusted: dismissedDefaults(this.current, valid) });
    await mkdir(dirname(this.file), { recursive: true });
    await writeFileAtomic(this.file, JSON.stringify(this.current, null, 2), { mode: 0o600 });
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
