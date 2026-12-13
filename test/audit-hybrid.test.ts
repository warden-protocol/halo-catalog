import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import { BDict, decode, encode } from "../src/bencode.js";
import { challengePiece, NO_PROOF } from "../src/challenge.js";
import { offlineIndexer, type IndexerApi } from "../src/client.js";
import { prepareFilesModel, standingTorrentFormat } from "../src/commands/publish.js";
import { seedableFiles } from "../src/commands/seed.js";
import { WebTorrentEngine } from "../src/engine/webtorrent.js";
import { buildEntry, modelDetail } from "../src/indexer/views.js";
import type { FetchImpl } from "../src/indexer/witness.js";
import { licenseTerms } from "../src/license.js";
import { torrentRefOf } from "../src/manifest.js";
import { MEDIA_MODEL } from "../src/ollama.js";
import { signSeedClaim } from "../src/protocol.js";
import { createBlobTorrent, readTorrent } from "../src/torrent.js";
import { FakeChain, filesManifest, makeIndexer } from "./fake-chain.js";
import { ggufBytes } from "./gguf-fixture.js";

// Regression tests for what an independent audit of the hybrid torrent and licence changes found.

const sha256Hex = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

async function blob(content: Buffer) {
  const dir = join(await mkdtemp(join(tmpdir(), "halo-audit-")), "blobs");
  await mkdir(dir, { recursive: true });
  const name = `sha256-${sha256Hex(content)}`;
  const path = join(dir, name);
  await writeFile(path, content);
  return { dir, name, path, sha256: name.slice(7) };
}

/** An indexer's answers for one model, as a client sees them. */
function apiFor(ix: ReturnType<typeof makeIndexer>): IndexerApi {
  return { ...offlineIndexer(), model: async (filesId: string) => modelDetail(ix.db, filesId, ix.seedState()) ?? null } as IndexerApi;
}

test("a root is only relied on when every listing that names the infohash agrees on it", async () => {
  const victim = Wallet.createRandom();
  const attacker = Wallet.createRandom();
  const seederWallet = Wallet.createRandom();
  const content = Buffer.concat([Buffer.from("GGUF"), randomBytes(600_000)]);
  const a = await blob(content);
  const hybrid = await createBlobTorrent(a.path, content.length);
  const v1 = await createBlobTorrent(a.path, content.length, { format: "v1" });
  const file = { path: "m.gguf", size: content.length, sha256: a.sha256 };
  const honest = await filesManifest(victim, { name: "honest", files: [{ ...file, torrent: torrentRefOf(hybrid) }] });
  const old = await filesManifest(victim, { name: "old", files: [{ ...file, path: "old.gguf", torrent: torrentRefOf(v1) }] });
  // The attacker's listings pair the victim's infohashes with a five-byte "file" and its made-up root.
  const junk = { infohashV2: sha256Hex("made up"), piecesRoot: sha256Hex("hello") };
  const fakeFile = { path: "fake.gguf", size: 5, sha256: sha256Hex("hello") };
  const onHybrid = await filesManifest(attacker, { name: "fake-a", files: [{ ...fakeFile, torrent: { infohash: hybrid.infohash, pieceLength: 16384, ...junk } }] });
  const onV1 = await filesManifest(attacker, { name: "fake-b", files: [{ ...fakeFile, path: "fake2.gguf", torrent: { infohash: v1.infohash, pieceLength: 16384, ...junk } }] });

  const c = new FakeChain();
  c.publish(honest, 10);
  c.head = 20;
  const asked: string[] = [];
  let endpoint = "";
  let answer: "real" | "no-proof" = "real";
  const ix = makeIndexer(c, {
    prove: async () => ({ ok: true, address: seederWallet.address, ip: "127.0.0.1", ms: 1 }),
    challenge: async (args) => {
      asked.push(args.root ? "root" : "torrent");
      if (answer === "no-proof") return { ok: false, endpoint: args.endpoint, infohash: args.root?.infohash ?? "", pieceIndex: args.pieceIndex, ms: 1, error: NO_PROOF };
      return challengePiece({ ...args, endpoint });
    },
  });
  const seeder = new WebTorrentEngine();
  try {
    await seeder.ready();
    await seeder.seed(hybrid.torrent, a.dir);
    endpoint = seeder.endpoint()!;
    await ix.sync();
    assert.equal(ix.db.rootRef(hybrid.infohash)?.pieces_root, hybrid.piecesRoot, "one listing, one root");
    const claim = async (infohashes: string[]) => signSeedClaim({ type: "halo-models/seed-claim", version: 1, address: seederWallet.address, endpoint: "203.0.113.9:6881", infohashes, timestamp: Math.floor(Date.now() / 1000) }, seederWallet);
    ix.addSeedClaim(await claim([hybrid.infohash]));
    await ix.proveClaim(seederWallet.address, "203.0.113.9:6881");

    // A seeder that can't supply a proof wasn't checked: nothing is recorded against it.
    answer = "no-proof";
    await ix.challengeRound();
    assert.deepEqual(asked, ["root"]);
    assert.equal(ix.db.recentChallenges(5).length, 0, "not a failed check");
    answer = "real";
    await ix.challengeRound();
    assert.equal(ix.db.recentChallenges(5)[0]?.ok, true);

    // Now the attacker's listings arrive, and an older v1 listing of the victim's.
    c.publish(onHybrid, 30);
    c.publish(old, 31);
    c.publish(onV1, 32);
    c.head = 40;
    await ix.sync();
    assert.equal(ix.db.rootRef(hybrid.infohash), undefined, "two listings disagree about this infohash: no root to rely on");
    assert.equal(ix.db.rootRef(v1.infohash), undefined, "a v1 torrent gets no root from a stranger's listing");
    // With no root and no .torrent there is nothing to check a piece against, so nobody is asked
    // (and nobody can pass with five made-up bytes, or be failed for holding the real file).
    const before = asked.length;
    await ix.challengeRound();
    assert.equal(asked.length, before);
    // The .torrent itself settles it: the real one is accepted and used from then on.
    assert.equal(await ix.addTorrent(hybrid.torrent), hybrid.infohash);
    await ix.challengeRound();
    assert.equal(asked.at(-1), "torrent");
    assert.equal(ix.db.recentChallenges(1)[0]?.ok, true);
  } finally {
    ix.close();
    await seeder.stop();
  }
});

