import { DatabaseSync } from "node:sqlite";
import type { ChallengeResult, PublicChallenge } from "../api.js";
import { canonicalHash } from "../hash.js";
import type { SignedManifest, SignedRevocation } from "../manifest.js";

/**
 * Indexer storage. Everything here is derived: manifests/attestations from chain events,
 * torrents/seed claims from signed off-chain messages, challenges from the indexer's own
 * probes. Deleting the DB and re-syncing rebuilds all of it except challenge history.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS manifests (
  manifest_hash TEXT PRIMARY KEY,
  files_id TEXT NOT NULL,
  publisher TEXT NOT NULL,
  name TEXT NOT NULL,
  license TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  json TEXT NOT NULL,
  upstream_verified INTEGER            -- NULL = not declared / not checked, 0 = mismatch, 1 = match
);
CREATE INDEX IF NOT EXISTS manifests_files ON manifests(files_id);

-- Raw attestations. Resolved against manifests at read time, so an attestation seen
-- before its manifest still counts once the manifest arrives.
CREATE TABLE IF NOT EXISTS attestations (
  files_id TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  attester TEXT NOT NULL,
  block_number INTEGER NOT NULL,
  PRIMARY KEY (files_id, manifest_hash, attester)
);

-- Torrent references declared in verified manifests (one row per manifest file with a torrent).
CREATE TABLE IF NOT EXISTS torrent_refs (
  infohash TEXT NOT NULL,
  files_id TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  piece_length INTEGER NOT NULL,
  PRIMARY KEY (infohash, manifest_hash)
);
CREATE INDEX IF NOT EXISTS torrent_refs_files ON torrent_refs(files_id);

CREATE TABLE IF NOT EXISTS torrents (
  infohash TEXT PRIMARY KEY,
  bytes BLOB NOT NULL,
  added_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS seed_claims (
  address TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  timestamp INTEGER NOT NULL,          -- claim timestamp (signed); live while now - timestamp <= TTL
  infohashes TEXT NOT NULL,            -- JSON array, only infohashes known from manifests
  signature TEXT NOT NULL,
  PRIMARY KEY (address, endpoint)
);

CREATE TABLE IF NOT EXISTS challenges (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  address TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  infohash TEXT NOT NULL,
  piece_index INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  ms INTEGER NOT NULL,
  error TEXT,
  at INTEGER NOT NULL,
  awarded INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS challenges_addr_at ON challenges(address, at);

-- Piece checks of other BitTorrent clients found over the DHT (public seeders). Only the
-- network (/24 or /64) is kept, never the address or port, and none of it is published:
-- the API only gives counts.
CREATE TABLE IF NOT EXISTS public_checks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  infohash TEXT NOT NULL,
  net TEXT NOT NULL,
  ok INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS public_checks_at ON public_checks(at);

-- Torrents made elsewhere that hold a catalog file (aliases). One row per (torrent, file,
-- catalog file). state: "root" (its v2 pieces root is the catalog file's), "pending" (same
-- size, not checked enough yet), "sampled" (pieces checked against the catalog torrent),
-- "rejected" (a piece provably differs; kept so it isn't taken again).
CREATE TABLE IF NOT EXISTS aliases (
  infohash TEXT NOT NULL,
  file_index INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  state TEXT NOT NULL,
  passes INTEGER NOT NULL DEFAULT 0,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (infohash, file_index, sha256)
);
CREATE INDEX IF NOT EXISTS aliases_sha ON aliases(sha256);
CREATE TABLE IF NOT EXISTS alias_torrents (
  infohash TEXT PRIMARY KEY,
  bytes BLOB NOT NULL,
  added_at INTEGER NOT NULL
);
-- Info dictionaries fetched from peers (BEP 9) for catalog files whose .torrent nobody uploaded,
-- kept only to check peers' pieces against. A hybrid torrent's v2 piece layers aren't in the info
-- dictionary, so these aren't served as .torrent files.
CREATE TABLE IF NOT EXISTS fetched_infos (
  infohash TEXT PRIMARY KEY,
  info BLOB NOT NULL,
  added_at INTEGER NOT NULL
);

-- Signed revocations (kind "revoke"). Applied at read time, and only to manifests whose
-- publisher is the revocation's signer.
CREATE TABLE IF NOT EXISTS revocations (
  manifest_hash TEXT PRIMARY KEY,
  files_id TEXT NOT NULL,
  publisher TEXT NOT NULL,
  revokes TEXT NOT NULL,               -- JSON array of manifestHashes
  reason TEXT NOT NULL,
  block_number INTEGER NOT NULL,
  log_index INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS revocations_files ON revocations(files_id);

-- Every file of every stored manifest, for "which models contain this file?".
-- Block timestamps (unix seconds, from the block header), fetched once per block.
CREATE TABLE IF NOT EXISTS block_times (
  block_number INTEGER PRIMARY KEY,
  time INTEGER NOT NULL
);

-- Registry events this indexer could not handle (an unexpected failure while storing one). They
-- are skipped so one bad event can never hold back the sync, and kept here to be looked at.
CREATE TABLE IF NOT EXISTS skipped_events (
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  kind TEXT NOT NULL,
  error TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (tx_hash, log_index)
);

CREATE TABLE IF NOT EXISTS manifest_files (
  sha256 TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  files_id TEXT NOT NULL,
  path TEXT NOT NULL,
  PRIMARY KEY (sha256, manifest_hash, path)
);
`;

/** Columns added after the first release; added in place to an existing database. */
const ADDED_COLUMNS: Array<[table: string, column: string, decl: string]> = [
  ["seed_claims", "ip", "TEXT"], // the IP the claim was posted from (per-IP caps)
  ["seed_claims", "proven_at", "INTEGER"], // when the endpoint last proved it belongs to `address`
  ["seed_claims", "proven_ip", "TEXT"], // the IP we reached it at then
  ["seed_claims", "proof_error", "TEXT"],
  ["seed_claims", "proof_tried_at", "INTEGER"],
  ["challenges", "net", "TEXT"], // network prefix (/24 or /64) of the seeder, for the points cap
  ["manifests", "witness_tried_at", "INTEGER"], // when the upstream witness last ran for a manifest it couldn't decide (NULL verdict)
  // Where each event sits on-chain, for display and linking (the transaction is the on-chain proof).
  // Never part of the fingerprint. NULL on rows stored before these columns existed, until backfilled.
  ["manifests", "tx_hash", "TEXT"],
  ["manifests", "sender", "TEXT"], // the account that sent the transaction (may be a relayer, not the publisher)
  ["manifests", "block_time", "INTEGER"], // unix seconds, from the block header; NULL until fetched
  ["attestations", "tx_hash", "TEXT"],
  ["attestations", "sender", "TEXT"],
  ["attestations", "block_time", "INTEGER"],
  ["revocations", "tx_hash", "TEXT"],
  ["revocations", "sender", "TEXT"],
  ["revocations", "block_time", "INTEGER"],
  // The upstream witness (schema 4). Hints only, never part of the fingerprint.
  ["manifests", "witnessed_at", "INTEGER"], // when the witness last got a verdict (match or mismatch) from the source
  ["manifests", "witness_retry_at", "INTEGER"], // when to run it again (NULL: not scheduled)
  ["manifests", "witness_reason", "TEXT"], // why it is undecided or a mismatch, in plain words
  ["manifests", "source_gone_at", "INTEGER"], // a verified manifest whose source has since disappeared: when that was first seen
  ["manifests", "upstream_license", "TEXT"], // the licence the source's model card states
  ["manifests", "upstream_base", "TEXT"], // the model the source says it was made from, as JSON; "-" when it names none; NULL when not read
  ["manifests", "upstream_gated", "INTEGER"], // 1 = the source is gated, 0 = it isn't, NULL = unknown
  ["manifests", "upstream_file_type", "TEXT"], // an Ollama release's precision from its config layer ("Q4_K_M", "F16"); NULL when not read
  // The secret a seeder issued to this indexer with its claim (schema 4): presented in the halo_proof request.
  ["seed_claims", "proof_token", "TEXT"],
  // Hybrid torrents: the SHA-256 values a manifest names next to the v1 infohash. NULL for v1 torrents.
  // Whether a manifest's pinned licence text is a licence file of its source: 1, 0, or NULL (not pinned, or not told).
  ["manifests", "license_text_ok", "INTEGER"],
  ["torrent_refs", "infohash_v2", "TEXT"],
  ["torrent_refs", "pieces_root", "TEXT"],
];

