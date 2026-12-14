import { createHash } from "node:crypto";
import { GATED_NOTE, LICENSE_TERMS_LABEL, LICENSE_TERMS_NOTE, NO_WARRANTY_NOTE } from "../license.js";
import { BRANDS_PAGE_JS } from "./brands-page.js";
import { LOOKALIKE_PAGE_JS } from "./lookalike-page.js";

/**
 * The public catalog page every indexer serves at "/" (and "/m/<filesId>" for a model).
 *
 * One static, self-contained HTML document: inline CSS and a small vanilla script that reads
 * the same-origin JSON API (/health, /catalog, /models/:filesId) and renders everything in the
 * browser. The server never interpolates catalog data into this HTML: names, licences and
 * reasons come from untrusted manifests, and the script only ever writes them with
 * textContent. Because the document is the same for every request, the inline script and
 * style are pinned by their SHA-256 in the Content-Security-Policy (no nonce), and the
 * response carries a stable ETag.
 *
 * Halo hosts no model files. The page links to the source a listing names, tells people how to
 * fetch a model with the app or the CLI, and offers a magnet link and (when this indexer holds
 * it) the .torrent file for every file, so any torrent client can fetch it from peers.
 *
 * The page makes no third-party requests: no web fonts, no analytics, nothing but this origin.
 */

const LOGO = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI1MTIiIGhlaWdodD0iNTEyIiB2aWV3Qm94PSIwIDAgNTEyIDUxMiI+CiAgPHRpdGxlPkhBTE8gdG9rZW4gbWFyazwvdGl0bGU+CgogIDxkZWZzPjxjbGlwUGF0aCBpZD0iaGFsby1jbGlwIj48Y2lyY2xlIGN4PSIyNTYuMCIgY3k9IjI1Ni4wIiByPSIyNTYuMCIvPjwvY2xpcFBhdGg+PC9kZWZzPgogIDxjaXJjbGUgY3g9IjI1Ni4wIiBjeT0iMjU2LjAiIHI9IjI1Ni4wIiBmaWxsPSIjMDgwOTBGIi8+CiAgPGcgY2xpcC1wYXRoPSJ1cmwoI2hhbG8tY2xpcCkiIHNoYXBlLXJlbmRlcmluZz0iY3Jpc3BFZGdlcyI+CiAgICA8cmVjdCB4PSIwLjAwIiB5PSIyMjcuODQiIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMjUuNjAiIGZpbGw9IiNGRkZGRkYiLz4KICAgIDxyZWN0IHg9IjAuMDAiIHk9IjI1My40NCIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIxNS4zNiIgZmlsbD0iI0ZGRTg3OCIvPgogICAgPHJlY3QgeD0iMC4wMCIgeT0iMjY4LjgwIiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjM2Ljg2IiBmaWxsPSIjRkZDODAwIi8+CiAgICA8cmVjdCB4PSIwLjAwIiB5PSIzMDUuNjYiIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMzYuODYiIGZpbGw9IiNGRjg0MDAiLz4KICAgIDxyZWN0IHg9IjAuMDAiIHk9IjM0Mi41MyIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIzNi44NiIgZmlsbD0iI0YwMzQyOCIvPgogICAgPHJlY3QgeD0iMC4wMCIgeT0iMzc5LjM5IiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjM2Ljg2IiBmaWxsPSIjRDYxRjhBIi8+CiAgICA8cmVjdCB4PSIwLjAwIiB5PSI0MTYuMjYiIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMzYuODYiIGZpbGw9IiM5NjJDQ0QiLz4KICAgIDxyZWN0IHg9IjAuMDAiIHk9IjQ1My4xMiIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIzNi44NiIgZmlsbD0iIzNDNDBFMSIvPgogICAgPHJlY3QgeD0iMC4wMCIgeT0iNDg5Ljk4IiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjM2Ljg2IiBmaWxsPSIjMUM4MkYyIi8+CiAgICA8cmVjdCB4PSIwLjAwIiB5PSI1MjYuODUiIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMzYuODYiIGZpbGw9IiMwMEI0RTYiLz4KICAgIDxyZWN0IHg9IjEwMi40MCIgeT0iMTk4LjY2IiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjI1LjYwIiBmaWxsPSIjRkZGRkZGIi8+CiAgICA8cmVjdCB4PSIxMDIuNDAiIHk9IjIyNC4yNiIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIxNS4zNiIgZmlsbD0iI0ZGRTg3OCIvPgogICAgPHJlY3QgeD0iMTAyLjQwIiB5PSIyMzkuNjIiIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMzYuODYiIGZpbGw9IiNGRkM4MDAiLz4KICAgIDxyZWN0IHg9IjEwMi40MCIgeT0iMjc2LjQ4IiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjM2Ljg2IiBmaWxsPSIjRkY4NDAwIi8+CiAgICA8cmVjdCB4PSIxMDIuNDAiIHk9IjMxMy4zNCIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIzNi44NiIgZmlsbD0iI0YwMzQyOCIvPgogICAgPHJlY3QgeD0iMTAyLjQwIiB5PSIzNTAuMjEiIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMzYuODYiIGZpbGw9IiNENjFGOEEiLz4KICAgIDxyZWN0IHg9IjEwMi40MCIgeT0iMzg3LjA3IiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjM2Ljg2IiBmaWxsPSIjOTYyQ0NEIi8+CiAgICA8cmVjdCB4PSIxMDIuNDAiIHk9IjQyMy45NCIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIzNi44NiIgZmlsbD0iIzNDNDBFMSIvPgogICAgPHJlY3QgeD0iMTAyLjQwIiB5PSI0NjAuODAiIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMzYuODYiIGZpbGw9IiMxQzgyRjIiLz4KICAgIDxyZWN0IHg9IjEwMi40MCIgeT0iNDk3LjY2IiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjM2Ljg2IiBmaWxsPSIjMDBCNEU2Ii8+CiAgICA8cmVjdCB4PSIyMDQuODAiIHk9IjE3NC4wOCIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIyNS42MCIgZmlsbD0iI0ZGRkZGRiIvPgogICAgPHJlY3QgeD0iMjA0LjgwIiB5PSIxOTkuNjgiIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMTUuMzYiIGZpbGw9IiNGRkU4NzgiLz4KICAgIDxyZWN0IHg9IjIwNC44MCIgeT0iMjE1LjA0IiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjM2Ljg2IiBmaWxsPSIjRkZDODAwIi8+CiAgICA8cmVjdCB4PSIyMDQuODAiIHk9IjI1MS45MCIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIzNi44NiIgZmlsbD0iI0ZGODQwMCIvPgogICAgPHJlY3QgeD0iMjA0LjgwIiB5PSIyODguNzciIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMzYuODYiIGZpbGw9IiNGMDM0MjgiLz4KICAgIDxyZWN0IHg9IjIwNC44MCIgeT0iMzI1LjYzIiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjM2Ljg2IiBmaWxsPSIjRDYxRjhBIi8+CiAgICA8cmVjdCB4PSIyMDQuODAiIHk9IjM2Mi41MCIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIzNi44NiIgZmlsbD0iIzk2MkNDRCIvPgogICAgPHJlY3QgeD0iMjA0LjgwIiB5PSIzOTkuMzYiIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMzYuODYiIGZpbGw9IiMzQzQwRTEiLz4KICAgIDxyZWN0IHg9IjIwNC44MCIgeT0iNDM2LjIyIiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjM2Ljg2IiBmaWxsPSIjMUM4MkYyIi8+CiAgICA8cmVjdCB4PSIyMDQuODAiIHk9IjQ3My4wOSIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIzNi44NiIgZmlsbD0iIzAwQjRFNiIvPgogICAgPHJlY3QgeD0iMzA3LjIwIiB5PSIxOTguNjYiIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMjUuNjAiIGZpbGw9IiNGRkZGRkYiLz4KICAgIDxyZWN0IHg9IjMwNy4yMCIgeT0iMjI0LjI2IiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjE1LjM2IiBmaWxsPSIjRkZFODc4Ii8+CiAgICA8cmVjdCB4PSIzMDcuMjAiIHk9IjIzOS42MiIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIzNi44NiIgZmlsbD0iI0ZGQzgwMCIvPgogICAgPHJlY3QgeD0iMzA3LjIwIiB5PSIyNzYuNDgiIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMzYuODYiIGZpbGw9IiNGRjg0MDAiLz4KICAgIDxyZWN0IHg9IjMwNy4yMCIgeT0iMzEzLjM0IiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjM2Ljg2IiBmaWxsPSIjRjAzNDI4Ii8+CiAgICA8cmVjdCB4PSIzMDcuMjAiIHk9IjM1MC4yMSIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIzNi44NiIgZmlsbD0iI0Q2MUY4QSIvPgogICAgPHJlY3QgeD0iMzA3LjIwIiB5PSIzODcuMDciIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMzYuODYiIGZpbGw9IiM5NjJDQ0QiLz4KICAgIDxyZWN0IHg9IjMwNy4yMCIgeT0iNDIzLjk0IiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjM2Ljg2IiBmaWxsPSIjM0M0MEUxIi8+CiAgICA8cmVjdCB4PSIzMDcuMjAiIHk9IjQ2MC44MCIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIzNi44NiIgZmlsbD0iIzFDODJGMiIvPgogICAgPHJlY3QgeD0iMzA3LjIwIiB5PSI0OTcuNjYiIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMzYuODYiIGZpbGw9IiMwMEI0RTYiLz4KICAgIDxyZWN0IHg9IjQwOS42MCIgeT0iMjI3Ljg0IiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjI1LjYwIiBmaWxsPSIjRkZGRkZGIi8+CiAgICA8cmVjdCB4PSI0MDkuNjAiIHk9IjI1My40NCIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIxNS4zNiIgZmlsbD0iI0ZGRTg3OCIvPgogICAgPHJlY3QgeD0iNDA5LjYwIiB5PSIyNjguODAiIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMzYuODYiIGZpbGw9IiNGRkM4MDAiLz4KICAgIDxyZWN0IHg9IjQwOS42MCIgeT0iMzA1LjY2IiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjM2Ljg2IiBmaWxsPSIjRkY4NDAwIi8+CiAgICA8cmVjdCB4PSI0MDkuNjAiIHk9IjM0Mi41MyIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIzNi44NiIgZmlsbD0iI0YwMzQyOCIvPgogICAgPHJlY3QgeD0iNDA5LjYwIiB5PSIzNzkuMzkiIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMzYuODYiIGZpbGw9IiNENjFGOEEiLz4KICAgIDxyZWN0IHg9IjQwOS42MCIgeT0iNDE2LjI2IiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjM2Ljg2IiBmaWxsPSIjOTYyQ0NEIi8+CiAgICA8cmVjdCB4PSI0MDkuNjAiIHk9IjQ1My4xMiIgd2lkdGg9IjEwMi40MCIgaGVpZ2h0PSIzNi44NiIgZmlsbD0iIzNDNDBFMSIvPgogICAgPHJlY3QgeD0iNDA5LjYwIiB5PSI0ODkuOTgiIHdpZHRoPSIxMDIuNDAiIGhlaWdodD0iMzYuODYiIGZpbGw9IiMxQzgyRjIiLz4KICAgIDxyZWN0IHg9IjQwOS42MCIgeT0iNTI2Ljg1IiB3aWR0aD0iMTAyLjQwIiBoZWlnaHQ9IjM2Ljg2IiBmaWxsPSIjMDBCNEU2Ii8+CiAgPC9nPgogIDxjaXJjbGUgY3g9IjI1Ni4wIiBjeT0iMjU2LjAiIHI9IjI0MC4xMyIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMDBCNEU2IiBzdHJva2Utd2lkdGg9IjMxLjc0Ii8+Cjwvc3ZnPg==";

