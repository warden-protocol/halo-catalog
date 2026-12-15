import type { SignedManifest, SignedRevocation } from "./manifest.js";
import type { LicenseTerms } from "./license.js";
import type { TorrentInfo } from "./torrent.js";

/**
 * The indexer HTTP API. Every indexer serves the same API, so clients can be pointed
 * at any number of them (HALO_MODELS_INDEXERS=url1,url2). Nothing here is authoritative:
 * clients re-verify manifests and file hashes themselves.
 *
 *   GET  /                           → the catalog page (HTML) for browsers; "/m/<filesId>" is a model's page.
 *                                      Only "Accept: application/json" (without text/html) gets a JSON index here.
 *   GET  /health                     → Health: { ok, registry, chainId, syncedBlock, finality, confirmations, blockSeconds, fingerprint, fingerprintBlock, seedersOnline, publicSeedersOnline, skippedEvents }
 *   GET  /fingerprint?block=<n>      → { block, fingerprint }  (n <= syncedBlock), to compare indexers at one block
 *   GET  /catalog?q=<text>           → CatalogEntry[]
 *   POST /aliases                    ← a .torrent made elsewhere → { infohash, aliases: [{ fileIndex, sha256, state }] }
 *   GET  /models/:filesId            → ModelDetail            (404 if unknown; a request that asks for
 *                                      text/html is redirected to /m/:filesId, every other client gets JSON)
 *   GET  /files/:sha256              → FileMatch[]: every manifest that contains this file
 *   GET  /torrents/:infohash         → .torrent bytes (application/x-bittorrent)
 *   POST /torrents                   ← .torrent bytes; accepted only if a known manifest
 *                                      references that infohash and name/length match
 *                                      → { infohash }
 *   POST /seeds                      ← SignedSeedClaim JSON → { accepted, rejected, proof: "proven" | "pending" | "failed" }
 *                                      The endpoint is dialled and must prove it belongs to the
 *                                      claiming wallet (BEP 10 "halo_proof") before it is listed.
 * Writes and probes are rate limited per caller IP (HTTP 429 with retry-after).
 *   GET  /challenges?limit=<n>       → PublicChallenge[] (most recent first)
 *   GET  /snapshot                   → every registry event this indexer holds up to its synced block, as JSON
 *                                      lines (src/snapshot.ts), to start another indexer from; strictly rate limited
 *   GET  /points                     → PointsRow[]; 404 unless the indexer runs with the
 *                                      developer option --points (off by default)
 *
 * Privacy: no response pairs a seeder's wallet address with its network endpoint. Model details
 * list endpoints (to dial) without addresses; challenge results list addresses without
 * endpoints or infohashes. That is not anonymity: a listing's publisher is public and is usually
 * its first seeder, and someone who watches both lists over time can often match them
 * (THREAT_MODEL.md, "What a seeder reveals").
 */

/**
 * Where a manifest, vouch or revocation sits on Base. The transaction is the on-chain proof: its
 * calldata and log carry the full signed manifest. Absent from older indexers.
 */
export interface OnChainRef {
  /** 0x + 64 hex. */
  txHash: string;
  blockNumber: number;
  /** Unix seconds, from the block header. null until this indexer has read that block. */
  blockTime: number | null;
  /** The account that sent the transaction (a relayer may send a publisher's signed manifest). */
  sender: string;
}

/** The initial submission of what a catalog entry shows: the manifest its name and licence come from. */
export interface CatalogProof extends OnChainRef {
  manifestHash: string;
  /** The address that signed the manifest. */
  publisher: string;
}

