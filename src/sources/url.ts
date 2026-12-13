import { fetchFollow, type FetchImpl } from "../download.js";
import { PrivateHostError, publicHostGuard, systemResolve } from "../netguard.js";
import { ggufModelName } from "../gguf.js";
import { classifyFile, MEDIA_SAFETENSORS } from "../safety.js";
import type { FileOption, LookupOptions, SourceListing } from "./types.js";

/**
 * A plain HTTPS link to one .gguf or .safetensors file, with an optional expected SHA-256.
 * The SHA-256 is always computed while downloading; when one was given, the file is refused
 * unless it matches. The content is checked like any other weights file before installing.
 */

const HOST = /^[A-Za-z0-9.-]+$/;

/** Refuse links that are not https, carry credentials, or point at this machine or the local network. */
export function parseDirectLink(input: string): URL {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    throw new Error("Paste a full link starting with https://");
  }
  if (u.protocol !== "https:") throw new Error("Only https:// links are supported.");
  if (u.username || u.password) throw new Error("Links with a user name or password aren't supported.");
  const host = u.hostname.toLowerCase();
  // The URL parser has already turned 2130706433, 0x7f000001, 127.1 and 0177.0.0.1 into dotted addresses.
  if (!HOST.test(host) || host === "localhost" || /\.(local|localhost|internal|lan|home|intranet)$/.test(host) || /^\d+\.\d+\.\d+\.\d+$/.test(host) || /^[0-9.]+$/.test(host) || /^0x[0-9a-f]+$/.test(host)) {
    throw new Error("Use a link to a public website (by name), not an IP address or a local machine.");
  }
  return u;
}

/**
 * The host check for a pasted link and each of its redirects. On with the real network; with an
 * injected fetch (tests) only when a resolver is injected too.
 */
export function directLinkGuard(opts: { fetchImpl?: FetchImpl; resolveHost?: (host: string) => Promise<string[]> }): ((url: URL) => Promise<void>) | undefined {
  if (opts.resolveHost) return publicHostGuard(opts.resolveHost);
  return opts.fetchImpl ? undefined : publicHostGuard(systemResolve);
}

/** The file name a link points at (last path segment), checked against the policy. */
export function linkFileName(u: URL): string {
  const last = decodeURIComponent(u.pathname.split("/").filter(Boolean).at(-1) ?? "");
  const c = classifyFile(last);
  if (!c.ok) throw new Error(c.kind === "pickle" || c.kind === "code" ? `Refusing this file. ${c.reason}` : "The link must point at a .gguf or .safetensors file.");
  if (c.role !== "weights") throw new Error("The link must point at a .gguf or .safetensors file.");
  return last;
}

export async function lookupDirectLink(input: string, opts: LookupOptions = {}): Promise<SourceListing> {
  const u = parseDirectLink(input);
  const fileName = linkFileName(u);
  const sha = opts.sha256?.trim().toLowerCase().replace(/^sha256:/, "") || null;
  if (sha && !/^[0-9a-f]{64}$/.test(sha)) throw new Error("The expected SHA-256 should be 64 hexadecimal characters.");
  const fetchImpl: FetchImpl = opts.fetchImpl ?? fetch;
  const guard = directLinkGuard(opts);
  // Resolve the name first: one that leads to this machine or a private network is refused here, before anything is fetched.
  if (guard) await guard(u);
  // Learn the size without downloading (HEAD; some servers only answer a ranged GET).
  let size: number | null = null;
  const head = await fetchFollow(u.href, { method: "HEAD", signal: opts.signal ?? AbortSignal.timeout(20_000), guard }, fetchImpl).catch((err) => {
    if (err instanceof PrivateHostError) throw err; // a redirect to a private address
    return null;
  });
  if (head?.ok) {
    const len = Number(head.headers.get("x-linked-size") ?? head.headers.get("content-length") ?? NaN);
    if (Number.isSafeInteger(len) && len > 0) size = len;
  } else if (head && (head.status === 404 || head.status === 410)) {
    throw new Error("Nothing was found at that link.");
  }
  const c = classifyFile(fileName);
  const format = c.ok && c.mediaType === MEDIA_SAFETENSORS ? "safetensors" : "gguf";
  const stem = fileName.replace(/\.(gguf|safetensors)$/i, "");
  const option: FileOption = {
    kind: "file",
    id: "file",
    label: fileName,
    format,
    installName: ggufModelName(stem),
    files: [{ path: fileName, size, sha256: sha, url: u.href, role: "weights", mediaType: c.ok ? c.mediaType : MEDIA_SAFETENSORS }],
    size,
    targets: format === "gguf" ? ["ollama", "folder"] : ["folder"],
  };
  return {
    source: "url",
    repo: u.href,
    revision: "",
    pinned: sha ?? "",
    options: [option],
    refused: [],
    incomplete: [],
  };
}
