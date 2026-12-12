import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { encryptKeystoreJsonSync, makeError, Wallet } from "ethers";
import type { CatalogEntry, ModelDetail, SeederView } from "../src/api.js";
import { offlineIndexer, type IndexerApi } from "../src/client.js";
import { cmdGetFromSource } from "../src/commands/get.js";
import { prepareFilesModel, prepareModel, type PreparedModel } from "../src/commands/publish.js";
import { isLive, peerStallMs, pullModel, routeQuery } from "../src/commands/pull.js";
import type { FetchImpl } from "../src/download.js";
import { TransmissionEngine } from "../src/engine/transmission.js";
import { WebTorrentEngine } from "../src/engine/webtorrent.js";
import { friendlyError, requireAddress, requireHex32 } from "../src/errors.js";
import { scanGgufFolder } from "../src/folders.js";
import { HF_NOT_FOUND, hfModelsFromFiles, listHfTree } from "../src/hf.js";
import { installIntoHfCache } from "../src/hfcache.js";
import { licenseIsRedistributable, verifyManifestFiles, type GgufFileInput } from "../src/manifest.js";
import { blobPath, manifestPath, MEDIA_MODEL, MEDIA_PROJECTOR, parseModelName } from "../src/ollama.js";
import { scanRepoFolder } from "../src/repos.js";
import { downloadOption, findOption, lookupHuggingFace, type SourceListing } from "../src/sources/index.js";
import { formatSize } from "../src/units.js";
import { FakeChain, filesManifest, makeIndexer } from "./fake-chain.js";
import { ggufBytes } from "./gguf-fixture.js";
import { sha256, tinyRepoFiles } from "./repo-fixture.js";
import { sweepLeakedTempDirs } from "./setup.js";

/** Regression tests for the functional audit of the CLI, the engine and the indexer. No network: every request goes to a fake. */

const run = promisify(execFile);
const publisher = new Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const REPO = "org/Tiny-GGUF";
const tmp = (name: string) => mkdtemp(join(tmpdir(), `halo-audit-${name}-`));
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