/** One manifest for a model, summarised so clients can apply their own trust without fetching each detail. */
export interface ManifestSummary {
  manifestHash: string;
  publisher: string;
  name: string;
  license: string;
  blockNumber: number;
  logIndex: number;
  /** Withdrawn by its own publisher with a signed revocation. */
  revoked: boolean;
  /** Addresses that attested this exact manifest on-chain (the publisher is not repeated here). */
  attesters: string[];
  /** Its declared upstream ("huggingface:org/repo@commit", "ollama:library/qwen@0.5b"), unchecked. Absent from older indexers. */
  upstream?: string;
  /** This indexer's witness verdict for that upstream (a hint): true only when EVERY file is identical to a file of the source. */
  upstreamVerified?: boolean | null;
  /**
   * The same verdict with the "source gone" case told apart: "matched", "mismatch", "unknown"
   * (not checked, or it couldn't be told), or "source-gone" (it matched on `witnessedAt`, and the
   * source has since disappeared; upstreamVerified is then null). Absent from older indexers.
   */
  upstreamState?: UpstreamState;
  /** Unix seconds when this indexer's witness last got a verdict from the source. */
  witnessedAt?: number | null;
  /** Why it is undecided or a mismatch, in plain words. */
  upstreamReason?: string;
  /** The licence the source's model card states, when the witness could read it. Compare with `license` (the publisher's statement). */
  sourceLicense?: string;
  /** The source is gated: its terms must be accepted there. Absent when unknown. */
  sourceGated?: boolean;
  /** The transaction that published it. Absent from older indexers, and until a pre-existing row is backfilled. */
  txHash?: string;
  /** Unix seconds of its block. null until known; absent from older indexers. */
  blockTime?: number | null;
  /** The account that sent the transaction. */
  sender?: string;
}

export type UpstreamState = "matched" | "mismatch" | "unknown" | "source-gone";

/** The witness result a catalog entry shows: the one for the manifest whose upstream decides `upstreamVerified`. */
export interface EntryWitness {
  manifestHash: string;
  /** "huggingface:org/repo@commit", "ollama:library/qwen@0.5b". */
  upstream: string;
  state: UpstreamState;
  /** Unix seconds of the last verdict; null when there never was one. */
  witnessedAt: number | null;
  reason?: string;
  sourceLicense?: string;
  /** The source's licence differs from the publisher's statement. */
  licenseDiffers?: boolean;
  sourceGated?: boolean;
  /** The listing pins a licence text by hash, and that exact text is (true) or is not (false) a licence file of the source at the pinned revision. */
  licenseTextAtSource?: boolean;
  /**
   * The model the source says it was made from ("quantized from Qwen/Qwen3-4B"): the uploader's own statement, which
   * nothing can check. null when the source names none; absent when this indexer hasn't read it.
   */
  sourceBase?: { repo: string; relation: "quantized" | "finetune" | "merge" | "adapter" | null } | null;
  /** An Ollama library release's precision from its config layer ("Q4_K_M", "F16"). Absent when not read. */
  sourceFileType?: string;
}

