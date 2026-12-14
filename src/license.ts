/**
 * Licences. A manifest's `license` is the publisher's own statement of the licence the files
 * were released under: free text, signed, permanent, and checked by nobody. Interfaces show it
 * as exactly that ("Licence (publisher's statement): X"), next to what the named source's model
 * card says when a witness could read it, and warn when the two differ.
 */

export const LICENSE_STATEMENT_NOTE = "You are stating the licence these files were released under. It is signed and permanent.";

export const NO_WARRANTY_NOTE = "Models come from third parties and are provided as is, without warranty of any kind. Check a model's licence and source before you use it.";

export const GATED_NOTE = "Gated at the source: you need to accept its terms there";

/** "Licence (publisher's statement): X". */
export function licenseStatement(license: string): string {
  return `Licence (publisher's statement): ${license}`;
}

/** Do two licence statements name the same licence? (Case, spaces and separators don't count.) */
export function sameLicense(a: string, b: string): boolean {
  const n = (x: string) =>
    x
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, "-")
      .replace(/-licen[sc]e$/, "");
  return n(a) === n(b);
}

/** A model card's licence field (a string, or a list whose first entry is used), trimmed; undefined when there is none. */
export function cardLicense(value: unknown): string | undefined {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === "string" && v.trim() ? v.trim().slice(0, 100) : undefined;
}

/**
 * The licence a model card states. Hugging Face uses "other" for a licence that isn't on its list
 * and puts the real identifier in `license_name` ("qwen", "deepseek", "flux-1-dev-non-commercial-license"),
 * so that name is what the card says.
 */
export function cardLicenseOf(card: { license?: unknown; license_name?: unknown } | null | undefined): string | undefined {
  const license = cardLicense(card?.license);
  if (license?.toLowerCase() !== "other") return license;
  const named = typeof card?.license_name === "string" ? card.license_name.trim().slice(0, 100) : "";
  return named || license;
}

/** Shown wherever something is marked as matching its source or as verified. (Kept here, free of other imports, so every interface can use the same words.) */
export const MATCH_NOTE = "Identical to the named source. Not a safety review.";

export const UNOFFICIAL_ORG_NOTE = "This account isn't on the list of well-known labs and publishers. It says who runs the source, nothing about the files: check it is the publisher you expect.";

export const OFFICIAL_ORG_NOTE = "The source's account is on the list of well-known labs and publishers, or is the Ollama library itself. It says who runs the source, nothing about the files.";

/** A few licences recognised from the text of a licence file (an Ollama licence layer has no identifier, only the text). */
const LICENSE_TEXTS: Array<[RegExp, string]> = [
  [/Apache License\s+Version 2\.0/i, "apache-2.0"],
  [/\bMIT License\b|Permission is hereby granted, free of charge/i, "mit"],
  [/LLAMA 4 COMMUNITY LICENSE/i, "llama4"],
  [/LLAMA 3\.3 COMMUNITY LICENSE/i, "llama3.3"],
  [/LLAMA 3\.2 COMMUNITY LICENSE/i, "llama3.2"],
  [/LLAMA 3\.1 COMMUNITY LICENSE/i, "llama3.1"],
  [/META LLAMA 3 COMMUNITY LICENSE/i, "llama3"],
  [/Gemma Terms of Use/i, "gemma"],
  [/Tongyi Qianwen LICENSE AGREEMENT/i, "tongyi-qianwen"],
  [/Qwen LICENSE AGREEMENT/i, "qwen"],
  [/DEEPSEEK LICENSE AGREEMENT/i, "deepseek"],
  [/Mistral AI Non-Production License/i, "mnpl"],
  [/Mistral AI Research License/i, "mrl"],
  [/CreativeML Open RAIL(\+\+)?-M/i, "creativeml-openrail-m"],
  [/NVIDIA Open Model License/i, "nvidia-open-model-license"],
  [/GNU GENERAL PUBLIC LICENSE\s+Version 3/i, "gpl-3.0"],
  [/BSD 3-Clause/i, "bsd-3-clause"],
  [/Creative Commons Attribution 4\.0/i, "cc-by-4.0"],
];

