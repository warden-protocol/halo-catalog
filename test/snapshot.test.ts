import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import { cmdSnapshot } from "../src/commands/snapshot.js";
import { deployBlockFor } from "../src/deployments.js";
import { historyError } from "../src/indexer/index.js";
import { startHttp } from "../src/indexer/http.js";
import { buildRevocation, signRevocation } from "../src/manifest.js";
import { registryInterface } from "../src/registry.js";
import { buildSnapshot, checkSnapshotReceipts, parseSnapshot, signSnapshot } from "../src/snapshot.js";
import { FakeChain, filesManifest, makeIndexer, REGISTRY, sha } from "./fake-chain.js";

const honest = Wallet.createRandom();
const voucher = Wallet.createRandom();

/** A chain with two models, a vouch and a revocation; its receipts answer for every transaction. */
async function chain() {
  const c = new FakeChain();
  const a = await filesManifest(honest, { name: "alpha" });
  const b = await filesManifest(honest, { name: "beta" });
  const b2 = await filesManifest(voucher, { name: "beta-again", files: [{ path: "model.gguf", size: 1000, sha256: sha("beta") }] });
  c.publish(a, 10);
  c.publish(b, 12);
  c.publish(b2, 14);
  const att = registryInterface.encodeEventLog("Attested", [a.body.filesId, a.manifestHash, voucher.address]);
  c.logs.push({ address: REGISTRY, topics: att.topics, data: att.data, blockNumber: 15, transactionHash: "0x" + sha("att"), index: 50, blockHash: "0x" + "0".repeat(64), transactionIndex: 0, removed: false });
  c.publish(await signRevocation(buildRevocation(b2.body.filesId, [b2.manifestHash], voucher.address, "mistake"), voucher), 16);
  c.head = 100;
  const provider = c.provider();
  const receipts = {
    getTransactionReceipt: async (hash: string) => {
      const logs = c.logs.filter((l) => l.transactionHash === hash);
      return logs.length ? ({ blockNumber: logs[0]!.blockNumber, logs } as never) : null;
    },
  };
  return { c, a, b, b2, provider: { ...provider, ...receipts } };
}

function indexerOn(c: FakeChain, provider: unknown, cfg: Record<string, unknown> = {}) {
  const ix = makeIndexer(c, cfg);
  (ix as unknown as { provider: unknown }).provider = provider;
  ix.chainId = 8453;
  return ix;
}

test("the built-in deployment table gives the default first block; an unknown registry starts at 0", () => {
  assert.equal(deployBlockFor(8453, "0xdbe000832AEAB2c6Bb61ee40dfdB08262E641B1a"), 69409160);
  assert.equal(deployBlockFor(8453, "0xDBE000832aeab2c6bb61ee40dfdb08262e641b1a"), 69409160, "any letter case");
  assert.equal(deployBlockFor(84532, "0xdbe000832AEAB2c6Bb61ee40dfdB08262E641B1a"), undefined, "another chain");
  assert.equal(deployBlockFor(8453, REGISTRY), undefined);
  assert.equal(deployBlockFor(8453, "nonsense"), undefined);
  const c = new FakeChain();
  const known = makeIndexer(c, { registry: "0xdbe000832AEAB2c6Bb61ee40dfdB08262E641B1a", fromBlock: undefined });
  known.chainId = 8453;
  assert.equal(known.fromBlock, 69409160);
  assert.equal(known.syncedBlock(), 69409159);
  known.close();
  const explicit = makeIndexer(c, { registry: "0xdbe000832AEAB2c6Bb61ee40dfdB08262E641B1a", fromBlock: 5 });
  explicit.chainId = 8453;
  assert.equal(explicit.fromBlock, 5, "--from-block wins");
  explicit.close();
});