const STYLE = String.raw`
:root{
  --paper:#ffffff;--paper-2:#f7f8fa;--wash:#f0f3f8;--line:#e3e7ee;--edge-soft:#d5dae3;--edge:#c9cfda;--ink:#08090f;--slate:#4a5162;--muted:#7a8193;
  --blue:#1c64f2;--blue-soft:#e8effe;--ok:#0a7a4b;--ok-soft:#e6f4ed;--warn:#9a5b00;--warn-soft:#fbf1e1;
  --err:#c4261c;--err-soft:#fbe9e7;
  --ease-out:cubic-bezier(.23,1,.32,1);
  --display:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
  --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;
  --sans:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
  color-scheme:light;
}
/* One appearance, the same white page as the app, whatever the system is set to. */
*{box-sizing:border-box}
html,body{margin:0}
body{background:var(--paper);color:var(--ink);font:14px/1.5 var(--sans);-webkit-text-size-adjust:100%;overflow-x:hidden}
::selection{background:var(--blue-soft);color:var(--ink)}
a{color:var(--blue);text-decoration:none;text-underline-offset:3px}
a:hover{text-decoration:underline}
button,input,select{font:inherit;color:inherit}
.ruler{height:3px;opacity:.45;background:linear-gradient(90deg,#ffe878,#ffc800,#ff8400,#f03428,#d61f8a,#962ccd,#3c40e1,#1c82f2,#00b4e6)}
.wrap{max-width:1180px;margin:0 auto;padding:0 16px}
header.top{border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:12px;padding:22px 0 8px}
.brand a.home{display:flex;align-items:center;gap:12px;color:inherit;text-decoration:none}
.brand img{width:40px;height:40px;flex:none;border-radius:50%}
.brand h1{margin:0;font:800 26px/1.1 var(--display);font-stretch:125%;letter-spacing:-.01em}
.brand .subtitle{display:block;margin-top:3px;font:500 12px/1.2 var(--mono);color:var(--muted)}
.intro[hidden]{display:none}
.how summary{cursor:pointer;width:fit-content;color:var(--slate);font-size:13.5px}
.how[open] summary{margin-bottom:8px}
.how .about-indexer{margin-top:12px}
.intro{display:grid;gap:12px;max-width:880px;padding:6px 0 20px}
.intro h2{margin:0;font:700 19px/1.3 var(--display);font-stretch:110%;letter-spacing:-.005em;text-wrap:balance;color:var(--ink)}
.lede{margin:0;color:var(--slate);max-width:72ch;font-size:15px;line-height:1.55}
.pillars{list-style:none;margin:4px 0 0;padding:0;display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px 24px}
.pillars li{color:var(--slate);font-size:13.5px;line-height:1.5;padding-top:10px;border-top:1px solid var(--line)}
.pillars b{display:block;color:var(--ink);font-weight:600;margin-bottom:2px}
@media (max-width:760px){.pillars{grid-template-columns:minmax(0,1fr)}}
.cta{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;margin-top:4px}
.btn-get{display:inline-flex;align-items:center;min-height:38px;padding:0 16px;border-radius:8px;background:var(--blue);color:#fff;font-weight:600;text-decoration:none;transition:transform 160ms var(--ease-out),filter 150ms ease}
.btn-get:hover{text-decoration:none}
.btn-get:active{transform:scale(.97)}
@media (hover:hover) and (pointer:fine){.btn-get:hover{filter:brightness(.94)}}
.cta-note{color:var(--muted);font-size:13px}
.magnet{margin-left:6px;height:24px;padding:0 8px;border:1px solid var(--line);border-radius:6px;background:var(--paper);color:var(--slate);font:500 11.5px/1 var(--sans);cursor:pointer;vertical-align:middle;transition:transform 160ms var(--ease-out),border-color 150ms ease,color 150ms ease}
.magnet:active{transform:scale(.96)}
.magnet.done{color:var(--ok);border-color:var(--ok)}
@media (hover:hover) and (pointer:fine){.magnet:hover{border-color:var(--slate);color:var(--ink)}}
.torrent-file{display:inline-flex;align-items:center;text-decoration:none}
.torrent-file:hover{text-decoration:none}
.magnet.wide{margin:0;height:30px;padding:0 12px;font-size:12.5px}
.files-actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;padding:10px 14px;border-bottom:1px solid var(--line);font-size:12.5px}
.btn-open{width:100%;justify-content:center;margin:2px 0 8px}
.small-note{color:var(--muted);font-size:13px;margin:0 0 6px}
.seed-note{margin:10px 0 0}
.about-indexer{margin:2px 0 0;color:var(--muted);font-size:13px;max-width:80ch}
.stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(132px,1fr));column-gap:18px;border-top:1px solid var(--line)}
.stat{padding:10px 0 12px;min-width:0}
.stat .k{display:block;font:500 11.5px/1.4 var(--sans);color:var(--muted)}
.stat .v{display:block;font:500 14px/1.4 var(--mono);color:var(--ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.stat .v.ok{color:var(--ok)}
.stat .v a .icon{width:12px;height:12px;vertical-align:-1px}
main{padding:20px 0 64px}
.toolbar{margin-bottom:12px}
.search{width:100%;height:46px;border:1px solid var(--edge);border-radius:10px;background:var(--paper);padding:0 14px;font-size:15px;outline:none}
.search:focus,select:focus,button:focus-visible,a:focus-visible,.seg button:focus-visible{outline:2px solid var(--blue);outline-offset:1px}
/* The arrow is drawn inside the box: left to the system, macOS draws its own over the right-hand border. */
select{height:34px;border:1px solid var(--edge);border-radius:10px;background:var(--paper) url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22%235b6474%22 stroke-width=%222.2%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22%3E%3Cpath d=%22M6.5 9.5l5.5 5.5 5.5-5.5%22/%3E%3C/svg%3E") right 9px center/14px 14px no-repeat;padding:0 30px 0 10px;-webkit-appearance:none;appearance:none;font-size:13px;color:var(--ink)}
.filters{display:flex;flex-wrap:wrap;gap:10px 16px;align-items:center;margin-bottom:12px}
.filters:last-of-type{margin-bottom:16px}
/* A row of choices on a soft ground, the chosen one raised: the same control as in the app. */
.seg{display:inline-flex;flex-wrap:wrap;max-width:100%;gap:2px;padding:4px;border:1px solid var(--edge-soft);border-radius:10px;background:var(--wash)}
.seg.wide{display:flex}
.seg button{display:inline-flex;align-items:center;gap:6px;border:1px solid transparent;border-radius:7px;background:transparent;padding:5px 12px;font-size:13px;white-space:nowrap;cursor:pointer;color:var(--slate);transition:background-color 150ms ease,color 150ms ease}
.seg button[aria-checked=true]{background:var(--paper);border-color:var(--edge-soft);color:var(--ink);font-weight:600}
.seg button .logo{width:15px;height:15px}
.seg button .n{font:500 11px/1 var(--mono);color:var(--muted)}
.families{margin-bottom:12px}
.families[hidden]{display:none}
.sortby{display:inline-flex;align-items:center;gap:8px;margin-left:auto;color:var(--slate);font-size:13px}
.filters .count{margin-left:auto}
.check{display:inline-flex;gap:7px;align-items:center;color:var(--slate);cursor:pointer;user-select:none}
.check input{accent-color:var(--blue);width:15px;height:15px;margin:0}
.count{margin-left:auto;font:500 12px/1 var(--mono);color:var(--muted)}
.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
@media (max-width:860px){.grid{grid-template-columns:minmax(0,1fr)}}
.row{display:block;border:1px solid var(--line);border-radius:8px;padding:12px 14px;color:inherit;background:var(--paper);min-width:0}
.row{transition:border-color 150ms ease,transform 160ms var(--ease-out)}
.row:active{transform:scale(.99)}
.row:hover{text-decoration:none}
@media (hover:hover) and (pointer:fine){.row:hover{border-color:var(--slate)}}
.row .name{font:500 14px/1.35 var(--mono);overflow-wrap:anywhere}
.author{color:var(--muted)}
/* Long licence statements and source names wrap inside the card at every width. */
.row .meta{display:flex;flex-wrap:wrap;gap:4px 14px;margin-top:8px;font:12px/1.4 var(--mono);color:var(--slate)}
.row .meta span{min-width:0;max-width:100%;overflow-wrap:anywhere}
.badges{display:flex;flex-wrap:wrap;gap:4px 14px;margin-top:6px;min-width:0}
.logo{flex:none;width:18px;height:18px;object-fit:contain}
.logo.initial{display:inline-grid;place-items:center;border:1px solid var(--line);border-radius:5px;font:600 10.5px/1 var(--mono);color:var(--slate)}
.row .name{display:flex;align-items:center;gap:8px}
.row .name>span{min-width:0}
.badge .logo{width:15px;height:15px}
.badge .by{font-weight:400;color:var(--slate)}
.b-variant{color:var(--ink);--badge-icon:url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22black%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22%3E%3Cpath d=%22M7 4v16%22/%3E%3Cpath d=%22M17 4v3a6 6 0 0 1-6 6H7%22/%3E%3Ccircle cx=%227%22 cy=%224%22 r=%221.5%22/%3E%3Ccircle cx=%2217%22 cy=%224%22 r=%221.5%22/%3E%3Ccircle cx=%227%22 cy=%2220%22 r=%221.5%22/%3E%3C/svg%3E")}
.b-unofficial{color:var(--slate);--badge-icon:url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22black%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22%3E%3Cpath d=%22M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18%22/%3E%3Cpath d=%22M9.6 9.4a2.5 2.5 0 0 1 4.7 1.1c0 1.6-2.3 2.1-2.3 3.5%22/%3E%3Cpath d=%22M12 17.4h.01%22/%3E%3C/svg%3E")}
.b-muted{color:var(--slate)}
.row .meta .fid{display:inline-flex;align-items:center}
.row .meta .fid .copy{width:20px;height:20px;margin-left:4px}
.badge{display:inline-flex;align-items:flex-start;gap:5px;min-width:0;max-width:100%;font:500 12.5px/1.2 var(--sans);overflow-wrap:anywhere;color:var(--slate)}.badge::before{content:"";flex:none;width:15px;height:15px;background:currentColor;-webkit-mask:var(--badge-icon) center/contain no-repeat;mask:var(--badge-icon) center/contain no-repeat}.b-ok{color:var(--ok);--badge-icon:url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22black%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22%3E%3Cpath d=%22M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z%22/%3E%3Cpath d=%22M9 12l2 2 4-4%22/%3E%3C/svg%3E")}.b-warn{color:var(--warn);--badge-icon:url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22black%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22%3E%3Cpath d=%22M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18%22/%3E%3Cpath d=%22M9.6 9.4a2.5 2.5 0 0 1 4.7 1.1c0 1.6-2.3 2.1-2.3 3.5%22/%3E%3Cpath d=%22M12 17.4h.01%22/%3E%3C/svg%3E")}.b-alert{color:var(--warn);--badge-icon:url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22black%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22%3E%3Cpath d=%22M12 4l9 16H3z%22/%3E%3Cpath d=%22M12 10v4%22/%3E%3Cpath d=%22M12 17.4h.01%22/%3E%3C/svg%3E")}.b-err{color:var(--err);--badge-icon:url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22black%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22%3E%3Cpath d=%22M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18%22/%3E%3Cpath d=%22M9 9l6 6%22/%3E%3Cpath d=%22M15 9l-6 6%22/%3E%3C/svg%3E")}.b-plain{color:var(--muted);font-weight:400}.b-plain::before{display:none}
.b-official{color:var(--blue);--badge-icon:url("data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 24 24%22 fill=%22none%22 stroke=%22black%22 stroke-width=%222%22 stroke-linecap=%22round%22 stroke-linejoin=%22round%22%3E%3Cpath d=%22M4 20V9l8-5 8 5v11%22/%3E%3Cpath d=%22M9 20v-6h6v6%22/%3E%3C/svg%3E")}
.row-note{margin-top:6px;font:12.5px/1.45 var(--sans);color:var(--slate);overflow-wrap:anywhere}
.row-note.alert{color:var(--warn)}
.notes{margin:10px 0 0;padding:0;list-style:none;font:13px/1.5 var(--sans);color:var(--slate);max-width:90ch}
.notes li{margin:0 0 4px;overflow-wrap:anywhere}
.notes li.alert{color:var(--warn)}
.notes li.bad{color:var(--err)}
.warranty{flex-basis:100%;font-family:var(--sans)}
.pill{font:500 11px/1 var(--mono);color:var(--slate);border:1px solid var(--line);border-radius:4px;padding:4px 6px;white-space:nowrap}
.seeded{color:var(--ok)}
.terms-flag{color:var(--warn)}
.filters select{height:34px}
.hybrid{font-size:11.5px;white-space:nowrap}
.empty,.note{color:var(--slate);border:1px dashed var(--line);border-radius:8px;padding:28px;text-align:center}
.err{color:var(--err)}
.back{display:inline-flex;align-items:center;gap:4px;margin-bottom:14px;font:500 13px/1 var(--sans)}
.title{font:700 24px/1.2 var(--display);font-stretch:112%;margin:0;overflow-wrap:anywhere}
.title .author{font-weight:500}
.sub{display:flex;flex-wrap:wrap;gap:6px 16px;margin:10px 0 0;color:var(--slate);font:12.5px/1.5 var(--mono)}
.sub b{font-weight:500;color:var(--ink)}
.detail{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:24px;margin-top:22px;align-items:start}
@media (max-width:960px){.detail{display:flex;flex-direction:column;align-items:stretch;gap:0}.detail>div,.detail>aside{display:contents}.c-get{order:-1}.c-files{order:1}.c-hist{order:2}.c-up{order:3}.c-seed{order:4}.c-id{order:5}}
.more{border-top:1px solid var(--line)}
.more summary{cursor:pointer;padding:10px 14px;font:500 12px/1.4 var(--mono);color:var(--blue);list-style:none}
.more summary::-webkit-details-marker{display:none}
.more summary:focus-visible{outline:2px solid var(--blue);outline-offset:-2px}
.more[open] summary{border-bottom:1px solid var(--line)}
.card{border:1px solid var(--line);border-radius:8px;background:var(--paper);margin-bottom:16px;min-width:0}
.card h2{margin:0;padding:11px 14px;border-bottom:1px solid var(--line);font:650 14px/1.3 var(--display);font-stretch:110%;color:var(--ink);display:flex;justify-content:space-between;align-items:baseline;gap:8px}
.card h2 small{font:500 11px/1.3 var(--mono);text-transform:none;letter-spacing:0;color:var(--muted)}
.card .body{padding:12px 14px}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font:12px/1.45 var(--mono);font-variant-numeric:tabular-nums}
.stat .v,.row .meta,.sub,.kv,.hist{font-variant-numeric:tabular-nums}
html{scrollbar-color:var(--line) transparent}
th{text-align:left;font:500 10.5px/1.4 var(--mono);text-transform:uppercase;letter-spacing:.07em;color:var(--muted);padding:8px 14px;border-bottom:1px solid var(--line);white-space:nowrap}
td{padding:8px 14px;border-bottom:1px solid var(--line);vertical-align:top}
tr:last-child td{border-bottom:0}
td.path{overflow-wrap:anywhere;min-width:120px;color:var(--ink)}
td.path .muted{display:block;font-size:11px}
td.num{white-space:nowrap;text-align:right}
td.nowrap{white-space:nowrap}
.kv{display:grid;grid-template-columns:auto minmax(0,1fr);gap:7px 12px;font:12px/1.45 var(--mono)}
.kv dt{color:var(--muted)}
.kv dd{margin:0;overflow-wrap:anywhere;color:var(--ink)}
.kv-stack{grid-template-columns:minmax(0,1fr);gap:2px}
.kv-stack dd{margin-bottom:10px}
.kv-stack dd:last-child{margin-bottom:0}
.kv .help{margin-top:2px;font:11.5px/1.4 var(--sans);color:var(--muted)}
.copy{display:inline-grid;place-items:center;width:24px;height:24px;border:1px solid var(--line);background:var(--paper);border-radius:6px;padding:0;margin-left:6px;color:var(--slate);cursor:pointer;vertical-align:middle;transition:transform 160ms var(--ease-out),border-color 150ms ease,color 150ms ease}
.copy svg{width:13px;height:13px}
.copy:active{transform:scale(.94)}
.copy.done{color:var(--ok);border-color:var(--ok)}
@media (hover:hover) and (pointer:fine){.copy:hover{border-color:var(--slate);color:var(--ink)}}
.icon{width:14px;height:14px;flex:none;vertical-align:-2px}
.addr{white-space:nowrap}
.get p{margin:0 0 10px;color:var(--slate)}
.cmd{display:flex;align-items:flex-start;gap:8px;background:var(--paper-2);border:1px solid var(--line);border-radius:6px;padding:9px 10px;font:12px/1.5 var(--mono);margin:0 0 12px}
.cmd code{flex:1;min-width:0;overflow-wrap:anywhere;white-space:pre-wrap;hyphens:none}
.cmd .copy{margin:0;flex:none}
.step{font:600 13px/1.3 var(--display);font-stretch:112%;color:var(--ink);margin:14px 0 6px}
.get .step:first-of-type{margin-top:4px}
.hist{list-style:none;margin:0;padding:0}
.hist li{padding:11px 14px;border-bottom:1px solid var(--line);font:12px/1.5 var(--mono)}
.hist li:last-child{border-bottom:0}
.hist .line1{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center}
.hist .muted,.muted{color:var(--muted)}
.hist .reason{margin-top:4px;color:var(--slate);font-family:var(--sans);overflow-wrap:anywhere}
.verdict{display:flex;gap:8px;align-items:flex-start;margin-top:10px;color:var(--slate)}
.proof{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;margin:8px 0 0;font:12.5px/1.6 var(--mono);color:var(--slate);font-variant-numeric:tabular-nums}
.proof .k{font:600 12.5px/1.6 var(--sans);color:var(--ink)}
.proof .sep{color:var(--line)}
.tx{white-space:nowrap}
.tx a,.addr a{display:inline-flex;align-items:center;gap:3px}
.tx .icon,.addr .icon{width:12px;height:12px;vertical-align:-1px}
.vouches{list-style:none;margin:6px 0 0;padding:0 0 0 12px;border-left:2px solid var(--line)}
.vouches li{padding:2px 0;border:0;display:flex;flex-wrap:wrap;gap:2px 10px;align-items:center}
footer{border-top:1px solid var(--line);color:var(--muted);font:12px/1.6 var(--mono);padding:18px 0 28px}
footer .wrap{display:flex;flex-wrap:wrap;gap:6px 18px}
.skeleton{height:68px;border:1px solid var(--line);border-radius:8px;background:linear-gradient(90deg,var(--paper),var(--paper-2),var(--paper));background-size:200% 100%;animation:sh 1.4s linear infinite}
@keyframes sh{to{background-position:-200% 0}}
.enter{animation:enter 200ms var(--ease-out) both}
@keyframes enter{from{opacity:0;transform:translateY(6px)}}
@media (prefers-reduced-motion:reduce){.skeleton{animation:none}.enter{animation:fade 150ms ease both}.row,.copy{transition:border-color 150ms ease,color 150ms ease}.row:active,.copy:active,.btn-get:active{transform:none}}
@keyframes fade{from{opacity:0}}
@media (max-width:560px){
  .toolbar{grid-template-columns:minmax(0,1fr)}
  .brand h1{font-size:22px}
  .brand img{width:34px;height:34px}
  .count{margin-left:0;width:100%}
  .title{font-size:20px}
}
`;

