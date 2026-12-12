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

/** Shown wherever something is marked as matching its source or as verified. (Kept here, free of other imports, so every interface can use the same words.) */
export const MATCH_NOTE = "Identical to the named source. Not a safety review.";

export const OFFICIAL_ORG_NOTE = "The source's account is on the list of well-known labs and publishers, or is the Ollama library itself. It says who runs the source, nothing about the files.";

/** A few licences recognised from the text of a licence file (an Ollama licence layer has no identifier, only the text). */
const LICENSE_TEXTS: Array<[RegExp, string]> = [
  [/Apache License\s+Version 2\.0/i, "apache-2.0"],
  [/\bMIT License\b|Permission is hereby granted, free of charge/i, "mit"],
  [/LLAMA 3\.3 COMMUNITY LICENSE/i, "llama3.3"],
  [/LLAMA 3\.2 COMMUNITY LICENSE/i, "llama3.2"],
  [/LLAMA 3\.1 COMMUNITY LICENSE/i, "llama3.1"],
  [/META LLAMA 3 COMMUNITY LICENSE/i, "llama3"],
  [/Gemma Terms of Use/i, "gemma"],
  [/Tongyi Qianwen LICENSE AGREEMENT/i, "tongyi-qianwen"],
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
