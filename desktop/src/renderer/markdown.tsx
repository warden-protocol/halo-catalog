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

export function renderMarkdown(md: string, { base }: MarkdownBase): string {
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