export const SCHEMA_VERSION = 5;

/** Tables that carry an on-chain position (tx_hash, sender, block_time). */
export const CHAIN_TABLES = ["manifests", "attestations", "revocations"] as const;

/** Where an event sits on-chain. blockTime may be unknown until the block header is fetched. */
export interface ChainRef {
  txHash: string;
  sender: string;
  blockTime?: number | null;
}

export interface ManifestRow {
  manifest_hash: string;
  files_id: string;
  publisher: string;
  name: string;
  license: string;
  created_at: number;
  block_number: number;
  log_index: number;
  json: string;
  upstream_verified: number | null;
  tx_hash?: string | null;
  sender?: string | null;
  block_time?: number | null;
  witness_tried_at?: number | null;
  witnessed_at?: number | null;
  witness_retry_at?: number | null;
  witness_reason?: string | null;
  source_gone_at?: number | null;
  upstream_license?: string | null;
  upstream_base?: string | null;
  upstream_gated?: number | null;
  upstream_file_type?: string | null;
  license_text_ok?: number | null;
}

/** What the witness found (src/indexer/witness.ts WitnessResult), as the database stores it. */
export interface WitnessUpdate {
  match: boolean | null;
  reason?: string;
  gone?: boolean;
  gated?: boolean;
  license?: string;
  licenseText?: boolean;
  /** The model the source says it was made from: null when it names none, absent when that wasn't read. */
  base?: { repo: string; relation: string | null } | null;
  /** An Ollama release's precision: null when it couldn't be read (an earlier reading is kept), absent for other sources. */
  fileType?: string | null;
}

export interface TorrentRefRow {
  infohash: string;
  files_id: string;
  manifest_hash: string;
  sha256: string;
  size: number;
  piece_length: number;
  /** Hybrid torrents only. */
  infohash_v2?: string | null;
  pieces_root?: string | null;
}

export type AliasState = "root" | "pending" | "sampled" | "rejected";

export interface AliasRow {
  infohash: string;
  file_index: number;
  sha256: string;
  state: AliasState;
  passes: number;
  added_at: number;
}

/** Aliases that downloads may use and public seeders are counted through. */
export const ACTIVE_ALIAS_STATES: readonly AliasState[] = ["root", "sampled"];

export interface SeedClaimRow {
  address: string;
  endpoint: string;
  timestamp: number;
  infohashes: string[];
  ip?: string | null;
  proven_at?: number | null;
  proven_ip?: string | null;
  proof_error?: string | null;
  proof_tried_at?: number | null;
  /** The seeder's secret for this indexer, presented when asking it for an endpoint proof. Never published. */
  proof_token?: string | null;
}

export interface RevocationRow {
  manifest_hash: string;
  files_id: string;
  publisher: string;
  revokes: string[];
  reason: string;
  block_number: number;
  log_index: number;
  json: string;
  tx_hash?: string | null;
  sender?: string | null;
  block_time?: number | null;
}

export interface AttestationRow {
  files_id: string;
  manifest_hash: string;
  attester: string;
  block_number: number;
  tx_hash: string | null;
  sender: string | null;
  block_time: number | null;
}

export interface FileMatchRow {
  sha256: string;
  manifest_hash: string;
  files_id: string;
  path: string;
}

