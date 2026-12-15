import type { AliasView, CatalogEntry, CatalogProof, EntryWitness, FileMatch, ManifestSummary, ModelDetail, ModelOnChain, SeederView, UpstreamState } from "../api.js";
import { licenseTerms, sameLicense } from "../license.js";
import { licenseIsRedistributable, upstreamOf, type SignedManifest, type SignedRevocation } from "../manifest.js";
import { ACTIVE_ALIAS_STATES, type IndexerDb, type ManifestRow, type SeedClaimRow } from "./db.js";

/**
 * Read-only views over the indexer database. The indexer is a dumb, verifiable mirror: it
 * applies no trust list and delists nothing. It orders the catalog by things anyone can check
 * (the upstream match, seeders that passed a challenge), never by attester count, which costs
 * nothing to inflate, and it exposes every manifest and attester so clients rank by their own
 * trust.
 */

/** Seeders are counted only when their latest challenge in this window passed. */
export const SEEDER_WINDOW_SECONDS = 30 * 60;

/** What the views need to know about live seeding: proven claims, and who passed recently. */
export interface SeedState {
  /** Live claims whose endpoint proved it belongs to the claiming wallet. */
  proven: SeedClaimRow[];
  /** "address|endpoint" → unix seconds of the latest passed challenge in the window. */
  passed: Map<string, number>;
  /** infohash → networks of other BitTorrent clients whose latest piece check in the window passed. */
  publicPassed?: Map<string, Set<string>>;
  /** sha256 → keys ("<infohash>:<file index>") of usable aliases: other torrents holding that file. */
  aliasKeys?: Map<string, string[]>;
}

/**
 * Public seeders of a model: for each of its files, the networks that passed a check on any of
 * that file's torrents; the lowest of those counts over the files (0 when a file has none).
 */
export function publicSeedersOf(blobs: Map<string, Set<string>>, publicPassed: Map<string, Set<string>> | undefined): number {
  if (!publicPassed?.size || blobs.size === 0) return 0;
  let least = Infinity;
  for (const hashes of blobs.values()) {
    const nets = new Set<string>();
    for (const h of hashes) for (const n of publicPassed.get(h) ?? []) nets.add(n);
    least = Math.min(least, nets.size);
  }
  return least === Infinity ? 0 : least;
}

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

/** The same files, each also reachable through the other torrents that hold it (for counting public seeders only). */
export function withAliases(blobs: Map<string, Set<string>>, aliasKeys: Map<string, string[]> | undefined): Map<string, Set<string>> {
  if (!aliasKeys?.size) return blobs;
  return new Map([...blobs].map(([sha, hashes]) => [sha, new Set([...hashes, ...(aliasKeys.get(sha) ?? [])])]));
}

export function coversAll(claim: SeedClaimRow, blobs: Map<string, Set<string>>): boolean {
  if (blobs.size === 0) return false;
  const have = new Set(claim.infohashes);
  for (const hashes of blobs.values()) {
    if (![...hashes].some((h) => have.has(h))) return false;
  }
  return true;
}

/** A manifest's witness state: "source-gone" when it matched once and the source has since disappeared. */
export function upstreamState(r: Pick<ManifestRow, "upstream_verified" | "source_gone_at">): UpstreamState {
  if (r.upstream_verified === 1) return r.source_gone_at != null ? "source-gone" : "matched";
  return r.upstream_verified === 0 ? "mismatch" : "unknown";
}

