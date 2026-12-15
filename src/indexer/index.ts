import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { FetchRequest, getAddress, JsonRpcProvider, Network } from "ethers";
import type { ChallengeFn, ChallengeResult } from "../api.js";
import { isRevocation, verifyManifest, verifyRevocation, type SignedManifest, type SignedRevocation } from "../manifest.js";
import { NO_PROOF, parseEndpoint } from "../challenge.js";
import { PROOF_TOKEN, type ProveFn } from "../proof.js";
import { SEED_CLAIM_TTL_SECONDS, verifySeedClaim, type SignedSeedClaim } from "../protocol.js";
import { isPrivateAddress } from "../reach.js";
import { latestBlock, measureBlockSeconds, readRegistryEvents, syncTarget, type Finality, type RegistryEvent } from "../registry.js";
import { readTorrent, type TorrentInfo } from "../torrent.js";
import { BDict, decode } from "../bencode.js";
import { fetchMetadata, torrentOfInfo, type FetchMetadataFn } from "../metadata.js";
import parseTorrent from "parse-torrent";
import { deployBlockFor } from "../deployments.js";
import { buildSnapshot, checkSnapshotReceipts, loadSnapshot, parseSnapshot, toRegistryEvents, type ReceiptCheck, type Snapshot } from "../snapshot.js";
import { ACTIVE_ALIAS_STATES, IndexerDb, type AliasRow, type AliasState, type SeedClaimRow } from "./db.js";
export { HttpError } from "./errors.js";
import { HttpError } from "./errors.js";
import { startHttp, type RateLimits } from "./http.js";
import { netPrefix } from "./net.js";
import { DEFAULT_LOOKUP_TIMEOUT_MS, type PeerFinder } from "./swarm.js";
import { checkAliasPiece, type AliasCheckFn } from "../aliascheck.js";
import { readExternalTorrent, type ExternalFile, type ExternalTorrent } from "../external.js";
import { SEEDER_WINDOW_SECONDS, type SeedState } from "./views.js";
import { witnessUpstream, type FetchImpl, type WitnessResult } from "./witness.js";

export interface IndexerConfig {
  rpcUrl: string;
  registry: string;
  /** First block to index. Default: the registry's deploy block when this build knows it (src/deployments.ts), else 0. */
  fromBlock?: number;
  dbPath: string; // ":memory:" ok
  port: number; // 0 = random
  host: string;
  pollMs: number;
  /**
   * How far to read: up to the chain's "safe" block (the default), its "finalized" block, or the
   * head ("latest", for local chains). When the RPC doesn't serve the tag, the head minus about a
   * minute of blocks, from measured block times.
   */
  finality?: Finality;
  /** Stay this many more blocks behind that. Default 10. */
  confirmations?: number;
  /** Piece challenge function; null/undefined disables challenges. */
  challenge?: ChallengeFn | null;
  /** Endpoint ownership proof (src/proof.ts). Without one, no claim is ever proven, so nothing is listed as seeding. */
  prove?: ProveFn | null;
  proveTimeoutMs?: number;
  /** Dial claimed endpoints on private / loopback addresses (a local test mesh). Default false. */
  allowPrivateEndpoints?: boolean;
  /** Distinct endpoints one wallet may claim at once. Default 4. */
  maxEndpointsPerAddress?: number;
  /** Live claims (any wallet) posted from one IP. Default 16. */
  maxClaimsPerIp?: number;
  /** Per-IP token buckets for the HTTP API. */
  rateLimits?: Partial<RateLimits>;
  /** Shared secret of a trusted reverse proxy that passes the caller IP in x-halo-client-ip. */
  proxySecret?: string;
  /**
   * Take the caller IP from CF-Connecting-IP / X-Forwarded-For on requests arriving from
   * loopback (a local reverse proxy or tunnel that overwrites them). Default false.
   */
  trustProxyHeaders?: boolean;
  /** Ceilings for stored .torrent files: all of them together, and what one IP may upload per day. */
  maxTorrentBytes?: number;
  maxTorrents?: number;
  maxTorrentBytesPerIp?: number;
  challengeIntervalMs: number;
  challengeTimeoutMs?: number;
  /**
   * Find other BitTorrent clients in each torrent's swarm (the DHT) and check them with the
   * same piece challenge, as public seeders. Needs `challenge`. null/undefined: off.
   */
  findPeers?: PeerFinder | null;
  /** Peers (one per network) checked per torrent per round. Default 8. */
  publicPeersPerTorrent?: number;
  /** Torrents looked up per round, the longest-unchecked first. Default 32. */
  publicTorrentsPerRound?: number;
  /** How an alias's piece is checked (tests). Default checkAliasPiece. */
  checkAlias?: AliasCheckFn | null;
  /** How a torrent's info dictionary is fetched from a peer when nobody uploaded its .torrent (tests). Default fetchMetadata; null: never. */
  fetchMetadata?: FetchMetadataFn | null;
  /** Ask Hugging Face whether the declared upstream really contains the weights. */
  hfWitness?: boolean;
  /**
   * Developer option, off by default: keep a per-wallet tally of passed challenges and serve it
   * at GET /points. When off, nothing is tallied and /points answers 404.
   */
  points?: boolean;
  /**
   * Start an empty database from a catalog snapshot (a file path or an https URL) before syncing
   * from the chain. `peers` are other indexers whose fingerprint at the snapshot's last block
   * must equal the snapshot's. Ignored when the database is already synced.
   */
  snapshot?: { source: string; peers?: string[]; skipReceipts?: boolean };
  fetchImpl?: FetchImpl;
  /** Clock in unix seconds (tests). */
  now?: () => number;
  /** First pause before a rate-limited getLogs range is asked again (doubles each time). Default 1 s. */
  rateLimitBackoffMs?: number;
  log?: (msg: string) => void;
}

export interface RunningIndexer {
  url: string;
  stop(): Promise<void>;
  /** Run one sync pass now (also runs on the poll timer). */
  syncOnce(): Promise<void>;
  /** Run one challenge round now (also runs on the challenge timer). */
  challengeOnce(): Promise<void>;
  /** Run one round of public seeder checks now (also runs on its own timer, when config.findPeers is set). */
  publicOnce(): Promise<void>;
  /** Resolves when every queued endpoint proof has finished. */
  proofsSettled(): Promise<void>;
}

export const POINTS_BASE = 10;
/** Per wallet, and per network (/24 IPv4, /64 IPv6): many wallets on one connection share one cap. */
export const POINTS_CAP_PER_HOUR = 100;
export const DEFAULT_CONFIRMATIONS = 10;
/** A proof is redone when the claim is refreshed and the last proof is older than this. */
export const PROOF_REFRESH_SECONDS = 30 * 60;
/** A proof older than this no longer counts. */
export const PROOF_VALID_SECONDS = 60 * 60;
/** A failed proof is retried no sooner than this. */
const PROOF_RETRY_SECONDS = 2 * 60;
const MAX_PROOFS_IN_FLIGHT = 8;
/** An upstream witness that couldn't reach the source is retried no sooner than this. */
export const REWITNESS_SECONDS = 10 * 60;
/** A manifest that matched its source is checked again this often (and an undecidable one retried). */
export const RECHECK_SECONDS = 24 * 3600;
/** Verified manifests re-checked per sync pass, at most. */
export const RECHECKS_PER_PASS = 5;
const MAX_PROOFS_QUEUED = 256;
/** Ceilings for the .torrent store (each file is at most 2 MiB): everything together, the number of files, and per caller IP per day. */
export const MAX_TORRENT_BYTES = 4 * 1024 ** 3;
export const PUBLIC_PEERS_PER_TORRENT = 8;
export const PUBLIC_TORRENTS_PER_ROUND = 32;
/** Matching pieces, from peers of the other swarm, before a same-size alias is used. */
export const ALIAS_PASSES_TO_USE = 3;
export const MAX_PENDING_ALIASES_PER_FILE = 16;
export const MAX_ALIAS_TORRENT_BYTES = 512 * 1024 ** 2;
export const MAX_ALIAS_TORRENTS = 50_000;

