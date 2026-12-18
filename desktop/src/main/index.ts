import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerSaveBlocker, safeStorage as systemStorage, screen, session, shell, systemPreferences, Tray, type IpcMainInvokeEvent } from "electron";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { IPC, type ConfirmView, type DownloadStatus, type VouchStatus } from "../shared/api.js";
import { Core, type SpendRequest } from "./core.js";
import { registerHandlers } from "./handlers.js";
import { cleanView, confirmText, TEST_CONFIRM_ENV, testConfirmAnswer } from "./confirm.js";
import { plainSecretsForTests, TEST_PLAINTEXT, TEST_PLAIN_ENV, TokenStore } from "./secrets.js";
import { SettingsStore } from "./settings.js";
import { LocalWallet } from "./wallet.js";
import { applyAppIdentity, PRODUCT_NAME, shouldClaimLinks } from "./identity.js";
import { panelPosition, windowsPanelPosition } from "./panel.js";
import electronUpdater from "electron-updater";
import { UpdateWatch } from "./updates.js";

const here = dirname(fileURLToPath(import.meta.url));
const rendererFile = join(here, "../renderer/index.html");
const rendererUrl = pathToFileURL(rendererFile).href;
const preloadFile = join(here, "../preload/index.cjs");
const confirmPreloadFile = join(here, "../preload/confirm.cjs");
const CONFIRM_URL = `${rendererUrl}#confirm`;

// Same profile folder and keychain item as before the rename (see identity.ts). Tests and power
// users can point the profile elsewhere; either way this runs before anything touches userData.
applyAppIdentity(app, { userData: process.env.HALO_MODELS_USER_DATA });
const hidden = process.env.HALO_MODELS_HIDDEN === "1";

// halo-catalog://model/<filesId> links (from the public catalog page) open that model in the app.
const LINK_SCHEME = "halo-catalog";

/**
 * While anything downloads, the system isn't allowed to suspend the app (the screen can still
 * sleep): a sleeping computer drops every connection, and a long download stops with them.
 */
const downloadingIds = new Set<string>();
let awakeBlocker: number | null = null;
function keepAwake(d: DownloadStatus): void {
  if (d.phase === "done" || d.phase === "error") downloadingIds.delete(d.filesId);
  else downloadingIds.add(d.filesId);
  if (downloadingIds.size > 0 && awakeBlocker === null) awakeBlocker = powerSaveBlocker.start("prevent-app-suspension");
  else if (downloadingIds.size === 0 && awakeBlocker !== null) {
    powerSaveBlocker.stop(awakeBlocker);
    awakeBlocker = null;
  }
}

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

/** On Windows: passed by the start-at-login entry, so the app starts in the tray without a window. */
const LOGIN_ARG = "--opened-at-login";

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
/** The small window under the menu bar icon (the same page, opened with #tray). Made on first use. */
let panel: BrowserWindow | null = null;
/** The plain menu on the icon's right-click. */
let trayMenu: Menu | null = null;
const PANEL_URL = `${rendererUrl}#tray`;
const PANEL_SIZE = { width: 320, height: 460 };
let quitting = false;