/** A fake Hugging Face: a repo's tree at one commit and its files. Counts whole-file downloads. */
function fakeHf(repo: string, files: Record<string, Buffer>) {
  const downloads: string[] = [];
  const tree = Object.entries(files).map(([path, b]) => ({ type: "file", path, oid: "b".repeat(40), size: 134, lfs: { oid: sha256(b), size: b.length } }));
  const fetchImpl: FetchImpl = async (input, init) => {
    const url = String(input);
    if (url === `https://huggingface.co/api/models/${repo}/revision/main` || url === `https://huggingface.co/api/models/${repo}/revision/${COMMIT}`) return json({ id: repo, sha: COMMIT });
    if (url === `https://huggingface.co/api/models/${repo}/tree/${COMMIT}?recursive=true`) return json(tree);
    const prefix = `https://huggingface.co/${repo}/resolve/${COMMIT}/`;
    if (url.startsWith(prefix)) {
      const b = files[decodeURIComponent(url.slice(prefix.length))];
      if (!b) return new Response("not found", { status: 404 });
      const range = /^bytes=(\d+)-(\d+)?$/.exec(new Headers(init?.headers).get("range") ?? "");
      if (range) {
        const part = b.subarray(Number(range[1]), range[2] ? Number(range[2]) + 1 : undefined);
        return new Response(new Uint8Array(part), { status: 206, headers: { "content-range": `bytes ${range[1]}-${Number(range[1]) + part.length - 1}/${b.length}` } });
      }
      downloads.push(url.slice(prefix.length));
      return new Response(new Uint8Array(b), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, downloads };
}

/** A signed "files" listing for GGUF files written to a temp folder, optionally naming a Hugging Face source. */
async function filesListing(files: Record<string, { bytes: Buffer; mediaType?: typeof MEDIA_MODEL | typeof MEDIA_PROJECTOR }>, upstream: boolean): Promise<PreparedModel> {
  const dir = await tmp("src");
  const inputs: GgufFileInput[] = [];
  for (const [fileName, f] of Object.entries(files)) {
    await writeFile(join(dir, fileName), f.bytes);
    inputs.push({ fileName, path: join(dir, fileName), size: f.bytes.length, mediaType: f.mediaType ?? MEDIA_MODEL });
  }
  return prepareFilesModel(inputs, publisher, {
    name: "tiny-q4_k_m:latest",
    license: "Apache-2.0",
    linkDir: await tmp("links"),
    now: 1_800_000_000,
    ...(upstream ? { upstream: { hub: "huggingface" as const, repo: REPO, commit: COMMIT } } : {}),
  });
}

/** An indexer that lists one model with the given seeders and serves its .torrent files. */
function listingIndexer(p: PreparedModel, seeders: SeederView[]): IndexerApi {
  const b = p.signed.body;
  const entry: CatalogEntry = { filesId: b.filesId, name: b.name, kind: b.kind, license: b.license, licenseRedistributable: true, totalSize: 0, manifestHash: p.signed.manifestHash, publishers: [b.publisher], attesters: [b.publisher], upstreamVerified: null, seeders: 0 };
  const detail: ModelDetail = { entry, manifests: [p.signed], seeders, torrents: [...p.torrents.values()].map((t) => t.infohash) };
  return {
    ...offlineIndexer(),
    urls: ["fake"],
    catalog: async () => [entry],
    model: async () => detail,
    torrent: async (ih) => Buffer.from([...p.torrents.values()].find((t) => t.infohash === ih)!.torrent),
  };
}

async function withEngine<T>(opts: ConstructorParameters<typeof WebTorrentEngine>[0], fn: (e: WebTorrentEngine) => Promise<T>): Promise<T> {
  const e = new WebTorrentEngine(opts);
  await e.ready();
  try {
    return await fn(e);
  } finally {
    await e.stop();
  }
}

// ── M1: a stall ends every wait ──────────────────────────────────────────────

test("engine: removing a torrent rejects the wait for its metadata instead of leaving it pending until the timeout", async () => {
  await withEngine({}, async (e) => {
    const infohash = "ab".repeat(20);
    const started = Date.now();
    const waiting = e.downloadByInfohash(infohash, { name: `sha256-${"0".repeat(64)}`, length: 10 }, await tmp("meta"), { timeoutMs: 60_000 });
    setTimeout(() => void e.remove(infohash), 100);
    await assert.rejects(waiting, /removed before its metadata arrived|closed before/);
    assert.ok(Date.now() - started < 5000, "rejected at once, not after the 60 s timeout");
  });
});

test("pull --manifest --no-dht with no seeders: the stall ends the metadata wait and the file comes from the source", async () => {
  const weights = ggufBytes({ arch: "qwen2", fileType: 15, dataBytes: 64 * 1024 });
  const p = await filesListing({ "Tiny-Q4_K_M.gguf": { bytes: weights } }, true);
  const hf = fakeHf(REPO, { "sub/folder/Tiny-Q4_K_M.gguf": weights });
  const out = await tmp("out");
  const log: string[] = [];
  await withEngine({ dht: false }, async (engine) => {
    const started = Date.now();
    const r = await pullModel({ root: await tmp("ollama"), query: p.signed.body.filesId, manifest: p.signed, indexer: offlineIndexer(), engine, target: { kind: "folder", dir: out }, stallMs: 300, timeoutMs: 120_000, fetchImpl: hf.fetchImpl, log: (m) => log.push(m) });
    assert.ok(Date.now() - started < 20_000, "did not wait for --timeout");
    assert.deepEqual(r.fromUpstream, [sha256(weights)]);
    assert.deepEqual(r.downloaded, []);
    assert.deepEqual(hf.downloads, ["sub/folder/Tiny-Q4_K_M.gguf"], "found in its subfolder by SHA-256");
  });
  assert.equal(sha256(await (await import("node:fs/promises")).readFile(join(out, "Tiny-Q4_K_M.gguf"))), sha256(weights));
  assert.ok(!log.join("\n").includes("on the DHT"), "--no-dht doesn't claim to ask the DHT");
  assert.match(log.join("\n"), /no data from peers for 0 s\); fetching Tiny-Q4_K_M\.gguf from Hugging Face/);
});

// ── M6: one stall per model; unproven seeders are no seeders ──────────────────

test("pull: the stall time treats a seeder that hasn't passed a check as nobody", () => {
  assert.equal(isLive({ endpoint: "h:1", infohashes: [], passed: true }), true);
  assert.equal(isLive({ endpoint: "h:1", infohashes: [], passed: false }), false);
  assert.equal(isLive({ endpoint: "h:1", infohashes: [], passedAt: null }), false, "an older indexer: never passed");
  assert.equal(isLive({ endpoint: "h:1", infohashes: [] }), true, "an indexer that doesn't say");
  assert.equal(peerStallMs({ live: true, mayUpstream: true, byInfohash: false, dhtOn: true }), 120_000);
  assert.equal(peerStallMs({ live: false, mayUpstream: true, byInfohash: false, dhtOn: true }), 15_000, "short when nobody is known to be there");
  assert.equal(peerStallMs({ live: false, mayUpstream: false, byInfohash: false, dhtOn: false }), 15_000, "and short without an upstream too");
  assert.equal(peerStallMs({ live: false, mayUpstream: false, byInfohash: true, dhtOn: true }), 60_000, "a minute when the DHT is the only way left");
  assert.equal(peerStallMs({ live: true, mayUpstream: false, byInfohash: false, dhtOn: true }), null, "live seeders and nothing else to try: the timeout decides");
  assert.equal(peerStallMs({ live: false, mayUpstream: true, byInfohash: false, dhtOn: true, stallMs: 2000 }), 2000);
});

test("pull: after peers stall on one file, the rest of the model goes straight to the source", async () => {
  const weights = ggufBytes({ arch: "qwen2", fileType: 15, dataBytes: 32 * 1024 });
  const projector = ggufBytes({ arch: "clip", kind: "mmproj", dataBytes: 8 * 1024 });
  const p = await filesListing({ "Tiny-Q4_K_M.gguf": { bytes: weights }, "mmproj-Tiny-f16.gguf": { bytes: projector, mediaType: MEDIA_PROJECTOR } }, true);
  const hf = fakeHf(REPO, { "Tiny-Q4_K_M.gguf": weights, "mmproj-Tiny-f16.gguf": projector });
  // A stale claim: an endpoint nobody listens on, whose last check failed.
  const stale: SeederView = { endpoint: "127.0.0.1:9", infohashes: [...p.torrents.values()].map((t) => t.infohash), passed: false };
  const log: string[] = [];
  await withEngine({ dht: false }, async (engine) => {
    const r = await pullModel({ root: await tmp("ollama"), query: p.signed.body.filesId, indexer: listingIndexer(p, [stale]), engine, target: { kind: "folder", dir: await tmp("out") }, stallMs: 300, timeoutMs: 120_000, fetchImpl: hf.fetchImpl, log: (m) => log.push(m) });
    assert.equal(r.fromUpstream.length, 2);
  });
  const text = log.join("\n");
  assert.equal(text.match(/no data from peers/g)?.length, 1, "peers were waited on once, not once per file");
  assert.match(text, /peers sent nothing for an earlier file; fetching mmproj-Tiny-f16\.gguf from Hugging Face/);
  assert.match(text, /its seeders haven't passed a check lately/);
});

// ── Fail fast, with words ────────────────────────────────────────────────────

test("pull: no seeders and no source fails after the short stall with a message that says so", async () => {
  const weights = ggufBytes({ dataBytes: 16 * 1024 });
  const p = await filesListing({ "Tiny-Q4_K_M.gguf": { bytes: weights } }, false);
  await withEngine({ dht: false }, async (engine) => {
    const started = Date.now();
    await assert.rejects(
      pullModel({ root: await tmp("ollama"), query: p.signed.body.filesId, indexer: listingIndexer(p, []), engine, target: { kind: "folder", dir: await tmp("out") }, stallMs: 300, timeoutMs: 120_000 }),
      /Tiny-Q4_K_M\.gguf: nobody is sharing it right now, and this listing names no source to download it from instead\. Nothing was installed/,
    );
    assert.ok(Date.now() - started < 20_000);
  });
});

test("pull: an Ollama listing that names a Hugging Face repo says it can only come from peers, before downloading the weights", async () => {
  const root = await tmp("op");
  const weights = ggufBytes({ dataBytes: 64 * 1024 });
  const blob = async (buf: Buffer) => {
    const digest = `sha256:${createHash("sha256").update(buf).digest("hex")}`;
    await mkdir(join(root, "blobs"), { recursive: true });
    await writeFile(blobPath(root, digest), buf);
    return { digest, size: buf.length };
  };
  const raw = JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: { mediaType: "application/vnd.docker.container.image.v1+json", ...(await blob(Buffer.from(JSON.stringify({ model_format: "gguf", model_family: "llama" })))) },
    layers: [{ mediaType: MEDIA_MODEL, ...(await blob(weights)) }],
  });
  const ref = parseModelName("hf.co/org/Tiny-GGUF:Q4_K_M");
  await mkdir(join(manifestPath(root, ref), ".."), { recursive: true });
  await writeFile(manifestPath(root, ref), raw);
  const signed = (await prepareModel(root, "hf.co/org/Tiny-GGUF:Q4_K_M", publisher, { license: "Apache-2.0", upstream: { hub: "huggingface", repo: REPO, commit: COMMIT }, now: 1_800_000_000 })).signed;
  const hf = fakeHf(REPO, { "Tiny-Q4_K_M.gguf": weights });
  await withEngine({ dht: false }, async (engine) => {
    await assert.rejects(
      pullModel({ root: await tmp("ollama"), query: signed.body.filesId, manifest: signed, indexer: offlineIndexer(), engine, stallMs: 300, timeoutMs: 120_000, fetchImpl: hf.fetchImpl }),
      /isn't a file of Hugging Face: Ollama made it when the model was installed there, so this listing can only come from people sharing it, and nobody is sharing it right now/,
    );
  });
  assert.deepEqual(hf.downloads, [], "the weights weren't downloaded for a model that can't be completed");
});

