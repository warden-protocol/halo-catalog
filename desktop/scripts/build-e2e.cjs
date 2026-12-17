// Bundles test/unit.ts and test/e2e-core.ts (Core + halo-models source) for plain Node; deps stay external.
const path = require("node:path");
const pkg = require("../package.json");
require("esbuild").buildSync({
  absWorkingDir: path.resolve(__dirname, ".."),
  entryPoints: ["test/unit.ts", "test/e2e-core.ts", "test/server.ts"],
  outdir: "dist-test",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: Object.keys(pkg.dependencies),
  define: { __HALO_VERSION__: JSON.stringify(pkg.version) },
  // Before any bundled module reads its defaults: no test reaches the real gas sponsor.
  banner: { js: 'import { createRequire as __hmCreateRequire } from "node:module"; const require = __hmCreateRequire(import.meta.url); process.env.HALO_MODELS_GAS_SPONSOR ??= "";' },
  logLevel: "warning",
});
const { copyFileSync } = require("node:fs");
for (const f of ["ModelRegistry.abi.json", "ModelRegistry.bytecode.txt"]) copyFileSync(path.resolve(__dirname, "../../src", f), path.resolve(__dirname, "../dist-test", f));
