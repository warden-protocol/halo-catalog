import net from "node:net";
import Wire from "bittorrent-protocol";
import { newPeerId, parseEndpoint } from "./challenge.js";
import { BLOCK_LENGTH } from "./torrent.js";

/**
 * Fetch whole pieces of any torrent from one peer over the plain BitTorrent wire protocol (BEP 3,
 * BEP 6 fast): handshake, interested, unchoke, request. The caller checks what comes back.
 */

const PIPELINE = 8;

export interface FetchPiecesArgs {
  endpoint: string;
  infohash: string;
  /** Pieces to fetch, with their lengths. */
  pieces: Array<{ index: number; length: number }>;
  /** Pieces the peer must say it has (a bitfield or have-all), checked before anything is asked for. Default: the fetched ones. */
  mustHave?: number[];
  timeoutMs: number;
}

export type FetchPiecesResult = { ok: true; data: Map<number, Buffer> } | { ok: false; error: string };

export function fetchPieces(args: FetchPiecesArgs): Promise<FetchPiecesResult> {
  let host: string;
  let port: number;
  try {
    ({ host, port } = parseEndpoint(args.endpoint));
    if (!/^[0-9a-f]{40}$/i.test(args.infohash)) throw new Error("invalid infohash");
    if (!args.pieces.length || args.pieces.some((p) => !Number.isInteger(p.index) || p.index < 0 || !(p.length > 0))) throw new Error("bad piece list");
  } catch (err) {
    return Promise.resolve({ ok: false, error: (err as Error).message });
  }
  const mustHave = args.mustHave ?? args.pieces.map((p) => p.index);
  const blocks: Array<{ index: number; offset: number; length: number }> = [];
  for (const p of args.pieces) for (let o = 0; o < p.length; o += BLOCK_LENGTH) blocks.push({ index: p.index, offset: o, length: Math.min(BLOCK_LENGTH, p.length - o) });

  return new Promise((resolve) => {
    let settled = false;
    let stage = "connecting";
    let hasAll = false;
    let sawHave = false;
    const data = new Map<number, Buffer[]>();
    let next = 0;
    let received = 0;
    let requesting = false;
    const socket = net.connect({ host, port });
    const wire = new Wire("tcpOutgoing");
    const finish = (r: FetchPiecesResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        wire.destroy();
      } catch {
        /* ignore */
      }
      socket.destroy();
      resolve(r);
    };
    const fail = (error: string) => finish({ ok: false, error });
    const timer = setTimeout(() => fail(`timed out after ${args.timeoutMs}ms (${stage})`), args.timeoutMs);

    const requestMore = () => {
      while (!settled && next < blocks.length && next - received < PIPELINE) {
        const b = blocks[next++]!;
        wire.request(b.index, b.offset, b.length, (err: Error | null, buf: Uint8Array | null) => {
          if (settled) return;
          if (err || !buf) return fail(`piece ${b.index}: ${err?.message ?? "no data"}`);
          if (buf.length !== b.length) return fail(`piece ${b.index}: got ${buf.length} bytes, want ${b.length}`);
          const list = data.get(b.index) ?? [];
          list[b.offset / BLOCK_LENGTH] = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
          data.set(b.index, list);
          received++;
          if (received === blocks.length) {
            finish({ ok: true, data: new Map(args.pieces.map((p) => [p.index, Buffer.concat(data.get(p.index)!, p.length)])) });
          } else requestMore();
        });
      }
    };
    const start = () => {
      if (requesting || settled) return;
      if (!hasAll && !sawHave) return fail("peer said nothing about which pieces it has");
      requesting = true;
      stage = "downloading";
      requestMore();
    };

    socket.setNoDelay(true);
    socket.on("error", (err) => fail(`${stage}: ${err.message}`));
    socket.on("close", () => fail(`connection closed by peer (${stage})`));
    wire.on("error", (err: Error) => fail(`${stage}: ${err.message}`));
    wire.on("close", () => fail(`connection closed (${stage})`));
    wire.on("end", () => fail(`connection ended by peer (${stage})`));
    socket.on("connect", () => {
      stage = "handshaking";
      socket.pipe(wire).pipe(socket);
      wire.handshake(args.infohash.toLowerCase(), newPeerId(), { fast: true });
    });
    wire.on("handshake", (infoHash: string) => {
      if (infoHash.toLowerCase() !== args.infohash.toLowerCase()) return fail(`peer answered with infohash ${infoHash}`);
      stage = "waiting for unchoke";
      wire.interested();
    });
    wire.on("bitfield", (bf: { get(i: number): boolean }) => {
      for (const i of mustHave) if (!bf.get(i)) return fail(`peer does not have piece ${i}`);
      sawHave = true;
    });
    wire.on("have-all", () => {
      hasAll = true;
    });
    wire.on("have-none", () => fail("peer has no pieces"));
    wire.on("reject", (index: number) => fail(`peer rejected a request for piece ${index}`));
    wire.on("unchoke", start);
  });
}
