import type { SignedManifest } from "./manifest.js";
import type { TorrentInfo } from "./torrent.js";

/**
 * The indexer HTTP API. Every indexer serves the same API, so clients can be pointed
 * at any number of them (HALO_MODELS_INDEXERS=url1,url2). Nothing here is authoritative:
 * clients re-verify manifests and file hashes themselves.
 *
 *   GET  /health                     → { ok, registry, chainId, syncedBlock }
 *   GET  /catalog?q=<text>           → CatalogEntry[]
 *   GET  /models/:filesId            → ModelDetail            (404 if unknown)
 *   GET  /torrents/:infohash         → .torrent bytes (application/x-bittorrent)
 *   POST /torrents                   ← .torrent bytes; accepted only if a known manifest
 *                                      references that infohash and name/length match
 *                                      → { infohash }
 *   POST /seeds                      ← SignedSeedClaim JSON → { accepted: string[], rejected: string[] }
 *   GET  /points                     → PointsRow[]
 *   GET  /challenges?limit=<n>       → ChallengeResult[] (most recent first)
 */

export interface CatalogEntry {
  filesId: string;
  name: string; // from the most recent manifest
  /** "ollama" (an Ollama model), "files" (plain GGUF files) or "repo" (a repository snapshot, e.g. safetensors). Absent from older indexers: assume "ollama". */
  kind?: "ollama" | "files" | "repo";
  license: string;
  licenseRedistributable: boolean;
  totalSize: number;
  manifestHash: string; // most recent
  publishers: string[];
  attesters: string[]; // distinct addresses that attested on-chain (publishers count too)
  upstreamVerified: boolean | null; // null = no upstream declared or not checked
  /** The latest manifest's declared upstream ("huggingface:org/repo"), so clients know they can fall back to it. Absent from older indexers. */
  upstream?: string;
  seeders: number; // live seed claims covering all of this model's blobs
}

export interface SeederView {
  address: string;
  endpoint: string;
  lastSeen: number;
  infohashes: string[];
}

export interface ModelDetail {
  entry: CatalogEntry;
  manifests: SignedManifest[];
  seeders: SeederView[];
  torrents: string[]; // infohashes whose .torrent file this indexer can serve
}

export interface PointsRow {
  address: string;
  points: number;
  passed: number;
  failed: number;
}

export interface ChallengeResult {
  ok: boolean;
  endpoint: string;
  infohash: string;
  pieceIndex: number;
  ms: number;
  error?: string;
  at?: number; // unix seconds, set by the indexer
  address?: string; // seeder, set by the indexer
}

export interface ChallengeArgs {
  endpoint: string; // "host:port"
  info: TorrentInfo;
  pieceIndex: number;
  timeoutMs?: number;
}

/** Fetch one whole piece from the endpoint over the BitTorrent wire protocol and check its SHA-1. */
export type ChallengeFn = (args: ChallengeArgs) => Promise<ChallengeResult>;

export const TORRENT_CONTENT_TYPE = "application/x-bittorrent";
