// Pieces shared by the Halo Catalog list and a model's page.
import { GATED_NOTE, LICENSE_TERMS_LABEL, LICENSE_TERMS_NOTE, MATCH_NOTE, OFFICIAL_ORG_NOTE, UNOFFICIAL_ORG_NOTE, onChainText, standingLabel, type SourceStanding, type CatalogItem, type ChainTxView, type DownloadStatus, type MemoryFit, type ProofView, type TrustLevel } from "../../shared/api.js";
import { useEffect, useState } from "react";
import { api, CopyButton, formatBytes, shortAddress, SourceLogo, timeAgo, ThisDevice, thisDevice } from "../ui.js";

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
  return fit === "fits" ? `Fits in ${thisDevice}'s memory.` : fit === "tight" ? `Will barely fit in ${thisDevice}'s memory.` : fit === "too-big" ? `Too big to run on ${thisDevice}; you can still download and share it.` : "";
}

export function SizeChip({ size, fit }: { size: number; fit: MemoryFit }) {
  return (
    <span className={`size-chip size-${fit}`} title={fitText(fit) || undefined}>
      {formatBytes(size)}
    </span>
  );
}

/** "12 Dec 2026" for a unix time, or "" when unknown. */
export function shortDate(t: number | null | undefined): string {
  return typeof t === "number" && t > 0 ? new Date(t * 1000).toLocaleDateString("en-GB", { year: "numeric", month: "short", day: "numeric" }) : "";
}

/**
 * The status of a listing. "Verified · <label>" only for a publisher or voucher you trust. A
 * confirmed source reads "Matches <source>" with the source named, and "Official org" is a
 * separate mark: a match says the files are identical to that source, not who runs it.
 */
export function TrustBadge({ trust }: { trust: TrustLevel }) {
  if (trust.kind === "trusted")
    return (
      <span className="badge badge-verified" title={`Published or vouched for by ${trust.by.join(", ")}, whom you trust. Not a safety review.`}>
        Verified · {trust.by[0]}
        {trust.by.length > 1 ? ` +${trust.by.length - 1}` : ""}
      </span>
    );
  if (trust.kind === "matches-source")
    return (
      <>
        <span className="badge badge-verified" data-badge="matches-source" title={`${ThisDevice} checked every file against ${trust.source}${trust.checkedAt ? ` on ${shortDate(trust.checkedAt)}` : ""}. ${MATCH_NOTE}`}>
          Matches <SourceLogo where={trust.source} /> {trust.ref}
        </span>
        {trust.standing ? (
          <StandingBadge standing={trust.standing} />
        ) : trust.officialOrg ? (
          <span className="badge badge-official" data-badge="official-org" title={OFFICIAL_ORG_NOTE}>
            Official org
          </span>
        ) : (
          <span className="badge badge-unofficial" data-badge="unofficial" title={UNOFFICIAL_ORG_NOTE}>
            Unofficial
          </span>
        )}
      </>
    );
  if (trust.kind === "source-gone")
    return (
      <span className="badge badge-alert" data-badge="source-gone" title={`${trust.ref} has been removed, renamed or made private since ${thisDevice} checked it, so it can't be compared any more.`}>
        Source no longer available{trust.matchedAt ? ` — matched on ${shortDate(trust.matchedAt)}` : ""}
      </span>
    );
  if (trust.kind === "revoked")
    return (
      <span className="badge badge-revoked" title="The publisher withdrew this model.">
        Revoked by publisher
      </span>
    );
  return (
    <span className="badge badge-unverified" title="Nobody you trust vouches for these files, and they couldn't be matched to the source their listing names.">
      Unverified
    </span>
  );
}

/**
 * Whose model it is, in words: "Original · Qwen", "Quantized from Qwen/Qwen3-4B (stated) · known converter",
 * "Unofficial". A lab's own repository gets the check mark; a variant the branch; anything else a plain question mark.
 */
export function StandingBadge({ standing }: { standing: SourceStanding }) {
  const l = standingLabel(standing);
  const look = l.tone === "official" ? "badge-official" : standing.kind === "unofficial" ? "badge-unofficial" : `badge-variant${l.tone === "unknown" ? " badge-unofficial" : ""}`;
  return (
    <span className={`badge ${look}`} data-standing={standing.kind} title={l.note}>
      {l.text}
      {l.by && <span className="standing-by"> · {l.by}</span>}
    </span>
  );
}