/**
 * Block explorer links, built only from validated values (0x + 64 hex for a transaction, 0x + 40
 * hex for an address) and only for Base (8453) and Base Sepolia (84532). Part of the page script;
 * exported so tests can run it on its own.
 */
export const CHAIN_LINKS = String.raw`
function explorerBase(chainId) { return chainId === 8453 ? "https://basescan.org" : chainId === 84532 ? "https://sepolia.basescan.org" : null; }
function isTxHash(h) { return typeof h === "string" && /^0x[0-9a-fA-F]{64}$/.test(h); }
function isAddress(a) { return typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a); }
function txUrl(chainId, h) { const b = explorerBase(chainId); return b && isTxHash(h) ? b + "/tx/" + h.toLowerCase() : null; }
function addressUrl(chainId, a) { const b = explorerBase(chainId); return b && isAddress(a) ? b + "/address/" + a : null; }
function chainName(chainId) { return chainId === 8453 ? "Base" : chainId === 84532 ? "Base Sepolia" : chainId ? "chain " + chainId : "chain"; }
/** Exact local date and time of a unix timestamp, or null. */
function exactTime(t) {
  if (typeof t !== "number" || !Number.isFinite(t) || t <= 0) return null;
  return new Date(t * 1000).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short" });
}
`;

/** Magnet links, as the page builds them. Part of the page script (kept apart so the tests run the same code). */
export const MAGNET_HELPERS = String.raw`
/**
 * A magnet link for one file's torrent: the infohash from the signed manifest (and, for a hybrid
 * torrent, its SHA-256 infohash too), a readable name and the size. When the file's exact address at the official source is known it adds that
 * download as a web seed (ws=), so any torrent client can fetch it even with nobody seeding; piece
 * hashes still check every byte. No trackers and no peer addresses: peers are found over the DHT.
 *
 * The address is known exactly for a repository listing (its paths are the repo's paths) and for
 * an Ollama library source (blobs are addressed by hash). A GGUF listing records only the file's
 * name, not the folder it sits in at the source, so it gets no web seed rather than a guessed one.
 */
function magnetFor(f, up, kind) {
  const ih = f.torrent && String(f.torrent.infohash || "").toLowerCase();
  if (!ih || !/^[0-9a-f]{40}$/.test(ih)) return null;
  const parts = ["xt=urn:btih:" + ih];
  // A hybrid torrent has a second, SHA-256 identifier: clients that speak BitTorrent v2 use it, the others ignore it.
  const v2 = String(f.torrent.infohashV2 || "").toLowerCase();
  if (f.torrent.piecesRoot && /^[0-9a-f]{64}$/.test(v2)) parts.push("xt=urn:btmh:1220" + v2);
  parts.push("dn=" + encodeURIComponent(String(f.path).split("/").pop() || ih));
  if (Number.isSafeInteger(f.size) && f.size > 0) parts.push("xl=" + f.size);
  const ws = webSeedFor(f, up, kind);
  if (ws) parts.push("ws=" + encodeURIComponent(ws));
  return "magnet:?" + parts.join("&");
}
function webSeedFor(f, up, kind) {
  if (!up || !/^[\w.-]+\/[\w.-]+$/.test(up.repo || "")) return null;
  const path = String(f.path);
  if (up.source === "ollama") return kind !== "repo" && /^[0-9a-f]{64}$/.test(f.sha256) ? "https://registry.ollama.ai/v2/" + up.repo + "/blobs/sha256:" + f.sha256 : null;
  if (kind !== "repo") return null;
  if (!/^[0-9a-f]{40}$/.test(up.revision || "") || path.startsWith("blobs/") || /(^|\/)\.\.(\/|$)/.test(path)) return null;
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  if (up.source === "huggingface") return "https://huggingface.co/" + up.repo + "/resolve/" + up.revision + "/" + encoded;
  if (up.source === "modelscope") return "https://modelscope.cn/models/" + up.repo + "/resolve/" + up.revision + "/" + encoded;
  return null;
}
`;