/** The licence a licence text is, when it is one of a few well-known ones; null otherwise (never a guess from a model's name). */
export function licenseFromText(text: string): string | null {
  const head = text.slice(0, 4000);
  for (const [re, id] of LICENSE_TEXTS) if (re.test(head)) return id;
  return null;
}

/**
 * Is this path a licence text of a model repository? ("LICENSE", "LICENSE.md", "LICENCE.txt",
 * "COPYING", "NOTICE", "USE_POLICY.md"; at the top of the repo only.)
 */
export function isLicensePath(path: string): boolean {
  return /^(licen[sc]e|copying|notice|use[_-]?policy)([.-][\w.-]*)?$/i.test(path) && !path.includes("/");
}

/** Licence files of a repo, the main one first ("LICENSE" before "NOTICE" or a use policy). */
export function licensePathsFirst(paths: string[]): string[] {
  const rank = (p: string) => (/^licen[sc]e(\.(md|txt))?$/i.test(p) ? 0 : /^licen[sc]e/i.test(p) ? 1 : /^copying/i.test(p) ? 2 : 3);
  return paths.filter(isLicensePath).sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * What a licence statement broadly allows, from its identifier alone. It reads the publisher's
 * statement; it is not legal advice and it checks nothing.
 *   "open"          permissive or public-domain style (Apache-2.0, MIT, BSD, CC-BY, CC0)
 *   "conditions"    free to use and share under conditions that go beyond attribution: a model
 *                   licence with an acceptable-use policy (Llama, Gemma, OpenRAIL), or copyleft
 *   "noncommercial" research or non-commercial use only
 *   "unknown"       not a licence this list recognises (including "other" and free text)
 */
export type LicenseTerms = "open" | "conditions" | "noncommercial" | "unknown";

const OPEN = /^(apache-2\.0|mit|mit-0|bsd(-[0-9]-clause(-clear)?)?|isc|unlicense|cc0-1\.0|cc-by-[0-9.]+|cdla-permissive-[0-9.]+|pddl|wtfpl|zlib|bsl-1\.0|postgresql|ncsa|afl-3\.0|artistic-2\.0|ecl-2\.0|ms-pl|odc-by|etalab-2\.0)$/;
const NONCOMMERCIAL = /(^|[-_ ])(nc|non-?commercial|research(-only)?|mnpl|mrl)([-_ ]|$)|research-only|non-commercial|fair-noncommercial|deepfloyd-if|^apple-amlr$/;
const CONDITIONS = /^(meta-)?(llama-?[0-9.]*(-community)?|gemma|qwen|tongyi-qianwen|deepseek|openrail(\+\+)?|creativeml-openrail-m|bigscience-openrail-m|bigscience-bloom-rail-1\.0|bigcode-openrail-m|open-mdw|apple-ascl|nvidia-open-model|.*gpl-[0-9.]+(-only|-or-later)?|mpl-2\.0|epl-[0-9.]+|eupl-[0-9.]+|osl-3\.0|cc-by-sa-[0-9.]+|cdla-sharing-[0-9.]+|odbl|gfdl|lppl-[0-9.c]+|ofl-1\.1)$/;

export function licenseTerms(license: string): LicenseTerms {
  const id = license
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-licen[sc]e$/, "");
  if (!id || id === "other" || id === "unknown") return "unknown";
  if (NONCOMMERCIAL.test(id) || /^cc-by-nc/.test(id)) return "noncommercial";
  if (OPEN.test(id)) return "open";
  if (CONDITIONS.test(id)) return "conditions";
  return "unknown";
}

/** A few plain words for each, shown next to the licence. */
export const LICENSE_TERMS_LABEL: Record<LicenseTerms, string> = {
  open: "Permissive",
  conditions: "Has use conditions",
  noncommercial: "Non-commercial only",
  unknown: "Terms not recognised",
};

export const LICENSE_TERMS_NOTE: Record<LicenseTerms, string> = {
  open: "A permissive licence: use and redistribution are allowed with attribution. Read from the publisher's statement, not checked.",
  conditions: "Use and redistribution are allowed under conditions, such as an acceptable-use policy or share-alike terms. Read the licence before you use or share it.",
  noncommercial: "The stated licence allows research or non-commercial use only. Read it before you use or share the model.",
  unknown: "The stated licence isn't one this app recognises. Read the source's licence before you use or share the model.",
};
