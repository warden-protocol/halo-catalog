import { useEffect, useState } from "react";
import { LICENSE_STATEMENT_NOTE, MATCH_NOTE, OFFICIAL_ORG_NOTE, UNOFFICIAL_ORG_NOTE, type BalanceInfo, type LocalModel, type ModelSource, type OllamaStatus, type SourceLicenseView, type StorageView, type VerifyView, type WalletInfo } from "../../shared/api.js";
import { api, CopyButton, Empty, errorText, formatBytes, HashChip, Icon, ModelLogo, Notice, ON_SERVER, ON_WINDOWS, PauseSharingButton, shortPath, SourceLogo, Toggle, ThisDevice, thisDevice, trayName } from "../ui.js";
import { HaloMark } from "./Downloads.js";
import { ReachPanel, useReach } from "../reach.js";
import { exactTime, OnChain, StandingBadge, TxLink } from "./catalogParts.js";

export const LICENSES = [
  "llama3.3",
  "llama3.2",
  "llama3.1",
  "llama3",
  "llama4",
  "gemma",
  "qwen",
  "deepseek",
  "Apache-2.0",
  "MIT",
  "BSD-3-Clause",
  "CC-BY-4.0",
];

const BUSY = new Set(["checking", "publishing", "starting"]);

type ShareFilter = "all" | "shared" | "off";
const SHARE_FILTERS: Array<[ShareFilter, string]> = [
  ["all", "All"],
  ["shared", "Shared"],
  ["off", "Not shared"],
];

/** Switched on. A share that failed but is tried again by itself is still switched on. */
function isOn(m: LocalModel): boolean {
  return m.shareState !== "off" && (m.shareState !== "error" || m.shareRetrying === true);
}

