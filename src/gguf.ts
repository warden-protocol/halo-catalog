import { open, type FileHandle } from "node:fs/promises";
import { basename } from "node:path";

/**
 * Minimal, streaming GGUF header reader. It reads only the metadata key/values and the
 * tensor index (never tensor data), so it is cheap even on a 70 GB file. Used to describe
 * a plain .gguf file the way Ollama's `ollama create` does (family, size, quantization)
 * and to recognise vision projectors and split sets.
 *
 * Format: "GGUF" | u32 version | u64 tensor_count | u64 kv_count | kv* | tensor_info*
 * (little-endian; versions 2 and 3).
 */

export const GGUF_MAGIC = "GGUF";

/** Hard limits so a malformed or hostile header cannot make us read forever or allocate without bound. */
const MAX_KV = 1_000_000;
const MAX_TENSORS = 10_000_000;
const MAX_STRING = 64 * 1024 * 1024;
export const MAX_HEADER_BYTES = 512 * 1024 * 1024;
/** Elements in one array of strings or arrays (a vocabulary has at most a few hundred thousand). */
const MAX_ARRAY_ITEMS = 16 * 1024 * 1024;
/** Arrays of arrays: real files never nest, so a deep nest is hostile. */
const MAX_ARRAY_DEPTH = 3;
/** Bytes read per refill. */
const CHUNK = 1024 * 1024;

/** The header continues past the bytes we have (a prefix fetched over the network). */
export class GgufTruncatedError extends Error {
  constructor() {
    super("GGUF header is truncated");
  }
}

/** Where header bytes come from: a file, or a buffer holding the start of one. */
export interface ByteSource {
  /** Total size of the file (the header can't run past it). */
  size: number;
  read(buf: Buffer, offset: number, length: number, position: number): Promise<number>;
}

enum T {
  U8 = 0,
  I8 = 1,
  U16 = 2,
  I16 = 3,
  U32 = 4,
  I32 = 5,
  F32 = 6,
  BOOL = 7,
  STRING = 8,
  ARRAY = 9,
  U64 = 10,
  I64 = 11,
  F64 = 12,
}

const FIXED_SIZE: Record<number, number> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };

/** Keys whose values we keep. Everything else (notably the tokenizer vocabulary) is skipped. */
const KEEP = new Set([
  "general.architecture",
  "general.type",
  "general.name",
  "general.file_type",
  "general.basename",
  "general.size_label",
  "tokenizer.chat_template",
  "split.no",
  "split.count",
  "split.tensors.count",
]);

export interface GgufInfo {
  version: number;
  architecture: string; // "unknown" when absent (Ollama's convention)
  kind: string; // general.type: "model", "adapter", "mmproj", ... or "unknown"
  name: string | null;
  fileType: number | null;
  fileTypeName: string; // e.g. "Q4_K_M"; "unknown" when absent
  chatTemplate: string | null;
  splitNo: number | null;
  splitCount: number | null;
  tensorCount: number;
  parameterCount: number;
  blockCount: number | null;
  visionBlockCount: number | null;
  /** general.basename and general.size_label ("smollm2", "135M"), when the converter wrote them. */
  basename?: string | null;
  sizeLabel?: string | null;
  /** Models it says it was made from: general.base_model.N.repo_url / .name, and its own source. Hints only. */
  baseModels?: string[];
}

class Reader {
  private buf = Buffer.alloc(0);
  private bufStart = 0; // file offset of buf[0]
  pos = 0; // absolute file offset

  constructor(private src: ByteSource) {}

  private get size(): number {
    return this.src.size;
  }

  private async ensure(n: number): Promise<void> {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error("GGUF header is malformed");
    if (this.pos + n > this.size) throw new Error("GGUF header runs past the end of the file");
    if (this.pos + n > MAX_HEADER_BYTES) throw new Error("GGUF header is unreasonably large");
    const have = this.bufStart + this.buf.length - this.pos;
    if (this.pos >= this.bufStart && have >= n) return;
    // n is bounded by MAX_STRING and by the file size, so this allocation is too.
    const chunk = Buffer.alloc(Math.min(Math.max(n, CHUNK), this.size - this.pos));
    const bytesRead = await this.src.read(chunk, 0, chunk.length, this.pos);
    if (bytesRead < n) throw new GgufTruncatedError();
    this.buf = chunk.subarray(0, bytesRead);
    this.bufStart = this.pos;
  }

