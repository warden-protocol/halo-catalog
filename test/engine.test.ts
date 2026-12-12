import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import { WebTorrentEngine } from "../src/engine/webtorrent.js";
import { proveEndpoint } from "../src/proof.js";
import { signEndpointProof, verifyEndpointProof } from "../src/protocol.js";
import { createBlobTorrent } from "../src/torrent.js";

async function blobDir(content: Buffer) {
  const dir = join(await mkdtemp(join(tmpdir(), "halo-engine-")), "blobs");
  await mkdir(dir, { recursive: true });
  const name = `sha256-${createHash("sha256").update(content).digest("hex")}`;
  const path = join(dir, name);
  await writeFile(path, content);
  return { dir, name, path };
}

test("two WebTorrent engines: A seeds a blob in place, B downloads it via addPeer", async () => {
  const content = Buffer.concat([Buffer.from("GGUF"), randomBytes(1024 * 1024 + 12345)]);
  const a = await blobDir(content);
  const before = await stat(a.path);
  const bt = await createBlobTorrent(a.path, content.length);

  const seeder = new WebTorrentEngine();
  const leecher = new WebTorrentEngine();
  try {
    await seeder.ready();
    await seeder.seed(bt.torrent, a.dir);
    const endpoint = seeder.endpoint();
    assert.match(endpoint ?? "", /^127\.0\.0\.1:\d+$/);

    const target = join(await mkdtemp(join(tmpdir(), "halo-engine-dl-")), "staging");
    leecher.addPeer(endpoint!);
    let progressCalls = 0;
    await leecher.download(bt.torrent, target, { timeoutMs: 30_000, onProgress: () => progressCalls++ });
    assert.ok(progressCalls > 0);
    assert.ok((await readFile(join(target, a.name))).equals(content));

    // The seeder's file was only read: same bytes, same mtime.
    const after = await stat(a.path);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.equal(after.size, before.size);
    assert.ok((await readFile(a.path)).equals(content));
  } finally {
    await leecher.stop();
    await seeder.stop();
  }
  // stop() never deletes data
  assert.ok((await readFile(a.path)).equals(content));
});

test("endpoint proof: the seeder's engine signs a fresh nonce with its wallet; nobody else's wallet passes", async () => {
  const content = Buffer.concat([Buffer.from("GGUF"), randomBytes(600 * 1024)]);
  const a = await blobDir(content);
  const bt = await createBlobTorrent(a.path, content.length);
  const wallet = Wallet.createRandom();
  const seeder = new WebTorrentEngine({ proofSigner: wallet });
  const plain = new WebTorrentEngine();
  const leecher = new WebTorrentEngine();
  try {
    await Promise.all([seeder.ready(), plain.ready(), leecher.ready()]);
    await seeder.seed(bt.torrent, a.dir);
    await plain.seed(bt.torrent, a.dir);
    const ok = await proveEndpoint({ endpoint: seeder.endpoint()!, infohash: bt.infohash, timeoutMs: 10_000 });
    assert.ok(ok.ok, !ok.ok ? ok.error : "");
    assert.equal(ok.ok && ok.address, wallet.address);
    assert.equal(ok.ok && ok.ip, "127.0.0.1");
    // An engine without a wallet can't prove anything; a torrent it doesn't have isn't even accepted.
    const none = await proveEndpoint({ endpoint: plain.endpoint()!, infohash: bt.infohash, timeoutMs: 5_000 });
    assert.equal(none.ok, false);
    const other = await proveEndpoint({ endpoint: seeder.endpoint()!, infohash: "ab".repeat(20), timeoutMs: 3_000 });
    assert.equal(other.ok, false);
    const closed = await proveEndpoint({ endpoint: "127.0.0.1:1", infohash: bt.infohash, timeoutMs: 3_000 });
    assert.equal(closed.ok, false);

    // A proof is bound to its nonce and infohash, and to the wallet that signed it.
    const nonce = "11".repeat(32);
    const p = await signEndpointProof(wallet, bt.infohash, nonce);
    assert.equal(verifyEndpointProof(p, nonce, bt.infohash), wallet.address);
    assert.throws(() => verifyEndpointProof(p, "22".repeat(32), bt.infohash), /different request/);
    assert.throws(() => verifyEndpointProof({ ...p, proof: { ...p.proof, address: Wallet.createRandom().address } }, nonce, bt.infohash), /signature/);

    // Infohash only: metadata comes from the peer (BEP 9), then the bytes, checked as usual.
    const target = join(await mkdtemp(join(tmpdir(), "halo-engine-magnet-")), "staging");
    leecher.addPeer(seeder.endpoint()!);
    await leecher.downloadByInfohash(bt.infohash, { name: a.name, length: content.length }, target, { timeoutMs: 30_000 });
    assert.ok((await readFile(join(target, a.name))).equals(content));
  } finally {
    await leecher.stop();
    await plain.stop();
    await seeder.stop();
  }
});

