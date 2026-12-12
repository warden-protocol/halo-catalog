import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, mkdir, readdir, readFile, readlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import type { CatalogEntry, ModelDetail, SeederView } from "../src/api.js";
import { IndexerClient } from "../src/client.js";
import { prepareFilesModel, prepareModel, prepareRepoModel } from "../src/commands/publish.js";
import { gitBlobOid } from "../src/download.js";
import { installIntoHfCache } from "../src/hfcache.js";
import { hashRepoFiles, scanRepoFolder } from "../src/repos.js";
import { sha256, tinyRepoFiles } from "./repo-fixture.js";
import { HashCache, hashModelFiles, scanGgufFolder } from "../src/folders.js";
import { ggufBytes, writeGguf } from "./gguf-fixture.js";
import { pullModel } from "../src/commands/pull.js";
import { startSeeder } from "../src/commands/seed.js";
import { WebTorrentEngine } from "../src/engine/webtorrent.js";
import { buildOllamaManifest, signManifest, verifyFilesOnDisk, type SignedManifest, type TorrentRef } from "../src/manifest.js";
import { blobPath, listLocalModels, manifestPath, parseModelName } from "../src/ollama.js";
import { verifySeedClaim, type SignedSeedClaim } from "../src/protocol.js";
import { createBlobTorrent } from "../src/torrent.js";

const publisher = new Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const seederWallet = new Wallet("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");

async function writeBlob(root: string, buf: Buffer) {
  const digest = `sha256:${createHash("sha256").update(buf).digest("hex")}`;
  await mkdir(join(root, "blobs"), { recursive: true });
  await writeFile(blobPath(root, digest), buf);
  return { digest, size: buf.length };
}

/** Operator Ollama root with one ~2 MB fake GGUF model. */
async function operatorRoot() {
  const root = await mkdtemp(join(tmpdir(), "halo-pull-op-"));
  // A real GGUF header: pull reads it before downloading (the bytes after it are random).
  const weightsBuf = ggufBytes({ dataBytes: 2 * 1024 * 1024 });
  const weights = await writeBlob(root, weightsBuf);
  const template = await writeBlob(root, Buffer.from("{{ .Prompt }}"));
  const config = await writeBlob(root, Buffer.from(JSON.stringify({ model_format: "gguf", model_family: "llama" })));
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
  return { root, weights, weightsBuf };
}

