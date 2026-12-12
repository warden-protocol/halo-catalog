import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import { HttpError } from "../src/indexer/index.js";
import { buildRevocation, signRevocation } from "../src/manifest.js";
import { createBlobTorrent } from "../src/torrent.js";
import { FakeChain, filesManifest, makeIndexer } from "./fake-chain.js";

const w = Wallet.createRandom();

/** A listing with one file and its real .torrent. */
async function listing(name: string) {
  const dir = await mkdtemp(join(tmpdir(), "halo-ts-"));
  const content = Buffer.concat([Buffer.from("GGUF"), randomBytes(40_000)]);
  const sha256 = createHash("sha256").update(content).digest("hex");
  const path = join(dir, `sha256-${sha256}`);
  await writeFile(path, content);
  const t = await createBlobTorrent(path, content.length);
  const manifest = await filesManifest(w, { name, files: [{ path: `${name}.gguf`, size: content.length, sha256, torrent: { infohash: t.infohash, pieceLength: t.pieceLength } }] });
  return { manifest, torrent: Buffer.from(t.torrent), infohash: t.infohash };
}

test("the torrent store has a ceiling: unreferenced torrents are evicted first, then uploads are refused; one address can only add so much a day", async () => {
  const c = new FakeChain();
  const [a, b, d] = await Promise.all([listing("a"), listing("b"), listing("d")]);
  c.publish(a.manifest, 10);
  c.publish(b.manifest, 11);
  c.publish(d.manifest, 12);
  c.head = 20;
  const size = a.torrent.length;
  // Room for two torrents.
  const ix = makeIndexer(c, { maxTorrentBytes: size * 2 + 50, maxTorrentBytesPerIp: size * 10 });
  try {
    await ix.sync();
    assert.equal(await ix.addTorrent(a.torrent, "198.51.100.1"), a.infohash);
    assert.equal(await ix.addTorrent(a.torrent, "198.51.100.1"), a.infohash, "posting it again stores nothing new");
    assert.equal(ix.db.torrentUsage().count, 1);
    await ix.addTorrent(b.torrent, "198.51.100.1");
    // Full, and every stored torrent is referenced by a standing manifest: refused.
    await assert.rejects(ix.addTorrent(d.torrent, "198.51.100.1"), (e: unknown) => e instanceof HttpError && e.status === 507);
    assert.equal(ix.db.torrentUsage().count, 2);
    // The publisher revokes listing a: its torrent is the one that goes when room is needed.
    c.publish(await signRevocation(buildRevocation(a.manifest.body.filesId, [a.manifest.manifestHash], w.address, "gone"), w), 30);
    c.head = 40;
    await ix.sync();
    assert.equal(await ix.addTorrent(d.torrent, "198.51.100.1"), d.infohash);
    assert.equal(ix.db.getTorrent(a.infohash), undefined, "evicted");
    assert.ok(ix.db.getTorrent(b.infohash) && ix.db.getTorrent(d.infohash));
    assert.ok(ix.logs.some((l) => /torrent store full: dropped 1 torrent/.test(l)));
  } finally {
    ix.close();
  }

  // A count ceiling works the same way.
  const byCount = makeIndexer(c, { maxTorrents: 1 });
  try {
    await byCount.sync();
    await byCount.addTorrent(b.torrent);
    await assert.rejects(byCount.addTorrent(d.torrent), (e: unknown) => e instanceof HttpError && e.status === 507);
  } finally {
    byCount.close();
  }

  // Per address, per day.
  let now = 1_900_000_000;
  const perIp = makeIndexer(c, { maxTorrentBytesPerIp: size + 10, now: () => now });
  try {
    await perIp.sync();
    await perIp.addTorrent(b.torrent, "203.0.113.5");
    await assert.rejects(perIp.addTorrent(d.torrent, "203.0.113.5"), (e: unknown) => e instanceof HttpError && e.status === 429);
    assert.equal(await perIp.addTorrent(d.torrent, "203.0.113.6"), d.infohash, "another address has its own allowance");
    now += 86400;
    perIp.db.db.prepare("DELETE FROM torrents").run();
    assert.equal(await perIp.addTorrent(d.torrent, "203.0.113.5"), d.infohash, "and it resets the next day");
  } finally {
    perIp.close();
  }
});
