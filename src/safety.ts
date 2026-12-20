import { open, readFile, stat } from "node:fs/promises";
import { isPartialDownload, looksLikeProjector } from "./gguf.js";
import { MEDIA_MODEL, MEDIA_PROJECTOR } from "./ollama.js";

/**
 * Which files of a model repository we are willing to download, share and install.
 *
 * Allowed: tensors in formats that are plain data (safetensors, GGUF), JSON configs,
 * tokenizer data (tokenizer.model and versioned ones, *.tiktoken, merges/vocab .txt), Jinja chat templates,
 * and documentation (README, LICENSE). Refused: pickle-based formats (.bin, .pt, .pth,
 * .ckpt, .pkl, .joblib, .npy, …), which run code when loaded, and program code (.py and
 * friends). Anything else is not on the list and is skipped with a reason.
 *
 * Weights are checked by content too: GGUF by its magic bytes, safetensors by its header
 * (8-byte little-endian length + a JSON table whose offsets fit the file).
 */

export type FileRole = "weights" | "config" | "tokenizer" | "template" | "docs";

export const MEDIA_SAFETENSORS = "application/vnd.safetensors";
export const MEDIA_JSON = "application/json";
export const MEDIA_TEXT = "text/plain";
export const MEDIA_MARKDOWN = "text/markdown";
export const MEDIA_JINJA = "text/x-jinja2";
export const MEDIA_SENTENCEPIECE = "application/x-sentencepiece";

/** Configs, tokenizers, templates and docs are capped so they cannot smuggle large payloads. */
export const SMALL_FILE_MAX_BYTES = 64 * 1024 * 1024;
/** A safetensors header bigger than this is not a real model. */
export const SAFETENSORS_HEADER_MAX = 100 * 1024 * 1024;
/** Repository snapshots with more files than this are refused (a model is a few dozen files). */
export const MAX_REPO_FILES = 2000;

export type Classified =
  | { ok: true; role: FileRole; mediaType: string }
  | { ok: false; kind: "hidden" | "pickle" | "code" | "unknown" | "path"; reason: string };

const PICKLE_EXT = new Set(["bin", "pt", "pth", "ckpt", "pkl", "pickle", "joblib", "npy", "npz", "dill", "mar", "pdparams", "msgpack"]);
const CODE_EXT = new Set([
  "py", "pyc", "pyo", "pyd", "pyx", "so", "dylib", "dll", "exe", "sh", "bash", "zsh", "fish", "bat", "cmd", "ps1",
  "js", "mjs", "cjs", "ts", "ipynb", "jar", "class", "wasm", "lua", "rb", "pl", "php", "command", "app", "pkg", "dmg", "scpt",
]);
const DOC_NAME = /^(licen[cs]e|notice|copying|use_policy|usage_policy|responsible_use_guide)(\.(txt|md))?$/i;
// Mistral ships versioned ones (tokenizer.model.v3); DeBERTa-style repos name it spm.model.
const SENTENCEPIECE_NAME = /^(tokenizer|spiece|spm|sentencepiece[\w.-]*|source|target)\.model(\.v\d{1,3})?$/i;
/** A tiktoken BPE ranks file under a .model name (Kimi): plain text, like *.tiktoken. */
const TIKTOKEN_MODEL_NAME = /^tiktoken\.model$/i;
const TOKENIZER_JSON = /(tokenizer|vocab|special_tokens_map|added_tokens|preprocessor_config|processor_config|chat_template)/i;
const TOKENIZER_TXT = /^(merges|vocab|tokenizer|spm|bpe)[\w.-]*\.txt$/i;

/** Every path segment: starts with a letter, digit or underscore; then letters, digits, . _ + - only. */
const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._+-]{0,199}$/;
export const MAX_PATH_DEPTH = 8;

/** Throws unless `p` is a harmless relative path: no absolute paths, "..", hidden segments or odd characters. */
export function checkRelativePath(p: string): void {
  if (typeof p !== "string" || p.length === 0 || p.length > 512) throw new Error(`unsafe path: ${String(p).slice(0, 80)}`);
  if (p.startsWith("/") || p.includes("\\") || p.includes("\0") || /^[A-Za-z]:/.test(p)) throw new Error(`unsafe path: ${p}`);
  const parts = p.split("/");
  if (parts.length > MAX_PATH_DEPTH) throw new Error(`path is too deep: ${p}`);
  for (const s of parts) {
    if (s === "" || s === "." || s === "..") throw new Error(`unsafe path: ${p}`);
    if (!SEGMENT.test(s)) throw new Error(`unsafe path: ${p}`);
  }
  if (isPartialDownload(parts.at(-1)!)) throw new Error(`unfinished download: ${p}`);
}

