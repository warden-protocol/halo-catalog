/**
 * A TorrentEngine moves blob torrents. Every torrent is single-file and named after the
 * blob ("sha256-<hex>"), so `dir` is always a directory that holds (or will hold) the file
 * `<dir>/sha256-<hex>`: the Ollama blobs dir when seeding, a staging dir when downloading.
 */

export interface DownloadProgress {
  infohash: string;
  downloaded: number; // bytes verified so far
  total: number;
  peers: number;
}

export interface DownloadOptions {
  onProgress?: (p: DownloadProgress) => void;
  /** Reject (and drop the torrent) if not complete within this many ms. Default: no timeout. */
  timeoutMs?: number;
}

export interface TorrentStats {
  infohash: string;
  uploaded: number;
  peers: number;
  /** Peers heard of for this torrent since the engine started (DHT, trackers, other peers), connected or not. */
  known?: number;
}

/** One peer connected right now, for one torrent. Any BitTorrent client, not only this project's. */
export interface PeerInfo {
  infohash: string;
  /** "ip:port" as connected. */
  address: string;
  /** The program at the other end, read from its peer id ("Transmission 4.1.4"), or "" when unknown. */
  client: string;
  /** Speaks this project's extensions, so it is this project's app or command line. */
  halo: boolean;
  /** How much of the file the peer has, 0 to 1 (1 = a seeder), or null when it hasn't said. */
  progress: number | null;
  /** Bytes sent to this peer on this connection, when the engine counts them. */
  uploaded?: number;
  /** Bytes per second going to this peer now. */
  uploadSpeed: number;
}

export interface TorrentEngine {
  readonly kind: "webtorrent" | "transmission";
  /**
   * Seed an existing, complete file in place. The engine verifies the data against the
   * piece hashes; it must never copy, rewrite or re-download it. Rejects if the file is
   * missing or does not verify.
   */
  seed(torrent: Buffer, dir: string): Promise<void>;
  /** Download into `dir`; resolves when every piece is verified. Keeps seeding afterwards. */
  download(torrent: Buffer, dir: string, opts?: DownloadOptions): Promise<void>;
  /** Stop seeding/downloading one torrent without touching its data. */
  remove(infohash: string): Promise<void>;
  /** "host:port" where peers (and challengers) can reach this engine, or null if unknown. */
  endpoint(): string | null;
  /**
   * The secret to send to one indexer with a seed claim, so that only it can ask this engine for
   * an endpoint ownership proof (src/proof.ts). Absent on engines that can't answer proofs.
   */
  proofToken?(indexerUrl: string): string | undefined;
  /** Stop everything. Never deletes data. */
  stop(): Promise<void>;
  /**
   * Per torrent since this engine started: bytes sent to peers and peers connected now. Bytes are
   * kept when a torrent is removed and added again, so totals never go backwards.
   */
  stats?(): TorrentStats[];
  /** Everyone connected right now, across torrents. */
  connectedPeers?(): Promise<PeerInfo[]>;
  /** Speed limits in bytes per second; 0 means no limit. */
  setSpeedLimits?(downloadBytesPerSecond: number, uploadBytesPerSecond: number): Promise<void>;
}
