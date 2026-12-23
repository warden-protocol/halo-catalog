// One model in the Catalog, laid out like a model repository page: a header, tabs for the
// model card, files, publishers and chat template, and a "Use this model" panel on the side.
import { DownloadControls } from "./Downloads.js";
import { useEffect, useState } from "react";
import { GATED_NOTE, LICENSE_TERMS_NOTE, MATCH_NOTE, OFFICIAL_ORG_NOTE, standingLabel, type CatalogItem, type DownloadStatus, type GetTarget, type IndexerConsistency, type ModelDetailView, type ReadmeView, type UpstreamRefView, type VouchStatus } from "../../shared/api.js";
import { Markdown } from "../markdown.js";
import { formatEta, formatRate } from "../transfers.js";
import { FreeSpaceNote } from "../FreeSpaceNote.js";
import { api, CopyButton, errorText, formatBytes, fullModelTools, Icon, Notice, Progress, shortAddress, timeAgo, ThisDevice, thisDevice } from "../ui.js";
import { AddressLink, ChainTime, OnChain, exactTime, FORMAT_LABEL, fitText, isRunning, ItemBadges, ModelName, paramsFromName, phaseLabel, ProofLine, publishedText, shortHash, SizeChip, TxLink, upstreamLabel, LicenceTerms, LicenceText, shortDate, StandingBadge, TrustNote } from "./catalogParts.js";
import { rememberedTarget, rememberTarget, TARGET_LABELS, targetHint, useDownloadDir } from "../targets.js";

type PageTab = "card" | "files" | "publishers" | "template";

