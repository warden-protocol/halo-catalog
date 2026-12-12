import { useEffect, useState } from "react";
import type { CatalogItem, CatalogResult, DownloadStatus, ModelDetailView, TrustLevel } from "../../shared/api.js";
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

  const [tick, setTick] = useState(0);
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
  }, [query, tick]);

  // Upstream checks run in the background: look again while some are still going.
  const checking = result?.items.some((i) => i.upstreamCheck === "checking") ?? false;
  useEffect(() => {
    if (!checking) return;
    const t = window.setTimeout(() => setTick((n) => n + 1), 5000);
    return () => window.clearTimeout(t);
  }, [checking, result]);

  const verified = result?.items.filter((i) => i.verified) ?? [];
  const others = result?.items.filter((i) => !i.verified) ?? [];

  return (
    <section className="screen" id="discover">
      <header className="screen-head">
        <div>
          <h2>Halo Catalog</h2>
          <p className="sub">
            Models available on Halo, shared by people on the network. Verified ones come first. Downloads come peer to peer, straight from
            the people sharing them, and every file is checked before it's installed. Looking for something new?{" "}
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
      {result?.consistency && !result.consistency.agree && (
        <Notice tone="warn">
          Your indexers disagree about what was published (compared at block {result.consistency.block}). One of them may be behind, or leaving
          models out. Everything you download is still checked file by file.
        </Notice>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      {result && result.items.length === 0 && !noIndexers && <Empty title={query ? "Nothing matches" : "The catalog is empty"}>{query ? "Try another name." : "Be the first: share a model from My models."}</Empty>}
      {result && result.items.length > 0 && (
        <>
          <h3 className="section-title" data-section="verified">
            Verified <span className="muted small">· published by someone you trust, or matched to the official release on this Mac</span>
          </h3>
          {verified.length === 0 ? (
            <p className="small muted">
              Nothing verified{query ? " matches" : " yet"}. Add publishers you trust in{" "}
              <button type="button" className="link" onClick={onOpenSettings}>
                Settings
              </button>
              , or look through the unverified models below.
            </p>
          ) : (
            <ul className="cards" data-list="verified">
              {verified.map((item) => (
                <CatalogCard key={item.filesId} item={item} download={downloads[item.filesId]} />
              ))}
            </ul>
          )}
          {others.length > 0 && (
            <details className="unverified-section" data-section="unverified" open={verified.length === 0 && !!query}>
              <summary>
                Unverified ({others.length}) <span className="muted small">· nobody you trust vouches for these, and they couldn't be matched to an official release</span>
              </summary>
              <ul className="cards" data-list="unverified">
                {others.map((item) => (
                  <CatalogCard key={item.filesId} item={item} download={downloads[item.filesId]} />
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </section>
  );
}

function TrustBadge({ trust }: { trust: TrustLevel }) {
  if (trust.kind === "trusted")
    return (
      <span className="badge badge-verified" title={`Published or vouched for by ${trust.by.join(", ")}, whom you trust.`}>
        Verified · {trust.by[0]}
        {trust.by.length > 1 ? ` +${trust.by.length - 1}` : ""}
      </span>
    );
  if (trust.kind === "verified-upstream")
    return (
      <span className="badge badge-verified" title={`This Mac checked that every file matches ${trust.source}.`}>
        Verified · official release
      </span>
    );
  if (trust.kind === "revoked")
    return (
      <span className="badge badge-revoked" title="The publisher withdrew this model.">
        Revoked by publisher
      </span>
    );
  return (
    <span className="badge badge-unverified" title="Nobody you trust vouches for these files, and they couldn't be matched to an official release.">
      Unverified
    </span>
  );
}

function CatalogCard({ item, download }: { item: CatalogItem; download?: DownloadStatus }) {
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState<{ toFolder: boolean } | null>(null);
  const active = download && download.phase !== "done" && download.phase !== "error";
  const start = (toFolder: boolean, allow = false) => {
    setError(null);
    if (!item.verified && !allow) {
      setConfirm({ toFolder });
      return;
    }
    setConfirm(null);
    api()
      .download(item.filesId, toFolder, allow)
      .catch((e) => setError(errorText(e)));
  };
  const runCommand = download?.runCommand ?? `ollama run ${item.name}`;
  return (
    <li className="card" data-files-id={item.filesId}>
      <div className="card-head">
        <span className="model-name">{item.name}</span>
        <TrustBadge trust={item.trust} />
      </div>
      {item.lookalike && <p className="small warn" data-warning="lookalike">{item.lookalike}</p>}
      {item.publishersDisagree && <p className="small warn">Publishers disagree on this model's name or licence.</p>}
      {item.upstreamCheck === "mismatch" && <p className="small warn">Its files don't match the release it says it comes from.</p>}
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
          <dd title={item.claimedSeeders ? `${item.claimedSeeders} more not checked yet` : undefined}>
            {item.seeders === 0 ? (item.upstream ? "nobody (falls back to the original)" : "nobody") : `${item.seeders} ${item.seeders === 1 ? "person" : "people"}`}
          </dd>
        </div>
      </dl>
      {!item.licenseRedistributable && <p className="small warn">This licence may not allow resharing. Check it before you use the model.</p>}
      {error && <Notice tone="error">{error}</Notice>}
      {download?.phase === "error" && !download.needsConfirm && <Notice tone="error">Download failed: {download.message}</Notice>}
      {download?.warning && download.phase !== "error" && <Notice tone="warn">{download.warning}</Notice>}
      {(confirm || download?.needsConfirm) && (
        <ConfirmUnverified
          filesId={item.filesId}
          onCancel={() => setConfirm(null)}
          onConfirm={() => start(confirm?.toFolder ?? false, true)}
        />
      )}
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
      {!item.installed && download?.phase !== "done" && !active && !confirm && !download?.needsConfirm && (
        <button
          type="button"
          className="btn btn-ghost"
          data-action="download"
          disabled={item.seeders === 0 && item.claimedSeeders === 0 && !item.upstream}
          title={item.seeders === 0 ? (item.upstream ? "Nobody is sharing it right now, so it downloads from where it was published." : "Nobody is sharing this model right now.") : undefined}
          onClick={() => start(false)}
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
        <button type="button" className="link small" onClick={() => start(true)}>
          Save the files to a folder instead…
        </button>
      )}
      <button type="button" className="link small" data-action="details" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? "Hide details" : "Details: publishers, checks, chat template"}
      </button>
      {open && <ModelDetails filesId={item.filesId} />}
    </li>
  );
}

function ConfirmUnverified({ filesId, onCancel, onConfirm }: { filesId: string; onCancel: () => void; onConfirm: () => void }) {
  const [why, setWhy] = useState<string | null>(null);
  useEffect(() => {
    api()
      .modelDetail(filesId)
      .then(
        (d) => setWhy(d.explanation),
        () => setWhy(null),
      );
  }, [filesId]);
  return (
    <div className="panel" data-panel="confirm-unverified">
      <h4>Download an unverified model?</h4>
      {(why ?? "Nobody you trust has published or vouched for these files, and they couldn't be matched to an official release.\nThe download is still checked against the publisher's signed fingerprints, so it can't be swapped on the way. But the publisher could have modified the model itself, and it would still pass that check.")
        .split("\n")
        .map((line, i) => (
          <p key={i}>{line}</p>
        ))}
      <div className="actions">
        <button type="button" className="btn btn-ghost" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="btn btn-primary" data-action="confirm-unverified" onClick={onConfirm}>
          Download anyway
        </button>
      </div>
    </div>
  );
}

function ModelDetails({ filesId }: { filesId: string }) {
  const [d, setD] = useState<ModelDetailView | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api()
      .modelDetail(filesId)
      .then(setD, (e) => setError(errorText(e)));
  }, [filesId]);
  if (error) return <Notice tone="error">{error}</Notice>;
  if (!d) return <div className="small muted">Checking signatures, the upstream release and the chat template…</div>;
  return (
    <div className="model-detail" data-panel="details">
      <p className="small">
        {d.revoked
          ? "Revoked by its publisher."
          : d.reason === "trusted"
            ? `Verified: published or vouched for by ${d.trustedBy.join(", ")}.`
            : d.reason === "upstream"
              ? `Verified: ${d.upstream?.detail}`
              : "Unverified."}
      </p>
      {d.upstream && d.reason !== "upstream" && <p className="small muted">{d.upstream.detail}</p>}
      {d.lookalike && <p className="small warn">{d.lookalike}</p>}
      <h5>Published as</h5>
      <ul className="detail-list">
        {d.manifests.map((m) => (
          <li key={m.manifestHash} className="small">
            <code>{m.name}</code> · {m.license} · by{" "}
            {m.publisherTrusted !== null ? <strong>{m.publisherTrusted || m.publisher}</strong> : <code title={m.publisher}>{m.publisher.slice(0, 10)}…</code>}
            {m.upstream ? ` · from ${m.upstream}` : ""}
            {m.attesters ? ` · ${m.attesters} other address${m.attesters === 1 ? "" : "es"} vouched${m.trustedAttesters.length ? ` (incl. ${m.trustedAttesters.join(", ")})` : ""}` : ""}
            {m.revoked && <span className="warn"> · Revoked by publisher: {m.revokeReason}</span>}
          </li>
        ))}
      </ul>
      {d.publishersDisagree && <p className="small warn">Publishers gave these same files different names or licences. The one shown comes from {d.reason === "trusted" ? "the publisher you trust" : "the earliest publisher"}.</p>}
      <h5>Chat template</h5>
      {d.template ? (
        <>
          {d.templateDiffers && (
            <p className="small warn" data-warning="template">
              This template is different from the one in {d.upstreamTemplate?.label}. A changed template can change how the model behaves.
            </p>
          )}
          {d.templateDiffers === false && <p className="small muted">Same as {d.upstreamTemplate?.label}.</p>}
          <pre className={`template${d.templateDiffers ? " template-differs" : ""}`}>{d.template.text ?? "(none: the model has no chat template)"}</pre>
          <p className="small muted">Read from {d.template.from}.</p>
        </>
      ) : (
        <p className="small muted">{d.templateError ? `Couldn't read it: ${d.templateError}` : "Not a GGUF model: its template is in tokenizer_config.json."}</p>
      )}
    </div>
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