/** A registry event as the backfill needs it (sender: the transaction's sender, or the attester). */
export interface BackfillEvent {
  kind: "published" | "attested";
  filesId: string;
  manifestHash: string;
  sender: string;
  blockNumber: number;
  logIndex: number;
  txHash: string;
}

export class IndexerDb {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /**
   * Bring a database written by an earlier version up to date, in place: add new columns, and
   * fill the file index from the manifests already stored. Nothing needs a resync: revocations
   * did not exist before this version, so no older indexer can have skipped one.
   */
  private migrate(): void {
    for (const [table, column, decl] of ADDED_COLUMNS) {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!cols.some((c) => c.name === column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS manifest_files_sha ON manifest_files(sha256)");
    this.db.exec("CREATE INDEX IF NOT EXISTS challenges_ep_at ON challenges(address, endpoint, at)");
    this.db.exec("CREATE INDEX IF NOT EXISTS challenges_net_at ON challenges(net, at)");
    const version = Number(this.getMeta("schema") ?? 1);
    if (version < 2) {
      const ins = this.db.prepare("INSERT OR IGNORE INTO manifest_files (sha256, manifest_hash, files_id, path) VALUES (?, ?, ?, ?)");
      for (const row of this.db.prepare("SELECT json FROM manifests").all() as { json: string }[]) {
        const m = JSON.parse(row.json) as SignedManifest;
        for (const f of m.body.files) ins.run(f.sha256, m.manifestHash.toLowerCase(), m.body.filesId.toLowerCase(), f.path);
      }
    }
    // Version 3 added tx_hash / sender / block_time. Rows stored before have none; the indexer
    // backfills them by re-reading those blocks' registry logs (Indexer.backfillChainRefs), from
    // the first block that needs it. Nothing is re-derived, and the cursor doesn't move.
    if (version < 3) this.db.prepare("DELETE FROM meta WHERE key = 'txBackfill'").run();
    // Version 4: a manifest is upstream-verified only when EVERY file is accounted for by its
    // source. Verdicts stored under the older rule (first weights layer only) are dropped and the
    // witness runs again for them on the next passes, which also records when it matched, the
    // source's licence and whether it is gated.
    if (version < 4) this.db.exec("UPDATE manifests SET upstream_verified = NULL, witness_tried_at = NULL, witness_retry_at = NULL WHERE upstream_verified = 1 OR upstream_verified IS NULL");
    // Version 5 reads manifest version 2. A database synced by older code skipped those manifests
    // for good (its cursor is past them), so the blocks it has already read are read once more
    // (Indexer.sync, the "rescan" mark): every insert is idempotent, nothing already stored
    // changes, and the cursor doesn't move back.
    const cursor = this.getMeta("cursor");
    if (version < 5 && cursor !== undefined) this.setMeta("rescan", cursor);
    if (version !== SCHEMA_VERSION) this.setMeta("schema", String(SCHEMA_VERSION));
  }

  close(): void {
    this.db.close();
  }

  /** Run `fn` in one transaction: everything it writes is kept together, or none of it. */
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  /** A savepoint inside a transaction: a failure undoes only what `fn` wrote. */
  savepoint<T>(fn: () => T): T {
    this.db.exec("SAVEPOINT ev");
    try {
      const out = fn();
      this.db.exec("RELEASE ev");
      return out;
    } catch (err) {
      this.db.exec("ROLLBACK TO ev");
      this.db.exec("RELEASE ev");
      throw err;
    }
  }

  skipEvent(ev: { txHash: string; logIndex: number; blockNumber: number; kind: string }, error: string, at: number): void {
    this.db
      .prepare("INSERT OR REPLACE INTO skipped_events (tx_hash, log_index, block_number, kind, error, at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(String(ev.txHash).toLowerCase(), ev.logIndex, ev.blockNumber, ev.kind, error.slice(0, 500), at);
  }

  skippedEvents(): number {
    return Number((this.db.prepare("SELECT COUNT(*) AS n FROM skipped_events").get() as { n: number }).n);
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  deleteMeta(key: string): void {
    this.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /** Returns false if the manifest was already stored (dedupe by manifestHash). */
  insertManifest(m: SignedManifest, blockNumber: number, logIndex: number, upstreamVerified: boolean | null, chain: ChainRef | null = null): boolean {
    const b = m.body;
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO manifests (manifest_hash, files_id, publisher, name, license, created_at, block_number, log_index, json, upstream_verified, tx_hash, sender, block_time)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        m.manifestHash.toLowerCase(),
        b.filesId.toLowerCase(),
        b.publisher,
        b.name,
        b.license,
        b.createdAt,
        blockNumber,
        logIndex,
        JSON.stringify(m),
        upstreamVerified === null ? null : upstreamVerified ? 1 : 0,
        chain?.txHash.toLowerCase() ?? null,
        chain?.sender ?? null,
        chain?.blockTime ?? this.blockTime(blockNumber) ?? null,
      );
    if (Number(res.changes) === 0) return false;
    const ins = this.db.prepare(
      "INSERT OR IGNORE INTO torrent_refs (infohash, files_id, manifest_hash, sha256, size, piece_length, infohash_v2, pieces_root) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const file = this.db.prepare("INSERT OR IGNORE INTO manifest_files (sha256, manifest_hash, files_id, path) VALUES (?, ?, ?, ?)");
    for (const f of b.files) {
      if (f.torrent) ins.run(f.torrent.infohash, b.filesId.toLowerCase(), m.manifestHash.toLowerCase(), f.sha256, f.size, f.torrent.pieceLength, f.torrent.infohashV2 ?? null, f.torrent.piecesRoot ?? null);
      file.run(f.sha256, m.manifestHash.toLowerCase(), b.filesId.toLowerCase(), f.path);
    }
    return true;
  }

  insertRevocation(r: SignedRevocation, blockNumber: number, logIndex: number, chain: ChainRef | null = null): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO revocations (manifest_hash, files_id, publisher, revokes, reason, block_number, log_index, json, tx_hash, sender, block_time)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.manifestHash.toLowerCase(),
        r.body.filesId.toLowerCase(),
        r.body.publisher,
        JSON.stringify(r.body.revokes),
        r.body.reason,
        blockNumber,
        logIndex,
        JSON.stringify(r),
        chain?.txHash.toLowerCase() ?? null,
        chain?.sender ?? null,
        chain?.blockTime ?? this.blockTime(blockNumber) ?? null,
      );
    return Number(res.changes) > 0;
  }

  hasRevocation(manifestHash: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM revocations WHERE manifest_hash = ?").get(manifestHash.toLowerCase());
  }

  revocationsFor(filesId: string): RevocationRow[] {
    const rows = this.db.prepare("SELECT * FROM revocations WHERE files_id = ? ORDER BY block_number, log_index").all(filesId.toLowerCase()) as unknown as Array<RevocationRow & { revokes: string }>;
    return rows.map((r) => ({ ...r, revokes: JSON.parse(r.revokes) as string[] }));
  }

  /** manifestHashes withdrawn by their own publisher (a revocation signed by someone else does nothing). */
  revokedHashes(filesId: string, manifests: ManifestRow[] = this.manifestsFor(filesId)): Set<string> {
    const out = new Set<string>();
    const revs = this.revocationsFor(filesId);
    for (const m of manifests) {
      if (revs.some((r) => r.publisher === m.publisher && r.revokes.includes(m.manifest_hash))) out.add(m.manifest_hash);
    }
    return out;
  }

  filesBySha(sha256: string): FileMatchRow[] {
    return this.db.prepare("SELECT * FROM manifest_files WHERE sha256 = ? LIMIT 500").all(sha256) as unknown as FileMatchRow[];
  }

  /**
   * Manifests that declare an upstream and are due for the witness: never tried, or scheduled
   * (witness_retry_at) at or before `now`. `verified` picks the periodic re-check of manifests
   * that matched; otherwise the ones still undecided.
   */
  dueWitness(now: number, limit = 20, verified = false): ManifestRow[] {
    return this.db
      .prepare(
        `SELECT * FROM manifests WHERE json LIKE '%"upstream":%' AND upstream_verified ${verified ? "= 1" : "IS NULL"}
         AND (witness_retry_at <= ? OR (witness_retry_at IS NULL AND ${verified ? "0" : "witness_tried_at IS NULL"}))
         ORDER BY witness_retry_at, block_number, log_index LIMIT ?`,
      )
      .all(now, limit) as unknown as ManifestRow[];
  }

  /**
   * Record a witness run. A verdict (match / mismatch) sets witnessed_at. "Couldn't tell" keeps
   * an earlier match: when the source answered that it is gone, source_gone_at marks since when
   * ("source no longer available, matched on <witnessed_at>"); otherwise nothing but the retry
   * time changes. `retryAt` is when to run it again (null: never).
   */
  setWitness(manifestHash: string, w: WitnessUpdate, now: number, retryAt: number | null): void {
    const h = manifestHash.toLowerCase();
    const prev = this.manifestRow(h);
    if (!prev) return;
    const card = (set: string[], args: Array<string | number | null>) => {
      if (w.license !== undefined) (set.push("upstream_license = ?"), args.push(w.license));
      if (w.base !== undefined) (set.push("upstream_base = ?"), args.push(w.base ? JSON.stringify({ repo: w.base.repo, relation: w.base.relation }) : "-"));
      if (w.gated !== undefined) (set.push("upstream_gated = ?"), args.push(w.gated ? 1 : 0));
      if (w.fileType) (set.push("upstream_file_type = ?"), args.push(w.fileType));
      if (w.licenseText !== undefined) (set.push("license_text_ok = ?"), args.push(w.licenseText ? 1 : 0));
    };
    const set = ["witness_tried_at = ?", "witness_retry_at = ?"];
    const args: Array<string | number | null> = [now, retryAt];
    if (w.match !== null) {
      set.push("upstream_verified = ?", "witnessed_at = ?", "witness_reason = ?", "source_gone_at = NULL");
      args.push(w.match ? 1 : 0, now, w.reason ?? null);
    } else if (prev.upstream_verified === 1) {
      if (w.gone) (set.push("source_gone_at = COALESCE(source_gone_at, ?)"), args.push(now));
    } else {
      set.push("witness_reason = ?");
      args.push(w.reason ?? null);
    }
    card(set, args);
    this.db.prepare(`UPDATE manifests SET ${set.join(", ")} WHERE manifest_hash = ?`).run(...args, h);
  }

  manifestRow(manifestHash: string): ManifestRow | undefined {
    return this.db.prepare("SELECT * FROM manifests WHERE manifest_hash = ?").get(manifestHash.toLowerCase()) as unknown as ManifestRow | undefined;
  }

  /**
   * A digest of what this indexer derived from the chain up to `block`: every valid manifest,
   * revocation and attestation, by hash. Two honest indexers synced past `block` agree on it,
   * so a client asking several can tell when one is behind or leaving things out.
   */
  fingerprint(block: number): `0x${string}` {
    const col = (sql: string) => (this.db.prepare(sql).all(block) as { v: string }[]).map((r) => r.v);
    return canonicalHash({
      block,
      manifests: col("SELECT manifest_hash AS v FROM manifests WHERE block_number <= ? ORDER BY manifest_hash"),
      revocations: col("SELECT manifest_hash AS v FROM revocations WHERE block_number <= ? ORDER BY manifest_hash"),
      attestations: col(
        `SELECT a.files_id || ':' || a.manifest_hash || ':' || lower(a.attester) AS v FROM attestations a
         JOIN manifests m ON m.manifest_hash = a.manifest_hash AND m.files_id = a.files_id
         WHERE a.block_number <= ? ORDER BY v`,
      ),
    });
  }

  hasManifest(manifestHash: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM manifests WHERE manifest_hash = ?").get(manifestHash.toLowerCase());
  }

  /** The first attestation of a (filesId, manifestHash, attester) is kept, with its transaction. */
  insertAttestation(filesId: string, manifestHash: string, attester: string, blockNumber: number, chain: ChainRef | null = null): void {
    this.db
      .prepare("INSERT OR IGNORE INTO attestations (files_id, manifest_hash, attester, block_number, tx_hash, sender, block_time) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(filesId.toLowerCase(), manifestHash.toLowerCase(), attester, blockNumber, chain?.txHash.toLowerCase() ?? null, chain?.sender ?? null, chain?.blockTime ?? this.blockTime(blockNumber) ?? null);
  }

  /** Attestations that match a stored manifest, oldest first (with their transactions). */
  attestationsFor(filesId: string): AttestationRow[] {
    return this.db
      .prepare(
        `SELECT a.* FROM attestations a
         JOIN manifests m ON m.manifest_hash = a.manifest_hash AND m.files_id = a.files_id
         WHERE a.files_id = ? ORDER BY a.block_number, a.attester`,
      )
      .all(filesId.toLowerCase()) as unknown as AttestationRow[];
  }

  // ---- on-chain positions (display only: never part of the fingerprint) ----------------

  /** A block's timestamp, if fetched before. */
  blockTime(blockNumber: number): number | undefined {
    const row = this.db.prepare("SELECT time FROM block_times WHERE block_number = ?").get(blockNumber) as { time: number } | undefined;
    return row ? Number(row.time) : undefined;
  }

  /** Remember a block's timestamp and fill it into every row of that block that lacks one. */
  setBlockTime(blockNumber: number, time: number): void {
    this.db.prepare("INSERT INTO block_times (block_number, time) VALUES (?, ?) ON CONFLICT(block_number) DO UPDATE SET time = excluded.time").run(blockNumber, time);
    for (const t of CHAIN_TABLES) this.db.prepare(`UPDATE ${t} SET block_time = ? WHERE block_number = ? AND block_time IS NULL`).run(time, blockNumber);
  }

  /** Blocks with a stored event whose timestamp isn't known yet, oldest first. */
  blocksMissingTime(limit: number): number[] {
    const union = CHAIN_TABLES.map((t) => `SELECT block_number FROM ${t} WHERE block_time IS NULL`).join(" UNION ");
    return (this.db.prepare(`SELECT block_number AS b FROM (${union}) ORDER BY b LIMIT ?`).all(limit) as { b: number }[]).map((r) => Number(r.b));
  }

  /** The lowest block above `after` holding a row stored without its transaction (rows from before schema 3). */
  firstBlockMissingTx(after: number): number | undefined {
    const union = CHAIN_TABLES.map((t) => `SELECT MIN(block_number) AS b FROM ${t} WHERE tx_hash IS NULL AND block_number > ?`).join(" UNION ALL ");
    const row = this.db.prepare(`SELECT MIN(b) AS b FROM (${union})`).get(after, after, after) as { b: number | null };
    return row.b === null ? undefined : Number(row.b);
  }

  /**
   * Fill in transactions for rows stored without one, from re-read registry events in a block
   * range. Manifests and revocations match by (block, logIndex, manifestHash). An attestation
   * matches the first Attested event of that block for the same (filesId, manifestHash,
   * attester), else the Published event that stored the manifest (a publisher's own vouch).
   * Only empty fields are written. Returns the number of rows filled.
   */
  fillChainRefs(events: ReadonlyArray<BackfillEvent>): number {
    if (!events.length) return 0;
    const same = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();
    const lo = Math.min(...events.map((e) => e.blockNumber));
    const hi = Math.max(...events.map((e) => e.blockNumber));
    const published = new Map(events.filter((e) => e.kind === "published").map((e) => [`${e.blockNumber}:${e.logIndex}`, e]));
    let n = 0;
    for (const t of ["manifests", "revocations"] as const) {
      const rows = this.db.prepare(`SELECT manifest_hash, block_number, log_index FROM ${t} WHERE tx_hash IS NULL AND block_number BETWEEN ? AND ?`).all(lo, hi) as {
        manifest_hash: string;
        block_number: number;
        log_index: number;
      }[];
      const upd = this.db.prepare(`UPDATE ${t} SET tx_hash = ?, sender = ? WHERE manifest_hash = ? AND tx_hash IS NULL`);
      for (const r of rows) {
        const ev = published.get(`${r.block_number}:${r.log_index}`);
        if (!ev || !same(ev.manifestHash, r.manifest_hash)) continue;
        n += Number(upd.run(ev.txHash.toLowerCase(), ev.sender, r.manifest_hash).changes);
      }
    }
    const rows = this.db
      .prepare(
        `SELECT a.files_id, a.manifest_hash, a.attester, a.block_number, m.publisher, m.block_number AS m_block, m.log_index AS m_log FROM attestations a
         LEFT JOIN manifests m ON m.manifest_hash = a.manifest_hash AND m.files_id = a.files_id
         WHERE a.tx_hash IS NULL AND a.block_number BETWEEN ? AND ?`,
      )
      .all(lo, hi) as { files_id: string; manifest_hash: string; attester: string; block_number: number; publisher: string | null; m_block: number | null; m_log: number | null }[];
    const upd = this.db.prepare("UPDATE attestations SET tx_hash = ?, sender = ? WHERE files_id = ? AND manifest_hash = ? AND attester = ? AND tx_hash IS NULL");
    for (const r of rows) {
      const explicit = events.find(
        (e) => e.kind === "attested" && e.blockNumber === r.block_number && same(e.filesId, r.files_id) && same(e.manifestHash, r.manifest_hash) && same(e.sender, r.attester),
      );
      const own = r.publisher && same(r.publisher, r.attester) && r.m_block === r.block_number ? published.get(`${r.m_block}:${r.m_log}`) : undefined;
      // Whichever came first in the block stored the row (later ones were ignored as duplicates).
      const ev = [explicit, own].filter((e): e is BackfillEvent => !!e).sort((x, y) => x.logIndex - y.logIndex)[0];
      if (!ev) continue;
      n += Number(upd.run(ev.txHash.toLowerCase(), ev.sender, r.files_id, r.manifest_hash, r.attester).changes);
    }
    return n;
  }

  allFilesIds(): string[] {
    return (this.db.prepare("SELECT DISTINCT files_id FROM manifests").all() as { files_id: string }[]).map((r) => r.files_id);
  }

  /** Oldest first, in chain order: (block, logIndex). The first one names the model by default. */
  manifestsFor(filesId: string): ManifestRow[] {
    return this.db.prepare("SELECT * FROM manifests WHERE files_id = ? ORDER BY block_number, log_index").all(filesId.toLowerCase()) as unknown as ManifestRow[];
  }

  /** Attesters per manifestHash (only attestations that match a stored manifest). */
  attestersByManifest(filesId: string): Map<string, string[]> {
    const rows = this.db
      .prepare(
        `SELECT a.manifest_hash AS h, a.attester FROM attestations a
         JOIN manifests m ON m.manifest_hash = a.manifest_hash AND m.files_id = a.files_id
         WHERE a.files_id = ? ORDER BY a.block_number`,
      )
      .all(filesId.toLowerCase()) as { h: string; attester: string }[];
    const out = new Map<string, string[]>();
    for (const r of rows) {
      const list = out.get(r.h) ?? [];
      if (!list.includes(r.attester)) list.push(r.attester);
      out.set(r.h, list);
    }
    return out;
  }

  /** Attesters whose attestation matches a stored (filesId, manifestHash) pair. */
  attestersFor(filesId: string): string[] {
    return (
      this.db
        .prepare(
          `SELECT DISTINCT a.attester FROM attestations a
           JOIN manifests m ON m.manifest_hash = a.manifest_hash AND m.files_id = a.files_id
           WHERE a.files_id = ?`,
        )
        .all(filesId.toLowerCase()) as { attester: string }[]
    ).map((r) => r.attester);
  }

  torrentRefsFor(filesId: string): TorrentRefRow[] {
    return this.db.prepare("SELECT * FROM torrent_refs WHERE files_id = ?").all(filesId.toLowerCase()) as unknown as TorrentRefRow[];
  }

  torrentRefsByInfohash(infohash: string): TorrentRefRow[] {
    return this.db.prepare("SELECT * FROM torrent_refs WHERE infohash = ?").all(infohash) as unknown as TorrentRefRow[];
  }

  /**
   * What the manifests say about this infohash as a hybrid torrent, but only when EVERY manifest
   * that names the infohash says the same (size, piece length, pieces root, v2 infohash). Anyone
   * can publish a manifest that pairs someone else's infohash with a made-up root, and nothing in
   * a manifest ties the two together; a single differing or root-less reference therefore means
   * there is no root to rely on, and the piece can only be checked with the .torrent itself.
   */
  rootRef(infohash: string): TorrentRefRow | undefined {
    const rows = this.torrentRefsByInfohash(infohash);
    const first = rows[0];
    if (!first?.pieces_root || !first.infohash_v2) return undefined;
    const same = rows.every((r) => r.pieces_root === first.pieces_root && r.infohash_v2 === first.infohash_v2 && r.size === first.size && r.piece_length === first.piece_length && r.sha256 === first.sha256);
    return same ? first : undefined;
  }

  isKnownInfohash(infohash: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM torrent_refs WHERE infohash = ? LIMIT 1").get(infohash);
  }

  putTorrent(infohash: string, bytes: Buffer, now: number): void {
    this.db.prepare("INSERT OR IGNORE INTO torrents (infohash, bytes, added_at) VALUES (?, ?, ?)").run(infohash, bytes, now);
  }

  /** How much the .torrent store holds. */
  torrentUsage(): { count: number; bytes: number } {
    const row = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(bytes)), 0) AS b FROM torrents").get() as { n: number; b: number };
    return { count: Number(row.n), bytes: Number(row.b) };
  }

  /**
   * Drop stored torrents that no standing manifest refers to: every manifest naming the
   * infohash was revoked by its publisher (or none names it any more). Returns how many went.
   */
  evictUnreferencedTorrents(): number {
    const live = this.standingInfohashes();
    let n = 0;
    const del = this.db.prepare("DELETE FROM torrents WHERE infohash = ?");
    for (const row of this.db.prepare("SELECT infohash FROM torrents").all() as { infohash: string }[]) {
      if (!live.has(row.infohash)) n += Number(del.run(row.infohash).changes);
    }
    return n;
  }

  /** Infohashes named by at least one manifest that its publisher hasn't revoked. */
  standingInfohashes(): Set<string> {
    const live = new Set<string>();
    const revokedByFiles = new Map<string, Set<string>>();
    for (const r of this.db.prepare("SELECT infohash, files_id, manifest_hash FROM torrent_refs").all() as { infohash: string; files_id: string; manifest_hash: string }[]) {
      let revoked = revokedByFiles.get(r.files_id);
      if (!revoked) revokedByFiles.set(r.files_id, (revoked = this.revokedHashes(r.files_id)));
      if (!revoked.has(r.manifest_hash)) live.add(r.infohash);
    }
    return live;
  }

  getTorrent(infohash: string): Buffer | undefined {
    const row = this.db.prepare("SELECT bytes FROM torrents WHERE infohash = ?").get(infohash) as { bytes: Uint8Array } | undefined;
    return row ? Buffer.from(row.bytes) : undefined;
  }

  storedTorrents(infohashes: string[]): string[] {
    const q = this.db.prepare("SELECT 1 FROM torrents WHERE infohash = ?");
    return infohashes.filter((h) => !!q.get(h));
  }

  getSeedClaim(address: string, endpoint: string): SeedClaimRow | undefined {
    const row = this.db.prepare("SELECT * FROM seed_claims WHERE address = ? AND endpoint = ?").get(address, endpoint) as (SeedClaimRow & { infohashes: string }) | undefined;
    return row ? { ...row, infohashes: JSON.parse(row.infohashes) as string[] } : undefined;
  }

  /** Store a claim. A refreshed claim keeps its proof (the endpoint and address are the same). */
  upsertSeedClaim(address: string, endpoint: string, timestamp: number, infohashes: string[], signature: string, ip: string | null = null, proofToken: string | null = null): void {
    // The proof token always follows the latest claim: a seeder that stops sending one (an older
    // build) is asked without, and a rotated one replaces the old.
    this.db
      .prepare(
        `INSERT INTO seed_claims (address, endpoint, timestamp, infohashes, signature, ip, proof_token) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(address, endpoint) DO UPDATE SET timestamp = excluded.timestamp, infohashes = excluded.infohashes, signature = excluded.signature, ip = excluded.ip, proof_token = excluded.proof_token`,
      )
      .run(address, endpoint, timestamp, JSON.stringify(infohashes), signature, ip, proofToken);
  }

  setClaimProof(address: string, endpoint: string, p: { provenAt: number | null; provenIp: string | null; error: string | null; triedAt: number }): void {
    this.db
      .prepare("UPDATE seed_claims SET proven_at = ?, proven_ip = ?, proof_error = ?, proof_tried_at = ? WHERE address = ? AND endpoint = ?")
      .run(p.provenAt, p.provenIp, p.error, p.triedAt, address, endpoint);
  }

  /** A proven claim replaces everyone else's unproven claims on the same endpoint. */
  dropOtherClaims(endpoint: string, keepAddress: string): void {
    this.db.prepare("DELETE FROM seed_claims WHERE endpoint = ? AND address != ?").run(endpoint, keepAddress);
  }

  liveSeedClaims(minTimestamp: number): SeedClaimRow[] {
    const rows = this.db
      .prepare("SELECT address, endpoint, timestamp, infohashes, ip, proven_at, proven_ip, proof_error, proof_tried_at, proof_token FROM seed_claims WHERE timestamp >= ?")
      .all(minTimestamp) as unknown as Array<SeedClaimRow & { infohashes: string }>;
    return rows.map((r) => ({ ...r, infohashes: JSON.parse(r.infohashes) as string[] }));
  }

  /**
   * (address|endpoint) pairs whose latest challenge since `since` passed: the seeders that
   * actually served a random piece recently. Only these are counted as sharing.
   */
  passedSince(since: number): Map<string, number> {
    const rows = this.db
      .prepare(
        `SELECT c.address, c.endpoint, c.ok, c.at FROM challenges c
         JOIN (SELECT address, endpoint, MAX(id) AS id FROM challenges WHERE at >= ? GROUP BY address, endpoint) l ON l.id = c.id`,
      )
      .all(since) as { address: string; endpoint: string; ok: number; at: number }[];
    const out = new Map<string, number>();
    for (const r of rows) if (r.ok === 1) out.set(`${r.address}|${r.endpoint}`, r.at);
    return out;
  }

  // ---- fetched info dictionaries ----

  putFetchedInfo(infohash: string, info: Buffer, now: number): void {
    this.db.prepare("INSERT OR REPLACE INTO fetched_infos (infohash, info, added_at) VALUES (?, ?, ?)").run(infohash, info, now);
  }

  getFetchedInfo(infohash: string): Buffer | undefined {
    const row = this.db.prepare("SELECT info FROM fetched_infos WHERE infohash = ?").get(infohash) as { info: Uint8Array } | undefined;
    return row ? Buffer.from(row.info) : undefined;
  }

  /** Those of these infohashes with a fetched info dictionary. */
  fetchedInfos(infohashes: string[]): string[] {
    const q = this.db.prepare("SELECT 1 FROM fetched_infos WHERE infohash = ?");
    return infohashes.filter((h) => !!q.get(h));
  }

  /** Drop fetched info dictionaries no standing manifest refers to, and those a .torrent now covers. */
  pruneFetchedInfos(): number {
    const live = this.standingInfohashes();
    const rows = this.db.prepare("SELECT infohash FROM fetched_infos").all() as Array<{ infohash: string }>;
    const del = this.db.prepare("DELETE FROM fetched_infos WHERE infohash = ?");
    const held = this.db.prepare("SELECT 1 FROM torrents WHERE infohash = ?");
    let n = 0;
    for (const { infohash } of rows) if (!live.has(infohash) || held.get(infohash)) n += Number(del.run(infohash).changes);
    return n;
  }

  // ---- aliases ----

  /** Every (size, sha256, infohash) a standing manifest names a torrent for. */
  standingTorrentFiles(): Array<{ infohash: string; sha256: string; size: number }> {
    const live = this.standingInfohashes();
    return (this.db.prepare("SELECT DISTINCT infohash, sha256, size FROM torrent_refs").all() as Array<{ infohash: string; sha256: string; size: number }>).filter((r) => live.has(r.infohash));
  }

  putAliasTorrent(infohash: string, bytes: Buffer, now: number): void {
    this.db.prepare("INSERT OR IGNORE INTO alias_torrents (infohash, bytes, added_at) VALUES (?, ?, ?)").run(infohash, bytes, now);
  }

  getAliasTorrent(infohash: string): Buffer | undefined {
    const row = this.db.prepare("SELECT bytes FROM alias_torrents WHERE infohash = ?").get(infohash) as { bytes: Uint8Array } | undefined;
    return row ? Buffer.from(row.bytes) : undefined;
  }

  aliasTorrentUsage(): { count: number; bytes: number } {
    const r = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(bytes)), 0) AS b FROM alias_torrents").get() as { n: number; b: number };
    return { count: Number(r.n), bytes: Number(r.b) };
  }

