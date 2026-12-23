import { createContext, useContext, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { HfSort, OriginFilter } from "../../shared/api.js";
import { familyLabel as familyName, OTHER_FAMILY, POPULAR_FAMILIES } from "../../shared/brands.js";
import type { CatalogItem, DownloadCatalogStatus, DownloadStatus, GetOptionView, GetSource, GetTarget, HfSearchItem, HfSearchView, RepoOnHalo, SourceListingView } from "../../shared/api.js";
import { FreeSpaceNote } from "../FreeSpaceNote.js";
import { api, BrandIcon, CopyButton, errorText, formatBytes, Icon, ModelLogo, fullModelTools, Notice, Progress, ThisDevice, thisDevice } from "../ui.js";
import { sourceBrand } from "../../shared/brands.js";
import { CatalogRow } from "./Discover.js";
import { StandingBadge } from "./catalogParts.js";
import { AutoCatalogButton } from "./AutoCatalog.js";
import { DownloadControls, HaloMark } from "./Downloads.js";
import { LicencePicker } from "./Models.js";
import { rememberedTarget, rememberTarget, TARGET_LABELS, targetHint, useDownloadDir } from "../targets.js";

/** Opens a model's page in the Catalog section, for the parts of this screen that point at a listing. */
const OpenModelContext = createContext<((filesId: string) => void) | null>(null);

/** Where a model can come from: people on Halo (peer to peer), or a place that publishes it. */
type Origin = GetSource | "halo";

const SOURCES: Array<{ id: Origin; label: string }> = [
  { id: "halo", label: "Catalog" },
  { id: "huggingface", label: "Hugging Face" },
  { id: "ollama", label: "Ollama library" },
  { id: "modelscope", label: "ModelScope" },
  { id: "url", label: "Direct link" },
];


export function GetModelScreen({ onOpenSettings, onSetupAuto, onOpenModel }: { onOpenSettings: () => void; onSetupAuto?: () => void; onOpenModel: (filesId: string) => void }) {
  const [source, setSource] = useState<Origin>("huggingface");
  const [listing, setListing] = useState<SourceListingView | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [downloads, setDownloads] = useState<Record<string, DownloadStatus>>({});

  useEffect(() => {
    void api()
      .downloads()
      .then((list) => setDownloads(Object.fromEntries(list.map((d) => [d.filesId, d]))));
    return api().onDownload((d) =>
      setDownloads((prev) => {
        if (!d.removed) return { ...prev, [d.filesId]: d };
        const { [d.filesId]: _gone, ...rest } = prev;
        return rest;
      }),
    );
  }, []);

  const open = async (src: GetSource, input: string, sha256?: string) => {
    setLoading(input);
    setError(null);
    try {
      setListing(await api().sourceLookup({ source: src, input, ...(sha256 ? { sha256 } : {}) }));
    } catch (e) {
      setListing(null);
      setError(errorText(e));
    } finally {
      setLoading(null);
    }
  };

  return (
    <OpenModelContext.Provider value={onOpenModel}>
    <section className="screen" id="get">
      <header className="screen-head">
        <div>
          <h2>Get a model</h2>
          <p className="sub">
            Download a model from the Catalog, peer to peer, or straight from where it's published. Every file is checked against its
            fingerprint before it's saved, and you can share it afterwards.
          </p>
        </div>
        <AutoCatalogButton onOpenSettings={onOpenSettings} onSetup={onSetupAuto} />
      </header>
      {!listing && (
        <div className="segmented" role="radiogroup" aria-label="Where to get it from">
          {SOURCES.map((s) => (
            <button
              key={s.id}
              type="button"
              role="radio"
              aria-checked={source === s.id}
              data-source={s.id}
              className={source === s.id ? "on" : ""}
              onClick={() => {
                setSource(s.id);
                setError(null);
              }}
            >
              {s.id === "halo" ? <HaloMark /> : sourceBrand(s.id) ? <BrandIcon brand={sourceBrand(s.id)!} /> : null}
              {s.label}
            </button>
          ))}
        </div>
      )}
      {error && (
        <Notice tone="error">
          {error}
          {/token/i.test(error) && (
            <>
              {" "}
              <button type="button" className="link" onClick={onOpenSettings}>
                Open Settings
              </button>
            </>
          )}
        </Notice>
      )}
      {listing ? (
        <ListingPanel listing={listing} downloads={downloads} onBack={() => setListing(null)} />
      ) : source === "halo" ? (
        <CatalogFinder downloads={downloads} onOpenModel={onOpenModel} onOpenSettings={onOpenSettings} />
      ) : source === "huggingface" ? (
        <HfFinder busy={loading} onOpen={(input) => void open("huggingface", input)} />
      ) : (
        <SimpleLookup key={source} source={source} busy={loading !== null} onLookup={(input, sha) => void open(source, input, sha)} />
      )}
    </section>
    </OpenModelContext.Provider>
  );
}

// ── Catalog: models other people share, downloaded peer to peer ──────────

/**
 * The same listings as the Catalog section, with the same marks and warnings, found from here.
 * Picking one opens its page, where the peer-to-peer download starts.
 */
function CatalogFinder({ downloads, onOpenModel, onOpenSettings }: { downloads: Record<string, DownloadStatus>; onOpenModel: (filesId: string) => void; onOpenSettings: () => void }) {
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<CatalogItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [noIndexers, setNoIndexers] = useState(false);
  useEffect(() => {
    void api()
      .getSettings()
      .then((s) => setNoIndexers(s.indexers.length === 0));
  }, []);
  useEffect(() => {
    let alive = true;
    const t = window.setTimeout(() => {
      api()
        .catalog(query)
        .then(
          (r) => {
            if (!alive) return;
            // People sharing first: those start at once. Verified before unverified among equals.
            setItems([...r.items].sort((a, b) => Number(b.seeders > 0) - Number(a.seeders > 0) || Number(b.verified) - Number(a.verified) || b.seeders - a.seeders || a.name.localeCompare(b.name)));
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
  const sharing = items?.filter((i) => i.seeders > 0).length ?? 0;
  return (
    <div data-panel="get-halo" className="get-halo">
      <div className="field-row">
        <input
          type="search"
          value={query}
          className="search"
          placeholder="Search the Catalog"
          aria-label="Search the Catalog"
          spellCheck={false}
          autoFocus
          id="halo-search"
          onChange={(e) => setQuery(e.target.value)}
        />
      </div>
      <p className="small muted">
        Downloads come peer to peer from the people sharing a model. When nobody is, a model that names its source comes from there instead.
      </p>
      {noIndexers && (
        <Notice tone="warn">
          No catalog is set up yet. Add an indexer address in{" "}
          <button type="button" className="link" onClick={onOpenSettings}>
            Settings
          </button>
          .
        </Notice>
      )}
      {error && <Notice tone="error">{error}</Notice>}
      <h3 className="section-title">
        {items === null ? "Loading…" : query.trim() ? `Results for “${query.trim()}”` : `In the Catalog now · ${items.length} model${items.length === 1 ? "" : "s"}, ${sharing} being shared`}
      </h3>
      {items && items.length === 0 && !noIndexers && (
        <p className="small muted">{query.trim() ? "Nothing in the catalog matches that. Try another source above." : "The catalog is empty."}</p>
      )}
      <ul className="model-list" data-list="get-halo">
        {items?.map((item) => (
          <CatalogRow key={item.filesId} item={item} download={downloads[item.filesId]} onOpen={() => onOpenModel(item.filesId)} />
        ))}
      </ul>
    </div>
  );
}

// ── Hugging Face search ──────────────────────────────────────────────────────

function HfFinder({ busy, onOpen }: { busy: string | null; onOpen: (input: string) => void }) {
  const [query, setQuery] = useState("");
  const [format, setFormat] = useState<"any" | "gguf" | "safetensors">("any");
  const [origin, setOrigin] = useState<OriginFilter>("any");
  const [sort, setSort] = useState<HfSort>("auto");
  const [family, setFamily] = useState<string | null>(null);
  const [view, setView] = useState<HfSearchView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  // The highlighted result: under the pointer, or reached with the arrow keys. None until then.
  const [active, setActive] = useState(-1);
  // Set by the arrow keys only: Enter opens a result when the person picked one from the keyboard, and searches otherwise.
  const [picked, setPicked] = useState(false);
  // Enter searches at once, without waiting for the pause after typing.
  const [submitted, setSubmitted] = useState(0);
  const lastSubmitted = useRef(0);
  const listRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    let alive = true;
    setSearching(true);
    const now = submitted !== lastSubmitted.current;
    lastSubmitted.current = submitted;
    const t = window.setTimeout(() => {
      api()
        .hfSearch({ query, format, origin, sort, ...(family ? { family } : {}) })
        .then(
          (v) => {
            if (!alive) return;
            setError(null);
            setActive(-1);
            setPicked(false);
            if (v.ref) {
              setView(null);
              onOpen(v.ref);
              return;
            }
            setView(v);
          },
          (e) => alive && setError(errorText(e)),
        )
        .finally(() => alive && setSearching(false));
    }, now ? 0 : 300);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, format, origin, sort, family, submitted]);

  const results = view?.results ?? [];
  const familyLabel = family ? familyName(family) : null;
  // Which of these repositories already have listings in the catalog. Asked after the results show, so it never delays them.
  const [onHalo, setOnHalo] = useState<Record<string, RepoOnHalo>>({});
  const resultIds = results.map((r) => r.id).join("\n");
  useEffect(() => {
    let alive = true;
    setOnHalo({});
    const ids = resultIds ? resultIds.split("\n") : [];
    // A few at a time, from the top, so the first rows are marked first and a new search stops the rest.
    void (async () => {
      for (let i = 0; i < ids.length && alive; i += 6) {
        const m = await api().hfOnHalo(ids.slice(i, i + 6)).catch(() => null);
        if (m && alive) setOnHalo((prev) => ({ ...prev, ...m }));
      }
    })();
    return () => {
      alive = false;
    };
  }, [resultIds]);
  /**
   * Keys in the search box. Enter searches: it opens a result only when one was picked with the
   * arrow keys, and opens "org/model" when that is what was typed. It never opens whatever happens
   * to be first in the list.
   */
  const onKey = (e: KeyboardEvent) => {
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && results.length) {
      e.preventDefault();
      const next = Math.max(0, Math.min(results.length - 1, (picked ? active : -1) + (e.key === "ArrowDown" ? 1 : picked ? -1 : 1)));
      setActive(next);
      setPicked(true);
      listRef.current?.querySelectorAll<HTMLElement>("[data-hf-result]")[next]?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (picked && results[active]) onOpen(results[active]!.id);
      else if (view?.suggest) onOpen(view.suggest);
      else setSubmitted((n) => n + 1);
    }
  };

  return (
    <div className="finder">
      <div className="field-row">
        <input
          className="search"
          type="search"
          autoFocus
          value={query}
          placeholder="Search Hugging Face — try “qwen”, “llama 3.2” or paste a link"
          aria-label="Search Hugging Face"
          id="hf-search"
          onChange={(e) => {
            setQuery(e.target.value);
            setPicked(false);
          }}
          onKeyDown={onKey}
        />
      </div>
      <div className="filter-row" data-filters="hf">
        <div className="segmented" role="radiogroup" aria-label="Format">
          {(["any", "gguf", "safetensors"] as const).map((f) => (
            <button key={f} type="button" role="radio" aria-checked={format === f} data-format={f} className={format === f ? "on" : ""} onClick={() => setFormat(f)}>
              {f === "gguf" ? "GGUF" : f === "safetensors" ? "Safetensors" : "Any format"}
            </button>
          ))}
        </div>
        <div className="segmented" role="radiogroup" aria-label="Whose model" title="Originals: published under the lab's own account. Quantized: a smaller version of somebody else's model, as the repository states it, or from a well-known converter.">
          {(["any", "original", "quantized"] as const).map((o) => (
            <button key={o} type="button" role="radio" aria-checked={origin === o} data-origin={o} className={origin === o ? "on" : ""} onClick={() => setOrigin(o)}>
              {o === "any" ? "From anyone" : o === "original" ? "Originals" : "Quantized"}
            </button>
          ))}
        </div>
        <label className="sort">
          <span className="muted small">Sort</span>
          <select value={sort} aria-label="Sort" data-filter="hf-sort" onChange={(e) => setSort(e.target.value as HfSort)}>
            {HF_SORTS.map((s) => (
              <option key={s.id} value={s.id}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="segmented family-filter" role="radiogroup" aria-label="Model family" data-filters="hf-family">
        <button type="button" role="radio" aria-checked={family === null} data-family="" className={family === null ? "on" : ""} onClick={() => setFamily(null)}>
          All families
        </button>
        {POPULAR_FAMILIES.map((f) => (
          <button key={f.id} type="button" role="radio" aria-checked={family === f.id} data-family={f.id} className={family === f.id ? "on" : ""} onClick={() => setFamily(family === f.id ? null : f.id)}>
            <BrandIcon brand={{ id: f.id, label: f.label }} title={f.label} />
            {f.label}
          </button>
        ))}
        <button
          type="button"
          role="radio"
          aria-checked={family === OTHER_FAMILY}
          data-family={OTHER_FAMILY}
          className={family === OTHER_FAMILY ? "on" : ""}
          title="Every other family: models not from the ones listed here"
          onClick={() => setFamily(family === OTHER_FAMILY ? null : OTHER_FAMILY)}
        >
          Other
        </button>
      </div>
      <p className="small muted">
        {format === "gguf"
          ? "GGUF runs in Ollama, LM Studio and llama.cpp."
          : format === "safetensors"
            ? `Full models for ${fullModelTools}, saved to the Hugging Face cache or a folder.`
            : "Every model, any format."}{" "}
        A repo name like <code>org/model</code> or any huggingface.co link opens it directly.
      </p>
      {error && <Notice tone="error">{error}</Notice>}
      {view?.suggest && (
        <button type="button" className="btn btn-ghost" data-open-repo={view.suggest} onClick={() => onOpen(view.suggest!)} disabled={busy === view.suggest}>
          {busy === view.suggest ? "Opening…" : <>Open {view.suggest} <Icon name="forward" /></>}
        </button>
      )}
      <h3 className="section-title">
        {view?.popular
          ? "Popular right now"
          : searching && !view
            ? "Loading…"
            : query.trim()
              ? searching
                ? "Searching…"
                : `Results for “${query.trim()}”`
              : `${familyLabel ? `${familyLabel} · ` : ""}${HF_SORTS.find((s) => s.id === (sort === "auto" ? "trending" : sort))!.label.toLowerCase()}`}
      </h3>
      {view && results.length === 0 && !searching && !view.suggest && origin === "any" && <Notice tone="warn">Nothing on Hugging Face matches that{format !== "any" ? ` in ${format === "gguf" ? "GGUF" : "safetensors"}` : ""}. Try other words, or “Any format”.</Notice>}
      {view && results.length === 0 && !searching && origin !== "any" && (
        <Notice tone="warn">
          <span data-origin-empty>
            {view.lookedAt
              ? `None of the first ${view.lookedAt}${familyLabel ? ` ${familyLabel}` : ""} results is ${origin === "original" ? "an original" : "a quantized version"}.`
              : "Nothing on Hugging Face matches that."}{" "}
            {origin === "original" && format === "gguf" ? "Labs rarely publish GGUF themselves: try “Safetensors” or “Any format”, or add the lab's name to the search." : "Try other words, or “From anyone”."}
          </span>
        </Notice>
      )}
      {view && origin !== "any" && results.length > 0 && view.lookedAt && (
        <p className="small muted" data-origin-note>
          Showing {results.length} {origin === "original" ? (results.length === 1 ? "original" : "originals") : results.length === 1 ? "quantized version" : "quantized versions"} from the first {view.lookedAt} results.
        </p>
      )}
      <ul className="results" ref={listRef} role="listbox" aria-label="Models on Hugging Face" data-testid="hf-results">
        {results.map((r, i) => (
          <ResultRow key={r.id} item={r} onHalo={onHalo[r.id]} active={i === active} busy={busy === r.id} onHover={() => setActive(i)} onOpen={() => onOpen(r.id)} />
        ))}
      </ul>
    </div>
  );
}

const HF_SORTS: Array<{ id: HfSort; label: string }> = [
  { id: "auto", label: "Best match" },
  { id: "trending", label: "Trending" },
  { id: "downloads", label: "Most downloaded" },
  { id: "likes", label: "Most liked" },
  { id: "newest", label: "Newest" },
  { id: "updated", label: "Recently updated" },
];

function paramsLabel(n: number): string {
  if (n >= 1e12) return `${(n / 1e12).toFixed(n >= 1e13 ? 0 : 1)}T`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B`;
  return `${Math.round(n / 1e6)}M`;
}

function sizeTitle(item: HfSearchItem): string {
  const what = item.sizeBasis === "q4" ? "Estimated size of the usual Q4_K_M file; smaller and larger versions are offered when you open it." : "Size of the model's weights.";
  const fit =
    item.fit === "fits" ? `Fits in ${thisDevice}'s memory.` : item.fit === "tight" ? `Will barely fit in ${thisDevice}'s memory.` : item.fit === "too-big" ? `Too big to run on ${thisDevice}. You can still download it and share it in the Catalog.` : "";
  return `${what} ${fit}`.trim();
}

function compact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(n);
}

function updated(iso: string | null): string {
  if (!iso) return "";
  const days = Math.floor((Date.now() - Date.parse(iso)) / 86_400_000);
  if (!Number.isFinite(days)) return "";
  if (days < 1) return "updated today";
  if (days < 30) return `updated ${days} d ago`;
  if (days < 365) return `updated ${Math.floor(days / 30)} mo ago`;
  return `updated ${Math.floor(days / 365)} y ago`;
}

function ResultRow({ item, onHalo, active, busy, onHover, onOpen }: { item: HfSearchItem; onHalo?: RepoOnHalo; active: boolean; busy: boolean; onHover: () => void; onOpen: () => void }) {
  const [author, name] = item.id.split("/");
  // Every GGUF size the repository offers is already listed: nothing left to add from here.
  const allListed = !!onHalo?.total && onHalo.listed === onHalo.total;
  const missing = onHalo?.total && onHalo.listed !== undefined ? onHalo.total - onHalo.listed : 0;
  return (
    <li
      role="option"
      aria-selected={active}
      tabIndex={-1}
      data-hf-result={item.id}
      className={`result${active ? " active" : ""}${allListed ? " all-on-catalog" : ""}`}
      onMouseEnter={onHover}
      onClick={onOpen}
    >
      <div className="result-main">
        <div className="row-title">
          <span className="model-row-id">
            <ModelLogo names={[item.id]} />
            <span className="model-name">
              <span className="muted">{author}/</span>
              {name}
            </span>
          </span>
          {/* A look-alike account has its own warning below; "Unofficial" next to it would only repeat it. */}
          {!(item.lookalikeOf && item.standing.kind === "unofficial") && <StandingBadge standing={item.standing} />}
          {onHalo && (
            <span className={allListed ? "on-halo on-halo-all" : "on-halo"} data-on-halo-repo={item.id} data-all={allListed ? "true" : undefined} title={`In the Catalog as ${onHalo.names.join(", ")}${onHalo.listings > onHalo.names.length ? " and more" : ""}. Open it to see which sizes.`}>
              <HaloMark />
              On Catalog ·{" "}
              {allListed
                ? onHalo.total === 1
                  ? `${onHalo.sizes[0] ?? "its only size"} (the only size)`
                  : `all ${onHalo.total} sizes`
                : onHalo.sizes.length
                  ? `${onHalo.sizes.slice(0, 3).join(", ")}${onHalo.sizes.length > 3 ? " and more" : ""}`
                  : `${onHalo.listings} ${onHalo.listings === 1 ? "version" : "versions"}`}
              {missing > 0 && (
                <span className="muted on-halo-missing" data-missing={missing}>
                  {" "}
                  · {missing} more {missing === 1 ? "size" : "sizes"} not there yet
                </span>
              )}
            </span>
          )}
          {item.gated && <span className="badge badge-gated" title="Needs a Hugging Face token and licence approval.">Gated</span>}
          {item.lookalikeOf && (
            <span className="badge badge-alert" title={`"${author}" looks like "${item.lookalikeOf}" but isn't. Check this is the publisher you expect.`}>
              Looks like {item.lookalikeOf}
            </span>
          )}
        </div>
        <div className="small muted">
          {item.params ? `${paramsLabel(item.params)} params · ` : ""}<Icon name="down" label="Downloads" /> {compact(item.downloads)} · <Icon name="heart" label="Likes" /> {compact(item.likes)}
          {item.lastModified ? ` · ${updated(item.lastModified)}` : ""}
        </div>
      </div>
      <div className="result-tags">
        {item.sizeBytes !== null && (
          <span className={`size-chip size-${item.fit}`} title={sizeTitle(item)}>
            {item.sizeBasis === "q4" ? "≈ " : ""}
            {formatBytes(item.sizeBytes)}
            <span className="size-basis">{item.sizeBasis === "q4" ? " at Q4" : ""}</span>
          </span>
        )}
        {item.formats.map((f) => (
          <span key={f} className="pill">
            {f === "gguf" ? "GGUF" : "safetensors"}
          </span>
        ))}
        <span className="small muted open-hint">{busy ? "Opening…" : <>Open <Icon name="forward" /></>}</span>
      </div>
    </li>
  );
}

// ── Other sources ────────────────────────────────────────────────────────────

function SimpleLookup({ source, busy, onLookup }: { source: GetSource; busy: boolean; onLookup: (input: string, sha256?: string) => void }) {
  const [input, setInput] = useState("");
  const [sha, setSha] = useState("");
  const copy: Record<Exclude<GetSource, "huggingface">, { title: string; body: string; placeholder: string }> = {
    ollama: {
      title: "From the Ollama library",
      body: "Type a model from ollama.com/library, like llama3.2:3b or qwen3:8b. It downloads straight from the library, no Ollama app needed, and is saved as a GGUF file with a Modelfile that keeps Ollama's chat template and settings. You can also install it into Ollama.",
      placeholder: "llama3.2:3b",
    },
    modelscope: {
      title: "From ModelScope",
      body: "Paste a ModelScope model like Qwen/Qwen2.5-0.5B-Instruct or its modelscope.cn link. Every file comes with a fingerprint, and the download is pinned to one version.",
      placeholder: "org/model-name",
    },
    url: {
      title: "From a direct link",
      body: "Paste an https:// link to one .gguf or .safetensors file. If the publisher lists its SHA-256, add it and the file is refused unless it matches. The SHA-256 is always worked out, so you can check it.",
      placeholder: "https://example.org/model-Q4_K_M.gguf",
    },
  };
  const c = copy[source as Exclude<GetSource, "huggingface">];
  return (
    <div className="panel" data-panel={`get-${source}`}>
      <h4>{c.title}</h4>
      <p>{c.body}</p>
      <form
        className="field-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (input.trim()) onLookup(input.trim(), source === "url" ? sha.trim() || undefined : undefined);
        }}
      >
        <input className="search" value={input} placeholder={c.placeholder} aria-label={c.title} autoFocus onChange={(e) => setInput(e.target.value)} />
        <button type="submit" className="btn btn-primary" disabled={busy || !input.trim()}>
          {busy ? "Looking…" : "Look up"}
        </button>
      </form>
      {source === "url" && (
        <label className="field">
          <span>Expected SHA-256 (optional)</span>
          <input value={sha} placeholder="64 hexadecimal characters" onChange={(e) => setSha(e.target.value)} spellCheck={false} />
        </label>
      )}
    </div>
  );
}

// ── What can be downloaded ───────────────────────────────────────────────────

function sourceName(s: GetSource): string {
  return s === "huggingface" ? "Hugging Face" : s === "modelscope" ? "ModelScope" : s === "ollama" ? "Ollama library" : "Link";
}

function ListingPanel({ listing, downloads, onBack }: { listing: SourceListingView; downloads: Record<string, DownloadStatus>; onBack: () => void }) {
  const gguf = listing.options.filter((o) => o.kind === "gguf");
  const others = listing.options.filter((o) => o.kind !== "gguf");
  const [view, setView] = useState<"gguf" | "snapshot">(gguf.length ? "gguf" : "snapshot");
  const snapshot = others.find((o) => o.kind === "snapshot");
  const showToggle = gguf.length > 0 && !!snapshot;
  return (
    <div className="listing" data-listing={listing.key}>
      <div className="listing-head">
        <button type="button" className="link small" onClick={onBack}>
          <Icon name="back" /> Back
        </button>
        <div>
          <div className="model-name">{listing.repo}</div>
          <div className="small muted">
            {sourceName(listing.source)}
            {listing.pinned ? ` · version ${listing.pinned.slice(0, 12)}` : ""}
          </div>
        </div>
      </div>
      {listing.options.length === 0 && (
        <Notice tone="warn">
          Nothing here can be downloaded safely.
          {listing.refused.length ? " The model's files are in formats that can run code, or aren't on the list of safe types (see below)." : " It has no model files we can check."}
        </Notice>
      )}
      {showToggle && (
        <div className="segmented" role="radiogroup" aria-label="Which files">
          <button type="button" role="radio" aria-checked={view === "gguf"} className={view === "gguf" ? "on" : ""} onClick={() => setView("gguf")}>
            GGUF ({gguf.length})
          </button>
          <button type="button" role="radio" aria-checked={view === "snapshot"} className={view === "snapshot" ? "on" : ""} onClick={() => setView("snapshot")}>
            Full model (safetensors)
          </button>
        </div>
      )}
      {gguf.length > 0 && (!showToggle || view === "gguf") && <VariantPicker listing={listing} options={gguf} downloads={downloads} />}
      {others
        .filter((o) => o.kind !== "snapshot" || !showToggle || view === "snapshot")
        .map((o) => (
          <OptionCard key={o.id} listing={listing} option={o} download={downloads[`get:${listing.key}:${o.id}`]} />
        ))}
      {listing.refused.length > 0 && (
        <details className="refused" open={listing.options.length === 0}>
          <summary>
            {listing.refused.length} file{listing.refused.length === 1 ? "" : "s"} skipped for safety
          </summary>
          <ul className="file-list">
            {listing.refused.map((r) => (
              <li key={r.path}>
                <code>{r.path}</code>
                <span className="small warn">{r.reason}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {gguf.length > 0 && gguf.every((o) => o.unavailable) && <Notice tone="warn">None of the GGUF files here can be used: every split model is missing parts in the repository.</Notice>}
    </div>
  );
}

function VariantPicker({ listing, options, downloads }: { listing: SourceListingView; options: GetOptionView[]; downloads: Record<string, DownloadStatus> }) {
  const usable = options.filter((o) => !o.unavailable);
  const initial = usable.find((o) => o.recommended)?.id ?? usable[0]?.id ?? options[0]!.id;
  const [selected, setSelected] = useState(initial);
  const groups = useMemo(() => {
    const m = new Map<string, GetOptionView[]>();
    for (const o of [...options].sort((a, b) => (a.size ?? 0) - (b.size ?? 0))) {
      const g = o.group ?? "Other";
      m.set(g, [...(m.get(g) ?? []), o]);
    }
    return [...m.entries()];
  }, [options]);
  const option = options.find((o) => o.id === selected)!;
  // Which sizes are already in the catalog, matched by the fingerprint of their files.
  const [listed, setListed] = useState<Record<string, DownloadCatalogStatus> | null>(null);
  useEffect(() => {
    let alive = true;
    setListed(null);
    api().sourceCatalogStatuses({ key: listing.key }).then((m) => alive && setListed(m), () => {});
    return () => {
      alive = false;
    };
  }, [listing.key]);
  const count = listed ? Object.values(listed).filter((s) => s.state === "listed").length : 0;
  const checked = listed ? Object.keys(listed).length : 0;
  return (
    <div className="panel" data-panel="variants">
      <h4>Pick a size</h4>
      <p>
        Smaller files run faster and need less memory; bigger ones answer better. We picked one that suits {thisDevice} ({formatBytes(listing.memory)} of
        memory).
      </p>
      {listed && checked > 0 && (
        <p className="small muted" data-on-halo-count={count}>
          {count === 0
            ? "None of these sizes is in the Catalog yet."
            : `${count} of these ${checked} sizes ${count === 1 ? "is" : "are"} already in the Catalog, marked below. The rest aren't there yet.`}
        </p>
      )}
      <div className="variants" role="radiogroup" aria-label="Size">
        {groups.map(([group, list]) => (
          <div key={group} className="variant-group">
            <div className="group-title">{group}</div>
            {list.map((o) => (
              <label
                key={o.id}
                className={`variant${o.id === selected ? " on" : ""}${o.fit === "too-big" || o.unavailable ? " dim" : ""}${o.unavailable ? " unavailable" : ""}`}
                data-variant={o.id}
                data-unavailable={o.unavailable ? "true" : undefined}
                title={o.unavailable}
              >
                <input type="radio" name="variant" checked={o.id === selected} disabled={!!o.unavailable} onChange={() => setSelected(o.id)} />
                <span className="variant-name">{o.quant ?? o.label}</span>
                <span className="pill">{o.unavailable ? "Unavailable" : o.size === null ? "?" : formatBytes(o.size)}</span>
                {o.recommended && !o.unavailable && <span className="badge badge-recommended">Recommended</span>}
                {o.installed && <span className="pill pill-teal">In Ollama</span>}
                {listed?.[o.id]?.state === "listed" && (
                  <span className="on-halo" data-on-halo-option={o.id} title={listed[o.id]!.name ? `In the Catalog as ${listed[o.id]!.name}` : "In the Catalog"}>
                    <HaloMark />
                    On Catalog
                  </span>
                )}
                <span className={`small ${o.fit === "too-big" ? "warn" : "muted"}`}>{o.unavailable ?? o.hint}</span>
              </label>
            ))}
          </div>
        ))}
      </div>
      <OptionCard listing={listing} option={option} download={downloads[`get:${listing.key}:${option.id}`]} embedded />
    </div>
  );
}

/** Tells you when what you are about to download from a source is already shared on Halo. */
function OnHalo({ listing, option }: { listing: SourceListingView; option: GetOptionView }) {
  const [status, setStatus] = useState<DownloadCatalogStatus | null>(null);
  const openModel = useContext(OpenModelContext);
  useEffect(() => {
    let alive = true;
    setStatus(null);
    api()
      .sourceCatalogStatus({ key: listing.key, optionId: option.id })
      .then((s) => alive && setStatus(s), () => {});
    return () => {
      alive = false;
    };
  }, [listing.key, option.id]);
  if (!status || status.state !== "listed" || !status.filesId) return null;
  const n = status.seeders ?? 0;
  const claimed = status.claimedSeeders ?? 0;
  const who = n > 0 ? `${n} ${n === 1 ? "person is" : "people are"} sharing it now` : claimed > 0 ? `${claimed} ${claimed === 1 ? "person says they are" : "people say they are"} sharing it (not checked yet)` : "nobody is sharing it right now";
  return (
    <div className="download-catalog small" data-on-halo={status.filesId}>
      <HaloMark />
      <span className={n > 0 ? "seeders-on" : "muted"}>
        Already in the Catalog{status.name ? ` as ${status.name}` : ""} · {who}
      </span>
      {openModel && (
        <button type="button" className="link" onClick={() => openModel(status.filesId!)}>
          {n > 0 ? "Get it peer to peer" : "See it in the Catalog"}
        </button>
      )}
    </div>
  );
}

function OptionCard({ listing, option, download, embedded }: { listing: SourceListingView; option: GetOptionView; download?: DownloadStatus; embedded?: boolean }) {
  // The last destination used for this kind of download, when it's offered here; else the Catalog folder.
  const memoryKey = option.kind === "file" ? `file-${/safetensors$/i.test(option.label) ? "safetensors" : "gguf"}` : option.kind;
  const [target, setTarget] = useState<GetTarget>(() => rememberedTarget(memoryKey, option.targets));
  const [error, setError] = useState<string | null>(null);
  const downloadDir = useDownloadDir();
  useEffect(() => setTarget(rememberedTarget(memoryKey, option.targets)), [option.id, option.targets, memoryKey]);
  const choose = (t: GetTarget) => {
    setTarget(t);
    rememberTarget(memoryKey, t);
  };
  const active = download && download.phase !== "done" && download.phase !== "error";
  const title =
    option.kind === "snapshot"
      ? "Full model"
      : option.kind === "ollama"
        ? option.label
        : option.kind === "file"
          ? option.label
          : `${option.label}${option.files.length > 1 ? ` (${option.files.length} files)` : ""}`;
  const start = () => {
    setError(null);
    api()
      .sourceDownload({ key: listing.key, optionId: option.id, target })
      .catch((e) => setError(errorText(e)));
  };
  return (
    <div className={embedded ? "option embedded" : "card option"} data-option={option.id}>
      {!embedded && (
        <div className="card-head">
          <span className="model-name">{title}</span>
          <span className="pill">{option.size === null ? "size unknown" : formatBytes(option.size)}</span>
        </div>
      )}
      {option.kind === "snapshot" && (
        <>
          <p className="small muted">
            {option.files.length} files: the weights, config, tokenizer and chat template, ready for {fullModelTools.replace(" and ", " or ")}.
          </p>
          <details>
            <summary>Files it will download</summary>
            <ul className="file-list">
              {option.files.map((f) => (
                <li key={f.path}>
                  <code>{f.path}</code>
                  <span className="small muted">
                    {f.role} · {f.size === null ? "?" : formatBytes(f.size)}
                  </span>
                </li>
              ))}
            </ul>
          </details>
          {option.incomplete && <Notice tone="warn">This model is incomplete where it's published ({option.incomplete}), so it can't be downloaded.</Notice>}
        </>
      )}
      {option.kind === "ollama" && (
        <p className="small muted">
          {option.files.length} parts: the GGUF weights plus Ollama's template and settings. Saved as a GGUF file with a Modelfile, or installed into
          Ollama as {option.installName}.
        </p>
      )}
      {option.kind === "file" && <p className="small muted">{option.files[0]?.role === "weights" && /safetensors$/i.test(option.label) ? "A single safetensors file. It's saved to a folder." : "A GGUF model file."}</p>}

      {!option.unavailable && <OnHalo listing={listing} option={option} />}
      {download?.phase === "error" &&
        (download.message === "Cancelled" ? <Notice>Stopped. What was downloaded is kept: resume it from Activity.</Notice> : <Notice tone="error">Download failed: {download.message}</Notice>)}
      {download?.warning && download.phase !== "error" && <Notice tone="warn">{download.warning}</Notice>}
      {download?.note && download.phase !== "error" && <Notice tone="info">{download.note}</Notice>}
      {option.unavailable && <Notice tone="warn">{option.unavailable}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      {active && (
        <div className="dl">
          <div className="download-bar">
            <Progress value={download.downloaded} total={download.total} />
            <DownloadControls d={download} />
          </div>
          <div className="small muted">
            {download.phase === "installing" ? "Checking and installing…" : `Downloading ${formatBytes(download.downloaded)}${download.total ? ` of ${formatBytes(download.total)}` : ""}`}
          </div>
        </div>
      )}
      {download?.phase === "done" ? (
        <Done download={download} />
      ) : (
        !active && (
          <div className="destination">
            <div className="field">
              <span>Save to</span>
              <div className="segmented" role="radiogroup" aria-label="Save to">
                {option.targets.map((t) => (
                  <button key={t} type="button" role="radio" aria-checked={target === t} data-target={t} className={target === t ? "on" : ""} onClick={() => choose(t)}>
                    {TARGET_LABELS[t]}
                  </button>
                ))}
              </div>
              <small>{targetHint(target, downloadDir)}</small>
            </div>
            <div className="download-row">
              <button type="button" className="btn btn-primary" disabled={!!option.incomplete || !!option.unavailable} onClick={start} data-download={option.id}>
                {download?.phase === "error" ? "Try again" : `Download${option.size ? ` ${formatBytes(option.size)}` : ""}`}
              </button>
              <FreeSpaceNote target={target} need={option.size} />
            </div>
            {option.fit === "too-big" && <span className="small muted">{ThisDevice} doesn't have enough memory to run it, but you can still download it and share it in the Catalog.</span>}
          </div>
        )
      )}
    </div>
  );
}

function Done({ download }: { download: DownloadStatus }) {
  const [license, setLicense] = useState("");
  const [shared, setShared] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="installed">
      <span className="ok">
        <span className="dot dot-ok" /> Files checked · {download.message}
        {download.savedTo && download.message !== `Saved to ${download.savedTo}` ? ` (${download.savedTo})` : ""}
      </span>
      {download.runCommand && (
        <div className="command">
          <code>{download.runCommand}</code>
          <CopyButton text={download.runCommand} />
        </div>
      )}
      {download.shareNote && <span className="small muted">{download.shareNote}</span>}
      {download.shareId && !shared && (
        <div className="share-offer" data-panel="get-share">
          <span className="small">Share it with other people?</span>
          <LicencePicker modelId={download.shareId} value={license} onChange={setLicense} compact />
          <button
            type="button"
            className="btn btn-ghost btn-small"
            disabled={!license.trim()}
            title={license.trim() ? "Publishes a public, permanent listing from your wallet (well under one US cent at current fees) if nobody has shared these files yet." : "Choose the licence first"}
            onClick={() => {
              setError(null);
              api()
                .setShare({ name: download.shareId!, on: true, license: license.trim() })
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
