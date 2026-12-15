import { getAddress, isAddress } from "ethers";
import type { CatalogEntry, ModelDetail } from "./api.js";
import type { FetchImpl } from "./download.js";
import { hfAuthHeaders, HF_ORIGIN } from "./hf.js";
import { witnessUpstream } from "./indexer/witness.js";
import { isLabOrg, lookalikeWarning } from "./lookalike.js";
import { sourceStanding, type SourceStanding } from "./standing.js";
export type { SourceStanding };
import { ollamaUpstreamName, revokes, upstreamLabel, upstreamOf, verifyManifest, type UpstreamInfo, verifyRevocation, type ModelManifestBody, type SignedManifest, type SignedRevocation } from "./manifest.js";
import { DEFAULT_HOST, MEDIA_MANIFEST_V2, parseModelName, parseOllamaManifest } from "./ollama.js";
import { ollamaFileType, ollamaManifestUrl } from "./sources/ollama.js";

/**
 * Trust is decided here, on the user's machine, never by an indexer. A model counts as
 * verified when either
 *   - an address the user trusts published or attested it (and hasn't revoked it), or
 *   - this machine itself confirmed EVERY file is byte-identical to the source its listing names
 *     (Hugging Face / ModelScope at the signed commit, or the Ollama library). That proves
 *     "identical to the named source", nothing about who runs that source or whether the model
 *     is safe: the source is shown next to the status, and an "Official org" mark is separate.
 * Everything else stays visible and installable, labelled unverified, behind a confirmation.
 * Attester counts are shown but never trusted: addresses cost nothing.
 */

export interface TrustedPublisher {
  address: string; // checksummed
  label: string;
}

/** Parse "0xabc…[:label], 0xdef…" (a build-time default, an env var, or a CLI flag). Bad entries are skipped. */
export function parseTrustedList(text: string | undefined | null): TrustedPublisher[] {
  const out: TrustedPublisher[] = [];
  for (const raw of (text ?? "").split(/[,\n]/)) {
    const item = raw.trim();
    if (!item) continue;
    const i = item.indexOf(":");
    const addr = (i >= 0 ? item.slice(0, i) : item).trim();
    const label = (i >= 0 ? item.slice(i + 1) : "").trim().slice(0, 60);
    if (!isAddress(addr)) continue;
    const address = getAddress(addr);
    if (!out.some((t) => t.address === address)) out.push({ address, label });
  }
  return out;
}

export type TrustMap = Map<string, string>; // checksummed address → label ("" if none)

export function trustMap(list: TrustedPublisher[]): TrustMap {
  return new Map(list.map((t) => [getAddress(t.address), t.label]));
}

function norm(a: string): string {
  try {
    return getAddress(a);
  } catch {
    return a;
  }
}

/** The label to show for a trusted address ("Example Lab", or the short address). */
export function trustLabel(trusted: TrustMap, address: string): string {
  const a = norm(address);
  return trusted.get(a) || `${a.slice(0, 6)}…${a.slice(-4)}`;
}

// ── Verified manifests and revocations ───────────────────────────────────────

export interface VerifiedSet {
  /** Manifests whose signature and hashes check out, for the requested filesId, in chain order. */
  manifests: SignedManifest[];
  /** manifestHashes withdrawn by their own publisher (checked here, not taken from the indexer). */
  revoked: Set<string>;
  revocations: SignedRevocation[];
}

/**
 * Re-verify everything an indexer returned for a model. Order: the chain order the indexer
 * summarised (block, logIndex) when it did, else by creation time.
 */
export function verifiedSet(detail: ModelDetail, filesId: string): VerifiedSet {
  const order = new Map((detail.entry.manifests ?? []).map((m, i) => [m.manifestHash.toLowerCase(), i]));
  const manifests = detail.manifests
    .filter((m) => {
      try {
        verifyManifest(m);
        return m.body.filesId.toLowerCase() === filesId.toLowerCase();
      } catch {
        return false;
      }
    })
    .sort((a, b) => (order.get(a.manifestHash.toLowerCase()) ?? Infinity) - (order.get(b.manifestHash.toLowerCase()) ?? Infinity) || a.body.createdAt - b.body.createdAt);
  const revocations = (detail.revocations ?? []).filter((r) => {
    try {
      verifyRevocation(r);
      return true;
    } catch {
      return false;
    }
  });
  const revoked = new Set(manifests.filter((m) => revocations.some((r) => revokes(r, m))).map((m) => m.manifestHash.toLowerCase()));
  return { manifests, revoked, revocations };
}

