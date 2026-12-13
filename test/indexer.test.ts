import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet, type HDNodeWallet } from "ethers";
import type { CatalogEntry, ChallengeArgs, ChallengeResult, ModelDetail, PointsRow } from "../src/api.js";
import { startIndexer, type IndexerConfig } from "../src/indexer/index.js";
import { IndexerClient } from "../src/client.js";
import {
  buildOllamaManifest,
  computeManifestHash,
  signManifest,
  type ModelManifestBody,
  type SignedManifest,
  type Upstream,
  torrentRefOf,
  versionFor,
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
    files.push({ ...f, torrent: torrentRefOf(t) });
  }
  const body: ModelManifestBody = { ...built, files, version: versionFor({ files }) };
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
    return { ok, endpoint: args.endpoint, infohash: args.info!.infohash, pieceIndex: args.pieceIndex, ms: 1, ...(ok ? {} : { error: "bad piece" }) };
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
      ? [{ rfilename: "model.gguf", lfs: { sha256: goodWeightsSha } }]
      : [{ rfilename: "model.gguf", lfs: { sha256: "c".repeat(64) } }];
    return new Response(JSON.stringify({ siblings }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  // Endpoint ownership: who really runs a seeder at each address.
  const owners = new Map<string, string>([
    ["10.0.0.1:6881", seederA.address],
    ["10.0.0.2:6881", seederB.address],
  ]);
  const proveCalls: string[] = [];
  const proveTokens = new Map<string, string | undefined>();
  const TOKEN_A = "5e".repeat(24);
  const prove = async ({ endpoint, token }: { endpoint: string; token?: string }) => {
    proveCalls.push(endpoint);
    proveTokens.set(endpoint, token);
    const owner = owners.get(endpoint);
    return owner ? { ok: true as const, address: owner, ip: endpoint.split(":")[0]!, ms: 1 } : { ok: false as const, error: "connection refused", ms: 1 };
  };

  const logs: string[] = [];
  let ix: Awaited<ReturnType<typeof startIndexer>> | undefined;
  try {
    const registry = await deployRegistry(relayer);
    const main = await signedWithTorrents(publisher, 7);
    const upGood = await signedWithTorrents(publisher, 8, { hub: "huggingface", repo: "org/good", commit: goodCommit });
    goodWeightsSha = upGood.weightsSha;
    const upBad = await signedWithTorrents(publisher, 9, { hub: "huggingface", repo: "org/bad", commit: badCommit });

    // Published by a relayer (not the publisher), attested by a second wallet.
    const mainTx = await publishManifest(registry, relayer, main.signed);
    const attestTx = await attestManifest(registry, attester, main.signed.body.filesId, main.signed.manifestHash);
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

    const config: IndexerConfig = {
      rpcUrl: anvil.rpcUrl,
      registry,
      fromBlock: 0,
      dbPath: ":memory:",
      port: 0,
      host: "127.0.0.1",
      pollMs: 60_000,
      challenge,
      challengeIntervalMs: 3_600_000,
      prove,
      confirmations: 0,
      allowPrivateEndpoints: true,
      hfWitness: true,
      points: true, // the developer tally, off by default (see indexer-security.test.ts)
      fetchImpl: fetchStub,
      now: () => nowS,
      finality: "latest",
      log: (m) => logs.push(m),
    };
    ix = await startIndexer(config);
    await ix.syncOnce();
    const base = ix.url;
    const filesId = main.signed.body.filesId;

    await t.test("health reports sync state and a fingerprint that can be asked for at any synced block", async () => {
      const h = await getJson<{ ok: boolean; chainId: number; syncedBlock: number; fingerprint: string; fingerprintBlock: number; confirmations: number }>(`${base}/health`);
      assert.equal(h.ok, true);
      assert.equal(h.chainId, 31337);
      assert.ok(h.syncedBlock > 0);
      assert.equal(h.confirmations, 0);
      assert.equal(h.fingerprintBlock, h.syncedBlock);
      assert.match(h.fingerprint, /^0x[0-9a-f]{64}$/);
      const same = await getJson<{ block: number; fingerprint: string }>(`${base}/fingerprint?block=${h.syncedBlock}`);
      assert.equal(same.fingerprint, h.fingerprint);
      const before = await getJson<{ block: number; fingerprint: string }>(`${base}/fingerprint?block=1`);
      assert.notEqual(before.fingerprint, h.fingerprint);
      assert.equal((await fetch(`${base}/fingerprint?block=${h.syncedBlock + 100}`)).status, 409);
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
      assert.equal(e.publishersDisagree, false);
      assert.equal(e.revoked, false);
      assert.equal(e.manifests?.length, 1);
      assert.deepEqual(e.manifests![0]!.attesters, [await attester.getAddress()]);
      assert.equal(e.totalSize, main.signed.body.files.reduce((n, f) => n + f.size, 0));
      // On-chain proof: the publish transaction, exactly the receipt's hash, with the real block time.
      const receipt = (await anvil.provider.getTransactionReceipt(mainTx))!;
      const block = (await anvil.provider.getBlock(receipt.blockNumber))!;
      assert.equal(e.proof?.txHash, mainTx.toLowerCase());
      assert.equal(e.proof?.blockNumber, receipt.blockNumber);
      assert.equal(e.proof?.blockTime, block.timestamp);
      assert.equal(e.proof?.publisher, publisher.address);
      assert.equal(e.proof?.sender, await relayer.getAddress(), "a relayer sent the publisher's signed manifest");
      assert.equal(e.manifests![0]!.txHash, mainTx.toLowerCase());
      const detail = await getJson<ModelDetail>(`${base}/models/${filesId}`);
      assert.deepEqual(detail.onChain?.manifests.map((m) => m.txHash), [mainTx.toLowerCase()]);
      assert.deepEqual(
        detail.onChain?.vouches.map((v) => [v.attester, v.txHash]),
        [[await attester.getAddress(), attestTx.toLowerCase()]],
      );
      assert.equal(detail.manifests.length, 1);
      assert.equal(detail.manifests[0]!.signature, main.signed.signature);
      assert.ok(logs.some((l) => /invalid manifest/.test(l)));
      assert.equal((await fetch(`${base}/models/0x${"00".repeat(32)}`)).status, 404);
      assert.equal((await getJson<CatalogEntry[]>(`${base}/catalog?q=nomatch`)).length, 0);
    });

    await t.test("upstream witness: an Ollama model naming a weights repo is never verified (its other layers aren't in the repo); wrong weights are a mismatch", async () => {
      const cat = await getJson<CatalogEntry[]>(`${base}/catalog`);
      const good = cat.find((c) => c.filesId === upGood.signed.body.filesId)!;
      assert.equal(good.upstreamVerified, null);
      assert.match(good.manifests![0]!.upstreamReason ?? "", /only the weights/);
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

    await t.test("seed claims: only proven endpoints are listed; squatting someone else's endpoint never works", async () => {
      const unknown = "f".repeat(40);
      // The hijacker claims A's endpoint first: the claim is queued, the proof answers with A's wallet, so it never lists.
      const early = await post(`${base}/seeds`, JSON.stringify(await claim(hijacker, "10.0.0.1:6881", mainHashes)), "application/json");
      assert.equal(early.status, 200);
      assert.equal(early.json.proof, "pending");
      await ix!.proofsSettled();
      assert.equal((await getJson<ModelDetail>(`${base}/models/${filesId}`)).seeders.length, 0);

      // A's claim carries the secret it issued to this indexer.
      const withToken = { ...(await claim(seederA, "10.0.0.1:6881", [...mainHashes, unknown])), proofToken: TOKEN_A };
      const r = await post(`${base}/seeds`, JSON.stringify(withToken), "application/json");
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.deepEqual(new Set(r.json.accepted as string[]), new Set(mainHashes));
      assert.deepEqual(r.json.rejected, [unknown]);
      await ix!.proofsSettled();

      assert.equal(proveTokens.get("10.0.0.1:6881"), TOKEN_A, "the indexer presents the seeder's token when it asks for the proof");
      assert.ok(!JSON.stringify(r.json).includes(TOKEN_A), "and never echoes it");

      // Proven now: the hijacker can't take it over, and its stale claim is gone.
      const hijack = await post(`${base}/seeds`, JSON.stringify(await claim(hijacker, "10.0.0.1:6881", mainHashes)), "application/json");
      assert.equal(hijack.status, 409);

      // Nobody answers at this address: stored, never listed.
      const ghost = Wallet.createRandom();
      await post(`${base}/seeds`, JSON.stringify(await claim(ghost, "10.0.0.9:6881", mainHashes)), "application/json");
      await ix!.proofsSettled();

      const bad = await claim(seederB, "10.0.0.2:6881", mainHashes);
      bad.claim.endpoint = "10.0.0.3:6881"; // signature no longer matches
      assert.equal((await post(`${base}/seeds`, JSON.stringify(bad), "application/json")).status, 400);

      // Proven but not challenged yet: listed for downloads, not yet counted as sharing.
      const e = (await getJson<CatalogEntry[]>(`${base}/catalog`)).find((c) => c.filesId === filesId)!;
      assert.equal(e.seeders, 0);
      assert.equal(e.claimedSeeders, 1);
      const d = await getJson<ModelDetail>(`${base}/models/${filesId}`);
      assert.deepEqual(d.seeders.map((x) => x.endpoint), ["10.0.0.1:6881"]);
      assert.equal(d.seeders[0]!.passed, false);
      assert.equal(d.seeders[0]!.address, undefined, "endpoints are listed without the seeder's wallet");
      assert.deepEqual(new Set(d.torrents), new Set(mainHashes));
    });

    await t.test("challenges: seeders count once they pass; the optional tally has a scarcity bonus and an hourly cap per wallet and per network", async () => {
      await ix!.challengeOnce();
      assert.equal(challengeCalls.length, 1);
      assert.equal(challengeCalls[0]!.endpoint, "10.0.0.1:6881");
      assert.ok(mainHashes.includes(challengeCalls[0]!.info!.infohash));
      let pts = await getJson<PointsRow[]>(`${base}/points`);
      assert.deepEqual(pts, [{ address: seederA.address, points: 20, passed: 1, failed: 0 }]); // n=1 → 20
      assert.equal((await getJson<CatalogEntry[]>(`${base}/catalog`)).find((c) => c.filesId === filesId)!.seeders, 1);

      // Second seeder covering the same blobs, failing its challenges.
      const r = await post(`${base}/seeds`, JSON.stringify(await claim(seederB, "10.0.0.2:6881", mainHashes)), "application/json");
      assert.equal(r.status, 200);
      await ix!.proofsSettled();
      failEndpoints = new Set(["10.0.0.2:6881"]);
      await ix!.challengeOnce();
      pts = await getJson<PointsRow[]>(`${base}/points`);
      assert.deepEqual(pts.find((p) => p.address === seederA.address), { address: seederA.address, points: 35, passed: 2, failed: 0 }); // n=2 → 15
      assert.deepEqual(pts.find((p) => p.address === seederB.address), { address: seederB.address, points: 0, passed: 0, failed: 1 });
      // B failed its latest challenge, so it isn't counted.
      const e = (await getJson<CatalogEntry[]>(`${base}/catalog`)).find((c) => c.filesId === filesId)!;
      assert.equal(e.seeders, 1);
      assert.equal(e.claimedSeeders, 1);

      // Now B serves pieces too, from the same /24 as A: together they share one hourly cap.
      failEndpoints = new Set();
      for (let i = 0; i < 8; i++) await ix!.challengeOnce();
      pts = await getJson<PointsRow[]>(`${base}/points`);
      const a = pts.find((p) => p.address === seederA.address)!;
      const b = pts.find((p) => p.address === seederB.address)!;
      assert.equal(a.points + b.points, 100, "one cap for the whole /24 within the hour");
      assert.equal(a.passed, 10);
      assert.ok(b.passed >= 8);
      assert.equal((await getJson<CatalogEntry[]>(`${base}/catalog`)).find((c) => c.filesId === filesId)!.seeders, 2);

      const recent = await getJson<Array<Record<string, unknown>>>(`${base}/challenges?limit=3`);
      assert.equal(recent.length, 3);
      assert.ok(recent.every((c) => typeof c.at === "number" && typeof c.address === "string"));
      for (const c of recent) assert.deepEqual(Object.keys(c).sort(), ["address", "at", "ms", "ok"], "no endpoint, infohash or error text");

      // Privacy: no public response pairs a seeder's wallet with its endpoint.
      const seedersNow = [
        [seederA.address, "10.0.0.1:6881"],
        [seederB.address, "10.0.0.2:6881"],
      ] as const;
      const someSha = main.signed.body.files[0]!.sha256;
      const ADDRESS_RE = /0x[0-9a-fA-F]{40}/;
      const IP_PORT_RE = /\b\d{1,3}(\.\d{1,3}){3}:\d{2,5}\b|\[[0-9a-f:]+\]:\d{2,5}/i;
      const objectsOf = (v: unknown, out: Array<Record<string, unknown>> = []) => {
        if (Array.isArray(v)) for (const x of v) objectsOf(x, out);
        else if (v && typeof v === "object") {
          out.push(v as Record<string, unknown>);
          for (const x of Object.values(v)) objectsOf(x, out);
        }
        return out;
      };
      const routes = ["/health", "/catalog", `/models/${filesId}`, "/points", "/challenges?limit=500", `/files/${someSha}`, `/fingerprint?block=1`];
      let sawEndpoint = false;
      for (const path of routes) {
        const text = await (await fetch(`${base}${path}`)).text();
        assert.ok(!text.includes(TOKEN_A), `${path} leaks a proof token`);
        for (const [address, endpoint] of seedersNow) {
          assert.ok(!(text.toLowerCase().includes(address.toLowerCase()) && text.includes(endpoint)), `${path} pairs ${address} with ${endpoint}`);
        }
        if (text.includes("10.0.0.1:6881")) sawEndpoint = true;
        for (const o of objectsOf(JSON.parse(text))) {
          const vals = Object.values(o).filter((x): x is string => typeof x === "string");
          assert.ok(!(vals.some((x) => ADDRESS_RE.test(x)) && vals.some((x) => IP_PORT_RE.test(x))), `${path}: an object holds both an address and an ip:port: ${JSON.stringify(o)}`);
        }
      }
      assert.ok(sawEndpoint, "downloaders still get the endpoints to dial");

      // An hour later the cap resets (claims re-posted, proofs still fresh).
      nowS += 3601;
      for (const w of [seederA, seederB]) {
        await post(`${base}/seeds`, JSON.stringify(await claim(w, w === seederA ? "10.0.0.1:6881" : "10.0.0.2:6881", mainHashes)), "application/json");
      }
      await ix!.proofsSettled();
      const before = (await getJson<PointsRow[]>(`${base}/points`)).reduce((n, p) => n + p.points, 0);
      await ix!.challengeOnce();
      const after = (await getJson<PointsRow[]>(`${base}/points`)).reduce((n, p) => n + p.points, 0);
      assert.equal(after - before, 30); // two seeders, n=2 → 15 each

      // Without the developer option (the default) nothing is tallied and /points is an unknown path.
      // (With it, this round would have added another 30.)
      const callsBefore = challengeCalls.length;
      config.points = false;
      await ix!.challengeOnce();
      assert.equal(challengeCalls.length, callsBefore + 2, "challenges still run");
      assert.equal((await fetch(`${base}/points`)).status, 404);
      assert.deepEqual(await new IndexerClient([base]).points(), [], "the client reads the 404 as no tally");
      config.points = true;
      assert.equal((await getJson<PointsRow[]>(`${base}/points`)).reduce((n, p) => n + p.points, 0), after, "the round run without the option added nothing");
      assert.equal((await getJson<CatalogEntry[]>(`${base}/catalog`)).find((c) => c.filesId === filesId)!.seeders, 2, "seeders are still counted from challenges");
    });

    await t.test("seed claims expire; an expired endpoint is only listed again for the wallet that proves it", async () => {
      nowS += SEED_CLAIM_TTL_SECONDS + 1;
      assert.equal((await getJson<CatalogEntry[]>(`${base}/catalog`)).find((c) => c.filesId === filesId)!.seeders, 0);
      assert.equal((await getJson<ModelDetail>(`${base}/models/${filesId}`)).seeders.length, 0);
      const before = challengeCalls.length;
      await ix!.challengeOnce();
      assert.equal(challengeCalls.length, before);
      const r = await post(`${base}/seeds`, JSON.stringify(await claim(hijacker, "10.0.0.1:6881", mainHashes)), "application/json");
      assert.equal(r.status, 200);
      await ix!.proofsSettled();
      assert.equal((await getJson<ModelDetail>(`${base}/models/${filesId}`)).seeders.length, 0);
    });

    await t.test("caps: endpoints per wallet", async () => {
      const greedy = Wallet.createRandom();
      for (let i = 0; i < 4; i++) {
        const r = await post(`${base}/seeds`, JSON.stringify(await claim(greedy, `10.1.0.${i}:6881`, mainHashes)), "application/json");
        assert.equal(r.status, 200);
      }
      const fifth = await post(`${base}/seeds`, JSON.stringify(await claim(greedy, "10.1.0.9:6881", mainHashes)), "application/json");
      assert.equal(fifth.status, 429);
      await ix!.proofsSettled();
    });

    await t.test("files by hash: every manifest containing a file", async () => {
      const weights = main.signed.body.files.find((f) => f.mediaType === "application/vnd.ollama.image.model")!;
      const hits = await getJson<Array<{ filesId: string; manifestHash: string; path: string; revoked: boolean }>>(`${base}/files/${weights.sha256}`);
      assert.deepEqual(hits.map((h) => [h.filesId, h.manifestHash, h.path, h.revoked]), [[filesId, main.signed.manifestHash, weights.path, false]]);
      assert.deepEqual(await getJson(`${base}/files/${"0".repeat(64)}`), []);
      assert.equal((await fetch(`${base}/files/nothex`)).status, 400);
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
