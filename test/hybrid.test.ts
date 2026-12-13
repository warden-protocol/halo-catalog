import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Wire from "bittorrent-protocol";
import { Wallet } from "ethers";
import { BDict, decode, encode } from "../src/bencode.js";
import { challengePiece } from "../src/challenge.js";
import { checkTorrent } from "../src/commands/seed.js";
import { Sha256Store } from "../src/engine/sha256store.js";
import { WebTorrentEngine } from "../src/engine/webtorrent.js";
import { torrentRefOf } from "../src/manifest.js";
import { blockHashes, pieceCount, pieceHash, pieceNode, pieceProof, piecesRoot, proofLength, verifyPieceProof } from "../src/merkle.js";
import { signSeedClaim } from "../src/protocol.js";
import { createBlobTorrent, formatOf, readTorrent } from "../src/torrent.js";
import { FakeChain, filesManifest, makeIndexer } from "./fake-chain.js";

const sha256Hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

async function blob(content: Buffer) {
  const dir = join(await mkdtemp(join(tmpdir(), "halo-hybrid-")), "blobs");
  await mkdir(dir, { recursive: true });
  const name = `sha256-${sha256Hex(content)}`;
  const path = join(dir, name);
  await writeFile(path, content);
  return { dir, name, path };
}

/** The content libtorrent 2.1 was given to produce the reference values below. */
function patterned(size: number): Buffer {
  const b = Buffer.alloc(size);
  for (let i = 0; i < size; i++) b[i] = (i * 7 + (i >> 8)) % 251;
  return b;
}

// Built independently with libtorrent 2.1.3 (create_torrent + set_piece_hashes, piece length 256 KiB).
const LIBTORRENT = [
  { size: 1, v1: "ae0c657ccd6e436b4936fceffdb3b160b4ba3fbd", v2: "00ba1da8d770f57132f12e9761f413dfbb1cfaeb866f24fb4281f0a371d2d76d", root: "6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d" },
  { size: 16384, v1: "881d11ce124b4e99480e81dd7ea51ce9411b2f19", v2: "a1d69c8809c59baba76860b235bfc84d920a92942c2a126f63b3bf203548b67a", root: "bdbcd8badaf7a32cd91d570a53737accb9e2aa504e00a1664f8753e9d55dd407" },
  { size: 40000, v1: "1319750673a4d96f92bab3b332e968db5065f081", v2: "1e2ee44c6627a269852a15513349355626874ce0ffda8b70623dc4e04cd24ef7", root: "1d4a128ec6d4c7917bd8d7fa5ab01a47fc04d5de8b5ec25e46e8e3a691e67446" },
  { size: 262144, v1: "5dae23cdedb7022597037f8648395aca401a95eb", v2: "39504f0ab4541123da3f37ea462212839798ad4c0ff6d71d281e613397c51071", root: "10e63cd6ccd57ac8bfa22a3e67435ea097f39c585c591df08eccce7de65105d6" },
  { size: 300000, v1: "d6c2412bdbc7adb1fd4ec7389509f56c03366f9d", v2: "90bbba8ebb38cb10512145d2eb31a7fd508c6b6bdb0faec7aecf8e1adb65425d", root: "04d840b5f60da5b7ba5b67b6f87ce1b7e709efc9b8818689330643630fa4413d" },
  { size: 1835085, v1: "16b3799ef47d0174b94c9a53fb6811901f820fc9", v2: "613648862ef40f66fc36852937013c8943f54e4dba364406e6eedd543ebc629a", root: "40004a668efdee777ab6a44e461467182c3d12381a196c01cb2878ab38f1bf7b" },
];

test("hybrid torrents are the ones libtorrent builds: both infohashes and the pieces root, at every size boundary", async () => {
  for (const want of LIBTORRENT) {
    const content = patterned(want.size);
    const b = await blob(content);
    const t = await createBlobTorrent(b.path, content.length);
    assert.equal(t.pieceLength, 262144);
    assert.equal(t.infohash, want.v1, `v1 infohash at ${want.size} bytes`);
    assert.equal(t.infohashV2, want.v2, `v2 infohash at ${want.size} bytes`);
    assert.equal(t.piecesRoot, want.root, `pieces root at ${want.size} bytes`);
    const info = await readTorrent(t.torrent);
    assert.equal(info.infohash, want.v1);
    assert.deepEqual({ infohash: info.v2?.infohash, piecesRoot: info.v2?.piecesRoot }, { infohash: want.v2, piecesRoot: want.root });
    assert.equal(info.v2!.pieceLayer.length, info.pieces.length);
    // The same bytes always give the same torrent, whatever the trackers.
    const again = await createBlobTorrent(b.path, content.length, { announce: ["udp://tracker.example:1337/announce"] });
    assert.equal(again.infohash, t.infohash);
    assert.equal(again.infohashV2, t.infohashV2);
  }
});