/**
 * The manifest that names and installs a model: the first one (in chain order) published by a
 * trusted address, else the first one a trusted address attested, else the earliest. Revoked
 * manifests are skipped unless nothing else is left. Prefers manifests with a torrent for every file.
 */
export function canonicalManifest(set: VerifiedSet, trusted: TrustMap, attestersByHash: Map<string, string[]> = new Map()): SignedManifest | null {
  const live = set.manifests.filter((m) => !set.revoked.has(m.manifestHash.toLowerCase()));
  const pool = live.length ? live : set.manifests;
  if (!pool.length) return null;
  const complete = pool.filter((m) => m.body.files.every((f) => f.torrent));
  for (const list of [complete, pool]) {
    const byPublisher = list.find((m) => trusted.has(norm(m.body.publisher)));
    if (byPublisher) return byPublisher;
    const byAttester = list.find((m) => (attestersByHash.get(m.manifestHash.toLowerCase()) ?? []).some((a) => trusted.has(norm(a))));
    if (byAttester) return byAttester;
  }
  return complete[0] ?? pool[0]!;
}

/**
 * The manifest whose declared upstream is checked for a model: the canonical one when it names
 * an upstream (or is an Ollama library model, checked against the library by name), else the
 * earliest manifest still standing that names one. Only the files are being compared, so a later
 * manifest that adds the official source can make the files verified; the name and licence still
 * come from the canonical manifest, never from it.
 */
export function upstreamManifest(set: VerifiedSet, canonical: SignedManifest | null): SignedManifest | null {
  if (!canonical) return null;
  const checkable = (m: SignedManifest) => !!upstreamOf(m.body) || (m.body.kind === "ollama" && parseModelName(m.body.name).host === DEFAULT_HOST);
  const live = set.manifests.filter((m) => !set.revoked.has(m.manifestHash.toLowerCase()));
  const withUp = live.filter((m) => !!upstreamOf(m.body));
  // Anyone can publish a listing for files they only know the fingerprints of, under any name,
  // and copy the real source into it. A listing whose name is the source's own is preferred, so
  // a squatter's earlier listing can't put its name on a match.
  const agreeing = withUp.filter((m) => nameAgreesWithUpstream(m.body));
  if (upstreamOf(canonical.body) && (nameAgreesWithUpstream(canonical.body) || !agreeing.length)) return canonical;
  return agreeing[0] ?? withUp[0] ?? (checkable(canonical) ? canonical : null);
}

/**
 * Is the listing's name the one its declared source implies? "hf.co/<org>/<repo>:<quant>" (or
 * "<org>/<repo>" for a repo snapshot) for Hugging Face and ModelScope, "<model>:<tag>" for the
 * Ollama library. Says nothing about whether the files match: that is the upstream check.
 */
export function nameAgreesWithUpstream(body: ModelManifestBody): boolean {
  const up = upstreamOf(body);
  if (!up) return false;
  const name = body.name.toLowerCase();
  const repo = up.repo.toLowerCase();
  if (up.source === "ollama") return name === ollamaUpstreamName(up).toLowerCase() || name === `${repo}:${up.revision}`.toLowerCase();
  if (body.kind === "repo") return name === repo;
  return [`hf.co/${repo}:`, `huggingface.co/${repo}:`, `modelscope.cn/${repo}:`, `${repo}:`].some((p) => name.startsWith(p)) || name === repo;
}

export function attestersByHash(entry: CatalogEntry): Map<string, string[]> {
  return new Map((entry.manifests ?? []).map((m) => [m.manifestHash.toLowerCase(), m.attesters]));
}

/** Trusted addresses that published or attested a manifest of this model that still stands. */
export function trustedVouchers(entry: CatalogEntry, trusted: TrustMap, revoked?: Set<string>): string[] {
  const out = new Set<string>();
  if (entry.manifests?.length) {
    for (const m of entry.manifests) {
      if (m.revoked || revoked?.has(m.manifestHash.toLowerCase())) continue;
      for (const a of [m.publisher, ...m.attesters]) if (trusted.has(norm(a))) out.add(norm(a));
    }
  } else if (!entry.revoked) {
    // An older indexer without per-manifest summaries.
    for (const a of [...entry.publishers, ...entry.attesters]) if (trusted.has(norm(a))) out.add(norm(a));
  }
  return [...out];
}

