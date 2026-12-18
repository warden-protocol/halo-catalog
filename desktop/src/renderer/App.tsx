import { WalletDialog } from "./WalletCard.js";
import { Component, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { OllamaStatus, WalletInfo } from "../shared/api.js";
import { ActivityScreen } from "./screens/Activity.js";
import { UpdateNotice } from "./UpdateNotice.js";
import { DiscoverScreen } from "./screens/Discover.js";
import { FirstRun } from "./screens/FirstRun.js";
import { GetModelScreen } from "./screens/GetModel.js";
import { HomeScreen } from "./screens/Home.js";
import { ModelsScreen } from "./screens/Models.js";
import { SettingsScreen } from "./screens/Settings.js";
import { formatRate, useTransferStats } from "./transfers.js";
import { api, errorText, Icon, shortAddress, shortcutKey } from "./ui.js";

type Tab = "home" | "models" | "get" | "discover" | "activity" | "settings";

// "models" (the full list of my models) isn't in the sidebar: Home leads to it, and Home stays lit while it is open.
const TABS: Array<{ id: Tab; label: string; hint: string }> = [
  { id: "home", label: "Home", hint: "Your models and the network" },
  { id: "get", label: "Get a model", hint: "Halo, Hugging Face, Ollama, links" },
  { id: "discover", label: "Catalog", hint: "Shared peer to peer" },
  { id: "activity", label: "Activity", hint: "Downloads, sharing, spot checks" },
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
  const [tab, setTabState] = useState<Tab>("home");
  // Set when Settings is opened to set up Auto Catalog's limits before its first start.
  const [settingsFocus, setSettingsFocus] = useState<"auto-catalog-setup" | undefined>(undefined);
  const setupAuto = () => {
    setSettingsFocus("auto-catalog-setup");
    setTabState("settings");
  };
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
  // The menu bar panel can ask for a section ("and 3 more" opens Activity).
  useEffect(() => api().onOpenTab((t) => TABS.some((x) => x.id === t) && setTabState(t as Tab)), []);
  // From another section (a download's row, a result in Get a model): show that model's page in the Catalog.
  const openModel = (id: string) => {
    setTabState("discover");
    setLinkedModel(id.toLowerCase());
  };
  // Every section opens at the top; picking the section you're on scrolls it back up.
  const setTab = (next: Tab) => {
    setSettingsFocus(undefined);
    if (next === tab) contentRef.current?.scrollTo({ top: 0 });
    setTabState(next);
  };
  useLayoutEffect(() => {
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [tab]);
  // ⌘1–⌘5 jump between sections, in sidebar order (no animation: it's a keyboard action).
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
  const [walletOpen, setWalletOpen] = useState(false);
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

  const lit: Tab = tab === "models" ? "home" : tab;
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <img className="brand-mark" src="./assets/halo-mark.svg" alt="" />
          <div>
            <div className="brand-name">Halo Catalog</div>
            <div className="brand-sub">{version ? `v${version}` : ""}</div>
          </div>
        </div>
        <nav className="nav" aria-label="Sections">
          {TABS.map((t) => (
            <button
              key={t.id}
              type="button"
              data-tab={t.id}
              className={`nav-item${lit === t.id ? " active" : ""}`}
              aria-current={lit === t.id ? "page" : undefined}
              onClick={() => setTab(t.id)}
              title={`${t.label} (${shortcutKey}${TABS.indexOf(t) + 1})`}
            >
              <span className="nav-label">
                {t.label}
                {t.id === "activity" && stats && stats.active > 0 && <span className="nav-count">{stats.active}</span>}
              </span>
              <span className="nav-hint">
                {t.id === "activity" && stats && stats.active > 0 ? `${stats.active} running · ${formatRate(stats.downloadRate)}` : t.hint}
              </span>
            </button>
          ))}
        </nav>
        <button type="button" className="net-meter" onClick={() => setTab("activity")} title="Download and upload speed. Open Activity for details.">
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
            <button type="button" className="wallet-chip" data-action="open-wallet" title={`${wallet.address}\nShow the QR code and the balance`} onClick={() => setWalletOpen(true)}>
              Wallet {shortAddress(wallet.address)}
            </button>
          ) : null}
        </div>
      </aside>
      <main className="content" id="content" ref={contentRef}>
        {walletOpen && wallet && <WalletDialog wallet={wallet} onClose={() => setWalletOpen(false)} />}
        <UpdateNotice />
        <ErrorBoundary key={tab} onReset={() => setTab("home")}>
        {tab === "home" && (
          <HomeScreen
            onOpenModels={() => setTab("models")}
            onOpenActivity={() => setTab("activity")}
            onOpenCatalog={() => setTab("discover")}
            onOpenGet={() => setTab("get")}
            onOpenSettings={() => setTab("settings")}
            onSetupAuto={setupAuto}
            onOpenModel={openModel}
          />
        )}
        {tab === "models" && <ModelsScreen wallet={wallet} ollama={ollama} onBack={() => setTab("home")} />}
        {tab === "get" && <GetModelScreen
            onOpenSettings={() => setTab("settings")}
            onSetupAuto={setupAuto}
            onOpenModel={openModel}
          />}
        {tab === "discover" && (
          <DiscoverScreen
            onOpenSettings={() => setTab("settings")}
            onOpenGet={() => setTab("get")}
            onOpenDownloads={() => setTab("activity")}
            openFilesId={linkedModel}
            onOpenedLink={() => setLinkedModel(null)}
          />
        )}
        {tab === "activity" && (
          <ActivityScreen
            onOpenModels={() => setTab("models")}
            onOpenModel={openModel}
          />
        )}
        {tab === "settings" && <SettingsScreen wallet={wallet} walletError={walletError} focus={settingsFocus} onStarted={() => setTab("home")} />}
        </ErrorBoundary>
      </main>
    </div>
  );
}

/**
 * Whatever a screen throws while rendering (a model card, a listing with something unexpected in
 * it) is caught here and replaced by a plain message, so no content can blank the whole window.
 */
class ErrorBoundary extends Component<{ children: ReactNode; onReset: () => void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }
  componentDidCatch(error: unknown): void {
    console.error("screen failed to render:", error);
  }
  render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="screen" data-panel="render-error">
        <div className="notice notice-error">This screen couldn't be shown. Nothing was lost; your models and downloads carry on.</div>
        <div className="actions">
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              this.setState({ failed: false });
              this.props.onReset();
            }}
          >
            Back to Home
          </button>
        </div>
      </section>
    );
  }
}
