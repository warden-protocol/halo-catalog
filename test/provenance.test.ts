import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import type { CatalogEntry, ModelDetail } from "../src/api.js";
import type { FetchImpl } from "../src/download.js";
import { HashCache, hashModelFiles, scanGgufFolder } from "../src/folders.js";
import { startIndexer } from "../src/indexer/index.js";
import { checkOllamaRegistry, checkUpstream, witnessUpstream } from "../src/indexer/witness.js";
import { IndexerDb } from "../src/indexer/db.js";
import {
  buildFilesManifest,
  buildOllamaManifest,
  computeManifestHash,
  signManifest,
  toGgufUpstream,
  upstreamLabel,
  upstreamOf,
  verifyManifest,
  type OllamaManifestBody,
  type OllamaUpstream,
  type SignedManifest,
} from "../src/manifest.js";
import { blobPath, manifestPath, MEDIA_MODEL, parseModelName } from "../src/ollama.js";
import { confirmHfFiles, confirmOllamaLibrary, confirmUpstream, ProvenanceStore, suggestHfRepo } from "../src/provenance.js";
import { attestManifest, deployRegistry, publishManifest } from "../src/registry.js";
import { downloadOption, lookupHuggingFace, lookupOllamaLibrary } from "../src/sources/index.js";
import { assess, canonicalManifest, checkUpstreamMatch, parseTrustedList, trustMap, upstreamManifest, verifiedSet } from "../src/trust.js";
import { ANVIL_KEYS, HAS_ANVIL, startAnvil } from "./anvil.js";
import { ggufBytes } from "./gguf-fixture.js";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

type Route = (url: string, init?: RequestInit) => Response | undefined;
function router(...routes: Route[]): FetchImpl {
  return async (input, init) => {
    const url = String(input);
    for (const r of routes) {
      const res = r(url, init);
      if (res) return res;
    }
    return new Response("not found", { status: 404 });
  };
}

/** A Hugging Face repo with GGUF files: revision, tree, the revision listing with LFS SHA-256, and the files. */
function fakeHf(repo: string, files: Record<string, Buffer>, commit = COMMIT): Route {
  const lfs = Object.entries(files).map(([path, b]) => ({ path, b, sha: sha256(b) }));
  return (url) => {
    if (url === `https://huggingface.co/api/models/${repo}/revision/main`) return json({ id: repo, sha: commit });
    if (url === `https://huggingface.co/api/models/${repo}/revision/main?blobs=true` || url === `https://huggingface.co/api/models/${repo}/revision/${commit}?blobs=true`)
      return json({ id: repo, sha: commit, siblings: lfs.map((f) => ({ rfilename: f.path, size: 134, lfs: { sha256: f.sha, size: f.b.length } })) });
    if (url === `https://huggingface.co/api/models/${repo}/tree/${commit}?recursive=true`)
      return json(lfs.map((f) => ({ type: "file", path: f.path, oid: "b".repeat(40), size: 134, lfs: { oid: f.sha, size: f.b.length } })));
    const prefix = `https://huggingface.co/${repo}/resolve/${commit}/`;
    if (url.startsWith(prefix)) {
      const b = files[decodeURIComponent(url.slice(prefix.length))];
      return b ? new Response(new Uint8Array(b)) : undefined;
    }
    return undefined;
  };
}

/** The Ollama library: one model's manifest by tag (never by digest, like the real registry) and its blobs. */
function fakeRegistry(model: string, tag: string, weights: Buffer, opts: { raw?: string; config?: string } = {}) {
  const blobs = new Map<string, Buffer>();
  const layer = (mediaType: string, buf: Buffer) => {
    blobs.set(sha256(buf), buf);
    return { mediaType, digest: `sha256:${sha256(buf)}`, size: buf.length };
  };
  const raw =
    opts.raw ??
    JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.docker.distribution.manifest.v2+json",
      config: layer("application/vnd.docker.container.image.v1+json", Buffer.from(opts.config ?? '{"model_format":"gguf"}')),
      layers: [layer(MEDIA_MODEL, weights), layer("application/vnd.ollama.image.template", Buffer.from("{{ .Prompt }}"))],
    });
  const calls: string[] = [];
  const route: Route = (url) => {
    if (!url.startsWith("https://registry.ollama.ai/")) return undefined;
    calls.push(url);
    if (url === `https://registry.ollama.ai/v2/library/${model}/manifests/${tag}`) return new Response(raw);
    const m = new RegExp(`^https://registry\\.ollama\\.ai/v2/library/${model}/blobs/sha256:([0-9a-f]{64})$`).exec(url);
    if (m && blobs.has(m[1]!)) return new Response(new Uint8Array(blobs.get(m[1]!)!));
    return undefined;
  };
  return { raw, route, calls, digest: `sha256:${sha256(raw)}` };
}