test("the v1 form is still made exactly as before, and a listing's torrent is rebuilt in the form it was made in", async () => {
  const content = patterned(700_000);
  const b = await blob(content);
  const v1 = await createBlobTorrent(b.path, content.length, { format: "v1" });
  const hybrid = await createBlobTorrent(b.path, content.length);
  assert.notEqual(v1.infohash, hybrid.infohash, "the info dictionaries differ, so the swarms do");
  assert.equal(v1.infohashV2, undefined);
  assert.equal((await readTorrent(v1.torrent)).v2, undefined);
  // The v1 info dictionary holds only {length, name, piece length, pieces}.
  const info = (decode(v1.torrent).value as BDict).get("info") as BDict;
  assert.deepEqual(info.entries.map(([k]) => k.toString()), ["length", "name", "piece length", "pieces"]);
  // Both halves of the hybrid describe the same pieces.
  assert.deepEqual((await readTorrent(hybrid.torrent)).pieces, (await readTorrent(v1.torrent)).pieces);
  assert.equal(formatOf({ piecesRoot: hybrid.piecesRoot }), "hybrid");
  assert.equal(formatOf({}), "v1");
  assert.equal(formatOf(undefined), "v1");
  assert.deepEqual(torrentRefOf(hybrid), { infohash: hybrid.infohash, pieceLength: hybrid.pieceLength, infohashV2: hybrid.infohashV2, piecesRoot: hybrid.piecesRoot });
  assert.deepEqual(torrentRefOf(v1), { infohash: v1.infohash, pieceLength: v1.pieceLength });
  // A file with no data has no hash tree: it stays v1.
  const empty = await blob(Buffer.alloc(0));
  assert.equal((await createBlobTorrent(empty.path, 0)).piecesRoot, undefined);
});

test("hash tree: every piece has a proof up to the root, and nothing else passes", () => {
  for (const [size, pieceLength] of [[1, 16384], [16384, 16384], [16385, 16384], [5 * 16384 + 9, 16384], [300_000, 65536], [262144 * 5, 262144], [262144 * 9 + 1, 262144]] as const) {
    const data = randomBytes(size);
    const n = pieceCount(size, pieceLength);
    const layer = Array.from({ length: n }, (_, i) => pieceHash(data.subarray(i * pieceLength, Math.min(size, (i + 1) * pieceLength)), pieceLength, n === 1));
    const root = piecesRoot(layer, pieceLength);
    for (let i = 0; i < n; i++) {
      const proof = pieceProof(layer, pieceLength, i);
      assert.equal(proof.length, proofLength(n));
      assert.ok(verifyPieceProof(layer[i]!, i, n, proof, root), `piece ${i} of ${n}`);
      // A different piece, a different position, a shortened or tampered proof: all refused.
      assert.equal(verifyPieceProof(createHash("sha256").update("x").digest(), i, n, proof, root), false);
      if (n > 1) {
        assert.equal(verifyPieceProof(layer[i]!, (i + 1) % n, n, proof, root), layer[(i + 1) % n]!.equals(layer[i]!));
        assert.equal(verifyPieceProof(layer[i]!, i, n, proof.slice(1), root), false);
        const bent = proof.map((h, k) => (k === 0 ? Buffer.from(h).fill(1) : h));
        assert.equal(verifyPieceProof(layer[i]!, i, n, bent, root), false);
      }
      assert.equal(verifyPieceProof(layer[i]!, i, n + 40, proof, root), n === 1 ? false : proofLength(n + 40) === proof.length && false);
      assert.equal(verifyPieceProof(layer[i]!, -1, n, proof, root), false);
      assert.equal(verifyPieceProof(layer[i]!, n, n, proof, root), false);
    }
  }
  // One flipped bit anywhere changes the root.
  const data = randomBytes(200_000);
  const before = pieceNode(blockHashes(data), 262144, true);
  data[150_000] = data[150_000]! ^ 1;
  assert.ok(!before.equals(pieceNode(blockHashes(data), 262144, true)));
  assert.throws(() => pieceHash(Buffer.alloc(10), 3000, true), /power of two/);
});