/** How public checks of one file of an alias torrent are keyed (public_checks.infohash). */
export function aliasKey(infohash: string, fileIndex: number): string {
  return `${infohash}:${fileIndex}`;
}
/** Torrents looked up at once in a public round. */
const PUBLIC_LOOKUPS_AT_ONCE = 4;
/** A public peer that can't be reached is common (NAT, gone): don't wait on it as long as on a proven endpoint. */
const PUBLIC_CHALLENGE_TIMEOUT_MS = 10_000;
/** Peers asked for a torrent's info dictionary per round, one after another, until one gives it. */
const FETCH_METADATA_TRIES = 3;
export const MAX_TORRENTS = 200_000;
export const MAX_TORRENT_BYTES_PER_IP = 256 * 1024 ** 2;
/** Blocks read, stored and committed at a time by the sync. */
const SYNC_CHUNK = 2000;
/** A rate-limited range is retried this many times, waiting 1 s, 2 s, 4 s… (at most 30 s) in between. */
const RATE_LIMIT_RETRIES = 5;
const RATE_LIMIT_BACKOFF_MS = 1000;
const RATE_LIMIT_MAX_WAIT_MS = 30_000;
/** Blocks per getLogs when backfilling transactions of rows stored before schema 3. */
const BACKFILL_CHUNK = 2000;
/** Block headers fetched per pass (in parallel batches of BLOCK_TIME_BATCH). */
const BLOCK_TIMES_PER_PASS = 200;
const BLOCK_TIME_BATCH = 10;

/** round(10 * (1 + 1/n)): seeding a scarce blob (few live seeders) is worth more. */
export function challengePoints(liveSeeders: number): number {
  return Math.round(POINTS_BASE * (1 + 1 / Math.max(1, liveSeeders)));
}

function randomInt(n: number): number {
  return Math.floor(Math.random() * n);
}

async function fetchChainId(rpcUrl: string): Promise<number> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await res.json()) as { result?: string; error?: { message: string } };
  if (!json.result) throw new Error(`eth_chainId failed: ${json.error?.message ?? res.status}`);
  return Number(json.result);
}

export class Indexer {
  readonly db: IndexerDb;
  readonly registry: string;
  chainId = 0;
  private provider?: JsonRpcProvider;
  private torrentCache = new Map<string, TorrentInfo>();
  private proofsRunning = 0;
  private proofQueue: Array<{ address: string; endpoint: string }> = [];
  private proofKeys = new Set<string>();
  private proofIdle: Array<() => void> = [];
  private torrentUploads = new Map<string, { day: number; bytes: number }>();
  private lastEnrichError: string | null = null;
  /** infohash → when its swarm was last looked at (unix seconds), so every torrent gets its turn. */
  private publicScannedAt = new Map<string, number>();
  private aliasCache = new Map<string, ExternalTorrent>();
  /** v1 views of fetched info dictionaries (see checkInfo). */
  private fetchedCache = new Map<string, TorrentInfo>();
  /** How the last sync picked its newest block ("safe", "finalized", "latest", or "time-margin" when the RPC has no such tag). */
  finalityVia: Finality | "time-margin" | null = null;
  /** Seconds per block, measured from recent block timestamps (null until measured). */
  blockSeconds: number | null = null;
  private blockSecondsAt = 0;
  readonly now: () => number;
  readonly log: (msg: string) => void;

  constructor(readonly config: IndexerConfig) {
    this.registry = getAddress(config.registry);
    this.db = new IndexerDb(config.dbPath);
    this.now = config.now ?? (() => Math.floor(Date.now() / 1000));
    this.log = config.log ?? ((m) => console.error(`[indexer] ${m}`));
    const stored = this.db.getMeta("registry");
    if (stored && stored !== this.registry) throw new Error(`database belongs to registry ${stored}, not ${this.registry}`);
    this.db.setMeta("registry", this.registry);
  }

  async connect(): Promise<void> {
    this.chainId = await fetchChainId(this.config.rpcUrl);
    // ethers retries throttled (HTTP 429) requests up to 12 times with backoff by default,
    // which hides a rate-limited RPC for minutes. Fail fast so the sync loop reports it.
    const req = new FetchRequest(this.config.rpcUrl);
    req.setThrottleParams({ maxAttempts: 2 });
    req.timeout = 60_000;
    this.provider = new JsonRpcProvider(req, Network.from(this.chainId), { staticNetwork: true });
    // Recorded so the database can be exported as a snapshot without a running indexer.
    this.db.setMeta("chainId", String(this.chainId));
    this.db.setMeta("fromBlock", String(this.fromBlock));
  }

  close(): void {
    this.provider?.destroy();
    this.db.close();
  }

  /** The first block this indexer reads: --from-block, else the registry's known deploy block, else 0. */
  get fromBlock(): number {
    return this.config.fromBlock ?? deployBlockFor(this.chainId, this.registry) ?? 0;
  }

  syncedBlock(): number {
    const c = this.db.getMeta("cursor");
    return c === undefined ? this.fromBlock - 1 : Number(c);
  }

  // ---- snapshots --------------------------------------------------------------------

  private snapshotCache: { block: number; bytes: Buffer; sha256: string } | null = null;

  /** Everything this indexer holds up to its synced block, as a snapshot (cached until the next block is synced). */
  snapshot(): { block: number; bytes: Buffer; sha256: string } {
    const block = this.syncedBlock();
    if (this.snapshotCache?.block !== block) {
      const s = buildSnapshot(this.db, { chainId: this.chainId, registry: this.registry, fromBlock: this.fromBlock, toBlock: block, createdAt: this.now() });
      this.snapshotCache = { block, bytes: s.bytes, sha256: s.sha256 };
    }
    return this.snapshotCache;
  }

  /**
   * Start an empty database from a snapshot instead of reading the whole history from an RPC.
   * Every event goes through the same checks as one read from the chain (signatures, hashes,
   * policy); the result must reproduce the snapshot's fingerprint; vouches and positions are
   * checked against transaction receipts when the RPC still has them; and `peers` (other
   * indexers) must report the same fingerprint at the snapshot's last block. The sync then
   * continues from the chain at the next block. Throws, leaving the database empty, when
   * anything doesn't hold.
   */
  async importSnapshot(snap: Snapshot, opts: { peers?: string[]; fetchImpl?: FetchImpl; skipReceipts?: boolean } = {}): Promise<{ events: number; manifests: number; receipts: ReceiptCheck | null; peersAgreed: number }> {
    const h = snap.header;
    if (this.db.getMeta("cursor") !== undefined) throw new Error("this database is already synced; a snapshot only starts an empty one");
    if (h.chainId !== this.chainId) throw new Error(`the snapshot is for chain ${h.chainId}, this indexer is on ${this.chainId}`);
    if (getAddress(h.registry) !== this.registry) throw new Error(`the snapshot is for registry ${h.registry}, not ${this.registry}`);
    const fetchImpl = opts.fetchImpl ?? this.config.fetchImpl ?? fetch;
    let peersAgreed = 0;
    for (const peer of opts.peers ?? []) {
      const res = await fetchImpl(`${peer.replace(/\/+$/, "")}/fingerprint?block=${h.toBlock}`, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`${peer} couldn't give its fingerprint at block ${h.toBlock} (HTTP ${res.status})`);
      const theirs = ((await res.json()) as { fingerprint?: string }).fingerprint;
      if (theirs !== h.fingerprint) throw new Error(`${peer} has a different catalog at block ${h.toBlock}: the snapshot is incomplete or altered (or that indexer is)`);
      peersAgreed++;
    }
    let receipts: ReceiptCheck | null = null;
    if (!opts.skipReceipts && this.provider) receipts = await checkSnapshotReceipts(this.provider, this.registry, snap.events);
    this.db.transaction(() => {
      this.applyEvents(toRegistryEvents(snap.events), h.toBlock, true);
      const got = this.db.fingerprint(h.toBlock);
      if (got !== h.fingerprint) throw new Error("the snapshot's events don't add up to the fingerprint it states (some are invalid or missing)");
      this.db.setMeta("snapshot", JSON.stringify({ sha256: snap.sha256, toBlock: h.toBlock, signer: snap.signer, importedAt: this.now(), peersAgreed, receiptsConfirmed: receipts?.confirmed ?? 0, receiptsUnchecked: receipts?.unchecked ?? snap.events.length }));
    });
    return { events: snap.events.length, manifests: this.db.allFilesIds().length, receipts, peersAgreed };
  }

  /** What this database was started from, if it was a snapshot. */
  snapshotOrigin(): { sha256: string; toBlock: number; signer: string | null; importedAt: number; peersAgreed: number; receiptsConfirmed: number; receiptsUnchecked: number } | null {
    const raw = this.db.getMeta("snapshot");
    return raw ? (JSON.parse(raw) as ReturnType<Indexer["snapshotOrigin"]>) : null;
  }

  // ---- chain sync -------------------------------------------------------------------

  get finality(): Finality {
    return this.config.finality ?? "safe";
  }

