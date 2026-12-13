/**
 * End-to-end demo on a throwaway local mesh — real processes, nothing mocked:
 *
 *   anvil chain → deploy ownerless ModelRegistry
 *   2 independent indexers (each rebuilds the catalog from chain events)
 *   operator A publishes a model; operator B (same bytes) attests on-chain
 *   A and B seed in place from their Ollama blob dirs and post signed seed claims
 *   consumer C pulls it: verify signature + every SHA-256 → installed in Ollama layout
 *   A goes offline; consumer D still pulls it from B alone
 *   both indexers run piece challenges independently: B passes, offline A fails
 *
 * Usage: npm run mesh   (needs anvil from Foundry: ~/.foundry/bin/anvil)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogEntry, PublicChallenge } from "../src/api.js";
import { verifyFilesOnDisk, type SignedManifest } from "../src/manifest.js";
import { blobPath, listLocalModels, manifestPath, parseModelName } from "../src/ollama.js";
import { Wallet } from "ethers";
import { ANVIL_BIN, ANVIL_KEYS, HAS_ANVIL } from "../test/anvil.js";
import { ggufBytes } from "../test/gguf-fixture.js";

const MODEL = "demo-tiny:1b";
const WEIGHTS_MB = Number(process.env.MESH_WEIGHTS_MB ?? 24);
const children: ChildProcess[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (s: string) => console.log(`\n\x1b[1;32m▶ ${s}\x1b[0m`);

function cli(args: string[], env: Record<string, string> = {}, opts: { background?: boolean; tag?: string } = {}) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
    cwd: new URL("..", import.meta.url).pathname,
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  const tag = opts.tag ?? args[0]!;
  const onData = (d: Buffer) => {
    out += d.toString();
    for (const line of d.toString().split("\n").filter(Boolean)) console.log(`  \x1b[2m[${tag}]\x1b[0m ${line}`);
  };
  child.stdout!.on("data", onData);
  child.stderr!.on("data", onData);
  if (opts.background) {
    children.push(child);
    return { child, done: Promise.resolve(""), output: () => out };
  }
  const done = new Promise<string>((resolve, reject) =>
    child.on("exit", (code) => (code === 0 ? resolve(out) : reject(new Error(`${tag} exited ${code}`)))),
  );
  return { child, done, output: () => out };
}

async function waitFor<T>(what: string, fn: () => Promise<T | undefined>, timeoutMs = 60_000): Promise<T> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v !== undefined) return v;
    } catch {
      // not ready yet
    }
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} → ${r.status}`);
  return (await r.json()) as T;
}

/** A fake but well-formed Ollama install: GGUF weights + template + config. */
async function makeOllamaRoot(weights: Buffer): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "mesh-ollama-"));
  await mkdir(join(root, "blobs"), { recursive: true });
  const blob = async (buf: Buffer) => {
    const digest = `sha256:${createHash("sha256").update(buf).digest("hex")}`;
    await writeFile(blobPath(root, digest), buf);
    return { digest, size: buf.length };
  };
  const w = await blob(weights);
  const t = await blob(Buffer.from("{{ .Prompt }}"));
  const c = await blob(Buffer.from(JSON.stringify({ model_format: "gguf", model_family: "llama" })));
  const ref = parseModelName(MODEL);
  await mkdir(join(manifestPath(root, ref), ".."), { recursive: true });
  await writeFile(
    manifestPath(root, ref),
    JSON.stringify({
      schemaVersion: 2,
      mediaType: "application/vnd.docker.distribution.manifest.v2+json",
      config: { mediaType: "application/vnd.docker.container.image.v1+json", ...c },
      layers: [
        { mediaType: "application/vnd.ollama.image.model", ...w },
        { mediaType: "application/vnd.ollama.image.template", ...t },
      ],
    }),
  );
  return root;
}

