// After a signed build: confirm each app bundle is Developer ID signed, notarized
// (stapled ticket) and accepted by Gatekeeper, the way a tester's Mac will check it,
// and that each .dmg is signed, notarized and stapled too.
const { execFileSync } = require("node:child_process");
const { existsSync, readdirSync } = require("node:fs");

const { getCurrentFuseWire, FuseState } = require("@electron/fuses");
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

let failed = false;
(async () => {
for (const dir of ["out/mac-arm64", "out/mac"]) {
  const app = `${dir}/Halo Catalog.app`;
  if (!existsSync(app)) continue;
  try {
    await checkFuses(app);
    console.log(`ok   ${"fuses".padEnd(15)} ${app}`);
  } catch (e) {
    failed = true;
    console.error(`FAIL ${"fuses".padEnd(15)} ${app}\n${e.message}`);
  }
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
for (const name of existsSync("out") ? readdirSync("out").filter((f) => f.endsWith(".dmg")) : []) {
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
