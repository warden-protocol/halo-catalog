/**
 * Look-alike names. A fake model is most convincing under a name one or two characters away
 * from a real one ("meta-IIama", "bartowsky", "Qwen2.5-lnstruct"), or with letters that look
 * the same (I and l, 0 and o, rn and m). This flags names and upstream orgs that are close to a
 * well-known lab, quantizer or model family without being it. It only warns; nothing is hidden.
 */

/** Labs and well-known quantizers on Hugging Face (also used to mark search results). */
export const KNOWN_ORGS = [
  "Qwen", "meta-llama", "google", "mistralai", "deepseek-ai", "microsoft", "nvidia", "openai", "ibm-granite", "allenai",
  "HuggingFaceTB", "tiiuae", "CohereForAI", "CohereLabs", "01-ai", "THUDM", "zai-org", "moonshotai", "MiniMaxAI", "apple",
  "stabilityai", "black-forest-labs", "bartowski", "unsloth", "lmstudio-community", "ggml-org", "TheBloke", "mlx-community",
  "NousResearch", "openbmb", "internlm", "baidu", "tencent", "LiquidAI", "ai21labs", "Salesforce",
];

/** Model family names. Real families that are close to each other are all listed, so neither is flagged. */
export const KNOWN_FAMILIES = [
  "llama", "llava", "codellama", "tinyllama", "qwen", "qwq", "gemma", "codegemma", "mistral", "mixtral", "ministral", "codestral",
  "devstral", "magistral", "pixtral", "phi", "deepseek", "granite", "olmo", "olmoe", "smollm", "falcon", "glm", "chatglm", "kimi",
  "minimax", "command", "aya", "nemotron", "hermes", "dolphin", "openchat", "vicuna", "starcoder", "internlm", "baichuan", "zephyr",
  "stablelm", "whisper",
];

/** Ordinary words in model names, never compared. */
const COMMON_WORDS = new Set([
  "instruct", "instruction", "coder", "code", "vision", "embed", "embedding", "reasoning", "thinking", "think", "gguf", "base", "chat",
  "preview", "turbo", "mini", "small", "medium", "large", "nano", "micro", "lite", "pro", "math", "guard", "model", "latest", "uncensored",
  "abliterated", "distill", "merge", "mlx", "awq", "gptq", "exl", "imatrix", "community", "research", "labs", "open", "tiny", "test",
]);

const ORG_SET = new Set(KNOWN_ORGS.map((s) => s.toLowerCase()));
const FAMILY_SET = new Set(KNOWN_FAMILIES);

export function isKnownOrg(org: string): boolean {
  return ORG_SET.has(org.toLowerCase());
}

/** Fold characters that look alike into one form: I/l/1/| → l, 0 → o, rn → m, vv → w. */
export function confusableSkeleton(s: string): string {
  return s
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
function closeTo(word: string, real: string, raw: string): boolean {
  const w = word.toLowerCase();
  const r = real.toLowerCase();
  if (w === r) return false;
  // Same skeleton but different letters: a homoglyph swap (raw keeps the original case, so "IIama" ≠ "llama").
  if (confusableSkeleton(raw) === confusableSkeleton(r) && raw.toLowerCase() !== r) return true;
  if (confusableSkeleton(w) === confusableSkeleton(r)) return true;
  const d = editDistance(confusableSkeleton(w), confusableSkeleton(r), 2);
  if (r.length >= 7) return d <= 2;
  if (r.length >= 4) return d <= 1;
  return false;
}

/** Closest known org this org looks like but isn't, or null. */
export function lookalikeOrg(org: string): string | null {
  if (!org || isKnownOrg(org)) return null;
  for (const real of KNOWN_ORGS) if (closeTo(org, real, org)) return real;
  return null;
}

/** Closest known family a word in this name looks like but isn't, or null. */
export function lookalikeFamily(name: string): { word: string; family: string } | null {
  // Split on separators and digits; keep the original letters so I/l swaps are visible.
  const words = name.split(/[^A-Za-z|]+/).filter((w) => w.length >= 4);
  for (const word of words) {
    const lw = word.toLowerCase();
    if (FAMILY_SET.has(lw) || ORG_SET.has(lw) || COMMON_WORDS.has(lw)) continue;
    for (const fam of KNOWN_FAMILIES) {
      if (fam.length < 4) continue;
      if (closeTo(word, fam, word)) return { word, family: fam };
    }
  }
  return null;
}

/**
 * A plain warning if the model name, an org inside it ("hf.co/<org>/…", "<org>/<repo>"), or the
 * upstream repo's org looks like a well-known one without being it. Null when nothing is off.
 */
export function lookalikeWarning(name: string, upstreamRepo?: string | null): string | null {
  const orgs = new Set<string>();
  const parts = name.replace(/^(hf\.co|huggingface\.co|modelscope\.cn|registry\.ollama\.ai)\//i, "").split("/");
  if (parts.length >= 2) orgs.add(parts[0]!);
  const upOrg = upstreamRepo?.replace(/^(huggingface|modelscope):/, "").split("/")[0];
  if (upOrg) orgs.add(upOrg);
  for (const org of orgs) {
    const real = lookalikeOrg(org);
    if (real) return `"${org}" looks like "${real}" but isn't. Check this is the publisher you expect.`;
  }
  const fam = lookalikeFamily([parts.at(-1) ?? name, upstreamRepo?.split("/").at(-1) ?? ""].join(" "));
  if (fam) return `"${fam.word}" looks like "${fam.family}" but is spelled differently. Look-alike names are a common way to pass off modified models.`;
  return null;
}