async function main() {
  await app.whenReady();
  setAppMenu();
  const safeStorage = plainSecretsForTests(app.isPackaged, process.env[TEST_PLAIN_ENV]) ? TEST_PLAINTEXT : systemStorage;
  const dataDir = app.getPath("userData");
  const settings = new SettingsStore(dataDir);
  await settings.load();
  const wallet = new LocalWallet(dataDir, safeStorage);
  const tokens = new TokenStore(dataDir, safeStorage);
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
    onDownload: (status: DownloadStatus) => {
      keepAwake(status);
      send(IPC.downloadEvent, status);
    },
    onVouch: (status: VouchStatus) => send(IPC.vouchEvent, status),
    confirmSpend: (req: SpendRequest) => {
      const t = confirmText(req);
      return confirmNative(t.view, t.touchId);
    },
    setShared: async (id: string, on: boolean) => {
      const current = settings.get();
      const has = current.shared.includes(id);
      if (on && !has) await settings.save({ ...current, shared: [...current.shared, id] });
      if (!on && has) await settings.save({ ...current, shared: current.shared.filter((n) => n !== id) });
    },
    notify: (title: string, body: string) => {
      if (!Notification.isSupported()) return;
      const n = new Notification({ title, body });
      n.on("click", () => {
        showWindow();
        send(IPC.openTab, "settings");
      });
      n.show();
    },
  });

  void core.applySpeedLimits();
  lockDownSession();
  registerIpc(core, settings, wallet, tokens);
  syncLoginItem(settings.get().startAtLogin);

  // Create the wallet in the background so first run feels instant.
  void wallet.signer().catch((err: Error) => console.error(`wallet: ${err.message}`));

  createTray();
  const openedAtLogin = process.platform === "darwin" ? app.getLoginItemSettings().wasOpenedAtLogin : process.argv.includes(LOGIN_ARG);
  if (!openedAtLogin) showWindow();
  else app.dock?.hide();

  // Shares start once the window is up, one after another: the first seconds belong to the window.
  // Opened at login (no window), they start at once.
  const restore = () => {
    void core.restore(settings.get().shared);
    core.auto.start();
    core.startResuming();
  };
  if (openedAtLogin || !window) restore();
  else {
    let started = false;
    const once = () => {
      if (started) return;
      started = true;
      setTimeout(restore, 1200);
    };
    window.once("ready-to-show", once);
    // If the page never reports ready, sharing still starts.
    setTimeout(once, 5000);
  }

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
    const { models, peers, paused } = core.sharingSummary();
    const label = paused ? "Sharing paused" : models === 0 ? "Not sharing" : `Sharing ${models} model${models === 1 ? "" : "s"} · ${peers} peer${peers === 1 ? "" : "s"}`;
    tray.setToolTip(`${PRODUCT_NAME} — ${label}`);
    // The plain menu stays on right-click; a click opens the panel.
    trayMenu = Menu.buildFromTemplate([
      { label, enabled: false },
      { type: "separator" },
      { label: `Open ${PRODUCT_NAME}`, click: () => showWindow() },
      {
        label: paused ? "Resume sharing" : "Pause sharing",
        click: () => void settings.save({ ...settings.get(), sharingPaused: !paused }).then(() => core.applySharingPause()).then(updateTray, (e: Error) => console.error(`pause sharing: ${e.message}`)),
      },
      { type: "separator" },
      { label: `Quit ${PRODUCT_NAME}`, click: () => app.quit() },
    ]);
  }

  function createTray() {
    // macOS: a monochrome template the menu bar tints. Windows: the coloured mark, since a black
    // ring disappears on a dark taskbar.
    const mac = process.platform === "darwin";
    const icon = nativeImage.createFromPath(join(here, mac ? "trayTemplate.png" : "tray.png"));
    if (mac) icon.setTemplateImage(true);
    tray = new Tray(icon);
    tray.on("click", () => togglePanel());
    tray.on("right-click", () => trayMenu && tray?.popUpContextMenu(trayMenu));
    updateTray();
    // A test can't click a menu bar icon: when the app is NOT packaged, HALO_MODELS_TEST_PANEL=1 makes the panel at start.
    if (!app.isPackaged && process.env.HALO_MODELS_TEST_PANEL === "1") setTimeout(togglePanel, 500);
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
    // No title bar: the page draws the strip the window is dragged by (body::before in styles.css).
    // On Windows the minimise / maximise / close buttons are drawn over that strip's right end.
    ...(process.platform === "win32"
      ? { titleBarStyle: "hidden" as const, titleBarOverlay: { color: "#ffffff", symbolColor: "#08090f", height: 30 } }
      : { titleBarStyle: "hiddenInset" as const }),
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
    // Closing the window keeps sharing running from the menu bar. (The menu bar panel is a window too, so "window-all-closed" may never come.)
    if (process.platform === "darwin") app.dock?.hide();
  });
  void window.loadFile(rendererFile);
}

