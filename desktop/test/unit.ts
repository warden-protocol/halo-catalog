/**
 * Quick checks of the app's main-process pieces that need neither Electron nor a network:
 * settings recovery, the token store's test override, link-handler registration, vouch state,
 * chain names, the packaging checks. Run by `npm run test:e2e` before the end-to-end test.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet } from "ethers";
import type { CatalogEntry } from "../../src/api.js";
import { ggufBytes } from "../../test/gguf-fixture.js";
import { cameFromText, Core } from "../src/main/core.js";
import { autoCatalogChecks } from "./autocatalog-checks.js";
import { executeRemoval, isInside, planBytes, planFileRemoval, planOllamaRemoval, seedingLinksOf } from "../src/main/remove.js";
import { isNewer, latestRelease, UpdateWatch } from "../src/main/updates.js";
import { LocalWallet, walletFromSecret } from "../src/main/wallet.js";
import { PasswordVault } from "../src/server/vault.js";
import { confirmText } from "../src/main/confirm.js";
import { shouldClaimLinks } from "../src/main/identity.js";
import { panelPosition, windowsPanelPosition } from "../src/main/panel.js";
import { plainSecretsForTests, TEST_PLAIN_ENV, TokenStore } from "../src/main/secrets.js";
import { DEFAULT_SETTINGS, dismissedIndexerDefaults, recoverSettings, SettingsStore, withDefaultIndexers, withDefaultTrusted } from "../src/main/settings.js";
import { chainName, onChainText, type DownloadStatus, type Settings } from "../src/shared/api.js";
import { isPopularFamily, modelBrand, POPULAR_FAMILIES, sourceBrand } from "../src/shared/brands.js";
import { cardLicenseOf, licenseFromText, licenseTerms } from "../../src/license.js";
import { baseModelOf, matchesOrigin, sourceStanding, standingText } from "../../src/standing.js";
import { CONVERTER_ORGS, isKnownOrg, isLabOrg, LAB_ORGS, LAB_SOURCES } from "../../src/lookalike.js";
import { parseHfSearch } from "../../src/sources/hfsearch.js";
import { isOfficialSource } from "../../src/trust.js";

const desktop = process.cwd();
const work = mkdtempSync(join(tmpdir(), "hm-unit-"));
let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`ok   ${name}`);
}

async function main() {
  const A = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
  const B = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

  await check("settings: one bad field resets only that field", () => {
    const saved = { ...DEFAULT_SETTINGS, listenPort: 80, shared: ["tiny:latest", "gguf:/models/a.gguf"], modelFolders: ["/models"], trusted: [{ address: A, label: "Lab" }], indexers: ["https://indexer.example"], uploadLimit: 2_000_000 };
    const { settings, reset } = recoverSettings(saved);
    assert.deepEqual(reset, ["listening port"]);
    assert.equal(settings.listenPort, DEFAULT_SETTINGS.listenPort);
    assert.deepEqual(settings.shared, ["tiny:latest", "gguf:/models/a.gguf"]);
    assert.deepEqual(settings.modelFolders, ["/models"]);
    assert.deepEqual(settings.trusted, [{ address: A, label: "Lab" }]);
    assert.deepEqual(settings.indexers, ["https://indexer.example"]);
    assert.equal(settings.uploadLimit, 2_000_000);
  });

  await check("settings: several bad fields, lists lose only their bad entries", () => {
    const { settings, reset } = recoverSettings({
      rpcUrl: "ftp://nope",
      registry: "not-an-address",
      downloadDir: "relative/path",
      engine: { kind: "transmission", rpcUrl: "nope" },
      downloadLimit: -1,
      indexers: ["https://good.example", "ftp://bad.example"],
      trusted: [{ address: A, label: "Lab" }, { address: "0xnope", label: "x" }, { address: B, label: "" }],
      shared: ["m1"],
      modelFolders: ["/models"],
      dht: false,
    });
    assert.deepEqual(reset.sort(), ["download folder", "download limit", "indexers (1 entry dropped)", "network (RPC) address", "registry address", "torrent engine", "trusted publishers (1 entry dropped)"].sort());
    assert.equal(settings.rpcUrl, DEFAULT_SETTINGS.rpcUrl);
    assert.deepEqual(settings.indexers, ["https://good.example"]);
    assert.deepEqual(settings.trusted.map((t) => t.address), [A, B]);
    assert.deepEqual(settings.shared, ["m1"]);
    assert.deepEqual(settings.modelFolders, ["/models"]);
    assert.equal(settings.dht, false);
    assert.deepEqual(settings.engine, { kind: "builtin" });
    // Nothing wrong: nothing reported.
    assert.deepEqual(recoverSettings({ ...DEFAULT_SETTINGS }).reset, []);
    assert.deepEqual(recoverSettings("garbage").reset, ["everything (the settings file couldn't be read)"]);
  });

  await check("settings store: reports what was reset until the next save, and keeps the old file", async () => {
    const dir = join(work, "settings");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ ...DEFAULT_SETTINGS, listenPort: "abc", shared: ["keep-me"], trusted: [{ address: A, label: "Lab" }] }));
    const warn = console.warn;
    console.warn = () => {};
    const store = new SettingsStore(dir);
    const loaded = await store.load().finally(() => (console.warn = warn));
    assert.deepEqual(loaded.resetOnLoad, ["listening port"]);
    assert.deepEqual(loaded.shared, ["keep-me"]);
    assert.ok(loaded.trusted.some((t) => t.address === A));
    assert.ok(existsSync(join(dir, "settings.json.invalid")));
    const saved = await store.save(loaded);
    assert.equal(saved.resetOnLoad, undefined);
    assert.equal(JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")).resetOnLoad, undefined, "never written to disk");
    // A file that isn't JSON at all: defaults, and it says so.
    writeFileSync(join(dir, "settings.json"), "{ not json");
    console.warn = () => {};
    const broken = await new SettingsStore(dir).load().finally(() => (console.warn = warn));
    assert.match(broken.resetOnLoad![0]!, /couldn't be read/);
    // No file: a first run, nothing to report.
    assert.equal((await new SettingsStore(join(work, "fresh")).load()).resetOnLoad, undefined);
  });

  const unavailable = {
    isEncryptionAvailable: () => false,
    encryptString: (): never => assert.fail("unexpected encryption"),
    decryptString: (): never => assert.fail("unexpected decryption"),
  };
  await check("secrets: unavailable or unprotected storage prevents both new writes", async () => {
    const dir = join(work, "unavailable");
    const basic = { ...unavailable, isEncryptionAvailable: () => true, getSelectedStorageBackend: () => "basic_text" };
    // Outside an unpackaged app the variable alone has no authority, including on the server.
    const previous = process.env[TEST_PLAIN_ENV];
    process.env[TEST_PLAIN_ENV] = "1";
    try {
      for (const storage of [unavailable, basic]) {
        await assert.rejects(new LocalWallet(dir, storage).signer(), /Secure storage/);
        await assert.rejects(new TokenStore(dir, storage).set("sample_token"), /Secure storage/);
        assert.equal(existsSync(dir), false);
      }
    } finally {
      if (previous === undefined) delete process.env[TEST_PLAIN_ENV];
      else process.env[TEST_PLAIN_ENV] = previous;
    }
  });

  await check("wallet: migration preserves the wallet, allows confirmed recovery on failure and retries safely", async () => {
    const dir = join(work, "legacy-wallet");
    const legacy = new LocalWallet(dir, unavailable, { plain: true });
    const address = (await legacy.signer()).address;
    const passFile = join(dir, "passphrase.bin");
    const keyFile = join(dir, "keystore.json");
    const passBefore = readFileSync(passFile);
    const keyBefore = readFileSync(keyFile);
    assert.equal(passBefore.subarray(0, 6).toString(), "plain:");
    assert.equal(legacy.keychainProtected(), false);
    const blocked = new LocalWallet(dir, unavailable);
    await assert.rejects(blocked.signer(), /Show backup/);
    assert.equal((await blocked.backup()).address, address);
    assert.equal(blocked.keychainProtected(), false);
    await assert.rejects(blocked.replace(Wallet.createRandom().privateKey), /Show backup/);
    assert.deepEqual(readFileSync(passFile), passBefore);
    const vault = new PasswordVault("fixture");
    const migrated = new LocalWallet(dir, vault);
    const [one, two] = await Promise.all([migrated.signer(), migrated.signer()]);
    assert.equal(one.address, address);
    assert.equal(two, one);
    assert.equal(migrated.keychainProtected(), true);
    assert.deepEqual(readFileSync(keyFile), keyBefore);
    assert.equal(vault.decryptString(readFileSync(passFile)), passBefore.subarray(6).toString());
    assert.equal((await new LocalWallet(dir, vault).signer()).address, address);
    await assert.rejects(new LocalWallet(dir, unavailable, { plain: true }).signer(), /protected wallet/);
  });

  await check("wallet: an empty keystore is left alone", async () => {
    const dir = join(work, "empty-keystore");
    mkdirSync(dir);
    writeFileSync(join(dir, "keystore.json"), "");
    writeFileSync(join(dir, "passphrase.bin"), "plain:fixture");
    await assert.rejects(new LocalWallet(dir, new PasswordVault("fixture")).signer());
    assert.equal(readFileSync(join(dir, "keystore.json"), "utf8"), "");
    assert.equal(readFileSync(join(dir, "passphrase.bin"), "utf8"), "plain:fixture");
  });

  await check("token store: an old token is used only after its new seal opens, or can be removed", async () => {
    const dir = join(work, "legacy-token");
    const file = join(dir, "hf-token.bin");
    const token = "sample_token";
    await new TokenStore(dir, unavailable, { plain: true }).set(token);
    const broken = { isEncryptionAvailable: () => true, encryptString: () => Buffer.from("sealed"), decryptString: () => "wrong" };
    const store = new TokenStore(dir, broken);
    await store.load();
    assert.throws(() => store.isSet(), /unencrypted/);
    assert.ok(store.get() === (process.env.HF_TOKEN?.trim() || undefined));
    await assert.rejects(store.set("new_token"), /Secure storage/);
    assert.equal(readFileSync(file, "utf8"), "plain:" + token);
    const vault = new PasswordVault("fixture");
    const migrated = new TokenStore(dir, vault);
    await migrated.load();
    assert.equal(migrated.get(), token);
    assert.equal(vault.decryptString(readFileSync(file)), token);
    const reopened = new TokenStore(dir, vault);
    await reopened.load();
    assert.equal(reopened.get(), token);
    await new TokenStore(dir, unavailable, { plain: true }).set(token);
    await store.load();
    await store.set(null);
    assert.equal(existsSync(file), false);
    assert.doesNotThrow(() => store.isSet());
  });

  await check("token store: the test override never touches the keychain, and a packaged app ignores it", async () => {
    assert.equal(plainSecretsForTests(false, "1"), true);
    assert.equal(plainSecretsForTests(true, "1"), false, "a packaged app always uses the keychain");
    assert.equal(plainSecretsForTests(false, undefined), false);
    const calls: string[] = [];
    const keychain = {
      isEncryptionAvailable: () => (calls.push("available"), true),
      encryptString: (s: string) => (calls.push("encrypt"), Buffer.from(`sealed:${s}`)),
      decryptString: (b: Buffer) => (calls.push("decrypt"), b.toString().replace(/^sealed:/, "")),
    };
    const dir = join(work, "tokens");
    const store = new TokenStore(dir, keychain, { plain: true });
    await store.load();
    await store.set("hf_abcdefgh12345678");
    assert.equal(readFileSync(join(dir, "hf-token.bin"), "utf8"), "plain:hf_abcdefgh12345678");
    const again = new TokenStore(dir, keychain, { plain: true });
    await again.load();
    assert.equal(again.get(), "hf_abcdefgh12345678");
    // A token sealed by the keychain is left alone in a test run, not decrypted.
    writeFileSync(join(dir, "hf-token.bin"), Buffer.from("sealed:hf_realtoken1234567"));
    const sealed = new TokenStore(dir, keychain, { plain: true });
    const env = process.env.HF_TOKEN;
    delete process.env.HF_TOKEN;
    await sealed.load();
    assert.equal(sealed.get(), undefined);
    if (env !== undefined) process.env.HF_TOKEN = env;
    assert.deepEqual(calls, [], "the keychain was never asked");
    // Without the override the keychain is used, as before.
    const real = new TokenStore(dir, keychain);
    await real.load();
    assert.equal(real.get(), "hf_realtoken1234567");
    assert.deepEqual(calls, ["decrypt"]);
  });

  await check("tray panel: under the Mac menu bar icon, above a Windows taskbar, beside a side taskbar, always on screen", () => {
    const size = { width: 320, height: 460 };
    // Mac: menu bar above the work area.
    assert.deepEqual(panelPosition({ x: 1200, y: 0, width: 24, height: 24 }, { x: 0, y: 25, width: 1440, height: 875 }, size), { x: 1052, y: 31 });
    // Windows, taskbar at the bottom: above the icon, pushed in from the right edge.
    const bottom = panelPosition({ x: 1850, y: 1045, width: 24, height: 30 }, { x: 0, y: 0, width: 1920, height: 1040 }, size);
    assert.deepEqual(bottom, { x: 1920 - 320 - 8, y: 1040 - 460 - 6 }, "its bottom edge sits just above the taskbar");
    // Taskbar on the left / right: beside it.
    assert.equal(panelPosition({ x: 10, y: 900, width: 24, height: 24 }, { x: 60, y: 0, width: 1860, height: 1080 }, size).x, 66);
    assert.equal(panelPosition({ x: 1880, y: 900, width: 24, height: 24 }, { x: 0, y: 0, width: 1860, height: 1080 }, size).x, 1860 - 320 - 6);
    // A second screen to the left (negative coordinates) still lands on it.
    const left = panelPosition({ x: -100, y: 1045, width: 24, height: 30 }, { x: -1920, y: 0, width: 1920, height: 1040 }, size);
    assert.ok(left.x >= -1920 && left.x + 320 <= 0 && left.y + 460 <= 1040);
  });

  await check("tray panel on Windows: in the clock's corner, clear of the taskbar wherever it is", () => {
    const size = { width: 320, height: 460 };
    const screen = { x: 0, y: 0, width: 1920, height: 1080 };
    // Taskbar at the bottom (48 px): bottom-right, 12 px above it.
    const bottom = windowsPanelPosition(screen, { x: 0, y: 0, width: 1920, height: 1032 }, size);
    assert.deepEqual(bottom, { x: 1920 - 320 - 12, y: 1032 - 460 - 12 });
    assert.ok(bottom.y + 460 <= 1032, "never over the taskbar");
    // At the top: top-right, under it. On the left: bottom-left, beside it. On the right: bottom-right, beside it.
    assert.deepEqual(windowsPanelPosition(screen, { x: 0, y: 48, width: 1920, height: 1032 }, size), { x: 1588, y: 60 });
    assert.deepEqual(windowsPanelPosition(screen, { x: 64, y: 0, width: 1856, height: 1080 }, size), { x: 76, y: 608 });
    assert.deepEqual(windowsPanelPosition(screen, { x: 0, y: 0, width: 1856, height: 1080 }, size), { x: 1524, y: 608 });
    // A second screen to the left (negative coordinates), scaled to 1280 × 720 DIP.
    const second = windowsPanelPosition({ x: -1280, y: 0, width: 1280, height: 720 }, { x: -1280, y: 0, width: 1280, height: 688 }, size);
    assert.deepEqual(second, { x: -320 - 12, y: 688 - 460 - 12 });
  });

  await check("link handler: only a packaged app registers halo-catalog://", () => {
    assert.equal(shouldClaimLinks(false), false);
    assert.equal(shouldClaimLinks(true), true);
    const src = readFileSync(join(desktop, "src/main/index.ts"), "utf8");
    const calls = src.split("\n").filter((l) => l.includes("setAsDefaultProtocolClient("));
    assert.equal(calls.length, 1);
    assert.match(calls[0]!, /shouldClaimLinks\(app\.isPackaged\) &&/);
  });

  await check("page CSP: no directive a meta element ignores", () => {
    const html = readFileSync(join(desktop, "src/renderer/index.html"), "utf8");
    const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(html)?.[1] ?? "";
    assert.match(csp, /default-src 'none'/);
    for (const ignored of ["frame-ancestors", "report-uri", "sandbox"]) assert.ok(!csp.includes(ignored), `${ignored} does nothing in a meta CSP`);
  });

  await check("chain names: the chain is named, whichever it is", () => {
    assert.equal(chainName(8453), "Base");
    assert.equal(chainName(84532), "Base Sepolia");
    assert.equal(chainName(31337), "chain 31337");
    assert.equal(onChainText(8453), "on Base");
    assert.equal(onChainText(84532), "on Base Sepolia");
    assert.equal(onChainText(1), "on chain 1");
    assert.equal(onChainText(null), "on-chain");
    const t = confirmText({ kind: "publish", title: 'Publish "m" on Base Sepolia?', subject: "m\u202ex", facts: [], details: [], note: "Public.", feeWei: null, from: A, registry: B, chainId: 84532 });
    assert.match(t.detail, /Network: Base Sepolia/);
    assert.equal(t.view.subject, "m x", "no direction-changing characters reach the screen");
    assert.deepEqual(t.view.details.map((f) => f.label), ["Paid from", "Registry", "Network"], "the wallet and registry are under Details");
    assert.equal(t.view.facts.at(-1)!.label, "Cost");
    for (const f of ["Discover.tsx", "Models.tsx", "ModelPage.tsx", "catalogParts.tsx"]) {
      const src = readFileSync(join(desktop, "src/renderer/screens", f), "utf8");
      assert.ok(!/[Pp]ublished(?: it)? on Base/.test(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")), `${f} says "published on Base" whatever the chain`);
    }
  });

  await check("gas sponsor: the confirmation says who pays, and the setting keeps an explicit 'none'", () => {
    const t = confirmText({ kind: "vouch", title: "Vouch?", subject: "m", facts: [], details: [], note: "Public.", feeWei: 123n, from: A, registry: B, chainId: 8453, sponsoredBy: "facilitator.runhalo.xyz" });
    const cost = t.view.facts.at(-1)!;
    assert.equal(cost.label, "Cost");
    assert.equal(cost.value, "free");
    assert.match(cost.hint ?? "", /paid by facilitator\.runhalo\.xyz/);
    assert.deepEqual(t.view.details.map((f) => f.label), ["Signed by", "Registry", "Network"]);
    assert.equal(DEFAULT_SETTINGS.gasSponsor, "", "tests never reach the real sponsor");
    assert.equal(recoverSettings({ ...DEFAULT_SETTINGS, gasSponsor: "https://sponsor.example/" }).settings.gasSponsor, "https://sponsor.example");
    assert.equal(recoverSettings({ ...DEFAULT_SETTINGS, gasSponsor: "" }).settings.gasSponsor, "");
    assert.deepEqual(recoverSettings({ ...DEFAULT_SETTINGS, gasSponsor: "ftp://x" }).reset, ["gas sponsor"]);
  });

  const settings: Settings = { ...DEFAULT_SETTINGS, indexers: [], registry: "", modelFolders: [], downloadDir: join(work, "downloads") };
  const wallet = Wallet.createRandom();
  process.env.OLLAMA_MODELS = join(work, "ollama");
  const core = new Core({ dataDir: join(work, "data"), settings: () => settings, signer: async () => wallet, onModelsChanged: () => {}, onDownload: () => {}, log: () => {} });

  await check("vouch: pending until an indexer lists it, and never 'not vouched' again from an older answer", () => {
    type Internals = {
      myVouches: Map<string, { filesId: string; manifestHash: string; txHash: string; at: number; confirmedAt?: number }>;
      withMyVouches(e: CatalogEntry, me: string | null): { entry: CatalogEntry; pending: Set<string> };
    };
    const c = core as unknown as Internals;
    const me = wallet.address;
    const hash = `0x${"ab".repeat(32)}`;
    const filesId = `0x${"cd".repeat(32)}`;
    const entry = (attesters: string[]): CatalogEntry => ({
      filesId, name: "m", license: "mit", licenseRedistributable: true, totalSize: 1, manifestHash: hash, publishers: [B], attesters: [B, ...attesters], upstreamVerified: null, seeders: 0,
      manifests: [{ manifestHash: hash, publisher: B, name: "m", license: "mit", blockNumber: 1, logIndex: 0, revoked: false, attesters }],
    }) as CatalogEntry;
    const mine = (r: { entry: CatalogEntry; pending: Set<string> }) => ({ vouched: r.entry.manifests![0]!.attesters.some((a) => a.toLowerCase() === me.toLowerCase()), pending: r.pending.has(hash) });
    c.myVouches.set(hash, { filesId, manifestHash: hash, txHash: `0x${"11".repeat(32)}`, at: Date.now() });
    // The indexer hasn't read the block yet: counted, and marked pending.
    assert.deepEqual(mine(c.withMyVouches(entry([]), me)), { vouched: true, pending: true });
    assert.deepEqual(mine(c.withMyVouches(entry([]), me)), { vouched: true, pending: true });
    // The indexer lists it: confirmed.
    assert.deepEqual(mine(c.withMyVouches(entry([me]), me)), { vouched: true, pending: false });
    // An answer cached from before (no vouch in it) must not flip the page back to "not vouched", nor to pending.
    assert.deepEqual(mine(c.withMyVouches(entry([]), me)), { vouched: true, pending: false });
    assert.ok(c.withMyVouches(entry([]), me).entry.attesters.some((a) => a.toLowerCase() === me.toLowerCase()));
    // Long after it was confirmed it is forgotten here (the indexers have it).
    c.myVouches.get(hash)!.confirmedAt = Date.now() - 2 * 60 * 60 * 1000;
    c.withMyVouches(entry([me]), me);
    assert.equal(c.myVouches.has(hash), false);
  });

  await check("downloads graph: the speed history is kept by the engine, capped at 90 samples", () => {
    const before = core.transferStats().history.length;
    for (let i = 0; i < 200; i++) core.sampleTransfer();
    const t = core.transferStats();
    assert.equal(t.history.length, 90, `was ${before}, expected the cap`);
    assert.deepEqual(t.history[0], { down: 0, up: 0 });
    assert.equal(t.peakDownload, 0);
    assert.equal(t.peakUpload, 0);
    // What a screen gets is a copy: drawing it can't change what the next screen gets.
    t.history.length = 0;
    assert.equal(core.transferStats().history.length, 90);
  });

  await check("sharing with Transmission: links go inside the download folder it must already see, and a failed share is tried again", async () => {
    type Internals = {
      seedLinkDir(): Promise<string>;
      shares: Map<string, { state: string; message: string | null; filesId: string | null; infohashes: string[]; retrying?: boolean }>;
      shareRetries: Map<string, unknown>;
      scheduleShareRetry(id: string): void;
      startSharing(id: string, retry?: boolean): Promise<void>;
    };
    assert.equal(await (core as unknown as Internals).seedLinkDir(), join(work, "data", "seed-links"), "the built-in engine reads this app's own data folder");
    const dl = join(work, "tx-downloads");
    const s3: Settings = { ...settings, downloadDir: dl, engine: { kind: "transmission", rpcUrl: "http://127.0.0.1:9/transmission/rpc" } };
    const c3 = new Core({ dataDir: join(work, "tx-data"), settings: () => s3, signer: async () => wallet, onModelsChanged: () => {}, onDownload: () => {}, log: () => {}, shareRetryMs: 10 });
    try {
      const c = c3 as unknown as Internals;
      const links = await c.seedLinkDir();
      assert.equal(links, join(dl, ".halo-seed-links"));
      assert.ok(existsSync(links));
      // a download folder that can't be written to: the old place, rather than no sharing at all
      const blocked = join(work, "tx-file");
      writeFileSync(blocked, "");
      s3.downloadDir = blocked;
      assert.equal(await c.seedLinkDir(), join(work, "tx-data", "seed-links"));
      s3.downloadDir = dl;

      // sharing through Transmission is served but never counted: said in plain words, not left looking healthy
      const n = c3 as unknown as { notCountedReason(): string | null; seedProofs: Map<string, string> };
      assert.equal(n.notCountedReason(), null, "nothing shared, nothing to say");
      c.shares.set("s", { state: "sharing", message: null, filesId: null, infohashes: [] });
      assert.match(n.notCountedReason() ?? "", /Transmission.*doesn't count you as a seeder.*Built-in/);
      s3.engine = { kind: "builtin" };
      assert.equal(n.notCountedReason(), null, "the built-in engine with no answer yet");
      n.seedProofs.set("https://a.example", "failed");
      assert.match(n.notCountedReason() ?? "", /couldn't confirm/);
      n.seedProofs.set("https://b.example", "proven");
      assert.equal(n.notCountedReason(), null, "one indexer that confirmed it is enough");
      n.seedProofs.clear();
      c.shares.delete("s");
      s3.engine = { kind: "transmission", rpcUrl: "http://127.0.0.1:9/transmission/rpc" };

      let tries = 0;
      c.startSharing = async (_id, retry) => {
        tries++;
        assert.equal(retry, true);
        c.shares.set("m", { state: "sharing", message: null, filesId: null, infohashes: [] });
      };
      c.shares.set("m", { state: "error", message: "Transmission can't see the folder", filesId: null, infohashes: [], retrying: true });
      c.scheduleShareRetry("m");
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(tries, 1, "tried again by itself");
      // switched off in the meantime: nothing is tried
      c.shares.set("n", { state: "error", message: "x", filesId: null, infohashes: [], retrying: true });
      c.scheduleShareRetry("n");
      await c3.unshare("n");
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(tries, 1);
      assert.equal(c.shareRetries.has("n"), false);
    } finally {
      await c3.stop();
    }
  });

  await check("peers: listed per shared model with a shortened address, kept after they leave if they were sent something", async () => {
    type Peer = { infohash: string; address: string; client: string; halo: boolean; progress: number | null; uploaded?: number; uploadSpeed: number };
    type Internals = {
      engine: { connectedPeers(): Promise<Peer[]>; stop(): Promise<void>; stats(): unknown[] } | null;
      shares: Map<string, { state: string; message: string | null; filesId: string | null; infohashes: string[] }>;
    };
    const cp = new Core({ dataDir: join(work, "peer-data"), settings: () => settings, signer: async () => wallet, onModelsChanged: () => {}, onDownload: () => {}, log: () => {} });
    try {
      const c = cp as unknown as Internals;
      const ih = "ab".repeat(20);
      let live: Peer[] = [
        { infohash: ih, address: "203.0.113.77:51413", client: "Transmission 4.1.4", halo: false, progress: 0.4, uploadSpeed: 1000 },
        { infohash: ih, address: "[2001:db8:1:2::9]:6881", client: "WebTorrent 2.8", halo: true, progress: 1, uploaded: 0, uploadSpeed: 0 },
        { infohash: "cd".repeat(20), address: "198.51.100.5:1", client: "", halo: false, progress: null, uploaded: 5, uploadSpeed: 0 },
      ];
      c.engine = { connectedPeers: async () => live, stop: async () => {}, stats: () => [], endpoint: () => null } as Internals["engine"];
      c.shares.set("my-model", { state: "sharing", message: null, filesId: null, infohashes: [ih] });
      let act = await cp.activity(wallet.address);
      assert.deepEqual(act.peers!.map((p) => [p.model, p.address, p.client, p.halo, p.connected]), [
        ["my-model", "203.0.113.x", "Transmission 4.1.4", false, true],
        ["my-model", "2001:db8:1:…", "WebTorrent 2.8", true, true],
      ], "only peers of models shared from here, and never a whole address");
      assert.ok(!JSON.stringify(act).includes("203.0.113.77") && !JSON.stringify(act).includes("51413"));
      assert.deepEqual([act.seeding[0]!.peers, act.seeding[0]!.seeds, act.seeding[0]!.downloaders], [2, 1, 1]);
      assert.equal(act.seeding[0]!.uploadSpeed, 1000, "the model's upload speed is what its connected peers are getting");
      // an engine with no per-peer count: what was sent is worked out from the speed it reports
      await new Promise((r) => setTimeout(r, 1100));
      act = await cp.activity(wallet.address);
      const sent = act.peers!.find((p) => p.address === "203.0.113.x")!.uploaded;
      assert.ok(sent > 500 && sent < 5000, `estimated ${sent}`);
      // both leave: the one that was sent something stays listed as gone, the other is dropped
      live = [];
      act = await cp.activity(wallet.address);
      assert.deepEqual(act.peers!.map((p) => [p.address, p.connected, p.uploadSpeed]), [["203.0.113.x", false, 0]]);
      assert.equal(act.seeding[0]!.peers, 0);
    } finally {
      await cp.stop();
    }
  });

  await check("verify: a file from anywhere is identified by its contents, whatever it is called, and an unknown one says so", async () => {
    const folder = join(work, "torrents");
    mkdirSync(folder, { recursive: true });
    const real = ggufBytes({ arch: "qwen2" });
    const unknown = ggufBytes({ arch: "llama", vocab: 7 });
    writeFileSync(join(folder, "totally-legit-llama-Q4_K_M.gguf"), real);
    writeFileSync(join(folder, "mystery-Q4_K_M.gguf"), unknown);
    const sha = createHash("sha256").update(real).digest("hex");
    const commit = "ab".repeat(20);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const asked: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      asked.push(url.pathname + url.search);
      // The fixture's own name ("Test Model") is what the file says about itself.
      if (url.pathname === "/api/models") return json(/test-model/i.test(url.searchParams.get("search") ?? "") ? [{ id: "someone/Test-Model-GGUF", author: "someone", downloads: 5, tags: ["gguf"] }] : []);
      if (url.pathname === "/api/models/someone/Test-Model-GGUF/revision/main") return json({ sha: commit, siblings: [{ rfilename: "Test-Model-Q4_K_M.gguf", lfs: { sha256: sha, size: real.length } }] });
      return json({ error: "not found" }, 404);
    }) as typeof fetch;
    const sv: Settings = { ...settings, modelFolders: [folder] };
    let changes = 0;
    const cv = new Core({ dataDir: join(work, "verify-data"), settings: () => sv, signer: async () => wallet, onModelsChanged: () => void changes++, onDownload: () => {}, log: () => {} });
    try {
      const before = await cv.listModels();
      assert.equal(before.length, 2);
      assert.ok(before.every((m) => m.filesId === null && !m.verify), "nothing is known about a file before it is read");
      const queued = await cv.verifyModels(null);
      assert.ok(queued.every((m) => m.verifying), "every model is waiting or running at once");
      let after = queued;
      for (let i = 0; i < 200 && after.some((m) => m.verifying); i++) {
        await new Promise((r) => setTimeout(r, 25));
        after = await cv.listModels();
      }
      const named = after.find((m) => m.name.startsWith("totally-legit"))!;
      assert.equal(named.verify?.result, "source");
      assert.match(named.verify!.headline, /^Identical to huggingface\.co\/someone\/Test-Model-GGUF @ abababa$/);
      assert.equal(named.verify!.realName, "Test-Model-Q4_K_M.gguf", "it is told what the file is really called");
      assert.equal(named.verify!.officialOrg, false);
      assert.ok(named.verify!.details.some((d) => /isn't on the list of labs and well-known converters/.test(d)));
      assert.match(named.officialSource ?? "", /someone\/Test-Model-GGUF/, "the confirmed source is remembered for the model");
      assert.ok(named.filesId, "and its fingerprint is now known");
      const lost = after.find((m) => m.name.startsWith("mystery"))!;
      assert.equal(lost.verify?.result, "unknown");
      assert.equal(lost.verify!.headline, "No match");
      assert.ok(lost.verify!.details.some((d) => /No indexer is set/.test(d)));
      assert.ok(lost.verify!.details.some((d) => /Hugging Face/.test(d)));
      assert.equal(lost.officialSource ?? null, null);
      assert.ok(changes >= 4, "progress is announced as it goes");
      assert.ok(asked.some((a) => a.startsWith("/api/models?")));
    } finally {
      globalThis.fetch = realFetch;
      await cv.stop?.().catch(() => undefined);
    }
  });

  await check("vouch and add-source: an unknown model is 'not listed', an unreachable indexer is 'can't be reached'", async () => {
    const { createServer } = await import("node:http");
    const server = createServer((req, res) => {
      if (req.url === "/health") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, chainId: 8453 }));
      res.writeHead(404, { "content-type": "application/json" }).end('{"error":"unknown model"}');
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      settings.registry = B;
      settings.indexers = [`http://127.0.0.1:${port}`];
      const unknown = await core.vouch(`0x${"ee".repeat(32)}`, `0x${"ff".repeat(32)}`).then(() => "sent", (e: Error) => e.message);
      assert.match(unknown, /doesn't list this model/);
      assert.doesNotMatch(unknown, /can't be reached/);
    } finally {
      await new Promise((r) => server.close(r));
    }
    // Nothing listens there any more: now it really can't be reached.
    const down = await core.vouch(`0x${"ee".repeat(32)}`, `0x${"ff".repeat(32)}`).then(() => "sent", (e: Error) => e.message);
    assert.match(down, /can't be reached/);
    settings.registry = "";
    settings.indexers = [];
  });

  await check("downloads: a download's files are looked up in the catalog (listed with or without people sharing, not listed, can't tell)", async () => {
    const { createServer } = await import("node:http");
    const sha = (c: string) => c.repeat(32);
    const id = (c: string) => `0x${c.repeat(32)}`;
    const match = (file: string, filesId: string, revoked = false) => ({ sha256: file, filesId, manifestHash: filesId.replace("0x", "0x9").slice(0, 66), name: `m-${filesId.slice(2, 4)}`, kind: "files", publisher: B, path: "m.gguf", revoked });
    const files: Record<string, unknown[]> = {
      [sha("1a")]: [match(sha("1a"), id("a1")), match(sha("1a"), id("a2"))],
      [sha("2b")]: [match(sha("2b"), id("b1"))],
      [sha("3c")]: [match(sha("3c"), id("c1"), true)],
      [sha("4d")]: [],
    };
    const seeders: Record<string, number> = { [id("a1")]: 0, [id("a2")]: 3, [id("b1")]: 0 };
    const server = createServer((req, res) => {
      const json = (code: number, body: unknown) => void res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
      const f = /^\/files\/([0-9a-f]{64})$/.exec(req.url ?? "");
      if (f) return json(200, files[f[1]!] ?? []);
      const m = /^\/models\/(0x[0-9a-f]{64})$/.exec(req.url ?? "");
      if (m && m[1]! in seeders) {
        const entry = { filesId: m[1], name: `m-${m[1]!.slice(2, 4)}`, license: "mit", licenseRedistributable: true, totalSize: 1, manifestHash: id("9"), publishers: [B], attesters: [B], upstreamVerified: null, seeders: seeders[m[1]!], claimedSeeders: m[1] === id("b1") ? 2 : 0 };
        return json(200, { entry, manifests: [], seeders: [], torrents: [] });
      }
      json(404, { error: "unknown model" });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    settings.indexers = [`http://127.0.0.1:${(server.address() as { port: number }).port}`];
    const ask = (key: { filesId: string } | { sha256: string }) => (core as unknown as { catalogStatus(k: unknown): Promise<{ state: string; seeders?: number; claimedSeeders?: number; filesId?: string; name?: string }> }).catalogStatus(key);
    try {
      // The same file in two listings: the one people are sharing is shown.
      const shared = await ask({ sha256: sha("1a") });
      assert.deepEqual([shared.state, shared.seeders, shared.filesId], ["listed", 3, id("a2")]);
      const quiet = await ask({ sha256: sha("2b") });
      assert.deepEqual([quiet.state, quiet.seeders, quiet.claimedSeeders], ["listed", 0, 2]);
      assert.equal((await ask({ sha256: sha("3c") })).state, "unlisted", "a revoked listing doesn't count");
      assert.equal((await ask({ sha256: sha("4d") })).state, "unlisted");
      assert.deepEqual([(await ask({ filesId: id("b1") })).state, (await ask({ filesId: id("ee") })).state], ["listed", "unlisted"]);
    } finally {
      await new Promise((r) => server.close(r));
    }
    // No indexer answers: that is "can't tell", never "not in the catalog".
    await assert.rejects(ask({ sha256: sha("5e") }));
    settings.indexers = [];
    assert.equal((await ask({ sha256: sha("5e") })).state, "unknown");
  });

  await check("get a model: search results and sizes say which are already in the catalog", async () => {
    const { createServer } = await import("node:http");
    const sha = (c: string) => c.repeat(32);
    const id = (c: string) => `0x${c.repeat(32)}`;
    const entry = (filesId: string, name: string, more: object) => ({ filesId, name, license: "mit", licenseRedistributable: true, totalSize: 1, manifestHash: id("9"), publishers: [B], attesters: [B], upstreamVerified: true, seeders: 0, ...more });
    const catalog = [
      entry(id("f1"), "tiny-q4", { upstream: "huggingface:Lab/Tiny-GGUF" }),
      entry(id("f2"), "tiny-q8", { upstream: "huggingface:lab/tiny-gguf", upstreamVerified: null }),
      entry(id("b1"), "claims-other", { upstream: "huggingface:lab/other-gguf", upstreamVerified: false }),
      entry(id("c1"), "withdrawn", { upstream: "huggingface:lab/gone-gguf", revoked: true }),
      entry(id("d1"), "from-ollama", { upstream: "ollama:lab/tiny-gguf" }),
    ];
    const server = createServer((req, res) => {
      const json = (code: number, body: unknown) => void res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(body));
      const url = (req.url ?? "").split("?")[0]!;
      if (url === "/health") return json(200, { ok: true, chainId: 8453, syncedBlock: 1 });
      if (url === "/catalog") return json(200, catalog);
      if (url === `/files/${sha("7f")}`) return json(200, [{ sha256: sha("7f"), filesId: id("f1"), manifestHash: id("9"), name: "tiny-q4", kind: "files", publisher: B, path: "tiny.Q4_K_M.gguf", revoked: false }]);
      if (url.startsWith("/files/")) return json(200, []);
      if (url === `/models/${id("f1")}`) return json(200, { entry: catalog[0], manifests: [{ body: { files: [{ path: "tiny.Q4_K_M.gguf", sha256: sha("7f"), size: 3_000_000_000 }, { path: "config.json", sha256: sha("6d"), size: 900 }] } }], seeders: [], torrents: [] });
      const other = catalog.find((e) => url === `/models/${e.filesId}`);
      if (other) return json(200, { entry: other, manifests: [], seeders: [], torrents: [] });
      json(404, { error: "unknown" });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    settings.indexers = [`http://127.0.0.1:${(server.address() as { port: number }).port}`];
    try {
      // Search: listings that name the repository count, whatever the case; a failed source check, a withdrawn listing and another source don't.
      // A listing that names no source is still found, by the fingerprint of a weight file the repository publishes.
      // A small file two repositories share (a config) never links them.
      const big = 3_000_000_000;
      const repos: Record<string, unknown[]> = {
        "lab/Tiny-GGUF": [{ rfilename: "Tiny-Q4_K_M.gguf", lfs: { sha256: sha("7f"), size: big } }, { rfilename: "Tiny-Q8_0.gguf", lfs: { sha256: sha("8e"), size: big } }],
        "someone/Renamed-GGUF": [{ rfilename: "sub/renamed.Q4_K_M.gguf", lfs: { sha256: sha("7f"), size: big } }, { rfilename: "config.json", lfs: { sha256: sha("6d"), size: 900 } }],
        "lab/never-listed": [{ rfilename: "x-Q4_K_M.gguf", lfs: { sha256: sha("5c"), size: big } }, { rfilename: "config.json", lfs: { sha256: sha("6d"), size: 900 } }],
      };
      const realFetch = globalThis.fetch;
      const asked: string[] = [];
      globalThis.fetch = (async (u: unknown, init?: RequestInit) => {
        const hf = /^https:\/\/huggingface\.co\/api\/models\/(.+)\/revision\/main\?blobs=true$/.exec(String(u));
        if (!hf) return realFetch(u as string, init);
        asked.push(hf[1]!);
        return hf[1]! in repos ? Response.json({ sha: "a".repeat(40), siblings: repos[hf[1]!] }) : new Response("", { status: 404 });
      }) as typeof fetch;
      let marks: Awaited<ReturnType<typeof core.hfOnHalo>>;
      try {
        marks = await core.hfOnHalo(["lab/Tiny-GGUF", "someone/Renamed-GGUF", "lab/other-gguf", "lab/gone-gguf", "lab/never-listed"]);
        await core.hfOnHalo(["lab/Tiny-GGUF"]);
      } finally {
        globalThis.fetch = realFetch;
      }
      assert.deepEqual(marks, {
        // One of this repository's two sizes is listed; the other repository's only size is.
        "lab/Tiny-GGUF": { listings: 2, names: ["tiny-q4", "tiny-q8"], sizes: ["Q4_K_M"], total: 2, listed: 1 },
        "someone/Renamed-GGUF": { listings: 1, names: ["tiny-q4"], sizes: ["Q4_K_M"], total: 1, listed: 1 },
      });
      assert.equal(asked.filter((r) => r === "lab/Tiny-GGUF").length, 1, "a repository's fingerprints are asked for once, then remembered");
      // Sizes: matched by the fingerprint of the files, so only the size that is really listed is marked.
      const file = (path: string, c: string) => ({ path, size: 10, sha256: sha(c), role: "model" });
      const options = [
        { id: "q4", kind: "gguf", files: [file("tiny.Q4_K_M.gguf", "7f")] },
        { id: "q8", kind: "gguf", files: [file("tiny.Q8_0.gguf", "8e")] },
        { id: "broken", kind: "gguf", unavailable: "parts missing", files: [file("tiny.F16.gguf", "7f")] },
        { id: "nohash", kind: "gguf", files: [{ path: "x.gguf", size: 1, role: "model" }] },
      ];
      (core as unknown as { sourceListings: Map<string, unknown> }).sourceListings.set("k", { options });
      const sizes = await core.sourceCatalogStatuses({ key: "k" });
      assert.deepEqual(Object.fromEntries(Object.entries(sizes).map(([k, v]) => [k, [v.state, v.name]])), { q4: ["listed", "tiny-q4"], q8: ["unlisted", undefined] });
    } finally {
      await new Promise((r) => server.close(r));
      settings.indexers = [];
    }
  });

  await check("logos: a model's family is read from its name, then its account; a source from where it is", () => {
    const id = (...n: Array<string | null>) => modelBrand(...n)?.id ?? null;
    assert.equal(id("unsloth/Qwen4-35B-A3B-GGUF"), "qwen", "the family wins over the account");
    assert.equal(id("llama3.1:8b"), "meta");
    // Several families in one name: the one named first is the model, the rest say what it was built on or distilled from.
    assert.equal(id("hf.co/bartowski/DeepSeek-R1-Distill-Qwen-7B-GGUF:Q4_K_M"), "deepseek");
    assert.equal(id("mradermacher/DeepSeek-V4-Pro-Qwen3.5-4B-UNCENSORED-heretic-GGUF"), "deepseek");
    assert.equal(id("mradermacher/Qwen3.5-9B-Kimi-k3-Distilled-GGUF"), "qwen");
    assert.equal(id("bartowski/MiMo-V2.6-Distill-Qwen-9B-GGUF"), "xiaomimimo");
    assert.equal(id("dphn/dolphin-2.9.1-yi-1.5-34b"), "dolphin");
    // A word inside another word is not a family, and "sdxl" as a suffix is a format.
    assert.equal(id("peasantsmith/GLM-5.3-Flash-Maya-GGUF"), "zai", "'Maya' is not Aya");
    assert.equal(id("someone/bernie-7b"), null, "'bernie' is not ERNIE");
    assert.equal(id("xinsir/controlnet-union-sdxl-1.0"), null);
    assert.equal(id("stabilityai/sdxl-turbo"), "stability");
    assert.equal(id("distilbert/distilgpt2"), null);
    assert.equal(id("openai-community/gpt2"), "openai");
    assert.equal(id("handy-computer/parakeet-tdt-0.6b-v3-gguf"), "nvidia");
    assert.equal(id("QuantStack/Wan2.2-I2V-A14B-GGUF"), "alibaba");
    assert.equal(id("gemma-4-31b-persona-voice-iq4_xs:latest"), "gemma");
    assert.equal(id("zai-org/GLM-5"), "zai");
    assert.equal(id("mistralai/Devstral-Small"), "mistral");
    assert.equal(id("microsoft/phi-4"), "microsoft");
    assert.equal(id("my-model", "huggingface:google/some-repo@" + "a".repeat(40)), "google", "the account of the source, when the name says nothing");
    assert.equal(id("unsloth/Inkling-2-Mini-GGUF"), null, "a converter's logo never stands in for the model's");
    assert.equal(id("ollama-helper-7b"), null, "'ollama' is not a Llama model");
    assert.equal(id("tinyllama:latest"), null);
    assert.equal(id("some-finetune-7b"), null);
    assert.equal(id(null, ""), null);
    for (const b of [modelBrand("qwen3"), sourceBrand("ollama"), sourceBrand("huggingface"), sourceBrand("modelscope"), sourceBrand("~/.lmstudio/models"), modelBrand("x/glm-4"), modelBrand("openai/whisper-large")]) {
      assert.ok(b && existsSync(join(desktop, "../src/logos", `${b.id}.svg`)), `logo file for ${b?.id}`);
    }
    // The family filter: every family offered has a logo, and its search word finds names of that family.
    for (const f of POPULAR_FAMILIES) {
      assert.ok(existsSync(join(desktop, "../src/logos", `${f.id}.svg`)), `logo for ${f.label}`);
      assert.equal(modelBrand(`someone/${f.search}-4-8b-GGUF`)?.id, f.id, `"${f.search}" is read as ${f.label}`);
    }
    assert.ok(isPopularFamily("qwen") && !isPopularFamily("nope") && !isPopularFamily(3));
    assert.equal(sourceBrand("Identical to huggingface.co/org/repo @ abc1234")?.id, "huggingface");
    assert.equal(sourceBrand("ollama.com/library/llama3.1:8b")?.id, "ollama");
    assert.equal(sourceBrand("~/.cache/huggingface/hub")?.id, "huggingface");
    assert.equal(sourceBrand("~/Halo/Catalog"), null);
  });

  await check("whose model: a lab's own repository is the original, a converter's is a variant, anything else is unofficial", () => {
    const hf = (repo: string) => ({ source: "huggingface" as const, repo });
    assert.ok(!LAB_ORGS.some((o) => CONVERTER_ORGS.includes(o)), "no account is both a lab and a converter");
    assert.ok(Object.values(LAB_SOURCES).every((u) => /^https:\/\/(?!huggingface\.co)/.test(u)), "every lab account names a page of the lab's own that links to it");
    assert.ok(!isLabOrg("google-bert") && !isLabOrg("FacebookAI") && isKnownOrg("FacebookAI"), "a namespace kept by Hugging Face is known, and is not the lab's account");
    assert.ok(isLabOrg("qwen") && !isLabOrg("unsloth") && isKnownOrg("unsloth"), "a converter is known, and is not a lab");
    assert.equal(isOfficialSource(hf("unsloth/Qwen3-4B-GGUF")), false, "a converter's upload is not the official source");
    assert.equal(isOfficialSource(hf("Qwen/Qwen3-4B")), true);

    // The base model, from the tags Hugging Face returns, else from the model card.
    assert.deepEqual(baseModelOf({ tags: ["gguf", "base_model:Qwen/Qwen3-4B", "base_model:quantized:Qwen/Qwen3-4B"] }), { repo: "Qwen/Qwen3-4B", relation: "quantized" });
    assert.deepEqual(baseModelOf({ tags: ["base_model:meta-llama/Llama-3-8B"] }), { repo: "meta-llama/Llama-3-8B", relation: null });
    assert.deepEqual(baseModelOf({ cardData: { base_model: ["a/b", "c/d"], base_model_relation: "merge" } }), { repo: "a/b", relation: "merge" });
    assert.equal(baseModelOf({ tags: ["gguf", "base_model:not a repo"] }), null);
    assert.equal(baseModelOf(null), null);

    const text = (repo: string, base?: Parameters<typeof sourceStanding>[1]) => standingText(sourceStanding(hf(repo), base));
    assert.equal(text("Qwen/Qwen3-4B", null), "Original · Qwen");
    assert.equal(text("Qwen/Qwen3-4B-GGUF", { repo: "Qwen/Qwen3-4B", relation: "quantized" }), "Original · Qwen", "a lab's own quantization of its own model");
    assert.equal(text("Qwen/Qwen3-4B"), "Lab account · Qwen", "the base model couldn't be read: not called original");
    assert.equal(text("unsloth/Qwen3-4B-GGUF", { repo: "Qwen/Qwen3-4B", relation: "quantized" }), "Quantized from Qwen/Qwen3-4B (stated) · known converter");
    assert.equal(text("someone/Qwen3-4B-abliterated", { repo: "Qwen/Qwen3-4B", relation: "finetune" }), "Fine-tuned from Qwen/Qwen3-4B (stated) · unofficial account");
    assert.equal(text("NousResearch/Hermes-4", { repo: "meta-llama/Llama-4", relation: null }), "Based on meta-llama/Llama-4 (stated) · lab account");
    assert.equal(text("unsloth/something", null), "Known converter");
    assert.equal(text("someone/their-own-model", null), "Unofficial");
    assert.equal(text("someone/their-gguf", { repo: "someone/their-own-model", relation: "quantized" }), "Unofficial", "its own account's model as the base makes nobody official");
    assert.equal(standingText(sourceStanding({ source: "ollama", repo: "library/llama3.2" })), "Ollama library");
    assert.equal(standingText(sourceStanding({ source: "ollama", repo: "someone/llama3.2" })), "Unofficial");

    // The search filter: originals are a lab's own repositories; quantized is a stated quantization of another account's model, or a converter's upload.
    const st = (repo: string, base?: Parameters<typeof sourceStanding>[1]) => sourceStanding(hf(repo), base);
    const origin = (s: ReturnType<typeof st>) => (["original", "quantized"] as const).filter((o) => matchesOrigin(s, o)).join(",");
    assert.equal(origin(st("Qwen/Qwen3-4B", null)), "original");
    assert.equal(origin(st("Qwen/Qwen3-4B")), "original");
    assert.equal(origin(st("unsloth/Qwen3-4B-GGUF", { repo: "Qwen/Qwen3-4B", relation: "quantized" })), "quantized");
    assert.equal(origin(st("someone/Qwen3-4B-GGUF", { repo: "Qwen/Qwen3-4B", relation: "quantized" })), "quantized");
    assert.equal(origin(st("unsloth/something", null)), "quantized");
    assert.equal(origin(st("someone/Qwen3-4B-tuned", { repo: "Qwen/Qwen3-4B", relation: "finetune" })), "", "a fine-tune is neither");
    assert.equal(origin(st("someone/their-own-model", null)), "");
    assert.ok(matchesOrigin(st("someone/their-own-model", null), "any"));

    // Search results carry it, read from the tags of the search answer.
    const [a, b] = parseHfSearch([
      { id: "unsloth/Qwen3-4B-GGUF", author: "unsloth", tags: ["gguf", "base_model:quantized:Qwen/Qwen3-4B"] },
      { id: "Qwen/Qwen3-4B", author: "Qwen", tags: ["safetensors"] },
    ]);
    assert.equal(a!.official, false);
    assert.deepEqual(a!.standing, { kind: "variant", org: "unsloth", by: "converter", base: "Qwen/Qwen3-4B", relation: "quantized" });
    assert.deepEqual(b!.standing, { kind: "original", org: "Qwen" });
  });

  await check("licence: a model card's 'other' gives its licence name, and more licence texts are recognised", () => {
    assert.equal(cardLicenseOf({ license: "apache-2.0" }), "apache-2.0");
    assert.equal(cardLicenseOf({ license: "other", license_name: "qwen" }), "qwen");
    assert.equal(cardLicenseOf({ license: "other" }), "other");
    assert.equal(cardLicenseOf({ license: ["mit"], license_name: "x" }), "mit");
    assert.equal(cardLicenseOf(undefined), undefined);
    assert.equal(licenseFromText("LLAMA 4 COMMUNITY LICENSE AGREEMENT\n…"), "llama4");
    assert.equal(licenseFromText("# NVIDIA Open Model License Agreement"), "nvidia-open-model-license");
    assert.equal(licenseTerms("nvidia-open-model-license"), "conditions");
    assert.equal(licenseFromText("some text nobody knows"), null);
  });

  await check("downloads: a catalog download says where its files really came from", () => {
    assert.equal(cameFromText(2, 0, "huggingface"), ". It came from people on Halo.");
    assert.equal(cameFromText(0, 1, "huggingface"), ". It came from Hugging Face: nobody sharing it could be reached.");
    assert.equal(cameFromText(1, 2, "ollama"), ". 1 file came from people on Halo and 2 files from the Ollama library.");
    assert.equal(cameFromText(0, 3), ". It came from its source: nobody sharing it could be reached.");
    assert.equal(cameFromText(0, 0, "huggingface"), "");
  });

  await check("downloads: Cancel deletes what was downloaded and drops it from the list, on every screen; nothing unknown can be paused or cancelled", async () => {
    const { mkdirSync } = await import("node:fs");
    const data = join(work, "data-cancel");
    const dl = join(work, "downloads-cancel");
    const staging = join(dl, "some-org", "Other-Model-GGUF", ".halo-downloads");
    mkdirSync(staging, { recursive: true });
    mkdirSync(data, { recursive: true });
    const part = join(staging, `sha256-${"cd".repeat(32)}.part`);
    writeFileSync(part, Buffer.alloc(2048));
    const s3: Settings = { ...settings, downloadDir: dl };
    const rows: DownloadStatus[] = [];
    const c3 = new Core({ dataDir: data, settings: () => s3, signer: async () => wallet, onModelsChanged: () => {}, onDownload: (d) => rows.push(d), log: () => {} });
    try {
      await (c3 as unknown as { unfinishedLoaded: Promise<void> }).unfinishedLoaded;
      const [found] = c3.downloads();
      assert.deepEqual([found!.resumable, !!found!.paused, !!found!.cancellable], [true, false, false], "found after a restart: not finished, not 'paused', not running");
      assert.throws(() => c3.pauseDownload(found!.filesId), /can't be paused/, "only a running download can be paused");
      assert.throws(() => c3.pauseDownload("nope"), /can't be paused/);
      await assert.rejects(c3.cancelDownload("nope"), /can't be stopped/);
      assert.deepEqual(await c3.cancelDownload(found!.filesId), []);
      assert.ok(!existsSync(part) && !existsSync(staging), "what it had downloaded is deleted");
      assert.ok(!existsSync(join(dl, "some-org")) && existsSync(dl), "the folders made for it go when they are empty; the download folder stays");
      const last = rows.at(-1)!;
      assert.deepEqual([last.filesId, last.removed, last.resumable, last.cancellable], [found!.filesId, true, false, false], "every screen showing it hears it is gone");
      await assert.rejects(c3.resumeDownload(found!.filesId), /can't be resumed/);
      await assert.rejects(c3.cancelDownload(found!.filesId), /can't be stopped/, "a second cancel has nothing to act on");
    } finally {
      await c3.stop();
    }
  });

  await check("pause sharing: switched-on models wait, nothing is uploaded or announced, and it is remembered", async () => {
    const sp: Settings = { ...settings, sharingPaused: false, indexers: ["http://127.0.0.1:9"] };
    let changes = 0;
    const cp = new Core({ dataDir: join(work, "pause-data"), settings: () => sp, signer: async () => wallet, onModelsChanged: () => void changes++, onDownload: () => {}, log: () => {} });
    type Entry = { state: string; message: string | null; filesId: string | null; infohashes: string[] };
    const shares = (cp as unknown as { shares: Map<string, Entry> }).shares;
    const removed: string[] = [];
    (cp as unknown as { engine: unknown }).engine = { remove: async (h: string) => void removed.push(h), stats: () => [], stop: async () => {}, endpoint: () => null, peers: () => [] };
    try {
      shares.set("a:latest", { state: "sharing", message: null, filesId: "0x" + "1".repeat(64), infohashes: ["aa", "bb"] });
      shares.set("b:latest", { state: "error", message: "try later", filesId: null, infohashes: [] });
      shares.set("c:latest", { state: "off", message: null, filesId: null, infohashes: [] });
      assert.deepEqual(cp.sharingSummary(), { models: 1, peers: 0, paused: false });
      // Pause: every file leaves the engine at once; the models stay on, as "paused"; one switched off stays off.
      sp.sharingPaused = true;
      await cp.applySharingPause();
      assert.deepEqual(removed, ["aa", "bb"]);
      assert.deepEqual([...shares].map(([n, e]) => [n, e.state, e.infohashes.length]), [["a:latest", "paused", 0], ["b:latest", "paused", 0], ["c:latest", "off", 0]]);
      assert.deepEqual(cp.sharingSummary(), { models: 0, peers: 0, paused: true });
      assert.equal((await cp.activity(wallet.address)).sharingPaused, true);
      assert.ok(changes > 0);
      // Switching another model on while paused (or starting the app paused) doesn't start it: it waits too, without touching the network.
      await cp.restore(["d:latest"]);
      assert.equal(shares.get("d:latest")!.state, "paused");
      // Resume with no indexer to start against: said plainly, not left reading "paused".
      sp.sharingPaused = false;
      sp.indexers = [];
      await cp.applySharingPause();
      assert.deepEqual([shares.get("a:latest")!.state, /No indexer is set/.test(shares.get("a:latest")!.message ?? "")], ["error", true]);
      assert.equal(shares.get("c:latest")!.state, "off");
      // The setting itself: off unless switched on, and kept through a save.
      assert.equal(DEFAULT_SETTINGS.sharingPaused, false);
      assert.equal(recoverSettings({ ...DEFAULT_SETTINGS, sharingPaused: true }).settings.sharingPaused, true);
      assert.equal(recoverSettings({ ...DEFAULT_SETTINGS, sharingPaused: "yes" as unknown as boolean }).settings.sharingPaused, false);
    } finally {
      (cp as unknown as { engine: unknown }).engine = null;
      await cp.stop();
    }
  });

  await check("unfinished downloads: the app resumes them by itself after a restart and after a dropped connection, but never a paused one", async () => {
    const { mkdirSync } = await import("node:fs");
    const record = (id: string, paused?: boolean) => ({ id, name: `model ${id.slice(0, 4)}`, source: "peers", total: 1000, startedAt: Date.now() - 3_600_000, how: { kind: "peers", filesId: id, target: { kind: "halo" }, allowUnverified: false }, parts: [], ...(paused ? { paused } : {}) });
    const running = "ab".repeat(32);
    const paused = "cd".repeat(32);
    const data = join(work, "data-keep-going");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "unfinished-downloads.json"), JSON.stringify([record(running), record(paused, true)]));
    const rows: DownloadStatus[] = [];
    const logs: string[] = [];
    const s4: Settings = { ...settings, downloadDir: join(work, "downloads-keep-going") };
    const c4 = new Core({ dataDir: data, settings: () => s4, signer: async () => wallet, onModelsChanged: () => {}, onDownload: (d) => rows.push(d), log: (m) => logs.push(m), resumeTimings: { firstMs: 20, afterStartMs: 20 } });
    try {
      await (c4 as unknown as { unfinishedLoaded: Promise<void> }).unfinishedLoaded;
      const before = new Map(c4.downloads().map((d) => [d.filesId, d]));
      assert.deepEqual([before.get(running)!.resumable, !!before.get(running)!.paused], [true, false]);
      assert.deepEqual([before.get(paused)!.paused, before.get(paused)!.message], [true, "Paused"], "Pause is remembered across a restart");
      c4.startResuming();
      for (let i = 0; i < 100 && !rows.some((r) => r.filesId === running && r.phase === "finding"); i++) await new Promise((r) => setTimeout(r, 20));
      assert.ok(rows.some((r) => r.filesId === running && r.resumeAt), "the row says when it resumes");
      assert.ok(rows.some((r) => r.filesId === running && r.phase === "finding"), "the one a restart cut off is resumed by itself");
      assert.ok(!rows.some((r) => r.filesId === paused && r.phase !== "error"), "the paused one stays paused");
      assert.ok(logs.some((l) => /download ababababab: started/.test(l)) && logs.some((l) => /download ababababab: stopped at 0 of 0 bytes: Add an indexer/.test(l)), "starts and stops are logged");

      // A connection that gave up partway: resumed again later, with a growing wait, until it gets nowhere.
      type Internals = { retryableIds: Set<string>; resumePlans: Map<string, { tries: number }>; emitDownload(s: DownloadStatus): void; unfinished: Map<string, unknown> };
      const inner = c4 as unknown as Internals;
      const dropped = "ef".repeat(32);
      inner.unfinished.set(dropped, record(dropped));
      inner.retryableIds.add(dropped);
      inner.emitDownload({ filesId: dropped, name: "dropped", phase: "error", downloaded: 500, total: 1000, peers: 0, message: "The download stopped (ECONNRESET). Try again to resume." });
      const row = c4.downloads().find((d) => d.filesId === dropped)!;
      assert.ok(row.resumable && row.resumeAt && row.resumeAt > Date.now() - 1000, "a dropped connection plans its own resume");
      assert.equal(inner.resumePlans.get(dropped)?.tries, 1);
      for (let i = 0; i < 100 && !rows.some((r) => r.filesId === dropped && r.phase === "finding"); i++) await new Promise((r) => setTimeout(r, 20));
      assert.ok(rows.some((r) => r.filesId === dropped && r.phase === "finding"), "and resumes when the time comes");

      // Removing it drops what was planned.
      const later = "12".repeat(32);
      inner.unfinished.set(later, record(later));
      inner.retryableIds.add(later);
      inner.emitDownload({ filesId: later, name: "later", phase: "error", downloaded: 1, total: 1000, peers: 0, message: "x" });
      assert.ok(inner.resumePlans.has(later));
      await c4.removeDownload(later);
      assert.ok(!inner.resumePlans.has(later), "removing it drops the plan");
    } finally {
      await c4.stop();
    }
  });

  await check("unfinished downloads: partial data with no record is found, listed, and removed with its data", async () => {
    const { mkdirSync } = await import("node:fs");
    const data = join(work, "data-unfinished");
    const dl = join(work, "downloads-unfinished");
    const staging = join(dl, "some-org", "Some-Model-GGUF", ".halo-downloads");
    mkdirSync(staging, { recursive: true });
    const part = join(staging, `sha256-${"ab".repeat(32)}.part`);
    writeFileSync(part, Buffer.alloc(4096));
    // A file this app didn't name is never deleted, wherever a record points.
    const stranger = join(dl, "some-org", "Some-Model-GGUF", "notes.txt");
    writeFileSync(stranger, "keep me");
    mkdirSync(data, { recursive: true });
    const s2: Settings = { ...settings, downloadDir: dl };
    const rows: DownloadStatus[] = [];
    const c2 = new Core({ dataDir: data, settings: () => s2, signer: async () => wallet, onModelsChanged: () => {}, onDownload: (d) => rows.push(d), log: () => {} });
    try {
      await (c2 as unknown as { unfinishedLoaded: Promise<void> }).unfinishedLoaded;
      const found = c2.downloads();
      assert.equal(found.length, 1);
      assert.deepEqual([found[0]!.name, found[0]!.phase, found[0]!.resumable, found[0]!.downloaded], ["some-org/Some-Model-GGUF", "error", true, 4096]);
      assert.equal(c2.transferStats().active, 0, "an unfinished download isn't a running one");
      assert.equal(c2.clearDownloads().length, 1, "clearing the list keeps it: its data is still on disk");
      const saved = JSON.parse(readFileSync(join(data, "unfinished-downloads.json"), "utf8")) as Array<{ parts: string[] }>;
      saved[0]!.parts.push(stranger);
      writeFileSync(join(data, "unfinished-downloads.json"), JSON.stringify(saved));
      (c2 as unknown as { unfinished: Map<string, { parts: string[] }> }).unfinished.get(found[0]!.filesId)!.parts.push(stranger);
      assert.equal((await c2.removeDownload(found[0]!.filesId)).length, 0);
      assert.equal(existsSync(part), false, "the partial data is deleted");
      assert.equal(existsSync(staging), false, "and the empty staging folder with it");
      assert.equal(existsSync(stranger), true, "nothing else is touched");
      await assert.rejects(c2.resumeDownload(found[0]!.filesId), /can't be resumed/);
    } finally {
      await c2.stop();
    }
  });

  await check("updates: only a newer published x.y.z release of this project counts, and switching it off asks nobody", async () => {
    assert.equal(isNewer("0.0.17", "0.0.16"), true);
    assert.equal(isNewer("v0.1.0", "0.0.99"), true);
    assert.equal(isNewer("0.0.16", "0.0.16"), false);
    assert.equal(isNewer("0.0.15", "0.0.16"), false);
    assert.equal(isNewer("9.9.9-beta", "0.0.16"), false, "anything but x.y.z is never newer");
    const page = "https://github.com/warden-protocol/halo-catalog/releases/tag/v0.0.17";
    assert.deepEqual(latestRelease({ tag_name: "v0.0.17", html_url: page }), { version: "0.0.17", url: page });
    assert.equal(latestRelease({ tag_name: "v0.0.17", html_url: page, draft: true }), null);
    assert.equal(latestRelease({ tag_name: "v0.0.17", html_url: page, prerelease: true }), null);
    assert.equal(latestRelease({ tag_name: "v0.0.17", html_url: "https://evil.example/releases/tag/v0.0.17" }), null, "a link elsewhere is refused");
    assert.equal(latestRelease({ tag_name: "latest", html_url: page }), null);

    let on = true;
    let asked = 0;
    let answer: unknown = { tag_name: "v0.0.17", html_url: page };
    const seen: string[] = [];
    const told: string[] = [];
    const w = new UpdateWatch({
      current: "0.0.16",
      enabled: () => on,
      onChange: (st) => seen.push(st.state),
      onAvailable: (v) => told.push(v),
      fetchImpl: (async () => {
        asked++;
        if (answer === "down") throw new Error("offline");
        return new Response(JSON.stringify(answer), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(w.status().state, "unknown");
    const first = await w.check();
    assert.deepEqual([first.state, first.latest, first.url], ["available", "0.0.17", page]);
    // The host reports its download; another look at the same version keeps that, and tells the host only once.
    w.set("ready");
    assert.equal((await w.check()).state, "ready");
    assert.deepEqual(told, ["0.0.17"]);
    // A failed look keeps what was known.
    answer = "down";
    assert.equal((await w.check()).state, "ready");
    // Nothing newer.
    answer = { tag_name: "v0.0.16", html_url: "https://github.com/warden-protocol/halo-catalog/releases/tag/v0.0.16" };
    const none = await w.check();
    assert.deepEqual([none.state, none.latest], ["current", null]);
    // Switched off: no request at all.
    on = false;
    const before = asked;
    assert.equal((await w.check()).state, "off");
    assert.equal(asked, before);
    assert.equal(w.status().url, null);
    // "Check now" still looks while the daily look is off, and its answer stands; the next daily look is off again.
    answer = { tag_name: "v0.0.18", html_url: "https://github.com/warden-protocol/halo-catalog/releases/tag/v0.0.18" };
    const byHand = await w.check(true);
    assert.deepEqual([byHand.state, byHand.latest, asked], ["available", "0.0.18", before + 1]);
    assert.equal(w.status().state, "available");
    assert.equal((await w.check()).state, "off");
    // Automatic updates: on unless switched off, and kept through a save.
    assert.equal(DEFAULT_SETTINGS.autoInstallUpdates, true);
    assert.equal(recoverSettings({ ...DEFAULT_SETTINGS, autoInstallUpdates: false }).settings.autoInstallUpdates, false);
    assert.equal(recoverSettings({ ...DEFAULT_SETTINGS, autoInstallUpdates: "yes" as unknown as boolean }).settings.autoInstallUpdates, true);
  });

  await check("delete a model: only its own files inside the model folders go, shared parts stay, empty folders are tidied", async () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "hm-remove-")));
    const gone: string[] = [];
    const removeFile = async (p: string) => {
      gone.push(p);
      rmSync(p, { force: true });
    };
    const file = (p: string, bytes = 10) => {
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, Buffer.alloc(bytes, 7));
      return p;
    };
    try {
      assert.ok(isInside(join(top, "a", "b"), top) && !isInside(top, top) && !isInside(join(top, "..", "x"), top) && !isInside(`${top}-other/x`, top));

      // 1. Plain model files in a folder the app downloads into: the model's folders go, the download folder stays, a neighbour is untouched.
      const models = join(top, "Catalog");
      const a = file(join(models, "org", "model", "model-Q4.gguf"), 100);
      const proj = file(join(models, "org", "model", "mmproj.gguf"), 20);
      const note = file(join(models, "org", "model", ".halo-source.json"), 5);
      const neighbour = file(join(models, "org", "other", "other.gguf"), 30);
      const outside = file(join(top, "elsewhere", "stray.gguf"), 40);
      let plan = await planFileRemoval(
        [a, proj, outside].map((path) => ({ path, realPath: path, size: 1 })),
        [models],
        [note],
      );
      assert.deepEqual(plan.remove.map((r) => r.path).sort(), [note, proj, a].sort());
      assert.equal(planBytes(plan), 125);
      assert.match(plan.kept[0]!.why, /outside your model folders/);
      assert.ok(!plan.prune.includes(models), "never the model folder itself");
      assert.deepEqual(await executeRemoval(plan, removeFile), { removed: 3, bytes: 125 });
      assert.ok(!existsSync(join(models, "org", "model")) && existsSync(neighbour) && existsSync(outside) && existsSync(models));
      assert.ok(!gone.includes(outside));

      // 2. A Hugging Face cache: a snapshot's files are links to blobs. A blob another snapshot links to stays; the last link takes it along.
      const hub = join(top, "hub");
      const repo = join(hub, "models--org--Tiny-GGUF");
      const blob = file(join(repo, "blobs", "b".repeat(64)), 500);
      writeFileSync(file(join(repo, "refs", "main"), 1), "c1");
      for (const c of ["c1", "c2"]) {
        mkdirSync(join(repo, "snapshots", c), { recursive: true });
        symlinkSync(`../../blobs/${"b".repeat(64)}`, join(repo, "snapshots", c, "tiny.gguf"));
      }
      const link = (c: string) => ({ path: join(repo, "snapshots", c, "tiny.gguf"), realPath: blob, size: 500 });
      plan = await planFileRemoval([link("c1")], [hub]);
      assert.deepEqual(plan.remove.map((r) => r.path), [link("c1").path]);
      assert.match(plan.kept[0]!.why, /another download of the same repository still uses it/);
      await executeRemoval(plan, removeFile);
      assert.ok(existsSync(blob) && existsSync(link("c2").path) && !existsSync(join(repo, "snapshots", "c1")));
      plan = await planFileRemoval([link("c2")], [hub]);
      assert.deepEqual(plan.remove.map((r) => [r.path, r.bytes]), [[link("c2").path, 0], [blob, 500]]);
      await executeRemoval(plan, removeFile);
      assert.ok(!existsSync(repo) && existsSync(hub), "the emptied repository folder goes, the cache stays");
      // A link to a file kept somewhere else takes only the link.
      const kept = file(join(top, "elsewhere", "real.gguf"), 60);
      mkdirSync(join(models, "linked"), { recursive: true });
      symlinkSync(kept, join(models, "linked", "real.gguf"));
      plan = await planFileRemoval([{ path: join(models, "linked", "real.gguf"), realPath: kept, size: 60 }], [models]);
      assert.deepEqual([plan.remove.length, planBytes(plan)], [1, 0]);
      await executeRemoval(plan, removeFile);
      assert.ok(existsSync(kept) && !existsSync(join(models, "linked")));

      // 3. Ollama: the manifest and the layers nobody else uses go; a layer another model shares stays, and that model still reads.
      const root = join(top, "ollama");
      const dg = (c: string) => `sha256:${c.repeat(64)}`;
      const layer = (c: string, size: number) => {
        file(join(root, "blobs", `sha256-${c.repeat(64)}`), size);
        return { mediaType: "application/vnd.ollama.image.model", digest: dg(c), size };
      };
      const manifest = (name: string, tag: string, layers: object[], config: object) =>
        writeFileSync(file(join(root, "manifests", "registry.ollama.ai", "library", name, tag), 1), JSON.stringify({ schemaVersion: 2, config, layers }));
      const shared = layer("1", 300);
      manifest("alpha", "latest", [shared, layer("2", 200)], layer("3", 10));
      manifest("beta", "latest", [shared], layer("4", 10));
      plan = await planOllamaRemoval(root, "alpha:latest");
      assert.equal(planBytes(plan) - plan.remove[0]!.bytes, 210, "its own weights and config, not the shared layer");
      assert.match(plan.kept[0]!.why, /1 part is also used by another model in Ollama/);
      await executeRemoval(plan, removeFile);
      assert.ok(existsSync(join(root, "blobs", `sha256-${"1".repeat(64)}`)) && !existsSync(join(root, "blobs", `sha256-${"2".repeat(64)}`)));
      assert.ok(!existsSync(join(root, "manifests", "registry.ollama.ai", "library", "alpha")) && existsSync(join(root, "manifests", "registry.ollama.ai", "library", "beta", "latest")));
      plan = await planOllamaRemoval(root, "beta:latest");
      assert.equal(plan.kept.length, 0);
      await executeRemoval(plan, removeFile);
      assert.ok(!existsSync(join(root, "blobs", `sha256-${"1".repeat(64)}`)) && existsSync(join(root, "blobs")) && existsSync(join(root, "manifests")));

      // 4. Seeding links: a link (or a hard link) to that very file is found, so it can go first; somebody else's file under the same name is not.
      const real = file(join(models, "s", "w.gguf"), 70);
      const links = join(top, "seed-links");
      const hard = join(top, "seed-hard");
      mkdirSync(links);
      mkdirSync(hard);
      symlinkSync(real, join(links, `sha256-${"a".repeat(64)}`));
      linkSync(real, join(hard, `sha256-${"a".repeat(64)}`));
      file(join(top, "seed-other", `sha256-${"a".repeat(64)}`), 70);
      assert.deepEqual(await seedingLinksOf(real, "a".repeat(64), [links, hard, join(top, "seed-other"), join(top, "missing")]), [join(links, `sha256-${"a".repeat(64)}`), join(hard, `sha256-${"a".repeat(64)}`)]);
      assert.deepEqual(await seedingLinksOf(real, null, [links]), []);
    } finally {
      rmSync(top, { recursive: true, force: true });
    }
  });

  await check("delete a model: the app says what goes, removes it, and the model is gone from My models", async () => {
    const folder = join(work, "to-delete");
    mkdirSync(join(folder, "keep"), { recursive: true });
    mkdirSync(join(folder, "lab", "tiny"), { recursive: true });
    writeFileSync(join(folder, "lab", "tiny", "tiny-Q4_K_M.gguf"), ggufBytes({ arch: "llama", vocab: 9 }));
    writeFileSync(join(folder, "keep", "other-Q4_K_M.gguf"), ggufBytes({ arch: "llama", vocab: 11 }));
    const sd: Settings = { ...settings, modelFolders: [folder], indexers: [] };
    let changes = 0;
    const cd = new Core({ dataDir: join(work, "delete-data"), settings: () => sd, signer: async () => wallet, onModelsChanged: () => void changes++, onDownload: () => {}, log: () => {} });
    try {
      const before = await cd.listModels();
      const tiny = before.find((m) => m.name === "tiny-Q4_K_M")!;
      assert.equal(before.length, 2);
      const summary = await cd.removalSummary(tiny.id);
      assert.deepEqual([summary.name, summary.files, summary.sharing, summary.kept], ["tiny-Q4_K_M", 1, false, []]);
      assert.ok(summary.bytes > 4000 && /to-delete.*lab.*tiny$/.test(summary.where));
      const removed: string[] = [];
      const done = await cd.removeModel(tiny.id, async (p) => {
        removed.push(p);
        rmSync(p);
      });
      assert.equal(done.removed, 1);
      assert.equal(removed.length, 1);
      assert.ok(removed[0]!.endsWith(join("lab", "tiny", "tiny-Q4_K_M.gguf")));
      assert.ok(!existsSync(join(folder, "lab")) && existsSync(join(folder, "keep", "other-Q4_K_M.gguf")), "its emptied folders go; the other model is untouched");
      assert.deepEqual((await cd.listModels()).map((m) => m.name), ["other-Q4_K_M"]);
      assert.ok(changes > 0);
      await assert.rejects(cd.removalSummary(tiny.id), /no longer in its folder/);
      await assert.rejects(cd.removeModel("no-such-model:latest", async () => {}), /no longer in Ollama/);
    } finally {
      await cd.stop();
    }
  });

  await check("storage: the library's size counts each file once, and a disk is models, everything else and free", async () => {
    const folder = join(work, "storage-models");
    const hub = join(work, "storage-hub");
    mkdirSync(join(folder, "a"), { recursive: true });
    const one = ggufBytes({ arch: "llama", vocab: 21, dataBytes: 50_000 });
    const two = ggufBytes({ arch: "llama", vocab: 22, dataBytes: 30_000 });
    writeFileSync(join(folder, "a", "one-Q4_K_M.gguf"), one);
    // The same blob reached through two Hugging Face snapshots is one file on disk.
    const repo = join(hub, "models--lab--Two-GGUF");
    const sha = createHash("sha256").update(two).digest("hex");
    mkdirSync(join(repo, "blobs"), { recursive: true });
    writeFileSync(join(repo, "blobs", sha), two);
    for (const c of ["a".repeat(40), "b".repeat(40)]) {
      mkdirSync(join(repo, "snapshots", c), { recursive: true });
      symlinkSync(`../../blobs/${sha}`, join(repo, "snapshots", c, "two-Q4_K_M.gguf"));
    }
    const ss: Settings = { ...settings, modelFolders: [folder, hub], downloadDir: join(work, "storage-downloads", "not", "made", "yet"), indexers: [] };
    const cs = new Core({ dataDir: join(work, "storage-data"), settings: () => ss, signer: async () => wallet, onModelsChanged: () => {}, onDownload: () => {}, log: () => {} });
    try {
      const st = await cs.storage();
      assert.equal(st.libraryBytes, one.length + two.length, "the shared blob is counted once");
      assert.equal(st.disks.length, 1, "everything here is on one disk");
      const d = st.disks[0]!;
      assert.equal(d.models, st.libraryBytes);
      assert.ok(d.total > d.free && d.free > 0 && d.other > 0, "a real disk: some of it is used by other things, some is free");
      assert.equal(d.models + d.other + d.free, d.total, "the three parts make the whole disk");
      assert.ok(!existsSync(ss.downloadDir), "looking at the disk doesn't create the download folder");
    } finally {
      await cs.stop();
    }
  });

  await check("wallet: a pasted private key or recovery phrase is read, and a bad one is refused without repeating it", () => {
    const key = "59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
    assert.equal(walletFromSecret(`0x${key}`).address, "0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
    assert.equal(walletFromSecret(`  ${key.toUpperCase()}\n`).address, "0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
    const phrase = "test test test test test test test test test test test junk";
    assert.equal(walletFromSecret(phrase).address, "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    assert.equal(walletFromSecret(`  Test test  test test test test test test test test test JUNK `).address, "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    for (const bad of ["", "0x1234", "hello", `0x${key}00`, "one two three"]) assert.throws(() => walletFromSecret(bad), /Paste a private key/);
    const wrong = "test test test test test test test test test test test test";
    assert.throws(() => walletFromSecret(wrong), (e: Error) => /isn't valid/.test(e.message) && !e.message.includes("test test"));
  });

  await check("add-source: an unknown model id is an error, not a quiet success", async () => {
    for (const id of ["no-such-model:latest", "gguf:/nowhere/x.gguf", "repo:/nowhere"]) {
      const r = await core.addSource(id).then(() => "resolved", (e: Error) => e.message);
      assert.match(r, /no longer in/, `addSource(${id}) should throw, got: ${r}`);
    }
    assert.ok((await core.listModels()).every((m) => !m.sourceState), "and it leaves no progress state behind");
  });
  await core.stop();

  await check("known lists: built-in indexers are added to a saved list unless removed, withdrawn ones come off", () => {
    const base = { ...DEFAULT_SETTINGS, indexers: ["https://mine.example"], dismissedIndexers: [] };
    const defaults = ["https://known-a.example", "https://known-b.example"];
    const added = withDefaultIndexers(base, defaults, []);
    assert.deepEqual(added.indexers, ["https://mine.example", "https://known-a.example", "https://known-b.example"]);
    // The user removes one built-in indexer: it is remembered and not added back.
    const next = { ...added, indexers: ["https://mine.example", "https://known-b.example"] };
    const dismissed = dismissedIndexerDefaults(added, next, defaults);
    assert.deepEqual(dismissed, ["https://known-a.example"]);
    assert.deepEqual(withDefaultIndexers({ ...next, dismissedIndexers: dismissed }, defaults, []).indexers, ["https://mine.example", "https://known-b.example"]);
    // Adding it back by hand clears the memory of removing it.
    const back = { ...next, indexers: [...next.indexers, "https://known-a.example/"], dismissedIndexers: dismissed };
    assert.deepEqual(dismissedIndexerDefaults(back, back, defaults), []);
    // Withdrawn from the known list: off the saved list, and never added.
    const w = withDefaultIndexers({ ...added, dismissedIndexers: [] }, defaults, ["https://KNOWN-B.example"]);
    assert.deepEqual(w.indexers, ["https://mine.example", "https://known-a.example"]);
  });

  await check("known lists: a withdrawn publisher comes off the trusted list, built in or added by hand", () => {
    const s = { ...DEFAULT_SETTINGS, trusted: [{ address: A, label: "Lab" }, { address: B, label: "Other" }], dismissedTrusted: [] };
    const out = withDefaultTrusted(s, [{ address: B, label: "Other" }], [A.toLowerCase()]);
    assert.deepEqual(out.trusted, [{ address: B, label: "Other", builtIn: true }]);
    assert.deepEqual(withDefaultTrusted({ ...s, trusted: [] }, [{ address: A, label: "Lab" }], [A]).trusted, []);
  });

  await check("known lists: the build reads known/*.json and joins the release's own defaults", () => {
    const req = createRequire(join(desktop, "scripts/known-defaults.cjs"));
    const { knownDefaults } = req("./known-defaults.cjs") as { knownDefaults: () => { trusted: string; indexers: string; withdrawn: { publishers: string[]; indexers: string[] } } };
    const saved = { t: process.env.HALO_MODELS_DEFAULT_TRUSTED, i: process.env.HALO_MODELS_DEFAULT_INDEXERS };
    process.env.HALO_MODELS_DEFAULT_TRUSTED = `${A}:Release`;
    process.env.HALO_MODELS_DEFAULT_INDEXERS = "https://release.example/";
    try {
      const k = knownDefaults();
      assert.equal(k.trusted.split(",")[0], `${A}:Release`);
      assert.equal(k.indexers.split(",")[0], "https://release.example");
      assert.ok(Array.isArray(k.withdrawn.publishers) && Array.isArray(k.withdrawn.indexers));
    } finally {
      if (saved.t === undefined) delete process.env.HALO_MODELS_DEFAULT_TRUSTED;
      else process.env.HALO_MODELS_DEFAULT_TRUSTED = saved.t;
      if (saved.i === undefined) delete process.env.HALO_MODELS_DEFAULT_INDEXERS;
      else process.env.HALO_MODELS_DEFAULT_INDEXERS = saved.i;
    }
  });

  await check("packaging: the entitlements file is tracked, other build output stays ignored", () => {
    const git = (args: string[]) => {
      try {
        return execFileSync("git", args, { cwd: desktop, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
      } catch {
        return null;
      }
    };
    if (git(["rev-parse", "--is-inside-work-tree"]) !== "true") return; // an exported copy without git
    assert.equal(git(["ls-files", "build/entitlements.mac.plist"]), "build/entitlements.mac.plist");
    assert.equal(git(["check-ignore", "build/entitlements.mac.plist"]), null, "must not be ignored");
    for (const p of ["build/icon.png", "build/anything-else.bin", "out/x.dmg", "dist/main/index.mjs", "out-fusetest/x"]) assert.equal(git(["check-ignore", p]), p, `${p} should be ignored`);
    const pkg = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8"));
    assert.ok(existsSync(join(desktop, pkg.build.mac.entitlements)));
  });

  await check("packaging: every files list starts with what to include, so no build takes the whole folder", () => {
    const b = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8")).build;
    for (const [where, files] of [["build", b.files], ["mac", b.mac?.files], ["win", b.win?.files]] as const) {
      if (!files) continue;
      assert.ok(Array.isArray(files) && files.length > 0, `${where}.files`);
      assert.ok(!String(files[0]).startsWith("!"), `${where}.files starts with an exclusion: electron-builder would then ship everything`);
      assert.ok(files.includes("dist/**/*"), `${where}.files names dist`);
    }
    const require = createRequire(join(desktop, "scripts/verify-signed.cjs"));
    const { checkAppContents } = require("./verify-signed.cjs") as { checkAppContents: (asar: string) => void };
    assert.equal(typeof checkAppContents, "function");
  });

  await autoCatalogChecks(check);

  await check("packaging: the fuse check fails an app whose fuses aren't set", async () => {
    const require = createRequire(join(desktop, "scripts/verify-signed.cjs"));
    const { checkFuses } = require("./verify-signed.cjs") as { checkFuses: (app: string) => Promise<void> };
    const stock = join(desktop, "node_modules/electron/dist/Electron.app");
    if (process.platform !== "darwin" || !existsSync(stock)) return;
    // The Electron binary as downloaded has none of them set: the check must say so (it once threw on a missing import instead).
    const r = await checkFuses(stock).then(() => "passed", (e: Error) => e.message);
    assert.match(r, /RunAsNode should be off/);
    assert.match(r, /OnlyLoadAppFromAsar should be on/);
    assert.match(r, /EnableEmbeddedAsarIntegrityValidation should be on/);
    const hook = readFileSync(join(desktop, "scripts/fuses.cjs"), "utf8");
    assert.match(hook, /resetAdHocDarwinSignature: unsigned/, "an unsigned build needs its ad-hoc signature redone after the fuses are set");
  });
}

main().then(
  () => {
    rmSync(work, { recursive: true, force: true });
    console.log(`UNIT OK (${passed} checks)`);
    process.exit(0);
  },
  (e) => {
    rmSync(work, { recursive: true, force: true });
    console.error("UNIT FAILED:", e);
    process.exit(1);
  },
);
