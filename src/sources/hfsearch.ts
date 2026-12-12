import { HF_ORIGIN, hfAuthHeaders, parseHfRef, type FetchImpl, type HfRef } from "../hf.js";
import type { GgufOption } from "./types.js";

/**
 * Finding a model on Hugging Face without knowing its exact name. Checked against the live API:
 *   GET /api/models?search=<q>&sort=downloads|trendingScore&direction=-1&limit=<n>
 *       &filter=gguf|safetensors&expand[]=downloads&expand[]=likes&expand[]=lastModified
 *       &expand[]=gated&expand[]=tags&expand[]=author&expand[]=pipeline_tag
 *   → [{ id, author, downloads, likes, lastModified, gated: false | "auto" | "manual", tags: [...] }]
 * The format a repo offers shows up in its tags ("gguf", "safetensors").
 */

export type HfSearchFormat = "gguf" | "safetensors" | "any";
export type HfSearchSort = "downloads" | "trending";

export interface HfSearchQuery {
  query: string;
  format?: HfSearchFormat;
  sort?: HfSearchSort;
  limit?: number;
}

export interface HfSearchResult {
  id: string;
  author: string;
  /** A well-known lab or quantizer. */
  official: boolean;
  downloads: number;
  likes: number;
  lastModified: string | null;
  /** Needs a login and licence approval on huggingface.co. */
  gated: boolean;
  formats: Array<"gguf" | "safetensors">;
  pipeline: string | null;
}

/** Labs and well-known quantizers (lower-case). */
export const OFFICIAL_ORGS = new Set(
  [
    "Qwen", "meta-llama", "google", "mistralai", "deepseek-ai", "microsoft", "nvidia", "openai", "ibm-granite", "allenai",
    "HuggingFaceTB", "tiiuae", "CohereForAI", "CohereLabs", "01-ai", "THUDM", "zai-org", "moonshotai", "MiniMaxAI", "apple",
    "stabilityai", "black-forest-labs", "bartowski", "unsloth", "lmstudio-community", "ggml-org", "TheBloke", "mlx-community",
    "NousResearch", "openbmb", "internlm", "baidu", "tencent", "LiquidAI", "ai21labs", "Salesforce",
  ].map((s) => s.toLowerCase()),
);

export function isOfficialOrg(author: string): boolean {
  return OFFICIAL_ORGS.has(author.toLowerCase());
}

export function hfSearchUrl(q: HfSearchQuery): string {
  const p = new URLSearchParams();
  const text = q.query.trim();
  if (text) p.set("search", text.slice(0, 100));
  p.set("sort", q.sort === "trending" ? "trendingScore" : "downloads");
  p.set("direction", "-1");
  p.set("limit", String(Math.min(50, Math.max(1, q.limit ?? 20))));
  if (q.format && q.format !== "any") p.set("filter", q.format);
  for (const e of ["downloads", "likes", "lastModified", "gated", "tags", "author", "pipeline_tag"]) p.append("expand[]", e);
  return `${HF_ORIGIN}/api/models?${p.toString()}`;
}

export function parseHfSearch(json: unknown): HfSearchResult[] {
  if (!Array.isArray(json)) throw new Error("Unexpected answer from Hugging Face.");
  const out: HfSearchResult[] = [];
  for (const m of json as Array<Record<string, unknown>>) {
    const id = typeof m?.id === "string" ? m.id : null;
    if (!id || !/^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(id)) continue;
    const tags = Array.isArray(m.tags) ? m.tags.filter((t): t is string => typeof t === "string") : [];
    const author = typeof m.author === "string" ? m.author : id.split("/")[0]!;
    out.push({
      id,
      author,
      official: isOfficialOrg(author),
      downloads: typeof m.downloads === "number" ? m.downloads : 0,
      likes: typeof m.likes === "number" ? m.likes : 0,
      lastModified: typeof m.lastModified === "string" ? m.lastModified : null,
      gated: m.gated === "auto" || m.gated === "manual" || m.gated === true,
      formats: (["gguf", "safetensors"] as const).filter((f) => tags.includes(f)),
      pipeline: typeof m.pipeline_tag === "string" ? m.pipeline_tag : null,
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
  return parseHfSearch(await res.json());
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
    if (f === "too-big") hint = "Too big for this Mac's memory.";
    else if (recommended) hint = f === "unknown" ? "A good balance of size and quality." : "Good balance of quality and speed; fits in your memory.";
    else if (quantRank(o.quant) < pickRank) hint = "Smaller and faster, lower quality.";
    else if (quantRank(o.quant) > pickRank) hint = f === "tight" ? "Better quality, but it will barely fit." : "Better quality, larger and slower.";
    else hint = f === "tight" ? "Will barely fit in your memory." : "Fits in your memory.";
    return { id: o.id, group: quantGroup(o.quant), fit: f, hint, recommended };
  });
}
