/**
 * Whose model is this? A match says a file is identical to what an account published. It doesn't
 * say whether that account made the model. This reads two things to tell the cases apart:
 * the account (a lab's own, a well-known converter, or neither: the lists in lookalike.ts) and the
 * base model the repository itself declares on Hugging Face ("quantized from Qwen/Qwen3-4B").
 *
 * The base model is the uploader's own statement. A quantized or fine-tuned file has different
 * bytes from the original, so no fingerprint can confirm it: every label built from it says "stated".
 */
import { isConverterOrg, isLabOrg } from "./lookalike.js";

export type BaseRelation = "quantized" | "finetune" | "merge" | "adapter";

/** The model a repository says it was made from. */
export interface BaseModel {
  repo: string;
  /** How it was made from it, when the repository says. */
  relation: BaseRelation | null;
}

const RELATIONS: BaseRelation[] = ["quantized", "finetune", "merge", "adapter"];
const REPO = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;

/**
 * The base model in a Hugging Face answer (search or model info): the `base_model:<relation>:<repo>`
 * tags, else the model card's `base_model` / `base_model_relation`. Null when it names none.
 * A repository can name several (a merge); the first is used.
 */
export function baseModelOf(info: { tags?: unknown; cardData?: { base_model?: unknown; base_model_relation?: unknown } | null } | null | undefined): BaseModel | null {
  const tags = Array.isArray(info?.tags) ? info.tags.filter((t): t is string => typeof t === "string") : [];
  let plain: string | null = null;
  for (const t of tags) {
    if (!t.startsWith("base_model:")) continue;
    const rest = t.slice("base_model:".length);
    const rel = RELATIONS.find((r) => rest.startsWith(`${r}:`));
    const repo = rel ? rest.slice(rel.length + 1) : rest;
    if (!REPO.test(repo)) continue;
    if (rel) return { repo, relation: rel };
    plain ??= repo;
  }
  const card = info?.cardData;
  const stated = Array.isArray(card?.base_model) ? card.base_model[0] : card?.base_model;
  const repo = plain ?? (typeof stated === "string" && REPO.test(stated.trim()) ? stated.trim() : null);
  if (!repo) return null;
  const rel = typeof card?.base_model_relation === "string" ? RELATIONS.find((r) => r === card.base_model_relation) : undefined;
  return { repo, relation: rel ?? null };
}

/**
 * "original": a lab's own account, and the repository names no other account's model as its base.
 * "lab": a lab's own account; whether it names a base model isn't known.
 * "library": the Ollama library's own namespace. `fileType` is the release's precision ("Q4_K_M",
 *   "F16") when known: full precision counts as an original, anything else as quantized.
 * "variant": the repository says it was made from another account's model. `by` is who made the variant.
 * "converter": a well-known converter's account, naming no base model.
 * "unofficial": none of the above.
 */
export type SourceStanding =
  | { kind: "original"; org: string }
  | { kind: "lab"; org: string }
  | { kind: "library"; fileType?: string }
  | { kind: "variant"; org: string; by: "lab" | "converter" | "unknown"; base: string; relation: BaseRelation | null }
  | { kind: "converter"; org: string }
  | { kind: "unofficial" };

/** Full-precision weights: what the lab released, not a quantization of it. */
const FULL_PRECISION = new Set(["F32", "F16", "BF16"]);
export function isFullPrecision(fileType: string): boolean {
  return FULL_PRECISION.has(fileType.toUpperCase());
}

/**
 * Where a source stands. `base` is the repository's declared base model: null when it declares
 * none, undefined when that couldn't be read (then a lab's account is only "lab", never "original").
 * `fileType` is an Ollama release's precision, from its config layer.
 */
