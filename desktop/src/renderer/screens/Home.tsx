import { useEffect, useState } from "react";
import type { AutoCatalogStatus, CatalogItem, LocalModel } from "../../shared/api.js";
import { formatRate, useTransferStats } from "../transfers.js";
import { api, errorText, formatBytes, Icon, ModelLogo, SourceLogo, thisDevice, timeAgo } from "../ui.js";
import { autoCatalogSetUp, autoLine } from "./AutoCatalog.js";
import { NetGraph } from "./Downloads.js";

const MY_MODELS_SHOWN = 5;
const NEW_SHOWN = 6;

/**
 * Home: the one invitation (Auto Catalog), then what is here (my models), what is moving (the
 * network) and what is new in the catalog. Every panel links to its full screen.
 */
export function HomeScreen({ onOpenModels, onOpenActivity, onOpenCatalog, onOpenGet, onOpenSettings, onSetupAuto, onOpenModel }: {
  onOpenModels: () => void;
  onOpenActivity: () => void;
  onOpenCatalog: () => void;
  onOpenGet: () => void;
  onOpenSettings: () => void;
  /** The first "Turn on": Settings, at Auto Catalog's limits. */
  onSetupAuto: () => void;
  onOpenModel: (filesId: string) => void;
}) {
  return (
    <section className="screen home" id="home">
      <header className="screen-head">
        <h2>Home</h2>
      </header>
      <AutoCatalogInvite onOpenSettings={onOpenSettings} onSetup={onSetupAuto} />
      <div className="home-grid">
        <MyModelsPanel onOpenModels={onOpenModels} onOpenGet={onOpenGet} />
        <NetworkPanel onOpenActivity={onOpenActivity} />
      </div>
      <NewInCatalog onOpenCatalog={onOpenCatalog} onOpenModel={onOpenModel} />
    </section>
  );
}