// ── M4: catalog names win ────────────────────────────────────────────────────

test("pull routing: a name an indexer lists is a catalog name even when it reads as a source; --from and explicit forms go to the source", async () => {
  const asked: string[] = [];
  const listed = (yes: boolean) => async (name: string) => {
    asked.push(name);
    return yes;
  };
  assert.equal(await routeQuery("hf.co/org/repo:Q4_K_M", undefined, listed(true)), undefined, "listed → the catalog");
  assert.equal(await routeQuery("hf.co/org/repo:Q4_K_M", undefined, listed(false)), "hf.co/org/repo:Q4_K_M", "not listed → Hugging Face, as before");
  assert.equal(await routeQuery("hf.co/org/repo:Q4_K_M", undefined, async () => Promise.reject(new Error("indexer down"))), "hf.co/org/repo:Q4_K_M");
  asked.length = 0;
  assert.equal(await routeQuery("hf.co/org/repo:Q4_K_M", "hf:org/repo", listed(true)), "hf:org/repo", "--from is always the source");
  assert.equal(await routeQuery("hf:org/repo", undefined, listed(true)), "hf:org/repo");
  assert.equal(await routeQuery("ollama:llama3.2:3b", undefined, listed(true)), "ollama:llama3.2:3b");
  assert.equal(await routeQuery("https://huggingface.co/org/repo", undefined, listed(true)), "https://huggingface.co/org/repo");
  assert.equal(await routeQuery("llama3.2:3b", undefined, listed(true)), undefined, "a plain name is the catalog");
  assert.deepEqual(asked, [], "none of those needed to ask an indexer");
});

