/**
 * Which logo goes next to a model or a source. Read from names alone: a logo says "this looks like
 * a Qwen model" or "this came from Ollama", never that the files are official (that is what
 * "Official org" and "Matches <source>" are for). The files are in src/renderer/assets/brands.
 */

export interface Brand {
  /** File name in assets/brands, without ".svg". */
  id: string;
  label: string;
}

const LABELS: Record<string, string> = {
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
};

const brand = (id: string): Brand => ({ id, label: LABELS[id] ?? id });

/** Model families, by a word in the model's name. The first that matches wins. */
const FAMILIES: Array<[RegExp, string]> = [
  [/qwen|qwq|qvq/, "qwen"],
  [/gemma/, "gemma"],
  [/gemini/, "gemini"],
  [/deepseek/, "deepseek"],
  [/llava/, "llava"],
  [/(^|[^a-z])(chat)?glm|cogview|cogvideo/, "zai"],
  [/(^|[^a-z])(code)?llama/, "meta"],
  [/m[ia]xtral|mistral|codestral|devstral|magistral|ministral|pixtral|voxtral/, "mistral"],
  [/(^|[^a-z])phi[-_]?\d/, "microsoft"],
  [/gpt-oss|whisper/, "openai"],
  [/kimi|moonshot/, "kimi"],
  [/minimax/, "minimax"],
  [/hunyuan/, "hunyuan"],
  [/(^|[^a-z])flux/, "flux"],
  [/stable-?diffusion|sdxl|(^|[^a-z])sd3|stablelm|stable-?code/, "stability"],
  [/(^|[^a-z])grok/, "grok"],
  [/nemotron/, "nvidia"],
  [/granite/, "ibm"],
  [/command-?r|(^|[^a-z])aya/, "cohere"],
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
  [/ernie/, "baidu"],
  [/smollm|smolvlm/, "huggingface"],
  [/snowflake|arctic-embed/, "snowflake"],
  [/kolors/, "kolors"],
  [/(^|[^a-z])ltx/, "lightricks"],
  [/(^|[^a-z])olmo/, "ai2"],
  [/cogito/, "deepcogito"],
  [/exaone/, "lg"],
  [/(^|[^a-z])yi-/, "yi"],
];

/** Accounts (Hugging Face and ModelScope organisations), in lower case. */
const ORGS: Record<string, string> = {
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
  unsloth: "unsloth",
  huggingfacetb: "huggingface",
  huggingfaceh4: "huggingface",
  apple: "apple",
  "lmstudio-community": "lmstudio",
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
    // "library/" is the Ollama library's own namespace, not a family.
    for (const [re, id] of FAMILIES) if (re.test(p.base)) return brand(id);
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
