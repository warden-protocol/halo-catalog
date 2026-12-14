/**
 * The known lists: publishers and indexers that come with each build of the app, added through a
 * pull request to known/publishers.json and known/indexers.json (see CONTRIBUTING.md).
 *
 * A known publisher's models show as verified with its label. A known indexer is one of the app's
 * default catalog sources. Neither is required: users can remove any of them, add their own, and
 * the protocol works the same without them.
 *
 * A publisher entry carries a signature by its own key over publisherClaimMessage(), so the
 * address is one its owner holds, and a proof link (a file on the publisher's own website or
 * organisation page that lists the address), so the label is theirs. The signature is checked
 * offline (tests, CI); the proof link is fetched by `npm run known -- check --online`.
 */
import { getAddress, isAddress, verifyMessage } from "ethers";

export interface KnownPublisher {
  /** Checksummed 0x address the publisher signs manifests and vouches with. */
  address: string;
  /** Shown in badges ("Verified · <label>"): at most 60 characters, no commas or line breaks. */
  label: string;
  /** The publisher's own site (https). */
  website: string;
  /** An https page or file, on the website's domain or the publisher's Hugging Face / GitHub organisation, that lists the address. */
  proof: string;
  /** EIP-191 signature by `address` over publisherClaimMessage(). */
  signature: string;
  /** YYYY-MM-DD the entry was added. */
  added: string;
  /** YYYY-MM-DD the entry was withdrawn (a lost or rotated key). Withdrawn addresses are taken off installs' trusted lists. */
  withdrawn?: string;
  /** Why it was withdrawn, in a few words. */
  reason?: string;
}

export interface KnownIndexer {
  /** https base address, no trailing slash. */
  url: string;
  /** Who runs it (an organisation or project name, not a person's). */
  operator: string;
  /** Where to report a problem with it (https). */
  contact?: string;
  added: string;
  /** YYYY-MM-DD it was withdrawn (shut down, or serving bad data). Withdrawn indexers are taken off installs. */
  withdrawn?: string;
  reason?: string;
}

export interface KnownLists {
  publishers: KnownPublisher[];
  indexers: KnownIndexer[];
}

/** The text a publisher signs to be listed. Every field is single-line (checked), so this is unambiguous. */
export function publisherClaimMessage(p: Pick<KnownPublisher, "address" | "label" | "website">): string {
  return `halo-models known publisher\naddress: ${getAddress(p.address)}\nlabel: ${p.label}\nwebsite: ${p.website}`;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const PUBLISHER_KEYS = new Set(["address", "label", "website", "proof", "signature", "added", "withdrawn", "reason"]);
const INDEXER_KEYS = new Set(["url", "operator", "contact", "added", "withdrawn", "reason"]);

function httpsUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > 512 || value !== value.trim()) return null;
  try {
    const u = new URL(value);
    return u.protocol === "https:" && !u.username && !u.password ? u : null;
  } catch {
    return null;
  }
}

function plainText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && value === value.trim() && !/[,\n\r\t\u0000-\u001f]/.test(value);
}

function checkDates(where: string, e: { added?: unknown; withdrawn?: unknown; reason?: unknown }, errors: string[]) {
  if (typeof e.added !== "string" || !DATE.test(e.added)) errors.push(`${where}: "added" should be a YYYY-MM-DD date`);
  if (e.withdrawn !== undefined) {
    if (typeof e.withdrawn !== "string" || !DATE.test(e.withdrawn)) errors.push(`${where}: "withdrawn" should be a YYYY-MM-DD date`);
    if (!plainText(e.reason, 200)) errors.push(`${where}: a withdrawn entry needs a short "reason"`);
  } else if (e.reason !== undefined) errors.push(`${where}: "reason" is only for withdrawn entries`);
}

function unknownKeys(where: string, e: object, allowed: Set<string>, errors: string[]) {
  for (const k of Object.keys(e)) if (!allowed.has(k)) errors.push(`${where}: unknown field "${k}"`);
}

/** Every problem with the lists, in words a contributor can act on. Empty when they're good. */
export function checkKnownLists(input: { publishers: unknown; indexers: unknown }): string[] {
  const errors: string[] = [];
  if (!Array.isArray(input.publishers)) errors.push("known/publishers.json should be a JSON array");
  if (!Array.isArray(input.indexers)) errors.push("known/indexers.json should be a JSON array");
  if (errors.length) return errors;

  const addresses = new Set<string>();
  (input.publishers as unknown[]).forEach((raw, i) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return void errors.push(`publisher #${i + 1}: not an object`);
    const p = raw as Record<string, unknown>;
    const where = `publisher #${i + 1}${typeof p.label === "string" ? ` (${p.label})` : ""}`;
    unknownKeys(where, p, PUBLISHER_KEYS, errors);
    const addressOk = typeof p.address === "string" && isAddress(p.address);
    if (!addressOk) errors.push(`${where}: "address" isn't a 0x address`);
    else if (p.address !== getAddress(p.address as string)) errors.push(`${where}: write the address in its checksummed form, ${getAddress(p.address as string)}`);
    else if (addresses.has((p.address as string).toLowerCase())) errors.push(`${where}: the address is listed twice`);
    else addresses.add((p.address as string).toLowerCase());
    const labelOk = plainText(p.label, 60);
    if (!labelOk) errors.push(`${where}: "label" should be 1 to 60 characters, without commas or line breaks`);
    const websiteOk = httpsUrl(p.website) !== null;
    if (!websiteOk) errors.push(`${where}: "website" should be an https address`);
    if (!httpsUrl(p.proof)) errors.push(`${where}: "proof" should be an https address`);
    checkDates(where, p, errors);
    if (typeof p.signature !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(p.signature)) {
      errors.push(`${where}: "signature" should be a 0x… signature (65 bytes) over the claim message`);
    } else if (addressOk && labelOk && websiteOk) {
      let signer = "";
      try {
        signer = getAddress(verifyMessage(publisherClaimMessage(p as unknown as KnownPublisher), p.signature));
      } catch {
        // reported below
      }
      if (signer !== getAddress(p.address as string)) errors.push(`${where}: the signature isn't by ${p.address} over this entry's address, label and website`);
    }
  });

  const urls = new Set<string>();
  (input.indexers as unknown[]).forEach((raw, i) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return void errors.push(`indexer #${i + 1}: not an object`);
    const x = raw as Record<string, unknown>;
    const where = `indexer #${i + 1}${typeof x.url === "string" ? ` (${x.url})` : ""}`;
    unknownKeys(where, x, INDEXER_KEYS, errors);
    const u = httpsUrl(x.url);
    if (!u) errors.push(`${where}: "url" should be an https address`);
    else if ((x.url as string).endsWith("/") || u.search || u.hash) errors.push(`${where}: "url" should be the base address, with no trailing slash, query or #`);
    else if (urls.has((x.url as string).toLowerCase())) errors.push(`${where}: listed twice`);
    else urls.add((x.url as string).toLowerCase());
    if (!plainText(x.operator, 80)) errors.push(`${where}: "operator" should be 1 to 80 characters, without commas or line breaks`);
    if (x.contact !== undefined && !httpsUrl(x.contact)) errors.push(`${where}: "contact" should be an https address`);
    checkDates(where, x, errors);
  });
  return errors;
}

