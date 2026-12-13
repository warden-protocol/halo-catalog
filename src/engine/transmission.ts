import { stat } from "node:fs/promises";
import { join } from "node:path";
import { readTorrent } from "../torrent.js";
import type { DownloadOptions, PeerInfo, TorrentEngine } from "./types.js";

/**
 * Adapter for an existing Transmission (transmission-daemon, or the desktop app with
 * remote access enabled) over its JSON-RPC API.
 *
 * Seeding in place: `torrent-add` with the metainfo and `download-dir` = the Ollama blobs
 * dir. The torrent is single-file and named "sha256-<hex>", so Transmission finds the
 * existing file, verifies it against the piece hashes and seeds it. It is added paused,
 * verified, and only started once the verify reports 100%, so a damaged file is never
 * "repaired" by downloading into the blobs dir.
 */

export interface TransmissionEngineOptions {
  url?: string; // default http://127.0.0.1:9091/transmission/rpc
  username?: string;
  password?: string;
  /** Host advertised in endpoint(); the port comes from session-get peer-port. Default 127.0.0.1. */
  host?: string;
  /** Poll interval for torrent-get. Default 500 ms. */
  pollMs?: number;
  /** Tracker announce URLs added to every torrent. */
  trackers?: string[];
}

interface TorrentStatus {
  id: number;
  hashString: string;
  percentDone: number;
  haveValid?: number;
  sizeWhenDone?: number;
  status: number; // 0 stopped, 1 check-wait, 2 checking, 3 dl-wait, 4 dl, 5 seed-wait, 6 seed
  error: number;
  errorString: string;
  peersConnected?: number;
  downloadedEver?: number;
  recheckProgress?: number;
}

/**
 * The engine could not seed because it cannot read the data where this program put it. Transmission
 * often runs with its own view of the disk (another container, another machine), so a folder that
 * exists here may not exist there. Nothing is wrong with the files; the caller may try again later.
 */
export class EngineCannotReadError extends Error {
  constructor(
    message: string,
    readonly dir: string,
  ) {
    super(message);
    this.name = "EngineCannotReadError";
  }
}

const STATUS_CHECK_WAIT = 1;
const STATUS_CHECKING = 2;
const FIELDS = ["id", "hashString", "percentDone", "haveValid", "sizeWhenDone", "status", "error", "errorString", "peersConnected", "recheckProgress"];

export class TransmissionEngine implements TorrentEngine {
  readonly kind = "transmission" as const;
  private url: string;
  private sessionId = "";
  private peerPort: number | null = null;
  private stopped = false;

  constructor(private opts: TransmissionEngineOptions = {}) {
    this.url = opts.url ?? "http://127.0.0.1:9091/transmission/rpc";
  }