const win = process.platform === "win32";
let panelHiddenAt = 0;

/** Windows 11's flyout colours, light or dark as the system is. */
function panelColour(): string {
  return nativeTheme.shouldUseDarkColors ? "#202020" : "#f3f3f3";
}

/** Show the menu bar panel under the icon, or hide it when it is showing. It hides by itself when you click elsewhere. */
function togglePanel() {
  if (!tray) return;
  if (panel && !panel.isDestroyed() && panel.isVisible()) {
    panel.hide();
    return;
  }
  // Windows: clicking the tray icon while the panel is open first takes focus from the panel, which
  // hides it; the click itself must not then open it again.
  if (win && Date.now() - panelHiddenAt < 300) return;
  if (!panel || panel.isDestroyed()) {
    panel = new BrowserWindow({
      ...PANEL_SIZE,
      show: false,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      // macOS draws its popover material behind a see-through page. Windows has no such material
      // for a see-through window, so there the window paints a plain flyout colour instead.
      ...(win ? { backgroundColor: panelColour() } : { transparent: true, vibrancy: "popover" as const, visualEffectState: "active" as const }),
      roundedCorners: true,
      title: PRODUCT_NAME,
      webPreferences: { preload: preloadFile, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false },
    });
    panel.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    panel.webContents.on("will-navigate", (e, url) => {
      if (url !== PANEL_URL) e.preventDefault();
    });
    panel.on("blur", () => {
      panelHiddenAt = Date.now();
      panel?.hide();
    });
    panel.on("closed", () => {
      panel = null;
    });
    panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    void panel.loadFile(rendererFile, { hash: "tray" });
  }
  if (win) panel.setBackgroundColor(panelColour());
  let x: number, y: number;
  if (win) {
    // The screen the pointer is on: it just clicked the icon.
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    ({ x, y } = windowsPanelPosition(display.bounds, display.workArea, PANEL_SIZE));
  } else {
    const icon = tray.getBounds();
    ({ x, y } = panelPosition(icon, screen.getDisplayNearestPoint({ x: icon.x, y: icon.y }).workArea, PANEL_SIZE));
  }
  panel.setPosition(x, y, false);
  if (hidden) return; // a test run: the page loads, nothing appears on screen
  panel.show();
  panel.focus();
}

/**
 * A confirmation only a person at this computer can give: the app's own small window, owned by the
 * main process and loaded with a preload that can do nothing but read this one question and answer
 * it. The main page can't draw into it, script it or answer it (every reply is checked to come from
 * this window). Cancel has the focus, Escape or closing the window cancels, and on a Mac with
 * Touch ID a fingerprint follows. Used before the wallet's backup is revealed and before every
 * transaction the wallet signs, so a compromised page alone can neither spend nor read the key.
 *
 * Tests can't click it: when the app is NOT packaged, HALO_MODELS_TEST_CONFIRM ("accept" or
 * "cancel") answers instead. A packaged app ignores it.
 */
async function confirmNative(view: ConfirmView, touchIdReason: string): Promise<boolean> {
  const scripted = testConfirmAnswer(app.isPackaged, process.env[TEST_CONFIRM_ENV]);
  if (scripted !== null) return scripted;
  // One question at a time.
  const turn = confirmQueue.then(() => askInWindow(cleanView(view)));
  confirmQueue = turn.catch(() => false);
  if (!(await turn)) return false;
  // An empty reason: the window alone decides (deleting a model, which goes to the Trash).
  if (touchIdReason && process.platform === "darwin" && systemPreferences.canPromptTouchID()) {
    try {
      await systemPreferences.promptTouchID(touchIdReason);
    } catch {
      return false;
    }
  }
  return true;
}

