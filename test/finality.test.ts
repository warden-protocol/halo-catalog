import assert from "node:assert/strict";
import { test } from "node:test";
import { Wallet } from "ethers";
import { marginBlocks, measureBlockSeconds, syncTarget } from "../src/registry.js";
import { FakeChain, filesManifest, makeIndexer } from "./fake-chain.js";

const honest = Wallet.createRandom();

test("the indexer reads up to the chain's safe block by default, never the head", async () => {
  const c = new FakeChain();
  c.blockSeconds = 0.2; // Base: five blocks a second, so "10 blocks behind" would be two seconds
  c.head = 10_000;
  c.tags = { safe: 9_400, finalized: 6_000 };
  c.publish(await filesManifest(honest, { name: "settled" }), 9_000);
  c.publish(await filesManifest(honest, { name: "too-fresh" }), 9_900);
  const ix = makeIndexer(c, { finality: undefined, confirmations: 0 });
  try {
    await ix.sync();
    assert.equal(ix.syncedBlock(), 9_400);
    assert.equal(ix.finalityVia, "safe");
    assert.equal(ix.db.allFilesIds().length, 1, "an event past the safe block isn't stored yet");
    c.tags.safe = 9_950;
    await ix.sync();
    assert.equal(ix.db.allFilesIds().length, 2);
  } finally {
    ix.close();
  }
  // --finality finalized, with --confirmations as a further margin.
  const fin = makeIndexer(c, { finality: "finalized", confirmations: 10 });
  try {
    await fin.sync();
    assert.equal(fin.syncedBlock(), 5_990);
    assert.equal(fin.finalityVia, "finalized");
  } finally {
    fin.close();
  }
});

test("an RPC without the safe tag: the indexer stays about a minute of blocks behind, from measured block times", async () => {
  const c = new FakeChain();
  c.blockSeconds = 0.2;
  c.head = 10_000;
  c.tags = null; // eth_getBlockByNumber("safe") fails
  c.publish(await filesManifest(honest, { name: "settled" }), 9_000);
  c.publish(await filesManifest(honest, { name: "too-fresh" }), 9_900);
  const ix = makeIndexer(c, { finality: "safe", confirmations: 0 });
  try {
    await ix.sync();
    assert.equal(ix.finalityVia, "time-margin");
    assert.equal(ix.syncedBlock(), 10_000 - 300, "60 s at 0.2 s per block");
    assert.equal(ix.db.allFilesIds().length, 1);
    assert.ok(ix.logs.some((l) => /doesn't serve the "safe" block/.test(l)));
    assert.ok(Math.abs(ix.blockSeconds! - 0.2) < 0.01, "block time comes from the chain's timestamps");
  } finally {
    ix.close();
  }
});

test("margins and block times are measured, with bounds", async () => {
  assert.equal(marginBlocks(0.2), 300);
  assert.equal(marginBlocks(2), 30);
  assert.equal(marginBlocks(12), 5);
  assert.equal(marginBlocks(null), 300, "unknown block time: a fixed fallback");
  assert.equal(marginBlocks(0), 300);
  assert.equal(marginBlocks(0.001), 5000, "capped");
  const c = new FakeChain();
  c.blockSeconds = 2;
  c.head = 5_000;
  assert.equal(await measureBlockSeconds(c.provider() as never, 5_000), 2);
  assert.equal(await measureBlockSeconds(c.provider() as never, 0), null);
  c.tags = { safe: 4_000 };
  assert.deepEqual(await syncTarget(c.provider() as never, "latest", async () => null), { block: 5_000, via: "latest" });
  assert.deepEqual(await syncTarget(c.provider() as never, "safe", async () => null), { block: 4_000, via: "safe" });
  // The tag is known but the node has no such block yet (null result): fall back as well.
  assert.deepEqual(await syncTarget(c.provider() as never, "finalized", async () => 2), { block: 4_970, via: "time-margin" });
});
