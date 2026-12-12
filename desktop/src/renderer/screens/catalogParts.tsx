// Pieces shared by the Halo Catalog list and a model's page.
import type { CatalogItem, ChainTxView, DownloadStatus, MemoryFit, ProofView, TrustLevel } from "../../shared/api.js";
import { useEffect, useState } from "react";
import { api, CopyButton, formatBytes, shortAddress, timeAgo } from "../ui.js";

export type Format = CatalogItem["format"];

export const FORMAT_LABEL: Record<Format, string> = { gguf: "GGUF", safetensors: "safetensors", ollama: "Ollama" };

/** "org/" and "name" for names that have an org (Hugging Face style); Ollama names stay as they are. */
export function splitName(name: string, format: Format): { org: string | null; base: string } {
  if (format === "ollama") return { org: null, base: name };
  const n = name.replace(/^(https?:\/\/)?(hf\.co|huggingface\.co)\//i, "");
  const i = n.indexOf("/");
  return i > 0 ? { org: n.slice(0, i), base: n.slice(i + 1) } : { org: null, base: n };
}

export function ModelName({ name, format, className = "model-name" }: { name: string; format: Format; className?: string }) {
  const { org, base } = splitName(name, format);
  return (
    <span className={className}>
      {org && <span className="name-org">{org}/</span>}
      <span className="name-base">{base}</span>
    </span>
  );
}

/** Parameter count from the name or the upstream repo ("Qwen2.5-0.5B", "llama3.2:3b", "8x7B", "270m"). */
export function paramsFromName(...names: Array<string | null | undefined>): string | null {
  for (const n of names) {
    if (!n) continue;
    const m = /(?:^|[^a-z0-9.])((?:\d+x)?\d+(?:\.\d+)?)\s*([bmt])(?![a-z0-9])/i.exec(n);
    if (m) return `${m[1]!.toLowerCase()}${m[2]!.toUpperCase()}`;
  }
  return null;
}

export function upstreamLabel(upstream: string | null): string | null {
  if (!upstream) return null;
  if (upstream.startsWith("modelscope:")) return "ModelScope";
  if (upstream.startsWith("huggingface:")) return "Hugging Face";
  if (upstream.startsWith("ollama:")) return "the Ollama library";
  return "where it was published";
}

export function fitText(fit: MemoryFit): string {
  return fit === "fits" ? "Fits in this Mac's memory." : fit === "tight" ? "Will barely fit in this Mac's memory." : fit === "too-big" ? "Too big to run on this Mac; you can still download and share it." : "";
}

export function SizeChip({ size, fit }: { size: number; fit: MemoryFit }) {
  return (
    <span className={`size-chip size-${fit}`} title={fitText(fit) || undefined}>
      {formatBytes(size)}
    </span>
  );
}

export function TrustBadge({ trust }: { trust: TrustLevel }) {
  if (trust.kind === "trusted")
    return (
      <span className="badge badge-verified" title={`Published or vouched for by ${trust.by.join(", ")}, whom you trust.`}>
        Verified · {trust.by[0]}
        {trust.by.length > 1 ? ` +${trust.by.length - 1}` : ""}
      </span>
    );
  if (trust.kind === "verified-upstream")
    return (
      <span className="badge badge-verified" title={`This Mac checked that every file matches ${trust.source}.`}>
        Verified · official release
      </span>
    );
  if (trust.kind === "revoked")
    return (
      <span className="badge badge-revoked" title="The publisher withdrew this model.">
        Revoked by publisher
      </span>
    );
  return (
    <span className="badge badge-unverified" title="Nobody you trust vouches for these files, and they couldn't be matched to an official release.">
      Unverified
    </span>
  );
}

/** Trust, upstream and warning badges, in that order. */
export function ItemBadges({ item }: { item: CatalogItem }) {
  return (
    <>
      <TrustBadge trust={item.trust} />
      {item.vouchPending && (
        <span className="badge badge-vouched" title="You vouched for it from this app. It counts here already; the indexer lists it after the transaction is picked up.">
          Your vouch · pending
        </span>
      )}
      {item.upstreamCheck === "match" && item.trust.kind !== "verified-upstream" && (
        <span className="badge badge-verified" title="This Mac checked that every file matches the official release it names.">
          Official upstream
        </span>
      )}
      {item.upstreamCheck === "mismatch" && (
        <span className="badge badge-revoked" title="Its files don't match the release it says it comes from.">
          Doesn't match upstream
        </span>
      )}
      {item.lookalike && (
        <span className="badge badge-alert" data-warning="lookalike" title={item.lookalike}>
          Look-alike name
        </span>
      )}
    </>
  );
}

export function seedersText(item: { seeders: number; claimedSeeders: number; upstream: string | null }): string {
  if (item.seeders > 0) return `${item.seeders} sharing`;
  if (item.claimedSeeders > 0) return `${item.claimedSeeders} not checked yet`;
  const from = upstreamLabel(item.upstream);
  return from ? `nobody sharing · downloads from ${from}` : "nobody sharing";
}

export function publishedText(item: { publishedAt: number | null; publishedBlock: number | null }): string {
  if (item.publishedAt) return `published ${timeAgo(item.publishedAt)}`;
  if (item.publishedBlock !== null) return `block ${item.publishedBlock.toLocaleString("en-US")}`;
  return "";
}

export function publisherText(label: string | null, address: string | null): string | null {
  if (label) return label;
  if (address) return shortAddress(address);
  return null;
}

export function phaseLabel(d: DownloadStatus): string {
  switch (d.phase) {
    case "queued":
    case "finding":
      return "Finding people who share it…";
    case "downloading":
      return d.source && d.source !== "peers" ? "Downloading from the original" : "Downloading";
    case "verifying":
      return "Checking fingerprints…";
    case "installing":
      return "Installing…";
    default:
      return "";
  }
}

export function isRunning(d: DownloadStatus | undefined): boolean {
  return !!d && d.phase !== "done" && d.phase !== "error";
}

// ── On-chain proof ──────────────────────────────────────────────────────────

/** Exact local date and time of a block ("12 Dec 2026, 14:02:11 CET"), or null. */
export function exactTime(unixSeconds: number | null | undefined): string | null {
  if (typeof unixSeconds !== "number" || !Number.isFinite(unixSeconds) || unixSeconds <= 0) return null;
  return new Date(unixSeconds * 1000).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short" });
}

export function shortHash(h: string): string {
  return h.length > 14 ? `${h.slice(0, 6)}…${h.slice(-4)}` : h;
}

/** Open a Basescan page through the main process (which refuses anything but a Basescan tx or address page). */
export function openExplorer(url: string | null): void {
  if (url) void api().openExplorer(url).catch(() => undefined);
}

/** "Transaction 0x1234…abcd  Copy  View on Base". */
export function TxLink({ tx, label = "Transaction" }: { tx: ChainTxView; label?: string | null }) {
  return (
    <span className="tx-link" data-tx={tx.txHash}>
      {label && <span className="muted">{label} </span>}
      <code title={tx.txHash}>{shortHash(tx.txHash)}</code>
      <CopyButton text={tx.txHash} label="Copy" />
      {tx.url && (
        <button type="button" className="link small" data-action="open-explorer" title={tx.url} onClick={() => openExplorer(tx.url)}>
          View on Base
        </button>
      )}
    </span>
  );
}

/** When it happened on-chain: the exact block time, else the block number. */
export function ChainTime({ tx }: { tx: ChainTxView }) {
  const t = exactTime(tx.blockTime);
  if (t) return <span title={tx.blockNumber !== null ? `Block ${tx.blockNumber.toLocaleString("en-US")}` : undefined}>{t}</span>;
  return tx.blockNumber !== null ? <span className="muted">block {tx.blockNumber.toLocaleString("en-US")}</span> : null;
}

/** "On-chain proof · Published on Base · <exact time> · Transaction 0x… · View on Base". */
export function ProofLine({ proof, lead = "Published on Base" }: { proof: ProofView; lead?: string }) {
  return (
    <div className="proof-line small" data-proof={proof.txHash}>
      <strong>On-chain proof</strong>
      <span>{lead}</span>
      <ChainTime tx={proof} />
      <TxLink tx={proof} />
    </div>
  );
}

/** A Basescan page on Base or Base Sepolia, built only from a valid hash or address (the main process checks again). */
export function explorerUrl(chainId: number | null, kind: "tx" | "address", value: string | null | undefined): string | null {
  const base = chainId === 8453 ? "https://basescan.org" : chainId === 84532 ? "https://sepolia.basescan.org" : null;
  if (!base || typeof value !== "string" || !(kind === "tx" ? /^0x[0-9a-fA-F]{64}$/ : /^0x[0-9a-fA-F]{40}$/).test(value)) return null;
  return `${base}/${kind}/${kind === "tx" ? value.toLowerCase() : value}`;
}

let chainOnce: Promise<number | null> | null = null;
/** The chain for Basescan links (asked once per session; null until known or when not Base). */
export function useChainId(): number | null {
  const [id, setId] = useState<number | null>(null);
  useEffect(() => {
    let alive = true;
    chainOnce ??= api()
      .chainId()
      .catch(() => null)
      .then((c) => {
        if (!c) chainOnce = null; // ask again next time
        return c;
      });
    void chainOnce.then((c) => alive && setId(c));
    return () => {
      alive = false;
    };
  }, []);
  return id;
}

/** An address: its short form opens its Basescan page (when the chain has one), with a copy button. Plain text if malformed. */
export function AddressLink({ address, label, copy = true }: { address: string; label?: string | null; copy?: boolean }) {
  const url = explorerUrl(useChainId(), "address", address);
  const text = label || shortAddress(address);
  return (
    <span className="address-link" data-address={address}>
      {url ? (
        <button type="button" className="link small mono" data-action="open-explorer" data-href={url} title={`${address} · View on Base`} onClick={() => openExplorer(url)}>
          {text}
        </button>
      ) : label ? (
        <strong title={address}>{label}</strong>
      ) : (
        <code title={address}>{text}</code>
      )}
      {copy && <CopyButton text={address} label="Copy" />}
    </span>
  );
}

/** "View on Base" for an address or transaction; nothing when the value is malformed or the chain isn't Base. */
export function ViewOnBase({ kind, value }: { kind: "tx" | "address"; value: string | null | undefined }) {
  const url = explorerUrl(useChainId(), kind, value?.trim());
  if (!url) return null;
  return (
    <button type="button" className="link small" data-action="open-explorer" data-href={url} title={url} onClick={() => openExplorer(url)}>
      View on Base
    </button>
  );
}