test("an RPC that refuses old logs gets a plain explanation; rate limits and recent failures are passed on as they are", () => {
  const head = 70_000_000;
  for (const msg of ["archive requests are not supported", "missing trie node", "block range is too old", "History has been pruned for this block"]) {
    assert.match(historyError(new Error(msg), 69_409_160, head).message, /this RPC doesn't serve logs that old.*archive-capable RPC or start from a snapshot/, msg);
  }
  assert.match(historyError(new Error("internal error"), 0, head).message, /doesn't serve logs that old/, "block 0 on a long chain: nothing else it could be");
  assert.equal(historyError(new Error("429 Too Many Requests"), 0, head).message, "429 Too Many Requests");
  assert.equal(historyError(new Error("archive node needed"), head - 500, head).message, "archive node needed", "recent blocks: not a history problem");
  assert.equal(historyError(new Error("socket hang up"), head - 200_000, head).message, "socket hang up");
});

test("snapshot: export, sign, verify, and start another indexer from it without reading history", async () => {
  const { c, a, provider } = await chain();
  const src = indexerOn(c, provider);
  const fresh = indexerOn(c, provider);
  const peer = await startHttp(src, "127.0.0.1", 0);
  try {
    await src.sync();
    const built = buildSnapshot(src.db, { chainId: 8453, registry: REGISTRY, fromBlock: 0, toBlock: 50, createdAt: 1 });
    assert.equal(built.header.events, 5, "three manifests, one vouch, one revocation");
    assert.equal(built.header.fingerprint, src.db.fingerprint(50));
    assert.deepEqual(buildSnapshot(src.db, { chainId: 8453, registry: REGISTRY, fromBlock: 0, toBlock: 50, createdAt: 1 }).sha256, built.sha256, "deterministic");
    const signed = Buffer.concat([built.bytes, Buffer.from(await signSnapshot(built.sha256, honest))]);
    const snap = parseSnapshot(signed);
    assert.equal(snap.signer, honest.address);
    assert.equal(snap.sha256, built.sha256);
    assert.equal(parseSnapshot(built.bytes).signer, null, "unsigned is allowed, and says so");

    // The new indexer's RPC serves no logs up to block 50: it could never sync from the start.
    const noHistory = { ...provider, getLogs: async (f: { fromBlock: number; toBlock: number }) => { if (f.fromBlock <= 50) throw new Error("archive requests are not supported"); return provider.getLogs(f); } };
    (fresh as unknown as { provider: unknown }).provider = noHistory;
    await assert.rejects(fresh.sync(), /no|archive/i);
    const r = await fresh.importSnapshot(snap, { peers: [peer.url] });
    assert.deepEqual(r.receipts, { confirmed: 5, unchecked: 0 });
    assert.equal(r.peersAgreed, 1);
    assert.equal(fresh.syncedBlock(), 50);
    assert.equal(fresh.db.fingerprint(50), src.db.fingerprint(50));
    assert.deepEqual(fresh.db.attestersFor(a.body.filesId).sort(), [honest.address, voucher.address].sort());
    assert.equal(fresh.snapshotOrigin()?.sha256, built.sha256);
    assert.equal(fresh.snapshotOrigin()?.signer, honest.address);
    // Then it continues from the chain, from the block after the snapshot.
    c.publish(await filesManifest(honest, { name: "gamma" }), 110);
    c.head = 150;
    await fresh.sync();
    await src.sync();
    assert.equal(fresh.syncedBlock(), 150);
    assert.equal(fresh.db.fingerprint(150), src.db.fingerprint(150));
    await assert.rejects(fresh.importSnapshot(snap), /already synced/);

    // GET /snapshot: the same content for the synced block, hash in the headers, conditional GET, its own rate limit.
    const res = await fetch(`${peer.url}/snapshot`);
    assert.equal(res.status, 200);
    const body = Buffer.from(await res.arrayBuffer());
    const served = parseSnapshot(body);
    assert.equal(served.header.toBlock, 150);
    assert.equal(res.headers.get("x-halo-snapshot-sha256"), served.sha256);
    assert.equal(served.header.events, 6);
    assert.equal((await fetch(`${peer.url}/snapshot`, { headers: { "if-none-match": res.headers.get("etag")! } })).status, 304);
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) codes.push((await fetch(`${peer.url}/snapshot`, { method: "HEAD" })).status);
    assert.ok(codes.includes(429), `strictly rate limited: ${codes.join(",")}`);

    // The CLI: export from a database file, and verify.
    const dir = await mkdtemp(join(tmpdir(), "halo-snap-"));
    const dbPath = join(dir, "ix.db");
    const onDisk = indexerOn(c, provider, { dbPath });
    await onDisk.sync();
    onDisk.db.setMeta("chainId", "8453");
    onDisk.close();
    const out = join(dir, "snap.jsonl");
    const lines: string[] = [];
    const log = console.log;
    console.log = (m: string) => void lines.push(String(m));
    try {
      assert.equal(await cmdSnapshot(["export", "--db", dbPath, "--to-block", "50", "--out", out]), 0);
      assert.equal(await cmdSnapshot(["verify", out]), 0);
    } finally {
      console.log = log;
    }
    const exported = parseSnapshot(await readFile(out));
    assert.equal(exported.header.fingerprint, built.header.fingerprint);
    assert.ok(lines.some((l) => l.includes(`snapshot hash (sha256)  ${exported.sha256}`)), "the hash is printed");
  } finally {
    await peer.close();
    src.close();
    fresh.close();
  }
});

test("snapshot: forged vouches, altered manifests, missing events and a disagreeing peer are all refused, and the database stays empty", async () => {
  const { c, a, provider } = await chain();
  const src = indexerOn(c, provider);
  const peer = await startHttp(src, "127.0.0.1", 0);
  try {
    await src.sync();
    const built = buildSnapshot(src.db, { chainId: 8453, registry: REGISTRY, fromBlock: 0, toBlock: 50, createdAt: 1 });
    const lines = built.bytes.toString("utf8").trimEnd().split("\n");
    const rebuild = (edit: (header: Record<string, unknown>, events: Array<Record<string, unknown>>) => Array<Record<string, unknown>>, keepFingerprint = true) => {
      const header = JSON.parse(lines[0]!) as Record<string, unknown>;
      const events = edit(header, lines.slice(1).map((l) => JSON.parse(l) as Record<string, unknown>));
      header.events = events.length;
      if (!keepFingerprint) header.fingerprint = "0x" + sha("made up");
      return parseSnapshot(Buffer.from([header, ...events].map((x) => JSON.stringify(x)).join("\n") + "\n"));
    };
    const attempt = async (snap: ReturnType<typeof parseSnapshot>, opts: Parameters<typeof src.importSnapshot>[1], re: RegExp, label: string) => {
      const ix = indexerOn(c, provider);
      try {
        await assert.rejects(ix.importSnapshot(snap, opts), re, label);
        assert.equal(ix.db.allFilesIds().length, 0, `${label}: nothing was kept`);
        assert.equal(ix.db.getMeta("cursor"), undefined);
      } finally {
        ix.close();
      }
    };
    const trusted = Wallet.createRandom().address;
    // A vouch nobody made: no receipt has it. (With receipts skipped, the fingerprint still gives it away.)
    const forged = rebuild((_, ev) => [...ev, { kind: "attested", blockNumber: 20, txHash: "0x" + sha("att"), filesId: a.body.filesId, manifestHash: a.manifestHash, attester: trusted }]);
    await attempt(forged, {}, /not found on-chain/, "forged vouch");
    await attempt(forged, { skipReceipts: true }, /don't add up/, "forged vouch, receipts skipped");
    // ...and with a matching made-up fingerprint and no receipts, another indexer's fingerprint is what catches it.
    const forgedFp = rebuild((h, ev) => {
      const ix = indexerOn(c, provider);
      ix.applyEvents([], 0);
      ix.close();
      void h;
      return [...ev, { kind: "attested", blockNumber: 20, txHash: null, filesId: a.body.filesId, manifestHash: a.manifestHash, attester: trusted }];
    });
    await attempt(forgedFp, { skipReceipts: true, peers: [peer.url] }, /don't add up|different catalog/, "forged vouch vs a peer");
    // A manifest moved to an earlier block (to take the name): its receipt says otherwise.
    await attempt(rebuild((_, ev) => ev.map((e, i) => (i === 1 ? { ...e, blockNumber: 10 } : e))), {}, /not found on-chain/, "moved manifest");
    // An altered manifest: its signature no longer verifies, so it isn't stored and the fingerprint is off.
    await attempt(rebuild((_, ev) => ev.map((e, i) => (i === 0 ? { ...e, manifest: String(e.manifest).replace("alpha", "alpho") } : e))), { skipReceipts: true }, /don't add up/, "altered manifest");
    // An event left out, with the fingerprint recomputed to match: only another indexer can tell.
    const fewer = indexerOn(new FakeChain(), provider);
    const partial = rebuild((_, ev) => ev.slice(0, 2));
    fewer.applyEvents((await import("../src/snapshot.js")).toRegistryEvents(partial.events), 50);
    partial.header.fingerprint = fewer.db.fingerprint(50);
    fewer.close();
    await attempt(partial, { peers: [peer.url] }, /different catalog at block 50/, "incomplete snapshot");
    // Wrong chain or registry.
    await attempt(rebuild((h, ev) => ((h.chainId = 1), ev)), {}, /chain 1/, "wrong chain");
    // Structure: counts, order, a signature for other contents, someone else's signature.
    const text = built.bytes.toString("utf8");
    assert.throws(() => parseSnapshot(Buffer.from(text.replace('"events":5', '"events":4'))), /says 4 events/);
    assert.throws(() => parseSnapshot(Buffer.from("not json\n")), /JSON|snapshot/);
    assert.throws(() => parseSnapshot(Buffer.from(JSON.stringify({ type: "x" }) + "\n")), /not a catalog snapshot/);
    const sig = await signSnapshot(sha("something else"), honest);
    assert.throws(() => parseSnapshot(Buffer.concat([built.bytes, Buffer.from(sig)])), /different contents/);
    const other = JSON.parse(await signSnapshot(built.sha256, honest)) as { signer: string };
    other.signer = trusted;
    assert.throws(() => parseSnapshot(Buffer.concat([built.bytes, Buffer.from(JSON.stringify(other) + "\n")])), /not from the signer/);
    // Receipts the RPC no longer has are counted, not failed.
    const none = await checkSnapshotReceipts({ getTransactionReceipt: async () => null }, REGISTRY, parseSnapshot(built.bytes).events);
    assert.deepEqual(none, { confirmed: 0, unchecked: 5 });
  } finally {
    await peer.close();
    src.close();
  }
});
