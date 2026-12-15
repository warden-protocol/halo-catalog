import { stat } from "node:fs/promises";
import { join } from "node:path";
import WebTorrent from "webtorrent";
import { ENDPOINT_PROOF_EXTENSION, type ProofSigner } from "../protocol.js";
import { haloHashesExtension, PIECE_PROOF_EXTENSION } from "../hashproof.js";
import { clientFromPeerId } from "./peerid.js";
import { haloProofExtension, ProofTokens } from "../proof.js";
import { readTorrent } from "../torrent.js";
import { readExternalTorrent } from "../external.js";
import { Sha256Store } from "./sha256store.js";
import type { DownloadOptions, PeerInfo, TorrentEngine, TorrentStats } from "./types.js";

/** Addresses remembered per torrent to size its swarm. */
const MAX_KNOWN_PEERS = 5000;

/** For a hybrid torrent: the store that also checks every downloaded piece against the SHA-256 hash tree. */
function sha256Check(info: { v2?: { pieceLayer: string[] } }): Record<string, unknown> {
  if (!info.v2) return {};
  return { store: Sha256Store, storeOpts: { haloPieceLayer: info.v2.pieceLayer.map((h) => Buffer.from(h, "hex")) } };
}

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
 *
 * Hybrid torrents (BitTorrent v1 and v2 in one) are exchanged over the v1 protocol, which is what
 * WebTorrent speaks, and every downloaded piece is also checked against the torrent's SHA-256
 * hash tree before it is written (sha256store.ts). A download that starts from an infohash alone
 * has no piece layer to check against; its files are still checked whole against the manifest.
 */

export interface WebTorrentEngineOptions {
  /** TCP port for incoming BitTorrent connections (0 = random). */
  torrentPort?: number;
  /**
   * Enable the mainline DHT, so peers are found without any indexer. Default false here (tests
   * and a local mesh); the CLI and the app turn it on. An object passes options to the DHT
   * (e.g. `{ bootstrap: [...] }`). Its UDP port is the same number as the TCP port.
   */
  dht?: boolean | Record<string, unknown>;
  /** Wallet that answers indexers' endpoint ownership proofs (BEP 10 "halo_proof"). */
  proofSigner?: ProofSigner;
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
  /** Adds still waiting for their metadata, by infohash: remove() rejects them, so nothing waits on a dropped torrent. */
  private pendingAdds = new Map<string, (err: Error) => void>();
  /** Bytes sent for torrents that were removed (and maybe added again), by infohash. */
  private uploadedBefore = new Map<string, number>();
  /** Whether peers are looked for on the mainline DHT (off with --no-dht). */
  readonly dhtEnabled: boolean;
  /** Whether peers on the same network are looked for (Local Service Discovery; off with --no-lsd). */
  readonly lsdEnabled: boolean;

