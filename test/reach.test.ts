import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import type { IncomingMessage } from "node:http";
import { observedIp } from "../src/indexer/http.js";
import { isPrivateAddress, routerHelp } from "../src/reach.js";

const fakeReq = (remote: string, headers: Record<string, string> = {}) =>
  ({ socket: { remoteAddress: remote }, headers }) as unknown as IncomingMessage;

test("private address detection covers LAN, loopback, CGNAT and ULA", () => {
  for (const ip of ["192.168.3.247", "10.0.0.5", "172.20.1.1", "127.0.0.1", "100.64.0.1", "169.254.1.1", "::1", "fd00::1", "::ffff:192.168.1.2"])
    assert.equal(isPrivateAddress(ip), true, ip);
  for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2a01:4f8::1"]) assert.equal(isPrivateAddress(ip), false, ip);
});

test("observedIp trusts proxy headers only from loopback", () => {
  assert.equal(observedIp(fakeReq("127.0.0.1", { "cf-connecting-ip": "203.0.113.9" }), undefined, true), "203.0.113.9");
  assert.equal(observedIp(fakeReq("::ffff:127.0.0.1", { "x-forwarded-for": "203.0.113.7, 10.0.0.1" }), undefined, true), "203.0.113.7");
  // A direct client can't spoof its address with a header.
  assert.equal(observedIp(fakeReq("198.51.100.4", { "cf-connecting-ip": "203.0.113.9" })), "198.51.100.4");
  // Garbage header from the proxy falls back to the socket address.
  assert.equal(observedIp(fakeReq("127.0.0.1", { "cf-connecting-ip": "not-an-ip" }), undefined, true), "127.0.0.1");
});

test("router help names the port and the Mac's LAN address", () => {
  const help = routerHelp(6881, "192.168.3.247");
  assert.match(help, /TCP port 6881 → 192\.168\.3\.247/);
  assert.match(help, /UPnP/);
});

test("indexer /whoami and /reach report the caller and probe only its own address", async () => {
  const { startHttp } = await import("../src/indexer/http.js");
  const http = await startHttp({} as never, "127.0.0.1", 0);
  const open = createServer((s) => s.end());
  await new Promise<void>((r) => open.listen(0, "127.0.0.1", r));
  const openPort = (open.address() as { port: number }).port;
  try {
    assert.deepEqual(await (await fetch(`${http.url}/whoami`)).json(), { ip: "127.0.0.1" });
    const yes = await (await fetch(`${http.url}/reach?port=${openPort}`)).json();
    assert.equal(yes.reachable, true);
    open.close();
    await new Promise((r) => setTimeout(r, 50));
    const no = await (await fetch(`${http.url}/reach?port=${openPort}`)).json();
    assert.equal(no.reachable, false);
    assert.equal((await fetch(`${http.url}/reach?port=0`)).status, 400);
  } finally {
    open.close();
    await http.close();
  }
});
