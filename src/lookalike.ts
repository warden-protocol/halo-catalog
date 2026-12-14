/**
 * Look-alike names. A fake model is most convincing under a name one or two characters away
 * from a real one ("meta-IIama", "bartowsky", "Qwen2.5-lnstruct"), with letters that look the
 * same (I and l, 0 and o, rn and m, a Cyrillic "о" for a Latin "o"), under a well-known org's
 * name with something added ("Qwen-GGUF", "meta-llama-official"), or with characters that hide
 * or reorder text. This flags names and upstream orgs that read like a well-known lab,
 * quantizer or model family without being it. It only warns; nothing is hidden.
 *
 * The catalog page runs the same rules in the browser (LOOKALIKE_PAGE_JS in indexer/page.ts,
 * built from the lists below and checked against this file by the tests).
 */

/**
 * Accounts on Hugging Face run by the lab that makes the models published there, each with a page
 * the lab itself controls that links to the account (checked December 2026). Only these can be the
 * "original" of a model. To add one, add the page that proves it.
 */
export const LAB_SOURCES: Record<string, string> = {
  Qwen: "https://github.com/QwenLM/Qwen3",
  "Alibaba-NLP": "https://github.com/Alibaba-NLP/DeepResearch",
  "meta-llama": "https://github.com/meta-llama/llama-models",
  facebook: "https://github.com/facebookresearch/dinov3",
  google: "https://gemma.ai/get-started/",
  mistralai: "https://github.com/mistralai/mistral-inference",
  "deepseek-ai": "https://github.com/deepseek-ai/DeepSeek-V3",
  microsoft: "https://github.com/microsoft/PhiCookBook",
  nvidia: "https://github.com/NVIDIA/personaplex",
  openai: "https://github.com/openai/gpt-oss",
  "ibm-granite": "https://github.com/ibm-granite/granite-code-models",
  allenai: "https://github.com/allenai/olmocr",
  HuggingFaceTB: "https://github.com/huggingface/smollm",
  tiiuae: "https://falconllm.tii.ae/falcon-models.html",
  CohereForAI: "https://docs.cohere.com/docs/aya",
  CohereLabs: "https://cohere.com/research/aya",
  "01-ai": "https://github.com/01-ai/Yi",
  THUDM: "https://github.com/zai-org/CogVideo",
  "zai-org": "https://github.com/zai-org/GLM-4.5",
  moonshotai: "https://github.com/MoonshotAI/Kimi-K2",
  MiniMaxAI: "https://github.com/MiniMax-AI/MiniMax-M1",
  apple: "https://github.com/apple/ml-mobileclip",
  stabilityai: "https://github.com/Stability-AI/sd3.5",
  "black-forest-labs": "https://github.com/black-forest-labs/flux",
  NousResearch: "https://nousresearch.com/llms.txt",
  openbmb: "https://github.com/OpenBMB/MiniCPM-o",
  internlm: "https://github.com/InternLM/InternLM",
  baidu: "https://github.com/PaddlePaddle/ERNIE",
  tencent: "https://github.com/Tencent-Hunyuan/HunyuanVideo",
  LiquidAI: "https://docs.liquid.ai/lfm/getting-started/welcome",
  ai21labs: "https://www.ai21.com/blog/announcing-jamba/",
  Salesforce: "https://github.com/salesforce/CodeT5",
  intel: "https://github.com/intel/auto-round",
  amazon: "https://github.com/amazon-science/chronos-forecasting",
  "xai-org": "https://github.com/xai-org/grok-1",
};

export const LAB_ORGS = Object.keys(LAB_SOURCES);

/**
 * Well-known accounts that convert or re-package other people's models (GGUF and MLX quantizations).
 * Known and widely used, but never the owner of the model they carry.
 */
export const CONVERTER_ORGS = ["bartowski", "unsloth", "lmstudio-community", "ggml-org", "TheBloke", "mlx-community"];

/**
 * Names the look-alike guard knows that are not a lab's own account: namespaces Hugging Face's own
 * team keeps for older models (google-bert, google-t5, openai-community, FacebookAI), and "ibm",
 * for which no IBM page linking to it was found (IBM's pages link ibm-granite).
 */
export const OTHER_KNOWN_ORGS = ["google-bert", "google-t5", "openai-community", "FacebookAI", "ibm"];

/** Every account name the look-alike guard knows (also used to rank search results). */
export const KNOWN_ORGS = [...LAB_ORGS, ...CONVERTER_ORGS, ...OTHER_KNOWN_ORGS];

/** Model family names. Real families that are close to each other are all listed, so neither is flagged. */
export const KNOWN_FAMILIES = [
  "llama", "llava", "codellama", "tinyllama", "qwen", "qwq", "gemma", "codegemma", "mistral", "mixtral", "ministral", "codestral",
  "devstral", "magistral", "pixtral", "phi", "deepseek", "granite", "olmo", "olmoe", "smollm", "falcon", "glm", "chatglm", "kimi",
  "minimax", "command", "aya", "nemotron", "hermes", "dolphin", "openchat", "vicuna", "starcoder", "internlm", "baichuan", "zephyr",
  "stablelm", "whisper",
];

