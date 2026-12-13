import { open } from "node:fs/promises";
import { fetchFollow, type FetchImpl } from "./download.js";
import { GgufTruncatedError, isProjector, parseGgufBuffer, type GgufInfo } from "./gguf.js";

/**
 * Before a big GGUF download: is it a usable model? A split model is only usable with every
 * part, and a file's header says which part it is (split.no, 0-based, and split.count), even
 * when its name doesn't. A repo can list part 1 of 2 without part 2, or a single file whose
 * header says "part 2 of 2", and the download would only fail at the end, 20 GB later. So the
 * start of each weights file is fetched first (an HTTP range request, or the first torrent
 * pieces) and checked against the set being downloaded. LoRA adapters and vision projectors
 * picked as the model are refused the same way.
 *
 * Cheap: the metadata comes first in a GGUF. Most files answer within the first 512 KB; the
 * first part of a split set carries its split keys after the vocabulary, a few MB in for large
 * vocabularies, so the prefix grows 512 KB → 4 MB → 16 MB → 48 MB and stops as soon as the
 * metadata is complete (the tensor index is never needed). When the header can't be read (no
 * network, a server that won't answer, a header past 48 MB) the check steps aside and the
 * download goes ahead; the install still checks the finished files.
 */

export const GGUF_CHECK_STEPS = [512 * 1024, 4 * 1024 * 1024, 16 * 1024 * 1024, 48 * 1024 * 1024];

/** Returns the first `bytes` bytes of a file (fewer only at its end). */
export type PrefixFetcher = (bytes: number) => Promise<Buffer>;

export interface GgufCheckFile {
  /** Shown in messages: the file name. */
  name: string;
  /** Full size, or null when unknown. */
  size: number | null;
  prefix: PrefixFetcher;
}

/** The download was refused before it started; the message says why, in plain words. */
export class UnusableGgufError extends Error {}

/** Read a GGUF's metadata from a growing prefix. Throws GgufTruncatedError past the last step. */
export async function ggufMetadataFromPrefix(size: number | null, prefix: PrefixFetcher, steps = GGUF_CHECK_STEPS): Promise<GgufInfo> {
  const total = size ?? Number.MAX_SAFE_INTEGER;
  for (const step of steps) {
    const want = Math.min(total, step);
    const buf = await prefix(want);
    try {
      return await parseGgufBuffer(buf, Math.max(total, buf.length), { metadataOnly: true });
    } catch (err) {
      if (!(err instanceof GgufTruncatedError)) throw err;
      if (buf.length < want || want >= total) throw err;
    }
  }
  throw new GgufTruncatedError();
}

/**
 * An HTTP prefix reader: each call asks only for the bytes it doesn't have yet (Range), and
 * copes with a server that ignores Range by reading just what it needs from the start and
 * cancelling the rest. The token, if any, only goes to `authOrigin` (fetchFollow drops it on a
 * redirect to another host). Not throttled by the download limit: it's a few MB at most.
 */
export function httpPrefix(url: string, opts: { fetchImpl?: FetchImpl; headers?: Record<string, string>; authOrigin?: string; timeoutMs?: number; guard?: (url: URL) => Promise<void> } = {}): PrefixFetcher {
  const fetchImpl = opts.fetchImpl ?? fetch;
  let have: Buffer = Buffer.alloc(0);
  let ended = false;
  return async (bytes) => {
    if (bytes <= have.length || ended) return have.subarray(0, bytes);
    const from = have.length;
    const res = await fetchFollow(url, { headers: { ...opts.headers, range: `bytes=${from}-${bytes - 1}` }, authOrigin: opts.authOrigin, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000), guard: opts.guard }, fetchImpl);
    if (res.status === 416) {
      await res.body?.cancel().catch(() => undefined);
      ended = true;
      return have;
    }
    if (res.status !== 206 && res.status !== 200) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`the server answered ${res.status}`);
    }
    // 200: the whole file from the start (Range ignored). 206: from `from`, unless it says otherwise.
    const start = res.status === 206 ? (Number(/^bytes (\d+)-/.exec(res.headers.get("content-range") ?? "")?.[1] ?? from) || 0) : 0;
    if (start !== 0 && start !== from) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error("the server sent another part of the file");
    }
    const need = bytes - start;
    const chunks: Buffer[] = [];
    let n = 0;
    const reader = res.body?.getReader();
    while (reader && n < need) {
      const { done, value } = await reader.read();
      if (done) {
        ended = n < need;
        break;
      }
      chunks.push(Buffer.from(value));
      n += value.length;
    }
    await reader?.cancel().catch(() => undefined);
    const got = Buffer.concat(chunks).subarray(0, need);
    have = start === 0 ? got : Buffer.concat([have, got]);
    return have.subarray(0, bytes);
  };
}

