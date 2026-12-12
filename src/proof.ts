import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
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
 *
 * Who may ask. A signature links the seeder's wallet to the address it was reached at, so the
 * seeder answers only a request that presents a secret it issued itself: a random per-indexer
 * `proofToken` it sent to that indexer over HTTPS with its seed claim (ProofTokens below). The
 * request becomes { type, nonce, token }. Anything else (no token, a wrong one, a stranger who
 * merely connected) gets no answer at all, not even an error.
 *   - An indexer sends the token when it has one; one talking to an older seeder (which sent no
 *     token) asks without, and that seeder still answers.
 *   - A current seeder never answers a tokenless request, so an older indexer can't prove it.
 */

const REQUEST_TYPE = "halo-models/endpoint-proof-request";
/** A connection gets a few answers at most; a requester needs one. */
const MAX_ANSWERS_PER_WIRE = 4;
const MAX_MESSAGE_BYTES = 4096;

export const PROOF_TOKEN = /^[0-9a-f]{32,128}$/;
/** A token is replaced after this long… */
export const PROOF_TOKEN_ROTATE_MS = 6 * 3600 * 1000;
/** …and the one before it is still accepted this long, so a proof already under way isn't refused. */
export const PROOF_TOKEN_GRACE_MS = 30 * 60 * 1000;

function digest(s: string): Buffer {
  return createHash("sha256").update(s).digest();
}

/**
 * The secrets a seeder hands to indexers, one per indexer, so that each can ask this seeder for
 * an endpoint proof and nobody else can. 192 random bits each, rotated every few hours, kept in
 * memory only.
 */
export class ProofTokens {
  private byIndexer = new Map<string, { token: string; since: number; prev?: { token: string; until: number } }>();

  constructor(private opts: { rotateMs?: number; graceMs?: number; now?: () => number } = {}) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /** The token to send to this indexer with a seed claim (its URL, or any stable key for it). */
  issue(indexer: string): string {
    const now = this.now();
    const have = this.byIndexer.get(indexer);
    if (have && now - have.since < (this.opts.rotateMs ?? PROOF_TOKEN_ROTATE_MS)) return have.token;
    const token = randomBytes(24).toString("hex");
    this.byIndexer.set(indexer, { token, since: now, ...(have ? { prev: { token: have.token, until: now + (this.opts.graceMs ?? PROOF_TOKEN_GRACE_MS) } } : {}) });
    return token;
  }

  /** Is this a token we issued and still honour? Compared in constant time against every live one. */
  accepts(token: unknown): boolean {
    if (typeof token !== "string" || !PROOF_TOKEN.test(token)) return false;
    const given = digest(token);
    const now = this.now();
    let ok = false;
    for (const e of this.byIndexer.values()) {
      if (timingSafeEqual(given, digest(e.token))) ok = true;
      if (e.prev && e.prev.until >= now && timingSafeEqual(given, digest(e.prev.token))) ok = true;
    }
    return ok;
  }
}

/**
 * The seeder side: a bittorrent-protocol extension for one torrent's wires. Use it from
 * WebTorrent's `torrent.on("wire", (wire) => wire.use(haloProofExtension(signer, infohash, tokens)))`.
 * It signs only for a request carrying a token from `tokens`; every other message is ignored
 * silently, so a stranger who connects learns nothing about the wallet.
 */
export function haloProofExtension(signer: ProofSigner, infohash: string, tokens: ProofTokens): new (wire: unknown) => { onMessage(buf: Uint8Array): void } {
  class HaloProof {
    private answered = 0;
    constructor(private wire: any) {}
    onMessage(buf: Uint8Array): void {
      if (this.answered >= MAX_ANSWERS_PER_WIRE || buf.length > MAX_MESSAGE_BYTES) return;
      let req: { type?: unknown; nonce?: unknown; token?: unknown };
      try {
        req = JSON.parse(Buffer.from(buf).toString("utf8"));
      } catch {
        return;
      }
      if (req?.type !== REQUEST_TYPE || typeof req.nonce !== "string" || !PROOF_NONCE.test(req.nonce)) return;
      if (!tokens.accepts(req.token)) return; // no answer, no error: nothing here may reveal the wallet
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
  /** The secret the seeder sent with its claim. Absent for a seeder that sent none (an older one). */
  token?: string;
  timeoutMs?: number;
}

export type ProveFn = (args: ProveArgs) => Promise<ProveResult>;

/** The indexer side: dial the endpoint, ask for a signature over a fresh nonce, and check it. */
export const proveEndpoint: ProveFn = async ({ endpoint, infohash, token, timeoutMs = 15_000 }) => {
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
        this.w.extended(ENDPOINT_PROOF_EXTENSION, Buffer.from(JSON.stringify({ type: REQUEST_TYPE, nonce, ...(token ? { token } : {}) })));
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
