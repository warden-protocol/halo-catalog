// Builds dist/: main (ESM, bundles the halo-models source from ../src), preload (CJS,
// required by sandboxed renderers), renderer (React, one classic script), and icons.
const { copyFileSync, mkdirSync, readdirSync, rmSync } = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");
const { buildDefines } = require("./known-defaults.cjs");
const pkg = require("../package.json");

const root = path.resolve(__dirname, "..");
const dist = path.join(root, "dist");
const repo = path.resolve(root, "..");

rmSync(dist, { recursive: true, force: true });
for (const d of ["main", "preload", "renderer"]) mkdirSync(path.join(dist, d), { recursive: true });

// npm dependencies stay external: electron-builder ships them in node_modules (with their
// per-arch native prebuilds). Everything else, including ../src, is bundled.
const external = ["electron", ...Object.keys(pkg.dependencies)];

// Defaults baked into the app: the known publishers and indexers in known/*.json (added through
// pull requests), joined with HALO_MODELS_DEFAULT_{INDEXERS,REGISTRY,RPC,TRUSTED} from the environment
// at BUILD time (a release's own values, never committed). Runtime env (HALO_MODELS_INDEXERS / _REGISTRY /
// _RPC / _TRUSTED) still wins; saved settings win over both.
const buildDefaults = buildDefines();

esbuild.buildSync({
  absWorkingDir: root,
  entryPoints: ["src/main/index.ts"],
  outfile: "dist/main/index.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external,
  define: buildDefaults,
  // Bundled CJS-style code may still call require().
  banner: { js: 'import { createRequire as __hmCreateRequire } from "node:module"; const require = __hmCreateRequire(import.meta.url);' },
  sourcemap: false,
  logLevel: "warning",
});

// registry.ts reads these next to itself via import.meta.url, which is now dist/main.
for (const f of ["ModelRegistry.abi.json", "ModelRegistry.bytecode.txt"]) {
  copyFileSync(path.join(repo, "src", f), path.join(dist, "main", f));
}

esbuild.buildSync({
  absWorkingDir: root,
  entryPoints: ["src/preload/index.ts"],
  outfile: "dist/preload/index.cjs",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["electron"],
  logLevel: "warning",
});

esbuild.buildSync({
  absWorkingDir: root,
  entryPoints: ["src/preload/confirm.ts"],
  outfile: "dist/preload/confirm.cjs",
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  external: ["electron"],
  logLevel: "warning",
});

esbuild.buildSync({
  absWorkingDir: root,
  entryPoints: ["src/renderer/main.tsx"],
  outfile: "dist/renderer/app.js",
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "chrome130",
  jsx: "automatic",
  minify: true,
  legalComments: "none",
  define: { "process.env.NODE_ENV": '"production"' },
  logLevel: "warning",
});
for (const f of ["index.html", "styles.css"]) copyFileSync(path.join(root, "src/renderer", f), path.join(dist, "renderer", f));

// Assets and fonts are local: the renderer's CSP allows nothing off-disk.
mkdirSync(path.join(dist, "renderer/assets"), { recursive: true });
copyFileSync(path.join(root, "src/renderer/assets/halo-mark.svg"), path.join(dist, "renderer/assets/halo-mark.svg"));
// Logos sit flat next to the other assets, as brand-<id>.svg (the server serves one level only).
for (const f of readdirSync(path.join(root, "../src/logos"))) copyFileSync(path.join(root, "../src/logos", f), path.join(dist, "renderer/assets", `brand-${f}`));
const fonts = {
  "archivo.woff2": "@fontsource-variable/archivo/files/archivo-latin-wdth-normal.woff2",
  "azeret-mono.woff2": "@fontsource-variable/azeret-mono/files/azeret-mono-latin-wght-normal.woff2",
};
for (const [out, from] of Object.entries(fonts)) copyFileSync(require.resolve(from), path.join(dist, "renderer/assets", out));

require("./make-icons.cjs")(root);
console.log("built dist/");
