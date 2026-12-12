// Headless smoke test: `electron test/smoke.mjs` (after `npm run build`).
// Launches the real main process against a temp profile, a fixture Ollama models root
// and a fake indexer, then drives the renderer and the IPC bridge.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "electron";
import { makeOllamaFixture } from "./fixture.mjs";

const work = mkdtempSync(join(tmpdir(), "halo-models-smoke-"));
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
const TRUSTED = "0x1111111111111111111111111111111111111111";
process.env.HALO_MODELS_TRUSTED = `${TRUSTED}:Test Lab`;

// Fake indexer. The fixture's filesId is learned from the app itself, then served back.
let localFilesId = null;
const remoteId = "0x" + "ab".repeat(32);
const entry = (filesId, name, extra = {}) => ({
  filesId, name, license: "llama3.2", licenseRedistributable: true, totalSize: 1234567, manifestHash: "0x" + "00".repeat(32),
  publishers: ["0x1"], attesters: ["0x1"], upstreamVerified: null, seeders: 2, ...extra,
});
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const json = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  if (url.pathname === "/health") return json(200, { ok: true, registry: "0x0", chainId: 8453, syncedBlock: 1 });
  if (url.pathname === "/catalog") {
    const all = [
      entry(remoteId, "remote-model:7b", {
        attesters: [TRUSTED, "0x2", "0x3"],
        publishers: [TRUSTED],
        seeders: 5,
        manifests: [{ manifestHash: "0x" + "00".repeat(32), publisher: TRUSTED, name: "remote-model:7b", license: "llama3.2", blockNumber: 1, logIndex: 0, revoked: false, attesters: [] }],
      }),
    ];
    if (localFilesId) all.push(entry(localFilesId, "tiny:latest", { upstreamVerified: true }));
    const q = url.searchParams.get("q");
    return json(200, q ? all.filter((e) => e.name.includes(q)) : all);
  }
  if (url.pathname.startsWith("/models/")) return json(404, { error: "unknown model" });
  if (url.pathname === "/points") return json(200, []);
  if (url.pathname === "/challenges") return json(200, []);
  json(404, { error: "not found" });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const indexerUrl = `http://127.0.0.1:${server.address().port}`;

process.env.HALO_MODELS_USER_DATA = join(work, "profile");
process.env.OLLAMA_MODELS = modelsRoot;
process.env.OLLAMA_HOST = "127.0.0.1:1"; // nothing listens: "Ollama not running" is fine
process.env.HALO_MODELS_INDEXERS = indexerUrl;
process.env.HALO_MODELS_PLAIN_PASSPHRASE = "1"; // keep the test out of the login keychain
process.env.HALO_MODELS_HIDDEN = "1";

const timeout = setTimeout(() => finish(new Error("smoke test timed out")), 90_000);
function finish(err) {
  clearTimeout(timeout);
  server.close();
  try { rmSync(work, { recursive: true, force: true }); } catch {}
  if (err) console.error("SMOKE FAILED:", err);
  else console.log("SMOKE OK");
  app.exit(err ? 1 : 0);
}

