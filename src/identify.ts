import type { FetchImpl } from "./hf.js";
import { SPLIT_GGUF } from "./gguf.js";
import type { Upstream } from "./manifest.js";
import { matchHfFiles } from "./provenance.js";
import { isWellKnownOrg, searchHf, type HfSearchResult } from "./sources/hfsearch.js";
import type { SourceStanding } from "./standing.js";

/**
 * Identify model files nobody vouches for: a GGUF file from anywhere (a torrent, a forum link, an
 * old disk) whose name may or may not say what it is. The name, and the name written inside the
 * file, only suggest where to look. The answer is a Hugging Face repository that holds files with
 * exactly these SHA-256 fingerprints, so a wrong or misleading name can't produce a match.
 */

/** A quantization label and whatever follows it in a file name ("-Q4_K_M", ".i1-Q5_K_S", "-f16"). */
const QUANT_TAIL = /(?:[-_.]i1)?[-_.](?:I?Q\d[0-9A-Z_]*|BF16|FP?16|FP?32|MXFP4(?:_MOE)?)(?=$|[-_.]).*$/i;
/** Names that say nothing about the model. */
const GENERIC = new Set(["model", "ggml-model", "gguf-model", "weights", "output", "unsloth", "converted", "download", "file", "untitled"]);

/** What a GGUF file says about itself (see GgufInfo). Hints for the search, never evidence. */
export interface SelfDescription {
  name?: string | null;
  basename?: string | null;
  sizeLabel?: string | null;
  baseModels?: string[];
}

/**
 * Words to search Hugging Face with, most specific first: the file name without its extension,
 * split-part suffix and quantization label; then what the file's own header says: the models it
 * was made from, its base name and size ("smollm2-135M"), its name.
 */
export function searchWords(fileName: string, self?: SelfDescription | string | null): string[] {
  const info: SelfDescription = typeof self === "string" ? { name: self } : (self ?? {});
  const out: string[] = [];
  const add = (raw: string | null | undefined) => {
    const w = (raw ?? "")
      .replace(/[^\w.\- ]+/g, " ")
      .trim()
      .replace(/\s+/g, "-")
      .replace(/^[-_.]+|[-_.]+$/g, "")
      .slice(0, 100);
    if (w.length < 3 || GENERIC.has(w.toLowerCase()) || out.some((x) => x.toLowerCase() === w.toLowerCase())) return;
    out.push(w);
  };
  const base = fileName.replace(/^.*[\\/]/, "");
  const split = SPLIT_GGUF.exec(base);
  const stem = (split ? split[1]! : base.replace(/\.gguf$/i, "")).replace(/[-_.]gguf$/i, "");
  add(stem.replace(QUANT_TAIL, ""));
  // "https://huggingface.co/org/Repo-Name" → "Repo-Name"; a plain name is used as it is.
  for (const m of (info.baseModels ?? []).slice(0, 2)) add(/^https?:\/\//i.test(m) ? m.replace(/[/#?]+$/, "").split("/").pop() : m);
  if (info.basename && info.sizeLabel) add(`${info.basename}-${info.sizeLabel}`);
  add(info.name);
  return out;
}

export interface HfIdentity {
  upstream: Upstream;
  /** sha256 → what that file is called in the repository (sometimes several names for one file). */
  paths: Record<string, string[]>;
  /** The repository's account is a lab's own. */
  official: boolean;
  /** Original, variant or unofficial (standing.ts). */
  standing: SourceStanding;
  /** The well-known account this repository's account name imitates, if any. */
  lookalikeOf: string | null;
}

export interface IdentifyResult {
  found: HfIdentity | null;
  /** Repositories whose fingerprints were compared. */
  compared: number;
  /** Hugging Face answered at least one request. False: nothing could be checked. */
  reached: boolean;
  /** Hugging Face asked us to slow down before the search was finished. */
  limited: boolean;
}

export interface IdentifyOptions {
  fetchImpl?: FetchImpl;
  hfToken?: string;
  /** Most repositories to compare in all (default 15), and for one search (default 5). */
  maxRepos?: number;
  perSearch?: number;
  timeoutMs?: number;
}

/**
 * Look for a Hugging Face repository holding exactly these files. Candidates come from searching
 * for the given words (well-known accounts first, then by downloads); each is settled by comparing
 * fingerprints, never by its name.
 */
export async function identifyOnHf(files: Array<{ sha256: string; size: number }>, words: string[], opts: IdentifyOptions = {}): Promise<IdentifyResult> {
  const out: IdentifyResult = { found: null, compared: 0, reached: false, limited: false };
  if (!files.length) return out;
  const max = opts.maxRepos ?? 15;
  const tried = new Set<string>();
  for (const query of words.slice(0, 4)) {
    let fromThis = 0;
    let hits: HfSearchResult[];
    try {
      hits = await searchHf({ query, format: "gguf", limit: 20 }, { fetchImpl: opts.fetchImpl, token: opts.hfToken, signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000) });
      out.reached = true;
    } catch (err) {
      if (/limiting/i.test((err as Error).message)) {
        out.reached = true;
        out.limited = true;
        return out;
      }
      continue;
    }
    // Stable: well-known accounts first, the search's own order (most downloaded) otherwise.
    const ordered = [...hits.filter((h) => isWellKnownOrg(h.author)), ...hits.filter((h) => !isWellKnownOrg(h.author))];
    for (const hit of ordered) {
      const key = hit.id.toLowerCase();
      if (tried.has(key)) continue;
      if (tried.size >= max) return out;
      // A misleading file name must not use up every comparison before the file's own words are searched.
      if (fromThis >= (opts.perSearch ?? 5)) break;
      fromThis++;
      tried.add(key);
      const r = await matchHfFiles(hit.id, "main", files, { fetchImpl: opts.fetchImpl, hfToken: opts.hfToken, timeoutMs: opts.timeoutMs });
      if (r.state === "limited") {
        out.limited = true;
        return out;
      }
      if (r.state === "unreachable") continue;
      out.compared++;
      if (r.state === "match") {
        out.found = { upstream: r.upstream, paths: r.paths, official: hit.official, standing: hit.standing, lookalikeOf: hit.lookalikeOf ?? null };
        return out;
      }
    }
  }
  return out;
}

/** Do two file names differ in more than letter case? Folders are ignored. */
export function namesDiffer(a: string, b: string): boolean {
  const base = (s: string) => s.replace(/^.*[\\/]/, "").toLowerCase();
  return base(a) !== base(b);
}
