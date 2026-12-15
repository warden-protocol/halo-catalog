import parseTorrent from "parse-torrent";
import { BDict, decode, type BValue } from "./bencode.js";

/**
 * Torrents made elsewhere: any name, any piece length, one file or many, v1 or hybrid. The same
 * bytes as a catalog file sit in a different swarm under a different infohash; an "alias" ties one
 * file of such a torrent to the catalog file it holds (see src/indexer/index.ts addAlias).
 */

export const MAX_EXTERNAL_TORRENT_BYTES = 8 * 1024 * 1024;
const MAX_FILES = 20_000;

export interface ExternalFile {
  index: number;
  /** As the torrent names it: "<name>/<dir>/<file>" for a torrent of several files, "<name>" for one. */
  path: string;
  /** Where the file starts in the torrent's concatenated data. */
  offset: number;
  length: number;
  /** BEP 47 padding file: no content of its own. */
  pad: boolean;
  /** A v2 or hybrid torrent: the top of the file's SHA-256 hash tree, 64 hex. */
  piecesRoot?: string;
}

export interface ExternalTorrent {
  /** v1 infohash, 40 hex: the swarm every client meets in. */
  infohash: string;
  name: string;
  pieceLength: number;
  /** SHA-1 hex per piece. */
  pieces: string[];
  length: number;
  files: ExternalFile[];
}

/** Refuse a path a client would write outside its download folder. */
function safePath(path: string): boolean {
  if (!path || path.length > 4096 || path.includes("\0") || path.includes("\\")) return false;
  if (path.startsWith("/") || /^[a-zA-Z]:/.test(path)) return false;
  return path.split("/").every((s) => s !== "" && s !== "." && s !== "..");
}

export async function readExternalTorrent(buf: Buffer): Promise<ExternalTorrent> {
  if (buf.length > MAX_EXTERNAL_TORRENT_BYTES) throw new Error("torrent file too large");
  let t: Awaited<ReturnType<typeof parseTorrent>> & { files?: Array<{ path: string; length: number; offset: number }> };
  try {
    t = (await parseTorrent(buf)) as typeof t;
  } catch (err) {
    throw new Error(`not a valid .torrent: ${(err as Error).message}`);
  }
  if (!t.infoHash || !/^[0-9a-f]{40}$/.test(t.infoHash) || !t.pieces?.length || !t.pieceLength || t.length === undefined) {
    throw new Error("not a complete v1 or hybrid .torrent (a v2-only torrent has no v1 swarm)");
  }
  const files = t.files ?? [];
  if (!files.length || files.length > MAX_FILES) throw new Error("bad file list");
  if (Math.ceil(t.length / t.pieceLength) !== t.pieces.length) throw new Error("piece count does not match the length");
  const roots = v2Roots(buf);
  const attrs = padAttrs(buf);
  const out: ExternalFile[] = files.map((f, index) => {
    const path = String(f.path).split(/[\\/]+/).join("/");
    if (!safePath(path)) throw new Error(`unsafe file path in torrent: ${JSON.stringify(path.slice(0, 200))}`);
    const pad = attrs[index] === true || /(^|\/)\.pad\/[^/]*$/.test(path);
    const root = roots.get(path);
    return { index, path, offset: f.offset, length: f.length, pad, ...(root && root.length === f.length ? { piecesRoot: root.root } : {}) };
  });
  return { infohash: t.infoHash.toLowerCase(), name: String(t.name), pieceLength: t.pieceLength, pieces: t.pieces.map((p) => p.toLowerCase()), length: t.length, files: out };
}

/** The info dictionary, when the torrent is canonical bencode (null otherwise: then only its v1 side is used). */
function infoDict(buf: Buffer): BDict | null {
  try {
    const top = decode(buf).value;
    const info = top instanceof BDict ? top.get("info") : undefined;
    return info instanceof BDict ? info : null;
  } catch {
    return null;
  }
}

/** Path → pieces root and length, from a v2 "file tree". Paths are written the way readExternalTorrent writes them. */
function v2Roots(buf: Buffer): Map<string, { root: string; length: number }> {
  const out = new Map<string, { root: string; length: number }>();
  const info = infoDict(buf);
  const tree = info?.get("file tree");
  if (!info || !(tree instanceof BDict)) return out;
  const name = info.get("name");
  const multi = Array.isArray(info.get("files"));
  const prefix = multi && Buffer.isBuffer(name) ? `${name.toString("utf8")}/` : "";
  const walk = (node: BValue, parts: string[], depth: number) => {
    if (!(node instanceof BDict) || depth > 64 || out.size > MAX_FILES) return;
    for (const [k, v] of node.entries) {
      if (k.length === 0) {
        if (!(v instanceof BDict)) continue;
        const root = v.get("pieces root");
        const length = v.get("length");
        if (typeof length === "number" && Buffer.isBuffer(root) && root.length === 32) out.set(prefix + parts.join("/"), { root: root.toString("hex"), length });
      } else walk(v, [...parts, k.toString("utf8")], depth + 1);
    }
  };
  walk(tree, [], 0);
  return out;
}

/** Per v1 file index: whether its BEP 47 "attr" marks it as padding. */
function padAttrs(buf: Buffer): boolean[] {
  const files = infoDict(buf)?.get("files");
  if (!Array.isArray(files)) return [];
  return files.map((f) => {
    const attr = f instanceof BDict ? f.get("attr") : undefined;
    return Buffer.isBuffer(attr) && attr.toString("latin1").includes("p");
  });
}

/** The external pieces that hold bytes [start, end) of the torrent's data. */
export function piecesCovering(ext: Pick<ExternalTorrent, "pieceLength" | "pieces">, start: number, end: number): { first: number; last: number } {
  return { first: Math.floor(start / ext.pieceLength), last: Math.min(ext.pieces.length - 1, Math.floor((end - 1) / ext.pieceLength)) };
}

export function externalPieceSize(ext: Pick<ExternalTorrent, "pieceLength" | "pieces" | "length">, index: number): number {
  return index === ext.pieces.length - 1 ? ext.length - index * ext.pieceLength : ext.pieceLength;
}
