// Pieces shared by the Halo Catalog list and a model's page.
import type { CatalogItem, DownloadStatus, MemoryFit, TrustLevel } from "../../shared/api.js";
import { formatBytes, shortAddress, timeAgo } from "../ui.js";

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
        <span className="badge badge-vouched" title="This Mac checked that every file matches the official release it names.">
          Official upstream
        </span>
      )}
      {item.upstreamCheck === "mismatch" && (
        <span className="badge badge-revoked" title="Its files don't match the release it says it comes from.">
          Doesn't match upstream
        </span>
      )}
      {item.lookalike && (
        <span className="badge badge-revoked" data-warning="lookalike" title={item.lookalike}>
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
