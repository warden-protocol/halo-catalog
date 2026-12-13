/**
 * Name the program behind a BitTorrent peer id. Most clients use the "Azureus style": a dash, two
 * letters for the client, four characters for the version, a dash ("-TR4140-" is Transmission
 * 4.1.4). Anything else is left unnamed rather than guessed.
 */
const CLIENTS: Record<string, string> = {
  AZ: "Vuze",
  BI: "BiglyBT",
  BT: "BitTorrent",
  DE: "Deluge",
  FD: "Free Download Manager",
  KT: "KTorrent",
  LT: "libtorrent",
  lt: "libtorrent",
  qB: "qBittorrent",
  TR: "Transmission",
  UT: "µTorrent",
  UM: "µTorrent",
  WW: "WebTorrent",
  WD: "WebTorrent Desktop",
  TL: "Tribler",
  A2: "aria2",
  FL: "Flud",
  PI: "PikPak",
  XL: "Xunlei",
  SD: "Xunlei",
  TX: "Tixati",
  RT: "rTorrent",
};

/** `peerId` is 20 bytes, as a hex string or a buffer. */
export function clientFromPeerId(peerId: string | Uint8Array | null | undefined): string {
  if (!peerId) return "";
  const bytes = typeof peerId === "string" ? Buffer.from(peerId, "hex") : Buffer.from(peerId);
  if (bytes.length < 8 || bytes[0] !== 0x2d || bytes[7] !== 0x2d) return "";
  const text = bytes.subarray(1, 7).toString("latin1");
  if (!/^[A-Za-z0-9~]{2}[A-Za-z0-9.\-]{4}$/.test(text)) return "";
  const v = text.slice(2);
  const code = text.slice(0, 2);
  let version = "";
  if (/^\d{4}$/.test(v)) {
    // Transmission 4 and later: major, minor, patch, then a build mark ("4140" is 4.1.4). Before: major and a two-digit minor ("2940" is 2.94).
    if (code === "TR") version = Number(v[0]) >= 4 ? `${v[0]}.${v[1]}.${v[2]}` : `${v[0]}.${v.slice(1, 3)}`;
    // WebTorrent: two digits each for major and minor ("0208" is 2.8).
    else if (code === "WW") version = `${Number(v.slice(0, 2))}.${Number(v.slice(2))}`;
    // Most others: one digit per part, the last one a build number that is usually 0.
    else version = `${v[0]}.${v[1]}.${v[2]}`;
  }
  const name = CLIENTS[code];
  if (!name) return "";
  return version ? `${name} ${version}` : name;
}
