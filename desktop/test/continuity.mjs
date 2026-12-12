// Continuity check for the rename "Halo Models" → "Halo Catalog" (macOS, real Electron, real keychain).
//
//   npm run test:continuity
//
// An existing install keeps its wallet only if the renamed app opens the same profile folder and
// the same keychain item (Electron's safeStorage key, which decrypts the wallet passphrase and the
// Hugging Face token). Both come from the app's internal name (package.json "name"), not from the
// bundle's display name. This script shows that with real runs:
//
//  1. Static: package.json keeps name "halo-models-desktop" (= APP_DATA_NAME) and has no top-level
//     productName (electron-builder's build.productName only names the bundle).
//  2. Bundle name: two copies of Electron.app, one with CFBundleName "Halo Models", one with
//     "Halo Catalog". Each, starting from no keychain item, encrypts a string; both use the same
//     app name, profile folder and keychain item ("<name> Safe Storage").
//  3. Negative control: had the internal name changed with the product name, safeStorage would have
//     used a different keychain item (a new key: the old wallet passphrase would not decrypt).
//  4. Upgrade: the old build's code (no identity pinning) creates a wallet, an old-format
//     settings.json and an encrypted HF token; the new build's code (applyAppIdentity, current
//     stores) reads them back: same address, still keychain-protected, settings and token intact.
//
// It uses a throwaway internal name so the real "halo-models-desktop" profile and keychain item are
// never touched; the identity code is the same code with that one constant swapped. Everything it
// creates (profile folders, the keychain item, the bundle copies) is removed at the end.
// Step 4 runs both phases from one bundle: two ad-hoc signed copies are different apps to the
// keychain and the second would get an access prompt. Shipped builds share a Developer ID and
// bundle id (unchanged), which the keychain item's access list accepts across versions.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

if (process.platform !== "darwin") {
  console.log("continuity: macOS only, skipped");
  process.exit(0);
}

// 1. Static checks on the real package.json.
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const identitySrc = readFileSync(join(root, "src/main/identity.ts"), "utf8");
const APP_DATA_NAME = /export const APP_DATA_NAME = "([^"]+)"/.exec(identitySrc)?.[1];
assert.equal(APP_DATA_NAME, "halo-models-desktop", "the internal name must never change");
assert.equal(pkg.name, APP_DATA_NAME, "package.json name decides the profile and keychain item");
assert.equal(pkg.productName, undefined, "a top-level productName would become the app name at run time");
assert.equal(pkg.build?.extraMetadata?.productName, undefined, "extraMetadata.productName would too");
assert.equal(pkg.build?.appId, "org.warden.halo.models", "appId (bundle id) stays, so the keychain access list and login item still match");
assert.equal(pkg.build?.productName, "Halo Catalog");
console.log(`ok   package.json: name ${pkg.name}, bundle name ${pkg.build.productName}, appId ${pkg.build.appId}`);

const electronApp = join(root, "node_modules/electron/dist/Electron.app");
const work = mkdtempSync(join(tmpdir(), "halo-continuity-"));
const probeName = `halo-continuity-${process.pid}-${Date.now().toString(36)}`;
const appData = join(homedir(), "Library/Application Support");
const service = `${probeName} Safe Storage`;
const cleanups = [];
const keychainItem = () => {
  try {
    const out = execFileSync("security", ["find-generic-password", "-s", service], { stdio: "pipe" }).toString();
    return { service, account: /"acct"<blob>="([^"]*)"/.exec(out)?.[1] ?? null };
  } catch {
    return null;
  }
};
const deleteItem = () => {
  for (let i = 0; i < 5; i++) {
    try {
      execFileSync("security", ["delete-generic-password", "-s", service], { stdio: "pipe" });
    } catch {
      return;
    }
  }
};
cleanups.push(deleteItem, () => rmSync(join(appData, probeName), { recursive: true, force: true }), () => rmSync(work, { recursive: true, force: true }));

function cleanup() {
  for (const c of cleanups.reverse()) {
    try {
      c();
    } catch {}
  }
}