/** A prefix reader over a file on disk. */
export function filePrefix(path: string): PrefixFetcher {
  return async (bytes) => {
    const fh = await open(path, "r");
    try {
      const buf = Buffer.alloc(bytes);
      const { bytesRead } = await fh.read(buf, 0, bytes, 0);
      return buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  };
}

/** A prefix reader over bytes already in memory (tests, local files read elsewhere). */
export function bufferPrefix(buf: Buffer): PrefixFetcher {
  return async (bytes) => buf.subarray(0, bytes);
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/**
 * What's wrong with downloading these weights files as one model, from their headers (null:
 * the header couldn't be read; that file isn't judged). Null when nothing is wrong.
 */
export function ggufSetProblem(files: Array<{ name: string; info: GgufInfo | null }>): string | null {
  const n = files.length;
  const first = files[0];
  if (first?.info) {
    if (first.info.kind === "adapter") return `${first.name} is a LoRA adapter, not a model: it only works on top of the model it was made for.`;
    if (isProjector(first.info)) return `${first.name} is a vision projector (mmproj), not a model: it's used together with a model's weights.`;
  }
  for (let i = 0; i < n; i++) {
    const { name, info } = files[i]!;
    if (!info) continue;
    const count = info.splitCount ?? 1;
    const no = info.splitNo ?? 0;
    if (n === 1 && count > 1) {
      const others = count - 1;
      return `${name} is part ${no + 1} of ${count} of a model split into ${count} files, and the other ${plural(others, "part isn't", `${others} parts aren't`)} available here, so it can't be used on its own.`;
    }
    if (n > 1 && (info.splitCount === null || info.splitNo === null)) return `${name} doesn't say it's part of a split model, so these ${n} files don't make one model.`;
    if (n > 1 && (count !== n || no !== i)) {
      return `The parts don't belong together: ${name} says it is part ${no + 1} of ${count}, but this download has it as part ${i + 1} of ${n}.`;
    }
  }
  return null;
}

export interface GgufCheckResult {
  /** Files whose header was read and checked. */
  checked: string[];
  /** Files that couldn't be checked, with why (the download goes ahead for these). */
  skipped: Array<{ name: string; reason: string }>;
}

/**
 * Check the weights files of one GGUF model (in load order) before downloading them. Throws
 * UnusableGgufError when they can't make a usable model; otherwise says what it could check.
 */
export async function checkGgufWeights(weights: GgufCheckFile[], opts: { steps?: number[] } = {}): Promise<GgufCheckResult> {
  const result: GgufCheckResult = { checked: [], skipped: [] };
  const infos = await Promise.all(
    weights.map(async (w) => {
      try {
        const info = await ggufMetadataFromPrefix(w.size, w.prefix, opts.steps);
        result.checked.push(w.name);
        return { name: w.name, info: info as GgufInfo | null };
      } catch (err) {
        if (err instanceof GgufTruncatedError) {
          result.skipped.push({ name: w.name, reason: "its header is larger than the check reads" });
        } else if (/not a GGUF file|unsupported GGUF version|malformed|unreasonably|unknown GGUF/.test((err as Error).message)) {
          throw new UnusableGgufError(`${w.name} isn't a usable GGUF file (${(err as Error).message.replace(/^the file /, "")}). Nothing was downloaded.`);
        } else {
          result.skipped.push({ name: w.name, reason: (err as Error).message });
        }
        return { name: w.name, info: null };
      }
    }),
  );
  const problem = ggufSetProblem(infos);
  if (problem) throw new UnusableGgufError(`${problem} Nothing was downloaded.`);
  return result;
}