// ── Upstream match, checked here ─────────────────────────────────────────────

export interface UpstreamCheck {
  /** true: every file is identical to a file of the named source; false: the source answered and something differs; null: couldn't tell. */
  match: boolean | null;
  /** "Hugging Face org/repo @ abc1234", "the Ollama library (llama3.2:3b)". */
  source: string;
  /** The source as an address to show next to the status: "huggingface.co/org/repo @ abc1234", "ollama.com/library/qwen:0.5b". */
  ref?: string;
  /** The source's account is a lab's own (lookalike.ts LAB_ORGS), or it is the Ollama library's own namespace. Says who runs the source, not that it matches. */
  officialOrg?: boolean;
  /** Original, variant or unofficial (standing.ts), from the account and the base model the source declares. */
  standing?: SourceStanding;
  /** For the user: what was compared. */
  detail: string;
  /** Why it couldn't be told, or what differs. */
  reason?: string;
  /** The source answered that the repo or revision isn't there any more. */
  gone?: boolean;
  /** The source is gated: its terms must be accepted there. Absent when unknown. */
  gated?: boolean;
  /** The licence the source's model card states. Absent when unknown. */
  sourceLicense?: string;
  /** Unix seconds when this machine ran the check. */
  checkedAt?: number;
  /** Set with `gone`: when this machine last found every file identical to the source, before it went away. */
  matchedAt?: number;
}


/** The source as people would type it: "huggingface.co/org/repo @ abc1234", "modelscope.cn/org/repo @ abc1234", "ollama.com/library/qwen:0.5b". */
export function sourceRef(up: Pick<UpstreamInfo, "source" | "repo" | "revision">): string {
  if (up.source === "ollama") return `ollama.com/${up.repo.startsWith("library/") ? `library/${ollamaUpstreamName(up)}` : ollamaUpstreamName(up)}`;
  return `${up.source === "modelscope" ? "modelscope.cn" : "huggingface.co"}/${up.repo} @ ${up.revision.slice(0, 7)}`;
}

/**
 * Is the named source run by the lab that makes the model? Hugging Face / ModelScope: the account is on
 * the labs list (a well-known converter is not: it carries other people's models). Ollama: the library's own `library/` namespace. This is a separate mark from
 * "matches source": a match with an unknown org is still only a match with that org's upload.
 */
export function isOfficialSource(up: Pick<UpstreamInfo, "source" | "repo">): boolean {
  if (up.source === "ollama") return up.repo.startsWith("library/");
  return isLabOrg(up.repo.split("/")[0] ?? "");
}

/** "Matches huggingface.co/org/repo @ abc1234" (the status text for a confirmed match). */
export function matchLabel(check: Pick<UpstreamCheck, "ref" | "source">): string {
  return `Matches ${check.ref ?? check.source}`;
}

import { GATED_NOTE, licenseStatement, MATCH_NOTE, sameLicense } from "./license.js";
export { MATCH_NOTE, sameLicense };

export interface UpstreamOptions {
  fetchImpl?: FetchImpl;
  hfToken?: string;
  timeoutMs?: number;
}

/** A fetch that adds the Hugging Face token to requests for huggingface.co only. */
function withHfToken(fetchImpl: FetchImpl, token?: string): FetchImpl {
  if (!token) return fetchImpl;
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(`${HF_ORIGIN}/`)) return fetchImpl(input, init);
    return fetchImpl(input, { ...init, headers: { ...(init?.headers as Record<string, string>), ...hfAuthHeaders(token) } });
  }) as FetchImpl;
}

/** Is this the Ollama library's model of that name? Compares every layer digest of the library's current manifest. */
export async function checkOllamaLibrary(body: ModelManifestBody, fetchImpl: FetchImpl = fetch, timeoutMs = 15_000): Promise<boolean | null> {
  return (await checkOllamaLibraryDetailed(body, fetchImpl, timeoutMs)).match;
}

/** checkOllamaLibrary, with the release's precision ("Q4_K_M", "F16") when it matches. */
export async function checkOllamaLibraryDetailed(body: ModelManifestBody, fetchImpl: FetchImpl = fetch, timeoutMs = 15_000): Promise<{ match: boolean | null; fileType?: string | null }> {
  const match = await ollamaLibraryMatch(body, fetchImpl, timeoutMs);
  if (!match || match.match !== true) return { match: match ? match.match : null };
  return { match: true, fileType: await ollamaFileType(match.repo, match.config, fetchImpl, timeoutMs) };
}