  private off(): number {
    return this.pos - this.bufStart;
  }

  async bytes(n: number): Promise<Buffer> {
    await this.ensure(n);
    const out = this.buf.subarray(this.off(), this.off() + n);
    this.pos += n;
    return out;
  }

  async u32(): Promise<number> {
    await this.ensure(4);
    const v = this.buf.readUInt32LE(this.off());
    this.pos += 4;
    return v;
  }

  async u64(): Promise<bigint> {
    await this.ensure(8);
    const v = this.buf.readBigUInt64LE(this.off());
    this.pos += 8;
    return v;
  }

  async count(max: number, what: string): Promise<number> {
    const v = await this.u64();
    if (v > BigInt(max)) throw new Error(`GGUF ${what} count is unreasonably large`);
    return Number(v);
  }

  async string(): Promise<string> {
    const len = await this.count(MAX_STRING, "string length");
    return (await this.bytes(len)).toString("utf8");
  }

  async skip(n: number): Promise<void> {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error("GGUF header is malformed");
    if (this.pos + n > this.size) throw new Error("GGUF header runs past the end of the file");
    if (this.pos + n > MAX_HEADER_BYTES) throw new Error("GGUF header is unreasonably large");
    this.pos += n;
  }

  async scalar(type: number): Promise<number | bigint | boolean | string> {
    switch (type) {
      case T.STRING:
        return this.string();
      case T.BOOL:
        return (await this.bytes(1))[0] !== 0;
      case T.U64:
      case T.I64: {
        const b = await this.bytes(8);
        return type === T.U64 ? b.readBigUInt64LE(0) : b.readBigInt64LE(0);
      }
      default: {
        const size = FIXED_SIZE[type];
        if (!size) throw new Error(`unknown GGUF value type ${type}`);
        const b = await this.bytes(size);
        switch (type) {
          case T.U8:
            return b.readUInt8(0);
          case T.I8:
            return b.readInt8(0);
          case T.U16:
            return b.readUInt16LE(0);
          case T.I16:
            return b.readInt16LE(0);
          case T.U32:
            return b.readUInt32LE(0);
          case T.I32:
            return b.readInt32LE(0);
          case T.F32:
            return b.readFloatLE(0);
          default:
            return b.readDoubleLE(0);
        }
      }
    }
  }

  async skipValue(type: number, depth = 0): Promise<void> {
    if (type === T.STRING) {
      const len = await this.count(MAX_STRING, "string length");
      return this.skip(len);
    }
    if (type === T.ARRAY) {
      if (depth >= MAX_ARRAY_DEPTH) throw new Error("GGUF arrays are nested too deeply");
      const inner = await this.u32();
      if (inner === T.STRING || inner === T.ARRAY) {
        const n = await this.count(MAX_ARRAY_ITEMS, "array");
        for (let i = 0; i < n; i++) await this.skipValue(inner, depth + 1);
        return;
      }
      const size = FIXED_SIZE[inner];
      if (!size) throw new Error(`unknown GGUF array type ${inner}`);
      // Fixed-size elements are skipped in one step; the bound keeps n * size exact.
      const n = await this.count(Math.floor(MAX_HEADER_BYTES / size), "array");
      return this.skip(n * size);
    }
    const size = FIXED_SIZE[type];
    if (!size) throw new Error(`unknown GGUF value type ${type}`);
    return this.skip(size);
  }
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "bigint" && v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= 0n) return Number(v);
  return null;
}

/** Read the metadata and tensor index of a GGUF file. Throws if it is not GGUF v2/v3. */
export async function readGgufInfo(path: string): Promise<GgufInfo> {
  const fh = await open(path, "r");
  try {
    const { size } = await fh.stat();
    return await parseGguf(fileSource(fh, size), basename(path));
  } finally {
    await fh.close();
  }
}

