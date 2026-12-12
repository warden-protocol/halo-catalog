import { useEffect, useState } from "react";
import type { CatalogItem, CatalogResult, DownloadStatus, TrustLevel } from "../../shared/api.js";
import { api, CopyButton, Empty, errorText, formatBytes, Notice, Progress } from "../ui.js";

export function DiscoverScreen({ onOpenSettings, onOpenGet }: { onOpenSettings: () => void; onOpenGet: () => void }) {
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
          <p className="sub">
            Models other testers share. Downloads come straight from them and are checked file by file before installing. Looking for something
            new?{" "}
            <button type="button" className="link" onClick={onOpenGet}>
              Get a model
            </button>{" "}
            from Hugging Face, the Ollama library, ModelScope or a link.
          </p>
        </div>
      </header>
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
      {item.format === "safetensors" && <div className="small muted">Full model (safetensors) · saves to the Hugging Face cache, or a folder</div>}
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
          <dd>{item.seeders === 0 ? (item.upstream ? "nobody (falls back to the original)" : "nobody") : `${item.seeders} ${item.seeders === 1 ? "person" : "people"}`}</dd>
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
            <span className="dot dot-ok" /> Verified · {download.message ?? `Saved to ${download.savedTo}`}
          </span>
        </div>
      ) : (
        (item.installed || download?.phase === "done") && item.format !== "safetensors" && (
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
          disabled={item.seeders === 0 && !item.upstream}
          title={item.seeders === 0 ? (item.upstream ? "Nobody is sharing it right now, so it downloads from where it was published." : "Nobody is sharing this model right now.") : undefined}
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
      {item.format === "safetensors" && item.installed && download?.phase !== "done" && (
        <div className="installed">
          <span className="ok">
            <span className="dot dot-ok" /> On this Mac
          </span>
        </div>
      )}
      {item.format !== "ollama" && !item.installed && download?.phase !== "done" && !active && (item.seeders > 0 || !!item.upstream) && (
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
