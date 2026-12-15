import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import type { ChallengeArgs } from "../src/api.js";
import Wire from "bittorrent-protocol";
import BitField from "bitfield";
import { challengePiece, newPeerId } from "../src/challenge.js";
import { mergeCatalogs } from "../src/client.js";
import { WebTorrentEngine } from "../src/engine/webtorrent.js";
import { buildEntry, publicSeedersOf, rankCatalog } from "../src/indexer/views.js";
import type { PeerFinder } from "../src/indexer/swarm.js";
import { torrentRefOf } from "../src/manifest.js";
import { signSeedClaim } from "../src/protocol.js";
import { createBlobTorrent, readTorrent } from "../src/torrent.js";
import { FakeChain, filesManifest, makeIndexer } from "./fake-chain.js";

const sha256Hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

async function blobDir(content: Buffer, sha256: string) {
  const dir = join(await mkdtemp(join(tmpdir(), "halo-public-")), "blobs");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `sha256-${sha256}`), content);
  return dir;
}

/** A plain BitTorrent peer that holds every piece but the last: a downloader still in progress. */
async function downloader(content: Buffer, pieceLength: number): Promise<{ endpoint: string; close(): void }> {
  const pieces = Math.ceil(content.length / pieceLength);
  const server = net.createServer((sock) => {
    sock.on("error", () => {});
    const wire = new Wire("tcpIncoming");
    wire.on("error", () => {});
    sock.pipe(wire).pipe(sock);
    wire.on("handshake", (infoHash: string) => {
      wire.handshake(infoHash, newPeerId());
      const bf = new BitField(pieces);
      for (let i = 0; i < pieces - 1; i++) bf.set(i, true);
      wire.bitfield(bf);
    });
    wire.on("interested", () => wire.unchoke());
    wire.on("request", (index: number, offset: number, length: number, cb: (err: Error | null, buf?: Buffer) => void) => {
      const at = index * pieceLength + offset;
      cb(null, content.subarray(at, at + length));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as net.AddressInfo).port;
  return { endpoint: `127.0.0.1:${port}`, close: () => server.close() };
}

test("public seeders: other clients holding the whole file are counted by network; downloaders, Halo seeders and private addresses aren't", async () => {
  const publisher = Wallet.createRandom();
  const haloWallet = Wallet.createRandom();
  const content = Buffer.concat([Buffer.from("GGUF"), randomBytes(700_000)]);
  const sha256 = sha256Hex(content);
  const fullDir = await blobDir(content, sha256);
  const t = await createBlobTorrent(join(fullDir, `sha256-${sha256}`), content.length);
  const m = await filesManifest(publisher, { name: "pub", files: [{ path: "m.gguf", size: content.length, sha256, torrent: torrentRefOf(t) }] });

  const c = new FakeChain();
  c.publish(m, 10);
  c.head = 20;

  // What the DHT "returns": public addresses standing for the local engines below.
  const SEEDER = "203.0.113.5:6881";
  const SEEDER_OTHER_PORT = "203.0.113.77:51413"; // same /24 as SEEDER: one network, one seeder
  const LEECHER = "198.51.100.7:6881";
  const HALO = "192.0.2.9:6881"; // a proven Halo seeder, counted already
  const PRIVATE = "192.168.1.5:6881";
  const real = new Map<string, string>();
  const looked: string[] = [];
  const finder: PeerFinder = {
    async find(infohash) {
      looked.push(infohash);
      return [SEEDER, SEEDER_OTHER_PORT, LEECHER, HALO, PRIVATE, "not an endpoint"];
    },
  };
  const asked: ChallengeArgs[] = [];
  const ix = makeIndexer(c, {
    findPeers: finder,
    fetchMetadata: null, // fetching a missing .torrent from peers: test/fetch-metadata.test.ts
    prove: async () => ({ ok: true, address: haloWallet.address, ip: "192.0.2.9", ms: 1 }),
    challenge: async (args) => {
      asked.push(args);
      const endpoint = real.get(args.endpoint) ?? real.get(SEEDER)!;
      return { ...(await challengePiece({ ...args, endpoint, timeoutMs: 5_000 })), endpoint: args.endpoint };
    },
  });
  const seeder = new WebTorrentEngine();
  const leecher = await downloader(content, t.pieceLength);
  try {
    await seeder.ready();
    await seeder.seed(t.torrent, fullDir);
    real.set(SEEDER, seeder.endpoint()!);
    real.set(SEEDER_OTHER_PORT, seeder.endpoint()!);
    real.set(LEECHER, leecher.endpoint);

    await ix.sync();
    // No .torrent held yet (and fetching it from peers is off here): nothing to check other clients' pieces against, so nobody is asked.
    await ix.publicRound();
    assert.equal(asked.length, 0);
    assert.equal(ix.db.publicPassedSince(0).size, 0);

    assert.equal(await ix.addTorrent(t.torrent), t.infohash);
    const claim = await signSeedClaim({ type: "halo-models/seed-claim", version: 1, address: haloWallet.address, endpoint: HALO, infohashes: [t.infohash], timestamp: Math.floor(Date.now() / 1000) }, haloWallet);
    ix.addSeedClaim(claim);
    await ix.proveClaim(haloWallet.address, HALO);

    await ix.publicRound();
    assert.deepEqual(looked, [t.infohash]);
    const dialled = asked.map((a) => a.endpoint).sort();
    assert.equal(dialled.length, 2, "one peer per network, the Halo seeder's host and the private address left out");
    assert.ok(dialled.includes(LEECHER));
    assert.ok(dialled.some((e) => e === SEEDER || e === SEEDER_OTHER_PORT));
    assert.ok(asked.every((a) => a.complete === true && a.info?.infohash === t.infohash));

    const passed = ix.db.publicPassedSince(0).get(t.infohash);
    assert.deepEqual([...(passed ?? [])], ["203.0.113.0/24"], "the downloader doesn't count");
    const e = buildEntry(ix.db, m.body.filesId, ix.seedState())!;
    assert.equal(e.publicSeeders, 1);

    // Counts only: no public peer's address reaches the entry.
    assert.doesNotMatch(JSON.stringify(e), /203\.0\.113|198\.51\.100/);

    // A peer that stops serving is dropped at its next check.
    real.set(SEEDER, "127.0.0.1:1");
    real.set(SEEDER_OTHER_PORT, "127.0.0.1:1");
    await ix.publicRound();
    assert.equal(buildEntry(ix.db, m.body.filesId, ix.seedState())!.publicSeeders, 0);
  } finally {
    ix.close();
    leecher.close();
    await seeder.stop();
  }
});

test("public seeders: challengePiece with complete refuses a peer missing any piece", async () => {
  const content = Buffer.concat([Buffer.from("GGUF"), randomBytes(700_000)]);
  const sha256 = sha256Hex(content);
  const full = await blobDir(content, sha256);
  const t = await createBlobTorrent(join(full, `sha256-${sha256}`), content.length);
  const info = await readTorrent(t.torrent);
  const peer = await downloader(content, t.pieceLength);
  try {
    const endpoint = peer.endpoint;
    const plain = await challengePiece({ endpoint, info, pieceIndex: 0, timeoutMs: 5_000 });
    assert.equal(plain.ok, true, plain.error);
    const whole = await challengePiece({ endpoint, info, pieceIndex: 0, timeoutMs: 5_000, complete: true });
    assert.equal(whole.ok, false);
    assert.match(whole.error ?? "", /whole file/);
  } finally {
    peer.close();
  }
});

test("public seeders: a model counts its least-shared file, ranks by both kinds, and indexers merge by the highest count", () => {
  const blobs = new Map([
    ["a", new Set(["ih1", "ih1b"])],
    ["b", new Set(["ih2"])],
  ]);
  const passed = new Map([
    ["ih1", new Set(["n1", "n2"])],
    ["ih1b", new Set(["n3"])],
    ["ih2", new Set(["n1"])],
  ]);
  assert.equal(publicSeedersOf(blobs, passed), 1);
  assert.equal(publicSeedersOf(new Map([["a", new Set(["ih1", "ih1b"])]]), passed), 3, "either torrent of a file counts");
  assert.equal(publicSeedersOf(blobs, new Map()), 0);
  assert.equal(publicSeedersOf(new Map(), passed), 0);

  const base = { kind: "files" as const, license: "MIT", licenseRedistributable: true, totalSize: 1, manifestHash: "0x", publishers: [], attesters: [], upstreamVerified: null, claimedSeeders: 0 };
  const ranked = rankCatalog([
    { ...base, filesId: "0x1", name: "a", seeders: 1, publicSeeders: 0 },
    { ...base, filesId: "0x2", name: "b", seeders: 0, publicSeeders: 3 },
  ]);
  assert.deepEqual(ranked.map((e) => e.name), ["b", "a"]);
  const merged = mergeCatalogs([[{ ...base, filesId: "0x1", name: "a", seeders: 1 }], [{ ...base, filesId: "0x1", name: "a", seeders: 0, publicSeeders: 2 }]]);
  assert.equal(merged[0]!.publicSeeders, 2);
  assert.equal(merged[0]!.seeders, 1);
});