async function ollamaLibraryMatch(body: ModelManifestBody, fetchImpl: FetchImpl, timeoutMs: number): Promise<{ match: boolean | null; repo: string; config: { digest: string; size: number } } | null> {
  if (body.kind !== "ollama") return null;
  const ref = parseModelName(body.name);
  if (ref.host !== DEFAULT_HOST) return null;
  try {
    const res = await fetchImpl(ollamaManifestUrl(ref), { headers: { accept: MEDIA_MANIFEST_V2 }, signal: AbortSignal.timeout(timeoutMs) });
    const repo = `${ref.namespace}/${ref.model}`;
    if (res.status === 404) return { match: false, repo, config: { digest: "", size: 0 } };
    if (!res.ok) return null;
    const text = await res.text();
    if (text.length > 1024 * 1024) return null;
    const m = parseOllamaManifest(text);
    // Every layer counts: exactly the library's layers (digest and size), nothing added or left out.
    const theirs = new Map([m.config, ...m.layers].map((l) => [l.digest.replace(/^sha256:/, ""), l.size]));
    return { match: theirs.size === body.files.length && body.files.every((f) => theirs.get(f.sha256) === f.size), repo, config: m.config };
  } catch {
    return null;
  }
}

/**
 * Compare a verified manifest's files against the upstream it declares, from this machine:
 * Hugging Face (LFS SHA-256 from the listing at the signed commit; small files fetched and
 * hashed), ModelScope (its listed SHA-256), or for an Ollama library model with no declared
 * upstream, the library's manifest digests. A match means every file of the manifest is
 * accounted for by the source; anything less is "couldn't tell" with the reason.
 */
export async function checkUpstreamMatch(body: ModelManifestBody, opts: UpstreamOptions & { now?: () => number } = {}): Promise<UpstreamCheck | null> {
  const fetchImpl = withHfToken(opts.fetchImpl ?? fetch, opts.hfToken);
  const checkedAt = opts.now?.() ?? Math.floor(Date.now() / 1000);
  const up = upstreamOf(body);
  if (up) {
    const w = await witnessUpstream(body, fetchImpl, opts.timeoutMs ?? 15_000);
    const where = upstreamLabel(up);
    return {
      match: w.match,
      source: where,
      ref: sourceRef(up),
      officialOrg: isOfficialSource(up),
      standing: sourceStanding(up, w.base, w.fileType),
      detail:
        w.match === true
          ? `Every ${up.source === "ollama" ? "layer" : "file"} is identical to ${where}.`
          : w.match === false
            ? `The files are not the ones at ${where}${w.reason ? ` (${w.reason})` : ""}.`
            : w.gone
              ? `${where} is no longer available, so it can't be compared.`
              : `Couldn't confirm it against ${where}${w.reason ? `: ${w.reason}` : " right now"}.`,
      ...(w.reason ? { reason: w.reason } : {}),
      ...(w.gone ? { gone: true } : {}),
      ...(w.gated !== undefined ? { gated: w.gated } : {}),
      ...(w.license ? { sourceLicense: w.license } : {}),
      checkedAt,
    };
  }
  if (body.kind === "ollama" && parseModelName(body.name).host === DEFAULT_HOST) {
    const { match, fileType } = await checkOllamaLibraryDetailed(body, fetchImpl, opts.timeoutMs ?? 15_000);
    const where = `the Ollama library (${body.name})`;
    const ref = parseModelName(body.name);
    return {
      match,
      source: where,
      ref: `ollama.com/${ref.namespace === "library" ? "library/" : `${ref.namespace}/`}${ref.model}:${ref.tag}`,
      officialOrg: ref.namespace === "library",
      standing: ref.namespace === "library" ? { kind: "library", ...(fileType ? { fileType } : {}) } : { kind: "unofficial" },
      detail:
        match === true
          ? `Every layer is identical to ${where}.`
          : match === false
            ? `It isn't the current ${body.name} in the Ollama library (it may be an older version, or modified).`
            : `Couldn't check against ${where} right now.`,
      checkedAt,
    };
  }
  return null;
}

// ── One assessment for the app and the CLI ───────────────────────────────────

