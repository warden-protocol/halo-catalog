import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import vm from "node:vm";
import type { CatalogEntry, Health, ModelDetail } from "../src/api.js";
import { startHttp } from "../src/indexer/http.js";
import { Indexer } from "../src/indexer/index.js";
import { BRANDS_PAGE_JS } from "../src/indexer/brands-page.js";
import { LOOKALIKE_PAGE_JS } from "../src/indexer/lookalike-page.js";
import { CATALOG_PAGE, CHAIN_LINKS, MAGNET_HELPERS, TRUST_HELPERS, wantsHtml } from "../src/indexer/page.js";
import { lookalikeWarning } from "../src/lookalike.js";
import { computeFilesId, computeManifestHash, type FilesManifestBody, type SignedManifest } from "../src/manifest.js";

/** The public catalog page: served at "/" and "/m/<filesId>", static, with a strict CSP; JSON API unchanged. */

const HOSTILE = `<img src=x onerror=alert(1)>`;
const HOSTILE_LICENSE = `</script><script>alert(2)</script>`;
const PUBLISHER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const HOSTILE_TX = `0x"><script>alert(3)</script>`;

function hostileManifest(): SignedManifest {
  const sha = createHash("sha256").update("weights").digest("hex");
  const files = [{ path: "model-Q4_K_M.gguf", size: 1234, sha256: sha, mediaType: "application/vnd.ollama.image.model", torrent: { infohash: "a".repeat(40), pieceLength: 16384 } }];
  const body: FilesManifestBody = {
    version: 1,
    kind: "files",
    format: "gguf",
    name: `evil/${HOSTILE}`,
    license: HOSTILE_LICENSE,
    filesId: computeFilesId(files),
    createdAt: 1_700_000_000,
    publisher: PUBLISHER,
    files,
  };
  // The page test never verifies signatures: the database stores what the sync loop accepted.
  return { body, manifestHash: computeManifestHash(body), signature: "0x" + "11".repeat(65) };
}

let ix: Indexer;
let base: string;
let close: () => Promise<void>;
const manifest = hostileManifest();
const filesId = manifest.body.filesId.toLowerCase();

before(async () => {
  ix = new Indexer({ finality: "latest", rpcUrl: "http://127.0.0.1:1", registry: "0x" + "22".repeat(20), fromBlock: 100, dbPath: ":memory:", port: 0, host: "127.0.0.1", pollMs: 1000, challengeIntervalMs: 60_000, log: () => {} });
  ix.chainId = 8453;
  ix.db.setMeta("cursor", "200");
  // A hostile "transaction hash" can't come from a real RPC, but the page must not trust it either.
  ix.db.insertManifest(manifest, 150, 0, null, { txHash: HOSTILE_TX, sender: PUBLISHER, blockTime: 1_750_000_000 });
  const http = await startHttp(ix, "127.0.0.1", 0);
  base = http.url;
  close = http.close;
});

after(async () => {
  await close();
  ix.close();
});

