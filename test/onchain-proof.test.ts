import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { getAddress, toUtf8Bytes } from "ethers";
import type { CatalogEntry, ModelDetail } from "../src/api.js";
import { mergeCatalogs, mergeDetails } from "../src/client.js";
import { IndexerDb, SCHEMA_VERSION } from "../src/indexer/db.js";
import { Indexer } from "../src/indexer/index.js";
import { buildEntry, modelDetail } from "../src/indexer/views.js";
import { computeFilesId, computeManifestHash, type FilesManifestBody, type SignedManifest, type SignedRevocation } from "../src/manifest.js";
import { registryInterface } from "../src/registry.js";

/** On-chain proof: tx hash, sender and block time stored per event, migrated in place, exposed additively. No network. */

const REGISTRY = getAddress("0x" + "22".repeat(20));
const PUBLISHER = getAddress("0x70997970c51812dc3a010c7d01b50e0d17dc79c8");
const RELAYER = getAddress("0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc");
const VOUCHER = getAddress("0x90f79bf6eb2c4f870365e785982e1f101e93b906");
const NO_SEEDS = { proven: [], passed: new Map<string, number>() };
const tx = (n: number) => "0x" + n.toString(16).padStart(64, "0");

function manifest(name: string, fill = "weights"): SignedManifest {
  const sha = createHash("sha256").update(fill).digest("hex");
  const files = [{ path: "model.gguf", size: 1234, sha256: sha, mediaType: "application/vnd.ollama.image.model" }];
  const body: FilesManifestBody = { version: 1, kind: "files", format: "gguf", name, license: "MIT", filesId: computeFilesId(files), createdAt: 1_700_000_000, publisher: PUBLISHER, files };
  return { body, manifestHash: computeManifestHash(body), signature: "0x" + "11".repeat(65) };
}

function revocation(m: SignedManifest): SignedRevocation {
  const body = { version: 1 as const, kind: "revoke" as const, filesId: m.body.filesId, revokes: [m.manifestHash], reason: "wrong licence", createdAt: 1_700_000_100, publisher: PUBLISHER };
  return { body, manifestHash: ("0x" + createHash("sha256").update(JSON.stringify(body)).digest("hex")) as `0x${string}`, signature: "0x" + "22".repeat(65) };
}

