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