function ext(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

/** What a repository file is, or why it is not shared. Pure: looks at the path only. */
export function classifyFile(path: string): Classified {
  const parts = path.split("/");
  if (parts.some((s) => s.startsWith("."))) return { ok: false, kind: "hidden", reason: "Hidden file (repository metadata)." };
  try {
    checkRelativePath(path);
  } catch (err) {
    return { ok: false, kind: "path", reason: `Unsafe file name: ${(err as Error).message}.` };
  }
  const name = parts.at(-1)!;
  const e = ext(name);
  if (PICKLE_EXT.has(e)) return { ok: false, kind: "pickle", reason: `Pickle format (.${e}): loading it can run code on your computer.` };
  if (CODE_EXT.has(e)) return { ok: false, kind: "code", reason: `Program code (.${e}): it can run on your computer.` };
  if (e === "safetensors") return { ok: true, role: "weights", mediaType: MEDIA_SAFETENSORS };
  if (e === "gguf") return { ok: true, role: "weights", mediaType: looksLikeProjector(name) ? MEDIA_PROJECTOR : MEDIA_MODEL };
  if (e === "json") return { ok: true, role: TOKENIZER_JSON.test(name) ? "tokenizer" : "config", mediaType: MEDIA_JSON };
  if (SENTENCEPIECE_NAME.test(name)) return { ok: true, role: "tokenizer", mediaType: MEDIA_SENTENCEPIECE };
  if (e === "tiktoken" || TIKTOKEN_MODEL_NAME.test(name)) return { ok: true, role: "tokenizer", mediaType: MEDIA_TEXT };
  if (e === "jinja" || e === "j2") return { ok: true, role: "template", mediaType: MEDIA_JINJA };
  if (DOC_NAME.test(name)) return { ok: true, role: "docs", mediaType: name.toLowerCase().endsWith(".md") ? MEDIA_MARKDOWN : MEDIA_TEXT };
  if (e === "txt") return { ok: true, role: TOKENIZER_TXT.test(name) ? "tokenizer" : "docs", mediaType: MEDIA_TEXT };
  if (e === "md") return { ok: true, role: "docs", mediaType: MEDIA_MARKDOWN };
  return { ok: false, kind: "unknown", reason: e ? `.${e} files aren't on the list of safe file types.` : "Files without a known type aren't shared." };
}

export function isWeightsMedia(mediaType: string): boolean {
  return mediaType === MEDIA_SAFETENSORS || mediaType === MEDIA_MODEL || mediaType === MEDIA_PROJECTOR;
}

/** Throws on case-insensitive duplicates, or a path that is both a file and a folder. */
export function checkPathSet(paths: string[]): void {
  const seen = new Set<string>();
  for (const p of paths) {
    const k = p.toLowerCase();
    if (seen.has(k)) throw new Error(`duplicate file name: ${p}`);
    seen.add(k);
  }
  for (const p of paths) {
    const parts = p.toLowerCase().split("/");
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join("/"))) throw new Error(`${parts.slice(0, i).join("/")} is both a file and a folder`);
    }
  }
}

// ── safetensors ──────────────────────────────────────────────────────────────

export interface SafetensorsHeader {
  headerLength: number;
  tensors: number;
  /** Bytes of tensor data the header describes. */
  dataLength: number;
  metadata: Record<string, string> | null;
}

/**
 * Check a safetensors header: 8-byte little-endian length N, then N bytes of JSON (an object
 * of tensors {dtype, shape, data_offsets} plus an optional "__metadata__" string map, which
 * some exporters write as null; the reference reader takes that as no metadata). The
 * tensor data must fit in the file. `head` holds at least the first 8 + N bytes.
 */
