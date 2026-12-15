import { externalPieceSize, piecesCovering, type ExternalFile, type ExternalTorrent } from "./external.js";
import { pieceSize, sha1Hex, type TorrentInfo } from "./torrent.js";
import { fetchPieces } from "./wirefetch.js";

/**
 * Check that one file of a torrent made elsewhere holds the same bytes as a catalog file, one
 * piece at a time, without trusting anyone. From a peer in the other torrent's swarm, fetch the
 * whole pieces of that torrent that cover one piece of the catalog file's own torrent, and check
 * them against the other torrent's SHA-1 piece hashes: that makes them the other torrent's real
 * bytes. Then cut the catalog piece out of them and check it against the catalog torrent.
 *
 *   "match"     the other torrent holds this piece of the catalog file;
 *   "mismatch"  it provably holds different bytes there: the alias is wrong;
 *   "fail"      the peer couldn't or wouldn't show it (says nothing about the alias).
 */

/** Don't fetch more than this for one check (other torrents can have very long pieces). */
export const MAX_ALIAS_CHECK_BYTES = 64 * 1024 * 1024;

export interface AliasCheckArgs {
  endpoint: string;
  ext: ExternalTorrent;
  file: ExternalFile;
  /** The catalog file's own torrent. */
  ours: TorrentInfo;
  ourPiece: number;
  timeoutMs: number;
  /** Also require the peer to have every piece of the file (a seeder of it, not a downloader). */
  complete?: boolean;
}

export interface AliasCheckResult {
  outcome: "match" | "mismatch" | "fail";
  error?: string;
}

export type AliasCheckFn = (args: AliasCheckArgs) => Promise<AliasCheckResult>;

export const checkAliasPiece: AliasCheckFn = async (a) => {
  const { ext, file, ours, ourPiece } = a;
  if (file.length !== ours.length) return { outcome: "fail", error: "sizes differ" };
  if (!Number.isInteger(ourPiece) || ourPiece < 0 || ourPiece >= ours.pieces.length) return { outcome: "fail", error: "piece out of range" };
  const start = file.offset + ourPiece * ours.pieceLength;
  const end = start + pieceSize(ours, ourPiece);
  const { first, last } = piecesCovering(ext, start, end);
  const pieces = [];
  let bytes = 0;
  for (let i = first; i <= last; i++) {
    const length = externalPieceSize(ext, i);
    bytes += length;
    pieces.push({ index: i, length });
  }
  if (bytes > MAX_ALIAS_CHECK_BYTES) return { outcome: "fail", error: "the other torrent's pieces are too long to check" };
  let mustHave: number[] | undefined;
  if (a.complete && file.length > 0) {
    const all = piecesCovering(ext, file.offset, file.offset + file.length);
    mustHave = [];
    for (let i = all.first; i <= all.last; i++) mustHave.push(i);
  }
  const r = await fetchPieces({ endpoint: a.endpoint, infohash: ext.infohash, pieces, ...(mustHave ? { mustHave } : {}), timeoutMs: a.timeoutMs });
  if (!r.ok) return { outcome: "fail", error: r.error };
  for (const p of pieces) {
    if (sha1Hex(r.data.get(p.index)!) !== ext.pieces[p.index]) return { outcome: "fail", error: `piece ${p.index} does not match the other torrent` };
  }
  const joined = Buffer.concat(pieces.map((p) => r.data.get(p.index)!));
  const at = start - first * ext.pieceLength;
  const piece = joined.subarray(at, at + (end - start));
  return sha1Hex(piece) === ours.pieces[ourPiece] ? { outcome: "match" } : { outcome: "mismatch", error: `piece ${ourPiece} of the catalog file differs` };
};