export interface Assessment {
  verified: boolean;
  /** Why it's verified: trusted publisher/attester, or a confirmed upstream match. */
  reason: "trusted" | "upstream" | null;
  trustedBy: string[];
  upstream: UpstreamCheck | null;
  /** Every manifest still standing was revoked by its publisher. */
  revoked: boolean;
  /** Manifests for these files disagree on the name or licence. */
  publishersDisagree: boolean;
  lookalike: string | null;
  manifest: SignedManifest | null;
}

/**
 * Assess a model from its (re-verified) detail. `upstream` is a check already run for the
 * manifest upstreamManifest() picks, if any. The manifest returned is the one the trust decision
 * rests on: a trusted publisher's (or one a trusted address vouched for); else, when the files
 * were confirmed against a named source, the listing named after that source (so an earlier,
 * untrusted listing's name and licence never mask it); else the earliest.
 */
export function assess(detail: ModelDetail, filesId: string, trusted: TrustMap, upstream: UpstreamCheck | null = null): Assessment {
  const set = verifiedSet(detail, filesId);
  let manifest = canonicalManifest(set, trusted, attestersByHash(detail.entry));
  const revoked = set.manifests.length > 0 && set.manifests.every((m) => set.revoked.has(m.manifestHash.toLowerCase()));
  const trustedBy = revoked ? [] : trustedVouchers(detail.entry, trusted, set.revoked).filter((a) => {
    // Only count vouchers whose manifest we verified ourselves.
    return set.manifests.some((m) => !set.revoked.has(m.manifestHash.toLowerCase()) && (norm(m.body.publisher) === a || (attestersByHash(detail.entry).get(m.manifestHash.toLowerCase()) ?? []).some((x) => norm(x) === a)));
  });
  const reason = revoked ? null : trustedBy.length ? "trusted" : upstream?.match === true ? "upstream" : null;
  if (reason === "upstream") {
    // Only a listing named after the source it was confirmed against takes over the name: a later
    // listing that adds a source under some other name still can't rename the files.
    const checked = upstreamManifest(set, manifest);
    if (checked && nameAgreesWithUpstream(checked.body)) manifest = checked;
  }
  const names = new Set(set.manifests.map((m) => `${m.body.name}\u0000${m.body.license}`));
  const up = manifest ? upstreamOf(manifest.body) : null;
  return {
    verified: reason !== null,
    reason,
    trustedBy,
    upstream,
    revoked,
    publishersDisagree: names.size > 1,
    lookalike: manifest ? lookalikeWarning(manifest.body.name, up ? `${up.source}:${up.repo}` : null) : null,
    manifest,
  };
}

/**
 * The verdict in words, one statement per line, the same everywhere (CLI output, app tooltips):
 *   "Verified · <label>"            a publisher or voucher the user trusts
 *   "Matches <source>"              every file identical to the source the listing names,
 *                                   with "Official org" as a separate statement
 *   "Unverified"                    anything else, with why
 * followed by the licence as the publisher's statement, what the source says, and gating.
 */
export function describeAssessment(a: Assessment, trusted: TrustMap = new Map()): string[] {
  const lines: string[] = [];
  const up = a.upstream;
  const checked = up?.checkedAt ? ` Checked ${new Date(up.checkedAt * 1000).toISOString().slice(0, 10)}.` : "";
  if (a.revoked) lines.push("Revoked by its publisher.");
  else if (a.reason === "trusted") lines.push(`Verified \u00b7 ${a.trustedBy.map((x) => trustLabel(trusted, x)).join(", ")}: published or vouched for by an address you trust.`);
  else if (a.reason === "upstream" && up) lines.push(`${matchLabel(up)}${up.officialOrg ? "  [Official org]" : ""}`);
  else lines.push("UNVERIFIED");
  if (up?.match === true) lines.push(`${MATCH_NOTE}${checked}`);
  else if (up && !a.revoked) lines.push(up.detail);
  if (up?.gated) lines.push(`${GATED_NOTE} (${up.ref ?? up.source}).`);
  if (a.manifest) {
    const lic = a.manifest.body.license;
    lines.push(`${licenseStatement(lic)}${up?.sourceLicense ? `; source says: ${up.sourceLicense}` : ""}`);
    if (up?.sourceLicense && !sameLicense(lic, up.sourceLicense)) lines.push("warning: the publisher's licence statement differs from the source's model card.");
  }
  return lines;
}

