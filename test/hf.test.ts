import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import { downloadHfFile, downloadHfModel, ggufFilesFromTree, hfResolveUrl, listHfGguf, parseHfRef, type FetchImpl } from "../src/hf.js";
import { checkUpstream } from "../src/indexer/witness.js";
import { buildFilesManifest, signManifest, verifyManifest } from "../src/manifest.js";
import { listLocalModels, manifestPath, MEDIA_MODEL, parseModelName, parseOllamaManifest } from "../src/ollama.js";
import { ggufBytes } from "./gguf-fixture.js";
import { createHash } from "node:crypto";

const REPO = "bartowski/Tiny-GGUF";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** A fake huggingface.co: revision lookup, a paged tree, and resolve downloads with Range support. */
function fakeHf(files: Record<string, Buffer>, opts: { corrupt?: string; ignoreRange?: boolean } = {}) {
  const calls: string[] = [];
  const tree = [
    { type: "directory", path: "sub", oid: "x", size: 0 },
    { type: "file", path: "README.md", oid: "y", size: 10 },
    ...Object.entries(files).map(([path, buf]) => ({ type: "file", path, oid: "z", size: 134, lfs: { oid: sha(buf), size: buf.length, pointerSize: 134 } })),
  ];
  const half = Math.ceil(tree.length / 2);
  const fetchImpl: FetchImpl = async (input, init) => {
    const url = String(input);
    calls.push(url);
    const json = (body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...headers } });
    if (url === `https://huggingface.co/api/models/${REPO}/revision/main`) return json({ id: REPO, sha: COMMIT });
    if (url === `https://huggingface.co/api/models/${REPO}/revision/${COMMIT}?blobs=true`) {
      return json({ siblings: tree.filter((e) => "lfs" in e).map((e) => ({ rfilename: e.path, lfs: { sha256: (e as { lfs: { oid: string } }).lfs.oid } })) });
    }
    if (url === `https://huggingface.co/api/models/${REPO}/tree/${COMMIT}?recursive=true`) {
      return json(tree.slice(0, half), { link: `<https://huggingface.co/api/models/${REPO}/tree/${COMMIT}?recursive=true&cursor=abc>; rel="next"` });
    }
    if (url === `https://huggingface.co/api/models/${REPO}/tree/${COMMIT}?recursive=true&cursor=abc`) return json(tree.slice(half));
    const prefix = `https://huggingface.co/${REPO}/resolve/${COMMIT}/`;
    if (url.startsWith(prefix)) {
      const path = decodeURIComponent(url.slice(prefix.length));
      let buf = files[path];
      if (!buf) return new Response("no", { status: 404 });
      if (opts.corrupt === path) {
        buf = Buffer.from(buf);
        buf[buf.length - 1]! ^= 0xff;
      }
      const range = new Headers(init?.headers).get("range");
      const m = range && !opts.ignoreRange ? /^bytes=(\d+)-$/.exec(range) : null;
      if (m) return new Response(new Uint8Array(buf.subarray(Number(m[1]))), { status: 206 });
      return new Response(new Uint8Array(buf), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, calls };
}

test("hf: parses repo names and links", () => {
  assert.deepEqual(parseHfRef("bartowski/Tiny-GGUF"), { repo: "bartowski/Tiny-GGUF", revision: "main" });
  assert.deepEqual(parseHfRef("bartowski/Tiny-GGUF@v1.0"), { repo: "bartowski/Tiny-GGUF", revision: "v1.0" });
  assert.deepEqual(parseHfRef("https://huggingface.co/bartowski/Tiny-GGUF"), { repo: "bartowski/Tiny-GGUF", revision: "main" });
  assert.deepEqual(parseHfRef("hf.co/bartowski/Tiny-GGUF/tree/dev/"), { repo: "bartowski/Tiny-GGUF", revision: "dev" });
  assert.deepEqual(parseHfRef(`https://huggingface.co/bartowski/Tiny-GGUF/blob/${COMMIT}/Tiny-Q4_K_M.gguf?download=true`), {
    repo: "bartowski/Tiny-GGUF",
    revision: COMMIT,
    file: "Tiny-Q4_K_M.gguf",
  });
  assert.throws(() => parseHfRef("just-a-name"), /Hugging Face/);
  assert.throws(() => parseHfRef("../../etc/passwd"));
  assert.throws(() => parseHfRef("a/b@../../x"), /revision/);
});

