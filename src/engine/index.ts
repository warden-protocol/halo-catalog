import type { ProofSigner } from "../protocol.js";
import { TransmissionEngine } from "./transmission.js";
import type { TorrentEngine } from "./types.js";
import { WebTorrentEngine } from "./webtorrent.js";

export type { DownloadOptions, DownloadProgress, PeerInfo, TorrentEngine } from "./types.js";
export { clientFromPeerId } from "./peerid.js";
export { EngineCannotReadError, TransmissionEngine, type TransmissionEngineOptions } from "./transmission.js";
export { WebTorrentEngine, type WebTorrentEngineOptions } from "./webtorrent.js";

export interface EngineConfig {
  engine?: "webtorrent" | "transmission";
  port?: number;
  advertise?: string;
  trackers?: string[];
  peers?: string[];
  /** Mainline DHT for the built-in engine. Default on (HALO_MODELS_DHT=0 turns it off). */
  dht?: boolean;
  /** Local Peer Discovery (BEP 14). Default on. */
  lsd?: boolean;
  /** Wallet that answers indexers' endpoint ownership proofs (built-in engine only). */
  proofSigner?: ProofSigner;
  /** Transmission RPC URL / credentials (HALO_TRANSMISSION_URL, _USER, _PASS also work). */
  transmissionUrl?: string;
  transmissionUser?: string;
  transmissionPass?: string;
}

/** Build and ready an engine from CLI-style config. endpoint() is non-null when this resolves. */
export async function createEngine(cfg: EngineConfig): Promise<TorrentEngine> {
  const kind = cfg.engine ?? "webtorrent";
  if (kind === "transmission") {
    const e = new TransmissionEngine({
      url: cfg.transmissionUrl ?? process.env.HALO_TRANSMISSION_URL,
      username: cfg.transmissionUser ?? process.env.HALO_TRANSMISSION_USER,
      password: cfg.transmissionPass ?? process.env.HALO_TRANSMISSION_PASS,
      host: cfg.advertise,
      trackers: cfg.trackers,
    });
    await e.ready();
    if (cfg.peers?.length) console.warn("warning: --peer is ignored by the transmission engine (no add-peer RPC)");
    return e;
  }
  if (kind !== "webtorrent") throw new Error(`unknown engine: ${String(kind)}`);
  const e = new WebTorrentEngine({
    torrentPort: cfg.port,
    host: cfg.advertise,
    trackers: cfg.trackers,
    peers: cfg.peers,
    dht: cfg.dht ?? process.env.HALO_MODELS_DHT !== "0",
    // Local Peer Discovery: clients on the same network (another Halo app, Transmission, qBittorrent)
    // find each other directly, without the router having to loop traffic back to the public address.
    lsd: cfg.lsd ?? process.env.HALO_MODELS_LSD !== "0",
    proofSigner: cfg.proofSigner,
  });
  await e.ready();
  return e;
}

/** Flatten repeatable / comma-separated flag values. */
export function listFlag(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  return (Array.isArray(v) ? v : [v])
    .flatMap((s) => s.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
}
