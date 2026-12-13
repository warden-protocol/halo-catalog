import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CatalogItem, CatalogResult, DownloadStatus } from "../../shared/api.js";
import { useDownloads } from "../transfers.js";
import { api, Empty, errorText, Notice, Progress } from "../ui.js";
import { exactTime, FORMAT_LABEL, type Format, isRunning, TxLink, ItemBadges, OnChain, ModelName, paramsFromName, publishedText, publisherText, seedersText, SizeChip, splitName, LicenceText, TrustNote } from "./catalogParts.js";
import { ModelPage } from "./ModelPage.js";

type Sort = "seeded" | "recent" | "name" | "size";
const SORTS: Array<{ id: Sort; label: string }> = [
  { id: "seeded", label: "Most shared" },
  { id: "recent", label: "Recently published" },
  { id: "name", label: "Name" },
  { id: "size", label: "Smallest first" },
];
const FORMATS: Array<Format | "all"> = ["all", "gguf", "safetensors", "ollama"];

function sortItems(items: CatalogItem[], sort: Sort): CatalogItem[] {
  const byName = (a: CatalogItem, b: CatalogItem) => splitName(a.name, a.format).base.localeCompare(splitName(b.name, b.format).base) || a.name.localeCompare(b.name);
  const out = [...items];
  if (sort === "seeded") out.sort((a, b) => b.seeders - a.seeders || b.claimedSeeders - a.claimedSeeders || byName(a, b));
  if (sort === "recent") out.sort((a, b) => (b.publishedBlock ?? -1) - (a.publishedBlock ?? -1) || (b.publishedAt ?? 0) - (a.publishedAt ?? 0) || byName(a, b));
  if (sort === "name") out.sort(byName);
  if (sort === "size") out.sort((a, b) => a.size - b.size || byName(a, b));
  return out;
}

