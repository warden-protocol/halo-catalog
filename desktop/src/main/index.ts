import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, safeStorage, session, shell, systemPreferences, Tray, type IpcMainInvokeEvent } from "electron";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IPC, OLLAMA_DOWNLOAD_URL, type DownloadStatus, type GetSource, type GetTarget, type HfDownloadRequest, type Settings, type ShareRequest, type VouchStatus } from "../shared/api.js";
import { Core, explorerLink, hubLink, type SpendRequest } from "./core.js";
import { confirmText, TEST_CONFIRM_ENV, testConfirmAnswer } from "./confirm.js";
import { plainSecretsForTests, TEST_PLAIN_ENV, TokenStore } from "./secrets.js";
import { SettingsStore, syncsToICloud } from "./settings.js";
import { LocalWallet } from "./wallet.js";
import { applyAppIdentity, PRODUCT_NAME, shouldClaimLinks } from "./identity.js";

const here = dirname(fileURLToPath(import.meta.url));
const rendererFile = join(here, "../renderer/index.html");
const rendererUrl = pathToFileURL(rendererFile).href;
const preloadFile = join(here, "../preload/index.cjs");

// Same profile folder and keychain item as before the rename (see identity.ts). Tests and power
// users can point the profile elsewhere; either way this runs before anything touches userData.
applyAppIdentity(app, { userData: process.env.HALO_MODELS_USER_DATA });
const hidden = process.env.HALO_MODELS_HIDDEN === "1";

// halo-catalog://model/<filesId> links (from the public catalog page) open that model in the app.
const LINK_SCHEME = "halo-catalog";
let pendingModel: string | null = null;
function modelFromLink(url: string): string | null {
  const m = /^halo-catalog:\/\/model\/(0x[0-9a-fA-F]{64})\/?$/.exec(String(url).trim());
  return m ? m[1]!.toLowerCase() : null;
}
function openModelLink(url: string) {
  const id = modelFromLink(url);
  if (!id) return;
  pendingModel = id;
  if (app.isReady()) {
    showWindow();
    send(IPC.openModel, id);
  }
}
app.on("open-url", (event, url) => {
  event.preventDefault();
  openModelLink(url);
});
for (const arg of process.argv) if (arg.startsWith(`${LINK_SCHEME}://`)) pendingModel = modelFromLink(arg);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void main();
}

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;

async function main() {
  await app.whenReady();
  setAppMenu();
  const dataDir = app.getPath("userData");
  const settings = new SettingsStore(dataDir);
  await settings.load();
  const wallet = new LocalWallet(dataDir, safeStorage);
  const tokens = new TokenStore(dataDir, safeStorage, { plain: plainSecretsForTests(app.isPackaged, process.env[TEST_PLAIN_ENV]) });
  await tokens.load();
  const core = new Core({
    hfToken: () => tokens.get(),
    addModelFolder: async (path: string) => {
      const current = settings.get();
      // The download folder is always scanned; it never needs adding.
      if (path !== current.downloadDir && !current.modelFolders.includes(path)) await settings.save({ ...current, modelFolders: [...current.modelFolders, path] });
    },
    dataDir,
    settings: () => settings.get(),
    signer: () => wallet.signer(),
    onModelsChanged: () => {
      updateTray();
      void core.listModels().then(
        (models) => send(IPC.modelsChanged, models),
        () => {},
      );
    },
    onDownload: (status: DownloadStatus) => send(IPC.downloadEvent, status),
    onVouch: (status: VouchStatus) => send(IPC.vouchEvent, status),
    confirmSpend: (req: SpendRequest) => {
      const t = confirmText(req);
      return confirmNative(t.message, t.detail, t.button, t.touchId);
    },
  });

  void core.applySpeedLimits();
  lockDownSession();
  registerIpc(core, settings, wallet, tokens);
  syncLoginItem(settings.get().startAtLogin);

  // Create the wallet in the background so first run feels instant.
  void wallet.signer().catch((err: Error) => console.error(`wallet: ${err.message}`));

  createTray();
  const openedAtLogin = process.platform === "darwin" && app.getLoginItemSettings().wasOpenedAtLogin;
  if (!openedAtLogin) showWindow();
  else app.dock?.hide();

  core.restore(settings.get().shared);

  app.on("second-instance", (_event, argv) => {
    showWindow();
    const link = argv.find((a) => a.startsWith(`${LINK_SCHEME}://`));
    if (link) openModelLink(link);
  });
  // Only the installed app claims halo-catalog:// links. A dev or test run is the generic Electron
  // binary; registering that would send every model link on this Mac to a bare Electron window.
  if (shouldClaimLinks(app.isPackaged) && !app.isDefaultProtocolClient(LINK_SCHEME)) app.setAsDefaultProtocolClient(LINK_SCHEME);
  app.on("activate", () => showWindow());
  // Closing the window keeps sharing running from the menu bar.
  app.on("window-all-closed", () => {
    if (process.platform === "darwin") app.dock?.hide();
  });
  app.on("before-quit", (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    void core.stop().finally(() => app.exit(0));
  });

  function updateTray() {
    if (!tray) return;
    const { models, peers } = core.sharingSummary();
    const label = models === 0 ? "Not sharing" : `Sharing ${models} model${models === 1 ? "" : "s"} · ${peers} peer${peers === 1 ? "" : "s"}`;
    tray.setToolTip(`${PRODUCT_NAME} — ${label}`);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label, enabled: false },
        { type: "separator" },
        { label: `Open ${PRODUCT_NAME}`, click: () => showWindow() },
        { type: "separator" },
        { label: `Quit ${PRODUCT_NAME}`, click: () => app.quit() },
      ]),
    );
  }

  function createTray() {
    const icon = nativeImage.createFromPath(join(here, "trayTemplate.png"));
    icon.setTemplateImage(true);
    tray = new Tray(icon);
    updateTray();
    // Peers change without other events; refresh the label now and then.
    setInterval(updateTray, 10_000).unref();
  }
}