  /** Seconds per block from the chain's own timestamps, re-measured every ten minutes. */
  async measureBlockSeconds(): Promise<number | null> {
    if (!this.provider) return this.blockSeconds;
    const now = Date.now();
    if (this.blockSecondsAt && now - this.blockSecondsAt < 10 * 60_000) return this.blockSeconds;
    this.blockSecondsAt = now;
    const head = await latestBlock(this.provider).catch(() => null);
    const measured = head === null ? null : await measureBlockSeconds(this.provider, head).catch(() => null);
    if (measured !== null) this.blockSeconds = measured;
    return this.blockSeconds;
  }

  get confirmations(): number {
    return this.config.confirmations ?? DEFAULT_CONFIRMATIONS;
  }

  async sync(): Promise<void> {
    if (!this.provider) throw new Error("not connected");
    // Read only what can't be reorganised away: up to the chain's safe (or finalized) block,
    // minus the extra confirmations. An event in a block that later disappears is never stored,
    // and the cursor never moves past a block that could still change.
    const provider = this.provider;
    const target = await syncTarget(provider, this.finality, () => this.measureBlockSeconds());
    if (target.via !== this.finalityVia) {
      if (target.via === "time-margin") this.log(`this RPC doesn't serve the "${this.finality}" block; staying about a minute of blocks behind the head instead`);
      this.finalityVia = target.via;
    }
    const head = target.block - this.confirmations;
    void this.measureBlockSeconds().catch(() => null);
    let from = Math.max(this.fromBlock, this.syncedBlock() + 1);
    // One range at a time: its events and the cursor are stored in one transaction, so a crash
    // or an RPC failure part-way never leaves half a range behind, and a long catch-up keeps
    // what it has read so far.
    while (from <= head) {
      const to = Math.min(head, from + SYNC_CHUNK - 1);
      let events: RegistryEvent[];
      // A rate-limited RPC (429) is asked again for the same range after a growing pause; the
      // ranges before it are already stored, so nothing is read twice either way.
      for (let attempt = 0; ; attempt++) {
        try {
          events = await readRegistryEvents(this.provider, this.registry, from, to, SYNC_CHUNK);
          break;
        } catch (err) {
          if (!isRateLimited(err) || attempt >= RATE_LIMIT_RETRIES) throw historyError(err, from, target.block);
          const wait = Math.min(RATE_LIMIT_MAX_WAIT_MS, (this.config.rateLimitBackoffMs ?? RATE_LIMIT_BACKOFF_MS) * 2 ** attempt);
          this.log(`the RPC is rate limiting (blocks ${from}-${to}); trying again in ${Math.round(wait / 100) / 10} s`);
          await new Promise((r) => setTimeout(r, wait));
        }
      }
      const fresh = this.applyEvents(events, to);
      // The witness talks to the network, so it runs after the range is stored and can never
      // hold it back; anything it couldn't do is picked up again by rewitness().
      if (this.config.hfWitness) for (const m of fresh) if (m.body.upstream) await this.witness(m).catch(() => undefined);
      from = to + 1;
    }
    // New blocks first; then, after an upgrade, a little of what was read before (see rescan).
    await this.rescan().catch((err) => this.log(`reading earlier blocks again: ${describeError(err)}`));
  }

  /**
   * After an upgrade that reads manifests the older code skipped (the "rescan" mark, see db.ts),
   * the blocks synced before it are read once more, a few ranges per pass, after the new blocks
   * and never in their way. Progress is kept ("rescanFrom"), so an RPC hiccup costs one range.
   * The cursor never moves. An RPC that doesn't serve blocks that old ends it with a note: the
   * indexer keeps working, without whatever older listings it had skipped.
   */
  async rescan(maxRanges = 8): Promise<void> {
    const provider = this.provider;
    const mark = this.db.getMeta("rescan");
    if (!provider || mark === undefined) return;
    const upTo = Math.min(Number(mark), this.syncedBlock());
    let from = Math.max(this.fromBlock, Number(this.db.getMeta("rescanFrom") ?? this.fromBlock));
    const done = () => {
      this.db.deleteMeta("rescan");
      this.db.deleteMeta("rescanFrom");
    };
    if (!Number.isFinite(upTo) || from > upTo) return done();
    if (this.db.getMeta("rescanFrom") === undefined) this.log(`reading blocks ${from}-${upTo} again for listings an older version skipped`);
    for (let i = 0; i < maxRanges && from <= upTo; i++) {
      const to = Math.min(upTo, from + SYNC_CHUNK - 1);
      let events: RegistryEvent[];
      try {
        events = await readRegistryEvents(provider, this.registry, from, to, SYNC_CHUNK);
      } catch (err) {
        // Busy: try this range again on the next pass.
        if (isRateLimited(err)) return;
        const old = historyError(err, from, this.syncedBlock());
        if (old !== err && /doesn't serve logs that old/.test(old.message)) {
          this.log(`this RPC doesn't serve blocks ${from}-${upTo} any more, so listings an older version skipped there stay missing here; start from a snapshot of an up-to-date indexer to get them`);
          return done();
        }
        throw err;
      }
      const fresh = this.applyEvents(events, to, false, true);
      this.db.setMeta("rescanFrom", String(to + 1));
      if (this.config.hfWitness) for (const m of fresh) if (m.body.upstream) await this.witness(m).catch(() => undefined);
      from = to + 1;
    }
    if (from > upTo) {
      done();
      this.log("earlier blocks read again");
    }
  }

  /**
   * Store one range of registry events and move the cursor to `upTo`, in one transaction. Every
   * event is handled on its own: whatever goes wrong with one (a manifest that passes the
   * checks and still can't be stored, say) is logged, recorded in skipped_events and skipped.
   * One event can never stop the ones after it or hold the cursor back. Returns the manifests
   * stored for the first time.
   */
  applyEvents(events: RegistryEvent[], upTo: number, inTransaction = false, keepCursor = false): SignedManifest[] {
    const fresh: SignedManifest[] = [];
    const run = inTransaction ? (fn: () => void) => fn() : (fn: () => void) => this.db.transaction(fn);
    run(() => {
      for (const ev of events) {
        try {
          this.db.savepoint(() => {
            if (ev.kind === "published") {
              const m = this.onPublished(ev);
              if (m) fresh.push(m);
            } else {
              const attester = getAddress(ev.attester);
              this.db.insertAttestation(ev.filesId, ev.manifestHash, attester, ev.blockNumber, { txHash: ev.txHash, sender: attester });
            }
          });
        } catch (err) {
          const msg = describeError(err);
          this.log(`skipping ${ev.kind} event in tx ${ev.txHash} (block ${ev.blockNumber}, log ${ev.logIndex}): ${msg}`);
          try {
            this.db.skipEvent(ev, msg, this.now());
          } catch {
            // Even the note failed; the event is still skipped.
          }
        }
      }
      if (!keepCursor) this.db.setMeta("cursor", String(upTo));
    });
    return fresh;
  }

  /**
   * Display-only details that never hold back the sync: transactions for rows stored before the
   * indexer recorded them, and block timestamps. Failures are logged and retried on the next pass.
   */
  async enrich(): Promise<void> {
    const errors: string[] = [];
    await this.backfillChainRefs().catch((err) => errors.push(`backfilling transactions: ${describeError(err)}`));
    await this.fillBlockTimes().catch((err) => errors.push(`block times: ${describeError(err)}`));
    const msg = errors.join("; ") || null;
    if (msg && msg !== this.lastEnrichError) this.log(`${msg} (will retry)`);
    this.lastEnrichError = msg;
  }

  /**
   * Fetch the timestamp of every block holding a stored event that lacks one: one header per
   * distinct block, remembered in the database. A block that can't be read is left for the
   * next pass without holding up the others. Returns the number of blocks filled.
   */
  async fillBlockTimes(limit = BLOCK_TIMES_PER_PASS): Promise<number> {
    const provider = this.provider;
    if (!provider) return 0;
    const blocks = this.db.blocksMissingTime(limit);
    const failed: number[] = [];
    let filled = 0;
    for (let i = 0; i < blocks.length; i += BLOCK_TIME_BATCH) {
      const batch = await Promise.all(
        blocks.slice(i, i + BLOCK_TIME_BATCH).map(async (b) => {
          const known = this.db.blockTime(b);
          if (known !== undefined) return { b, t: known };
          const block = await provider.getBlock(b).catch(() => null);
          return block ? { b, t: Number(block.timestamp) } : { b, t: null };
        }),
      );
      for (const { b, t } of batch) {
        if (t === null) continue;
        this.db.setBlockTime(b, t);
        filled++;
      }
      for (const x of batch) if (x.t === null) failed.push(x.b);
    }
    // One unreadable block never starves the others: the rest were filled, and this one is retried next pass.
    if (failed.length) throw new Error(`couldn't read block ${failed[0]}${failed.length > 1 ? ` and ${failed.length - 1} more` : ""}`);
    return filled;
  }

