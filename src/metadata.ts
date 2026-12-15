import { createHash } from "node:crypto";
import net from "node:net";
import Wire from "bittorrent-protocol";
import utMetadata from "ut_metadata";
import { newPeerId, parseEndpoint } from "./challenge.js";

/**
 * Fetch a torrent's info dictionary from one peer, the way a client opens a magnet link (BEP 9,
 * ut_metadata). Nothing is trusted: what comes back must hash (SHA-1) to the infohash asked for,
 * so a peer can't hand over metadata for some other torrent.
 */

/** Same ceiling as a .torrent uploaded to an indexer. */
export const MAX_METADATA_BYTES = 2 * 1024 * 1024;

export interface FetchMetadataArgs {
  endpoint: string;
  infohash: string;
  timeoutMs: number;
  maxBytes?: number;
}

/** The info dictionary exactly as the peer sent it (its SHA-1 is the infohash). */
export type FetchMetadataResult = { ok: true; info: Buffer } | { ok: false; error: string };

export type FetchMetadataFn = (args: FetchMetadataArgs) => Promise<FetchMetadataResult>;

/** A .torrent holding only this info dictionary (no trackers, no v2 piece layers). */
export function torrentOfInfo(info: Buffer): Buffer {
  return Buffer.concat([Buffer.from("d4:info"), info, Buffer.from("e")]);
}

export const fetchMetadata: FetchMetadataFn = (args) => {
  let host: string;
  let port: number;
  const infohash = args.infohash.toLowerCase();
  const maxBytes = args.maxBytes ?? MAX_METADATA_BYTES;
  try {
    ({ host, port } = parseEndpoint(args.endpoint));
    if (!/^[0-9a-f]{40}$/.test(infohash)) throw new Error("invalid infohash");
  } catch (err) {
    return Promise.resolve({ ok: false, error: (err as Error).message });
  }

  return new Promise((resolve) => {
    let settled = false;
    let stage = "connecting";
    const socket = net.connect({ host, port });
    const wire = new Wire("tcpOutgoing");
    const finish = (r: FetchMetadataResult) => {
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

    wire.use(utMetadata());
    const ext = (wire as unknown as { ut_metadata: { fetch(): void; metadata?: Uint8Array; on(ev: string, fn: (x: unknown) => void): void } }).ut_metadata;
    ext.on("warning", (err) => fail(`metadata: ${(err as Error).message}`));
    ext.on("metadata", () => {
      // ut_metadata has checked the hash; check it again on the exact bytes kept.
      const raw = ext.metadata;
      if (!raw) return fail("no metadata");
      const info = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      if (createHash("sha1").update(info).digest("hex") !== infohash) return fail("metadata does not match the infohash");
      finish({ ok: true, info: Buffer.from(info) });
    });
    ext.fetch();

    socket.setNoDelay(true);
    socket.on("error", (err) => fail(`${stage}: ${err.message}`));
    socket.on("close", () => fail(`connection closed by peer (${stage})`));
    wire.on("error", (err: Error) => fail(`${stage}: ${err.message}`));
    wire.on("close", () => fail(`connection closed (${stage})`));
    wire.on("end", () => fail(`connection ended by peer (${stage})`));
    // Refuse oversized metadata before any of it is asked for.
    wire.on("extended", (name: string, msg: { metadata_size?: unknown }) => {
      if (name !== "handshake") return;
      if (typeof msg.metadata_size === "number" && msg.metadata_size > maxBytes) fail(`metadata is ${msg.metadata_size} bytes, over the ${maxBytes} limit`);
      else stage = "fetching metadata";
    });
    socket.on("connect", () => {
      stage = "handshaking";
      socket.pipe(wire).pipe(socket);
      wire.handshake(infohash, newPeerId(), { dht: true });
    });
    wire.on("handshake", (got: string) => {
      if (got.toLowerCase() !== infohash) return fail(`peer answered with infohash ${got}`);
      stage = "waiting for the peer's extensions";
      // A peer that doesn't speak the extension protocol never sends its extended handshake: the timeout ends that.
    });
  });
};