export function ModelPage({
  item,
  consistency,
  download,
  onBack,
  onOpenDownloads,
  onOpenSettings,
  onChanged,
}: {
  item: CatalogItem;
  consistency: IndexerConsistency | null;
  download?: DownloadStatus;
  onBack: () => void;
  onOpenDownloads: () => void;
  onOpenSettings: () => void;
  /** Something about this model changed here (a vouch): refresh the list behind the page. */
  onChanged?: () => void;
}) {
  const [tab, setTab] = useState<PageTab>("card");
  const [detail, setDetail] = useState<ModelDetailView | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [vouchOpen, setVouchOpen] = useState(false);
  const [vouch, setVouch] = useState<VouchStatus | null>(null);

  // Another model opened in the same page: start on its model card again, with nothing carried over.
  useEffect(() => {
    setTab("card");
    setVouchOpen(false);
    setVouch(null);
    setDetail(null);
    setReload(0);
  }, [item.filesId]);

  useEffect(() => {
    let alive = true;
    if (reload === 0) setDetail(null);
    setDetailError(null);
    api()
      .modelDetail(item.filesId)
      .then(
        (d) => alive && setDetail(d),
        (e) => alive && setDetailError(errorText(e)),
      );
    return () => {
      alive = false;
    };
  }, [item.filesId, reload]);

  // Vouch progress from the main process (sending, waiting for Base, done).
  useEffect(
    () =>
      api().onVouch((v) => {
        if (v.filesId.toLowerCase() !== item.filesId.toLowerCase()) return;
        setVouch(v);
        if (v.phase === "done") {
          setReload((n) => n + 1);
          onChanged?.();
        }
      }),
    [item.filesId, onChanged],
  );

  const startVouch = (manifestHash: string) => {
    setVouch({ filesId: item.filesId, manifestHash, phase: "checking" });
    api()
      .vouch(item.filesId, manifestHash)
      .then(
        () => setVouchOpen(false),
        (e) => setVouch({ filesId: item.filesId, manifestHash, phase: "error", message: errorText(e) }),
      );
  };
  const vouching = !!vouch && vouch.phase !== "done" && vouch.phase !== "error";
  const openVouch = () => {
    setTab("publishers");
    setVouchOpen(true);
  };
  const vouchProps = { detail, vouch, vouching, open: vouchOpen, onOpen: () => setVouchOpen(true), onCancel: () => setVouchOpen(false), onConfirm: startVouch, onOpenSettings };

  // Escape goes back to the list, like the Back link.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement)) onBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onBack]);

  const params = paramsFromName(item.name, item.upstream, detail?.upstreamRef?.repo);
  const publisher = detail ? { address: detail.publisher, label: detail.publisherTrusted } : item.publisher ? { address: item.publisher, label: item.publisherLabel } : null;
  const proof = detail?.proof ?? item.proof ?? null;
  const tabs: Array<{ id: PageTab; label: string; count?: number }> = [
    { id: "card", label: "Model card" },
    { id: "files", label: "Files", count: detail?.files.length },
    { id: "publishers", label: "Publishers", count: detail?.manifests.length ?? item.manifestCount },
    ...(item.format !== "safetensors" ? [{ id: "template" as const, label: "Chat template" }] : []),
  ];

  return (
    <section className="screen screen-wide model-page" id="discover" data-page="model" data-files-id={item.filesId}>
      <div className="model-page-top">
        <button type="button" className="link small back-link" data-action="back" onClick={onBack}>
          <Icon name="back" /> Catalog
        </button>
      </div>
      <header className="model-head">
        <div className="model-head-title">
          <h2>
            <ModelName name={item.name} format={item.format} className="model-title" />
          </h2>
          <CopyButton text={item.name} label="Copy name" />
        </div>
        <div className="model-head-badges">
          <ItemBadges item={item} />
          <span className="pill">{FORMAT_LABEL[item.format]}</span>
          {params && <span className="pill">{params} params</span>}
          {(item.installed || download?.phase === "done") && <span className="pill pill-teal">On {thisDevice}</span>}
        </div>
        <dl className="model-head-facts">
          <div>
            <dt>Publisher</dt>
            <dd>
              {publisher ? (
                <span className="publisher">
                  <AddressLink address={publisher.address} label={publisher.label} />
                </span>
              ) : (
                <span className="muted">unknown</span>
              )}
            </dd>
          </div>
          <div>
            <dt>Licence (publisher's statement)</dt>
            <dd className={item.licenseDiffers ? "warn" : ""} data-licence title="The publisher's own signed statement. Nobody checks it; read the licence yourself before you use or share the model.">
              {item.license}
              {item.sourceLicense ? <span className="muted"> · source says: {item.sourceLicense}</span> : null}
              <LicenceTerms terms={item.licenseTerms} />
            </dd>
          </div>
          <div>
            <dt>Size</dt>
            <dd>
              <SizeChip size={item.size} fit={item.fit} />
            </dd>
          </div>
          <div>
            <dt>Sharing now</dt>
            <dd title={item.claimedSeeders ? "Unconfirmed: they say they share it, but nobody has checked yet." : undefined}>
              {item.seeders === 0 && item.claimedSeeders ? null : item.seeders === 0 ? "nobody" : `${item.seeders} ${item.seeders === 1 ? "person" : "people"}`}
              {item.claimedSeeders ? <span className="muted">{item.seeders ? " · " : ""}{item.claimedSeeders} unconfirmed</span> : null}
            </dd>
          </div>
          <div>
            <dt>Published</dt>
            <dd title={exactTime(proof?.blockTime) ?? (item.publishedBlock !== null ? `Block ${item.publishedBlock}` : undefined)}>
              {item.publishedAt ? timeAgo(item.publishedAt) : detail ? `${timeAgo(detail.createdAt)} (signed)` : publishedText(item) || "—"}
            </dd>
          </div>
        </dl>
        {proof && <ProofLine proof={proof} />}
      </header>

      {item.lookalike && (
        <Notice tone="warn">
          <span data-warning="lookalike">{item.lookalike}</span>
        </Notice>
      )}
      {item.trust.kind === "revoked" && <Notice tone="error">The publisher withdrew this model. It stays listed so you can see that, but it no longer counts as verified.</Notice>}
      {(item.trust.kind === "matches-source" || item.trust.kind === "trusted") && (
        <p className="small muted" data-note="trust">
          <TrustNote item={item} />
        </p>
      )}
      {item.trust.kind === "source-gone" && (
        <Notice tone="warn">
          The source this listing names ({item.trust.ref}) is no longer available, so it can't be compared any more.{item.trust.matchedAt ? ` Every file matched it on ${shortDate(item.trust.matchedAt)}.` : ""}
        </Notice>
      )}
      {item.publishersDisagree && (
        <Notice tone="warn">
          <span data-warning="publishers-disagree">
            Different publishers gave these same files different names or licences. Anyone can publish a listing for files they know the fingerprints of, so check which one you are looking at. See Publishers.
          </span>
        </Notice>
      )}
      {item.licenseDiffers && (
        <Notice tone="warn">
          <span data-warning="licence-differs">
            The publisher states the licence as “{item.license}”; the source's model card says “{item.sourceLicense}”.
          </span>
        </Notice>
      )}
      {item.gated && (
        <Notice tone="warn">
          <span data-warning="gated">{GATED_NOTE}.</span>
        </Notice>
      )}
      {item.upstreamCheck === "mismatch" && <Notice tone="warn">Its files are not the ones at the source it names.</Notice>}
      {item.upstreamCheck === "unknown" && item.upstreamReason && <Notice tone="info">Not confirmed against its source: {item.upstreamReason}.</Notice>}
      {consistency && !consistency.agree && <Notice tone="warn">Your indexers disagree about what was published. Everything you download is still checked file by file.</Notice>}

      <div className="model-layout">
        <div className="model-main">
          <div className="page-tabs" role="tablist" aria-label="Model">
            {tabs.map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                data-model-tab={t.id}
                className={`page-tab${tab === t.id ? " on" : ""}`}
                onClick={() => setTab(t.id)}
              >
                {t.label}
                {t.count !== undefined && <span className="page-tab-count">{t.count}</span>}
              </button>
            ))}
          </div>
          <div className="page-tab-body" role="tabpanel" data-model-panel={tab}>
            {detailError && <Notice tone="error">{detailError}</Notice>}
            {!detail && !detailError && <p className="small muted">Checking signatures, the upstream release and the chat template…</p>}
            {detail && tab === "card" && <ModelCard item={item} detail={detail} />}
            {detail && tab === "files" && <FilesTab detail={detail} />}
            {detail && tab === "publishers" && <PublishersTab item={item} detail={detail} vouch={<VouchSection {...vouchProps} />} />}
            {detail && tab === "template" && <TemplateTab detail={detail} />}
          </div>
        </div>
        <UsePanel item={item} download={download} onOpenDownloads={onOpenDownloads} onOpenSettings={onOpenSettings} vouch={detail ? <VouchCompact detail={detail} vouch={vouch} vouching={vouching} onOpen={openVouch} /> : null} />
      </div>
    </section>
  );
}