app.once("browser-window-created", (_e, win) => {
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

async function run(win) {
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
  const wallet = await js("window.haloModels.wallet()");
  assert.match(wallet.address, /^0x[0-9a-fA-F]{40}$/);
  assert.equal(wallet.keychainProtected, false);
  await waitFor(() => js("!document.querySelector('#get-started').disabled"), "Get started enabled");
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
  await waitFor(() => js(`!!document.querySelector('[data-model="${fixture.name}"]')`), "model row");

  // Discover: catalog from the fake indexer, trust badges, installed detection.
  await sleep(5200); // let the catalog cache (which saw no local entry yet) expire
  const cat = await js("window.haloModels.catalog('')");
  assert.deepEqual(cat.unreachable, []);
  const byName = Object.fromEntries(cat.items.map((i) => [i.name, i]));
  // Trust is the app's call: a trusted publisher makes it Verified; the indexer's own "upstream verified" claim and attester counts don't.
  assert.deepEqual(byName["remote-model:7b"].trust, { kind: "trusted", by: ["Test Lab"] });
  assert.equal(byName["remote-model:7b"].verified, true);
  assert.equal(byName["remote-model:7b"].installed, false);
  assert.deepEqual(byName["tiny:latest"].trust, { kind: "unverified" });
  assert.equal(byName["tiny:latest"].verified, false);
  assert.equal(byName["tiny:latest"].installed, true);
  assert.equal(cat.items[0].name, "remote-model:7b", "verified first");
  assert.equal(cat.consistency, null);
  await js("document.querySelector('[data-tab=discover]').click()");
  await waitFor(() => js(`document.querySelectorAll('#discover .card').length === 2`), "catalog cards");
  assert.equal(await js(`document.querySelector('[data-files-id="${remoteId}"] .badge').textContent`), "Verified · Test Lab");
  assert.equal(await js(`document.querySelectorAll('[data-list=verified] .card').length`), 1);
  assert.equal(await js(`document.querySelectorAll('[data-section=unverified] .card').length`), 1);
  assert.equal(await js(`document.querySelector('[data-section=unverified]').open`), false, "unverified models are collapsed but listed");
  // The details panel opens (this fake indexer has no model details, so it says so plainly).
  await js(`document.querySelector('[data-files-id="${remoteId}"] [data-action=details]').click()`);
  await waitFor(() => js(`!!document.querySelector('[data-files-id="${remoteId}"] .notice-error')`), "details answer");

  // Activity and Settings answer; bad settings are rejected with a friendly message.
  await js("document.querySelector('[data-tab=activity]').click()");
  const activity = await js("window.haloModels.activity()");
  assert.deepEqual(activity.points, { points: 0, passed: 0, failed: 0 });
  const settings = await js("window.haloModels.getSettings()");
  assert.deepEqual(settings.indexers, [indexerUrl]);
  assert.deepEqual(settings.trusted, [{ address: TRUSTED, label: "Test Lab" }]);
  assert.equal(settings.dht, true);
  const badTrust = await js("window.haloModels.getSettings().then((s) => window.haloModels.saveSettings({ ...s, trusted: [{ address: '0xnope', label: 'x' }] })).then(() => 'saved', (e) => e.message)");
  assert.match(badTrust, /valid 0x/);
  assert.match(settings.rpcUrl, /^https?:\/\//); // fallback, or a build-time default
  const bad = await js("window.haloModels.getSettings().then((s) => window.haloModels.saveSettings({ ...s, rpcUrl: 'ftp://nope' })).then(() => 'saved', (e) => e.message)");
  assert.match(bad, /should start with http/);
  await js("document.querySelector('[data-tab=settings]').click()");
  await waitFor(() => js("!!document.querySelector('#save-settings')"), "settings form");
  await waitFor(() => js("document.querySelectorAll('[data-testid=trusted-list] li').length === 1"), "trusted publishers listed");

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
  for (const s of ["ollama", "modelscope", "url", "huggingface"]) await js(`document.querySelector('[data-source=${s}]').click()`);
  const badHf = await js("window.haloModels.hfList('not a model').then(() => 'ok', (e) => e.message)");
  assert.match(badHf, /Hugging Face model/);
  const badLink = await js("window.haloModels.sourceLookup({ source: 'url', input: 'http://example.org/a.gguf' }).then(() => 'ok', (e) => e.message)");
  assert.match(badLink, /https/);
  const badPickle = await js("window.haloModels.sourceLookup({ source: 'url', input: 'https://example.org/pytorch_model.bin' }).then(() => 'ok', (e) => e.message)");
  assert.match(badPickle, /Pickle/);
  assert.equal(await js("window.haloModels.hfTokenSet()"), false);
  await js("document.querySelector('[data-tab=settings]').click()");

  // Downloads: the screen, the sidebar meter and the live totals answer.
  await js("document.querySelector('[data-tab=downloads]').click()");
  await waitFor(() => js("!!document.querySelector('#downloads .net-panel') && !!document.querySelector('.net-meter')"), "downloads screen");
  // Speed limits save, show up in the live totals, and bad values are refused.
  const limited = await js("window.haloModels.getSettings().then((s) => window.haloModels.saveSettings({ ...s, downloadLimit: 5000000, uploadLimit: 1000000 }))");
  assert.equal(limited.downloadLimit, 5000000);
  assert.equal(limited.uploadLimit, 1000000);
  assert.equal((await js("window.haloModels.transferStats()")).downloadLimit, 5000000);
  assert.match(await js("window.haloModels.getSettings().then((s) => window.haloModels.saveSettings({ ...s, uploadLimit: -5 })).then(() => 'saved', (e) => e.message)"), /upload limit/);
  await js("window.haloModels.getSettings().then((s) => window.haloModels.saveSettings({ ...s, downloadLimit: 0, uploadLimit: 0 }))");
  const t = await js("window.haloModels.transferStats()");
  assert.equal(typeof t.downloadRate, "number");
  assert.equal(typeof t.uploadRate, "number");
  assert.deepEqual(await js("window.haloModels.clearDownloads().then((l) => Array.isArray(l))"), true);
  assert.match(await js("window.haloModels.cancelDownload('nope').then(() => 'ok', (e) => e.message)"), /can't be stopped/);
  if (process.env.SMOKE_SHOT) {
    await sleep(3000);
    const img = await wc.capturePage();
    (await import("node:fs")).writeFileSync(process.env.SMOKE_SHOT, img.toPNG());
  }

  // Backup is available on demand only.
  const backup = await js("window.haloModels.showBackup()");
  assert.equal(backup.address, wallet.address);
  assert.equal(backup.mnemonic.split(" ").length, 12);

  // The built-in engine's dependency tree loads inside Electron (WebRTC stubbed out).
  const { default: WebTorrent } = await import("webtorrent");
  const client = new WebTorrent({ torrentPort: 0, dht: false, lsd: false, natUpnp: false, natPmp: false, utp: false, tracker: false });
  await new Promise((r) => (client.listening ? r() : client.once("listening", r)));
  assert.ok(client.address().port > 0);
  await new Promise((r) => client.destroy(r));
}

await import("../dist/main/index.mjs");
