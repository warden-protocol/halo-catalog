import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Wallet } from "ethers";
import type { CatalogEntry, ModelDetail } from "../src/api.js";
import { IndexerDb, SCHEMA_VERSION } from "../src/indexer/db.js";
import { observedIp, RateLimiter } from "../src/indexer/http.js";
import { startIndexer } from "../src/indexer/index.js";
import { expandIPv6, netPrefix } from "../src/indexer/net.js";
import { buildOllamaManifest, buildRevocation, signManifest, signRevocation } from "../src/manifest.js";
import { blobPath, manifestPath, parseModelName } from "../src/ollama.js";
import { deployRegistry, publishManifest } from "../src/registry.js";
import { ANVIL_KEYS, HAS_ANVIL, startAnvil } from "./anvil.js";

function req(remote: string, headers: Record<string, string | string[]> = {}): IncomingMessage {
  return { socket: { remoteAddress: remote }, headers } as unknown as IncomingMessage;
}

test("observedIp: a trusted gateway's client IP only with the right secret; CF header only from loopback", () => {
  const secret = "test-secret-not-real-0123456789";
  const viaGateway = { "x-halo-proxy-secret": secret, "x-halo-client-ip": "203.0.113.7" };
  assert.equal(observedIp(req("198.51.100.1", viaGateway), secret), "203.0.113.7");
  assert.equal(observedIp(req("198.51.100.1", { ...viaGateway, "x-halo-client-ip": "2001:db8::1" }), secret), "2001:db8::1");
  // Wrong, missing or array-valued secret: both headers ignored, the socket address is used.
  assert.equal(observedIp(req("198.51.100.1", { ...viaGateway, "x-halo-proxy-secret": "wrong" }), secret), "198.51.100.1");
  assert.equal(observedIp(req("198.51.100.1", { "x-halo-client-ip": "203.0.113.7" }), secret), "198.51.100.1");
  assert.equal(observedIp(req("198.51.100.1", { ...viaGateway, "x-halo-proxy-secret": [secret, secret] }), secret), "198.51.100.1");
  // No secret configured: never trusted, even if a request carries one.
  assert.equal(observedIp(req("198.51.100.1", viaGateway)), "198.51.100.1");
  // A client IP that isn't an IP address is ignored.
  assert.equal(observedIp(req("198.51.100.1", { ...viaGateway, "x-halo-client-ip": "evil.example" }), secret), "198.51.100.1");
  assert.equal(observedIp(req("198.51.100.1", { ...viaGateway, "x-halo-client-ip": "1.2.3.4, 5.6.7.8" }), secret), "198.51.100.1");
  // Without the gateway: the loopback rule is unchanged.
  // Proxy headers from loopback count only when the operator turned them on (--trust-proxy-headers):
  // by default any local process, or a proxy that passes a client's header through, could forge the caller.
  assert.equal(observedIp(req("127.0.0.1", { "cf-connecting-ip": "203.0.113.9" })), "127.0.0.1");
  assert.equal(observedIp(req("127.0.0.1", { "x-forwarded-for": "203.0.113.9" }), secret), "127.0.0.1");
  assert.equal(observedIp(req("::1", { "cf-connecting-ip": "203.0.113.9" }), undefined, false), "::1");
  assert.equal(observedIp(req("198.51.100.1", { "cf-connecting-ip": "203.0.113.9" }), undefined, true), "198.51.100.1", "never from a remote address, flag or not");
  assert.equal(observedIp(req("127.0.0.1", { "cf-connecting-ip": "203.0.113.9" }), undefined, true), "203.0.113.9");
  assert.equal(observedIp(req("::ffff:127.0.0.1", { "cf-connecting-ip": "203.0.113.9" }), secret, true), "203.0.113.9");
  assert.equal(observedIp(req("198.51.100.1", { "cf-connecting-ip": "203.0.113.9" })), "198.51.100.1");
  // A bad gateway header falls back to the loopback rule, not to the bad value.
  assert.equal(observedIp(req("127.0.0.1", { ...viaGateway, "x-halo-client-ip": "nope", "cf-connecting-ip": "203.0.113.9" }), secret, true), "203.0.113.9");
});

