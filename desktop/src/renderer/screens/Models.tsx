import { useEffect, useState } from "react";
import { LICENSE_STATEMENT_NOTE, OFFICIAL_ORG_NOTE, type BalanceInfo, type LocalModel, type ModelSource, type OllamaStatus, type SourceLicenseView, type VerifyView, type WalletInfo } from "../../shared/api.js";
import { api, CopyButton, Empty, errorText, formatBytes, Notice, ON_SERVER, Toggle } from "../ui.js";
import { ReachPanel, useReach } from "../reach.js";
import { exactTime, OnChain, TxLink } from "./catalogParts.js";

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

export function ModelsScreen({ wallet, ollama, onOpenActivity }: { wallet: WalletInfo | null; ollama: OllamaStatus | null; onOpenActivity: () => void }) {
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
            Models on this Mac: in your Halo Catalog folder, in the folders you add in Settings (LM Studio, the Hugging Face cache, any folder)
            {ollama?.modelsDirExists ? ` and in Ollama (${ollama.modelsDir.replace(/^\/Users\/[^/]+/, "~")})` : ""}. Switch one on to share it with other people.
            Files are shared where they are; nothing is copied. {ON_SERVER ? "Sharing keeps running on the server when you close this page." : "Sharing keeps running from the menu bar when you close this window."}
          </p>
          <p className="sub">
            Got a model from somewhere you can't vouch for? Verify reads its files and looks for those exact files in the Halo Catalog and at Hugging Face,
            ModelScope and the Ollama library. It goes by the contents, never the name.
          </p>
        </div>
        {!!models?.length && (
          <button type="button" className="btn btn-ghost" data-action="verify-all" disabled={models.every((m) => m.verifying)} onClick={() => verify(null)}>
            {models.some((m) => m.verifying) ? "Verifying…" : "Verify all my models"}
          </button>
        )}
      </header>
      {error && <Notice tone="error">{error}</Notice>}
      <ReachPanel reach={reach} compact onOpenActivity={onOpenActivity} />
      {models === null && !error && <div className="loading">Reading your models…</div>}
      {models?.length === 0 && (
        <Empty title="No models yet">
          Get one from Hugging Face, the Ollama library or ModelScope in Get a model, download one from the Halo Catalog, or add a
          folder with model files (such as LM Studio's or your Hugging Face cache) in Settings, and it will show up here.
        </Empty>
      )}
      <ul className="list" data-testid="model-list">
        {models?.map((m) => {
          // A share that failed but is tried again by itself is still switched on.
          const on = m.shareState !== "off" && (m.shareState !== "error" || m.shareRetrying === true);
          return (
            <li key={m.id} className="row model-row" data-model={m.id}>
              <div className="row-main">
                <div className="row-title">
                  <span className="model-name">{m.name}</span>
                  <span className="pill">{formatBytes(m.size)}</span>
                  {m.inCatalog && <span className="pill pill-teal">On the network</span>}
                </div>
                <div className="row-sub small muted" data-location>
                  {sourceLabel(m.source)}
                  {m.format === "safetensors" ? " · full model (safetensors)" : m.format === "gguf" && m.source === "ollama" ? " · GGUF" : ""}
                  {m.source !== "ollama" || m.upstream ? ` · ${m.upstream ?? m.location}` : ""}
                  {m.fileCount > 1 ? ` · ${m.fileCount} files` : ""}
                </div>
                <div className="row-sub">
                  <StatusLine m={m} onRetry={() => void retryShare(m)} />
                </div>
                {m.officialSource && m.verify?.result !== "source" && (
                  <div className="row-sub small" data-official-source>
                    <span className="ok">
                      <span className="dot dot-ok" /> Identical to {m.officialSource}
                    </span>
                  </div>
                )}
                <ChainLine m={m} />
                <AddSourceLine m={m} onAdd={() => setAdding(m.id)} />
                <VerifyLine m={m} onVerify={() => verify(m.id)} />
              </div>
              <Toggle
                label={`Share ${m.name}`}
                on={on || publishing === m.id}
                busy={BUSY.has(m.shareState)}
                disabled={!!m.notShareable || BUSY.has(m.shareState)}
                onChange={(v) => void toggle(m, v)}
              />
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
          <span className="muted">On the network but unverified, though its files match {m.addSource.label}. </span>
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
  const broke = balance !== null && !balance.error && !balance.enoughForPublish;
  return (
    <div className="panel" data-panel="add-source">
      <h4>Add its source</h4>
      <p>
        This model is on the network, but its listing doesn't say where it comes from, so other people see it as unverified. This Mac checked that
        every file is exactly {model.addSource?.label}.
      </p>
      <p>
        Adding the source publishes one more signed listing for these same files, with the same name and licence, now naming that source. Every
        app and indexer can then check the files against it, and the model shows as matching it. It's one small transaction on Base, paid from this
        app's wallet (well under one US cent at current fees), and it is public and permanent.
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

/** What "Verify" found: these exact files at a named source, in the catalog, or nowhere. */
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
      <div>
        <span className={good ? "ok" : v.result === "listed" ? "muted" : "warn"}>
          {good && <span className="dot dot-ok" />} {v.headline}
        </span>
        {v.officialOrg && (
          <>
            {" "}
            <span className="badge badge-official" title={OFFICIAL_ORG_NOTE}>
              Official org
            </span>
          </>
        )}{" "}
        <button type="button" className="link small" data-action="verify" onClick={onVerify}>
          Verify again
        </button>
      </div>
      {v.realName && (
        <div className="warn" data-real-name>
          The name here is different: this exact file is published as {v.realName}.
        </div>
      )}
      {v.listedAs.length > 0 && <div className="muted">In the Halo Catalog as {v.listedAs.join(", ")}.</div>}
      {v.details.map((d, i) => (
        <div key={i} className="muted">
          {d}
        </div>
      ))}
    </div>
  );
}

function sourceLabel(source: ModelSource): string {
  if (source === "huggingface") return "From Hugging Face";
  if (source === "folder") return "Model file";
  return "Ollama";
}

/** The transaction that proves it was published from here: just sent, or listed by the indexer. */
function ChainLine({ m }: { m: LocalModel }) {
  if (m.sentTx) {
    return (
      <div className="row-sub small" data-sent-tx={m.sentTx.txHash}>
        <span className="ok">
          {m.sentTx.kind === "source" ? "Source published" : "Published"} <OnChain />.
        </span>
        <TxLink tx={m.sentTx} />
        <span className="muted"> The indexer lists it once the chain has finalised it (a few minutes).</span>
      </div>
    );
  }
  if (!m.proof) return null;
  return (
    <div className="row-sub small muted" data-proof={m.proof.txHash}>
      You published it <OnChain />{exactTime(m.proof.blockTime) ? ` · ${exactTime(m.proof.blockTime)}` : ""}
      <TxLink tx={m.proof} />
    </div>
  );
}

function StatusLine({ m, onRetry }: { m: LocalModel; onRetry: () => void }) {
  if (m.notShareable) return <span className="muted">Can't be shared: {m.notShareable}</span>;
  switch (m.shareState) {
    case "off":
      if (m.inCatalog) return <span className="muted">Others already share this model. Switch on to help — no fee needed.</span>;
      return <span className="muted">{m.filesId ? "New to the network." : "Not checked yet. Switching it on checks the files first."}</span>;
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
          <span className="muted">Halo Catalog tries again by itself every few minutes.</span>{" "}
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
        {fromSource ? `From the source's model card (${source!.from}). Change it if that is wrong.` : source === null ? "" : "The source doesn't state a licence this app can read, so you need to choose it."}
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
  const broke = balance !== null && !balance.error && !balance.enoughForPublish;
  return (
    <div className="panel" data-panel="publish">
      <h4>Put {model.name} on the network</h4>
      <p>
        {model.filesId ? "Nobody has shared this exact model yet. Sharing it" : "If nobody has shared these exact files yet, sharing them"} first publishes
        a signed list of its files, so downloaders can check every byte. That's one small transaction on Base, paid from your wallet (well under one
        US cent at current fees). The listing is public and permanent.
        {model.officialSource
          ? ` It records that the files are ${model.officialSource}, so everyone can check they are identical to that source.`
          : model.upstream
            ? ` If the files match ${model.upstream} exactly, that source is recorded too, so everyone can check them against it.`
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
