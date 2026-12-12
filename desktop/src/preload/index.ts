import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import { IPC, type DownloadStatus, type HaloModelsApi, type LocalModel, type VouchStatus } from "../shared/api.js";

// The only bridge between the page and the main process. Every call is a named,
// argument-checked invoke; the page never sees ipcRenderer itself.
const invoke = <T>(channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args) as Promise<T>;

function subscribe<T>(channel: string, cb: (value: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, value: T) => cb(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api: HaloModelsApi = {
  version: () => invoke(IPC.version),
  ollamaStatus: () => invoke(IPC.ollamaStatus),
  openOllamaDownload: () => invoke(IPC.openOllamaDownload),
  wallet: () => invoke(IPC.wallet),
  balance: () => invoke(IPC.balance),
  showBackup: () => invoke(IPC.showBackup),
  listModels: () => invoke(IPC.listModels),
  setShare: (req) => invoke(IPC.setShare, { name: String(req.name), on: Boolean(req.on), license: req.license }),
  catalog: (q) => invoke(IPC.catalog, String(q)),
  download: (filesId, target, allowUnverified) => invoke(IPC.download, String(filesId), String(target), Boolean(allowUnverified)),
  modelDetail: (filesId) => invoke(IPC.modelDetail, String(filesId)),
  modelReadme: (filesId) => invoke(IPC.modelReadme, String(filesId)),
  openHubLink: (url) => invoke(IPC.openHubLink, String(url)),
  openExplorer: (url) => invoke(IPC.openExplorer, String(url)),
  chainId: () => invoke(IPC.chainId),
  findSource: (modelId) => invoke(IPC.findSource, String(modelId)),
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
  hfSearch: (req) => invoke(IPC.hfSearch, { query: String(req.query ?? ""), format: req.format === "gguf" || req.format === "safetensors" ? req.format : "any" }),
  sourceLookup: (req) =>
    invoke(IPC.sourceLookup, { source: String(req.source), input: String(req.input), ...(req.sha256 ? { sha256: String(req.sha256) } : {}) }),
  sourceDownload: (req) => invoke(IPC.sourceDownload, { key: String(req.key), optionId: String(req.optionId), target: String(req.target) }),
  hfTokenSet: () => invoke(IPC.hfTokenSet),
  setHfToken: (token) => invoke(IPC.setHfToken, token === null ? null : String(token)),
  onModelsChanged: (cb) => subscribe<LocalModel[]>(IPC.modelsChanged, cb),
  onDownload: (cb) => subscribe<DownloadStatus>(IPC.downloadEvent, cb),
  onOpenModel: (cb) => subscribe<string>(IPC.openModel, cb),
  takeOpenModel: () => invoke(IPC.takeOpenModel),
  transferStats: () => invoke(IPC.transferStats),
  cancelDownload: (id) => invoke(IPC.cancelDownload, String(id)),
  clearDownloads: () => invoke(IPC.clearDownloads),
  vouch: (filesId, manifestHash) => invoke(IPC.vouch, String(filesId), String(manifestHash)),
  onVouch: (cb) => subscribe<VouchStatus>(IPC.vouchEvent, cb),
  addSource: (modelId) => invoke(IPC.addSource, String(modelId)),
  sourceLicense: (modelId) => invoke(IPC.sourceLicense, String(modelId)),
};

contextBridge.exposeInMainWorld("haloModels", api);