export function buildEntry(db: IndexerDb, filesId: string, seeds: SeedState): CatalogEntry | undefined {
  const rows = db.manifestsFor(filesId); // oldest first
  if (!rows.length) return undefined;
  const revoked = db.revokedHashes(filesId, rows);
  const byManifest = db.attestersByManifest(filesId);
  const live = rows.filter((r) => !revoked.has(r.manifest_hash));
  // The name and licence come from the earliest manifest that still stands: a later publisher
  // can't rename someone else's files by publishing the same filesId again.
  const named = live[0] ?? rows[0]!;
  const namedManifest = JSON.parse(named.json) as SignedManifest;
  const publishers = [...new Set(rows.map((r) => r.publisher))];
  const attesters = [...new Set([...publishers, ...[...byManifest.values()].flat()])];
  const upstreams = new Map(rows.map((r) => [r.manifest_hash, upstreamOf((JSON.parse(r.json) as SignedManifest).body)]));
  // The verdict comes from manifests that still stand (a revoked manifest's source says nothing
  // about the listing): a match first, then a mismatch. A match whose source has since
  // disappeared is not a match any more: it is shown as "matched on <date>".
  const judged = (live.length ? live : rows).filter((r) => upstreams.get(r.manifest_hash));
  const states = judged.map((r) => upstreamState(r));
  const upstreamVerified = states.includes("matched") ? true : states.includes("mismatch") ? false : null;
  const shown = (["matched", "source-gone", "mismatch", "unknown"] as const).map((st) => judged[states.indexOf(st)]).find(Boolean);
  const shownUp = shown ? upstreams.get(shown.manifest_hash)! : null;
  const witness: EntryWitness | null =
    shown && shownUp
      ? {
          manifestHash: shown.manifest_hash,
          upstream: `${shownUp.source}:${shownUp.repo}@${shownUp.revision}`,
          state: upstreamState(shown),
          witnessedAt: shown.witnessed_at ?? null,
          ...(shown.witness_reason ? { reason: shown.witness_reason } : {}),
          ...(shown.upstream_license ? { sourceLicense: shown.upstream_license, licenseDiffers: !sameLicense(shown.upstream_license, named.license) } : {}),
          ...(shown.upstream_gated != null ? { sourceGated: shown.upstream_gated === 1 } : {}),
          ...(shown.upstream_base != null ? { sourceBase: readBase(shown.upstream_base) } : {}),
          ...(shown.upstream_file_type ? { sourceFileType: shown.upstream_file_type } : {}),
          // The entry shows the naming manifest's pinned text: the finding is reported only when it is about that manifest.
          ...(shown.license_text_ok != null && shown.manifest_hash === named.manifest_hash ? { licenseTextAtSource: shown.license_text_ok === 1 } : {}),
        }
      : null;
  const blobs = requiredBlobs(db, filesId);
  // The upstream to fall back to: the naming manifest's, else one a later manifest added (one the
  // witness confirmed first). It only says where the same files can be fetched; the name and
  // licence still come from the naming manifest.
  const up =
    upstreams.get(named.manifest_hash) ??
    live.filter((r) => upstreamState(r) === "matched").map((r) => upstreams.get(r.manifest_hash)).find(Boolean) ??
    live.map((r) => upstreams.get(r.manifest_hash)).find(Boolean) ??
    null;
  const covering = seeds.proven.filter((c) => coversAll(c, blobs));
  const manifests: ManifestSummary[] = rows.map((r) => {
    const u = upstreams.get(r.manifest_hash);
    return {
      manifestHash: r.manifest_hash,
      publisher: r.publisher,
      name: r.name,
      license: r.license,
      blockNumber: r.block_number,
      logIndex: r.log_index,
      revoked: revoked.has(r.manifest_hash),
      attesters: (byManifest.get(r.manifest_hash) ?? []).filter((a) => a !== r.publisher),
      ...(u
        ? {
            upstream: `${u.source}:${u.repo}@${u.revision}`,
            upstreamVerified: upstreamState(r) === "matched" ? true : upstreamState(r) === "mismatch" ? false : null,
            upstreamState: upstreamState(r),
            witnessedAt: r.witnessed_at ?? null,
            ...(r.witness_reason ? { upstreamReason: r.witness_reason } : {}),
            ...(r.upstream_license ? { sourceLicense: r.upstream_license } : {}),
            ...(r.upstream_gated != null ? { sourceGated: r.upstream_gated === 1 } : {}),
          }
        : {}),
      ...(r.tx_hash ? { txHash: r.tx_hash, sender: r.sender ?? "" } : {}),
      blockTime: r.block_time ?? null,
    };
  });
  // The proof is the transaction of the manifest the entry is named by: the earliest manifest
  // that still stands, i.e. the initial submission of the name and licence shown.
  const proof: CatalogProof | null = named.tx_hash
    ? {
        manifestHash: named.manifest_hash,
        txHash: named.tx_hash,
        blockNumber: named.block_number,
        blockTime: named.block_time ?? null,
        publisher: named.publisher,
        sender: named.sender ?? "",
      }
    : null;
  const seeders = covering.filter((c) => seeds.passed.has(`${c.address}|${c.endpoint}`)).length;
  return {
    filesId: named.files_id,
    name: named.name,
    kind: namedManifest.body.kind,
    license: named.license,
    licenseRedistributable: licenseIsRedistributable(named.license),
    licenseTerms: licenseTerms(named.license),
    ...(namedManifest.body.licenseFile ? { licenseFile: namedManifest.body.licenseFile } : {}),
    totalSize: namedManifest.body.files.reduce((n, f) => n + f.size, 0),
    manifestHash: named.manifest_hash,
    publishers,
    attesters,
    upstreamVerified,
    ...(up ? { upstream: `${up.source}:${up.repo}` } : {}),
    ...(witness ? { witness } : {}),
    seeders,
    claimedSeeders: covering.length - seeders,
    publicSeeders: publicSeedersOf(withAliases(blobs, seeds.aliasKeys), seeds.publicPassed),
    manifests,
    publishersDisagree: new Set(rows.map((r) => `${r.name}\u0000${r.license}`)).size > 1,
    revoked: live.length === 0,
    ...(proof ? { proof } : {}),
  };
}