  /**
   * Rows stored before schema 3 have no transaction hash or sender. Re-read the registry logs of
   * the blocks they sit in (one getLogs per 2000-block range that has any) and fill them in. A
   * "txBackfill" cursor records how far this got, so each range is read once. Nothing derived from
   * the chain changes, and the sync cursor doesn't move. Returns the number of rows filled.
   */
  async backfillChainRefs(maxRanges = 4): Promise<number> {
    const provider = this.provider;
    if (!provider) return 0;
    const synced = this.syncedBlock();
    let after = Number(this.db.getMeta("txBackfill") ?? -1);
    let filled = 0;
    for (let i = 0; i < maxRanges; i++) {
      const start = this.db.firstBlockMissingTx(after);
      if (start === undefined || start > synced) break;
      const end = Math.min(start + BACKFILL_CHUNK - 1, synced);
      const events = await readRegistryEvents(provider, this.registry, start, end, BACKFILL_CHUNK);
      filled += this.db.fillChainRefs(
        events.map((e) => ({
          kind: e.kind,
          filesId: e.filesId,
          manifestHash: e.manifestHash,
          sender: getAddress(e.kind === "published" ? e.sender : e.attester),
          blockNumber: e.blockNumber,
          logIndex: e.logIndex,
          txHash: e.txHash,
        })),
      );
      this.db.setMeta("txBackfill", String(end));
      after = end;
    }
    return filled;
  }

  /** Run the witness for one manifest and store what it found, with when to run it next. */
  private async witness(m: SignedManifest): Promise<WitnessResult> {
    let w: WitnessResult;
    try {
      w = await witnessUpstream(m.body, this.config.fetchImpl ?? fetch);
    } catch {
      w = { match: null, unreachable: true, reason: "the source couldn't be reached" };
    }
    const now = this.now();
    // A mismatch at a pinned commit is final. A match is checked again daily (the source may go
    // away). "Couldn't tell" is retried soon when the source didn't answer, daily otherwise.
    const retryAt = w.match === false ? null : now + (w.match === null && w.unreachable ? REWITNESS_SECONDS : RECHECK_SECONDS);
    this.db.setWitness(m.manifestHash, w, now, retryAt);
    return w;
  }

  /**
   * Run the upstream witness again: for manifests it couldn't decide (the upstream was
   * unreachable when they arrived, or this indexer ran without the witness then), and, at most
   * once a day each and a few per pass, for manifests that matched, so a source that has since
   * disappeared is shown as "source no longer available, matched on <date>". Only hints change;
   * nothing derived from the chain (or the fingerprint) does. Returns the number of verdicts.
   */
  async rewitness(limit = 20, rechecks = RECHECKS_PER_PASS): Promise<number> {
    if (!this.config.hfWitness) return 0;
    let decided = 0;
    const due = [...this.db.dueWitness(this.now(), limit), ...this.db.dueWitness(this.now(), rechecks, true)];
    for (const row of due) {
      let m: SignedManifest;
      try {
        m = JSON.parse(row.json) as SignedManifest;
      } catch {
        continue;
      }
      // One manifest's witness failing (even while storing its result) never stops the others.
      const w = await this.witness(m).catch(() => null);
      if (w && w.match !== null) decided++;
    }
    return decided;
  }

  /** Fingerprint of everything derived from the chain up to `block` (default: the synced block). */
  fingerprint(block = this.syncedBlock()): { block: number; fingerprint: string } {
    return { block, fingerprint: this.db.fingerprint(block) };
  }

  private onRevocation(r: SignedRevocation, ev: { filesId: string; manifestHash: string; blockNumber: number; logIndex: number; txHash: string; sender: string }) {
    try {
      verifyRevocation(r);
      if (r.body.filesId.toLowerCase() !== ev.filesId.toLowerCase()) throw new Error("event filesId != revocation filesId");
      if (r.manifestHash.toLowerCase() !== ev.manifestHash.toLowerCase()) throw new Error("event manifestHash != revocation manifestHash");
    } catch (err) {
      this.log(`ignoring invalid revocation in tx ${ev.txHash}: ${(err as Error).message}`);
      return;
    }
    this.db.insertRevocation(r, ev.blockNumber, ev.logIndex, { txHash: ev.txHash, sender: getAddress(ev.sender) });
  }

  /** Store a published manifest or revocation. Returns the manifest when it is new. Never touches the network. */
  private onPublished(ev: { filesId: string; manifestHash: string; manifestJson: string; blockNumber: number; logIndex: number; txHash: string; sender: string }): SignedManifest | null {
    let m: SignedManifest;
    let publisher: string;
    try {
      const parsed = JSON.parse(ev.manifestJson) as unknown;
      if (isRevocation(parsed)) {
        this.onRevocation(parsed, ev);
        return null;
      }
      m = parsed as SignedManifest;
      publisher = verifyManifest(m);
      if (m.body.filesId.toLowerCase() !== ev.filesId.toLowerCase()) throw new Error("event filesId != manifest filesId");
      if (m.manifestHash.toLowerCase() !== ev.manifestHash.toLowerCase()) throw new Error("event manifestHash != manifest manifestHash");
    } catch (err) {
      this.log(`ignoring invalid manifest in tx ${ev.txHash}: ${(err as Error).message}`);
      return null;
    }
    if (this.db.hasManifest(m.manifestHash)) return null;
    const chain = { txHash: ev.txHash, sender: getAddress(ev.sender) };
    this.db.insertManifest(m, ev.blockNumber, ev.logIndex, null, chain);
    // The signer of a manifest vouches for it: count them as an attester.
    this.db.insertAttestation(m.body.filesId, m.manifestHash, publisher, ev.blockNumber, chain);
    return m;
  }

  // ---- torrents ----------------------------------------------------------------------

  /** Accept a .torrent only if a stored manifest references it with matching name/length/pieceLength. */
  async addTorrent(bytes: Buffer, ip: string | null = null): Promise<string> {
    let info: TorrentInfo;
    try {
      info = await readTorrent(bytes);
    } catch (err) {
      throw new HttpError(400, `not a valid .torrent: ${(err as Error).message}`);
    }
    const refs = this.db.torrentRefsByInfohash(info.infohash);
    // A manifest that names a SHA-256 hash tree is only matched by a torrent carrying exactly that tree
    // (readTorrent has already checked that the tree's piece layer hashes up to its root).
    const match = refs.find(
      (r) =>
        info.name === `sha256-${r.sha256}` &&
        info.length === r.size &&
        info.pieceLength === r.piece_length &&
        (r.pieces_root ? info.v2?.piecesRoot === r.pieces_root && info.v2?.infohash === r.infohash_v2 : !info.v2),
    );
    if (!match) throw new HttpError(400, refs.length ? "torrent does not match the manifest file" : "no known manifest references this infohash");
    if (this.db.getTorrent(info.infohash)) return info.infohash; // already held: nothing to store or count
    // What one caller may add per day, so a single address can't fill the store.
    if (ip) {
      const day = Math.floor(this.now() / 86400);
      const used = this.torrentUploads.get(ip);
      const sofar = used && used.day === day ? used.bytes : 0;
      if (sofar + bytes.length > (this.config.maxTorrentBytesPerIp ?? MAX_TORRENT_BYTES_PER_IP)) throw new HttpError(429, "too many torrents uploaded from this address today");
      if (this.torrentUploads.size > 50_000) this.torrentUploads.clear();
      this.torrentUploads.set(ip, { day, bytes: sofar + bytes.length });
    }
    // The store has a ceiling. When it is reached, torrents that no standing manifest refers to
    // (every manifest naming them was revoked) go first; if that isn't enough, the upload is refused.
    const maxBytes = this.config.maxTorrentBytes ?? MAX_TORRENT_BYTES;
    const maxRows = this.config.maxTorrents ?? MAX_TORRENTS;
    let usage = this.db.torrentUsage();
    if (usage.bytes + bytes.length > maxBytes || usage.count + 1 > maxRows) {
      const evicted = this.db.evictUnreferencedTorrents();
      if (evicted) {
        this.torrentCache.clear();
        this.log(`torrent store full: dropped ${evicted} torrent(s) no standing manifest refers to`);
      }
      usage = this.db.torrentUsage();
      if (usage.bytes + bytes.length > maxBytes || usage.count + 1 > maxRows) throw new HttpError(507, "this indexer's torrent store is full");
    }
    this.db.putTorrent(info.infohash, bytes, this.now());
    this.torrentCache.set(info.infohash, info);
    return info.infohash;
  }

