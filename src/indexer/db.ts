import { DatabaseSync } from "node:sqlite";
import type { ChallengeResult } from "../api.js";
import type { SignedManifest } from "../manifest.js";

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
`;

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
}

export class IndexerDb {
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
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
    for (const f of b.files) {
      if (f.torrent) ins.run(f.torrent.infohash, b.filesId.toLowerCase(), m.manifestHash.toLowerCase(), f.sha256, f.size, f.torrent.pieceLength);
    }
    return true;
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

  manifestsFor(filesId: string): ManifestRow[] {
    return this.db
      .prepare("SELECT * FROM manifests WHERE files_id = ? ORDER BY created_at DESC, block_number DESC, log_index DESC")
      .all(filesId.toLowerCase()) as unknown as ManifestRow[];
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
    const row = this.db.prepare("SELECT * FROM seed_claims WHERE address = ? AND endpoint = ?").get(address, endpoint) as
      | { address: string; endpoint: string; timestamp: number; infohashes: string }
      | undefined;
    return row ? { ...row, infohashes: JSON.parse(row.infohashes) as string[] } : undefined;
  }

  upsertSeedClaim(address: string, endpoint: string, timestamp: number, infohashes: string[], signature: string): void {
    this.db
      .prepare(
        `INSERT INTO seed_claims (address, endpoint, timestamp, infohashes, signature) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(address, endpoint) DO UPDATE SET timestamp = excluded.timestamp, infohashes = excluded.infohashes, signature = excluded.signature`,
      )
      .run(address, endpoint, timestamp, JSON.stringify(infohashes), signature);
  }

  liveSeedClaims(minTimestamp: number): SeedClaimRow[] {
    const rows = this.db.prepare("SELECT address, endpoint, timestamp, infohashes FROM seed_claims WHERE timestamp >= ?").all(minTimestamp) as {
      address: string;
      endpoint: string;
      timestamp: number;
      infohashes: string;
    }[];
    return rows.map((r) => ({ ...r, infohashes: JSON.parse(r.infohashes) as string[] }));
  }

  pruneSeedClaims(minTimestamp: number): void {
    this.db.prepare("DELETE FROM seed_claims WHERE timestamp < ?").run(minTimestamp);
  }

  awardedSince(address: string, since: number): number {
    const row = this.db.prepare("SELECT COALESCE(SUM(awarded), 0) AS s FROM challenges WHERE address = ? AND at > ?").get(address, since) as { s: number };
    return Number(row.s);
  }

  insertChallenge(r: ChallengeResult & { address: string; at: number }, awarded: number): void {
    this.db
      .prepare("INSERT INTO challenges (address, endpoint, infohash, piece_index, ok, ms, error, at, awarded) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(r.address, r.endpoint, r.infohash, r.pieceIndex, r.ok ? 1 : 0, Math.round(r.ms), r.error ?? null, r.at, awarded);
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
