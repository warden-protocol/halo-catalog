import { isIP } from "node:net";

/**
 * The network a seeder's IP belongs to, for capping points: one /24 for IPv4 and one /64 for
 * IPv6 (what a single home connection or server usually gets). Many wallets or ports behind
 * one connection share one cap. Returns null for something that is not an IP address.
 */
export function netPrefix(ip: string): string | null {
  const v4 = ip.replace(/^::ffff:/i, "");
  if (isIP(v4) === 4) return `${v4.split(".").slice(0, 3).join(".")}.0/24`;
  if (isIP(ip) !== 6) return null;
  return `${expandIPv6(ip).slice(0, 4).join(":")}::/64`;
}

/** Eight 4-digit lower-case groups. */
export function expandIPv6(ip: string): string[] {
  let s = ip.toLowerCase().replace(/%.*$/, "");
  // A trailing dotted IPv4 part becomes two groups.
  const m = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (m) {
    const [a, b, c, d] = m.slice(1).map(Number) as [number, number, number, number];
    s = s.slice(0, m.index) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = s.includes("::") ? s.split("::") : [s, undefined];
  const h = head ? head.split(":") : [];
  const t = tail !== undefined ? (tail ? tail.split(":") : []) : [];
  const groups = tail !== undefined ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  return groups.map((g) => g.padStart(4, "0"));
}