test("rate limiter: per IP and class, refills over time, bounded memory", () => {
  let now = 0;
  const rl = new RateLimiter({ write: { burst: 2, perSecond: 0.5 }, probe: { burst: 1, perSecond: 0.1 }, read: { burst: 5, perSecond: 5 }, snapshot: { burst: 1, perSecond: 0.01 } }, () => now);
  assert.equal(rl.take("1.1.1.1", "write"), 0);
  assert.equal(rl.take("1.1.1.1", "write"), 0);
  assert.equal(rl.take("1.1.1.1", "write"), 2); // next token in 2 s
  assert.equal(rl.take("2.2.2.2", "write"), 0); // other IPs unaffected
  assert.equal(rl.take("1.1.1.1", "read"), 0); // other classes unaffected
  now += 2000;
  assert.equal(rl.take("1.1.1.1", "write"), 0);
  for (let i = 0; i < 60_000; i++) rl.take(`10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`, "read");
  assert.ok((rl as unknown as { buckets: Map<string, unknown> }).buckets.size <= 50_000);
});

test("netPrefix: /24 for IPv4, /64 for IPv6", () => {
  assert.equal(netPrefix("203.0.113.77"), "203.0.113.0/24");
  assert.equal(netPrefix("::ffff:203.0.113.77"), "203.0.113.0/24");
  assert.equal(netPrefix("2001:db8:1:2:3:4:5:6"), "2001:0db8:0001:0002::/64");
  assert.equal(netPrefix("2001:db8:1:2::9"), netPrefix("2001:db8:1:2:ffff::1"));
  assert.notEqual(netPrefix("2001:db8:1:2::9"), netPrefix("2001:db8:1:3::9"));
  assert.equal(netPrefix("example.org"), null);
  assert.deepEqual(expandIPv6("::1"), ["0000", "0000", "0000", "0000", "0000", "0000", "0000", "0001"]);
});