  constructor(private opts: WebTorrentEngineOptions = {}) {
    const trackers = opts.trackers ?? [];
    this.peers = [...(opts.peers ?? [])];
    this.dhtEnabled = !!opts.dht;
    this.lsdEnabled = !!opts.lsd;
    this.client = new WebTorrent({
      torrentPort: opts.torrentPort ?? 0,
      dht: opts.dht ?? false,
      ...(opts.dht && opts.torrentPort ? { dhtPort: opts.torrentPort } : {}),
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

  async setSpeedLimits(down: number, up: number): Promise<void> {
    this.client.throttleDownload(down > 0 ? down : -1);
    this.client.throttleUpload(up > 0 ? up : -1);
  }

  /** Resolves once the TCP listener is up (endpoint() is then non-null). */
  ready(): Promise<void> {
    return this.listening;
  }

  /** One secret per indexer: only a request carrying one gets an ownership proof. */
  readonly proofTokens = new ProofTokens();
  private known = new Map<string, Set<string>>();

  proofToken(indexerUrl: string): string | undefined {
    return this.opts.proofSigner ? this.proofTokens.issue(indexerUrl) : undefined;
  }

  endpoint(): string | null {
    const addr = this.client.address?.();
    if (!addr?.port) return null;
    return `${this.opts.host ?? "127.0.0.1"}:${addr.port}`;
  }

  /** How many peers were given by hand (--peer, or seeders an indexer listed). */
  get knownPeers(): number {
    return this.peers.length;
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
    const torrent = await this.add(buf, dir, info.infohash, { deselect: true, ...sha256Check(info) });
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
    const torrent = entry ? entry.torrent : await this.add(buf, dir, info.infohash, sha256Check(info));
    if (entry && entry.dir !== dir) throw new Error(`torrent ${info.infohash} is already active in ${entry.dir}`);
    await this.waitDone(torrent, info.infohash, info.name, info.length, opts);
  }

  /**
   * Download a blob knowing only its infohash: the torrent's metadata comes from peers found on
   * the DHT (BEP 9), so this works with every indexer offline. The metadata must describe the
   * expected single file (name "sha256-<hex>", exact length) or the download is dropped.
   */
  async downloadByInfohash(infohash: string, expect: { name: string; length: number }, dir: string, opts: DownloadOptions = {}): Promise<void> {
    if (!/^[0-9a-f]{40}$/.test(infohash)) throw new Error("bad infohash");
    await this.listening;
    const existing = this.torrents.get(infohash);
    const torrent = existing ? existing.torrent : await this.add(`magnet:?xt=urn:btih:${infohash}`, dir, infohash, {}, opts.timeoutMs);
    if (torrent.name !== expect.name || torrent.length !== expect.length || torrent.files?.length !== 1) {
      await this.remove(infohash);
      throw new Error(`peers sent metadata for ${infohash} that doesn't match the signed file`);
    }
    await this.waitDone(torrent, infohash, expect.name, expect.length, opts);
  }

  /**
   * Download one file of a torrent made elsewhere (an alias: other name, other pieces, maybe
   * other files around it) into `dir`, and return where it landed. Only the pieces that hold it
   * are fetched; every piece is checked against that torrent's SHA-1 hashes, and the caller checks
   * the whole file against its SHA-256. The torrent is dropped afterwards; `dir` is the caller's to
   * clean (bits of neighbouring files end up there).
   */
  async downloadFileOf(buf: Buffer, fileIndex: number, expectLength: number, dir: string, opts: DownloadOptions = {}): Promise<string> {
    const ext = await readExternalTorrent(buf);
    const file = ext.files[fileIndex];
    if (!file || file.pad || file.length !== expectLength) throw new Error("that torrent has no such file");
    await this.listening;
    if (this.torrents.has(ext.infohash)) throw new Error(`torrent ${ext.infohash} is already active`);
    const torrent = await this.add(buf, dir, ext.infohash, { deselect: true });
    try {
      await new Promise((r) => setImmediate(r));
      const tf = torrent.files?.[fileIndex];
      if (!tf || tf.length !== expectLength) throw new Error("the torrent's files are not what its index says");
      tf.select();
      await new Promise<void>((resolve, reject) => {
        let timer: NodeJS.Timeout | undefined;
        const report = () => opts.onProgress?.({ infohash: ext.infohash, downloaded: Number(tf.downloaded) || 0, total: expectLength, peers: torrent.numPeers });
        const cleanup = () => {
          if (timer) clearTimeout(timer);
          torrent.removeListener("download", report);
          tf.removeListener("done", onDone);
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
          reject(new Error(`torrent ${ext.infohash} was closed before completing`));
        };
        if (opts.timeoutMs) timer = setTimeout(() => onError(new Error(`download of ${file.path} timed out after ${opts.timeoutMs} ms (${torrent.numPeers} peers)`)), opts.timeoutMs);
        torrent.on("download", report);
        tf.once("done", onDone);
        torrent.once("error", onError);
        torrent.once("close", onClose);
        if (tf.done) onDone();
      });
      return join(dir, tf.path);
    } finally {
      await this.remove(ext.infohash);
    }
  }

  private async waitDone(torrent: any, infohash: string, name: string, length: number, opts: DownloadOptions): Promise<void> {
    await new Promise((r) => setImmediate(r));
    if (torrent.done) return;
    if (torrent._startAsDeselected) torrent.select(0, torrent.pieces.length - 1);

    await new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;
      const report = () => opts.onProgress?.({ infohash, downloaded: torrent.downloaded, total: length, peers: torrent.numPeers });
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
        reject(new Error(`torrent ${infohash} was closed before completing`));
      };
      if (opts.timeoutMs) {
        timer = setTimeout(() => {
          cleanup();
          this.remove(infohash).finally(() => reject(new Error(`download of ${name} timed out after ${opts.timeoutMs} ms (${torrent.numPeers} peers)`)));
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
    // Whoever is still waiting for this torrent's metadata stops waiting now.
    this.pendingAdds.get(infohash)?.(new Error(`torrent ${infohash} was removed before its metadata arrived`));
    this.uploadedBefore.set(infohash, (this.uploadedBefore.get(infohash) ?? 0) + (Number(entry.torrent.uploaded) || 0));
    if (entry.torrent.destroyed) return;
    await new Promise<void>((resolve) => entry.torrent.destroy({ destroyStore: false }, () => resolve()));
  }

  stats(): TorrentStats[] {
    const out = new Map<string, TorrentStats>();
    for (const [infohash, uploaded] of this.uploadedBefore) out.set(infohash, { infohash, uploaded, peers: 0 });
    for (const [infohash, entry] of this.torrents) {
      const before = out.get(infohash)?.uploaded ?? 0;
      out.set(infohash, { infohash, uploaded: before + (Number(entry.torrent.uploaded) || 0), peers: Number(entry.torrent.numPeers) || 0, known: this.known.get(infohash)?.size ?? 0 });
    }
    return [...out.values()];
  }

  async connectedPeers(): Promise<PeerInfo[]> {
    const out: PeerInfo[] = [];
    for (const [infohash, entry] of this.torrents) {
      const t = entry.torrent;
      const pieces = Number(t.pieces?.length) || 0;
      for (const wire of (t.wires ?? []) as any[]) {
        const host = String(wire.remoteAddress ?? "");
        if (!host) continue;
        let progress: number | null = null;
        // Counted from the pieces the peer says it has. (WebTorrent's own "is a seeder" flag is also set for a peer that has said nothing yet.)
        if (pieces > 0 && wire.peerPieces?.get) {
          let have = 0;
          for (let i = 0; i < pieces; i++) if (wire.peerPieces.get(i)) have++;
          progress = have / pieces;
        }
        const m = (wire.peerExtendedMapping ?? {}) as Record<string, unknown>;
        out.push({
          infohash,
          address: `${host}:${wire.remotePort ?? 0}`,
          client: clientFromPeerId(wire.peerId),
          halo: !!(m[ENDPOINT_PROOF_EXTENSION] || m[PIECE_PROOF_EXTENSION]),
          progress,
          uploaded: Number(wire.uploaded) || 0,
          uploadSpeed: typeof wire.uploadSpeed === "function" ? Number(wire.uploadSpeed()) || 0 : 0,
        });
      }
    }
    return out;
  }

  async stop(): Promise<void> {
    if (this.client.destroyed) return;
    for (const h of [...this.torrents.keys()]) await this.remove(h);
    await new Promise<void>((resolve) => this.client.destroy(() => resolve()));
  }

  private add(buf: Buffer | string, dir: string, infohash: string, extra: Record<string, unknown>, timeoutMs?: number): Promise<any> {
    return new Promise((resolve, reject) => {
      const torrent = this.client.add(buf, {
        path: dir,
        announce: this.opts.trackers ?? [],
        destroyStoreOnDestroy: false,
        ...extra,
      });
      this.torrents.set(infohash, { torrent, dir });
      // Everyone heard of for this torrent (DHT, trackers, other peers), so the swarm's size can be shown. Addresses only, capped.
      const known = this.known.get(infohash) ?? new Set<string>();
      this.known.set(infohash, known);
      const note = (addr: unknown) => {
        // By host, so a peer that dials in (from a random port) and is also listed (at its listening port) counts once.
        if (typeof addr === "string" && known.size < MAX_KNOWN_PEERS) known.add(addr.replace(/:\d+$/, ""));
      };
      torrent.on("peer", note);
      torrent.on("wire", (wire: any) => note(wire.remoteAddress ? `${wire.remoteAddress}:${wire.remotePort ?? 0}` : null));
      // Answer indexers' ownership proofs on every connection for this torrent.
      if (this.opts.proofSigner) {
        const ext = haloProofExtension(this.opts.proofSigner, infohash, this.proofTokens);
        torrent.on("wire", (wire: any) => {
          try {
            wire.use(ext);
          } catch {
            // Never let a proof problem break the transfer.
          }
        });
      }
      // For a hybrid torrent, hand out the short proof that ties a piece to the manifest's pieces root.
      const layer = (extra.storeOpts as { haloPieceLayer?: Buffer[] } | undefined)?.haloPieceLayer;
      if (layer) {
        torrent.on("wire", (wire: any) => {
          try {
            wire.use(haloHashesExtension(layer, torrent.pieceLength));
          } catch {
            // Never let a proof problem break the transfer.
          }
        });
      }
      // Waiting for metadata from peers (infohash only) can take forever with nobody around.
      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingAdds.delete(infohash);
        torrent.removeListener("error", fail);
        torrent.removeListener("close", onClose);
        if (this.torrents.get(infohash)?.torrent === torrent) this.torrents.delete(infohash);
        reject(err);
      };
      const onClose = () => fail(new Error(`torrent ${infohash} was closed before its metadata arrived`));
      const timer = timeoutMs
        ? setTimeout(() => {
            const err = new Error(`nobody sent the metadata for ${infohash} within ${timeoutMs} ms`);
            this.remove(infohash).finally(() => fail(err));
          }, timeoutMs)
        : undefined;
      this.pendingAdds.set(infohash, fail);
      torrent.once("error", fail);
      torrent.once("close", onClose);
      torrent.once("infoHash", () => {
        for (const p of this.peers) torrent.addPeer(p);
      });
      torrent.once("ready", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingAdds.delete(infohash);
        torrent.removeListener("error", fail);
        torrent.removeListener("close", onClose);
        torrent.on("error", (err: Error) => console.error(`webtorrent ${infohash}: ${err.message}`));
        resolve(torrent);
      });
    });
  }
}