// ── Use this model ──────────────────────────────────────────────────────────

/** The Catalog folder first; Ollama for GGUF and Ollama models; the Hugging Face cache for safetensors from Hugging Face. */
function targetsFor(item: CatalogItem): GetTarget[] {
  if (item.format === "safetensors") return item.upstream?.startsWith("huggingface:") ? ["halo", "hf-cache", "folder"] : ["halo", "folder"];
  return ["halo", "ollama", "folder"];
}

function UsePanel({
  item,
  download,
  onOpenDownloads,
  onOpenSettings,
  vouch,
}: {
  item: CatalogItem;
  download?: DownloadStatus;
  onOpenDownloads: () => void;
  onOpenSettings: () => void;
  vouch?: React.ReactNode;
}) {
  const targets = targetsFor(item);
  const memoryKey = `catalog-${item.format}`;
  const [target, setTarget] = useState<GetTarget>(() => rememberedTarget(memoryKey, targets));
  const downloadDir = useDownloadDir();
  const choose = (t: GetTarget) => {
    setTarget(t);
    rememberTarget(memoryKey, t);
  };
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [gatedOk, setGatedOk] = useState(false);
  const [confirmGated, setConfirmGated] = useState(false);
  const running = isRunning(download);
  const fallback = upstreamLabel(item.upstream);
  const canDownload = item.seeders > 0 || item.claimedSeeders > 0 || !!item.upstream;
  const start = (allow = false, gated = gatedOk) => {
    setError(null);
    // Nothing is hidden, but a model that is gated at its source asks first.
    if (item.gated && !gated) {
      setConfirmGated(true);
      return;
    }
    setConfirmGated(false);
    if (!item.verified && !allow) {
      setConfirm(true);
      return;
    }
    setConfirm(false);
    api()
      .download(item.filesId, target, allow)
      .catch((e) => setError(errorText(e)));
  };
  const done = download?.phase === "done";
  const runCommand = download?.runCommand ?? (item.format === "ollama" && item.installed ? `ollama run ${item.name}` : null);

  return (
    <aside className="use-panel" data-panel="use">
      <h4>Use this model</h4>
      <div className="use-fit">
        <SizeChip size={item.size} fit={item.fit} />
        <span className="small muted">{fitText(item.fit) || "Size known, memory fit unknown."}</span>
      </div>
      <p className="small">
        {item.seeders > 0 ? (
          <>
            <strong>
              {item.seeders} {item.seeders === 1 ? "person is" : "people are"} sharing it now.
            </strong>{" "}
            It downloads straight from them{fallback ? `, and falls back to ${fallback} if they drop off` : ""}.
          </>
        ) : item.claimedSeeders > 0 ? (
          <>
            {item.claimedSeeders} {item.claimedSeeders === 1 ? "person says they're" : "people say they're"} sharing it (not checked yet).
            {fallback ? ` If that doesn't work, it downloads from ${fallback}.` : ""}
          </>
        ) : fallback ? (
          <>Nobody is sharing it right now, so it downloads from {fallback}. Every file is still checked against the publisher's signed fingerprints.</>
        ) : (
          <>Nobody is sharing it right now, and it has no original release to fall back to. Try again later.</>
        )}
      </p>
      <p className="small muted">
        <LicenceText item={item} />. Check the licence yourself before you use or share the model.
      </p>

      {error && <Notice tone="error">{error}</Notice>}
      {download?.phase === "error" &&
        !download.needsConfirm &&
        (download.message === "Cancelled" ? <Notice>Stopped. What was downloaded is kept.</Notice> : <Notice tone="error">Download failed: {download.message}</Notice>)}
      {download?.warning && download.phase !== "error" && <Notice tone="warn">{download.warning}</Notice>}
      {download?.note && download.phase !== "error" && <Notice tone="info">{download.note}</Notice>}
      {confirmGated && (
        <div className="panel" data-panel="confirm-gated">
          <h4>This model is gated at its source</h4>
          <p>{GATED_NOTE}. Its makers ask everyone to agree to their terms before downloading it.</p>
          <p>Other people can still send you the files, and the app will check them, but the terms are the source's. Read and accept them there first.</p>
          <div className="actions">
            <button type="button" className="btn btn-ghost" onClick={() => setConfirmGated(false)}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-primary"
              data-action="confirm-gated"
              onClick={() => {
                setGatedOk(true);
                start(false, true);
              }}
            >
              I've accepted its terms, download
            </button>
          </div>
        </div>
      )}
      {(confirm || download?.needsConfirm) && <ConfirmUnverified filesId={item.filesId} onCancel={() => setConfirm(false)} onConfirm={() => start(true)} />}

      {running && download && <DownloadProgress d={download} onError={setError} />}

      {done && (
        <div className="installed">
          <span className="ok">
            <span className="dot dot-ok" /> Files checked · {download.message ?? (download.savedTo ? `Saved to ${download.savedTo}` : "Done")}
          </span>
        </div>
      )}
      {!done && item.installed && !running && (
        <span className="ok small">
          <span className="dot dot-ok" /> Already on {thisDevice}
        </span>
      )}
      {runCommand && (
        <div className="command">
          <code>{runCommand}</code>
          <CopyButton text={runCommand} />
        </div>
      )}

      {!running && !confirm && !download?.needsConfirm && !done && (
        <div className="destination">
          <div className="field">
            <span>Save to</span>
            {targets.length > 1 ? (
              <div className="segmented" role="radiogroup" aria-label="Save to">
                {targets.map((t) => (
                  <button key={t} type="button" role="radio" aria-checked={target === t} data-target={t} className={target === t ? "on" : ""} onClick={() => choose(t)}>
                    {TARGET_LABELS[t]}
                  </button>
                ))}
              </div>
            ) : (
              <span className="pill use-target">{TARGET_LABELS[targets[0]!]}</span>
            )}
            <small>{targetHint(target, downloadDir)}</small>
          </div>
          <div className="download-row">
            <button
              type="button"
              className="btn btn-primary use-download"
              data-action="download"
              disabled={!canDownload}
              title={canDownload ? undefined : "Nobody is sharing this model right now."}
              onClick={() => start(false)}
            >
              {download?.phase === "error" ? (download.message === "Cancelled" ? "Resume" : "Try again") : `Download ${formatBytes(item.size)}`}
            </button>
            <FreeSpaceNote target={target} need={item.size} />
          </div>
          {item.fit === "too-big" && <span className="small muted">{ThisDevice} doesn't have enough memory to run it, but you can still download it and share it in the Catalog.</span>}
          {!item.verified && item.trust.kind !== "revoked" && (
            <span className="small muted">
              Unverified: you'll be asked to confirm. Trust publishers in{" "}
              <button type="button" className="link small" onClick={onOpenSettings}>
                Settings
              </button>
              .
            </span>
          )}
        </div>
      )}
      <button type="button" className="link small" data-action="open-downloads" onClick={onOpenDownloads}>
        See all downloads <Icon name="forward" />
      </button>
      {vouch}
    </aside>
  );
}

function DownloadProgress({ d, onError }: { d: DownloadStatus; onError: (message: string) => void }) {
  const pct = d.total > 0 ? Math.min(100, (d.downloaded / d.total) * 100) : 0;
  const bits = [d.total ? `${formatBytes(d.downloaded)} of ${formatBytes(d.total)}` : formatBytes(d.downloaded)];
  if (d.phase === "downloading" && d.speed) bits.push(formatRate(d.speed));
  const eta = d.phase === "downloading" ? formatEta(d.etaSeconds) : "";
  if (eta) bits.push(eta);
  if (d.peers) bits.push(`${d.peers} peer${d.peers === 1 ? "" : "s"}`);
  return (
    <div className="dl" data-panel="progress">
      <div className="small">{phaseLabel(d)}</div>
      <div className="download-bar">
        <Progress value={d.downloaded} total={d.total || 1} />
        <span className="download-pct">{d.total > 0 ? `${pct.toFixed(pct < 10 ? 1 : 0)}%` : ""}</span>
        <DownloadControls d={d} />
      </div>
      <div className="small muted">
        {bits.join(" · ")}
        {d.destination ? ` · to ${d.destination}` : ""}
      </div>
    </div>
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
      {(why ?? "Nobody you trust has published or vouched for these files, and they couldn't be matched to the source their listing names.\nThe download is still checked against the publisher's signed fingerprints, so it can't be swapped on the way. But the publisher could have modified the model itself, and it would still pass that check.")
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

// ── Model card ──────────────────────────────────────────────────────────────

const HUB_NAME = { huggingface: "Hugging Face", modelscope: "ModelScope", ollama: "the Ollama library" } as const;

/** "org/repo @ abc1234", or "qwen:0.5b" for the Ollama library (a tag, not a commit). */
function refText(ref: UpstreamRefView, len = 7): string {
  return ref.source === "ollama" ? ref.repo : `${ref.repo} @ ${ref.revision.slice(0, len)}`;
}

function ModelCard({ item, detail }: { item: CatalogItem; detail: ModelDetailView }) {
  const ref = detail.upstreamRef;
  const [readme, setReadme] = useState<ReadmeView | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!ref) return;
    let alive = true;
    api()
      .modelReadme(detail.filesId)
      .then(
        (r) => alive && setReadme(r),
        (e) => alive && setError(errorText(e)),
      );
    return () => {
      alive = false;
    };
  }, [detail.filesId, ref]);

  if (!ref || ref.source === "ollama") return <GeneratedCard item={item} detail={detail} />;
  const hub = HUB_NAME[ref.source];
  const base = ref.source === "huggingface" ? `https://huggingface.co/${ref.repo}/blob/${ref.revision}/` : null;
  const meta = readme?.meta;
  const tags = meta ? [meta.pipeline, meta.library, ...meta.baseModel.map((b) => `base: ${b}`), ...meta.languages, ...meta.tags].filter((t): t is string => !!t) : [];
  return (
    <div className="model-card">
      <div className="readme-source small muted">
        README from {hub}{" "}
        <code>
          {ref.repo} @ {ref.revision.slice(0, 7)}
        </code>
        , the release this model's manifest is signed against.{" "}
        <button type="button" className="link small" onClick={() => void api().openHubLink(ref.url).catch(() => undefined)}>
          Open on {hub} ↗
        </button>
      </div>
      {tags.length > 0 && (
        <div className="tag-row">
          {[...new Set(tags)].slice(0, 20).map((t) => (
            <span key={t} className="pill">
              {t}
            </span>
          ))}
        </div>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      {!readme && !error && <p className="small muted">Reading the model card from {hub}…</p>}
      {readme?.markdown ? (
        <Markdown text={readme.markdown} base={base} />
      ) : readme ? (
        <>
          <Notice tone="info">{readme.error ?? "This release has no README."} Here's what the catalog knows instead.</Notice>
          <GeneratedCard item={item} detail={detail} />
        </>
      ) : null}
    </div>
  );
}

function whatItIs(format: CatalogItem["format"]): string {
  if (format === "gguf") return "A GGUF model file. It runs in llama.cpp and the apps built on it, like LM Studio, Ollama and Jan.";
  if (format === "safetensors") return `A safetensors model repository: the weights plus config and tokenizer files, for ${fullModelTools} and similar tools.`;
  return "An Ollama model: GGUF weights plus Ollama's chat template and settings. It's saved as a GGUF file with a Modelfile that keeps them (any llama.cpp-based app can open it), or installed into Ollama under its Ollama name.";
}

function GeneratedCard({ item, detail }: { item: CatalogItem; detail: ModelDetailView }) {
  const params = paramsFromName(item.name, item.upstream, detail.upstreamRef?.repo);
  const weights = detail.files.filter((f) => /^Weights/.test(f.role));
  const excerpt = detail.template?.text ? detail.template.text.split("\n").slice(0, 14).join("\n") : null;
  return (
    <div className="generated-card" data-panel="generated-card">
      <h3>
        <ModelName name={item.name} format={item.format} className="" />
      </h3>
      <p>{whatItIs(item.format)}</p>
      <p className="muted">
        {detail.upstreamRef?.source === "ollama"
          ? `This page is built from its signed manifest. The source it names is ${refText(detail.upstreamRef)} in the Ollama library, which has no model card to show.`
          : "This page is built from its signed manifest: the publisher didn't link it to a Hugging Face or ModelScope release, so there's no model card to show."}
      </p>
      <dl className="card-facts">
        <dt>Format</dt>
        <dd>{FORMAT_LABEL[item.format]}</dd>
        {params && (
          <>
            <dt>Parameters</dt>
            <dd>{params} (from the name)</dd>
          </>
        )}
        <dt>Size</dt>
        <dd>
          {formatBytes(detail.size)} in {detail.files.length} file{detail.files.length === 1 ? "" : "s"}
          {weights.length > 1 ? ` (${weights.length} weight parts)` : ""}
        </dd>
        <dt>Licence (publisher's statement)</dt>
        <dd>
          {detail.license}
          {detail.upstream?.sourceLicense ? ` · source says: ${detail.upstream.sourceLicense}` : ""}
          <LicenceTerms terms={detail.licenseTerms} />
          <span className="id-help">{LICENSE_TERMS_NOTE[detail.licenseTerms]}</span>
          {detail.licenseFile && (
            <span className="id-help" data-licence-text={detail.licenseFile.atSource === true ? "at-source" : detail.licenseFile.atSource === false ? "not-at-source" : "unchecked"}>
              Licence text pinned by SHA-256 <code title={detail.licenseFile.sha256}>{detail.licenseFile.sha256.slice(0, 10)}</code> <CopyButton text={detail.licenseFile.sha256} />
              {detail.licenseFile.atSource === true ? " · the same text as a licence file of the source at the pinned revision" : detail.licenseFile.atSource === false ? " · not a licence file of the named source" : ""}
            </span>
          )}
        </dd>
        <dt>Publisher</dt>
        <dd>
          <AddressLink address={detail.publisher} label={detail.publisherTrusted ? `${detail.publisherTrusted} (trusted)` : detail.publisher} copy={false} />
        </dd>
        <dt>Signed</dt>
        <dd title={exactTime(detail.createdAt) ?? undefined}>{shortDate(detail.createdAt)}</dd>
      </dl>
      {excerpt && (
        <>
          <h5>Chat template (start)</h5>
          <pre className="template">{excerpt}</pre>
        </>
      )}
    </div>
  );
}

// ── Files ───────────────────────────────────────────────────────────────────

function FilesTab({ detail }: { detail: ModelDetailView }) {
  const ref = detail.upstreamRef;
  return (
    <div className="files-tab">
      <div className="small muted files-summary">
        {detail.files.length} file{detail.files.length === 1 ? "" : "s"} · {formatBytes(detail.size)}
        {ref ? (
          <>
            {" "}
            · from {HUB_NAME[ref.source]} <code>{refText(ref)}</code>
          </>
        ) : null}
        . Each file is downloaded in pieces from the people sharing it and checked against its SHA-256 before it's used.
      </div>
      <div className="file-table" role="table" aria-label="Files" data-list="files">
        <div className="file-tr file-th" role="row">
          <span role="columnheader">File</span>
          <span role="columnheader">Size</span>
          <span role="columnheader">SHA-256</span>
          <span role="columnheader">Torrent</span>
          <span role="columnheader">Peers</span>
        </div>
        {detail.files.map((f) => (
          <div key={f.path} className="file-tr" role="row" data-file={f.path}>
            <span role="cell" className="file-path">
              <span className="mono">{f.path}</span>
              <span className="small muted">{f.role}</span>
            </span>
            <span role="cell" className="mono" data-label="Size">
              {formatBytes(f.size)}
            </span>
            <span role="cell" className="hash" data-label="SHA-256">
              <code title={f.sha256}>{f.sha256.slice(0, 10)}</code>
              <CopyButton text={f.sha256} />
            </span>
            <span role="cell" className="hash" data-label="Torrent">
              {f.infohash ? (
                <>
                  <code title={f.infohash}>{f.infohash.slice(0, 10)}</code>
                  <CopyButton text={f.infohash} />
                  {f.piecesRoot && (
                    <span className="small muted" data-hybrid title={`Hybrid torrent (BitTorrent v1 and v2): every piece is checked against a SHA-256 hash tree.\nSHA-256 infohash: ${f.infohashV2 ?? ""}\nSHA-256 pieces root: ${f.piecesRoot}`}>
                      {" "}
                      SHA-256 tree
                    </span>
                  )}
                </>
              ) : (
                <span className="small muted">none</span>
              )}
            </span>
            <span role="cell" className={`mono ${f.peers ? "ok" : "muted"}`} data-label="Peers">
              {f.peers ? f.peers : "—"}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ── Publishers ──────────────────────────────────────────────────────────────

function PublishersTab({ item, detail, vouch }: { item: CatalogItem; detail: ModelDetailView; vouch?: React.ReactNode }) {
  const ref = detail.upstreamRef;
  const verdict = detail.revoked
    ? { tone: "error" as const, text: "Revoked by its publisher." }
    : detail.reason === "trusted"
      ? { tone: "ok" as const, text: `Verified · ${detail.trustedBy.join(", ")}: published or vouched for by someone you trust. Not a safety review.` }
      : detail.reason === "upstream"
        ? { tone: "ok" as const, text: `Matches ${detail.upstream?.ref ?? detail.upstream?.source}. ${MATCH_NOTE}${detail.upstream?.checkedAt ? ` Checked ${shortDate(detail.upstream.checkedAt)}.` : ""}` }
        : detail.upstream?.gone && detail.upstream.matchedAt
          ? { tone: "warn" as const, text: `Source no longer available — matched on ${shortDate(detail.upstream.matchedAt)}. ${detail.upstream.ref ?? detail.upstream.source} can't be compared any more.` }
          : { tone: "warn" as const, text: "Unverified: nobody you trust vouches for these files, and they couldn't be matched to the source their listing names." };
  return (
    <div className="publishers-tab" data-panel="details">
      <Notice tone={verdict.tone}>
        <span data-verdict>{verdict.text}</span>
      </Notice>
      <div className="upstream-box">
        <h5>Named source</h5>
        {ref ? (
          <>
            <div className="upstream-line">
              <span>{HUB_NAME[ref.source]}</span>
              <code>{refText(ref, 12)}</code>
              <button type="button" className="link small" onClick={() => void api().openHubLink(ref.url).catch(() => undefined)}>
                Open ↗
              </button>
            </div>
            <p className={`small ${detail.upstream?.match === false ? "warn" : detail.upstream?.match ? "ok" : "muted"}`} data-upstream={item.upstreamCheck}>
              {detail.upstream
                ? detail.upstream.match === true
                  ? `${ThisDevice} checked it${detail.upstream.checkedAt ? ` on ${shortDate(detail.upstream.checkedAt)}` : ""}: ${detail.upstream.detail} ${MATCH_NOTE}`
                  : detail.upstream.match === false
                    ? `${ThisDevice} checked it: ${detail.upstream.detail}`
                    : detail.upstream.detail
                : detail.reason === "trusted"
                  ? "Not compared here: a publisher you trust already vouches for these files."
                  : "Not compared yet."}
            </p>
            {detail.upstream?.match === true && detail.upstream.standing ? (
              <p className="small" data-standing-note={detail.upstream.standing.kind}>
                <StandingBadge standing={detail.upstream.standing} /> <span className="muted">{standingLabel(detail.upstream.standing).note}</span>
              </p>
            ) : (
              detail.upstream?.match === true &&
              detail.upstream.officialOrg && (
                <p className="small" data-official-org>
                  <span className="badge badge-official">Official org</span> <span className="muted">{OFFICIAL_ORG_NOTE}</span>
                </p>
              )
            )}
            {detail.upstream?.gated && <p className="small warn">{GATED_NOTE}.</p>}
            {detail.upstream?.sourceLicense && (
              <p className={`small ${detail.licenseDiffers ? "warn" : "muted"}`}>
                The source's model card says the licence is “{detail.upstream.sourceLicense}”{detail.licenseDiffers ? `, which differs from the publisher's statement (“${detail.license}”).` : "."}
              </p>
            )}
          </>
        ) : item.format === "ollama" && detail.upstream ? (
          <p className="small muted">{detail.upstream.detail}</p>
        ) : (
          <p className="small muted">The publisher didn't name a source, so there's nothing to compare it with.</p>
        )}
      </div>
      {detail.lookalike && <p className="small warn">{detail.lookalike}</p>}
      {detail.publishersDisagree && (
        <Notice tone="warn">
          Publishers gave these same files different names or licences. The one shown comes from{" "}
          {detail.reason === "trusted" ? "the publisher you trust" : detail.reason === "upstream" ? "the listing named after the source the files were confirmed against (or the earliest, when none is)" : "the earliest publisher"}. Anyone can publish a
          listing for files they know the fingerprints of.
        </Notice>
      )}
      <IdentityFacts detail={detail} />
      <h5>
        Signed manifests ({detail.manifests.length}) <span className="muted">· oldest first</span>
      </h5>
      <ul className="manifest-list" data-list="manifests">
        {detail.manifests.map((m) => (
          <li key={m.manifestHash} className={`manifest${m.revoked ? " revoked" : ""}`}>
            <div className="manifest-head">
              <code>{m.name}</code>
              {m.canonical && <span className="pill pill-teal" title="The name, licence and install come from this one.">Shown</span>}
              {m.publisherTrusted !== null && <span className="badge badge-verified">Trusted</span>}
              {m.revoked && <span className="badge badge-revoked">Revoked</span>}
            </div>
            <div className="manifest-facts small">
              <span>
                by <AddressLink address={m.publisher} label={m.publisherTrusted} />
              </span>
              <span>licence {m.license}</span>
              {m.tx ? (
                <span title="When the transaction was included in a block (the chain's clock).">
                  <OnChain /> <ChainTime tx={m.tx} />
                </span>
              ) : (
                m.blockNumber !== null && <span>block {m.blockNumber.toLocaleString("en-US")}</span>
              )}
              <span title="The date the publisher signed (their claim).">signed {timeAgo(m.createdAt) || "—"}</span>
              {m.upstream && <span>from {m.upstream}</span>}
              {m.attesters > 0 && (
                <span>
                  {m.attesters} other address{m.attesters === 1 ? "" : "es"} vouched{m.trustedAttesters.length ? ` (incl. ${m.trustedAttesters.join(", ")})` : ""}
                </span>
              )}
            </div>
            <div className="manifest-facts small" data-manifest-ids>
              {m.tx && <TxLink tx={m.tx} label="Transaction" />}
              <span title="Fingerprint of the signed listing (name, licence, files, source); the publisher signs this. Not a transaction hash.">
                <span className="muted">Listing hash</span> <code>{shortHash(m.manifestHash)}</code>
                <CopyButton text={m.manifestHash} label="Copy" />
              </span>
            </div>
            {m.revoked && (
              <p className="small warn">
                Revoked by publisher: {m.revokeReason}
                {m.revokeTx && (
                  <>
                    {" "}
                    <ChainTime tx={m.revokeTx} /> <TxLink tx={m.revokeTx} />
                  </>
                )}
              </p>
            )}
          </li>
        ))}
      </ul>
      <p className="small muted">Vouches from addresses you don't trust are shown for information only: addresses are free, so they never make a model verified.</p>
      {vouch}
    </div>
  );
}

/** The publish transaction first (the on-chain proof), then the two fingerprints, each said plainly. */
function IdentityFacts({ detail }: { detail: ModelDetailView }) {
  const listing = detail.manifests.find((m) => m.canonical)?.manifestHash ?? detail.vouch.manifestHash;
  return (
    <dl className="id-facts small" data-panel="identity">
      <dt>Publish transaction</dt>
      <dd data-id="publish-tx">
        {detail.proof ? (
          <>
            <TxLink tx={detail.proof} label={null} />
            <span className="id-help">
              The on-chain proof: the Base transaction that first published this listing
              {exactTime(detail.proof.blockTime) ? `, on ${exactTime(detail.proof.blockTime)}` : ""}.
            </span>
          </>
        ) : (
          <span className="muted">The indexer doesn't report it yet.</span>
        )}
      </dd>
      <dt>Files ID</dt>
      <dd data-id="files-id">
        <code title={detail.filesId}>{shortHash(detail.filesId)}</code>
        <CopyButton text={detail.filesId} label="Copy" />
        <span className="id-help">Fingerprint of this exact set of files (same files, same ID).</span>
      </dd>
      <dt>Listing hash</dt>
      <dd data-id="listing-hash">
        <code title={listing}>{shortHash(listing)}</code>
        <CopyButton text={listing} label="Copy" />
        <span className="id-help">Fingerprint of the signed listing (name, licence, files, source); the publisher signs this. It is not a transaction hash.</span>
      </dd>
    </dl>
  );
}

// ── Vouching ────────────────────────────────────────────────────────────────

type VouchSectionProps = {
  detail: ModelDetailView | null;
  vouch: VouchStatus | null;
  vouching: boolean;
  open: boolean;
  onOpen: () => void;
  onCancel: () => void;
  onConfirm: (manifestHash: string) => void;
  onOpenSettings: () => void;
};

function vouchPhaseText(v: VouchStatus): string {
  switch (v.phase) {
    case "checking":
      return "Checking the listing…";
    case "sending":
      return "Sending the vouch from this app's wallet…";
    case "confirming":
      return "Sent. Waiting for Base to confirm it…";
    default:
      return "";
  }
}

/** Who vouched (trusted first), and "Vouch for this model" with a plain confirmation. */
function VouchSection({ detail, vouch, vouching, open, onOpen, onCancel, onConfirm, onOpenSettings }: VouchSectionProps) {
  if (!detail) return null;
  const v = detail.vouch;
  const shownHash = v.manifestHash.toLowerCase();
  const mineNow = vouch && vouch.manifestHash.toLowerCase() === shownHash ? vouch : null;
  return (
    <div className="vouch-box" data-panel="vouch">
      <h5>Vouched by</h5>
      {v.vouchedBy.length === 0 ? (
        <p className="small muted">Nobody has vouched for this listing yet.</p>
      ) : (
        <ul className="vouchers" data-list="vouchers">
          {v.vouchedBy.map((p) => (
            <li key={p.address} className="small" data-voucher={p.address}>
              <AddressLink address={p.address} label={p.label} copy={false} />
              {p.trusted && <span className="badge badge-verified">Trusted</span>}
              {p.you && <span className="pill">You</span>}
              {p.pending && <span className="pill" title="Confirmed on-chain; the indexer hasn't listed it yet.">Pending confirmation</span>}
              {p.tx && <TxLink tx={p.tx} label={null} />}
            </li>
          ))}
          {v.others > 0 && (
            <li className="small muted">
              and {v.others} other address{v.others === 1 ? "" : "es"}
            </li>
          )}
        </ul>
      )}
      {mineNow?.phase === "error" && <Notice tone="error">{mineNow.message}</Notice>}
      {mineNow?.phase === "done" && mineNow.txHash && (
        <p className="small ok" data-vouch-done>
          Vouch confirmed <OnChain />. <TxLink tx={{ txHash: mineNow.txHash, url: mineNow.txUrl ?? null, blockNumber: null, blockTime: null }} />
        </p>
      )}
      {vouching && mineNow && (
        <p className="small busy-text" data-vouch-phase={mineNow.phase}>
          {vouchPhaseText(mineNow)}
        </p>
      )}
      {!vouching && v.mine === "pending" && (
        <p className="small ok">
          You vouched for it. {v.walletTrusted ? "It counts as verified for you already; " : ""}the indexer will list it shortly.
        </p>
      )}
      {!vouching && !open && v.available && (
        <button type="button" className="btn btn-ghost" data-action="vouch" onClick={onOpen}>
          Vouch for this model
        </button>
      )}
      {!vouching && !v.available && v.reason && v.mine !== "pending" && <p className="small muted" data-vouch-reason>{v.reason}</p>}
      {!vouching && open && v.available && (
        <div className="panel" data-panel="confirm-vouch">
          <h4>Vouch for this model?</h4>
          <p>
            Your address signs, on Base, that these exact files match this listing (<code>{detail.name}</code>, licence {detail.license}). Only vouch if
            you have checked that yourself.
          </p>
          <p>
            It costs a tiny transaction fee, paid in ETH from this app's wallet
            {v.wallet ? (
              <>
                {" "}
                (<code>{shortAddress(v.wallet)}</code>)
              </>
            ) : null}
            .
          </p>
          <p>
            It makes the model Verified for people who trust your address. Anyone can vouch, but a vouch only counts for the people who trust that
            address{v.walletTrusted ? " (you trust your own address, so it counts for you)" : ""}.
          </p>
          <div className="actions">
            <button type="button" className="btn btn-ghost" onClick={onCancel}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" data-action="confirm-vouch" onClick={() => onConfirm(v.manifestHash)}>
              Vouch
            </button>
          </div>
          <p className="small muted">
            No ETH yet? The wallet address is in{" "}
            <button type="button" className="link small" onClick={onOpenSettings}>
              Settings
            </button>
            ; send a small amount of ETH on Base to it.
          </p>
        </div>
      )}
    </div>
  );
}

/** The short version for the Use this model panel: a count and a link to the full section. */
function VouchCompact({ detail, vouch, vouching, onOpen }: { detail: ModelDetailView; vouch: VouchStatus | null; vouching: boolean; onOpen: () => void }) {
  const v = detail.vouch;
  const trusted = v.vouchedBy.filter((p) => p.trusted).map((p) => p.label ?? shortAddress(p.address));
  const total = v.vouchedBy.length + v.others;
  return (
    <div className="use-vouch small" data-panel="vouch-compact">
      <span className="muted">
        {total === 0 ? "No vouches yet." : `Vouched by ${trusted.length ? trusted.join(", ") : `${total} address${total === 1 ? "" : "es"}`}${trusted.length && total > trusted.length ? ` and ${total - trusted.length} more` : ""}.`}
      </span>{" "}
      {vouching && vouch ? (
        <span className="busy-text">{vouchPhaseText(vouch)}</span>
      ) : v.mine === "pending" ? (
        <span className="ok">Your vouch is pending confirmation.</span>
      ) : v.available ? (
        <button type="button" className="link small" data-action="open-vouch" onClick={onOpen}>
          Vouch for this model
        </button>
      ) : null}
    </div>
  );
}

// ── Chat template ───────────────────────────────────────────────────────────

function TemplateTab({ detail }: { detail: ModelDetailView }) {
  if (!detail.template)
    return <p className="small muted">{detail.templateError ? `Couldn't read it: ${detail.templateError}` : "Not a GGUF model: its template is in tokenizer_config.json (see Files)."}</p>;
  return (
    <div className="template-tab">
      {detail.templateDiffers && (
        <p className="small warn" data-warning="template">
          This template is different from the one in {detail.upstreamTemplate?.label}. A changed template can change how the model behaves.
        </p>
      )}
      {detail.templateDiffers === false && <p className="small muted">Same as {detail.upstreamTemplate?.label}.</p>}
      <pre className={`template template-full${detail.templateDiffers ? " template-differs" : ""}`}>{detail.template.text ?? "(none: the model has no chat template)"}</pre>
      <p className="small muted">Read from {detail.template.from}.</p>
    </div>
  );
}
