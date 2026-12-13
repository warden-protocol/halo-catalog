// Model cards (README.md from Hugging Face or ModelScope) rendered as Markdown, safely.
//
// The README is untrusted text. It is turned into HTML by `marked`, then cleaned by DOMPurify
// with a short allowlist: no images, media, iframes, forms, scripts, styles, classes or ids.
// Images become a plain "Image: …" label (the page's CSP would refuse to load them anyway).
// Links lose their href: a link to Hugging Face or ModelScope keeps its address in data-href and
// opens in the browser through the main process (which checks the host again); anything else is
// shown as text with its address in the tooltip. Nothing in a card can navigate this window.
import DOMPurify from "dompurify";
import { Marked } from "marked";
import { useMemo, type MouseEvent } from "react";
import { api } from "./ui.js";

const HUB_HOSTS = new Set(["huggingface.co", "hf.co", "www.modelscope.cn", "modelscope.cn"]);

const ALLOWED_TAGS = [
  "h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "strong", "b", "em", "i", "del", "s", "u", "mark", "small",
  "code", "pre", "blockquote", "ul", "ol", "li", "table", "thead", "tbody", "tfoot", "tr", "th", "td", "a", "span",
  "div", "details", "summary", "sup", "sub", "kbd", "dl", "dt", "dd", "center",
];
const ALLOWED_ATTR = ["href", "title", "align", "colspan", "rowspan", "data-md-image", "open", "start"];

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function imageLabel(alt: string): string {
  const text = alt.trim().slice(0, 120);
  return `<span data-md-image="">${escapeHtml(text ? `Image: ${text}` : "Image")}</span>`;
}

/** Raw HTML inside a README: swap <img> for its label before sanitizing (DOMPurify drops what's left). */
function replaceImgTags(html: string): string {
  return html.replace(/<img\b[^>]*>/gi, (tag) => {
    const alt = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    return imageLabel(alt?.[1] ?? alt?.[2] ?? "");
  });
}

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    image({ text }) {
      return imageLabel(text);
    },
    html({ text }) {
      return replaceImgTags(text);
    },
  },
});

export interface MarkdownBase {
  /** Relative links resolve against this (e.g. https://huggingface.co/org/repo/blob/<commit>/). */
  base: string | null;
}

/** Is this an https page on a model hub? (The main process checks again before opening it.) */
export function isHubLink(href: string): boolean {
  try {
    const u = new URL(href);
    return u.protocol === "https:" && HUB_HOSTS.has(u.hostname) && !u.username && !u.password && !u.port;
  } catch {
    return false;
  }
}

/** A model card longer than this is cut (with a note); nobody reads more, and parsers shouldn't have to. */
export const README_MAX_CHARS = 200_000;
/** A run this long of one nesting character ("[[[[", ">>>>") is never prose; it is what makes Markdown parsers recurse until they fall over. */
const NESTING_RUN = /([\[\]()>*_`~])\1{199,}/;

/** The card as plain text, when it can't (or shouldn't) be parsed as Markdown. */
function plainCard(md: string, why: string): string {
  return "<p><em>" + escapeHtml(why) + "</em></p><pre>" + escapeHtml(md.slice(0, 20_000)) + (md.length > 20_000 ? "\n..." : "") + "</pre>";
}

/**
 * Markdown to safe HTML. A model card is untrusted and can be built to break a parser (deep
 * nesting overflows the stack; huge input takes forever), so the input is capped, pathological
 * nesting is shown as plain text, and any failure of the parser or the sanitizer falls back to
 * plain text too. This never throws: no card can blank the window.
 */
export function renderMarkdown(input: string, { base }: MarkdownBase): string {
  let md = typeof input === "string" ? input : "";
  let note = "";
  if (md.length > README_MAX_CHARS) {
    md = md.slice(0, README_MAX_CHARS);
    note = "<p><em>This model card is very long; only its first part is shown.</em></p>";
  }
  const why = "This model card couldn't be shown as formatted text, so here it is as plain text.";
  if (NESTING_RUN.test(md)) return plainCard(md, why);
  try {
    return renderParsed(md, base) + note;
  } catch {
    return plainCard(md, why);
  }
}

function renderParsed(md: string, base: string | null): string {
  const raw = marked.parse(md, { async: false });
  const purify = DOMPurify();
  purify.addHook("afterSanitizeAttributes", (node) => {
    if (node.nodeName !== "A") return;
    const href = node.getAttribute("href") ?? "";
    node.removeAttribute("href");
    if (!href || href.startsWith("#")) return;
    let abs: string | null = null;
    try {
      abs = new URL(href, base ?? undefined).href;
    } catch {
      abs = null;
    }
    if (abs && isHubLink(abs)) node.setAttribute("data-href", abs);
    else node.setAttribute("title", abs ?? href);
  });
  return purify.sanitize(raw, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    ALLOW_UNKNOWN_PROTOCOLS: false,
    FORBID_TAGS: ["img", "svg", "math", "style", "script", "iframe", "object", "embed", "form", "input", "video", "audio", "source", "picture", "link", "meta", "base"],
    FORBID_ATTR: ["style", "class", "id", "src", "srcset"],
    KEEP_CONTENT: true,
  });
}

export function Markdown({ text, base }: { text: string; base: string | null }) {
  const html = useMemo(() => renderMarkdown(text, { base }), [text, base]);
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const a = (e.target as HTMLElement).closest("a");
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute("data-href");
    if (href && isHubLink(href)) void api().openHubLink(href).catch(() => undefined);
  };
  // Sanitized above; see the note at the top of this file.
  return <div className="md" data-panel="readme" onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}
