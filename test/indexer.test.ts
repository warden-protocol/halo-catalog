import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet, type HDNodeWallet } from "ethers";
import type { CatalogEntry, ChallengeArgs, ChallengeResult, ModelDetail, PointsRow } from "../src/api.js";
import { startIndexer } from "../src/indexer/index.js";
import {
  buildOllamaManifest,
  computeManifestHash,
  signManifest,
  type ModelManifestBody,
  type SignedManifest,
  type Upstream,
} from "../src/manifest.js";
import { blobPath, manifestPath, parseModelName } from "../src/ollama.js";
import { SEED_CLAIM_TTL_SECONDS, signSeedClaim } from "../src/protocol.js";
import { attestManifest, deployRegistry, publishManifest } from "../src/registry.js";
import { createBlobTorrent } from "../src/torrent.js";
import { ANVIL_KEYS, HAS_ANVIL, startAnvil } from "./anvil.js";

async function writeBlob(root: string, content: Buffer | string) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const digest = `sha256:${createHash("sha256").update(buf).digest("hex")}`;
  await mkdir(join(root, "blobs"), { recursive: true });
  await writeFile(blobPath(root, digest), buf);
  return { digest, size: buf.length };
}

/** A tiny fake Ollama install with one model whose weights are filled with `fill`. */
async function fakeOllama(fill: number) {
  const root = await mkdtemp(join(tmpdir(), "halo-indexer-"));
  const weights = await writeBlob(root, Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(300 * 1024, fill)]));
  const template = await writeBlob(root, "{{ .Prompt }}");
  const config = await writeBlob(root, JSON.stringify({ model_format: "gguf", model_family: "llama" }));
  const raw = JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: { mediaType: "application/vnd.docker.container.image.v1+json", ...config },
    layers: [
      { mediaType: "application/vnd.ollama.image.model", ...weights },
      { mediaType: "application/vnd.ollama.image.template", ...template },
    ],
  });
  const ref = parseModelName("tiny:1b");
  await mkdir(join(manifestPath(root, ref), ".."), { recursive: true });
  await writeFile(manifestPath(root, ref), raw);
  return { root, weightsSha: weights.digest.slice("sha256:".length) };
}

/** Build + sign a manifest with torrent refs on every file. Returns the .torrent bytes too. */
async function signedWithTorrents(publisher: Wallet | HDNodeWallet, fill: number, upstream?: Upstream) {
  const fx = await fakeOllama(fill);
  const built = await buildOllamaManifest(fx.root, "tiny:1b", publisher.address, { license: "Apache-2.0", upstream, now: 1_800_000_000 });
  const torrents = new Map<string, Buffer>();
  const files = [];
  for (const f of built.files) {
    const t = await createBlobTorrent(join(fx.root, f.path), f.size);
    torrents.set(t.infohash, t.torrent);
    files.push({ ...f, torrent: { infohash: t.infohash, pieceLength: t.pieceLength } });
  }
  const body: ModelManifestBody = { ...built, files };
  return { ...fx, signed: await signManifest(body, publisher), torrents };
}

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url);
  assert.equal(r.status, 200, `${url} → ${r.status}`);
  return (await r.json()) as T;
}

async function post(url: string, body: Buffer | string, type: string) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": type }, body: typeof body === "string" ? body : new Uint8Array(body) });
  return { status: r.status, json: (await r.json()) as Record<string, unknown> };
}