test("a torrent that claims a hash tree it doesn't have is refused; unknown versions and non-canonical encodings too", async () => {
  const content = randomBytes(900_000);
  const b = await blob(content);
  const t = await createBlobTorrent(b.path, content.length);
  const top = decode(t.torrent).value as BDict;
  const rebuild = (change: (entries: Map<string, unknown>) => void, changeInfo?: (info: Map<string, unknown>) => void) => {
    const entries = new Map<string, unknown>(top.entries.map(([k, v]) => [k.toString("latin1"), v]));
    if (changeInfo) {
      const info = new Map<string, unknown>((top.get("info") as BDict).entries.map(([k, v]) => [k.toString("latin1"), v]));
      changeInfo(info);
      entries.set("info", new BDict([...info].map(([k, v]) => [Buffer.from(k, "latin1"), v as never])));
    }
    change(entries);
    return encode(new BDict([...entries].map(([k, v]) => [Buffer.from(k, "latin1"), v as never])));
  };
  // One byte of the piece layer changed: it no longer hashes up to the root.
  const layers = top.get("piece layers") as BDict;
  const bent = Buffer.from(layers.entries[0]![1] as Buffer);
  bent[5] = bent[5]! ^ 0xff;
  await assert.rejects(readTorrent(rebuild((e) => e.set("piece layers", new BDict([[layers.entries[0]![0], bent]])))), /does not hash up to its pieces root/);
  // The piece layer left out.
  await assert.rejects(readTorrent(rebuild((e) => e.set("piece layers", new BDict([])))), /no piece layer/);
  // A version this code doesn't know.
  await assert.rejects(readTorrent(rebuild(() => {}, (i) => i.set("meta version", 3))), /unsupported torrent meta version/);
  // The two halves disagree about the file.
  await assert.rejects(readTorrent(rebuild(() => {}, (i) => i.set("length", content.length - 1))), /disagree|not a complete|piece/);
  // The untouched torrent still reads.
  assert.equal((await readTorrent(rebuild(() => {}))).v2?.piecesRoot, t.piecesRoot);
});

test("a listing that names a hash tree is only matched by the torrent that carries it", async () => {
  const content = randomBytes(500_000);
  const b = await blob(content);
  const hybrid = await createBlobTorrent(b.path, content.length);
  const v1 = await createBlobTorrent(b.path, content.length, { format: "v1" });
  const file = { sha256: b.name.slice(7), size: content.length, torrent: torrentRefOf(hybrid) };
  assert.equal(await checkTorrent(hybrid.torrent, file), hybrid.infohash);
  // Someone hands over the plain v1 torrent of the same file under the hybrid's reference.
  await assert.rejects(checkTorrent(v1.torrent, { ...file, torrent: { ...file.torrent, infohash: v1.infohash } }), /names a SHA-256 hash tree and this torrent has none/);
  await assert.rejects(checkTorrent(hybrid.torrent, { ...file, torrent: { ...file.torrent, piecesRoot: "0".repeat(64) } }), /pieces root/);
  await assert.rejects(checkTorrent(hybrid.torrent, { ...file, torrent: { ...file.torrent, infohashV2: "0".repeat(64) } }), /v2 infohash/);
  // An older listing (no hash tree named) still takes its v1 torrent.
  assert.equal(await checkTorrent(v1.torrent, { sha256: file.sha256, size: file.size, torrent: torrentRefOf(v1) }), v1.infohash);
});

test("the store refuses a piece that fails the SHA-256 tree, before anything is written", async () => {
  const pieceLength = 16384 * 4;
  const content = randomBytes(pieceLength * 2 + 1000);
  const n = pieceCount(content.length, pieceLength);
  const layer = Array.from({ length: n }, (_, i) => pieceHash(content.subarray(i * pieceLength, Math.min(content.length, (i + 1) * pieceLength)), pieceLength, false));
  const dir = await mkdtemp(join(tmpdir(), "halo-store-"));
  const refused: number[] = [];
  const store = new Sha256Store(pieceLength, { haloPieceLayer: layer, haloOnMismatch: (i: number) => refused.push(i), path: dir, files: [{ path: "f", length: content.length }], length: content.length });
  const put = (i: number, buf: Buffer) => new Promise<Error | null>((r) => store.put(i, buf, (e) => r(e ?? null)));
  const piece = (i: number) => Buffer.from(content.subarray(i * pieceLength, Math.min(content.length, (i + 1) * pieceLength)));
  assert.equal(await put(0, piece(0)), null);
  const wrong = piece(1);
  wrong[100] = wrong[100]! ^ 1;
  const err = await put(1, wrong);
  assert.match(err?.message ?? "", /passed the SHA-1 check but not the SHA-256 check/);
  assert.deepEqual(refused, [1]);
  // A right piece in the wrong place is refused too.
  assert.ok(await put(1, piece(0)));
  assert.equal(await put(2, piece(2)), null);
  assert.equal(await put(1, piece(1)), null);
  await new Promise<void>((r) => store.close(() => r()));
  assert.ok((await readFile(join(dir, "f"))).equals(content));
});

