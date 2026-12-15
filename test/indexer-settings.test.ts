import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { indexerSettings } from "../src/commands/indexer.js";

const BASE = { HALO_MODELS_RPC: "http://rpc.example", HALO_MODELS_REGISTRY: "0xdbe000832AEAB2c6Bb61ee40dfdB08262E641B1a" };

test("indexer settings: variables alone configure it", () => {
  const s = indexerSettings([], {
    ...BASE,
    HALO_INDEXER_DB: "/data/indexer.db",
    HALO_INDEXER_HOST: "0.0.0.0",
    HALO_INDEXER_PORT: "9000",
    HALO_INDEXER_POLL: "10000",
    HALO_INDEXER_HF_WITNESS: "1",
    HALO_INDEXER_FROM_BLOCK: "123",
    HALO_INDEXER_CHALLENGE_INTERVAL: "0",
    HALO_INDEXER_CONFIRMATIONS: "3",
    HALO_INDEXER_FINALITY: "finalized",
    HALO_INDEXER_SNAPSHOT: "https://a.example/snapshot",
    HALO_INDEXER_SNAPSHOT_PEERS: "https://b.example, https://c.example",
    HALO_INDEXER_TRUST_PROXY_HEADERS: "true",
    HALO_INDEXER_PUBLIC_SEEDERS: "0",
    HALO_INDEXER_DHT_PORT: "6999",
  });
  assert.ok(s && s !== "help");
  assert.equal(s.rpcUrl, "http://rpc.example");
  assert.equal(s.dbPath, "/data/indexer.db");
  assert.equal(s.host, "0.0.0.0");
  assert.equal(s.port, 9000);
  assert.equal(s.pollMs, 10000);
  assert.equal(s.hfWitness, true);
  assert.equal(s.fromBlock, 123);
  assert.equal(s.challengeIntervalMs, 0);
  assert.equal(s.confirmations, 3);
  assert.equal(s.finality, "finalized");
  assert.deepEqual(s.snapshot, { source: "https://a.example/snapshot", peers: ["https://b.example", "https://c.example"], skipReceipts: false });
  assert.equal(s.trustProxyHeaders, true);
  assert.equal(s.points, false);
  assert.equal(s.allowPrivateEndpoints, false);
  assert.equal(s.publicSeeders, false);
  assert.equal(s.dhtPort, 6999);
});

test("indexer settings: defaults are unchanged, and empty variables count as unset", () => {
  const s = indexerSettings([], { ...BASE, HALO_INDEXER_PORT: "", HALO_INDEXER_HF_WITNESS: "", HALO_INDEXER_SNAPSHOT: " " });
  assert.ok(s && s !== "help");
  assert.equal(s.port, 8790);
  assert.equal(s.host, "127.0.0.1");
  assert.equal(s.dbPath, "halo-indexer.db");
  assert.equal(s.pollMs, 4000);
  assert.equal(s.hfWitness, false);
  assert.equal(s.challengeIntervalMs, 300_000);
  assert.equal(s.confirmations, 10);
  assert.equal(s.finality, "safe");
  assert.equal(s.snapshot, undefined);
  assert.equal(s.fromBlock, undefined);
  assert.equal(s.proxySecret, undefined);
  assert.equal(s.publicSeeders, true, "other clients' seeders are counted by default");
  assert.equal(s.dhtPort, undefined);
  const off = indexerSettings(["--no-public-seeders"], BASE);
  assert.ok(off && off !== "help");
  assert.equal(off.publicSeeders, false);
});

test("indexer settings: a flag wins over its variable", () => {
  const s = indexerSettings(["--port", "1234", "--rpc", "http://flag.example", "--snapshot-peer", "https://x.example"], {
    ...BASE,
    HALO_INDEXER_PORT: "9000",
    HALO_INDEXER_SNAPSHOT: "snap.jsonl",
    HALO_INDEXER_SNAPSHOT_PEERS: "https://b.example",
  });
  assert.ok(s && s !== "help");
  assert.equal(s.port, 1234);
  assert.equal(s.rpcUrl, "http://flag.example");
  assert.deepEqual(s.snapshot?.peers, ["https://x.example"]);
});

test("indexer settings: missing RPC or registry, help, and bad values", () => {
  assert.equal(indexerSettings([], { HALO_MODELS_RPC: "http://rpc.example" }), null);
  assert.equal(indexerSettings([], { HALO_MODELS_REGISTRY: BASE.HALO_MODELS_REGISTRY }), null);
  assert.equal(indexerSettings(["--help"], {}), "help");
  assert.throws(() => indexerSettings([], { ...BASE, HALO_INDEXER_PORT: "abc" }), /--port/);
  assert.throws(() => indexerSettings([], { ...BASE, HALO_INDEXER_HF_WITNESS: "yes" }), /HALO_INDEXER_HF_WITNESS/);
  assert.throws(() => indexerSettings([], { ...BASE, HALO_INDEXER_FINALITY: "soon" }), /finality/);
});

test("indexer settings: the proxy secret from a variable or a file, never a short one", () => {
  const long = "s".repeat(32);
  const fromEnv = indexerSettings([], { ...BASE, HALO_INDEXER_PROXY_SECRET: ` ${long}\n` });
  assert.ok(fromEnv && fromEnv !== "help");
  assert.equal(fromEnv.proxySecret, long);
  const file = join(mkdtempSync(join(tmpdir(), "halo-ix-")), "secret");
  writeFileSync(file, `${long}\n`);
  const fromFile = indexerSettings([], { ...BASE, HALO_INDEXER_PROXY_SECRET_FILE: file });
  assert.ok(fromFile && fromFile !== "help");
  assert.equal(fromFile.proxySecret, long);
  assert.throws(() => indexerSettings([], { ...BASE, HALO_INDEXER_PROXY_SECRET: "short" }), /16 characters/);
});
