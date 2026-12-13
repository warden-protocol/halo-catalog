import { readFileSync } from "node:fs";
import { Contract, ContractFactory, Interface, JsonRpcProvider, toUtf8Bytes, toUtf8String, type Provider, type Signer, type TransactionReceipt } from "ethers";
import type { SignedManifest, SignedRevocation } from "./manifest.js";

/**
 * Client for the ownerless ModelRegistry contract (contracts/src/ModelRegistry.sol).
 * The registry only emits events; the catalog is rebuilt by reading them.
 */

const here = new URL(".", import.meta.url);
export const REGISTRY_ABI = JSON.parse(readFileSync(new URL("ModelRegistry.abi.json", here), "utf8"));
export const REGISTRY_BYTECODE = readFileSync(new URL("ModelRegistry.bytecode.txt", here), "utf8").trim();
export const registryInterface = new Interface(REGISTRY_ABI);

export async function deployRegistry(signer: Signer): Promise<string> {
  const factory = new ContractFactory(REGISTRY_ABI, REGISTRY_BYTECODE, signer);
  const c = await factory.deploy();
  await c.waitForDeployment();
  return c.getAddress();
}

/**
 * Refuse to send to an address with no contract code. A call to a plain wallet
 * "succeeds" on-chain but emits nothing, so a mistyped registry address would
 * otherwise burn gas and leave the model stuck as "publishing" forever.
 */
export async function assertRegistryContract(registry: string, signer: Signer): Promise<void> {
  const provider = signer.provider;
  if (!provider) return;
  const code = await provider.getCode(registry);
  if (!code || code === "0x") {
    throw new Error(`The registry address ${registry} is not a contract on this network. Check the registry address in Settings.`);
  }
}

/** Throw unless the receipt carries at least one event emitted by the registry. */
function assertRegistryEvent(registry: string, receipt: { hash: string; logs: ReadonlyArray<{ address: string }> }): void {
  if (!receipt.logs.some((l) => l.address.toLowerCase() === registry.toLowerCase())) {
    throw new Error(`Transaction ${receipt.hash} did not reach the registry contract ${registry}.`);
  }
}

/** Public Base RPCs asked for a receipt as well as the configured one (chain 8453 only). */
export const BASE_RECEIPT_RPCS = ["https://mainnet.base.org", "https://base-rpc.publicnode.com"];

/**
 * Wait for a transaction's receipt without trusting one RPC's answer. Some public nodes refuse
 * a receipt lookup for a transaction they haven't indexed yet ("archive request", HTTP 403)
 * instead of answering "not found", which made a publish that went through look failed. Every
 * error and "not yet" just means: ask again, here and on Base's own RPC.
 */
export async function waitForReceipt(hash: string, signer: Signer, opts: { timeoutMs?: number; pollMs?: number; fallbacks?: string[] } = {}): Promise<TransactionReceipt> {
  const providers: Provider[] = [];
  if (signer.provider) providers.push(signer.provider);
  const chainId = signer.provider ? Number((await signer.provider.getNetwork().catch(() => ({ chainId: 0n }))).chainId) : 0;
  const created: JsonRpcProvider[] = [];
  if (chainId === 8453) {
    for (const url of opts.fallbacks ?? BASE_RECEIPT_RPCS) {
      const p = new JsonRpcProvider(url, 8453, { staticNetwork: true });
      created.push(p);
      providers.push(p);
    }
  }
  const deadline = Date.now() + (opts.timeoutMs ?? 180_000);
  try {
    while (Date.now() < deadline) {
      for (const p of providers) {
        const r = await p.getTransactionReceipt(hash).catch(() => null);
        if (r) {
          if (r.status === 0) throw new Error(`Transaction ${hash} was included but reverted.`);
          return r;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 2000));
    }
  } finally {
    for (const p of created) p.destroy();
  }
  throw new Error(`Transaction ${hash} was sent but isn't confirmed yet. It may still go through; check it on basescan.org before trying again.`);
}