/** Upstream-verified first, then seeders that passed a check (this network's and other clients'), then name. Never attester count. */
export function rankCatalog(entries: CatalogEntry[]): CatalogEntry[] {
  const up = (e: CatalogEntry) => (e.revoked ? -1 : e.upstreamVerified === true ? 1 : 0);
  const seeded = (e: CatalogEntry) => e.seeders + (e.publicSeeders ?? 0);
  return [...entries].sort((a, b) => up(b) - up(a) || seeded(b) - seeded(a) || a.name.localeCompare(b.name) || a.filesId.localeCompare(b.filesId));
}

export function catalog(db: IndexerDb, seeds: SeedState, q?: string): CatalogEntry[] {
  const needle = q?.trim().toLowerCase();
  const out: CatalogEntry[] = [];
  for (const filesId of db.allFilesIds()) {
    const e = buildEntry(db, filesId, seeds);
    if (!e) continue;
    const names = e.manifests?.map((m) => m.name) ?? [e.name];
    if (needle && ![...names, e.filesId, e.license, ...e.publishers].some((s) => s.toLowerCase().includes(needle))) continue;
    out.push(e);
  }
  return rankCatalog(out);
}

export function modelDetail(db: IndexerDb, filesId: string, seeds: SeedState): ModelDetail | undefined {
  const entry = buildEntry(db, filesId, seeds);
  if (!entry) return undefined;
  const manifests = db.manifestsFor(filesId).map((r) => JSON.parse(r.json) as SignedManifest);
  const revocations = db.revocationsFor(filesId).map((r) => JSON.parse(r.json) as SignedRevocation);
  const blobs = requiredBlobs(db, filesId);
  const allHashes = new Set([...blobs.values()].flatMap((s) => [...s]));
  // Only proven endpoints are handed out: the indexer never sends downloaders to an address
  // whose owner didn't prove they run a seeder there. The wallet stays out of it (and so do
  // exact times, which /challenges could be matched against): an endpoint is never paired
  // with an address in public. One row per endpoint.
  const byEndpoint = new Map<string, SeederView>();
  for (const c of seeds.proven) {
    const infohashes = c.infohashes.filter((h) => allHashes.has(h));
    if (!infohashes.length) continue;
    const passed = seeds.passed.has(`${c.address}|${c.endpoint}`);
    const have = byEndpoint.get(c.endpoint);
    if (have) {
      have.infohashes = [...new Set([...have.infohashes, ...infohashes])];
      have.passed = have.passed || passed;
    } else byEndpoint.set(c.endpoint, { endpoint: c.endpoint, infohashes, passed });
  }
  const seeders = [...byEndpoint.values()].sort((a, b) => Number(b.passed) - Number(a.passed) || a.endpoint.localeCompare(b.endpoint));
  // Other torrents that hold these files: a download may fetch a file from their swarms too (checked against its SHA-256 as always).
  const aliases: AliasView[] = db
    .aliases(ACTIVE_ALIAS_STATES)
    .filter((a) => blobs.has(a.sha256))
    .map((a) => ({ sha256: a.sha256, infohash: a.infohash, fileIndex: a.file_index, verified: a.state === "root" ? "root" : "pieces" }));
  return { entry, manifests, revocations, onChain: onChainFor(db, filesId), seeders, torrents: db.storedTorrents([...allHashes]), ...(aliases.length ? { aliases } : {}) };
}