test("indexer db: an existing database from the previous version is migrated in place", async () => {
  const dir = await mkdtemp(join(tmpdir(), "halo-migrate-"));
  const path = join(dir, "old.db");
  const old = new DatabaseSync(path);
  old.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE manifests (manifest_hash TEXT PRIMARY KEY, files_id TEXT NOT NULL, publisher TEXT NOT NULL, name TEXT NOT NULL, license TEXT NOT NULL,
      created_at INTEGER NOT NULL, block_number INTEGER NOT NULL, log_index INTEGER NOT NULL, json TEXT NOT NULL, upstream_verified INTEGER);
    CREATE TABLE seed_claims (address TEXT NOT NULL, endpoint TEXT NOT NULL, timestamp INTEGER NOT NULL, infohashes TEXT NOT NULL, signature TEXT NOT NULL,
      PRIMARY KEY (address, endpoint));
    CREATE TABLE challenges (id INTEGER PRIMARY KEY AUTOINCREMENT, address TEXT NOT NULL, endpoint TEXT NOT NULL, infohash TEXT NOT NULL,
      piece_index INTEGER NOT NULL, ok INTEGER NOT NULL, ms INTEGER NOT NULL, error TEXT, at INTEGER NOT NULL, awarded INTEGER NOT NULL DEFAULT 0);
  `);
  const m = { manifestHash: `0x${"aa".repeat(32)}`, body: { filesId: `0x${"bb".repeat(32)}`, files: [{ sha256: "cc".repeat(32), path: "blobs/sha256-x" }] } };
  old.prepare("INSERT INTO manifests VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(m.manifestHash, m.body.filesId, "0x1", "x:1", "MIT", 1, 5, 0, JSON.stringify(m), null);
  old.prepare("INSERT INTO seed_claims VALUES (?, ?, ?, ?, ?)").run("0x1", "1.2.3.4:5", 1, "[]", "0x");
  old.prepare("INSERT INTO meta VALUES ('cursor', '42')").run();
  old.close();

  const db = new IndexerDb(path);
  try {
    assert.equal(db.getMeta("schema"), String(SCHEMA_VERSION));
    assert.equal(db.getMeta("cursor"), "42", "the sync cursor is kept: no resync needed");
    assert.deepEqual(db.filesBySha("cc".repeat(32)).map((r) => r.manifest_hash), [m.manifestHash]);
    const claim = db.getSeedClaim("0x1", "1.2.3.4:5")!;
    assert.equal(claim.proven_at, null, "old claims start unproven");
    db.insertChallenge({ ok: true, endpoint: "1.2.3.4:5", infohash: "x", pieceIndex: 0, ms: 1, address: "0x1", at: 10 }, 5, "1.2.3.0/24");
    assert.equal(db.awardedToNetSince("1.2.3.0/24", 0), 5);
  } finally {
    db.close();
  }
  // Opening again is a no-op.
  new IndexerDb(path).close();
});

async function writeBlob(root: string, buf: Buffer) {
  const digest = `sha256:${createHash("sha256").update(buf).digest("hex")}`;
  await mkdir(join(root, "blobs"), { recursive: true });
  await writeFile(blobPath(root, digest), buf);
  return { digest, size: buf.length };
}

async function tinyModel(name: string) {
  const root = await mkdtemp(join(tmpdir(), "halo-sec-"));
  const weights = await writeBlob(root, Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(1024, 5)]));
  const config = await writeBlob(root, Buffer.from(JSON.stringify({ model_format: "gguf" })));
  const raw = JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: { mediaType: "application/vnd.docker.container.image.v1+json", ...config },
    layers: [{ mediaType: "application/vnd.ollama.image.model", ...weights }],
  });
  const ref = parseModelName(name);
  await mkdir(join(manifestPath(root, ref), ".."), { recursive: true });
  await writeFile(manifestPath(root, ref), raw);
  return root;
}

test("indexer: the first manifest names the model, revocations only work for their own publisher, confirmations hold back new blocks", { skip: !HAS_ANVIL && "anvil not installed" }, async () => {
  const anvil = await startAnvil();
  const original = new Wallet(ANVIL_KEYS[1]!);
  const copycat = new Wallet(ANVIL_KEYS[2]!);
  let ix: Awaited<ReturnType<typeof startIndexer>> | undefined;
  try {
    const relayer = anvil.signer(0);
    const registry = await deployRegistry(relayer);
    // The same files under two names: the original publisher first, then a copycat renaming them.
    const root = await tinyModel("good:1b");
    const first = await signManifest(await buildOllamaManifest(root, "good:1b", original.address, { license: "Apache-2.0", now: 1 }), original);
    await publishManifest(registry, relayer, first);
    const root2 = await tinyModel("evil:1b");
    const second = await signManifest(await buildOllamaManifest(root2, "evil:1b", copycat.address, { license: "MIT", now: 2 }), copycat);
    assert.equal(second.body.filesId, first.body.filesId);
    await publishManifest(registry, relayer, second);
    // The copycat tries to revoke the original's manifest: ignored. Then revokes its own.
    const foreign = await signRevocation(buildRevocation(first.body.filesId, [first.manifestHash], copycat.address, "not yours"), copycat);
    await publishManifest(registry, relayer, foreign);

    ix = await startIndexer({ finality: "latest", rpcUrl: anvil.rpcUrl, registry, fromBlock: 0, dbPath: ":memory:", port: 0, host: "127.0.0.1", pollMs: 60_000, challengeIntervalMs: 0, confirmations: 2, log: () => {} });
    const get = async <T>(path: string) => (await (await fetch(`${ix!.url}${path}`)).json()) as T;
    await ix.syncOnce();
    // With 2 confirmations the last two blocks (the second manifest and the revocation) aren't in yet.
    let cat = await get<CatalogEntry[]>("/catalog");
    assert.equal(cat.length, 1);
    assert.equal(cat[0]!.manifests!.length, 1);
    await anvil.provider.send("anvil_mine", ["0x2"]);
    await ix.syncOnce();

    cat = await get<CatalogEntry[]>("/catalog");
    const e = cat[0]!;
    assert.equal(e.name, "good:1b", "a later publisher can't rename the files");
    assert.equal(e.license, "Apache-2.0");
    assert.equal(e.manifestHash, first.manifestHash);
    assert.equal(e.publishersDisagree, true);
    assert.deepEqual(e.manifests!.map((x) => [x.name, x.revoked]), [["good:1b", false], ["evil:1b", false]]);
    assert.equal((await get<CatalogEntry[]>("/catalog?q=evil")).length, 1, "every manifest's name is searchable");

    // Now the original publisher withdraws its manifest: the copycat's name doesn't take over the
    // listing for long; it does become the earliest manifest that still stands.
    const own = await signRevocation(buildRevocation(first.body.filesId, [first.manifestHash], original.address, "wrong licence"), original);
    await publishManifest(registry, relayer, own);
    await anvil.provider.send("anvil_mine", ["0x2"]);
    await ix.syncOnce();
    const after = (await get<CatalogEntry[]>("/catalog"))[0]!;
    assert.deepEqual(after.manifests!.map((x) => [x.name, x.revoked]), [["good:1b", true], ["evil:1b", false]]);
    assert.equal(after.revoked, false);
    const detail = await get<ModelDetail>(`/models/${first.body.filesId}`);
    assert.equal(detail.revocations!.length, 2, "both revocations are served so clients can check them");
    const hits = await get<Array<{ manifestHash: string; revoked: boolean }>>(`/files/${first.body.files[1]!.sha256}`);
    assert.deepEqual(new Map(hits.map((h) => [h.manifestHash, h.revoked])), new Map([[first.manifestHash, true], [second.manifestHash, false]]));

    // The fingerprint moved with the revocation, and two indexers over the same chain agree.
    const h = await get<{ fingerprint: string; syncedBlock: number }>("/health");
    const ix2 = await startIndexer({ finality: "latest", rpcUrl: anvil.rpcUrl, registry, fromBlock: 0, dbPath: ":memory:", port: 0, host: "127.0.0.1", pollMs: 60_000, challengeIntervalMs: 0, confirmations: 0, log: () => {} });
    try {
      await ix2.syncOnce();
      const at = (await (await fetch(`${ix2.url}/fingerprint?block=${h.syncedBlock}`)).json()) as { fingerprint: string };
      assert.equal(at.fingerprint, h.fingerprint);
    } finally {
      await ix2.stop();
    }
  } finally {
    await ix?.stop();
    anvil.stop();
  }
});

test("indexer http: writes are rate limited per caller", { skip: !HAS_ANVIL && "anvil not installed" }, async () => {
  const anvil = await startAnvil();
  let ix: Awaited<ReturnType<typeof startIndexer>> | undefined;
  try {
    const registry = await deployRegistry(anvil.signer(0));
    ix = await startIndexer({ finality: "latest",
      rpcUrl: anvil.rpcUrl,
      registry,
      fromBlock: 0,
      dbPath: ":memory:",
      port: 0,
      host: "127.0.0.1",
      pollMs: 60_000,
      challengeIntervalMs: 0,
      confirmations: 0,
      rateLimits: { write: { burst: 3, perSecond: 0.001 } },
      log: () => {},
    });
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await fetch(`${ix.url}/seeds`, { method: "POST", body: "{}" })).status);
    assert.deepEqual(codes, [400, 400, 400, 429, 429]);
    const limited = await fetch(`${ix.url}/torrents`, { method: "POST", body: "x" });
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get("retry-after")) > 0);
    assert.equal((await fetch(`${ix.url}/health`)).status, 200, "reads have their own budget");

    // A default indexer has no /points: not served, not in the API index, not on the catalog page.
    assert.equal((await fetch(`${ix.url}/points`)).status, 404);
    const index = (await (await fetch(`${ix.url}/`, { headers: { accept: "application/json" } })).json()) as { endpoints: string[] };
    assert.ok(index.endpoints.includes("/challenges?limit=") && !index.endpoints.some((e) => /point/i.test(e)), JSON.stringify(index.endpoints));
    const page = await (await fetch(`${ix.url}/`, { headers: { accept: "text/html" } })).text();
    assert.ok(!/\bpoints?\b|leaderboard|reward|\bearn/i.test(page), "the catalog page never mentions a tally");
  } finally {
    await ix?.stop();
    anvil.stop();
  }
});
