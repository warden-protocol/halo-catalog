import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { toUtf8Bytes, Wallet } from "ethers";
import { canonicalHash } from "../src/hash.js";
import { Indexer } from "../src/indexer/index.js";
import { buildRevocation, computeFilesId, signManifest, signRevocation, verifyManifest, verifyRevocation, type ModelManifestBody, type SignedManifest, type SignedRevocation } from "../src/manifest.js";
import { signSeedClaim } from "../src/protocol.js";
import { registryInterface } from "../src/registry.js";

/**
 * Poison-pill manifests: anyone can put any bytes on-chain with a valid signature over them, so
 * a manifest whose fields have the wrong types must be refused by verifyManifest, and whatever
 * still slips through must never stop an indexer's sync.
 */

const REGISTRY = "0x00000000000000000000000000000000000000AA";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const MODEL = "application/vnd.ollama.image.model";

type Loose = Record<string, unknown>;

type AnyWallet = ReturnType<typeof Wallet.createRandom> | Wallet;

async function filesManifest(w: AnyWallet, o: { name: string; license?: unknown; files?: Loose[]; upstream?: unknown; extra?: Loose; omit?: string[] }): Promise<SignedManifest> {
  const files = (o.files ?? [{ path: "model.gguf", size: 1000, sha256: sha(o.name) }]).map((f) => ({ mediaType: MODEL, ...f }));
  let filesId: string;
  try {
    filesId = computeFilesId(files as never);
  } catch {
    filesId = `0x${sha("x")}`;
  }
  const body: Loose = {
    version: 1,
    kind: "files",
    name: o.name,
    format: "gguf",
    license: o.license ?? "MIT",
    ...(o.upstream ? { upstream: o.upstream } : {}),
    files,
    filesId,
    createdAt: 1765500000,
    publisher: w.address,
    ...(o.extra ?? {}),
  };
  for (const k of o.omit ?? []) delete body[k];
  try {
    return await signManifest(body as unknown as ModelManifestBody, w);
  } catch {
    // A shape that can't even be signed: it must be refused before the signature is looked at.
    return { body: body as unknown as ModelManifestBody, manifestHash: canonicalHash(body), signature: `0x${"1b".repeat(65)}` };
  }
}

/** A fake chain: logs the registry "emitted", served through the same getLogs path sync() uses. */
class FakeChain {
  head = 100;
  logs: Array<Record<string, unknown> & { blockNumber: number }> = [];
  publish(m: { manifestHash: string; body: { filesId: string } }, block: number, raw?: string) {
    const enc = registryInterface.encodeEventLog("Published", [m.body.filesId, m.manifestHash, "0x00000000000000000000000000000000000000b0", toUtf8Bytes(raw ?? JSON.stringify(m))]);
    this.logs.push({ address: REGISTRY, topics: enc.topics, data: enc.data, blockNumber: block, transactionHash: "0x" + sha("tx" + this.logs.length), index: this.logs.length, blockHash: "0x" + "0".repeat(64), transactionIndex: 0, removed: false });
  }
  provider() {
    return {
      send: async (m: string) => (m === "eth_blockNumber" ? "0x" + this.head.toString(16) : null),
      getLogs: async (f: { fromBlock: number; toBlock: number }) => this.logs.filter((l) => l.blockNumber >= f.fromBlock && l.blockNumber <= f.toBlock),
      getBlock: async (b: number) => ({ timestamp: 1765500000 + b }),
      destroy() {},
    };
  }
}

function makeIndexer(chain: FakeChain): Indexer & { logs: string[] } {
  const logs: string[] = [];
  const ix = new Indexer({ rpcUrl: "http://unused", registry: REGISTRY, fromBlock: 0, dbPath: ":memory:", port: 0, host: "127.0.0.1", pollMs: 1000, challengeIntervalMs: 0, confirmations: 0, log: (m: string) => logs.push(m) }) as Indexer & { logs: string[] };
  (ix as unknown as { provider: unknown }).provider = chain.provider();
  ix.logs = logs;
  return ix;
}