let confirmQueue: Promise<unknown> = Promise.resolve();
let confirming: { win: BrowserWindow; view: ConfirmView; done: (ok: boolean) => void } | null = null;
const CONFIRM_WIDTH = 440;

function fromConfirmWindow(event: IpcMainInvokeEvent): boolean {
  const c = confirming;
  const frame = event.senderFrame;
  return !!c && !c.win.isDestroyed() && event.sender === c.win.webContents && !!frame && frame === c.win.webContents.mainFrame && frame.url === CONFIRM_URL;
}

function registerConfirmChannels() {
  ipcMain.handle("hm-confirm:view", (event) => {
    if (!fromConfirmWindow(event)) throw new Error("Rejected request");
    return confirming!.view;
  });
  ipcMain.handle("hm-confirm:ready", (event, height: unknown) => {
    if (!fromConfirmWindow(event)) throw new Error("Rejected request");
    const win = confirming!.win;
    const work = screen.getDisplayMatching(win.getBounds()).workArea;
    const h = Math.round(Math.min(Math.max(Number(height) || 0, 180), work.height - 80));
    win.setContentSize(CONFIRM_WIDTH, h);
    if (!window || window.isDestroyed() || !window.isVisible()) win.center();
    win.show();
    win.focus();
  });
  ipcMain.handle("hm-confirm:answer", (event, ok: unknown) => {
    if (!fromConfirmWindow(event)) throw new Error("Rejected request");
    confirming!.done(ok === true);
  });
}

function askInWindow(view: ConfirmView): Promise<boolean> {
  if (window && !window.isDestroyed() && !window.isVisible()) window.show();
  const parent = window && !window.isDestroyed() ? window : undefined;
  return new Promise<boolean>((resolve) => {
    const win = new BrowserWindow({
      width: CONFIRM_WIDTH,
      height: 360,
      show: false,
      ...(parent ? { parent, modal: true } : {}),
      frame: false,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      roundedCorners: true,
      backgroundColor: "#ffffff",
      title: view.title,
      webPreferences: { preload: confirmPreloadFile, contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false },
    });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      if (confirming?.win === win) confirming = null;
      if (!win.isDestroyed()) win.destroy();
      parent?.focus();
      resolve(ok);
    };
    confirming = { win, view, done };
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (e) => e.preventDefault());
    win.webContents.on("render-process-gone", () => done(false));
    win.on("closed", () => done(false));
    void win.loadFile(rendererFile, { hash: "confirm" }).catch(() => done(false));
  });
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
  // Windows can't tell the app it was started at login, so the login entry passes a flag
  // (and the same args must be given to read the entry back).
  const args = process.platform === "win32" ? [LOGIN_ARG] : [];
  if (app.getLoginItemSettings({ args }).openAtLogin !== on) app.setLoginItemSettings({ openAtLogin: on, args });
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
  const fromWindow = !!window && event.sender === window.webContents && !!frame && frame === window.webContents.mainFrame && frame.url === rendererUrl;
  // The menu bar panel is the same bundled page in its own window.
  const fromPanel = !!panel && !panel.isDestroyed() && event.sender === panel.webContents && !!frame && frame === panel.webContents.mainFrame && frame.url === PANEL_URL;
  if (!fromWindow && !fromPanel) throw new Error("Rejected request");
}

function handle(channel: string, fn: (...args: unknown[]) => unknown) {
  ipcMain.handle(channel, async (event, ...args) => {
    checkSender(event);
    return fn(...args);
  });
}

/**
 * Updates: the shared daily look finds a newer release; this app then downloads it in the
 * background and installs it on the next restart (or at once, when asked). macOS only installs an
 * update signed by the same developer as the running app, so a tampered download is refused.
 * Only the installed app does any of this; a dev or test run never looks.
 *
 * HALO_CATALOG_UPDATE_BASE points both the look (<base>/release.json) and the download at
 * another https or loopback address, for testing an update before a release is published.
 */
