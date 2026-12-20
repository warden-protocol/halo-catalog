/**
 * Which logo goes next to a model or a source. Read from names alone: a logo says "this looks like
 * a Qwen model" or "this came from Ollama", never that the files are official (that is what
 * "Official org" and "Matches <source>" are for). The files are in src/logos.
 */

export interface Brand {
  /** File name in assets/brands, without ".svg". */
  id: string;
  label: string;
}

export const LABELS: Record<string, string> = {
  huggingface: "Hugging Face",
  ollama: "Ollama",
  modelscope: "ModelScope",
  lmstudio: "LM Studio",
  qwen: "Qwen",
  gemma: "Gemma",
  gemini: "Gemini",
  google: "Google",
  deepmind: "Google DeepMind",
  meta: "Meta",
  deepseek: "DeepSeek",
  zai: "Z.ai",
  mistral: "Mistral AI",
  microsoft: "Microsoft",
  openai: "OpenAI",
  nvidia: "NVIDIA",
  kimi: "Kimi",
  minimax: "MiniMax",
  hunyuan: "Hunyuan",
  tencent: "Tencent",
  flux: "FLUX",
  bfl: "Black Forest Labs",
  stability: "Stability AI",
  grok: "Grok",
  xai: "xAI",
  ibm: "IBM",
  cohere: "Cohere",
  nousresearch: "Nous Research",
  liquid: "Liquid AI",
  yi: "01.AI",
  internlm: "InternLM",
  baichuan: "Baichuan",
  stepfun: "StepFun",
  upstage: "Upstage",
  tii: "TII",
  bytedance: "ByteDance",
  baai: "BAAI",
  unsloth: "Unsloth",
  alibaba: "Alibaba",
  apple: "Apple",
  jina: "Jina AI",
  ai2: "Allen Institute for AI",
  baidu: "Baidu",
  lightricks: "Lightricks",
  snowflake: "Snowflake",
  arcee: "Arcee AI",
  deepcogito: "Deep Cogito",
  rwkv: "RWKV",
  dolphin: "Dolphin",
  llava: "LLaVA",
  lg: "LG AI Research",
  kolors: "Kolors",
  ideogram: "Ideogram",
  krea: "Krea",
  xiaomimimo: "Xiaomi MiMo",
};

const brand = (id: string): Brand => ({ id, label: LABELS[id] ?? id });

/** Model families, by a word in the model's name. When a name holds several, the one that comes first in the name wins. */
export const FAMILIES: Array<[RegExp, string]> = [
  [/qwen|qwq|qvq/, "qwen"],
  [/gemma/, "gemma"],
  [/gemini/, "gemini"],
  [/deepseek/, "deepseek"],
  [/llava/, "llava"],
  [/(^|[^a-z])(chat)?glm|cogview|cogvideo/, "zai"],
  [/(^|[^a-z])(code)?llama/, "meta"],
  [/m[ia]xtral|mistral|codestral|devstral|magistral|ministral|pixtral|voxtral/, "mistral"],
  [/(^|[^a-z])phi[-_]?\d/, "microsoft"],
  [/gpt-oss|whisper|(^|[^a-z])gpt-?2/, "openai"],
  [/kimi|moonshot/, "kimi"],
  [/minimax/, "minimax"],
  [/hunyuan/, "hunyuan"],
  [/(^|[^a-z])flux/, "flux"],
  // "sdxl" at the end of a community model's name is a format, not a family: only a name that starts with it counts.
  [/stable-?diffusion|^sd(xl)?[-_.]|^sd-?\d|stablelm|stable-?(code|audio|video|cascade)/, "stability"],
  [/(^|[^a-z])grok/, "grok"],
  [/nemotron|parakeet|(^|[^a-z])canary/, "nvidia"],
  [/granite/, "ibm"],
  [/command-?r|(^|[^a-z])aya|(^|[^a-z])cohere/, "cohere"],
  [/hermes/, "nousresearch"],
  [/(^|[^a-z])lfm\d/, "liquid"],
  [/internlm/, "internlm"],
  [/baichuan/, "baichuan"],
  [/(^|[^a-z])solar/, "upstage"],
  [/(^|[^a-z])falcon/, "tii"],
  [/doubao|seedream|seedance/, "bytedance"],
  [/(^|[^a-z])bge/, "baai"],
  [/dolphin/, "dolphin"],
  [/rwkv/, "rwkv"],
  [/(^|[^a-z])jina/, "jina"],
  [/(^|[^a-z])ernie|paddleocr/, "baidu"],
  [/smollm|smolvlm/, "huggingface"],
  [/snowflake|arctic-embed/, "snowflake"],
  [/kolors/, "kolors"],
  [/(^|[^a-z])ltx/, "lightricks"],
  [/(^|[^a-z])olmo/, "ai2"],
  [/cogito/, "deepcogito"],
  [/exaone/, "lg"],
  [/(^|[^a-z])yi-/, "yi"],
  [/(^|[^a-z])mimo/, "xiaomimimo"],
  [/(^|[^a-z])wan-?\d|(^|[^a-z])z-image/, "alibaba"],
  [/ideogram/, "ideogram"],
  [/(^|[^a-z])krea/, "krea"],
];

