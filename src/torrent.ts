import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { basename } from "node:path";
import createTorrent from "create-torrent";
import parseTorrent from "parse-torrent";
import { BDict, decode, encode, type BValue } from "./bencode.js";
import { checkPieceLength, pieceCount, pieceNode, piecesRoot } from "./merkle.js";

/**
 * Deterministic single-file torrents, one per blob.
 *
 * New torrents are hybrid (BitTorrent v1 and v2 in one, see createHybridTorrent); the torrents of
 * older listings are plain v1, whose info dict contains only {name, length, piece length, pieces}.
 * Either way the name is the
 * Ollama blob file name "sha256-<hex>" and the piece length is a pure function of the
 * size, so every operator who holds the same blob derives the SAME infohash
 * independently and joins the same swarm. Trackers and web seeds live outside the info
 * dict and never change the infohash.
 *
 * Because the torrent is single-file and named after the blob, pointing ANY client's
 * download directory at ~/.ollama/models/blobs seeds the existing file in place.
 */

export const MIN_PIECE_LENGTH = 256 * 1024;
export const MAX_PIECE_LENGTH = 16 * 1024 * 1024;
export const TARGET_PIECES = 2048;
export const BLOCK_LENGTH = 16 * 1024;

export function pieceLengthFor(size: number): number {
  let len = MIN_PIECE_LENGTH;
  while (len < MAX_PIECE_LENGTH && size / len > TARGET_PIECES) len *= 2;
  return len;
}

export interface BlobTorrent {
  infohash: string; // v1, 40 hex
  pieceLength: number;
  torrent: Buffer; // the full .torrent file
  /** Hybrid torrents only: the BitTorrent v2 infohash (SHA-256 of the same info dictionary), 64 hex. */
  infohashV2?: string;
  /** Hybrid torrents only: the top of the file's SHA-256 hash tree, 64 hex. */
  piecesRoot?: string;
}

/**
 * "hybrid": one torrent that is both BitTorrent v1 (SHA-1 piece hashes, what every client reads)
 * and v2 (a SHA-256 hash tree, BEP 52). "v1": the original form, kept so the torrents of older
 * listings can be rebuilt byte for byte.
 */
export type TorrentFormat = "hybrid" | "v1";

export interface TorrentOptions {
  announce?: string[];
  urlList?: string[];
  /** Default "hybrid". A file with no data can only be "v1". */
  format?: TorrentFormat;
}

/** Build the torrent for a blob file. The file's name must be "sha256-<hex>". */
export async function createBlobTorrent(path: string, size: number, opts: TorrentOptions = {}): Promise<BlobTorrent> {
  const name = basename(path);
  if (!/^sha256-[0-9a-f]{64}$/.test(name)) throw new Error(`not a blob file name: ${name}`);
  const pieceLength = pieceLengthFor(size);
  if ((opts.format ?? "hybrid") === "hybrid" && size > 0) return createHybridTorrent(path, name, size, pieceLength, opts);
  const torrent: Buffer = await new Promise((resolve, reject) =>
    createTorrent(
      path,
      {
        name,
        pieceLength,
        creationDate: new Date(0),
        announceList: (opts.announce ?? []).map((a) => [a]),
        ...(opts.urlList?.length ? { urlList: opts.urlList } : {}),
      },
      (err: Error | null, buf: Uint8Array) => (err ? reject(err) : resolve(Buffer.from(buf))),
    ),
  );
  const parsed = await parseTorrent(torrent);
  return { infohash: parsed.infoHash as string, pieceLength, torrent };
}

/** The format a manifest's torrent reference was made in: the one to rebuild it in. */
export function formatOf(ref: { piecesRoot?: string } | undefined): TorrentFormat {
  return ref?.piecesRoot ? "hybrid" : "v1";
}

