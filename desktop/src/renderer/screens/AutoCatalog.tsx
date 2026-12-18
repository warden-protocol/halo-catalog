import { useEffect, useRef, useState } from "react";
import type { AutoCatalogEntry, AutoCatalogSettings, AutoCatalogStatus } from "../../shared/api.js";
import { api, errorText, formatBytes, Icon, Notice, timeAgo, Toggle } from "../ui.js";

const FORMATS: Array<[AutoCatalogSettings["format"], string]> = [
  ["any", "Any format"],
  ["gguf", "GGUF"],
  ["safetensors", "Safetensors"],
];
const ORIGINS: Array<[AutoCatalogSettings["origin"], string]> = [
  ["original", "Originals"],
  ["quantized", "Quantized"],
  ["any", "From anyone"],
];

const STATE_MARK: Record<AutoCatalogEntry["state"], { text: string; tone: string; tip: string }> = {
  downloading: { text: "Downloading", tone: "muted", tip: "Downloading from Hugging Face." },
  ready: { text: "Ready", tone: "muted", tip: "Downloaded while paused. Waiting to publish." },
  publishing: { text: "Publishing", tone: "muted", tip: "Publishing its listing on Base." },
  "needs-gas": { text: "Needs ETH", tone: "warn", tip: "Downloaded. Published once the wallet has a little ETH on Base." },
  shared: { text: "Sharing", tone: "ok", tip: "Published and shared from here." },
  failed: { text: "Failed", tone: "warn", tip: "" },
};

const ACTIVITY: Record<AutoCatalogStatus["activity"], string> = {
  off: "Off",
  idle: "Waiting",
  looking: "Looking at popular models…",
  downloading: "Downloading",
  publishing: "Publishing",
  "needs-gas": "Needs ETH on Base",
  full: "Space full",
  error: "Stopped by an error",
};

/**
 * Settings › Auto Catalog. The settings are part of the Settings form (saved with it); the status
 * below them is live.
 */
const SET_UP_KEY = "halo-models.auto-catalog-set-up";

/** Has the person seen Auto Catalog's limits before it ran? The first start goes through Settings. */
export function autoCatalogSetUp(): boolean {
  try {
    return localStorage.getItem(SET_UP_KEY) === "1";
  } catch {
    return true;
  }
}

export function markAutoCatalogSetUp(): void {
  try {
    localStorage.setItem(SET_UP_KEY, "1");
  } catch {
    // Only means the limits are shown once more.
  }
}

/**
 * `setup`: opened from a first "Turn on": the section is brought into view and offers to start
 * with the limits shown, without scrolling to the form's Save.
 */
