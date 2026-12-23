import { autoConsentView } from "./autoPublish.js";
import { isPopularFamily, OTHER_FAMILY } from "../shared/brands.js";
import { mkdir } from "node:fs/promises";
import { IPC, OLLAMA_DOWNLOAD_URL, type ConfirmView, type GetSource, type GetTarget, type HfDownloadRequest, type Settings, type ShareRequest, type UpdateStatus } from "../shared/api.js";
import { type Core, explorerLink, hubLink } from "./core.js";
import type { TokenStore } from "./secrets.js";
import { type SettingsStore, syncsToICloud } from "./settings.js";
import { walletFromSecret, type LocalWallet } from "./wallet.js";

/**
 * Every request the interface can make, with its argument checks, in one place. The Mac app
 * registers these on Electron IPC; the server (Docker) registers the same ones on its HTTP API.
 * Whatever needs the machine the person is sitting at (a folder picker, a confirmation only a
 * person can give, the clipboard, opening a page) goes through `host`, which each of them
 * provides in its own way.
 */
export interface Host {
  version(): string;
  /** Ask the person for a folder. Null when they cancel. The page never names a folder itself. */
  chooseFolder(title: string): Promise<string | null>;
  /** Ask the person to confirm something only they may allow (a transaction, showing the wallet's backup). */
  confirm(view: ConfirmView, reason: string): Promise<boolean>;
  /**
   * Remove one file for good from where it is: the Mac app moves it to the Trash, a server deletes it.
   * `removal` is the word for it in the question the person is asked.
   */
  removeFile(path: string): Promise<void>;
  removal: { button: string; done: string };
  /** Open a checked https page for the person. (The address is also returned to the caller.) */
  openExternal(url: string): Promise<void>;
  /** Show a folder to the person. Throws a plain message when it can't. */
  showPath(dir: string): Promise<void>;
  copy(text: string): void;
  /** Push an event to the interface. */
  send(channel: string, payload: unknown): void;
  /** A model a link asked to open, once. */
  takeOpenModel(): string | null;
  syncLoginItem(on: boolean): void;
  /** The daily look for a newer version, and (Mac app only) restarting into a downloaded one. */
  updates: { status(): UpdateStatus; check(): Promise<UpdateStatus>; download?(): void; install?(): void };
}

export type HandleFn = (channel: string, fn: (...args: unknown[]) => unknown) => void;

const GET_SOURCES = new Set<GetSource>(["huggingface", "ollama", "modelscope", "url"]);
const GET_TARGETS = new Set<GetTarget>(["halo", "hf-cache", "ollama", "folder"]);