function fileSource(fh: FileHandle, size: number): ByteSource {
  return { size, read: async (buf, off, len, pos) => (await fh.read(buf, off, len, pos)).bytesRead };
}

/**
 * Parse a GGUF header held in memory: a whole file, or the first bytes of one whose full size
 * is `fileSize` (then a GgufTruncatedError means "fetch more bytes and try again").
 */
export function parseGgufBuffer(buf: Buffer, fileSize = buf.length, opts: ParseOptions = {}): Promise<GgufInfo> {
  if (fileSize < buf.length) fileSize = buf.length;
  return parseGguf(
    {
      size: fileSize,
      read: async (out, off, len, pos) => {
        if (pos >= buf.length) return 0;
        return buf.copy(out, off, pos, Math.min(buf.length, pos + len));
      },
    },
    "the file",
    opts,
  );
}

export interface ParseOptions {
  /**
   * Stop after the metadata key/values: the tensor index isn't read, so parameterCount is 0.
   * Enough for the type, split and template keys, and needs fewer bytes of a remote file.
   */
  metadataOnly?: boolean;
}

/** Where a file says it comes from: the models it was made from, and its own repository. */
const ORIGIN_KEY = /^general\.(?:base_model\.\d\.(?:repo_url|name)|source\.repo_url|repo_url)$/;

/** Read a GGUF header from any byte source. Throws a plain Error on anything malformed, never hangs. */
export async function parseGguf(src: ByteSource, label = "the file", opts: ParseOptions = {}): Promise<GgufInfo> {
  {
    const r = new Reader(src);
    if (src.size < 4 || (await r.bytes(4)).toString("latin1") !== GGUF_MAGIC) throw new Error(`${label} is not a GGUF file`);
    const version = await r.u32();
    if (version !== 2 && version !== 3) throw new Error(`unsupported GGUF version ${version}`);
    const tensorCount = await r.count(MAX_TENSORS, "tensor");
    const kvCount = await r.count(MAX_KV, "metadata");
    const kv = new Map<string, unknown>();
    const blockKeys = new Map<string, unknown>();
    for (let i = 0; i < kvCount; i++) {
      const key = await r.string();
      const type = await r.u32();
      const keep = KEEP.has(key) || key.endsWith(".block_count") || ORIGIN_KEY.test(key);
      if (keep && type !== T.ARRAY) {
        const v = await r.scalar(type);
        if (key.endsWith(".block_count")) blockKeys.set(key, v);
        else kv.set(key, v);
      } else {
        await r.skipValue(type);
      }
    }
    let parameterCount = 0n;
    for (let i = 0; i < (opts.metadataOnly ? 0 : tensorCount); i++) {
      await r.string(); // name
      const dims = await r.u32();
      if (dims > 8) throw new Error("GGUF tensor has too many dimensions");
      let n = 1n;
      for (let d = 0; d < dims; d++) n *= await r.u64();
      await r.skip(4 + 8); // type, offset
      parameterCount += n;
    }
    const text = (k: string) => (typeof kv.get(k) === "string" && (kv.get(k) as string).length <= 300 ? (kv.get(k) as string) : null);
    const baseModels: string[] = [];
    for (const k of [...kv.keys()].filter((x) => ORIGIN_KEY.test(x)).sort()) {
      const v = text(k);
      if (v && !baseModels.includes(v) && baseModels.length < 8) baseModels.push(v);
    }
    const architecture = typeof kv.get("general.architecture") === "string" ? (kv.get("general.architecture") as string) : "unknown";
    const fileType = num(kv.get("general.file_type"));
    return {
      version,
      architecture,
      kind: typeof kv.get("general.type") === "string" ? (kv.get("general.type") as string) : "unknown",
      name: typeof kv.get("general.name") === "string" ? (kv.get("general.name") as string) : null,
      fileType,
      fileTypeName: fileTypeName(fileType),
      chatTemplate: typeof kv.get("tokenizer.chat_template") === "string" ? (kv.get("tokenizer.chat_template") as string) : null,
      splitNo: num(kv.get("split.no")),
      splitCount: num(kv.get("split.count")),
      tensorCount,
      parameterCount: Number(parameterCount),
      blockCount: num(blockKeys.get(`${architecture}.block_count`)),
      visionBlockCount: num(blockKeys.get("clip.vision.block_count") ?? blockKeys.get("vision.block_count")),
      basename: text("general.basename"),
      sizeLabel: text("general.size_label"),
      baseModels,
    };
  }
}

