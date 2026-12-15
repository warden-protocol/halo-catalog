// Minimal typings for the WebTorrent-family packages, which ship untyped ESM.
declare module "create-torrent" {
  const createTorrent: (input: unknown, opts: Record<string, unknown>, cb: (err: Error | null, torrent: Uint8Array) => void) => void;
  export default createTorrent;
}
declare module "parse-torrent" {
  interface ParsedTorrent {
    infoHash?: string;
    name?: string | string[];
    length?: number;
    pieceLength?: number;
    lastPieceLength: number;
    pieces?: string[];
    announce?: string[];
    urlList?: string[];
  }
  const parseTorrent: (input: Buffer | string) => Promise<ParsedTorrent>;
  export default parseTorrent;
  export function toTorrentFile(parsed: ParsedTorrent): Buffer;
  export function toMagnetURI(parsed: ParsedTorrent): string;
}
declare module "webtorrent";
declare module "bittorrent-protocol";
declare module "ut_metadata";
declare module "bittorrent-tracker";
declare module "bittorrent-dht";
declare module "fs-chunk-store";