test("hf: tree parsing keeps only LFS .gguf files with a sha256", () => {
  const files = ggufFilesFromTree([
    { type: "file", path: "a.gguf", lfs: { oid: "A".repeat(64), size: 10 } },
    { type: "file", path: "b.gguf", size: 10 }, // not LFS: no sha256 to check against
    { type: "file", path: "c.safetensors", lfs: { oid: "c".repeat(64), size: 10 } },
    { type: "directory", path: "d.gguf" },
    { type: "file", path: "Q8/e.gguf", lfs: { oid: "e".repeat(64), size: 5 } },
  ]);
  assert.deepEqual(files, [
    { path: "a.gguf", fileName: "a.gguf", size: 10, sha256: "a".repeat(64) },
    { path: "Q8/e.gguf", fileName: "e.gguf", size: 5, sha256: "e".repeat(64) },
  ]);
});

test("hf: lists a repo's GGUF models at a pinned commit (paged tree, split sets, projectors)", async () => {
  const files = {
    "Tiny-Q4_K_M.gguf": ggufBytes({ fileType: 15 }),
    "Tiny-Q8_0.gguf": ggufBytes({ fileType: 7 }),
    "mmproj-Tiny-f16.gguf": ggufBytes({ kind: "mmproj", arch: "clip" }),
    "Big/Tiny-BF16-00001-of-00002.gguf": ggufBytes({ split: { no: 0, count: 2 } }),
    "Big/Tiny-BF16-00002-of-00002.gguf": ggufBytes({ split: { no: 1, count: 2 } }),
    "Broken/X-00001-of-00003.gguf": ggufBytes(),
  };
  const hf = fakeHf(files);
  const listing = await listHfGguf(parseHfRef(REPO), hf.fetchImpl);
  assert.equal(listing.commit, COMMIT);
  assert.deepEqual(listing.upstream, { hub: "huggingface", repo: REPO, commit: COMMIT });
  assert.deepEqual(
    listing.models.map((m) => [m.id, m.suggestedName, m.files.length, m.split]),
    [
      ["Tiny-Q4_K_M.gguf", `hf.co/${REPO}:Q4_K_M`, 2, false],
      ["Tiny-Q8_0.gguf", `hf.co/${REPO}:Q8_0`, 2, false],
      ["Big/Tiny-BF16-00001-of-00002.gguf", `hf.co/${REPO}:BF16`, 2, true],
    ],
  );
  assert.deepEqual(listing.incomplete, ["Broken/X"]);
  assert.equal(listing.models[0]!.files[0]!.sha256, sha(files["Tiny-Q4_K_M.gguf"]));
  assert.ok(hf.calls.some((c) => c.includes("cursor=abc")), "followed the next page");
});

test("hf: download verifies the SHA-256, resumes a partial file, and deletes a bad one", async () => {
  const good = ggufBytes({ dataBytes: 200_000 });
  const files = { "Tiny-Q4_K_M.gguf": good };
  const file = { path: "Tiny-Q4_K_M.gguf", size: good.length, sha256: sha(good) };
  const dir = await mkdtemp(join(tmpdir(), "halo-hfdl-"));

  // Resume: half the file is already there.
  await writeFile(join(dir, `sha256-${file.sha256}.part`), good.subarray(0, 100_000));
  const hf = fakeHf(files);
  const seen: number[] = [];
  const path = await downloadHfFile(REPO, COMMIT, file, dir, { fetchImpl: hf.fetchImpl, onProgress: (n) => seen.push(n) });
  assert.deepEqual(await readFile(path), good);
  assert.ok(seen[0]! > 100_000, "progress continues from the resumed bytes");
  assert.equal(hf.calls.at(-1), hfResolveUrl(REPO, COMMIT, file.path));

  // Server that ignores Range: restart cleanly.
  const dir2 = await mkdtemp(join(tmpdir(), "halo-hfdl-"));
  await writeFile(join(dir2, `sha256-${file.sha256}.part`), Buffer.alloc(100_000, 1));
  assert.deepEqual(await readFile(await downloadHfFile(REPO, COMMIT, file, dir2, { fetchImpl: fakeHf(files, { ignoreRange: true }).fetchImpl })), good);

  // Tampered bytes: refused and deleted.
  const dir3 = await mkdtemp(join(tmpdir(), "halo-hfdl-"));
  await assert.rejects(downloadHfFile(REPO, COMMIT, file, dir3, { fetchImpl: fakeHf(files, { corrupt: file.path }).fetchImpl }), /fingerprint/);
  assert.deepEqual(await readdir(dir3), []);
});

