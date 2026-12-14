import { HF_ORIGIN, hfAuthHeaders, parseHfRef, type FetchImpl, type HfRef } from "../hf.js";
import { isKnownOrg, isLabOrg, lookalikeOrg } from "../lookalike.js";
import { baseModelOf, sourceStanding, type SourceStanding } from "../standing.js";
import type { GgufOption } from "./types.js";

/**
 * Finding a model on Hugging Face without knowing its exact name. Checked against the live API:
 *   GET /api/models?search=<q>&sort=downloads|trendingScore|likes|createdAt|lastModified&direction=-1&limit=<n>
 *       &filter=gguf|safetensors&expand[]=downloads&expand[]=likes&expand[]=lastModified
 *       &expand[]=gated&expand[]=tags&expand[]=author&expand[]=pipeline_tag
 *       &expand[]=gguf&expand[]=safetensors
 *   → [{ id, author, downloads, likes, lastModified, gated: false | "auto" | "manual", tags: [...],
 *        gguf?: { total: <parameters>, … }, safetensors?: { total, parameters: { BF16: n, … } } }]
 * The format a repo offers shows up in its tags ("gguf", "safetensors"). The parameter counts
 * let the list show a size before the repo is opened.
 */

export type HfSearchFormat = "gguf" | "safetensors" | "any";
/** "created" is newest first; "updated" is most recently changed first. */
export type HfSearchSort = "downloads" | "trending" | "likes" | "created" | "updated";

const HF_SORT: Record<HfSearchSort, string> = { downloads: "downloads", trending: "trendingScore", likes: "likes", created: "createdAt", updated: "lastModified" };

export interface HfSearchQuery {
  query: string;
  format?: HfSearchFormat;
  sort?: HfSearchSort;
  limit?: number;
}

export interface HfSearchResult {
  id: string;
  author: string;
  /** The account is a lab's own (not a converter's). */
  official: boolean;
  /** Original, variant or unofficial (standing.ts), from the account and the base model the repository declares. */
  standing: SourceStanding;
  /** The well-known org this author's name imitates, if any. */
  lookalikeOf?: string;
  downloads: number;
  likes: number;
  lastModified: string | null;
  /** Needs a login and licence approval on huggingface.co. */
  gated: boolean;
  formats: Array<"gguf" | "safetensors">;
  pipeline: string | null;
  /** Number of model parameters, when Hugging Face knows it. */
  params: number | null;
  /**
   * Rough download size: for GGUF repos, the common Q4_K_M quantization (about 4.85 bits per
   * parameter); for safetensors, the weights at their stored precision. Null when unknown.
   */
  sizeBytes: number | null;
  sizeBasis: "q4" | "weights" | null;
}

/** Bits per parameter of Q4_K_M, the usual default quantization. */
export const Q4_BITS_PER_PARAM = 4.85;

const DTYPE_BYTES: Record<string, number> = { F64: 8, F32: 4, BF16: 2, F16: 2, F8_E4M3: 1, F8_E5M2: 1, I64: 8, I32: 4, I16: 2, I8: 1, U8: 1, BOOL: 1 };

/** Parameter count and estimated size from the search answer's `gguf` / `safetensors` fields. */
export function estimateSize(
  m: Record<string, unknown>,
  formats: Array<"gguf" | "safetensors">,
  prefer: HfSearchFormat = "any",
): Pick<HfSearchResult, "params" | "sizeBytes" | "sizeBasis"> {
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
  const gguf = (m.gguf ?? null) as Record<string, unknown> | null;
  const st = (m.safetensors ?? null) as Record<string, unknown> | null;
  // Hugging Face reads one GGUF file per repo; sometimes that's a small vision projector, not the model.
  const rawGgufParams = num(gguf?.total);
  const ggufParams = rawGgufParams && rawGgufParams >= MIN_MODEL_PARAMS ? rawGgufParams : null;
  const stParamsFirst = prefer === "safetensors" && num(st?.total);
  if (ggufParams && !stParamsFirst && (formats.includes("gguf") || !st)) {
    return { params: ggufParams, sizeBytes: Math.round((ggufParams * Q4_BITS_PER_PARAM) / 8), sizeBasis: "q4" };
  }
  const stParams = num(st?.total);
  if (stParams) {
    const byType = (st?.parameters ?? {}) as Record<string, unknown>;
    let bytes = 0;
    for (const [dtype, count] of Object.entries(byType)) bytes += (num(count) ?? 0) * (DTYPE_BYTES[dtype.toUpperCase()] ?? 2);
    return { params: stParams, sizeBytes: Math.round(bytes || stParams * 2), sizeBasis: "weights" };
  }
  return { params: null, sizeBytes: null, sizeBasis: null };
}

