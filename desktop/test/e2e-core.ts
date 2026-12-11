/**
 * End-to-end test of the desktop Core (src/main/core.ts) against a real local mesh:
 * anvil chain + ModelRegistry + one real indexer (the repo's own CLI). Core A shares a
 * NEW model (publish tx + seed); a second process with its own Ollama root runs Core C
 * and downloads it through Discover's code path. Nothing is mocked.
 *
 *   npm run test:e2e      (needs ~/.foundry/bin/anvil)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Wallet } from "ethers";
import { Core } from "../src/main/core.js";
import { DEFAULT_SETTINGS } from "../src/main/settings.js";
import type { Settings } from "../src/shared/api.js";
// @ts-expect-error plain JS helper
import { makeOllamaFixture } from "./fixture.mjs";

const ANVIL_KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
];
const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "../..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const children: ChildProcess[] = [];

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 120_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(300);
  }
}

function cli(args: string[], env: Record<string, string> = {}, background = false): Promise<string> {
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], { cwd: repo, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout!.on("data", (d) => (out += d));
  child.stderr!.on("data", (d) => (out += d));
  if (background) {
    children.push(child);
    return Promise.resolve("");
  }
  return new Promise((resolve, reject) => child.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(`cli ${args[0]} failed: ${out}`)))));
}

function makeCore(dataDir: string, settings: Settings, key: string) {
  const wallet = new Wallet(key);
  return new Core({
    dataDir,
    settings: () => settings,
    signer: async () => wallet,
    onModelsChanged: () => {},
    onDownload: (s) => console.log(`  [download] ${s.phase} ${s.downloaded}/${s.total} peers=${s.peers}${s.message ? ` ${s.message}` : ""}`),
    log: (m) => console.log(`  [core] ${m}`),
  });
}

async function consumer() {
  const settings: Settings = JSON.parse(process.env.E2E_SETTINGS!);
  const core = makeCore(process.env.E2E_DATA!, settings, Wallet.createRandom().privateKey);
  const cat = await core.catalog("");
  const item = cat.items.find((i) => i.name === "tiny:latest");
  if (!item) throw new Error(`model not in catalog: ${JSON.stringify(cat)}`);
  if (item.installed) throw new Error("should not be installed yet");
  core.download(item.filesId);
  const done = await waitFor(async () => {
    const d = core.downloads()[0];
    if (d?.phase === "error") throw Object.assign(new Error(d.message), { fatal: true });
    return d?.phase === "done" ? d : null;
  }, "download").catch((e) => {
    throw e;
  });
  console.log(`  consumer: ${done.message} → ${done.runCommand}`);
  const local = await core.listModels();
  if (!local.some((m) => m.name === "tiny:latest" && m.filesId === item.filesId)) throw new Error("not installed with the same filesId");
  await core.stop();
}

async function main() {
  const work = mkdtempSync(join(tmpdir(), "hm-e2e-"));
  const base = 30000 + Math.floor(Math.random() * 20000);
  const rpc = `http://127.0.0.1:${base}`;
  const ix = `http://127.0.0.1:${base + 1}`;
  try {
    children.push(spawn(join(process.env.HOME!, ".foundry/bin/anvil"), ["--port", String(base), "--silent"], { stdio: "ignore" }));
    await waitFor(() => fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok), "anvil");
    const registry = (await cli(["deploy-registry", "--rpc", rpc], { HALO_SHARE_PRIVATE_KEY: ANVIL_KEYS[0]! })).trim().split("\n").pop()!;
    console.log(`registry ${registry}`);
    await cli(["indexer", "--rpc", rpc, "--registry", registry, "--db", ":memory:", "--port", String(base + 1), "--poll", "500", "--challenge-interval", "3000"], {}, true);
    await waitFor(() => fetch(`${ix}/health`).then((r) => r.ok), "indexer");

    const rootA = join(work, "ollama-a");
    process.env.OLLAMA_MODELS = rootA;
    makeOllamaFixture(rootA);
    const settingsA: Settings = { ...DEFAULT_SETTINGS, indexers: [ix], rpcUrl: rpc, registry, listenPort: base + 10, advertiseHost: "127.0.0.1" };
    const a = makeCore(join(work, "data-a"), settingsA, ANVIL_KEYS[1]!);
    const [m] = await a.listModels();
    if (!m || m.inCatalog) throw new Error("fixture should be new to the network");
    console.log("Core A: share (publish + seed)");
    await a.share(m.name, "Apache-2.0");
    const shared = await waitFor(async () => (await a.listModels()).find((x) => x.shareState === "sharing" || x.shareState === "error"), "sharing");
    if (shared.shareState !== "sharing") throw new Error(`share failed: ${shared.shareMessage}`);
    await waitFor(async () => (await a.catalog("")).items.find((i) => i.seeders > 0), "seed claim visible");
    console.log("Core A: sharing, catalog shows a seeder");

    console.log("Core C (separate process): download");
    const rootC = join(work, "ollama-c");
    const child = spawn(process.execPath, [process.argv[1]!, "consumer"], {
      env: { ...process.env, OLLAMA_MODELS: rootC, E2E_DATA: join(work, "data-c"), E2E_SETTINGS: JSON.stringify({ ...settingsA, listenPort: base + 12 }) },
      stdio: "inherit",
    });
    const code = await new Promise<number | null>((r) => child.on("exit", r));
    if (code !== 0) throw new Error(`consumer exited ${code}`);

    const pts = await waitFor(async () => {
      const act = await a.activity(new Wallet(ANVIL_KEYS[1]!).address);
      return act.points && act.points.passed > 0 ? act : null;
    }, "a passed challenge", 60_000);
    console.log(`Core A activity: points ${pts.points!.points}, challenges ${pts.challenges.length}`);
    await a.stop();
    console.log("E2E OK");
  } finally {
    for (const c of children) c.kill();
    rmSync(work, { recursive: true, force: true });
  }
}

(process.argv[2] === "consumer" ? consumer() : main()).then(
  () => process.exit(0),
  (e) => {
    console.error("E2E FAILED:", e);
    for (const c of children) c.kill();
    process.exit(1);
  },
);
