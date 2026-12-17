import { createHash } from "node:crypto";
import { httpDownloadLimiter } from "./throttle.js";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { SHA256_HEX } from "./hash.js";

/**
 * Verified HTTPS downloads, shared by every source (Hugging Face, ModelScope, the Ollama
 * library, a plain link, and the upstream fallback when peers are missing).
 *
 * A file lands in `<dir>/sha256-<hex>` only once its bytes match: the expected SHA-256 when
 * the source gives one, or a git blob id (Hugging Face's small, non-LFS files), and always
 * the expected size. Interrupted downloads resume from `<…>.part`. Redirects are followed by
 * hand so a token sent to the source is never forwarded to the CDN it redirects to.
 */

export type FetchImpl = typeof fetch;

export class DownloadError extends Error {
  /** Gave up on a connection that kept failing: worth resuming later, when the network or server is back. */
  retryable = false;
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export interface RemoteFile {
  url: string;
  /** Expected size in bytes, or null when the source doesn't say (a plain link). */
  size: number | null;
  /** Expected SHA-256 (lowercase hex), or null to compute it. */
  sha256: string | null;
  /** Git blob id (sha1 of "blob <size>\0" + content), checked when given. Needs `size`. */
  gitOid?: string | null;
  /** Shown in messages. */
  name: string;
}

export interface DownloadOptions {
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
  /** Extra request headers (e.g. a token). Sent only to `authOrigin`, never across a redirect to another host. */
  headers?: Record<string, string>;
  authOrigin?: string;
  /** Who we downloaded from, for messages ("Hugging Face"). */
  label?: string;
  /** What to tell the user on 401/403. */
  authHint?: string;
  /** What the fingerprint was expected to match, for the refusal message (default: "<label>'s"). */
  expected?: string;
  /** Bytes of this file downloaded so far (including resumed bytes). */
  onProgress?: (downloaded: number, total: number) => void;
  /** Refuse anything larger (only matters when the size is unknown). Default 100 GiB. */
  maxBytes?: number;
  /** Checked for the link and for every redirect before it is opened (src/netguard.ts): throws to refuse a host. */
  guard?: (url: URL) => Promise<void>;
  /** Tries in a row without new bytes before giving up (default DOWNLOAD_ATTEMPTS). */
  attempts?: number;
  /** First wait between tries, doubling each time (default 1 s, at most 30 s). */
  retryDelayMs?: number;
  /** Drop and reopen a connection that sends nothing for this long (default IDLE_TIMEOUT_MS). */
  idleMs?: number;
  /** While the network is down (no DNS, no route), keep waiting for it this long before counting tries (default OFFLINE_WAIT_MS). */
  offlineMs?: number;
}

/** The ceiling for a download whose size the server doesn't state. */
export const UNKNOWN_SIZE_MAX_BYTES = 100 * 1024 ** 3;

export interface Downloaded {
  path: string;
  sha256: string;
  size: number;
}

const MAX_REDIRECTS = 8;

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

const CERT_ERRORS = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "CERT_UNTRUSTED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

/**
 * Turn Node's bare "fetch failed" into something a person can act on. A certificate that isn't
 * genuine almost always means the network is intercepting or blocking that host (some ISPs
 * block whole Cloudflare ranges this way); the download is refused, never retried insecurely.
 */
export function networkError(err: unknown, host: string): Error {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (e?.name === "AbortError" || e?.name === "TimeoutError") return err as Error;
  const code = e?.cause?.code ?? "";
  if (CERT_ERRORS.has(code)) {
    return new DownloadError(
      `Your network is intercepting the secure connection to ${host} (it answered with a certificate that isn't genuine), so the download was stopped. This is usually an internet provider or network block. Try another network or a VPN, or get the model from other people in the Catalog.`,
    );
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new DownloadError(`Couldn't find ${host}. Check your internet connection.`);
  if (code === "ECONNREFUSED" || code === "ECONNRESET" || code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "UND_ERR_SOCKET") {
    return new DownloadError(`The connection to ${host} failed (${code}). It may be blocked on this network, or temporarily down; try again, or use another network.`);
  }
  const detail = code || e?.cause?.message || (e?.message && e.message !== "fetch failed" ? e.message : "");
  return new DownloadError(`Couldn't reach ${host}${detail ? ` (${detail})` : ""}.`);
}

/** GET with manual redirects: https only after the first hop, and auth headers only for their origin. */
export async function fetchFollow(
  url: string,
  init: { headers?: Record<string, string>; authOrigin?: string; signal?: AbortSignal; method?: string; guard?: (url: URL) => Promise<void> },
  fetchImpl: FetchImpl,
): Promise<Response> {
  let current = url;
  const auth = init.headers ?? {};
  const authOrigin = init.authOrigin ?? originOf(url);
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(auth)) if (!/^(authorization|cookie)$/i.test(k)) base[k] = v;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const u = new URL(current);
    if (u.protocol !== "https:" && !(hop === 0 && u.protocol === "http:" && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname))) {
      throw new DownloadError(`Refusing to download over an insecure connection (${u.protocol}//${u.host}).`);
    }
    // The host is checked on every hop: a public link may redirect to a private address.
    if (init.guard) await init.guard(u);
    const headers = u.origin === authOrigin ? auth : base;
    let res: Response;
    try {
      res = await fetchImpl(current, { method: init.method ?? "GET", headers, redirect: "manual", signal: init.signal });
    } catch (err) {
      if (init.signal?.aborted) throw err; // cancelled or timed out: keep the original reason
      throw networkError(err, u.host);
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      await res.body?.cancel().catch(() => undefined);
      current = new URL(res.headers.get("location")!, current).href;
      continue;
    }
    return res;
  }
  throw new DownloadError("Too many redirects.");
}

