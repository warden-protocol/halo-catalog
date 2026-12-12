import { randomBytes } from "node:crypto";
import net from "node:net";
import Wire from "bittorrent-protocol";
import type { ChallengeArgs, ChallengeFn, ChallengeResult } from "./api.js";
import { BLOCK_LENGTH, pieceSize, sha1Hex, type TorrentInfo } from "./torrent.js";

/**
 * Seeding challenges: prove that a seeder really serves a blob by fetching one whole
 * piece over the plain BitTorrent wire protocol (BEP 3, optionally BEP 6 fast) and
 * checking it against the piece hash in the torrent. Uses only what every mainstream
 * client speaks (Transmission, qBittorrent/libtorrent, WebTorrent): plaintext
 * handshake, interested -> unchoke, request/piece.
 */

export const DEFAULT_CHALLENGE_TIMEOUT_MS = 20_000;
/** Outstanding block requests at once. Small enough to stay under every client's queue limit. */
const PIPELINE = 8;
const PEER_ID_PREFIX = "-HM0001-";

/** Uniformly random piece index for a challenge. */
export function pickPiece(info: TorrentInfo, rand: () => number = Math.random): number {
  const n = info.pieces.length;
  if (n <= 0) throw new Error("torrent has no pieces");
  const i = Math.floor(rand() * n);
  return Math.min(Math.max(i, 0), n - 1);
}

export function parseEndpoint(endpoint: string): { host: string; port: number } {
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(endpoint) ?? /^([^:]+):(\d+)$/.exec(endpoint);
  const port = m ? Number(m[2]) : NaN;
  if (!m || !m[1] || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid endpoint "${endpoint}" (want host:port)`);
  }
  return { host: m[1], port };
}

export function newPeerId(): Buffer {
  return Buffer.concat([Buffer.from(PEER_ID_PREFIX, "ascii"), randomBytes(20 - PEER_ID_PREFIX.length)]);
}

export const challengePiece: ChallengeFn = async (args: ChallengeArgs): Promise<ChallengeResult> => {
  const { endpoint, info, pieceIndex } = args;
  const timeoutMs = args.timeoutMs ?? DEFAULT_CHALLENGE_TIMEOUT_MS;
  const started = Date.now();
  const result = (ok: boolean, error?: string): ChallengeResult => ({
    ok,
    endpoint,
    infohash: info?.infohash,
    pieceIndex,
    ms: Date.now() - started,
    ...(error === undefined ? {} : { error }),
  });

  let host: string;
  let port: number;
  let expected: string;
  let length: number;
  try {
    ({ host, port } = parseEndpoint(endpoint));
    if (!/^[0-9a-f]{40}$/i.test(info.infohash)) throw new Error(`invalid infohash "${info.infohash}"`);
    if (!Number.isInteger(pieceIndex) || pieceIndex < 0 || pieceIndex >= info.pieces.length) {
      throw new Error(`piece index ${pieceIndex} out of range (0..${info.pieces.length - 1})`);
    }
    expected = String(info.pieces[pieceIndex]).toLowerCase();
    length = pieceSize(info, pieceIndex);
    if (!(length > 0)) throw new Error(`piece ${pieceIndex} has no length`);
  } catch (err) {
    return result(false, (err as Error).message);
  }

  return new Promise<ChallengeResult>((resolve) => {
    let settled = false;
    let socket: net.Socket | null = null;
    let wire: any = null;

    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        wire?.destroy();
      } catch {
        /* ignore */
      }
      socket?.destroy();
      resolve(result(ok, error));
    };
    const fail = (error: string) => finish(false, error);

    const timer = setTimeout(() => fail(`timed out after ${timeoutMs}ms (${stage})`), timeoutMs);
    let stage = "connecting";

    // Block bookkeeping.
    const blocks: Buffer[] = [];
    const nBlocks = Math.ceil(length / BLOCK_LENGTH);
    let nextBlock = 0;
    let received = 0;
    let requesting = false;

    const requestMore = () => {
      while (!settled && nextBlock < nBlocks && nextBlock - received < PIPELINE) {
        const b = nextBlock++;
        const offset = b * BLOCK_LENGTH;
        const len = Math.min(BLOCK_LENGTH, length - offset);
        wire.request(pieceIndex, offset, len, (err: Error | null, buf: Uint8Array | null) => {
          if (settled) return;
          if (err || !buf) return fail(`block ${b} of piece ${pieceIndex}: ${err?.message ?? "no data"}`);
          if (buf.length !== len) return fail(`block ${b}: got ${buf.length} bytes, want ${len}`);
          blocks[b] = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
          received++;
          if (received === nBlocks) {
            const got = sha1Hex(Buffer.concat(blocks, length));
            if (got === expected) finish(true);
            else fail(`hash mismatch for piece ${pieceIndex}: got ${got}, want ${expected}`);
          } else {
            requestMore();
          }
        });
      }
    };

    const startRequests = () => {
      if (requesting || settled) return;
      requesting = true;
      stage = "downloading piece";
      requestMore();
    };

    const lacksPiece = (how: string) => fail(`peer does not have piece ${pieceIndex} (${how})`);

    try {
      socket = net.connect({ host, port });
      socket.setNoDelay(true);
      socket.on("error", (err) => fail(`${stage}: ${err.message}`));
      socket.on("close", () => fail(`connection closed by peer (${stage})`));

      wire = new Wire("tcpOutgoing");
      wire.on("error", (err: Error) => fail(`${stage}: ${err.message}`));
      wire.on("close", () => fail(`connection closed (${stage})`));
      wire.on("end", () => fail(`connection ended by peer (${stage})`));

      socket.on("connect", () => {
        stage = "handshaking";
        socket!.pipe(wire).pipe(socket!);
        wire.handshake(info.infohash.toLowerCase(), newPeerId(), { fast: true });
      });

      wire.on("handshake", (infoHash: string) => {
        if (infoHash.toLowerCase() !== info.infohash.toLowerCase()) {
          return fail(`peer answered with infohash ${infoHash}, want ${info.infohash}`);
        }
        stage = "waiting for unchoke";
        wire.interested();
      });

      // Availability. A complete seeder sends bitfield (or have-all with BEP 6).
      wire.on("bitfield", (bf: { get(i: number): boolean }) => {
        if (!bf.get(pieceIndex)) lacksPiece("bitfield");
      });
      wire.on("have-none", () => lacksPiece("have-none"));
      wire.on("reject", (index: number) => {
        if (index === pieceIndex) fail(`peer rejected request for piece ${pieceIndex}`);
      });

      wire.on("unchoke", startRequests);
      // BEP 6: requests for an allowed-fast piece are fine while choked.
      wire.on("allowed-fast", (index: number) => {
        if (index === pieceIndex && wire.peerChoking) startRequests();
      });
      // A choke mid-download fails outstanding requests (non-fast) via their callbacks.
    } catch (err) {
      fail((err as Error).message);
    }
  });
};