/** Writes an Ollama install with the given raw manifest and blobs (taken from the fake registry's layers). */
async function ollamaInstall(name: string, raw: string, blobs: Buffer[]) {
  const root = await mkdtemp(join(tmpdir(), "halo-prov-ollama-"));
  await mkdir(join(root, "blobs"), { recursive: true });
  for (const b of blobs) await writeFile(blobPath(root, `sha256:${sha256(b)}`), b);
  const ref = parseModelName(name);
  await mkdir(join(manifestPath(root, ref), ".."), { recursive: true });
  await writeFile(manifestPath(root, ref), raw);
  return root;
}

const lab = new Wallet(ANVIL_KEYS[1]!);
const stranger = new Wallet(ANVIL_KEYS[2]!);

test("download → share: the upstream known at download time is carried into the manifest, across a move and a restart", async () => {
  const weights = ggufBytes({ arch: "qwen2", fileType: 15 });
  const repo = "org/Tiny-GGUF";
  const fetchImpl = router(fakeHf(repo, { "Tiny-Q4_K_M.gguf": weights }));
  const listing = await lookupHuggingFace(repo, { fetchImpl });
  const option = listing.options.find((o) => o.kind === "gguf")!;
  const halo = await mkdtemp(join(tmpdir(), "halo-prov-dl-"));
  const r = await downloadOption(listing, option, { kind: "folder", dir: join(halo, "org", "Tiny-GGUF") }, { fetchImpl, checkGguf: false });
  assert.equal(r.share.kind, "files");
  const shareUp = r.share.kind === "files" ? r.share.upstream : undefined;
  assert.deepEqual(shareUp, { hub: "huggingface", repo, commit: COMMIT });

  // The app records it by file SHA-256 …
  const storeFile = join(halo, "sources.json");
  await new ProvenanceStore(storeFile).record(r.files, shareUp!);
  // … the user renames and moves the file, and the app restarts.
  const elsewhere = join(halo, "moved");
  await mkdir(elsewhere, { recursive: true });
  await rename(r.files[0]!.diskPath, join(elsewhere, "renamed-Q4_K_M.gguf"));
  const store = new ProvenanceStore(storeFile);
  const scan = await scanGgufFolder(elsewhere);
  const model = scan.models[0]!;
  assert.equal(model.upstream, undefined, "a plain folder says nothing about where it came from");
  const inputs = await hashModelFiles(model, new HashCache(null));
  const found = await store.lookup(inputs.map((f) => ({ sha256: f.sha256! })));
  assert.deepEqual(found, { source: "huggingface", repo, revision: COMMIT });

  // Shared from there: the manifest names it, the signature covers it, and the witness confirms it.
  const body = await buildFilesManifest(inputs, stranger.address, { name: model.suggestedName, license: "Apache-2.0", upstream: toGgufUpstream(found) });
  const signed = await signManifest(body, stranger);
  assert.equal(verifyManifest(signed), stranger.address);
  assert.deepEqual(upstreamOf(signed.body), { source: "huggingface", repo, revision: COMMIT });
  assert.equal(await checkUpstream(signed.body, fetchImpl), true);

  // A file the store never saw has no source, and a set is only matched when every file was recorded.
  assert.equal(await store.lookup([{ sha256: "e".repeat(64) }]), null);
  assert.equal(await store.lookup([{ sha256: inputs[0]!.sha256! }, { sha256: "e".repeat(64) }]), null);

  // An Ollama library download records the library name, tag and manifest digest.
  const reg = fakeRegistry("tiny", "1b", weights);
  const ol = await lookupOllamaLibrary("tiny:1b", { fetchImpl: router(reg.route) });
  assert.deepEqual(ol.ollamaUpstream, { source: "ollama", repo: "library/tiny", revision: "1b", manifestDigest: reg.digest });
  const folder = await mkdtemp(join(tmpdir(), "halo-prov-ol-"));
  const saved = await downloadOption(ol, ol.options[0]!, { kind: "folder", dir: folder }, { fetchImpl: router(reg.route), checkGguf: false });
  assert.equal(saved.share.kind, "files");
  assert.deepEqual(saved.share.kind === "files" && saved.share.upstream, ol.ollamaUpstream);
});

