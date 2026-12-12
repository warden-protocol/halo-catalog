import { useEffect, useState } from "react";
import type { OllamaStatus, WalletInfo } from "../shared/api.js";
import { ActivityScreen } from "./screens/Activity.js";
import { DiscoverScreen } from "./screens/Discover.js";
import { FirstRun } from "./screens/FirstRun.js";
import { GetModelScreen } from "./screens/GetModel.js";
import { ModelsScreen } from "./screens/Models.js";
import { SettingsScreen } from "./screens/Settings.js";
import { api, errorText, shortAddress } from "./ui.js";

type Tab = "models" | "get" | "discover" | "activity" | "settings";

const TABS: Array<{ id: Tab; label: string; hint: string }> = [
  { id: "models", label: "My models", hint: "Share what you have" },
  { id: "get", label: "Get a model", hint: "Hugging Face, Ollama, ModelScope, links" },
  { id: "discover", label: "Discover", hint: "Shared by testers" },
  { id: "activity", label: "Activity", hint: "Sharing and points" },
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
  const [tab, setTab] = useState<Tab>("models");
  const [welcomed, setWelcomed] = useState(readWelcomed);
  const [ollama, setOllama] = useState<OllamaStatus | null>(null);
  const [wallet, setWallet] = useState<WalletInfo | null>(null);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [version, setVersion] = useState("");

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
            <div className="brand-name">Halo Models</div>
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
            >
              <span className="nav-label">{t.label}</span>
              <span className="nav-hint">{t.hint}</span>
            </button>
          ))}
        </nav>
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
      <main className="content" id="content">
        {tab === "models" && <ModelsScreen wallet={wallet} ollama={ollama} onOpenActivity={() => setTab("activity")} />}
        {tab === "get" && <GetModelScreen onOpenSettings={() => setTab("settings")} />}
        {tab === "discover" && <DiscoverScreen onOpenSettings={() => setTab("settings")} onOpenGet={() => setTab("get")} />}
        {tab === "activity" && <ActivityScreen />}
        {tab === "settings" && <SettingsScreen wallet={wallet} />}
      </main>
    </div>
  );
}