// ── M5: --sha256 is always enforced ──────────────────────────────────────────

test("get <Hugging Face link> --sha256 <wrong> refuses, and saves nothing", async () => {
  const weights = ggufBytes({ arch: "qwen2", fileType: 15 });
  const hf = fakeHf(REPO, { "Tiny-Q4_K_M.gguf": weights });
  const dir = await tmp("get");
  const flags = { target: { kind: "folder" as const, dir }, fetchImpl: hf.fetchImpl, out: () => undefined };
  const link = `https://huggingface.co/${REPO}/resolve/main/Tiny-Q4_K_M.gguf`;
  await assert.rejects(cmdGetFromSource(link, { ...flags, sha256: "f".repeat(64) }), /Refusing to download: Hugging Face gives SHA-256 .* not the f{64} you entered\. Nothing was downloaded/);
  assert.deepEqual(hf.downloads, []);
  assert.deepEqual((await readdir(dir)).filter((n) => n.endsWith(".gguf")), []);
  await assert.rejects(cmdGetFromSource(link, { ...flags, sha256: "nothex" }), /64 hexadecimal characters/);
  // The right one goes through.
  assert.equal(await cmdGetFromSource(link, { ...flags, sha256: sha256(weights).toUpperCase() }), 0);
  assert.deepEqual(await readdir(dir), ["Tiny-Q4_K_M.gguf"]);
});

test("an explicit SHA-256 is checked after the download when the source gives none, and the file is deleted on a mismatch", async () => {
  const weights = ggufBytes();
  const fetchImpl: FetchImpl = async () => new Response(new Uint8Array(weights), { status: 200 });
  const listing: SourceListing = { source: "modelscope", repo: "org/x", revision: "master", pinned: COMMIT, refused: [], incomplete: [], options: [] };
  const option = { kind: "file" as const, id: "file", label: "x.gguf", format: "gguf" as const, installName: "x:latest", size: weights.length, targets: ["folder" as const], files: [{ path: "x.gguf", size: weights.length, sha256: null, url: "https://modelscope.cn/x.gguf", role: "weights" as const, mediaType: MEDIA_MODEL }] };
  const dir = await tmp("sha");
  await assert.rejects(downloadOption(listing, option, { kind: "folder", dir }, { fetchImpl, checkGguf: false, sha256: "e".repeat(64) }), /Refusing to install: x\.gguf has SHA-256 [0-9a-f]{64}, not the e{64} you entered \(deleted the download\)/);
  const left = await readdir(dir, { recursive: true });
  assert.deepEqual(left.filter((n) => /gguf/.test(String(n))), [], "nothing of it is left");
});