export function registerHandlers(handle: HandleFn, core: Core, settings: SettingsStore, wallet: LocalWallet, tokens: TokenStore, host: Host): void {
  handle(IPC.hfSearch, (raw) => {
    const r = raw as { query?: unknown; format?: unknown; origin?: unknown; sort?: unknown; family?: unknown };
    const query = typeof r?.query === "string" ? r.query.slice(0, 300) : "";
    const format = r?.format === "gguf" || r?.format === "safetensors" ? r.format : "any";
    const origin = r?.origin === "original" || r?.origin === "quantized" ? r.origin : "any";
    const sort = (["trending", "downloads", "likes", "newest", "updated"] as const).find((s) => s === r?.sort) ?? "auto";
    return core.hfSearch({ query, format, origin, sort, ...(isPopularFamily(r?.family) || r?.family === OTHER_FAMILY ? { family: r.family as string } : {}) });
  });
  handle(IPC.sourceLookup, (raw) => {
    const r = raw as { source?: unknown; input?: unknown; sha256?: unknown };
    if (!r || !GET_SOURCES.has(r.source as GetSource) || typeof r.input !== "string" || r.input.length > 2048) throw new Error("Bad request");
    const sha256 = typeof r.sha256 === "string" && r.sha256.trim() ? r.sha256.trim().slice(0, 80) : undefined;
    return core.sourceLookup({ source: r.source as GetSource, input: r.input, ...(sha256 ? { sha256 } : {}) });
  });
  handle(IPC.sourceCatalogStatus, (raw) => {
    const r = raw as { key?: unknown; optionId?: unknown };
    if (!r || typeof r.key !== "string" || typeof r.optionId !== "string" || r.key.length > 2048 || r.optionId.length > 2048) throw new Error("Bad request");
    return core.sourceCatalogStatus({ key: r.key, optionId: r.optionId });
  });
  handle(IPC.sourceCatalogStatuses, (raw) => {
    const r = raw as { key?: unknown };
    if (!r || typeof r.key !== "string" || r.key.length > 2048) throw new Error("Bad request");
    return core.sourceCatalogStatuses({ key: r.key });
  });
  handle(IPC.hfOnHalo, (raw) => {
    const ids = (raw as { ids?: unknown })?.ids;
    if (!Array.isArray(ids) || ids.length > 100 || ids.some((i) => typeof i !== "string" || i.length > 200)) throw new Error("Bad request");
    return core.hfOnHalo(ids as string[]);
  });
  handle(IPC.sourceDownload, async (raw) => {
    const r = raw as { key?: unknown; optionId?: unknown; target?: unknown };
    if (!r || typeof r.key !== "string" || typeof r.optionId !== "string" || !GET_TARGETS.has(r.target as GetTarget)) throw new Error("Bad request");
    const req = { key: r.key, optionId: r.optionId, target: r.target as GetTarget };
    if (req.target === "folder") {
      // The folder always comes from the native picker, never from the page.
      const dir = await host.chooseFolder("Save the model in this folder");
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
  handle(IPC.version, () => host.version());
  handle(IPC.ollamaStatus, () => core.ollamaStatus());
  handle(IPC.openOllamaDownload, async () => {
    await host.openExternal(OLLAMA_DOWNLOAD_URL);
    return OLLAMA_DOWNLOAD_URL;
  });
  handle(IPC.wallet, async () => {
    const w = await wallet.signer();
    return { address: w.address, keychainProtected: wallet.keychainProtected() };
  });
  handle(IPC.balance, async () => core.balance((await wallet.signer()).address));
  handle(IPC.showBackup, async () => {
    // The page can ask, but only a person at this Mac can say yes: the secret never leaves the main process otherwise.
    const ok = await host.confirm(
      {
        title: "Show this wallet's backup?",
        facts: [],
        note: "The backup is the wallet's recovery phrase and private key. Anyone who sees them can sign and spend as you. Only continue if you asked for this yourself and nobody is looking over your shoulder.",
        details: [],
        button: "Show the backup",
        tone: "danger",
      },
      "show the wallet backup",
    );
    if (!ok) throw new Error("Cancelled.");
    return wallet.backup();
  });
  let replacingWallet = false;
  handle(IPC.replaceWallet, async (raw) => {
    if (typeof raw !== "string" || raw.length > 600) throw new Error("Bad request");
    // Read what was pasted before asking, so the person confirms the address they expect. Nothing is kept if they say no.
    const to = walletFromSecret(raw).address;
    const from = (await wallet.signer()).address;
    if (to === from) throw new Error("That is the wallet this app already uses.");
    const ok = await host.confirm(
      {
        title: "Replace this app's wallet?",
        facts: [
          { label: "Now", value: from, mono: true },
          { label: "After", value: to, mono: true },
        ],
        note: "From then on this app shares, publishes and vouches as the new address. Listings published from the old address stay under it. The old wallet is kept in a backup file next to the new one, but if it holds funds, write down its backup first.",
        details: [],
        button: "Replace the wallet",
        tone: "danger",
      },
      "replace the wallet",
    );
    if (!ok) throw new Error("Cancelled.");
    if (settings.get().autoCatalog.enabled) throw new Error("Pause Auto Catalog before replacing your wallet.");
    if (replacingWallet) throw new Error("Wallet replacement already in progress.");
    replacingWallet = true;
    try {
      const r = await wallet.replace(raw);
      core.walletChanged();
      return { address: r.to, keychainProtected: wallet.keychainProtected() };
    } finally {
      replacingWallet = false;
    }
  });
  handle(IPC.listModels, () => core.listModels());
  handle(IPC.setSharingPaused, async (paused) => {
    if (typeof paused !== "boolean") throw new Error("Bad request");
    const current = settings.get();
    if (current.sharingPaused !== paused) await settings.save({ ...current, sharingPaused: paused });
    await core.applySharingPause();
    return core.listModels();
  });
  handle(IPC.storage, () => core.storage());
  handle(IPC.freeSpace, (target) => {
    if (!GET_TARGETS.has(target as GetTarget)) throw new Error("Bad request");
    return core.freeSpace(target as GetTarget);
  });
  handle(IPC.removeModel, async (id) => {
    if (typeof id !== "string" || !id || id.length > 4096) throw new Error("Bad request");
    // The page can ask; what goes is worked out here, shown here, and only a person can say yes.
    const plan = await core.removalSummary(id);
    const size = formatSize(plan.bytes);
    const ok = await host.confirm(
      {
        title: `Delete ${plan.name}?`,
        facts: [
          { label: "Files", value: `${plan.files} ${plan.files === 1 ? "file" : "files"} · ${size}` },
          { label: "From", value: plan.where, mono: true },
          ...plan.kept.map((k) => ({ label: "Kept", value: k })),
        ],
        note: [
          `The files will be ${host.removal.done}.`,
          plan.sharing ? "It stops being shared from here first." : "",
          "A Catalog listing stays: listings are permanent, and others who have the files can keep sharing them.",
        ]
          .filter(Boolean)
          .join(" "),
        details: [],
        button: host.removal.button,
        tone: "danger",
      },
      "",
    );
    if (!ok) throw new Error("Cancelled.");
    const current = settings.get();
    if (current.shared.includes(id)) await settings.save({ ...current, shared: current.shared.filter((n) => n !== id) });
    await core.removeModel(id, (path) => host.removeFile(path));
    return core.listModels();
  });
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
        host.send(IPC.modelsChanged, (await core.listModels()).map((m) => (m.id === req.name ? { ...m, shareState: "error", shareMessage: err.message } : m)));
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
      const dir = await host.chooseFolder("Save the model files in this folder");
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
    await host.openExternal(url);
    return url;
  });
  handle(IPC.openExplorer, async (raw) => {
    // Only a Basescan transaction (0x + 64 hex) or address (0x + 40 hex) page.
    const url = typeof raw === "string" ? explorerLink(raw) : null;
    if (!url) throw new Error("Only Basescan transaction and address pages open from here.");
    await host.openExternal(url);
    return url;
  });
  handle(IPC.chainId, () => core.linkChainId());
  handle(IPC.findSource, (id) => {
    if (typeof id !== "string" || id.length > 4096) throw new Error("Bad request");
    return core.findSource(id);
  });
  handle(IPC.verifyModels, (id) => {
    if (id !== null && (typeof id !== "string" || id.length > 4096)) throw new Error("Bad request");
    return core.verifyModels(id);
  });
  handle(IPC.hfList, (input) => {
    if (typeof input !== "string" || input.length > 500) throw new Error("Bad request");
    return core.hfList(input);
  });
  handle(IPC.hfDownload, async (raw) => {
    const req = raw as HfDownloadRequest;
    if (!req || typeof req.repo !== "string" || typeof req.commit !== "string" || typeof req.modelId !== "string") throw new Error("Bad request");
    if (req.target === "folder") {
      const dir = await host.chooseFolder("Save the model files in this folder");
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
      path = await host.chooseFolder("Add a folder with .gguf model files");
    }
    const current = settings.get();
    if (!path || path === current.downloadDir || current.modelFolders.includes(path)) return current;
    const next = await settings.save({ ...current, modelFolders: [...current.modelFolders, path] });
    void core.listModels().then((m) => host.send(IPC.modelsChanged, m), () => {});
    return next;
  });
  handle(IPC.removeFolder, async (raw) => {
    if (typeof raw !== "string") throw new Error("Bad request");
    const current = settings.get();
    if (raw === current.downloadDir) throw new Error("The download folder is always shared. Change it under Download folder instead.");
    const next = await settings.save({ ...current, modelFolders: current.modelFolders.filter((f) => f !== raw) });
    void core.listModels().then((m) => host.send(IPC.modelsChanged, m), () => {});
    return next;
  });
  handle(IPC.chooseDownloadDir, async () => {
    const current = settings.get();
    // The folder comes from the native picker only.
    const dir = await host.chooseFolder("Choose where Catalog saves downloads");
    if (!dir || dir === current.downloadDir) return current;
    const next = await settings.save({ ...current, downloadDir: dir, modelFolders: current.modelFolders.filter((f) => f !== dir) });
    core.foldersChanged();
    void core.listModels().then((m) => host.send(IPC.modelsChanged, m), () => {});
    return next;
  });
  handle(IPC.showDownloadDir, async () => {
    const dir = settings.get().downloadDir;
    await mkdir(dir, { recursive: true });
    await host.showPath(dir);
  });
  handle(IPC.downloadDirICloud, () => syncsToICloud(settings.get().downloadDir));
  handle(IPC.takeOpenModel, () => host.takeOpenModel());
  handle(IPC.downloads, () => core.downloads());
  handle(IPC.transferStats, () => core.transferStats());
  handle(IPC.pauseDownload, (id) => {
    if (typeof id !== "string" || id.length > 4096) throw new Error("Bad request");
    core.pauseDownload(id);
  });
  handle(IPC.cancelDownload, (id) => {
    if (typeof id !== "string" || id.length > 4096) throw new Error("Bad request");
    return core.cancelDownload(id);
  });
  handle(IPC.clearDownloads, () => core.clearDownloads());
  handle(IPC.updateStatus, () => host.updates.status());
  handle(IPC.checkUpdate, () => host.updates.check());
  handle(IPC.downloadUpdate, () => {
    if (!host.updates.download) throw new Error("This build can't update itself. Open the release instead.");
    if (host.updates.status().state !== "available") throw new Error("No newer version is waiting to be downloaded.");
    host.updates.download();
  });
  handle(IPC.installUpdate, () => {
    if (!host.updates.install || host.updates.status().state !== "ready") throw new Error("No update is ready to install.");
    host.updates.install();
  });
  handle(IPC.openRelease, async () => {
    // Only the release page the update check itself accepted (a github.com page of this project).
    const url = host.updates.status().url;
    if (!url) throw new Error("No newer version is known.");
    await host.openExternal(url);
  });
  handle(IPC.resumeDownload, (id) => {
    if (typeof id !== "string" || id.length > 4096) throw new Error("Bad request");
    return core.resumeDownload(id);
  });
  handle(IPC.removeDownload, (id) => {
    if (typeof id !== "string" || id.length > 4096) throw new Error("Bad request");
    return core.removeDownload(id);
  });
  handle(IPC.activity, async () => core.activity((await wallet.signer()).address));
  handle(IPC.checkReach, () => core.checkReach());
  handle(IPC.getSettings, () => settings.get());
  handle(IPC.saveSettings, async (raw) => {
    const prev = settings.get();
    // Shared models, folders and the download folder have their own calls; a settings save never changes them.
    const next = await settings.save(
      { ...(raw as Settings), shared: prev.shared, modelFolders: prev.modelFolders, downloadDir: prev.downloadDir },
      async (valid, address) => {
        const ok = await host.confirm(autoConsentView(valid, address), "allow automatic publishing with your Catalog wallet");
        return ok && !replacingWallet;
      },
    );
    host.syncLoginItem(next.startAtLogin);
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
  handle(IPC.autoCatalogStatus, () => core.auto.status());
  handle(IPC.autoCatalogRun, () => core.auto.runNow());
  handle(IPC.sourceLicense, (id) => {
    if (typeof id !== "string" || id.length > 4096) throw new Error("Bad request");
    return core.sourceLicense(id);
  });
  handle(IPC.copy, (text) => {
    if (typeof text !== "string" || text.length > 4096) throw new Error("Bad request");
    host.copy(text);
  });
}

/** "4.6 GB": for the questions the main process asks. */
function formatSize(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / 1024 ** i;
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}