/** Publish a signed manifest, or a signed revocation (kind "revoke"), to the registry. */
export async function publishManifest(registry: string, signer: Signer, m: SignedManifest | SignedRevocation): Promise<string> {
  await assertRegistryContract(registry, signer);
  const c = new Contract(registry, REGISTRY_ABI, signer);
  const tx = await c.getFunction("publish")(m.body.filesId, m.manifestHash, toUtf8Bytes(JSON.stringify(m)));
  const receipt = await waitForReceipt(tx.hash, signer);
  assertRegistryEvent(registry, receipt!);
  return receipt!.hash as string;
}

export async function attestManifest(registry: string, signer: Signer, filesId: string, manifestHash: string): Promise<string> {
  await assertRegistryContract(registry, signer);
  const c = new Contract(registry, REGISTRY_ABI, signer);
  const tx = await c.getFunction("attest")(filesId, manifestHash);
  const receipt = await waitForReceipt(tx.hash, signer);
  assertRegistryEvent(registry, receipt!);
  return receipt!.hash as string;
}

export type RegistryEvent =
  | {
      kind: "published";
      filesId: string;
      manifestHash: string;
      sender: string;
      manifestJson: string;
      blockNumber: number;
      txHash: string;
      logIndex: number;
    }
  | {
      kind: "attested";
      filesId: string;
      manifestHash: string;
      attester: string;
      blockNumber: number;
      txHash: string;
      logIndex: number;
    };

/** Read registry events in [fromBlock, toBlock], in chunks to respect RPC getLogs limits. */
export async function readRegistryEvents(
  provider: Provider,
  registry: string,
  fromBlock: number,
  toBlock: number,
  chunk = 2000,
): Promise<RegistryEvent[]> {
  const out: RegistryEvent[] = [];
  const topics = [[registryInterface.getEvent("Published")!.topicHash, registryInterface.getEvent("Attested")!.topicHash]];
  for (let start = fromBlock; start <= toBlock; start += chunk) {
    const end = Math.min(toBlock, start + chunk - 1);
    const logs = await provider.getLogs({ address: registry, fromBlock: start, toBlock: end, topics });
    for (const log of logs) {
      const parsed = registryInterface.parseLog(log);
      if (!parsed) continue;
      const base = { blockNumber: log.blockNumber, txHash: log.transactionHash, logIndex: log.index };
      if (parsed.name === "Published") {
        out.push({
          kind: "published",
          filesId: parsed.args.filesId,
          manifestHash: parsed.args.manifestHash,
          sender: parsed.args.sender,
          manifestJson: toUtf8String(parsed.args.manifest),
          ...base,
        });
      } else if (parsed.name === "Attested") {
        out.push({ kind: "attested", filesId: parsed.args.filesId, manifestHash: parsed.args.manifestHash, attester: parsed.args.attester, ...base });
      }
    }
  }
  return out.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
}

/**
 * Current head block. ethers' getBlockNumber() is served from a polling cache and can
 * lag badly on fast local chains, so read eth_blockNumber directly.
 */
export async function latestBlock(provider: Provider & { send?: (m: string, p: unknown[]) => Promise<string> }): Promise<number> {
  if (provider.send) return Number(await provider.send("eth_blockNumber", []));
  return provider.getBlockNumber();
}

// ── How far to trust the chain head ─────────────────────────────────────────

/**
 * Which block an indexer reads up to. "safe" and "finalized" are the chain's own tags (on Base:
 * derived from L1 data, minutes behind the head); "latest" is the head itself, for local chains.
 * Counting blocks is not a margin on its own: Base makes a block every 200 ms, so "10 blocks
 * behind" is two seconds.
 */
export type Finality = "safe" | "finalized" | "latest";

type RawProvider = Provider & { send?: (m: string, p: unknown[]) => Promise<unknown> };