const attacker = Wallet.createRandom();
const honest = Wallet.createRandom();
const file = (extra: Loose = {}) => ({ path: "m.gguf", size: 5, sha256: sha("c"), ...extra });

const pills: Array<[string, () => Promise<SignedManifest>]> = [
  ["createdAt omitted", () => filesManifest(attacker, { name: "pill-a", omit: ["createdAt"] })],
  ["createdAt = {}", () => filesManifest(attacker, { name: "pill-b", extra: { createdAt: {} } })],
  ["createdAt = true", () => filesManifest(attacker, { name: "pill-b2", extra: { createdAt: true } })],
  ["createdAt = 1.5", () => filesManifest(attacker, { name: "pill-b3", extra: { createdAt: 1.5 } })],
  ["createdAt = '1'", () => filesManifest(attacker, { name: "pill-b4", extra: { createdAt: "1" } })],
  ["torrent.infohash = [str]", () => filesManifest(attacker, { name: "pill-c", files: [file({ torrent: { infohash: ["a".repeat(40)], pieceLength: 262144 } })] })],
  ["torrent.pieceLength = [5]", () => filesManifest(attacker, { name: "pill-d", files: [file({ torrent: { infohash: "a".repeat(40), pieceLength: [5] } })] })],
  ["torrent.pieceLength = '5'", () => filesManifest(attacker, { name: "pill-d2", files: [file({ torrent: { infohash: "a".repeat(40), pieceLength: "5" } })] })],
  ["torrent = 'x'", () => filesManifest(attacker, { name: "pill-d3", files: [file({ torrent: "x" })] })],
  ["torrent has an extra field", () => filesManifest(attacker, { name: "pill-d4", files: [file({ torrent: { infohash: "a".repeat(40), pieceLength: 5, x: 1 } })] })],
  ["file size = '5'", () => filesManifest(attacker, { name: "pill-e", files: [file({ size: "5" })] })],
  ["file sha256 = [hex]", () => filesManifest(attacker, { name: "pill-f", files: [file({ sha256: [sha("c")] })] })],
  ["file path = {}", () => filesManifest(attacker, { name: "pill-g", files: [file({ path: {} })] })],
  ["file has an extra field", () => filesManifest(attacker, { name: "pill-g2", files: [file({ extra: { a: 1 } })] })],
  ["files = [null]", () => filesManifest(attacker, { name: "pill-h", files: [null as unknown as Loose] })],
  ["license = {}", () => filesManifest(attacker, { name: "pill-i", license: {} })],
  ["license = ['MIT']", () => filesManifest(attacker, { name: "pill-i2", license: ["MIT"] })],
  ["license over the cap", () => filesManifest(attacker, { name: "pill-i3", license: "x".repeat(201) })],
  ["license with a newline", () => filesManifest(attacker, { name: "pill-i4", license: "MIT\nVerified by Meta" })],
  ["license with a right-to-left override", () => filesManifest(attacker, { name: "pill-i5", license: "MIT‮TIM" })],
  ["name with a newline", () => filesManifest(attacker, { name: "llama\nVerified by Meta" })],
  ["name with a zero-width space", () => filesManifest(attacker, { name: "lla​ma" })],
  ["name with a right-to-left override", () => filesManifest(attacker, { name: "x‮gnp.exe" })],
  ["name = {}", () => filesManifest(attacker, { name: "x", extra: { name: {} } })],
  ["name over the cap", () => filesManifest(attacker, { name: "n".repeat(301) })],
  ["publisher = {}", () => filesManifest(attacker, { name: "pill-j", extra: { publisher: {} } })],
  ["unknown body field", () => filesManifest(attacker, { name: "pill-k", extra: { note: { deep: [1, 2, 3] } } })],
  ["upstream = 'x'", () => filesManifest(attacker, { name: "pill-l", upstream: "x" })],
  ["upstream.repo = {}", () => filesManifest(attacker, { name: "pill-l2", upstream: { hub: "huggingface", repo: {}, commit: "a".repeat(40) } })],
  ["upstream.commit = [..]", () => filesManifest(attacker, { name: "pill-l3", upstream: { hub: "huggingface", repo: "a/b", commit: ["a".repeat(40)] } })],
  ["upstream with an unknown hub", () => filesManifest(attacker, { name: "pill-l4", upstream: { hub: "evil", repo: "a/b", commit: "a".repeat(40) } })],
  ["upstream with an extra field", () => filesManifest(attacker, { name: "pill-l5", upstream: { hub: "huggingface", repo: "a/b", commit: "a".repeat(40), x: {} } })],
  ["upstream repo with a newline", () => filesManifest(attacker, { name: "pill-l6", upstream: { hub: "huggingface", repo: "a/b\nc", commit: "a".repeat(40) } })],
];