/**
 * Accounts (Hugging Face and ModelScope organisations), in lower case. Labs only: a converter's logo
 * next to somebody else's model would say the wrong thing, so those get the plain initial.
 */
export const ORGS: Record<string, string> = {
  qwen: "qwen",
  "alibaba-nlp": "alibaba",
  "alibaba-pai": "alibaba",
  "wan-ai": "alibaba",
  google: "google",
  "google-deepmind": "deepmind",
  "meta-llama": "meta",
  facebook: "meta",
  "deepseek-ai": "deepseek",
  "zai-org": "zai",
  thudm: "zai",
  zhipuai: "zai",
  mistralai: "mistral",
  microsoft: "microsoft",
  openai: "openai",
  nvidia: "nvidia",
  moonshotai: "kimi",
  minimaxai: "minimax",
  tencent: "tencent",
  "black-forest-labs": "bfl",
  stabilityai: "stability",
  "xai-org": "xai",
  ibm: "ibm",
  "ibm-granite": "ibm",
  coherelabs: "cohere",
  cohereforai: "cohere",
  nousresearch: "nousresearch",
  liquidai: "liquid",
  "01-ai": "yi",
  internlm: "internlm",
  "baichuan-inc": "baichuan",
  "stepfun-ai": "stepfun",
  upstage: "upstage",
  tiiuae: "tii",
  bytedance: "bytedance",
  "bytedance-seed": "bytedance",
  baai: "baai",
  huggingfacetb: "huggingface",
  huggingfaceh4: "huggingface",
  apple: "apple",
  jinaai: "jina",
  allenai: "ai2",
  baidu: "baidu",
  lightricks: "lightricks",
  snowflake: "snowflake",
  "arcee-ai": "arcee",
  deepcogito: "deepcogito",
  rwkv: "rwkv",
  cognitivecomputations: "dolphin",
  "lgai-exaone": "lg",
  "kwai-kolors": "kolors",
  "tongyi-mai": "alibaba",
  paddlepaddle: "baidu",
  "ideogram-ai": "ideogram",
  xiaomimimo: "xiaomimimo",
  // Namespaces Hugging Face keeps for a lab's older models: the family is still that lab's.
  "google-bert": "google",
  "google-t5": "google",
  "openai-community": "openai",
  facebookai: "meta",
};

