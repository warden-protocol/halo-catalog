import { IPC, type DownloadStatus, type HaloModelsApi, type LocalModel, type UpdateStatus, type VouchStatus } from "./api.js";

/**
 * The interface's API as named, argument-normalising calls over some transport: Electron IPC in
 * the Mac app (the preload script), HTTP in the server's web interface. Both get exactly the same
 * calls, so the screens don't know which one they run in.
 */
export type Invoke = <T>(channel: string, ...args: unknown[]) => Promise<T>;
export type Subscribe = <T>(channel: string, cb: (value: T) => void) => () => void;

export function makeApi(invoke: Invoke, subscribe: Subscribe): HaloModelsApi {
  const api: HaloModelsApi = {
  version: () => invoke(IPC.version),
  ollamaStatus: () => invoke(IPC.ollamaStatus),
  openOllamaDownload: () => invoke(IPC.openOllamaDownload),
  wallet: () => invoke(IPC.wallet),
  balance: () => invoke(IPC.balance),
  showBackup: () => invoke(IPC.showBackup),
  replaceWallet: (secret) => invoke(IPC.replaceWallet, String(secret)),
  listModels: () => invoke(IPC.listModels),
  setSharingPaused: (paused) => invoke(IPC.setSharingPaused, paused === true),
  storage: () => invoke(IPC.storage),
  freeSpace: (target) => invoke(IPC.freeSpace, target),
  removeModel: (id) => invoke(IPC.removeModel, String(id)),
  setShare: (req) => invoke(IPC.setShare, { name: String(req.name), on: Boolean(req.on), license: req.license }),
  catalog: (q) => invoke(IPC.catalog, String(q)),
  download: (filesId, target, allowUnverified) => invoke(IPC.download, String(filesId), String(target), Boolean(allowUnverified)),
  modelDetail: (filesId) => invoke(IPC.modelDetail, String(filesId)),
  modelReadme: (filesId) => invoke(IPC.modelReadme, String(filesId)),
  openHubLink: (url) => invoke(IPC.openHubLink, String(url)),
  openExplorer: (url) => invoke(IPC.openExplorer, String(url)),
  chainId: () => invoke(IPC.chainId),
  findSource: (modelId) => invoke(IPC.findSource, String(modelId)),
  verifyModels: (modelId) => invoke(IPC.verifyModels, modelId === null ? null : String(modelId)),
  hfList: (input) => invoke(IPC.hfList, String(input)),
  hfDownload: (req) => invoke(IPC.hfDownload, { repo: String(req.repo), commit: String(req.commit), modelId: String(req.modelId), target: req.target === "folder" ? "folder" : "ollama" }),
  detectFolders: () => invoke(IPC.detectFolders),
  addFolder: (path) => invoke(IPC.addFolder, path === undefined ? undefined : String(path)),
  removeFolder: (path) => invoke(IPC.removeFolder, String(path)),
  chooseDownloadDir: () => invoke(IPC.chooseDownloadDir),
  showDownloadDir: () => invoke(IPC.showDownloadDir),
  downloadDirSyncsToICloud: () => invoke(IPC.downloadDirICloud),
  downloads: () => invoke(IPC.downloads),
  activity: () => invoke(IPC.activity),
  checkReach: () => invoke(IPC.checkReach),
  getSettings: () => invoke(IPC.getSettings),
  saveSettings: (s) => invoke(IPC.saveSettings, s),
  copy: (text) => invoke(IPC.copy, String(text)),
  hfSearch: (req) => invoke(IPC.hfSearch, { query: String(req.query ?? ""), format: req.format === "gguf" || req.format === "safetensors" ? req.format : "any", origin: req.origin === "original" || req.origin === "quantized" ? req.origin : "any", sort: typeof req.sort === "string" ? req.sort : "auto", ...(typeof req.family === "string" ? { family: req.family } : {}) }),
  sourceLookup: (req) =>
    invoke(IPC.sourceLookup, { source: String(req.source), input: String(req.input), ...(req.sha256 ? { sha256: String(req.sha256) } : {}) }),
  sourceCatalogStatus: (req) => invoke(IPC.sourceCatalogStatus, { key: String(req.key), optionId: String(req.optionId) }),
  sourceCatalogStatuses: (req) => invoke(IPC.sourceCatalogStatuses, { key: String(req.key) }),
  hfOnHalo: (ids) => invoke(IPC.hfOnHalo, { ids: ids.map(String) }),
  sourceDownload: (req) => invoke(IPC.sourceDownload, { key: String(req.key), optionId: String(req.optionId), target: String(req.target) }),
  hfTokenSet: () => invoke(IPC.hfTokenSet),
  setHfToken: (token) => invoke(IPC.setHfToken, token === null ? null : String(token)),
  onModelsChanged: (cb) => subscribe<LocalModel[]>(IPC.modelsChanged, cb),
  onDownload: (cb) => subscribe<DownloadStatus>(IPC.downloadEvent, cb),
  onOpenModel: (cb) => subscribe<string>(IPC.openModel, cb),
  onOpenTab: (cb) => subscribe<string>(IPC.openTab, cb),
  takeOpenModel: () => invoke(IPC.takeOpenModel),
  transferStats: () => invoke(IPC.transferStats),
  cancelDownload: (id) => invoke(IPC.cancelDownload, String(id)),
  pauseDownload: (id) => invoke(IPC.pauseDownload, String(id)),
  clearDownloads: () => invoke(IPC.clearDownloads),
  updateStatus: () => invoke(IPC.updateStatus),
  trayAction: (action) => invoke(IPC.trayAction, String(action)),
  checkUpdate: () => invoke(IPC.checkUpdate),
  downloadUpdate: () => invoke(IPC.downloadUpdate),
  installUpdate: () => invoke(IPC.installUpdate),
  openRelease: () => invoke(IPC.openRelease),
  onUpdate: (cb) => subscribe<UpdateStatus>(IPC.updateEvent, cb),
  resumeDownload: (id) => invoke(IPC.resumeDownload, String(id)),
  removeDownload: (id) => invoke(IPC.removeDownload, String(id)),
  vouch: (filesId, manifestHash) => invoke(IPC.vouch, String(filesId), String(manifestHash)),
  onVouch: (cb) => subscribe<VouchStatus>(IPC.vouchEvent, cb),
  addSource: (modelId) => invoke(IPC.addSource, String(modelId)),
  sourceLicense: (modelId) => invoke(IPC.sourceLicense, String(modelId)),
  autoCatalogStatus: () => invoke(IPC.autoCatalogStatus),
  autoCatalogRun: () => invoke(IPC.autoCatalogRun),
};
  return api;
}