test("infohash-only download refuses metadata that doesn't describe the signed file", async () => {
  const content = randomBytes(300 * 1024);
  const a = await blobDir(content);
  const bt = await createBlobTorrent(a.path, content.length);
  const seeder = new WebTorrentEngine();
  const leecher = new WebTorrentEngine();
  try {
    await Promise.all([seeder.ready(), leecher.ready()]);
    await seeder.seed(bt.torrent, a.dir);
    leecher.addPeer(seeder.endpoint()!);
    const target = join(await mkdtemp(join(tmpdir(), "halo-engine-magnet-bad-")), "staging");
    await assert.rejects(leecher.downloadByInfohash(bt.infohash, { name: a.name, length: content.length + 1 }, target, { timeoutMs: 20_000 }), /doesn't match/);
  } finally {
    await leecher.stop();
    await seeder.stop();
  }
});

test("seed refuses a file that does not match the torrent, without touching it", async () => {
  const content = Buffer.concat([Buffer.from("GGUF"), randomBytes(600 * 1024)]);
  const a = await blobDir(content);
  const bt = await createBlobTorrent(a.path, content.length);
  const corrupt = Buffer.from(content);
  corrupt[corrupt.length - 1]! ^= 0xff;
  await writeFile(a.path, corrupt);
  const before = await stat(a.path);
  const engine = new WebTorrentEngine();
  try {
    await assert.rejects(engine.seed(bt.torrent, a.dir), /does not match/);
    const missing = await mkdtemp(join(tmpdir(), "halo-engine-empty-"));
    await assert.rejects(engine.seed(bt.torrent, missing), /does not exist/);
  } finally {
    await engine.stop();
  }
  const after = await stat(a.path);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.ok((await readFile(a.path)).equals(corrupt));
});

test("TransmissionEngine: session-id dance, basic auth, add with metainfo, verify, seed/download polling", async () => {
  const { createServer } = await import("node:http");
  const { TransmissionEngine } = await import("../src/engine/transmission.js");
  const content = Buffer.concat([Buffer.from("GGUF"), randomBytes(300 * 1024)]);
  const a = await blobDir(content);
  const bt = await createBlobTorrent(a.path, content.length);

  const calls: Array<{ method: string; arguments: any }> = [];
  let status = 0;
  let percentDone = 0;
  let polls = 0;
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Basic ${Buffer.from("u:p").toString("base64")}`) {
      res.writeHead(401).end();
      return;
    }
    if (req.headers["x-transmission-session-id"] !== "sess-1") {
      res.writeHead(409, { "X-Transmission-Session-Id": "sess-1" }).end();
      return;
    }
    let body = "";
    for await (const c of req) body += c;
    const call = JSON.parse(body);
    calls.push(call);
    const reply = (args: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ result: "success", arguments: args }));
    switch (call.method) {
      case "session-get":
        return reply({ "peer-port": 51413 });
      case "torrent-add":
        status = call.arguments.paused ? 0 : 4;
        percentDone = 0;
        return reply({ "torrent-added": { id: 1, hashString: bt.infohash, name: a.name } });
      case "torrent-verify":
        status = 2;
        return reply({});
      case "torrent-start":
        status = percentDone >= 1 ? 6 : 4;
        return reply({});
      case "torrent-get": {
        polls++;
        if (status === 2 && polls > 1) [status, percentDone] = [0, 1]; // verify finishes
        if (status === 4) percentDone = Math.min(1, percentDone + 0.5); // "downloading"
        return reply({ torrents: [{ id: 1, hashString: bt.infohash, percentDone, status, error: 0, errorString: "", haveValid: Math.round(percentDone * content.length), peersConnected: 1 }] });
      }
      case "torrent-remove":
        return reply({});
      default:
        res.writeHead(200).end(JSON.stringify({ result: `unknown method ${call.method}` }));
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as import("node:net").AddressInfo).port;
  try {
    const engine = new TransmissionEngine({ url: `http://127.0.0.1:${port}/transmission/rpc`, username: "u", password: "p", host: "seed.example", pollMs: 5 });
    assert.equal(engine.endpoint(), null);
    await engine.ready();
    assert.equal(engine.endpoint(), "seed.example:51413");

    await engine.seed(bt.torrent, a.dir);
    const add = calls.find((c) => c.method === "torrent-add")!;
    assert.equal(add.arguments["download-dir"], a.dir);
    assert.equal(add.arguments.paused, true);
    assert.ok(Buffer.from(add.arguments.metainfo, "base64").equals(Buffer.from(bt.torrent)));
    assert.deepEqual(calls.slice(-1)[0]!.method, "torrent-start");

    let progress = 0;
    await engine.download(bt.torrent, "/tmp/staging", { onProgress: () => progress++, timeoutMs: 5000 });
    assert.ok(progress >= 2);
    await engine.remove(bt.infohash);
    assert.equal(calls.slice(-1)[0]!.arguments["delete-local-data"], false);

    // a seed whose verify stops short of 100% is refused and removed
    calls.length = 0;
    const failing = new TransmissionEngine({ url: `http://127.0.0.1:${port}/transmission/rpc`, username: "u", password: "p", pollMs: 5 });
    server.removeAllListeners("request");
    server.on("request", async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      if (req.headers["x-transmission-session-id"] !== "s2") return void res.writeHead(409, { "X-Transmission-Session-Id": "s2" }).end();
      const call = JSON.parse(body);
      calls.push(call);
      const torrents = [{ id: 1, hashString: bt.infohash, percentDone: 0.25, status: 0, error: 0, errorString: "" }];
      res.writeHead(200).end(JSON.stringify({ result: "success", arguments: call.method === "torrent-add" ? { "torrent-added": { hashString: bt.infohash } } : { torrents } }));
    });
    await assert.rejects(failing.seed(bt.torrent, a.dir), /does not verify/);
    assert.equal(calls.slice(-1)[0]!.method, "torrent-remove");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});