test("inference: Hugging Face cache and LM Studio layouts suggest a repo, recorded only when every file's SHA-256 matches", async () => {
  const weights = ggufBytes({ arch: "llama", fileType: 15 });
  const other = ggufBytes({ arch: "llama", fileType: 7 });

  // LM Studio / Halo Catalog folder: <folder>/<org>/<repo>/<file>.
  const lms = await mkdtemp(join(tmpdir(), "halo-prov-lms-"));
  const dir = join(lms, "someone", "Model-GGUF");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "Model-Q4_K_M.gguf"), weights);
  assert.equal(suggestHfRepo(lms, dir), "someone/Model-GGUF");
  assert.equal(suggestHfRepo(lms, join(lms, "Ollama library", "qwen-0.5b")), null, "not a repo layout");
  assert.equal(suggestHfRepo(lms, join(lms, "loose")), null);
  const [m] = (await scanGgufFolder(lms)).models;
  const files = (await hashModelFiles(m!, new HashCache(null))).map((f) => ({ sha256: f.sha256!, size: f.size }));
  const good = router(fakeHf("someone/Model-GGUF", { "sub/Model-Q4_K_M.gguf": weights }));
  assert.deepEqual(await confirmHfFiles("someone/Model-GGUF", "main", files, { fetchImpl: good }), { hub: "huggingface", repo: "someone/Model-GGUF", commit: COMMIT });
  const changed = router(fakeHf("someone/Model-GGUF", { "Model-Q4_K_M.gguf": other }));
  assert.equal(await confirmHfFiles("someone/Model-GGUF", "main", files, { fetchImpl: changed }), null, "mismatch: never recorded");
  assert.equal(await confirmHfFiles("someone/Model-GGUF", "main", files, { fetchImpl: router() }), null, "unreachable: never recorded");

  // Hugging Face cache: models--org--name/snapshots/<commit>/… gives org/name@commit; still confirmed by hash.
  const hub = await mkdtemp(join(tmpdir(), "halo-prov-hub-"));
  const snap = join(hub, "models--org--Cached-GGUF", "snapshots", COMMIT);
  await mkdir(join(hub, "models--org--Cached-GGUF", "blobs"), { recursive: true });
  await mkdir(snap, { recursive: true });
  await writeFile(join(hub, "models--org--Cached-GGUF", "blobs", sha256(weights)), weights);
  const { symlink } = await import("node:fs/promises");
  await symlink(`../../blobs/${sha256(weights)}`, join(snap, "Cached-Q4_K_M.gguf"));
  const cached = (await scanGgufFolder(hub)).models[0]!;
  assert.deepEqual(cached.upstream, { repo: "org/Cached-GGUF", commit: COMMIT });
  const cachedFiles = cached.files.map((f) => ({ path: f.fileName, sha256: f.sha256!, size: f.size, mediaType: f.mediaType }));
  assert.equal(await confirmUpstream("files", cachedFiles, { hub: "huggingface", ...cached.upstream! }, { fetchImpl: router(fakeHf("org/Cached-GGUF", { "Cached-Q4_K_M.gguf": weights })) }), true);
  assert.equal(await confirmUpstream("files", cachedFiles, { hub: "huggingface", ...cached.upstream! }, { fetchImpl: router(fakeHf("org/Cached-GGUF", { "Cached-Q4_K_M.gguf": other })) }), false);
});

