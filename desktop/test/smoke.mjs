// Headless smoke test: `npm run smoke` (builds, then test/run-smoke.mjs runs this file in Electron).
// Launches the real main process against a temp profile, a fixture Ollama models root
// and a fake indexer, then drives the renderer and the IPC bridge.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "electron";
import { makeOllamaFixture } from "./fixture.mjs";
import { buildSync } from "esbuild";

// Test helpers that need the TypeScript sources: signed manifests for the fake indexer, and the
// model card renderer (run inside the page to check what it lets through).
const here = new URL(".", import.meta.url).pathname;
const pkg = JSON.parse((await import("node:fs")).readFileSync(join(here, "../package.json"), "utf8"));
buildSync({ absWorkingDir: join(here, ".."), entryPoints: ["test/smoke-manifests.ts"], outfile: "dist-test/smoke-manifests.mjs", bundle: true, platform: "node", format: "esm", target: "node22", external: Object.keys(pkg.dependencies), logLevel: "warning" });
const mdBundle = buildSync({ absWorkingDir: join(here, ".."), entryPoints: ["src/renderer/markdown.tsx"], bundle: true, write: false, platform: "browser", format: "iife", globalName: "__hmMarkdown", target: "chrome130", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' }, logLevel: "warning" }).outputFiles[0].text;
const linkBundle = buildSync({ absWorkingDir: join(here, ".."), stdin: { contents: 'export { explorerUrl } from "./src/renderer/screens/catalogParts.tsx";', resolveDir: join(here, ".."), loader: "ts" }, bundle: true, write: false, platform: "browser", format: "iife", globalName: "__hmLinks", target: "chrome130", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' }, logLevel: "warning" }).outputFiles[0].text;
const { makeSmokeManifests } = await import(join(here, "../dist-test/smoke-manifests.mjs"));
const signed = await makeSmokeManifests(Math.floor(Date.now() / 1000) - 3 * 86400);

// test/run-smoke.mjs makes the temp folder and removes it after Electron has exited; run directly
// (`electron test/smoke.mjs`), the folder is made here and removed as well as it can be from inside.
const work = process.env.SMOKE_WORK || mkdtempSync(join(tmpdir(), "halo-models-smoke-"));
const modelsRoot = join(work, "ollama");
const fixture = makeOllamaFixture(modelsRoot);

// A Hugging Face cache with one GGUF, found through HF_HUB_CACHE like a real one.
const hfHub = join(work, "hf-hub");
const hfRepo = join(hfHub, "models--org--Tiny-GGUF");
const hfCommit = "c".repeat(40);
const hfBytes = Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(32 * 1024, 3)]);
const hfSha = createHash("sha256").update(hfBytes).digest("hex");
mkdirSync(join(hfRepo, "blobs"), { recursive: true });
mkdirSync(join(hfRepo, "snapshots", hfCommit), { recursive: true });
writeFileSync(join(hfRepo, "blobs", hfSha), hfBytes);
symlinkSync(`../../blobs/${hfSha}`, join(hfRepo, "snapshots", hfCommit, "Tiny-Q4_K_M.gguf"));
process.env.HF_HUB_CACHE = hfHub;

// A publisher the tester trusts (a placeholder address, set like a build-time default would be).
const TRUSTED = signed.trusted;
process.env.HALO_MODELS_TRUSTED = `${TRUSTED}:Test Lab`;

// Fake indexer. The fixture's filesId is learned from the app itself, then served back.
let localFilesId = null;
const remoteId = signed.filesId;
const remoteName = "hf.co/testorg/remote-model-7b-gguf:Q4_K_M";
const entry = (filesId, name, extra = {}) => ({
  filesId, name, license: "llama3.2", licenseRedistributable: true, totalSize: 1234567, manifestHash: "0x" + "00".repeat(32),
  publishers: ["0x1"], attesters: ["0x1"], upstreamVerified: null, seeders: 2, ...extra,
});
// On-chain proof: the publish transactions the fake indexer reports.
const PROOF_TXS = ["0x" + "ab".repeat(32), "0x" + "cd".repeat(32)];
const PROOF_TIME = Math.floor(Date.now() / 1000) - 2 * 86400;
const OWN_MANIFEST = "0x" + "ee".repeat(32);
const OWN_TX = "0x" + "ef".repeat(32);
let walletAddress = null;
const remoteEntry = entry(remoteId, remoteName, {
  kind: "files",
  manifestHash: signed.manifests[0].manifestHash,
  attesters: [TRUSTED, signed.other],
  publishers: [TRUSTED, signed.other],
  seeders: 5,
  publishersDisagree: true,
  manifests: signed.manifests.map((m, i) => ({ manifestHash: m.manifestHash, publisher: m.body.publisher, name: m.body.name, license: m.body.license, blockNumber: 10 + i, logIndex: 0, revoked: false, attesters: [], txHash: PROOF_TXS[i], blockTime: PROOF_TIME + i * 2, sender: m.body.publisher })),
  proof: { manifestHash: signed.manifests[0].manifestHash, txHash: PROOF_TXS[0], blockNumber: 10, blockTime: PROOF_TIME, publisher: signed.manifests[0].body.publisher, sender: signed.manifests[0].body.publisher },
});
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const json = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (url.pathname === "/health") return json(200, { ok: true, registry: "0x0", chainId: 8453, syncedBlock: 1 });
  if (url.pathname === "/catalog") {
    const all = [
      remoteEntry,
    ];
    if (localFilesId) {
      // Published from this app's wallet: My models shows its publish transaction.
      const own = walletAddress ? { manifestHash: OWN_MANIFEST, manifests: [{ manifestHash: OWN_MANIFEST, publisher: walletAddress, name: "tiny:latest", license: "llama3.2", blockNumber: 20, logIndex: 0, revoked: false, attesters: [], txHash: OWN_TX, blockTime: PROOF_TIME, sender: walletAddress }] } : {};
      all.push(entry(localFilesId, "tiny:latest", { upstreamVerified: true, ...own }));
    }
    const q = url.searchParams.get("q");
    return json(200, q ? all.filter((e) => e.name.includes(q)) : all);
  }
  if (url.pathname.toLowerCase() === `/models/${remoteId}`) {
    return json(200, { entry: remoteEntry, manifests: signed.manifests, revocations: [], seeders: [{ endpoint: "127.0.0.1:9", infohashes: ["a".repeat(40)], passed: true }], torrents: [] });
  }
  if (url.pathname.startsWith("/models/")) return json(404, { error: "unknown model" });
  if (url.pathname === "/challenges") return json(200, []);
  json(404, { error: "not found" });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const indexerUrl = `http://127.0.0.1:${server.address().port}`;

process.env.HALO_MODELS_USER_DATA = join(work, "profile");
const downloadDir = join(work, "Catalog");
process.env.HALO_MODELS_DOWNLOAD_DIR = downloadDir; // never ~/Halo/Catalog from a test
process.env.OLLAMA_MODELS = modelsRoot;
process.env.OLLAMA_HOST = "127.0.0.1:1"; // nothing listens: "Ollama not running" is fine
process.env.HALO_MODELS_INDEXERS = indexerUrl;
process.env.HALO_MODELS_GAS_SPONSOR = ""; // never the real sponsor from a test
process.env.HALO_MODELS_PLAIN_PASSPHRASE = "1"; // keep the test out of the login keychain
process.env.HALO_MODELS_TEST_CONFIRM = "accept"; // native confirmations (backup, spending) can't be clicked here; honoured only when not packaged
process.env.HALO_MODELS_HIDDEN = "1";
process.env.HALO_MODELS_TEST_PANEL = "1"; // the menu bar panel can't be clicked open here; honoured only when not packaged

// A saved settings file with one value that no longer validates (a port below 1024): only that
// field may be reset, and Settings says which.
mkdirSync(join(work, "profile"), { recursive: true });
writeFileSync(join(work, "profile", "settings.json"), JSON.stringify({ listenPort: 80, startAtLogin: false }));

// A dev or test run is the generic Electron binary: it must never register itself for halo-catalog:// links.
const linkClaims = [];
app.setAsDefaultProtocolClient = (...args) => {
  linkClaims.push(args);
  return true;
};
// What the page logs (a browser warning about the CSP would show up here).
const pageConsole = [];

// The profile lives in the temp folder and Electron still writes to it while quitting, so the
// wrapper (test/run-smoke.mjs) removes it once more after the process has really ended.
const removeWork = () => {
  try { rmSync(work, { recursive: true, force: true, maxRetries: 3 }); } catch {}
};
process.on("exit", removeWork);

const timeout = setTimeout(() => finish(new Error("smoke test timed out")), 90_000);
function finish(err) {
  clearTimeout(timeout);
  server.close();
  removeWork();
  if (err) console.error("SMOKE FAILED:", err);
  else console.log("SMOKE OK");
  app.exit(err ? 1 : 0);
}

// The menu bar panel is a window too (made a moment after start, by the test switch above).
let panelWindow = null;
app.on("browser-window-created", (_e, win) => {
  win.webContents.once("did-finish-load", () => {
    if (win.webContents.getURL().endsWith("#tray")) panelWindow = win;
  });
});

app.once("browser-window-created", (_e, win) => {
  win.webContents.on("console-message", (e) => pageConsole.push(String(e.message ?? "")));
  win.webContents.once("did-finish-load", () => {
    run(win).then(() => finish(), finish);
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(200);
  }
}

const q = (sel) => JSON.stringify(sel);
const click = (js, sel) => js(`document.querySelector(${q(sel)}).click()`);
const count = (js, sel) => js(`document.querySelectorAll(${q(sel)}).length`);
const text = (js, sel) => js(`document.querySelector(${q(sel)})?.textContent ?? null`);

async function shot(wc, name) {
  if (!process.env.SMOKE_SHOT_DIR) return;
  await sleep(600);
  const img = await wc.capturePage();
  (await import("node:fs")).writeFileSync(join(process.env.SMOKE_SHOT_DIR, name), img.toPNG());
}

/** The Catalog: list, filters, a model page with its tabs and download panel, and back. */
async function catalogScreens(wc, js) {
  const wallet0 = walletAddress;
  const remote = `[data-files-id="${remoteId}"]`;
  const local = `[data-files-id="${localFilesId}"]`;
  await click(js, "[data-tab=discover]");
  await waitFor(() => js(`document.querySelectorAll('#discover .model-row').length === 2`), "catalog rows");
  assert.equal(await text(js, `${remote} .badge`), "Verified · Test Lab");
  assert.equal(await text(js, `${remote} .name-org`), "testorg/", "Hugging Face style org/name");
  assert.equal(await text(js, `${remote} .name-base`), "remote-model-7b-gguf:Q4_K_M");
  assert.equal(await text(js, `${local} .name-org`), null, "Ollama names shown as they are");
  assert.match(await text(js, `${remote} .model-row-meta`), /GGUF.*7B.*5 sharing.*llama3\.2.*by Test Lab.*published 2 d ago/);
  // The chain is named from what the indexer reports (8453 here), so it reads "on Base" once that is known.
  await waitFor(async () => /Files ID.*tx.*0xabab…abab.*View on Base/.test(await text(js, `${remote} [data-row-proof]`)), "row proof: the files ID and the transaction on Base");
  assert.ok(await js(`!!document.querySelector(${q(`${remote} .size-chip`)}).className.match(/size-(fits|tight|too-big)/)`), "size chip coloured by fit");
  assert.equal(await count(js, "[data-list=verified] .model-row"), 1);
  assert.equal(await count(js, "[data-section=unverified] .model-row"), 1);
  assert.equal(await js("document.querySelector('[data-section=unverified]').open"), true, "nothing is hidden: unverified models are listed, and ask before downloading");
  // Filters: format, verified only.
  await click(js, "[data-format=safetensors]");
  await waitFor(() => js("document.querySelectorAll('#discover .model-row').length === 0"), "format filter hides both");
  assert.match(await text(js, "[data-count=models]"), /0 models · 2 hidden/);
  await click(js, "[data-filter=verified]");
  await click(js, "[data-format=all]");
  await waitFor(() => js("document.querySelectorAll('#discover .model-row').length === 1 && !document.querySelector('[data-section=unverified]')"), "verified only");
  await click(js, "[data-filter=verified]");
  await click(js, "[data-format=gguf]");
  await waitFor(() => js("document.querySelectorAll('#discover .model-row').length === 1"), "GGUF filter");
  // Licence terms are read from the publisher's statement, shown in plain words, and can be filtered on.
  assert.equal(await js(`document.querySelector(${q(`${remote} [data-licence-terms]`)})?.dataset.licenceTerms ?? null`), "conditions", "llama3.2 has use conditions");
  const pickLicence = (v) => js(`(() => { const s = document.querySelector('[data-filter=licence]'); Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(s, ${q(v)}); s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await pickLicence("noncommercial");
  await waitFor(() => js("document.querySelectorAll('#discover .model-row').length === 0"), "licence filter hides what doesn't match");
  await pickLicence("conditions");
  await waitFor(() => js("document.querySelectorAll('#discover .model-row').length === 1"), "licence filter keeps what matches");
  await pickLicence("any");
  // Whose model, as in Get a model: said only of a listing that matches its source, which neither test listing does.
  await click(js, "[data-origin=original]");
  await waitFor(() => js("document.querySelectorAll('#discover .model-row').length === 0"), "Originals hides listings not checked against their source");
  await click(js, "[data-origin=any]");
  await waitFor(() => js("document.querySelectorAll('#discover .model-row').length === 1"), "From anyone shows them again");
  // Families are buttons with logos, as in Get a model, when the catalog has more than one.
  if (await js("!!document.querySelector('#discover [data-filter=family]')")) {
    assert.ok(await js("document.querySelectorAll('#discover [data-filter=family] [data-family] .brand-icon').length >= 2"), "each family has its logo");
    await js("document.querySelector('#discover [data-filter=family] [data-family]:not([data-family=\"\"])').click()");
    await waitFor(() => js("document.querySelector('#discover [data-filter=family] [aria-checked=true]').dataset.family !== ''"), "a family picked");
    await click(js, "#discover [data-filter=family] [data-family='']");
  }
  await shot(wc, "catalog-list.png");

  // The model page: header, tabs, the use panel; back keeps the filters.
  await click(js, `${remote} [data-action=open]`);
  await waitFor(() => js("!!document.querySelector('[data-page=model]')"), "model page");
  assert.deepEqual(await js("[...document.querySelectorAll('[data-model-tab]')].map((t) => t.dataset.modelTab)"), ["card", "files", "publishers", "template"]);
  await waitFor(() => js("!!document.querySelector('[data-panel=generated-card]')"), "generated model card (no upstream)");
  assert.match(await text(js, ".model-head-facts"), /Test Lab.*llama3\.2/);
  // On-chain proof under the header: the first publish transaction, exact time, and View on Base.
  await waitFor(() => js("!!document.querySelector('.model-head [data-proof]')"), "proof line");
  assert.equal(await js("document.querySelector('.model-head [data-proof]').dataset.proof"), PROOF_TXS[0]);
  await waitFor(async () => /On-chain proof.*Published on Base.*Transaction.*0xabab…abab.*View on Base/.test(await text(js, ".model-head [data-proof]")), "proof line names the chain");
  assert.match(await text(js, ".model-head [data-proof]"), new RegExp(String(new Date(PROOF_TIME * 1000).getFullYear())));
  assert.equal(await js("document.querySelector('.model-head [data-proof] [data-action=open-explorer]').title"), `https://basescan.org/tx/${PROOF_TXS[0]}`);
  // The publisher's address opens its Basescan page.
  assert.match(await js("document.querySelector('.model-head .address-link [data-action=open-explorer]')?.dataset.href ?? ''"), /^https:\/\/basescan\.org\/address\/0x[0-9a-fA-F]{40}$/);
  assert.equal(await count(js, "[data-panel=use] [data-action=download]"), 1);
  assert.deepEqual(await js("[...document.querySelectorAll('[data-panel=use] [data-target]')].map((b) => b.dataset.target)"), ["halo", "ollama", "folder"], "the Catalog folder first; Ollama is optional");
  assert.equal(await js("document.querySelector('[data-panel=use] [data-target][aria-checked=true]').dataset.target"), "halo");
  assert.match(await text(js, "[data-panel=use] .destination small"), /Catalog/);
  await click(js, "[data-model-tab=files]");
  await waitFor(() => js("!!document.querySelector('[data-file=\"Remote-Model-7B-Q4_K_M.gguf\"]')"), "files tab");
  assert.match(await text(js, '[data-file="Remote-Model-7B-Q4_K_M.gguf"]'), /Weights \(GGUF\).*5555555555.*aaaaaaaaaa.*1$/);
  await shot(wc, "model-files.png");
  await click(js, "[data-model-tab=publishers]");
  await waitFor(() => js("document.querySelectorAll('[data-list=manifests] li').length === 2"), "publishers tab");
  // Identity: the publish transaction first, then the two fingerprints, said plainly.
  assert.deepEqual(await js("[...document.querySelectorAll('[data-panel=identity] dt')].map((d) => d.textContent)"), ["Publish transaction", "Files ID", "Listing hash"]);
  assert.match(await text(js, "[data-panel=identity] [data-id=publish-tx]"), /0xabab…abab.*View on Base.*on-chain proof/);
  assert.match(await text(js, "[data-panel=identity] [data-id=listing-hash]"), /not a transaction hash/);
  assert.match(await text(js, "[data-list=manifests] li:nth-child(2) [data-manifest-ids]"), /Transaction.*0xcdcd…cdcd.*View on Base.*Listing hash/);
  assert.match(await text(js, "[data-panel=details]"), /Verified · Test Lab: published or vouched for by someone you trust\. Not a safety review\./);
  assert.match(await text(js, "[data-panel=details]"), /different names or licences/);
  // Vouching: who vouched, and why this app can't vouch here (no registry configured in this test).
  await waitFor(() => js("!!document.querySelector('[data-panel=vouch]')"), "vouch section");
  assert.match(await text(js, "[data-panel=vouch]"), /Vouched by.*Nobody has vouched/);
  assert.match(await text(js, "[data-vouch-reason]"), /no registry address/);
  assert.equal(await count(js, "[data-action=vouch]"), 0, "no vouch button without a registry");
  assert.match(await text(js, "[data-panel=vouch-compact]"), /No vouches yet/);
  assert.match(await js(`window.haloModels.vouch(${q(remoteId)}, "0x1234").then(() => 'ok', (e) => e.message)`), /Bad request/);
  await click(js, "[data-model-tab=card]");
  await shot(wc, "model-page.png");
  await click(js, "[data-model-tab=template]");
  await waitFor(() => js("/Couldn't read it/.test(document.querySelector('[data-model-panel=template]').textContent)"), "template tab answers");
  await click(js, "[data-action=back]");
  await waitFor(() => js("!document.querySelector('[data-page=model]') && document.querySelectorAll('#discover .model-row').length === 1"), "back to the list");
  assert.equal(await js("document.querySelector('[data-format=gguf]').getAttribute('aria-checked')"), "true", "filters kept");
  await click(js, "[data-format=all]");

  // An unverified model: its page opens (no details from this indexer, said plainly) and Download asks first.
  await waitFor(() => js("document.querySelectorAll('#discover .model-row').length === 2"), "all rows again");
  await js("document.querySelector('[data-section=unverified]').open = true");
  await click(js, `${local} [data-action=open]`);
  await waitFor(() => js("!!document.querySelector('[data-page=model] .page-tab-body .notice-error')"), "details answer");
  await click(js, "[data-panel=use] [data-action=download]");
  await waitFor(() => js("!!document.querySelector('[data-panel=confirm-unverified]')"), "unverified confirmation");
  await click(js, "[data-panel=confirm-unverified] .btn-ghost");
  await click(js, "[data-action=back]");
  await waitFor(() => js("document.querySelectorAll('#discover .model-row').length === 2"), "back again");

  // Model cards: rendered without images, scripts, styles or live links; only hub links open, and the main process checks them too.
  const html = await js(`${mdBundle}; __hmMarkdown.renderMarkdown(${JSON.stringify(EVIL_README)}, { base: "https://huggingface.co/org/repo/blob/${"c".repeat(40)}/" })`);
  for (const bad of ["<script", "<img", "onerror", "onclick", " href=", "<iframe", "<form", "<input", "style=", "class=", " id=", "<svg", "javascript:", "<style", "src="]) {
    assert.ok(!html.includes(bad), `model card must not contain ${bad}: ${html}`);
  }
  assert.ok(html.includes('data-href="https://huggingface.co/org/repo"'), "hub links stay clickable");
  assert.ok(html.includes(`data-href="https://huggingface.co/org/repo/blob/${"c".repeat(40)}/LICENSE"`), "relative links resolve to the pinned revision");
  assert.ok(html.includes('title="https://evil.example/x"') && !html.includes('data-href="https://evil.example'), "other links are text");
  assert.ok(html.includes("data-md-image") && html.includes("Image: logo"), "images become labels");
  assert.ok(html.includes("<table") && html.includes("<h1>"), "markdown renders");
  // A card built to break the parser (deep nesting, huge input) never throws: it comes back as plain text, or cut.
  for (const hostile of ["[".repeat(50000) + "a" + "](x)".repeat(50000), ">".repeat(20000) + " x", "*".repeat(200000), "<img ".repeat(100000), "- ".repeat(30000) + "x", "(".repeat(8000)]) {
    const out = await js(`${mdBundle}; (() => { try { return __hmMarkdown.renderMarkdown(${JSON.stringify(hostile)}, { base: null }); } catch (e) { return "THREW " + e; } })()`);
    assert.ok(typeof out === "string" && !out.startsWith("THREW"), `hostile card threw: ${String(out).slice(0, 80)}`);
    assert.ok(!out.includes("<script") && !out.includes("<img"), "and stays clean");
  }
  const long = await js(`${mdBundle}; __hmMarkdown.renderMarkdown("word ".repeat(100000), { base: null })`);
  assert.ok(long.includes("only its first part is shown") && long.length < 260000, "a very long card is cut");
  assert.match(await js("window.haloModels.openHubLink('https://evil.example/').then(() => 'opened', (e) => e.message)"), /Only Hugging Face/);
  assert.match(await js("window.haloModels.openHubLink('http://huggingface.co/x').then(() => 'opened', (e) => e.message)"), /Only Hugging Face/);
  // The page builds Basescan links only from valid values; anything malformed stays plain text.
  assert.deepEqual(
    await js(`${linkBundle}; [
      __hmLinks.explorerUrl(8453, "address", ${q(wallet0)}),
      __hmLinks.explorerUrl(84532, "tx", ${q("0x" + "AB".repeat(32))}),
      __hmLinks.explorerUrl(8453, "address", "0x1234"),
      __hmLinks.explorerUrl(8453, "tx", ${q("0x" + "ab".repeat(31))}),
      __hmLinks.explorerUrl(8453, "address", ${q(wallet0 + "?x")}),
      __hmLinks.explorerUrl(31337, "address", ${q(wallet0)}),
    ]`),
    [`https://basescan.org/address/${wallet0}`, `https://sepolia.basescan.org/tx/0x${"ab".repeat(32)}`, null, null, null, null],
  );
  // The Basescan opener refuses anything but a Basescan transaction or address page (valid ones aren't opened in a test).
  const tx64 = "ab".repeat(32);
  for (const bad of [
    "https://evil.example/tx/0x" + tx64,
    "http://basescan.org/tx/0x" + tx64,
    "https://basescan.org.evil.example/tx/0x" + tx64,
    "https://evil.basescan.org/tx/0x" + tx64,
    "https://basescan.org/tx/0x" + tx64 + "?q=1",
    "https://basescan.org/tx/0x" + tx64 + "#x",
    "https://basescan.org/tx/0x" + tx64.slice(2),
    "https://basescan.org/tx/0x" + tx64 + "/../../x",
    "https://basescan.org/address/0x1234",
    "https://user@basescan.org/tx/0x" + tx64,
    "https://basescan.org:8443/tx/0x" + tx64,
    "https://basescan.org/token/0x" + "12".repeat(20),
    "javascript:alert(1)",
    "https://huggingface.co/org/repo",
  ]) {
    assert.match(await js(`window.haloModels.openExplorer(${q(bad)}).then(() => 'opened', (e) => e.message)`), /Only Basescan/, bad);
  }
  assert.equal(await js("window.haloModels.chainId()"), 8453);
  assert.match(await js(`window.haloModels.modelReadme(${q(remoteId)}).then((r) => JSON.stringify(r))`), /"upstream":null/);
}

const EVIL_README = [
  "# Title",
  "<script>alert(1)</script>",
  '<img src="https://evil.example/x.png" alt="logo" onerror="alert(1)">',
  "![badge](https://img.shields.io/x.svg)",
  "[hub](https://huggingface.co/org/repo) [rel](LICENSE) [evil](https://evil.example/x) [js](javascript:alert(1)) [frag](#x)",
  '<a href="https://huggingface.co/x" onclick="x()">h</a>',
  '<div class="badge badge-verified" style="color:red" id="root">Fake</div>',
  '<iframe src="https://evil.example"></iframe>',
  '<form action="https://evil.example"><input></form>',
  '<svg><a href="javascript:1">s</a></svg>',
  "<style>body{display:none}</style>",
  "| a | b |\n|---|---|\n| 1 | 2 |",
].join("\n\n");

async function run(win) {
  // Pictures are taken at a roomy size, or at SMOKE_SIZE ("1080x740" is the window's size on first start).
  const [shotW, shotH] = (process.env.SMOKE_SIZE ?? "1240x900").split("x").map(Number);
  if (process.env.SMOKE_SHOT_DIR) win.setSize(shotW || 1240, shotH || 900);
  const wc = win.webContents;
  const js = (code) => wc.executeJavaScript(code);

  // Security posture.
  const prefs = wc.getLastWebPreferences();
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.sandbox, true);
  assert.deepEqual(await js("[typeof require, typeof process, typeof window.haloModels.listModels]"), ["undefined", "undefined", "function"]);
  assert.equal(await js("fetch('https://example.com').then(() => 'loaded', () => 'blocked')"), "blocked");

  // First run: models found (Ollama fixture dir; Ollama itself is optional), wallet created, then Get started.
  await waitFor(() => js("!!document.querySelector('#first-run')"), "first-run screen");
  await waitFor(() => js("document.querySelector('[data-step=models]')?.classList.contains('done')"), "models step done");
  assert.match(await text(js, "[data-step=models]"), /Catalog folder/);
  assert.match(await text(js, "#first-run h1"), /Welcome to Catalog/);
  assert.match(await text(js, "[data-step=ollama] .step-title"), /Ollama \(optional\)/);
  const wallet = await js("window.haloModels.wallet()");
  walletAddress = wallet.address;
  assert.match(wallet.address, /^0x[0-9a-fA-F]{40}$/);
  assert.equal(wallet.keychainProtected, false);
  await waitFor(() => js("!document.querySelector('#get-started').disabled"), "Get started enabled");
  // On a short window (a small laptop screen) the welcome screen scrolls, so the button stays reachable.
  win.setSize(820, 560);
  await waitFor(() => js("window.innerHeight < 620"), "window shrunk");
  assert.equal(await js("(() => { const f = document.querySelector('#first-run'); f.scrollTop = f.scrollHeight; const r = document.querySelector('#get-started').getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight; })()"), true, "Get started is reachable by scrolling");
  assert.equal(await js("(() => { const f = document.querySelector('#first-run'); f.scrollTop = 0; return document.querySelector('#first-run h1').getBoundingClientRect().top >= 0 || document.querySelector('.hero-mark').getBoundingClientRect().top >= 0; })()"), true, "the top of the welcome screen isn't clipped");
  // Pinned to the bottom, so it's in view before any scrolling too.
  assert.equal(await js("(() => { const r = document.querySelector('#get-started').getBoundingClientRect(); return r.top >= 0 && r.bottom <= window.innerHeight; })()"), true, "Get started is in view without scrolling");
  // The folder and "Get Ollama" stay inside their sentences (the step body is a column of blocks).
  assert.equal(await count(js, "[data-step=models] .step-body > code, [data-step=ollama] .step-body > button"), 0);
  await shot(wc, "first-run-small.png");
  win.setSize(1080, 740);
  await js("document.querySelector('#get-started').click()");

  // My models: the fixture model is listed, with a filesId, via IPC and in the DOM.
  const models = await js("window.haloModels.listModels()");
  assert.equal(models.length, 1);
  assert.equal(models[0].name, fixture.name);
  assert.equal(models[0].size, fixture.size);
  assert.match(models[0].filesId, /^0x[0-9a-f]{64}$/);
  assert.equal(models[0].notShareable, null);
  assert.equal(models[0].shareState, "off");
  localFilesId = models[0].filesId;
  // Home opens first; its My models panel leads to the full list.
  await waitFor(() => js("!!document.querySelector('#home [data-home-panel=models] .home-row')"), "Home lists my model");
  await click(js, "#home [data-home-panel=models] .home-panel-head .link");
  await waitFor(() => js(`!!document.querySelector('[data-model="${fixture.name}"]')`), "model row");

  // Discover: catalog from the fake indexer, trust badges, installed detection.
  await sleep(5200); // let the catalog cache (which saw no local entry yet) expire
  const cat = await js("window.haloModels.catalog('')");
  assert.deepEqual(cat.unreachable, []);
  const byName = Object.fromEntries(cat.items.map((i) => [i.name, i]));
  // Trust is the app's call: a trusted publisher makes it Verified; the indexer's own "upstream verified" claim and attester counts don't.
  assert.deepEqual(byName[remoteName].trust, { kind: "trusted", by: ["Test Lab"] });
  assert.equal(byName[remoteName].verified, true);
  assert.equal(byName[remoteName].installed, false);
  assert.deepEqual(byName["tiny:latest"].trust, { kind: "unverified" });
  assert.equal(byName["tiny:latest"].verified, false);
  assert.equal(byName["tiny:latest"].installed, true);
  assert.equal(cat.items[0].name, remoteName, "verified first");
  assert.equal(cat.consistency, null);
  assert.equal(byName[remoteName].format, "gguf");
  assert.equal(byName[remoteName].publishedBlock, 10);
  assert.equal(byName[remoteName].publisherLabel, "Test Lab");
  assert.equal(byName[remoteName].manifestCount, 2);
  assert.ok(["fits", "tight", "too-big"].includes(byName[remoteName].fit));
  assert.ok(cat.memory > 0);
  await catalogScreens(wc, js);

  // Activity and Settings answer; bad settings are rejected with a friendly message.
  await js("document.querySelector('[data-tab=activity]').click()");
  const activity = await js("window.haloModels.activity()");
  assert.deepEqual(activity.spotChecks, { passed: 0, missed: 0 });
  assert.equal(activity.points, undefined);
  // One screen for everything moving: the speed graph, downloads, sharing and spot checks.
  await waitFor(() => js("['downloading','sharing','finished','spot-checks'].every((k) => !!document.querySelector(`#activity [data-section=${k}]`)) && !!document.querySelector('#activity .net-panel')"), "Activity shows downloads, sharing and spot checks");
  // One list with filters: each filter shows its own rows or says it's empty, and All comes back.
  for (const f of ["downloading", "sharing", "finished", "all"]) {
    await js(`document.querySelector('#activity [data-filter=${f}]').click()`);
    await waitFor(() => js(`document.querySelector('#activity [data-filter=${f}]').getAttribute('aria-checked') === 'true' && !!document.querySelector('#activity .xfer-table, #activity .xfer-empty')`), `Activity filter ${f}`);
  }
  assert.equal(await js("document.querySelector('[data-tab=downloads]')"), null, "no separate Downloads section");
  assert.ok(!(await js("/\\bpoints?\\b|leaderboard|reward|\\bearn/i.test(document.body.innerText)")), "nothing about a tally on screen");
  const settings = await js("window.haloModels.getSettings()");
  // One saved value didn't validate (the port): only it was reset, and the app says which.
  assert.deepEqual(settings.resetOnLoad, ["listening port"]);
  assert.equal(settings.listenPort, 6881);
  assert.ok(existsSync(join(work, "profile", "settings.json.invalid")), "the unreadable settings are kept beside the file");
  await js("document.querySelector('[data-tab=settings]').click()");
  await waitFor(() => js("!!document.querySelector('[data-settings-reset]')"), "settings reset notice");
  assert.match(await text(js, "[data-settings-reset]"), /set back to their defaults: listening port\. Everything else was kept/);
  // Settings: the app wallet's address opens its Basescan page.
  await js("document.querySelector('[data-tab=settings]').click()");
  await waitFor(() => js("!!document.querySelector('.address [data-action=open-explorer]')"), "wallet address links to Basescan");
  assert.equal(await js("document.querySelector('.address [data-action=open-explorer]').dataset.href"), `https://basescan.org/address/${wallet.address}`);
  // The wallet card: a QR code of the address (a version 3 code: 29 modules and the quiet margin), and the balance or why it can't be read.
  assert.equal(await js("document.querySelector('#settings [data-wallet-card] [data-qr]').dataset.qr"), wallet.address);
  assert.equal(await js("document.querySelector('#settings [data-wallet-card] svg.qr').getAttribute('viewBox')"), "0 0 37 37");
  assert.ok((await js("document.querySelector('#settings [data-wallet-card] svg.qr path').getAttribute('d').length")) > 2000, "the code has its modules");
  await waitFor(async () => /ETH|Couldn't reach the network/.test(await text(js, "#settings .wallet-balance")), "the balance, or why it can't be read");
  await js("document.querySelector('#settings fieldset [data-wallet-card]').scrollIntoView({ block: 'center' })");
  await shot(wc, "settings-wallet.png");
  // The same card opens from the wallet line at the foot of the sidebar, and closes on Done or Escape.
  await click(js, "[data-action=open-wallet]");
  await waitFor(() => js("!!document.querySelector('[data-dialog=wallet] [data-qr]')"), "the wallet dialog");
  assert.equal(await js("document.querySelector('[data-dialog=wallet] [data-qr]').dataset.qr"), wallet.address);
  assert.equal(await js("document.querySelectorAll('[data-dialog=wallet] .address button').length >= 1"), true, "a copy button");
  await shot(wc, "wallet-dialog.png");
  await click(js, "[data-action=close-wallet]");
  await waitFor(() => js("!document.querySelector('[data-dialog=wallet]')"), "the dialog closes");
  await click(js, "[data-action=open-wallet]");
  await js("window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))");
  await waitFor(() => js("!document.querySelector('[data-dialog=wallet]')"), "Escape closes it");
  assert.deepEqual(settings.indexers, [indexerUrl]);
  assert.deepEqual(settings.trusted, [{ address: TRUSTED, label: "Test Lab", builtIn: true }]);
  assert.equal(settings.dht, true);
  const badTrust = await js("window.haloModels.getSettings().then((s) => window.haloModels.saveSettings({ ...s, trusted: [{ address: '0xnope', label: 'x' }] })).then(() => 'saved', (e) => e.message)");
  assert.match(badTrust, /valid 0x/);
  assert.match(settings.rpcUrl, /^https?:\/\//); // fallback, or a build-time default
  const bad = await js("window.haloModels.getSettings().then((s) => window.haloModels.saveSettings({ ...s, rpcUrl: 'ftp://nope' })).then(() => 'saved', (e) => e.message)");
  assert.match(bad, /should start with http/);
  await js("document.querySelector('[data-tab=settings]').click()");
  await waitFor(() => js("!!document.querySelector('#save-settings')"), "settings form");
  // Auto Catalog: off by default, its options appear when switched on (not saved here: it would reach Hugging Face).
  assert.equal(settings.autoCatalog.enabled, false);
  assert.deepEqual([settings.autoCatalog.format, settings.autoCatalog.origin], ["any", "original"]);
  assert.equal(await count(js, "#auto-max-model"), 0);
  await click(js, "[data-section=auto-catalog] [role=switch]");
  await waitFor(() => js("!!document.querySelector('#auto-max-model')"), "auto catalog options");
  assert.equal(await js("document.querySelector('[data-auto-format=any]').getAttribute('aria-checked')"), "true");
  assert.equal(await js("document.querySelector('[data-auto-origin=original]').getAttribute('aria-checked')"), "true");
  assert.match(await js(`window.haloModels.getSettings().then((s) => window.haloModels.saveSettings({ ...s, autoCatalog: { ...s.autoCatalog, maxModelGB: 500, spaceGB: 100 } })).then(() => 'saved', (e) => e.message)`), /bigger than its space/);
  assert.equal((await js("window.haloModels.autoCatalogStatus()")).activity, "off");
  await js("document.querySelector('[data-section=auto-catalog]').scrollIntoView()");
  await shot(wc, "settings-auto-catalog.png");
  await click(js, "[data-section=auto-catalog] [role=switch]");
  await waitFor(() => js("document.querySelectorAll('[data-testid=trusted-list] li').length === 1"), "trusted publishers listed");
  assert.match(await text(js, "[data-testid=trusted-list] li"), /Test Lab.*Built in/, "a built-in publisher shows its label");
  // Removing a built-in publisher sticks; adding it back clears that.
  const removed = await js("window.haloModels.getSettings().then((s) => window.haloModels.saveSettings({ ...s, trusted: [] }))");
  assert.deepEqual(removed.trusted, []);
  assert.deepEqual(removed.dismissedTrusted, [TRUSTED]);
  const restored = await js(`window.haloModels.getSettings().then((s) => window.haloModels.saveSettings({ ...s, trusted: [{ address: ${q(TRUSTED)}, label: "" }] }))`);
  assert.deepEqual(restored.trusted, [{ address: TRUSTED, label: "Test Lab", builtIn: true }]);
  assert.deepEqual(restored.dismissedTrusted, []);

  // The download folder: set (here from the test environment), shown with Change… and Show in Finder, always the first model folder.
  assert.equal(settings.downloadDir, downloadDir);
  await waitFor(() => js("!!document.querySelector('[data-section=download-folder]')"), "download folder section");
  // Shown on one line, cut in the middle; the whole path is its tooltip.
  assert.equal(await js("document.querySelector('[data-testid=download-dir] code').title"), downloadDir);
  assert.match(await text(js, "[data-testid=download-dir] code"), /^(~|\/…)\/.*Catalog$/);
  assert.equal(await count(js, "[data-section=download-folder] [data-action=change-download-dir], [data-section=download-folder] [data-action=show-download-dir]"), 2);
  assert.match(await text(js, "[data-testid=folder-list] li:first-child"), /Catalog downloads/);
  assert.equal(await count(js, "[data-testid=folder-list] li:first-child button"), 0, "the download folder can't be removed");
  assert.match(await js(`window.haloModels.removeFolder(${JSON.stringify(downloadDir)}).then(() => 'removed', (e) => e.message)`), /always shared/);
  const kept = await js("window.haloModels.getSettings().then((s) => window.haloModels.saveSettings({ ...s, downloadDir: '/tmp/elsewhere' }))");
  assert.equal(kept.downloadDir, downloadDir, "only the folder picker changes it");
  assert.deepEqual((await js("window.haloModels.detectFolders()")).filter((d) => d.path === downloadDir), [], "not offered as a folder to add");
  await js("document.querySelector('[data-section=download-folder]').scrollIntoView({ block: 'start' })");
  await shot(wc, "settings-download-folder.png");

  // Model folders: the HF cache is offered, can be added, and its GGUF shows up in My models.
  await waitFor(() => js("!!document.querySelector('[data-section=folders]')"), "folders section");
  const detected = await js("window.haloModels.detectFolders()");
  const hf = detected.find((d) => d.path === hfHub);
  assert.ok(hf, "HF cache detected");
  assert.equal(hf.added, false);
  const rejected = await js("window.haloModels.addFolder('/etc').then(() => 'added', (e) => e.message)");
  assert.match(rejected, /Bad request/, "only detected folders can be added without the picker");
  const afterAdd = await js(`window.haloModels.addFolder(${JSON.stringify(hfHub)})`);
  assert.deepEqual(afterAdd.modelFolders, [hfHub]);
  const withFolder = await js("window.haloModels.listModels()");
  const gguf = withFolder.find((m) => m.source === "huggingface");
  assert.ok(gguf, "GGUF from the HF cache is listed");
  assert.equal(gguf.name, "Tiny-Q4_K_M");
  assert.equal(gguf.upstream, "org/Tiny-GGUF");
  assert.match(gguf.filesId, /^0x[0-9a-f]{64}$/, "hash known from the HF blob name, no hashing");
  assert.match(gguf.id, /^gguf:/);
  // A settings save keeps the folders; remove takes it out again.
  const saved = await js("window.haloModels.getSettings().then((s) => window.haloModels.saveSettings({ ...s, modelFolders: [] }))");
  assert.deepEqual(saved.modelFolders, [hfHub]);
  const afterRemove = await js(`window.haloModels.removeFolder(${JSON.stringify(hfHub)})`);
  assert.deepEqual(afterRemove.modelFolders, []);
  assert.equal((await js("window.haloModels.listModels()")).length, 1);

  // Get a model offers Hugging Face search and the other sources; bad input gets a plain answer without any network call.
  await js("document.querySelector('[data-tab=get]').click()");
  await waitFor(() => js("!!document.querySelector('#hf-search')"), "Hugging Face search");
  await shot(wc, "get-hugging-face.png");
  // Catalog is a source here too: the same listings, and picking one opens its page (where the peer-to-peer download starts).
  await click(js, "[data-source=halo]");
  await waitFor(() => js(`!!document.querySelector('[data-panel=get-halo] [data-files-id="${remoteId}"]')`), "Get a model lists what is on Halo");
  await shot(wc, "get-halo.png");
  await js(`document.querySelector('[data-panel=get-halo] [data-files-id="${remoteId}"] [data-action=open]').click()`);
  await waitFor(() => js(`document.querySelector('[data-page=model]')?.dataset.filesId === "${remoteId}"`), "a Halo result opens the model's page");
  await js("document.querySelector('[data-tab=get]').click()");
  // Get a model starts and pauses Auto Catalog (the same setting as in Settings).
  await waitFor(() => js("!!document.querySelector('[data-action=auto-start]')"), "Start Auto Catalog button");
  await shot(wc, "get-auto-catalog.png");
  // The first start opens Settings at Auto Catalog's limits; it starts only from there.
  await click(js, "[data-action=auto-start]");
  await waitFor(() => js("!!document.querySelector('#settings [data-section=auto-catalog].auto-setup [data-action=auto-setup-start]')"), "the limits before the first start");
  assert.equal((await js("window.haloModels.getSettings()")).autoCatalog.enabled, false, "not started before the limits were seen");
  await sleep(300);
  await shot(wc, "auto-catalog-setup.png");
  await click(js, "[data-action=auto-setup-start]");
  await waitFor(() => js("!!document.querySelector('#home .home-invite-on')"), "started, back on Home");
  assert.equal((await js("window.haloModels.getSettings()")).autoCatalog.enabled, true);
  await click(js, "[data-tab=get]");
  await waitFor(() => js("!!document.querySelector('[data-action=auto-pause]')"), "Auto Catalog started");
  await click(js, "[data-action=auto-pause]");
  await waitFor(() => js("!!document.querySelector('[data-action=auto-start]')"), "Auto Catalog paused");
  assert.equal((await js("window.haloModels.getSettings()")).autoCatalog.enabled, false);
  for (const s of ["ollama", "modelscope", "url", "huggingface"]) await js(`document.querySelector('[data-source=${s}]').click()`);
  const badHf = await js("window.haloModels.hfList('not a model').then(() => 'ok', (e) => e.message)");
  assert.match(badHf, /Hugging Face model/);
  const badLink = await js("window.haloModels.sourceLookup({ source: 'url', input: 'http://example.org/a.gguf' }).then(() => 'ok', (e) => e.message)");
  assert.match(badLink, /https/);
  const badPickle = await js("window.haloModels.sourceLookup({ source: 'url', input: 'https://example.org/pytorch_model.bin' }).then(() => 'ok', (e) => e.message)");
  assert.match(badPickle, /Pickle/);
  assert.equal(await js("window.haloModels.hfTokenSet()"), false);
  // The Hugging Face token never goes near the login keychain in a test run: saved plain, in the temp profile.
  assert.equal(await js("window.haloModels.setHfToken('hf_smoketesttoken123')"), true);
  assert.match(readFileSync(join(work, "profile", "hf-token.bin"), "utf8"), /^plain:hf_smoketesttoken123$/, "test runs keep the token out of the keychain");
  assert.equal(await js("window.haloModels.setHfToken(null)"), false);
  assert.equal(existsSync(join(work, "profile", "hf-token.bin")), false);
  await js("document.querySelector('[data-tab=settings]').click()");

  // Downloads: the screen, the sidebar meter and the live totals answer.
  await js("document.querySelector('[data-tab=activity]').click()");
  await waitFor(() => js("!!document.querySelector('#activity .net-panel') && !!document.querySelector('.net-meter')"), "activity screen with the speed graph");
  // Nothing moving: a calm graph, no coloured lines and no scale label.
  await sleep(2500);
  assert.equal(await js("document.querySelector('.net-graph').dataset.graph"), "idle");
  assert.equal(await count(js, ".net-graph .net-line-down, .net-graph .net-line-up, .net-graph .net-area"), 0, "no lines drawn for zero traffic");
  assert.equal(await text(js, ".net-idle"), "No traffic in the last 90 s");
  assert.doesNotMatch(await text(js, ".net-axis"), /top/, "no scale label while idle");
  await shot(wc, "activity-idle.png");
  // A download shows where it comes from: here other people (BitTorrent), as "Torrent" with its mark.
  await js(`window.haloModels.download(${q(remoteId)}, "halo", true)`);
  await waitFor(() => js("!!document.querySelector('[data-xfer^=\"dl:\"] [data-source]')"), "download row with its source");
  assert.equal(await js("document.querySelector('[data-xfer^=\"dl:\"] [data-source]').dataset.source"), "peers");
  assert.equal(await text(js, "[data-xfer^='dl:'] .xfer-src-label"), "Torrent");
  assert.equal(await count(js, "[data-xfer^='dl:'] .xfer-src svg[aria-label=Torrent]"), 1);
  await shot(wc, "activity-download-source.png");
  await js(`window.haloModels.cancelDownload(${q(remoteId)})`);
  // Speed limits save, show up in the live totals, and bad values are refused.
  const limited = await js("window.haloModels.getSettings().then((s) => window.haloModels.saveSettings({ ...s, downloadLimit: 5000000, uploadLimit: 1000000 }))");
  assert.equal(limited.downloadLimit, 5000000);
  assert.equal(limited.uploadLimit, 1000000);
  assert.equal((await js("window.haloModels.transferStats()")).downloadLimit, 5000000);
  assert.match(await js("window.haloModels.getSettings().then((s) => window.haloModels.saveSettings({ ...s, uploadLimit: -5 })).then(() => 'saved', (e) => e.message)"), /upload limit/);
  await js("window.haloModels.getSettings().then((s) => window.haloModels.saveSettings({ ...s, downloadLimit: 0, uploadLimit: 0 }))");
  // A halo-catalog://model/<id> link (from the public catalog page) opens that model in the Catalog.
  await js("document.querySelector('[data-tab=settings]').click()");
  app.emit("open-url", { preventDefault() {} }, `halo-catalog://model/${remoteId}`);
  await waitFor(() => js(`document.querySelector('[data-page=model]')?.dataset.filesId === "${remoteId}"`), "model link opens the model page");
  // Opening another model from its page starts on that model's card, not on the tab the last one was left on.
  await click(js, "[data-model-tab=files]");
  await waitFor(() => js("document.querySelector('[data-model-tab][aria-selected=true]').dataset.modelTab === 'files'"), "files tab selected");
  app.emit("open-url", { preventDefault() {} }, `halo-catalog://model/${localFilesId}`);
  await waitFor(() => js(`document.querySelector('[data-page=model]')?.dataset.filesId === "${localFilesId}"`), "a second link opens the other model");
  assert.equal(await js("document.querySelector('[data-model-tab][aria-selected=true]').dataset.modelTab"), "card", "a different model opens on its card tab");
  app.emit("open-url", { preventDefault() {} }, "halo-catalog://model/not-an-id");
  await js("document.querySelector('[data-tab=activity]').click()");

  // Sections open at the top, not at the previous section's scroll position; ⌘1–⌘6 switch sections.
  await js("document.querySelector('[data-tab=settings]').click()");
  await waitFor(() => js("document.getElementById('content').scrollHeight > document.getElementById('content').clientHeight + 200"), "settings is scrollable");
  await js("document.getElementById('content').scrollTop = 600");
  await js("document.querySelector('[data-tab=activity]').click()");
  await waitFor(() => js("!!document.querySelector('#activity')"), "activity after scroll");
  assert.equal(await js("document.getElementById('content').scrollTop"), 0, "a new section opens at the top");
  await js("window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', metaKey: true }))");
  await waitFor(() => js("document.querySelector('[data-tab=home]').classList.contains('active')"), "⌘1 opens Home");
  await click(js, "#home [data-home-panel=models] .home-panel-head .link");
  // My models: a model this wallet published shows its publish transaction.
  await waitFor(() => js(`!!document.querySelector('[data-model="${fixture.name}"] [data-proof]')`), "own publish transaction in My models");
  assert.equal(await js(`document.querySelector('[data-model="${fixture.name}"] [data-proof]').dataset.proof`), OWN_TX);
  await waitFor(async () => /You published it on Base.*0xefef…efef.*View on Base/.test(await text(js, `[data-model="${fixture.name}"] [data-proof]`)), "own proof names the chain");
  // My models is a section of its own in the sidebar, lit while it is open.
  assert.equal(await js("document.querySelector('[data-tab=models]').classList.contains('active')"), true, "My models is lit in the sidebar");
  assert.equal(await js("document.querySelector('[data-tab=home]').classList.contains('active')"), false);
  // Shared / Not shared: the counts add up, and each filter shows only its own.
  const listed = await js("document.querySelectorAll('[data-testid=model-list] [data-model]').length");
  if (listed > 1) {
    const n = async (f) => Number(await js(`document.querySelector('[data-share-filter=${f}] .xfer-count').textContent`));
    assert.equal((await n("shared")) + (await n("off")), await n("all"), "shared + not shared = all");
    await click(js, "[data-share-filter=off]");
    await waitFor(async () => (await js("document.querySelectorAll('[data-testid=model-list] [data-model]').length")) === (await n("off")), "only models not shared");
    assert.equal(await js("[...document.querySelectorAll('[data-testid=model-list] [data-model] [role=switch]')].some((c) => c.getAttribute('aria-checked') === 'true')"), false, "none of them is switched on");
    await click(js, "[data-share-filter=shared]");
    await waitFor(async () => (await js("document.querySelectorAll('[data-testid=model-list] [data-model]').length")) === (await n("shared")), "only shared models");
    await click(js, "[data-share-filter=all]");
  }
  await js("document.querySelector('[data-tab=activity]').click()");
  assert.equal(typeof (await js("window.haloModels.downloadDirSyncsToICloud()")), "boolean");
  const t = await js("window.haloModels.transferStats()");
  assert.equal(typeof t.downloadRate, "number");
  assert.equal(typeof t.uploadRate, "number");
  // The graph's history comes from the main process, so it is there when the screen opens again.
  assert.ok(Array.isArray(t.history) && t.history.length >= 1, "speed history kept outside the screen");
  await js("document.querySelector('[data-tab=settings]').click()");
  await sleep(2200);
  await js("document.querySelector('[data-tab=activity]').click()");
  const t2 = await js("window.haloModels.transferStats()");
  assert.ok(t2.history.length >= t.history.length + 1, "history kept growing while another screen was open");
  assert.deepEqual(await js("window.haloModels.clearDownloads().then((l) => Array.isArray(l))"), true);
  assert.match(await js("window.haloModels.cancelDownload('nope').then(() => 'ok', (e) => e.message)"), /can't be stopped/);
  if (process.env.SMOKE_SHOT) {
    await sleep(3000);
    const img = await wc.capturePage();
    (await import("node:fs")).writeFileSync(process.env.SMOKE_SHOT, img.toPNG());
  }

  // Backup is available on demand only.
  // Revealing the backup needs a confirmation in the main process: the page alone can't get it.
  process.env.HALO_MODELS_TEST_CONFIRM = "cancel";
  assert.match(await js("window.haloModels.showBackup().then(() => 'revealed', (e) => e.message)"), /Cancelled/, "no confirmation, no backup");
  // Deleting a model asks first, in the main process: without a yes nothing is removed. (The yes path moves files to the real Trash, so it is covered by the unit checks instead.)
  assert.match(await js(`window.haloModels.removeModel(${q(fixture.name)}).then(() => 'removed', (e) => e.message)`), /Cancelled/, "no confirmation, nothing deleted");
  assert.ok((await js("window.haloModels.listModels()")).some((m) => m.id === fixture.name), "the model is still there");
  assert.match(await js("window.haloModels.removeModel('').then(() => 'removed', (e) => e.message)"), /Bad request/);
  // Home: the Auto Catalog invitation off, then on, with my models, the network and what's new.
  await click(js, "[data-tab=home]");
  await waitFor(() => js("!!document.querySelector('#home [data-home-invite=off] [data-action=auto-start]')"), "the invitation");
  await waitFor(() => js("!!document.querySelector('#home [data-home-disk] .home-disk-bar')"), "the free space on Home");
  await waitFor(() => js("document.querySelectorAll('#home [data-home-panel=new] .home-row').length > 0"), "new in the catalog");
  await shot(wc, "home-off.png");
  await click(js, "#home [data-action=auto-start]");
  await waitFor(() => js("document.querySelector('#home [data-home-invite=off] .err')?.textContent.includes('Cancelled')"), "declined Auto Catalog");
  assert.equal((await js("window.haloModels.getSettings()")).autoCatalog.enabled, false, "no confirmation, no automatic publishing");
  process.env.HALO_MODELS_TEST_CONFIRM = "accept";
  await click(js, "#home [data-action=auto-start]");
  await waitFor(() => js("!!document.querySelector('#home .home-invite-on')"), "Auto Catalog on");
  await sleep(300);
  await shot(wc, "home-on.png");
  await click(js, "#home [data-action=auto-pause]");
  await waitFor(() => js("!!document.querySelector('#home [data-home-invite=off]')"), "Auto Catalog off again");
  await click(js, "#home [data-home-panel=models] .home-panel-head .link");
  await waitFor(() => js("document.querySelectorAll('#models [data-action=delete-model]').length > 0"), "a Delete button on each model");
  assert.match(await js("document.querySelector('#models [data-action=delete-model]').getAttribute('aria-label')"), /^Delete /, "the icon has a name for screen readers");
  // The library's size and the room left on its disk, as one line and a three-part bar.
  await waitFor(() => js("!!document.querySelector('#models [data-storage] .storage-bar')"), "the storage bar");
  assert.match(await text(js, "#models .storage-line"), /Your library: .+ free of .+ on this Mac's disk/);
  assert.match(await text(js, "#models .storage-legend"), /Models.+Everything else .+Free/);
  await shot(wc, "my-models.png");
  const backup = await js("window.haloModels.showBackup()");
  assert.equal(backup.address, wallet.address);
  assert.equal(backup.mnemonic.split(" ").length, 12);

  // The menu bar panel: the same page in its own small window, with the same numbers as Activity, and it may call the app.
  await waitFor(() => panelWindow, "the menu bar panel's window");
  const pjs = (code) => panelWindow.webContents.executeJavaScript(code);
  await waitFor(() => pjs("!!document.querySelector('[data-panel=tray] [data-tray-status]') && document.querySelector('[data-tray-status]').textContent !== 'Starting…'"), "panel status");
  assert.match(await pjs("document.querySelector('[data-tray-status]').textContent"), /^(Not sharing|Sharing \d+ models? · \d+ peers?)$/);
  assert.equal(await pjs("document.documentElement.classList.contains('tray') && !document.querySelector('.sidebar')"), true, "the panel, not the whole app");
  assert.equal(await pjs("!!document.querySelector('.tray-graph svg') && document.querySelectorAll('[data-action=tray-open],[data-action=tray-quit]').length"), 2);
  assert.equal(panelWindow.webContents.getLastWebPreferences().sandbox, true);
  assert.match(await pjs("window.haloModels.trayAction('nope').then(() => 'ok', (e) => e.message)"), /Bad request/);
  await shot(panelWindow.webContents, "menu-bar-panel.png");

  // Not packaged: the generic Electron binary never claimed halo-catalog:// links.
  assert.deepEqual(linkClaims, [], "a dev/test run must not register a protocol handler");
  // The page's CSP is a meta element; a directive that only works as a header would be reported here.
  assert.deepEqual(pageConsole.filter((m) => /frame-ancestors|ignored when delivered via a <meta>/i.test(m)), [], "no ignored-directive warning from the page's CSP");

  // The built-in engine's dependency tree loads inside Electron (WebRTC stubbed out).
  const { default: WebTorrent } = await import("webtorrent");
  const client = new WebTorrent({ torrentPort: 0, dht: false, lsd: false, natUpnp: false, natPmp: false, utp: false, tracker: false });
  await new Promise((r) => (client.listening ? r() : client.once("listening", r)));
  assert.ok(client.address().port > 0);
  await new Promise((r) => client.destroy(r));
}

await import("../dist/main/index.mjs");