export function ModelsScreen({ wallet }: { wallet: WalletInfo | null; ollama: OllamaStatus | null }) {
  const reach = useReach();
  const [models, setModels] = useState<LocalModel[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [publishing, setPublishing] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api()
      .listModels()
      .then(
        (m) => alive && setModels(m),
        (e) => alive && setError(errorText(e)),
      );
    const off = api().onModelsChanged((m) => setModels(m));
    return () => {
      alive = false;
      off();
    };
  }, []);

  // The licence each model's publisher chose here, so a retry (after funding the wallet) doesn't ask again or fall back to anything.
  const [chosenLicence, setChosenLicence] = useState<Record<string, string>>({});
  const toggle = async (m: LocalModel, on: boolean, license?: string) => {
    setError(null);
    if (license) setChosenLicence((c) => ({ ...c, [m.id]: license }));
    if (on && !m.inCatalog && license === undefined) {
      setPublishing(m.id);
      return;
    }
    setPublishing(null);
    try {
      setModels(await api().setShare({ name: m.id, on, license }));
    } catch (e) {
      setError(errorText(e));
    }
  };

  // Already switched on and published or listed: start it again, without the publish panel.
  const retryShare = async (m: LocalModel) => {
    setError(null);
    try {
      setModels(await api().setShare({ name: m.id, on: true, license: chosenLicence[m.id] }));
    } catch (e) {
      setError(errorText(e));
    }
  };

  // Delete from this machine: the main process says exactly what goes and asks before anything is removed.
  const [removing, setRemoving] = useState<string | null>(null);
  const remove = async (m: LocalModel) => {
    setError(null);
    setRemoving(m.id);
    try {
      setModels(await api().removeModel(m.id));
    } catch (e) {
      if (!/^Cancelled\.?$/.test(errorText(e))) setError(errorText(e));
    } finally {
      setRemoving(null);
    }
  };

  // Search: every word must be somewhere in the model's name, its source, where it is kept, or what Verify called it.
  const [query, setQuery] = useState("");
  // Shared or not yet: the ones still to switch on are easy to find.
  const [shareFilter, setShareFilter] = useState<ShareFilter>("all");
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shareCounts = { all: models?.length ?? 0, shared: (models ?? []).filter(isOn).length, off: (models ?? []).filter((m) => !isOn(m)).length };
  const shown = (models ?? []).filter((m) => {
    if (shareFilter === "shared" && !isOn(m)) return false;
    if (shareFilter === "off" && isOn(m)) return false;
    if (!words.length) return true;
    const hay = [m.name, m.id, sourceLabel(m.source), m.upstream, m.location, m.officialSource, m.format, m.verify?.headline, ...(m.verify?.listedAs ?? [])].filter(Boolean).join(" ").toLowerCase();
    return words.every((w) => hay.includes(w));
  });

  const verify = (id: string | null) => {
    setError(null);
    api()
      .verifyModels(id)
      .then(setModels, (e) => setError(errorText(e)));
  };

  return (
    <section className="screen" id="models">
      <header className="screen-head">
        <div>
          <h2>My models</h2>
          <p className="sub">
            Models on {thisDevice}. Switch one on to share it with other people: the files stay where they are, and sharing keeps running{" "}
            {ON_SERVER ? "on the server when you close this page" : `from ${trayName} when you close this window`}.
          </p>
        </div>
        <LibraryStorage models={models} />
        {!!models?.length && (
          <button
            type="button"
            className="btn btn-ghost"
            data-action="verify-all"
            title="Checks each model's files, by their contents, against the Catalog, Hugging Face, ModelScope and the Ollama library. A match is not a safety review."
            disabled={models.every((m) => m.verifying)}
            onClick={() => verify(null)}
          >
            {models.some((m) => m.verifying) ? "Verifying…" : "Verify all my models"}
          </button>
        )}
      </header>
      {error && <Notice tone="error">{error}</Notice>}
      {models?.some((m) => m.shareState === "paused") && (
        <div className="paused-bar" data-sharing-paused>
          <span>Sharing is paused: nothing is being uploaded.</span>
          <PauseSharingButton paused onDone={() => void api().listModels().then(setModels, () => {})} />
        </div>
      )}
      <ReachPanel reach={reach} compact />
      {models === null && !error && <div className="loading">Reading your models…</div>}
      {models?.length === 0 && (
        <Empty title="No models yet">
          Get one from Hugging Face, the Ollama library or ModelScope in Get a model, download one from the Catalog, or add a
          folder with model files (such as LM Studio's or your Hugging Face cache) in Settings, and it will show up here.
        </Empty>
      )}
      {models && models.length > 1 && (
        <div className="catalog-bar">
          <input className="search" type="search" id="models-search" placeholder="Search my models" aria-label="Search my models" spellCheck={false} value={query} onChange={(e) => setQuery(e.target.value)} />
          <div className="filter-row">
            <div className="segmented" role="radiogroup" aria-label="Show" data-share-filters>
              {SHARE_FILTERS.map(([f, label]) => (
                <button key={f} type="button" role="radio" aria-checked={shareFilter === f} className={shareFilter === f ? "on" : ""} data-share-filter={f} onClick={() => setShareFilter(f)}>
                  {label}
                  <span className="xfer-count">{shareCounts[f]}</span>
                </button>
              ))}
            </div>
            {(query.trim() || shareFilter !== "all") && (
              <span className="small muted" data-count="my-models">
                {shown.length} of {models.length}
              </span>
            )}
          </div>
        </div>
      )}
      {models && models.length > 0 && shown.length === 0 && (
        <p className="small muted">
          {query.trim() ? `None of your models matches “${query.trim()}”${shareFilter === "all" ? "" : " here"}.` : shareFilter === "shared" ? "None of your models is shared yet." : "Every model is shared."}
        </p>
      )}
      <ul className="list" data-testid="model-list">
        {shown.map((m) => {
          const on = isOn(m);
          return (
            <li key={m.id} className="row model-row" data-model={m.id}>
              <div className="row-main">
                <div className="row-title">
                  <ModelLogo names={[m.name, m.upstream]} />
                  <span className="model-name">{m.name}</span>
                  <span className="pill">{formatBytes(m.size)}</span>
                  {m.auto && (
                    <span className="auto-mark" data-auto title="Added by Auto Catalog (Settings). It may delete it when nobody downloads it.">
                      Auto
                    </span>
                  )}
                  {m.inCatalog && (
                    <span className="on-halo" data-in-catalog title="These exact files are listed in the Catalog.">
                      <HaloMark />
                      On Catalog
                    </span>
                  )}
                </div>
                <div className="row-sub small muted with-logo" data-location>
                  <SourceLogo where={m.source === "folder" ? m.location : m.source} />
                  <span title={m.upstream ? undefined : m.location}>
                    {sourceLabel(m.source)}
                    {m.format === "safetensors" ? " · full model (safetensors)" : m.format === "gguf" && m.source === "ollama" ? " · GGUF" : ""}
                    {m.source !== "ollama" || m.upstream ? ` · ${m.upstream ?? shortPath(m.location)}` : ""}
                    {m.fileCount > 1 ? ` · ${m.fileCount} files` : ""}
                  </span>
                </div>
                <div className="row-sub">
                  <StatusLine m={m} onRetry={() => void retryShare(m)} />
                </div>
                {m.officialSource && m.verify?.result !== "source" && (
                  <div className="row-sub small" data-official-source>
                    <span className="ok" title={MATCH_NOTE}>
                      <span className="dot dot-ok" /> Identical to {m.officialSource}
                    </span>
                  </div>
                )}
                <SentLine m={m} />
                <AddSourceLine m={m} onAdd={() => setAdding(m.id)} />
                <VerifyLine m={m} onVerify={() => verify(m.id)} />
                <RowDetails m={m} />
              </div>
              <div className="row-side">
                <label className="share-switch" title={shareHint(m)}>
                  <span className="small muted">Share</span>
                  <Toggle
                    label={`Share ${m.name}`}
                    on={on || publishing === m.id}
                    busy={BUSY.has(m.shareState)}
                    disabled={!!m.notShareable || BUSY.has(m.shareState) || removing === m.id}
                    onChange={(v) => void toggle(m, v)}
                  />
                </label>
                <button
                  type="button"
                  className={`row-delete${removing === m.id ? " busy" : ""}`}
                  data-action="delete-model"
                  aria-label={`Delete ${m.name}`}
                  disabled={removing !== null || BUSY.has(m.shareState)}
                  title={ON_SERVER ? "Delete: stop sharing it and delete its files from this server. You are asked first." : "Delete: stop sharing it and move its files to the Trash. You are asked first."}
                  onClick={() => void remove(m)}
                >
                  <Icon name="trash" />
                </button>
              </div>
              {publishing === m.id && <PublishPanel model={m} wallet={wallet} onCancel={() => setPublishing(null)} onPublish={(lic) => void toggle(m, true, lic)} />}
              {m.shareState === "needs-gas" && wallet && <FundPanel wallet={wallet} onRetry={() => void toggle(m, true, chosenLicence[m.id])} />}
              {adding === m.id && m.addSource && (
                <AddSourcePanel
                  model={m}
                  wallet={wallet}
                  onCancel={() => setAdding(null)}
                  onConfirm={() => {
                    setAdding(null);
                    setError(null);
                    api()
                      .addSource(m.id)
                      .then(setModels, (e) => setError(errorText(e)));
                  }}
                />
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * How big the library is and how much room is left, disk by disk. A disk holds more than models,
 * so the bar has three parts: models, everything else, free.
 */
function LibraryStorage({ models }: { models: LocalModel[] | null }) {
  const [storage, setStorage] = useState<StorageView | null>(null);
  // Read again whenever the list of models changes (a download, a delete).
  const key = models ? models.map((m) => `${m.id}:${m.size}`).join("|") : null;
  useEffect(() => {
    if (key === null) return;
    let alive = true;
    void api()
      .storage()
      .then((s) => alive && setStorage(s), () => {});
    return () => {
      alive = false;
    };
  }, [key]);
  if (!storage || storage.disks.length === 0) return null;
  const several = storage.disks.length > 1;
  return (
    <div className="storage" data-storage={storage.libraryBytes}>
      {storage.disks.map((d, i) => {
        const pct = (n: number) => `${d.total > 0 ? Math.max(n > 0 ? 0.6 : 0, (n / d.total) * 100) : 0}%`;
        const where = d.volume ? (ON_WINDOWS ? `drive ${d.volume}` : d.volume) : `${thisDevice}'s disk`;
        return (
          <div key={d.path} className="storage-disk" data-disk={d.volume ?? d.path}>
            <div className="storage-line">
              <strong>
                {i === 0 || !several ? "Your library" : "Models"}: {formatBytes(several ? d.models : storage.libraryBytes)}
              </strong>
              <span className="muted">
                {formatBytes(d.free)} free of {formatBytes(d.total)} on {where}
              </span>
            </div>
            <div
              className="storage-bar"
              role="img"
              aria-label={`${where}: ${formatBytes(d.models)} of models, ${formatBytes(d.other)} of other things, ${formatBytes(d.free)} free, of ${formatBytes(d.total)}`}
            >
              <span className="storage-models" style={{ width: pct(d.models) }} />
              <span className="storage-other" style={{ width: pct(d.other) }} />
            </div>
            <div className="storage-legend small muted">
              <span>
                <i className="storage-key storage-models" /> Models
              </span>
              <span>
                <i className="storage-key storage-other" /> Everything else {formatBytes(d.other)}
              </span>
              <span>
                <i className="storage-key storage-free" /> Free
              </span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** A published model nobody can verify yet, whose files match a known release: offer to name it. */
function AddSourceLine({ m, onAdd }: { m: LocalModel; onAdd: () => void }) {
  if (m.sourceState === "publishing") return <div className="row-sub small busy-text">{m.sourceMessage ?? "Publishing its source…"}</div>;
  if (m.sourceState === "done") return <div className="row-sub small ok">{m.sourceMessage}</div>;
  if (!m.addSource && m.sourceState !== "error") return null;
  return (
    <div className="row-sub small" data-add-source>
      {m.sourceState === "error" && <span className="err">{m.sourceMessage} </span>}
      {m.addSource && (
        <>
          <span className="muted">In the Catalog but unverified, though its files match {m.addSource.label}. </span>
          <button type="button" className="link small" data-action="add-source" onClick={onAdd}>
            Add its source
          </button>
        </>
      )}
    </div>
  );
}

function AddSourcePanel({ model, wallet, onCancel, onConfirm }: { model: LocalModel; wallet: WalletInfo | null; onCancel: () => void; onConfirm: () => void }) {
  const [balance, setBalance] = useState<BalanceInfo | null>(null);
  useEffect(() => {
    void api().balance().then(setBalance, () => {});
  }, []);
  const broke = balance !== null && !balance.error && !balance.enoughForPublish && !balance.sponsored;
  return (
    <div className="panel" data-panel="add-source">
      <h4>Add its source</h4>
      <p>
        Its listing doesn't say where the files come from, so other people see it as unverified. {ThisDevice} checked that every file is exactly{" "}
        {model.addSource?.label}.
      </p>
      <p>
        Adding the source publishes one more signed listing for the same files, naming that source, so everyone can check them against it. One small
        transaction on Base from this app's wallet (well under one US cent). Public and permanent.
      </p>
      {balance?.error && <Notice tone="warn">{balance.error}</Notice>}
      {broke && wallet && <FundPanel wallet={wallet} inline />}
      <div className="actions">
        <button type="button" className="btn btn-ghost" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="btn btn-primary" data-action="confirm-add-source" disabled={broke} onClick={onConfirm}>
          Publish the source
        </button>
      </div>
    </div>
  );
}

/** What "Verify" found: these exact files at a named source, in the catalog, or nowhere. The longer notes are in the row's details. */
function VerifyLine({ m, onVerify }: { m: LocalModel; onVerify: () => void }) {
  if (m.verifying) return <div className="row-sub small busy-text" data-verifying>{m.verifying}</div>;
  const v: VerifyView | null = m.verify ?? null;
  if (!v)
    return (
      <button type="button" className="link small" data-action="verify" onClick={onVerify}>
        Verify what it is
      </button>
    );
  const good = v.result === "source" || v.result === "trusted";
  return (
    <div className="row-sub small verify" data-verify={v.result}>
      <div className="with-logo">
        {v.result === "source" && <SourceLogo where={v.headline} />}
        <span className={good ? "ok" : v.result === "listed" ? "muted" : "warn"} title={v.result === "source" ? MATCH_NOTE : undefined}>
          {v.headline}
        </span>
        {v.standing ? (
          <StandingBadge standing={v.standing} />
        ) : v.officialOrg ? (
          <span className="badge badge-official" title={OFFICIAL_ORG_NOTE}>
            Official org
          </span>
        ) : (
          v.result === "source" && (
            <span className="badge badge-unofficial" data-badge="unofficial" title={UNOFFICIAL_ORG_NOTE}>
              Unofficial
            </span>
          )
        )}
        <button type="button" className="link small" data-action="verify" onClick={onVerify}>
          Verify again
        </button>
      </div>
      {v.realName && (
        <div className="warn" data-real-name>
          The name here is different: this exact file is published as {v.realName}.
        </div>
      )}
      {(v.warnings ?? []).map((w, i) => (
        <div key={i} className="warn" data-verify-warning>
          {w}
        </div>
      ))}
      {!good && v.details[0] && <div className="muted">{v.details[0]}</div>}
    </div>
  );
}

/** What switching the toggle on does for this model, in one sentence. */
function shareHint(m: LocalModel): string {
  if (m.notShareable) return `Can't be shared: ${m.notShareable}`;
  if (m.inCatalog) return "Shares your copy with other people. These files are already in the Catalog, so nothing is published and there is no fee.";
  return "Shares this model with other people. It isn't in the Catalog yet, so the first time it also publishes its listing on Base: one small fee, and it asks before sending.";
}

/** Folded away by default: the fingerprints, the publish transaction and the notes of the last Verify. */
function RowDetails({ m }: { m: LocalModel }) {
  const v = m.verify ?? null;
  const good = v?.result === "source" || v?.result === "trusted";
  // A result that isn't a match shows its first note in the row; the rest are here.
  const notes = v ? (good ? v.details : v.details.slice(1)) : [];
  const prints = m.fingerprints ?? null;
  if (!m.filesId && !prints && !m.proof && !notes.length && !v?.listedAs.length) return null;
  return (
    <details className="row-details small" data-row-details>
      <summary>{m.proof ? "Fingerprint and on-chain proof" : notes.length ? "Fingerprint and details" : "Fingerprint"}</summary>
      <div className="row-details-body">
        {prints?.files.map((f) => (
          <div key={f.sha256} data-fingerprint={f.sha256}>
            <HashChip label={`SHA-256${prints.files.length > 1 ? ` · ${f.name}` : ""}`} value={f.sha256} title="The fingerprint of the file's contents. It is what a source such as Hugging Face shows for the same file." />
          </div>
        ))}
        {prints && prints.more > 0 && <div className="muted">and {prints.more} more {prints.more === 1 ? "file" : "files"}</div>}
        {m.filesId && (
          <div data-files-id={m.filesId}>
            <HashChip label="Files ID" value={m.filesId} title="One fingerprint for the whole set of files: the model's identity in the Catalog." />
          </div>
        )}
        <ChainLine m={m} />
        {v && v.listedAs.length > 0 && <div className="muted">In the Catalog as {v.listedAs.join(", ")}.</div>}
        {notes.map((d, i) => (
          <div key={i} className="muted">
            {d}
          </div>
        ))}
      </div>
    </details>
  );
}

function sourceLabel(source: ModelSource): string {
  if (source === "huggingface") return "From Hugging Face";
  if (source === "folder") return "Model file";
  return "Ollama";
}

/** A transaction just sent from here, until the indexer lists it. */
function SentLine({ m }: { m: LocalModel }) {
  if (!m.sentTx) return null;
  return (
    <div className="row-sub small" data-sent-tx={m.sentTx.txHash}>
      <span className="ok">
        {m.sentTx.kind === "source" ? "Source published" : "Published"} <OnChain />.
      </span>
      <TxLink tx={m.sentTx} />
      <span className="muted"> Listed in a few minutes, once the chain has finalised it.</span>
    </div>
  );
}

/** The transaction that proves it was published from here, as listed by the indexer. */
function ChainLine({ m }: { m: LocalModel }) {
  if (!m.proof) return null;
  return (
    <div className="muted" data-proof={m.proof.txHash}>
      You published it <OnChain />{exactTime(m.proof.blockTime) ? ` · ${exactTime(m.proof.blockTime)}` : ""}
      <TxLink tx={m.proof} />
    </div>
  );
}

function StatusLine({ m, onRetry }: { m: LocalModel; onRetry: () => void }) {
  if (m.notShareable) return <span className="muted">Can't be shared: {m.notShareable}</span>;
  switch (m.shareState) {
    case "off":
      if (m.inCatalog) return <span className="muted">Not shared. Already in the Catalog, so sharing it is free.</span>;
      return <span className="muted">{m.filesId ? "Not shared, and not in the Catalog yet. Sharing it publishes its listing first." : "Not shared. Switching it on checks the files first."}</span>;
    case "paused":
      return <span className="muted">Paused. It starts again when you resume sharing.</span>;
    case "sharing":
      return (
        <span className="ok">
          <span className="dot dot-ok" /> Sharing
          {m.shareUncounted && (
            <span className="warn" data-share-uncounted title="Indexers can only confirm an address with the built-in engine.">
              {" · "}not counted as a seeder in the catalog (Transmission)
            </span>
          )}
          {/* Published from here a moment ago: shared already, listed once the chain has finalised it. */}
          {m.shareMessage && (
            <span className="busy-text" data-share-waiting>
              {" · "}
              {m.shareMessage}
            </span>
          )}
        </span>
      );
    case "error":
      if (!m.shareRetrying) return <span className="err">{m.shareMessage ?? "Something went wrong."}</span>;
      return (
        <span className="err" data-share-retrying>
          Not sharing yet. {m.shareMessage ?? "Something went wrong."}{" "}
          <span className="muted">Catalog tries again by itself every few minutes.</span>{" "}
          <button type="button" className="link" data-action="retry-share" onClick={onRetry}>
            Try now
          </button>
        </span>
      );
    case "needs-gas":
      return <span className="warn">{m.shareMessage}</span>;
    default:
      return <span className="busy-text">{m.shareMessage ?? "Working…"}</span>;
  }
}

/**
 * The licence for a first publish. It is the publisher's own statement, signed and permanent, so
 * nothing is pre-selected except what the model's own source states (its model card, or a
 * well-known licence text inside an Ollama model), labelled as such. Otherwise the person has to choose.
 */
export function LicencePicker({ modelId, value, onChange, compact }: { modelId: string; value: string; onChange: (license: string) => void; compact?: boolean }) {
  const [source, setSource] = useState<SourceLicenseView | null>(null);
  const [other, setOther] = useState(false);
  useEffect(() => {
    let alive = true;
    api()
      .sourceLicense(modelId)
      .then(
        (r) => {
          if (!alive) return;
          setSource(r);
          if (r.license) onChange(r.license);
        },
        () => alive && setSource({ license: null, from: null }),
      );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelId]);
  const options = [...new Set([...(source?.license ? [source.license] : []), ...LICENSES])];
  const fromSource = !!source?.license && value === source.license;
  return (
    <label className={compact ? "field field-compact" : "field"} data-licence-picker>
      <span>Licence</span>
      {other ? (
        <input type="text" value={value} maxLength={64} placeholder="e.g. cc-by-nc-4.0" aria-label="Licence" onChange={(e) => onChange(e.target.value)} />
      ) : (
        <select
          value={options.includes(value) ? value : ""}
          aria-label="Licence"
          onChange={(e) => {
            if (e.target.value === "__other") {
              setOther(true);
              onChange("");
            } else onChange(e.target.value);
          }}
        >
          <option value="" disabled>
            {source === null ? "Looking at the source…" : "Choose the licence…"}
          </option>
          {options.map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
          <option value="__other">Another licence…</option>
        </select>
      )}
      <small data-licence-origin>
        {fromSource ? (
          <span className="with-logo">
            <SourceLogo where={source!.from} />
            <span>Read from {source!.from}. Change it if that is wrong.</span>
          </span>
        ) : source === null ? (
          ""
        ) : source.license ? (
          `The source (${source.from}) says ${source.license}.`
        ) : (
          "No source this app can read states the licence, so choose it yourself."
        )}
      </small>
      <small data-licence-statement>{LICENSE_STATEMENT_NOTE}</small>
    </label>
  );
}

function PublishPanel({ model, wallet, onCancel, onPublish }: { model: LocalModel; wallet: WalletInfo | null; onCancel: () => void; onPublish: (license: string) => void }) {
  const [license, setLicense] = useState("");
  const [balance, setBalance] = useState<BalanceInfo | null>(null);
  useEffect(() => {
    void api().balance().then(setBalance, () => {});
  }, []);
  const broke = balance !== null && !balance.error && !balance.enoughForPublish && !balance.sponsored;
  return (
    <div className="panel" data-panel="publish">
      <h4>Add {model.name} to the Catalog</h4>
      <p>
        {model.filesId ? "Nobody has listed these exact files yet." : "If nobody has listed these exact files yet,"} Sharing first publishes a signed list
        of the files on Base, so downloaders can check every byte. One small transaction from your wallet (well under one US cent). Public and
        permanent.
        {model.officialSource
          ? ` It names ${model.officialSource} as the source, so everyone can check the files against it.`
          : model.upstream
            ? ` If the files match ${model.upstream} exactly, that source is named too.`
            : ""}
      </p>
      <LicencePicker modelId={model.id} value={license} onChange={setLicense} />
      {balance?.error && <Notice tone="warn">{balance.error}</Notice>}
      {broke && wallet && <FundPanel wallet={wallet} inline />}
      <div className="actions">
        <button type="button" className="btn btn-ghost" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="btn btn-primary" data-action="publish" disabled={broke || !license.trim()} title={license.trim() ? undefined : "Choose the licence first"} onClick={() => onPublish(license.trim())}>
          Publish and share
        </button>
      </div>
    </div>
  );
}

function FundPanel({ wallet, inline, onRetry }: { wallet: WalletInfo; inline?: boolean; onRetry?: () => void }) {
  return (
    <div className={inline ? "fund fund-inline" : "panel fund"} data-panel="fund">
      <h4>Your wallet needs a little ETH on Base</h4>
      <p>
        Publishing a new model costs a network fee of well under one US cent at current fees, paid in ETH on the Base network. Send a small amount (0.0005 ETH is
        plenty for many publishes) to your wallet address below.
      </p>
      <div className="address">
        <code>{wallet.address}</code>
        <CopyButton text={wallet.address} label="Copy address" />
      </div>
      {onRetry && (
        <div className="actions">
          <button type="button" className="btn btn-primary" onClick={onRetry}>
            I've added ETH — try again
          </button>
        </div>
      )}
    </div>
  );
}