try {
  // The probe, bundled with everything but electron, into an app folder shaped like the shipped
  // app.asar (package.json with name, version and main; no productName).
  const appDir = join(work, "app");
  mkdirSync(appDir, { recursive: true });
  buildSync({ absWorkingDir: root, entryPoints: ["test/continuity-probe.ts"], outfile: join(appDir, "probe.mjs"), bundle: true, platform: "node", format: "esm", target: "node22", external: ["electron"], banner: { js: 'import { createRequire as __c } from "node:module"; const require = __c(import.meta.url);' }, logLevel: "warning" });
  writeFileSync(join(appDir, "package.json"), JSON.stringify({ name: probeName, version: pkg.version, main: "probe.mjs" }));

  // Two bundles that differ only in their display name.
  const bundles = {};
  for (const display of ["Halo Models", "Halo Catalog"]) {
    const dest = join(work, `${display}.app`);
    execFileSync("cp", ["-cR", electronApp, dest]);
    const plist = join(dest, "Contents/Info.plist");
    execFileSync("plutil", ["-replace", "CFBundleName", "-string", display, plist]);
    execFileSync("plutil", ["-replace", "CFBundleDisplayName", "-string", display, plist]);
    execFileSync("codesign", ["--force", "--deep", "--sign", "-", dest], { stdio: "pipe" });
    bundles[display] = join(dest, "Contents/MacOS/Electron");
  }

  const run = (bin, mode, extraEnv = {}) =>
    new Promise((resolve, reject) => {
      const out = join(work, `out-${mode}-${Math.random().toString(36).slice(2)}.json`);
      const env = { ...process.env, PROBE_MODE: mode, PROBE_OUT: out, PROBE_DATA_NAME: probeName, ...extraEnv };
      delete env.HALO_MODELS_PLAIN_PASSPHRASE;
      delete env.HALO_MODELS_USER_DATA;
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(bin, [appDir], { env, stdio: ["ignore", "pipe", "pipe"] });
      let log = "";
      child.stdout.on("data", (d) => (log += d));
      child.stderr.on("data", (d) => (log += d));
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`${mode} run timed out (a keychain prompt?)\n${log}`));
      }, 60_000);
      child.on("exit", () => {
        clearTimeout(timer);
        if (!existsSync(out)) return reject(new Error(`${mode} run wrote nothing\n${log}`));
        const r = JSON.parse(readFileSync(out, "utf8"));
        if (r.error) return reject(new Error(`${mode} run failed: ${r.error}`));
        resolve(r);
      });
    });

  // 2. The bundle's display name changes nothing that the profile or keychain depend on.
  const seen = {};
  for (const [display, bin] of Object.entries(bundles)) {
    deleteItem();
    const r = await run(bin, "keychain");
    const item = keychainItem();
    assert.ok(item, `${display}: safeStorage made no keychain item named "${service}"`);
    seen[display] = { name: r.name, userData: r.userData, item };
    console.log(`ok   bundle "${display}": name ${r.name}, profile ${r.userData.replace(homedir(), "~")}, keychain "${item.service}" / "${item.account}"`);
  }
  assert.deepEqual(seen["Halo Catalog"], seen["Halo Models"], "both bundles must resolve the same name, profile and keychain item");
  assert.equal(seen["Halo Catalog"].userData, join(appData, probeName));
  deleteItem();

  // 3. Negative control: renaming the internal name would switch keychain items (and profiles).
  const renamed = `${probeName}-renamed`;
  const renamedService = `${renamed} Safe Storage`;
  cleanups.push(() => execFileSync("security", ["delete-generic-password", "-s", renamedService], { stdio: "pipe" }), () => rmSync(join(appData, renamed), { recursive: true, force: true }));
  const control = await run(bundles["Halo Catalog"], "keychain", { PROBE_RENAME_TO: renamed });
  assert.equal(control.userData, join(appData, renamed));
  assert.equal(keychainItem(), null, "the original item was not used");
  execFileSync("security", ["find-generic-password", "-s", renamedService], { stdio: "pipe" });
  execFileSync("security", ["delete-generic-password", "-s", renamedService], { stdio: "pipe" });
  console.log(`ok   control: a changed internal name switches to keychain item "${renamed} Safe Storage" and a new profile folder (what pinning prevents)`);

  // 4. Old code writes, new code reads (one bundle, so the keychain sees one app).
  const bin = bundles["Halo Catalog"];
  const before = await run(bin, "old");
  assert.match(before.address, /^0x[0-9a-fA-F]{40}$/);
  assert.equal(before.keychainProtected, true, "the old build sealed the passphrase with the keychain");
  assert.equal(before.userData, join(appData, probeName), "old build: Electron's default profile folder");
  const itemBefore = keychainItem();
  const after = await run(bin, "new");
  assert.equal(after.userData, before.userData, "same profile folder");
  assert.equal(after.name, before.name, "same app name, so the same keychain item");
  assert.deepEqual(keychainItem(), itemBefore, "no second keychain item was made");
  assert.equal(after.address, before.address, "same wallet");
  assert.equal(after.keychainProtected, true, "still decrypted with the keychain key");
  assert.equal(after.settingsKept, true, `settings kept: ${JSON.stringify(after.settings)}`);
  assert.equal(after.tokenKept, true, "Hugging Face token still decrypts");
  if (after.settings && "downloadDir" in after.settings) console.log(`ok   old settings gained downloadDir ${String(after.settings.downloadDir).replace(homedir(), "~")}`);
  console.log(`ok   upgrade: wallet ${before.address.slice(0, 6)}… read back by the renamed build, keychain-protected; settings and HF token intact`);
  console.log("CONTINUITY OK");
} catch (err) {
  console.error("CONTINUITY FAILED:", err);
  process.exitCode = 1;
} finally {
  cleanup();
}
