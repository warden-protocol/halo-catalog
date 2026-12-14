/**
 * Reachability helpers for seeders behind a home router.
 *
 * Other people can only download from you if they can open a connection to your
 * BitTorrent port. That needs (1) the address the internet sees, not the Mac's
 * 192.168.x.x LAN address, and (2) the router forwarding the port to this Mac.
 * openRouterPort asks the router to forward it automatically (UPnP / NAT-PMP);
 * when the router refuses, routerHelp explains how to forward it by hand.
 */
import { createRequire } from "node:module";
import { networkInterfaces } from "node:os";

const require = createRequire(import.meta.url);

export interface PortMapping {
  /** True when the router accepted the forwarding request. */
  mapped: boolean;
  /** The router's public IP as it reported it, when it did. */
  externalIp: string | null;
  /** Remove the mapping (also stops the periodic refresh). */
  close(): Promise<void>;
}

/** Ask the router (UPnP or NAT-PMP) to forward TCP `port` to this machine. Never throws. */
export async function openRouterPort(port: number, opts: { timeoutMs?: number; description?: string } = {}): Promise<PortMapping> {
  let client: any = null;
  const close = async () => {
    const c = client;
    client = null;
    await c?.destroy().catch(() => {});
  };
  try {
    const NatAPI = require("@silentbot1/nat-api");
    client = new NatAPI({ enableUPNP: true, enablePMP: true, description: opts.description ?? "Halo Catalog" });
    const timeout = new Promise<false>((resolve) => setTimeout(() => resolve(false), opts.timeoutMs ?? 8000));
    const mapped = await Promise.race([
      client.map({ publicPort: port, privatePort: port, protocol: "TCP" }).catch(() => false),
      timeout,
    ]);
    const externalIp = mapped
      ? await Promise.race([client.externalIp().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 3000))])
      : null;
    if (!mapped) await close();
    return { mapped: Boolean(mapped), externalIp: typeof externalIp === "string" ? externalIp : null, close };
  } catch {
    await close();
    return { mapped: false, externalIp: null, close };
  }
}

/** This machine's LAN IPv4 address (what a router's port-forwarding page asks for). */
export function localIPv4(): string | null {
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  }
  return null;
}

/** True for loopback, private (RFC 1918), link-local and CGNAT IPv4 / ULA IPv6 addresses. */
export function isPrivateAddress(ip: string): boolean {
  const v4 = ip.replace(/^::ffff:/, "");
  const m = v4.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a === 0;
  }
  const l = ip.toLowerCase();
  return l === "::1" || l.startsWith("fc") || l.startsWith("fd") || l.startsWith("fe80");
}

/** Plain-language steps for forwarding the port by hand. */
export function routerHelp(port: number, lanIp: string | null): string {
  return [
    `Your router isn't letting other people connect to you. Downloading still works; to share, forward port ${port} to this computer:`,
    `1. Open your router's admin page (often http://192.168.1.1 or http://192.168.0.1, or your router's app).`,
    `2. Find "Port forwarding" (sometimes under Advanced, NAT or Firewall).`,
    `3. Add a rule: TCP port ${port} → ${lanIp ?? "this computer's local address"}, port ${port}.`,
    `   Or turn on "UPnP" and Halo Catalog will open the port by itself.`,
    `4. Come back here and press "Check again".`,
  ].join("\n");
}
