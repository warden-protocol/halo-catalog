import { getAddress, isAddress, keccak256, type Provider, type Signer, type TransactionReceipt } from "ethers";
import { registryInterface, waitForReceipt } from "./registry.js";

/**
 * Gas sponsorship: someone else pays the network fee for a registry call, so a wallet with no
 * ETH can still publish and vouch. It changes nothing on-chain: this wallet signs its own
 * transaction and stays its sender (a vouch is the sender's statement, so it must). The sponsor
 * only checks the transaction, sends the wallet the fee and relays it.
 *
 * Only for wallets that can't pay: one with enough ETH pays its own fee. Optional, never
 * required: with no sponsor, a sponsor that is off or one that declines, the wallet pays as before. Any sponsor that speaks this API works; the app ships with Halo's.
 *
 *   GET  <sponsor>/catalog/sponsor          what it accepts (mode, registry, limits)
 *   POST <sponsor><methods.publish.path>    { version: 1, transaction: <signed raw tx> }
 *   POST <sponsor><methods.attest.path>     the same, for attest()
 */

export type SponsoredMethod = "publish" | "attest";

export interface SponsorInfo {
  /** The sponsor's base URL, as configured. */
  url: string;
  mode: "fund-relay";
  chainId: number;
  registry: string;
  maxManifestBytes: number;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  methods: Partial<Record<SponsoredMethod, { path: string; maxGas: bigint }>>;
}

/** The sponsor's answer to a wallet whose ETH already covers the fee: it pays its own. */
export const WALLET_CAN_PAY = "wallet_can_pay";

/** The sponsor won't pay for this one, and nothing was sent: paying from the wallet is safe. */
export class SponsorDeclined extends Error {
  constructor(
    message: string,
    readonly code: string = "declined",
  ) {
    super(message);
    this.name = "SponsorDeclined";
  }
}

/** The wallet has no ETH for the fee and no sponsor would pay it. */
export class NoGasError extends Error {
  constructor(message = "This needs a tiny network fee in ETH on Base, and no sponsor would pay it.") {
    super(message);
    this.name = "NoGasError";
  }
}

const INFO_TIMEOUT_MS = 5_000;
/** The facilitator waits up to about 20 s for the receipt before answering "pending". */
const SEND_TIMEOUT_MS = 90_000;
const GAS_HEADROOM_PERCENT = 125n;

const PATH = /^\/[a-z0-9][a-z0-9/-]{0,127}$/;

function uint(value: unknown): bigint | null {
  return typeof value === "string" && /^[0-9]{1,30}$/.test(value) ? BigInt(value) : null;
}

/**
 * The next nonce, asked of the node itself: ethers answers a repeated getTransactionCount from a
 * short cache, which right after a confirmed publish would sign a vouch with the publish's nonce.
 */
async function pendingNonce(provider: Provider, address: string): Promise<number> {
  const raw = provider as Provider & { send?: (method: string, params: unknown[]) => Promise<string> };
  if (typeof raw.send === "function") return Number(await raw.send("eth_getTransactionCount", [address, "pending"]));
  return provider.getTransactionCount(address, "pending");
}

/** Read and check what a sponsor accepts. Null when it is off, unreachable or answers something unexpected. */
export async function fetchSponsorInfo(url: string, fetchImpl: typeof fetch = fetch): Promise<SponsorInfo | null> {
  const base = url.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(base)) return null;
  try {
    const res = await fetchImpl(`${base}/catalog/sponsor`, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(INFO_TIMEOUT_MS) });
    if (!res.ok) return null;
    const j = (await res.json()) as Record<string, unknown>;
    if (j.version !== 1 || j.enabled !== true || j.mode !== "fund-relay") return null;
    if (typeof j.chainId !== "number" || typeof j.registry !== "string" || !isAddress(j.registry)) return null;
    if (typeof j.maxManifestBytes !== "number" || !Number.isSafeInteger(j.maxManifestBytes) || j.maxManifestBytes < 1) return null;
    const maxFeePerGas = uint(j.maxFeePerGas);
    const maxPriorityFeePerGas = uint(j.maxPriorityFeePerGas);
    if (maxFeePerGas === null || maxPriorityFeePerGas === null) return null;
    const methods: SponsorInfo["methods"] = {};
    const m = (j.methods ?? {}) as Record<string, unknown>;
    for (const name of ["publish", "attest"] as const) {
      const entry = m[name] as Record<string, unknown> | null | undefined;
      const maxGas = uint(entry?.maxGas);
      if (entry && typeof entry.path === "string" && PATH.test(entry.path) && maxGas !== null) methods[name] = { path: entry.path, maxGas };
    }
    return { url: base, mode: "fund-relay", chainId: j.chainId, registry: getAddress(j.registry), maxManifestBytes: j.maxManifestBytes, maxFeePerGas, maxPriorityFeePerGas, methods };
  } catch {
    return null;
  }
}

/** Remembers a sponsor's answer for a few minutes, so every screen refresh doesn't ask again. */
export class SponsorDirectory {
  private cache = new Map<string, { at: number; info: SponsorInfo | null }>();