  async torrentInfo(infohash: string): Promise<TorrentInfo | undefined> {
    const cached = this.torrentCache.get(infohash);
    if (cached) return cached;
    const bytes = this.db.getTorrent(infohash);
    if (!bytes) return undefined;
    const info = await readTorrent(bytes);
    this.torrentCache.set(infohash, info);
    return info;
  }

  /**
   * What a peer's pieces of a catalog file can be checked against: its .torrent when the indexer
   * holds one, else an info dictionary fetched from a peer, read on its v1 side (SHA-1 per piece).
   */
  async checkInfo(infohash: string): Promise<TorrentInfo | undefined> {
    const held = await this.torrentInfo(infohash).catch(() => undefined);
    if (held) return held;
    const cached = this.fetchedCache.get(infohash);
    if (cached) return cached;
    const raw = this.db.getFetchedInfo(infohash);
    if (!raw) return undefined;
    const info = await this.fetchedInfoView(infohash, raw).catch(() => undefined);
    if (info) this.fetchedCache.set(infohash, info);
    return info;
  }

  /** The infohashes of these that checkInfo can answer for. */
  checkable(infohashes: string[]): string[] {
    const held = new Set(this.db.storedTorrents(infohashes));
    const fetched = new Set(this.db.fetchedInfos(infohashes.filter((h) => !held.has(h))));
    return infohashes.filter((h) => held.has(h) || fetched.has(h));
  }

  /**
   * An info dictionary fetched from a peer, read on its v1 side, once it is shown to be the
   * torrent a standing manifest names: same name, size and piece length, and for a hybrid torrent
   * the manifest's pieces root and v2 infohash. Throws otherwise.
   */
  private async fetchedInfoView(infohash: string, raw: Buffer): Promise<TorrentInfo> {
    if (createHash("sha1").update(raw).digest("hex") !== infohash) throw new Error("info dictionary does not match the infohash");
    const t = await parseTorrent(torrentOfInfo(raw));
    if (!t.pieces?.length || !t.pieceLength || t.length === undefined || (t as { files?: unknown[] }).files?.length !== 1) throw new Error("not a single-file torrent");
    let dict: BDict | undefined;
    try {
      const v = decode(raw).value;
      dict = v instanceof BDict ? v : undefined;
    } catch {
      dict = undefined;
    }
    const metaVersion = dict?.get("meta version");
    const tree = dict?.get("file tree");
    const leaf = tree instanceof BDict && tree.entries.length === 1 ? tree.entries[0]![1] : undefined;
    const fileNode = leaf instanceof BDict && leaf.entries.length === 1 && leaf.entries[0]![0].length === 0 ? leaf.entries[0]![1] : undefined;
    const root = fileNode instanceof BDict ? fileNode.get("pieces root") : undefined;
    const rootHex = Buffer.isBuffer(root) && root.length === 32 ? root.toString("hex") : null;
    const v2Infohash = createHash("sha256").update(raw).digest("hex");
    const match = this.db.torrentRefsByInfohash(infohash).find(
      (r) =>
        String(t.name) === `sha256-${r.sha256}` &&
        t.length === r.size &&
        t.pieceLength === r.piece_length &&
        (r.pieces_root ? metaVersion === 2 && rootHex === r.pieces_root && v2Infohash === r.infohash_v2 : metaVersion === undefined),
    );
    if (!match) throw new Error("info dictionary does not match the manifest file");
    return { infohash, name: String(t.name), length: t.length, pieceLength: t.pieceLength, lastPieceLength: t.lastPieceLength, pieces: t.pieces.map((p) => p.toLowerCase()), announce: [] };
  }

  /**
   * Keep an info dictionary fetched from a peer for a catalog file. When it makes a whole .torrent
   * (a v1 torrent, or a hybrid of one piece), it goes in the torrent store and is served like an
   * uploaded one; otherwise (a hybrid's piece layers aren't in it) it is kept only to check pieces.
   */
  async addFetchedInfo(infohash: string, raw: Buffer): Promise<"torrent" | "info"> {
    const view = await this.fetchedInfoView(infohash, raw);
    try {
      await this.addTorrent(torrentOfInfo(raw));
      return "torrent";
    } catch {
      this.db.putFetchedInfo(infohash, raw, this.now());
      this.fetchedCache.set(infohash, view);
      return "info";
    }
  }

  // ---- seed claims ------------------------------------------------------------------

  /** Every live claim, proven or not (internal: caps, proofs). */
  allLiveClaims(): SeedClaimRow[] {
    return this.db.liveSeedClaims(this.now() - SEED_CLAIM_TTL_SECONDS);
  }

  /** Live claims whose endpoint recently proved it belongs to the claiming wallet. Only these are listed or challenged. */
  liveClaims(): SeedClaimRow[] {
    const since = this.now() - PROOF_VALID_SECONDS;
    return this.allLiveClaims().filter((c) => c.proven_at != null && c.proven_at >= since);
  }

  seedState(): SeedState {
    const since = this.now() - SEEDER_WINDOW_SECONDS;
    const aliasKeys = new Map<string, string[]>();
    for (const a of this.db.aliases(ACTIVE_ALIAS_STATES)) aliasKeys.set(a.sha256, [...(aliasKeys.get(a.sha256) ?? []), aliasKey(a.infohash, a.file_index)]);
    return { proven: this.liveClaims(), passed: this.db.passedSince(since), publicPassed: this.db.publicPassedSince(since), aliasKeys };
  }

  /**
   * Store a signed claim and start proving its endpoint. Nobody can squat an endpoint: an
   * unproven claim only ever sits in a queue, and the first wallet to prove the endpoint is
   * really its own replaces everyone else's claims there. A proven claim can't be displaced
   * until it lapses. Caps per wallet and per posting IP keep the queue (and the dialling it
   * causes) small.
   */
  addSeedClaim(s: SignedSeedClaim, ip: string | null = null): { accepted: string[]; rejected: string[]; proof: "proven" | "pending" | "failed" } {
    let address: string;
    try {
      address = verifySeedClaim(s, this.now());
    } catch (err) {
      throw new HttpError(400, `invalid seed claim: ${(err as Error).message}`);
    }
    const c = s.claim;
    if (s.proofToken !== undefined && (typeof s.proofToken !== "string" || !PROOF_TOKEN.test(s.proofToken))) throw new HttpError(400, "invalid seed claim: bad proofToken");
    const live = this.allLiveClaims();
    const fresh = this.now() - PROOF_VALID_SECONDS;
    const holder = live.find((l) => l.endpoint === c.endpoint && l.address !== address && l.proven_at != null && l.proven_at >= fresh);
    if (holder) throw new HttpError(409, `endpoint ${c.endpoint} is proven to belong to another wallet`);
    const existing = this.db.getSeedClaim(address, c.endpoint);
    if (existing && existing.timestamp > c.timestamp) throw new HttpError(409, "a newer claim for this endpoint is already stored");
    if (!existing || existing.timestamp < this.now() - SEED_CLAIM_TTL_SECONDS) {
      const mine = new Set(live.filter((l) => l.address === address).map((l) => l.endpoint));
      if (!mine.has(c.endpoint) && mine.size >= (this.config.maxEndpointsPerAddress ?? 4)) throw new HttpError(429, "this wallet already claims too many endpoints");
      if (ip && live.filter((l) => l.ip === ip).length >= (this.config.maxClaimsPerIp ?? 16)) throw new HttpError(429, "too many seed claims from this address");
    }

    const unique = [...new Set(c.infohashes)];
    const accepted = unique.filter((h) => this.db.isKnownInfohash(h));
    const rejected = unique.filter((h) => !accepted.includes(h));
    if (!accepted.length) return { accepted, rejected, proof: "failed" };
    this.db.upsertSeedClaim(address, c.endpoint, c.timestamp, accepted, s.signature, ip, s.proofToken ?? null);
    const row = this.db.getSeedClaim(address, c.endpoint)!;
    if (row.proven_at != null && row.proven_at >= this.now() - PROOF_REFRESH_SECONDS) return { accepted, rejected, proof: "proven" };
    if (row.proof_error && row.proof_tried_at != null && row.proof_tried_at > this.now() - PROOF_RETRY_SECONDS) {
      return { accepted, rejected, proof: row.proven_at != null && row.proven_at >= fresh ? "proven" : "failed" };
    }
    this.queueProof(address, c.endpoint);
    return { accepted, rejected, proof: row.proven_at != null && row.proven_at >= fresh ? "proven" : "pending" };
  }

