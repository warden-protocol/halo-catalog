// After a signed build: confirm each app bundle is Developer ID signed, notarized
// (stapled ticket) and accepted by Gatekeeper, the way a tester's Mac will check it.
const { execFileSync } = require("node:child_process");
const { existsSync } = require("node:fs");

let failed = false;
for (const dir of ["out/mac-arm64", "out/mac"]) {
  const app = `${dir}/Halo Models.app`;
  if (!existsSync(app)) continue;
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
process.exit(failed ? 1 : 0);
