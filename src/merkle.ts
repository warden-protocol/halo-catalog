import { createHash } from "node:crypto";

/**
 * The SHA-256 hash tree of BitTorrent v2 (BEP 52), for one file.
 *
 *   - The file is cut into 16 KiB blocks; a leaf is the SHA-256 of a block (the last block is
 *     hashed at its real length, never padded).
 *   - A node is SHA-256(left || right). Missing leaves are 32 zero bytes, so the tree is balanced.
 *   - The "piece layer" is the row of nodes that each cover one piece (piece length is a power of
 *     two, at least 16 KiB). A file no longer than one piece has no piece layer: its tree is
 *     padded only up to the next power of two of its block count.
 *   - The "pieces root" is the top of the tree: one 32-byte value that depends on the file's
 *     content alone, not on the piece length or on anything else in a torrent.
 *
 * A manifest records the pieces root per file, so a piece can be checked against the signed
 * manifest with a short proof (the sibling hashes from the piece up to the root), by someone who
 * holds neither the file nor its .torrent.
 */

export const BLOCK = 16 * 1024;
export const HASH_BYTES = 32;

export function sha256(...parts: Uint8Array[]): Buffer {
  const h = createHash("sha256");
  for (const p of parts) h.update(p);
  return h.digest();
}

/** zeroHash(0) is a missing leaf; zeroHash(k) is the root of a subtree of 2^k missing leaves. */
const ZERO: Buffer[] = [Buffer.alloc(HASH_BYTES)];
export function zeroHash(level: number): Buffer {
  while (ZERO.length <= level) ZERO.push(sha256(ZERO[ZERO.length - 1]!, ZERO[ZERO.length - 1]!));
  return ZERO[level]!;
}

function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && 2 ** Math.round(Math.log2(n)) === n;
}

function nextPowerOfTwo(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

export function checkPieceLength(pieceLength: number): void {
  if (!isPowerOfTwo(pieceLength) || pieceLength < BLOCK) throw new Error(`piece length ${pieceLength} is not a power of two of at least 16 KiB`);
}

/**
 * The root over `nodes`, each of which is the root of a subtree of 2^level leaves, padded on the
 * right with empty subtrees up to `width` nodes (a power of two).
 */
export function rootOf(nodes: Buffer[], level: number, width: number): Buffer {
  if (!isPowerOfTwo(width) || nodes.length > width || nodes.length === 0) throw new Error("bad hash tree width");
  let row = nodes;
  let lvl = level;
  let w = width;
  while (w > 1) {
    const next: Buffer[] = [];
    for (let i = 0; i < row.length; i += 2) next.push(sha256(row[i]!, row[i + 1] ?? zeroHash(lvl)));
    row = next;
    lvl++;
    w /= 2;
  }
  return row[0]!;
}

/** SHA-256 of each 16 KiB block of `data`. */
export function blockHashes(data: Uint8Array): Buffer[] {
  const out: Buffer[] = [];
  for (let o = 0; o < data.length; o += BLOCK) out.push(sha256(data.subarray(o, Math.min(data.length, o + BLOCK))));
  return out;
}

/**
 * The hash of one piece as it appears in the tree. `whole` says the piece is the whole file (a
 * file no longer than one piece), in which case its tree is only as wide as its own blocks.
 */
export function pieceNode(leaves: Buffer[], pieceLength: number, whole: boolean): Buffer {
  checkPieceLength(pieceLength);
  if (leaves.length === 0) throw new Error("a piece has at least one block");
  const perPiece = pieceLength / BLOCK;
  if (leaves.length > perPiece) throw new Error("too many blocks for one piece");
  return rootOf(leaves, 0, whole ? nextPowerOfTwo(leaves.length) : perPiece);
}

/** The same, from the piece's bytes. */
export function pieceHash(data: Uint8Array, pieceLength: number, whole: boolean): Buffer {
  return pieceNode(blockHashes(data), pieceLength, whole);
}

export function pieceCount(size: number, pieceLength: number): number {
  return Math.ceil(size / pieceLength);
}

/** The pieces root from the piece layer (one node per piece). A one-piece file's only node is the root. */
export function piecesRoot(layer: Buffer[], pieceLength: number): Buffer {
  checkPieceLength(pieceLength);
  if (layer.length === 0) throw new Error("a file with no data has no pieces root");
  if (layer.length === 1) return layer[0]!;
  return rootOf(layer, Math.log2(pieceLength / BLOCK), nextPowerOfTwo(layer.length));
}

/** The sibling hashes from piece `index` up to the root, lowest first. Empty for a one-piece file. */
export function pieceProof(layer: Buffer[], pieceLength: number, index: number): Buffer[] {
  checkPieceLength(pieceLength);
  if (!Number.isInteger(index) || index < 0 || index >= layer.length) throw new Error("piece index out of range");
  const proof: Buffer[] = [];
  let row = layer;
  let lvl = Math.log2(pieceLength / BLOCK);
  let w = nextPowerOfTwo(layer.length);
  let i = index;
  while (w > 1) {
    proof.push(row[i ^ 1] ?? zeroHash(lvl));
    const next: Buffer[] = [];
    for (let k = 0; k < row.length; k += 2) next.push(sha256(row[k]!, row[k + 1] ?? zeroHash(lvl)));
    row = next;
    lvl++;
    w /= 2;
    i = Math.floor(i / 2);
  }
  return proof;
}

/** How many sibling hashes a proof for a file of `pieces` pieces has. */
export function proofLength(pieces: number): number {
  return pieces <= 1 ? 0 : Math.log2(nextPowerOfTwo(pieces));
}

/** Does `node` (the hash of piece `index`) lead to `root` through `proof`? */
export function verifyPieceProof(node: Buffer, index: number, pieces: number, proof: Buffer[], root: Buffer): boolean {
  if (!Number.isInteger(index) || index < 0 || index >= pieces) return false;
  if (proof.length !== proofLength(pieces)) return false;
  let h = node;
  let i = index;
  for (const sibling of proof) {
    if (sibling.length !== HASH_BYTES) return false;
    h = i % 2 === 0 ? sha256(h, sibling) : sha256(sibling, h);
    i = Math.floor(i / 2);
  }
  return h.length === HASH_BYTES && h.equals(root);
}