export function AutoCatalogSection({ value, onChange, setup }: { value: AutoCatalogSettings; onChange: (next: AutoCatalogSettings) => void; setup?: { onConfirm: () => Promise<void> } }) {
  const ref = useRef<HTMLFieldSetElement>(null);
  const [starting, setStarting] = useState(false);
  useEffect(() => {
    if (setup) ref.current?.scrollIntoView({ block: "start" });
  }, [setup !== undefined]);
  const [status, setStatus] = useState<AutoCatalogStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const load = () =>
      void api()
        .autoCatalogStatus()
        .then((s) => alive && setStatus(s), () => {});
    load();
    const t = window.setInterval(load, 5000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, []);
  const set = (patch: Partial<AutoCatalogSettings>) => onChange({ ...value, ...patch });
  const live = status?.enabled === true;
  const pct = status && status.spaceBytes > 0 ? Math.min(100, (status.usedBytes / status.spaceBytes) * 100) : 0;

  return (
    <fieldset data-section="auto-catalog" ref={ref} className={setup ? "auto-setup" : undefined}>
      <legend>Auto Catalog</legend>
      <div className="auto-head">
        <Toggle on={value.enabled} label="Auto Catalog" onChange={(enabled) => set({ enabled })} />
        <span>
          Catalogue popular models that aren't in the catalog yet{" "}
          <span
            className="info-mark"
            tabIndex={0}
            aria-label="How it works"
            title="Now and then it reads Hugging Face's popular models, skips what the catalog already has and gated models, downloads the first that fits, publishes it from your wallet with the licence its Hugging Face page states, and shares it. One model at a time. Publishing costs a little ETH on Base; without it, models wait downloaded until there is some."
          >
            ?
          </span>
        </span>
      </div>

      {(value.enabled || setup) && (
        <>
          <div className="field-row">
            <label className="field" htmlFor="auto-max-model">
              <span>Largest model</span>
              <span className="unit-input">
                <input id="auto-max-model" type="number" min={1} step={1} value={value.maxModelGB} onChange={(e) => set({ maxModelGB: Number(e.target.value) })} />
                GB
              </span>
            </label>
            <label className="field" htmlFor="auto-space">
              <span>Space for it</span>
              <span className="unit-input">
                <input id="auto-space" type="number" min={1} step={1} value={value.spaceGB} onChange={(e) => set({ spaceGB: Number(e.target.value) })} />
                GB
              </span>
            </label>
            <label className="field" htmlFor="auto-max-fee">
              <span>Max execution fee</span>
              <span className="unit-input">
                <input id="auto-max-fee" type="text" inputMode="decimal" value={value.maxFeeEth} onChange={(e) => set({ maxFeeEth: e.target.value })} />
                ETH
              </span>
            </label>
          </div>
          <small className="hint">Per publication. Data fees are extra. No total spending limit.</small>
          <div className="filter-row" data-auto-filters>
            <div className="segmented" role="radiogroup" aria-label="Format">
              {FORMATS.map(([f, label]) => (
                <button key={f} type="button" role="radio" aria-checked={value.format === f} data-auto-format={f} className={value.format === f ? "on" : ""} onClick={() => set({ format: f })}>
                  {label}
                </button>
              ))}
            </div>
            <div className="segmented" role="radiogroup" aria-label="Whose model">
              {ORIGINS.map(([o, label]) => (
                <button key={o} type="button" role="radio" aria-checked={value.origin === o} data-auto-origin={o} className={value.origin === o ? "on" : ""} onClick={() => set({ origin: o })}>
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="auto-prune">
            <Toggle on={value.prune} label="Prune" onChange={(prune) => set({ prune })} />
            <span>Delete ones nobody downloads within</span>
            <span className="unit-input">
              <input type="number" min={1} max={365} step={1} aria-label="Days" value={value.pruneDays} disabled={!value.prune} onChange={(e) => set({ pruneDays: Number(e.target.value) })} />
              days
            </span>
          </div>
        </>
      )}

      {live && status && (
        <div className="auto-status" data-auto-status={status.activity}>
          <div className="storage-line">
            <strong>{ACTIVITY[status.activity]}</strong>
            <span className="muted small">
              {formatBytes(status.usedBytes)} of {formatBytes(status.spaceBytes)}
              {status.nextRunAt && status.activity !== "downloading" && status.activity !== "publishing" ? ` · next look ${timeUntil(status.nextRunAt)}` : ""}
            </span>
          </div>
          <div className="storage-bar" role="img" aria-label={`${formatBytes(status.usedBytes)} of ${formatBytes(status.spaceBytes)} used`}>
            <span className="storage-models" style={{ width: `${pct}%` }} />
          </div>
          {status.waitingForGas > 0 && (
            <Notice tone="warn">
              <span data-auto-needs-gas>
                {status.waitingForGas} {status.waitingForGas === 1 ? "model is" : "models are"} downloaded and waiting for ETH on Base to publish. Add some to the wallet below.
              </span>
            </Notice>
          )}
          {status.message && status.activity !== "needs-gas" && <p className="small muted">{status.message}</p>}
          {status.entries.length > 0 && (
            <details className="auto-entries">
              <summary>
                {status.entries.length} {status.entries.length === 1 ? "model" : "models"} added
              </summary>
              <ul className="list compact" data-list="auto-entries">
                {status.entries.map((e) => (
                  <li key={e.repo} className="row" data-auto-entry={e.repo}>
                    <div className="row-main">
                      <div className="row-title mono">{e.repo}</div>
                      <div className="row-sub small muted">
                        {formatBytes(e.bytes)} · {e.license ?? "no licence"} · {e.lastUploadAt ? `downloaded from you ${timeAgo(Math.floor(e.lastUploadAt / 1000))}` : `added ${timeAgo(Math.floor(e.addedAt / 1000))}`}
                      </div>
                    </div>
                    <span className={`small ${STATE_MARK[e.state].tone}`} title={e.state === "failed" ? (e.message ?? "") : STATE_MARK[e.state].tip}>
                      {STATE_MARK[e.state].text}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <div className="actions">
            <button
              type="button"
              className="btn btn-ghost btn-small"
              data-action="auto-run"
              disabled={busy || status.activity === "downloading" || status.activity === "publishing" || status.activity === "looking"}
              onClick={async () => {
                setBusy(true);
                setError(null);
                try {
                  setStatus(await api().autoCatalogRun());
                } catch (err) {
                  setError(errorText(err));
                } finally {
                  setBusy(false);
                }
              }}
            >
              Look now
            </button>
          </div>
          {error && <Notice tone="error">{error}</Notice>}
        </div>
      )}
      {setup ? (
        <div className="auto-setup-confirm" data-auto-setup>
          <span className="small">Check the limits above, then start.</span>
          <button
            type="button"
            className="btn btn-primary with-icon"
            data-action="auto-setup-start"
            disabled={starting}
            onClick={async () => {
              setStarting(true);
              setError(null);
              try {
                await setup.onConfirm();
              } catch (err) {
                setError(errorText(err));
              } finally {
                setStarting(false);
              }
            }}
          >
            <Icon name="play" />
            Turn on with these limits
          </button>
        </div>
      ) : (
        value.enabled && !live && <small className="hint">Starts when you save.</small>
      )}
      {setup && error && <Notice tone="error">{error}</Notice>}
    </fieldset>
  );
}

function timeUntil(ms: number): string {
  const s = Math.max(0, Math.round((ms - Date.now()) / 1000));
  if (s < 60) return "in a moment";
  if (s < 3600) return `in ${Math.round(s / 60)} min`;
  return `in ${Math.round(s / 3600)} h`;
}

/**
 * Start or pause Auto Catalog from Get a model, with what it is doing. The same switch as in
 * Settings (it saves Settings.autoCatalog.enabled); the limits and filters stay in Settings.
 */
export function AutoCatalogButton({ onOpenSettings, onSetup }: { onOpenSettings?: () => void; onSetup?: () => void }) {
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
  const doing = on ? autoLine(status) : null;
  return (
    <div className="auto-bar" data-auto-bar={on ? status.activity : "off"}>
      <button
        type="button"
        className="btn btn-ghost btn-small with-icon"
        data-action={on ? "auto-pause" : "auto-start"}
        disabled={busy}
        title={on ? "Stop adding models. The ones it added stay and keep being shared." : "Download popular models that aren't in the catalog yet, publish and share them. Limits and filters are in Settings."}
        onClick={async () => {
          // The first start shows the limits first.
          if (!on && onSetup && !autoCatalogSetUp()) return onSetup();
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
        }}
      >
        <Icon name={on ? "pause" : "play"} />
        {on ? "Pause Auto Catalog" : "Start Auto Catalog"}
      </button>
      {doing && (
        <span className={`small ${status.activity === "needs-gas" || status.activity === "error" ? "warn" : "muted"}`} data-auto-line>
          {doing}
        </span>
      )}
      {onOpenSettings && (
        <button type="button" className="link small" onClick={onOpenSettings}>
          Settings
        </button>
      )}
      {error && <span className="small err">{error}</span>}
    </div>
  );
}

/** One short line: what Auto Catalog is doing now. */
export function autoLine(s: AutoCatalogStatus): string {
  const used = `${formatBytes(s.usedBytes)} of ${formatBytes(s.spaceBytes)}`;
  switch (s.activity) {
    case "downloading":
      return `Downloading ${s.message ?? ""} · ${used}`;
    case "publishing":
      return `Publishing ${s.message ?? ""}`;
    case "needs-gas":
      return `${s.waitingForGas} waiting for ETH on Base to publish`;
    case "full":
      return `Space full · ${used}`;
    case "looking":
      return "Looking at popular models…";
    case "error":
      return s.message ?? "Stopped by an error";
    default:
      return `${s.entries.length} added · ${used}`;
  }
}