/** The short line that goes with every verified or matched status. */
export function TrustNote({ item }: { item: CatalogItem }) {
  if (item.trust.kind === "matches-source" || (item.trust.kind === "trusted" && item.upstreamCheck === "match")) {
    const checked = item.trust.kind === "matches-source" && item.trust.checkedAt ? ` Checked ${shortDate(item.trust.checkedAt)}.` : "";
    return (
      <span className="trust-note small muted" data-note="match">
        {MATCH_NOTE}
        {checked}
      </span>
    );
  }
  if (item.trust.kind === "trusted")
    return (
      <span className="trust-note small muted" data-note="trusted">
        Published or vouched for by someone you trust. Not a safety review.
      </span>
    );
  return null;
}

/** "Licence (publisher's statement): X", with what the source's model card says when known. */
export function LicenceText({ item, short }: { item: Pick<CatalogItem, "license" | "sourceLicense" | "licenseDiffers" | "licenseTerms">; short?: boolean }) {
  return (
    <span className={item.licenseDiffers ? "warn" : ""} data-licence title="The publisher's own signed statement of the licence. Nobody checks it; read the licence yourself before you use or share the model.">
      {short ? "Licence" : "Licence (publisher's statement)"}: {item.license}
      {item.sourceLicense && (!short || item.licenseDiffers) ? ` · source says: ${item.sourceLicense}` : ""}
      <LicenceTerms terms={item.licenseTerms} />
    </span>
  );
}

/** What the stated licence broadly allows, in two or three words. Plain text, no chip. */
export function LicenceTerms({ terms }: { terms: CatalogItem["licenseTerms"] }) {
  return (
    <span className={terms === "open" ? "muted" : "warn"} data-licence-terms={terms} title={LICENSE_TERMS_NOTE[terms]}>
      {" · "}
      {LICENSE_TERMS_LABEL[terms]}
    </span>
  );
}

/** Trust, source and warning badges, in that order. */
export function ItemBadges({ item }: { item: CatalogItem }) {
  return (
    <>
      <TrustBadge trust={item.trust} />
      {item.vouchPending && (
        <span className="badge badge-vouched" title="You vouched for it from this app. It counts here already; the indexer lists it after the transaction is picked up.">
          Your vouch · pending
        </span>
      )}
      {item.upstreamCheck === "match" && item.trust.kind !== "matches-source" && (
        <span className="badge badge-verified" title={`${ThisDevice} checked that every file is identical to the source its listing names. ${MATCH_NOTE}`}>
          Matches its source
        </span>
      )}
      {item.upstreamCheck === "mismatch" && (
        <span className="badge badge-revoked" title="Its files are not the ones at the source it names.">
          Doesn't match its source
        </span>
      )}
      {item.gated && (
        <span className="badge badge-gated" data-badge="gated" title={`${GATED_NOTE}.`}>
          Gated at the source
        </span>
      )}
      {item.licenseDiffers && (
        <span className="badge badge-alert" data-badge="licence-differs" title={`The publisher states "${item.license}"; the source's model card says "${item.sourceLicense ?? ""}".`}>
          Licence differs from source
        </span>
      )}
      {item.publishersDisagree && (
        <span className="badge badge-alert" data-badge="publishers-disagree" title="Different publishers gave these same files different names or licences. Anyone can publish a listing for files they know the fingerprints of.">
          Publishers disagree
        </span>
      )}
      {item.lookalike && (
        <span className="badge badge-alert" data-warning="lookalike" title={item.lookalike}>
          Check the name
        </span>
      )}
    </>
  );
}

export function seedersText(item: { seeders: number; claimedSeeders: number; upstream: string | null }): string {
  if (item.seeders > 0) return `${item.seeders} sharing`;
  if (item.claimedSeeders > 0) return `${item.claimedSeeders} unconfirmed`;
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

/** Exact local date and time of a block ("12 Dec 2026, 14:02:11 CET"), or null. Same day-month-year form as shortDate, whatever the system locale. */
export function exactTime(unixSeconds: number | null | undefined): string | null {
  if (typeof unixSeconds !== "number" || !Number.isFinite(unixSeconds) || unixSeconds <= 0) return null;
  return new Date(unixSeconds * 1000).toLocaleString("en-GB", { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short" });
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

/** "On-chain proof · Published on Base · <exact time> · Transaction 0x… · View on Base" (the chain is named, whichever it is). */
export function ProofLine({ proof, lead }: { proof: ProofView; lead?: string }) {
  const where = onChainText(useChainId());
  return (
    <div className="proof-line small" data-proof={proof.txHash}>
      <strong>On-chain proof</strong>
      <span>{lead ?? `Published ${where}`}</span>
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

/** "on Base" / "on Base Sepolia" / "on chain <id>": the chain this app is actually pointed at ("on-chain" until known). */
export function OnChain() {
  return <>{onChainText(useChainId())}</>;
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