function showWindow() {
  if (window && !window.isDestroyed()) {
    if (!hidden) {
      window.show();
      window.focus();
      app.dock?.show();
    }
    return;
  }
  window = new BrowserWindow({
    width: 1080,
    height: 740,
    minWidth: 820,
    minHeight: 560,
    show: false,
    title: PRODUCT_NAME,
    backgroundColor: "#ffffff",
    titleBarStyle: "hiddenInset",
    webPreferences: {
      preload: preloadFile,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      spellcheck: false,
    },
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (e, url) => {
    if (url !== rendererUrl) e.preventDefault();
  });
  window.once("ready-to-show", () => {
    if (!hidden) {
      window?.show();
      app.dock?.show();
    }
  });
  window.on("closed", () => {
    window = null;
  });
  void window.loadFile(rendererFile);
}

/**
 * A confirmation only a person at this Mac can give: a native dialog owned by the main process
 * (the page can't draw over it, script it or answer it), Cancel by default, followed by Touch ID
 * when this Mac has it. Used before the wallet's backup is revealed and before every transaction
 * the wallet signs, so a compromised page alone can neither spend nor read the key.
 *
 * Tests can't click a native dialog: when the app is NOT packaged, HALO_MODELS_TEST_CONFIRM
 * ("accept" or "cancel") answers instead. A packaged app ignores it.
 */
async function confirmNative(message: string, detail: string, button: string, touchIdReason: string): Promise<boolean> {
  const scripted = testConfirmAnswer(app.isPackaged, process.env[TEST_CONFIRM_ENV]);
  if (scripted !== null) return scripted;
  const opts = { type: "warning" as const, buttons: ["Cancel", button], defaultId: 0, cancelId: 0, noLink: true, message, detail };
  if (window && !window.isDestroyed() && !window.isVisible()) window.show();
  const r = window && !window.isDestroyed() ? await dialog.showMessageBox(window, opts) : await dialog.showMessageBox(opts);
  if (r.response !== 1) return false;
  if (process.platform === "darwin" && systemPreferences.canPromptTouchID()) {
    try {
      await systemPreferences.promptTouchID(touchIdReason);
    } catch {
      return false;
    }
  }
  return true;
}

async function chooseFolder(title: string): Promise<string | null> {
  const opts = { title, properties: ["openDirectory", "createDirectory"] as Array<"openDirectory" | "createDirectory"> };
  const r = window && !window.isDestroyed() ? await dialog.showOpenDialog(window, opts) : await dialog.showOpenDialog(opts);
  return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
}

/**
 * The menu bar menus. app.getName() is the old internal name (kept for the profile and keychain),
 * so Electron's default menu would show it; every label here says the product name instead.
 */
function setAppMenu() {
  app.setAboutPanelOptions({ applicationName: PRODUCT_NAME, applicationVersion: app.getVersion(), version: "" });
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      {
        label: PRODUCT_NAME,
        submenu: [
          { role: "about", label: `About ${PRODUCT_NAME}` },
          { type: "separator" },
          { role: "hide", label: `Hide ${PRODUCT_NAME}` },
          { role: "hideOthers" },
          { role: "unhide" },
          { type: "separator" },
          { role: "quit", label: `Quit ${PRODUCT_NAME}` },
        ],
      },
      { role: "editMenu" },
      { role: "windowMenu" },
    ]),
  );
}