export function sourceStanding(up: { source: string; repo: string }, base?: BaseModel | null, fileType?: string | null): SourceStanding {
  if (up.source === "ollama") return up.repo.startsWith("library/") ? { kind: "library", ...(fileType ? { fileType } : {}) } : { kind: "unofficial" };
  const org = up.repo.split("/")[0] ?? "";
  const who = isLabOrg(org) ? "lab" : isConverterOrg(org) ? "converter" : "unknown";
  // Its own account's model as the base (a lab's own GGUF of its own model) is not somebody else's work.
  if (base && base.repo.split("/")[0]!.toLowerCase() !== org.toLowerCase()) return { kind: "variant", org, by: who, base: base.repo, relation: base.relation };
  if (who === "lab") return base === undefined ? { kind: "lab", org } : { kind: "original", org };
  if (who === "converter") return { kind: "converter", org };
  return { kind: "unofficial" };
}

const RELATION_WORDS: Record<BaseRelation, string> = { quantized: "Quantized from", finetune: "Fine-tuned from", merge: "Merged from", adapter: "Adapter for" };

export interface StandingLabel {
  /** The main words: "Original · Qwen", "Quantized from Qwen/Qwen3-4B (stated)", "Unofficial". */
  text: string;
  /** For a variant: who made it, in two words ("known converter", "unofficial account"). */
  by: string | null;
  /** "official" for a lab's own repository or the Ollama library; "known" for a well-known converter; "unknown" otherwise. */
  tone: "official" | "known" | "unknown";
  /** One or two sentences that say what the label does and doesn't mean. */
  note: string;
}

const NOT_FILES = "It says who runs the source, nothing about the files.";

export function standingLabel(s: SourceStanding): StandingLabel {
  switch (s.kind) {
    case "original":
      return { text: `Original · ${s.org}`, by: null, tone: "official", note: `Published under ${s.org}'s own account, and it names no other account's model as its base. ${NOT_FILES}` };
    case "lab":
      return { text: `Lab account · ${s.org}`, by: null, tone: "official", note: `${s.org} is the account of the lab that makes its models. ${NOT_FILES}` };
    case "library":
      return {
        text: s.fileType ? `Ollama library · ${s.fileType}` : "Ollama library",
        by: null,
        tone: "official",
        note: `The Ollama library's own namespace.${s.fileType ? (isFullPrecision(s.fileType) ? ` Full precision (${s.fileType}), as the lab released it.` : ` Quantized to ${s.fileType} by Ollama, not the lab's own weights.`) : ""} ${NOT_FILES}`,
      };
    case "variant": {
      const by = s.by === "lab" ? "lab account" : s.by === "converter" ? "known converter" : "unofficial account";
      const tone = s.by === "unknown" ? "unknown" : "known";
      return {
        text: `${s.relation ? RELATION_WORDS[s.relation] : "Based on"} ${s.base} (stated)`,
        by,
        tone,
        note: `A variant made by ${s.org}, not the original. ${s.org} says it was made from ${s.base}; a changed file has a different fingerprint, so nothing can check that.${s.by === "unknown" ? ` ${s.org} isn't on the list of labs and well-known converters.` : ""}`,
      };
    }
    case "converter":
      return { text: "Known converter", by: null, tone: "known", note: `${s.org} is a well-known account that converts other people's models. It is not the owner of the models it carries.` };
    default:
      return { text: "Unofficial", by: null, tone: "unknown", note: "This account isn't on the list of labs and well-known converters, and the repository names no base model. Check it is the publisher you expect." };
  }
}

/** The whole label on one line, for a terminal or a title. */
export function standingText(s: SourceStanding): string {
  const l = standingLabel(s);
  return l.by ? `${l.text} · ${l.by}` : l.text;
}

/** A search filter by whose model it is. */
export type OriginFilter = "any" | "original" | "quantized";

/**
 * "original": a lab's own repository, or an Ollama library release at full precision.
 * "quantized": a repository that says it is a quantization of another account's model, one under a
 * well-known converter's account, or a quantized Ollama library release. A library release whose
 * precision isn't known is neither.
 */
export function matchesOrigin(s: SourceStanding, want: OriginFilter): boolean {
  const lib = s.kind === "library" && s.fileType ? (isFullPrecision(s.fileType) ? "full" : "quantized") : null;
  if (want === "original") return s.kind === "original" || s.kind === "lab" || lib === "full";
  if (want === "quantized") return s.kind === "converter" || (s.kind === "variant" && s.relation === "quantized") || lib === "quantized";
  return true;
}