// ── get --list, --get <basename>, install names ──────────────────────────────

test("get --list reads each GGUF header like the app does and marks files that can't make a model", async () => {
  const hf = fakeHf(REPO, { "Tiny-Q4_K_M.gguf": ggufBytes({ fileType: 15 }), "adapters/Tiny-lora-f16.gguf": ggufBytes({ kind: "adapter" }) });
  const lines: string[] = [];
  assert.equal(await cmdGetFromSource(`hf:${REPO}`, { list: true, fetchImpl: hf.fetchImpl, out: (l) => lines.push(l) }), 0);
  const text = lines.join("\n");
  assert.match(text, /unavailable: adapters\/Tiny-lora-f16\.gguf .*adapter/i);
  assert.match(text, /Tiny-Q4_K_M\.gguf/);
  assert.deepEqual(hf.downloads, [], "only the headers were read");
});

test("get --get <file name> finds the file in a subfolder, like hf --get", async () => {
  const hf = fakeHf(REPO, { "q4/Tiny-Q4_K_M.gguf": ggufBytes({ fileType: 15 }), "q8/Tiny-Q8_0.gguf": ggufBytes({ fileType: 7 }) });
  const listing = await lookupHuggingFace(REPO, { fetchImpl: hf.fetchImpl });
  assert.equal(findOption(listing, "Tiny-Q8_0.gguf")?.id, "q8/Tiny-Q8_0.gguf");
  assert.equal(findOption(listing, "tiny-q4_k_m.gguf")?.id, "q4/Tiny-Q4_K_M.gguf");
  assert.equal(findOption(listing, "q8/Tiny-Q8_0.gguf")?.id, "q8/Tiny-Q8_0.gguf", "the full path still works");
  assert.equal(findOption(listing, "Q4_K_M")?.id, "q4/Tiny-Q4_K_M.gguf", "and so does the quantization");
  assert.equal(findOption(listing, "nothing-like-this.gguf"), undefined);
});

test("hf: the same file name in several subfolders installs under different Ollama names", () => {
  const file = (path: string, n: number) => ({ path, fileName: "ggml-model-f16.gguf", size: 100 + n, sha256: String(n).repeat(64) });
  const { models } = hfModelsFromFiles("ggml-org/models", [file("bert-bge-small/ggml-model-f16.gguf", 1), file("jina-reranker-v1-tiny-en/ggml-model-f16.gguf", 2), file("tinyllamas/ggml-model-f16.gguf", 3)]);
  const names = models.map((m) => m.suggestedName);
  assert.equal(new Set(names).size, 3, names.join(", "));
  assert.ok(names.includes("hf.co/ggml-org/models:bert-bge-small-ggml-model-f16"), names.join(", "));
  for (const n of names) assert.doesNotThrow(() => parseModelName(n));
});

// ── M3: a snapshot path inside the Hugging Face cache ────────────────────────

test("a Hugging Face cache snapshot path is recognised as that repo at that commit, for folders and for GGUF files", async () => {
  const hub = await tmp("hub");
  const files: Record<string, Buffer> = { ...tinyRepoFiles(5), "Tiny-Q4_K_M.gguf": ggufBytes({ fileType: 15 }) };
  const lfs = (p: string) => /\.(safetensors|gguf)$/.test(p);
  const srcDir = await tmp("hubsrc");
  const snapshot = await installIntoHfCache(
    hub,
    "org/Tiny-Instruct",
    COMMIT,
    await Promise.all(
      Object.entries(files).map(async ([path, b], i) => {
        const src = join(srcDir, `f${i}`);
        await writeFile(src, b);
        return { path, size: b.length, sha256: sha256(b), lfs: lfs(path), src };
      }),
    ),
    { ref: "main" },
  );
  assert.ok(snapshot.endsWith(join("models--org--Tiny-Instruct", "snapshots", COMMIT)));
  const scan = await scanRepoFolder(snapshot);
  assert.equal(scan.models.length, 1);
  const m = scan.models[0]!;
  assert.equal(m.name, "org/Tiny-Instruct", "named by the repo, not by the commit hash");
  assert.equal(m.dir, snapshot);
  assert.equal(m.source, "huggingface");
  assert.deepEqual(m.upstream, { source: "huggingface", repo: "org/Tiny-Instruct", revision: COMMIT, ref: "main" });
  assert.equal(m.files.find((f) => f.path === "model.safetensors")!.sha256, sha256(files["model.safetensors"]!));
  // The same answer as scanning the whole cache.
  const whole = await scanRepoFolder(hub);
  assert.deepEqual([whole.models[0]!.name, whole.models[0]!.upstream], [m.name, m.upstream]);
  const gguf = await scanGgufFolder(snapshot);
  assert.deepEqual(gguf.models[0]!.upstream, { repo: "org/Tiny-Instruct", commit: COMMIT });
  assert.equal(gguf.models[0]!.suggestedName, "hf.co/org/Tiny-Instruct:Q4_K_M");
});