async function main() {
  if (!HAS_ANVIL) throw new Error(`anvil not found at ${ANVIL_BIN}; install Foundry`);
  const base = 20000 + Math.floor(Math.random() * 20000);
  const rpc = `http://127.0.0.1:${base}`;
  const ix = [`http://127.0.0.1:${base + 1}`, `http://127.0.0.1:${base + 2}`];
  const key = (i: number) => ({ HALO_SHARE_PRIVATE_KEY: ANVIL_KEYS[i]! });

  step(`Local chain on ${rpc}`);
  children.push(spawn(ANVIL_BIN, ["--port", String(base), "--silent"], { stdio: "ignore" }));
  await waitFor("anvil", async () => ((await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' })).ok ? true : undefined));

  step("Deploy the ownerless ModelRegistry");
  const registry = (await cli(["deploy-registry", "--rpc", rpc], key(0)).done).trim().split("\n").pop()!;

  step("Start two independent indexers");
  ix.forEach((url, i) =>
    cli(
      ["indexer", "--rpc", rpc, "--registry", registry, "--db", ":memory:", "--port", url.split(":").pop()!, "--poll", "500", "--challenge-interval", "3000", "--confirmations", "0", "--finality", "latest", "--allow-private-endpoints"],
      {},
      { background: true, tag: `indexer-${i + 1}` },
    ),
  );
  await Promise.all(ix.map((u) => waitFor(u, () => getJson(`${u}/health`))));

  step(`Operators A and B hold the same ${WEIGHTS_MB} MB model; consumers C and D have nothing`);
  // A well-formed GGUF header (the download checks it before fetching anything) over random tensor data.
  const weights = ggufBytes({ dataBytes: WEIGHTS_MB * 1024 * 1024 });
  const rootA = await makeOllamaRoot(weights);
  const rootB = await mkdtemp(join(tmpdir(), "mesh-ollama-"));
  await cp(rootA, rootB, { recursive: true });
  const rootC = await mkdtemp(join(tmpdir(), "mesh-ollama-"));
  const rootD = await mkdtemp(join(tmpdir(), "mesh-ollama-"));

  step("A publishes the signed manifest on-chain and uploads torrents to both indexers");
  const pub = await cli(["publish", MODEL, "--license", "Apache-2.0", "--rpc", rpc, "--registry", registry, "--indexer", ix.join(","), "--fast"], { ...key(1), OLLAMA_MODELS: rootA }).done;
  const filesId = /filesId\s+(0x[0-9a-f]{64})/.exec(pub)![1]!;
  const manifestHash = /manifestHash\s+(0x[0-9a-f]{64})/.exec(pub)![1]!;

  step("B attests on-chain that it holds identical files");
  await cli(["attest", filesId, manifestHash, "--rpc", rpc, "--registry", registry], key(2), { tag: "attest-B" }).done;

  step("A and B seed in place and post signed seed claims");
  const seedA = cli(["seed", "--indexer", ix.join(","), "--port", String(base + 10), "--advertise", "127.0.0.1", "--no-dht"], { ...key(1), OLLAMA_MODELS: rootA }, { background: true, tag: "seed-A" });
  cli(["seed", "--indexer", ix.join(","), "--port", String(base + 11), "--advertise", "127.0.0.1", "--no-dht"], { ...key(2), OLLAMA_MODELS: rootB }, { background: true, tag: "seed-B" });
  // Each indexer dials both endpoints and checks they answer with A's and B's wallets, then
  // challenges them; only then are they counted.
  const entry = await waitFor("2 proven, challenged seeders in catalog", async () => {
    const cat = await getJson<CatalogEntry[]>(`${ix[1]}/catalog`);
    const e = cat.find((x) => x.filesId === filesId);
    return e && e.seeders >= 2 && e.attesters.length >= 2 ? e : undefined;
  });
  console.log(`  catalog (indexer-2): ${entry.name}  licence ${entry.license}  attesters ${entry.attesters.length}  seeders ${entry.seeders}`);

  step("C trusts A's address, pulls the model by name: verify signature + every SHA-256, then install");
  const publisherA = new Wallet(ANVIL_KEYS[1]!).address;
  await cli(["pull", MODEL, "--indexer", ix[1]!, "--port", String(base + 12), "--timeout", "120", "--no-dht", "--trusted", `${publisherA}:Operator A`], { OLLAMA_MODELS: rootC }, { tag: "pull-C" }).done;
  const manifests = (await getJson<{ manifests: SignedManifest[] }>(`${ix[0]}/models/${filesId}`)).manifests;
  const badC = await verifyFilesOnDisk(manifests[0]!, rootC);
  if (badC.length) throw new Error(`C has bad files: ${badC}`);
  console.log(`  C now has: ${(await listLocalModels(rootC)).map((m) => m.name).join(", ")} — all files verified`);

  step("A goes offline; D still pulls it, from B alone");
  seedA.child.kill("SIGINT");
  await sleep(1000);
  // D trusts nobody: not interactive, so it must say so explicitly.
  await cli(["pull", filesId, "--indexer", ix[0]!, "--port", String(base + 13), "--timeout", "120", "--no-dht", "--allow-unverified"], { OLLAMA_MODELS: rootD }, { tag: "pull-D" }).done;
  const badD = await verifyFilesOnDisk(manifests[0]!, rootD);
  if (badD.length) throw new Error(`D has bad files: ${badD}`);
  console.log(`  D now has: ${(await listLocalModels(rootD)).map((m) => m.name).join(", ")} — all files verified`);

  step("Both indexers ran piece challenges independently");
  await sleep(7000);
  for (const [i, u] of ix.entries()) {
    const results = await getJson<PublicChallenge[]>(`${u}/challenges?limit=500`);
    const by = new Map<string, { passed: number; failed: number }>();
    for (const r of results) {
      const t = by.get(r.address) ?? { passed: 0, failed: 0 };
      if (r.ok) t.passed++;
      else t.failed++;
      by.set(r.address, t);
    }
    console.log(`  indexer-${i + 1}: ${[...by].map(([address, t]) => `${address.slice(0, 8)}… ${t.passed} passed, ${t.failed} failed`).join(" | ") || "no challenges yet"}`);
  }

  console.log("\n\x1b[1;32m✔ mesh demo passed\x1b[0m");
  for (const r of [rootA, rootB, rootC, rootD]) await rm(r, { recursive: true, force: true });
}

main()
  .then(() => 0, (err: unknown) => {
    console.error(`\n\x1b[1;31m✖ ${err instanceof Error ? err.message : String(err)}\x1b[0m`);
    return 1;
  })
  .then((code) => {
    for (const c of children) c.kill("SIGINT");
    setTimeout(() => process.exit(code), 500);
  });
