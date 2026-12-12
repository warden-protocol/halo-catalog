import { DatabaseSync } from "node:sqlite";
import type { ChallengeResult } from "../api.js";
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
];

export const SCHEMA_VERSION = 2;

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
}

export interface TorrentRefRow {
  infohash: string;
  files_id: string;
  manifest_hash: string;
  sha256: string;
  size: number;
  piece_length: number;
}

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
}

export interface FileMatchRow {
  sha256: string;
  manifest_hash: string;
  files_id: string;
  path: string;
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
    if (version !== SCHEMA_VERSION) this.setMeta("schema", String(SCHEMA_VERSION));
  }

  close(): void {
    this.db.close();
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }

  /** Returns false if the manifest was already stored (dedupe by manifestHash). */
  insertManifest(m: SignedManifest, blockNumber: number, logIndex: number, upstreamVerified: boolean | null): boolean {
    const b = m.body;
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO manifests (manifest_hash, files_id, publisher, name, license, created_at, block_number, log_index, json, upstream_verified)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      );
    if (Number(res.changes) === 0) return false;
    const ins = this.db.prepare(
      "INSERT OR IGNORE INTO torrent_refs (infohash, files_id, manifest_hash, sha256, size, piece_length) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const file = this.db.prepare("INSERT OR IGNORE INTO manifest_files (sha256, manifest_hash, files_id, path) VALUES (?, ?, ?, ?)");
    for (const f of b.files) {
      if (f.torrent) ins.run(f.torrent.infohash, b.filesId.toLowerCase(), m.manifestHash.toLowerCase(), f.sha256, f.size, f.torrent.pieceLength);
      file.run(f.sha256, m.manifestHash.toLowerCase(), b.filesId.toLowerCase(), f.path);
    }
    return true;
  }

  insertRevocation(r: SignedRevocation, blockNumber: number, logIndex: number): boolean {
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO revocations (manifest_hash, files_id, publisher, revokes, reason, block_number, log_index, json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(r.manifestHash.toLowerCase(), r.body.filesId.toLowerCase(), r.body.publisher, JSON.stringify(r.body.revokes), r.body.reason, blockNumber, logIndex, JSON.stringify(r));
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
   * Manifests that declare an upstream the witness couldn't decide yet (the upstream was down, or
   * the indexer was started without the witness), not tried since `triedBefore`.
   */
  pendingWitness(triedBefore: number, limit = 20): ManifestRow[] {
    return this.db
      .prepare(
        `SELECT * FROM manifests WHERE upstream_verified IS NULL AND json LIKE '%"upstream":%'
         AND (witness_tried_at IS NULL OR witness_tried_at < ?) ORDER BY block_number, log_index LIMIT ?`,
      )
      .all(triedBefore, limit) as unknown as ManifestRow[];
  }

  setWitness(manifestHash: string, verdict: boolean | null, triedAt: number): void {
    this.db
      .prepare("UPDATE manifests SET upstream_verified = ?, witness_tried_at = ? WHERE manifest_hash = ?")
      .run(verdict === null ? null : verdict ? 1 : 0, triedAt, manifestHash.toLowerCase());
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

  insertAttestation(filesId: string, manifestHash: string, attester: string, blockNumber: number): void {
    this.db
      .prepare("INSERT OR IGNORE INTO attestations (files_id, manifest_hash, attester, block_number) VALUES (?, ?, ?, ?)")
      .run(filesId.toLowerCase(), manifestHash.toLowerCase(), attester, blockNumber);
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

  isKnownInfohash(infohash: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM torrent_refs WHERE infohash = ? LIMIT 1").get(infohash);
  }

  putTorrent(infohash: string, bytes: Buffer, now: number): void {
    this.db.prepare("INSERT OR IGNORE INTO torrents (infohash, bytes, added_at) VALUES (?, ?, ?)").run(infohash, bytes, now);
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
  upsertSeedClaim(address: string, endpoint: string, timestamp: number, infohashes: string[], signature: string, ip: string | null = null): void {
    this.db
      .prepare(
        `INSERT INTO seed_claims (address, endpoint, timestamp, infohashes, signature, ip) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(address, endpoint) DO UPDATE SET timestamp = excluded.timestamp, infohashes = excluded.infohashes, signature = excluded.signature, ip = excluded.ip`,
      )
      .run(address, endpoint, timestamp, JSON.stringify(infohashes), signature, ip);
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
      .prepare("SELECT address, endpoint, timestamp, infohashes, ip, proven_at, proven_ip, proof_error, proof_tried_at FROM seed_claims WHERE timestamp >= ?")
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