test("two engines exchange a hybrid torrent; a tree that doesn't match the data stops the download", async () => {
  const content = Buffer.concat([Buffer.from("GGUF"), randomBytes(2 * 1024 * 1024 + 4321)]);
  const a = await blob(content);
  const t = await createBlobTorrent(a.path, content.length);
  const info = await readTorrent(t.torrent);
  assert.ok(info.v2 && info.pieces.length > 4);
  const seeder = new WebTorrentEngine();
  const good = new WebTorrentEngine();
  const fooled = new WebTorrentEngine();
  try {
    await seeder.ready();
    const mtime = (await stat(a.path)).mtimeMs;
    await seeder.seed(t.torrent, a.dir);
    assert.equal((await stat(a.path)).mtimeMs, mtime, "seeding in place only reads");
    const endpoint = seeder.endpoint()!;

    const target = join(await mkdtemp(join(tmpdir(), "halo-hybrid-dl-")), "staging");
    good.addPeer(endpoint);
    await good.download(t.torrent, target, { timeoutMs: 30_000 });
    assert.ok((await readFile(join(target, a.name))).equals(content));
    // The seeder counts what it sent, and keeps the count when the torrent is removed and seeded again.
    const sent = seeder.stats().find((s) => s.infohash === t.infohash);
    assert.ok(sent && sent.uploaded >= content.length, `uploaded ${sent?.uploaded} of ${content.length}`);
    // The seeder can say who it is connected to: this project's client, how much it has, what it was sent.
    // (The downloader announces its last pieces a moment after it has them.)
    let peers = (await seeder.connectedPeers()).filter((p) => p.infohash === t.infohash);
    for (let i = 0; i < 100 && peers[0]?.progress !== 1; i++) {
      await new Promise((r) => setTimeout(r, 50));
      peers = (await seeder.connectedPeers()).filter((p) => p.infohash === t.infohash);
    }
    assert.equal(peers.length, 1);
    assert.match(peers[0]!.address, /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1):\d+$/);
    assert.equal(peers[0]!.halo, true, "it speaks this project's extensions");
    assert.match(peers[0]!.client, /^WebTorrent/);
    assert.equal(peers[0]!.progress, 1, "it has the whole file now");
    assert.ok((peers[0]!.uploaded ?? 0) >= content.length);
    assert.ok((seeder.stats().find((s) => s.infohash === t.infohash)?.known ?? 0) >= 1, "and it is counted among the peers seen");
    // The downloader's count holds only its requests, not data.
    assert.ok((good.stats().find((s) => s.infohash === t.infohash)?.uploaded ?? 0) < 64 * 1024, "the downloader sent no data");
    await seeder.remove(t.infohash);
    // (A few more protocol bytes may have gone out between the reading above and the removal.)
    const kept = seeder.stats().find((s) => s.infohash === t.infohash)?.uploaded ?? 0;
    assert.ok(kept >= sent.uploaded && kept < sent.uploaded + 64 * 1024, `kept ${kept} of ${sent.uploaded}`);
    await seeder.seed(t.torrent, a.dir);
    assert.equal(seeder.stats().find((s) => s.infohash === t.infohash)?.uploaded, kept);

    // Stand-in for a SHA-1 collision: the leecher's tree says one piece should hash to something
    // else, so data that passes SHA-1 fails SHA-256. (readTorrent refuses such a torrent, so the
    // layer is swapped in underneath it.)
    const layer = info.v2.pieceLayer.map((h) => Buffer.from(h, "hex"));
    layer[2] = Buffer.alloc(32, 7);
    const target2 = join(await mkdtemp(join(tmpdir(), "halo-hybrid-dl-")), "staging");
    fooled.addPeer(endpoint);
    await (fooled as unknown as { listening: Promise<void> }).listening;
    const add = (fooled as unknown as { add: (b: Buffer, dir: string, ih: string, extra: Record<string, unknown>) => Promise<any> }).add.bind(fooled);
    const torrent = await add(t.torrent, target2, t.infohash, { store: Sha256Store, storeOpts: { haloPieceLayer: layer } });
    const failure = await new Promise<Error>((resolve) => {
      torrent.once("error", (e: Error) => resolve(e));
      torrent.once("done", () => resolve(new Error("the download finished")));
      setTimeout(() => resolve(new Error("timed out")), 20_000);
    });
    assert.match(failure.message, /passed the SHA-1 check but not the SHA-256 check/);
  } finally {
    await fooled.stop();
    await good.stop();
    await seeder.stop();
  }
});

