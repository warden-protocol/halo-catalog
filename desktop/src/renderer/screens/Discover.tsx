import { useEffect, useState } from "react";
import type { CatalogItem, CatalogResult, DownloadStatus, HfListingView, HfModelView, TrustLevel } from "../../shared/api.js";
import { api, CopyButton, Empty, errorText, formatBytes, Notice, Progress } from "../ui.js";
import { LICENSES } from "./Models.js";

export function DiscoverScreen({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<CatalogResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noIndexers, setNoIndexers] = useState(false);
  const [downloads, setDownloads] = useState<Record<string, DownloadStatus>>({});

  useEffect(() => {
    void api()
      .getSettings()
      .then((s) => setNoIndexers(s.indexers.length === 0));
    void api()
      .downloads()
      .then((list) => setDownloads(Object.fromEntries(list.map((d) => [d.filesId, d]))));
    return api().onDownload((d) => setDownloads((prev) => ({ ...prev, [d.filesId]: d })));
  }, []);

  useEffect(() => {
    let alive = true;
    const t = window.setTimeout(() => {
      api()
        .catalog(query)
        .then(
          (r) => {
            if (!alive) return;
            setResult(r);
            setError(null);
          },
          (e) => alive && setError(errorText(e)),
        );
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [query]);

  return (
    <section className="screen" id="discover">
      <header className="screen-head">
        <div>
          <h2>Discover</h2>
          <p className="sub">Models other testers share. Downloads come straight from them and are checked file by file before installing.</p>
        </div>
      </header>
      <HfPanel downloads={downloads} />
      <h3 className="section-title">Shared by testers</h3>
      <input className="search" type="search" placeholder="Search models — try “llama” or “qwen”" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search models" />
      {noIndexers && (
        <Notice tone="warn">
          No catalog is set up yet. Add an indexer address in{" "}
          <button type="button" className="link" onClick={onOpenSettings}>
            Settings
          </button>{" "}
          (your test organiser will give you one).
        </Notice>
      )}
      {result && result.unreachable.length > 0 && <Notice tone="warn">Couldn't reach {result.unreachable.join(", ")}. Showing what the others returned.</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      {result && result.items.length === 0 && !noIndexers && <Empty title={query ? "Nothing matches" : "The catalog is empty"}>{query ? "Try another name." : "Be the first: share a model from My models."}</Empty>}
      <ul className="cards">
        {result?.items.map((item) => (
          <CatalogCard key={item.filesId} item={item} download={downloads[item.filesId]} />
        ))}
      </ul>
    </section>
  );
}

function TrustBadge({ trust }: { trust: TrustLevel }) {
  if (trust.kind === "verified-upstream")
    return (
      <span className="badge badge-verified" title="The files match the original release on Hugging Face.">
        Verified upstream
      </span>
    );
  if (trust.kind === "vouched")
    return (
      <span className="badge badge-vouched" title="Independent operators confirmed on-chain that they hold identical files.">
        {trust.operators} operators vouch
      </span>
    );
  return (
    <span className="badge badge-unverified" title="Only the publisher vouches for these files so far.">
      Unverified
    </span>
  );
}

function CatalogCard({ item, download }: { item: CatalogItem; download?: DownloadStatus }) {
  const [error, setError] = useState<string | null>(null);
  const active = download && download.phase !== "done" && download.phase !== "error";
  const runCommand = download?.runCommand ?? `ollama run ${item.name}`;
  return (
    <li className="card" data-files-id={item.filesId}>
      <div className="card-head">
        <span className="model-name">{item.name}</span>
        <TrustBadge trust={item.trust} />
      </div>
      {item.format === "gguf" && <div className="small muted">Model file (GGUF) · installs into Ollama, or save it to a folder</div>}
      <dl className="facts">
        <div>
          <dt>Size</dt>
          <dd>{formatBytes(item.size)}</dd>
        </div>
        <div>
          <dt>Licence</dt>
          <dd className={item.licenseRedistributable ? "" : "warn"}>{item.license}</dd>
        </div>
        <div>
          <dt>Sharing now</dt>
          <dd>{item.seeders === 0 ? "nobody" : `${item.seeders} ${item.seeders === 1 ? "person" : "people"}`}</dd>
        </div>
      </dl>
      {!item.licenseRedistributable && <p className="small warn">This licence may not allow resharing. Check it before you use the model.</p>}
      {error && <Notice tone="error">{error}</Notice>}
      {download?.phase === "error" && <Notice tone="error">Download failed: {download.message}</Notice>}
      {active && (
        <div className="dl">
          <Progress value={download.downloaded} total={download.total} />
          <div className="small muted">
            {phaseLabel(download)} {download.total ? `${formatBytes(download.downloaded)} of ${formatBytes(download.total)}` : ""}
            {download.peers ? ` · ${download.peers} peer${download.peers === 1 ? "" : "s"}` : ""}
          </div>
        </div>
      )}
      {download?.phase === "done" && download.savedTo ? (
        <div className="installed">
          <span className="ok">
            <span className="dot dot-ok" /> Verified · Saved to {download.savedTo}
          </span>
        </div>
      ) : (
        (item.installed || download?.phase === "done") && (
          <div className="installed">
            <span className="ok">
              <span className="dot dot-ok" /> {download?.phase === "done" ? "Verified · Installed in Ollama" : "On this Mac"}
            </span>
            <div className="command">
              <code>{runCommand}</code>
              <CopyButton text={runCommand} />
            </div>
          </div>
        )
      )}
      {!item.installed && download?.phase !== "done" && !active && (
        <button
          type="button"
          className="btn btn-ghost"
          disabled={item.seeders === 0}
          title={item.seeders === 0 ? "Nobody is sharing this model right now." : undefined}
          onClick={() => {
            setError(null);
            api()
              .download(item.filesId)
              .catch((e) => setError(errorText(e)));
          }}
        >
          {download?.phase === "error" ? "Try again" : "Download"}
        </button>
      )}
      {item.format === "gguf" && !item.installed && download?.phase !== "done" && !active && item.seeders > 0 && (
        <button
          type="button"
          className="link small"
          onClick={() => {
            setError(null);
            api()
              .download(item.filesId, true)
              .catch((e) => setError(errorText(e)));
          }}
        >
          Save the files to a folder instead…
        </button>
      )}
    </li>
  );
}

function phaseLabel(d: DownloadStatus): string {
  switch (d.phase) {
    case "queued":
    case "finding":
      return "Finding people who share it…";
    case "downloading":
      return "Downloading";
    case "verifying":
      return "Checking fingerprints…";
    case "installing":
      return "Installing…";
    default:
      return "";
  }
}

// ── Hugging Face ────────────────────────────────────────────────────────────

function HfPanel({ downloads }: { downloads: Record<string, DownloadStatus> }) {
  const [input, setInput] = useState("");
  const [listing, setListing] = useState<HfListingView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const lookUp = async () => {
    if (!input.trim()) return;
    setBusy(true);
    setError(null);
    try {
      setListing(await api().hfList(input.trim()));
    } catch (e) {
      setListing(null);
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="panel" data-panel="hf">
      <h4>Get a model from Hugging Face</h4>
      <p>
        Paste a model name like <code>bartowski/Llama-3.2-3B-Instruct-GGUF</code> or its link. The download comes straight from Hugging Face to
        this Mac and is checked against Hugging Face's fingerprint before it's installed into Ollama.
      </p>
      <form
        className="field-row"
        onSubmit={(e) => {
          e.preventDefault();
          void lookUp();
        }}
      >
        <input className="search" value={input} placeholder="org/model-name" aria-label="Hugging Face model" onChange={(e) => setInput(e.target.value)} />
        <button type="submit" className="btn btn-primary" disabled={busy || !input.trim()} id="hf-lookup">
          {busy ? "Looking…" : "Look up"}
        </button>
      </form>
      {error && <Notice tone="error">{error}</Notice>}
      {listing && listing.models.length === 0 && <Notice tone="warn">This model has no GGUF files that can be checked, so there's nothing to download here.</Notice>}
      {listing && listing.models.length > 0 && (
        <>
          <p className="small muted">
            {listing.repo} · version {listing.commit.slice(0, 12)} · pick one (smaller files run faster; Q4_K_M is a good start)
          </p>
          <ul className="list compact" data-testid="hf-models">
            {listing.models.map((m) => (
              <HfRow key={m.id} listing={listing} model={m} download={downloads[`hf:${listing.repo}@${listing.commit}:${m.id}`]} />
            ))}
          </ul>
          {listing.incomplete.length > 0 && <p className="small muted">Skipped {listing.incomplete.length} model(s) with missing parts.</p>}
        </>
      )}
    </div>
  );
}

function HfRow({ listing, model, download }: { listing: HfListingView; model: HfModelView; download?: DownloadStatus }) {
  const [error, setError] = useState<string | null>(null);
  const active = download && download.phase !== "done" && download.phase !== "error";
  const start = (target: "ollama" | "folder") => {
    setError(null);
    api()
      .hfDownload({ repo: listing.repo, commit: listing.commit, modelId: model.id, target })
      .catch((e) => setError(errorText(e)));
  };
  return (
    <li className="row" data-hf-model={model.id}>
      <div className="row-main">
        <div className="row-title">
          <span className="model-name">{model.label}</span>
          <span className="pill">{formatBytes(model.size)}</span>
          {model.quant && <span className="pill">{model.quant}</span>}
        </div>
        <div className="row-sub small muted">
          {model.split ? `${model.fileCount} parts · ` : model.fileCount > 1 ? `${model.fileCount} files · ` : ""}installs as {model.installName}
        </div>
        {error && <Notice tone="error">{error}</Notice>}
        {download?.phase === "error" && <Notice tone="error">Download failed: {download.message}</Notice>}
        {active && (
          <div className="dl">
            <Progress value={download.downloaded} total={download.total} />
            <div className="small muted">
              {download.phase === "installing" ? "Checking and installing…" : `Downloading ${formatBytes(download.downloaded)} of ${formatBytes(download.total)}`}
            </div>
          </div>
        )}
        {download?.phase === "done" && <HfDone download={download} />}
        {!download && model.installed && <div className="small ok">Already in Ollama</div>}
      </div>
      {!active && download?.phase !== "done" && (
        <div className="row-actions">
          <button type="button" className="btn btn-ghost btn-small" onClick={() => start("ollama")}>
            {download?.phase === "error" ? "Try again" : "Download"}
          </button>
          <button type="button" className="link small" onClick={() => start("folder")}>
            To a folder…
          </button>
        </div>
      )}
    </li>
  );
}

function HfDone({ download }: { download: DownloadStatus }) {
  const [license, setLicense] = useState(download.suggestedLicense ?? "Apache-2.0");
  const [shared, setShared] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (download.savedTo) {
    return (
      <div className="installed">
        <span className="ok">
          <span className="dot dot-ok" /> Verified · Saved to {download.savedTo}
        </span>
      </div>
    );
  }
  return (
    <div className="installed">
      <span className="ok">
        <span className="dot dot-ok" /> Verified against Hugging Face · Installed in Ollama
      </span>
      {download.runCommand && (
        <div className="command">
          <code>{download.runCommand}</code>
          <CopyButton text={download.runCommand} />
        </div>
      )}
      {download.shareId && !shared && (
        <div className="share-offer" data-panel="hf-share">
          <span className="small">Share it with other testers?</span>
          <select value={license} aria-label="Licence" onChange={(e) => setLicense(e.target.value)}>
            {[...new Set([license, ...LICENSES])].map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn btn-ghost btn-small"
            onClick={() => {
              setError(null);
              api()
                .setShare({ name: download.shareId!, on: true, license })
                .then(
                  () => setShared(true),
                  (e) => setError(errorText(e)),
                );
            }}
          >
            Share it
          </button>
        </div>
      )}
      {shared && <span className="small muted">Sharing started. Follow it in My models.</span>}
      {error && <Notice tone="error">{error}</Notice>}
    </div>
  );
}