/**
 * What the page says about a listing's source, as plain data (no DOM), so tests can run it:
 * the status ("Matches <source>", never "official release"), the separate "Official org" mark,
 * the date this indexer checked, the licence the source states, gating, and every warning.
 * Part of the page script, after LOOKALIKE_PAGE_JS.
 */
export const TRUST_HELPERS = String.raw`
const MATCH_NOTE = "Identical to the named source. Not a safety review.";
const GATED_NOTE = ${JSON.stringify(GATED_NOTE)};
/** "huggingface:org/repo@<commit>" → { source, repo, revision }. */
function parseUp(s) {
  const m = /^(huggingface|modelscope|ollama):([^@\s]+)@([^\s]+)$/.exec(String(s || ""));
  return m ? { source: m[1], repo: m[2], revision: m[3] } : null;
}
/** The source as people would type it: "huggingface.co/org/repo @ abc1234", "ollama.com/library/qwen:0.5b". */
function sourceRef(up) {
  if (!up) return "";
  if (up.source === "ollama") return "ollama.com/" + (up.repo.startsWith("library/") ? "library/" + up.repo.slice(8) : up.repo) + ":" + up.revision;
  return (up.source === "modelscope" ? "modelscope.cn/" : "huggingface.co/") + up.repo + " @ " + String(up.revision).slice(0, 7);
}
/** A lab's own account (the labs list; a well-known converter is not one), or the Ollama library's own namespace. Says who runs the source, nothing else. */
function officialSource(up) {
  if (!up) return false;
  return up.source === "ollama" ? up.repo.startsWith("library/") : isLabOrg(up.repo.split("/")[0]);
}
function day(t) {
  return typeof t === "number" && Number.isFinite(t) && t > 0 ? new Date(t * 1000).toLocaleDateString("en-GB", { year: "numeric", month: "short", day: "numeric" }) : null;
}
function witnessOf(e) {
  if (e.witness && typeof e.witness === "object") return e.witness;
  // An older indexer: the verdict alone.
  if (e.upstreamVerified === true) return { state: "matched", upstream: "", witnessedAt: null };
  if (e.upstreamVerified === false) return { state: "mismatch", upstream: "", witnessedAt: null };
  return null;
}
/** Names and licences other manifests give these files, when publishers disagree. */
function otherStatements(e) {
  const seen = new Set([e.name + "\u0000" + e.license]); const out = [];
  for (const m of e.manifests || []) {
    const k = m.name + "\u0000" + m.license;
    if (seen.has(k)) continue;
    seen.add(k); out.push({ name: String(m.name), license: String(m.license), publisher: String(m.publisher), revoked: !!m.revoked });
  }
  return out;
}
/**
 * Everything the page states about a listing:
 *   status   { cls, text, title }   the main badge
 *   official bool                   the source is a lab's own account or the Ollama library
 *   standing { kind, … } | null     whose model it is: original, a variant, or unofficial (brands-page.ts); null unless it matches its source
 *   extra    [{ cls, text, title }] more badges (gated, licence differs, publishers disagree, look-alike)
 *   notes    [{ cls, text }]        full sentences shown under the badges
 */
function describe(e) {
  const w = witnessOf(e); const up = w ? parseUp(w.upstream) : null; const when = w ? day(w.witnessedAt) : null;
  const ref = up ? sourceRef(up) : "";
  const extra = []; const notes = [];
  let status; let official = false; let standing = null;
  if (e.revoked) status = { cls: "b-err", text: "Revoked", title: "Every manifest was withdrawn by its publisher" };
  else if (w && w.state === "matched") {
    status = { cls: "b-ok", text: ref ? "Matches " + ref : "Matches source", title: MATCH_NOTE };
    official = officialSource(up);
    // Whose model the source is. The base model is the source's own statement, when this indexer has read it.
    if (up) standing = sourceStanding(up, w.sourceBase);
    notes.push({ cls: "", text: MATCH_NOTE + (when ? " Checked by this indexer on " + when + "." : "") });
  } else if (w && w.state === "source-gone") {
    status = { cls: "b-warn", text: "Source no longer available" + (when ? " \u2014 matched on " + when : ""), title: "The source this listing names has been removed, renamed or made private since it was checked" };
    notes.push({ cls: "alert", text: (ref ? ref + " is" : "The named source is") + " no longer available, so it can't be compared any more." + (when ? " Every file matched it on " + when + "." : "") });
  } else if (w && w.state === "mismatch") {
    status = { cls: "b-err", text: "Source mismatch", title: "The named source does not hold these files" };
    notes.push({ cls: "bad", text: "The files are not the ones at " + (ref || "the named source") + (w.reason ? ": " + w.reason + "." : ".") });
  } else {
    status = { cls: "b-warn", text: "Unverified", title: w ? "Could not be confirmed against the named source" : "No source named, or not checked yet" };
    if (w && w.reason) notes.push({ cls: "", text: "Not confirmed against " + (ref || "the named source") + ": " + w.reason + "." });
  }
  if (w && w.sourceGated === true) { extra.push({ cls: "b-warn", text: "Gated at the source", title: GATED_NOTE }); notes.push({ cls: "alert", text: GATED_NOTE + (ref ? " (" + ref + ")." : ".") }); }
  if (w && w.sourceLicense && w.licenseDiffers) {
    extra.push({ cls: "b-alert", text: "Licence differs from source", title: "Publisher's statement: " + e.license + ". Source says: " + w.sourceLicense });
    notes.push({ cls: "alert", text: "The publisher states the licence as \u201c" + e.license + "\u201d; the source's model card says \u201c" + w.sourceLicense + "\u201d." });
  }
  if (e.publishersDisagree) {
    extra.push({ cls: "b-alert", text: "Publishers disagree", title: "Manifests for these files disagree on the name or licence" });
    const others = otherStatements(e);
    notes.push({ cls: "alert", text: "Different publishers give these files different names or licences. This page shows the earliest listing still standing; anyone can publish a listing for files they have the fingerprints of." + (others.length ? " Also listed as: " + others.slice(0, 4).map((o) => "\u201c" + shownText(o.name) + "\u201d (" + shownText(o.license) + ")").join(", ") + (others.length > 4 ? ", and " + (others.length - 4) + " more." : ".") : "") });
  }
  const look = lookalikeWarning(e.name, (w && w.upstream ? String(w.upstream).replace(/@.*$/, "") : e.upstream) || null);
  if (look) { extra.push({ cls: "b-alert", text: "Check the name", title: look }); notes.push({ cls: "alert", text: look }); }
  return { status, official, standing, source: up ? up.source : null, extra, notes, ref, when, sourceLicense: w && w.sourceLicense ? String(w.sourceLicense) : null };
}
`;