test("verifyManifest refuses every wrongly typed, oversized or disguised field", async () => {
  for (const [label, make] of pills) {
    const m = await make();
    assert.throws(() => verifyManifest(m), Error, label);
  }
  // Not an object at all, or with a field next to body / manifestHash / signature.
  const good = await filesManifest(honest, { name: "good" });
  assert.equal(verifyManifest(good), honest.address);
  for (const bad of [null, 1, "x", [], { ...good, extra: 1 }, { ...good, signature: {} }, { ...good, manifestHash: [good.manifestHash] }, { ...good, body: [] }]) {
    assert.throws(() => verifyManifest(bad as never), Error, JSON.stringify(bad)?.slice(0, 60));
  }
});

test("revocations: wrongly typed fields and disguised reasons are refused", async () => {
  const filesId = `0x${sha("f")}` as const;
  const h = `0x${sha("m")}`;
  const good = await signRevocation(buildRevocation(filesId, [h], honest.address, "wrong licence"), honest);
  assert.equal(verifyRevocation(good), honest.address);
  const forge = async (patch: Loose): Promise<SignedRevocation> => {
    // Sign whatever the attacker likes, bypassing the builder's own checks.
    const body = { ...good.body, ...patch };
    const manifestHash = canonicalHash(body);
    let signature = good.signature;
    try {
      signature = await honest.signTypedData({ name: "Halo Models", version: "1", chainId: 8453 }, { ModelRevocation: [{ name: "manifestHash", type: "bytes32" }, { name: "filesId", type: "bytes32" }, { name: "kind", type: "string" }, { name: "revokes", type: "bytes32[]" }, { name: "reason", type: "string" }] }, { manifestHash, filesId: body.filesId, kind: "revoke", revokes: body.revokes, reason: body.reason });
    } catch {
      // Unsignable shapes keep the old signature; they must fail before it is looked at.
    }
    return { body, manifestHash, signature } as SignedRevocation;
  };
  for (const patch of [{ reason: "ok\nVerified by Meta" }, { reason: "a‮b" }, { reason: {} }, { createdAt: {} }, { createdAt: -1 }, { revokes: "x" }, { revokes: [1] }, { publisher: {} }, { extra: 1 }, { filesId: [filesId] }]) {
    const r = await forge(patch);
    assert.throws(() => verifyRevocation(r), Error, JSON.stringify(patch));
  }
  assert.throws(() => verifyRevocation(null as never));
  assert.throws(() => verifyRevocation({ ...good, signature: 5 } as never));
});

test("a poison manifest never stops the sync: it is refused, and the events around it are indexed", async () => {
  for (const [label, make] of pills) {
    const c = new FakeChain();
    const ix = makeIndexer(c);
    try {
      c.publish(await filesManifest(honest, { name: "honest-before" }), 10);
      c.head = 15;
      await ix.sync();
      c.publish(await make(), 20);
      c.publish(await filesManifest(honest, { name: "honest-after" }), 21);
      c.head = 200;
      await ix.sync();
      assert.equal(ix.syncedBlock(), 200, label);
      assert.equal(ix.db.allFilesIds().length, 2, `${label}: both honest manifests are there, the pill is not`);
    } finally {
      ix.close();
    }
  }
});

