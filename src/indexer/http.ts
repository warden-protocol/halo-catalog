import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, isIP, type AddressInfo } from "node:net";
import { TORRENT_CONTENT_TYPE } from "../api.js";
import type { SignedSeedClaim } from "../protocol.js";
import { HttpError } from "./errors.js";
import type { Indexer } from "./index.js";
import { catalog, modelDetail } from "./views.js";

const MAX_JSON_BYTES = 64 * 1024;
const MAX_TORRENT_BYTES = 2 * 1024 * 1024;

function send(res: ServerResponse, status: number, body: unknown, contentType = "application/json"): void {
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": contentType,
    "content-length": payload.length,
    "access-control-allow-origin": "*",
  });
  res.end(payload);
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

/**
 * The caller's public IP. A request arriving from loopback came through a local
 * reverse proxy (e.g. a Cloudflare tunnel), so the proxy's client-IP header is used;
 * from anywhere else the header is ignored, so it can't be spoofed.
 */
export function observedIp(req: IncomingMessage): string {
  const remote = (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
  if (remote === "127.0.0.1" || remote === "::1") {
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

async function route(ix: Indexer, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://indexer");
  const parts = url.pathname.split("/").filter(Boolean);
  const method = req.method ?? "GET";

  if (method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type",
      "access-control-max-age": "86400",
    });
    res.end();
    return;
  }

  if (method === "GET" && url.pathname === "/whoami") {
    return send(res, 200, { ip: observedIp(req) });
  }
  if (method === "GET" && url.pathname === "/reach") {
    // Probes only the caller's own address, so the indexer can't be used to scan others.
    const port = Number(url.searchParams.get("port"));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new HttpError(400, "bad port");
    const ip = observedIp(req);
    return send(res, 200, { ip, port, reachable: await tcpReachable(ip, port) });
  }
  if (method === "GET" && url.pathname === "/health") {
    return send(res, 200, { ok: true, registry: ix.registry, chainId: ix.chainId, syncedBlock: ix.syncedBlock() });
  }
  if (method === "GET" && url.pathname === "/catalog") {
    return send(res, 200, catalog(ix.db, ix.liveClaims(), url.searchParams.get("q") ?? undefined));
  }
  if (method === "GET" && parts[0] === "models" && parts.length === 2) {
    const filesId = parts[1]!.toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(filesId)) throw new HttpError(400, "bad filesId");
    const detail = modelDetail(ix.db, filesId, ix.liveClaims());
    if (!detail) throw new HttpError(404, "unknown model");
    return send(res, 200, detail);
  }
  if (method === "GET" && parts[0] === "torrents" && parts.length === 2) {
    const infohash = parts[1]!.toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(infohash)) throw new HttpError(400, "bad infohash");
    const bytes = ix.db.getTorrent(infohash);
    if (!bytes) throw new HttpError(404, "unknown torrent");
    return send(res, 200, bytes, TORRENT_CONTENT_TYPE);
  }
  if (method === "POST" && url.pathname === "/torrents") {
    const body = await readBody(req, MAX_TORRENT_BYTES);
    return send(res, 200, { infohash: await ix.addTorrent(body) });
  }
  if (method === "POST" && url.pathname === "/seeds") {
    const body = await readBody(req, MAX_JSON_BYTES);
    let claim: SignedSeedClaim;
    try {
      claim = JSON.parse(body.toString("utf8")) as SignedSeedClaim;
    } catch {
      throw new HttpError(400, "body is not JSON");
    }
    return send(res, 200, ix.addSeedClaim(claim));
  }
  if (method === "GET" && url.pathname === "/points") {
    return send(res, 200, ix.db.points());
  }
  if (method === "GET" && url.pathname === "/challenges") {
    const n = Number(url.searchParams.get("limit") ?? 50);
    const limit = Number.isFinite(n) ? Math.min(500, Math.max(1, Math.floor(n))) : 50;
    return send(res, 200, ix.db.recentChallenges(limit));
  }
  throw new HttpError(404, "not found");
}

export async function startHttp(ix: Indexer, host: string, port: number): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer((req, res) => {
    route(ix, req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      ix.log(`http ${req.method} ${req.url} failed: ${(err as Error).message}`);
      send(res, 500, { error: "internal error" });
    });
  });
  server.requestTimeout = 30_000;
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
