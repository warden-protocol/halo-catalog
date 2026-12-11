// Types shared by the main process, the preload bridge and the renderer.
// Keep this file free of runtime imports: the renderer bundles it as types only.

export type EngineChoice =
  | { kind: "builtin" }
  | { kind: "transmission"; rpcUrl: string; username?: string; password?: string };

export interface Settings {
  indexers: string[];
  rpcUrl: string;
  registry: string;
  engine: EngineChoice;
  listenPort: number;
  advertiseHost: string;
  startAtLogin: boolean;
  /** Names of local models the user has switched "Share" on. Restored on every launch. */
  shared: string[];
}

export interface OllamaStatus {
  modelsDir: string;
  modelsDirExists: boolean;
  apiReachable: boolean;
  modelCount: number;
}

export interface WalletInfo {
  address: string;
  /** True when the passphrase is protected by the macOS keychain (Electron safeStorage). */
  keychainProtected: boolean;
}

export interface BalanceInfo {
  address: string;
  wei: string;
  eth: string;
  /** Rough count of publishes the balance pays for; null if gas price is unknown. */
  enoughForPublish: boolean;
  error?: string;
}

export type ShareState =
  | "off"
  | "checking"
  | "needs-gas"
  | "publishing"
  | "starting"
  | "sharing"
  | "error";

export interface LocalModel {
  name: string;
  size: number;
  filesId: string | null;
  /** Why the model cannot be shared (file policy), or null if it can. */
  notShareable: string | null;
  inCatalog: boolean;
  shareState: ShareState;
  shareMessage: string | null;
  /** Licence id guessed from the name, used to pre-fill the publish form. */
  suggestedLicense: string;
}

export type TrustLevel =
  | { kind: "verified-upstream" }
  | { kind: "vouched"; operators: number }
  | { kind: "unverified" };

export interface CatalogItem {
  filesId: string;
  name: string;
  license: string;
  licenseRedistributable: boolean;
  size: number;
  seeders: number;
  trust: TrustLevel;
  installed: boolean;
  indexer: string;
}

export interface CatalogResult {
  items: CatalogItem[];
  /** Indexers that could not be reached, so the UI can say so plainly. */
  unreachable: string[];
}

export type DownloadPhase = "queued" | "finding" | "downloading" | "verifying" | "installing" | "done" | "error";

export interface DownloadStatus {
  filesId: string;
  name: string;
  phase: DownloadPhase;
  downloaded: number;
  total: number;
  peers: number;
  message?: string;
  runCommand?: string;
}

export interface SeedingRow {
  name: string;
  filesId: string | null;
  blobs: number;
  uploaded: number;
  peers: number;
  state: ShareState;
}

export interface PointsInfo {
  points: number;
  passed: number;
  failed: number;
}

export interface ChallengeRow {
  ok: boolean;
  at: number | null;
  ms: number;
  infohash: string;
  error?: string;
}

export interface Activity {
  seeding: SeedingRow[];
  uploadedTotal: number;
  peersTotal: number;
  endpoint: string | null;
  points: PointsInfo | null;
  challenges: ChallengeRow[];
  indexerErrors: string[];
}

export interface ShareRequest {
  name: string;
  on: boolean;
  /** Licence for a first-time publish. Ignored when the model is already in the catalog. */
  license?: string;
}

export interface BackupInfo {
  address: string;
  privateKey: string;
  mnemonic: string | null;
}

/** The bridge exposed on window.haloModels by the preload script. */
export interface HaloModelsApi {
  version(): Promise<string>;
  ollamaStatus(): Promise<OllamaStatus>;
  openOllamaDownload(): Promise<void>;
  wallet(): Promise<WalletInfo>;
  balance(): Promise<BalanceInfo>;
  showBackup(): Promise<BackupInfo | null>;
  listModels(): Promise<LocalModel[]>;
  setShare(req: ShareRequest): Promise<LocalModel[]>;
  catalog(query: string): Promise<CatalogResult>;
  download(filesId: string): Promise<void>;
  downloads(): Promise<DownloadStatus[]>;
  activity(): Promise<Activity>;
  getSettings(): Promise<Settings>;
  saveSettings(settings: Settings): Promise<Settings>;
  copy(text: string): Promise<void>;
  onModelsChanged(cb: (models: LocalModel[]) => void): () => void;
  onDownload(cb: (status: DownloadStatus) => void): () => void;
}

export const IPC = {
  version: "hm:version",
  ollamaStatus: "hm:ollama-status",
  openOllamaDownload: "hm:open-ollama-download",
  wallet: "hm:wallet",
  balance: "hm:balance",
  showBackup: "hm:show-backup",
  listModels: "hm:list-models",
  setShare: "hm:set-share",
  catalog: "hm:catalog",
  download: "hm:download",
  downloads: "hm:downloads",
  activity: "hm:activity",
  getSettings: "hm:get-settings",
  saveSettings: "hm:save-settings",
  copy: "hm:copy",
  modelsChanged: "hm:models-changed",
  downloadEvent: "hm:download-event",
} as const;

export const OLLAMA_DOWNLOAD_URL = "https://ollama.com/download";