/** Ordinary words in model names, never compared. */
export const COMMON_WORDS = new Set([
  "instruct", "instruction", "coder", "code", "vision", "embed", "embedding", "reasoning", "thinking", "think", "gguf", "base", "chat",
  "preview", "turbo", "mini", "small", "medium", "large", "nano", "micro", "lite", "pro", "math", "guard", "model", "latest", "uncensored",
  "abliterated", "distill", "merge", "mlx", "awq", "gptq", "exl", "imatrix", "community", "research", "labs", "open", "tiny", "test",
]);

const ORG_SET = new Set(KNOWN_ORGS.map((s) => s.toLowerCase()));
const FAMILY_SET = new Set(KNOWN_FAMILIES);

export function isKnownOrg(org: string): boolean {
  return ORG_SET.has(org.toLowerCase());
}

const LAB_SET = new Set(LAB_ORGS.map((s) => s.toLowerCase()));
const CONVERTER_SET = new Set(CONVERTER_ORGS.map((s) => s.toLowerCase()));

/** The account is run by the lab that makes the models it publishes. */
export function isLabOrg(org: string): boolean {
  return LAB_SET.has(org.toLowerCase());
}

/** The account is a well-known converter of other people's models. */
export function isConverterOrg(org: string): boolean {
  return CONVERTER_SET.has(org.toLowerCase());
}

/** Bidirectional overrides and marks, zero-width characters, control characters, line separators. */
export const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

export function hasInvisible(s: string): boolean {
  INVISIBLE.lastIndex = 0;
  return INVISIBLE.test(s);
}

export function hasNonAscii(s: string): boolean {
  return /[^\x20-\x7e]/.test(s);
}

/**
 * Letters of other alphabets that look like Latin ones, to the Latin letter they imitate.
 * Cyrillic and Greek, lower and upper case, plus a few Latin extras. NFKC (applied first)
 * already turns fullwidth, mathematical and other compatibility forms into plain letters.
 */
export const CONFUSABLES: Record<string, string> = {
  // Cyrillic
  "а": "a", "е": "e", "о": "o", "р": "p", "с": "c", "у": "y", "х": "x", "і": "i", "ї": "i", "ј": "j", "ѕ": "s", "һ": "h", "ԁ": "d", "ԛ": "q", "ԝ": "w",
  "к": "k", "м": "m", "н": "h", "т": "t", "в": "b", "г": "r", "п": "n", "ь": "b", "ӏ": "l", "ё": "e", "ѵ": "v", "ҽ": "e", "ү": "y", "ӧ": "o",
  "А": "a", "В": "b", "Е": "e", "К": "k", "М": "m", "Н": "h", "О": "o", "Р": "p", "С": "c", "Т": "t", "Х": "x", "У": "y", "І": "i", "Ј": "j", "Ѕ": "s", "Ԛ": "q", "Ԝ": "w", "Ӏ": "l",
  // Greek
  "α": "a", "β": "b", "ε": "e", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x", "γ": "y", "η": "n", "ω": "w", "μ": "u",
  "Α": "a", "Β": "b", "Ε": "e", "Ζ": "z", "Η": "h", "Ι": "i", "Κ": "k", "Μ": "m", "Ν": "n", "Ο": "o", "Ρ": "p", "Τ": "t", "Υ": "y", "Χ": "x",
  // Latin look-alikes
  "ı": "i", "ł": "l", "ɑ": "a", "ɡ": "g", "ǀ": "l", "ƅ": "b", "ʀ": "r", "ᴀ": "a", "ᴇ": "e", "ᴏ": "o", "ꜱ": "s", "ß": "b", "ø": "o", "đ": "d", "ħ": "h",
};

/** Plain Latin reading of a string: compatibility forms folded, accents and invisible characters dropped, look-alike letters mapped. */
export function latinize(s: string): string {
  let out = "";
  for (const ch of s.normalize("NFKC").replace(INVISIBLE, "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")) out += CONFUSABLES[ch] ?? ch;
  return out;
}

/** Fold characters that look alike into one form: other alphabets → Latin, then I/l/1/| → l, 0 → o, rn → m, vv → w. */
export function confusableSkeleton(s: string): string {
  return latinize(s)
    .toLowerCase()
    .replace(/rn/g, "m")
    .replace(/vv/g, "w")
    .replace(/[il1|]/g, "l")
    .replace(/0/g, "o");
}

/** Levenshtein distance, stopping early above `max`. */
export function editDistance(a: string, b: string, max = 3): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(v);
      if (v < best) best = v;
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length]!;
}

/** Is `word` suspiciously close to `real` without being it? (Case alone never counts.) */
function closeTo(word: string, real: string): boolean {
  const r = real.toLowerCase();
  if (word.toLowerCase() === r) return false;
  // Same skeleton but different letters: a homoglyph swap ("IIama" for "llama", a Cyrillic "о").
  if (confusableSkeleton(word) === confusableSkeleton(r)) return true;
  const d = editDistance(confusableSkeleton(word), confusableSkeleton(r), 2);
  if (r.length >= 7) return d <= 2;
  if (r.length >= 4) return d <= 1;
  return false;
}

