import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { Wallet } from "ethers";
import { prepareRepoModel } from "../src/commands/publish.js";
import { MAGNET_HELPERS } from "../src/indexer/page.js";
import { buildEntry } from "../src/indexer/views.js";
import { witnessUpstream, type FetchImpl } from "../src/indexer/witness.js";
import { isLicensePath, licensePathsFirst, licenseTerms } from "../src/license.js";
import { verifyManifest, type RepoFileInput } from "../src/manifest.js";
import { sourceLicenseFile } from "../src/sources/licensetext.js";
import { FakeChain, filesManifest, makeIndexer } from "./fake-chain.js";
import { sha256, tinyRepoFiles, writeTree } from "./repo-fixture.js";

const w = Wallet.createRandom();
const hex = (s: string) => createHash("sha256").update(s).digest("hex");
const REPO = "SomeOrg/Real-GGUF";
const COMMIT = "81a0b3d826fcfb27cdc3a04ee91df94218a451d7";
const WEIGHTS = hex("weights");
const LICENSE_TEXT = "Apache License\nVersion 2.0, January 2004\n";
const NOTICE_TEXT = "Copyright someone\n";

test("licence terms are read from the identifier alone, and never guessed open", () => {
  const cases: Array<[string, string]> = [
    ["Apache-2.0", "open"], ["apache-2.0", "open"], ["MIT", "open"], ["bsd-3-clause", "open"], ["cc-by-4.0", "open"], ["cc0-1.0", "open"],
    ["llama3.2", "conditions"], ["Llama 3.1 Community License", "conditions"], ["gemma", "conditions"], ["openrail", "conditions"], ["agpl-3.0", "conditions"], ["cc-by-sa-4.0", "conditions"], ["Tongyi Qianwen LICENSE", "conditions"],
    ["cc-by-nc-4.0", "noncommercial"], ["CC-BY-NC-SA-4.0", "noncommercial"], ["mrl", "noncommercial"], ["research-only", "noncommercial"], ["flux-1-dev-non-commercial-license", "noncommercial"],
    ["other", "unknown"], ["", "unknown"], ["my custom licence", "unknown"], ["apache-2.0 but not really", "unknown"], ["mit-ish", "unknown"],
  ];
  for (const [license, want] of cases) assert.equal(licenseTerms(license), want, license);
});

test("licence files of a repo: top level only, the main one first", () => {
  for (const p of ["LICENSE", "LICENSE.md", "LICENCE.txt", "license", "LICENSE-APACHE", "COPYING", "NOTICE", "USE_POLICY.md"]) assert.ok(isLicensePath(p), p);
  for (const p of ["sub/LICENSE", "README.md", "licensed.txt", "license_plate.json", "config.json", "unlicense.py"]) assert.ok(!isLicensePath(p), p);
  assert.deepEqual(licensePathsFirst(["NOTICE", "USE_POLICY.md", "LICENSE.md", "README.md", "LICENSE-MIT"]), ["LICENSE.md", "LICENSE-MIT", "NOTICE", "USE_POLICY.md"]);
});

test("a manifest can pin the licence text by hash; a hybrid torrent reference names both SHA-256 values or neither", async () => {
  const file = { path: "m.gguf", size: 300_000, sha256: WEIGHTS };
  const pinned = { sha256: hex(LICENSE_TEXT), size: LICENSE_TEXT.length };
  const ok = await filesManifest(w, { name: "pinned", files: [file], extra: { licenseFile: pinned } });
  assert.equal(verifyManifest(ok), w.address);
  assert.deepEqual(ok.body.licenseFile, pinned);
  // The hash is part of what is signed.
  const other = await filesManifest(w, { name: "pinned", files: [file], extra: { licenseFile: { ...pinned, sha256: hex("another text") } } });
  assert.notEqual(other.manifestHash, ok.manifestHash);
  for (const bad of [{ sha256: "xyz", size: 10 }, { sha256: pinned.sha256, size: 0 }, { sha256: pinned.sha256, size: 2 * 1024 * 1024 }, { sha256: pinned.sha256, size: 10, path: "LICENSE" }, "apache", null]) {
    assert.throws(() => verifyManifest({ ...ok, body: { ...ok.body, licenseFile: bad as never } }), /licence file/, JSON.stringify(bad));
  }

  // The version says which fields may be there.
  assert.equal(ok.body.version, 2);
  assert.throws(() => verifyManifest({ ...ok, body: { ...ok.body, version: 1 as never } }), /unexpected manifest field "licenseFile"/);
  const plain = await filesManifest(w, { name: "plain", files: [file] });
  assert.equal(plain.body.version, 1, "a manifest that uses no new field is written as before");
  const { signManifest: sign } = await import("../src/manifest.js");
  assert.throws(() => verifyManifest({ ...plain, body: { ...plain.body, version: 3 as never } }), /unsupported manifest version/);
  const needless = await sign({ ...plain.body, version: 2 }, w);
  assert.throws(() => verifyManifest(needless), /must be version 1/);

  const root = hex("root");
  const v2 = hex("v2");
  const ref = { infohash: "ab".repeat(20), pieceLength: 262144 };
  const hybrid = await filesManifest(w, { name: "hybrid", files: [{ ...file, torrent: { ...ref, infohashV2: v2, piecesRoot: root } }] });
  assert.equal(verifyManifest(hybrid), w.address);
  assert.equal(hybrid.body.version, 2);
  assert.throws(() => verifyManifest({ ...hybrid, body: { ...hybrid.body, version: 1 as never } }), /unexpected torrent field/);
  const cases: Array<Record<string, unknown>> = [
    { ...ref, piecesRoot: root }, // one without the other
    { ...ref, infohashV2: v2 },
    { ...ref, infohashV2: v2, piecesRoot: "zz" },
    { ...ref, infohashV2: v2.toUpperCase(), piecesRoot: root },
    { ...ref, pieceLength: 300_000, infohashV2: v2, piecesRoot: root }, // not a power of two
    { ...ref, pieceLength: 8192, infohashV2: v2, piecesRoot: root }, // smaller than a block
    { ...ref, infohashV2: v2, piecesRoot: root, extra: 1 },
  ];
  for (const torrent of cases) {
    const m = await filesManifest(w, { name: "hybrid", files: [{ ...file, torrent }] });
    assert.throws(() => verifyManifest(m), /torrent/, JSON.stringify(torrent));
  }
});