const SCRIPT = String.raw`(() => {
"use strict";
${CHAIN_LINKS}
${LOOKALIKE_PAGE_JS}
${BRANDS_PAGE_JS}
${TRUST_HELPERS}
${MAGNET_HELPERS}
const $app = document.getElementById("app");
const $stats = document.getElementById("stats");
const KIND = { files: "GGUF", repo: "Repo snapshot", ollama: "Ollama" };
// The page may sit under a path prefix; derive the API base from where it was served.
const BASE = location.pathname.replace(/\/m\/[^/]*\/?$/, "/").replace(/[^/]*$/, "");
const ORIGIN_BASE = location.origin + BASE.replace(/\/$/, "");
const state = { health: null, catalog: null, q: "", sort: "seeded", kind: "all", verified: false, terms: "any", family: "any", from: "any" };

// ── DOM helpers: text only, never HTML from data ────────────────────────────
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) for (const k of Object.keys(attrs)) {
    const v = attrs[k];
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of kids.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); }

async function getJson(path) {
  const r = await fetch(BASE + path.replace(/^\//, ""), { headers: { accept: "application/json" } });
  if (!r.ok) {
    let msg = "HTTP " + r.status;
    try { const j = await r.json(); if (j && typeof j.error === "string") msg = j.error; } catch {}
    const e = new Error(msg); e.status = r.status; throw e;
  }
  return r.json();
}

// ── Formatting ──────────────────────────────────────────────────────────────
function size(n) {
  if (!Number.isFinite(n) || n < 0) return "?";
  const u = ["B", "KB", "MB", "GB", "TB"]; let i = 0;
  while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
  return (i === 0 ? n : n.toFixed(n < 10 ? 2 : n < 100 ? 1 : 0)) + " " + u[i];
}
function short(s, a, b) { s = String(s || ""); return s.length > a + b + 1 ? s.slice(0, a) + "…" + s.slice(-b) : s; }
function lead(s, n) { s = String(s || ""); return s.length > n ? s.slice(0, n) + "\u2026" : s; }
function shortAddr(a) { return short(a, 6, 4); }
function ago(seconds) {
  if (!Number.isFinite(seconds)) return "";
  const s = Math.max(0, seconds);
  const t = [[31536000, "y"], [2592000, "mo"], [86400, "d"], [3600, "h"], [60, "min"]];
  for (const [n, u] of t) if (s >= n) return Math.floor(s / n) + " " + u + " ago";
  return "just now";
}
/**
 * Age of a block whose time isn't known yet, estimated from the synced block and the block time
 * this indexer measured from the chain's own timestamps (never an assumed constant).
 */
function blockAge(block) {
  const hl = state.health; const bt = hl && typeof hl.blockSeconds === "number" && hl.blockSeconds > 0 ? hl.blockSeconds : null;
  if (!bt || !Number.isFinite(block)) return null;
  return (hl.syncedBlock - block) * bt;
}
/** "3 d ago" from the block's real time; estimated from the block number only when the time isn't known. */
function publishedText(block, time) {
  if (typeof time === "number" && time > 0) return ago(Date.now() / 1000 - time);
  const a = blockAge(block);
  return a == null ? "block " + block : ago(a);
}
function chainId() { return state.health ? state.health.chainId : null; }
function splitName(name) {
  name = String(name || "");
  const i = name.lastIndexOf("/");
  return i < 0 ? ["", name] : [name.slice(0, i + 1), name.slice(i + 1)];
}
function nameNode(name) {
  const [author, rest] = splitName(name);
  return [author ? h("span", { class: "author", text: author }) : null, rest];
}
function firstBlock(e) {
  const ms = e.manifests || [];
  return ms.length ? Math.min(...ms.map((m) => m.blockNumber)) : 0;
}
/** Block time of the first manifest, when the indexer knows it. */
function firstTime(e) {
  const ms = (e.manifests || []).slice().sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  const t = ms.length ? ms[0].blockTime : e.proof ? e.proof.blockTime : null;
  return typeof t === "number" ? t : null;
}
function lastBlock(e) {
  const ms = e.manifests || [];
  return ms.length ? Math.max(...ms.map((m) => m.blockNumber)) : 0;
}

// A few drawn icons (static path data only): one stroke weight, currentColor.
const ICONS = {
  copy: ["M9 9h10v10H9z", "M5 15V5h10"],
  check: ["M5 12.5l4.5 4.5L19 7.5"],
  back: ["M14.5 6l-6 6 6 6"],
  ext: ["M14 5h5v5", "M19 5l-8 8", "M17 14v5H5V7h5"],
};
function icon(name, cls) {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("fill", "none"); svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2"); svg.setAttribute("stroke-linecap", "round"); svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true"); svg.setAttribute("class", cls || "icon");
  for (const d of ICONS[name]) { const p = document.createElementNS(NS, "path"); p.setAttribute("d", d); svg.append(p); }
  return svg;
}
function copyButton(value, label) {
  const name = "Copy " + (label || "");
  const b = h("button", { class: "copy", type: "button", title: name, "aria-label": name }, icon("copy", ""));
  b.addEventListener("click", async (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    try { await navigator.clipboard.writeText(value); b.replaceChildren(icon("check", "")); b.classList.add("done"); b.setAttribute("aria-label", "Copied"); }
    catch { b.title = "Copying isn't allowed here; select the text instead"; }
    setTimeout(() => { b.replaceChildren(icon("copy", "")); b.classList.remove("done"); b.setAttribute("aria-label", name); }, 1400);
  });
  return b;
}
function extLink(url, text, title) {
  return h("a", { href: url, target: "_blank", rel: "noopener noreferrer", title: title || null }, text, icon("ext"));
}
/** An address: linked to the block explorer when the chain has one, plus a copy button. */
function magnetButton(value, label, wide) {
  const b = h("button", { class: "magnet" + (wide ? " wide" : ""), type: "button", title: label, "aria-label": label }, wide ? label : "Magnet");
  b.addEventListener("click", async (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    const text = b.textContent;
    try { await navigator.clipboard.writeText(value); b.textContent = "Copied"; b.classList.add("done"); }
    catch { b.title = "Copying isn't allowed here"; }
    setTimeout(() => { b.textContent = text; b.classList.remove("done"); }, 1400);
  });
  return b;
}
function addr(a) {
  const url = addressUrl(chainId(), a);
  return h("span", { class: "addr", title: a }, url ? extLink(url, shortAddr(a), "View this address on " + chainName(chainId())) : shortAddr(a), copyButton(a, "address"));
}
/** A transaction: "tx 0x1234…abcd" linked to the explorer, plus a copy button. Nothing for an invalid hash. */
function txNode(hash, label) {
  if (!isTxHash(hash)) return null;
  const url = txUrl(chainId(), hash);
  const text = short(hash.toLowerCase(), 6, 4);
  return h("span", { class: "tx", title: hash },
    label === "" ? null : h("span", { class: "muted" }, (label || "tx") + " "),
    url ? extLink(url, text, "View the transaction on " + chainName(chainId())) : text,
    copyButton(hash.toLowerCase(), "transaction hash"));
}
/** "Mar 3, 2026, 14:02:11 CET", or the block number while the time isn't known. */
function whenNode(block, time) {
  const t = exactTime(time);
  return t ? h("span", { text: t, title: "Block " + block }) : h("span", { class: "muted", text: "block " + block });
}

/** What the stated licence broadly allows, read from its identifier alone. Mirrors licenseTerms() in src/license.ts; the indexer sends the result. */
const TERMS = ${JSON.stringify(LICENSE_TERMS_LABEL)};
const TERMS_NOTE = ${JSON.stringify(LICENSE_TERMS_NOTE)};
function termsNode(e) {
  const t = e.licenseTerms;
  if (!t || !TERMS[t]) return null;
  return h("span", { class: t === "open" ? "muted" : "terms-flag", "data-terms": t, title: TERMS_NOTE[t] }, TERMS[t]);
}
/** Marks a hybrid torrent: BitTorrent v1 and v2 in one, with a SHA-256 hash tree whose root the manifest signs. */
function hybridNode(t) {
  if (!t || !/^[0-9a-f]{64}$/.test(String(t.piecesRoot || "")) || !/^[0-9a-f]{64}$/.test(String(t.infohashV2 || ""))) return null;
  return h("span", { class: "muted hybrid", title: "Hybrid torrent (BitTorrent v1 and v2). SHA-256 infohash: " + t.infohashV2 + "\nSHA-256 pieces root: " + t.piecesRoot }, " SHA-256 tree", copyButton(t.piecesRoot, "SHA-256 pieces root"));
}
function badgeNode(b) { return h("span", { class: "badge " + b.cls, title: b.title || null }, b.text); }
/** A logo that ships with this indexer (/logo/<id>.svg). Decorative: the text next to it names the thing. */
function logoNode(id, title) { return h("img", { class: "logo", src: BASE + "logo/" + id + ".svg", alt: "", width: "18", height: "18", loading: "lazy", title: title || null }); }
/** The logo of a model's family, read from its name; a plain initial when nothing is recognised, so names line up. */
function modelLogo(e) {
  const b = modelBrand(e.name, e.upstream);
  if (b) return logoNode(b.id, b.label + " (read from the name)");
  const m = /[a-z0-9]/i.exec(String(e.name || "").replace(/^.*\//, ""));
  return h("span", { class: "logo initial", "aria-hidden": "true", text: m ? m[0].toUpperCase() : "?" });
}
/** Whose model it is, in words: "Original · Qwen", "Quantized from Qwen/Qwen3-4B (stated) · known converter", "Unofficial". */
function standingNode(s) {
  const l = standingLabel(s);
  return h("span", { class: "badge " + (l.tone === "official" ? "b-official" : s.kind === "unofficial" ? "b-unofficial" : "b-variant" + (l.tone === "unknown" ? " b-muted" : "")), "data-standing": s.kind, title: l.note },
    l.text, l.by ? h("span", { class: "by", text: " · " + l.by }) : null);
}
function badges(e, info) {
  const d = info || describe(e);
  const src = d.status.cls === "b-ok" ? sourceBrandId(d.source) : null;
  return h("span", { class: "badges" },
    h("span", { class: "badge " + d.status.cls, title: d.status.title || null }, src ? logoNode(src, "") : null, d.status.text),
    d.standing ? standingNode(d.standing) : null,
    d.extra.map(badgeNode));
}
/** "Licence (publisher's statement): X", and what the source's model card says when this indexer could read it. */
function licenceNode(e, info) {
  const differs = !!(e.witness && e.witness.licenseDiffers);
  return h("span", { title: "The publisher's own signed statement of the licence. Nobody checks it." + (info.sourceLicense ? " The source says: " + info.sourceLicense + "." : "") },
    h("span", { class: "muted" }, "licence "), h("b", { text: e.license }),
    info.sourceLicense && differs ? [h("span", { class: "muted" }, " \u00b7 source says: "), h("span", { text: info.sourceLicense })] : null);
}
/** The licence text a listing pins by hash, and whether this indexer found that exact text at the source. */
function licenceTextNode(e) {
  const lf = e.licenseFile;
  if (!lf || !/^[0-9a-f]{64}$/.test(String(lf.sha256 || ""))) return null;
  const at = e.witness ? e.witness.licenseTextAtSource : undefined;
  return h("div", { class: "help", "data-licence-text": at === true ? "at-source" : at === false ? "not-at-source" : "unchecked" },
    "Licence text pinned by SHA-256 ", h("span", { title: lf.sha256 }, lead(lf.sha256, 10)), copyButton(lf.sha256, "licence text SHA-256"),
    at === true ? " \u00b7 the same text as a licence file of the source at the pinned revision" : at === false ? " \u00b7 not a licence file of the named source" : "");
}

// ── Header stats ────────────────────────────────────────────────────────────
function stat(k, v, cls, title) { return h("div", { class: "stat" }, h("span", { class: "k", text: k }), h("span", { class: "v" + (cls ? " " + cls : ""), text: v, title: title || null })); }
/** The registry contract, linked to its Basescan page when the chain has one (plain text otherwise). */
function registryStat(hl) {
  const url = addressUrl(hl.chainId, hl.registry);
  const v = h("span", { class: "v", title: String(hl.registry || "") }, url ? extLink(url, shortAddr(hl.registry), "View the registry contract on " + chainName(hl.chainId)) : shortAddr(hl.registry));
  return h("div", { class: "stat", "data-stat": "registry" }, h("span", { class: "k", text: "Registry" }), v);
}
function renderStats() {
  clear($stats);
  const hl = state.health; const cat = state.catalog;
  if (!hl) { $stats.append(stat("Indexer", "connecting…")); return; }
  const chain = hl.chainId === 8453 ? "Base" : hl.chainId === 84532 ? "Base Sepolia" : "chain " + hl.chainId;
  const $sub = document.getElementById("subtitle"); if ($sub) $sub.textContent = "Indexer on " + chain;
  $stats.append(
    stat("Status", hl.ok ? "online" : "degraded", hl.ok ? "ok" : ""),
    stat("Chain", chain),
    stat("Synced block", Number(hl.syncedBlock).toLocaleString("en-US")),
    stat("Fingerprint", hl.fingerprint ? short(hl.fingerprint, 8, 4) : "n/a", "", hl.fingerprint || ""),
    stat("Models", cat ? String(cat.filter((e) => !e.revoked).length) : "…"),
    stat("Seeders online", typeof hl.seedersOnline === "number" ? String(hl.seedersOnline) : cat ? String(cat.filter((e) => e.seeders > 0).length) + " models seeded" : "…"),
    registryStat(hl),
  );
}

// ── List ────────────────────────────────────────────────────────────────────
function readQuery() {
  const p = new URLSearchParams(location.search);
  state.q = (p.get("q") || "").slice(0, 200);
  state.sort = ["seeded", "recent", "name", "size", "small"].includes(p.get("sort")) ? p.get("sort") : "seeded";
  state.family = /^[a-z0-9]{1,32}$/.test(p.get("family") || "") ? p.get("family") : "any";
  state.from = ["original", "quantized"].includes(p.get("from")) ? p.get("from") : "any";
  state.kind = ["files", "repo", "ollama"].includes(p.get("format")) ? p.get("format") : "all";
  state.verified = p.get("verified") === "1";
  state.terms = ["open", "conditions", "noncommercial", "unknown"].includes(p.get("licence")) ? p.get("licence") : "any";
}
function writeQuery() {
  const p = new URLSearchParams();
  if (state.q) p.set("q", state.q);
  if (state.sort !== "seeded") p.set("sort", state.sort);
  if (state.kind !== "all") p.set("format", state.kind);
  if (state.verified) p.set("verified", "1");
  if (state.terms !== "any") p.set("licence", state.terms);
  if (state.family !== "any") p.set("family", state.family);
  if (state.from !== "any") p.set("from", state.from);
  const s = p.toString();
  history.replaceState(null, "", BASE + (s ? "?" + s : ""));
}
function filtered() {
  const q = state.q.trim().toLowerCase();
  let list = (state.catalog || []).filter((e) => {
    if (state.kind !== "all" && (e.kind || "ollama") !== state.kind) return false;
    if (state.verified && !(e.upstreamVerified === true && !e.revoked)) return false; // matches its source
    if (state.terms !== "any" && (e.licenseTerms || "unknown") !== state.terms) return false;
    if (state.family !== "any" && (modelBrand(e.name, e.upstream) || {}).id !== state.family) return false;
    // Whose model: only said of a listing that matches the source it names.
    if (state.from !== "any" && !matchesOrigin(e.revoked ? null : describe(e).standing, state.from)) return false;
    if (!q) return true;
    const hay = [e.name, e.filesId, e.license, e.upstream || "", ...(e.publishers || []), ...((e.manifests || []).map((m) => m.name))];
    return hay.some((s) => String(s).toLowerCase().includes(q));
  });
  const byName = (a, b) => String(a.name).localeCompare(String(b.name));
  const live = (e) => (e.revoked ? 1 : 0);
  if (state.sort === "seeded") list.sort((a, b) => live(a) - live(b) || b.seeders - a.seeders || (b.upstreamVerified === true) - (a.upstreamVerified === true) || byName(a, b));
  else if (state.sort === "recent") list.sort((a, b) => firstBlock(b) - firstBlock(a) || byName(a, b));
  else if (state.sort === "name") list.sort(byName);
  else if (state.sort === "size") list.sort((a, b) => b.totalSize - a.totalSize || byName(a, b));
  else if (state.sort === "small") list.sort((a, b) => a.totalSize - b.totalSize || byName(a, b));
  return list;
}
function modelHref(filesId) { return BASE + "m/" + filesId; }

function rowFor(e) {
  const info = describe(e);
  const a = h("a", { class: "row", href: modelHref(e.filesId) },
    h("div", { class: "name" }, modelLogo(e), h("span", null, nameNode(e.name))),
    badges(e, info),
    // Only a finding that the files are wrong is written out in the list; everything else is a mark with a tooltip, and in full on the model's page.
    info.notes.filter((n) => n.cls === "bad").slice(0, 1).map((n) => h("div", { class: "row-note alert", text: n.text })),
    h("div", { class: "meta" },
      h("span", { class: "pill", text: KIND[e.kind || "ollama"] || e.kind }),
      h("span", { text: size(e.totalSize) }),
      licenceNode(e, info),
      termsNode(e),
      h("span", { class: e.seeders > 0 ? "seeded" : "", text: e.seeders + (e.seeders === 1 ? " seeder" : " seeders"), title: "Seeders that passed a piece challenge in the last 30 minutes" }),
      h("span", { class: "fid", title: "Files ID: one fingerprint for the whole set of files. " + e.filesId }, "Files ID " + short(e.filesId, 8, 6), copyButton(e.filesId, "Files ID")),
      h("span", { text: "published " + publishedText(firstBlock(e), firstTime(e)), title: (exactTime(firstTime(e)) ? "First published " + exactTime(firstTime(e)) + ", block " : "First published at block ") + firstBlock(e) + (lastBlock(e) !== firstBlock(e) ? "; latest signature at block " + lastBlock(e) : "") }),
    ),
  );
  a.addEventListener("click", (ev) => {
    if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button !== 0) return;
    ev.preventDefault(); navigate(modelHref(e.filesId));
  });
  return a;
}

let $grid = null, $count = null, $family = null, familiesFor = null;
/** The family menu lists the families that are in this catalog, most listings first. Filled when the catalog arrives. */
function paintFamilies() {
  if (!$family || !state.catalog || familiesFor === state.catalog) return;
  familiesFor = state.catalog;
  const count = new Map();
  for (const e of state.catalog) { const b = modelBrand(e.name, e.upstream); if (b) count.set(b.id, { label: b.label, n: ((count.get(b.id) || {}).n || 0) + 1 }); }
  const fams = [...count].map(([id, v]) => ({ id, label: BRAND_FAMILY_LABELS[id] || v.label, n: v.n })).sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));
  if (state.family !== "any" && !count.has(state.family)) state.family = "any";
  clear($family);
  $family.hidden = fams.length < 2;
  if (fams.length < 2) return;
  $family.append(segmented("Model family",
    [{ value: "any", text: "All families" }].concat(fams.map((f) => ({ value: f.id, text: f.label, logo: f.id, count: f.n }))),
    state.family, (v) => { state.family = v; writeQuery(); paintRows(); }, { class: "seg wide" }));
}
/** A row of choices, one of them on: the same control as in the app. onPick gets the value picked. */
function segmented(label, options, current, onPick, attrs) {
  const el = h("div", Object.assign({ class: "seg", role: "radiogroup", "aria-label": label }, attrs || {}));
  for (const o of options) {
    const b = h("button", { type: "button", role: "radio", "aria-checked": current === o.value ? "true" : "false", "data-value": o.value, title: o.title || null }, o.logo ? logoNode(o.logo, "") : null, o.text, o.count ? h("span", { class: "n", text: String(o.count) }) : null);
    b.addEventListener("click", () => {
      for (const x of el.children) x.setAttribute("aria-checked", x === b ? "true" : "false");
      onPick(o.value);
    });
    el.append(b);
  }
  return el;
}
function renderList() {
  document.title = "Halo Catalog";
  clear($app);
  const changed = () => { writeQuery(); paintRows(); };
  const search = h("input", { class: "search", type: "search", placeholder: "Search models, licences, publishers, filesId…", value: state.q, "aria-label": "Search models", autocomplete: "off", spellcheck: "false" });
  search.addEventListener("input", () => { state.q = search.value.slice(0, 200); changed(); });
  const sort = h("select", { "aria-label": "Sort" },
    [["seeded", "Most seeded"], ["recent", "Recently published"], ["name", "Name"], ["small", "Smallest first"], ["size", "Largest first"]].map(([v, t]) => h("option", { value: v, selected: state.sort === v }, t)));
  sort.addEventListener("change", () => { state.sort = sort.value; changed(); });
  const format = segmented("Format", [{ value: "all", text: "All formats" }, { value: "files", text: "GGUF" }, { value: "repo", text: "Repo snapshot" }, { value: "ollama", text: "Ollama" }], state.kind, (v) => { state.kind = v; changed(); }, { "data-filter": "format" });
  const from = segmented("Whose model", [
    { value: "any", text: "From anyone" },
    { value: "original", text: "Originals", title: "A listing that matches a source under the lab's own account." },
    { value: "quantized", text: "Quantized", title: "A listing that matches a source which says it is a quantization of another account's model, or a well-known converter's upload." },
  ], state.from, (v) => { state.from = v; changed(); }, { "data-filter": "from" });
  const terms = h("select", { "aria-label": "Licence terms", title: "Read from the publisher's licence statement alone. Nobody checks it." },
    [["any", "Any licence"], ["open", "Permissive"], ["conditions", "Has use conditions"], ["noncommercial", "Non-commercial only"], ["unknown", "Terms not recognised"]].map(([v, t]) => h("option", { value: v, selected: state.terms === v }, t)));
  terms.addEventListener("change", () => { state.terms = terms.value; changed(); });
  const ver = h("input", { type: "checkbox", checked: state.verified });
  ver.addEventListener("change", () => { state.verified = ver.checked; changed(); });
  // The families that are in this catalog, as buttons with their logos. Filled when the catalog arrives.
  $family = h("div", { class: "families", "data-filter": "family" }); familiesFor = null;
  $count = h("span", { class: "count" });
  $grid = h("div", { class: "grid" });
  $app.append(
    h("div", { class: "toolbar" }, search),
    h("div", { class: "filters" }, format, from, h("label", { class: "sortby" }, h("span", { text: "Sort" }), sort)),
    $family,
    h("div", { class: "filters" }, h("label", { class: "check", title: "Only models whose every file this indexer found identical to the source their listing names" }, ver, "Matches its source only"), terms, $count),
    $grid,
  );
  paintRows();
}
function paintRows() {
  if (!$grid) return;
  paintFamilies();
  clear($grid);
  if (!state.catalog) {
    if (state.catalogError) { $grid.append(h("div", { class: "empty err" }, "Could not load the catalog: " + state.catalogError)); $count.textContent = ""; return; }
    for (let i = 0; i < 6; i++) $grid.append(h("div", { class: "skeleton" }));
    $count.textContent = "loading…"; return;
  }
  const list = filtered();
  $count.textContent = list.length + " of " + state.catalog.length + " models";
  if (!list.length) { $grid.append(h("div", { class: "empty" }, state.catalog.length ? "No models match these filters." : "No models published on this registry yet.")); return; }
  const frag = document.createDocumentFragment();
  for (const e of list.slice(0, 500)) frag.append(rowFor(e));
  $grid.append(frag);
}

// ── Model page ──────────────────────────────────────────────────────────────
function upstreamLink(up) {
  if (!up || !/^[\w.-]+\/[\w.-]+$/.test(up.repo)) return null;
  const rev = /^[0-9a-f]{40}$/.test(up.revision || "") ? up.revision : null;
  if (up.source === "huggingface") return { url: "https://huggingface.co/" + up.repo + (rev ? "/tree/" + rev : ""), label: "huggingface.co/" + up.repo, host: "Hugging Face" };
  if (up.source === "modelscope") return { url: "https://modelscope.cn/models/" + up.repo + "/files" + (rev ? "?Revision=" + rev : ""), label: "modelscope.cn/" + up.repo, host: "ModelScope" };
  if (up.source === "ollama" && /^[\w.-]+$/.test(up.revision || "")) {
    const name = (up.repo.startsWith("library/") ? up.repo.slice(8) : up.repo) + ":" + up.revision;
    return { url: "https://ollama.com/" + (up.repo.startsWith("library/") ? "library/" : "") + name, label: "ollama.com/" + name, host: "the Ollama library" };
  }
  return null;
}
function upstreamOf(body) {
  const u = body && body.upstream; if (!u) return null;
  return "source" in u ? { source: u.source, repo: u.repo, revision: u.revision } : { source: u.hub, repo: u.repo, revision: u.commit };
}
/** The naming manifest's upstream, else one a later manifest added (one this indexer confirmed first). */
function upstreamFor(d, named) {
  const own = named ? upstreamOf(named.body) : null;
  if (own) return own;
  const sums = new Map(((d.entry && d.entry.manifests) || []).map((m) => [m.manifestHash, m]));
  const live = (d.manifests || []).filter((m) => !(sums.get(m.manifestHash) || {}).revoked && upstreamOf(m.body));
  const best = live.find((m) => (sums.get(m.manifestHash) || {}).upstreamVerified === true) || live[0];
  return best ? upstreamOf(best.body) : null;
}
const MEDIA = {
  "application/vnd.ollama.image.model": "weights",
  "application/vnd.ollama.image.projector": "projector",
  "application/vnd.ollama.image.template": "template",
  "application/vnd.ollama.image.params": "params",
  "application/vnd.ollama.image.license": "licence",
  "application/vnd.ollama.image.system": "system",
  "application/vnd.docker.container.image.v1+json": "config",
};
function fileRole(f) {
  if (f.role) return f.role;
  if (MEDIA[f.mediaType]) return MEDIA[f.mediaType];
  return String(f.mediaType || "").replace(/^application\/(vnd\.)?/, "");
}

function card(title, sub, ...body) {
  const key = typeof sub === "object" && sub && !(sub instanceof Node) ? sub : null;
  if (key) sub = key.sub;
  return h("section", { class: "card" + (key ? " " + key.cls : "") }, h("h2", null, h("span", { text: title }), sub ? h("small", { text: sub }) : null), ...body);
}

/**
 * "On-chain proof: Published on Base · <exact time> · tx 0x1234…abcd · by <publisher>". The
 * transaction that first published the manifest this page is named by; its calldata carries the
 * whole signed manifest. Omitted when the indexer doesn't report it (older indexers).
 */
function proofOf(e) {
  if (e.proof && isTxHash(e.proof.txHash)) return e.proof;
  const m = (e.manifests || []).find((x) => x.manifestHash === e.manifestHash && isTxHash(x.txHash));
  return m ? { txHash: m.txHash, blockNumber: m.blockNumber, blockTime: m.blockTime, publisher: m.publisher, sender: m.sender } : null;
}
function proofLine(e, d) {
  const p = proofOf(e);
  if (!p) return null;
  const sender = isAddress(p.sender) && String(p.sender).toLowerCase() !== String(p.publisher).toLowerCase() ? p.sender : null;
  return h("div", { class: "proof", "data-proof": "" },
    h("span", { class: "k" }, "On-chain proof"),
    h("span", null, "Published on " + chainName(chainId())),
    h("span", { class: "sep", "aria-hidden": "true" }, "·"), whenNode(p.blockNumber, p.blockTime),
    h("span", { class: "sep", "aria-hidden": "true" }, "·"), txNode(p.txHash, "transaction"),
    isAddress(p.publisher) ? [h("span", { class: "sep", "aria-hidden": "true" }, "·"), h("span", null, h("span", { class: "muted" }, "signed by "), addr(p.publisher))] : null,
    sender ? [h("span", { class: "sep", "aria-hidden": "true" }, "·"), h("span", null, h("span", { class: "muted" }, "sent by "), addr(sender))] : null,
  );
}
/** Vouches for one manifest, each with its time and transaction. */
function vouchList(vouches, manifestHash) {
  const mine = vouches.filter((v) => String(v.manifestHash).toLowerCase() === String(manifestHash).toLowerCase());
  if (!mine.length) return null;
  const shown = mine.slice(0, 20);
  return h("ul", { class: "vouches", "aria-label": "Vouches" },
    shown.map((v) => h("li", null, h("span", null, h("span", { class: "muted" }, "vouched by "), addr(v.attester)), whenNode(v.blockNumber, v.blockTime), txNode(v.txHash, "Transaction"))),
    mine.length > shown.length ? h("li", { class: "muted" }, "and " + (mine.length - shown.length) + " more") : null);
}

async function renderModel(filesId) {
  clear($app);
  const back = h("a", { class: "back", href: BASE }, icon("back"), "All models");
  back.addEventListener("click", (ev) => { if (ev.metaKey || ev.ctrlKey) return; ev.preventDefault(); navigate(BASE); });
  $app.append(back, h("div", { class: "skeleton" }));
  if (!/^0x[0-9a-f]{64}$/.test(filesId)) { $app.lastChild.replaceWith(h("div", { class: "note" }, "That is not a model id (expected 0x followed by 64 hex characters).")); return; }
  let d;
  try { const [m, hl] = await Promise.all([getJson("models/" + filesId), healthReady]); d = m; if (hl && !state.health) state.health = hl; }
  catch (err) {
    $app.lastChild.replaceWith(h("div", { class: "note" + (err.status === 404 ? "" : " err") }, err.status === 404 ? "This indexer has no model with that id. It lists only what is published on its registry." : "Could not load the model: " + err.message));
    return;
  }
  if (currentRoute().id !== filesId) return; // navigated away meanwhile
  const e = d.entry;
  const named = (d.manifests || []).find((m) => m.manifestHash === e.manifestHash) || (d.manifests || [])[0];
  const body = named ? named.body : null;
  const files = body && Array.isArray(body.files) ? body.files : [];
  const up = upstreamFor(d, named);
  const link = upstreamLink(up);
  const served = new Set(d.torrents || []);
  document.title = e.name + " · Halo Catalog";

  const info = describe(e);
  const top = h("div", null,
    h("h1", { class: "title" }, nameNode(e.name)),
    badges(e, info),
    info.notes.length ? h("ul", { class: "notes" }, info.notes.map((n) => h("li", { class: n.cls || null, text: n.text }))) : null,
    h("div", { class: "sub" },
      h("span", { class: "pill", text: KIND[e.kind || "ollama"] || e.kind }),
      h("span", null, h("b", { text: size(e.totalSize) }), " · " + files.length + (files.length === 1 ? " file" : " files")),
      licenceNode(e, info),
      termsNode(e),
      h("span", { class: e.seeders > 0 ? "seeded" : "" }, e.seeders + (e.seeders === 1 ? " proven seeder" : " proven seeders")),
      h("span", { title: exactTime(firstTime(e)) || null }, "published " + publishedText(firstBlock(e), firstTime(e))),
    ),
    proofLine(e, d),
  );

  // Files
  // Ollama blobs are named by their hash, which the SHA-256 column already shows: name them by role.
  const rows = files.map((f) => h("tr", null,
    /^blobs\/sha256-[0-9a-f]{64}$/.test(String(f.path))
      ? h("td", { class: "path", title: f.path }, fileRole(f), h("span", { class: "muted", text: "Ollama blob" }))
      : h("td", { class: "path", title: f.path }, String(f.path), h("span", { class: "muted", text: fileRole(f), title: f.mediaType })),
    h("td", { class: "num", text: size(f.size) }),
    h("td", { class: "nowrap", title: f.sha256 }, lead(f.sha256, 10), copyButton(f.sha256, "SHA-256")),
    h("td", { class: "nowrap", title: f.torrent ? f.torrent.infohash : "" }, f.torrent ? [lead(f.torrent.infohash, 10), copyButton(f.torrent.infohash, "infohash"), hybridNode(f.torrent), magnetFor(f, up, body.kind || "ollama") ? magnetButton(magnetFor(f, up, body.kind || "ollama"), "Copy magnet link") : null, served.has(String(f.torrent.infohash).toLowerCase()) && /^[0-9a-f]{40}$/i.test(f.torrent.infohash) ? h("a", { class: "magnet torrent-file", href: BASE + "torrents/" + String(f.torrent.infohash).toLowerCase(), download: (String(f.path).split("/").pop() || f.torrent.infohash) + ".torrent", title: "Download the .torrent file: opens straight away in Transmission, qBittorrent and others" }, ".torrent") : null] : h("span", { class: "muted" }, "none")),
  ));
  const magnets = files.map((f) => magnetFor(f, up, body.kind || "ollama")).filter(Boolean);
  const filesCard = card("Files", { cls: "c-files", sub: "SHA-256 signed by the publisher" },
    magnets.length > 1 ? h("div", { class: "files-actions" }, magnetButton(magnets.join("\n"), "Copy all " + magnets.length + " magnet links", true), h("span", { class: "muted" }, "Open in any torrent client; each file is one torrent. If a client waits on \u201cretrieving metadata\u201d, use the .torrent file instead.")) : null,
    h("div", { class: "scroll" }, h("table", null,
      h("thead", null, h("tr", null, ["File", "Size", "SHA-256", "Torrent"].map((t, i) => h("th", { class: i === 1 ? "num" : null, text: t })))),
      h("tbody", null, rows.length ? rows : h("tr", null, h("td", { colspan: "4", class: "muted", text: "No files listed." }))),
    )));

  // Manifests and revocations
  const revs = d.revocations || [];
  const oc = d.onChain || { manifests: [], vouches: [], revocations: [] };
  const revRef = new Map((oc.revocations || []).map((r) => [String(r.manifestHash).toLowerCase(), r]));
  const hist = (e.manifests || []).slice().sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex).map((m) => {
    const why = revs.filter((r) => r.body && Array.isArray(r.body.revokes) && r.body.revokes.includes(m.manifestHash) && String(r.body.publisher).toLowerCase() === String(m.publisher).toLowerCase());
    return h("li", null,
      h("div", { class: "line1" },
        h("span", null, h("span", { class: "muted" }, "publisher "), addr(m.publisher)),
        m.revoked ? h("span", { class: "badge b-err" }, "Revoked by publisher") : null,
        m.manifestHash === e.manifestHash ? h("span", { class: "badge b-plain", title: "The catalog name and licence come from this manifest" }, "names the model") : null,
      ),
      h("div", { class: "line1" },
        h("span", null, h("span", { class: "muted" }, "name "), h("span", { text: m.name })),
        h("span", null, h("span", { class: "muted" }, "licence "), h("span", { text: m.license })),
        m.attesters && m.attesters.length ? h("span", { class: "muted", title: m.attesters.join("\n") }, m.attesters.length + " attester" + (m.attesters.length === 1 ? "" : "s")) : null,
      ),
      h("div", { class: "line1" },
        h("span", null, h("span", { class: "muted" }, "signed on-chain "), whenNode(m.blockNumber, m.blockTime)),
        txNode(m.txHash, "Transaction"),
      ),
      h("div", { class: "line1 muted", title: "Listing hash (fingerprint of the signed listing, not a transaction): " + m.manifestHash }, "Listing hash " + short(m.manifestHash, 10, 6), copyButton(m.manifestHash, "listing hash")),
      vouchList(oc.vouches || [], m.manifestHash),
      why.map((r) => {
        const ref = revRef.get(String(r.manifestHash).toLowerCase());
        return h("div", { class: "reason" }, "Revocation reason: ", h("span", { text: r.body.reason || "(none given)" }),
          ref ? h("div", { class: "line1" }, h("span", null, h("span", { class: "muted" }, "revoked "), whenNode(ref.blockNumber, ref.blockTime)), txNode(ref.txHash, "Transaction")) : null);
      }),
    );
  });
  // Show the manifest that names the model (and any revocations) up front; repeat signatures fold away.
  const sorted = (e.manifests || []).slice().sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
  const keep = sorted.map((m, i) => m.manifestHash === e.manifestHash || m.revoked || m.name !== e.name || m.license !== e.license);
  const shown = hist.filter((_, i) => keep[i]);
  const folded = hist.filter((_, i) => !keep[i]);
  const histCard = card("Manifests", { cls: "c-hist", sub: sorted.length + " signed on-chain" },
    h("ul", { class: "hist" }, shown.length ? shown : hist.slice(0, 1)),
    folded.length && shown.length ? h("details", { class: "more" },
      h("summary", null, folded.length + " more signature" + (folded.length === 1 ? "" : "s") + " with the same name and licence"),
      h("ul", { class: "hist" }, folded)) : null);

  // Sidebar: get it, upstream, seeders, identity
  const pullCmd = "halo-share pull " + e.filesId + " --indexer " + ORIGIN_BASE;
  const getCard = card("Get it", { cls: "c-get", sub: null }, h("div", { class: "body get" },
    h("p", null, "Halo hosts no model files. Peers who already have this model send it to you, or it comes straight from the source its listing names; every file is checked against the signed SHA-256 before it is installed. The file list offers a magnet link and a .torrent file for any torrent client."),
    info.notes.some((n) => n.text.indexOf(GATED_NOTE) === 0) ? h("p", { class: "small-note", text: GATED_NOTE + ". Peers may still send you the files; the terms are the source's." }) : null,
    h("div", { class: "step", text: "Halo Catalog app" }),
    h("a", { class: "btn-get btn-open", href: "halo-catalog://model/" + e.filesId }, "Open in Halo Catalog"),
    h("p", { class: "small-note" }, "Opens this model in the app, ready to download. Don't have it yet? ",
      h("a", { href: "https://github.com/warden-protocol/halo-catalog", rel: "noopener noreferrer", target: "_blank" }, "Get the Halo Catalog app"), "."),
    h("div", { class: "step", text: "Command line" }),
    h("div", { class: "cmd" }, h("code", { text: pullCmd.replace(" --indexer ", "\n--indexer ") }), copyButton(pullCmd, "command")),
    e.revoked ? h("p", { class: "err" }, "Every manifest for these files was revoked by its publisher. Clients warn before installing it.") : null,
  ));
  const w = witnessOf(e);
  const st = e.revoked ? "unknown" : w ? w.state : "unknown";
  const verdict = st === "matched" ? ["b-ok", "Matches source", "Every file is identical to a file of this source at the pinned revision" + (info.when ? ", checked by this indexer on " + info.when : ", checked by this indexer") + ". The app checks again on your machine. " + MATCH_NOTE]
    : st === "source-gone" ? ["b-warn", "Source gone", "The source no longer answers (removed, renamed or made private)." + (info.when ? " Every file matched it on " + info.when + "." : "")]
    : st === "mismatch" ? ["b-err", "Mismatch", "This indexer fetched the source's listing and the files do not match it" + (w && w.reason ? " (" + w.reason + ")." : ".")]
    : ["b-warn", "Unverified", up ? (w && w.reason ? "Not confirmed: " + w.reason + "." : "Not checked by this indexer yet (or the source could not be reached).") : "The publisher named no source, so there is nothing to compare against."];
  const upCard = card("Source", { cls: "c-up", sub: link ? link.host : null }, h("div", { class: "body" },
    up ? h("dl", { class: "kv" },
      h("dt", null, "repo"), h("dd", null, link ? h("a", { href: link.url, rel: "noopener noreferrer nofollow", target: "_blank", text: link.label }) : h("span", { text: up.repo })),
      h("dt", null, up.source === "ollama" ? "tag" : "commit"), h("dd", { title: up.revision || "" }, up.revision ? lead(up.revision, 12) : "?"),
      info.when ? [h("dt", null, "checked"), h("dd", { text: info.when, title: exactTime(w.witnessedAt) || "" })] : null,
      info.sourceLicense ? [h("dt", null, "source says"), h("dd", { text: "licence " + info.sourceLicense, title: "From the source's model card" })] : null,
      w && typeof w.sourceGated === "boolean" ? [h("dt", null, "access"), h("dd", { text: w.sourceGated ? GATED_NOTE : "open at the source" })] : null,
    ) : null,
    h("div", { class: "verdict" }, h("span", { class: "badge " + verdict[0] }, verdict[1]), h("span", { text: verdict[2] })),
    info.standing ? h("div", { class: "verdict", "data-standing-note": info.standing.kind }, standingNode(info.standing), h("span", { text: standingLabel(info.standing).note })) : null,
  ));
  // Counts and freshness only: no wallet addresses or endpoints on the page.
  const seeders = d.seeders || [];
  const fresh = seeders.filter((s) => s.passed === true || (typeof s.passedAt === "number" && s.passedAt > 0)).length;
  const seedCard = card("Seeders", { cls: "c-seed", sub: null },
    seeders.length ? h("div", { class: "body" }, h("dl", { class: "kv" },
      h("dt", null, "passed a check"), h("dd", { class: fresh ? "seeded" : "", text: fresh + (fresh === 1 ? " seeder" : " seeders") + " in the last 30 min" }),
      h("dt", null, "proven"), h("dd", { text: seeders.length + (seeders.length === 1 ? " endpoint" : " endpoints") + " proven to belong to their seeder" }),
    ), h("p", { class: "small-note seed-note" }, "The app and the CLI get the endpoints to connect to; who runs them isn't shown."))
    : h("div", { class: "body muted" }, "No proven seeders right now. Clients can still fetch from the named source while it is online, or from peers found over the DHT."));
  const proof = proofOf(e);
  const FILES_ID_HELP = "Fingerprint of this exact set of files (same files, same ID)";
  const LISTING_HELP = "Fingerprint of the signed listing (name, licence, files, source); the publisher signs this";
  const idCard = card("Identity", { cls: "c-id", sub: null }, h("div", { class: "body" }, h("dl", { class: "kv kv-stack" },
    h("dt", { title: "The Base transaction that first published this listing" }, "Publish transaction · on-chain proof"),
    h("dd", { "data-id": "publish-tx" }, proof
      ? [txNode(proof.txHash, ""), h("div", { class: "help" }, whenNode(proof.blockNumber, proof.blockTime))]
      : h("span", { class: "muted", text: "not reported by this indexer" })),
    h("dt", { title: FILES_ID_HELP }, "Files ID"),
    h("dd", { title: e.filesId }, short(e.filesId, 10, 6), copyButton(e.filesId, "Files ID"), h("div", { class: "help", text: FILES_ID_HELP })),
    h("dt", { title: LISTING_HELP }, "Listing hash"),
    h("dd", { title: e.manifestHash }, short(e.manifestHash, 10, 6), copyButton(e.manifestHash, "listing hash"), h("div", { class: "help", text: LISTING_HELP + ". Not a transaction hash." })),
    h("dt", null, "publishers"), h("dd", null, (e.publishers || []).map((p) => h("div", null, addr(p)))),
    h("dt", null, "attesters"), h("dd", { text: String((e.attesters || []).length), title: "Addresses are free: attester counts are shown, never used to rank" }),
    h("dt", null, "Licence (publisher's statement)"), h("dd", null, h("span", { text: e.license }), e.licenseTerms && TERMS[e.licenseTerms] ? [" \u00b7 ", termsNode(e)] : null, info.sourceLicense ? h("div", { class: "help", text: "source says: " + info.sourceLicense }) : null, licenceTextNode(e), e.licenseTerms && TERMS_NOTE[e.licenseTerms] ? h("div", { class: "help", text: TERMS_NOTE[e.licenseTerms] }) : null, h("div", { class: "help", text: "Stated and signed by the publisher. Check the licence yourself before you use or share the model." })),
  )));

  top.classList.add("enter");
  $app.lastChild.replaceWith(top, h("div", { class: "detail enter" },
    h("div", null, filesCard, histCard),
    h("aside", null, getCard, upCard, seedCard, idCard),
  ));
}

// ── Routing ─────────────────────────────────────────────────────────────────
function currentRoute() {
  const rest = location.pathname.slice(BASE.length);
  const m = /^m\/([^/]+)\/?$/.exec(rest);
  return m ? { id: m[1].toLowerCase() } : { id: null };
}
function navigate(href) { history.pushState(null, "", href); render(); window.scrollTo(0, 0); }
function render() {
  const r = currentRoute();
  // The introduction belongs to the front page; model pages get straight to the model.
  const $intro = document.querySelector(".intro"); if ($intro) $intro.hidden = !!r.id;
  if (r.id) { $grid = null; renderModel(r.id); }
  else { readQuery(); renderList(); }
}
window.addEventListener("popstate", render);
const $home = document.getElementById("home");
$home.setAttribute("href", BASE);
$home.addEventListener("click", (ev) => { if (ev.metaKey || ev.ctrlKey) return; ev.preventDefault(); navigate(BASE); });

const healthReady = getJson("health").catch(() => null);
renderStats();
render();
healthReady.then((hl) => { if (!hl) return; state.health = hl; renderStats(); if (!currentRoute().id) paintRows(); });
healthReady.then((hl) => { if (!hl) { clear($stats); $stats.append(stat("Indexer", "unreachable", "err")); } });
getJson("catalog").then((c) => { state.catalog = Array.isArray(c) ? c : []; renderStats(); paintRows(); })
  .catch((err) => { state.catalogError = err.message; paintRows(); });
})();`;