  private queueProof(address: string, endpoint: string): void {
    const key = `${address}|${endpoint}`;
    if (this.proofKeys.has(key) || this.proofQueue.length >= MAX_PROOFS_QUEUED) return;
    this.proofKeys.add(key);
    this.proofQueue.push({ address, endpoint });
    this.pumpProofs();
  }

  private pumpProofs(): void {
    while (this.proofsRunning < MAX_PROOFS_IN_FLIGHT && this.proofQueue.length) {
      const job = this.proofQueue.shift()!;
      this.proofsRunning++;
      void this.proveClaim(job.address, job.endpoint)
        .catch((err: Error) => this.log(`proof of ${job.endpoint} failed: ${err.message}`))
        .finally(() => {
          this.proofsRunning--;
          this.proofKeys.delete(`${job.address}|${job.endpoint}`);
          this.pumpProofs();
          if (this.proofsRunning === 0 && this.proofQueue.length === 0) for (const r of this.proofIdle.splice(0)) r();
        });
    }
  }

  /** Resolves when no proof is running or queued (tests, shutdown). */
  proofsSettled(): Promise<void> {
    if (this.proofsRunning === 0 && this.proofQueue.length === 0) return Promise.resolve();
    return new Promise((r) => this.proofIdle.push(r));
  }

  /** Dial the claimed endpoint and check that it signs our nonce with the claiming wallet. */
  async proveClaim(address: string, endpoint: string): Promise<boolean> {
    const claim = this.db.getSeedClaim(address, endpoint);
    if (!claim) return false;
    const triedAt = this.now();
    const failed = (error: string) => {
      this.db.setClaimProof(address, endpoint, { provenAt: claim.proven_at ?? null, provenIp: claim.proven_ip ?? null, error, triedAt });
      return false;
    };
    const prove = this.config.prove;
    if (!prove) return failed("this indexer doesn't check endpoints");
    let target: string;
    try {
      const { host, port } = parseEndpoint(endpoint);
      // Resolve first, so a host name can't point the indexer at a private network.
      const ip = isIP(host) ? host : (await lookup(host)).address;
      if (!this.config.allowPrivateEndpoints && isPrivateAddress(ip)) return failed("a private or local address can't be reached from the internet");
      target = ip.includes(":") ? `[${ip}]:${port}` : `${ip}:${port}`;
    } catch (err) {
      return failed(`can't resolve the endpoint: ${(err as Error).message}`);
    }
    const infohash = claim.infohashes[Math.floor(Math.random() * claim.infohashes.length)]!;
    // The seeder's own secret for this indexer, when it sent one: without it a current seeder doesn't answer.
    const r = await prove({ endpoint: target, infohash, ...(claim.proof_token ? { token: claim.proof_token } : {}), timeoutMs: this.config.proveTimeoutMs ?? 15_000 });
    if (!r.ok) return failed(r.error);
    // Never store whose it is: the error text stays in this database, but a wallet has no place in it.
    if (getAddress(r.address) !== getAddress(address)) return failed("the endpoint belongs to another wallet");
    this.db.setClaimProof(address, endpoint, { provenAt: this.now(), provenIp: r.ip, error: null, triedAt });
    this.db.dropOtherClaims(endpoint, address);
    return true;
  }

  // ---- challenges -------------------------------------------------------------------

  async challengeRound(): Promise<void> {
    const fn = this.config.challenge;
    if (!fn) return;
    const live = this.liveClaims(); // proven endpoints only
    this.db.pruneSeedClaims(this.now() - 24 * 3600);
    const seedersPer = new Map<string, number>();
    for (const c of live) for (const h of c.infohashes) seedersPer.set(h, (seedersPer.get(h) ?? 0) + 1);

    await Promise.all(
      live.map(async (claim) => {
        // What can be checked: torrents this indexer holds, and hybrid torrents it doesn't hold,
        // whose pieces are checked against the pieces root in the signed manifest instead.
        // (A torrent is picked at random first and then tested, a few times at most, so a claim
        // with hundreds of torrents costs a handful of lookups, not hundreds.)
        const stored = new Set(this.db.storedTorrents(claim.infohashes));
        const pool = [...claim.infohashes];
        let infohash: string | undefined;
        for (let tries = 0; tries < 24 && pool.length && !infohash; tries++) {
          const [pick] = pool.splice(randomInt(pool.length), 1);
          if (pick && (stored.has(pick) || this.db.rootRef(pick))) infohash = pick;
        }
        // Nothing found by chance: a stored torrent, if there is any, can always be checked.
        infohash ??= [...stored][stored.size ? randomInt(stored.size) : 0];
        if (!infohash) return;
        // A stored torrent this code can't read any more is one this round can't use, not a reason to stop the round.
        const info = stored.has(infohash) ? await this.torrentInfo(infohash).catch(() => undefined) : undefined;
        if (stored.has(infohash) && !info) return;
        const ref = info ? undefined : this.db.rootRef(infohash);
        const pieces = info ? info.pieces.length : ref?.pieces_root ? Math.ceil(ref.size / ref.piece_length) : 0;
        if (!pieces) return;
        const pieceIndex = randomInt(pieces);
        const started = Date.now();
        let result: ChallengeResult;
        try {
          result = await fn({
            endpoint: claim.endpoint,
            ...(info ? { info } : { root: { infohash, piecesRoot: ref!.pieces_root!, size: ref!.size, pieceLength: ref!.piece_length } }),
            pieceIndex,
            timeoutMs: this.config.challengeTimeoutMs ?? 20_000,
          });
        } catch (err) {
          result = { ok: false, endpoint: claim.endpoint, infohash, pieceIndex, ms: Date.now() - started, error: (err as Error).message };
        }
        // A seeder that can't supply a proof (another client, an older version) wasn't checked at all: that is not a failed check.
        if (!result.ok && !info && result.error === NO_PROOF) return;
        if (!result.ok) this.log(`challenge failed: ${claim.address} at ${claim.endpoint}, piece ${pieceIndex} of ${infohash}: ${result.error ?? "no data"}`);
        // Trust only our own view of what was asked, not fields echoed by the challenger.
        const at = this.now();
        const row = { ...result, endpoint: claim.endpoint, infohash, pieceIndex, address: claim.address, at };
        const net = netPrefix(claim.proven_ip ?? "") ?? `endpoint:${claim.endpoint}`;
        // The optional tally (config.points) is capped per wallet and per network: a hundred
        // wallets behind one home connection (or one /64) get what one does.
        let awarded = 0;
        if (row.ok && this.config.points) {
          const used = Math.max(this.db.awardedSince(claim.address, at - 3600), this.db.awardedToNetSince(net, at - 3600));
          awarded = Math.max(0, Math.min(challengePoints(seedersPer.get(infohash) ?? 1), POINTS_CAP_PER_HOUR - used));
        }
        this.db.insertChallenge(row, awarded, net);
      }),
    );
  }

  // ---- public seeders ---------------------------------------------------------------

