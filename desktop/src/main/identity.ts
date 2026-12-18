import { join } from "node:path";

/** What people see: the app, its windows, menus and the menu bar icon. */
export const PRODUCT_NAME = "Catalog";

/**
 * The name Electron has always known this app by: package.json "name". The app was renamed
 * (Halo Models → Halo Catalog → Catalog), but this name must stay, because Electron derives two things
 * from it that existing installs depend on:
 *   - the profile folder: ~/Library/Application Support/halo-models-desktop (wallet keystore,
 *     settings, shared models, the encrypted Hugging Face token);
 *   - the macOS keychain item safeStorage keeps its key in: "halo-models-desktop Safe Storage"
 *     (account "halo-models-desktop Key"). The wallet passphrase and the token are encrypted
 *     with that key; another item name would mean a new key and an unreadable wallet.
 * The bundle's display name (productName, CFBundleName) plays no part in either, so it can change.
 * test/continuity.mjs checks this with real Electron and the real keychain.
 */
export const APP_DATA_NAME = "halo-models-desktop";

/** The subset of Electron's `app` used here (keeps this file testable outside Electron). */
export interface AppIdentityTarget {
  getName(): string;
  setName(name: string): void;
  getPath(name: "appData" | "userData"): string;
  setPath(name: "userData", path: string): void;
}

/**
 * Pin the name and profile folder before anything reads userData, takes the single-instance
 * lock (its lock file lives in userData) or touches safeStorage (it names the keychain item
 * after app.getName() on first use). `userData` overrides the folder (tests, HALO_MODELS_USER_DATA).
 */
export function applyAppIdentity(app: AppIdentityTarget, opts: { dataName?: string; userData?: string } = {}): { name: string; userData: string } {
  const name = opts.dataName ?? APP_DATA_NAME;
  if (app.getName() !== name) app.setName(name);
  const userData = opts.userData || join(app.getPath("appData"), name);
  app.setPath("userData", userData);
  return { name, userData };
}

/** The keychain item Electron's safeStorage uses on macOS for a given app name. */
export function keychainService(name: string = APP_DATA_NAME): { service: string; account: string } {
  return { service: `${name} Safe Storage`, account: `${name} Key` };
}

/** Does this run register itself as the halo-catalog:// handler? Only a packaged app: never the generic Electron binary of a dev or test run. */
export function shouldClaimLinks(isPackaged: boolean): boolean {
  return isPackaged;
}