function syncLoginItem(on: boolean) {
  if (app.getLoginItemSettings().openAtLogin !== on) app.setLoginItemSettings({ openAtLogin: on });
}

function send(channel: string, payload: unknown) {
  if (window && !window.isDestroyed()) window.webContents.send(channel, payload);
}

/** No remote content: the renderer may only load files from the app bundle. */
function lockDownSession() {
  const s = session.defaultSession;
  const appRoot = pathToFileURL(join(here, "..")).href;
  s.webRequest.onBeforeRequest((details, callback) => {
    const ok = details.url.startsWith(appRoot) || details.url.startsWith("devtools://");
    callback({ cancel: !ok });
  });
  s.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  s.setPermissionCheckHandler(() => false);
  s.on("will-download", (e) => e.preventDefault());
}

function checkSender(event: IpcMainInvokeEvent) {
  const frame = event.senderFrame;
  if (!window || event.sender !== window.webContents || !frame || frame !== window.webContents.mainFrame || frame.url !== rendererUrl) {
    throw new Error("Rejected request");
  }
}

function handle(channel: string, fn: (...args: unknown[]) => unknown) {
  ipcMain.handle(channel, async (event, ...args) => {
    checkSender(event);
    return fn(...args);
  });
}

const GET_SOURCES = new Set<GetSource>(["huggingface", "ollama", "modelscope", "url"]);
const GET_TARGETS = new Set<GetTarget>(["halo", "hf-cache", "ollama", "folder"]);