async function hashInto(path: string, hashes: Array<ReturnType<typeof createHash>>): Promise<number> {
  let n = 0;
  for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 })) {
    for (const h of hashes) h.update(chunk as Buffer);
    n += (chunk as Buffer).length;
  }
  return n;
}

function gitHasher(size: number) {
  return createHash("sha1").update(`blob ${size}\0`);
}

/** Git blob id of a buffer (what Hugging Face's tree API reports as `oid` for non-LFS files). */
export function gitBlobOid(buf: Buffer): string {
  return gitHasher(buf.length).update(buf).digest("hex");
}

/** Download one file into `<dir>/sha256-<hex>`, resuming and verifying. */
export async function downloadVerified(file: RemoteFile, dir: string, opts: DownloadOptions = {}): Promise<Downloaded> {
  if (file.sha256 !== null && !SHA256_HEX.test(file.sha256)) throw new DownloadError("bad download request (sha256)");
  if (file.size !== null && (!Number.isSafeInteger(file.size) || file.size < 0)) throw new DownloadError("bad download request (size)");
  if (file.gitOid && (!/^[0-9a-f]{40}$/.test(file.gitOid) || file.size === null)) throw new DownloadError("bad download request (git id)");
  const fetchImpl = opts.fetchImpl ?? fetch;
  const label = opts.label ?? "the source";
  const maxBytes = file.size ?? opts.maxBytes ?? UNKNOWN_SIZE_MAX_BYTES;
  await mkdir(dir, { recursive: true });

  // Already complete?
  if (file.sha256) {
    const final = join(dir, `sha256-${file.sha256}`);
    const st = await stat(final).catch(() => null);
    if (st && (file.size === null || st.size === file.size)) {
      const h = createHash("sha256");
      await hashInto(final, [h]);
      if (h.digest("hex") === file.sha256) {
        opts.onProgress?.(st.size, st.size);
        return { path: final, sha256: file.sha256, size: st.size };
      }
      await unlink(final);
    }
  }

  const partName = file.sha256 ? `sha256-${file.sha256}.part` : `url-${createHash("sha256").update(file.url).digest("hex").slice(0, 32)}.part`;
  const part = join(dir, partName);
  let sha = createHash("sha256");
  let git = file.gitOid ? gitHasher(file.size!) : null;
  let have = (await stat(part).catch(() => null))?.size ?? 0;
  if (have > maxBytes) {
    await unlink(part);
    have = 0;
  }
  if (have > 0) have = await hashInto(part, git ? [sha, git] : [sha]);

  const total0 = file.size;
  let total = file.size ?? 0;
  let downloaded = have;
  let failures = 0;
  let offlineSince: number | null = null;
  // A connection that drops or goes quiet partway is normal over hours of downloading: carry on
  // from the bytes already written instead of failing the whole model. Only giving up after
  // several tries in a row that brought nothing new.
  for (;;) {
    opts.signal?.throwIfAborted();
    const before = downloaded;
    try {
      await attempt();
      break;
    } catch (err) {
      if (opts.signal?.aborted) throw opts.signal.reason ?? err;
      if (!isTransient(err)) throw err;
      // No network at all (Wi-Fi gone, a router restarting, a computer waking up): wait for it to
      // come back rather than use up the tries in the first half minute.
      if (isOffline(err)) {
        offlineSince ??= Date.now();
        if (Date.now() - offlineSince < (opts.offlineMs ?? OFFLINE_WAIT_MS)) {
          await delay(opts.retryDelayMs ?? 15_000, opts.signal);
          continue;
        }
      } else offlineSince = null;
      failures = downloaded > before ? 1 : failures + 1;
      if (failures >= (opts.attempts ?? DOWNLOAD_ATTEMPTS)) {
        const out = err instanceof DownloadError ? err : new DownloadError(`The download stopped (${shortReason(err)}). Try again to resume.`);
        out.retryable = true;
        throw out;
      }
      const wait = Math.min(30_000, (opts.retryDelayMs ?? 1000) * 2 ** (failures - 1));
      await delay(wait, opts.signal);
    }
  }

  /** One request, from the bytes already written onward. */
  async function attempt(): Promise<void> {
    const have = downloaded;
    const idle = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, idle.signal]) : idle.signal;
    const idleMs = opts.idleMs ?? IDLE_TIMEOUT_MS;
    let timer: NodeJS.Timeout | null = null;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    // Ends a read that is waiting on a silent connection, whatever the fetch does with the signal.
    const cut = () => void reader?.cancel(signal.reason).catch(() => undefined);
    signal.addEventListener("abort", cut, { once: true });
    const arm = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => idle.abort(new StalledError()), idleMs);
    };
    const disarm = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    try {
      const headers: Record<string, string> = { ...(opts.headers ?? {}), ...(have > 0 ? { range: `bytes=${have}-` } : {}) };
      arm();
      let res: Response;
      try {
        res = await fetchFollow(file.url, { headers, authOrigin: opts.authOrigin, signal, guard: opts.guard }, fetchImpl);
      } catch (err) {
        throw idle.signal.aborted ? idle.signal.reason : err;
      }
      disarm();
      if (res.status === 401 || res.status === 403) throw new DownloadError(opts.authHint ?? `${label} refused the download (it may need a login).`, res.status);
      if (res.status === 416 && file.size !== null && have === file.size) {
        await res.body?.cancel().catch(() => undefined);
        return; // Range past the end: the partial file is already complete.
      }
      if (!res.ok || !res.body) throw new DownloadError(`Download failed: ${label} answered ${res.status}.`, res.status);
      let from = have;
      if (have > 0 && res.status !== 206) {
        // The server ignored the range: start over.
        from = 0;
        sha = createHash("sha256");
        git = file.gitOid ? gitHasher(file.size!) : null;
      }
      const lengthHeader = Number(res.headers.get("content-length") ?? NaN);
      total = total0 ?? (Number.isFinite(lengthHeader) ? from + lengthHeader : 0);
      downloaded = from;
      const fh = await open(part, from > 0 ? "a" : "w");
      reader = res.body.getReader();
      try {
        for (;;) {
          arm();
          let chunk: Awaited<ReturnType<typeof reader.read>>;
          try {
            chunk = await reader.read();
          } catch (err) {
            throw signal.aborted ? signal.reason : err;
          }
          disarm();
          if (signal.aborted) throw signal.reason;
          const { done, value } = chunk;
          if (done) break;
          await httpDownloadLimiter.take(value.length, opts.signal);
          if (downloaded + value.length > maxBytes) {
            throw new DownloadError(
              file.size !== null
                ? `The download is bigger than ${label} said it would be.`
                : `The download was stopped at ${Math.round(maxBytes / 1024 ** 3)} GiB: ${label} didn't say how big the file is, and nothing that size was expected. If it really is that large, get it from a source that states its size.`,
            );
          }
          await fh.write(value);
          sha.update(value);
          git?.update(value);
          downloaded += value.length;
          opts.onProgress?.(downloaded, total || downloaded);
        }
      } finally {
        disarm();
        await reader.cancel().catch(() => undefined);
        await fh.close();
      }
      // The body ended before the expected size: the connection closed early, carry on from here.
      if (file.size !== null && downloaded < file.size) throw new EarlyEndError(downloaded, file.size);
    } finally {
      disarm();
      signal.removeEventListener("abort", cut);
    }
  }

  if (file.size !== null && downloaded !== file.size) throw new DownloadError(`The download stopped early (${downloaded} of ${file.size} bytes). Try again to resume.`);
  const actual = sha.digest("hex");
  const refuse = async () => {
    await unlink(part).catch(() => undefined);
    throw new DownloadError(`Refusing to install ${file.name}: its fingerprint doesn't match ${opts.expected ?? `${label}'s`} (deleted the download).`);
  };
  if (file.sha256 && actual !== file.sha256) await refuse();
  if (git && git.digest("hex") !== file.gitOid) await refuse();
  const final = join(dir, `sha256-${actual}`);
  if (!file.sha256 && (await stat(final).catch(() => null))?.size === downloaded) {
    await unlink(part).catch(() => undefined); // the same bytes are already here
  } else {
    await rename(part, final);
  }
  return { path: final, sha256: actual, size: downloaded };
}

