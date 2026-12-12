import { FetchRequest, getAddress, JsonRpcProvider, Network } from "ethers";
import type { ChallengeFn, ChallengeResult } from "../api.js";
import { verifyManifest, type SignedManifest } from "../manifest.js";
import { SEED_CLAIM_TTL_SECONDS, verifySeedClaim, type SignedSeedClaim } from "../protocol.js";
import { latestBlock, readRegistryEvents } from "../registry.js";
import { readTorrent, type TorrentInfo } from "../torrent.js";
import { IndexerDb, type SeedClaimRow } from "./db.js";
export { HttpError } from "./errors.js";
import { HttpError } from "./errors.js";
import { startHttp } from "./http.js";
import { checkUpstream, type FetchImpl } from "./witness.js";

export interface IndexerConfig {
  rpcUrl: string;
  registry: string;
  fromBlock: number;
  dbPath: string; // ":memory:" ok
  port: number; // 0 = random
  host: string;
  pollMs: number;
  /** Piece challenge function; null/undefined disables challenges. */
  challenge?: ChallengeFn | null;
  challengeIntervalMs: number;
  challengeTimeoutMs?: number;
  /** Ask Hugging Face whether the declared upstream really contains the weights. */
  hfWitness?: boolean;
  fetchImpl?: FetchImpl;
  /** Clock in unix seconds (tests). */
  now?: () => number;
  log?: (msg: string) => void;
}

export interface RunningIndexer {
  url: string;
  stop(): Promise<void>;
  /** Run one sync pass now (also runs on the poll timer). */
  syncOnce(): Promise<void>;
  /** Run one challenge round now (also runs on the challenge timer). */
  challengeOnce(): Promise<void>;
}