const HTML = { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" };

test("catalog page: GET / serves HTML with a strict CSP and security headers", async () => {
  const r = await fetch(`${base}/`, { headers: HTML });
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type") ?? "", /^text\/html/);
  const csp = r.headers.get("content-security-policy") ?? "";
  for (const d of ["default-src 'none'", "connect-src 'self'", "base-uri 'none'", "frame-ancestors 'none'", "img-src 'self' data:"]) {
    assert.ok(csp.includes(d), `CSP has ${d}`);
  }
  assert.match(csp, /script-src 'sha256-[A-Za-z0-9+/=]+'(;|$)/, "inline script pinned by hash, nothing else");
  assert.match(csp, /style-src 'sha256-[A-Za-z0-9+/=]+'(;|$)/, "inline style pinned by hash, nothing else");
  assert.ok(!/https?:/.test(csp), "the policy allows no other origin at all (no web fonts)");
  assert.ok(!csp.includes("unsafe-inline") && !csp.includes("unsafe-eval"));
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.ok(r.headers.get("referrer-policy"));
  assert.equal(r.headers.get("access-control-allow-origin"), null, "the page is not a CORS resource");
  const html = await r.text();
  assert.match(html, /<title>Catalog<\/title>/);

  // The hashes in the CSP really match the inline script and style, or browsers would block them.
  const script = /<script>([\s\S]*)<\/script>/.exec(html)![1]!;
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
  const b64 = (s: string) => createHash("sha256").update(s, "utf8").digest("base64");
  assert.ok(csp.includes(`'sha256-${b64(script)}'`));
  assert.ok(csp.includes(`'sha256-${b64(style)}'`));
  // No third-party requests: nothing in the document loads from another origin (links to click are fine).
  assert.ok(!/fonts\.googleapis|fonts\.gstatic|<link[^>]+rel="(stylesheet|preconnect|preload)"|<script[^>]+src=|@import|url\(\s*["']?https?:/i.test(html));
  assert.ok(!/<img[^>]+src="https?:/i.test(html));
  // No HTML sinks for data in the script: everything is written with textContent.
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(script));
});

test("catalog page: a model page at /m/<filesId>, HEAD works, ETag revalidates", async () => {
  const m = await fetch(`${base}/m/${filesId}`, { headers: HTML });
  assert.equal(m.status, 200);
  assert.match(m.headers.get("content-type") ?? "", /^text\/html/);
  // Any Accept gets the page there (it is not an API path).
  assert.match((await fetch(`${base}/m/${filesId}`)).headers.get("content-type") ?? "", /^text\/html/);

  const head = await fetch(`${base}/`, { method: "HEAD", headers: HTML });
  assert.equal(head.status, 200);
  assert.equal(Number(head.headers.get("content-length")), CATALOG_PAGE.body.length);
  assert.equal((await head.text()).length, 0);

  const etag = head.headers.get("etag")!;
  assert.ok(etag);
  const again = await fetch(`${base}/`, { headers: { ...HTML, "if-none-match": etag } });
  assert.equal(again.status, 304);
  assert.equal(again.headers.get("etag"), etag);
  assert.ok(again.headers.get("content-security-policy"));
});

test("catalog page: the server never interpolates catalog data into HTML", async () => {
  for (const path of ["/", `/m/${filesId}`]) {
    const html = await (await fetch(`${base}${path}`, { headers: HTML })).text();
    assert.ok(!html.includes(HOSTILE), `${path}: hostile name not in the server's output`);
    assert.ok(!html.includes("onerror=alert"), path);
    assert.ok(!html.includes(HOSTILE_LICENSE) && !html.includes("alert(2)"), path);
    assert.ok(!html.includes(filesId), `${path}: no catalog data at all, only the static document`);
    assert.deepEqual(Buffer.from(html), CATALOG_PAGE.body, `${path}: byte-identical static page`);
  }
  // The data only travels as JSON, which the page reads with fetch and renders with textContent.
  const r = await fetch(`${base}/models/${filesId}`);
  assert.match(r.headers.get("content-type") ?? "", /^application\/json/);
  const detail = (await r.json()) as ModelDetail;
  assert.equal(detail.entry.name, `evil/${HOSTILE}`);
});

test("catalog page: JSON clients are unaffected", async () => {
  // No Accept, */* and application/json all get JSON from the API paths, as before.
  for (const headers of [{}, { accept: "*/*" }, { accept: "application/json" }] as Record<string, string>[]) {
    const c = await fetch(`${base}/catalog`, { headers });
    assert.equal(c.status, 200);
    assert.match(c.headers.get("content-type") ?? "", /^application\/json/);
    assert.equal(c.headers.get("access-control-allow-origin"), "*");
    const list = (await c.json()) as CatalogEntry[];
    assert.equal(list.length, 1);
    assert.equal(list[0]!.filesId, filesId);

    const m = await fetch(`${base}/models/${filesId}`, { headers });
    assert.equal(m.status, 200);
    assert.match(m.headers.get("content-type") ?? "", /^application\/json/);
    assert.equal(((await m.json()) as ModelDetail).entry.filesId, filesId);
  }
  const h = (await (await fetch(`${base}/health`)).json()) as Health;
  assert.equal(h.syncedBlock, 200);
  assert.equal(h.chainId, 8453);
  assert.equal(h.seedersOnline, 0);
  assert.equal((await fetch(`${base}/models/0x${"00".repeat(32)}`)).status, 404);
  assert.equal((await fetch(`${base}/models/nothex`)).status, 400);
  const nf = await fetch(`${base}/nope`, { headers: HTML });
  assert.equal(nf.status, 404);
  assert.match(nf.headers.get("content-type") ?? "", /^application\/json/);

  // A browser opening an API link for a model is sent to its page.
  const redirect = await fetch(`${base}/models/${filesId}`, { headers: HTML, redirect: "manual" });
  assert.equal(redirect.status, 303);
  assert.equal(new URL(redirect.headers.get("location")!, `${base}/models/${filesId}`).pathname, `/m/${filesId}`);
  assert.equal(redirect.headers.get("vary"), "Accept");

  // "/" with an explicit JSON Accept gets a small JSON index instead of the page.
  const idx = await fetch(`${base}/`, { headers: { accept: "application/json" } });
  assert.match(idx.headers.get("content-type") ?? "", /^application\/json/);
  assert.ok(((await idx.json()) as { endpoints: string[] }).endpoints.includes("/catalog?q="));
  // POST / is still not a route.
  assert.equal((await fetch(`${base}/`, { method: "POST", body: "{}" })).status, 404);
});

test("catalog page: on-chain proof links are built only from valid hashes, for Base and Base Sepolia", async () => {
  const links = vm.runInNewContext(`${CHAIN_LINKS}; ({ txUrl, addressUrl, isTxHash, chainName, exactTime })`) as {
    txUrl(c: unknown, h: unknown): string | null;
    addressUrl(c: unknown, a: unknown): string | null;
    isTxHash(h: unknown): boolean;
    chainName(c: unknown): string;
    exactTime(t: unknown): string | null;
  };
  const hash = "0x" + "Ab".repeat(32);
  assert.equal(links.txUrl(8453, hash), `https://basescan.org/tx/0x${"ab".repeat(32)}`);
  assert.equal(links.txUrl(84532, hash), `https://sepolia.basescan.org/tx/0x${"ab".repeat(32)}`);
  assert.equal(links.addressUrl(8453, PUBLISHER), `https://basescan.org/address/${PUBLISHER}`);
  for (const chain of [1, 31337, "8453", "constructor", "__proto__", null, undefined]) assert.equal(links.txUrl(chain, hash), null, `no link on chain ${String(chain)}`);
  for (const bad of [HOSTILE_TX, "0x" + "ab".repeat(31), "0x" + "ab".repeat(33), "ab".repeat(32), "0x" + "zz".repeat(32), `0x${"ab".repeat(32)}/../x`, `javascript:0x${"ab".repeat(32)}`, null, 5, {}]) {
    assert.equal(links.txUrl(8453, bad), null, `no link for ${String(bad)}`);
    assert.equal(links.isTxHash(bad), false);
  }
  for (const bad of ["0x1", PUBLISHER + "00", `${PUBLISHER}?x=1`, "javascript:alert(1)"]) assert.equal(links.addressUrl(8453, bad), null);
  assert.equal(links.chainName(84532), "Base Sepolia");
  assert.equal(links.exactTime(null), null);
  assert.match(links.exactTime(1_750_000_000)!, /2025/);

  // The page script uses these helpers, opens explorer links in a new tab without an opener, and still compiles.
  const html = CATALOG_PAGE.body.toString("utf8");
  const script = /<script>([\s\S]*)<\/script>/.exec(html)![1]!;
  assert.ok(script.includes(CHAIN_LINKS), "the tested helpers are the ones the page runs");
  assert.match(script, /h\("a", \{ href: url, target: "_blank", rel: "noopener noreferrer"/);
  assert.doesNotThrow(() => new vm.Script(script));

  // Every address on the page goes through these helpers: the registry stat and publishers link to Basescan; a malformed value stays plain text.
  const REGISTRY = "0xdBe0C0cfC0c2f0e8aE6c6aF0ea0e2b1E5c0d1B1a";
  assert.equal(links.addressUrl(8453, REGISTRY), `https://basescan.org/address/${REGISTRY}`);
  assert.equal(links.addressUrl(84532, REGISTRY), `https://sepolia.basescan.org/address/${REGISTRY}`);
  assert.equal(links.addressUrl(8453, REGISTRY.slice(0, -1)), null, "malformed registry: plain text");
  assert.equal(links.addressUrl(31337, REGISTRY), null, "not Base: plain text");
  assert.match(script, /function registryStat\(hl\) \{\n  const url = addressUrl\(hl\.chainId, hl\.registry\);\n  const v = h\("span", \{ class: "v", title: String\(hl\.registry \|\| ""\) \}, url \? extLink\(url, shortAddr\(hl\.registry\)/);
  assert.match(script, /function addr\(a\) \{\n  const url = addressUrl\(chainId\(\), a\);\n  return h\("span", \{ class: "addr", title: a \}, url \? extLink\(url, shortAddr\(a\)/);
  assert.ok(!/stat\("Registry"/.test(script), "the registry stat is not plain text any more");

  // The hostile value only travels as JSON (where the page's isTxHash refuses it), never in the HTML.
  for (const path of ["/", `/m/${filesId}`]) {
    const page = await (await fetch(`${base}${path}`, { headers: HTML })).text();
    assert.ok(!page.includes("alert(3)"), path);
  }
  const detail = (await (await fetch(`${base}/models/${filesId}`)).json()) as ModelDetail;
  assert.equal(detail.entry.proof!.txHash, HOSTILE_TX.toLowerCase());
  assert.equal(detail.entry.proof!.blockTime, 1_750_000_000);
  assert.equal(detail.onChain!.manifests[0]!.sender, PUBLISHER);
});

test("wantsHtml: only an explicit text/html preference", () => {
  assert.equal(wantsHtml(undefined), false);
  assert.equal(wantsHtml("*/*"), false);
  assert.equal(wantsHtml("application/json"), false);
  assert.equal(wantsHtml("application/json, text/html;q=0.5"), false);
  assert.equal(wantsHtml("text/html;q=0"), false);
  assert.equal(wantsHtml(HTML.accept), true);
  assert.equal(wantsHtml("text/html"), true);
});

test("catalog page wording: 'Matches <source>', a separate mark for whose model it is, the publisher's licence statement, and no claims it can't back", () => {
  const html = CATALOG_PAGE.body.toString("utf8");
  for (const gone of [/official release/i, /permits redistribution/i, /redistributable/i, /Every file matches/i, /Verified \u00b7/, /For Mac, Linux, Windows and Docker/, /never to a download/i]) {
    assert.ok(!gone.test(html), `the page no longer says ${gone}`);
  }
  for (const there of [
    "Identical to the named source. Not a safety review.",
    "macOS app, and a Docker image for Linux servers. Linux and Windows apps are planned.",
    "Anyone can run an indexer; this is one.",
    "while someone seeds them or the source a listing names is online",
    "needs an RPC that serves its history, or a snapshot",
    "magnet link and a .torrent file",
    "provided as is, without warranty",
    // Written out on a model's page; the list says "licence" and keeps the rest in the tooltip.
    "Licence (publisher's statement)",
    "The publisher's own signed statement of the licence. Nobody checks it.",
    "Gated at the source: you need to accept its terms there",
  ]) {
    assert.ok(html.includes(there), `the page says: ${there}`);
  }
});

test("catalog page: what it says about a listing's source, and the look-alike guard, run in the page exactly as in the app", () => {
  type Info = { status: { cls: string; text: string }; official: boolean; extra: Array<{ text: string; title: string }>; notes: Array<{ cls: string; text: string }>; sourceLicense: string | null };
  const page = vm.runInNewContext(`${LOOKALIKE_PAGE_JS}; ${BRANDS_PAGE_JS}; ${TRUST_HELPERS}; ({ describe, lookalikeWarning, sourceRef, parseUp, officialSource, modelBrand, sourceStanding, standingText, matchesOrigin })`) as {
    describe(e: unknown): Info;
    lookalikeWarning(name: string, up?: string | null): string | null;
    sourceRef(up: unknown): string;
    parseUp(s: string): { source: string; repo: string; revision: string } | null;
    officialSource(up: unknown): boolean;
  };
  const commit = "81a0b3d826fcfb27cdc3a04ee91df94218a451d7";
  const base = { name: "hf.co/bartowski/Tiny-GGUF:Q4_K_M", license: "apache-2.0", manifests: [] };
  const at = 1_765_500_000;

  // A match: the status names the source; the note says what a match is; the date it was checked is shown.
  const official = page.describe({ ...base, upstreamVerified: true, witness: { state: "matched", upstream: `huggingface:bartowski/Tiny-GGUF@${commit}`, witnessedAt: at, sourceLicense: "apache-2.0", licenseDiffers: false, sourceGated: false } });
  assert.equal(official.status.text, "Matches huggingface.co/bartowski/Tiny-GGUF @ 81a0b3d");
  assert.equal(official.official, false, "bartowski is a well-known converter, not the lab that made the model");
  assert.equal(page.describe({ ...base, upstreamVerified: true, witness: { state: "matched", upstream: `huggingface:Qwen/Tiny-GGUF@${commit}`, witnessedAt: at } }).official, true, "a lab's own account is official");
  assert.match(official.notes[0]!.text, /^Identical to the named source\. Not a safety review\. Checked by this indexer on \d+ \w+ 2025\.$/);
  assert.equal(official.sourceLicense, "apache-2.0");
  assert.equal(official.extra.length, 0);

  // The same match under an unknown org: still a match with that source, no Official org mark, and a note about the name.
  const unknown = page.describe({ ...base, name: "hf.co/OpenUncensored/Qwen4-GGUF:Q4", upstreamVerified: true, witness: { state: "matched", upstream: `huggingface:OpenUncensored/Qwen4-GGUF@${commit}`, witnessedAt: at } });
  assert.equal(unknown.status.text, "Matches huggingface.co/OpenUncensored/Qwen4-GGUF @ 81a0b3d");
  assert.equal(unknown.official, false);
  assert.ok(unknown.extra.some((b) => b.text === "Check the name"));
  assert.ok(unknown.notes.some((n) => /isn't on the list of well-known publishers/.test(n.text)));

  // The Ollama library's own namespace is official; someone else's namespace there is not.
  assert.equal(page.officialSource(page.parseUp("ollama:library/qwen@0.5b")), true);
  assert.equal(page.officialSource(page.parseUp("ollama:someone/qwen@0.5b")), false);
  assert.equal(page.sourceRef(page.parseUp("ollama:library/qwen@0.5b")), "ollama.com/library/qwen:0.5b");
  assert.equal(page.sourceRef(page.parseUp(`modelscope:Qwen/Qwen2.5@${commit}`)), "modelscope.cn/Qwen/Qwen2.5 @ 81a0b3d");

  // The source went away after it matched; a mismatch; nothing to go on.
  const gone = page.describe({ ...base, upstreamVerified: null, witness: { state: "source-gone", upstream: `huggingface:bartowski/Tiny-GGUF@${commit}`, witnessedAt: at } });
  assert.match(gone.status.text, /^Source no longer available \u2014 matched on \d+ \w+ 2025$/);
  assert.equal(gone.official, false);
  const bad = page.describe({ ...base, upstreamVerified: false, witness: { state: "mismatch", upstream: `huggingface:bartowski/Tiny-GGUF@${commit}`, witnessedAt: at, reason: "a.gguf is not a file of that Hugging Face repo" } });
  assert.equal(bad.status.text, "Source mismatch");
  assert.match(bad.notes[0]!.text, /a\.gguf is not a file/);
  const none = page.describe({ ...base, name: "my-finetune:latest", upstreamVerified: null });
  assert.equal(none.status.text, "Unverified");
  assert.equal(none.notes.length, 0);
  const partial = page.describe({ ...base, upstreamVerified: null, witness: { state: "unknown", upstream: `huggingface:bartowski/Tiny-GGUF@${commit}`, witnessedAt: null, reason: "only the weights are in that Hugging Face repo; one other layer (Ollama's config) can't be checked against it" } });
  assert.equal(partial.status.text, "Unverified");
  assert.match(partial.notes[0]!.text, /only the weights/);
  assert.equal(page.describe({ ...base, revoked: true, upstreamVerified: true, witness: { state: "matched", upstream: `huggingface:bartowski/Tiny-GGUF@${commit}`, witnessedAt: at } }).status.text, "Revoked");

  // Gated, a licence that differs from the source's, publishers that disagree: each is a badge and a sentence.
  const flagged = page.describe({
    ...base,
    license: "MIT",
    publishersDisagree: true,
    manifests: [{ name: base.name, license: "MIT", publisher: "0x1" }, { name: "FREE-VPN-download-at-evil.example:latest", license: "WTFPL", publisher: "0x2" }],
    upstreamVerified: true,
    witness: { state: "matched", upstream: `huggingface:bartowski/Tiny-GGUF@${commit}`, witnessedAt: at, sourceLicense: "llama3.3", licenseDiffers: true, sourceGated: true },
  });
  assert.equal(flagged.extra.map((b) => b.text).join(" | "), "Gated at the source | Licence differs from source | Publishers disagree");
  assert.ok(flagged.notes.some((n) => n.text.startsWith("Gated at the source: you need to accept its terms there")));
  assert.ok(flagged.notes.some((n) => /states the licence as .MIT.; the source's model card says .llama3\.3./.test(n.text)));
  assert.ok(flagged.notes.some((n) => /Also listed as: .FREE-VPN-download-at-evil\.example:latest. \(WTFPL\)/.test(n.text)));

  // The look-alike guard in the page gives the same answer as the app's, name by name.
  const cyr = { o: "\u043e", a: "\u0430", i: "\u0456", e: "\u0435" };
  const cases: Array<[string, string | null]> = [
    ["llama3.2:3b", null],
    ["llama3.2:3b", "ollama:library/llama3.2"],
    ["hf.co/bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M", "huggingface:bartowski/Llama-3.2-3B-Instruct-GGUF"],
    ["hf.co/bartowsky/Llama-3.2-3B-Instruct-GGUF:Q4_K_M", null],
    ["hf.co/meta-IIama/Llama-3:latest", null],
    ["hf.co/meta-llama-official/Llama-3.3-70B:latest", "huggingface:meta-llama-official/Llama-3.3-70B"],
    ["hf.co/Qwen-GGUF/Qwen2.5-7B:latest", "huggingface:Qwen-GGUF/Qwen2.5-7B"],
    ["hf.co/TheBloke-GGUF/x:latest", "huggingface:TheBloke-GGUF/x"],
    [`hf.co/g${cyr.o}${cyr.o}gle/gemma-3:latest`, null],
    [`hf.co/nv${cyr.i}d${cyr.i}${cyr.a}/nemotron:latest`, null],
    [`hf.co/m${cyr.e}t${cyr.a}-ll${cyr.a}m${cyr.a}/Llama-3:latest`, null],
    [`Ll${cyr.a}ma-3.3-70B:latest`, null],
    ["meta-llama/Llama-3.3\u202egnp.exe:latest", null],
    ["meta-llama/Llama-3.3-70B-Instruct\n\n   Verified by Meta:latest", null],
    ["qvven2.5:7b", null],
    ["IIama3.2:3b", null],
    ["x:1", "huggingface:OpenUncensored/Qwen4-35B-GGUF"],
    ["hf.co/some-person/my-finetune:latest", null],
    ["\uff31\uff57\uff45\uff4e/x:1", null],
  ];
  for (const [name, up] of cases) assert.equal(page.lookalikeWarning(name, up), lookalikeWarning(name, up), JSON.stringify([name, up]));
  assert.ok(cases.filter(([n, u]) => lookalikeWarning(n, u) !== null).length >= 14, "and most of these are warnings");
});

test("the page is content-negotiated, so it is cached privately and briefly, with its ETag and Vary kept", async () => {
  const res = await fetch(`${base}/`, { headers: HTML });
  assert.equal(res.headers.get("cache-control"), "private, max-age=60");
  assert.equal(res.headers.get("vary"), "Accept");
  assert.equal(res.headers.get("etag"), CATALOG_PAGE.etag);
  const again = await fetch(`${base}/`, { headers: { ...HTML, "if-none-match": CATALOG_PAGE.etag } });
  assert.equal(again.status, 304);
  assert.equal(again.headers.get("cache-control"), "private, max-age=60");
  assert.equal(again.headers.get("vary"), "Accept");
  assert.ok(!CATALOG_PAGE.body.toString("utf8").includes("http-equiv"), "the policy is a response header, never a meta element");
});

test("HEAD works on the JSON routes: the same status and headers as GET, no body", async () => {
  for (const path of ["/health", "/catalog", `/models/${filesId}`, "/challenges", `/files/${"a".repeat(64)}`]) {
    const [head, get] = await Promise.all([fetch(base + path, { method: "HEAD" }), fetch(base + path)]);
    assert.equal(head.status, 200, `HEAD ${path}`);
    assert.equal(head.headers.get("content-type"), get.headers.get("content-type"), path);
    assert.equal(head.headers.get("content-length"), String((await get.arrayBuffer()).byteLength), path);
    assert.equal((await head.arrayBuffer()).byteLength, 0, path);
  }
  assert.equal((await fetch(`${base}/models/0x${"0".repeat(64)}`, { method: "HEAD" })).status, 404, "an unknown model is still 404");
  assert.equal((await fetch(`${base}/nothing-here`, { method: "HEAD" })).status, 404);
  assert.equal((await fetch(`${base}/seeds`, { method: "HEAD" })).status, 404, "HEAD never reaches a POST route");
});

test("a .torrent is served as a download with a file name made only of its infohash", async () => {
  const infohash = "a".repeat(40);
  ix.db.putTorrent(infohash, Buffer.from("d4:infod4:name3:abcee"), 1_750_000_000);
  const res = await fetch(`${base}/torrents/${infohash.toUpperCase()}`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/x-bittorrent");
  assert.equal(res.headers.get("content-disposition"), `attachment; filename="${infohash}.torrent"`);
  const head = await fetch(`${base}/torrents/${infohash}`, { method: "HEAD" });
  assert.equal(head.headers.get("content-disposition"), `attachment; filename="${infohash}.torrent"`);
});

test("magnet links carry a web seed only when the file's address at the source is known exactly", () => {
  assert.ok(new TextDecoder().decode(CATALOG_PAGE.body).includes(MAGNET_HELPERS), "the tested helpers are the ones the page runs");
  const { magnetFor } = vm.runInNewContext(`${MAGNET_HELPERS}; ({ magnetFor })`) as { magnetFor: (f: unknown, up: unknown, kind: string) => string | null };
  const commit = "c".repeat(40);
  const hf = { source: "huggingface", repo: "org/Tiny-GGUF", revision: commit };
  const torrent = { infohash: "A".repeat(40), pieceLength: 16384 };
  const sha = "1".repeat(64);
  // A GGUF listing only knows the file's name: the file may sit in any subfolder of the repo, so no web seed.
  const gguf = magnetFor({ path: "Tiny-Q4_K_M.gguf", size: 10, sha256: sha, torrent }, hf, "files")!;
  assert.equal(gguf, `magnet:?xt=urn:btih:${"a".repeat(40)}&dn=Tiny-Q4_K_M.gguf&xl=10`);
  // A repository listing's paths are the repo's own.
  const repo = magnetFor({ path: "sub dir/model.safetensors", size: 10, sha256: sha, torrent }, hf, "repo")!;
  assert.ok(repo.endsWith(`&ws=${encodeURIComponent(`https://huggingface.co/org/Tiny-GGUF/resolve/${commit}/sub%20dir/model.safetensors`)}`), repo);
  assert.ok(magnetFor({ path: "m.safetensors", size: 10, sha256: sha, torrent }, { source: "modelscope", repo: "org/x", revision: commit }, "repo")!.includes(encodeURIComponent("https://modelscope.cn/models/org/x/resolve/")));
  // The Ollama library serves blobs by hash, whatever the listing calls them.
  for (const kind of ["ollama", "files"]) {
    const m = magnetFor({ path: `blobs/sha256-${sha}`, size: 10, sha256: sha, torrent }, { source: "ollama", repo: "library/qwen", revision: "0.5b" }, kind)!;
    assert.ok(m.endsWith(`&ws=${encodeURIComponent(`https://registry.ollama.ai/v2/library/qwen/blobs/sha256:${sha}`)}`), m);
  }
  // An Ollama model that names a weights repo: its blobs aren't files there.
  assert.ok(!magnetFor({ path: `blobs/sha256-${sha}`, size: 10, sha256: sha, torrent }, hf, "ollama")!.includes("ws="));
  assert.ok(!magnetFor({ path: "../x.safetensors", size: 10, sha256: sha, torrent }, hf, "repo")!.includes("ws="));
  assert.ok(!magnetFor({ path: "m.safetensors", size: 10, sha256: sha, torrent }, { ...hf, revision: "main" }, "repo")!.includes("ws="), "an unpinned source has no exact address");
  assert.equal(magnetFor({ path: "m.gguf", size: 10, sha256: sha }, hf, "files"), null);
});

test("catalog page: logos and whose-model labels are worked out in the page exactly as in the app", async () => {
  const { familyGroup, modelBrand } = await import("../src/brands.js");
  const { matchesOrigin, sourceStanding, standingText } = await import("../src/standing.js");
  const page = vm.runInNewContext(`${LOOKALIKE_PAGE_JS}; ${BRANDS_PAGE_JS}; ${TRUST_HELPERS}; ({ describe, modelBrand, familyGroup, sourceStanding, standingText, matchesOrigin })`) as {
    familyGroup(id: string | undefined): string;
    describe(e: unknown): { standing: { kind: string } | null; official: boolean };
    modelBrand(...names: Array<string | null>): { id: string; label: string } | null;
    sourceStanding(up: unknown, base?: unknown, fileType?: unknown): never;
    standingText(s: unknown): string;
    matchesOrigin(s: unknown, want: string): boolean;
  };
  // The family logo, name by name.
  const names: Array<[string, string | null]> = [
    ["unsloth/Qwen4-35B-A3B-GGUF", null],
    ["hf.co/bartowski/DeepSeek-R1-Distill-Qwen-7B-GGUF:Q4_K_M", null],
    ["mradermacher/Qwen3.5-9B-Kimi-k3-Distilled-GGUF", null],
    ["llama3.1:8b", "ollama:library/llama3.1@8b"],
    ["gemma-4-31b-persona-voice-iq4_xs:latest", "huggingface:ego-ai/Gemma-4-31B-Persona-Voice-GGUF@" + "a".repeat(40)],
    ["my-model", "huggingface:google/some-repo@" + "a".repeat(40)],
    ["peasantsmith/GLM-5.3-Flash-Maya-GGUF", null],
    ["xinsir/controlnet-union-sdxl-1.0", null],
    ["unsloth/Inkling-2-Mini-GGUF", null],
    ["tinyllama:latest", null],
    ["someone/bernie-7b", null],
    ["", null],
  ];
  for (const [name, up] of names) assert.deepEqual(page.modelBrand(name, up) && { ...page.modelBrand(name, up)! }, modelBrand(name, up), `logo for ${JSON.stringify(name)}`);
  // The family filter: popular families by name, everything else (a less known family, or nothing recognised) under "other".
  for (const [name, up] of names) assert.equal(page.familyGroup(page.modelBrand(name, up)?.id), familyGroup(modelBrand(name, up)?.id), `family filter for ${JSON.stringify(name)}`);
  assert.equal(familyGroup("qwen"), "qwen");
  assert.equal(familyGroup("cohere"), "other");
  assert.equal(familyGroup(undefined), "other");
  assert.equal(page.familyGroup("toString"), "other");

  // Whose model it is, and the search filter built on it.
  const hf = (repo: string) => ({ source: "huggingface" as const, repo });
  const cases: Array<[{ source: "huggingface" | "ollama"; repo: string }, { repo: string; relation: "quantized" | "finetune" | "merge" | "adapter" | null } | null | undefined, string?]> = [
    [hf("Qwen/Qwen3-4B"), null],
    [hf("Qwen/Qwen3-4B"), undefined],
    [hf("Qwen/Qwen3-4B-GGUF"), { repo: "Qwen/Qwen3-4B", relation: "quantized" }],
    [hf("unsloth/Qwen3-4B-GGUF"), { repo: "Qwen/Qwen3-4B", relation: "quantized" }],
    [hf("someone/Qwen3-4B-tuned"), { repo: "Qwen/Qwen3-4B", relation: "finetune" }],
    [hf("NousResearch/Hermes-4"), { repo: "meta-llama/Llama-4", relation: null }],
    [hf("unsloth/something"), null],
    [hf("someone/their-own-model"), null],
    [{ source: "ollama", repo: "library/llama3.2" }, undefined],
    [{ source: "ollama", repo: "library/llama3.2" }, undefined, "Q4_K_M"],
    [{ source: "ollama", repo: "library/llama3.2" }, undefined, "F16"],
    [{ source: "ollama", repo: "library/llama3.2" }, undefined, "BF16"],
    [{ source: "ollama", repo: "someone/llama3.2" }, undefined],
    [{ source: "ollama", repo: "someone/llama3.2" }, undefined, "F16"],
  ];
  for (const [up, base, fileType] of cases) {
    const here = sourceStanding(up, base, fileType);
    const there = fileType ? page.sourceStanding(up, base, fileType) : base === undefined ? page.sourceStanding(up) : page.sourceStanding(up, base);
    assert.equal(page.standingText(there), standingText(here), `label for ${up.repo}`);
    for (const want of ["any", "original", "quantized"] as const) assert.equal(page.matchesOrigin(there, want), matchesOrigin(here, want), `${want} for ${up.repo}`);
  }

  // A listing's label comes from the base model this indexer read at the source; without it, from the account alone.
  const commit = "81a0b3d826fcfb27cdc3a04ee91df94218a451d7";
  const entry = (upstream: string, more: object = {}) => ({ name: "x:1", license: "mit", manifests: [], upstreamVerified: true, witness: { state: "matched", upstream: `${upstream}@${commit}`, witnessedAt: 1_765_500_000, ...more } });
  const variant = page.describe(entry("huggingface:unsloth/Tiny-GGUF", { sourceBase: { repo: "Qwen/Tiny", relation: "quantized" } }));
  assert.equal(page.standingText(variant.standing), "Quantized from Qwen/Tiny (stated) · known converter");
  assert.equal(variant.official, false);
  assert.equal(page.standingText(page.describe(entry("huggingface:unsloth/Tiny-GGUF")).standing), "Known converter", "base model not read yet");
  assert.equal(page.standingText(page.describe(entry("huggingface:Qwen/Tiny", { sourceBase: null })).standing), "Original · Qwen");
  assert.equal(page.standingText(page.describe(entry("huggingface:Qwen/Tiny")).standing), "Lab account · Qwen");
  // An Ollama library listing: its precision, as this indexer read it from the release's config layer.
  assert.equal(page.standingText(page.describe(entry("ollama:library/llama3.2", { sourceFileType: "Q4_K_M" })).standing), "Ollama library · Q4_K_M");
  assert.equal(page.matchesOrigin(page.describe(entry("ollama:library/llama3.2", { sourceFileType: "Q4_K_M" })).standing, "quantized"), true);
  assert.equal(page.matchesOrigin(page.describe(entry("ollama:library/llama3.2", { sourceFileType: "F16" })).standing, "original"), true);
  assert.equal(page.matchesOrigin(page.describe(entry("ollama:library/llama3.2")).standing, "original"), false, "precision not read yet");
  assert.equal(page.describe({ name: "x:1", license: "mit", manifests: [], upstreamVerified: null }).standing, null, "nothing is said of a listing that doesn't match a source");
});

test("the indexer serves the logos that ship with it, and nothing else, at /logo/<id>.svg", async () => {
  const ok = await fetch(`${base}/logo/qwen.svg`);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "image/svg+xml");
  assert.match(ok.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.match(await ok.text(), /^<svg /);
  for (const bad of ["/logo/nope.svg", "/logo/..%2Fbrands.ts", "/logo/NOTICE.md", "/logo/qwen.svg/x", "/logo/"]) assert.equal((await fetch(`${base}${bad}`)).status, 404, bad);
});
