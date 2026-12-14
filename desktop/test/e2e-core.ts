/**
 * End-to-end test of the desktop Core (src/main/core.ts) against a real local mesh:
 * anvil chain + ModelRegistry + one real indexer (the repo's own CLI). Core A shares a
 * NEW model (publish tx + seed); a second process with its own Ollama root runs Core C
 * and downloads it through Discover's code path. Nothing is mocked.
 *
 *   npm run test:e2e      (needs ~/.foundry/bin/anvil)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider, parseEther, Wallet } from "ethers";
import { latestBlock, readRegistryEvents } from "../../src/registry.js";
import { createServer } from "node:http";
import { Core, WAITING_FOR_FINALITY, type CoreOptions, type SpendRequest } from "../src/main/core.js";
import { confirmText, feeText, testConfirmAnswer } from "../src/main/confirm.js";
import { DEFAULT_SETTINGS } from "../src/main/settings.js";
import type { Settings } from "../src/shared/api.js";
// @ts-expect-error plain JS helper
import { makeOllamaFixture } from "./fixture.mjs";
import { ggufBytes } from "../../test/gguf-fixture.js";

const ANVIL_KEYS = [
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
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

/** What the app's native confirmation would have been asked, and the answer the test gives. */
const spends: SpendRequest[] = [];
let spendAnswer = true;

