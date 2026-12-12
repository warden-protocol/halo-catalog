// Runs inside Electron for test/continuity.mjs (bundled into a throwaway app folder).
//   PROBE_MODE=old       behave like the last "Halo Models" build: no identity pinning, profile
//                        and keychain item from Electron's own defaults; create a wallet, save
//                        settings in the old format and an HF token.
//   PROBE_MODE=new       the renamed build: applyAppIdentity first (the same call index.ts makes),
//                        then read everything back with the current stores.
//   PROBE_MODE=keychain  just encrypt one string, so the caller can see which keychain item it used.
// Writes what it found as JSON to PROBE_OUT. Uses the real safeStorage (the login keychain).
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, safeStorage } from "electron";
import { applyAppIdentity } from "../src/main/identity.js";
import { TokenStore } from "../src/main/secrets.js";
import { SettingsStore } from "../src/main/settings.js";
import { LocalWallet } from "../src/main/wallet.js";

const mode = process.env.PROBE_MODE;
const out = process.env.PROBE_OUT!;
const nameAtStart = app.getName();
if (mode === "new") applyAppIdentity(app, { dataName: process.env.PROBE_DATA_NAME! });
// Negative control: what a build that renamed the internal name too would do.
if (mode === "keychain" && process.env.PROBE_RENAME_TO) applyAppIdentity(app, { dataName: process.env.PROBE_RENAME_TO });

const TOKEN = "hf_continuityCheckToken0123456789";
const SHARED = ["tiny:latest", "gguf:/Users/someone/models/x.gguf"];
const FOLDERS = ["/Users/someone/models"];

app.whenReady().then(async () => {
  const result: Record<string, unknown> = { mode, nameAtStart, name: app.getName(), userData: app.getPath("userData") };
  try {
    const dir = app.getPath("userData");
    if (mode === "keychain") {
      result.encrypted = safeStorage.encryptString("x").length;
    } else if (mode === "old") {
      const wallet = new LocalWallet(dir, safeStorage);
      result.address = (await wallet.signer()).address;
      result.keychainProtected = wallet.keychainProtected();
      // settings.json exactly as the old build wrote it: no downloadDir.
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "settings.json"),
        JSON.stringify({ indexers: ["https://indexer.example.org"], rpcUrl: "https://base-rpc.publicnode.com", registry: "", engine: { kind: "builtin" }, listenPort: 6999, advertiseHost: "", startAtLogin: true, shared: SHARED, modelFolders: FOLDERS, trusted: [], dht: true, downloadLimit: 0, uploadLimit: 0 }, null, 2),
      );
      const tokens = new TokenStore(dir, safeStorage);
      await tokens.set(TOKEN);
      result.tokenSealedWithKeychain = safeStorage.isEncryptionAvailable();
    } else if (mode === "new") {
      const wallet = new LocalWallet(dir, safeStorage);
      result.address = (await wallet.signer()).address;
      result.keychainProtected = wallet.keychainProtected();
      const settings = await new SettingsStore(dir).load();
      result.settings = settings;
      result.settingsKept = JSON.stringify(settings.shared) === JSON.stringify(SHARED) && settings.listenPort === 6999 && settings.startAtLogin === true && FOLDERS.every((f) => settings.modelFolders.includes(f));
      const tokens = new TokenStore(dir, safeStorage);
      const saved = process.env.HF_TOKEN;
      delete process.env.HF_TOKEN;
      await tokens.load();
      result.tokenKept = tokens.get() === TOKEN;
      if (saved !== undefined) process.env.HF_TOKEN = saved;
    }
  } catch (err) {
    result.error = (err as Error).message;
  }
  await writeFile(out, JSON.stringify(result));
  app.exit(0);
});
