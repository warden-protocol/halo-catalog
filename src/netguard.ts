import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Keeping downloads from arbitrary links off this machine and the local network. A link someone
 * pastes (or a redirect it answers with) could name a host that resolves to a loopback, private,
 * link-local or carrier-NAT address: a router's admin page, a cloud metadata service, another
 * program on this computer. Every hop is resolved first and refused unless every address it
 * resolves to is public.
 *
 * What this doesn't cover: the address is resolved again by the connection itself, so a DNS
 * server that answers differently the second time (rebinding) could still slip through. The
 * response is only ever treated as a model file to hash, never shown or executed.
 */

export type ResolveHost = (host: string) => Promise<string[]>;

export const systemResolve: ResolveHost = async (host) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** Loopback, private, link-local, carrier-NAT, multicast, unspecified and other non-public addresses (IPv4, IPv6, IPv4-mapped). */
export function isNonPublicAddress(ip: string): boolean {
  let s = ip.toLowerCase().replace(/^\[|\]$/g, "");
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s) ?? /^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (mapped) s = mapped[1]!;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (m) {
    const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 || // "this network", private, loopback, multicast and reserved
      (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
      (a === 169 && b === 254) || // link-local (cloud metadata lives here)
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && c === 0) || // IETF protocol assignments
      (a === 198 && (b === 18 || b === 19)) // benchmarking
    );
  }
  if (!s.includes(":")) return true; // not an address at all
  if (s === "::" || s === "::1") return true;
  // IPv4-mapped in hex form (::ffff:7f00:1).
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
  if (hex) {
    const hi = parseInt(hex[1]!, 16);
    const lo = parseInt(hex[2]!, 16);
    return isNonPublicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const first = parseInt(s.split(":")[0] || "0", 16);
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00; // unique local, link-local, multicast
}

export class PrivateHostError extends Error {}

/** Throws unless the URL's host is a public name whose every address is public. */
export function publicHostGuard(resolve: ResolveHost = systemResolve): (url: URL) => Promise<void> {
  return async (url: URL) => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    const refuse = () => new PrivateHostError(`That link leads to this computer or a private network (${url.host}), so it wasn't opened. Use a link to a public website.`);
    if (isIP(host)) {
      if (isNonPublicAddress(host)) throw refuse();
      return;
    }
    if (!host || host === "localhost" || /\.(local|localhost|internal|lan|home|intranet)$/i.test(host)) throw refuse();
    let addrs: string[];
    try {
      addrs = await resolve(host);
    } catch {
      throw new PrivateHostError(`Couldn't find ${host}. Check the link and your internet connection.`);
    }
    if (!addrs.length || addrs.some(isNonPublicAddress)) throw refuse();
  };
}