/** Transactions, blocks and times of a model's manifests, vouches (not the publisher's own) and revocations. */
export function onChainFor(db: IndexerDb, filesId: string): ModelOnChain {
  const rows = db.manifestsFor(filesId);
  const publisherOf = new Map(rows.map((r) => [r.manifest_hash, r.publisher]));
  const ref = (r: { tx_hash?: string | null; block_number: number; block_time?: number | null; sender?: string | null }) => ({
    txHash: r.tx_hash!,
    blockNumber: r.block_number,
    blockTime: r.block_time ?? null,
    sender: r.sender ?? "",
  });
  return {
    manifests: rows.filter((r) => r.tx_hash).map((r) => ({ manifestHash: r.manifest_hash, publisher: r.publisher, ...ref(r) })),
    vouches: db
      .attestationsFor(filesId)
      .filter((a) => a.attester !== publisherOf.get(a.manifest_hash))
      .map((a) => ({
        manifestHash: a.manifest_hash,
        attester: a.attester,
        blockNumber: a.block_number,
        blockTime: a.block_time ?? null,
        ...(a.tx_hash ? { txHash: a.tx_hash } : {}),
      })),
    revocations: db
      .revocationsFor(filesId)
      .filter((r) => r.tx_hash)
      .map((r) => ({ manifestHash: r.manifest_hash, publisher: r.publisher, ...ref(r) })),
  };
}

/** Every manifest that contains a file with this SHA-256. */
export function filesBySha(db: IndexerDb, sha256: string): FileMatch[] {
  const out: FileMatch[] = [];
  const revokedByFiles = new Map<string, Set<string>>();
  for (const r of db.filesBySha(sha256)) {
    const row = db.manifestRow(r.manifest_hash);
    if (!row) continue;
    const m = JSON.parse(row.json) as SignedManifest;
    let revoked = revokedByFiles.get(r.files_id);
    if (!revoked) revokedByFiles.set(r.files_id, (revoked = db.revokedHashes(r.files_id)));
    const up = upstreamOf(m.body);
    out.push({
      sha256,
      filesId: r.files_id,
      manifestHash: r.manifest_hash,
      name: row.name,
      kind: m.body.kind,
      publisher: row.publisher,
      path: r.path,
      ...(up ? { upstream: `${up.source}:${up.repo}@${up.revision}` } : {}),
      revoked: revoked.has(r.manifest_hash),
    });
  }
  return out;
}

/** The stored base model of a source ("-" for none), read back defensively: it came from somebody's model card. */
function readBase(stored: string): NonNullable<EntryWitness["sourceBase"]> | null {
  if (stored === "-") return null;
  try {
    const v = JSON.parse(stored) as { repo?: unknown; relation?: unknown };
    if (typeof v.repo !== "string" || !/^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(v.repo)) return null;
    const relation = (["quantized", "finetune", "merge", "adapter"] as const).find((r) => r === v.relation) ?? null;
    return { repo: v.repo, relation };
  } catch {
    return null;
  }
}