export interface CatalogEntry {
  filesId: string;
  /** From the earliest (block, logIndex) manifest that isn't revoked. Clients that trust a publisher pick that publisher's name instead (see manifests). */
  name: string;
  /** "ollama" (an Ollama model), "files" (plain GGUF files) or "repo" (a repository snapshot, e.g. safetensors). Absent from older indexers: assume "ollama". */
  kind?: "ollama" | "files" | "repo";
  /** The publisher's statement of the licence (free text, signed). Not checked by anyone. */
  license: string;
  /** Kept for older clients only: whether the statement is on a fixed list. Not shown any more; never a fact about the files. */
  licenseRedistributable: boolean;
  /**
   * What the stated licence broadly allows, read from its identifier alone (src/license.ts):
   * "open", "conditions", "noncommercial" or "unknown". A reading aid for filters, never a
   * finding about the files. Absent from older indexers.
   */
  licenseTerms?: LicenseTerms;
  /** The exact licence text the listing pins, by hash. Absent when it pins none. */
  licenseFile?: { sha256: string; size: number };
  totalSize: number;
  /** The manifest the name and licence come from (see name). */
  manifestHash: string;
  publishers: string[];
  /** Distinct addresses that attested on-chain (publishers count too). Never a ranking signal by itself: addresses are free. */
  attesters: string[];
  /** This indexer's own upstream check (a hint: clients check the upstream themselves). null = no upstream declared or not checked. */
  upstreamVerified: boolean | null;
  /** A declared upstream ("huggingface:org/repo", "ollama:library/qwen"): the naming manifest's, else one a later manifest added. Absent from older indexers. */
  upstream?: string;
  /** The witness result behind `upstreamVerified`, with its source, date, licence and gating. Absent from older indexers and when no manifest names a source. */
  witness?: EntryWitness;
  /** Seeders covering all of this model's files whose endpoint is proven and whose latest challenge (in the last 30 min) passed. */
  seeders: number;
  /** Proven endpoints covering every file that haven't passed a challenge yet. Absent from older indexers. */
  claimedSeeders?: number;
  /**
   * Other BitTorrent clients (found over the DHT, not registered with any indexer) that hold a
   * whole file of this model and served a random piece of it in the last 30 minutes, counted by
   * network (/24 or /64). For a model of several files: the lowest count over its files. Absent from older indexers.
   */
  publicSeeders?: number;
  /** Every manifest for these files, oldest first. Absent from older indexers. */
  manifests?: ManifestSummary[];
  /** Manifests for these files disagree on the name or licence. */
  publishersDisagree?: boolean;
  /** Every manifest for these files was revoked by its publisher. */
  revoked?: boolean;
  /**
   * On-chain proof: the transaction that first published what this entry shows (the manifest its
   * name and licence come from, see manifestHash). Absent from older indexers, and while the
   * indexer has no transaction for that manifest yet.
   */
  proof?: CatalogProof;
}

/** A manifest that contains a given file (GET /files/:sha256). */
export interface FileMatch {
  sha256: string;
  filesId: string;
  manifestHash: string;
  name: string;
  kind: "ollama" | "files" | "repo";
  publisher: string;
  /** The file's path in that manifest. */
  path: string;
  /** Declared upstream ("huggingface:org/repo@commit"), unchecked. */
  upstream?: string;
  revoked: boolean;
}

export interface Health {
  ok: boolean;
  registry: string;
  chainId: number;
  syncedBlock: number;
  /** Extra blocks this indexer stays behind its finality point. Absent from older indexers. */
  confirmations?: number;
  /** What it reads up to: the chain's "safe" or "finalized" block, "latest", or "time-margin" (about a minute behind the head, when the RPC has no safe tag). Absent from older indexers. */
  finality?: "safe" | "finalized" | "latest" | "time-margin";
  /** Seconds per block, measured by this indexer from recent block timestamps (null until measured). Absent from older indexers. */
  blockSeconds?: number | null;
  /** Digest of manifests, revocations and attestations up to fingerprintBlock. Absent from older indexers. */
  fingerprint?: string;
  fingerprintBlock?: number;
  /** Distinct seeder wallets whose latest challenge in the last 30 minutes passed. Absent from older indexers. */
  seedersOnline?: number;
  /** Networks (/24 or /64) of other BitTorrent clients that passed a piece check in the last 30 minutes. Absent from older indexers. */
  publicSeedersOnline?: number;
  /** The first block this indexer read from the chain (the registry's deploy block by default). Absent from older indexers. */
  fromBlock?: number;
  /** Set when this indexer's database was started from a catalog snapshot: which one, who signed it, and how much of it was confirmed. */
  snapshot?: { sha256: string; toBlock: number; signer: string | null; importedAt: number; peersAgreed: number; receiptsConfirmed: number; receiptsUnchecked: number };
  /** Registry events this indexer couldn't handle and skipped (0 on a healthy one). Absent from older indexers. */
  skippedEvents?: number;
}

/**
 * A proven endpoint to dial for a model. Never carries the seeder's wallet address (newer
 * indexers), so endpoints and wallets can't be joined from the public API.
 */