/** For picking among catalog entries with the same name: trusted first, then the indexer's upstream hint, then seeders. Never attester count. */
export function rankEntries(entries: CatalogEntry[], trusted: TrustMap = new Map()): CatalogEntry[] {
  const tier = (e: CatalogEntry) => (e.revoked ? 3 : trustedVouchers(e, trusted).length ? 0 : e.upstreamVerified === true ? 1 : 2);
  return [...entries].sort((a, b) => tier(a) - tier(b) || b.seeders - a.seeders || a.filesId.localeCompare(b.filesId));
}

/** Plain explanation shown before installing an unverified model. */
export function unverifiedExplanation(a: Assessment): string {
  const lines = [
    a.revoked
      ? "Its publisher has revoked it."
      : "Nobody you trust has published or vouched for these files, and they couldn't be matched to the source their listing names.",
    "The download is still checked against the publisher's signed fingerprints, so it can't be swapped on the way. But the publisher could have modified the model itself (its weights or chat template), and it would still pass that check.",
  ];
  if (a.upstream && a.upstream.match !== true) lines.push(a.upstream.detail);
  if (a.lookalike) lines.push(a.lookalike);
  if (a.publishersDisagree) lines.push("Different publishers gave these files different names or licences.");
  return lines.join("\n");
}

// ── Find by hash ─────────────────────────────────────────────────────────────

export interface SourceMatch {
  filesId: string;
  manifestHash: string;
  name: string;
  path: string;
  publisher: string;
  /** Label if the publisher is trusted ("" for no label), null if not trusted. */
  trustedLabel: string | null;
  revoked: boolean;
  upstream: UpstreamCheck | null;
}

export interface SourceResult {
  matches: SourceMatch[];
  /** "Matches huggingface.co/org/repo @ commit", "Published by <trusted>", or "No known source". */
  verdict: string;
  /** The source the file was confirmed against, if any. `officialOrg` says whether a well-known org runs it. */
  matched: { source: string; ref: string; officialOrg: boolean; standing?: SourceStanding } | null;
}

/**
 * Where does a file come from? Ask the indexers which manifests contain it, verify each one
 * here, and check the upstream each declares from this machine. An indexer can only point at
 * candidates; the verdict rests on signatures and the upstream's own listing.
 */
export async function findSource(
  indexer: { files(sha256: string): Promise<import("./api.js").FileMatch[]>; model(filesId: string): Promise<ModelDetail | null> },
  sha256: string,
  opts: UpstreamOptions & { trusted?: TrustMap; maxChecks?: number } = {},
): Promise<SourceResult> {
  const trusted = opts.trusted ?? new Map();
  const hits = await indexer.files(sha256);
  const details = new Map<string, ModelDetail | null>();
  const matches: SourceMatch[] = [];
  let checks = 0;
  for (const h of hits.slice(0, 50)) {
    if (!details.has(h.filesId)) details.set(h.filesId, await indexer.model(h.filesId).catch(() => null));
    const detail = details.get(h.filesId);
    if (!detail) continue;
    const set = verifiedSet(detail, h.filesId);
    const m = set.manifests.find((x) => x.manifestHash.toLowerCase() === h.manifestHash.toLowerCase());
    if (!m || !m.body.files.some((f) => f.sha256 === sha256)) continue; // the indexer's word isn't enough
    let upstream: UpstreamCheck | null = null;
    if (checks < (opts.maxChecks ?? 5) && (upstreamOf(m.body) || m.body.kind === "ollama")) {
      checks++;
      upstream = await checkUpstreamMatch(m.body, opts).catch(() => null);
    }
    const pub = norm(m.body.publisher);
    matches.push({
      filesId: h.filesId,
      manifestHash: m.manifestHash,
      name: m.body.name,
      path: h.path,
      publisher: pub,
      trustedLabel: trusted.has(pub) ? trusted.get(pub)! : null,
      revoked: set.revoked.has(m.manifestHash.toLowerCase()),
      upstream,
    });
  }
  const matched = matches.find((m) => m.upstream?.match === true);
  const byTrusted = matches.find((m) => m.trustedLabel !== null && !m.revoked);
  const verdict = matched
    ? matchLabel(matched.upstream!)
    : byTrusted
      ? `Published by ${byTrusted.trustedLabel || byTrusted.publisher}, whom you trust`
      : "No known source";
  return {
    matches,
    verdict,
    matched: matched ? { source: matched.upstream!.source, ref: matched.upstream!.ref ?? matched.upstream!.source, officialOrg: matched.upstream!.officialOrg === true, ...(matched.upstream!.standing ? { standing: matched.upstream!.standing } : {}) } : null,
  };
}
