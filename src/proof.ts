import { randomBytes } from "node:crypto";
import net from "node:net";
import Wire from "bittorrent-protocol";
import { newPeerId, parseEndpoint } from "./challenge.js";
import { ENDPOINT_PROOF_EXTENSION, PROOF_NONCE, signEndpointProof, verifyEndpointProof, type ProofSigner } from "./protocol.js";

/**
 * Both ends of the endpoint ownership proof (see protocol.ts), as a BEP 10 extension named
 * "halo_proof". Messages are small JSON documents:
 *   indexer → seeder  { type: "halo-models/endpoint-proof-request", nonce }
 *   seeder → indexer  { proof: EndpointProof, signature }
 * The seeder signs with a fixed prefix over a 32-byte hex nonce and the infohash of the
 * connection, so it can't be used to sign anything else.
 */

const REQUEST_TYPE = "halo-models/endpoint-proof-request";
/** A connection gets a few answers at most; a requester needs one. */
const MAX_ANSWERS_PER_WIRE = 4;
const MAX_MESSAGE_BYTES = 4096;

/**
 * The seeder side: a bittorrent-protocol extension for one torrent's wires. Use it from
 * WebTorrent's `torrent.on("wire", (wire) => wire.use(haloProofExtension(signer, infohash)))`.
 */
export function haloProofExtension(signer: ProofSigner, infohash: string): new (wire: unknown) => { onMessage(buf: Uint8Array): void } {
  class HaloProof {
    private answered = 0;
    constructor(private wire: any) {}
    onMessage(buf: Uint8Array): void {
      if (this.answered >= MAX_ANSWERS_PER_WIRE || buf.length > MAX_MESSAGE_BYTES) return;
      let req: { type?: unknown; nonce?: unknown };
      try {
        req = JSON.parse(Buffer.from(buf).toString("utf8"));
      } catch {
        return;
      }
      if (req?.type !== REQUEST_TYPE || typeof req.nonce !== "string" || !PROOF_NONCE.test(req.nonce)) return;
      this.answered++;
      signEndpointProof(signer, infohash, req.nonce).then(
        (answer) => {
          try {
            this.wire.extended(ENDPOINT_PROOF_EXTENSION, Buffer.from(JSON.stringify(answer)));
          } catch {
            // The connection went away.
          }
        },
        () => {},
      );
    }
  }
  (HaloProof.prototype as unknown as { name: string }).name = ENDPOINT_PROOF_EXTENSION;
  return HaloProof;
}

export type ProveResult = { ok: true; address: string; ip: string; ms: number } | { ok: false; error: string; ms: number };

export interface ProveArgs {
  endpoint: string;
  /** A torrent the seeder claims to have (it only accepts connections for torrents it has). */
  infohash: string;
  timeoutMs?: number;
}

export type ProveFn = (args: ProveArgs) => Promise<ProveResult>;

/** The indexer side: dial the endpoint, ask for a signature over a fresh nonce, and check it. */
export const proveEndpoint: ProveFn = async ({ endpoint, infohash, timeoutMs = 15_000 }) => {
  const started = Date.now();
  let host: string;
  let port: number;
  try {
    ({ host, port } = parseEndpoint(endpoint));
    if (!/^[0-9a-f]{40}$/.test(infohash)) throw new Error("bad infohash");
  } catch (err) {
    return { ok: false, error: (err as Error).message, ms: 0 };
  }
  const nonce = randomBytes(32).toString("hex");
  return new Promise<ProveResult>((resolve) => {
    let settled = false;
    let socket: net.Socket | null = null;
    let wire: any = null;
    let stage = "connecting";
    const finish = (r: { ok: true; address: string; ip: string } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        wire?.destroy();
      } catch {
        /* ignore */
      }
      socket?.destroy();
      resolve({ ...r, ms: Date.now() - started });
    };
    const fail = (error: string) => finish({ ok: false, error });
    const timer = setTimeout(() => fail(`timed out (${stage})`), timeoutMs);

    class Requester {
      constructor(private w: any) {}
      onExtendedHandshake(h: { m?: Record<string, unknown> }): void {
        if (!h?.m || !(ENDPOINT_PROOF_EXTENSION in h.m)) return fail("the program at this address doesn't answer Halo ownership proofs");
        stage = "waiting for the proof";
        this.w.extended(ENDPOINT_PROOF_EXTENSION, Buffer.from(JSON.stringify({ type: REQUEST_TYPE, nonce })));
      }
      onMessage(buf: Uint8Array): void {
        if (buf.length > MAX_MESSAGE_BYTES) return fail("proof too large");
        try {
          const address = verifyEndpointProof(JSON.parse(Buffer.from(buf).toString("utf8")), nonce, infohash);
          finish({ ok: true, address, ip: (socket?.remoteAddress ?? host).replace(/^::ffff:/, "") });
        } catch (err) {
          fail((err as Error).message);
        }
      }
    }
    (Requester.prototype as unknown as { name: string }).name = ENDPOINT_PROOF_EXTENSION;

    try {
      socket = net.connect({ host, port });
      socket.on("error", (err) => fail(`${stage}: ${err.message}`));
      socket.on("close", () => fail(`connection closed (${stage})`));
      wire = new Wire("tcpOutgoing");
      wire.use(Requester);
      wire.on("error", (err: Error) => fail(`${stage}: ${err.message}`));
      wire.on("handshake", (got: string) => {
        if (got.toLowerCase() !== infohash) return fail("peer answered for another torrent");
        stage = "waiting for the extension handshake";
        // A peer that doesn't speak BEP 10 never sends one.
        if (!wire.peerExtensions?.extended) fail("the program at this address doesn't support extension messages");
      });
      socket.on("connect", () => {
        stage = "handshaking";
        socket!.pipe(wire).pipe(socket!);
        wire.handshake(infohash, newPeerId(), {});
      });
    } catch (err) {
      fail((err as Error).message);
    }
  });
};