/** Below this, a GGUF parameter count is almost certainly a projector or adapter file, not the model. */
export const MIN_MODEL_PARAMS = 100_000_000;

/** A lab's own account (the lists are in lookalike.ts). */
export function isOfficialOrg(author: string): boolean {
  return isLabOrg(author);
}

/** A lab or a well-known converter: tried first when looking for a file's source. */
export function isWellKnownOrg(author: string): boolean {
  return isKnownOrg(author);
}

export function hfSearchUrl(q: HfSearchQuery): string {
  const p = new URLSearchParams();
  const text = q.query.trim();
  if (text) p.set("search", text.slice(0, 100));
  p.set("sort", HF_SORT[q.sort ?? "downloads"] ?? "downloads");
  p.set("direction", "-1");
  p.set("limit", String(Math.min(50, Math.max(1, q.limit ?? 20))));
  if (q.format && q.format !== "any") p.set("filter", q.format);
  for (const e of ["downloads", "likes", "lastModified", "gated", "tags", "author", "pipeline_tag", "gguf", "safetensors"]) p.append("expand[]", e);
  return `${HF_ORIGIN}/api/models?${p.toString()}`;
}

export function parseHfSearch(json: unknown, prefer: HfSearchFormat = "any"): HfSearchResult[] {
  if (!Array.isArray(json)) throw new Error("Unexpected answer from Hugging Face.");
  const out: HfSearchResult[] = [];
  for (const m of json as Array<Record<string, unknown>>) {
    const id = typeof m?.id === "string" ? m.id : null;
    if (!id || !/^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(id)) continue;
    const tags = Array.isArray(m.tags) ? m.tags.filter((t): t is string => typeof t === "string") : [];
    const author = typeof m.author === "string" ? m.author : id.split("/")[0]!;
    const formats = (["gguf", "safetensors"] as const).filter((f) => tags.includes(f));
    out.push({
      id,
      author,
      official: isOfficialOrg(author),
      standing: sourceStanding({ source: "huggingface", repo: id }, baseModelOf({ tags })),
      ...(lookalikeOrg(author) ? { lookalikeOf: lookalikeOrg(author)! } : {}),
      downloads: typeof m.downloads === "number" ? m.downloads : 0,
      likes: typeof m.likes === "number" ? m.likes : 0,
      lastModified: typeof m.lastModified === "string" ? m.lastModified : null,
      gated: m.gated === "auto" || m.gated === "manual" || m.gated === true,
      formats,
      pipeline: typeof m.pipeline_tag === "string" ? m.pipeline_tag : null,
      ...estimateSize(m, formats, prefer),
    });
  }
  return out;
}

export async function searchHf(q: HfSearchQuery, opts: { fetchImpl?: FetchImpl; signal?: AbortSignal; token?: string } = {}): Promise<HfSearchResult[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(hfSearchUrl(q), { headers: { accept: "application/json", ...hfAuthHeaders(opts.token) }, signal: opts.signal ?? AbortSignal.timeout(15_000) });
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    throw new Error("Couldn't reach Hugging Face. Check your internet connection.");
  }
  if (res.status === 429) throw new Error("Hugging Face is limiting how often we can search. Wait a minute and try again (adding a Hugging Face token in Settings raises the limit).");
  if (!res.ok) throw new Error(`Hugging Face search answered ${res.status}.`);
  return parseHfSearch(await res.json(), q.format ?? "any");
}