  getAlias(infohash: string, fileIndex: number, sha256: string): AliasRow | undefined {
    return this.db.prepare("SELECT * FROM aliases WHERE infohash = ? AND file_index = ? AND sha256 = ?").get(infohash, fileIndex, sha256) as AliasRow | undefined;
  }

  insertAlias(infohash: string, fileIndex: number, sha256: string, state: AliasState, now: number): void {
    this.db.prepare("INSERT OR IGNORE INTO aliases (infohash, file_index, sha256, state, passes, added_at) VALUES (?, ?, ?, ?, 0, ?)").run(infohash, fileIndex, sha256, state, now);
  }

  /** Aliases in these states (all states when none are given). */
  aliases(states?: readonly AliasState[]): AliasRow[] {
    const rows = this.db.prepare("SELECT * FROM aliases ORDER BY added_at, infohash, file_index").all() as unknown as AliasRow[];
    return states ? rows.filter((r) => states.includes(r.state)) : rows;
  }

  aliasesForSha(sha256: string): AliasRow[] {
    return this.db.prepare("SELECT * FROM aliases WHERE sha256 = ? ORDER BY added_at, infohash, file_index").all(sha256) as unknown as AliasRow[];
  }

  setAliasState(infohash: string, fileIndex: number, sha256: string, state: AliasState): void {
    this.db.prepare("UPDATE aliases SET state = ? WHERE infohash = ? AND file_index = ? AND sha256 = ?").run(state, infohash, fileIndex, sha256);
  }

