import { stat } from "node:fs/promises";
import { join } from "node:path";
import WebTorrent from "webtorrent";
import { readTorrent } from "../torrent.js";
import type { DownloadOptions, TorrentEngine } from "./types.js";

/**
 * Built-in engine on WebTorrent (Node: TCP + optional uTP/DHT/trackers).
 *
 * Seeding in place: a torrent is added with `path: <blobs dir>`. Because the torrent is a
 * single file named "sha256-<hex>", WebTorrent's fs-chunk-store maps it to exactly
 * `<blobs dir>/sha256-<hex>` and opens it read/write WITHOUT truncating. WebTorrent then
 * hashes every piece (we never pass skipVerify) and only reads. The torrent is added with
 * `deselect: true` so that, if any piece failed to verify, nothing is ever fetched or
 * written: seed() rejects instead and drops the torrent. Torrents are always removed with
 * destroyStore=false, so stop()/remove() never delete data.
 */

export interface WebTorrentEngineOptions {
  /** TCP port for incoming BitTorrent connections (0 = random). */
  torrentPort?: number;
  /** Enable the mainline DHT. Default false (the PoC mesh uses trackers / explicit peers). */
  dht?: boolean;
  /** Local Service Discovery, UPnP, NAT-PMP, uTP. Default false. */
  lsd?: boolean;
  natTraversal?: boolean;
  utp?: boolean;
  /** Tracker announce URLs added to every torrent. Trackers are disabled if empty. */
  trackers?: string[];
  /** "host:port" peers added to every torrent (handy for tests and a small local mesh). */
  peers?: string[];
  /** Host advertised in endpoint(). Default 127.0.0.1. */
  host?: string;
}

interface Entry {
  torrent: any;
  dir: string;
}

export class WebTorrentEngine implements TorrentEngine {
  readonly kind = "webtorrent" as const;
  private client: any;
  private torrents = new Map<string, Entry>();
  private peers: string[];
  private listening: Promise<void>;

  constructor(private opts: WebTorrentEngineOptions = {}) {
    const trackers = opts.trackers ?? [];
    this.peers = [...(opts.peers ?? [])];
    this.client = new WebTorrent({
      torrentPort: opts.torrentPort ?? 0,
      dht: opts.dht ?? false,
      lsd: opts.lsd ?? false,
      natUpnp: opts.natTraversal ?? false,
      natPmp: opts.natTraversal ?? false,
      utp: opts.utp ?? false,
      webSeeds: false,
      tracker: trackers.length ? {} : false,
    });
    this.client.on("error", (err: Error) => console.error(`webtorrent: ${err.message}`));
    this.listening = this.client.listening
      ? Promise.resolve()
      : new Promise((resolve) => this.client.once("listening", () => resolve()));
  }

  /** Resolves once the TCP listener is up (endpoint() is then non-null). */
  ready(): Promise<void> {
    return this.listening;
  }

  endpoint(): string | null {
    const addr = this.client.address?.();
    if (!addr?.port) return null;
    return `${this.opts.host ?? "127.0.0.1"}:${addr.port}`;
  }

  /** Add a peer to every current and future torrent. */
  addPeer(peer: string): void {
    if (!this.peers.includes(peer)) this.peers.push(peer);
    for (const { torrent } of this.torrents.values()) {
      if (torrent.infoHash && !torrent.destroyed) torrent.addPeer(peer);
    }
  }

  async seed(buf: Buffer, dir: string): Promise<void> {
    const info = await readTorrent(buf);
    const file = join(dir, info.name);
    const st = await stat(file).catch(() => null);
    if (!st?.isFile()) throw new Error(`cannot seed ${info.name}: ${file} does not exist`);
    if (st.size !== info.length) throw new Error(`cannot seed ${info.name}: size ${st.size} != ${info.length}`);
    const existing = this.torrents.get(info.infohash);
    if (existing) {
      if (existing.torrent.done) return;
      throw new Error(`torrent ${info.infohash} is already active and incomplete`);
    }
    await this.listening;
    const torrent = await this.add(buf, dir, info.infohash, { deselect: true });
    await new Promise((r) => setImmediate(r)); // _checkDone runs right after 'ready'
    if (!torrent.done) {
      await this.remove(info.infohash);
      throw new Error(`cannot seed ${info.name}: data on disk does not match the torrent's piece hashes`);
    }
  }

  async download(buf: Buffer, dir: string, opts: DownloadOptions = {}): Promise<void> {
    const info = await readTorrent(buf);
    await this.listening;
    let entry = this.torrents.get(info.infohash);
    const torrent = entry ? entry.torrent : await this.add(buf, dir, info.infohash, {});
    if (entry && entry.dir !== dir) throw new Error(`torrent ${info.infohash} is already active in ${entry.dir}`);
    await new Promise((r) => setImmediate(r));
    if (torrent.done) return;
    if (torrent._startAsDeselected) torrent.select(0, torrent.pieces.length - 1);

    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const report = () =>
        opts.onProgress?.({ infohash: info.infohash, downloaded: torrent.downloaded, total: info.length, peers: torrent.numPeers });
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        torrent.removeListener("download", report);
        torrent.removeListener("done", onDone);
        torrent.removeListener("error", onError);
        torrent.removeListener("close", onClose);
      };
      const onDone = () => {
        cleanup();
        report();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const onClose = () => {
        cleanup();
        reject(new Error(`torrent ${info.infohash} was closed before completing`));
      };
      if (opts.timeoutMs) {
        timer = setTimeout(() => {
          cleanup();
          this.remove(info.infohash).finally(() =>
            reject(new Error(`download of ${info.name} timed out after ${opts.timeoutMs} ms (${torrent.numPeers} peers)`)),
          );
        }, opts.timeoutMs);
      }
      torrent.on("download", report);
      torrent.once("done", onDone);
      torrent.once("error", onError);
      torrent.once("close", onClose);
      if (torrent.done) onDone();
    });
  }

  async remove(infohash: string): Promise<void> {
    const entry = this.torrents.get(infohash);
    if (!entry) return;
    this.torrents.delete(infohash);
    if (entry.torrent.destroyed) return;
    await new Promise<void>((resolve) => entry.torrent.destroy({ destroyStore: false }, () => resolve()));
  }

  async stop(): Promise<void> {
    if (this.client.destroyed) return;
    for (const h of [...this.torrents.keys()]) await this.remove(h);
    await new Promise<void>((resolve) => this.client.destroy(() => resolve()));
  }

  private add(buf: Buffer, dir: string, infohash: string, extra: Record<string, unknown>): Promise<any> {
    return new Promise((resolve, reject) => {
      const torrent = this.client.add(buf, {
        path: dir,
        announce: this.opts.trackers ?? [],
        destroyStoreOnDestroy: false,
        ...extra,
      });
      this.torrents.set(infohash, { torrent, dir });
      const onError = (err: Error) => {
        this.torrents.delete(infohash);
        reject(err);
      };
      torrent.once("error", onError);
      torrent.once("infoHash", () => {
        for (const p of this.peers) torrent.addPeer(p);
      });
      torrent.once("ready", () => {
        torrent.removeListener("error", onError);
        torrent.on("error", (err: Error) => console.error(`webtorrent ${infohash}: ${err.message}`));
        resolve(torrent);
      });
    });
  }
}