/** True if the first four bytes are the GGUF magic. */
export async function isGgufFile(path: string): Promise<boolean> {
  const fh = await open(path, "r").catch(() => null);
  if (!fh) return false;
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(4), 0, 4, 0);
    return bytesRead === 4 && buffer.toString("latin1") === GGUF_MAGIC;
  } finally {
    await fh.close();
  }
}

/** general.file_type → the name Ollama shows as "quantization" (fs/gguf/file_type.go). */
const FILE_TYPES: Record<number, string> = {
  0: "F32",
  1: "F16",
  2: "Q4_0",
  3: "Q4_1",
  7: "Q8_0",
  8: "Q5_0",
  9: "Q5_1",
  10: "Q2_K",
  11: "Q3_K_S",
  12: "Q3_K_M",
  13: "Q3_K_L",
  14: "Q4_K_S",
  15: "Q4_K_M",
  16: "Q5_K_S",
  17: "Q5_K_M",
  18: "Q6_K",
  19: "IQ2_XXS",
  20: "IQ2_XS",
  21: "Q2_K_S",
  22: "IQ3_XS",
  23: "IQ3_XXS",
  24: "IQ1_S",
  25: "IQ4_NL",
  26: "IQ3_S",
  27: "IQ3_M",
  28: "IQ2_S",
  29: "IQ2_M",
  30: "IQ4_XS",
  31: "IQ1_M",
  32: "BF16",
  36: "TQ1_0",
  37: "TQ2_0",
  38: "MXFP4_MOE",
  39: "NVFP4",
  40: "Q1_0",
  41: "Q2_0",
};

export function fileTypeName(t: number | null): string {
  return t === null ? "unknown" : (FILE_TYPES[t] ?? "unknown");
}

/** Ollama's format.HumanNumber, used for config.model_type ("3.2B", "494.03M"). */
export function humanNumber(n: number): string {
  const fmt = (v: number, decimals: number, unit: string) => (Number.isInteger(v) ? `${v}${unit}` : `${v.toFixed(decimals)}${unit}`);
  if (n >= 1e9) return fmt(n / 1e9, 1, "B");
  if (n >= 1e6) return fmt(n / 1e6, 2, "M");
  if (n >= 1e3) return `${Math.round(n / 1e3)}K`;
  return String(n);
}

/** A vision/audio projector rather than a language model (Ollama's isProjectorGGUF, simplified). */
export function isProjector(info: GgufInfo): boolean {
  if (info.kind === "projector" || info.kind === "mmproj") return true;
  if (!info.blockCount && (info.visionBlockCount ?? 0) > 0) return true;
  return info.architecture === "clip" && !info.blockCount;
}

// ── File names ─────────────────────────────────────────────────────────────

/** llama.cpp split naming: "<prefix>-00001-of-00003.gguf" (5 digits, 1-based). */
export const SPLIT_GGUF = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;

export function splitGgufName(fileName: string): { prefix: string; index: number; count: number } | null {
  const m = SPLIT_GGUF.exec(basename(fileName));
  if (!m) return null;
  const index = Number(m[2]);
  const count = Number(m[3]);
  if (index < 1 || count < 1 || index > count) return null;
  return { prefix: m[1]!, index, count };
}

/** Names that are by convention a vision projector, not a model of their own. */
export function looksLikeProjector(fileName: string): boolean {
  return /(^|[-_.])mmproj([-_.]|$)/i.test(basename(fileName));
}

/** Download leftovers we must never treat as a model. */
export function isPartialDownload(fileName: string): boolean {
  return /\.(part|partial|incomplete|download|crdownload|tmp|aria2)$/i.test(fileName) || /^\.|~$/.test(fileName);
}