/** A database as schema 2 wrote it: no tx_hash / sender / block_time columns, no block_times table. */
function writeV2(path: string, m1: SignedManifest, m2: SignedManifest, rev: SignedRevocation) {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE manifests (manifest_hash TEXT PRIMARY KEY, files_id TEXT NOT NULL, publisher TEXT NOT NULL, name TEXT NOT NULL, license TEXT NOT NULL,
      created_at INTEGER NOT NULL, block_number INTEGER NOT NULL, log_index INTEGER NOT NULL, json TEXT NOT NULL, upstream_verified INTEGER, witness_tried_at INTEGER);
    CREATE TABLE attestations (files_id TEXT NOT NULL, manifest_hash TEXT NOT NULL, attester TEXT NOT NULL, block_number INTEGER NOT NULL, PRIMARY KEY (files_id, manifest_hash, attester));
    CREATE TABLE revocations (manifest_hash TEXT PRIMARY KEY, files_id TEXT NOT NULL, publisher TEXT NOT NULL, revokes TEXT NOT NULL, reason TEXT NOT NULL,
      block_number INTEGER NOT NULL, log_index INTEGER NOT NULL, json TEXT NOT NULL);
  `);
  const ins = db.prepare("INSERT INTO manifests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)");
  for (const [m, block, log] of [[m1, 100, 0], [m2, 5000, 1]] as const) {
    ins.run(m.manifestHash.toLowerCase(), m.body.filesId.toLowerCase(), m.body.publisher, m.body.name, m.body.license, m.body.createdAt, block, log, JSON.stringify(m));
    db.prepare("INSERT INTO attestations VALUES (?, ?, ?, ?)").run(m.body.filesId.toLowerCase(), m.manifestHash.toLowerCase(), m.body.publisher, block);
  }
  db.prepare("INSERT INTO attestations VALUES (?, ?, ?, ?)").run(m1.body.filesId.toLowerCase(), m1.manifestHash.toLowerCase(), VOUCHER, 120);
  db.prepare("INSERT INTO revocations VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(rev.manifestHash.toLowerCase(), rev.body.filesId.toLowerCase(), PUBLISHER, JSON.stringify(rev.body.revokes), rev.body.reason, 5000, 2, JSON.stringify(rev));
  db.prepare("INSERT INTO meta VALUES ('schema', '2'), ('cursor', '6000'), ('registry', ?)").run(REGISTRY);
  db.close();
}

/** Registry logs exactly as an RPC returns them, for the events stored above (plus noise). */
function fakeLogs(m1: SignedManifest, m2: SignedManifest, rev: SignedRevocation) {
  const log = (name: "Published" | "Attested", args: unknown[], blockNumber: number, index: number, hash: string) => {
    const { data, topics } = registryInterface.encodeEventLog(name, args);
    return { address: REGISTRY, data, topics, blockNumber, index, transactionHash: hash, blockHash: "0x" + "ab".repeat(32), transactionIndex: 0, removed: false };
  };
  const pub = (m: SignedManifest | SignedRevocation, b: number, i: number, h: string) => log("Published", [m.body.filesId, m.manifestHash, RELAYER, toUtf8Bytes(JSON.stringify(m))], b, i, h);
  return [
    pub(m1, 100, 0, tx(1)),
    log("Attested", [m1.body.filesId, m1.manifestHash, VOUCHER], 120, 0, tx(2)),
    // An attestation the database never stored (unknown manifest) changes nothing.
    log("Attested", [m1.body.filesId, "0x" + "33".repeat(32), VOUCHER], 120, 1, tx(3)),
    pub(m2, 5000, 1, tx(4)),
    pub(rev, 5000, 2, tx(5)),
  ];
}

function fakeProvider(logs: ReturnType<typeof fakeLogs>, opts: { failBlocks?: Set<number> } = {}) {
  const calls = { getLogs: [] as Array<[number, number]>, getBlock: [] as number[] };
  return {
    calls,
    async getLogs(f: { fromBlock: number; toBlock: number }) {
      calls.getLogs.push([f.fromBlock, f.toBlock]);
      return logs.filter((l) => l.blockNumber >= f.fromBlock && l.blockNumber <= f.toBlock);
    },
    async getBlock(n: number) {
      calls.getBlock.push(n);
      if (opts.failBlocks?.has(n)) throw new Error("rpc down");
      return { number: n, timestamp: 1_750_000_000 + n * 2 };
    },
    destroy() {},
  };
}

function indexerOn(path: string, provider: unknown, log: string[] = []): Indexer {
  const ix = new Indexer({ finality: "latest", rpcUrl: "http://127.0.0.1:1", registry: REGISTRY, fromBlock: 0, dbPath: path, port: 0, host: "127.0.0.1", pollMs: 1000, challengeIntervalMs: 0, log: (m) => log.push(m) });
  ix.chainId = 8453;
  (ix as unknown as { provider: unknown }).provider = provider;
  return ix;
}

test("schema 3 migrates a schema 2 database in place, backfills transactions from the logs, and leaves the fingerprint alone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "halo-proof-"));
  const path = join(dir, "indexer.db");
  const m1 = manifest("org/first");
  const m2 = manifest("org/second", "other");
  const rev = revocation(m2);
  writeV2(path, m1, m2, rev);

  // Fingerprint as schema 2 computed it (same query, by hash only).
  const before = new IndexerDb(path);
  const fp = before.fingerprint(6000);
  assert.equal(before.getMeta("schema"), String(SCHEMA_VERSION));
  const cols = (before.db.prepare("PRAGMA table_info(manifests)").all() as { name: string }[]).map((c) => c.name);
  for (const c of ["tx_hash", "sender", "block_time"]) assert.ok(cols.includes(c), `manifests.${c} added`);
  assert.equal(before.manifestRow(m1.manifestHash)!.tx_hash, null, "old rows have no transaction yet");
  assert.equal(before.firstBlockMissingTx(-1), 100);
  // Old clients' view is unchanged: no proof until the backfill ran, nothing else missing.
  const e0 = buildEntry(before, m1.body.filesId, NO_SEEDS)!;
  assert.equal(e0.proof, undefined);
  assert.equal(e0.name, "org/first");
  before.close();

  const logs = fakeLogs(m1, m2, rev);
  const provider = fakeProvider(logs, { failBlocks: new Set([5000]) });
  const messages: string[] = [];
  const ix = indexerOn(path, provider, messages);
  try {
    await ix.enrich();
    // Two ranges: [100, 2099] and [5000, 6000]; nothing in between is read.
    assert.deepEqual(provider.calls.getLogs, [[100, 2099], [5000, 6000]]);
    const db = ix.db;
    assert.equal(db.manifestRow(m1.manifestHash)!.tx_hash, tx(1));
    assert.equal(db.manifestRow(m1.manifestHash)!.sender, RELAYER);
    assert.equal(db.manifestRow(m2.manifestHash)!.tx_hash, tx(4));
    assert.equal(db.revocationsFor(m2.body.filesId)[0]!.tx_hash, tx(5));
    const att = db.attestationsFor(m1.body.filesId);
    assert.equal(att.find((a) => a.attester === VOUCHER)!.tx_hash, tx(2), "an explicit vouch gets its own transaction");
    assert.equal(att.find((a) => a.attester === PUBLISHER)!.tx_hash, tx(1), "the publisher's own vouch is the publish transaction");
    assert.equal(db.firstBlockMissingTx(Number(db.getMeta("txBackfill"))), undefined, "nothing left to backfill");
    assert.equal(db.getMeta("cursor"), "6000", "the sync cursor never moves for this");

    // Block times: block 5000's header failed, the others are filled; the failure is logged once and retried.
    assert.equal(db.manifestRow(m1.manifestHash)!.block_time, 1_750_000_200);
    assert.equal(db.manifestRow(m2.manifestHash)!.block_time, null);
    assert.ok(messages.some((m) => /block times: couldn't read block 5000.*will retry/.test(m)), messages.join("\n"));
    assert.deepEqual(db.blocksMissingTime(10), [5000]);
    provider.calls.getLogs.length = 0;
    provider.calls.getBlock.length = 0;
    // Recovered RPC: the next pass fills block 5000 (one header for three rows) and reads no logs.
    (provider as { getBlock: (n: number) => Promise<unknown> }).getBlock = async (n: number) => {
      provider.calls.getBlock.push(n);
      return { number: n, timestamp: 1_750_000_000 + n * 2 };
    };
    await ix.enrich();
    assert.deepEqual(provider.calls.getLogs, []);
    assert.deepEqual(provider.calls.getBlock, [5000]);
    assert.equal(db.manifestRow(m2.manifestHash)!.block_time, 1_750_010_000);
    assert.equal(db.revocationsFor(m2.body.filesId)[0]!.block_time, 1_750_010_000);
    assert.deepEqual(db.blocksMissingTime(10), []);

    assert.equal(db.fingerprint(6000), fp, "display fields never change the fingerprint");

    // The catalog entry carries the proof: the naming manifest's publish transaction.
    const e = buildEntry(db, m1.body.filesId, NO_SEEDS)!;
    assert.deepEqual(e.proof, { manifestHash: m1.manifestHash.toLowerCase(), txHash: tx(1), blockNumber: 100, blockTime: 1_750_000_200, publisher: PUBLISHER, sender: RELAYER });
    assert.equal(e.manifests![0]!.txHash, tx(1));
    assert.equal(e.manifests![0]!.blockTime, 1_750_000_200);

    // The detail lists every manifest, vouch (not the publisher's own) and revocation with its transaction.
    const d = modelDetail(db, m2.body.filesId, NO_SEEDS)!;
    assert.equal(d.entry.revoked, true);
    assert.equal(d.entry.proof!.txHash, tx(4), "every manifest revoked: the proof is still the first one");
    assert.deepEqual(d.onChain!.revocations, [{ manifestHash: rev.manifestHash.toLowerCase(), publisher: PUBLISHER, txHash: tx(5), blockNumber: 5000, blockTime: 1_750_010_000, sender: RELAYER }]);
    const d1 = modelDetail(db, m1.body.filesId, NO_SEEDS)!;
    assert.deepEqual(d1.onChain!.vouches, [{ manifestHash: m1.manifestHash.toLowerCase(), attester: VOUCHER, blockNumber: 120, blockTime: 1_750_000_240, txHash: tx(2) }]);
    assert.deepEqual(d1.onChain!.manifests.map((m) => m.txHash), [tx(1)]);
  } finally {
    ix.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("new events store their transaction, sender and (once fetched) block time; a re-opened database stays at the current schema", async () => {
  const dir = await mkdtemp(join(tmpdir(), "halo-proof-"));
  const path = join(dir, "indexer.db");
  const m = manifest("org/new");
  const db = new IndexerDb(path);
  db.setBlockTime(7, 1_760_000_000);
  db.insertManifest(m, 7, 0, null, { txHash: tx(9).toUpperCase().replace("0X", "0x"), sender: RELAYER });
  db.insertManifest(m, 8, 0, null, { txHash: tx(10), sender: VOUCHER });
  db.insertAttestation(m.body.filesId, m.manifestHash, VOUCHER, 9, { txHash: tx(11), sender: VOUCHER });
  const row = db.manifestRow(m.manifestHash)!;
  assert.equal(row.tx_hash, tx(9), "stored lowercase; the first publish wins");
  assert.equal(row.block_time, 1_760_000_000, "known block time filled at insert");
  assert.deepEqual(db.blocksMissingTime(5), [9]);
  db.close();
  const again = new IndexerDb(path);
  assert.equal(again.getMeta("schema"), String(SCHEMA_VERSION));
  assert.equal(again.manifestRow(m.manifestHash)!.tx_hash, tx(9));
  again.close();
  await rm(dir, { recursive: true, force: true });
});

test("clients merge proof fields from several indexers; old indexers' entries still merge", () => {
  const m = manifest("org/merge");
  const db = new IndexerDb(":memory:");
  db.insertManifest(m, 10, 0, null, { txHash: tx(1), sender: RELAYER });
  const fresh = buildEntry(db, m.body.filesId, NO_SEEDS)!;
  // An older indexer: no proof, no txHash/blockTime in its summaries.
  const old: CatalogEntry = { ...fresh, manifests: fresh.manifests!.map(({ txHash: _t, blockTime: _b, sender: _s, ...rest }) => rest) };
  delete old.proof;
  const [merged] = mergeCatalogs([[old], [fresh]]);
  assert.equal(merged!.proof!.txHash, tx(1));
  assert.equal(merged!.manifests![0]!.txHash, tx(1));
  const [onlyOld] = mergeCatalogs([[old]]);
  assert.equal(onlyOld!.proof, undefined);
  db.setBlockTime(10, 1_770_000_000);
  const detail = modelDetail(db, m.body.filesId, NO_SEEDS)!;
  const oldDetail: ModelDetail = { ...detail, entry: old };
  delete oldDetail.onChain;
  const md = mergeDetails([oldDetail, detail]);
  assert.equal(md.onChain!.manifests[0]!.blockTime, 1_770_000_000);
  assert.equal(md.entry.proof!.blockTime, 1_770_000_000);
  assert.equal(mergeDetails([oldDetail]).onChain, undefined);
  db.close();
});