test("files that already have a listing keep its torrents: publishing again reuses the form, and a seeder joins every form listed", async () => {
  const first = Wallet.createRandom();
  const second = Wallet.createRandom();
  const dir = await mkdtemp(join(tmpdir(), "halo-forms-"));
  const bytes = ggufBytes();
  const path = join(dir, "tiny-Q4_K_M.gguf");
  await writeFile(path, bytes);
  const input = { fileName: "tiny-Q4_K_M.gguf", path, size: bytes.length, mediaType: MEDIA_MODEL as typeof MEDIA_MODEL };
  const base = { name: "tiny:q4", license: "MIT", linkDir: join(dir, ".links") };
  const v1Listing = await prepareFilesModel([input], first, { ...base, torrentFormat: "v1" });
  const c = new FakeChain();
  c.publish(v1Listing.signed, 10);
  c.head = 20;
  const ix = makeIndexer(c);
  try {
    await ix.sync();
    const api = apiFor(ix);
    const filesId = v1Listing.signed.body.filesId;
    assert.equal(await standingTorrentFormat(api, filesId), "v1");
    assert.equal(await standingTorrentFormat(api, `0x${"00".repeat(32)}`), undefined, "new files: the default form");
    // Someone publishes the same files again: asked for the form, the standing listing's is used.
    const again = await prepareFilesModel([input], second, { ...base, formatFor: (id) => standingTorrentFormat(api, id) });
    assert.equal(again.signed.body.version, 1);
    assert.deepEqual(again.signed.body.files.map((f) => f.torrent), v1Listing.signed.body.files.map((f) => f.torrent));

    // A listing in the other form gets on-chain anyway (an older client, or someone who insists).
    const hybridListing = await prepareFilesModel([input], second, { ...base, torrentFormat: "hybrid" });
    assert.notEqual(hybridListing.signed.body.files[0]!.torrent!.infohash, v1Listing.signed.body.files[0]!.torrent!.infohash);
    c.publish(hybridListing.signed, 30);
    c.head = 40;
    await ix.sync();
    assert.equal(await standingTorrentFormat(apiFor(ix), filesId), "v1", "still the earliest standing listing's form");
    // A seeder shares the file in both swarms, whichever listing a downloader follows.
    const seedable = await seedableFiles("tiny", [{ path, size: bytes.length, sha256: sha256Hex(bytes) }], apiFor(ix), join(dir, ".links2"));
    assert.deepEqual(
      new Set(seedable!.files.map((f) => f.torrent!.infohash)),
      new Set([v1Listing.signed.body.files[0]!.torrent!.infohash, hybridListing.signed.body.files[0]!.torrent!.infohash]),
    );
  } finally {
    ix.close();
  }
});

