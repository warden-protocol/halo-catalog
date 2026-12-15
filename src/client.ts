import type { SignedManifest, SignedRevocation } from "./manifest.js";
import type { SignedSeedClaim } from "./protocol.js";
import {
  TORRENT_CONTENT_TYPE,
  type CatalogEntry,
  type PublicChallenge,
  type FileMatch,
  type Health,
  type ModelDetail,
  type ModelOnChain,
  type PointsRow,
  type SeederView,
  type AliasView,
} from "./api.js";

/**
 * Client for one or more indexers (see api.ts). Nothing an indexer returns is trusted:
 * callers re-verify manifests and file hashes. With several indexers:
 *   - catalog and model detail are queried on all and merged,
 *   - other GETs return the first success,
 *   - POSTs go to all and succeed if at least one indexer accepted.
 */

export type { Health } from "./api.js";

export interface PostResult<T> {
  url: string;
  ok: boolean;
  value?: T;
  error?: string;
}

export class IndexerError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface IndexerApi {
  readonly urls: string[];
  health(): Promise<Array<PostResult<Health>>>;
  catalog(q?: string): Promise<CatalogEntry[]>;
  model(filesId: string): Promise<ModelDetail | null>;
  torrent(infohash: string): Promise<Buffer | null>;
  postTorrent(torrent: Buffer): Promise<Array<PostResult<{ infohash: string }>>>;
  postSeeds(claim: SignedSeedClaim, tokenFor?: (indexerUrl: string) => string | undefined): Promise<Array<PostResult<{ accepted: string[]; rejected: string[] }>>>;
  points(): Promise<PointsRow[]>;
  challenges(limit?: number): Promise<PublicChallenge[]>;
  /** Manifests containing a file, merged from every indexer. */
  files(sha256: string): Promise<FileMatch[]>;
}

/** No indexer at all (pull --manifest with everything offline): lookups find nothing, posts go nowhere. */
export function offlineIndexer(): IndexerApi {
  return {
    urls: [],
    health: async () => [],
    catalog: async () => [],
    model: async () => null,
    torrent: async () => null,
    postTorrent: async () => [],
    postSeeds: async () => [],
    points: async () => [],
    challenges: async () => [],
    files: async () => [],
  };
}