  /**
   * Check other BitTorrent clients: anyone who holds a catalog file and announced it on the DHT,
   * with or without this project's app, in the catalog torrent's own swarm or in the swarm of a
   * torrent made elsewhere that holds the same file (an alias). A peer counts as a public seeder
   * when it says it has the whole file and serves a random piece that matches the catalog
   * torrent. Only files whose .torrent this indexer holds are checked. Hosts that are proven Halo
   * seeders are left out, so no one is counted twice. Nothing about these peers is published but
   * counts per network. Alias checks also decide the alias: three matching pieces make a
   * same-size alias usable, one piece that provably differs rejects it for good.
   */
  async publicRound(): Promise<void> {
    const fn = this.config.challenge;
    const finder = this.config.findPeers;
    if (!fn || !finder) return;
    const now = this.now();
    this.db.prunePublicChecks(now - 2 * SEEDER_WINDOW_SECONDS);
    const haloHosts = new Set<string>();
    for (const c of this.liveClaims()) {
      // The address it was reached at too: an endpoint may be a host name, and the DHT only gives addresses.
      if (c.proven_ip) haloHosts.add(c.proven_ip.replace(/^::ffff:/i, "").toLowerCase());
      try {
        haloHosts.add(parseEndpoint(c.endpoint).host.toLowerCase());
      } catch {
        /* not an endpoint */
      }
    }
    if (this.db.pruneFetchedInfos()) this.fetchedCache.clear();
    const standing = [...this.db.standingInfohashes()];
    const ours = this.checkable(standing);
    const have = new Set(ours);
    // Catalog files whose .torrent nobody uploaded: their info dictionary is fetched from a peer first.
    const fetcher = this.config.fetchMetadata === undefined ? fetchMetadata : this.config.fetchMetadata;
    const missing = fetcher ? standing.filter((h) => !have.has(h)) : [];
    const external = [...new Set(this.db.aliases(["root", "pending", "sampled"]).map((a) => a.infohash))];
    const all = [
      ...ours.map((h) => ({ kind: "ours" as const, infohash: h })),
      ...missing.map((h) => ({ kind: "fetch" as const, infohash: h })),
      ...external.map((h) => ({ kind: "alias" as const, infohash: h })),
    ];
    const keep = new Set(all.map((t) => t.infohash));
    for (const h of this.publicScannedAt.keys()) if (!keep.has(h)) this.publicScannedAt.delete(h);
    const turn = all
      .sort((a, b) => (this.publicScannedAt.get(a.infohash) ?? 0) - (this.publicScannedAt.get(b.infohash) ?? 0))
      .slice(0, this.config.publicTorrentsPerRound ?? PUBLIC_TORRENTS_PER_ROUND);
    const perTorrent = this.config.publicPeersPerTorrent ?? PUBLIC_PEERS_PER_TORRENT;
    const timeoutMs = Math.min(this.config.challengeTimeoutMs ?? PUBLIC_CHALLENGE_TIMEOUT_MS, PUBLIC_CHALLENGE_TIMEOUT_MS);

    const lookup = (infohash: string) => finder.find(infohash, { max: 200, timeoutMs: DEFAULT_LOOKUP_TIMEOUT_MS }).catch(() => [] as string[]);
    /**
     * Peers of a swarm worth checking: one at random per network, at most perTorrent networks, in
     * random order. Halo seeders are left out (they are counted already) unless withHalo.
     */
    const sample = async (infohash: string, found?: string[], withHalo = false): Promise<Array<{ net: string; endpoint: string }>> => {
      found ??= await lookup(infohash);
      const byNet = new Map<string, string[]>();
      for (const endpoint of found) {
        let host: string;
        try {
          host = parseEndpoint(endpoint).host;
        } catch {
          continue;
        }
        host = host.replace(/^::ffff:/i, "");
        if (!isIP(host) || (!withHalo && haloHosts.has(host.toLowerCase()))) continue;
        if (!this.config.allowPrivateEndpoints && isPrivateAddress(host)) continue;
        const net = netPrefix(host);
        if (!net) continue;
        const list = byNet.get(net) ?? [];
        list.push(endpoint);
        byNet.set(net, list);
      }
      const nets = [...byNet.keys()];
      for (let i = nets.length - 1; i > 0; i--) {
        const j = randomInt(i + 1);
        [nets[i], nets[j]] = [nets[j]!, nets[i]!];
      }
      return nets.slice(0, perTorrent).map((net) => {
        const list = byNet.get(net)!;
        return { net, endpoint: list[randomInt(list.length)]! };
      });
    };

    const checkOurs = async (infohash: string, found?: string[]) => {
      const info = await this.checkInfo(infohash);
      if (!info?.pieces.length) return;
      const peers = await sample(infohash, found);
      await Promise.all(
        peers.map(async ({ net, endpoint }) => {
          let ok = false;
          try {
            ok = (await fn({ endpoint, info, pieceIndex: randomInt(info.pieces.length), timeoutMs, complete: true })).ok;
          } catch {
            ok = false;
          }
          this.db.insertPublicCheck(infohash, net, ok, this.now());
        }),
      );
    };

    const checkAlias = async (infohash: string) => {
      const ext = await this.aliasTorrentInfo(infohash);
      if (!ext) return;
      // Each file of the other torrent this indexer can check: against the catalog file's own torrent.
      const targets: Array<{ alias: AliasRow; file: ExternalFile; ours: TorrentInfo }> = [];
      for (const alias of this.db.aliases(["root", "pending", "sampled"]).filter((a) => a.infohash === infohash)) {
        const file = ext.files[alias.file_index];
        const ourInfohashes = this.db.standingTorrentFiles().filter((r) => r.sha256 === alias.sha256).map((r) => r.infohash);
        const held = this.checkable(ourInfohashes)[0];
        const ours = held ? await this.checkInfo(held) : undefined;
        if (file && ours && ours.length === file.length) targets.push({ alias, file, ours });
      }
      if (!targets.length) return;
      const check = this.config.checkAlias ?? checkAliasPiece;
      const peers = await sample(infohash);
      await Promise.all(
        peers.map(async ({ net, endpoint }) => {
          for (const { alias, file, ours } of targets) {
            const key = aliasKey(alias.infohash, alias.file_index);
            const r = await check({ endpoint, ext, file, ours, ourPiece: randomInt(ours.pieces.length), timeoutMs, complete: true }).catch((err: Error) => ({ outcome: "fail" as const, error: err.message }));
            const current = this.db.getAlias(alias.infohash, alias.file_index, alias.sha256);
            if (!current || current.state === "rejected") continue;
            if (r.outcome === "mismatch") {
              this.db.setAliasState(alias.infohash, alias.file_index, alias.sha256, "rejected");
              this.log(`alias rejected: file ${alias.file_index} of ${alias.infohash} is not ${alias.sha256} (${r.error ?? "a piece differs"})`);
              continue;
            }
            this.db.insertPublicCheck(key, net, r.outcome === "match", this.now());
            if (r.outcome === "match") {
              const passes = this.db.addAliasPass(alias.infohash, alias.file_index, alias.sha256);
              if (current.state === "pending" && passes >= ALIAS_PASSES_TO_USE) this.db.setAliasState(alias.infohash, alias.file_index, alias.sha256, "sampled");
            }
          }
        }),
      );
    };

    /** Fetch the info dictionary of a catalog file nobody uploaded a .torrent for, from any peer (Halo's too), then check its swarm. */
    const fetchThenCheck = async (infohash: string) => {
      const found = await lookup(infohash);
      for (const { endpoint } of (await sample(infohash, found, true)).slice(0, FETCH_METADATA_TRIES)) {
        const r = await fetcher!({ endpoint, infohash, timeoutMs }).catch((err: Error) => ({ ok: false as const, error: err.message }));
        if (!r.ok) continue;
        try {
          await this.addFetchedInfo(infohash, r.info);
        } catch (err) {
          this.log(`metadata of ${infohash} from a peer: ${(err as Error).message}`);
          continue;
        }
        return checkOurs(infohash, found);
      }
    };

    const queue = [...turn];
    await Promise.all(
      Array.from({ length: Math.min(PUBLIC_LOOKUPS_AT_ONCE, queue.length) }, async () => {
        for (let t = queue.shift(); t; t = queue.shift()) {
          this.publicScannedAt.set(t.infohash, now);
          await (t.kind === "ours" ? checkOurs(t.infohash) : t.kind === "fetch" ? fetchThenCheck(t.infohash) : checkAlias(t.infohash)).catch((err) => this.log(`public peers of ${t!.infohash}: ${(err as Error).message}`));
        }
      }),
    );
  }

  // ---- aliases ------------------------------------------------------------------------

  /** A stored alias torrent, read (cached). */
  async aliasTorrentInfo(infohash: string): Promise<ExternalTorrent | undefined> {
    const cached = this.aliasCache.get(infohash);
    if (cached) return cached;
    const bytes = this.db.getAliasTorrent(infohash);
    if (!bytes) return undefined;
    const ext = await readExternalTorrent(bytes).catch(() => undefined);
    if (ext) this.aliasCache.set(infohash, ext);
    return ext;
  }

  /** The .torrent of an alias that downloads may use (root or sampled), for GET /torrents/:infohash. */
  usableAliasTorrent(infohash: string): Buffer | undefined {
    if (!this.db.aliases(ACTIVE_ALIAS_STATES).some((a) => a.infohash === infohash)) return undefined;
    return this.db.getAliasTorrent(infohash);
  }