  /** One JSON-RPC call, handling the X-Transmission-Session-Id 409 dance. */
  async rpc<T = Record<string, unknown>>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (this.sessionId) headers["X-Transmission-Session-Id"] = this.sessionId;
      if (this.opts.username !== undefined) {
        headers.authorization = `Basic ${Buffer.from(`${this.opts.username}:${this.opts.password ?? ""}`).toString("base64")}`;
      }
      const res = await fetch(this.url, { method: "POST", headers, body: JSON.stringify({ method, arguments: args }) }).catch(() => {
        throw new Error(`Couldn't reach Transmission at ${this.url}. Start it with remote access turned on (or set HALO_TRANSMISSION_URL), or use the built-in engine.`);
      });
      if (res.status === 409) {
        this.sessionId = res.headers.get("x-transmission-session-id") ?? "";
        await res.body?.cancel();
        if (!this.sessionId) throw new Error("transmission: 409 without a session id");
        continue;
      }
      if (res.status === 401) throw new Error("transmission: unauthorized (check username/password)");
      if (!res.ok) throw new Error(`transmission: HTTP ${res.status}`);
      const body = (await res.json()) as { result: string; arguments?: T };
      if (body.result !== "success") throw new Error(`transmission ${method}: ${body.result}`);
      return (body.arguments ?? {}) as T;
    }
    throw new Error("transmission: could not obtain a session id");
  }

  /** Fetch session info (peer port). Call before endpoint() to make it non-null. */
  async ready(): Promise<void> {
    const s = await this.rpc<{ "peer-port"?: number }>("session-get", { fields: ["peer-port"] });
    this.peerPort = typeof s["peer-port"] === "number" ? s["peer-port"] : null;
  }

  endpoint(): string | null {
    return this.peerPort ? `${this.opts.host ?? "127.0.0.1"}:${this.peerPort}` : null;
  }

  private async add(buf: Buffer, dir: string, paused: boolean): Promise<{ hash: string; duplicate: boolean }> {
    const info = await readTorrent(buf);
    const r = await this.rpc<{ "torrent-added"?: { hashString: string }; "torrent-duplicate"?: { hashString: string } }>("torrent-add", {
      metainfo: Buffer.from(buf).toString("base64"), // createBlobTorrent may hand back a plain Uint8Array
      "download-dir": dir,
      paused,
    });
    const hash = (r["torrent-added"] ?? r["torrent-duplicate"])?.hashString ?? info.infohash;
    if (hash !== info.infohash) throw new Error(`transmission added ${hash}, expected ${info.infohash}`);
    if (this.opts.trackers?.length) {
      await this.rpc("torrent-set", { ids: [hash], trackerAdd: this.opts.trackers }).catch(() => undefined);
    }
    return { hash, duplicate: !r["torrent-added"] && !!r["torrent-duplicate"] };
  }

  /**
   * Whether Transmission itself can see a folder: true, false, or null when it won't say. Asked
   * through `free-space`, which fails for a path that does not exist on Transmission's side.
   */
  private async canSee(dir: string): Promise<boolean | null> {
    try {
      const r = await this.rpc<{ "size-bytes"?: number }>("free-space", { path: dir });
      return typeof r["size-bytes"] === "number" ? r["size-bytes"] >= 0 : null;
    } catch (err) {
      const msg = (err as Error).message;
      if (/^transmission free-space:/.test(msg)) return /no such file|not a directory|not found|permission denied/i.test(msg) ? false : null;
      return null;
    }
  }

  /** Why a seed that verified below 100% failed, told apart: the engine can't read the data, or the data is wrong. */
  private async seedFailure(hash: string, buf: Buffer, dir: string, s: TorrentStatus): Promise<Error> {
    const pct = Math.floor(s.percentDone * 100);
    const info = await readTorrent(buf);
    if (s.percentDone === 0) {
      const sees = await this.canSee(dir);
      if (sees === false) {
        return new EngineCannotReadError(
          `Transmission can't see the folder ${dir}. It has its own view of the disk (another container or machine): make that folder available to it at the same path. The files themselves are fine.`,
          dir,
        );
      }
      // The file is here and has the right size, yet Transmission read none of it: a link it can't follow.
      const here = await stat(join(dir, info.name)).catch(() => null);
      if (here && here.size === info.length) {
        return new EngineCannotReadError(
          `Transmission can't read ${info.name} in ${dir}. That entry is a link to the model file, so Transmission also needs the model's own folder at the same path as here. The files themselves are fine.`,
          dir,
        );
      }
    }
    return new Error(`cannot seed ${hash}: data in ${dir} is missing or does not verify (${pct}%)`);
  }

  async status(infohash: string): Promise<TorrentStatus | null> {
    const r = await this.rpc<{ torrents: TorrentStatus[] }>("torrent-get", { ids: [infohash], fields: FIELDS });
    return r.torrents?.[0] ?? null;
  }

  private sleep(): Promise<void> {
    return new Promise((r) => setTimeout(r, this.opts.pollMs ?? 500));
  }

  async seed(buf: Buffer, dir: string): Promise<void> {
    const { hash, duplicate } = await this.add(buf, dir, true);
    let s = await this.status(hash);
    if (s && s.percentDone >= 1 && s.status >= 5) return; // already seeding
    // Already known to Transmission but not complete: it may still point at a folder from an earlier try.
    if (duplicate) await this.rpc("torrent-set-location", { ids: [hash], location: dir, move: false }).catch(() => undefined);
    await this.rpc("torrent-verify", { ids: [hash] });
    for (;;) {
      await this.sleep();
      s = await this.status(hash);
      if (!s) throw new Error(`transmission lost torrent ${hash}`);
      if (s.error) throw new Error(`transmission: ${s.errorString}`);
      if (s.status === STATUS_CHECK_WAIT || s.status === STATUS_CHECKING) continue;
      break;
    }
    if (s.percentDone < 1) {
      const failure = await this.seedFailure(hash, buf, dir, s);
      await this.remove(hash);
      throw failure;
    }
    await this.rpc("torrent-start", { ids: [hash] });
  }

  async download(buf: Buffer, dir: string, opts: DownloadOptions = {}): Promise<void> {
    const info = await readTorrent(buf);
    const { hash } = await this.add(buf, dir, false);
    await this.rpc("torrent-start", { ids: [hash] });
    const deadline = opts.timeoutMs ? Date.now() + opts.timeoutMs : Infinity;
    for (;;) {
      if (this.stopped) throw new Error("engine stopped");
      const s = await this.status(hash);
      if (!s) throw new Error(`transmission lost torrent ${hash}`);
      if (s.error) throw new Error(`transmission: ${s.errorString}`);
      opts.onProgress?.({
        infohash: hash,
        downloaded: s.haveValid ?? Math.round(s.percentDone * info.length),
        total: info.length,
        peers: s.peersConnected ?? 0,
      });
      if (s.percentDone >= 1 && s.status !== STATUS_CHECKING && s.status !== STATUS_CHECK_WAIT) return;
      if (Date.now() > deadline) {
        await this.remove(hash);
        throw new Error(`download of ${info.name} timed out after ${opts.timeoutMs} ms`);
      }
      await this.sleep();
    }
  }

  /** Transmission names each peer's client itself. It can't tell this project's app apart, and has no per-peer byte count. */
  async connectedPeers(): Promise<PeerInfo[]> {
    const r = await this.rpc<{ torrents?: Array<{ hashString: string; peers?: Array<{ address?: string; port?: number; clientName?: string; progress?: number; rateToPeer?: number }> }> }>("torrent-get", {
      fields: ["hashString", "peers"],
    });
    const out: PeerInfo[] = [];
    for (const t of r.torrents ?? []) {
      for (const p of t.peers ?? []) {
        if (!p.address) continue;
        out.push({
          infohash: t.hashString,
          address: `${p.address.includes(":") ? `[${p.address}]` : p.address}:${p.port ?? 0}`,
          client: String(p.clientName ?? "").slice(0, 60),
          halo: false,
          progress: typeof p.progress === "number" ? Math.max(0, Math.min(1, p.progress)) : null,
          uploadSpeed: Number(p.rateToPeer) || 0,
        });
      }
    }
    return out;
  }

  async remove(infohash: string): Promise<void> {
    await this.rpc("torrent-remove", { ids: [infohash], "delete-local-data": false });
  }

  /** Leaves the torrents in Transmission (it keeps seeding); nothing to tear down. */
  /** Transmission's own session-wide limits (it counts in kB/s). */
  async setSpeedLimits(down: number, up: number): Promise<void> {
    await this.rpc("session-set", {
      "speed-limit-down-enabled": down > 0,
      "speed-limit-up-enabled": up > 0,
      ...(down > 0 ? { "speed-limit-down": Math.max(1, Math.round(down / 1000)) } : {}),
      ...(up > 0 ? { "speed-limit-up": Math.max(1, Math.round(up / 1000)) } : {}),
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }
}