/** "org/name" out of "hf.co/org/name:Q4", "huggingface:org/name@rev", "ModelScope org/name" or a plain name. */
function split(name: string): { org: string | null; base: string } {
  const n = name
    .trim()
    .toLowerCase()
    .replace(/^(https?:\/\/)?(hf\.co|huggingface\.co|modelscope\.cn(\/models)?)\//, "")
    .replace(/^(huggingface|modelscope|ollama):/, "")
    .replace(/^modelscope /, "")
    .replace(/@[0-9a-f]{7,40}$/, "");
  const i = n.indexOf("/");
  return i > 0 ? { org: n.slice(0, i), base: n.slice(i + 1) } : { org: null, base: n };
}

/**
 * The logo for a model: its family when the name says one ("unsloth/Qwen3-4B-GGUF" is a Qwen
 * model), otherwise the account it sits under. Several names can be given (the display name, then
 * the source repository); the first that says something wins. Null when nothing is recognised.
 */
export function modelBrand(...names: Array<string | null | undefined>): Brand | null {
  const parts = names.filter((n): n is string => typeof n === "string" && n.trim() !== "").map(split);
  for (const p of parts) {
    // The family named first in the name wins: "DeepSeek-R1-Distill-Qwen-7B" is a DeepSeek model built on Qwen.
    let first: { at: number; id: string } | null = null;
    for (const [re, id] of FAMILIES) {
      const m = re.exec(p.base);
      if (m && (!first || m.index < first.at)) first = { at: m.index, id };
    }
    if (first) return brand(first.id);
  }
  for (const p of parts) {
    const id = p.org ? ORGS[p.org] : undefined;
    if (id) return brand(id);
  }
  return null;
}

/** The logo for where a model is published or kept, from a source id, an upstream string or a folder. */
export function sourceBrand(where: string | null | undefined): Brand | null {
  if (!where) return null;
  const w = where.toLowerCase();
  if (/^huggingface\b|hugging face|huggingface\.co|(^|[^a-z])hf\.co|\.cache\/huggingface/.test(w)) return brand("huggingface");
  if (/modelscope/.test(w)) return brand("modelscope");
  if (/lm ?studio/.test(w)) return brand("lmstudio");
  if (/ollama/.test(w)) return brand("ollama");
  return null;
}

/**
 * The model families offered as a filter, most asked-for first. `search` is the word sent to a
 * source's search to find them; results are then kept only when modelBrand() says the same family.
 */
export const POPULAR_FAMILIES: Array<{ id: string; label: string; search: string }> = [
  { id: "qwen", label: "Qwen", search: "qwen" },
  { id: "meta", label: "Llama", search: "llama" },
  { id: "gemma", label: "Gemma", search: "gemma" },
  { id: "deepseek", label: "DeepSeek", search: "deepseek" },
  { id: "mistral", label: "Mistral", search: "mistral" },
  { id: "microsoft", label: "Phi", search: "phi" },
  { id: "zai", label: "GLM", search: "glm" },
  { id: "openai", label: "OpenAI", search: "gpt-oss" },
  { id: "kimi", label: "Kimi", search: "kimi" },
  { id: "minimax", label: "MiniMax", search: "minimax" },
  { id: "nvidia", label: "Nemotron", search: "nemotron" },
  { id: "ibm", label: "Granite", search: "granite" },
  { id: "flux", label: "FLUX", search: "flux" },
];

export function isPopularFamily(id: unknown): id is string {
  return typeof id === "string" && POPULAR_FAMILIES.some((f) => f.id === id);
}

/** The filter for every other model: a family that isn't one of POPULAR_FAMILIES, or a name nothing is recognised in. */
export const OTHER_FAMILY = "other";

/** Which family filter a model falls under: its family when it is a popular one, else "other". */
export function familyGroup(brandId: string | null | undefined): string {
  return isPopularFamily(brandId) ? brandId : OTHER_FAMILY;
}

/** What a family is called in a filter: the model's name ("Llama", "Phi") where people know it by that, else the maker's. */
export function familyLabel(id: string): string {
  if (id === OTHER_FAMILY) return "Other";
  return POPULAR_FAMILIES.find((f) => f.id === id)?.label ?? LABELS[id] ?? id;
}