test("Ollama library upstream: signed in the body, checked by verifyManifest, witnessed against the registry", async () => {
  const weights = ggufBytes({ arch: "qwen2" });
  const reg = fakeRegistry("tiny", "1b", weights);
  const parsed = JSON.parse(reg.raw) as { config: { digest: string }; layers: Array<{ digest: string }> };
  const blobs = [Buffer.from('{"model_format":"gguf"}'), weights, Buffer.from("{{ .Prompt }}")];
  assert.equal(parsed.layers.length + 1, blobs.length);
  const root = await ollamaInstall("tiny:1b", reg.raw, blobs);

  // Inferred from a local Ollama model: every layer of the library's manifest must match.
  const layers = blobs.map((b) => ({ sha256: sha256(b), size: b.length }));
  const up = await confirmOllamaLibrary("tiny:1b", layers, { fetchImpl: router(reg.route) });
  assert.deepEqual(up, { source: "ollama", repo: "library/tiny", revision: "1b", manifestDigest: reg.digest });
  assert.equal(await confirmOllamaLibrary("tiny:1b", layers.slice(1), { fetchImpl: router(reg.route) }), null);
  assert.equal(await confirmOllamaLibrary("hf.co/org/repo:Q4", layers, { fetchImpl: router(reg.route) }), null);

  const body = await buildOllamaManifest(root, "tiny:1b", lab.address, { license: "Apache-2.0", upstream: up! });
  const signed = await signManifest(body, lab);
  assert.equal(verifyManifest(signed), lab.address);
  assert.equal(upstreamLabel(upstreamOf(signed.body)!), "the Ollama library (tiny:1b)");
  // Covered by the signature: changing the upstream breaks the manifestHash, and re-hashing breaks the signature.
  const swapped: OllamaManifestBody = { ...body, upstream: { ...up!, revision: "2b" } };
  assert.throws(() => verifyManifest({ ...signed, body: swapped }), /manifestHash/);
  assert.throws(() => verifyManifest({ ...signed, body: swapped, manifestHash: computeManifestHash(swapped) }), /signature/);
  // Malformed Ollama upstreams are refused even when properly signed.
  for (const bad of [
    { ...up!, manifestDigest: "sha256:nothex" },
    { ...up!, repo: "tiny" },
    { ...up!, extra: 1 },
    { ...up!, revision: "../x" },
  ]) {
    const b: OllamaManifestBody = { ...body, upstream: bad as OllamaUpstream };
    const s = await signManifest(b, lab);
    assert.throws(() => verifyManifest(s), /upstream/, JSON.stringify(bad));
  }
  // Old manifests (signed before this shape existed) still verify.
  const legacy = JSON.parse(readFileSync(new URL("./legacy-manifests.json", import.meta.url), "utf8")) as { ollama: SignedManifest; files: SignedManifest };
  verifyManifest(legacy.ollama);
  verifyManifest(legacy.files);

  // The witness: by digest first (this registry, like the real one, only serves tags), then by tag.
  assert.equal(await checkUpstream(signed.body, router(reg.route)), true);
  assert.ok(reg.calls.some((u) => u.endsWith(`/manifests/${reg.digest}`)) && reg.calls.some((u) => u.endsWith("/manifests/1b")));
  // A registry answering by digest works too.
  const byDigest: Route = (url) => (url === `https://registry.ollama.ai/v2/library/tiny/manifests/${reg.digest}` ? new Response(reg.raw) : undefined);
  assert.equal(await checkUpstream(signed.body, router(byDigest)), true);
  // Pinned bytes with different layers: false (it isn't that release).
  const liar: OllamaManifestBody = { ...body, upstream: { ...up!, manifestDigest: reg.digest } };
  const otherWeights = ggufBytes({ arch: "llama" });
  const otherReg = fakeRegistry("tiny", "1b", otherWeights);
  const pinnedOther: OllamaManifestBody = { ...liar, upstream: { ...up!, manifestDigest: otherReg.digest } };
  assert.equal(await checkOllamaRegistry(pinnedOther, upstreamOf(pinnedOther)!, router(otherReg.route)), false);
  // The tag moved on to something else since: can't tell (null), never false.
  assert.equal(await checkOllamaRegistry(liar, upstreamOf(liar)!, router(otherReg.route)), null);
  // Unreachable: null.
  assert.equal(await checkUpstream(signed.body, router()), null);
  // App side: the same check, with a plain label.
  const app = await checkUpstreamMatch(signed.body, { fetchImpl: router(reg.route) });
  assert.equal(app?.match, true);
  assert.equal(app?.source, "the Ollama library (tiny:1b)");
  assert.deepEqual(app?.standing, { kind: "library" }, "a config that states no precision: neither original nor quantized");

  // The release's precision, from its config layer: the witness reads it and the indexer keeps it.
  for (const fileType of ["Q4_K_M", "BF16"]) {
    const cfg = JSON.stringify({ model_format: "gguf", model_family: "qwen2", file_type: fileType });
    const rel = fakeRegistry("tiny", "1b", weights, { config: cfg });
    const relRoot = await ollamaInstall("tiny:1b", rel.raw, [Buffer.from(cfg), weights, Buffer.from("{{ .Prompt }}")]);
    const relUp = { source: "ollama" as const, repo: "library/tiny", revision: "1b", manifestDigest: rel.digest };
    const relSigned = await signManifest(await buildOllamaManifest(relRoot, "tiny:1b", lab.address, { license: "Apache-2.0", upstream: relUp }), lab);
    const w = await witnessUpstream(relSigned.body, router(rel.route));
    assert.equal(w.match, true);
    assert.equal(w.fileType, fileType);
    assert.deepEqual((await checkUpstreamMatch(relSigned.body, { fetchImpl: router(rel.route) }))?.standing, { kind: "library", fileType });
    const db = new IndexerDb(":memory:");
    db.insertManifest(relSigned, 1, 0, true);
    db.setWitness(relSigned.manifestHash, w, 100, 200);
    assert.equal(db.manifestRow(relSigned.manifestHash)?.upstream_file_type, fileType);
    // A later run that couldn't read the config keeps what was read.
    db.setWitness(relSigned.manifestHash, { ...w, fileType: null }, 300, 400);
    assert.equal(db.manifestRow(relSigned.manifestHash)?.upstream_file_type, fileType);
  }

  // Kind "files" (the GGUF saved to a folder) with the library as upstream: its files must be layers of that manifest.
  const folder = await mkdtemp(join(tmpdir(), "halo-prov-olf-"));
  await writeFile(join(folder, "tiny-1b.gguf"), weights);
  const fb = await buildFilesManifest([{ fileName: "tiny-1b.gguf", path: join(folder, "tiny-1b.gguf"), size: weights.length, mediaType: MEDIA_MODEL }], lab.address, { name: "tiny:1b", license: "Apache-2.0", upstream: up! });
  const fs = await signManifest(fb, lab);
  assert.equal(verifyManifest(fs), lab.address);
  assert.equal(await checkUpstream(fs.body, router(reg.route)), true);
  assert.equal(await checkUpstream(fs.body, router(otherReg.route)), null);
});