// ── M7: the sync cursor moves per range; 429 backs off ───────────────────────

test("indexer sync keeps each range it has read, and asks again after a 429 without starting over", async () => {
  const chain = new FakeChain();
  chain.head = 5000;
  const w = Wallet.createRandom();
  chain.publish(await filesManifest(w, { name: "early:latest" }), 500);
  chain.publish(await filesManifest(w, { name: "late:latest" }), 4500);
  const ix = makeIndexer(chain, { rateLimitBackoffMs: 5 });
  const provider = (ix as unknown as { provider: { getLogs: (f: { fromBlock: number; toBlock: number }) => Promise<unknown[]> } }).provider;
  const real = provider.getLogs;
  const calls: number[] = [];
  let fail: ((from: number) => Error | null) | null = (from) => (from === 2000 ? new Error("server response 500 Internal Server Error") : null);
  provider.getLogs = async (f) => {
    calls.push(f.fromBlock);
    const err = fail?.(f.fromBlock);
    if (err) throw err;
    return real(f);
  };
  try {
    await assert.rejects(ix.sync(), /500/);
    assert.equal(ix.syncedBlock(), 1999, "the range before the failure is kept");
    assert.deepEqual(calls, [0, 2000]);

    // Rate limited twice on the same range, then fine: the earlier range isn't read again.
    calls.length = 0;
    let limited = 2;
    fail = (from) => (from === 2000 && limited-- > 0 ? Object.assign(new Error("server response 429 Too Many Requests"), { info: { error: { message: "rate limit exceeded" } } }) : null);
    await ix.sync();
    assert.deepEqual(calls, [2000, 2000, 2000, 4000]);
    assert.equal(ix.syncedBlock(), 5000);
    assert.equal(ix.logs.filter((l) => /rate limiting .*trying again/.test(l)).length, 2);
  } finally {
    ix.close();
  }
});

// ── Friendly errors ──────────────────────────────────────────────────────────