function sha256b64(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("base64");
}

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="description" content="Halo Catalog: an open, on-chain catalog of open-weight AI models, shared peer to peer and checked byte for byte.">
<meta name="referrer" content="strict-origin-when-cross-origin">
<title>Halo Catalog</title>
<link rel="icon" href="${LOGO}">
<style>${STYLE}</style>
</head>
<body>
<div class="ruler" aria-hidden="true"></div>
<header class="top"><div class="wrap">
<div class="brand"><a href="/" id="home" class="home"><img src="${LOGO}" alt="" width="40" height="40"><span><h1>Halo Catalog</h1><span class="subtitle" id="subtitle">Indexer on Base</span></span></a></div>
<section class="intro" aria-labelledby="intro-title">
<h2 id="intro-title">An open catalog of open-weight models, kept by the people who use them</h2>
<p class="lede">Open-weight AI models, recorded on Base and shared peer to peer. A listing can't be quietly removed, and every file can be checked byte for byte.</p>
<div class="cta">
<a class="btn-get" href="https://github.com/warden-protocol/halo-catalog" rel="noopener noreferrer" target="_blank">Get the Halo Catalog app</a>
<span class="cta-note">macOS app, and a Docker image for Linux servers. Linux and Windows apps are planned.</span>
</div>
<details class="how">
<summary>How it works</summary>
<ul class="pillars">
<li><b>Hard to take down.</b> The listings live on-chain: no company can delete one or switch the catalog off. Rebuilding the catalog from Base needs an RPC that serves its history, or a snapshot from another indexer. The files themselves stay available only while someone seeds them or the source a listing names is online.</li>
<li><b>Checked, not trusted.</b> Every file is matched against its publisher's signed fingerprint, and, when a listing names a source on Hugging Face, ModelScope or the Ollama library, against that source. A match means identical to the named source. It is not a safety review.</li>
<li><b>Shared by its users.</b> Download models from the popular repositories with the Halo Catalog app and keep seeding them, so others can download them from you. This page also gives a magnet link and a .torrent file for every file, for any torrent client.</li>
</ul>
<p class="about-indexer">Anyone can run an indexer; this is one. It reads the catalog from Base, checks signatures and the sources listings name, and lists what it finds. It hosts no model files: it provides magnet links and .torrent files, and downloads come from other people's apps or straight from the named source.</p>
</details>
</section>
<div class="stats" id="stats" aria-live="polite"></div>
</div></header>
<main><div class="wrap" id="app"><noscript><p class="note">This page needs JavaScript to list the catalog. The same data is plain JSON at <a href="/catalog">/catalog</a>.</p></noscript></div></main>
<footer><div class="wrap"><span>Halo Catalog indexer</span><span>JSON API: /health · /catalog · /models/&lt;filesId&gt;</span><span>Every client re-verifies manifests and file hashes itself.</span><span class="warranty">${NO_WARRANTY_NOTE} Licences shown are each publisher's own statement.</span></div></footer>
<script>${SCRIPT}</script>
</body>
</html>
`;

/** The page, its ETag and the headers it is served with. Built once: the document is static. */
export const CATALOG_PAGE = (() => {
  const body = Buffer.from(HTML, "utf8");
  const csp = [
    "default-src 'none'",
    `script-src 'sha256-${sha256b64(SCRIPT)}'`,
    `style-src 'sha256-${sha256b64(STYLE)}'`,
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
  const etag = `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`;
  return {
    body,
    etag,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": csp,
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "x-frame-options": "DENY",
      // The same address answers with JSON or this page depending on Accept, so shared caches stay out of it.
      "cache-control": "private, max-age=60",
      vary: "Accept",
      etag,
    } as Record<string, string>,
  };
})();

/** Does this request want the HTML page rather than JSON? Only when it asks for text/html explicitly. */
export function wantsHtml(accept: string | undefined): boolean {
  if (!accept) return false;
  const parts = accept.toLowerCase().split(",").map((p) => p.trim());
  const q = (type: string) => {
    const p = parts.find((x) => x.split(";")[0]!.trim() === type);
    if (!p) return -1;
    const m = /;\s*q=([0-9.]+)/.exec(p);
    return m ? Number(m[1]) : 1;
  };
  const html = q("text/html");
  return html > 0 && html >= q("application/json");
}
