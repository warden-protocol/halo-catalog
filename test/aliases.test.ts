import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Wire from "bittorrent-protocol";
import BitField from "bitfield";
import createTorrent from "create-torrent";
import WebTorrent from "webtorrent";
import { Wallet } from "ethers";
import type { AliasView, CatalogEntry, ModelDetail } from "../src/api.js";
import { checkAliasPiece } from "../src/aliascheck.js";
import { BDict, decode, encode } from "../src/bencode.js";
import { newPeerId } from "../src/challenge.js";
import { IndexerClient, mergeDetails } from "../src/client.js";
import { prepareRepoModel } from "../src/commands/publish.js";
import { pullModel } from "../src/commands/pull.js";
import { WebTorrentEngine } from "../src/engine/webtorrent.js";
import { readExternalTorrent } from "../src/external.js";
import { aliasKey } from "../src/indexer/index.js";
import type { PeerFinder } from "../src/indexer/swarm.js";
import { buildEntry, modelDetail } from "../src/indexer/views.js";
import { torrentRefOf, type SignedManifest } from "../src/manifest.js";
import { createBlobTorrent, readTorrent } from "../src/torrent.js";
import { FakeChain, filesManifest, makeIndexer } from "./fake-chain.js";
import { tinyRepoFiles } from "./repo-fixture.js";

const sha256Hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** A torrent made elsewhere: several files under a folder, its own piece length. */
async function otherTorrent(files: Record<string, Buffer>, name: string, pieceLength: number): Promise<{ torrent: Buffer; dir: string; parent: string }> {
  const parent = await mkdtemp(join(tmpdir(), "halo-other-"));
  const dir = join(parent, name);
  await mkdir(dir, { recursive: true });
  for (const [p, b] of Object.entries(files)) await writeFile(join(dir, p), b);
  const torrent = await new Promise<Buffer>((resolve, reject) =>
    createTorrent(dir, { name, pieceLength, createdBy: "test", creationDate: 1, announceList: [], urlList: [] }, (err, t) => (err ? reject(err) : resolve(Buffer.from(t)))),
  );
  return { torrent, dir, parent };
}

/** The same hybrid torrent under another name: another infohash, the same SHA-256 tree. */
function renamed(hybrid: Buffer, name: string): Buffer {
  const top = decode(hybrid).value as BDict;
  const info = top.get("info") as BDict;
  const tree = info.get("file tree") as BDict;
  const newTree = new BDict([[Buffer.from(name), tree.entries[0]![1]]]);
  const newInfo = new BDict(info.entries.map(([k, v]) => [k, k.toString() === "name" ? Buffer.from(name) : k.toString() === "file tree" ? newTree : v]));
  return encode(new BDict(top.entries.map(([k, v]) => [k, k.toString() === "info" ? newInfo : v])));
}

