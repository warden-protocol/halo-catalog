// After a Windows build: check what can be checked without a Windows machine.
//   - the installer and the auto-update file (latest.yml) are there;
//   - the app's .exe has its fuses set and carries the asar integrity hash (without it, a fused
//     app refuses to start);
//   - the native add-ons the sharing engine loads are there for Windows x64, and the Mac ones are not.
//
//   node scripts/check-windows-package.cjs [out-dir]
const { existsSync, readdirSync, readFileSync, statSync } = require("node:fs");
const path = require("node:path");
const asar = require("@electron/asar");
const ResEdit = require("resedit");
const { checkAppContents, checkFuses } = require("./verify-signed.cjs");
const pkg = require("../package.json");

const out = path.resolve(process.argv[2] ?? path.join(__dirname, "..", "out"));
const appDir = path.join(out, "win-unpacked");
const exe = path.join(appDir, `${pkg.build.productName}.exe`);
const installer = path.join(out, `Halo-Catalog-${pkg.version}-win-x64-setup.exe`);

/** Native add-ons the sharing engine needs at run time, by package. */
const NATIVE = ["utp-native", "bufferutil", "utf-8-validate", "fs-native-extensions"];

let failed = false;
const ok = (what, detail = "") => console.log(`ok   ${what.padEnd(22)} ${detail}`);
const fail = (what, detail) => {
  failed = true;
  console.error(`FAIL ${what.padEnd(22)} ${detail}`);
};

(async () => {
  for (const [what, file] of [
    ["installer", installer],
    ["app", exe],
    ["update file", path.join(out, "latest.yml")],
  ]) {
    if (existsSync(file)) ok(what, `${path.relative(out, file)} (${Math.round(statSync(file).size / 1e6)} MB)`);
    else fail(what, `${file} is missing`);
  }
  if (!existsSync(exe)) throw new Error("no app to check");

  const latest = readFileSync(path.join(out, "latest.yml"), "utf8");
  if (latest.includes(path.basename(installer)) && /sha512: \S+/.test(latest)) ok("update file", "names the installer, with its hash");
  else fail("update file", "latest.yml doesn't name the installer with a sha512");

  try {
    await checkFuses(exe);
    ok("fuses", path.basename(exe));
  } catch (e) {
    fail("fuses", e.message);
  }

  try {
    checkAppContents(path.join(appDir, "resources", "app.asar"));
    ok("contents", "only dist, node_modules and package.json");
  } catch (e) {
    fail("contents", e.message);
  }

  const res = ResEdit.NtExecutableResource.from(ResEdit.NtExecutable.from(readFileSync(exe), { ignoreCert: true }));
  if (res.entries.some((e) => e.type === "INTEGRITY")) ok("asar integrity", "embedded in the .exe");
  else fail("asar integrity", "no INTEGRITY resource: a fused app would refuse to start");

  // A native add-on can only be loaded from a real file: electron-builder unpacks each one next to
  // app.asar and marks it "unpacked" in the archive's index. One left inside can't be loaded.
  const resources = path.join(appDir, "resources");
  const nodeFiles = [];
  const packed = [];
  const walk = (node, prefix) => {
    for (const [name, entry] of Object.entries(node.files ?? {})) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (entry.files) walk(entry, rel);
      else if (name.endsWith(".node")) {
        nodeFiles.push(rel);
        if (!entry.unpacked || !existsSync(path.join(resources, "app.asar.unpacked", ...rel.split("/")))) packed.push(rel);
      }
    }
  };
  walk(asar.getRawHeader(path.join(resources, "app.asar")).header, "");
  if (packed.length) fail("native add-ons", `not unpacked next to app.asar (can't be loaded): ${packed.join(", ")}`);
  else ok("native add-ons", `${nodeFiles.length} unpacked next to app.asar`);
  for (const name of NATIVE) {
    const win = nodeFiles.filter((f) => f.includes(`node_modules/${name}/prebuilds/win32-x64/`));
    if (win.length) ok("native add-on", `${name} (win32-x64)`);
    else fail("native add-on", `${name}: no win32-x64 prebuild shipped`);
  }
  const foreign = nodeFiles.filter((f) => /\/prebuilds\/(darwin|linux|android|ios)/.test(f));
  if (foreign.length) fail("native add-ons", `other platforms' files shipped: ${foreign.slice(0, 3).join(", ")}${foreign.length > 3 ? " …" : ""}`);
  else ok("native add-ons", "no other platforms' files");
})().then(
  () => {
    if (failed) process.exit(1);
    console.log("Windows package OK (not yet run on Windows: install it there to finish the check)");
  },
  (e) => {
    console.error(`FAIL ${e.message}`);
    process.exit(1);
  },
);