test("indexer", { skip: !HAS_ANVIL && "anvil not installed" }, async (t) => {
  const anvil = await startAnvil();
  const relayer = anvil.signer(0);
  const publisher = new Wallet(ANVIL_KEYS[1]!);
  const attester = anvil.signer(2);
  const seederA = Wallet.createRandom();
  const seederB = Wallet.createRandom();
  const hijacker = Wallet.createRandom();

  let nowS = Math.floor(Date.now() / 1000);
  const challengeCalls: ChallengeArgs[] = [];
  let failEndpoints = new Set<string>();
  const challenge = async (args: ChallengeArgs): Promise<ChallengeResult> => {
    challengeCalls.push(args);
    const ok = !failEndpoints.has(args.endpoint);
    return { ok, endpoint: args.endpoint, infohash: args.info.infohash, pieceIndex: args.pieceIndex, ms: 1, ...(ok ? {} : { error: "bad piece" }) };
  };

  // HF stub: the "good" commit lists the good model's weights hash; anything else does not.
  const goodCommit = "a".repeat(40);
  const badCommit = "b".repeat(40);
  let goodWeightsSha = "";
  const hfCalls: string[] = [];
  const fetchStub = (async (input: string | URL | Request) => {
    const url = String(input);
    hfCalls.push(url);
    const siblings = url.includes(goodCommit)
      ? [{ rfilename: "model.gguf", lfs: { sha256: goodWeightsSha, size: 1 } }]
      : [{ rfilename: "model.gguf", lfs: { sha256: "c".repeat(64), size: 1 } }];
    return new Response(JSON.stringify({ siblings }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const logs: string[] = [];
  let ix: Awaited<ReturnType<typeof startIndexer>> | undefined;
  try {
    const registry = await deployRegistry(relayer);
    const main = await signedWithTorrents(publisher, 7);
    const upGood = await signedWithTorrents(publisher, 8, { hub: "huggingface", repo: "org/good", commit: goodCommit });
    goodWeightsSha = upGood.weightsSha;
    const upBad = await signedWithTorrents(publisher, 9, { hub: "huggingface", repo: "org/bad", commit: badCommit });

    // Published by a relayer (not the publisher), attested by a second wallet.
    await publishManifest(registry, relayer, main.signed);
    await attestManifest(registry, attester, main.signed.body.filesId, main.signed.manifestHash);
    // Attestation for an unknown manifestHash must not count.
    await attestManifest(registry, anvil.signer(3), main.signed.body.filesId, "0x" + "11".repeat(32));
    // Forged: same filesId, different body, signature from the original body.
    const forgedBody = { ...main.signed.body, license: "MIT" };
    const forged: SignedManifest = { body: forgedBody, manifestHash: computeManifestHash(forgedBody), signature: main.signed.signature };
    await publishManifest(registry, relayer, forged);
    // Duplicate publish of the same manifest is deduped.
    await publishManifest(registry, relayer, main.signed);
    await publishManifest(registry, relayer, upGood.signed);
    await publishManifest(registry, relayer, upBad.signed);

    ix = await startIndexer({
      rpcUrl: anvil.rpcUrl,
      registry,
      fromBlock: 0,
      dbPath: ":memory:",
      port: 0,
      host: "127.0.0.1",
      pollMs: 60_000,
      challenge,
      challengeIntervalMs: 3_600_000,
      hfWitness: true,
      fetchImpl: fetchStub,
      now: () => nowS,
      log: (m) => logs.push(m),
    });
    await ix.syncOnce();
    const base = ix.url;
    const filesId = main.signed.body.filesId;

    await t.test("health reports sync state", async () => {
      const h = await getJson<{ ok: boolean; chainId: number; syncedBlock: number }>(`${base}/health`);
      assert.equal(h.ok, true);
      assert.equal(h.chainId, 31337);
      assert.ok(h.syncedBlock > 0);
    });

    await t.test("catalog shows the model with publisher + attester; forged manifest ignored", async () => {
      const cat = await getJson<CatalogEntry[]>(`${base}/catalog`);
      assert.equal(cat.length, 3);
      const e = cat.find((c) => c.filesId === filesId)!;
      assert.ok(e);
      assert.equal(e.name, "tiny:1b");
      assert.equal(e.license, "Apache-2.0");
      assert.equal(e.licenseRedistributable, true);
      assert.equal(e.manifestHash, main.signed.manifestHash);
      assert.deepEqual(e.publishers, [publisher.address]);
      assert.deepEqual(new Set(e.attesters), new Set([publisher.address, await attester.getAddress()]));
      assert.equal(e.upstreamVerified, null);
      assert.equal(e.seeders, 0);
      assert.equal(e.totalSize, main.signed.body.files.reduce((n, f) => n + f.size, 0));
      const detail = await getJson<ModelDetail>(`${base}/models/${filesId}`);
      assert.equal(detail.manifests.length, 1);
      assert.equal(detail.manifests[0]!.signature, main.signed.signature);
      assert.ok(logs.some((l) => /invalid manifest/.test(l)));
      assert.equal((await fetch(`${base}/models/0x${"00".repeat(32)}`)).status, 404);
      assert.equal((await getJson<CatalogEntry[]>(`${base}/catalog?q=nomatch`)).length, 0);
    });

    await t.test("upstream witness: true when HF lists the weights hash, false otherwise", async () => {
      const cat = await getJson<CatalogEntry[]>(`${base}/catalog`);
      assert.equal(cat.find((c) => c.filesId === upGood.signed.body.filesId)!.upstreamVerified, true);
      assert.equal(cat.find((c) => c.filesId === upBad.signed.body.filesId)!.upstreamVerified, false);
      assert.equal(hfCalls.length, 2);
      assert.ok(hfCalls.some((u) => u === `https://huggingface.co/api/models/org/good/revision/${goodCommit}?blobs=true`));
    });

    await t.test("POST /torrents accepts referenced torrents and rejects others", async () => {
      for (const [infohash, bytes] of main.torrents) {
        const r = await post(`${base}/torrents`, bytes, "application/x-bittorrent");
        assert.equal(r.status, 200);
        assert.equal(r.json.infohash, infohash);
      }
      const [firstHash, firstBytes] = [...main.torrents][0]!;
      const served = await fetch(`${base}/torrents/${firstHash}`);
      assert.equal(served.status, 200);
      assert.equal(served.headers.get("content-type"), "application/x-bittorrent");
      assert.ok(Buffer.from(await served.arrayBuffer()).equals(Buffer.from(firstBytes)));

      const dir = await mkdtemp(join(tmpdir(), "halo-unrelated-"));
      const content = Buffer.from("unrelated blob");
      const name = `sha256-${createHash("sha256").update(content).digest("hex")}`;
      await writeFile(join(dir, name), content);
      const unrelated = await createBlobTorrent(join(dir, name), content.length);
      const r = await post(`${base}/torrents`, unrelated.torrent, "application/x-bittorrent");
      assert.equal(r.status, 400);
      assert.equal((await post(`${base}/torrents`, Buffer.from("garbage"), "application/x-bittorrent")).status, 400);
      assert.equal((await fetch(`${base}/torrents/${unrelated.infohash}`)).status, 404);
    });

    const mainHashes = [...main.torrents.keys()];
    const claim = (w: Wallet | HDNodeWallet, endpoint: string, infohashes: string[]) =>
      signSeedClaim({ type: "halo-models/seed-claim", version: 1, address: w.address, endpoint, infohashes, timestamp: nowS }, w);

    await t.test("seed claims: accepted, unknown infohashes rejected, endpoint hijack rejected", async () => {
      const unknown = "f".repeat(40);
      const r = await post(`${base}/seeds`, JSON.stringify(await claim(seederA, "10.0.0.1:6881", [...mainHashes, unknown])), "application/json");
      assert.equal(r.status, 200);
      assert.deepEqual(new Set(r.json.accepted as string[]), new Set(mainHashes));
      assert.deepEqual(r.json.rejected, [unknown]);

      const hijack = await post(`${base}/seeds`, JSON.stringify(await claim(hijacker, "10.0.0.1:6881", mainHashes)), "application/json");
      assert.equal(hijack.status, 409);

      const bad = await claim(seederB, "10.0.0.2:6881", mainHashes);
      bad.claim.endpoint = "10.0.0.3:6881"; // signature no longer matches
      assert.equal((await post(`${base}/seeds`, JSON.stringify(bad), "application/json")).status, 400);

      const e = (await getJson<CatalogEntry[]>(`${base}/catalog`)).find((c) => c.filesId === filesId)!;
      assert.equal(e.seeders, 1);
      const d = await getJson<ModelDetail>(`${base}/models/${filesId}`);
      assert.equal(d.seeders.length, 1);
      assert.equal(d.seeders[0]!.address, seederA.address);
      assert.deepEqual(new Set(d.torrents), new Set(mainHashes));
    });

    await t.test("challenges award points with the scarcity bonus and an hourly cap", async () => {
      await ix!.challengeOnce();
      assert.equal(challengeCalls.length, 1);
      assert.equal(challengeCalls[0]!.endpoint, "10.0.0.1:6881");
      assert.ok(mainHashes.includes(challengeCalls[0]!.info.infohash));
      let pts = await getJson<PointsRow[]>(`${base}/points`);
      assert.deepEqual(pts, [{ address: seederA.address, points: 20, passed: 1, failed: 0 }]); // n=1 → 20

      // Second seeder covering the same blobs, failing its challenges.
      const r = await post(`${base}/seeds`, JSON.stringify(await claim(seederB, "10.0.0.2:6881", mainHashes)), "application/json");
      assert.equal(r.status, 200);
      failEndpoints = new Set(["10.0.0.2:6881"]);
      await ix!.challengeOnce();
      pts = await getJson<PointsRow[]>(`${base}/points`);
      assert.deepEqual(pts.find((p) => p.address === seederA.address), { address: seederA.address, points: 35, passed: 2, failed: 0 }); // n=2 → 15
      assert.deepEqual(pts.find((p) => p.address === seederB.address), { address: seederB.address, points: 0, passed: 0, failed: 1 });
      assert.equal((await getJson<CatalogEntry[]>(`${base}/catalog`)).find((c) => c.filesId === filesId)!.seeders, 2);

      for (let i = 0; i < 8; i++) await ix!.challengeOnce();
      pts = await getJson<PointsRow[]>(`${base}/points`);
      assert.equal(pts.find((p) => p.address === seederA.address)!.points, 100); // capped per hour
      assert.equal(pts.find((p) => p.address === seederA.address)!.passed, 10);

      const recent = await getJson<ChallengeResult[]>(`${base}/challenges?limit=3`);
      assert.equal(recent.length, 3);
      assert.ok(recent.every((c) => typeof c.at === "number" && typeof c.address === "string"));

      // An hour later the cap resets.
      nowS += 3601;
      for (const w of [seederA, seederB]) {
        await post(`${base}/seeds`, JSON.stringify(await claim(w, w === seederA ? "10.0.0.1:6881" : "10.0.0.2:6881", mainHashes)), "application/json");
      }
      await ix!.challengeOnce();
      pts = await getJson<PointsRow[]>(`${base}/points`);
      assert.equal(pts.find((p) => p.address === seederA.address)!.points, 115);
    });

    await t.test("seed claims expire; an expired endpoint can be claimed by someone else", async () => {
      nowS += SEED_CLAIM_TTL_SECONDS + 1;
      assert.equal((await getJson<CatalogEntry[]>(`${base}/catalog`)).find((c) => c.filesId === filesId)!.seeders, 0);
      assert.equal((await getJson<ModelDetail>(`${base}/models/${filesId}`)).seeders.length, 0);
      const before = challengeCalls.length;
      await ix!.challengeOnce();
      assert.equal(challengeCalls.length, before);
      const r = await post(`${base}/seeds`, JSON.stringify(await claim(hijacker, "10.0.0.1:6881", mainHashes)), "application/json");
      assert.equal(r.status, 200);
    });

    await t.test("misc HTTP behaviour", async () => {
      const r = await fetch(`${base}/nope`);
      assert.equal(r.status, 404);
      assert.equal(r.headers.get("access-control-allow-origin"), "*");
      assert.ok(((await r.json()) as { error: string }).error);
      const big = await post(`${base}/seeds`, "x".repeat(100 * 1024), "application/json");
      assert.equal(big.status, 413);
    });
  } finally {
    await ix?.stop();
    anvil.stop();
  }
});