export const POINTS_BASE = 10;
export const POINTS_CAP_PER_HOUR = 100;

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
  }

  close(): void {
    this.provider?.destroy();
    this.db.close();
  }

  syncedBlock(): number {
    const c = this.db.getMeta("cursor");
    return c === undefined ? this.config.fromBlock - 1 : Number(c);
  }

  // ---- chain sync -------------------------------------------------------------------

  async sync(): Promise<void> {
    if (!this.provider) throw new Error("not connected");
    const head = await latestBlock(this.provider);
    const from = Math.max(this.config.fromBlock, this.syncedBlock() + 1);
    if (from > head) return;
    const events = await readRegistryEvents(this.provider, this.registry, from, head);
    for (const ev of events) {
      if (ev.kind === "published") await this.onPublished(ev);
      else this.db.insertAttestation(ev.filesId, ev.manifestHash, getAddress(ev.attester), ev.blockNumber);
    }
    // Cursor only advances after every event in the range is stored. Reorgs are not
    // handled (PoC); a production indexer would trail the head by some confirmations.
    this.db.setMeta("cursor", String(head));
  }

  private async onPublished(ev: { filesId: string; manifestHash: string; manifestJson: string; blockNumber: number; logIndex: number; txHash: string }) {
    let m: SignedManifest;
    let publisher: string;
    try {
      m = JSON.parse(ev.manifestJson) as SignedManifest;
      publisher = verifyManifest(m);
      if (m.body.filesId.toLowerCase() !== ev.filesId.toLowerCase()) throw new Error("event filesId != manifest filesId");
      if (m.manifestHash.toLowerCase() !== ev.manifestHash.toLowerCase()) throw new Error("event manifestHash != manifest manifestHash");
    } catch (err) {
      this.log(`ignoring invalid manifest in tx ${ev.txHash}: ${(err as Error).message}`);
      return;
    }
    if (this.db.hasManifest(m.manifestHash)) return;
    let upstreamVerified: boolean | null = null;
    if (this.config.hfWitness && m.body.upstream) {
      upstreamVerified = await checkUpstream(m.body, this.config.fetchImpl ?? fetch);
    }
    this.db.insertManifest(m, ev.blockNumber, ev.logIndex, upstreamVerified);
    // The signer of a manifest vouches for it: count them as an attester.
    this.db.insertAttestation(m.body.filesId, m.manifestHash, publisher, ev.blockNumber);
  }

  // ---- torrents ----------------------------------------------------------------------

  /** Accept a .torrent only if a stored manifest references it with matching name/length/pieceLength. */
  async addTorrent(bytes: Buffer): Promise<string> {
    let info: TorrentInfo;
    try {
      info = await readTorrent(bytes);
    } catch (err) {
      throw new HttpError(400, `not a valid .torrent: ${(err as Error).message}`);
    }
    const refs = this.db.torrentRefsByInfohash(info.infohash);
    const match = refs.find((r) => info.name === `sha256-${r.sha256}` && info.length === r.size && info.pieceLength === r.piece_length);
    if (!match) throw new HttpError(400, refs.length ? "torrent does not match the manifest file" : "no known manifest references this infohash");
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

  // ---- seed claims ------------------------------------------------------------------

  liveClaims(): SeedClaimRow[] {
    return this.db.liveSeedClaims(this.now() - SEED_CLAIM_TTL_SECONDS);
  }

  addSeedClaim(s: SignedSeedClaim): { accepted: string[]; rejected: string[] } {
    let address: string;
    try {
      address = verifySeedClaim(s, this.now());
    } catch (err) {
      throw new HttpError(400, `invalid seed claim: ${(err as Error).message}`);
    }
    const c = s.claim;
    // PoC stand-in for binding endpoints to wallets: the first live claim on an endpoint
    // wins, and a different address cannot claim it until that claim expires. A real
    // deployment would prove control of the endpoint (e.g. a signed handshake over the
    // BitTorrent connection itself), since anyone can claim an endpoint they don't run.
    const holder = this.liveClaims().find((l) => l.endpoint === c.endpoint && l.address !== address);
    if (holder) throw new HttpError(409, `endpoint ${c.endpoint} is already claimed by ${holder.address}`);
    const existing = this.db.getSeedClaim(address, c.endpoint);
    if (existing && existing.timestamp > c.timestamp) throw new HttpError(409, "a newer claim for this endpoint is already stored");

    const unique = [...new Set(c.infohashes)];
    const accepted = unique.filter((h) => this.db.isKnownInfohash(h));
    const rejected = unique.filter((h) => !accepted.includes(h));
    if (accepted.length) this.db.upsertSeedClaim(address, c.endpoint, c.timestamp, accepted, s.signature);
    return { accepted, rejected };
  }

  // ---- challenges & points -----------------------------------------------------------

  async challengeRound(): Promise<void> {
    const fn = this.config.challenge;
    if (!fn) return;
    const live = this.liveClaims();
    this.db.pruneSeedClaims(this.now() - 24 * 3600);
    const seedersPer = new Map<string, number>();
    for (const c of live) for (const h of c.infohashes) seedersPer.set(h, (seedersPer.get(h) ?? 0) + 1);

    await Promise.all(
      live.map(async (claim) => {
        const candidates = this.db.storedTorrents(claim.infohashes);
        if (!candidates.length) return;
        const infohash = candidates[randomInt(candidates.length)]!;
        const info = await this.torrentInfo(infohash);
        if (!info || !info.pieces.length) return;
        const pieceIndex = randomInt(info.pieces.length);
        const started = Date.now();
        let result: ChallengeResult;
        try {
          result = await fn({ endpoint: claim.endpoint, info, pieceIndex, timeoutMs: this.config.challengeTimeoutMs ?? 20_000 });
        } catch (err) {
          result = { ok: false, endpoint: claim.endpoint, infohash, pieceIndex, ms: Date.now() - started, error: (err as Error).message };
        }
        if (!result.ok) this.log(`challenge failed: ${claim.address} at ${claim.endpoint}, piece ${pieceIndex} of ${infohash}: ${result.error ?? "no data"}`);
        // Trust only our own view of what was asked, not fields echoed by the challenger.
        const at = this.now();
        const row = { ...result, endpoint: claim.endpoint, infohash, pieceIndex, address: claim.address, at };
        let awarded = 0;
        if (row.ok) {
          const used = this.db.awardedSince(claim.address, at - 3600);
          awarded = Math.max(0, Math.min(challengePoints(seedersPer.get(infohash) ?? 1), POINTS_CAP_PER_HOUR - used));
        }
        this.db.insertChallenge(row, awarded);
      }),
    );
  }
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
  const syncOnce = serial(() => ix.sync(), "sync");
  const challengeOnce = serial(() => ix.challengeRound(), "challenge round");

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

  const server = await startHttp(ix, config.host, config.port);
  loop(syncOnce, config.pollMs);
  if (config.challenge && config.challengeIntervalMs > 0) {
    const t = setTimeout(() => {
      timers.delete(t);
      loop(challengeOnce, config.challengeIntervalMs);
    }, config.challengeIntervalMs);
    timers.add(t);
  }

  return {
    url: server.url,
    syncOnce,
    challengeOnce,
    async stop() {
      if (stopped) return;
      // Wait for in-flight passes (they are queued behind these no-ops), then stop.
      const pending = Promise.all([syncOnce(), challengeOnce()]);
      stopped = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
      await pending;
      await server.close();
      ix.close();
    },
  };
}