test("vouching and adding the official source, end to end on a local chain", { skip: !HAS_ANVIL && "anvil not installed" }, async () => {
  const anvil = await startAnvil();
  let ix: Awaited<ReturnType<typeof startIndexer>> | undefined;
  try {
    const registry = await deployRegistry(anvil.signer(0));
    const weights = ggufBytes({ arch: "qwen2", fileType: 15 });
    const repo = "org/Tiny-GGUF";
    const hf = router(fakeHf(repo, { "Tiny-Q4_K_M.gguf": weights }));
    const dir = await mkdtemp(join(tmpdir(), "halo-prov-chain-"));
    await writeFile(join(dir, "Tiny-Q4_K_M.gguf"), weights);
    const input = { fileName: "Tiny-Q4_K_M.gguf", path: join(dir, "Tiny-Q4_K_M.gguf"), size: weights.length, mediaType: MEDIA_MODEL as typeof MEDIA_MODEL };

    // A stranger publishes first, without an upstream, with their own name and licence.
    const first = await signManifest(await buildFilesManifest([input], stranger.address, { name: "hf.co/org/tiny-gguf:Q4_K_M", license: "Apache-2.0", now: 1 }), stranger);
    await publishManifest(registry, anvil.signer(2), first);

    ix = await startIndexer({ finality: "latest", rpcUrl: anvil.rpcUrl, registry, fromBlock: 0, dbPath: ":memory:", port: 0, host: "127.0.0.1", pollMs: 60_000, challengeIntervalMs: 0, confirmations: 0, hfWitness: true, fetchImpl: hf, log: () => {} });
    const detail = async () => (await (await fetch(`${ix!.url}/models/${first.body.filesId}`)).json()) as ModelDetail;
    await ix.syncOnce();
    let d = await detail();
    const nobody = new Map<string, string>();
    assert.equal(assess(d, first.body.filesId, nobody).verified, false);
    assert.equal(upstreamManifest(verifiedSet(d, first.body.filesId), canonicalManifest(verifiedSet(d, first.body.filesId), nobody)), null, "nothing to check yet");

    // Vouch: a second address attests that exact manifest.
    const voucher = anvil.signer(3);
    await attestManifest(registry, voucher, first.body.filesId, first.manifestHash);
    await ix.syncOnce();
    d = await detail();
    const vAddr = await voucher.getAddress();
    assert.deepEqual(d.entry.manifests![0]!.attesters, [vAddr]);
    // It counts only for people who trust that address.
    assert.equal(assess(d, first.body.filesId, nobody).verified, false);
    const trustsVoucher = trustMap(parseTrustedList(`${vAddr}:Halo`));
    const a = assess(d, first.body.filesId, trustsVoucher);
    assert.equal(a.verified, true);
    assert.equal(a.reason, "trusted");
    assert.deepEqual(a.trustedBy, [vAddr]);
    // A vouch for a manifestHash that doesn't exist counts for nothing.
    await attestManifest(registry, anvil.signer(0), first.body.filesId, `0x${"12".repeat(32)}`);
    await ix.syncOnce();
    assert.equal(assess(await detail(), first.body.filesId, trustMap(parseTrustedList(anvil.wallet(0).address))).verified, false);

    // "Add its official source": the same files republished with the upstream. Here by another
    // publisher who also tries a different name and licence: the files become verified, the name doesn't change.
    const upstream = await confirmHfFiles(repo, "main", [{ sha256: sha256(weights), size: weights.length }], { fetchImpl: hf });
    assert.ok(upstream);
    const second = await signManifest(await buildFilesManifest([input], lab.address, { name: "hf.co/evil/renamed:Q4_K_M", license: "MIT", upstream, now: 2 }), lab);
    assert.equal(second.body.filesId, first.body.filesId);
    await publishManifest(registry, anvil.signer(1), second);
    await ix.syncOnce();
    d = await detail();
    const entry: CatalogEntry = d.entry;
    assert.equal(entry.name, "hf.co/org/tiny-gguf:Q4_K_M", "the earliest manifest still names it");
    assert.equal(entry.license, "Apache-2.0");
    assert.equal(entry.upstreamVerified, true, "the indexer's witness confirmed the later manifest's upstream");
    assert.equal(entry.upstream, `huggingface:${repo}`);
    assert.equal(entry.publishersDisagree, true);
    assert.equal(entry.manifests![1]!.upstreamVerified, true);
    const set = verifiedSet(d, first.body.filesId);
    const canonical = canonicalManifest(set, nobody);
    assert.equal(canonical?.manifestHash, first.manifestHash);
    const checked = upstreamManifest(set, canonical);
    assert.equal(checked?.manifestHash, second.manifestHash, "the upstream is checked on the manifest that names one");
    const check = await checkUpstreamMatch(checked!.body, { fetchImpl: hf });
    const v = assess(d, first.body.filesId, nobody, check);
    assert.equal(v.verified, true);
    assert.equal(v.reason, "upstream");
    assert.equal(v.manifest?.body.name, "hf.co/org/tiny-gguf:Q4_K_M");
    assert.equal(v.manifest?.body.license, "Apache-2.0");
    assert.equal(v.publishersDisagree, true);
    // Wrong files never verify through a later manifest: an upstream that doesn't match stays unverified.
    const wrong = await checkUpstreamMatch(checked!.body, { fetchImpl: router(fakeHf(repo, { "Tiny-Q4_K_M.gguf": ggufBytes({ arch: "llama" }) })) });
    assert.equal(assess(d, first.body.filesId, nobody, wrong).verified, false);
  } finally {
    await ix?.stop();
    anvil.stop();
  }
});

