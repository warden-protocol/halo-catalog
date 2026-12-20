import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import type { CatalogEntry, ModelDetail } from "../src/api.js";
import { prepareRepoModel } from "../src/commands/publish.js";
import { gitBlobOid } from "../src/download.js";
import { startIndexer } from "../src/indexer/index.js";
import { checkUpstream, witnessUpstream } from "../src/indexer/witness.js";
import { buildRepoManifest, type RepoUpstream } from "../src/manifest.js";
import { publishManifest, deployRegistry } from "../src/registry.js";
import { ANVIL_KEYS, HAS_ANVIL, startAnvil } from "./anvil.js";
import { sha256, tinyRepoFiles } from "./repo-fixture.js";

const COMMIT = "e".repeat(40);

async function repoOnDisk(fill = 1) {
  const dir = await mkdtemp(join(tmpdir(), "halo-ri-"));
  const files = tinyRepoFiles(fill);
  for (const [p, b] of Object.entries(files)) await writeFile(join(dir, p), b);
  return { dir, files, inputs: Object.entries(files).map(([path, b]) => ({ path, diskPath: join(dir, path), size: b.length })) };
}

/** Hugging Face (siblings with blobs=true, resolve for small files) and ModelScope (files listing), as the live APIs answer. */
function fakeUpstreams(files: Record<string, Buffer>, opts: { tamper?: string } = {}) {
  const lfs = (p: string) => p.endsWith(".safetensors");
  const bytes = (p: string) => (opts.tamper === p ? Buffer.from("tampered") : files[p]!);
  return (async (input: string | URL | Request) => {
    const url = String(input);
    const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    if (url === `https://huggingface.co/api/models/org/Tiny/revision/${COMMIT}?blobs=true`) {
      return ok({
        siblings: [
          { rfilename: ".gitattributes", blobId: "a".repeat(40), size: 5 },
          ...Object.keys(files).map((p) =>
            lfs(p) ? { rfilename: p, blobId: "b".repeat(40), size: files[p]!.length, lfs: { sha256: sha256(bytes(p)), size: files[p]!.length } } : { rfilename: p, blobId: gitBlobOid(bytes(p)), size: files[p]!.length },
          ),
        ],
      });
    }
    const prefix = `https://huggingface.co/org/Tiny/resolve/${COMMIT}/`;
    if (url.startsWith(prefix)) return new Response(new Uint8Array(bytes(decodeURIComponent(url.slice(prefix.length)))));
    if (url === `https://www.modelscope.cn/api/v1/models/org/Tiny/repo/files?Revision=${COMMIT}&Recursive=true`) {
      return ok({ Code: 200, Success: true, Data: { Files: Object.keys(files).map((p) => ({ Path: p, Name: p, Size: files[p]!.length, Sha256: sha256(bytes(p)), IsLFS: lfs(p), Type: "blob" })) } });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

test("witness: a repo snapshot is upstream-verified only if every file matches at its path", async () => {
  const signer = Wallet.createRandom();
  const { files, inputs } = await repoOnDisk();
  const hf: RepoUpstream = { source: "huggingface", repo: "org/Tiny", revision: COMMIT };
  const body = await buildRepoManifest(inputs, signer.address, { name: "org/Tiny", license: "MIT", upstream: hf });
  assert.equal(await checkUpstream(body, fakeUpstreams(files)), true);
  // A small non-LFS file differs (only its git blob id is listed): fetched, hashed, caught.
  assert.equal(await checkUpstream(body, fakeUpstreams(files, { tamper: "config.json" })), false);
  assert.equal(await checkUpstream(body, fakeUpstreams(files, { tamper: "model.safetensors" })), false);
  // A file the repo doesn't have at that path.
  const moved = { ...body, files: body.files.map((f) => (f.path === "LICENSE" ? { ...f, path: "LICENSE.txt" } : f)) };
  assert.equal(await checkUpstream(moved, fakeUpstreams(files)), false);
  // ModelScope lists every file's SHA-256.
  const ms = { ...body, upstream: { ...hf, source: "modelscope" as const } };
  assert.equal(await checkUpstream(ms, fakeUpstreams(files)), true);
  assert.equal(await checkUpstream(ms, fakeUpstreams(files, { tamper: "tokenizer.json" })), false);
  assert.equal(await checkUpstream({ ...body, upstream: undefined }, fakeUpstreams(files)), null);
});

test("witness: a big tokenizer.json outside LFS (Llama 3, DeepSeek: ~9 MiB) is fetched and compared; over the limit waits for the daily recheck", async () => {
  const signer = Wallet.createRandom();
  const { dir, files, inputs } = await repoOnDisk();
  // A tokenizer.json just over the old 8 MiB limit, kept as a plain git file as Hugging Face does for these.
  const tok = Buffer.from(JSON.stringify({ model: { vocab: "x".repeat(9 * 1024 * 1024) } }));
  await writeFile(join(dir, "tokenizer.json"), tok);
  const big = { ...files, "tokenizer.json": tok };
  const ins = inputs.map((i) => (i.path === "tokenizer.json" ? { ...i, size: tok.length } : i));
  const body = await buildRepoManifest(ins, signer.address, { name: "org/Tiny", license: "MIT", upstream: { source: "huggingface", repo: "org/Tiny", revision: COMMIT } });
  assert.equal(await checkUpstream(body, fakeUpstreams(big)), true);
  assert.equal(await checkUpstream(body, fakeUpstreams(big, { tamper: "tokenizer.json" })), false);
  // A file the witness won't fetch (as if it were over the limit): "couldn't tell", not "unreachable", so no retry every few minutes.
  const huge = { ...body, files: body.files.map((f) => (f.path === "tokenizer.json" ? { ...f, size: 65 * 1024 * 1024 } : f)) };
  const sized = { ...big, "tokenizer.json": Buffer.alloc(65 * 1024 * 1024) };
  const w = await witnessUpstream(huge, fakeUpstreams(sized));
  assert.equal(w.match, null);
  assert.equal(w.unreachable, undefined);
  assert.match(w.reason ?? "", /too large/);
});

test("indexer: accepts, verifies and serves kind repo manifests and their torrents", { skip: !HAS_ANVIL && "anvil not installed" }, async () => {
  const anvil = await startAnvil();
  const publisher = new Wallet(ANVIL_KEYS[1]!);
  let ix: Awaited<ReturnType<typeof startIndexer>> | undefined;
  try {
    const relayer = anvil.signer(0);
    const registry = await deployRegistry(relayer);
    const { files, inputs } = await repoOnDisk(9);
    const linkDir = await mkdtemp(join(tmpdir(), "halo-ri-links-"));
    const prepared = await prepareRepoModel(inputs, publisher, { name: "org/Tiny", license: "Apache-2.0", upstream: { source: "huggingface", repo: "org/Tiny", revision: COMMIT }, linkDir });
    await publishManifest(registry, relayer, prepared.signed);
    // A forged repo manifest (body changed after signing) is ignored.
    const forged = { ...prepared.signed, body: { ...prepared.signed.body, license: "MIT" } };
    await publishManifest(registry, relayer, forged);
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
      hfWitness: true,
      fetchImpl: fakeUpstreams(files),
      log: () => {},
    });
    await ix.syncOnce();
    const catalog = (await (await fetch(`${ix.url}/catalog`)).json()) as CatalogEntry[];
    assert.equal(catalog.length, 1);
    assert.equal(catalog[0]!.kind, "repo");
    assert.equal(catalog[0]!.name, "org/Tiny");
    assert.equal(catalog[0]!.license, "Apache-2.0");
    assert.equal(catalog[0]!.upstreamVerified, true);
    assert.equal(catalog[0]!.totalSize, Object.values(files).reduce((n, b) => n + b.length, 0));
    for (const t of prepared.torrents.values()) {
      const res: Response = await fetch(`${ix.url}/torrents`, { method: "POST", headers: { "content-type": "application/x-bittorrent" }, body: new Uint8Array(t.torrent) });
      assert.equal(res.status, 200);
    }
    const detail = (await (await fetch(`${ix.url}/models/${prepared.signed.body.filesId}`)).json()) as ModelDetail;
    assert.equal(detail.manifests.length, 1);
    assert.equal(detail.torrents.length, prepared.torrents.size);
  } finally {
    await ix?.stop();
    anvil.stop();
  }
});