function registerIpc(core: Core, settings: SettingsStore, wallet: LocalWallet, tokens: TokenStore) {
  handle(IPC.hfSearch, (raw) => {
    const r = raw as { query?: unknown; format?: unknown };
    const query = typeof r?.query === "string" ? r.query.slice(0, 300) : "";
    const format = r?.format === "gguf" || r?.format === "safetensors" ? r.format : "any";
    return core.hfSearch({ query, format });
  });
  handle(IPC.sourceLookup, (raw) => {
    const r = raw as { source?: unknown; input?: unknown; sha256?: unknown };
    if (!r || !GET_SOURCES.has(r.source as GetSource) || typeof r.input !== "string" || r.input.length > 2048) throw new Error("Bad request");
    const sha256 = typeof r.sha256 === "string" && r.sha256.trim() ? r.sha256.trim().slice(0, 80) : undefined;
    return core.sourceLookup({ source: r.source as GetSource, input: r.input, ...(sha256 ? { sha256 } : {}) });
  });
  handle(IPC.sourceDownload, async (raw) => {
    const r = raw as { key?: unknown; optionId?: unknown; target?: unknown };
    if (!r || typeof r.key !== "string" || typeof r.optionId !== "string" || !GET_TARGETS.has(r.target as GetTarget)) throw new Error("Bad request");
    const req = { key: r.key, optionId: r.optionId, target: r.target as GetTarget };
    if (req.target === "folder") {
      // The folder always comes from the native picker, never from the page.
      const dir = await chooseFolder("Save the model in this folder");
      if (dir) core.sourceDownload(req, dir);
      return;
    }
    core.sourceDownload(req);
  });
  handle(IPC.hfTokenSet, () => tokens.isSet());
  handle(IPC.setHfToken, async (raw) => {
    if (raw !== null && (typeof raw !== "string" || raw.length > 300)) throw new Error("Bad request");
    await tokens.set(raw as string | null);
    return tokens.isSet();
  });
  handle(IPC.version, () => app.getVersion());
  handle(IPC.ollamaStatus, () => core.ollamaStatus());
  handle(IPC.openOllamaDownload, () => shell.openExternal(OLLAMA_DOWNLOAD_URL));
  handle(IPC.wallet, async () => {
    const w = await wallet.signer();
    return { address: w.address, keychainProtected: wallet.keychainProtected() };
  });
  handle(IPC.balance, async () => core.balance((await wallet.signer()).address));
  handle(IPC.showBackup, async () => {
    // The page can ask, but only a person at this Mac can say yes: the secret never leaves the main process otherwise.
    const ok = await confirmNative(
      "Show this wallet's backup?",
      "The backup is the wallet's recovery phrase and private key. Anyone who sees them can sign and spend as you. Only continue if you asked for this yourself and nobody is looking over your shoulder.",
      "Show the backup",
      "show the wallet backup",
    );
    if (!ok) throw new Error("Cancelled.");
    return wallet.backup();
  });
  handle(IPC.listModels, () => core.listModels());
  handle(IPC.setShare, async (raw) => {
    const req = raw as ShareRequest;
    if (!req || typeof req.name !== "string" || typeof req.on !== "boolean") throw new Error("Bad request");
    const license = typeof req.license === "string" ? req.license.trim().slice(0, 64) : undefined;
    const current = settings.get();
    const shared = new Set(current.shared);
    if (req.on) {
      shared.add(req.name);
      await settings.save({ ...current, shared: [...shared] });
      // Publishing can take a while; progress arrives through modelsChanged.
      void core.share(req.name, license).catch(async (err: Error) => {
        console.error(`share ${req.name}: ${err.message}`);
        await core.unshare(req.name);
        const s = settings.get();
        await settings.save({ ...s, shared: s.shared.filter((n) => n !== req.name) });
        send(IPC.modelsChanged, (await core.listModels()).map((m) => (m.id === req.name ? { ...m, shareState: "error", shareMessage: err.message } : m)));
      });
    } else {
      shared.delete(req.name);
      await settings.save({ ...current, shared: [...shared] });
      await core.unshare(req.name);
    }
    return core.listModels();
  });
  handle(IPC.catalog, (q) => core.catalog(typeof q === "string" ? q.slice(0, 200) : ""));
  handle(IPC.download, async (filesId, target, allowUnverified) => {
    if (typeof filesId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(filesId)) throw new Error("Bad model id");
    if (!GET_TARGETS.has(target as GetTarget)) throw new Error("Bad request");
    const allow = allowUnverified === true;
    if (target === "folder") {
      // The folder always comes from the native picker, never from the page.
      const dir = await chooseFolder("Save the model files in this folder");
      if (dir) core.download(filesId, { kind: "folder", dir }, allow);
      return;
    }
    core.download(filesId, { kind: target as "halo" | "ollama" | "hf-cache" }, allow);
  });
  handle(IPC.modelDetail, (filesId) => {
    if (typeof filesId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(filesId)) throw new Error("Bad model id");
    return core.modelDetail(filesId);
  });
  handle(IPC.modelReadme, (filesId) => {
    if (typeof filesId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(filesId)) throw new Error("Bad model id");
    return core.modelReadme(filesId);
  });
  handle(IPC.openHubLink, async (raw) => {
    // Only https pages on Hugging Face or ModelScope; anything else from a model card is refused.
    const url = typeof raw === "string" ? hubLink(raw) : null;
    if (!url) throw new Error("Only Hugging Face, ModelScope and Ollama library links open from here.");
    await shell.openExternal(url);
  });
  handle(IPC.openExplorer, async (raw) => {
    // Only a Basescan transaction (0x + 64 hex) or address (0x + 40 hex) page.
    const url = typeof raw === "string" ? explorerLink(raw) : null;
    if (!url) throw new Error("Only Basescan transaction and address pages open from here.");
    await shell.openExternal(url);
  });
  handle(IPC.chainId, () => core.linkChainId());
  handle(IPC.findSource, (id) => {
    if (typeof id !== "string" || id.length > 4096) throw new Error("Bad request");
    return core.findSource(id);
  });
  handle(IPC.hfList, (input) => {
    if (typeof input !== "string" || input.length > 500) throw new Error("Bad request");
    return core.hfList(input);
  });
  handle(IPC.hfDownload, async (raw) => {
    const req = raw as HfDownloadRequest;
    if (!req || typeof req.repo !== "string" || typeof req.commit !== "string" || typeof req.modelId !== "string") throw new Error("Bad request");
    if (req.target === "folder") {
      const dir = await chooseFolder("Save the model files in this folder");
      if (dir) core.hfDownload(req, dir);
      return;
    }
    core.hfDownload(req);
  });
  handle(IPC.detectFolders, () => core.detectFolders());
  handle(IPC.addFolder, async (raw) => {
    let path: string | null;
    if (typeof raw === "string") {
      // Only a folder the app itself detected can be added without the picker.
      path = (await core.detectFolders()).find((f) => f.path === raw)?.path ?? null;
      if (!path) throw new Error("Bad request");
    } else {
      path = await chooseFolder("Add a folder with .gguf model files");
    }
    const current = settings.get();
    if (!path || path === current.downloadDir || current.modelFolders.includes(path)) return current;
    const next = await settings.save({ ...current, modelFolders: [...current.modelFolders, path] });
    void core.listModels().then((m) => send(IPC.modelsChanged, m), () => {});
    return next;
  });
  handle(IPC.removeFolder, async (raw) => {
    if (typeof raw !== "string") throw new Error("Bad request");
    const current = settings.get();
    if (raw === current.downloadDir) throw new Error("The download folder is always shared. Change it under Download folder instead.");
    const next = await settings.save({ ...current, modelFolders: current.modelFolders.filter((f) => f !== raw) });
    void core.listModels().then((m) => send(IPC.modelsChanged, m), () => {});
    return next;
  });
  handle(IPC.chooseDownloadDir, async () => {
    const current = settings.get();
    // The folder comes from the native picker only.
    const dir = await chooseFolder("Choose where Halo Catalog saves downloads");
    if (!dir || dir === current.downloadDir) return current;
    const next = await settings.save({ ...current, downloadDir: dir, modelFolders: current.modelFolders.filter((f) => f !== dir) });
    core.foldersChanged();
    void core.listModels().then((m) => send(IPC.modelsChanged, m), () => {});
    return next;
  });
  handle(IPC.showDownloadDir, async () => {
    const dir = settings.get().downloadDir;
    await mkdir(dir, { recursive: true });
    const err = await shell.openPath(dir);
    if (err) throw new Error(err);
  });
  handle(IPC.downloadDirICloud, () => syncsToICloud(settings.get().downloadDir));
  handle(IPC.takeOpenModel, () => {
    const id = pendingModel;
    pendingModel = null;
    return id;
  });
  handle(IPC.downloads, () => core.downloads());
  handle(IPC.transferStats, () => core.transferStats());
  handle(IPC.cancelDownload, (id) => {
    if (typeof id !== "string") throw new Error("Bad request");
    core.cancelDownload(id);
  });
  handle(IPC.clearDownloads, () => core.clearDownloads());
  handle(IPC.activity, async () => core.activity((await wallet.signer()).address));
  handle(IPC.checkReach, () => core.checkReach());
  handle(IPC.getSettings, () => settings.get());
  handle(IPC.saveSettings, async (raw) => {
    const prev = settings.get();
    // Shared models, folders and the download folder have their own calls; a settings save never changes them.
    const next = await settings.save({ ...(raw as Settings), shared: prev.shared, modelFolders: prev.modelFolders, downloadDir: prev.downloadDir });
    syncLoginItem(next.startAtLogin);
    await core.applySettings(prev, next);
    return next;
  });
  handle(IPC.vouch, (filesId, manifestHash) => {
    if (typeof filesId !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(filesId)) throw new Error("Bad model id");
    if (typeof manifestHash !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(manifestHash)) throw new Error("Bad request");
    return core.vouch(filesId, manifestHash);
  });
  handle(IPC.addSource, async (id) => {
    if (typeof id !== "string" || id.length > 4096) throw new Error("Bad request");
    await core.addSource(id);
    return core.listModels();
  });
  handle(IPC.sourceLicense, (id) => {
    if (typeof id !== "string" || id.length > 4096) throw new Error("Bad request");
    return core.sourceLicense(id);
  });
  handle(IPC.copy, (text) => {
    if (typeof text !== "string" || text.length > 4096) throw new Error("Bad request");
    clipboard.writeText(text);
  });
}