/** Closest known org this org looks like but isn't, or null. */
export function lookalikeOrg(org: string): string | null {
  if (!org || isKnownOrg(org)) return null;
  for (const real of KNOWN_ORGS) if (closeTo(org, real)) return real;
  return null;
}

/**
 * A known org's name with something added before or after it ("Qwen-GGUF",
 * "meta-llama-official", "official.google"): the known org, or null. Reads the Latin form, so
 * look-alike letters don't hide it.
 */
export function wrapsKnownOrg(org: string): string | null {
  if (!org || isKnownOrg(org)) return null;
  const o = latinize(org).toLowerCase();
  for (const real of KNOWN_ORGS) {
    const r = real.toLowerCase();
    if (r.length < 3 || o === r || o.length <= r.length) continue;
    const sep = "[-_.]";
    const esc = r.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|${sep})${esc}(${sep}|$)`).test(o)) return real;
  }
  return null;
}

/** Closest known family a word in this name looks like but isn't, or null. */
export function lookalikeFamily(name: string): { word: string; family: string } | null {
  // Split on separators and digits; keep the original letters (any alphabet) so swaps are visible.
  const words = name.split(/[^\p{L}|]+/u).filter((w) => w.length >= 4);
  for (const word of words) {
    const lw = word.toLowerCase();
    if (FAMILY_SET.has(lw) || ORG_SET.has(lw) || COMMON_WORDS.has(lw)) continue;
    for (const fam of KNOWN_FAMILIES) {
      if (fam.length < 4) continue;
      if (closeTo(word, fam)) return { word, family: fam };
    }
  }
  return null;
}

/** A known family named in this text ("Llama-3.3-70B" → "llama"), or null. */
export function familyIn(name: string): string | null {
  for (const word of name.split(/[^A-Za-z]+/)) {
    const lw = word.toLowerCase();
    if (lw.length >= 3 && FAMILY_SET.has(lw)) return lw;
  }
  return null;
}

/** Text safe to show inside a warning: invisible characters dropped, length capped. */
function shown(s: string): string {
  const clean = s.replace(INVISIBLE, "");
  return clean.length > 60 ? `${clean.slice(0, 60)}…` : clean;
}

/**
 * A plain warning if the model name, an org inside it ("hf.co/<org>/…", "<org>/<repo>"), or the
 * upstream repo's org reads like a well-known one without being it. In order:
 *   1. hidden or text-direction characters anywhere;
 *   2. letters from another alphabet (names of well-known models are plain ASCII);
 *   3. an org one or two edits (or a look-alike letter) away from a known org;
 *   4. a known org's name with a prefix or suffix;
 *   5. a word that is nearly a known family name;
 *   6. a known family's name under an org that isn't on the known list.
 * Null when nothing is off.
 */
export function lookalikeWarning(name: string, upstreamRepo?: string | null): string | null {
  const repo = upstreamRepo?.replace(/^(huggingface|modelscope|ollama):/, "") ?? "";
  if (hasInvisible(name) || hasInvisible(repo)) return "This name contains hidden or text-direction characters, which can make it read as something it isn't. Treat it as suspicious.";
  const orgs = new Set<string>();
  const parts = name.replace(/^(hf\.co|huggingface\.co|modelscope\.cn|registry\.ollama\.ai)\//i, "").split("/");
  if (parts.length >= 2) orgs.add(parts[0]!);
  const upOrg = repo.split("/")[0];
  if (upOrg && repo.includes("/") && !(upstreamRepo?.startsWith("ollama:") && upOrg === "library")) orgs.add(upOrg);
  const model = [parts.at(-1) ?? name, repo.split("/").at(-1) ?? ""].join(" ");
  for (const text of [name, repo]) {
    if (!hasNonAscii(text)) continue;
    const latin = latinize(text);
    const reads = latin !== text && !hasNonAscii(latin) ? ` It reads as "${shown(latin)}" but is spelled with different letters.` : "";
    return `"${shown(text)}" uses letters from another alphabet.${reads} Look-alike letters are a common way to pass off modified models.`;
  }
  for (const org of orgs) {
    const real = lookalikeOrg(org);
    if (real) return `"${shown(org)}" looks like "${real}" but isn't. Check this is the publisher you expect.`;
  }
  for (const org of orgs) {
    const real = wrapsKnownOrg(org);
    if (real) return `"${shown(org)}" contains the name "${real}" but is a different account. Check this is the publisher you expect.`;
  }
  const fam = lookalikeFamily(model);
  if (fam) return `"${shown(fam.word)}" looks like "${fam.family}" but is spelled differently. Look-alike names are a common way to pass off modified models.`;
  const unknown = [...orgs].filter((o) => !isKnownOrg(o));
  const family = familyIn(model);
  if (family && unknown.length && unknown.length === orgs.size) {
    return `This is a "${family}" model from "${shown(unknown[0]!)}", which isn't on the list of well-known publishers. That is common and often fine; check the source before trusting the name.`;
  }
  return null;
}
