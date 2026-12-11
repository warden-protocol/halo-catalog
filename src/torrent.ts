import { createHash } from "node:crypto";
import { basename } from "node:path";
import createTorrent from "create-torrent";
import parseTorrent from "parse-torrent";

/**
 * Deterministic single-file torrents, one per blob.
 *
 * The info dict contains only {name, length, piece length, pieces}. The name is the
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
}

export interface TorrentOptions {
  announce?: string[];
  urlList?: string[];
}

/** Build the torrent for a blob file. The file's name must be "sha256-<hex>". */
export async function createBlobTorrent(path: string, size: number, opts: TorrentOptions = {}): Promise<BlobTorrent> {
  const name = basename(path);
  if (!/^sha256-[0-9a-f]{64}$/.test(name)) throw new Error(`not a blob file name: ${name}`);
  const pieceLength = pieceLengthFor(size);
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

export interface TorrentInfo {
  infohash: string;
  name: string;
  length: number;
  pieceLength: number;
  lastPieceLength: number;
  pieces: string[]; // SHA-1 hex per piece
  announce: string[];
}

export async function readTorrent(buf: Buffer): Promise<TorrentInfo> {
  const t = await parseTorrent(buf);
  if (!t.infoHash || !t.pieces || !t.pieceLength || t.length === undefined) throw new Error("not a complete .torrent");
  return {
    infohash: t.infoHash,
    name: String(t.name),
    length: t.length,
    pieceLength: t.pieceLength,
    lastPieceLength: t.lastPieceLength,
    pieces: t.pieces,
    announce: t.announce ?? [],
  };
}

export function pieceSize(info: TorrentInfo, index: number): number {
  return index === info.pieces.length - 1 ? info.lastPieceLength : info.pieceLength;
}

export function sha1Hex(buf: Buffer): string {
  return createHash("sha1").update(buf).digest("hex");
}