function startUpdates(core: Core, settings: SettingsStore): { status(): ReturnType<UpdateWatch["status"]>; check(): ReturnType<UpdateWatch["check"]>; download(): void; install(): void } {
  const { autoUpdater } = electronUpdater;
  const log = (m: string) => console.error(`[updates] ${m}`);
  const base = /^(https:\/\/|http:\/\/127\.0\.0\.1[:/])/.test(process.env.HALO_CATALOG_UPDATE_BASE ?? "") ? process.env.HALO_CATALOG_UPDATE_BASE!.replace(/\/+$/, "") : null;
  const watch: UpdateWatch = new UpdateWatch({
    current: app.getVersion(),
    enabled: () => settings.get().checkForUpdates !== false,
    onChange: (s) => send(IPC.updateEvent, s),
    ...(base ? { feed: `${base}/release.json` } : {}),
    log,
    // With automatic updates off, a newer version is only announced; "Install it" fetches it.
    onAvailable: () => {
      if (settings.get().autoInstallUpdates !== false) download();
    },
  });
  function download() {
    if (!app.isPackaged || watch.status().state !== "available") return;
    watch.set("downloading");
    // A release without the Mac update files, or a failed download: the notice keeps its link.
    autoUpdater.checkForUpdates().catch((err: Error) => {
      log(err.message);
      watch.set("available");
    });
  }
  autoUpdater.autoDownload = true;
  // Fetched only when asked (automatically or by the person), then installed on the next quit.
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowDowngrade = false;
  autoUpdater.logger = null;
  if (base) autoUpdater.setFeedURL({ provider: "generic", url: base });
  autoUpdater.on("update-downloaded", () => watch.set("ready"));
  autoUpdater.on("update-not-available", () => watch.status().state === "downloading" && watch.set("available"));
  autoUpdater.on("error", (err: Error) => {
    log(err.message);
    if (watch.status().state === "downloading") watch.set("available");
  });
  if (app.isPackaged) watch.start();
  return {
    status: () => watch.status(),
    check: () => (app.isPackaged ? watch.check(true) : Promise.resolve(watch.status())),
    download,
    install: () => {
      // Stop sharing cleanly first; then quit for real (not the keep-running-in-the-menu-bar path) and install.
      quitting = true;
      void core.stop().finally(() => autoUpdater.quitAndInstall());
    },
  };
}

function registerIpc(core: Core, settings: SettingsStore, wallet: LocalWallet, tokens: TokenStore) {
  handle(IPC.trayAction, (action) => {
    panel?.hide();
    if (action === "quit") return void app.quit();
    if (action !== "open" && action !== "activity") throw new Error("Bad request");
    const fresh = !window || window.isDestroyed();
    showWindow();
    if (action === "activity") {
      // A window made just now isn't listening yet.
      if (fresh) window?.webContents.once("did-finish-load", () => setTimeout(() => send(IPC.openTab, "activity"), 300));
      else send(IPC.openTab, "activity");
    }
  });
  registerConfirmChannels();
  registerHandlers(handle, core, settings, wallet, tokens, {
    updates: startUpdates(core, settings),
    version: () => app.getVersion(),
    chooseFolder,
    confirm: confirmNative,
    // Recoverable: the files go to the Trash, where the person can put them back or empty it.
    removeFile: (path) => shell.trashItem(path),
    removal: { button: "Move to Trash", done: "moved to the Trash" },
    openExternal: (url) => shell.openExternal(url),
    showPath: async (dir) => {
      const err = await shell.openPath(dir);
      if (err) throw new Error(err);
    },
    copy: (text) => clipboard.writeText(text),
    send,
    takeOpenModel: () => {
      const id = pendingModel;
      pendingModel = null;
      return id;
    },
    syncLoginItem,
  });
}