export function parseSafetensorsHeader(head: Buffer, fileSize: number): SafetensorsHeader {
  if (head.length < 8 || fileSize < 10) throw new Error("not a safetensors file (too short)");
  const n = head.readBigUInt64LE(0);
  if (n < 2n || n > BigInt(SAFETENSORS_HEADER_MAX)) throw new Error("not a safetensors file (bad header length)");
  const len = Number(n);
  if (8 + len > fileSize) throw new Error("not a safetensors file (header is longer than the file)");
  if (head.length < 8 + len) throw new Error("safetensors header is incomplete");
  const text = head.subarray(8, 8 + len).toString("utf8");
  if (!text.startsWith("{")) throw new Error("not a safetensors file (header is not JSON)");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("not a safetensors file (header is not JSON)");
  }
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("not a safetensors file (header is not a JSON object)");
  let tensors = 0;
  let dataLength = 0;
  let metadata: Record<string, string> | null = null;
  for (const [k, v] of Object.entries(json as Record<string, unknown>)) {
    if (k === "__metadata__") {
      if (v === null) continue;
      if (!v || typeof v !== "object" || Array.isArray(v) || Object.values(v).some((x) => typeof x !== "string")) throw new Error("safetensors metadata must be a string map");
      metadata = v as Record<string, string>;
      continue;
    }
    const t = v as { dtype?: unknown; shape?: unknown; data_offsets?: unknown };
    if (!t || typeof t !== "object" || typeof t.dtype !== "string" || !Array.isArray(t.shape) || !Array.isArray(t.data_offsets)) {
      throw new Error(`safetensors tensor ${k.slice(0, 80)} is malformed`);
    }
    if (!t.shape.every((d) => Number.isSafeInteger(d) && (d as number) >= 0)) throw new Error(`safetensors tensor ${k.slice(0, 80)} has a bad shape`);
    const [a, b] = t.data_offsets as unknown[];
    if (t.data_offsets.length !== 2 || !Number.isSafeInteger(a) || !Number.isSafeInteger(b) || (a as number) < 0 || (b as number) < (a as number)) {
      throw new Error(`safetensors tensor ${k.slice(0, 80)} has bad offsets`);
    }
    dataLength = Math.max(dataLength, b as number);
    tensors++;
  }
  if (8 + len + dataLength > fileSize) throw new Error("safetensors tensors run past the end of the file");
  return { headerLength: len, tensors, dataLength, metadata };
}

/** Read and check the header of a safetensors file on disk. */
export async function readSafetensorsHeader(path: string): Promise<SafetensorsHeader> {
  const st = await stat(path);
  const fh = await open(path, "r");
  try {
    const first = Buffer.alloc(8);
    await fh.read(first, 0, 8, 0);
    const n = st.size >= 8 ? first.readBigUInt64LE(0) : 0n;
    const len = n >= 2n && n <= BigInt(SAFETENSORS_HEADER_MAX) && 8n + n <= BigInt(st.size) ? Number(n) : 0;
    const head = Buffer.alloc(8 + len);
    first.copy(head, 0);
    if (len) await fh.read(head, 8, len, 8);
    return parseSafetensorsHeader(head, st.size);
  } finally {
    await fh.close();
  }
}

export interface RepoFileLike {
  path: string;
  size: number;
  mediaType: string;
  role?: string;
}

/**
 * Check one repository file on disk against the policy: the name is allowed and matches its
 * declared type, the size matches, and the content looks like what it claims to be
 * (GGUF magic, a valid safetensors header, parseable JSON). Hashing is separate.
 */
export async function checkFileOnDisk(diskPath: string, f: RepoFileLike): Promise<void> {
  const c = classifyFile(f.path);
  if (!c.ok) throw new Error(`${f.path}: ${c.reason}`);
  if (c.mediaType !== f.mediaType || (f.role !== undefined && c.role !== f.role)) throw new Error(`${f.path} is declared as the wrong kind of file`);
  const st = await stat(diskPath);
  if (!st.isFile()) throw new Error(`${f.path} is not a file`);
  if (st.size !== f.size) throw new Error(`size mismatch for ${f.path}: ${st.size} != ${f.size}`);
  if (c.mediaType === MEDIA_SAFETENSORS) {
    await readSafetensorsHeader(diskPath);
    return;
  }
  if (c.mediaType === MEDIA_MODEL || c.mediaType === MEDIA_PROJECTOR) {
    const fh = await open(diskPath, "r");
    try {
      const { buffer } = await fh.read(Buffer.alloc(4), 0, 4, 0);
      if (buffer.toString("latin1") !== "GGUF") throw new Error(`${f.path} is not a GGUF file`);
    } finally {
      await fh.close();
    }
    return;
  }
  if (st.size > SMALL_FILE_MAX_BYTES) throw new Error(`${f.path} is unusually large for a ${c.role} file (${st.size} bytes)`);
  if (c.mediaType === MEDIA_JSON) {
    try {
      JSON.parse(await readFile(diskPath, "utf8"));
    } catch {
      throw new Error(`${f.path} is not valid JSON`);
    }
  }
}

/** Repo-snapshot glob: "*" (no slash), "**" (any depth), "?" (one char). Case-insensitive. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*" && glob[i + 2] === "/") {
        re += "(?:.*/)?"; // "**/": zero or more folders
        i += 2;
      } else if (glob[i + 1] === "*") {
        re += ".*";
        i += 1;
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, "i");
}

/** True when `path` passes the include patterns (any; none means all) and no exclude pattern. A pattern without "/" also matches the file name alone. */
export function matchesFilters(path: string, include: string[] = [], exclude: string[] = []): boolean {
  const test = (g: string) => globToRegExp(g).test(path) || (!g.includes("/") && globToRegExp(g).test(path.split("/").at(-1)!));
  if (include.length && !include.some(test)) return false;
  return !exclude.some(test);
}