export function normalizeIndexerUrls(urls: string | string[] | undefined): string[] {
  const list = (Array.isArray(urls) ? urls : urls ? [urls] : (process.env.HALO_MODELS_INDEXERS ?? "").split(","))
    .flatMap((u) => u.split(","))
    .map((u) => u.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return [...new Set(list)];
}

export class IndexerClient implements IndexerApi {
  readonly urls: string[];

  constructor(
    urls: string | string[] | undefined,
    private timeoutMs = 15_000,
  ) {
    this.urls = normalizeIndexerUrls(urls);
    if (this.urls.length === 0) throw new Error("no indexer: pass --indexer <url> or set HALO_MODELS_INDEXERS");
  }

  private async req(base: string, path: string, init: RequestInit = {}): Promise<Response> {
    const res = await fetch(base + path, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new IndexerError(`${base}${path}: HTTP ${res.status}${text ? ` ${text.slice(0, 200)}` : ""}`, res.status);
    }
    return res;
  }

  private async json<T>(base: string, path: string, init?: RequestInit): Promise<T> {
    return (await (await this.req(base, path, init)).json()) as T;
  }

  /** Run on every indexer in parallel. */
  private async all<T>(fn: (base: string) => Promise<T>): Promise<Array<PostResult<T>>> {
    return Promise.all(
      this.urls.map(async (url) => {
        try {
          return { url, ok: true, value: await fn(url) };
        } catch (err) {
          return { url, ok: false, error: (err as Error).message };
        }
      }),
    );
  }

  /** First indexer that answers; `null` from fn (e.g. 404) moves on to the next. */
  private async first<T>(fn: (base: string) => Promise<T | null>): Promise<T | null> {
    const errors: string[] = [];
    for (const url of this.urls) {
      try {
        const v = await fn(url);
        if (v !== null) return v;
      } catch (err) {
        errors.push((err as Error).message);
      }
    }
    if (errors.length === this.urls.length) throw new IndexerError(`all indexers failed: ${errors.join("; ")}`);
    return null;
  }

  private static okOrThrow<T>(results: Array<PostResult<T>>, what: string): Array<PostResult<T>> {
    if (!results.some((r) => r.ok)) throw new IndexerError(`${what} failed on every indexer: ${results.map((r) => r.error).join("; ")}`);
    return results;
  }

  health() {
    return this.all((b) => this.json<Health>(b, "/health"));
  }

  async catalog(q?: string): Promise<CatalogEntry[]> {
    const path = q ? `/catalog?q=${encodeURIComponent(q)}` : "/catalog";
    const results = IndexerClient.okOrThrow(await this.all((b) => this.json<CatalogEntry[]>(b, path)), "catalog");
    return mergeCatalogs(results.filter((r) => r.ok).map((r) => r.value!));
  }

  async model(filesId: string): Promise<ModelDetail | null> {
    const results = await this.all(async (b) => {
      try {
        return await this.json<ModelDetail>(b, `/models/${filesId}`);
      } catch (err) {
        if (err instanceof IndexerError && err.status === 404) return null;
        throw err;
      }
    });
    IndexerClient.okOrThrow(results, "model lookup");
    const found = results.filter((r) => r.ok && r.value).map((r) => r.value!);
    return found.length ? mergeDetails(found) : null;
  }

  torrent(infohash: string): Promise<Buffer | null> {
    return this.first(async (b) => {
      try {
        return Buffer.from(await (await this.req(b, `/torrents/${infohash}`)).arrayBuffer());
      } catch (err) {
        if (err instanceof IndexerError && err.status === 404) return null;
        throw err;
      }
    });
  }

  async postTorrent(torrent: Buffer) {
    return this.all((b) =>
      this.json<{ infohash: string }>(b, "/torrents", {
        method: "POST",
        headers: { "content-type": TORRENT_CONTENT_TYPE },
        body: new Uint8Array(torrent),
      }),
    );
  }

  /** Tie the files of a torrent made elsewhere to the catalog files they hold (POST /aliases). */
  async postAlias(torrent: Buffer) {
    return this.all((b) =>
      this.json<{ infohash: string; aliases: Array<{ fileIndex: number; sha256: string; state: string }> }>(b, "/aliases", {
        method: "POST",
        headers: { "content-type": TORRENT_CONTENT_TYPE },
        body: new Uint8Array(torrent),
      }),
    );
  }

  /** Public IP as each indexer sees this machine (the address other testers should dial). */
  whoami() {
    return this.all((b) => this.json<{ ip: string }>(b, "/whoami"));
  }

  /** Ask each indexer to open a TCP connection back to this machine's public IP on `port`. */
  reach(port: number) {
    return this.all((b) => this.json<{ ip: string; port: number; reachable: boolean }>(b, `/reach?port=${port}`));
  }

  /**
   * Post a seed claim to every indexer. `tokenFor` gives each indexer its own proof token (the
   * secret it must present when it asks this seeder for an endpoint proof); a token is only ever
   * sent to the indexer it was issued for.
   */
  async postSeeds(claim: SignedSeedClaim, tokenFor?: (indexerUrl: string) => string | undefined) {
    return this.all((b) => {
      const proofToken = tokenFor?.(b);
      return this.json<{ accepted: string[]; rejected: string[]; proof?: "proven" | "pending" | "failed" }>(b, "/seeds", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ claim: claim.claim, signature: claim.signature, ...(proofToken ? { proofToken } : {}) }),
      });
    });
  }

  async files(sha256: string): Promise<FileMatch[]> {
    const results = IndexerClient.okOrThrow(await this.all((b) => this.json<FileMatch[]>(b, `/files/${sha256}`)), "file lookup");
    const out = new Map<string, FileMatch>();
    for (const r of results) for (const m of r.value ?? []) if (!out.has(`${m.manifestHash}|${m.path}`)) out.set(`${m.manifestHash}|${m.path}`, m);
    return [...out.values()];
  }

  /** Fingerprint at a block (to compare indexers that are synced to different heights). */
  async fingerprintAt(base: string, block: number): Promise<{ block: number; fingerprint: string }> {
    return this.json(base, `/fingerprint?block=${block}`);
  }

  /** The optional developer tally. Indexers serve it only when started with --points; a 404 reads as empty. */
  async points(): Promise<PointsRow[]> {
    const rows = await this.first(async (b) => {
      try {
        return await this.json<PointsRow[]>(b, "/points");
      } catch (err) {
        if (err instanceof IndexerError && err.status === 404) return null;
        throw err;
      }
    });
    return rows ?? [];
  }

  async challenges(limit?: number): Promise<PublicChallenge[]> {
    const path = limit ? `/challenges?limit=${limit}` : "/challenges";
    return (await this.first((b) => this.json<PublicChallenge[]>(b, path))) ?? [];
  }
}