/** A minimal stand-in for the indexer HTTP API: one model, its torrents, live seed claims. */
async function fakeIndexer(signed: SignedManifest, torrents: Map<string, Buffer>) {
  const seeders = new Map<string, SeederView>();
  const claims: SignedSeedClaim[] = [];
  const entry = (): CatalogEntry => ({
    filesId: signed.body.filesId,
    name: signed.body.name,
    license: signed.body.license,
    licenseRedistributable: true,
    totalSize: signed.body.files.reduce((s, f) => s + f.size, 0),
    manifestHash: signed.manifestHash,
    publishers: [signed.body.publisher],
    attesters: [signed.body.publisher],
    upstreamVerified: null,
    seeders: seeders.size,
  });
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://x");
    const send = (status: number, body: unknown, type = "application/json") => {
      res.writeHead(status, { "content-type": type });
      res.end(body instanceof Uint8Array ? body : JSON.stringify(body));
    };
    if (req.method === "GET" && url.pathname === "/catalog") return send(200, [entry()]);
    if (req.method === "GET" && url.pathname === `/models/${signed.body.filesId}`) {
      const detail: ModelDetail = { entry: entry(), manifests: [signed], seeders: [...seeders.values()], torrents: [...torrents.keys()] };
      return send(200, detail);
    }
    const t = /^\/torrents\/([0-9a-f]{40})$/.exec(url.pathname);
    if (req.method === "GET" && t) {
      const buf = torrents.get(t[1]!);
      return buf ? send(200, buf, "application/x-bittorrent") : send(404, { error: "unknown" });
    }
    if (req.method === "POST" && url.pathname === "/seeds") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const claim = JSON.parse(body) as SignedSeedClaim;
      try {
        const address = verifySeedClaim(claim);
        claims.push(claim);
        const accepted = claim.claim.infohashes.filter((h) => torrents.has(h));
        seeders.set(address, { address, endpoint: claim.claim.endpoint, lastSeen: claim.claim.timestamp, infohashes: accepted });
        return send(200, { accepted, rejected: claim.claim.infohashes.filter((h) => !torrents.has(h)) });
      } catch (err) {
        return send(400, { error: (err as Error).message });
      }
    }
    send(404, { error: "not found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    claims,
    stop: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

test("pull: seeder announces via the indexer, consumer downloads, verifies and installs", async () => {
  const op = await operatorRoot();
  const prepared = await prepareModel(op.root, "tiny:1b", publisher, { license: "Apache-2.0", now: 1_800_000_000 });
  assert.ok(prepared.signed.body.files.every((f) => f.torrent));
  const torrents = new Map([...prepared.torrents.values()].map((t) => [t.infohash, t.torrent]));
  const idx = await fakeIndexer(prepared.signed, torrents);
  const seederEngine = new WebTorrentEngine();
  const consumerEngine = new WebTorrentEngine();
  try {
    await seederEngine.ready();
    await consumerEngine.ready();
    const indexer = new IndexerClient([idx.url]);
    const seeder = await startSeeder({ root: op.root, indexer, engine: seederEngine, signer: seederWallet, claimIntervalMs: 0 });
    assert.equal(seeder.models.length, 1);
    assert.equal(seeder.infohashes.length, 3);
    assert.equal(idx.claims.length, 1);

    const target = await mkdtemp(join(tmpdir(), "halo-pull-target-"));
    const logs: string[] = [];
    const r = await pullModel({ root: target, query: "tiny:1b", indexer, engine: consumerEngine, timeoutMs: 30_000, log: (m) => logs.push(m) });
    assert.equal(r.filesId, prepared.signed.body.filesId);
    assert.equal(r.downloaded.length, 3);
    assert.deepEqual((await listLocalModels(target)).map((m) => m.name), ["tiny:1b"]);
    assert.deepEqual(await verifyFilesOnDisk(prepared.signed, target), []);
    assert.deepEqual(await readdir(join(target, ".halo-staging")).catch(() => []), []); // moved, not copied (and the empty folder removed)
    // the operator's blobs are untouched
    assert.deepEqual(await verifyFilesOnDisk(prepared.signed, op.root), []);

    // pulling again by filesId is a no-op download
    const again = await pullModel({ root: target, query: prepared.signed.body.filesId, indexer, engine: consumerEngine });
    assert.equal(again.downloaded.length, 0);

    // Without Ollama: into a folder as a GGUF file plus a Modelfile with Ollama's template.
    const folder = await mkdtemp(join(tmpdir(), "halo-pull-ollama-folder-"));
    const f = await pullModel({ root: await mkdtemp(join(tmpdir(), "halo-pull-empty-")), query: "tiny:1b", indexer, engine: consumerEngine, target: { kind: "folder", dir: folder }, timeoutMs: 30_000, upstreamFallback: false });
    assert.equal(f.install.target, "folder");
    assert.deepEqual((await readdir(folder)).filter((n) => !n.startsWith(".")).sort(), ["Modelfile", "tiny-1b.gguf", "tiny-1b.template"]);
    assert.deepEqual(await readFile(join(folder, "tiny-1b.gguf")), op.weightsBuf);
    assert.match(await readFile(join(folder, "Modelfile"), "utf8"), /^FROM \.\/tiny-1b\.gguf\nTEMPLATE """\{\{ \.Prompt \}\}"""$/m);
  } finally {
    await consumerEngine.stop();
    await seederEngine.stop();
    await idx.stop();
  }
});

test("pull: refuses to install when the downloaded bytes do not match the signed sha256", async () => {
  const op = await operatorRoot();
  const weightsHex = op.weights.digest.slice("sha256:".length);
  // A malicious seed dir: same blob name and size, different bytes (still GGUF), with its own torrent.
  const evilDir = join(await mkdtemp(join(tmpdir(), "halo-pull-evil-")), "blobs");
  await mkdir(evilDir, { recursive: true });
  const evil = Buffer.from(op.weightsBuf);
  evil[1000]! ^= 0xff;
  await writeFile(join(evilDir, `sha256-${weightsHex}`), evil);
  const evilTorrent = await createBlobTorrent(join(evilDir, `sha256-${weightsHex}`), evil.length);

  // Honest torrents for the small layers, the evil one for the weights; the manifest still signs the real sha256.
  const prepared = await prepareModel(op.root, "tiny:1b", publisher, { license: "Apache-2.0" });
  const refs = new Map<string, TorrentRef>([...prepared.torrents].map(([h, t]) => [h, { infohash: t.infohash, pieceLength: t.pieceLength }]));
  refs.set(weightsHex, { infohash: evilTorrent.infohash, pieceLength: evilTorrent.pieceLength });
  const body = await buildOllamaManifest(op.root, "tiny:1b", publisher.address, { license: "Apache-2.0", trustBlobNames: true, torrents: refs });
  const signed = await signManifest(body, publisher);
  const torrents = new Map([...prepared.torrents.values()].map((t) => [t.infohash, t.torrent]));
  torrents.delete(prepared.torrents.get(weightsHex)!.infohash);
  torrents.set(evilTorrent.infohash, evilTorrent.torrent);

  const idx = await fakeIndexer(signed, torrents);
  const seederEngine = new WebTorrentEngine();
  const consumerEngine = new WebTorrentEngine();
  try {
    await seederEngine.ready();
    await seederEngine.seed(evilTorrent.torrent, evilDir);
    for (const [h, t] of prepared.torrents) if (h !== weightsHex) await seederEngine.seed(t.torrent, join(op.root, "blobs"));
    consumerEngine.addPeer(seederEngine.endpoint()!);

    const target = await mkdtemp(join(tmpdir(), "halo-pull-target-"));
    await assert.rejects(
      pullModel({ root: target, query: "tiny:1b", indexer: new IndexerClient(idx.url), engine: consumerEngine, timeoutMs: 30_000, upstreamFallback: false }),
      /does not match the signed sha256/,
    );
    assert.deepEqual(await listLocalModels(target), []);
    const staged = await readdir(join(target, ".halo-staging"));
    assert.ok(!staged.includes(`sha256-${weightsHex}`), "bad download must be deleted");
    assert.deepEqual(await readdir(join(target, "blobs")).catch(() => []), []);
  } finally {
    await consumerEngine.stop();
    await seederEngine.stop();
    await idx.stop();
  }
});

test("pull: a plain GGUF from a folder is seeded in place, downloaded, verified and installed into Ollama or a folder", async () => {
  const lm = await mkdtemp(join(tmpdir(), "halo-pull-lm-"));
  const w = await writeGguf(join(lm, "org", "Tiny-GGUF", "Tiny-Q4_K_M.gguf"), { arch: "qwen2", fileType: 15, dataBytes: 1024 * 1024 });
  const scan = await scanGgufFolder(lm);
  assert.equal(scan.models.length, 1);
  const cache = new HashCache(null);
  const linkDir = await mkdtemp(join(tmpdir(), "halo-pull-links-"));
  const inputs = await hashModelFiles(scan.models[0]!, cache);
  const prepared = await prepareFilesModel(inputs, publisher, { name: "tiny-q4_k_m:latest", license: "Apache-2.0", linkDir, now: 1_800_000_000 });
  assert.equal(prepared.signed.body.kind, "files");
  assert.ok(prepared.signed.body.files.every((f) => f.torrent));
  const torrents = new Map([...prepared.torrents.values()].map((t) => [t.infohash, t.torrent]));
  const idx = await fakeIndexer(prepared.signed, torrents);
  const seederEngine = new WebTorrentEngine();
  const consumerEngine = new WebTorrentEngine();
  const reseedEngine = new WebTorrentEngine();
  try {
    await Promise.all([seederEngine.ready(), consumerEngine.ready(), reseedEngine.ready()]);
    const indexer = new IndexerClient([idx.url]);
    const emptyOllama = await mkdtemp(join(tmpdir(), "halo-pull-noollama-"));
    const seeder = await startSeeder({
      root: emptyOllama,
      indexer,
      engine: seederEngine,
      signer: seederWallet,
      claimIntervalMs: 0,
      folders: { models: scan.models, hashCache: cache, linkDir },
    });
    assert.deepEqual(seeder.models.map((m) => m.kind), ["files"]);
    assert.equal(seeder.infohashes.length, 1);

    // Into Ollama (the default), without Ollama running.
    const ollama = await mkdtemp(join(tmpdir(), "halo-pull-ollama-"));
    const r = await pullModel({ root: ollama, query: "tiny-q4_k_m:latest", indexer, engine: consumerEngine, timeoutMs: 30_000 });
    assert.equal(r.install.target, "ollama");
    assert.equal(r.install.runCommand, "ollama run tiny-q4_k_m:latest");
    assert.deepEqual((await listLocalModels(ollama)).map((m) => m.name), ["tiny-q4_k_m:latest"]);
    const raw = JSON.parse(await readFile(manifestPath(ollama, parseModelName("tiny-q4_k_m:latest")), "utf8"));
    assert.deepEqual(raw.layers, [{ mediaType: "application/vnd.ollama.image.model", digest: `sha256:${w.sha256}`, size: w.size }]);
    assert.equal(JSON.parse(await readFile(blobPath(ollama, raw.config.digest), "utf8")).model_family, "qwen2");
    // The source folder is untouched (seeded in place, never moved or copied).
    assert.deepEqual(await readFile(w.path), w.bytes);

    // Into a plain folder, keeping the original file name.
    const folder = await mkdtemp(join(tmpdir(), "halo-pull-folder-"));
    const f = await pullModel({ root: emptyOllama, query: prepared.signed.body.filesId, indexer, engine: consumerEngine, target: { kind: "folder", dir: folder }, timeoutMs: 30_000 });
    assert.equal(f.install.where, folder);
    assert.equal(f.downloaded.length, 1, "this root has no Ollama copy, so it came over BitTorrent");
    assert.deepEqual(await readFile(join(folder, "Tiny-Q4_K_M.gguf")), w.bytes);

    // The consumer that installed into Ollama can now seed the same GGUF model from Ollama.
    const reseeder = await startSeeder({ root: ollama, indexer, engine: reseedEngine, signer: Wallet.createRandom(), claimIntervalMs: 0 });
    assert.deepEqual(reseeder.models.map((m) => [m.name, m.kind, m.filesId]), [["tiny-q4_k_m:latest", "files", prepared.signed.body.filesId]]);
  } finally {
    await reseedEngine.stop();
    await consumerEngine.stop();
    await seederEngine.stop();
    await idx.stop();
  }
});

test("pull: a shared GGUF that is one part of a split model is refused before anything is downloaded (header read from peers)", async () => {
  const lm = await mkdtemp(join(tmpdir(), "halo-pull-lone-"));
  // Named like a single file, but its header says part 1 of 2.
  await writeGguf(join(lm, "org", "Big-GGUF", "Big-Q8_0.gguf"), { split: { no: 0, count: 2 }, dataBytes: 1024 * 1024 });
  const scan = await scanGgufFolder(lm);
  const cache = new HashCache(null);
  const linkDir = await mkdtemp(join(tmpdir(), "halo-pull-links-"));
  const prepared = await prepareFilesModel(await hashModelFiles(scan.models[0]!, cache), publisher, { name: "big-q8_0:latest", license: "Apache-2.0", linkDir, now: 1_800_000_000 });
  const idx = await fakeIndexer(prepared.signed, new Map([...prepared.torrents.values()].map((t) => [t.infohash, t.torrent])));
  const seederEngine = new WebTorrentEngine();
  const consumerEngine = new WebTorrentEngine();
  try {
    await Promise.all([seederEngine.ready(), consumerEngine.ready()]);
    const indexer = new IndexerClient([idx.url]);
    await startSeeder({ root: await mkdtemp(join(tmpdir(), "halo-pull-noollama-")), indexer, engine: seederEngine, signer: seederWallet, claimIntervalMs: 0, folders: { models: scan.models, hashCache: cache, linkDir } });
    const folder = await mkdtemp(join(tmpdir(), "halo-pull-lone-to-"));
    await assert.rejects(
      pullModel({ root: await mkdtemp(join(tmpdir(), "halo-pull-o-")), query: "big-q8_0:latest", indexer, engine: consumerEngine, target: { kind: "folder", dir: folder }, timeoutMs: 30_000, upstreamFallback: false }),
      /Big-Q8_0\.gguf is part 1 of 2 of a model split into 2 files.*Nothing was downloaded\./,
    );
    assert.deepEqual(await readdir(join(folder, ".halo-downloads")).catch(() => []), [], "no file was started");
  } finally {
    await consumerEngine.stop();
    await seederEngine.stop();
    await idx.stop();
  }
});

test("pull: a safetensors repo snapshot in the HF cache is found, published, seeded in place, and pulled into the HF cache or a folder", async () => {
  const COMMIT = "c".repeat(40);
  const files = tinyRepoFiles(3);
  // An HF cache snapshot as huggingface_hub writes it (LFS blobs by SHA-256, small files by git blob id).
  const hub = await mkdtemp(join(tmpdir(), "halo-pull-hub-"));
  const lfs = (p: string) => p.endsWith(".safetensors");
  const snapFiles = await installIntoHfCache(
    hub,
    "org/Tiny-Instruct",
    COMMIT,
    await Promise.all(
      Object.entries(files).map(async ([path, b]) => {
        const src = join(await mkdtemp(join(tmpdir(), "halo-src-")), "f");
        await writeFile(src, b);
        return { path, size: b.length, sha256: sha256(b), lfs: lfs(path), src };
      }),
    ),
    { ref: "main" },
  );
  await writeFile(join(snapFiles, "pytorch_model.bin"), "pickle bytes"); // left out, with a reason
  const scan = await scanRepoFolder(hub);
  assert.equal(scan.models.length, 1);
  const m = scan.models[0]!;
  assert.equal(m.name, "org/Tiny-Instruct");
  assert.deepEqual(m.upstream, { source: "huggingface", repo: "org/Tiny-Instruct", revision: COMMIT, ref: "main" });
  assert.equal(m.files.find((f) => f.path === "model.safetensors")!.sha256, sha256(files["model.safetensors"]!), "known from the blob name");
  assert.deepEqual(m.refused.map((r) => r.path), ["pytorch_model.bin"]);

  const cache = new HashCache(null);
  const linkDir = await mkdtemp(join(tmpdir(), "halo-pull-links-"));
  const inputs = await hashRepoFiles(m, cache);
  const prepared = await prepareRepoModel(inputs, publisher, { name: m.name, license: "Apache-2.0", upstream: m.upstream, linkDir, now: 1_800_000_000 });
  assert.equal(prepared.signed.body.kind, "repo");
  assert.equal(prepared.torrents.size, Object.keys(files).length, "one torrent per distinct file");
  const torrents = new Map([...prepared.torrents.values()].map((t) => [t.infohash, t.torrent]));
  const idx = await fakeIndexer(prepared.signed, torrents);
  const seederEngine = new WebTorrentEngine();
  const consumerEngine = new WebTorrentEngine();
  try {
    await Promise.all([seederEngine.ready(), consumerEngine.ready()]);
    const indexer = new IndexerClient([idx.url]);
    const emptyOllama = await mkdtemp(join(tmpdir(), "halo-pull-noollama-"));
    const seeder = await startSeeder({ root: emptyOllama, indexer, engine: seederEngine, signer: seederWallet, claimIntervalMs: 0, folders: { models: [], repos: scan.models, hashCache: cache, linkDir } });
    assert.deepEqual(seeder.models.map((s) => s.kind), ["repo"]);

    // Default target for a repo with a Hugging Face upstream: the HF cache, same layout as huggingface_hub.
    const hub2 = await mkdtemp(join(tmpdir(), "halo-pull-hub2-"));
    const r = await pullModel({ root: emptyOllama, query: "org/Tiny-Instruct", indexer, engine: consumerEngine, hfCache: hub2, timeoutMs: 30_000, upstreamFallback: false });
    assert.equal(r.install.target, "hf-cache");
    assert.equal(r.downloaded.length, Object.keys(files).length);
    const snap = join(hub2, "models--org--Tiny-Instruct", "snapshots", COMMIT);
    assert.equal(r.install.where, snap);
    for (const [p, b] of Object.entries(files)) assert.deepEqual(await readFile(join(snap, p)), b, p);
    assert.equal(await readFile(join(hub2, "models--org--Tiny-Instruct", "refs", "main"), "utf8"), COMMIT);
    assert.equal(await readlink(join(snap, "config.json")), `../../blobs/${gitBlobOid(files["config.json"]!)}`);

    // Into a folder: a sub-folder named after the repo, with the upstream noted for resharing.
    const folder = await mkdtemp(join(tmpdir(), "halo-pull-repofolder-"));
    const f = await pullModel({ root: emptyOllama, query: prepared.signed.body.filesId, indexer, engine: consumerEngine, target: { kind: "folder", dir: folder }, timeoutMs: 30_000, upstreamFallback: false });
    assert.equal(f.install.where, join(folder, "Tiny-Instruct"));
    const rescan = await scanRepoFolder(folder);
    assert.deepEqual(rescan.models.map((x) => [x.name, x.upstream?.revision]), [["org/Tiny-Instruct", COMMIT]]);
    // Ollama can't load a safetensors repo directly.
    await assert.rejects(pullModel({ root: emptyOllama, query: "org/Tiny-Instruct", indexer, engine: consumerEngine, target: { kind: "ollama", root: emptyOllama } }), /Ollama can't load it/);
  } finally {
    await consumerEngine.stop();
    await seederEngine.stop();
    await idx.stop();
  }
});

test("pull: with nobody seeding, files come straight from the upstream, still checked against the signed SHA-256", async () => {
  const COMMIT = "d".repeat(40);
  const files = tinyRepoFiles(5);
  const dir = await mkdtemp(join(tmpdir(), "halo-up-src-"));
  for (const [p, b] of Object.entries(files)) await writeFile(join(dir, p), b);
  const linkDir = await mkdtemp(join(tmpdir(), "halo-pull-links-"));
  const prepared = await prepareRepoModel(
    Object.entries(files).map(([path, b]) => ({ path, diskPath: join(dir, path), size: b.length })),
    publisher,
    { name: "org/Up-Model", license: "MIT", upstream: { source: "huggingface", repo: "org/Up-Model", revision: COMMIT }, linkDir },
  );
  const torrents = new Map([...prepared.torrents.values()].map((t) => [t.infohash, t.torrent]));
  const idx = await fakeIndexer(prepared.signed, torrents);
  const served: string[] = [];
  let corrupt = false;
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    const prefix = `https://huggingface.co/org/Up-Model/resolve/${COMMIT}/`;
    if (!url.startsWith(prefix)) return new Response("no", { status: 404 });
    const p = decodeURIComponent(url.slice(prefix.length));
    served.push(p);
    let b = files[p]!;
    if (corrupt && p === "model.safetensors") b = Buffer.concat([b.subarray(0, -1), Buffer.from([0])]);
    return new Response(new Uint8Array(b));
  }) as typeof fetch;
  const engine = new WebTorrentEngine();
  try {
    await engine.ready();
    const indexer = new IndexerClient([idx.url]);
    const folder = await mkdtemp(join(tmpdir(), "halo-up-dst-"));
    const r = await pullModel({ root: folder, query: "org/Up-Model", indexer, engine, target: { kind: "folder", dir: folder }, fetchImpl, stallMs: 300, timeoutMs: 5_000 });
    assert.equal(r.downloaded.length, 0);
    assert.equal(r.fromUpstream.length, Object.keys(files).length);
    assert.deepEqual(served.sort(), Object.keys(files).sort());
    assert.deepEqual(await readFile(join(folder, "Up-Model", "model.safetensors")), files["model.safetensors"]);

    // A bad upstream byte is refused like a bad peer byte.
    corrupt = true;
    const folder2 = await mkdtemp(join(tmpdir(), "halo-up-dst-"));
    await assert.rejects(pullModel({ root: folder2, query: "org/Up-Model", indexer, engine, target: { kind: "folder", dir: folder2 }, fetchImpl, stallMs: 300, timeoutMs: 5_000 }), /fingerprint/);
  } finally {
    await engine.stop();
    await idx.stop();
  }
});
