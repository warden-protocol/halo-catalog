import { FAMILIES, LABELS, ORGS, POPULAR_FAMILIES } from "../brands.js";
import { CONVERTER_ORGS } from "../lookalike.js";

/**
 * Which logo goes with a model (src/brands.ts) and whose model a source is (src/standing.ts), as
 * plain browser JavaScript for the catalog page's inline script. The tables come straight from
 * those files; the functions are a line-for-line port, and test/catalog-page.test.ts runs both
 * over the same names and requires the same answers. It needs isLabOrg from the look-alike block.
 */
export const BRANDS_PAGE_JS =
  `
const BRAND_FAMILIES = ${JSON.stringify(FAMILIES.map(([re, id]) => [re.source, id]))}.map(([s, id]) => [new RegExp(s), id]);
const BRAND_ORGS = ${JSON.stringify(ORGS)};
const BRAND_LABELS = ${JSON.stringify(LABELS)};
const BRAND_FAMILY_LABELS = ${JSON.stringify(Object.fromEntries(POPULAR_FAMILIES.map((f) => [f.id, f.label])))};
const CONVERTER_SET = new Set(${JSON.stringify(CONVERTER_ORGS.map((s) => s.toLowerCase()))});
` +
  String.raw`
function isConverterOrg(org) { return CONVERTER_SET.has(String(org).toLowerCase()); }
/** Which family filter a model falls under: its family when it is a popular one, else "other" (familyGroup in brands.ts). */
function familyGroup(brandId) { return typeof brandId === "string" && Object.prototype.hasOwnProperty.call(BRAND_FAMILY_LABELS, brandId) ? brandId : "other"; }
function brandOf(id) { return { id, label: BRAND_LABELS[id] || id }; }
function brandSplit(name) {
  const n = String(name).trim().toLowerCase()
    .replace(/^(https?:\/\/)?(hf\.co|huggingface\.co|modelscope\.cn(\/models)?)\//, "")
    .replace(/^(huggingface|modelscope|ollama):/, "")
    .replace(/^modelscope /, "")
    .replace(/@[0-9a-f]{7,40}$/, "");
  const i = n.indexOf("/");
  return i > 0 ? { org: n.slice(0, i), base: n.slice(i + 1) } : { org: null, base: n };
}
/** The family named first in the name, else the account it sits under; null when nothing is recognised. */
function modelBrand(...names) {
  const parts = names.filter((n) => typeof n === "string" && n.trim() !== "").map(brandSplit);
  for (const p of parts) {
    let first = null;
    for (const [re, id] of BRAND_FAMILIES) {
      const m = re.exec(p.base);
      if (m && (!first || m.index < first.at)) first = { at: m.index, id };
    }
    if (first) return brandOf(first.id);
  }
  for (const p of parts) {
    const id = p.org ? BRAND_ORGS[p.org] : undefined;
    if (id) return brandOf(id);
  }
  return null;
}
function sourceBrandId(source) { return source === "huggingface" || source === "modelscope" || source === "ollama" ? source : null; }

/** Whose model a source is: a lab's own, a variant of somebody else's (as the source states it), or neither. */
function isFullPrecision(ft) { return ["F32", "F16", "BF16"].includes(String(ft).toUpperCase()); }
function sourceStanding(up, base, fileType) {
  if (up.source === "ollama") return up.repo.startsWith("library/") ? (fileType ? { kind: "library", fileType: String(fileType) } : { kind: "library" }) : { kind: "unofficial" };
  const org = up.repo.split("/")[0] || "";
  const who = isLabOrg(org) ? "lab" : isConverterOrg(org) ? "converter" : "unknown";
  if (base && String(base.repo).split("/")[0].toLowerCase() !== org.toLowerCase()) return { kind: "variant", org, by: who, base: String(base.repo), relation: base.relation || null };
  if (who === "lab") return base === undefined ? { kind: "lab", org } : { kind: "original", org };
  if (who === "converter") return { kind: "converter", org };
  return { kind: "unofficial" };
}
const RELATION_WORDS = { quantized: "Quantized from", finetune: "Fine-tuned from", merge: "Merged from", adapter: "Adapter for" };
const NOT_FILES = "It says who runs the source, nothing about the files.";
function standingLabel(s) {
  switch (s.kind) {
    case "original": return { text: "Original · " + s.org, by: null, tone: "official", note: "Published under " + s.org + "'s own account, and it names no other account's model as its base. " + NOT_FILES };
    case "lab": return { text: "Lab account · " + s.org, by: null, tone: "official", note: s.org + " is the account of the lab that makes its models. " + NOT_FILES };
    case "library": return {
      text: s.fileType ? "Ollama library · " + s.fileType : "Ollama library", by: null, tone: "official",
      note: "The Ollama library's own namespace." + (s.fileType ? (isFullPrecision(s.fileType) ? " Full precision (" + s.fileType + "), as the lab released it." : " Quantized to " + s.fileType + " by Ollama, not the lab's own weights.") : "") + " " + NOT_FILES,
    };
    case "variant": {
      const by = s.by === "lab" ? "lab account" : s.by === "converter" ? "known converter" : "unofficial account";
      return {
        text: (s.relation && RELATION_WORDS[s.relation] ? RELATION_WORDS[s.relation] : "Based on") + " " + s.base + " (stated)", by, tone: s.by === "unknown" ? "unknown" : "known",
        note: "A variant made by " + s.org + ", not the original. " + s.org + " says it was made from " + s.base + "; a changed file has a different fingerprint, so nothing can check that." + (s.by === "unknown" ? " " + s.org + " isn't on the list of labs and well-known converters." : ""),
      };
    }
    case "converter": return { text: "Known converter", by: null, tone: "known", note: s.org + " is a well-known account that converts other people's models. It is not the owner of the models it carries." };
    default: return { text: "Unofficial", by: null, tone: "unknown", note: "This account isn't on the list of labs and well-known converters, and the repository names no base model. Check it is the publisher you expect." };
  }
}
function standingText(s) { const l = standingLabel(s); return l.by ? l.text + " · " + l.by : l.text; }
function matchesOrigin(s, want) {
  const lib = s && s.kind === "library" && s.fileType ? (isFullPrecision(s.fileType) ? "full" : "quantized") : null;
  if (want === "original") return !!s && (s.kind === "original" || s.kind === "lab" || lib === "full");
  if (want === "quantized") return !!s && (s.kind === "converter" || (s.kind === "variant" && s.relation === "quantized") || lib === "quantized");
  return true;
}
`;