/**
 * One pass over the file: SHA-1 per piece (v1) and SHA-256 per 16 KiB block folded into the hash
 * tree (v2). The info dictionary is {file tree, length, meta version, name, piece length, pieces},
 * a pure function of the file's bytes, so everyone who holds the file derives the same two
 * infohashes. A single-file hybrid torrent needs no padding files.
 */
async function createHybridTorrent(path: string, name: string, size: number, pieceLength: number, opts: TorrentOptions): Promise<BlobTorrent> {
  checkPieceLength(pieceLength);
  const whole = size <= pieceLength;
  const sha1s: Buffer[] = [];
  const layer: Buffer[] = [];
  let sha1 = createHash("sha1");
  let leaves: Buffer[] = [];
  let inPiece = 0;
  let block = createHash("sha256");
  let inBlock = 0;
  let total = 0;
  const endBlock = () => {
    leaves.push(block.digest());
    block = createHash("sha256");
    inBlock = 0;
  };
  const endPiece = () => {
    if (inBlock > 0) endBlock();
    sha1s.push(sha1.digest());
    layer.push(pieceNode(leaves, pieceLength, whole));
    sha1 = createHash("sha1");
    leaves = [];
    inPiece = 0;
  };
  for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 })) {
    const buf = chunk as Buffer;
    total += buf.length;
    let o = 0;
    while (o < buf.length) {
      const n = Math.min(buf.length - o, BLOCK_LENGTH - inBlock, pieceLength - inPiece);
      const part = buf.subarray(o, o + n);
      sha1.update(part);
      block.update(part);
      inBlock += n;
      inPiece += n;
      o += n;
      if (inBlock === BLOCK_LENGTH) endBlock();
      if (inPiece === pieceLength) endPiece();
    }
  }
  if (inPiece > 0) endPiece();
  if (total !== size) throw new Error(`${name} is ${total} bytes on disk, not ${size}`);
  const root = piecesRoot(layer, pieceLength);
  const info = BDict.from({
    "file tree": new BDict([[Buffer.from(name), new BDict([[Buffer.alloc(0), BDict.from({ length: size, "pieces root": root })]])]]),
    length: size,
    "meta version": 2,
    name: Buffer.from(name),
    "piece length": pieceLength,
    pieces: Buffer.concat(sha1s),
  });
  const announce = opts.announce ?? [];
  const torrent = encode(
    BDict.from({
      ...(announce.length ? { announce: Buffer.from(announce[0]!), "announce-list": announce.map((a) => [Buffer.from(a)]) } : {}),
      "creation date": 0,
      info,
      // A file no longer than one piece has no piece layer: its root is the piece's hash.
      "piece layers": new BDict(whole ? [] : [[root, Buffer.concat(layer)]]),
      ...(opts.urlList?.length ? { "url-list": opts.urlList.map((u) => Buffer.from(u)) } : {}),
    }),
  );
  const infoBytes = encode(info);
  return {
    infohash: createHash("sha1").update(infoBytes).digest("hex"),
    infohashV2: createHash("sha256").update(infoBytes).digest("hex"),
    piecesRoot: root.toString("hex"),
    pieceLength,
    torrent,
  };
}

/** The BitTorrent v2 side of a hybrid torrent, checked for consistency with its v1 side. */
export interface TorrentV2 {
  /** SHA-256 of the info dictionary, 64 hex. */
  infohash: string;
  /** The top of the file's SHA-256 hash tree, 64 hex. */
  piecesRoot: string;
  /** One SHA-256 tree node per piece, hex; it hashes up to piecesRoot. Same length as `pieces`. */
  pieceLayer: string[];
}

export interface TorrentInfo {
  infohash: string;
  name: string;
  length: number;
  pieceLength: number;
  lastPieceLength: number;
  pieces: string[]; // SHA-1 hex per piece
  announce: string[];
  /** Present for a hybrid torrent. */
  v2?: TorrentV2;
}

