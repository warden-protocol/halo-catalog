import { pieceProof } from "./merkle.js";

/**
 * A BEP 10 extension, "halo_hashes", with which a seeder of a hybrid torrent hands out the short
 * proof that ties one piece to the file's pieces root: the sibling hashes from the piece up to
 * the root of the SHA-256 hash tree. The root is in the signed manifest, so whoever asks can
 * check a piece against the manifest without holding the .torrent.
 *
 *   asker  → seeder  { piece: <index> }
 *   seeder → asker   { piece: <index>, proof: [<64 hex>, ...] }   (lowest sibling first)
 *
 * Everything in a proof is public (it is derived from the file alone), so anyone may ask; a
 * connection gets a bounded number of answers.
 */

export const PIECE_PROOF_EXTENSION = "halo_hashes";
const MAX_ANSWERS_PER_WIRE = 32;
const MAX_MESSAGE_BYTES = 8192;

export function haloHashesExtension(layer: Buffer[], pieceLength: number): new (wire: unknown) => { onMessage(buf: Uint8Array): void } {
  class HaloHashes {
    private answered = 0;
    constructor(private wire: any) {}
    onMessage(buf: Uint8Array): void {
      if (this.answered >= MAX_ANSWERS_PER_WIRE || buf.length > 200) return;
      let piece: unknown;
      try {
        piece = (JSON.parse(Buffer.from(buf).toString("utf8")) as { piece?: unknown })?.piece;
      } catch {
        return;
      }
      if (typeof piece !== "number" || !Number.isInteger(piece) || piece < 0 || piece >= layer.length) return;
      this.answered++;
      try {
        const proof = pieceProof(layer, pieceLength, piece).map((h) => h.toString("hex"));
        this.wire.extended(PIECE_PROOF_EXTENSION, Buffer.from(JSON.stringify({ piece, proof })));
      } catch {
        // The connection went away.
      }
    }
  }
  (HaloHashes.prototype as unknown as { name: string }).name = PIECE_PROOF_EXTENSION;
  return HaloHashes;
}

/** Read a seeder's answer for `piece`: the sibling hashes, or null when it is anything else. */
export function parsePieceProof(buf: Uint8Array, piece: number): Buffer[] | null {
  if (buf.length > MAX_MESSAGE_BYTES) return null;
  try {
    const msg = JSON.parse(Buffer.from(buf).toString("utf8")) as { piece?: unknown; proof?: unknown };
    if (msg?.piece !== piece || !Array.isArray(msg.proof) || msg.proof.length > 64) return null;
    if (!msg.proof.every((h) => typeof h === "string" && /^[0-9a-f]{64}$/.test(h))) return null;
    return (msg.proof as string[]).map((h) => Buffer.from(h, "hex"));
  } catch {
    return null;
  }
}
