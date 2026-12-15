import { randomBytes } from "node:crypto";
import net from "node:net";
import Wire from "bittorrent-protocol";
import type { ChallengeArgs, ChallengeFn, ChallengeResult } from "./api.js";
import { parsePieceProof, PIECE_PROOF_EXTENSION } from "./hashproof.js";
import { pieceCount, pieceHash, verifyPieceProof } from "./merkle.js";
import { BLOCK_LENGTH, pieceSize, sha1Hex, type TorrentInfo } from "./torrent.js";

/**
 * Seeding challenges: prove that a seeder really serves a blob by fetching one whole
 * piece over the plain BitTorrent wire protocol (BEP 3, optionally BEP 6 fast) and
 * checking it against the torrent: the SHA-256 hash tree of a hybrid torrent, the SHA-1 piece
 * hash of a v1 torrent. Without the .torrent, a hybrid torrent's piece is checked against the
 * pieces root in the signed manifest with a proof the seeder supplies ("halo_hashes"), which
 * needs a seeder that speaks it (this project's own engine). Otherwise uses only what every mainstream
 * client speaks (Transmission, qBittorrent/libtorrent, WebTorrent): plaintext
 * handshake, interested -> unchoke, request/piece.
 */

export const DEFAULT_CHALLENGE_TIMEOUT_MS = 20_000;
/** Outstanding block requests at once. Small enough to stay under every client's queue limit. */
const PIPELINE = 8;
const PEER_ID_PREFIX = "-HM0001-";
export const NO_PROOF = "the seeder can't prove a piece against the manifest, and the challenger doesn't hold the .torrent";
/** How long a proof may trail the piece it is for. */
const PROOF_GRACE_MS = 3_000;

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
  const { endpoint, info, root, pieceIndex } = args;
  const infohashOf = info?.infohash ?? root?.infohash ?? "";
  const timeoutMs = args.timeoutMs ?? DEFAULT_CHALLENGE_TIMEOUT_MS;
  const started = Date.now();
  const result = (ok: boolean, error?: string): ChallengeResult => ({
    ok,
    endpoint,
    infohash: infohashOf,
    pieceIndex,
    ms: Date.now() - started,
    ...(error === undefined ? {} : { error }),
  });

  let host: string;
  let port: number;
  let length: number;
  let pieces: number;
  /** The seeder's proof up to the manifest's pieces root (only when there is no .torrent to check against). */
  let proof: Buffer[] | null = null;
  const needsProof = !info && !!root;
  /** Check a whole piece; an error message when it fails. */
  let check: (piece: Buffer) => string | null;
  try {
    ({ host, port } = parseEndpoint(endpoint));
    if (!/^[0-9a-f]{40}$/i.test(infohashOf)) throw new Error(`invalid infohash "${infohashOf}"`);
    if (info) {
      pieces = info.pieces.length;
      if (!Number.isInteger(pieceIndex) || pieceIndex < 0 || pieceIndex >= pieces) throw new Error(`piece index ${pieceIndex} out of range (0..${pieces - 1})`);
      length = pieceSize(info, pieceIndex);
      if (info.v2) {
        const want = String(info.v2.pieceLayer[pieceIndex]).toLowerCase();
        check = (piece) => {
          const got = pieceHash(piece, info.pieceLength, pieces === 1).toString("hex");
          return got === want ? null : `SHA-256 hash mismatch for piece ${pieceIndex}: got ${got}, want ${want}`;
        };
      } else {
        const want = String(info.pieces[pieceIndex]).toLowerCase();
        check = (piece) => {
          const got = sha1Hex(piece);
          return got === want ? null : `hash mismatch for piece ${pieceIndex}: got ${got}, want ${want}`;
        };
      }
    } else if (root) {
      if (!/^[0-9a-f]{64}$/.test(root.piecesRoot)) throw new Error("invalid pieces root");
      if (!Number.isSafeInteger(root.size) || root.size <= 0) throw new Error("invalid size");
      pieces = pieceCount(root.size, root.pieceLength);
      if (!Number.isInteger(pieceIndex) || pieceIndex < 0 || pieceIndex >= pieces) throw new Error(`piece index ${pieceIndex} out of range (0..${pieces - 1})`);
      length = pieceIndex === pieces - 1 ? root.size - (pieces - 1) * root.pieceLength : root.pieceLength;
      const top = Buffer.from(root.piecesRoot, "hex");
      // Also throws here, not later, if the piece length is not a power of two of 16 KiB blocks.
      pieceHash(Buffer.alloc(1), root.pieceLength, true);
      check = (piece) => {
        if (!proof) return "the seeder sent no proof";
        return verifyPieceProof(pieceHash(piece, root.pieceLength, pieces === 1), pieceIndex, pieces, proof, top) ? null : `piece ${pieceIndex} does not hash up to the manifest's pieces root`;
      };
    } else {
      throw new Error("nothing to check the piece against");
    }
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
      clearTimeout(proofWait);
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

    let whole: Buffer | null = null;
    let proofWait: NodeJS.Timeout | undefined;
    /** Decide once the piece is here, and its proof too when one is needed. */
    const settleIfReady = () => {
      if (settled || !whole) return;
      if (needsProof && !proof) {
        // The piece is here and the proof isn't: a seeder that speaks "halo_hashes" answers at once, so don't wait out the whole timeout.
        if (!proofWait) proofWait = setTimeout(() => fail(NO_PROOF), PROOF_GRACE_MS);
        return;
      }
      const error = check(whole);
      if (error) fail(error);
      else finish(true);
    };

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
            whole = Buffer.concat(blocks, length);
            settleIfReady();
          } else {
            requestMore();
          }
        });
      }
    };

    /** Set once the peer has said it holds every piece (only asked for with args.complete). */
    let wholeFile = false;
    const startRequests = () => {
      if (requesting || settled) return;
      // A full bitfield (or have-all) comes first after the handshake, so it is here by now if it is coming at all.
      if (args.complete && !wholeFile) return fail("peer does not have the whole file");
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
      if (needsProof) {
        // Ask the seeder for the sibling hashes from this piece up to the pieces root.
        class ProofAsker {
          constructor(private w: any) {}
          onExtendedHandshake(h: { m?: Record<string, unknown> }): void {
            if (!h?.m || !(PIECE_PROOF_EXTENSION in h.m)) return fail(NO_PROOF);
            this.w.extended(PIECE_PROOF_EXTENSION, Buffer.from(JSON.stringify({ piece: pieceIndex })));
          }
          onMessage(buf: Uint8Array): void {
            if (proof) return;
            proof = parsePieceProof(buf, pieceIndex);
            if (!proof) return fail("the seeder sent a malformed proof");
            settleIfReady();
          }
        }
        (ProofAsker.prototype as unknown as { name: string }).name = PIECE_PROOF_EXTENSION;
        wire.use(ProofAsker);
      }
      wire.on("error", (err: Error) => fail(`${stage}: ${err.message}`));
      wire.on("close", () => fail(`connection closed (${stage})`));
      wire.on("end", () => fail(`connection ended by peer (${stage})`));

      socket.on("connect", () => {
        stage = "handshaking";
        socket!.pipe(wire).pipe(socket!);
        wire.handshake(infohashOf.toLowerCase(), newPeerId(), { fast: true });
      });

      wire.on("handshake", (infoHash: string) => {
        if (infoHash.toLowerCase() !== infohashOf.toLowerCase()) {
          return fail(`peer answered with infohash ${infoHash}, want ${infohashOf}`);
        }
        if (needsProof && !wire.peerExtensions?.extended) return fail(NO_PROOF);
        stage = "waiting for unchoke";
        wire.interested();
      });

      // Availability. A complete seeder sends bitfield (or have-all with BEP 6).
      wire.on("bitfield", (bf: { get(i: number): boolean }) => {
        if (!bf.get(pieceIndex)) return lacksPiece("bitfield");
        if (args.complete) {
          for (let i = 0; i < pieces; i++) if (!bf.get(i)) return fail("peer does not have the whole file");
          wholeFile = true;
        }
      });
      wire.on("have-all", () => {
        wholeFile = true;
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
