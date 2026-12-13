import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import { WebTorrentEngine } from "../src/engine/webtorrent.js";
import { ProofTokens, proveEndpoint } from "../src/proof.js";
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
    // Only someone holding a token the seeder issued gets a signature. Anyone else who connects
    // (no token, a made-up one) gets silence: nothing that links the wallet to this address.
    const token = seeder.proofToken("https://indexer.example")!;
    assert.match(token, /^[0-9a-f]{48}$/, "192 random bits");
    assert.equal(seeder.proofToken("https://indexer.example"), token, "stable until it rotates");
    assert.notEqual(seeder.proofToken("https://other.example"), token, "one per indexer");
    for (const bad of [undefined, "ab".repeat(24), token.slice(0, -2) + (token.endsWith("00") ? "11" : "00")]) {
      const refused = await proveEndpoint({ endpoint: seeder.endpoint()!, infohash: bt.infohash, ...(bad ? { token: bad } : {}), timeoutMs: 1_500 });
      assert.equal(refused.ok, false);
      assert.match(!refused.ok ? refused.error : "", /timed out \(waiting for the proof\)/, "no answer at all, not an error message");
      assert.doesNotMatch(JSON.stringify(refused), new RegExp(wallet.address.slice(2), "i"));
    }
    assert.equal(plain.proofToken("https://indexer.example"), undefined, "an engine without a wallet issues nothing");
    const ok = await proveEndpoint({ endpoint: seeder.endpoint()!, infohash: bt.infohash, token, timeoutMs: 10_000 });
    assert.ok(ok.ok, !ok.ok ? ok.error : "");
    assert.equal(ok.ok && ok.address, wallet.address);
    assert.equal(ok.ok && ok.ip, "127.0.0.1");
    // An engine without a wallet can't prove anything; a torrent it doesn't have isn't even accepted.
    const none = await proveEndpoint({ endpoint: plain.endpoint()!, infohash: bt.infohash, timeoutMs: 5_000 });
    assert.equal(none.ok, false);
    const other = await proveEndpoint({ endpoint: seeder.endpoint()!, infohash: "ab".repeat(20), token, timeoutMs: 3_000 });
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

    // 0% verified: told apart by asking Transmission whether it can see the folder at all.
    const { EngineCannotReadError } = await import("../src/engine/transmission.js");
    let freeSpace: (path: string) => unknown = () => ({ result: "success", arguments: { path: a.dir, "size-bytes": -1 } });
    server.removeAllListeners("request");
    server.on("request", async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      if (req.headers["x-transmission-session-id"] !== "s2") return void res.writeHead(409, { "X-Transmission-Session-Id": "s2" }).end();
      const call = JSON.parse(body);
      calls.push(call);
      const torrents = [{ id: 1, hashString: bt.infohash, percentDone: 0, status: 0, error: 0, errorString: "" }];
      if (call.method === "free-space") return void res.writeHead(200).end(JSON.stringify(freeSpace(call.arguments.path)));
      res.writeHead(200).end(JSON.stringify({ result: "success", arguments: call.method === "torrent-add" ? { "torrent-duplicate": { hashString: bt.infohash } } : { torrents } }));
    });
    // an older Transmission answers -1, a newer one answers with an error: both mean "not there"
    for (const answer of [() => ({ result: "success", arguments: { "size-bytes": -1 } }), () => ({ result: "No such file or directory" })]) {
      freeSpace = answer;
      calls.length = 0;
      await assert.rejects(failing.seed(bt.torrent, a.dir), (err: Error) => err instanceof EngineCannotReadError && /can't see the folder/.test(err.message) && err.message.includes(a.dir) && !/does not verify/.test(err.message));
      assert.equal(calls.slice(-1)[0]!.method, "torrent-remove", "nothing is left behind in Transmission");
      // known to Transmission from an earlier try: pointed at the folder asked for now, before verifying
      const moved = calls.find((c) => c.method === "torrent-set-location")!;
      assert.deepEqual([moved.arguments.location, moved.arguments.move], [a.dir, false]);
      assert.ok(calls.findIndex((c) => c.method === "torrent-set-location") < calls.findIndex((c) => c.method === "torrent-verify"));
    }
    // it sees the folder, the file is whole here, and it still read nothing: a link it can't follow
    freeSpace = () => ({ result: "success", arguments: { "size-bytes": 1e9 } });
    await assert.rejects(failing.seed(bt.torrent, a.dir), (err: Error) => err instanceof EngineCannotReadError && /can't read/.test(err.message) && /link to the model file/.test(err.message));
    // the file really isn't there: the plain message, not a guess about folders
    const nowhere = await mkdtemp(join(tmpdir(), "halo-engine-none-"));
    await assert.rejects(failing.seed(bt.torrent, nowhere), (err: Error) => !(err instanceof EngineCannotReadError) && /missing or does not verify \(0%\)/.test(err.message));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("proof tokens: per indexer, rotated, the previous one honoured briefly, compared without leaking which part differs", () => {
  let now = 1_000_000;
  const t = new ProofTokens({ rotateMs: 1000, graceMs: 100, now: () => now });
  assert.equal(t.accepts("ab".repeat(24)), false, "nothing issued yet");
  const a1 = t.issue("a");
  const b1 = t.issue("b");
  assert.ok(t.accepts(a1) && t.accepts(b1));
  for (const bad of [undefined, null, 5, {}, [a1], "", a1.toUpperCase(), a1 + "0", a1.slice(2), "zz".repeat(24)]) assert.equal(t.accepts(bad), false, String(bad));
  now += 999;
  assert.equal(t.issue("a"), a1);
  now += 2;
  const a2 = t.issue("a");
  assert.notEqual(a2, a1, "rotated");
  assert.ok(t.accepts(a2) && t.accepts(a1), "the previous token still works for a short while");
  now += 101;
  assert.equal(t.accepts(a1), false, "and then it doesn't");
  assert.ok(t.accepts(a2) && t.accepts(b1));
});

test("an indexer asking an older seeder (which sent no token) still gets its proof", async () => {
  // An older seeder answers any well-formed request: stand in for it with tokens that accept everything.
  const wallet = Wallet.createRandom();
  const content = Buffer.concat([Buffer.from("GGUF"), randomBytes(300 * 1024)]);
  const a = await blobDir(content);
  const bt = await createBlobTorrent(a.path, content.length);
  const old = new WebTorrentEngine({ proofSigner: wallet });
  (old.proofTokens as unknown as { accepts: () => boolean }).accepts = () => true;
  try {
    await old.ready();
    await old.seed(bt.torrent, a.dir);
    const r = await proveEndpoint({ endpoint: old.endpoint()!, infohash: bt.infohash, timeoutMs: 10_000 });
    assert.ok(r.ok && r.address === wallet.address);
    // And an unknown field in the request (a token it never issued) doesn't confuse it.
    const withToken = await proveEndpoint({ endpoint: old.endpoint()!, infohash: bt.infohash, token: "cd".repeat(24), timeoutMs: 10_000 });
    assert.ok(withToken.ok);
  } finally {
    await old.stop();
  }
});

test("peer ids: the client is named when the id follows the usual form, and never guessed", async () => {
  const { clientFromPeerId } = await import("../src/engine/peerid.js");
  const id = (prefix: string) => Buffer.concat([Buffer.from(prefix, "latin1"), randomBytes(20 - prefix.length)]);
  assert.equal(clientFromPeerId(id("-TR4140-")), "Transmission 4.1.4");
  assert.equal(clientFromPeerId(id("-TR3000-")), "Transmission 3.00");
  assert.equal(clientFromPeerId(id("-qB4650-")), "qBittorrent 4.6.5");
  assert.equal(clientFromPeerId(id("-WW0208-").toString("hex")), "WebTorrent 2.8");
  assert.equal(clientFromPeerId(id("-DE13F0-")), "Deluge");
  assert.equal(clientFromPeerId(id("-ZZ1234-")), "", "an unknown client stays unnamed");
  assert.equal(clientFromPeerId(id("M7-10-5--")), "");
  assert.equal(clientFromPeerId(randomBytes(3)), "");
  assert.equal(clientFromPeerId(null), "");
});
