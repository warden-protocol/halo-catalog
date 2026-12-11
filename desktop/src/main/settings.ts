import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isAddress } from "ethers";
import type { EngineChoice, Settings } from "../shared/api.js";

export const DEFAULT_SETTINGS: Settings = {
  // Comma-separated list baked in at build time for a tester round, or set in Settings.
  indexers: (process.env.HALO_MODELS_INDEXERS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  rpcUrl: process.env.HALO_MODELS_RPC ?? "https://mainnet.base.org",
  registry: process.env.HALO_MODELS_REGISTRY ?? "",
  engine: { kind: "builtin" },
  listenPort: 6881,
  advertiseHost: "",
  startAtLogin: false,
  shared: [],
};

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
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
  const shared = Array.isArray(s.shared) ? s.shared.filter((n): n is string => typeof n === "string" && n.length < 512) : [];
  return {
    indexers: [...new Set(indexers)],
    rpcUrl: s.rpcUrl,
    registry,
    engine,
    listenPort: port,
    advertiseHost,
    startAtLogin: s.startAtLogin === true,
    shared: [...new Set(shared)],
  };
}

export class SettingsStore {
  private current: Settings = { ...DEFAULT_SETTINGS };
  private readonly file: string;

  constructor(dir: string) {
    this.file = join(dir, "settings.json");
  }

  async load(): Promise<Settings> {
    try {
      const raw = JSON.parse(await readFile(this.file, "utf8"));
      this.current = validateSettings({ ...DEFAULT_SETTINGS, ...raw });
    } catch {
      this.current = { ...DEFAULT_SETTINGS };
    }
    return this.get();
  }

  get(): Settings {
    return structuredClone(this.current);
  }

  async save(next: Settings): Promise<Settings> {
    this.current = validateSettings(next);
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(this.current, null, 2), { mode: 0o600 });
    await rename(tmp, this.file);
    return this.get();
  }
}