  /** Count one more matching piece; returns the new count. */
  addAliasPass(infohash: string, fileIndex: number, sha256: string): number {
    this.db.prepare("UPDATE aliases SET passes = passes + 1 WHERE infohash = ? AND file_index = ? AND sha256 = ?").run(infohash, fileIndex, sha256);
    return this.getAlias(infohash, fileIndex, sha256)?.passes ?? 0;
  }

  insertPublicCheck(infohash: string, net: string, ok: boolean, at: number): void {
    this.db.prepare("INSERT INTO public_checks (infohash, net, ok, at) VALUES (?, ?, ?, ?)").run(infohash, net, ok ? 1 : 0, at);
  }

  /** infohash → networks whose latest check since `since` passed. */
  publicPassedSince(since: number): Map<string, Set<string>> {
    const rows = this.db
      .prepare(
        `SELECT p.infohash, p.net, p.ok FROM public_checks p
         JOIN (SELECT infohash, net, MAX(id) AS id FROM public_checks WHERE at >= ? GROUP BY infohash, net) l ON l.id = p.id`,
      )
      .all(since) as { infohash: string; net: string; ok: number }[];
    const out = new Map<string, Set<string>>();
    for (const r of rows) {
      if (r.ok !== 1) continue;
      let s = out.get(r.infohash);
      if (!s) out.set(r.infohash, (s = new Set()));
      s.add(r.net);
    }
    return out;
  }