/** Off: the invitation and one button. On: what it is doing, in one line. */
function AutoCatalogInvite({ onOpenSettings, onSetup }: { onOpenSettings: () => void; onSetup: () => void }) {
  const [status, setStatus] = useState<AutoCatalogStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () => api().autoCatalogStatus().then(setStatus, () => {});
  useEffect(() => {
    void load();
    const t = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(t);
  }, []);
  if (!status) return null;
  const on = status.enabled;
  const flip = async () => {
    setBusy(true);
    setError(null);
    try {
      const s = await api().getSettings();
      await api().saveSettings({ ...s, autoCatalog: { ...s.autoCatalog, enabled: !on } });
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const space = formatBytes(status.spaceBytes);
  if (!on) {
    return (
      <div className="home-invite" data-home-invite="off">
        <div className="home-invite-text">
          <h3>Become a keeper of open intelligence</h3>
          <p className="muted">Every model you share makes open AI more resilient, persistent and accessible to everyone.</p>
        </div>
        <button
          type="button"
          className="btn btn-primary btn-large with-icon"
          data-action="auto-start"
          disabled={busy}
          title={`Uses up to ${space} on ${thisDevice} and a little ETH on Base to publish each model. Models nobody downloads are removed. Limits are in Settings.`}
          onClick={() => (autoCatalogSetUp() ? void flip() : onSetup())}
        >
          <Icon name="play" />
          Turn on Auto Catalog
        </button>
        {error && <span className="small err">{error}</span>}
      </div>
    );
  }
  return (
    <div className="home-invite home-invite-on" data-home-invite={status.activity}>
      <span className="status-square" aria-hidden="true" />
      <div className="home-invite-text">
        <strong>You are making open AI more resilient, persistent and accessible to everyone.</strong>
        <span className={`small ${status.activity === "needs-gas" || status.activity === "error" ? "warn" : "muted"}`}>Auto Catalog is on · {autoLine(status)}</span>
      </div>
      <button type="button" className="link small" onClick={onOpenSettings}>
        Settings
      </button>
      <button type="button" className="btn btn-ghost btn-small with-icon" data-action="auto-pause" disabled={busy} title="Stop adding models. The ones it added stay and keep being shared." onClick={() => void flip()}>
        <Icon name="pause" />
        Pause
      </button>
      {error && <span className="small err">{error}</span>}
    </div>
  );
}

function PanelHead({ title, count, action, onAction }: { title: string; count?: number; action: string; onAction: () => void }) {
  return (
    <div className="home-panel-head">
      <h3>
        {title}
        {count !== undefined && count > 0 && <span className="home-count">{count}</span>}
      </h3>
      <button type="button" className="link small with-icon" onClick={onAction}>
        {action}
        <Icon name="forward" />
      </button>
    </div>
  );
}

function MyModelsPanel({ onOpenModels, onOpenGet }: { onOpenModels: () => void; onOpenGet: () => void }) {
  const [models, setModels] = useState<LocalModel[] | null>(null);
  useEffect(() => {
    let alive = true;
    void api()
      .listModels()
      .then((m) => alive && setModels(m), () => {});
    const off = api().onModelsChanged((m) => setModels(m));
    return () => {
      alive = false;
      off();
    };
  }, []);
  // Shared ones first, then the biggest.
  const shown = [...(models ?? [])].sort((a, b) => Number(b.shareState === "sharing") - Number(a.shareState === "sharing") || b.size - a.size).slice(0, MY_MODELS_SHOWN);
  const sharing = (models ?? []).filter((m) => m.shareState === "sharing").length;
  return (
    <div className="home-panel" data-home-panel="models">
      <PanelHead title="My models" count={models?.length} action="All" onAction={onOpenModels} />
      {models && models.length === 0 ? (
        <div className="home-empty">
          <span className="muted small">No models on {thisDevice} yet.</span>
          <button type="button" className="link small" onClick={onOpenGet}>
            Get a model
          </button>
        </div>
      ) : (
        <ul className="home-list">
          {shown.map((m) => (
            <li key={m.id}>
              <button type="button" className="home-row" onClick={onOpenModels}>
                <ModelLogo names={[m.name, m.upstream]} />
                <span className="home-row-name">{m.name}</span>
                <span className="home-row-meta">
                  <SourceLogo where={m.source === "folder" ? m.location : m.source} />
                  {formatBytes(m.size)}
                </span>
                <span className={`share-mark share-${m.shareState === "sharing" ? "on" : "off"}`} title={m.shareState === "sharing" ? "Shared" : "Not shared"} aria-label={m.shareState === "sharing" ? "Shared" : "Not shared"}>
                  <Icon name={m.shareState === "sharing" ? "up" : "pause"} />
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {models && models.length > 0 && <p className="home-foot small muted">{sharing} of {models.length} shared</p>}
    </div>
  );
}

function NetworkPanel({ onOpenActivity }: { onOpenActivity: () => void }) {
  const { stats, history } = useTransferStats();
  return (
    <div className="home-panel" data-home-panel="network">
      <PanelHead title="Network" action="Activity" onAction={onOpenActivity} />
      <div className="home-figures">
        <div>
          <span className="net-label">
            <span className="net-dot net-dot-down" aria-hidden="true" />
            Down
          </span>
          <span className="home-value">{formatRate(stats?.downloadRate ?? 0)}</span>
        </div>
        <div>
          <span className="net-label">
            <span className="net-dot net-dot-up" aria-hidden="true" />
            Up
          </span>
          <span className="home-value">{formatRate(stats?.uploadRate ?? 0)}</span>
        </div>
        <div>
          <span className="net-label">Shared</span>
          <span className="home-value">{formatBytes(stats?.uploadedTotal ?? 0)}</span>
        </div>
        <div>
          <span className="net-label">Peers</span>
          <span className="home-value">{stats?.peers ?? 0}</span>
        </div>
      </div>
      <NetGraph history={history} />
    </div>
  );
}

/** The newest listings, straight from the indexers: nobody writes this feed. */
function NewInCatalog({ onOpenCatalog, onOpenModel }: { onOpenCatalog: () => void; onOpenModel: (filesId: string) => void }) {
  const [items, setItems] = useState<CatalogItem[] | null>(null);
  useEffect(() => {
    let alive = true;
    void api()
      .catalog("")
      .then((r) => alive && setItems(r.items), () => alive && setItems([]));
    return () => {
      alive = false;
    };
  }, []);
  const newest = [...(items ?? [])].sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0) || (b.publishedBlock ?? 0) - (a.publishedBlock ?? 0)).slice(0, NEW_SHOWN);
  return (
    <div className="home-panel" data-home-panel="new">
      <PanelHead title="New in the catalog" action="Catalog" onAction={onOpenCatalog} />
      {items && newest.length === 0 ? (
        <span className="muted small">Nothing listed yet.</span>
      ) : (
        <ul className="home-list home-list-new">
          {newest.map((i) => (
            <li key={i.filesId}>
              <button type="button" className="home-row" onClick={() => onOpenModel(i.filesId)}>
                <ModelLogo names={[i.name, i.upstream]} />
                <span className="home-row-name">{i.name}</span>
                <span className="home-row-meta">
                  <SourceLogo where={i.upstream} />
                  {formatBytes(i.size)} · {i.format === "safetensors" ? "Safetensors" : "GGUF"}
                </span>
                <span className="home-row-meta home-row-when">{i.installed ? <Icon name="check" label="On this device" /> : i.publishedAt ? timeAgo(i.publishedAt) : ""}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