/** Tries in a row that bring no new bytes before a download gives up. */
export const DOWNLOAD_ATTEMPTS = 6;
/** No bytes for this long and the connection is dropped and opened again. */
export const IDLE_TIMEOUT_MS = 60_000;
/** How long a download waits for a network that is down before it starts counting tries. */
export const OFFLINE_WAIT_MS = 10 * 60_000;

/** Is this error one a later resume can get past (the connection, not the file or a refusal)? */
export function isRetryable(err: unknown): boolean {
  return (err instanceof DownloadError && err.retryable) || isTransient(err);
}

class StalledError extends Error {
  constructor() {
    super("no data for a while");
    this.name = "StalledError";
  }
}

class EarlyEndError extends Error {
  constructor(got: number, size: number) {
    super(`the connection closed at ${got} of ${size} bytes`);
    this.name = "EarlyEndError";
  }
}

/** Worth another try: the connection dropped, went quiet, or the server is busy. Not: refusals, wrong bytes, a bad link. */
function isTransient(err: unknown): boolean {
  if (err instanceof StalledError || err instanceof EarlyEndError) return true;
  if (err instanceof DownloadError) {
    if (err.status !== undefined) return err.status === 408 || err.status === 425 || err.status === 429 || err.status >= 500;
    // networkError(): the connection itself failed (but never a certificate problem).
    return /^(The connection to |Couldn't reach |Couldn't find )/.test(err.message);
  }
  if (err instanceof TypeError) return true; // undici: "terminated", "fetch failed" mid-body
  const code = (err as { code?: string; cause?: { code?: string } })?.cause?.code ?? (err as { code?: string })?.code ?? "";
  return /^(ECONNRESET|ETIMEDOUT|EPIPE|ECONNABORTED|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|UND_ERR_)/.test(code);
}

/** The network itself is down: no name lookup, no route. */
function isOffline(err: unknown): boolean {
  if (err instanceof DownloadError) return err.status === undefined && /^(Couldn't reach |Couldn't find )/.test(err.message);
  const code = (err as { code?: string; cause?: { code?: string } })?.cause?.code ?? (err as { code?: string })?.code ?? "";
  return /^(ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ENETDOWN)$/.test(code);
}

function shortReason(err: unknown): string {
  const e = err as { message?: string; cause?: { code?: string } };
  return e?.cause?.code ?? e?.message ?? String(err);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    function abort() {
      clearTimeout(t);
      reject(signal!.reason ?? new Error("aborted"));
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}
