// Checks, before a signed + notarized build, that this Mac has what Apple requires:
//   1. a "Developer ID Application" identity WITH its private key in the keychain
//      ("Apple Development" and "Apple Distribution" certificates cannot sign apps
//      distributed outside the App Store), and
//   2. notarization credentials, either a notarytool keychain profile
//      (APPLE_KEYCHAIN_PROFILE) or an App Store Connect API key
//      (APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER).
const { execFileSync } = require("node:child_process");

const identities = execFileSync("security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" });
const devId = identities.split("\n").filter((l) => l.includes('"Developer ID Application:'));
const problems = [];
if (devId.length === 0) {
  problems.push(
    'No "Developer ID Application" signing identity in the keychain.\n' +
      "   Xcode → Settings → Accounts → (team) → Manage Certificates → + → Developer ID Application.\n" +
      "   Only the team's Account Holder (or an Admin granted access) can create one.",
  );
}
const env = process.env;
const hasProfile = Boolean(env.APPLE_KEYCHAIN_PROFILE);
const hasApiKey = Boolean(env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER);
if (!hasProfile && !hasApiKey) {
  problems.push(
    "No notarization credentials. Either:\n" +
      "   xcrun notarytool store-credentials halo-notary --apple-id <id> --team-id <TEAM> --password <app-specific>\n" +
      "   export APPLE_KEYCHAIN_PROFILE=halo-notary\n" +
      "   or set APPLE_API_KEY (path to .p8), APPLE_API_KEY_ID and APPLE_API_ISSUER.",
  );
}
if (problems.length) {
  console.error("Cannot build a signed, notarized app:\n\n - " + problems.join("\n - ") + "\n\nFor an unsigned test build: npm run package:mac:unsigned");
  process.exit(1);
}
console.log(`signing with ${devId.length} Developer ID identity(ies); notarizing via ${hasProfile ? "keychain profile" : "API key"}`);