test("a licence-text finding is only reported for the listing whose text the entry shows", async () => {
  const w = Wallet.createRandom();
  const REPO = "SomeOrg/Real-GGUF";
  const COMMIT = "81a0b3d826fcfb27cdc3a04ee91df94218a451d7";
  const WEIGHTS = sha256Hex("weights");
  const TEXT = "The real licence\n";
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith(`https://huggingface.co/api/models/${REPO}/revision/${COMMIT}`)) return new Response(JSON.stringify({ siblings: [{ rfilename: "m.gguf", size: 300_000, lfs: { sha256: WEIGHTS, size: 300_000 } }, { rfilename: "LICENSE", size: TEXT.length }] }), { status: 200 });
    if (url.endsWith("/LICENSE")) return new Response(TEXT, { status: 200 });
    return new Response("no", { status: 404 });
  }) as FetchImpl;
  const file = { path: "m.gguf", size: 300_000, sha256: WEIGHTS };
  // The first listing names no source and pins a made-up text; a later one names the source and pins its real LICENSE.
  const madeUp = await filesManifest(w, { name: "m", files: [file], extra: { licenseFile: { sha256: sha256Hex("invented"), size: 8 } } });
  const real = await filesManifest(Wallet.createRandom(), { name: "m", files: [file], upstream: { hub: "huggingface", repo: REPO, commit: COMMIT }, extra: { licenseFile: { sha256: sha256Hex(TEXT), size: TEXT.length } } });
  const c = new FakeChain();
  c.publish(madeUp, 10);
  c.publish(real, 11);
  c.head = 20;
  const ix = makeIndexer(c, { hfWitness: true, fetchImpl: fetchImpl as typeof fetch });
  try {
    await ix.sync();
    const entry = buildEntry(ix.db, madeUp.body.filesId, ix.seedState())!;
    assert.equal(entry.manifestHash, madeUp.manifestHash, "named by the earliest listing");
    assert.equal(entry.licenseFile?.sha256, sha256Hex("invented"));
    assert.equal(entry.upstreamVerified, true, "the files do match the later listing's source");
    assert.equal(entry.witness?.licenseTextAtSource, undefined, "the made-up text is never said to be at the source");
  } finally {
    ix.close();
  }
});

test("a hybrid torrent in a non-canonical wrapper is refused, never read as plain v1", async () => {
  const content = randomBytes(700_000);
  const a = await blob(content);
  const t = await createBlobTorrent(a.path, content.length);
  const top = decode(t.torrent).value as BDict;
  // The same entries with the top-level keys out of order: the info dictionary, and so the infohash, is unchanged.
  const parts = [...top.entries].reverse().map(([k, v]) => Buffer.concat([Buffer.from(`${k.length}:`), k, encode(v)]));
  const mangled = Buffer.concat([Buffer.from("d"), ...parts, Buffer.from("e")]);
  await assert.rejects(readTorrent(mangled), /not in canonical form/);
  assert.equal((await readTorrent(t.torrent)).v2?.piecesRoot, t.piecesRoot);
  // A plain v1 torrent written the same sloppy way still reads, as before.
  const v1 = await createBlobTorrent(a.path, content.length, { format: "v1" });
  const top1 = decode(v1.torrent).value as BDict;
  const sloppy = Buffer.concat([Buffer.from("d"), ...[...top1.entries].reverse().map(([k, v]) => Buffer.concat([Buffer.from(`${k.length}:`), k, encode(v)])), Buffer.from("e")]);
  assert.equal((await readTorrent(sloppy)).infohash, v1.infohash);
});

test("research-only licences are never read as allowing use under conditions", () => {
  assert.equal(licenseTerms("apple-amlr"), "noncommercial");
  assert.equal(licenseTerms("apple-anything-at-all"), "unknown");
  assert.equal(licenseTerms("apple-ascl"), "conditions");
  assert.equal(licenseTerms("intel-research"), "noncommercial");
  assert.equal(licenseTerms("nvidia-open-model-license"), "conditions");
});