/** A plain BitTorrent peer serving a torrent's data (every piece, or all but `missing`). */
async function servePeer(data: Buffer, pieceLength: number, missing: Set<number> = new Set()): Promise<{ endpoint: string; close(): void }> {
  const pieces = Math.ceil(data.length / pieceLength);
  const server = net.createServer((sock) => {
    sock.on("error", () => {});
    const wire = new Wire("tcpIncoming");
    wire.on("error", () => {});
    sock.pipe(wire).pipe(sock);
    wire.on("handshake", (infoHash: string) => {
      wire.handshake(infoHash, newPeerId());
      const bf = new BitField(pieces);
      for (let i = 0; i < pieces; i++) if (!missing.has(i)) bf.set(i, true);
      wire.bitfield(bf);
    });
    wire.on("interested", () => wire.unchoke());
    wire.on("request", (index: number, offset: number, length: number, cb: (err: Error | null, buf?: Buffer) => void) => {
      const at = index * pieceLength + offset;
      cb(null, data.subarray(at, at + length));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { endpoint: `127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() };
}

async function fixture() {
  const content = Buffer.concat([Buffer.from("GGUF"), randomBytes(900_000)]);
  const sha256 = sha256Hex(content);
  const blobs = await mkdtemp(join(tmpdir(), "halo-alias-blob-"));
  await writeFile(join(blobs, `sha256-${sha256}`), content);
  const ours = await createBlobTorrent(join(blobs, `sha256-${sha256}`), content.length);
  // Another torrent holding it after a file of odd length, so no piece lines up with ours.
  const readme = randomBytes(12_345);
  const other = await otherTorrent({ "README.txt": readme, "model.gguf": content }, "some-model", 64 * 1024);
  const otherData = Buffer.concat([readme, content]); // files in name order
  // Same size, a byte changed every 50 kB: every piece differs, so any check catches it.
  const wrong = Buffer.from(content);
  for (let i = 4; i < wrong.length; i += 50_000) wrong[i] = wrong[i]! ^ 0xff;
  const fake = await otherTorrent({ "README.txt": readme, "model.gguf": wrong }, "fake-model", 64 * 1024);
  const fakeData = Buffer.concat([readme, wrong]);
  return { content, sha256, ours, other, otherData, fake, fakeData, readme };
}

test("external torrents: files, offsets and v2 roots are read; unsafe paths are refused", async () => {
  const fx = await fixture();
  const ext = await readExternalTorrent(fx.other.torrent);
  assert.deepEqual(ext.files.map((f) => [f.path, f.offset, f.length]), [["some-model/README.txt", 0, fx.readme.length], ["some-model/model.gguf", fx.readme.length, fx.content.length]]);
  assert.equal(ext.pieceLength, 64 * 1024);
  assert.equal(ext.files[1]!.piecesRoot, undefined, "a v1 torrent has no roots");
  const twin = await readExternalTorrent(renamed(fx.ours.torrent, "model.gguf"));
  assert.notEqual(twin.infohash, fx.ours.infohash);
  assert.equal(twin.files[0]!.path, "model.gguf");
  assert.equal(twin.files[0]!.piecesRoot, fx.ours.piecesRoot, "same bytes, same SHA-256 tree, whatever the name");
  await assert.rejects(readExternalTorrent(Buffer.from("not a torrent")), /not a valid/);
});

test("alias piece check: the other torrent's bytes are checked against its own hashes, then against the catalog torrent's", async () => {
  const fx = await fixture();
  const ours = await readTorrent(fx.ours.torrent);
  const ext = await readExternalTorrent(fx.other.torrent);
  const fakeExt = await readExternalTorrent(fx.fake.torrent);
  const good = await servePeer(fx.otherData, ext.pieceLength);
  const fake = await servePeer(fx.fakeData, fakeExt.pieceLength);
  const liar = await servePeer(fx.fakeData, ext.pieceLength); // serves other bytes under the good torrent
  const partial = await servePeer(fx.otherData, ext.pieceLength, new Set([ext.pieces.length - 1]));
  try {
    for (let p = 0; p < ours.pieces.length; p++) {
      const r = await checkAliasPiece({ endpoint: good.endpoint, ext, file: ext.files[1]!, ours, ourPiece: p, timeoutMs: 5_000, complete: true });
      assert.equal(r.outcome, "match", `piece ${p}: ${r.error}`);
    }
    // Its bytes are provably different.
    const at = Math.floor(500_000 / ours.pieceLength);
    const bad = await checkAliasPiece({ endpoint: fake.endpoint, ext: fakeExt, file: fakeExt.files[1]!, ours, ourPiece: at, timeoutMs: 5_000 });
    assert.equal(bad.outcome, "mismatch");
    // A peer whose bytes don't match its own torrent proves nothing either way.
    const lie = await checkAliasPiece({ endpoint: liar.endpoint, ext, file: ext.files[1]!, ours, ourPiece: at, timeoutMs: 5_000 });
    assert.equal(lie.outcome, "fail");
    // A downloader can show a piece, but isn't a seeder of the file.
    assert.equal((await checkAliasPiece({ endpoint: partial.endpoint, ext, file: ext.files[1]!, ours, ourPiece: 0, timeoutMs: 5_000 })).outcome, "match");
    assert.equal((await checkAliasPiece({ endpoint: partial.endpoint, ext, file: ext.files[1]!, ours, ourPiece: 0, timeoutMs: 5_000, complete: true })).outcome, "fail");
  } finally {
    for (const p of [good, fake, liar, partial]) p.close();
  }
});

test("aliases: taken by root or checked by pieces, rejected on a differing piece, counted as public seeders, served to downloaders", async () => {
  const fx = await fixture();
  const publisher = Wallet.createRandom();
  const m = await filesManifest(publisher, { name: "aliased", files: [{ path: "m.gguf", size: fx.content.length, sha256: fx.sha256, torrent: torrentRefOf(fx.ours) }] });
  const c = new FakeChain();
  c.publish(m, 10);
  c.head = 20;
  const ext = await readExternalTorrent(fx.other.torrent);
  const fakeExt = await readExternalTorrent(fx.fake.torrent);
  const good = await servePeer(fx.otherData, ext.pieceLength);
  const fake = await servePeer(fx.fakeData, fakeExt.pieceLength);
  // What the DHT "returns" for each swarm; documentation addresses stand for the local peers.
  const real = new Map([
    ["203.0.113.5:6881", good.endpoint],
    ["198.51.100.7:6881", fake.endpoint],
  ]);
  const swarms = new Map([
    [ext.infohash, ["203.0.113.5:6881"]],
    [fakeExt.infohash, ["198.51.100.7:6881"]],
  ]);
  const finder: PeerFinder = { find: async (infohash) => swarms.get(infohash) ?? [] };
  const ix = makeIndexer(c, {
    findPeers: finder,
    challenge: async (a) => ({ ok: false, endpoint: a.endpoint, infohash: "", pieceIndex: a.pieceIndex, ms: 0, error: "unused" }),
    checkAlias: (a) => checkAliasPiece({ ...a, endpoint: real.get(a.endpoint) ?? a.endpoint, timeoutMs: 5_000 }),
  });
  try {
    await ix.sync();
    const twin = renamed(fx.ours.torrent, "model.gguf");
    const twinHash = (await readExternalTorrent(twin)).infohash;
    // Before the catalog torrent is held, only the root can tie a file: a v1 torrent of the same size has nothing to be checked against.
    await assert.rejects(ix.addAlias(fx.other.torrent), /no file in this torrent/);
    assert.deepEqual((await ix.addAlias(twin)).aliases, [{ fileIndex: 0, sha256: fx.sha256, state: "root" }]);
    await assert.rejects(ix.addAlias(fx.ours.torrent), /catalog torrent already/);
    const unrelated = await otherTorrent({ "x.bin": randomBytes(1000) }, "x", 16384);
    await assert.rejects(ix.addAlias(unrelated.torrent), /no file in this torrent/);

    assert.equal(await ix.addTorrent(fx.ours.torrent), fx.ours.infohash);
    assert.deepEqual((await ix.addAlias(fx.other.torrent)).aliases, [{ fileIndex: 1, sha256: fx.sha256, state: "pending" }]);
    assert.deepEqual((await ix.addAlias(fx.fake.torrent)).aliases, [{ fileIndex: 1, sha256: fx.sha256, state: "pending" }]);
    // Pending aliases aren't handed out yet.
    let detail = modelDetail(ix.db, m.body.filesId, ix.seedState())!;
    assert.deepEqual(detail.aliases?.map((a) => a.infohash), [twinHash]);
    assert.equal(ix.usableAliasTorrent(ext.infohash), undefined);

    for (let i = 0; i < 3; i++) await ix.publicRound();
    assert.equal(ix.db.getAlias(ext.infohash, 1, fx.sha256)?.state, "sampled", "three matching pieces");
    assert.equal(ix.db.getAlias(fakeExt.infohash, 1, fx.sha256)?.state, "rejected", "a differing piece");
    detail = modelDetail(ix.db, m.body.filesId, ix.seedState())!;
    assert.deepEqual(new Set(detail.aliases!.map((a: AliasView) => `${a.infohash}:${a.verified}`)), new Set([`${twinHash}:root`, `${ext.infohash}:pieces`]));
    assert.ok(ix.usableAliasTorrent(ext.infohash)?.equals(fx.other.torrent));
    assert.equal(ix.usableAliasTorrent(fakeExt.infohash), undefined);
    // The other swarm's seeder counts as a public seeder of the model.
    assert.ok(ix.db.publicPassedSince(0).get(aliasKey(ext.infohash, 1))?.has("203.0.113.0/24"));
    assert.equal(buildEntry(ix.db, m.body.filesId, ix.seedState())!.publicSeeders, 1);
    // A rejected alias isn't taken again.
    assert.deepEqual((await ix.addAlias(fx.fake.torrent)).aliases, [{ fileIndex: 1, sha256: fx.sha256, state: "rejected" }]);
    // Merging indexers keeps every alias once.
    const merged = mergeDetails([detail, detail]);
    assert.equal(merged.aliases?.length, 2);
  } finally {
    ix.close();
    good.close();
    fake.close();
  }
});

/** An indexer that knows one model and an alias for each of its files. */
async function aliasIndexer(signed: SignedManifest, torrents: Map<string, Buffer>, aliases: AliasView[]) {
  const entry: CatalogEntry = {
    filesId: signed.body.filesId,
    name: signed.body.name,
    license: signed.body.license,
    licenseRedistributable: true,
    totalSize: signed.body.files.reduce((s, f) => s + f.size, 0),
    manifestHash: signed.manifestHash,
    publishers: [signed.body.publisher],
    attesters: [signed.body.publisher],
    upstreamVerified: null,
    seeders: 0,
  };
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    const send = (status: number, body: unknown, type = "application/json") => {
      res.writeHead(status, { "content-type": type });
      res.end(body instanceof Uint8Array ? body : JSON.stringify(body));
    };
    if (url.pathname === "/catalog") return send(200, [entry]);
    if (url.pathname === `/models/${signed.body.filesId}`) {
      const detail: ModelDetail = { entry, manifests: [signed], seeders: [], torrents: [...torrents.keys()], aliases };
      return send(200, detail);
    }
    const t = /^\/torrents\/([0-9a-f]{40})$/.exec(url.pathname);
    if (t && torrents.has(t[1]!)) return send(200, torrents.get(t[1]!)!, "application/x-bittorrent");
    send(404, { error: "not found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, stop: () => new Promise<void>((r) => server.close(() => r())) };
}

test("pull: with nobody in the catalog torrents' swarms, files come from another torrent that holds them, checked against the signed SHA-256", async () => {
  const publisher = Wallet.createRandom();
  const files = tinyRepoFiles(3);
  const src = await mkdtemp(join(tmpdir(), "halo-alias-src-"));
  for (const [p, b] of Object.entries(files)) await writeFile(join(src, p), b);
  const prepared = await prepareRepoModel(
    Object.entries(files).map(([path, b]) => ({ path, diskPath: join(src, path), size: b.length })),
    publisher,
    { name: "org/Aliased", license: "MIT", linkDir: await mkdtemp(join(tmpdir(), "halo-alias-links-")) },
  );
  const torrents = new Map([...prepared.torrents.values()].map((t) => [t.infohash, t.torrent]));
  // Someone else's torrent of the same repository: one torrent, every file, its own piece length.
  const other = await otherTorrent(files, "Aliased-copy", 32 * 1024);
  const ext = await readExternalTorrent(other.torrent);
  torrents.set(ext.infohash, other.torrent);
  const aliases: AliasView[] = prepared.signed.body.files.map((f) => ({
    sha256: f.sha256,
    infohash: ext.infohash,
    fileIndex: ext.files.findIndex((x) => x.path === `Aliased-copy/${f.path}`),
    verified: "pieces" as const,
  }));
  assert.ok(aliases.every((a) => a.fileIndex >= 0));
  const idx = await aliasIndexer(prepared.signed, torrents, aliases);

  // Its seeder: a plain WebTorrent client, not this project's engine.
  const seeder = new WebTorrent({ dht: false, tracker: false, lsd: false, utp: false, natUpnp: false, natPmp: false, webSeeds: false });
  await new Promise<void>((r) => (seeder.listening ? r() : seeder.once("listening", () => r())));
  await new Promise<void>((resolve, reject) => {
    const t = seeder.add(other.torrent, { path: other.parent });
    t.once("done", () => resolve());
    t.once("error", reject);
  });
  const engine = new WebTorrentEngine({ peers: [`127.0.0.1:${seeder.address().port}`] });
  try {
    await engine.ready();
    const folder = await mkdtemp(join(tmpdir(), "halo-alias-dst-"));
    const logs: string[] = [];
    const r = await pullModel({ root: folder, query: "org/Aliased", indexer: new IndexerClient([idx.url]), engine, target: { kind: "folder", dir: folder }, upstreamFallback: false, stallMs: 300, timeoutMs: 1_500, log: (l) => logs.push(l) });
    assert.equal(r.downloaded.length, Object.keys(files).length, logs.join("\n"));
    assert.ok(logs.some((l) => l.includes("another torrent that holds the same file")));
    for (const [p, b] of Object.entries(files)) assert.deepEqual(await readFile(join(folder, "Aliased", p)), b, p);
  } finally {
    await engine.stop();
    await new Promise<void>((r) => seeder.destroy(() => r()));
    await idx.stop();
  }
});
