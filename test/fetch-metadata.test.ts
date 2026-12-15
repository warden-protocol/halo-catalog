import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import { challengePiece } from "../src/challenge.js";
import { decode } from "../src/bencode.js";
import { WebTorrentEngine } from "../src/engine/webtorrent.js";
import { buildEntry } from "../src/indexer/views.js";
import type { PeerFinder } from "../src/indexer/swarm.js";
import { torrentRefOf } from "../src/manifest.js";
import { fetchMetadata, torrentOfInfo, type FetchMetadataFn } from "../src/metadata.js";
import { createBlobTorrent, readTorrent, type TorrentFormat } from "../src/torrent.js";
import { FakeChain, filesManifest, makeIndexer } from "./fake-chain.js";

const sha256Hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

async function blob(format: TorrentFormat) {
  const content = Buffer.concat([Buffer.from("GGUF"), randomBytes(700_000)]);
  const sha256 = sha256Hex(content);
  const dir = join(await mkdtemp(join(tmpdir(), "halo-meta-")), "blobs");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `sha256-${sha256}`), content);
  const t = await createBlobTorrent(join(dir, `sha256-${sha256}`), content.length, { format });
  return { content, sha256, dir, t };
}

test("fetchMetadata: gets a torrent's info dictionary from a plain peer, and it hashes to the infohash", async () => {
  const b = await blob("hybrid");
  const seeder = new WebTorrentEngine();
  try {
    await seeder.ready();
    await seeder.seed(b.t.torrent, b.dir);
    const r = await fetchMetadata({ endpoint: seeder.endpoint()!, infohash: b.t.infohash, timeoutMs: 10_000 });
    assert.ok(r.ok, r.ok ? "" : r.error);
    assert.equal(createHash("sha1").update(r.info).digest("hex"), b.t.infohash);
    const back = await readTorrent(torrentOfInfo(r.info)).catch((err: Error) => err);
    // A hybrid's v2 piece layers aren't in the info dictionary: it's not a whole .torrent on its own.
    assert.ok(back instanceof Error && /piece layer/.test(back.message));

    const other = await fetchMetadata({ endpoint: seeder.endpoint()!, infohash: "0".repeat(40), timeoutMs: 3_000 });
    assert.equal(other.ok, false, "a peer without that torrent gives nothing");
  } finally {
    await seeder.stop();
  }
});