test("an indexer upgraded from a version that skipped newer listings reads them, without its cursor moving back", async () => {
  const w = Wallet.createRandom();
  const dbPath = join(await mkdtemp(join(tmpdir(), "halo-rescan-")), "indexer.db");
  const v2 = await filesManifest(w, { name: "newer", files: [{ path: "n.gguf", size: 300_000, sha256: sha256Hex("n"), torrent: { infohash: "ab".repeat(20), pieceLength: 262144, infohashV2: sha256Hex("v2"), piecesRoot: sha256Hex("root") } }] });
  const v1 = await filesManifest(w, { name: "older", files: [{ path: "o.gguf", size: 300_000, sha256: sha256Hex("o") }] });
  const c = new FakeChain();
  c.publish(v1, 10);
  c.publish(v2, 12);
  c.head = 50;
  // What the older version left behind: synced to block 50, with the version 2 listing skipped.
  const old = makeIndexer(c, { dbPath });
  await old.sync();
  old.db.transaction(() => {
    for (const t of ["manifests", "attestations", "torrent_refs", "manifest_files"]) (old.db as unknown as { db: { prepare(q: string): { run(...a: unknown[]): unknown } } }).db.prepare(`DELETE FROM ${t} WHERE manifest_hash = ?`).run(v2.manifestHash.toLowerCase());
  });
  old.db.setMeta("schema", "4");
  assert.equal(old.db.hasManifest(v2.manifestHash), false);
  old.close();

  const ix = makeIndexer(c, { dbPath });
  try {
    assert.equal(ix.syncedBlock(), 50, "the cursor stays where it was");
    assert.equal(ix.db.getMeta("rescan"), "50");
    c.head = 60;
    await ix.sync();
    assert.equal(ix.db.hasManifest(v2.manifestHash), true, "the skipped listing is there now");
    assert.equal(ix.db.hasManifest(v1.manifestHash), true);
    assert.equal(ix.syncedBlock(), 60);
    assert.equal(ix.db.getMeta("rescan"), undefined, "done once");
    assert.ok(ix.logs.some((l) => /again for listings an older version skipped/.test(l)));
  } finally {
    ix.close();
  }
});

test("reading earlier blocks again never holds new blocks back: a pruned RPC ends it with a note, a failing one is resumed where it stopped", async () => {
  const w = Wallet.createRandom();
  const mk = (name: string) => filesManifest(w, { name, files: [{ path: `${name}.gguf`, size: 300_000, sha256: sha256Hex(name) }] });
  const [early, late] = await Promise.all([mk("early"), mk("late")]);

  // An RPC that no longer serves blocks before 15.
  const pruned = new FakeChain();
  pruned.publish(early, 10);
  pruned.head = 20;
  const dbA = join(await mkdtemp(join(tmpdir(), "halo-rescan-a-")), "indexer.db");
  const first = makeIndexer(pruned, { dbPath: dbA });
  await first.sync();
  first.db.setMeta("schema", "4");
  first.close();
  pruned.publish(late, 30);
  pruned.head = 40;
  const a = makeIndexer(pruned, { dbPath: dbA });
  const real = (a as unknown as { provider: { getLogs(f: { fromBlock: number; toBlock: number }): Promise<unknown[]> } }).provider;
  const getLogs = real.getLogs.bind(real);
  real.getLogs = async (f) => {
    if (f.fromBlock < 15) throw new Error("archive requests are not supported: this node only keeps recent blocks");
    return getLogs(f);
  };
  // The chain is far ahead of the first block, as a real one is (the "too old" reading depends on it).
  pruned.head = 2_000_000;
  try {
    await a.sync();
    assert.equal(a.db.hasManifest(late.manifestHash), true, "the new block was read");
    assert.equal(a.syncedBlock(), 2_000_000);
    assert.equal(a.db.getMeta("rescan"), undefined, "given up, with a note");
    assert.ok(a.logs.some((l) => /doesn't serve blocks .* any more/.test(l)), a.logs.join("\n"));
    await a.sync();
  } finally {
    a.close();
  }

  // An RPC that fails now and then: progress is kept, and new blocks keep arriving meanwhile.
  const flaky = new FakeChain();
  flaky.publish(early, 10);
  flaky.head = 30_000;
  const dbB = join(await mkdtemp(join(tmpdir(), "halo-rescan-b-")), "indexer.db");
  const before = makeIndexer(flaky, { dbPath: dbB });
  await before.sync();
  before.db.setMeta("schema", "4");
  before.close();
  const b = makeIndexer(flaky, { dbPath: dbB });
  const p2 = (b as unknown as { provider: { getLogs(f: { fromBlock: number; toBlock: number }): Promise<unknown[]> } }).provider;
  const logs2 = p2.getLogs.bind(p2);
  let calls = 0;
  const asked: number[] = [];
  p2.getLogs = async (f) => {
    asked.push(f.fromBlock);
    if (++calls % 4 === 0) throw new Error("socket hang up");
    return logs2(f);
  };
  try {
    flaky.publish(late, 30_010);
    flaky.head = 30_020;
    for (let i = 0; i < 12 && b.db.getMeta("rescan") !== undefined; i++) await b.sync().catch(() => undefined);
    assert.equal(b.db.getMeta("rescan"), undefined, "finished despite the failures");
    assert.equal(b.db.hasManifest(late.manifestHash), true);
    assert.equal(b.syncedBlock(), 30_020, "the cursor only ever moved forward");
    // No range before the furthest one reached was started over from the first block.
    const rescans = asked.filter((f) => f <= 30_000);
    assert.ok(rescans.filter((f) => f === 0).length <= 2, `started over from block 0 ${rescans.filter((f) => f === 0).length} times`);
  } finally {
    b.close();
  }
});
