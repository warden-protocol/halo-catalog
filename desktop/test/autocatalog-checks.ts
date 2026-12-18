/**
 * Auto Catalog's decisions, against a fake core: what it skips, what it downloads, publishing
 * without asking, waiting for ETH, pruning, and the space it may use. Run from unit.ts.
 */
import assert from "node:assert/strict";
import { Wallet, parseEther, type Provider } from "ethers";
import { AutoPublishSigner } from "../src/main/autoPublish.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AutoCatalog, pickOption, type AutoHost } from "../src/main/autocatalog.js";
import { DEFAULT_SETTINGS, defaultAutoCatalog, SettingsStore, validateAutoCatalog } from "../src/main/settings.js";
import type { AutoCatalogSettings, DownloadStatus, GetOptionView, HfSearchItem, ShareState } from "../src/shared/api.js";

const GB = 1024 ** 3;
const DAY = 86_400_000;

function item(id: string, extra: Partial<HfSearchItem> = {}): HfSearchItem {
  return { id, author: id.split("/")[0]!, official: true, standing: "original", downloads: 1000, likes: 10, lastModified: null, gated: false, formats: ["safetensors"], params: null, sizeBytes: 4 * GB, sizeBasis: "weights", fit: "fits", ...extra } as HfSearchItem;
}

function snapshot(size: number): GetOptionView {
  return { id: "snap", kind: "snapshot", label: "Full model", size, files: [], targets: ["halo", "hf-cache", "folder"] };
}

function gguf(id: string, size: number, recommended = false): GetOptionView {
  return { id, kind: "gguf", label: id, size, files: [], targets: ["halo", "ollama", "folder"], quant: id, recommended };
}

/** A fake core: Hugging Face, the catalog, downloads, the wallet and the engine, all in memory. */
class FakeCore implements AutoHost {
  cfg: AutoCatalogSettings = { ...defaultAutoCatalog({}), enabled: true };
  popularList: HfSearchItem[] = [];
  catalogued = new Set<string>();
  licenses = new Map<string, string>();
  options = new Map<string, GetOptionView[]>();
  downloads = new Map<string, DownloadStatus>();
  started: string[] = [];
  funded = true;
  published: string[] = [];
  removed: string[] = [];
  notes: string[] = [];
  up = new Map<string, number>();
  settings = () => this.cfg;
  popular = async () => this.popularList;
  onCatalog = async (repos: string[]) => Object.fromEntries(repos.filter((r) => this.catalogued.has(r)).map((r) => [r, { listings: 1, names: [r], sizes: [] }]));
  license = async (repo: string) => this.licenses.get(repo) ?? null;
  lookup = async (repo: string) => ({ key: `hf:${repo}`, source: "huggingface" as const, repo, pinned: "abc", options: this.options.get(repo) ?? [snapshot(4 * GB)], refused: [], incomplete: [], memory: 32 * GB });
  listed = async () => false;
  download = (key: string, optionId: string) => {
    const id = `get:${key}:${optionId}`;
    this.started.push(key.slice(3));
    const total = (this.options.get(key.slice(3)) ?? [snapshot(4 * GB)]).find((o) => o.id === optionId)!.size!;
    // Finishes at once: the files are "on disk".
    this.downloads.set(id, { filesId: id, name: key, source: "huggingface", phase: "done", downloaded: total, total, peers: 0, shareId: `repo:/models/${key.slice(3)}` });
    return id;
  };
  downloadStatus = (id: string) => this.downloads.get(id);
  resumeDownload = async (id: string): Promise<string> => {
    throw new Error(`can't resume ${id}`);
  };
  cancelled: string[] = [];
  cancelDownload = async (id: string) => {
    this.cancelled.push(id);
    this.downloads.delete(id);
  };
  share = async (id: string): Promise<{ state: ShareState; message: string | null }> => {
    if (!this.funded) return { state: "needs-gas", message: "needs ETH" };
    this.published.push(id);
    return { state: "sharing", message: null };
  };
  canPay = async () => this.funded;
  uploaded = (id: string) => this.up.get(id) ?? 0;
  remove = async (id: string) => {
    this.removed.push(id);
  };
  exists = async (id: string) => !this.removed.includes(id);
  notify = (title: string) => {
    this.notes.push(title);
  };
  changed = () => {};
  log = () => {};
}

