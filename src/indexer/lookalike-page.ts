import { COMMON_WORDS, CONFUSABLES, INVISIBLE, KNOWN_FAMILIES, KNOWN_ORGS, LAB_ORGS } from "../lookalike.js";

/**
 * The look-alike guard (src/lookalike.ts) as plain browser JavaScript, for the catalog page's
 * inline script. The lists and the tables come straight from lookalike.ts; the functions are a
 * line-for-line port, and test/catalog-page.test.ts runs both over the same names and requires
 * the same answers.
 */
export const LOOKALIKE_PAGE_JS =
  `
const KNOWN_ORGS = ${JSON.stringify(KNOWN_ORGS)};
const LAB_ORGS = ${JSON.stringify(LAB_ORGS)};
const KNOWN_FAMILIES = ${JSON.stringify(KNOWN_FAMILIES)};
const COMMON_WORDS = new Set(${JSON.stringify([...COMMON_WORDS])});
const CONFUSABLES = ${JSON.stringify(CONFUSABLES)};
const INVISIBLE = new RegExp(${JSON.stringify(INVISIBLE.source)}, "g");
` +
  String.raw`
const ORG_SET = new Set(KNOWN_ORGS.map((s) => s.toLowerCase()));
const FAMILY_SET = new Set(KNOWN_FAMILIES);
function isKnownOrg(org) { return ORG_SET.has(String(org).toLowerCase()); }
const LAB_SET = new Set(LAB_ORGS.map((s) => s.toLowerCase()));
function isLabOrg(org) { return LAB_SET.has(String(org).toLowerCase()); }
function hasInvisible(s) { INVISIBLE.lastIndex = 0; return INVISIBLE.test(s); }
function hasNonAscii(s) { return /[^\x20-\x7e]/.test(s); }
function latinize(s) {
  let out = "";
  for (const ch of s.normalize("NFKC").replace(INVISIBLE, "").normalize("NFD").replace(/[\u0300-\u036f]/g, "")) out += Object.prototype.hasOwnProperty.call(CONFUSABLES, ch) ? CONFUSABLES[ch] : ch;
  return out;
}
function confusableSkeleton(s) { return latinize(s).toLowerCase().replace(/rn/g, "m").replace(/vv/g, "w").replace(/[il1|]/g, "l").replace(/0/g, "o"); }
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]; let best = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(v); if (v < best) best = v;
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
function closeTo(word, real) {
  const r = real.toLowerCase();
  if (word.toLowerCase() === r) return false;
  if (confusableSkeleton(word) === confusableSkeleton(r)) return true;
  const d = editDistance(confusableSkeleton(word), confusableSkeleton(r), 2);
  if (r.length >= 7) return d <= 2;
  if (r.length >= 4) return d <= 1;
  return false;
}
function lookalikeOrg(org) {
  if (!org || isKnownOrg(org)) return null;
  for (const real of KNOWN_ORGS) if (closeTo(org, real)) return real;
  return null;
}
function wrapsKnownOrg(org) {
  if (!org || isKnownOrg(org)) return null;
  const o = latinize(org).toLowerCase();
  for (const real of KNOWN_ORGS) {
    const r = real.toLowerCase();
    if (r.length < 3 || o === r || o.length <= r.length) continue;
    const esc = r.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
    if (new RegExp("(^|[-_.])" + esc + "([-_.]|$)").test(o)) return real;
  }
  return null;
}
function lookalikeFamily(name) {
  const words = name.split(/[^\p{L}|]+/u).filter((w) => w.length >= 4);
  for (const word of words) {
    const lw = word.toLowerCase();
    if (FAMILY_SET.has(lw) || ORG_SET.has(lw) || COMMON_WORDS.has(lw)) continue;
    for (const fam of KNOWN_FAMILIES) {
      if (fam.length < 4) continue;
      if (closeTo(word, fam)) return { word, family: fam };
    }
  }
  return null;
}
function familyIn(name) {
  for (const word of name.split(/[^A-Za-z]+/)) {
    const lw = word.toLowerCase();
    if (lw.length >= 3 && FAMILY_SET.has(lw)) return lw;
  }
  return null;
}
function shownText(s) { const clean = s.replace(INVISIBLE, ""); return clean.length > 60 ? clean.slice(0, 60) + "\u2026" : clean; }
/** name: the listing's name. upstreamRepo: "huggingface:org/repo", "ollama:library/qwen", or nothing. */
function lookalikeWarning(name, upstreamRepo) {
  name = String(name || "");
  const repo = upstreamRepo ? String(upstreamRepo).replace(/^(huggingface|modelscope|ollama):/, "") : "";
  if (hasInvisible(name) || hasInvisible(repo)) return "This name contains hidden or text-direction characters, which can make it read as something it isn't. Treat it as suspicious.";
  const orgs = new Set();
  const parts = name.replace(/^(hf\.co|huggingface\.co|modelscope\.cn|registry\.ollama\.ai)\//i, "").split("/");
  if (parts.length >= 2) orgs.add(parts[0]);
  const upOrg = repo.split("/")[0];
  if (upOrg && repo.includes("/") && !(upstreamRepo && String(upstreamRepo).startsWith("ollama:") && upOrg === "library")) orgs.add(upOrg);
  const model = [parts.length ? parts[parts.length - 1] : name, repo.split("/").pop() || ""].join(" ");
  for (const text of [name, repo]) {
    if (!hasNonAscii(text)) continue;
    const latin = latinize(text);
    const reads = latin !== text && !hasNonAscii(latin) ? ' It reads as "' + shownText(latin) + '" but is spelled with different letters.' : "";
    return '"' + shownText(text) + '" uses letters from another alphabet.' + reads + " Look-alike letters are a common way to pass off modified models.";
  }
  for (const org of orgs) {
    const real = lookalikeOrg(org);
    if (real) return '"' + shownText(org) + '" looks like "' + real + "\" but isn't. Check this is the publisher you expect.";
  }
  for (const org of orgs) {
    const real = wrapsKnownOrg(org);
    if (real) return '"' + shownText(org) + '" contains the name "' + real + '" but is a different account. Check this is the publisher you expect.';
  }
  const fam = lookalikeFamily(model);
  if (fam) return '"' + shownText(fam.word) + '" looks like "' + fam.family + '" but is spelled differently. Look-alike names are a common way to pass off modified models.';
  const unknown = [...orgs].filter((o) => !isKnownOrg(o));
  const family = familyIn(model);
  if (family && unknown.length && unknown.length === orgs.size) {
    return 'This is a "' + family + '" model from "' + shownText(unknown[0]) + "\", which isn't on the list of well-known publishers. That is common and often fine; check the source before trusting the name.";
  }
  return null;
}
`;
