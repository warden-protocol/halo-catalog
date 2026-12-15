import { MAX_EXTERNAL_TORRENT_BYTES } from "../external.js";
import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, isIP, type AddressInfo } from "node:net";
import { TORRENT_CONTENT_TYPE } from "../api.js";
import type { SignedSeedClaim } from "../protocol.js";
import { HttpError } from "./errors.js";
import type { Indexer } from "./index.js";
import { CATALOG_PAGE, wantsHtml } from "./page.js";
import { catalog, filesBySha, modelDetail } from "./views.js";

const LOGO_DIR = new URL("../logos/", import.meta.url);
const logos = new Map<string, Buffer | null>();
/** "qwen.svg" from the logos that ship with the indexer (src/logos), or null. Only names of that exact shape are looked up. */
function logoFile(name: string): Buffer | null {
  if (!/^[a-z0-9]{1,32}\.svg$/.test(name)) return null;
  if (!logos.has(name)) {
    let file: Buffer | null = null;
    try {
      // One-colour logos take the text colour in the app; an image can't, so they get the page's ink.
      file = Buffer.from(readFileSync(new URL(name, LOGO_DIR), "utf8").replaceAll("currentColor", "#08090f"));
    } catch {
      // Not one of ours.
    }
    logos.set(name, file);
  }
  return logos.get(name) ?? null;
}

const MAX_JSON_BYTES = 64 * 1024;
const MAX_TORRENT_BYTES = 2 * 1024 * 1024;

function send(res: ServerResponse, status: number, body: unknown, contentType = "application/json", extra: Record<string, string> = {}): void {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": payload.length,
    "access-control-allow-origin": "*",
    ...extra,
  });
  res.end(payload);
}

// ── Rate limiting ────────────────────────────────────────────────────────────

/** A token bucket: `burst` requests at once, refilled at `perSecond`. */
export interface Bucket {
  burst: number;
  perSecond: number;
}

export interface RateLimits {
  /** POST /seeds, POST /torrents. */
  write: Bucket;
  /** GET /reach: the indexer opens a TCP connection back to the caller. */
  probe: Bucket;
  /** Everything else. */
  read: Bucket;
  /** GET /snapshot: the whole catalog in one answer. */
  snapshot: Bucket;
}

export const DEFAULT_RATE_LIMITS: RateLimits = {
  write: { burst: 20, perSecond: 1 / 3 },
  probe: { burst: 4, perSecond: 1 / 15 },
  read: { burst: 240, perSecond: 20 },
  snapshot: { burst: 3, perSecond: 1 / 60 },
};

const MAX_TRACKED_IPS = 50_000;

/** Per-IP token buckets, one set per request class. Memory is bounded: idle and excess entries are dropped. */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private limits: RateLimits,
    private nowMs: () => number = Date.now,
  ) {}

  /** Take one token. Returns 0 when allowed, otherwise the seconds until the next token. */
  take(ip: string, cls: keyof RateLimits): number {
    const { burst, perSecond } = this.limits[cls];
    const key = `${cls}|${ip}`;
    const now = this.nowMs();
    const b = this.buckets.get(key) ?? { tokens: burst, at: now };
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * perSecond);
    b.at = now;
    this.buckets.delete(key); // re-insert: Map order is least recently used first
    if (b.tokens < 1) {
      this.buckets.set(key, b);
      return Math.max(1, Math.ceil((1 - b.tokens) / perSecond));
    }
    b.tokens -= 1;
    this.buckets.set(key, b);
    if (this.buckets.size > MAX_TRACKED_IPS) {
      for (const k of this.buckets.keys()) {
        this.buckets.delete(k);
        if (this.buckets.size <= MAX_TRACKED_IPS * 0.9) break;
      }
    }
    return 0;
  }
}