  constructor(
    private readonly ttlMs = 5 * 60_000,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async info(url: string): Promise<SponsorInfo | null> {
    const key = url.trim().replace(/\/+$/, "");
    if (!key) return null;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.info;
    const info = await fetchSponsorInfo(key, this.fetchImpl);
    this.cache.set(key, { at: Date.now(), info });
    return info;
  }

  forget(url: string): void {
    this.cache.delete(url.trim().replace(/\/+$/, ""));
  }
}

/** Gas a call needs, generously (the manifest goes on-chain as calldata). The same allowances the app uses. */
export const GAS_ALLOWANCE: Record<SponsoredMethod, bigint> = { publish: 1_500_000n, attest: 120_000n };

/**
 * Can the wallet pay this call's fee itself? A sponsor is only for wallets that can't: one with
 * enough ETH pays its own way.
 */
export async function walletCanPay(provider: Provider, address: string, method: SponsoredMethod): Promise<boolean> {
  const [wei, fee] = await Promise.all([provider.getBalance(address), provider.getFeeData()]);
  const price = fee.maxFeePerGas ?? fee.gasPrice ?? 0n;
  return wei > 0n && (price === 0n || wei >= price * GAS_ALLOWANCE[method]);
}

/** Would this sponsor pay for this call on this registry and chain? `manifestBytes` for publish. */
export function sponsorCovers(info: SponsorInfo | null, method: SponsoredMethod, registry: string, chainId: number, manifestBytes = 0): boolean {
  if (!info || !info.methods[method]) return false;
  if (info.chainId !== chainId || !isAddress(registry) || getAddress(registry) !== info.registry) return false;
  return method !== "publish" || manifestBytes <= info.maxManifestBytes;
}

interface SponsorResponse {
  status?: string;
  phase?: string;
  transaction?: string | null;
  receipts?: { transaction?: { transactionHash?: string; status?: string } };
  error?: { code?: string; message?: string; retryable?: boolean };
}

/**
 * Sign the registry call with this wallet and have the sponsor pay and relay it. Resolves with
 * the confirmed receipt. Throws SponsorDeclined when the sponsor refused before anything was sent
 * (pay from the wallet instead); any other error means the transaction may still land.
 */
export async function sendSponsored(
  info: SponsorInfo,
  signer: Signer,
  method: SponsoredMethod,
  args: unknown[],
  opts: { fetchImpl?: typeof fetch; onSigned?: (hash: string) => void } = {},
): Promise<TransactionReceipt> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const route = info.methods[method];
  if (!route) throw new SponsorDeclined(`The sponsor doesn't pay for ${method === "attest" ? "vouches" : "publishing"}.`, "unsupported");
  const provider = signer.provider;
  if (!provider) throw new SponsorDeclined("No network connection to build the transaction.", "no_provider");
  const from = getAddress(await signer.getAddress());
  const data = registryInterface.encodeFunctionData(method, args);
  const [network, nonce, fee] = await Promise.all([provider.getNetwork(), pendingNonce(provider, from), provider.getFeeData()]);
  if (Number(network.chainId) !== info.chainId) throw new SponsorDeclined("The sponsor is for another network.", "wrong_chain");
  // No fee fields while estimating: a wallet with no ETH can still be estimated.
  const estimated = await provider.estimateGas({ from, to: info.registry, data });
  const gasLimit = (estimated * GAS_HEADROOM_PERCENT) / 100n;
  if (estimated > route.maxGas) throw new SponsorDeclined("It needs more gas than the sponsor pays for.", "gas_limit_invalid");
  const capped = gasLimit > route.maxGas ? route.maxGas : gasLimit;
  const priority = fee.maxPriorityFeePerGas ?? 1_000_000n;
  const maxPriorityFeePerGas = priority > info.maxPriorityFeePerGas ? info.maxPriorityFeePerGas : priority;
  const wanted = fee.maxFeePerGas ?? fee.gasPrice;
  if (wanted === null || wanted === undefined) throw new SponsorDeclined("The network fee couldn't be read.", "fee_unknown");
  if (wanted > info.maxFeePerGas) throw new SponsorDeclined("Network fees are above what the sponsor pays right now.", "fee_fields_invalid");
  const maxFeePerGas = wanted < maxPriorityFeePerGas ? maxPriorityFeePerGas : wanted;
  const raw = await signer.signTransaction({ type: 2, chainId: info.chainId, nonce, to: info.registry, data, value: 0n, gasLimit: capped, maxFeePerGas, maxPriorityFeePerGas, accessList: [] });
  const hash = keccak256(raw);
  opts.onSigned?.(hash);

  let res: Response;
  try {
    res = await fetchImpl(`${info.url}${route.path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ version: 1, transaction: raw }),
      redirect: "error",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  } catch (err) {
    // Unknown whether it got there. Its fee may already be on the way, so wait on the hash a while.
    return waitForReceipt(hash, signer, { timeoutMs: 120_000 }).catch(() => {
      throw new Error(`The fee sponsor couldn't be reached (${(err as Error).message}), and the transaction hasn't appeared on-chain.`);
    });
  }
  let body: SponsorResponse = {};
  try {
    body = (await res.json()) as SponsorResponse;
  } catch {
    // Treated below as an answer without a status.
  }
  const reason = body.error?.message ?? `HTTP ${res.status}`;
  if (body.status === "rejected" && (body.phase === "validation" || body.phase === undefined)) {
    throw new SponsorDeclined(`The fee sponsor declined: ${reason}.`, body.error?.code ?? "declined");
  }
  if (body.status === "confirmed" || body.status === "pending") return waitForReceipt(hash, signer);
  if (body.status === "reverted") throw new Error(`The transaction was included but reverted (${reason}).`);
  if (!res.ok && body.status === undefined && res.status >= 400 && res.status < 500) throw new SponsorDeclined(`The fee sponsor declined: ${reason}.`, body.error?.code ?? "declined");
  // Rejected after funding, or an unexpected answer: the transaction may still land.
  return waitForReceipt(hash, signer, { timeoutMs: 120_000 }).catch(() => {
    throw new Error(`The fee sponsor couldn't send it: ${reason}.`);
  });
}