const union = (a: string[], b: string[]) => [...new Set([...a, ...b])];

/**
 * Merge catalogs from several indexers by filesId. Manifest summaries are unioned by hash, and
 * the name, licence and canonical manifest are recomputed from the union the same way every
 * indexer does (earliest manifest that isn't revoked), so the result doesn't depend on which
 * indexer answered first. Seeders: the highest count any indexer reports.
 */
export function mergeCatalogs(lists: CatalogEntry[][]): CatalogEntry[] {
  const out = new Map<string, CatalogEntry>();
  for (const list of lists) {
    for (const e of list) {
      const prev = out.get(e.filesId);
      if (!prev) {
        out.set(e.filesId, { ...e, publishers: [...e.publishers], attesters: [...e.attesters], ...(e.manifests ? { manifests: e.manifests.map((m) => ({ ...m })) } : {}) });
        continue;
      }
      if (!prev.proof && e.proof) prev.proof = { ...e.proof };
      prev.publishers = union(prev.publishers, e.publishers);
      prev.attesters = union(prev.attesters, e.attesters);
      prev.seeders = Math.max(prev.seeders, e.seeders);
      prev.claimedSeeders = Math.max(prev.claimedSeeders ?? 0, e.claimedSeeders ?? 0);
      if (e.publicSeeders !== undefined) prev.publicSeeders = Math.max(prev.publicSeeders ?? 0, e.publicSeeders);
      prev.upstreamVerified =
        prev.upstreamVerified === true || e.upstreamVerified === true
          ? true
          : prev.upstreamVerified === false || e.upstreamVerified === false
            ? false
            : null;
      if (e.manifests) {
        const byHash = new Map((prev.manifests ?? []).map((m) => [m.manifestHash, m]));
        for (const m of e.manifests) {
          const have = byHash.get(m.manifestHash);
          if (!have) byHash.set(m.manifestHash, { ...m });
          else {
            have.attesters = union(have.attesters, m.attesters);
            have.revoked = have.revoked || m.revoked;
            // On-chain position: whichever indexer knows it (it's the same transaction for everyone).
            if (!have.txHash && m.txHash) Object.assign(have, { txHash: m.txHash, sender: m.sender });
            if (have.blockTime == null && m.blockTime != null) have.blockTime = m.blockTime;
          }
        }
        prev.manifests = [...byHash.values()].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
      }
    }
  }
  for (const e of out.values()) {
    if (!e.manifests?.length) continue;
    const live = e.manifests.filter((m) => !m.revoked);
    const named = live[0] ?? e.manifests[0]!;
    e.name = named.name;
    e.license = named.license;
    e.manifestHash = named.manifestHash;
    e.revoked = live.length === 0;
    e.publishersDisagree = new Set(e.manifests.map((m) => `${m.name}\u0000${m.license}`)).size > 1;
    // The proof follows the naming manifest.
    if (named.txHash) {
      e.proof = { manifestHash: named.manifestHash, txHash: named.txHash, blockNumber: named.blockNumber, blockTime: named.blockTime ?? e.proof?.blockTime ?? null, publisher: named.publisher, sender: named.sender ?? "" };
    } else if (e.proof && e.proof.manifestHash !== named.manifestHash) {
      delete e.proof;
    }
  }
  return [...out.values()];
}