export async function autoCatalogChecks(check: (name: string, fn: () => void | Promise<void>) => Promise<void>): Promise<void> {
  const fast = (now: () => number = Date.now) => ({ idleMs: 3_600_000, nextMs: 3_600_000, gasMs: 3_600_000, pollMs: 5, firstMs: 3_600_000, now });
  const settle = () => new Promise((r) => setTimeout(r, 60));

  await check("auto catalog: settings default to off, originals in any format, and a server can set them by environment", () => {
    const d = defaultAutoCatalog({});
    assert.deepEqual(d, { enabled: false, maxFeeEth: "0.0001", maxModelGB: 20, spaceGB: 100, prune: true, pruneDays: 14, format: "any", origin: "original" });
    const env = defaultAutoCatalog({ HALO_CATALOG_AUTO: "1", HALO_CATALOG_AUTO_SPACE_GB: "500", HALO_CATALOG_AUTO_MAX_MODEL_GB: "40", HALO_CATALOG_AUTO_PRUNE_DAYS: "0", HALO_CATALOG_AUTO_FORMAT: "gguf" });
    assert.equal(env.enabled, false, "the environment alone cannot approve spending");
    assert.equal(env.spaceGB, 500);
    assert.equal(env.maxModelGB, 40);
    assert.equal(env.prune, false, "0 days = never prune");
    assert.equal(env.format, "gguf");
    assert.throws(() => validateAutoCatalog({ maxModelGB: 200, spaceGB: 100 }), /bigger than its space/);
    assert.throws(() => validateAutoCatalog({ pruneDays: 0 }), /days/);
  });

  await check("auto catalog: approval survives a restart only for the same wallet and scope", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hm-auto-"));
    const address = async () => "first";
    const store = new SettingsStore(dir, address);
    const enabled = { ...DEFAULT_SETTINGS, autoCatalog: { ...defaultAutoCatalog({}), enabled: true } };
    writeFileSync(join(dir, "settings.json"), JSON.stringify(enabled));
    assert.equal((await store.load()).autoCatalog.enabled, false, "no approval in older builds");
    await assert.rejects(store.save(enabled), /Confirm Auto Catalog/);
    await assert.rejects(store.save(enabled, async () => false), /Cancelled/);
    assert.equal(store.get().autoCatalog.enabled, false);
    await store.save(enabled, async () => true);
    assert.equal((await new SettingsStore(dir, address).load()).autoCatalog.enabled, true);
    assert.equal((await new SettingsStore(dir, async () => "other").load()).autoCatalog.enabled, false);
    for (const change of [{ rpcUrl: "https://rpc.example" }, { gasSponsor: "https://sponsor.example" }, { autoCatalog: { ...enabled.autoCatalog, maxFeeEth: "1" } }]) {
      await assert.rejects(store.save({ ...enabled, ...change }), /Confirm Auto Catalog/);
    }
    await store.save({ ...store.get(), startAtLogin: true });
    await store.save({ ...enabled, autoCatalog: { ...enabled.autoCatalog, enabled: false } });
    assert.equal((await new SettingsStore(dir, address).load()).autoCatalog.enabled, false);
    await assert.rejects(store.save(enabled), /Confirm Auto Catalog/);
  });

  await check("auto catalog: execution fee limit applies to the actual gas fields and a pause stops signing", async () => {
    for (const maxFeeEth of ["0", "1e2", "-1", "", "1.1111111111111111111", 42]) assert.throws(() => validateAutoCatalog({ maxFeeEth }), /execution fee/);
    const wallet = Wallet.createRandom();
    const approved = { ...DEFAULT_SETTINGS, registry: Wallet.createRandom().address, autoCatalog: { ...defaultAutoCatalog({}), enabled: true } };
    let current = structuredClone(approved);
    const signer = new AutoPublishSigner(wallet, approved, () => current);
    const tx = { to: approved.registry, chainId: 1, type: 2, gasLimit: 100000n, maxFeePerGas: parseEther(approved.autoCatalog.maxFeeEth) / 100000n, maxPriorityFeePerGas: 1n };
    assert.ok(await signer.signTransaction(tx));
    let sent = 0;
    const direct = signer.connect({
      getNetwork: async () => ({ chainId: 1n }),
      broadcastTransaction: async () => { sent++; },
    } as unknown as Provider);
    await direct.sendTransaction({ ...tx, nonce: 0 });
    await assert.rejects(direct.sendTransaction({ ...tx, nonce: 1, gasLimit: tx.gasLimit + 1n }), /execution fee/);
    assert.equal(sent, 1, "wallet-paid transactions have the same cap as sponsored ones");
    await assert.rejects(signer.signTransaction({ ...tx, gasLimit: tx.gasLimit + 1n }), /execution fee/);
    await assert.rejects(signer.signTransaction({ ...tx, maxFeePerGas: undefined }), /execution fee/);
    await assert.rejects(signer.signTransaction({ ...tx, value: 1n }), /approved registry/);
    current = { ...approved, rpcUrl: "https://rpc.example" };
    await assert.rejects(signer.signTransaction(tx), /settings changed/);
    current = { ...approved, autoCatalog: { ...approved.autoCatalog, enabled: false } };
    await assert.rejects(signer.signTransaction(tx), /paused/);
    await assert.rejects(signer.signTypedData({}, {}, {}), /paused/);
  });

  await check("auto catalog: a download finishing after pause waits to publish", async () => {
    const core = new FakeCore();
    core.popularList = [item("lab/a")];
    core.licenses.set("lab/a", "mit");
    const start = core.download;
    core.download = (key, option) => {
      const id = start(key, option);
      core.cfg.enabled = false;
      return id;
    };
    const auto = new AutoCatalog(mkdtempSync(join(tmpdir(), "hm-auto-")), core, fast());
    await auto.runNow();
    await settle();
    assert.equal((await auto.status()).entries[0]?.state, "ready");
    assert.equal(core.published.length, 0);
    core.cfg.enabled = true;
    await auto.runNow();
    assert.equal(core.published.length, 1);
    auto.stop();
  });

  await check("auto catalog: picks the full model, else the advised GGUF size, within the limit", () => {
    const opts = [gguf("Q8_0", 9 * GB), gguf("Q4_K_M", 5 * GB, true), snapshot(16 * GB)];
    assert.equal(pickOption(opts, "any", 20 * GB)?.id, "snap");
    assert.equal(pickOption(opts, "any", 10 * GB)?.id, "Q4_K_M", "the full model is too big: the advised size");
    assert.equal(pickOption(opts, "gguf", 20 * GB)?.id, "Q4_K_M");
    assert.equal(pickOption(opts, "safetensors", 10 * GB), null);
    assert.equal(pickOption([gguf("Q2", 1 * GB, false), { ...gguf("Q4", 2 * GB, true), unavailable: "parts missing" }], "gguf", 10 * GB)?.id, "Q2", "never an unavailable variant");
  });

  await check("auto catalog: only catalogues what isn't catalogued, skipping gated, unlicensed and too-big models", async () => {
    const core = new FakeCore();
    core.popularList = [item("lab/listed"), item("lab/gated", { gated: true }), item("lab/huge", { sizeBytes: 90 * GB }), item("lab/nolicence"), item("lab/fresh")];
    core.catalogued.add("lab/listed");
    for (const r of ["lab/listed", "lab/gated", "lab/huge", "lab/fresh"]) core.licenses.set(r, "apache-2.0");
    const auto = new AutoCatalog(mkdtempSync(join(tmpdir(), "hm-auto-")), core, fast());
    await auto.runNow();
    await settle();
    assert.deepEqual(core.started, ["lab/fresh"], "one model, the first that isn't in the catalog and qualifies");
    assert.deepEqual(core.published, ["repo:/models/lab/fresh"], "published without asking");
    const st = await auto.status();
    assert.equal(st.entries.length, 1);
    assert.equal(st.entries[0]!.state, "shared");
    assert.equal(st.entries[0]!.license, "apache-2.0", "the licence Hugging Face states");
    assert.ok(auto.ids().has("repo:/models/lab/fresh"));
    // The next round takes nothing it already skipped or added.
    core.popularList = core.popularList.filter((r) => r.id !== "lab/fresh");
    await auto.runNow();
    await settle();
    assert.deepEqual(core.started, ["lab/fresh"]);
    auto.stop();
  });

  await check("auto catalog: without ETH it keeps the download, waits to publish, notifies once, and publishes once funded", async () => {
    const core = new FakeCore();
    core.funded = false;
    core.popularList = [item("lab/a"), item("lab/b")];
    core.licenses.set("lab/a", "mit");
    core.licenses.set("lab/b", "mit");
    const auto = new AutoCatalog(mkdtempSync(join(tmpdir(), "hm-auto-")), core, fast());
    await auto.runNow();
    await settle();
    let st = await auto.status();
    assert.equal(st.waitingForGas, 1);
    assert.equal(st.activity, "needs-gas");
    assert.deepEqual(core.notes, ["Auto Catalog needs ETH"]);
    assert.deepEqual(core.removed, [], "the download is kept");
    // Still no ETH: it doesn't download more it can't publish, and doesn't notify again.
    await auto.runNow();
    await settle();
    assert.deepEqual(core.started, ["lab/a"]);
    assert.equal(core.notes.length, 1);
    core.funded = true;
    await auto.runNow();
    await settle();
    st = await auto.status();
    assert.ok(core.published.includes("repo:/models/lab/a"), "published once there is ETH");
    assert.equal(st.entries.find((e) => e.repo === "lab/a")!.state, "shared");
    assert.ok(core.started.includes("lab/b"), "and carries on");
    auto.stop();
  });

  await check("auto catalog: prunes only its own models nobody downloaded, and keeps to its space", async () => {
    let now = Date.now();
    const core = new FakeCore();
    core.cfg = { ...core.cfg, spaceGB: 10, maxModelGB: 5, pruneDays: 14 };
    core.popularList = [item("lab/a"), item("lab/b"), item("lab/c")];
    for (const r of ["lab/a", "lab/b", "lab/c"]) core.licenses.set(r, "mit");
    const auto = new AutoCatalog(mkdtempSync(join(tmpdir(), "hm-auto-")), core, fast(() => now));
    await auto.runNow();
    await settle();
    await auto.runNow();
    await settle();
    await auto.runNow();
    await settle();
    assert.deepEqual(core.started, ["lab/a", "lab/b"], "8 GB used of 10: a third 4 GB model doesn't fit");
    assert.equal((await auto.status()).activity, "full");
    // Ten days on, someone downloads lab/a; five more and lab/b, untouched for 15 days, goes.
    now += 10 * DAY;
    core.up.set("repo:/models/lab/a", 1_000_000);
    await auto.runNow();
    await settle();
    now += 5 * DAY;
    await auto.runNow();
    await settle();
    assert.deepEqual(core.removed, ["repo:/models/lab/b"]);
    assert.ok(core.started.includes("lab/c"), "the space it freed is used again");
    assert.ok(!core.started.slice(2).includes("lab/b"), "a pruned model isn't taken again soon");
    auto.stop();
  });

  await check("auto catalog: a download that stops is resumed, waits while paused by hand, and is cleaned up when it can't finish", async () => {
    const core = new FakeCore();
    core.popularList = [item("lab/a"), item("lab/b")];
    core.licenses.set("lab/a", "mit");
    core.licenses.set("lab/b", "mit");
    const total = 4 * GB;
    const fail = (id: string, extra: Partial<DownloadStatus> = {}) =>
      core.downloads.set(id, { filesId: id, name: id, source: "huggingface", phase: "error", message: "The connection dropped.", downloaded: GB, total, peers: 0, resumable: true, ...extra });
    // lab/a: starts, then drops; resuming carries on under a new id (a newer revision) and finishes.
    core.download = (key: string, optionId: string) => {
      const id = `get:${key}:${optionId}`;
      core.started.push(key.slice(3));
      fail(id);
      return id;
    };
    const resumed: string[] = [];
    core.resumeDownload = async (id: string) => {
      resumed.push(id);
      const next = `${id}:rev2`;
      core.downloads.set(next, { filesId: next, name: id, source: "huggingface", phase: "done", downloaded: total, total, peers: 0, shareId: "repo:/models/lab/a" });
      return next;
    };
    const auto = new AutoCatalog(mkdtempSync(join(tmpdir(), "hm-auto-")), core, { ...fast(), resumeMs: 5 });
    await auto.runNow();
    await settle();
    assert.deepEqual(core.started, ["lab/a"], "no second model while the first can still finish");
    assert.deepEqual(resumed, ["get:hf:lab/a:snap"]);
    assert.deepEqual(core.published, ["repo:/models/lab/a"]);
    assert.deepEqual(core.cancelled, []);

    // lab/b: paused by hand. It waits (no resume, no next model) until Resume, then gives up after its tries and deletes the part.
    core.popularList = [item("lab/b"), item("lab/c")];
    core.licenses.set("lab/c", "mit");
    core.download = (key: string, optionId: string) => {
      const id = `get:${key}:${optionId}`;
      core.started.push(key.slice(3));
      fail(id, { paused: true, message: "Paused" });
      return id;
    };
    resumed.length = 0;
    core.resumeDownload = async (id: string) => {
      resumed.push(id);
      fail(id); // fails again at once, getting no further
      return id;
    };
    await auto.runNow();
    await settle();
    assert.deepEqual(core.started, ["lab/a", "lab/b"]);
    assert.deepEqual(resumed, [], "a paused download is left alone");
    const id = "get:hf:lab/b:snap";
    fail(id); // the person pressed Resume and it dropped
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(resumed.length, 5, "resumed a few times");
    assert.deepEqual(core.cancelled, [id], "the half download is deleted, not left behind");
    assert.equal((await auto.status()).entries.length, 1, "only lab/a stays");
    auto.stop();
  });

  await check("auto catalog: what it added, and a download in progress, are still its own after a restart, even offline at first", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hm-auto-"));
    const core = new FakeCore();
    core.popularList = [item("lab/a"), item("lab/b")];
    core.licenses.set("lab/a", "mit");
    core.licenses.set("lab/b", "mit");
    const first = new AutoCatalog(dir, core, fast());
    await first.runNow();
    await settle();
    // lab/b is still downloading when the app quits.
    core.download = (key: string, optionId: string) => {
      const id = `get:${key}:${optionId}`;
      core.started.push(key.slice(3));
      core.downloads.set(id, { filesId: id, name: key, source: "huggingface", phase: "downloading", downloaded: GB, total: 4 * GB, peers: 0 });
      return id;
    };
    await first.runNow();
    await settle();
    first.stop();
    assert.equal((await first.status()).entries.length, 2);
    // A new app: the engine's downloads are gone; the saved list isn't.
    core.downloads.clear();
    const resumed: string[] = [];
    core.resumeDownload = async (id: string) => {
      resumed.push(id);
      // No network yet right after start: the first try can't look the model up.
      if (resumed.length === 1) throw new Error("Couldn't reach Hugging Face.");
      core.downloads.set(id, { filesId: id, name: id, source: "huggingface", phase: "done", downloaded: 4 * GB, total: 4 * GB, peers: 0, shareId: "repo:/models/lab/b" });
      return id;
    };
    const second = new AutoCatalog(dir, core, { ...fast(), resumeMs: 5 });
    const before = await second.status();
    assert.equal(before.entries.length, 2, "both models are counted right after the restart");
    assert.equal(before.usedBytes, 8 * GB);
    await second.runNow();
    await settle();
    assert.deepEqual(resumed, ["get:hf:lab/b:snap", "get:hf:lab/b:snap"], "the download carries on, after a failed first try");
    assert.deepEqual(core.cancelled, []);
    assert.deepEqual((await second.status()).entries.map((e) => e.state).sort(), ["shared", "shared"]);
    second.stop();
  });

  await check("auto catalog: switched off, it does nothing", async () => {
    const core = new FakeCore();
    core.cfg = { ...core.cfg, enabled: false };
    core.popularList = [item("lab/a")];
    core.licenses.set("lab/a", "mit");
    const auto = new AutoCatalog(mkdtempSync(join(tmpdir(), "hm-auto-")), core, fast());
    const st = await auto.runNow();
    assert.equal(st.activity, "off");
    assert.deepEqual(core.started, []);
    auto.stop();
  });
}