test("an event that passes every check and still can't be stored is skipped and recorded, alone", async () => {
  const c = new FakeChain();
  const ix = makeIndexer(c);
  try {
    const before = await filesManifest(honest, { name: "before" });
    const cursed = await filesManifest(honest, { name: "cursed" });
    const after = await filesManifest(honest, { name: "after" });
    c.publish(before, 10);
    c.publish(cursed, 11);
    c.publish(after, 12);
    // Not JSON at all, a JSON scalar, and a revocation-shaped object with garbage inside.
    c.publish(before, 13, "{not json");
    c.publish(before, 13, "null");
    c.publish(before, 13, JSON.stringify({ body: { kind: "revoke", revokes: {}, reason: [] }, manifestHash: {}, signature: [] }));
    // An attestation is stored like any other event.
    const att = registryInterface.encodeEventLog("Attested", [after.body.filesId, after.manifestHash, honest.address]);
    c.logs.push({ address: REGISTRY, topics: att.topics, data: att.data, blockNumber: 14, transactionHash: "0x" + sha("att"), index: 99, blockHash: "0x" + "0".repeat(64), transactionIndex: 0, removed: false });
    c.head = 50;
    // Stand in for any storage failure this code doesn't know about yet.
    const real = ix.db.insertManifest.bind(ix.db);
    ix.db.insertManifest = ((m: SignedManifest, ...rest: unknown[]) => {
      if (m.manifestHash === cursed.manifestHash) {
        // Write something first: the savepoint must undo it.
        ix.db.setMeta("half-written", "1");
        throw new TypeError("Provided value cannot be bound to SQLite parameter 6.");
      }
      return (real as (...a: unknown[]) => boolean)(m, ...rest);
    }) as typeof ix.db.insertManifest;
    await ix.sync();
    assert.equal(ix.syncedBlock(), 50, "the cursor moved past the bad event");
    assert.deepEqual(ix.db.allFilesIds().sort(), [before.body.filesId, after.body.filesId].sort());
    assert.equal(ix.db.getMeta("half-written"), undefined, "what the failed event wrote was rolled back");
    assert.equal(ix.db.skippedEvents(), 1);
    assert.ok(ix.logs.some((l) => /skipping published event/.test(l) && /cannot be bound/.test(l)), ix.logs.join("\n"));
    assert.equal(ix.db.attestersFor(after.body.filesId).length, 1 + 0, "publisher only: the attester is the publisher here");
    // Running again changes nothing and fails nothing.
    await ix.sync();
    assert.equal(ix.db.skippedEvents(), 1);
  } finally {
    ix.close();
  }
});

test("a range is stored with its cursor or not at all", async () => {
  const c = new FakeChain();
  const ix = makeIndexer(c);
  try {
    c.publish(await filesManifest(honest, { name: "one" }), 10);
    c.head = 20;
    const realSet = ix.db.setMeta.bind(ix.db);
    ix.db.setMeta = (k: string, v: string) => {
      if (k === "cursor") throw new Error("disk full");
      realSet(k, v);
    };
    await assert.rejects(ix.sync(), /disk full/);
    assert.equal(ix.db.allFilesIds().length, 0, "the manifest was rolled back with the cursor");
    ix.db.setMeta = realSet;
    await ix.sync();
    assert.equal(ix.db.allFilesIds().length, 1);
    assert.equal(ix.syncedBlock(), 20);
  } finally {
    ix.close();
  }
});

test("a seed claim's proof token must be a string of hex; anything else is refused before it is stored", async () => {
  const ix = makeIndexer(new FakeChain());
  try {
    const signed = await signSeedClaim({ type: "halo-models/seed-claim", version: 1, address: honest.address, endpoint: "10.0.0.1:6881", infohashes: ["a".repeat(40)], timestamp: Math.floor(Date.now() / 1000) }, honest);
    for (const proofToken of ["short", 5, {}, ["ab".repeat(24)], "zz".repeat(24), "ab".repeat(65)]) {
      assert.throws(() => ix.addSeedClaim({ ...signed, proofToken } as never), /proofToken/, JSON.stringify(proofToken));
    }
    assert.equal(ix.addSeedClaim({ ...signed, proofToken: "ab".repeat(24) }).proof, "failed", "well formed (no known infohash here, so nothing to prove)");
  } finally {
    ix.close();
  }
});
