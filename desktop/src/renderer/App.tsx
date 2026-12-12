import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { OllamaStatus, WalletInfo } from "../shared/api.js";
import { ActivityScreen } from "./screens/Activity.js";
import { DiscoverScreen } from "./screens/Discover.js";
import { DownloadsScreen } from "./screens/Downloads.js";
import { FirstRun } from "./screens/FirstRun.js";
import { GetModelScreen } from "./screens/GetModel.js";
import { ModelsScreen } from "./screens/Models.js";
import { SettingsScreen } from "./screens/Settings.js";
import { formatRate, useTransferStats } from "./transfers.js";
import { api, errorText, Icon, shortAddress } from "./ui.js";

type Tab = "models" | "get" | "discover" | "downloads" | "activity" | "settings";

const TABS: Array<{ id: Tab; label: string; hint: string }> = [
  { id: "models", label: "My models", hint: "Share what you have" },
  { id: "get", label: "Get a model", hint: "Hugging Face, Ollama, ModelScope, links" },
  { id: "discover", label: "Catalog", hint: "On Halo, downloads peer to peer" },
  { id: "downloads", label: "Downloads", hint: "Speeds and progress" },
  { id: "activity", label: "Activity", hint: "Sharing and spot checks" },
  { id: "settings", label: "Settings", hint: "Network and wallet" },
];

const WELCOMED_KEY = "halo-models.welcomed";

function readWelcomed(): boolean {
  try {
    return localStorage.getItem(WELCOMED_KEY) === "1";
  } catch {
    return false;
  }
}

export function App() {
  const [tab, setTabState] = useState<Tab>("models");
  const contentRef = useRef<HTMLElement>(null);
  // A halo-catalog://model/<id> link opens that model in the Catalog.
  const [linkedModel, setLinkedModel] = useState<string | null>(null);
  useEffect(() => {
    const open = (id: string | null) => {
      if (!id) return;
      setTabState("discover");
      setLinkedModel(id);
    };
    void api().takeOpenModel().then(open, () => {});
    return api().onOpenModel(open);
  }, []);
  // Every section opens at the top; picking the section you're on scrolls it back up.
  const setTab = (next: Tab) => {
    if (next === tab) contentRef.current?.scrollTo({ top: 0 });
    setTabState(next);
  };
  useLayoutEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [tab]);
  // ⌘1–⌘6 jump between sections, in sidebar order (no animation: it's a keyboard action).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      const i = Number(e.key) - 1;
      const t = TABS[i];
      if (!t) return;
      e.preventDefault();
      setTabState(t.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const [welcomed, setWelcomed] = useState(readWelcomed);
  const [ollama, setOllama] = useState<OllamaStatus | null>(null);
  const [wallet, setWallet] = useState<WalletInfo | null>(null);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [version, setVersion] = useState("");
  const { stats } = useTransferStats();

  useEffect(() => {
    void api().version().then(setVersion);
    const check = () => api().ollamaStatus().then(setOllama, () => {});
    void check();
    const t = window.setInterval(check, 8000);
    api()
      .wallet()
      .then(setWallet, (e) => setWalletError(errorText(e)));
    return () => window.clearInterval(t);
  }, []);

  // Ollama is optional: models can live in LM Studio, the Hugging Face cache or any folder.
  if (!welcomed) {
    return (
      <FirstRun
        ollama={ollama}
        wallet={wallet}
        walletError={walletError}
        onDone={() => {
          try {
            localStorage.setItem(WELCOMED_KEY, "1");
          } catch {
            // Remembering the welcome screen is a convenience only.
          }
          setWelcomed(true);
        }}
      />
    );
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <img className="brand-mark" src="./assets/halo-mark.svg" alt="" />
          <div>
            <div className="brand-name">Halo Catalog</div>
            <div className="brand-sub">test network · {version ? `v${version}` : ""}</div>
          </div>
        </div>
        <nav className="nav" aria-label="Sections">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              data-tab={t.id}
              className={`nav-item${tab === t.id ? " active" : ""}`}
              aria-current={tab === t.id ? "page" : undefined}
              onClick={() => setTab(t.id)}
              title={`${t.label} (⌘${TABS.indexOf(t) + 1})`}
            >
              <span className="nav-label">
                {t.label}
                {t.id === "downloads" && stats && stats.active > 0 && <span className="nav-count">{stats.active}</span>}
              </span>
              <span className="nav-hint">
                {t.id === "downloads" && stats && stats.active > 0 ? `${stats.active} running · ${formatRate(stats.downloadRate)}` : t.hint}
              </span>
            </button>
          ))}
        </nav>
        <button type="button" className="net-meter" onClick={() => setTab("downloads")} title="Download and upload speed. Open Downloads for details.">
          <span>
            <span className="net-dot net-dot-down" aria-hidden="true" /><Icon name="down" label="Download" /> {formatRate(stats?.downloadRate ?? 0)}
          </span>
          <span>
            <span className="net-dot net-dot-up" aria-hidden="true" /><Icon name="up" label="Upload" /> {formatRate(stats?.uploadRate ?? 0)}
          </span>
        </button>
        <div className="sidebar-foot">
          {ollama?.apiReachable && (
            <>
              <div className="dot dot-ok" />
              <span>Ollama is running</span>
            </>
          )}
          {wallet ? (
            <div className="wallet-chip" title={wallet.address}>
              Wallet {shortAddress(wallet.address)}
            </div>
          ) : null}
        </div>
      </aside>
      <main className="content" id="content" ref={contentRef}>
        {tab === "models" && <ModelsScreen wallet={wallet} ollama={ollama} onOpenActivity={() => setTab("activity")} />}
        {tab === "get" && <GetModelScreen onOpenSettings={() => setTab("settings")} />}
        {tab === "discover" && (
          <DiscoverScreen
            onOpenSettings={() => setTab("settings")}
            onOpenGet={() => setTab("get")}
            onOpenDownloads={() => setTab("downloads")}
            openFilesId={linkedModel}
            onOpenedLink={() => setLinkedModel(null)}
          />
        )}
        {tab === "downloads" && <DownloadsScreen onOpenModels={() => setTab("models")} />}
        {tab === "activity" && <ActivityScreen />}
        {tab === "settings" && <SettingsScreen wallet={wallet} />}
      </main>
    </div>
  );
}