export async function readTorrent(buf: Buffer): Promise<TorrentInfo> {
  const t = await parseTorrent(buf);
  if (!t.infoHash || !t.pieces || !t.pieceLength || t.length === undefined) throw new Error("not a complete .torrent");
  const info: TorrentInfo = {
    infohash: t.infoHash,
    name: String(t.name),
    length: t.length,
    pieceLength: t.pieceLength,
    lastPieceLength: t.lastPieceLength,
    pieces: t.pieces,
    announce: t.announce ?? [],
  };
  const v2 = readV2(Buffer.from(buf), info, (t as { info?: Record<string, unknown> }).info?.["meta version"] !== undefined);
  return v2 ? { ...info, v2 } : info;
}

/**
 * The v2 half of a torrent, or undefined for a plain v1 torrent. A torrent that says it is v2
 * must be exactly the single-file hybrid this project makes, and its piece layer must hash up to
 * its pieces root; anything else is refused rather than half believed.
 */
function readV2(buf: Buffer, v1: TorrentInfo, saysV2: boolean): TorrentV2 | undefined {
  let top: BValue;
  let spans: Map<string, [number, number]>;
  try {
    ({ value: top, spans } = decode(buf));
  } catch {
    // Not canonical bencode. A v1 torrent from elsewhere may be like that; one that says it is v2 is refused, never read as plain v1.
    if (saysV2) throw new Error("hybrid torrent is not in canonical form");
    return undefined;
  }
  if (!(top instanceof BDict)) return undefined;
  const info = top.get("info");
  if (!(info instanceof BDict) || info.get("meta version") === undefined) return undefined;
  if (info.get("meta version") !== 2) throw new Error("unsupported torrent meta version");
  const span = spans.get("info")!;
  const infoBytes = buf.subarray(span[0], span[1]);
  if (createHash("sha1").update(infoBytes).digest("hex") !== v1.infohash) throw new Error("hybrid torrent's info dictionary is not in canonical form");
  checkPieceLength(v1.pieceLength);
  const tree = info.get("file tree");
  if (!(tree instanceof BDict) || tree.entries.length !== 1) throw new Error("hybrid torrent must hold exactly one file");
  const [fileName, node] = tree.entries[0]!;
  if (fileName.toString("utf8") !== v1.name) throw new Error("hybrid torrent's file tree names another file");
  if (!(node instanceof BDict) || node.entries.length !== 1 || node.entries[0]![0].length !== 0) throw new Error("hybrid torrent must hold exactly one file");
  const leaf = node.entries[0]![1];
  if (!(leaf instanceof BDict)) throw new Error("bad file tree");
  if (leaf.get("length") !== v1.length) throw new Error("hybrid torrent's two halves disagree on the file's length");
  const root = leaf.get("pieces root");
  if (!Buffer.isBuffer(root) || root.length !== 32) throw new Error("hybrid torrent has no pieces root");
  const n = pieceCount(v1.length, v1.pieceLength);
  if (n !== v1.pieces.length) throw new Error("hybrid torrent's two halves disagree on the piece count");
  let layer: Buffer[];
  if (n <= 1) {
    layer = [root];
  } else {
    const layers = top.get("piece layers");
    const raw = layers instanceof BDict ? layers.get(root) : undefined;
    if (!Buffer.isBuffer(raw) || raw.length !== n * 32) throw new Error("hybrid torrent has no piece layer for its file");
    layer = Array.from({ length: n }, (_, i) => Buffer.from(raw.subarray(i * 32, (i + 1) * 32)));
    if (!piecesRoot(layer, v1.pieceLength).equals(root)) throw new Error("hybrid torrent's piece layer does not hash up to its pieces root");
  }
  return {
    infohash: createHash("sha256").update(infoBytes).digest("hex"),
    piecesRoot: root.toString("hex"),
    pieceLayer: layer.map((h) => h.toString("hex")),
  };
}

export function pieceSize(info: TorrentInfo, index: number): number {
  return index === info.pieces.length - 1 ? info.lastPieceLength : info.pieceLength;
}

export function sha1Hex(buf: Buffer): string {
  return createHash("sha1").update(buf).digest("hex");
}
