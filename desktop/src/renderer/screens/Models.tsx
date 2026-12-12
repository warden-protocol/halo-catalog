import { useEffect, useState } from "react";
import type { BalanceInfo, LocalModel, ModelSource, OllamaStatus, SourceView, WalletInfo } from "../../shared/api.js";
import { api, CopyButton, Empty, errorText, formatBytes, Notice, Toggle } from "../ui.js";
import { ReachPanel, useReach } from "../reach.js";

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

  const toggle = async (m: LocalModel, on: boolean, license?: string) => {
    setError(null);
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

  return (
    <section className="screen" id="models">
      <header className="screen-head">
        <div>
          <h2>My models</h2>
          <p className="sub">
            Models on this Mac: in your Halo Catalog folder, in the folders you add in Settings (LM Studio, the Hugging Face cache, any folder)
            {ollama?.modelsDirExists ? ` and in Ollama (${ollama.modelsDir.replace(/^\/Users\/[^/]+/, "~")})` : ""}. Switch one on to share it with other testers.
            Files are shared where they are; nothing is copied. Sharing keeps running from the menu bar when you close this window.
          </p>
        </div>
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
          const on = m.shareState !== "off" && m.shareState !== "error";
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
                  <StatusLine m={m} />
                </div>
                <SourceCheck id={m.id} />
              </div>
              <Toggle
                label={`Share ${m.name}`}
                on={on || publishing === m.id}
                busy={BUSY.has(m.shareState)}
                disabled={!!m.notShareable || BUSY.has(m.shareState)}
                onChange={(v) => void toggle(m, v)}
              />
              {publishing === m.id && <PublishPanel model={m} wallet={wallet} onCancel={() => setPublishing(null)} onPublish={(lic) => void toggle(m, true, lic)} />}
              {m.shareState === "needs-gas" && wallet && <FundPanel wallet={wallet} onRetry={() => void toggle(m, true, m.suggestedLicense)} />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/** "Matches official release …" / "No known source", on demand (it may hash files and ask the upstream). */
function SourceCheck({ id }: { id: string }) {
  const [state, setState] = useState<"idle" | "busy" | SourceView>("idle");
  const [error, setError] = useState<string | null>(null);
  if (state === "idle")
    return (
      <button
        type="button"
        className="link small"
        data-action="check-source"
        onClick={() => {
          setState("busy");
          setError(null);
          api()
            .findSource(id)
            .then(setState, (e) => {
              setError(errorText(e));
              setState("idle");
            });
        }}
      >
        {error ? `Couldn't check (${error}). Try again` : "Check where it comes from"}
      </button>
    );
  if (state === "busy") return <div className="small busy-text">Comparing its fingerprints with official releases…</div>;
  return (
    <div className="small" data-source-verdict>
      <span className={state.official ? "ok" : "muted"}>
        {state.official && <span className="dot dot-ok" />} {state.verdict}
      </span>
      {state.details.map((d, i) => (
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

function StatusLine({ m }: { m: LocalModel }) {
  if (m.notShareable) return <span className="muted">Can't be shared: {m.notShareable}</span>;
  switch (m.shareState) {
    case "off":
      if (m.inCatalog) return <span className="muted">Others already share this model. Switch on to help — no fee needed.</span>;
      return <span className="muted">{m.filesId ? "New to the network." : "Not checked yet. Switching it on checks the files first."}</span>;
    case "sharing":
      return (
        <span className="ok">
          <span className="dot dot-ok" /> Sharing
        </span>
      );
    case "error":
      return <span className="err">{m.shareMessage ?? "Something went wrong."}</span>;
    case "needs-gas":
      return <span className="warn">{m.shareMessage}</span>;
    default:
      return <span className="busy-text">{m.shareMessage ?? "Working…"}</span>;
  }
}

function PublishPanel({ model, wallet, onCancel, onPublish }: { model: LocalModel; wallet: WalletInfo | null; onCancel: () => void; onPublish: (license: string) => void }) {
  const [license, setLicense] = useState(model.suggestedLicense);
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
        a signed list of its files, so downloaders can check every byte. That's one small transaction on Base, paid from your wallet.
        {model.upstream ? ` It records that the files come from ${model.upstream} on Hugging Face, so others can see they match the original.` : ""}
      </p>
      <label className="field">
        <span>Licence</span>
        <select value={license} onChange={(e) => setLicense(e.target.value)}>
          {[...new Set([model.suggestedLicense, ...LICENSES])].map((l) => (
            <option key={l} value={l}>
              {l}
            </option>
          ))}
        </select>
        <small>Pick the licence the model was released under. Only share models whose licence allows it.</small>
      </label>
      {balance?.error && <Notice tone="warn">{balance.error}</Notice>}
      {broke && wallet && <FundPanel wallet={wallet} inline />}
      <div className="actions">
        <button type="button" className="btn btn-ghost" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="btn btn-primary" disabled={broke} onClick={() => onPublish(license)}>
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
        Publishing a new model costs a network fee of well under one US cent, paid in ETH on the Base network. Send a small amount (0.0005 ETH is
        plenty for many publishes) to your wallet address below — ask the test organiser if you don't have any.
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