/** What a build bakes in: the live entries, and the withdrawn ones to take off installs. */
export interface KnownDefaults {
  /** "0xaddress:label" items, the same form as HALO_MODELS_DEFAULT_TRUSTED. */
  trusted: string[];
  indexers: string[];
  withdrawnPublishers: string[];
  withdrawnIndexers: string[];
}

export function knownDefaults(lists: KnownLists): KnownDefaults {
  const live = <T extends { withdrawn?: string }>(xs: T[]) => xs.filter((x) => !x.withdrawn);
  const gone = <T extends { withdrawn?: string }>(xs: T[]) => xs.filter((x) => x.withdrawn);
  return {
    trusted: live(lists.publishers).map((p) => `${getAddress(p.address)}:${p.label}`),
    indexers: live(lists.indexers).map((x) => x.url),
    withdrawnPublishers: gone(lists.publishers).map((p) => getAddress(p.address)),
    withdrawnIndexers: gone(lists.indexers).map((x) => x.url),
  };
}

// ── Online checks (maintainers, before merging) ──────────────────────────────

type FetchImpl = typeof fetch;

/** Hosts where an organisation page can stand in for the publisher's own domain. */
const ORG_HOSTS = new Set(["huggingface.co", "github.com"]);

function siteOf(host: string): string {
  return host.toLowerCase().replace(/^www\./, "");
}

export interface ProofResult {
  ok: boolean;
  /** "domain": the proof is on the website's domain; "org": an organisation page, check by hand that it is the publisher's. */
  where?: "domain" | "org";
  problem?: string;
}

/** Fetch a publisher's proof link and look for its address there. */
export async function checkPublisherProof(p: KnownPublisher, fetchImpl: FetchImpl = fetch, timeoutMs = 15_000): Promise<ProofResult> {
  const proof = new URL(p.proof);
  const site = siteOf(new URL(p.website).hostname);
  const proofHost = siteOf(proof.hostname);
  const where = proofHost === site || proofHost.endsWith(`.${site}`) ? "domain" : ORG_HOSTS.has(proofHost) ? "org" : null;
  if (!where) return { ok: false, problem: `the proof is on ${proof.hostname}, which is neither ${site} nor a Hugging Face or GitHub organisation page` };
  let text: string;
  try {
    const res = await fetchImpl(p.proof, { signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
    if (!res.ok) return { ok: false, where, problem: `the proof link answered ${res.status}` };
    text = (await res.text()).slice(0, 1_000_000);
  } catch (e) {
    return { ok: false, where, problem: `the proof link couldn't be fetched (${(e as Error).message})` };
  }
  if (!text.toLowerCase().includes(p.address.toLowerCase())) return { ok: false, where, problem: `the proof link doesn't contain ${p.address}` };
  return { ok: true, where };
}

export interface IndexerResult {
  ok: boolean;
  syncedBlock?: number;
  problem?: string;
}

/** Ask an indexer's /health whether it answers and follows the expected registry. */
export async function checkIndexerHealth(
  x: KnownIndexer,
  expect: { chainId: number; registry?: string },
  fetchImpl: FetchImpl = fetch,
  timeoutMs = 15_000,
): Promise<IndexerResult> {
  let body: Record<string, unknown>;
  try {
    const res = await fetchImpl(`${x.url}/health`, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
    if (!res.ok) return { ok: false, problem: `/health answered ${res.status}` };
    body = (await res.json()) as Record<string, unknown>;
  } catch (e) {
    return { ok: false, problem: `/health couldn't be fetched (${(e as Error).message})` };
  }
  if (body.ok !== true) return { ok: false, problem: "/health doesn't say ok" };
  if (body.chainId !== expect.chainId) return { ok: false, problem: `it follows chain ${String(body.chainId)}, not ${expect.chainId}` };
  if (expect.registry && (typeof body.registry !== "string" || body.registry.toLowerCase() !== expect.registry.toLowerCase())) {
    return { ok: false, problem: `it follows registry ${String(body.registry)}, not ${expect.registry}` };
  }
  return { ok: true, syncedBlock: typeof body.syncedBlock === "number" ? body.syncedBlock : undefined };
}