function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"] ?? 0);
    if (declared > limit) {
      reject(new HttpError(413, `body exceeds ${limit} bytes`));
      req.resume();
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) {
        reject(new HttpError(413, `body exceeds ${limit} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

export const PROXY_SECRET_HEADER = "x-halo-proxy-secret";
export const PROXY_CLIENT_IP_HEADER = "x-halo-client-ip";

function sameSecret(given: string, expected: string): boolean {
  // Hash both so the comparison is constant-time whatever the lengths.
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * The caller's public IP.
 * - Behind a trusted gateway (e.g. a Cloudflare Worker) that knows `proxySecret`: when the
 *   request carries x-halo-proxy-secret equal to it, x-halo-client-ip is the caller (if it is a
 *   valid IP address). Without the secret both headers are ignored entirely.
 * - Only when the operator says so (--trust-proxy-headers): a request arriving from loopback
 *   came through a local reverse proxy (e.g. a Cloudflare tunnel), so CF-Connecting-IP (or the
 *   first X-Forwarded-For entry) is used. That proxy MUST overwrite those headers itself;
 *   one that passes a client's own header through lets every caller pick its IP. Off by
 *   default: any local process (or a proxy that appends) could otherwise forge the caller.
 * - From anywhere else the headers are ignored, so they can't be spoofed.
 */
export function observedIp(req: IncomingMessage, proxySecret?: string, trustProxyHeaders = false): string {
  if (proxySecret) {
    const given = req.headers[PROXY_SECRET_HEADER];
    const ip = req.headers[PROXY_CLIENT_IP_HEADER];
    if (typeof given === "string" && sameSecret(given, proxySecret) && typeof ip === "string") {
      const v = ip.trim().replace(/^::ffff:(?=\d+\.)/i, "");
      if (isIP(v)) return v;
    }
  }
  const remote = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  if (trustProxyHeaders && (remote === "127.0.0.1" || remote === "::1")) {
    const fwd = req.headers["cf-connecting-ip"] ?? String(req.headers["x-forwarded-for"] ?? "").split(",")[0];
    const ip = String(fwd ?? "").trim();
    if (isIP(ip)) return ip;
  }
  return remote;
}

/** Can a TCP connection be opened to host:port? Used only against the caller's own IP. */
function tcpReachable(host: string, port: number, timeoutMs = 4000): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = connect({ host, port });
    const done = (ok: boolean) => {
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
  });
}

const API_INDEX = ["/health", "/catalog?q=", "/models/:filesId", "/files/:sha256", "/fingerprint?block=", "/torrents/:infohash", "/aliases", "/challenges?limit=", "/snapshot"];

/**
 * The catalog snapshot (src/snapshot.ts): JSON lines, built once per synced block and streamed
 * from that copy with backpressure. Its SHA-256 is the ETag and the x-halo-snapshot-sha256 header.
 */
function sendSnapshot(ix: Indexer, req: IncomingMessage, res: ServerResponse, head: boolean): void {
  const snap = ix.snapshot();
  const etag = `"${snap.sha256}"`;
  const headers = {
    "content-type": "application/x-ndjson; charset=utf-8",
    "access-control-allow-origin": "*",
    "access-control-expose-headers": "x-halo-snapshot-sha256, x-halo-snapshot-block",
    "cache-control": "public, max-age=60",
    etag,
    "x-halo-snapshot-sha256": snap.sha256,
    "x-halo-snapshot-block": String(snap.block),
    "content-disposition": `attachment; filename="halo-catalog-${ix.chainId}-${snap.block}.jsonl"`,
  };
  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  res.writeHead(200, { ...headers, "content-length": snap.bytes.length });
  if (head) {
    res.end();
    return;
  }
  const CHUNK = 256 * 1024;
  let off = 0;
  const pump = () => {
    while (off < snap.bytes.length) {
      const ok = res.write(snap.bytes.subarray(off, off + CHUNK));
      off += CHUNK;
      if (!ok) {
        res.once("drain", pump);
        return;
      }
    }
    res.end();
  };
  pump();
}

/** Distinct wallets with a proven endpoint whose latest challenge in the seeder window passed. */
function seedersOnline(ix: Indexer): number {
  const { proven, passed } = ix.seedState();
  return new Set(proven.filter((c) => passed.has(`${c.address}|${c.endpoint}`)).map((c) => c.address.toLowerCase())).size;
}

/** Distinct networks of other BitTorrent clients whose latest piece check in the seeder window passed. */
function publicSeedersOnline(ix: Indexer): number {
  return new Set([...(ix.seedState().publicPassed ?? new Map<string, Set<string>>()).values()].flatMap((s) => [...s])).size;
}

/** The static catalog page, with its CSP and a conditional-GET short cut. */
function sendPage(req: IncomingMessage, res: ServerResponse, head: boolean): void {
  const { body, etag, headers } = CATALOG_PAGE;
  const inm = req.headers["if-none-match"];
  if (typeof inm === "string" && inm.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) {
    const { "content-type": _ct, ...rest } = headers;
    res.writeHead(304, rest);
    res.end();
    return;
  }
  res.writeHead(200, { ...headers, "content-length": body.length });
  res.end(head ? undefined : body);
}

interface HttpContext {
  limiter: RateLimiter;
  proxySecret?: string;
  trustProxyHeaders: boolean;
}

async function route(ix: Indexer, ctx: HttpContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://indexer");
  const parts = url.pathname.split("/").filter(Boolean);
  // HEAD is GET without the body on every route (Node drops the body itself and keeps the headers).
  const head = req.method === "HEAD";
  const method = head ? "GET" : (req.method ?? "GET");
  const callerIp = observedIp(req, ctx.proxySecret, ctx.trustProxyHeaders);
  const cls: keyof RateLimits = method === "POST" ? "write" : url.pathname === "/reach" ? "probe" : url.pathname === "/snapshot" ? "snapshot" : "read";
  if (method !== "OPTIONS") {
    const wait = ctx.limiter.take(callerIp, cls);
    if (wait > 0) {
      req.resume();
      return send(res, 429, { error: "too many requests; slow down" }, "application/json", { "retry-after": String(wait) });
    }
  }

  if (method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
      "access-control-allow-headers": "content-type",
      "access-control-max-age": "86400",
    });
    res.end();
    return;
  }

  // The public catalog page (HTML): "/" and "/m/<filesId>". Every other path stays JSON.
  if (method === "GET" && (url.pathname === "/" || (parts[0] === "m" && parts.length === 2))) {
    const accept = req.headers.accept;
    if (url.pathname === "/" && !wantsHtml(accept) && /application\/json/i.test(accept ?? "")) {
      return send(res, 200, { name: "halo-models indexer", catalogPage: "/", endpoints: ix.config.points ? [...API_INDEX, "/points"] : API_INDEX }, "application/json", { vary: "Accept" });
    }
    return sendPage(req, res, head);
  }
  // Logos for the catalog page: a fixed set of files that ship with the indexer, never anything from the catalog.
  if (method === "GET" && parts[0] === "logo" && parts.length === 2) {
    const logo = logoFile(parts[1]!);
    if (!logo) throw new HttpError(404, "no such logo");
    return send(res, 200, logo, "image/svg+xml", { "cache-control": "public, max-age=86400", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" });
  }
  if (method === "GET" && url.pathname === "/snapshot") {
    return sendSnapshot(ix, req, res, head);
  }
  if (method === "GET" && url.pathname === "/whoami") {
    return send(res, 200, { ip: callerIp });
  }
  if (method === "GET" && url.pathname === "/reach") {
    // Probes only the caller's own address, so the indexer can't be used to scan others.
    const port = Number(url.searchParams.get("port"));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, "bad port");
    return send(res, 200, { ip: callerIp, port, reachable: await tcpReachable(callerIp, port) });
  }
  if (method === "GET" && url.pathname === "/health") {
    const fp = ix.fingerprint();
    return send(res, 200, {
      ok: true,
      registry: ix.registry,
      chainId: ix.chainId,
      syncedBlock: ix.syncedBlock(),
      confirmations: ix.confirmations,
      finality: ix.finalityVia ?? ix.finality,
      blockSeconds: ix.blockSeconds,
      fingerprint: fp.fingerprint,
      fingerprintBlock: fp.block,
      seedersOnline: seedersOnline(ix),
      publicSeedersOnline: publicSeedersOnline(ix),
      skippedEvents: ix.db.skippedEvents(),
      fromBlock: ix.fromBlock,
      ...(ix.snapshotOrigin() ? { snapshot: ix.snapshotOrigin() } : {}),
    });
  }
  if (method === "GET" && url.pathname === "/fingerprint") {
    const block = Number(url.searchParams.get("block") ?? ix.syncedBlock());
    if (!Number.isSafeInteger(block) || block < 0) throw new HttpError(400, "bad block");
    if (block > ix.syncedBlock()) throw new HttpError(409, `not synced to block ${block} yet (at ${ix.syncedBlock()})`);
    return send(res, 200, ix.fingerprint(block));
  }
  if (method === "GET" && url.pathname === "/catalog") {
    return send(res, 200, catalog(ix.db, ix.seedState(), url.searchParams.get("q")?.slice(0, 200) ?? undefined));
  }
  if (method === "GET" && parts[0] === "files" && parts.length === 2) {
    const sha = parts[1]!.toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha)) throw new HttpError(400, "bad sha256");
    return send(res, 200, filesBySha(ix.db, sha));
  }
  if (method === "GET" && parts[0] === "models" && parts.length === 2) {
    const filesId = parts[1]!.toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(filesId)) throw new HttpError(400, "bad filesId");
    // A browser opening an API link gets the model page; JSON clients (no Accept, */* or
    // application/json) are unaffected.
    if (wantsHtml(req.headers.accept)) {
      res.writeHead(303, { location: `../m/${filesId}`, vary: "Accept", "content-length": 0 });
      res.end();
      return;
    }
    const detail = modelDetail(ix.db, filesId, ix.seedState());
    if (!detail) throw new HttpError(404, "unknown model");
    return send(res, 200, detail, "application/json", { vary: "Accept" });
  }
  if (method === "GET" && parts[0] === "torrents" && parts.length === 2) {
    const infohash = parts[1]!.toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(infohash)) throw new HttpError(400, "bad infohash");
    // A catalog torrent, else a usable alias (a torrent made elsewhere that holds a catalog file).
    const bytes = ix.db.getTorrent(infohash) ?? ix.usableAliasTorrent(infohash);
    if (!bytes) throw new HttpError(404, "unknown torrent");
    // The name is the infohash (already checked to be 40 hex characters): nothing from a manifest reaches the header.
    return send(res, 200, bytes, TORRENT_CONTENT_TYPE, { "content-disposition": `attachment; filename="${infohash}.torrent"` });
  }
  if (method === "POST" && url.pathname === "/torrents") {
    const body = await readBody(req, MAX_TORRENT_BYTES);
    return send(res, 200, { infohash: await ix.addTorrent(body, callerIp) });
  }
  if (method === "POST" && url.pathname === "/aliases") {
    const body = await readBody(req, MAX_EXTERNAL_TORRENT_BYTES);
    return send(res, 200, await ix.addAlias(body, callerIp));
  }
  if (method === "POST" && url.pathname === "/seeds") {
    const body = await readBody(req, MAX_JSON_BYTES);
    let claim: SignedSeedClaim;
    try {
      claim = JSON.parse(body.toString("utf8")) as SignedSeedClaim;
    } catch {
      throw new HttpError(400, "body is not JSON");
    }
    return send(res, 200, ix.addSeedClaim(claim, callerIp));
  }
  // Off unless the indexer was started with the developer option; otherwise it is just an unknown path.
  if (method === "GET" && url.pathname === "/points" && ix.config.points) {
    return send(res, 200, ix.db.points());
  }
  if (method === "GET" && url.pathname === "/challenges") {
    const n = Number(url.searchParams.get("limit") ?? 50);
    const limit = Number.isFinite(n) ? Math.min(500, Math.max(1, Math.floor(n))) : 50;
    return send(res, 200, ix.db.publicChallenges(limit));
  }
  throw new HttpError(404, "not found");
}

export async function startHttp(
  ix: Indexer,
  host: string,
  port: number,
  opts: { rateLimits?: Partial<RateLimits>; proxySecret?: string; trustProxyHeaders?: boolean } = {},
): Promise<{ url: string; close(): Promise<void> }> {
  const ctx: HttpContext = { limiter: new RateLimiter({ ...DEFAULT_RATE_LIMITS, ...opts.rateLimits }), proxySecret: opts.proxySecret || undefined, trustProxyHeaders: opts.trustProxyHeaders === true };
  const server = createServer((req, res) => {
    route(ix, ctx, req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      // Method and path only: never headers (the proxy secret travels in one).
      ix.log(`http ${req.method} ${(req.url ?? "").split("?")[0]} failed: ${(err as Error).message}`);
      send(res, 500, { error: "internal error" });
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.maxHeadersCount = 64;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  const h = addr.family === "IPv6" ? `[${addr.address}]` : addr.address;
  return {
    url: `http://${h}:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