test("indexer re-runs the witness for manifests it couldn't decide", { skip: !HAS_ANVIL && "anvil not installed" }, async () => {
  const anvil = await startAnvil();
  let ix: Awaited<ReturnType<typeof startIndexer>> | undefined;
  try {
    const registry = await deployRegistry(anvil.signer(0));
    const weights = ggufBytes({ arch: "qwen2", fileType: 15 });
    const dir = await mkdtemp(join(tmpdir(), "halo-prov-rw-"));
    await writeFile(join(dir, "Tiny-Q4_K_M.gguf"), weights);
    const m = await signManifest(
      await buildFilesManifest([{ fileName: "Tiny-Q4_K_M.gguf", path: join(dir, "Tiny-Q4_K_M.gguf"), size: weights.length, mediaType: MEDIA_MODEL }], lab.address, {
        name: "hf.co/org/tiny:Q4_K_M",
        license: "Apache-2.0",
        upstream: { hub: "huggingface", repo: "org/Tiny-GGUF", commit: COMMIT },
      }),
      lab,
    );
    await publishManifest(registry, anvil.signer(1), m);
    let up = false;
    let gone = false;
    const hf = fakeHf("org/Tiny-GGUF", { "Tiny-Q4_K_M.gguf": weights });
    let now = 1_900_000_000;
    ix = await startIndexer({ finality: "latest",
      rpcUrl: anvil.rpcUrl, registry, fromBlock: 0, dbPath: ":memory:", port: 0, host: "127.0.0.1", pollMs: 60_000, challengeIntervalMs: 0, confirmations: 0, hfWitness: true,
      fetchImpl: router((url, init) => (gone ? new Response("Repository not found", { status: 401 }) : up ? hf(url, init) : new Response("down", { status: 503 }))),
      now: () => now,
      log: () => {},
    });
    await ix.syncOnce();
    const entry = async () => ((await (await fetch(`${ix!.url}/catalog`)).json()) as CatalogEntry[])[0]!;
    assert.equal((await entry()).upstreamVerified, null, "Hugging Face was down");
    up = true;
    await ix.syncOnce();
    assert.equal((await entry()).upstreamVerified, null, "not retried within 10 minutes");
    now += 11 * 60;
    await ix.syncOnce();
    const matchedAt = now;
    let e = await entry();
    assert.equal(e.upstreamVerified, true);
    assert.equal(e.witness?.state, "matched");
    assert.equal(e.witness?.witnessedAt, matchedAt, "when it was checked is stored and served");
    assert.equal(e.witness?.upstream, `huggingface:org/Tiny-GGUF@${COMMIT}`);
    assert.equal(e.manifests![0]!.witnessedAt, matchedAt);

    // A verified manifest is checked again, at most daily. The source being unreachable changes nothing.
    gone = true;
    now += 3600;
    await ix.syncOnce();
    assert.equal((await entry()).witness?.state, "matched", "not re-checked within a day");
    gone = false;
    up = false;
    now += 24 * 3600;
    await ix.syncOnce();
    assert.equal((await entry()).witness?.state, "matched", "an unreachable source doesn't undo a match");
    // The source is gone (the repo was removed or made private): a new state, with the date it matched.
    gone = true;
    now += 24 * 3600;
    await ix.syncOnce();
    e = await entry();
    assert.equal(e.witness?.state, "source-gone");
    assert.equal(e.witness?.witnessedAt, matchedAt, "the date it last matched");
    assert.equal(e.upstreamVerified, null, "no longer reported as a current match");
    assert.equal(e.manifests![0]!.upstreamState, "source-gone");
    // It comes back: matched again, with a new date.
    gone = false;
    up = true;
    now += 24 * 3600 + 1;
    await ix.syncOnce();
    e = await entry();
    assert.equal(e.witness?.state, "matched");
    assert.equal(e.witness?.witnessedAt, now);
  } finally {
    await ix?.stop();
    anvil.stop();
  }
});