/**
 * Is this a model reference (repo id, huggingface.co / hf.co link, file link with ?revision)
 * rather than search words? Returns the parsed reference, or null for a search.
 */
export function hfRefFromPaste(input: string): HfRef | null {
  const s = input.trim();
  if (!s || /\s/.test(s)) return null;
  const looksLikeLink = /^(https?:\/\/)?(www\.)?(huggingface\.co|hf\.co)\//i.test(s) || /^hf:/i.test(s);
  const looksLikeId = /^[A-Za-z0-9][\w.-]*\/[\w.-]+(@[\w.\-/]+)?$/.test(s);
  if (!looksLikeLink && !looksLikeId) return null;
  try {
    return parseHfRef(s.replace(/^hf:/i, ""));
  } catch {
    return null;
  }
}

// ── Picking a GGUF variant ───────────────────────────────────────────────────

export type FitLevel = "fits" | "tight" | "too-big" | "unknown";

export interface VariantAdvice {
  id: string;
  /** Quant family label for grouping ("Q4", "Q8", "F16", "IQ3", …). */
  group: string;
  fit: FitLevel;
  hint: string;
  recommended: boolean;
}

/** Rough quality order of quantization labels (higher is better quality, bigger). */
export function quantRank(quant: string | null): number {
  if (!quant) return 50;
  const q = quant.toUpperCase();
  if (/^(F32|FP32)/.test(q)) return 100;
  if (/^(F16|FP16|BF16)/.test(q)) return 90;
  const m = /^I?Q(\d)/.exec(q);
  if (m) return Number(m[1]) * 10 + (q.startsWith("IQ") ? -2 : 0) + (/_L$/.test(q) ? 2 : /_M$/.test(q) ? 1 : 0);
  return 50;
}

export function quantGroup(quant: string | null): string {
  if (!quant) return "Other";
  const q = quant.toUpperCase();
  if (/^(F32|F16|BF16|FP16|FP32)/.test(q)) return "Full precision";
  const m = /^(I?Q\d)/.exec(q);
  return m ? m[1]! : "Other";
}

/**
 * Pick a sensible default and say in plain words what each choice means. A model needs about
 * its file size in memory plus room for context: anything under 75% of this machine's memory
 * "fits". Q4_K_M is the default when it fits; otherwise the largest that fits.
 */
export function adviseGguf(options: GgufOption[], memoryBytes: number | null): VariantAdvice[] {
  const budget = memoryBytes ? memoryBytes * 0.75 : null;
  const fit = (size: number | null): FitLevel => (budget === null || size === null ? "unknown" : size <= budget ? (size <= budget * 0.8 ? "fits" : "tight") : "too-big");
  const fitting = options.filter((o) => fit(o.size) !== "too-big");
  const q4km = fitting.filter((o) => o.quant?.toUpperCase() === "Q4_K_M").sort((a, b) => (a.size ?? 0) - (b.size ?? 0))[0];
  const largest = [...fitting].filter((o) => quantRank(o.quant) <= 90).sort((a, b) => (b.size ?? 0) - (a.size ?? 0))[0];
  const pick = q4km ?? largest ?? [...options].sort((a, b) => (a.size ?? 0) - (b.size ?? 0))[0];
  const pickRank = pick ? quantRank(pick.quant) : 0;
  return options.map((o) => {
    const f = fit(o.size);
    const recommended = o === pick;
    let hint: string;
    if (f === "too-big") hint = "Too big to run here: not enough memory. You can still download it and share it.";
    else if (recommended) hint = f === "unknown" ? "A good balance of size and quality." : "Good balance of quality and speed; fits in your memory.";
    else if (quantRank(o.quant) < pickRank) hint = "Smaller and faster, lower quality.";
    else if (quantRank(o.quant) > pickRank) hint = f === "tight" ? "Better quality, but it will barely fit." : "Better quality, larger and slower.";
    else hint = f === "tight" ? "Will barely fit in your memory." : "Fits in your memory.";
    return { id: o.id, group: quantGroup(o.quant), fit: f, hint, recommended };
  });
}