export interface NamedGgufFile {
  /** Path relative to the group's directory root, "/"-separated (a folder, an HF repo). */
  rel: string;
  size: number;
}

export interface GgufGroup<F extends NamedGgufFile> {
  /** Display stem: the file name without .gguf, or the split prefix. */
  stem: string;
  dir: string; // "" for the top level
  /** Weights, in load order (split parts sorted by index). */
  weights: F[];
  projectors: F[];
  split: boolean;
  /** For a split set with parts missing: how many are expected. */
  incomplete?: { have: number; expected: number };
}

/**
 * Group .gguf file names into models: a split set is one model; a lone file is one model;
 * mmproj files in the same directory are attached to every model there (that is how LM
 * Studio and Hugging Face repos lay them out).
 */
export function groupGgufFiles<F extends NamedGgufFile>(files: F[]): GgufGroup<F>[] {
  const byDir = new Map<string, F[]>();
  for (const f of files) {
    if (!/\.gguf$/i.test(f.rel) || isPartialDownload(basename(f.rel))) continue;
    const dir = f.rel.includes("/") ? f.rel.slice(0, f.rel.lastIndexOf("/")) : "";
    let list = byDir.get(dir);
    if (!list) byDir.set(dir, (list = []));
    list.push(f);
  }
  const out: GgufGroup<F>[] = [];
  for (const [dir, list] of byDir) {
    const projectors = list.filter((f) => looksLikeProjector(f.rel)).sort((a, b) => a.rel.localeCompare(b.rel));
    const splits = new Map<string, { count: number; parts: Map<number, F> }>();
    for (const f of list) {
      if (looksLikeProjector(f.rel)) continue;
      const s = splitGgufName(f.rel);
      if (!s || s.count === 1) {
        out.push({ stem: basename(f.rel).replace(/\.gguf$/i, ""), dir, weights: [f], projectors, split: false });
        continue;
      }
      const key = `${s.prefix}\u0000${s.count}`;
      let g = splits.get(key);
      if (!g) splits.set(key, (g = { count: s.count, parts: new Map() }));
      g.parts.set(s.index, f);
    }
    for (const [key, g] of splits) {
      const stem = key.split("\u0000")[0]!;
      const weights = [...g.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, f]) => f);
      const group: GgufGroup<F> = { stem, dir, weights, projectors, split: true };
      if (weights.length !== g.count) group.incomplete = { have: weights.length, expected: g.count };
      out.push(group);
    }
  }
  return out.sort((a, b) => (a.dir + "/" + a.stem).localeCompare(b.dir + "/" + b.stem));
}

/** Common quantization labels found in GGUF file names, longest first. */
const QUANT_IN_NAME = /(?:^|[-_.])((?:I?Q\d(?:_[0-9A-Z]+)*(?:_[SML]|_XXS|_XS|_NL)?)|BF16|FP?16|FP?32|MXFP4(?:_MOE)?)(?=$|[-_.])/i;

export function quantFromName(stem: string): string | null {
  const m = QUANT_IN_NAME.exec(stem);
  return m ? m[1]!.toUpperCase().replace(/^FP(16|32)$/, "F$1") : null;
}

/** Ollama name parts allow letters, digits, "_", "-", "." (and must not start with punctuation). */
export function ollamaSafe(part: string, max = 80): string {
  const s = part
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^[-_.]+/, "")
    .replace(/-+/g, "-")
    .slice(0, max);
  return s || "model";
}

/**
 * The Ollama name a GGUF model installs under. With a Hugging Face repo this follows
 * Ollama's own "hf.co/<org>/<repo>:<quant>" convention; otherwise "<stem>:latest".
 */
export function ggufModelName(stem: string, repo?: string): string {
  if (repo) {
    const [org, name] = repo.split("/");
    return `hf.co/${ollamaSafe(org!)}/${ollamaSafe(name!)}:${ollamaSafe(quantFromName(stem) ?? stem)}`;
  }
  return `${ollamaSafe(stem).toLowerCase()}:latest`;
}