export interface SeederView {
  endpoint: string;
  infohashes: string[];
  /** Its latest piece challenge in the last 30 minutes passed (coarse freshness, no timestamp). */
  passed?: boolean;
  /** Older indexers only: the claiming wallet. No longer published. */
  address?: string;
  /** Older indexers only: the claim's timestamp. */
  lastSeen?: number;
  /** Older indexers only: when the latest challenge passed. */
  passedAt?: number | null;
}

/** A vouch (on-chain attestation) for one manifest, by someone other than its publisher. */
export interface VouchRef {
  manifestHash: string;
  attester: string;
  blockNumber: number;
  blockTime: number | null;
  /** Absent until a pre-existing row is backfilled. */
  txHash?: string;
}

/** Where every manifest, vouch and revocation of a model sits on-chain. */
export interface ModelOnChain {
  /** By manifestHash, one per entry.manifests item that has a transaction. */
  manifests: Array<OnChainRef & { manifestHash: string; publisher: string }>;
  /** Vouches by addresses other than each manifest's publisher, oldest first. */
  vouches: VouchRef[];
  /** One per signed revocation that has a transaction. */
  revocations: Array<OnChainRef & { manifestHash: string; publisher: string }>;
}

export interface ModelDetail {
  entry: CatalogEntry;
  manifests: SignedManifest[];
  /** Signed revocations for these files, so clients can verify them. Absent from older indexers. */
  revocations?: SignedRevocation[];
  /** Transactions, blocks and times of every manifest, vouch and revocation. Absent from older indexers. */
  onChain?: ModelOnChain;
  /** Only endpoints that proved they belong to the claiming wallet. */
  seeders: SeederView[];
  torrents: string[]; // infohashes whose .torrent file this indexer can serve
  /** Torrents made elsewhere that hold one of these files, whose .torrent this indexer serves. Absent from older indexers and when there are none. */
  aliases?: AliasView[];
}

/**
 * One file of a torrent made elsewhere that holds a catalog file: the same bytes, another swarm.
 * "root": its v2 pieces root is the catalog file's; "pieces": pieces fetched from its swarm
 * matched the catalog torrent. A download checks the whole file against its SHA-256 either way.
 */
export interface AliasView {
  sha256: string;
  infohash: string;
  fileIndex: number;
  verified: "root" | "pieces";
}

/** A row of the optional developer tally at /points (off by default). */
export interface PointsRow {
  address: string;
  points: number;
  passed: number;
  failed: number;
}

/** A challenge result as /challenges publishes it: who, whether it passed, when. No endpoint, IP or infohash. */
export interface PublicChallenge {
  address: string;
  ok: boolean;
  /** Unix seconds. */
  at: number;
  ms: number;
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

/** A file's torrent as the signed manifest names it: enough to check a piece without the .torrent. */
export interface RootTarget {
  infohash: string; // v1, 40 hex: what the seeder is dialled for
  piecesRoot: string; // 64 hex
  size: number;
  pieceLength: number;
}

export interface ChallengeArgs {
  endpoint: string; // "host:port"
  /** The parsed .torrent, when the challenger holds it. */
  info?: TorrentInfo;
  /** Otherwise: the manifest's reference to a hybrid torrent. The seeder supplies a proof up to the pieces root. */
  root?: RootTarget;
  pieceIndex: number;
  timeoutMs?: number;
  /** Also require the peer to say it has every piece (a full bitfield, or have-all): a seeder, not a downloader. */
  complete?: boolean;
}

/**
 * Fetch one whole piece from the endpoint over the BitTorrent wire protocol and check it: against
 * the SHA-256 hash tree for a hybrid torrent (the piece layer of a held .torrent, or a proof from
 * the seeder up to the manifest's pieces root), against the SHA-1 piece hash for a v1 torrent.
 */
export type ChallengeFn = (args: ChallengeArgs) => Promise<ChallengeResult>;

export const TORRENT_CONTENT_TYPE = "application/x-bittorrent";
