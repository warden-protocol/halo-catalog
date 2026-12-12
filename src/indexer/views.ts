import type { CatalogEntry, ModelDetail, SeederView } from "../api.js";
import { licenseIsRedistributable, upstreamOf, type SignedManifest } from "../manifest.js";
import type { IndexerDb, SeedClaimRow } from "./db.js";

/**
 * Blobs that must be covered for a claim to count as a seeder of a model: every file
 * that has a torrent ref in at least one manifest for that filesId. A blob may carry more
 * than one infohash across manifests; covering any one of them counts.
 */
export function requiredBlobs(db: IndexerDb, filesId: string): Map<string, Set<string>> {
  const bySha = new Map<string, Set<string>>();
  for (const r of db.torrentRefsFor(filesId)) {
    let s = bySha.get(r.sha256);
    if (!s) bySha.set(r.sha256, (s = new Set()));
    s.add(r.infohash);
  }
  return bySha;
}

export function coversAll(claim: SeedClaimRow, blobs: Map<string, Set<string>>): boolean {
  if (blobs.size === 0) return false;
  const have = new Set(claim.infohashes);
  for (const hashes of blobs.values()) {
    if (![...hashes].some((h) => have.has(h))) return false;
  }
  return true;
}

export function buildEntry(db: IndexerDb, filesId: string, live: SeedClaimRow[]): CatalogEntry | undefined {
  const rows = db.manifestsFor(filesId);
  const latest = rows[0];
  if (!latest) return undefined;
  const publishers = [...new Set(rows.map((r) => r.publisher))];
  const attesters = [...new Set([...publishers, ...db.attestersFor(filesId)])];
  const flags = rows.map((r) => r.upstream_verified);
  const upstreamVerified = flags.includes(1) ? true : flags.includes(0) ? false : null;
  const blobs = requiredBlobs(db, filesId);
  const latestManifest = JSON.parse(latest.json) as SignedManifest;
  const up = upstreamOf(latestManifest.body);
  return {
    filesId: latest.files_id,
    name: latest.name,
    kind: latestManifest.body.kind,
    license: latest.license,
    licenseRedistributable: licenseIsRedistributable(latest.license),
    totalSize: latestManifest.body.files.reduce((n, f) => n + f.size, 0),
    manifestHash: latest.manifest_hash,
    publishers,
    attesters,
    upstreamVerified,
    ...(up ? { upstream: `${up.source}:${up.repo}` } : {}),
    seeders: live.filter((c) => coversAll(c, blobs)).length,
  };
}

export function catalog(db: IndexerDb, live: SeedClaimRow[], q?: string): CatalogEntry[] {
  const needle = q?.trim().toLowerCase();
  const out: CatalogEntry[] = [];
  for (const filesId of db.allFilesIds()) {
    const e = buildEntry(db, filesId, live);
    if (!e) continue;
    if (needle && ![e.name, e.filesId, e.license, ...e.publishers].some((s) => s.toLowerCase().includes(needle))) continue;
    out.push(e);
  }
  return out.sort((a, b) => b.attesters.length - a.attesters.length || b.seeders - a.seeders || a.name.localeCompare(b.name));
}

export function modelDetail(db: IndexerDb, filesId: string, live: SeedClaimRow[]): ModelDetail | undefined {
  const entry = buildEntry(db, filesId, live);
  if (!entry) return undefined;
  const manifests = db.manifestsFor(filesId).map((r) => JSON.parse(r.json) as SignedManifest);
  const blobs = requiredBlobs(db, filesId);
  const allHashes = new Set([...blobs.values()].flatMap((s) => [...s]));
  const seeders: SeederView[] = live
    .filter((c) => c.infohashes.some((h) => allHashes.has(h)))
    .map((c) => ({ address: c.address, endpoint: c.endpoint, lastSeen: c.timestamp, infohashes: c.infohashes.filter((h) => allHashes.has(h)) }));
  return { entry, manifests, seeders, torrents: db.storedTorrents([...allHashes]) };
}
