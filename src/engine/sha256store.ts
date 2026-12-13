import FSChunkStore from "fs-chunk-store";
import { pieceHash } from "../merkle.js";

/**
 * WebTorrent checks a downloaded piece against the torrent's SHA-1 piece hash and then hands it
 * to its chunk store to be written. For a hybrid torrent this store checks the same piece against
 * the SHA-256 hash tree first (the piece layer, which hashes up to the pieces root the signed
 * manifest names) and refuses to write a piece that fails. So nothing reaches the disk on the
 * strength of SHA-1 alone, and a piece that passes SHA-1 but not SHA-256 (which takes a crafted
 * collision) stops the download with a plain error instead of going unnoticed until the end.
 */

export interface Sha256StoreOptions {
  /** One SHA-256 tree node per piece (TorrentV2.pieceLayer, as bytes). */
  haloPieceLayer: Buffer[];
  /** Called once per refused piece. */
  haloOnMismatch?: (index: number) => void;
}

export class Sha256MismatchError extends Error {
  constructor(readonly piece: number) {
    super(`piece ${piece} passed the SHA-1 check but not the SHA-256 check: someone sent crafted data, so the download was stopped`);
    this.name = "Sha256MismatchError";
  }
}

export class Sha256Store extends FSChunkStore {
  private layer: Buffer[];
  private pieceLen: number;
  private onMismatch?: (index: number) => void;

  constructor(chunkLength: number, opts: Sha256StoreOptions & Record<string, unknown>) {
    super(chunkLength, opts);
    this.layer = opts.haloPieceLayer;
    this.pieceLen = chunkLength;
    this.onMismatch = opts.haloOnMismatch;
  }

  put(index: number, buf: Uint8Array, cb: (err?: Error | null) => void = () => {}): void {
    const want = this.layer[index];
    let ok = false;
    try {
      ok = !!want && pieceHash(buf, this.pieceLen, this.layer.length === 1).equals(want);
    } catch {
      ok = false;
    }
    if (!ok) {
      this.onMismatch?.(index);
      queueMicrotask(() => cb(new Sha256MismatchError(index)));
      return;
    }
    super.put(index, buf, cb);
  }
}
