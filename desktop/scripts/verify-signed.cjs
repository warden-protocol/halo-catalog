// After a signed build: confirm each app bundle is Developer ID signed, notarized
// (stapled ticket) and accepted by Gatekeeper, the way a tester's Mac will check it,
// and that each .dmg is signed, notarized and stapled too.
//
//   node scripts/verify-signed.cjs                          everything, for out/
//   node scripts/verify-signed.cjs --fuses-only [<app>...]  only the Electron fuses (works on an
//                                                           unsigned build; default: the apps in out/)
const { execFileSync } = require("node:child_process");
const { existsSync, readdirSync } = require("node:fs");

const { getCurrentFuseWire } = require("@electron/fuses");
// The package's index doesn't export FuseState; these are the bytes it writes into the binary.
const FuseState = { DISABLE: 48, ENABLE: 49 };
const { FUSES, FuseV1Options } = require("./fuses.cjs");

/** The fuses the app must ship with (scripts/fuses.cjs sets them in afterPack). */
async function checkFuses(app) {
  const wire = await getCurrentFuseWire(app);
  const wrong = [];
  for (const [fuse, want] of Object.entries(FUSES)) {
    const got = wire[fuse];
    if (got !== (want ? FuseState.ENABLE : FuseState.DISABLE)) wrong.push(`${FuseV1Options[fuse]} should be ${want ? "on" : "off"}`);
  }
  if (wrong.length) throw new Error(wrong.join("; "));
}

/** What an app's archive may hold at its top level: the built app, its dependencies, its package.json. */
const SHIPPED = new Set(["dist", "node_modules", "package.json"]);

/**
 * Throws when app.asar holds anything else (the source, tests, docs): a platform's "files" list that
 * starts with an exclusion makes electron-builder take the whole folder, and 0.0.24 and 0.0.25 shipped so.
 */
function checkAppContents(asarPath) {
  const asar = require("@electron/asar");
  const top = Object.keys(asar.getRawHeader(asarPath).header.files ?? {});
  const extra = top.filter((name) => !SHIPPED.has(name));
  if (extra.length) throw new Error(`app.asar holds what shouldn't ship: ${extra.join(", ")}`);
  if (!top.includes("dist")) throw new Error("app.asar has no dist folder");
}

exports.checkFuses = checkFuses;
exports.checkAppContents = checkAppContents;
if (require.main !== module) return;

const args = process.argv.slice(2);
const fusesOnly = args.includes("--fuses-only");
const named = args.filter((a) => !a.startsWith("--"));
const apps = named.length ? named : ["out/mac-arm64", "out/mac"].map((dir) => `${dir}/Halo Catalog.app`);

let failed = false;
(async () => {
if (fusesOnly && !apps.some((a) => existsSync(a))) throw new Error(`no app to check (looked for ${apps.join(", ")})`);
for (const app of apps) {
  if (!existsSync(app)) {
    if (named.length) throw new Error(`${app} does not exist`);
    continue;
  }
  try {
    await checkFuses(app);
    console.log(`ok   ${"fuses".padEnd(15)} ${app}`);
  } catch (e) {
    failed = true;
    console.error(`FAIL ${"fuses".padEnd(15)} ${app}\n${e.message}`);
  }
  try {
    checkAppContents(`${app}/Contents/Resources/app.asar`);
    console.log(`ok   ${"contents".padEnd(15)} ${app}`);
  } catch (e) {
    failed = true;
    console.error(`FAIL ${"contents".padEnd(15)} ${app}\n${e.message}`);
  }
  if (fusesOnly) continue;
  for (const [what, cmd, args] of [
    ["signature", "codesign", ["--verify", "--deep", "--strict", app]],
    ["stapled ticket", "xcrun", ["stapler", "validate", app]],
    ["Gatekeeper", "spctl", ["--assess", "--type", "execute", app]],
  ]) {
    try {
      execFileSync(cmd, args, { stdio: "pipe" });
      console.log(`ok   ${what.padEnd(15)} ${app}`);
    } catch (e) {
      failed = true;
      console.error(`FAIL ${what.padEnd(15)} ${app}\n${String(e.stderr || e.message)}`);
    }
  }
}
for (const name of !fusesOnly && existsSync("out") ? readdirSync("out").filter((f) => f.endsWith(".dmg")) : []) {
  const dmg = `out/${name}`;
  for (const [what, cmd, args] of [
    ["signature", "codesign", ["--verify", "--strict", dmg]],
    ["stapled ticket", "xcrun", ["stapler", "validate", dmg]],
    ["Gatekeeper", "spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", dmg]],
  ]) {
    try {
      execFileSync(cmd, args, { stdio: "pipe" });
      console.log(`ok   ${what.padEnd(15)} ${dmg}`);
    } catch (e) {
      failed = true;
      console.error(`FAIL ${what.padEnd(15)} ${dmg}\n${String(e.stderr || e.message)}`);
    }
  }
}
process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
