import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import vm from "node:vm";
import type { CatalogEntry, Health, ModelDetail } from "../src/api.js";
import { startHttp } from "../src/indexer/http.js";
import { Indexer } from "../src/indexer/index.js";
import { CATALOG_PAGE, CHAIN_LINKS, wantsHtml } from "../src/indexer/page.js";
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
  for (const d of ["default-src 'none'", "connect-src 'self'", "base-uri 'none'", "frame-ancestors 'none'", "font-src https://fonts.gstatic.com", "img-src 'self' data:"]) {
    assert.ok(csp.includes(d), `CSP has ${d}`);
  }
  assert.match(csp, /script-src 'sha256-[A-Za-z0-9+/=]+'(;|$)/, "inline script pinned by hash, nothing else");
  assert.match(csp, /style-src 'sha256-[A-Za-z0-9+/=]+' https:\/\/fonts\.googleapis\.com/);
  assert.ok(!csp.includes("unsafe-inline") && !csp.includes("unsafe-eval"));
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.ok(r.headers.get("referrer-policy"));
  assert.equal(r.headers.get("access-control-allow-origin"), null, "the page is not a CORS resource");
  const html = await r.text();
  assert.match(html, /<title>Halo Catalog<\/title>/);

  // The hashes in the CSP really match the inline script and style, or browsers would block them.
  const script = /<script>([\s\S]*)<\/script>/.exec(html)![1]!;
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)![1]!;
  const b64 = (s: string) => createHash("sha256").update(s, "utf8").digest("base64");
  assert.ok(csp.includes(`'sha256-${b64(script)}'`));
  assert.ok(csp.includes(`'sha256-${b64(style)}'`));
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