export function DiscoverScreen({
  onOpenSettings,
  onOpenGet,
  onOpenDownloads,
  openFilesId = null,
  onOpenedLink,
}: {
  onOpenSettings: () => void;
  onOpenGet: () => void;
  onOpenDownloads: () => void;
  /** A model to open straight away (from a halo-catalog:// link). */
  openFilesId?: string | null;
  onOpenedLink?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<Sort>("seeded");
  const [format, setFormat] = useState<Format | "all">("all");
  const [verifiedOnly, setVerifiedOnly] = useState(false);
  const [fitsOnly, setFitsOnly] = useState(false);
  const [terms, setTerms] = useState<CatalogItem["licenseTerms"] | "any">("any");
  // Open by default: the Catalog hides nothing. Unverified models ask before they download.
  const [unverifiedOpen, setUnverifiedOpen] = useState(true);
  const [result, setResult] = useState<CatalogResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noIndexers, setNoIndexers] = useState(false);
  const [openItem, setOpenItem] = useState<CatalogItem | null>(null);
  const scrollTop = useRef(0);
  const { list } = useDownloads();
  const downloads = useMemo(() => Object.fromEntries(list.map((d) => [d.filesId, d])) as Record<string, DownloadStatus>, [list]);

  useEffect(() => {
    void api()
      .getSettings()
      .then((s) => setNoIndexers(s.indexers.length === 0));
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

  // Back from a model page lands where the list was.
  const scroller = () => document.getElementById("content");
  useLayoutEffect(() => {
    const el = scroller();
    if (!el) return;
    el.scrollTop = openItem ? 0 : scrollTop.current;
  }, [openItem]);

  // Open a linked model once the list has loaded: from the list when it's there, otherwise ask the indexers for it by id.
  const [linkError, setLinkError] = useState<string | null>(null);
  useEffect(() => {
    if (!openFilesId || !result) return;
    let alive = true;
    const match = (items: CatalogItem[]) => items.find((i) => i.filesId.toLowerCase() === openFilesId);
    const done = (item: CatalogItem | undefined) => {
      if (!alive) return;
      if (item) {
        setLinkError(null);
        setOpenItem(item);
      } else setLinkError("That model link points to a model the indexers don't list (yet). Check the link, or try again in a minute.");
      onOpenedLink?.();
    };
    const found = match(result.items);
    if (found) done(found);
    else
      void api()
        .catalog(openFilesId)
        .then((r) => done(match(r.items)), () => done(undefined));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openFilesId, result]);

  const open = (item: CatalogItem) => {
    scrollTop.current = scroller()?.scrollTop ?? 0;
    setOpenItem(item);
  };

  if (openItem) {
    // The list refreshes in the background; show the latest view of this model when there is one.
    const live = result?.items.find((i) => i.filesId === openItem.filesId) ?? openItem;
    return (
      <ModelPage
        item={live}
        consistency={result?.consistency ?? null}
        download={downloads[live.filesId]}
        onBack={() => setOpenItem(null)}
        onOpenDownloads={onOpenDownloads}
        onOpenSettings={onOpenSettings}
        onChanged={() => setTick((n) => n + 1)}
      />
    );
  }

  const shown = sortItems(
    (result?.items ?? []).filter((i) => (format === "all" || i.format === format) && (!fitsOnly || i.fit === "fits" || i.fit === "tight") && (terms === "any" || i.licenseTerms === terms)),
    sort,
  );
  const verified = shown.filter((i) => i.verified);
  const others = shown.filter((i) => !i.verified);
  const hidden = (result?.items.length ?? 0) - shown.length;
  const filtered = format !== "all" || fitsOnly || terms !== "any";

  return (
    <section className="screen screen-wide" id="discover">
      <header className="screen-head">
        <div>
          <h2>Halo Catalog</h2>
          <p className="sub">
            Models shared by people on Halo. Each one is signed by its publisher, downloads peer to peer from the people sharing it, and every
            file is checked before it lands on this Mac. Use it with any app that runs GGUF or safetensors models. Looking for something that
            isn't here?{" "}
            <button type="button" className="link" onClick={onOpenGet}>
              Get a model
            </button>{" "}
            from Hugging Face, ModelScope, the Ollama library or a link.
          </p>
        </div>
      </header>
      {linkError && <Notice tone="warn">{linkError}</Notice>}

      <div className="catalog-bar">
        <input className="search" type="search" placeholder="Search models, like “llama” or “qwen”" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search models" />
        <div className="filter-row">
          <div className="segmented" role="radiogroup" aria-label="Format" data-filter="format">
            {FORMATS.map((f) => (
              <button key={f} type="button" role="radio" aria-checked={format === f} data-format={f} className={format === f ? "on" : ""} onClick={() => setFormat(f)}>
                {f === "all" ? "All formats" : FORMAT_LABEL[f]}
              </button>
            ))}
          </div>
          <label className="check filter-check">
            <input type="checkbox" checked={verifiedOnly} data-filter="verified" onChange={(e) => setVerifiedOnly(e.target.checked)} />
            Verified only
          </label>
          <label className="check filter-check" title="Show only models this Mac can run. Everything else can still be downloaded and shared.">
            <input type="checkbox" checked={fitsOnly} data-filter="fits" onChange={(e) => setFitsOnly(e.target.checked)} />
            Fits this Mac
          </label>
          <label className="sort" title="Read from the publisher's licence statement alone. Nobody checks it.">
            <span className="muted small">Licence</span>
            <select value={terms} aria-label="Licence terms" data-filter="licence" onChange={(e) => setTerms(e.target.value as typeof terms)}>
              <option value="any">Any</option>
              <option value="open">Permissive</option>
              <option value="conditions">Has use conditions</option>
              <option value="noncommercial">Non-commercial only</option>
              <option value="unknown">Not recognised</option>
            </select>
          </label>
          <label className="sort">
            <span className="muted small">Sort</span>
            <select value={sort} aria-label="Sort" data-filter="sort" onChange={(e) => setSort(e.target.value as Sort)}>
              {SORTS.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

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
      {!result && !error && !noIndexers && <p className="small muted">Loading the catalog…</p>}
      {result && result.items.length === 0 && !noIndexers && <Empty title={query ? "Nothing matches" : "The catalog is empty"}>{query ? "Try another name." : "Be the first: share a model from My models."}</Empty>}
      {result && result.items.length > 0 && (
        <>
          <div className="section-row">
            <h3 className="section-title" data-section="verified">
              Verified{" "}
              <span className="muted small section-note">· published by someone you trust, or found identical to the source its listing names, checked on this Mac. Not a safety review.</span>
            </h3>
            <span className="small muted" data-count="models">
              {shown.length} model{shown.length === 1 ? "" : "s"}
              {hidden > 0 ? ` · ${hidden} hidden by filters` : ""}
            </span>
          </div>
          {verified.length === 0 ? (
            <p className="small muted">
              {filtered ? "No verified models match these filters." : `Nothing verified${query ? " matches" : " yet"}.`} Add publishers you trust in{" "}
              <button type="button" className="link" onClick={onOpenSettings}>
                Settings
              </button>
              {verifiedOnly ? ", or switch off “Verified only”." : ", or look through the unverified models below."}
            </p>
          ) : (
            <ul className="model-list" data-list="verified">
              {verified.map((item) => (
                <CatalogRow key={item.filesId} item={item} download={downloads[item.filesId]} onOpen={() => open(item)} />
              ))}
            </ul>
          )}
          {others.length > 0 && !verifiedOnly && (
            <details className="unverified-section" data-section="unverified" open={unverifiedOpen} onToggle={(e) => setUnverifiedOpen((e.target as HTMLDetailsElement).open)}>
              <summary>
                Unverified ({others.length}) <span className="muted small">· nobody you trust vouches for these, and they couldn't be matched to the source their listing names</span>
              </summary>
              <ul className="model-list" data-list="unverified">
                {others.map((item) => (
                  <CatalogRow key={item.filesId} item={item} download={downloads[item.filesId]} onOpen={() => open(item)} />
                ))}
              </ul>
            </details>
          )}
        </>
      )}
    </section>
  );
}

function CatalogRow({ item, download, onOpen }: { item: CatalogItem; download?: DownloadStatus; onOpen: () => void }) {
  const params = paramsFromName(item.name, item.upstream);
  const by = publisherText(item.publisherLabel, item.publisher);
  const when = publishedText(item);
  const running = isRunning(download);
  return (
    <li className="card model-row" data-files-id={item.filesId}>
      <button type="button" className="model-row-btn" data-action="open" onClick={onOpen} aria-label={`Open ${item.name}`}>
        <span className="model-row-top">
          <ModelName name={item.name} format={item.format} className="model-name model-row-name" />
          <SizeChip size={item.size} fit={item.fit} />
        </span>
        <span className="model-row-badges">
          <ItemBadges item={item} />
          {(item.installed || download?.phase === "done") && <span className="pill pill-teal">On this Mac</span>}
        </span>
        <TrustNote item={item} />
        <span className="model-row-meta">
          <span className="pill">{FORMAT_LABEL[item.format]}</span>
          {params && <span title="Parameters, read from the name">{params}</span>}
          <span className={item.seeders > 0 ? "seeders seeders-on" : "seeders"} title={item.claimedSeeders ? `${item.claimedSeeders} more not checked yet` : undefined}>
            {seedersText(item)}
          </span>
          <LicenceText item={item} />
          {by && <span title={item.publisher ?? undefined}>by {by}</span>}
          {when && <span title={exactTime(item.proof?.blockTime) ?? undefined}>{when}</span>}
        </span>
        {running && download && (
          <span className="model-row-progress">
            <Progress value={download.downloaded} total={download.total || 1} />
          </span>
        )}
      </button>
      {item.proof && (
        <div className="model-row-proof small muted" data-row-proof>
          Published <OnChain />{exactTime(item.proof.blockTime) ? ` · ${exactTime(item.proof.blockTime)}` : ""} · <TxLink tx={item.proof} label="tx" />
        </div>
      )}
    </li>
  );
}