test("a repository listing pins its own LICENSE, and only one of its own licence files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "halo-lic-"));
  const files = tinyRepoFiles();
  await writeTree(dir, files);
  const inputs: RepoFileInput[] = Object.entries(files).map(([path, b]) => ({ path, diskPath: join(dir, path), size: b.length }));
  const prepared = await prepareRepoModel(inputs, w, { name: "Org/Tiny", license: "apache-2.0", linkDir: join(dir, ".links") });
  const body = prepared.signed.body;
  assert.deepEqual(body.licenseFile, { sha256: sha256(files["LICENSE"]!), size: files["LICENSE"]!.length });
  assert.equal(verifyManifest(prepared.signed), w.address);
  // Every file's torrent is a hybrid one, with its root in the manifest.
  for (const f of body.files) assert.match(f.torrent?.piecesRoot ?? "", /^[0-9a-f]{64}$/, f.path);
  // Naming a file that isn't a licence file of the listing is refused (re-signed, so only that rule can object).
  const config = body.files.find((f) => f.path === "config.json")!;
  const { signManifest } = await import("../src/manifest.js");
  const wrong = await signManifest({ ...body, licenseFile: { sha256: config.sha256, size: config.size } }, w);
  assert.throws(() => verifyManifest(wrong), /not one of the listing's licence files/);
  const foreign = await signManifest({ ...body, licenseFile: { sha256: hex("elsewhere"), size: 5 } }, w);
  assert.throws(() => verifyManifest(foreign), /not one of the listing's licence files/);
});

/** A Hugging Face repo with the weights, a LICENSE and a NOTICE at the pinned commit. */
function hf(opts: { license?: string | null; down?: boolean } = {}): { fetchImpl: FetchImpl; calls: string[] } {
  const calls: string[] = [];
  const text = opts.license === undefined ? LICENSE_TEXT : opts.license;
  const siblings = [
    { rfilename: "real-Q4_K_M.gguf", size: 300_000, lfs: { sha256: WEIGHTS, size: 300_000 } },
    { rfilename: "README.md", size: 10 },
    { rfilename: "NOTICE", size: NOTICE_TEXT.length },
    ...(text === null ? [] : [{ rfilename: "LICENSE", size: text.length }]),
  ];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    if (url.startsWith(`https://huggingface.co/api/models/${REPO}/revision/${COMMIT}`)) return new Response(JSON.stringify({ siblings, cardData: { license: "apache-2.0" } }), { status: 200 });
    if (opts.down) return new Response("busy", { status: 503 });
    if (url === `https://huggingface.co/${REPO}/resolve/${COMMIT}/LICENSE` && text !== null) return new Response(text, { status: 200 });
    if (url === `https://huggingface.co/${REPO}/resolve/${COMMIT}/NOTICE`) return new Response(NOTICE_TEXT, { status: 200 });
    return new Response("not found", { status: 404 });
  }) as FetchImpl;
  return { fetchImpl, calls };
}