test("hf: downloads a model and installs it into Ollama (Ollama not running), or into a folder", async () => {
  const files = { "Tiny-Q4_K_M.gguf": ggufBytes({ arch: "llama", fileType: 15, tensors: [[3_000_000, 1000]] }) };
  const hf = fakeHf(files);
  const listing = await listHfGguf(parseHfRef(REPO), hf.fetchImpl);
  const root = await mkdtemp(join(tmpdir(), "halo-hfollama-"));
  const r = await downloadHfModel(listing, listing.models[0]!, { kind: "ollama", root }, { fetchImpl: hf.fetchImpl });
  assert.equal(r.where, `hf.co/${REPO}:Q4_K_M`);
  assert.equal(r.runCommand, `ollama run hf.co/${REPO}:Q4_K_M`);
  assert.deepEqual((await listLocalModels(root)).map((m) => m.name), [`hf.co/${REPO}:Q4_K_M`]);
  const manifest = parseOllamaManifest(await readFile(manifestPath(root, parseModelName(r.where)), "utf8"));
  assert.deepEqual(manifest.layers.map((l) => l.mediaType), [MEDIA_MODEL]);
  assert.equal(r.config?.model_type, "3B");
  assert.deepEqual(await readdir(join(root, ".halo-staging")), [], "moved out of staging");

  // Then it can be shared with the upstream recorded, and the files are where we said.
  const signer = Wallet.createRandom();
  const body = await buildFilesManifest(
    r.files.map((f) => ({ fileName: f.fileName, path: f.path, size: f.size, mediaType: MEDIA_MODEL, sha256: f.sha256 })),
    signer.address,
    { name: r.where, license: "llama3.2", upstream: listing.upstream },
  );
  const signed = await signManifest(body, signer);
  assert.equal(verifyManifest(signed), signer.address);
  assert.equal(await checkUpstream(signed.body, hf.fetchImpl), true);

  const folder = await mkdtemp(join(tmpdir(), "halo-hffolder-"));
  const f = await downloadHfModel(listing, listing.models[0]!, { kind: "folder", dir: folder }, { fetchImpl: hf.fetchImpl });
  assert.equal(f.where, folder);
  assert.deepEqual((await readdir(folder)).filter((n) => !n.startsWith(".")), ["Tiny-Q4_K_M.gguf"]);
  assert.deepEqual(await readFile(join(folder, "Tiny-Q4_K_M.gguf")), files["Tiny-Q4_K_M.gguf"]);
});

test("witness: a files manifest is verified only if every file is in the repo at that commit", async () => {
  const a = ggufBytes();
  const b = ggufBytes({ kind: "mmproj", arch: "clip" });
  const hf = fakeHf({ "a.gguf": a });
  const signer = Wallet.createRandom();
  const dir = await mkdtemp(join(tmpdir(), "halo-wit-"));
  await writeFile(join(dir, "a.gguf"), a);
  await writeFile(join(dir, "mmproj-b.gguf"), b);
  const upstream = { hub: "huggingface" as const, repo: REPO, commit: COMMIT };
  const one = await buildFilesManifest([{ fileName: "a.gguf", path: join(dir, "a.gguf"), size: a.length, mediaType: MEDIA_MODEL }], signer.address, { name: "a:latest", license: "MIT", upstream });
  assert.equal(await checkUpstream(one, hf.fetchImpl), true);
  const two = await buildFilesManifest(
    [
      { fileName: "a.gguf", path: join(dir, "a.gguf"), size: a.length, mediaType: MEDIA_MODEL },
      { fileName: "mmproj-b.gguf", path: join(dir, "mmproj-b.gguf"), size: b.length, mediaType: "application/vnd.ollama.image.projector" },
    ],
    signer.address,
    { name: "a:latest", license: "MIT", upstream },
  );
  assert.equal(await checkUpstream(two, hf.fetchImpl), false, "the projector is not from that repo");
  assert.equal(await checkUpstream({ ...one, upstream: undefined }, hf.fetchImpl), null);
});
