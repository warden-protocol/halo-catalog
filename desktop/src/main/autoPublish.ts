import { AbstractSigner, getBigInt, parseEther, type Provider, type Signer, type TransactionRequest } from "ethers";
import type { ConfirmView, Settings } from "../shared/api.js";

/** Only validated settings enter the scope. A change to the publication destination or any Auto Catalog option needs fresh consent. */
export function autoScope(s: Settings): string {
  return JSON.stringify([s.registry, s.rpcUrl, s.gasSponsor, s.autoCatalog]);
}

export function autoConsentView(s: Settings, address: string): ConfirmView {
  const a = s.autoCatalog;
  return {
    title: "Allow automatic publishing?",
    facts: [
      { label: "Models", value: `${a.origin} · ${a.format} · up to ${a.maxModelGB} GB each` },
      { label: "Storage", value: `${a.spaceGB} GB${a.prune ? ` · prune after ${a.pruneDays} inactive days` : " · no pruning"}` },
      { label: "Execution fee", value: `Up to ${a.maxFeeEth} ETH per transaction` },
    ],
    note: "Auto Catalog downloads and shares models and publishes permanent listings from your wallet without asking again, even after restart. Your wallet pays network fees unless sponsored. Data fees are extra. There is no total spending limit. Pause Auto Catalog to stop future signing.",
    details: [
      { label: "Wallet", value: address, mono: true },
      { label: "Registry", value: s.registry || "Not set", mono: true },
      { label: "Network RPC", value: new URL(s.rpcUrl).host },
      { label: "Gas sponsor", value: s.gasSponsor ? new URL(s.gasSponsor).host : "None" },
    ],
    button: "Allow Auto Catalog",
    tone: "danger",
  };
}

/**
 * Both paths pass through signTransaction: the sponsor requests a signed transaction directly,
 * while AbstractSigner.sendTransaction populates the wallet-paid transaction first. Check the
 * actual gas fields immediately before signing. Base's separate data fee is outside this cap.
 */
export class AutoPublishSigner extends AbstractSigner {
  constructor(
    private readonly wallet: Signer,
    private readonly approved: Settings,
    private readonly current: () => Settings,
  ) {
    super(wallet.provider);
  }

  connect(provider: Provider | null): AutoPublishSigner {
    return new AutoPublishSigner(this.wallet.connect(provider), this.approved, this.current);
  }

  getAddress() {
    return this.wallet.getAddress();
  }

  private checkConsent() {
    if (!this.approved.autoCatalog.enabled || autoScope(this.approved) !== autoScope(this.current())) {
      throw new Error("Auto Catalog was paused or its settings changed.");
    }
  }

  async signMessage(): Promise<string> {
    throw new Error("Auto Catalog cannot sign messages.");
  }

  async signTypedData(...args: Parameters<Signer["signTypedData"]>) {
    this.checkConsent();
    return this.wallet.signTypedData(...args);
  }

  async signTransaction(tx: TransactionRequest) {
    this.checkConsent();
    if (!this.approved.registry || typeof tx.to !== "string" || tx.to.toLowerCase() !== this.approved.registry.toLowerCase() || getBigInt(tx.value ?? 0n) !== 0n) {
      throw new Error("Auto Catalog can only publish to the approved registry.");
    }
    const price = tx.maxFeePerGas ?? tx.gasPrice;
    if (price == null || tx.gasLimit == null || getBigInt(price) * getBigInt(tx.gasLimit) > parseEther(this.approved.autoCatalog.maxFeeEth)) {
      throw new Error("The transaction exceeds Auto Catalog's execution fee limit or its fee is unknown.");
    }
    return this.wallet.signTransaction(tx);
  }
}