test("the source's licence text is found by its file name and pinned by hash; nothing is pinned when there is none", async () => {
  const up = { source: "huggingface" as const, repo: REPO, revision: COMMIT };
  assert.deepEqual(await sourceLicenseFile(up, { fetchImpl: hf().fetchImpl }), { sha256: hex(LICENSE_TEXT), size: LICENSE_TEXT.length, path: "LICENSE" });
  // No LICENSE: the NOTICE is the only licence file.
  assert.equal((await sourceLicenseFile(up, { fetchImpl: hf({ license: null }).fetchImpl }))?.path, "NOTICE");
  assert.equal(await sourceLicenseFile(up, { fetchImpl: hf({ down: true }).fetchImpl }), null);
  assert.equal(await sourceLicenseFile({ ...up, revision: "main" }, { fetchImpl: hf().fetchImpl }), null, "only a pinned commit");
  assert.equal(await sourceLicenseFile(up, { fetchImpl: (async () => new Response("no", { status: 404 })) as FetchImpl }), null);
  // Too large to be a licence text.
  assert.equal(await sourceLicenseFile(up, { fetchImpl: hf({ license: "x".repeat(1024 * 1024 + 1) }).fetchImpl }), null);
});

test("the witness says whether a pinned licence text is a licence file of the source, and the indexer reports it", async () => {
  const upstream = { hub: "huggingface", repo: REPO, commit: COMMIT };
  const file = { path: "real-Q4_K_M.gguf", size: 300_000, sha256: WEIGHTS };
  const same = await filesManifest(w, { name: "same", files: [file], upstream, extra: { licenseFile: { sha256: hex(LICENSE_TEXT), size: LICENSE_TEXT.length } } });
  const notice = await filesManifest(w, { name: "notice", files: [file], upstream, extra: { licenseFile: { sha256: hex(NOTICE_TEXT), size: NOTICE_TEXT.length } } });
  const madeUp = await filesManifest(w, { name: "made-up", files: [file], upstream, extra: { licenseFile: { sha256: hex("anything goes"), size: 13 } } });
  const none = await filesManifest(w, { name: "none", files: [file], upstream });
  assert.deepEqual(await witnessUpstream(same.body, hf().fetchImpl), { match: true, license: "apache-2.0", base: null, licenseText: true });
  assert.equal((await witnessUpstream(notice.body, hf().fetchImpl)).licenseText, true, "any of the source's licence files counts");
  assert.equal((await witnessUpstream(madeUp.body, hf().fetchImpl)).licenseText, false);
  assert.equal((await witnessUpstream(none.body, hf().fetchImpl)).licenseText, undefined);
  // The licence files can't be read: no verdict about the text, and the files still match.
  const down = await witnessUpstream(same.body, hf({ down: true }).fetchImpl);
  assert.equal(down.match, true);
  assert.equal(down.licenseText, undefined);
  // A text whose size differs from every licence file is decided without fetching any.
  const sized = hf();
  assert.equal((await witnessUpstream(madeUp.body, sized.fetchImpl)).licenseText, false);
  assert.ok(!sized.calls.some((u) => u.includes("/resolve/")), "nothing was downloaded");

  const c = new FakeChain();
  c.publish(same, 10);
  c.publish(madeUp, 11);
  c.head = 20;
  const ix = makeIndexer(c, { hfWitness: true, fetchImpl: hf().fetchImpl as typeof fetch });
  try {
    await ix.sync();
    const entry = buildEntry(ix.db, same.body.filesId, ix.seedState())!;
    assert.equal(entry.licenseTerms, "open");
    assert.deepEqual(entry.licenseFile, same.body.licenseFile);
    assert.equal(entry.witness?.licenseTextAtSource, true);
  } finally {
    ix.close();
  }
});

test("a magnet link for a hybrid torrent carries both identifiers; an older one only its v1 infohash", () => {
  const { magnetFor } = vm.runInNewContext(`${MAGNET_HELPERS}; ({ magnetFor })`) as { magnetFor: (f: unknown, up: unknown, kind: string) => string | null };
  const v1 = "ab".repeat(20);
  const v2 = "cd".repeat(32);
  const hybrid = magnetFor({ path: "m.gguf", size: 10, sha256: "ee".repeat(32), torrent: { infohash: v1, pieceLength: 262144, infohashV2: v2, piecesRoot: "ef".repeat(32) } }, null, "files")!;
  assert.ok(hybrid.startsWith(`magnet:?xt=urn:btih:${v1}&xt=urn:btmh:1220${v2}&dn=m.gguf`), hybrid);
  const old = magnetFor({ path: "m.gguf", size: 10, sha256: "ee".repeat(32), torrent: { infohash: v1, pieceLength: 262144 } }, null, "files")!;
  assert.ok(!old.includes("btmh"), old);
  // A v2 value without a pieces root, or malformed, is never put in a link.
  assert.ok(!magnetFor({ path: "m.gguf", size: 10, torrent: { infohash: v1, infohashV2: v2 } }, null, "files")!.includes("btmh"));
  assert.ok(!magnetFor({ path: "m.gguf", size: 10, torrent: { infohash: v1, infohashV2: "javascript:alert(1)", piecesRoot: "ef".repeat(32) } }, null, "files")!.includes("btmh"));
});