function makeCore(dataDir: string, settings: Settings, key: string, extra: Partial<CoreOptions> = {}) {
  const wallet = new Wallet(key);
  return new Core({
    ...extra,
    confirmSpend: async (req) => {
      spends.push(req);
      return spendAnswer;
    },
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
  const myKey = Wallet.createRandom().privateKey;
  const me = new Wallet(myKey).address;
  const core = makeCore(process.env.E2E_DATA!, settings, myKey);
  // First without trusting anyone: unverified, so the download stops and asks for confirmation.
  const publisher = settings.trusted[0]!;
  settings.trusted = [];
  let cat = await core.catalog("");
  let item = cat.items.find((i) => i.name === "tiny:latest");
  if (!item) throw new Error(`model not in catalog: ${JSON.stringify(cat)}`);
  if (item.installed) throw new Error("should not be installed yet");
  if (item.verified || item.trust.kind !== "unverified") throw new Error(`should be unverified without a trust list: ${JSON.stringify(item)}`);
  core.download(item.filesId);
  const gated = await waitFor(async () => {
    const d = core.downloads().find((x) => x.filesId === item!.filesId);
    return d?.phase === "error" ? d : null;
  }, "unverified gate");
  if (!gated.needsConfirm) throw new Error(`expected the unverified gate, got ${gated.message}`);
  console.log(`  consumer: unverified model needs confirmation (${gated.message})`);

  // Vouch from this app's wallet. With no ETH for gas it says how to fund the wallet.
  let page = await core.modelDetail(item.filesId);
  if (!page.vouch.available || page.vouch.vouchedBy.length !== 0 || page.vouch.mine !== "none") throw new Error(`should be able to vouch: ${JSON.stringify(page.vouch)}`);
  const broke = await core.vouch(item.filesId, page.vouch.manifestHash).then(() => "sent", (e: Error) => e.message);
  if (!/ETH on Base.*Settings/.test(broke)) throw new Error(`expected a funding message, got ${broke}`);
  const provider = new JsonRpcProvider(settings.rpcUrl);
  const funder = new Wallet(ANVIL_KEYS[0]!, provider);
  await (await funder.sendTransaction({ to: me, value: parseEther("0.01") })).wait();
  provider.destroy();
  // Trusting your own address: your vouch makes it Verified for you at once, before the indexer lists it.
  settings.trusted = [{ address: me, label: "Me" }];
  const vouched = await core.vouch(item.filesId, page.vouch.manifestHash);
  if (!/^0x[0-9a-f]{64}$/.test(vouched.txHash)) throw new Error("no vouch transaction");
  page = await core.modelDetail(item.filesId);
  if (!page.verified || page.reason !== "trusted" || !page.vouch.vouchedBy.some((v) => v.you && v.trusted) || page.vouch.available) throw new Error(`own vouch should count now: ${JSON.stringify(page.vouch)}`);
  console.log(`  consumer: vouched (${page.vouch.mine}); verified for a user who trusts this wallet`);
  const again = await core.vouch(item.filesId, page.vouch.manifestHash).then(() => "sent", (e: Error) => e.message);
  if (!/already vouched/.test(again)) throw new Error(`a second vouch should be refused: ${again}`);
  // Once the indexer lists it, it's confirmed and comes from the indexer.
  await waitFor(async () => (await core.modelDetail(item!.filesId)).vouch.mine === "confirmed", "vouch indexed", 30_000);
  cat = await core.catalog("");
  if (cat.items.find((i) => i.filesId === item!.filesId)?.trust.kind !== "trusted") throw new Error("catalog should show it verified through the vouch");
  console.log("  consumer: vouch confirmed by the indexer");
  // Trusting the publisher makes it verified (and it names the model).
  settings.trusted = [publisher];
  cat = await core.catalog("");
  item = cat.items.find((i) => i.name === "tiny:latest")!;
  if (!item.verified || item.trust.kind !== "trusted") throw new Error(`should be verified by a trusted publisher: ${JSON.stringify(item.trust)}`);
  const detail = await core.modelDetail(item.filesId);
  if (!detail.verified || detail.reason !== "trusted" || detail.manifests.length !== 1) throw new Error(`bad detail ${JSON.stringify(detail)}`);
  if (detail.files.length < 1 || !detail.files.every((f) => /^[0-9a-f]{64}$/.test(f.sha256)) || detail.size !== item.size || !detail.manifests[0]!.canonical) throw new Error(`bad model page data ${JSON.stringify(detail.files)}`);
  if (!item.publisher || item.manifestCount !== 1 || item.publishedBlock === null) throw new Error(`catalog row misses publisher/block: ${JSON.stringify(item)}`);
  if ((await core.modelReadme(item.filesId)).upstream !== null) throw new Error("no upstream, so no model card fetch");
  const waitDone = (id: string, what: string) =>
    waitFor(async () => {
      const d = core.downloads().find((x) => x.filesId === id);
      if (d?.phase === "error") throw new Error(d.message);
      return d?.phase === "done" ? d : null;
    }, what);
  // By default into the Halo Catalog folder, without Ollama: the GGUF plus a Modelfile keeping Ollama's settings.
  core.download(item.filesId);
  const toHalo = await waitDone(item.filesId, "download to the Halo Catalog folder");
  const haloDir = join(settings.downloadDir, "Ollama library", "tiny-latest");
  if (toHalo.savedTo !== haloDir.replace(homedir(), "~") && toHalo.savedTo !== haloDir) throw new Error(`saved to ${toHalo.savedTo}, expected ${haloDir}`);
  for (const f of ["tiny-latest.gguf", "Modelfile"]) if (!existsSync(join(haloDir, f))) throw new Error(`missing ${f} in ${haloDir}`);
  if (!/^FROM \.\/tiny-latest\.gguf$/m.test(readFileSync(join(haloDir, "Modelfile"), "utf8"))) throw new Error("bad Modelfile");
  if (!(await core.listModels()).some((m) => m.source === "folder" && m.name === "tiny-latest")) throw new Error("the saved GGUF isn't listed from the download folder");
  console.log(`  consumer: ${toHalo.message} (GGUF + Modelfile, no Ollama needed)`);
  // Into Ollama as well, when asked.
  core.download(item.filesId, { kind: "ollama" });
  const done = await waitDone(item.filesId, "download into Ollama");
  console.log(`  consumer: ${done.message} → ${done.runCommand}`);
  const local = await core.listModels();
  if (!local.some((m) => m.name === "tiny:latest" && m.filesId === item.filesId)) throw new Error("not installed with the same filesId");

  // The plain GGUF shared from Core A's model folder: install into Ollama (Ollama not running) …
  const gguf = (await core.catalog("")).items.find((i) => i.name === "e2e-tiny-q4_k_m:latest");
  if (!gguf || gguf.format !== "gguf") throw new Error(`GGUF model not in catalog: ${JSON.stringify(gguf)}`);
  // Its chat template is read from the person sharing it (verified pieces), before anything is installed.
  const gd = await core.modelDetail(gguf.filesId);
  if (!gd.template || gd.template.from !== "people sharing it") throw new Error(`template not read from peers: ${JSON.stringify({ t: gd.template, e: gd.templateError })}`);
  console.log(`  consumer: read the GGUF's chat template from peers (${gd.template.text === null ? "none" : `${gd.template.text.length} chars`})`);
  core.download(gguf.filesId, { kind: "ollama" });
  const g = await waitDone(gguf.filesId, "gguf download into Ollama");
  console.log(`  consumer: ${g.message} → ${g.runCommand}`);
  const root = process.env.OLLAMA_MODELS!;
  const manifest = JSON.parse(readFileSync(join(root, "manifests/registry.ollama.ai/library/e2e-tiny-q4_k_m/latest"), "utf8"));
  const config = JSON.parse(readFileSync(join(root, "blobs", manifest.config.digest.replace(":", "-")), "utf8"));
  if (config.model_format !== "gguf" || config.model_family !== "qwen2" || config.file_type !== "Q4_K_M") throw new Error(`bad config ${JSON.stringify(config)}`);
  const after = await core.listModels();
  const installed = after.find((m) => m.name === "e2e-tiny-q4_k_m:latest");
  if (!installed?.inCatalog || installed.filesId !== gguf.filesId) throw new Error(`installed GGUF not matched to the catalog: ${JSON.stringify(installed)}`);
  // … and the consumer can share it back from Ollama without publishing again.
  await core.share(installed.id);
  const back = await waitFor(async () => (await core.listModels()).find((m) => m.id === installed.id && (m.shareState === "sharing" || m.shareState === "error")), "reshare");
  if (back.shareState !== "sharing") throw new Error(`reshare failed: ${back.shareMessage}`);
  console.log("  consumer: sharing the GGUF back from Ollama");
  await core.stop();
}

async function main() {
  const work = mkdtempSync(join(tmpdir(), "hm-e2e-"));
  process.env.E2E_WORK = work;
  const base = 30000 + Math.floor(Math.random() * 20000);
  const rpc = `http://127.0.0.1:${base}`;
  const ix = `http://127.0.0.1:${base + 1}`;
  try {
    children.push(spawn(join(process.env.HOME!, ".foundry/bin/anvil"), ["--port", String(base), "--silent"], { stdio: "ignore" }));
    await waitFor(() => fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok), "anvil");
    const registry = (await cli(["deploy-registry", "--rpc", rpc], { HALO_SHARE_PRIVATE_KEY: ANVIL_KEYS[0]! })).trim().split("\n").pop()!;
    console.log(`registry ${registry}`);
    await cli(
      ["indexer", "--rpc", rpc, "--registry", registry, "--db", ":memory:", "--port", String(base + 1), "--poll", "500", "--challenge-interval", "3000", "--confirmations", "0", "--finality", "latest", "--allow-private-endpoints"],
      {},
      true,
    );
    await waitFor(() => fetch(`${ix}/health`).then((r) => r.ok), "indexer");

    const rootA = join(work, "ollama-a");
    process.env.OLLAMA_MODELS = rootA;
    makeOllamaFixture(rootA);
    const settingsA: Settings = {
      ...DEFAULT_SETTINGS,
      indexers: [ix],
      rpcUrl: rpc,
      registry,
      listenPort: base + 10,
      advertiseHost: "127.0.0.1",
      dht: false, // no network needed
      trusted: [{ address: new Wallet(ANVIL_KEYS[1]!).address, label: "Core A" }],
      downloadDir: join(work, "halo-a"),
    };
    const a = makeCore(join(work, "data-a"), settingsA, ANVIL_KEYS[1]!);
    const publishedCount = async () => {
      const p = new JsonRpcProvider(rpc);
      try {
        return (await readRegistryEvents(p, registry, 0, await latestBlock(p))).filter((e) => e.kind === "published").length;
      } finally {
        p.destroy();
      }
    };
    const folderA = join(work, "lmstudio-a", "org", "Tiny-GGUF");
    mkdirSync(folderA, { recursive: true });
    writeFileSync(join(folderA, "e2e-tiny-Q4_K_M.gguf"), ggufBytes({ arch: "qwen2", fileType: 15, dataBytes: 96 * 1024 }));
    settingsA.modelFolders = [join(work, "lmstudio-a")];
    const [m, fm] = await a.listModels();
    if (!m || m.inCatalog) throw new Error("fixture should be new to the network");
    if (!fm || fm.source !== "folder" || fm.filesId !== null) throw new Error(`folder model should be listed, not yet hashed: ${JSON.stringify(fm)}`);
    // The licence is the publisher's own statement: without one nothing is published, and nothing is guessed.
    console.log("Core A: share without a licence is refused");
    await a.share(m.name);
    const refused = (await a.listModels()).find((x) => x.id === m.name);
    if (refused?.shareState !== "error" || !/Choose the licence/.test(refused.shareMessage ?? "")) throw new Error(`a share without a licence should stop and ask: ${JSON.stringify(refused)}`);
    if ((await publishedCount()) !== 0) throw new Error("nothing may be published without a licence");
    if ((await a.sourceLicense(m.name)).license !== null) throw new Error("a model whose source states no licence must not get a pre-filled one");
    // Every transaction is asked for first, with what will be signed. Saying no sends nothing.
    console.log("Core A: a publish the person declines sends nothing");
    spendAnswer = false;
    await a.share(m.name, "Apache-2.0");
    const declined = (await a.listModels()).find((x) => x.id === m.name);
    if (declined?.shareState !== "error" || !/Not published\. You cancelled it/.test(declined.shareMessage ?? "")) throw new Error(`a declined publish should say so: ${JSON.stringify(declined)}`);
    if ((await publishedCount()) !== 0 || spends.length !== 1) throw new Error("a declined publish must send nothing, after asking exactly once");
    const asked = spends[0]!;
    const shown = confirmText(asked);
    if (asked.kind !== "publish" || asked.from !== new Wallet(ANVIL_KEYS[1]!).address || asked.registry !== registry || typeof asked.feeWei !== "bigint" || asked.feeWei <= 0n) throw new Error(`bad confirmation request: ${JSON.stringify(asked, (_k, v) => (typeof v === "bigint" ? String(v) : v))}`);
    for (const need of ["Name: tiny:latest", "Licence (your statement): Apache-2.0", "Files ID: 0x", "Listing hash: 0x", "public and permanent", `Signed and paid by this app's wallet: ${asked.from}`, `Sent to the registry ${registry}`, "Cost: about "]) {
      if (!shown.detail.includes(need)) throw new Error(`the confirmation should show "${need}":\n${shown.detail}`);
    }
    // The chain is named as it is: this is a local chain, not Base.
    if (shown.button !== "Sign and publish" || shown.message !== 'Publish "tiny:latest" on chain 31337?' || !shown.detail.includes(`Sent to the registry ${registry} on chain 31337`)) throw new Error(`bad confirmation wording: ${JSON.stringify(shown)}`);
    // The scripted answer for tests is ignored by a packaged app.
    if (testConfirmAnswer(true, "accept") !== null || testConfirmAnswer(false, "accept") !== true || testConfirmAnswer(false, "cancel") !== false || testConfirmAnswer(false, undefined) !== null || testConfirmAnswer(false, "yes") !== null) throw new Error("test confirmation override is wrong");
    if (!/^about 0\.0000021 ETH at current fees/.test(feeText(2_100_000_000_000n)) || !/couldn't be estimated/.test(feeText(null))) throw new Error(`bad fee text: ${feeText(2_100_000_000_000n)}`);
    spendAnswer = true;
    spends.length = 0;
    console.log("Core A: share (publish + seed), twice at once");
    // Idempotent: pressing Share twice publishes once.
    await Promise.all([a.share(m.name, "Apache-2.0"), a.share(m.name, "Apache-2.0")]);
    if ((await publishedCount()) !== 1) throw new Error(`Share pressed twice should publish once, saw ${await publishedCount()} publish events`);
    if (spends.length !== 1) throw new Error(`one publish, one confirmation; saw ${spends.length}`);
    const shared = await waitFor(async () => (await a.listModels()).find((x) => x.shareState === "sharing" || x.shareState === "error"), "sharing");
    if (shared.shareState !== "sharing") throw new Error(`share failed: ${shared.shareMessage}`);
    // Counted once the indexer proved the endpoint is A's and A passed a piece challenge.
    await waitFor(async () => (await a.catalog("")).items.find((i) => i.seeders > 0), "seeder proven and challenged");
    console.log("Core A: sharing, endpoint proven, challenge passed, catalog counts a seeder");
    // On-chain proof: the publish transaction the app sent is the one the indexer reports for the listing.
    const sentTx = (await a.listModels()).find((x) => x.id === m.name)?.sentTx ?? shared.sentTx;
    const proven = await waitFor(async () => (await a.listModels()).find((x) => x.id === m.name && x.proof), "own publish transaction listed");
    const chain = new JsonRpcProvider(rpc);
    const receipt = await chain.getTransactionReceipt(proven.proof!.txHash).finally(() => chain.destroy());
    if (!receipt || receipt.status !== 1) throw new Error(`proof ${proven.proof!.txHash} is not a mined transaction`);
    if (sentTx && sentTx.txHash !== proven.proof!.txHash) throw new Error(`sent ${sentTx.txHash}, indexer reports ${proven.proof!.txHash}`);
    if (proven.sentTx) throw new Error("the sent transaction should give way to the listed proof");
    const listed = (await a.catalog("")).items.find((i) => i.filesId === proven.filesId);
    if (listed?.proof?.txHash !== receipt.hash.toLowerCase() || typeof listed.proof.blockTime !== "number" || listed.proof.url !== null) {
      throw new Error(`catalog proof should be the receipt's hash with its block time (no Basescan link on a local chain): ${JSON.stringify(listed?.proof)}`);
    }
    console.log(`Core A: proof listed, tx ${receipt.hash.slice(0, 10)}… = the receipt`);
    // Sharing it again later (after turning it off) reuses the listing: no second transaction.
    await a.unshare(m.name);
    await a.share(m.name, "Apache-2.0");
    await waitFor(async () => (await a.listModels()).find((x) => x.id === m.name && x.shareState === "sharing"), "sharing again");
    if ((await publishedCount()) !== 1) throw new Error(`sharing again should not publish again, saw ${await publishedCount()} publish events`);
    if (spends.length !== 1) throw new Error("reusing a listing sends nothing, so nothing is asked");
    console.log("Core A: shared again without publishing again");
    console.log("Core A: share a plain GGUF from a model folder (publish kind files + seed in place)");
    await a.share(fm.id, "Apache-2.0");
    const sharedGguf = await waitFor(async () => (await a.listModels()).find((x) => x.id === fm.id && (x.shareState === "sharing" || x.shareState === "error")), "gguf sharing");
    if (sharedGguf.shareState !== "sharing") throw new Error(`gguf share failed: ${sharedGguf.shareMessage}`);
    await waitFor(async () => (await a.catalog("")).items.find((i) => i.format === "gguf" && i.seeders > 0), "gguf seed claim visible");

    // The indexers read up to Base's safe block, so a listing published a moment ago isn't on them
    // yet. Here a proxy in front of the indexer answers "unknown model" until told otherwise. Sharing
    // must start at once from the listing built here, say it's waiting, and never switch itself off.
    console.log("Core B: share a new model while the indexer doesn't list it yet");
    let lagging = true;
    const proxy = createServer((req, res) => {
      if (lagging && req.method === "GET" && req.url?.startsWith("/models/")) return void res.writeHead(404, { "content-type": "application/json" }).end('{"error":"unknown model"}');
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const headers: Record<string, string> = {};
        for (const h of ["content-type", "accept"]) if (typeof req.headers[h] === "string") headers[h] = req.headers[h] as string;
        const body = chunks.length ? new Uint8Array(Buffer.concat(chunks)) : undefined;
        fetch(`${ix}${req.url}`, { method: req.method, headers, ...(body ? { body } : {}) }).then(
          async (r) => res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" }).end(Buffer.from(await r.arrayBuffer())),
          () => res.writeHead(502).end(),
        );
      });
    });
    await new Promise<void>((r) => proxy.listen(base + 2, "127.0.0.1", () => r()));
    try {
      const folderB = join(work, "lmstudio-b", "org", "Lag-GGUF");
      mkdirSync(folderB, { recursive: true });
      writeFileSync(join(folderB, "e2e-lag-Q4_K_M.gguf"), ggufBytes({ arch: "qwen2", fileType: 15, dataBytes: 80 * 1024 }));
      const settingsB: Settings = { ...settingsA, indexers: [`http://127.0.0.1:${base + 2}`], listenPort: base + 14, modelFolders: [join(work, "lmstudio-b")], downloadDir: join(work, "halo-b"), trusted: [] };
      const dataB = join(work, "data-b");
      const lagModel = async (core: Core) => (await core.listModels()).find((x) => x.source === "folder" && x.name.includes("e2e-lag"));
      const b = makeCore(dataB, settingsB, ANVIL_KEYS[2]!, { listingPollMs: 300 });
      const lag = await lagModel(b);
      if (!lag) throw new Error("Core B should list its folder model");
      const before = await publishedCount();
      const states: string[] = [];
      const watch = setInterval(() => void lagModel(b).then((x) => x && states.push(x.shareState), () => {}), 100);
      await b.share(lag.id, "MIT");
      clearInterval(watch);
      const waiting = (await lagModel(b))!;
      if (waiting.shareState !== "sharing" || waiting.shareMessage !== WAITING_FOR_FINALITY) throw new Error(`a model just published should be shared at once and say it's waiting: ${JSON.stringify({ s: waiting.shareState, m: waiting.shareMessage })}`);
      if (states.includes("error") || states.includes("off")) throw new Error(`Share must never switch off while the indexer catches up; saw ${[...new Set(states)].join(", ")}`);
      if ((await publishedCount()) !== before + 1) throw new Error("it should have been published exactly once");
      if (!waiting.sentTx) throw new Error("the publish transaction should be shown while waiting");
      // Still waiting several polls later: still sharing.
      await sleep(1500);
      const still = (await lagModel(b))!;
      if (still.shareState !== "sharing" || still.shareMessage !== WAITING_FOR_FINALITY) throw new Error(`still waiting, still sharing: ${JSON.stringify({ s: still.shareState, m: still.shareMessage })}`);
      // Quit and reopen before the indexer has it: sharing resumes from the remembered listing, without publishing again.
      await b.stop();
      const b2 = makeCore(dataB, settingsB, ANVIL_KEYS[2]!, { listingPollMs: 300 });
      b2.restore([lag.id]);
      const resumed = await waitFor(async () => {
        const x = await lagModel(b2);
        if (x?.shareState === "error") throw new Error(`after a restart Share went to an error: ${x.shareMessage}`);
        return x?.shareState === "sharing" ? x : null;
      }, "sharing resumes after a restart");
      if (resumed.shareMessage !== WAITING_FOR_FINALITY) throw new Error(`after a restart it should still say it's waiting: ${resumed.shareMessage}`);
      // Toggling it off and on while waiting neither publishes again nor asks for a licence again.
      await b2.unshare(lag.id);
      await b2.share(lag.id);
      const toggled = (await lagModel(b2))!;
      if (toggled.shareState !== "sharing" || (await publishedCount()) !== before + 1) throw new Error(`off and on while waiting: ${JSON.stringify({ s: toggled.shareState, m: toggled.shareMessage })}, ${await publishedCount()} publishes`);
      // The indexer catches up: the note goes away, the model is listed and its seeder is counted.
      lagging = false;
      const listed = await waitFor(async () => {
        const x = await lagModel(b2);
        return x?.shareState === "sharing" && x.shareMessage === null ? x : null;
      }, "the waiting note clears once the indexer lists it", 30_000);
      if (Object.keys(JSON.parse(readFileSync(join(dataB, "own-listings.json"), "utf8"))).length !== 0) throw new Error("a listed model no longer needs remembering");
      await waitFor(async () => (await b2.catalog("")).items.find((i) => i.filesId === listed.filesId && i.seeders > 0), "Core B's seeder counted after the indexer caught up", 60_000);
      console.log("Core B: shared at once, said it was waiting, survived a restart, and was listed when the indexer caught up");
      await b2.stop();
    } finally {
      proxy.close();
      proxy.closeAllConnections();
    }

    console.log("Core C (separate process): download");
    const rootC = join(work, "ollama-c");
    const child = spawn(process.execPath, [process.argv[1]!, "consumer"], {
      env: { ...process.env, OLLAMA_MODELS: rootC, E2E_DATA: join(work, "data-c"), E2E_SETTINGS: JSON.stringify({ ...settingsA, listenPort: base + 12, downloadDir: join(work, "halo-c") }) },
      stdio: "inherit",
    });
    const code = await new Promise<number | null>((r) => child.on("exit", r));
    if (code !== 0) throw new Error(`consumer exited ${code}`);

    // "Add its source": the plain GGUF was published without one (its folder, org/Tiny-GGUF,
    // only suggests a repo). Once Hugging Face confirms every file (stubbed here), My models offers
    // to add it, and the republished listing keeps the name and licence and verifies the files.
    const ggufBytesA = readFileSync(join(folderA, "e2e-tiny-Q4_K_M.gguf"));
    const sha = createHash("sha256").update(ggufBytesA).digest("hex");
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://huggingface.co/api/models/org/Tiny-GGUF/revision/"))
        return new Response(JSON.stringify({ id: "org/Tiny-GGUF", sha: "a".repeat(40), siblings: [{ rfilename: "e2e-tiny-Q4_K_M.gguf", lfs: { sha256: sha, size: ggufBytesA.length } }] }), { status: 200 });
      return realFetch(input, init);
    }) as typeof fetch;
    settingsA.trusted = []; // as someone who trusts nobody sees it
    const offered = await waitFor(async () => (await a.listModels()).find((x) => x.id === fm.id && x.addSource), "add-source offered", 60_000);
    if (!/Hugging Face org\/Tiny-GGUF @ aaaaaaa/.test(offered.addSource!.label) || offered.officialSource !== offered.addSource!.label) throw new Error(`bad source ${JSON.stringify(offered)}`);
    console.log(`Core A: My models offers "Add its source" (${offered.addSource!.label})`);
    const ggufItem = (await a.catalog("")).items.find((i) => i.filesId === offered.filesId)!;
    if (ggufItem.verified) throw new Error("should be unverified before the source is added");
    await a.addSource(fm.id);
    const added = (await a.listModels()).find((x) => x.id === fm.id)!;
    if (added.sourceState !== "done") throw new Error(`add source failed: ${added.sourceMessage}`);
    const after = await waitFor(async () => {
      const d = await a.modelDetail(offered.filesId!);
      return d.manifests.length === 2 ? d : null;
    }, "republished manifest indexed", 30_000);
    if (!after.verified || after.reason !== "upstream" || after.name !== ggufItem.name || after.license !== ggufItem.license) throw new Error(`should be verified with the same name/licence: ${JSON.stringify({ v: after.verified, r: after.reason, n: after.name, l: after.license })}`);
    if (!after.manifests[1]!.upstream?.includes("org/Tiny-GGUF")) throw new Error("the new manifest should name the source");
    if ((await a.listModels()).find((x) => x.id === fm.id)?.addSource) throw new Error("no longer offered once added");
    console.log(`Core A: republished with its source; verified (${after.upstream?.detail}), name and licence unchanged`);
    globalThis.fetch = realFetch;
    settingsA.trusted = [{ address: new Wallet(ANVIL_KEYS[1]!).address, label: "Core A" }];

    const pts = await waitFor(async () => {
      const act = await a.activity(new Wallet(ANVIL_KEYS[1]!).address);
      return act.spotChecks && act.spotChecks.passed > 0 ? act : null;
    }, "a passed challenge", 60_000);
    console.log(`Core A activity: spot checks passed ${pts.spotChecks!.passed}, missed ${pts.spotChecks!.missed}, listed ${pts.challenges.length}`);
    // Core B downloaded from Core A earlier: A's Activity shows what it sent, in total and on the model's row.
    if (!(pts.uploadedTotal > 0)) throw new Error(`Core A sent data but Activity shows ${pts.uploadedTotal} uploaded`);
    if (!pts.seeding.some((s) => s.uploaded > 0)) throw new Error("no shared model shows what it uploaded");
    if (!(a.transferStats().uploadedTotal > 0)) throw new Error("the speed panel's shared total stayed at 0");
    console.log(`Core A activity: uploaded ${pts.uploadedTotal} bytes`);

    // Pause sharing: every shared model waits, nothing is in the engine; resume brings them back to sharing.
    const sharingBefore = pts.seeding.filter((x) => x.state === "sharing").map((x) => x.name).sort();
    if (!sharingBefore.length) throw new Error("Core A should be sharing something before the pause");
    settingsA.sharingPaused = true;
    await a.applySharingPause();
    const pausedAct = await a.activity(new Wallet(ANVIL_KEYS[1]!).address);
    if (!pausedAct.sharingPaused || pausedAct.seeding.some((x) => x.state === "sharing") || pausedAct.seeding.some((x) => x.blobs > 0)) throw new Error(`paused, but still sharing: ${JSON.stringify(pausedAct.seeding)}`);
    if (a.sharingSummary().models !== 0 || !a.sharingSummary().paused) throw new Error("the summary should say paused");
    if ((await a.listModels()).filter((m) => m.shareState === "paused").length !== sharingBefore.length) throw new Error("the models should read paused, still switched on");
    settingsA.sharingPaused = false;
    await a.applySharingPause();
    const resumed = await waitFor(async () => {
      const act = await a.activity(new Wallet(ANVIL_KEYS[1]!).address);
      return act.seeding.filter((x) => x.state === "sharing").length === sharingBefore.length ? act : null;
    }, "sharing again after resume", 60_000);
    if (resumed.sharingPaused || resumed.seeding.filter((x) => x.state === "sharing").some((x) => x.blobs === 0)) throw new Error("resumed, but nothing is back in the engine");
    console.log(`Core A: paused and resumed sharing ${sharingBefore.length} model(s)`);
    await a.stop();
    console.log("E2E OK");
  } finally {
    for (const c of children) c.kill();
    rmSync(work, { recursive: true, force: true });
  }
}

// Stopped from outside (Ctrl-C, a CI timeout): the finally in main() still runs, so the mesh and the temp folder go away.
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  if (process.argv[2] === "consumer") break; // the child owns nothing
  process.once(sig, () => {
    for (const c of children) c.kill();
    const work = process.env.E2E_WORK;
    if (work) rmSync(work, { recursive: true, force: true });
    process.exit(130);
  });
}

(process.argv[2] === "consumer" ? consumer() : main()).then(
  () => process.exit(0),
  (e) => {
    console.error("E2E FAILED:", e);
    for (const c of children) c.kill();
    process.exit(1);
  },
);
