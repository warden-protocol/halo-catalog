// After electron-builder: sign, notarize and staple each out/*.dmg itself.
// electron-builder notarizes the app inside but leaves the disk image unsigned, so a
// downloaded .dmg fails Gatekeeper's check of the image ("no usable signature").
// Uses the same credentials as preflight-sign.cjs: APPLE_KEYCHAIN_PROFILE, or
// APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER.
const { execFileSync } = require("node:child_process");
const { readdirSync } = require("node:fs");
const path = require("node:path");

const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const identity = run("security", ["find-identity", "-v", "-p", "codesigning"])
  .split("\n")
  .map((l) => l.match(/^\s*\d+\)\s+([0-9A-F]{40})\s+"Developer ID Application:/))
  .find(Boolean)?.[1];
if (!identity) {
  console.error('No "Developer ID Application" identity in the keychain.');
  process.exit(1);
}

const env = process.env;
const creds = env.APPLE_KEYCHAIN_PROFILE
  ? ["--keychain-profile", env.APPLE_KEYCHAIN_PROFILE]
  : ["--key", env.APPLE_API_KEY, "--key-id", env.APPLE_API_KEY_ID, "--issuer", env.APPLE_API_ISSUER];

const out = path.join(__dirname, "..", "out");
const dmgs = readdirSync(out).filter((f) => f.endsWith(".dmg"));
if (dmgs.length === 0) {
  console.error("No .dmg in out/.");
  process.exit(1);
}
for (const name of dmgs) {
  const dmg = path.join(out, name);
  run("codesign", ["--force", "--sign", identity, "--timestamp", dmg]);
  console.log(`signed     ${name}; notarizing (usually a few minutes)…`);
  const result = JSON.parse(run("xcrun", ["notarytool", "submit", dmg, ...creds, "--wait", "--output-format", "json"]));
  if (result.status !== "Accepted") {
    console.error(`Notarization of ${name} ended as "${result.status}" (submission ${result.id}).`);
    console.error(`Apple's log: xcrun notarytool log ${result.id} <credentials>`);
    process.exit(1);
  }
  run("xcrun", ["stapler", "staple", dmg]);
  console.log(`notarized  ${name} (submission ${result.id}), ticket stapled`);
}