/** A block's number and timestamp by tag ("safe", "finalized", "latest") or number; null when the RPC doesn't have it. */
export async function blockHeader(provider: RawProvider, tag: Finality | number): Promise<{ number: number; timestamp: number } | null> {
  if (typeof tag === "number" || !provider.send) {
    const b = await provider.getBlock(tag).catch(() => null);
    return b ? { number: Number(b.number ?? tag), timestamp: Number(b.timestamp) } : null;
  }
  const raw = (await provider.send("eth_getBlockByNumber", [tag, false]).catch(() => null)) as { number?: string; timestamp?: string } | null;
  if (!raw || typeof raw.number !== "string" || typeof raw.timestamp !== "string") return null;
  const number = Number(raw.number);
  return Number.isSafeInteger(number) ? { number, timestamp: Number(raw.timestamp) } : null;
}

/** Seconds per block, measured over the last `span` blocks before `head` (from their timestamps). Null when it can't be read. */
export async function measureBlockSeconds(provider: RawProvider, head: number, span = 2000): Promise<number | null> {
  const from = Math.max(0, head - span);
  if (from >= head) return null;
  const [a, b] = await Promise.all([blockHeader(provider, from), blockHeader(provider, head)]);
  if (!a || !b || b.timestamp < a.timestamp) return null;
  return (b.timestamp - a.timestamp) / (head - from);
}

/** Blocks to stay behind the head when the RPC has no "safe"/"finalized" tag: about `seconds` worth, from measured block times. */
export const FALLBACK_MARGIN_SECONDS = 60;
/** The margin when even block times can't be measured, and its upper bound. */
export const FALLBACK_MARGIN_BLOCKS = 300;
export const MAX_MARGIN_BLOCKS = 5000;

export function marginBlocks(blockSeconds: number | null, seconds = FALLBACK_MARGIN_SECONDS): number {
  if (blockSeconds === null || !(blockSeconds > 0)) return FALLBACK_MARGIN_BLOCKS;
  return Math.min(MAX_MARGIN_BLOCKS, Math.max(1, Math.ceil(seconds / blockSeconds)));
}

/**
 * The newest block to index. With "safe" or "finalized" it is that tag's block; when the RPC
 * doesn't serve the tag, the head minus a margin of about a minute of blocks (measured, not
 * assumed). `via` says which it was.
 */
export async function syncTarget(provider: RawProvider, finality: Finality, blockSeconds: () => Promise<number | null>): Promise<{ block: number; via: Finality | "time-margin" }> {
  if (finality === "latest") return { block: await latestBlock(provider as never), via: "latest" };
  const tagged = await blockHeader(provider, finality);
  if (tagged) return { block: tagged.number, via: finality };
  const head = await latestBlock(provider as never);
  return { block: Math.max(0, head - marginBlocks(await blockSeconds())), via: "time-margin" };
}

/**
 * About what a registry call will cost, in wei: the gas it needs times the current fee per gas.
 * On Base a small data fee for posting the transaction to Ethereum comes on top, so this is a
 * floor to show next to "about", never a quote. Null when it can't be estimated.
 */
export async function estimateRegistryFee(registry: string, signer: Signer, method: "publish" | "attest", args: unknown[]): Promise<bigint | null> {
  try {
    const provider = signer.provider;
    if (!provider) return null;
    const c = new Contract(registry, REGISTRY_ABI, signer);
    const [gas, fee] = await Promise.all([c.getFunction(method).estimateGas(...args), provider.getFeeData()]);
    const price = fee.maxFeePerGas ?? fee.gasPrice;
    return price === null ? null : gas * price;
  } catch {
    return null;
  }
}

/** The arguments of publish() for a signed manifest or revocation. */
export function publishArgs(m: SignedManifest | SignedRevocation): unknown[] {
  return [m.body.filesId, m.manifestHash, toUtf8Bytes(JSON.stringify(m))];
}