test("CLI errors say what happened without ethers internals or a transaction dump", () => {
  const tx = { to: "0x00000000000000000000000000000000000000AA", data: "0xdeadbeef".repeat(50), from: publisher.address };
  const unfunded = makeError("insufficient funds for intrinsic transaction cost", "INSUFFICIENT_FUNDS", { transaction: tx });
  const msg = friendlyError(unfunded, { action: "publish" });
  assert.match(msg, /doesn't have enough ETH on this chain to pay the network fee/);
  assert.ok(!/deadbeef|transaction=|INSUFFICIENT_FUNDS|version=/.test(msg), msg);
  assert.match(friendlyError(makeError("incorrect password", "INVALID_ARGUMENT", { argument: "password", value: "[ REDACTED ]" })), /^Wrong passphrase for the keystore/);
  const refused = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9091"), { code: "ECONNREFUSED" }) });
  assert.match(friendlyError(refused, { transmissionUrl: "http://127.0.0.1:9091/transmission/rpc" }), /^Couldn't reach Transmission at http:\/\/127\.0\.0\.1:9091\/transmission\/rpc\. Start it/);
  assert.match(friendlyError(refused, { rpc: "https://rpc.example/key-should-not-show" }), /^Couldn't reach the chain at rpc\.example\./);
  const reverted = makeError("execution reverted", "CALL_EXCEPTION", { action: "estimateGas", data: "0x", reason: null, transaction: tx, invocation: null, revert: null });
  assert.ok(!/deadbeef|transaction=/.test(friendlyError(reverted, { action: "vouch" })));
  const other = makeError("could not coalesce error", "UNKNOWN_ERROR", { error: { code: -32000, message: "boom" } } as never);
  assert.ok(!/\(error=|code=UNKNOWN_ERROR|version=/.test(friendlyError(other)), friendlyError(other));
  assert.equal(friendlyError(new Error("no model named x:latest in the catalog")), "no model named x:latest in the catalog", "a message written for people passes through");

  assert.throws(() => requireHex32("0x1234", "manifestHash"), /manifestHash must be 0x followed by 64 hexadecimal characters \(got 0x1234\)/);
  assert.throws(() => requireHex32(undefined, "filesId"), /filesId must be 0x followed by 64/);
  assert.equal(requireHex32(`0x${"AB".repeat(32)}`, "filesId"), `0x${"ab".repeat(32)}`);
  assert.throws(() => requireAddress("registry.eth", "--registry"), /--registry must be an address/);
});

test("CLI: bad attest arguments, an unknown model, a wrong keystore passphrase and a missing Transmission each get one plain line", async () => {
  const cli = async (args: string[], env: Record<string, string> = {}) => {
    const base = { ...process.env, OLLAMA_MODELS: await tmp("cli-ollama"), HALO_SHARE_PRIVATE_KEY: publisher.privateKey, ...env };
    try {
      const r = await run(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], { cwd: new URL("..", import.meta.url).pathname, env: base, timeout: 60_000 });
      return { code: 0, out: r.stdout + r.stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return { code: e.code ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
    }
  };
  const plain = (out: string) => assert.ok(!/\bat [\w.<>]+ \(|code=[A-Z_]+|version=\d|shortMessage|node:internal/.test(out), out);

  const attest = await cli(["attest", "0x1234", "nonsense", "--rpc", "http://127.0.0.1:1", "--registry", `0x${"aa".repeat(20)}`]);
  assert.equal(attest.code, 1);
  assert.match(attest.out, /^error: filesId must be 0x followed by 64 hexadecimal characters \(got 0x1234\)/m);
  plain(attest.out);

  const unknown = await cli(["manifest", "no-such-model:1b", "--license", "MIT"]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.out, /^error: no Ollama model called no-such-model:1b under .* No models are installed there\. Run "halo-share scan"/m);
  assert.ok(!/ENOENT/.test(unknown.out), unknown.out);

  const keystore = join(await tmp("ks"), "keystore.json");
  await writeFile(keystore, encryptKeystoreJsonSync({ address: publisher.address, privateKey: publisher.privateKey }, "right horse", { scrypt: { N: 2 } }));
  const wrong = await cli(["whoami", "--keystore", keystore], { HALO_SHARE_PASSPHRASE: "wrong horse" });
  assert.equal(wrong.code, 1);
  assert.match(wrong.out, /^error: Wrong passphrase for the keystore/m);
  plain(wrong.out);
  assert.match((await cli(["whoami", "--keystore", keystore], { HALO_SHARE_PASSPHRASE: "right horse" })).out, new RegExp(publisher.address));

  const transmission = await cli(["pull", "tiny:1b", "--indexer", "http://127.0.0.1:1", "--engine", "transmission"], { HALO_TRANSMISSION_URL: "http://127.0.0.1:1/transmission/rpc" });
  assert.equal(transmission.code, 1);
  assert.match(transmission.out, /^error: Couldn't reach Transmission at http:\/\/127\.0\.0\.1:1\/transmission\/rpc\. Start it with remote access turned on/m);
  plain(transmission.out);
});

test("transmission engine: an unreachable daemon is reported in words", async () => {
  await assert.rejects(new TransmissionEngine({ url: "http://127.0.0.1:1/transmission/rpc" }).ready(), /^Error: Couldn't reach Transmission at http:\/\/127\.0\.0\.1:1\/transmission\/rpc/);
});

test("hf: a repo that isn't there is 'not found or private', not 'needs a login'; a gated one still asks for a token", async () => {
  const answer = (status: number, code?: string): FetchImpl => async () => new Response("x", { status, headers: code ? { "x-error-code": code } : {} });
  await assert.rejects(listHfTree({ repo: "org/nope", revision: "main" }, answer(401, "RepoNotFound")), (err: Error) => err.message === HF_NOT_FOUND && !/login/.test(err.message));
  await assert.rejects(listHfTree({ repo: "org/gated", revision: "main" }, answer(401, "GatedRepo")), /needs a Hugging Face login or licence approval/);
  await assert.rejects(listHfTree({ repo: "org/gated", revision: "main" }, answer(403)), /needs a Hugging Face login or licence approval/);
});

// ── Smaller things ───────────────────────────────────────────────────────────

test("the licence list is matched whatever the case", () => {
  for (const l of ["Apache-2.0", "apache-2.0", "APACHE-2.0", " mit ", "Llama3.2"]) assert.equal(licenseIsRedistributable(l), true, l);
  assert.equal(licenseIsRedistributable("proprietary"), false);
});

test("sizes are shown in the unit that fits: no 0.00 GiB for a small model", () => {
  assert.equal(formatSize(0), "0 B");
  assert.equal(formatSize(900), "900 B");
  assert.equal(formatSize(476 * 1024), "476 KiB");
  assert.equal(formatSize(1536), "1.5 KiB");
  assert.equal(formatSize(5 * 1024 ** 2), "5.0 MiB");
  assert.equal(formatSize(4.37 * 1024 ** 3), "4.37 GiB");
});

test("verify --files finds a GGUF listing's files in a folder or among Ollama's blobs, and a repository in a folder or the Hugging Face cache", async () => {
  const weights = ggufBytes({ dataBytes: 8 * 1024 });
  const p = await filesListing({ "Tiny-Q4_K_M.gguf": { bytes: weights } }, false);
  const folder = await tmp("verify");
  const root = await tmp("verify-ollama");
  assert.deepEqual((await verifyManifestFiles(p.signed, { root })).missing, ["Tiny-Q4_K_M.gguf"], "nowhere yet");
  await writeFile(join(folder, "Tiny-Q4_K_M.gguf"), weights);
  assert.deepEqual(await verifyManifestFiles(p.signed, { root, folder }), { ok: ["Tiny-Q4_K_M.gguf"], failed: [], missing: [], searched: [folder, join(root, "blobs")] });
  await mkdir(join(root, "blobs"));
  await writeFile(join(root, "blobs", `sha256-${sha256(weights)}`), weights);
  assert.deepEqual((await verifyManifestFiles(p.signed, { root })).ok, ["Tiny-Q4_K_M.gguf"], "installed into Ollama");
  const bad = Buffer.from(weights);
  bad[bad.length - 1]! ^= 1;
  await writeFile(join(folder, "Tiny-Q4_K_M.gguf"), bad);
  assert.deepEqual((await verifyManifestFiles(p.signed, { root, folder })).failed, ["Tiny-Q4_K_M.gguf"]);

  // A repository: in the Hugging Face cache at its commit.
  const { prepareRepoModel } = await import("../src/commands/publish.js");
  const { hashRepoFiles } = await import("../src/repos.js");
  const { HashCache } = await import("../src/folders.js");
  const hub = await tmp("verify-hub");
  const files = tinyRepoFiles(7);
  const srcDir = await tmp("verify-src");
  const snapshot = await installIntoHfCache(
    hub,
    "org/Tiny-Instruct",
    COMMIT,
    await Promise.all(
      Object.entries(files).map(async ([path, b], i) => {
        const src = join(srcDir, `f${i}`);
        await writeFile(src, b);
        return { path, size: b.length, sha256: sha256(b), lfs: path.endsWith(".safetensors"), src };
      }),
    ),
  );
  const model = (await scanRepoFolder(snapshot)).models[0]!;
  const repo = await prepareRepoModel(await hashRepoFiles(model, new HashCache(null)), publisher, { name: model.name, license: "Apache-2.0", upstream: model.upstream, linkDir: await tmp("verify-links"), now: 1_800_000_000 });
  const inCache = await verifyManifestFiles(repo.signed, { root, hfCache: hub });
  assert.deepEqual([inCache.failed, inCache.missing, inCache.ok.length], [[], [], Object.keys(files).length]);
  assert.deepEqual((await verifyManifestFiles(repo.signed, { root, hfCache: await tmp("empty-hub") })).ok, []);
});

test("the built CLI starts: npm run build copies the registry ABI and bytecode next to the compiled code", { timeout: 180_000 }, async () => {
  const cwd = new URL("..", import.meta.url).pathname;
  await run("npm", ["run", "build"], { cwd, timeout: 150_000 });
  const { stdout } = await run(process.execPath, ["dist/cli.js", "--help"], { cwd, timeout: 30_000 });
  assert.match(stdout, /halo-share — share open-weight models peer-to-peer/);
  assert.match(stdout, /--no-lsd/);
  assert.match(stdout, /HALO_MODELS_LSD=0/);
  assert.ok(!/qbittorrent/i.test(stdout));
  assert.ok((await stat(join(cwd, "dist", "ModelRegistry.abi.json"))).size > 0);
});

test("test setup: temp folders go under one folder per run, and leaked ones older than an hour are swept", async () => {
  assert.ok(process.env.HALO_MODELS_TEST_TMP, "the setup ran");
  assert.ok(tmpdir().startsWith(process.env.HALO_MODELS_TEST_TMP!), "tmpdir() is inside this run's folder");
  const dir = await tmp("sweep");
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  for (const name of ["halo-pull-op-abc", "mesh-ollama-xyz", "halo-recent", "someone-elses"]) {
    await mkdir(join(dir, name, "inner"), { recursive: true });
    await writeFile(join(dir, name, "inner", "f"), "x");
    if (name !== "halo-recent") await utimes(join(dir, name), old, old);
  }
  assert.equal(sweepLeakedTempDirs(dir), 2);
  assert.deepEqual((await readdir(dir)).sort(), ["halo-recent", "someone-elses"]);
});