  /**
   * Take a torrent made elsewhere and tie each of its files to the catalog file it holds. Anyone
   * may post one: nothing is believed on their word. A file whose v2 pieces root is a catalog
   * file's is that file ("root"). A file of the same size as a catalog file is only a candidate
   * ("pending") until its pieces are checked against the catalog torrent in the public rounds;
   * that needs the catalog torrent's .torrent here. Returns what became of each match.
   */
  async addAlias(bytes: Buffer, ip: string | null = null): Promise<{ infohash: string; aliases: Array<{ fileIndex: number; sha256: string; state: AliasState }> }> {
    let ext: ExternalTorrent;
    try {
      ext = await readExternalTorrent(bytes);
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
    const files = this.db.standingTorrentFiles();
    if (files.some((f) => f.infohash === ext.infohash)) throw new HttpError(400, "that is a catalog torrent already");
    const bySize = new Map<number, Array<{ infohash: string; sha256: string }>>();
    for (const f of files) {
      const list = bySize.get(f.size) ?? [];
      list.push(f);
      bySize.set(f.size, list);
    }
    const now = this.now();
    const found: Array<{ fileIndex: number; sha256: string; state: AliasState }> = [];
    for (const file of ext.files) {
      if (file.pad || file.length === 0) continue;
      const candidates = bySize.get(file.length) ?? [];
      for (const sha256 of new Set(candidates.map((c) => c.sha256))) {
        const existing = this.db.getAlias(ext.infohash, file.index, sha256);
        if (existing) {
          found.push({ fileIndex: file.index, sha256, state: existing.state });
          continue;
        }
        const ourHashes = candidates.filter((c) => c.sha256 === sha256).map((c) => c.infohash);
        const root = file.piecesRoot && ourHashes.some((h) => this.db.rootRef(h)?.pieces_root === file.piecesRoot);
        if (root) {
          found.push({ fileIndex: file.index, sha256, state: "root" });
          continue;
        }
        // Different roots: provably different bytes.
        if (file.piecesRoot && ourHashes.some((h) => !!this.db.rootRef(h)?.pieces_root)) continue;
        if (!this.db.storedTorrents(ourHashes).length) continue; // nothing to check its pieces against
        if (this.db.aliasesForSha(sha256).filter((a) => a.state === "pending").length >= MAX_PENDING_ALIASES_PER_FILE) continue;
        found.push({ fileIndex: file.index, sha256, state: "pending" });
      }
    }
    const fresh = found.filter((f) => !this.db.getAlias(ext.infohash, f.fileIndex, f.sha256));
    if (!found.length) throw new HttpError(400, "no file in this torrent can be tied to a catalog file (same size, and a .torrent or pieces root to check it against)");
    if (fresh.length && !this.db.getAliasTorrent(ext.infohash)) {
      if (ip) {
        const day = Math.floor(now / 86400);
        const used = this.torrentUploads.get(ip);
        const sofar = used && used.day === day ? used.bytes : 0;
        if (sofar + bytes.length > (this.config.maxTorrentBytesPerIp ?? MAX_TORRENT_BYTES_PER_IP)) throw new HttpError(429, "too many torrents uploaded from this address today");
        if (this.torrentUploads.size > 50_000) this.torrentUploads.clear();
        this.torrentUploads.set(ip, { day, bytes: sofar + bytes.length });
      }
      const usage = this.db.aliasTorrentUsage();
      if (usage.bytes + bytes.length > MAX_ALIAS_TORRENT_BYTES || usage.count + 1 > MAX_ALIAS_TORRENTS) throw new HttpError(507, "this indexer's alias store is full");
      this.db.putAliasTorrent(ext.infohash, bytes, now);
    }
    for (const f of fresh) this.db.insertAlias(ext.infohash, f.fileIndex, f.sha256, f.state, now);
    return { infohash: ext.infohash, aliases: found };
  }
}

/**
 * Most public RPCs keep only recent history. When reading logs fails for a range well behind the
 * head, say what that means instead of passing on a bare RPC error.
 */
/** An RPC saying "slow down" (HTTP 429, or the same in words), as opposed to one that can't answer at all. */
export function isRateLimited(err: unknown): boolean {
  return /\b429\b|rate.?limit|too many requests|request limit|exceeded.*(quota|capacity)/i.test(describeError(err));
}

export function historyError(err: unknown, from: number, head: number): Error {
  const msg = describeError(err);
  const behind = head - from;
  const rateLimited = isRateLimited(err);
  const saysHistory = /archive|prun|histor|too old|not available|unavailable|missing trie|state .*not|beyond|out of range|block range/i.test(msg);
  if (rateLimited || behind < 10_000 || (!saysHistory && behind < 1_000_000)) return err instanceof Error ? err : new Error(msg);
  return new Error(`this RPC doesn't serve logs that old (from block ${from}, ${behind.toLocaleString("en-US")} blocks behind); use an archive-capable RPC or start from a snapshot (--snapshot <file|url>). The RPC said: ${msg.slice(0, 200)}`);
}

/** ethers errors often hide the RPC's own message (e.g. "request limit reached") in info/error. */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const e = err as Error & { shortMessage?: string; info?: { error?: { message?: string } }; error?: { message?: string } };
  const inner = e.info?.error?.message ?? e.error?.message;
  const head = e.shortMessage ?? e.message;
  return inner && !head.includes(inner) ? `${head} (${inner})` : head;
}

/** Start an indexer: chain sync loop, challenge loop, and the HTTP API from src/api.ts. */
export async function startIndexer(config: IndexerConfig): Promise<RunningIndexer> {
  const ix = new Indexer(config);
  try {
    await ix.connect();
  } catch (err) {
    ix.close();
    throw err;
  }

  if (config.snapshot) {
    try {
      if (ix.db.getMeta("cursor") !== undefined) ix.log("the database is already synced; the snapshot is not used");
      else {
        const snap = parseSnapshot(await loadSnapshot(config.snapshot.source, config.fetchImpl ?? fetch));
        const r = await ix.importSnapshot(snap, { peers: config.snapshot.peers, skipReceipts: config.snapshot.skipReceipts });
        ix.log(
          `started from snapshot ${snap.sha256} (${r.events} events up to block ${snap.header.toBlock}${snap.signer ? `, signed by ${snap.signer}` : ", unsigned"}): ` +
            `${r.receipts ? `${r.receipts.confirmed} events confirmed against their transactions, ${r.receipts.unchecked} couldn't be checked` : "transactions not checked"}; ` +
            (r.peersAgreed ? `${r.peersAgreed} other indexer${r.peersAgreed === 1 ? "" : "s"} report the same fingerprint` : "completeness NOT checked against another indexer (use --snapshot-peer <url>)"),
        );
      }
    } catch (err) {
      ix.close();
      throw new Error(`snapshot: ${describeError(err)}`);
    }
  }

  let stopped = false;
  const timers = new Set<NodeJS.Timeout>();

  // Serialize each loop so a slow pass never overlaps the next one.
  const serial = (fn: () => Promise<void>, label: string) => {
    let running: Promise<void> = Promise.resolve();
    // Report every new failure, repeat an unchanged one at most once a minute, and say when it recovers.
    let lastError: { msg: string; at: number } | null = null;
    return () => {
      running = running.then(async () => {
        if (stopped) return;
        try {
          await fn();
          if (lastError) ix.log(`${label} recovered`);
          lastError = null;
        } catch (err) {
          const msg = describeError(err);
          if (!lastError || lastError.msg !== msg || Date.now() - lastError.at > 60_000) {
            ix.log(`${label} failed: ${msg}`);
            lastError = { msg, at: Date.now() };
          }
        }
      });
      return running;
    };
  };
  const syncOnce = serial(async () => {
    await ix.sync();
    await ix.enrich();
    await ix.rewitness();
  }, "sync");
  const challengeOnce = serial(() => ix.challengeRound(), "challenge round");
  // Its own loop: DHT lookups and unreachable peers are slow, and must never hold back the challenges above.
  const publicOnce = serial(() => ix.publicRound(), "public seeders round");

  const loop = (fn: () => Promise<void>, ms: number) => {
    const tick = () => {
      if (stopped) return;
      void fn().finally(() => {
        if (stopped) return;
        const t = setTimeout(() => {
          timers.delete(t);
          tick();
        }, ms);
        timers.add(t);
      });
    };
    tick();
  };

  const server = await startHttp(ix, config.host, config.port, { rateLimits: config.rateLimits, proxySecret: config.proxySecret, trustProxyHeaders: config.trustProxyHeaders });
  loop(syncOnce, config.pollMs);
  if (config.challenge && config.challengeIntervalMs > 0) {
    const t = setTimeout(() => {
      timers.delete(t);
      loop(challengeOnce, config.challengeIntervalMs);
    }, config.challengeIntervalMs);
    timers.add(t);
    if (config.findPeers) {
      const p = setTimeout(() => {
        timers.delete(p);
        loop(publicOnce, config.challengeIntervalMs);
      }, Math.min(config.challengeIntervalMs, 60_000));
      timers.add(p);
    }
  }

  return {
    url: server.url,
    syncOnce,
    challengeOnce,
    publicOnce,
    proofsSettled: () => ix.proofsSettled(),
    async stop() {
      if (stopped) return;
      // Wait for in-flight passes (they are queued behind these no-ops), then stop.
      const pending = Promise.all([syncOnce(), challengeOnce(), publicOnce()]);
      stopped = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      await pending;
      await ix.proofsSettled();
      await config.findPeers?.close?.().catch(() => undefined);
      await server.close();
      ix.close();
    },
  };
}