test("a spot check verifies a piece against the SHA-256 tree: with the .torrent, and without it against the manifest's root", async () => {
  const content = randomBytes(3 * 1024 * 1024 + 999);
  const a = await blob(content);
  const t = await createBlobTorrent(a.path, content.length);
  const info = await readTorrent(t.torrent);
  const seeder = new WebTorrentEngine();
  try {
    await seeder.ready();
    await seeder.seed(t.torrent, a.dir);
    const endpoint = seeder.endpoint()!;
    const root = { infohash: t.infohash, piecesRoot: t.piecesRoot!, size: content.length, pieceLength: t.pieceLength };
    for (const pieceIndex of [0, 5, info.pieces.length - 1]) {
      const held = await challengePiece({ endpoint, info, pieceIndex, timeoutMs: 10_000 });
      assert.equal(held.ok, true, held.error);
      const bare = await challengePiece({ endpoint, root, pieceIndex, timeoutMs: 10_000 });
      assert.equal(bare.ok, true, bare.error);
      assert.equal(bare.infohash, t.infohash);
    }
    // The manifest names another root: the seeder's honest proof doesn't lead to it.
    const other = await challengePiece({ endpoint, root: { ...root, piecesRoot: "ab".repeat(32) }, pieceIndex: 1, timeoutMs: 10_000 });
    assert.equal(other.ok, false);
    assert.match(other.error ?? "", /does not hash up to the manifest's pieces root/);
    // Bad arguments fail at once.
    assert.match((await challengePiece({ endpoint, root, pieceIndex: 9999 })).error ?? "", /out of range/);
    assert.match((await challengePiece({ endpoint, root: { ...root, pieceLength: 3000 }, pieceIndex: 0 })).error ?? "", /power of two/);
    assert.match((await challengePiece({ endpoint, pieceIndex: 0 })).error ?? "", /invalid infohash|nothing to check/);
  } finally {
    await seeder.stop();
  }
});

/** A peer of another client: serves pieces, knows nothing of this project's extensions. */
async function plainPeer(pieces: number, serve: (index: number, offset: number, length: number) => Buffer) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    const wire = new Wire("tcpIncoming");
    socket.pipe(wire).pipe(socket);
    wire.on("handshake", (infoHash: string) => {
      wire.handshake(infoHash, randomBytes(20));
      wire.bitfield(Buffer.alloc(Math.ceil(pieces / 8), 0xff));
    });
    wire.on("interested", () => wire.unchoke());
    wire.on("request", (index: number, offset: number, length: number, respond: (e: Error | null, b?: Buffer) => void) => respond(null, serve(index, offset, length)));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: (server.address() as net.AddressInfo).port,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

test("spot checks of other clients: SHA-256 with the .torrent; without it, a client that can't supply a proof fails plainly", async () => {
  const content = randomBytes(1024 * 1024 + 77);
  const a = await blob(content);
  const t = await createBlobTorrent(a.path, content.length);
  const info = await readTorrent(t.torrent);
  const honest = await plainPeer(info.pieces.length, (i, o, len) => content.subarray(i * info.pieceLength + o, i * info.pieceLength + o + len));
  const liar = await plainPeer(info.pieces.length, (_i, _o, len) => randomBytes(len));
  try {
    const ok = await challengePiece({ endpoint: `127.0.0.1:${honest.port}`, info, pieceIndex: info.pieces.length - 1, timeoutMs: 5_000 });
    assert.equal(ok.ok, true, ok.error);
    const bad = await challengePiece({ endpoint: `127.0.0.1:${liar.port}`, info, pieceIndex: 0, timeoutMs: 5_000 });
    assert.equal(bad.ok, false);
    assert.match(bad.error ?? "", /SHA-256 hash mismatch/);
    const root = { infohash: t.infohash, piecesRoot: t.piecesRoot!, size: content.length, pieceLength: t.pieceLength };
    const noProof = await challengePiece({ endpoint: `127.0.0.1:${honest.port}`, root, pieceIndex: 0, timeoutMs: 5_000 });
    assert.equal(noProof.ok, false);
    assert.match(noProof.error ?? "", /can't prove a piece against the manifest/);
  } finally {
    await honest.close();
    await liar.close();
  }
});

test("an indexer that holds no .torrent still spot-checks a hybrid listing, against the root in the signed manifest", async () => {
  const w = Wallet.createRandom();
  const seederWallet = Wallet.createRandom();
  const content = Buffer.concat([Buffer.from("GGUF"), randomBytes(700_000)]);
  const a = await blob(content);
  const t = await createBlobTorrent(a.path, content.length);
  const manifest = await filesManifest(w, { name: "rooted", files: [{ path: "rooted.gguf", size: content.length, sha256: a.name.slice(7), torrent: torrentRefOf(t) }] });
  const c = new FakeChain();
  c.publish(manifest, 10);
  c.head = 20;
  const seeder = new WebTorrentEngine();
  const asked: Array<{ root: boolean; info: boolean }> = [];
  let endpoint = "";
  const ix = makeIndexer(c, {
    prove: async () => ({ ok: true, address: seederWallet.address, ip: "127.0.0.1", ms: 1 }),
    challenge: async (args) => {
      asked.push({ root: !!args.root, info: !!args.info });
      // The claim names a public-looking endpoint; the piece is fetched from the local seeder.
      return challengePiece({ ...args, endpoint });
    },
  });
  try {
    await seeder.ready();
    await seeder.seed(t.torrent, a.dir);
    endpoint = seeder.endpoint()!;
    await ix.sync();
    assert.equal(ix.db.rootRef(t.infohash)?.pieces_root, t.piecesRoot);
    assert.equal(ix.db.rootRef(t.infohash)?.infohash_v2, t.infohashV2);
    const claim = await signSeedClaim({ type: "halo-models/seed-claim", version: 1, address: seederWallet.address, endpoint: "203.0.113.9:6881", infohashes: [t.infohash], timestamp: Math.floor(Date.now() / 1000) }, seederWallet);
    assert.deepEqual(ix.addSeedClaim(claim).accepted, [t.infohash]);
    assert.equal(await ix.proveClaim(seederWallet.address, "203.0.113.9:6881"), true);
    assert.equal(ix.db.getTorrent(t.infohash), undefined, "no .torrent was ever uploaded");
    await ix.challengeRound();
    assert.deepEqual(asked, [{ root: true, info: false }]);
    const [result] = ix.db.recentChallenges(5);
    assert.equal(result?.ok, true, result?.error);

    // Once the .torrent is there it is used instead; a v1 torrent under a hybrid reference is refused.
    const v1 = await createBlobTorrent(a.path, content.length, { format: "v1" });
    await assert.rejects(ix.addTorrent(v1.torrent), /no known manifest references this infohash/);
    assert.equal(await ix.addTorrent(t.torrent), t.infohash);
    await ix.challengeRound();
    assert.deepEqual(asked[1], { root: false, info: true });
  } finally {
    ix.close();
    await seeder.stop();
  }
});

test("bencode: binary keys survive, order is enforced, and junk is refused", () => {
  const key = Buffer.from([0xff, 0x00, 0x80, 0x01]);
  const value = new BDict([[key, Buffer.from("x")], [Buffer.from("a"), [1, -2, Buffer.alloc(0)]]]);
  const bytes = encode(value);
  assert.equal(bytes.toString("latin1"), "d1:ali1ei-2e0:e4:\xff\x00\x80\x011:xe");
  const back = decode(bytes).value as BDict;
  assert.ok(back.entries[1]![0].equals(key));
  for (const bad of ["d1:b0:1:a0:e", "d1:a0:1:a0:e", "i01e", "i-0e", "01:a", "d1:a0:", "i1ei2e", "5:ab", "l".repeat(100) + "e".repeat(100), "i99999999999999999999e"]) {
    assert.throws(() => decode(Buffer.from(bad, "latin1")), /bencode/, bad);
  }
  assert.throws(() => encode(new BDict([[Buffer.from("a"), 1], [Buffer.from("a"), 2]])), /duplicate key/);
  assert.throws(() => encode(1.5), /whole number/);
});
