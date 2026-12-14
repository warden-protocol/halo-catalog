// Builds dist-server/: the server (Node, ESM; npm dependencies stay external) and the web
// interface it serves (the same React screens as the Mac app, built for a browser).
//   dist-server/server/index.mjs     node dist-server/server/index.mjs
//   dist-server/web/                 index.html, app.js, styles.css, assets/
const { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const path = require("node:path");
const esbuild = require("esbuild");
const pkg = require("../package.json");

const root = path.resolve(__dirname, "..");
const repo = path.resolve(root, "..");
const out = path.join(root, "dist-server");

rmSync(out, { recursive: true, force: true });
for (const d of ["server", "web/assets"]) mkdirSync(path.join(out, d), { recursive: true });

// The same optional build-time defaults as the Mac app (never committed); the HALO_MODELS_* runtime
// environment wins over them, and saved settings over both.
const buildDefaults = {
  __HALO_DEFAULT_INDEXERS__: JSON.stringify(process.env.HALO_MODELS_DEFAULT_INDEXERS ?? ""),
  __HALO_DEFAULT_REGISTRY__: JSON.stringify(process.env.HALO_MODELS_DEFAULT_REGISTRY ?? ""),
  __HALO_DEFAULT_RPC__: JSON.stringify(process.env.HALO_MODELS_DEFAULT_RPC ?? ""),
  __HALO_DEFAULT_TRUSTED__: JSON.stringify(process.env.HALO_MODELS_DEFAULT_TRUSTED ?? ""),
};

esbuild.buildSync({
  absWorkingDir: root,
  entryPoints: ["src/server/main.ts"],
  outfile: "dist-server/server/index.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["electron", ...Object.keys(pkg.dependencies)],
  define: { ...buildDefaults, __HALO_VERSION__: JSON.stringify(pkg.version) },
  banner: { js: 'import { createRequire as __hmCreateRequire } from "node:module"; const require = __hmCreateRequire(import.meta.url);' },
  sourcemap: false,
  logLevel: "warning",
});
// registry.ts reads these next to itself via import.meta.url.
for (const f of ["ModelRegistry.abi.json", "ModelRegistry.bytecode.txt"]) copyFileSync(path.join(repo, "src", f), path.join(out, "server", f));

// The screens say "this Mac"; on a server they say "this server". Done on the source text, so
// every sentence follows, and nothing in the Mac app changes.
const deviceWords = {
  name: "device-words",
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/]renderer[\\/].*\.tsx?$/ }, (args) => {
      const text = readFileSync(args.path, "utf8")
        .replace(/\bthis Mac\b/g, "this server")
        .replace(/\bThis Mac\b/g, "This server");
      return { contents: text, loader: args.path.endsWith("x") ? "tsx" : "ts" };
    });
  },
};

esbuild
  .build({
    absWorkingDir: root,
    entryPoints: ["src/renderer/web.tsx"],
    outfile: "dist-server/web/app.js",
    bundle: true,
    platform: "browser",
    format: "iife",
    target: ["chrome120", "firefox120", "safari16"],
    jsx: "automatic",
    minify: true,
    legalComments: "none",
    define: { "process.env.NODE_ENV": '"production"', __HALO_SERVER__: "true" },
    plugins: [deviceWords],
    logLevel: "warning",
  })
  .then(() => {
    // The page talks to its own server only (the Mac app's page talks to nothing).
    const html = readFileSync(path.join(root, "src/renderer/index.html"), "utf8").replace("connect-src 'none'", "connect-src 'self'");
    if (!html.includes("connect-src 'self'")) throw new Error("index.html: the content security policy has changed; update build-server.cjs");
    // A browser tab wants an icon (the Mac app's window doesn't): the mark as SVG, with PNGs for browsers and home screens that need them.
    const icons = [
      '<link rel="icon" type="image/svg+xml" href="./assets/halo-mark.svg" />',
      '<link rel="icon" type="image/png" sizes="32x32" href="./assets/favicon-32.png" />',
      '<link rel="apple-touch-icon" sizes="180x180" href="./assets/favicon-180.png" />',
    ].join("\n    ");
    if (!html.includes("</head>")) throw new Error("index.html: no </head> to put the icons before");
    writeFileSync(path.join(out, "web/index.html"), html.replace("</head>", `  ${icons}\n  </head>`));
    for (const f of ["favicon-32.png", "favicon-180.png"]) copyFileSync(path.join(root, "src/renderer/assets", f), path.join(out, "web/assets", f));
    // Asked for by name by some browsers and tools whatever the page says.
    copyFileSync(path.join(root, "src/renderer/assets/favicon-32.png"), path.join(out, "web/favicon.ico"));
    copyFileSync(path.join(root, "src/renderer/styles.css"), path.join(out, "web/styles.css"));
    copyFileSync(path.join(root, "src/renderer/assets/halo-mark.svg"), path.join(out, "web/assets/halo-mark.svg"));
    for (const f of readdirSync(path.join(root, "src/renderer/assets/brands"))) copyFileSync(path.join(root, "src/renderer/assets/brands", f), path.join(out, "web/assets", `brand-${f}`));
    const fonts = {
      "archivo.woff2": "@fontsource-variable/archivo/files/archivo-latin-wdth-normal.woff2",
      "azeret-mono.woff2": "@fontsource-variable/azeret-mono/files/azeret-mono-latin-wght-normal.woff2",
    };
    for (const [name, from] of Object.entries(fonts)) copyFileSync(require.resolve(from), path.join(out, "web/assets", name));
    console.log("built dist-server/");
  })
  .catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