test("fetch metadata: the indexer fetches what nobody uploaded, checks it against the listing, and counts other clients' seeders", async () => {
  const publisher = Wallet.createRandom();
  const hybrid = await blob("hybrid");
  const v1 = await blob("v1");
  const m = await filesManifest(publisher, { name: "fetched", files: [{ path: "a.gguf", size: hybrid.content.length, sha256: hybrid.sha256, torrent: torrentRefOf(hybrid.t) }] });
  const m1 = await filesManifest(publisher, { name: "fetched-v1", files: [{ path: "b.gguf", size: v1.content.length, sha256: v1.sha256, torrent: torrentRefOf(v1.t) }] });
  const c = new FakeChain();
  c.publish(m, 10);
  c.publish(m1, 11);
  c.head = 20;

  const PEER = "203.0.113.5:6881";
  const LIAR = "198.51.100.7:6881";
  let real = "";
  const finder: PeerFinder = { find: async () => [LIAR, PEER] };
  const fetched: string[] = [];
  const fetcher: FetchMetadataFn = async (args) => {
    fetched.push(args.endpoint);
    // A peer that answers with another torrent's info dictionary (it can't make one that hashes right).
    if (args.endpoint === LIAR) return { ok: true, info: Buffer.from("d4:name3:fake12:piece lengthi16384e6:pieces0:e") };
    return fetchMetadata({ ...args, endpoint: real });
  };
  const ix = makeIndexer(c, {
    findPeers: finder,
    fetchMetadata: fetcher,
    challenge: async (args) => ({ ...(await challengePiece({ ...args, endpoint: args.endpoint === PEER ? real : "127.0.0.1:1", timeoutMs: 5_000 })), endpoint: args.endpoint }),
  });
  const seeder = new WebTorrentEngine();
  try {
    await seeder.ready();
    await seeder.seed(hybrid.t.torrent, hybrid.dir);
    await seeder.seed(v1.t.torrent, v1.dir);
    real = seeder.endpoint()!;
    await ix.sync();
    assert.equal(ix.db.storedTorrents([hybrid.t.infohash, v1.t.infohash]).length, 0, "nobody uploaded a .torrent");

    await ix.publicRound();
    assert.ok(fetched.includes(PEER));
    // Whatever the liar answers can't be another torrent's dictionary passed off as this one's.
    await assert.rejects(ix.addFetchedInfo(hybrid.t.infohash, Buffer.from("d4:name3:fake12:piece lengthi16384e6:pieces0:e")), /does not match the infohash/);
    await assert.rejects(ix.addFetchedInfo("1".repeat(40), Buffer.from("d4:name3:fake12:piece lengthi16384e6:pieces0:e")));
    // A real info dictionary of a torrent no listing names (the same bytes, made as v1 instead of hybrid) isn't kept either.
    const stray = await createBlobTorrent(join(hybrid.dir, `sha256-${hybrid.sha256}`), hybrid.content.length, { format: "v1" });
    const span = decode(stray.torrent).spans.get("info")!;
    await assert.rejects(ix.addFetchedInfo(stray.infohash, stray.torrent.subarray(span[0], span[1])), /does not match the manifest file/);
    // The v1 torrent is whole from its info dictionary alone: stored and served like an uploaded one.
    assert.deepEqual(ix.db.storedTorrents([v1.t.infohash]), [v1.t.infohash]);
    assert.ok((await ix.torrentInfo(v1.t.infohash))?.pieces.length);
    // The hybrid lacks its piece layers: kept only to check pieces, not served.
    assert.equal(ix.db.getTorrent(hybrid.t.infohash), undefined);
    assert.ok(ix.db.getFetchedInfo(hybrid.t.infohash));

    const passed = ix.db.publicPassedSince(0);
    assert.deepEqual([...(passed.get(hybrid.t.infohash) ?? [])], ["203.0.113.0/24"]);
    assert.deepEqual([...(passed.get(v1.t.infohash) ?? [])], ["203.0.113.0/24"]);
    assert.equal(buildEntry(ix.db, m.body.filesId, ix.seedState())!.publicSeeders, 1);
    assert.equal(buildEntry(ix.db, m1.body.filesId, ix.seedState())!.publicSeeders, 1);

    // Next round: nothing left to fetch.
    fetched.length = 0;
    await ix.publicRound();
    assert.equal(fetched.length, 0);

    // A .torrent uploaded later takes over, and the fetched copy is dropped.
    await ix.addTorrent(hybrid.t.torrent);
    await ix.publicRound();
    assert.equal(ix.db.getFetchedInfo(hybrid.t.infohash), undefined);
  } finally {
    ix.close();
    await seeder.stop();
  }
});

test("fetch metadata: off when the indexer is told not to fetch", async () => {
  const publisher = Wallet.createRandom();
  const b = await blob("hybrid");
  const m = await filesManifest(publisher, { name: "off", files: [{ path: "a.gguf", size: b.content.length, sha256: b.sha256, torrent: torrentRefOf(b.t) }] });
  const c = new FakeChain();
  c.publish(m, 10);
  c.head = 20;
  let looked = 0;
  const ix = makeIndexer(c, { findPeers: { find: async () => (looked++, []) }, fetchMetadata: null, challenge: async (a) => ({ ok: false, endpoint: a.endpoint, infohash: "", pieceIndex: 0, ms: 0 }) });
  try {
    await ix.sync();
    assert.equal(ix.db.standingInfohashes().size, 1);
    await ix.publicRound();
    assert.equal(looked, 0);
  } finally {
    ix.close();
  }
});