  prunePublicChecks(before: number): void {
    this.db.prepare("DELETE FROM public_checks WHERE at < ?").run(before);
  }

  awardedToNetSince(net: string, since: number): number {
    const row = this.db.prepare("SELECT COALESCE(SUM(awarded), 0) AS s FROM challenges WHERE net = ? AND at > ?").get(net, since) as { s: number };
    return Number(row.s);
  }

  pruneSeedClaims(minTimestamp: number): void {
    this.db.prepare("DELETE FROM seed_claims WHERE timestamp < ?").run(minTimestamp);
  }

  awardedSince(address: string, since: number): number {
    const row = this.db.prepare("SELECT COALESCE(SUM(awarded), 0) AS s FROM challenges WHERE address = ? AND at > ?").get(address, since) as { s: number };
    return Number(row.s);
  }

  insertChallenge(r: ChallengeResult & { address: string; at: number }, awarded: number, net: string | null = null): void {
    this.db
      .prepare("INSERT INTO challenges (address, endpoint, infohash, piece_index, ok, ms, error, at, awarded, net) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(r.address, r.endpoint, r.infohash, r.pieceIndex, r.ok ? 1 : 0, Math.round(r.ms), r.error ?? null, r.at, awarded, net);
  }

  /**
   * Recent results as the public API lists them: wallet, verdict, time and latency only. The
   * endpoint, infohash, piece and error text (which can quote an address) stay internal, so
   * nobody can join a wallet to the endpoint it seeds from.
   */
  publicChallenges(limit: number): PublicChallenge[] {
    return (this.db.prepare("SELECT address, ok, at, ms FROM challenges ORDER BY id DESC LIMIT ?").all(limit) as { address: string; ok: number; at: number; ms: number }[]).map((r) => ({
      address: r.address,
      ok: r.ok === 1,
      at: r.at,
      ms: r.ms,
    }));
  }

  recentChallenges(limit: number): ChallengeResult[] {
    const rows = this.db.prepare("SELECT * FROM challenges ORDER BY id DESC LIMIT ?").all(limit) as {
      address: string;
      endpoint: string;
      infohash: string;
      piece_index: number;
      ok: number;
      ms: number;
      error: string | null;
      at: number;
    }[];
    return rows.map((r) => ({
      ok: r.ok === 1,
      endpoint: r.endpoint,
      infohash: r.infohash,
      pieceIndex: r.piece_index,
      ms: r.ms,
      ...(r.error ? { error: r.error } : {}),
      at: r.at,
      address: r.address,
    }));
  }

  points(): { address: string; points: number; passed: number; failed: number }[] {
    return (
      this.db
        .prepare(
          `SELECT address, SUM(awarded) AS points, SUM(ok) AS passed, SUM(1 - ok) AS failed
           FROM challenges GROUP BY address ORDER BY points DESC, address`,
        )
        .all() as { address: string; points: number; passed: number; failed: number }[]
    ).map((r) => ({ address: r.address, points: Number(r.points), passed: Number(r.passed), failed: Number(r.failed) }));
  }
}