export function mergeDetails(details: ModelDetail[]): ModelDetail {
  const [first, ...rest] = details;
  const manifests = new Map<string, SignedManifest>();
  const revocations = new Map<string, SignedRevocation>();
  const seeders = new Map<string, SeederView>();
  let torrents: string[] = [];
  const aliases = new Map<string, AliasView>();
  for (const d of details) {
    for (const a of d.aliases ?? []) {
      const k = `${a.infohash}:${a.fileIndex}:${a.sha256}`;
      // Root first: the stronger reason wins.
      if (!aliases.has(k) || a.verified === "root") aliases.set(k, { ...a });
    }
    for (const m of d.manifests) if (!manifests.has(m.manifestHash)) manifests.set(m.manifestHash, m);
    for (const r of d.revocations ?? []) if (!revocations.has(r.manifestHash)) revocations.set(r.manifestHash, r);
    // By endpoint (newer indexers don't say whose it is); an older indexer's address is dropped.
    for (const s of d.seeders) {
      const prev = seeders.get(s.endpoint);
      const passed = s.passed ?? (typeof s.passedAt === "number" && s.passedAt > 0);
      seeders.set(s.endpoint, {
        endpoint: s.endpoint,
        infohashes: union(prev?.infohashes ?? [], s.infohashes),
        passed: (prev?.passed ?? false) || passed,
      });
    }
    torrents = union(torrents, d.torrents);
  }
  const entry = mergeCatalogs([[first!.entry], ...rest.map((d) => [d.entry])])[0]!;
  const onChain = mergeOnChain(details.map((d) => d.onChain).filter((o): o is ModelOnChain => !!o));
  return {
    entry,
    manifests: [...manifests.values()],
    revocations: [...revocations.values()],
    ...(onChain ? { onChain } : {}),
    seeders: [...seeders.values()],
    torrents,
    ...(aliases.size ? { aliases: [...aliases.values()] } : {}),
  };
}

/** Union of several indexers' on-chain listings (by manifest, vouch or revocation), keeping known times. */
function mergeOnChain(list: ModelOnChain[]): ModelOnChain | null {
  if (!list.length) return null;
  const byKey = <T extends { blockNumber: number; blockTime: number | null; txHash?: string }>(items: T[], key: (x: T) => string): T[] => {
    const out = new Map<string, T>();
    for (const x of items) {
      const k = key(x);
      const have = out.get(k);
      if (!have) out.set(k, { ...x });
      else {
        if (have.blockTime == null && x.blockTime != null) have.blockTime = x.blockTime;
        if (!have.txHash && x.txHash) have.txHash = x.txHash;
      }
    }
    return [...out.values()].sort((a, b) => a.blockNumber - b.blockNumber);
  };
  return {
    manifests: byKey(list.flatMap((o) => o.manifests ?? []), (m) => m.manifestHash.toLowerCase()),
    vouches: byKey(list.flatMap((o) => o.vouches ?? []), (v) => `${v.manifestHash.toLowerCase()}|${v.attester.toLowerCase()}`),
    revocations: byKey(list.flatMap((o) => o.revocations ?? []), (r) => r.manifestHash.toLowerCase()),
  };
}
