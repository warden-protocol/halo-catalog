import { useState, type ReactNode } from "react";
import type { DownloadStatus, PeerRow, SeedingRow } from "../../shared/api.js";
import { ReachPanel } from "../reach.js";
import { formatEta, formatRate, isActive, useDownloads } from "../transfers.js";
import { api, CopyButton, formatBytes, Icon, Notice, PauseSharingButton, Progress, SourceLogo, timeAgo, usePoll } from "../ui.js";
import { CatalogLine, DownloadControls, NetPanel, PHASE_LABEL, SOURCE_LABEL } from "./Downloads.js";

type Filter = "all" | "downloading" | "sharing" | "finished";

/**
 * A shared model's name as a person reads it: a GGUF file shared from a folder is listed under its
 * path ("gguf:/…/Model-Q4_K_M.gguf") and a repository under its folder ("repo:/…/name"); the list
 * shows the file or folder name, and the details the whole path.
 */
export function shareLabel(name: string): string {
  const m = /^(gguf|repo):(.+)$/.exec(name);
  if (!m) return name;
  const last = m[2]!.split(/[\\/]/).filter(Boolean).at(-1) ?? m[2]!;
  return m[1] === "gguf" ? last.replace(/\.gguf$/i, "") : last;
}

function peerHas(p: PeerRow): string {
  if (p.progress === 1) return "all";
  if (p.progress === null) return "–";
  return `${Math.floor(p.progress * 100)}%`;
}

type Status = { icon: "down" | "up" | "pause" | "check" | "alert"; label: string; tone: "down" | "up" | "muted" | "ok" | "err" };

function downloadStatus(d: DownloadStatus): Status {
  if (d.paused) return { icon: "pause", label: "Paused", tone: "muted" };
  if (d.resumable) return { icon: "down", label: d.resumeAt ? `Not finished · resumes ${resumesIn(d.resumeAt)}` : "Not finished", tone: "muted" };
  if (d.phase === "done") return { icon: "check", label: "Done", tone: "ok" };
  if (d.phase === "error") return d.message === "Cancelled" ? { icon: "pause", label: "Stopped", tone: "muted" } : { icon: "alert", label: "Failed", tone: "err" };
  const stalled = d.phase === "downloading" && d.updatedAt !== undefined && Date.now() - d.updatedAt > 5000;
  // Peer to peer with nobody connected after a while: it keeps looking, and says what it waits for.
  const nobody = d.source === "peers" && d.phase === "finding" && d.peers === 0 && d.startedAt !== undefined && Date.now() - d.startedAt > 30_000;
  return { icon: "down", label: stalled ? "Waiting for data" : nobody ? "Waiting for someone sharing it" : PHASE_LABEL[d.phase], tone: "down" };
}

/** "in 3 min", "in 1 h 5 min", "soon". */
function resumesIn(at: number): string {
  const s = Math.round((at - Date.now()) / 1000);
  if (s < 30) return "soon";
  if (s < 3600) return `in ${Math.max(1, Math.round(s / 60))} min`;
  return `in ${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`;
}

function shareStatus(s: SeedingRow): Status {
  if (s.state === "sharing") return { icon: "up", label: "Sharing", tone: "up" };
  if (s.state === "paused") return { icon: "pause", label: "Paused", tone: "muted" };
  if (s.state === "error") return { icon: "alert", label: "Not sharing", tone: "err" };
  return { icon: "up", label: s.state === "publishing" ? "Publishing" : s.state === "starting" || s.state === "checking" ? "Starting" : s.state, tone: "muted" };
}

const Rate = ({ v, dir }: { v: number | null; dir: "down" | "up" }) =>
  v === null ? <span className="xfer-num" /> : <span className={`xfer-num${v > 0 ? ` xfer-${dir}` : " muted"}`}>{formatRate(v)}</span>;

/**
 * One line per transfer, as in a BitTorrent client: what it is, how far along, the speeds and the
 * peers. Everything else (paths, sources, who is connected) is in the details, opened by a click.
 */
/** Where a download comes from, as a mark: "Torrent" (other people), Hugging Face, Ollama, ModelScope or a link. */
const SOURCE_SHORT: Record<NonNullable<DownloadStatus["source"]>, string> = {
  peers: "Torrent",
  huggingface: "Hugging Face",
  modelscope: "ModelScope",
  ollama: "Ollama",
  url: "Link",
};

function SourceMark({ source }: { source: DownloadStatus["source"] }) {
  if (!source) return null;
  const tip = source === "peers" ? "Peer to peer (BitTorrent), from other people sharing it" : `From ${SOURCE_LABEL[source]}`;
  return (
    <span className="xfer-src" data-source={source} title={tip}>
      {source === "peers" ? <Icon name="peers" label="Torrent" /> : source === "url" ? <Icon name="link" label="Link" /> : <SourceLogo where={source} />}
      <span className="xfer-src-label">{SOURCE_SHORT[source]}</span>
    </span>
  );
}

function XferRow({
  id,
  name,
  title,
  source,
  status,
  middle,
  down,
  up,
  peers,
  warn,
  controls,
  open,
  onToggle,
  children,
}: {
  id: string;
  name: string;
  title?: string;
  /** Downloads: where the files come from now. */
  source?: DownloadStatus["source"];
  status: Status;
  middle: ReactNode;
  down: number | null;
  up: number | null;
  peers: number | null;
  warn?: string;
  controls?: ReactNode;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  const detailsId = `xfer-${id.replace(/[^a-z0-9-]/gi, "_")}`;
  return (
    <li className={`xfer${open ? " open" : ""}`} data-xfer={id}>
      <div className="xfer-line" onClick={onToggle}>
        <span className={`xfer-icon xfer-${status.tone}`} title={status.label}>
          <Icon name={status.icon} label={status.label} />
        </span>
        <span className="xfer-who">
          <span className="xfer-name" title={title ?? name}>
            {name}
            {warn && (
              <span className="xfer-warn" title={warn}>
                <Icon name="alert" label="Needs attention" />
              </span>
            )}
          </span>
          {source && <SourceMark source={source} />}
        </span>
        <span className="xfer-middle">{middle}</span>
        <Rate v={down} dir="down" />
        <Rate v={up} dir="up" />
        <span className="xfer-num" title="Peers connected">
          {peers ?? ""}
        </span>
        <span className="xfer-controls" onClick={(e) => e.stopPropagation()}>
          {controls}
        </span>
        <button
          type="button"
          className="xfer-toggle"
          aria-expanded={open}
          aria-controls={detailsId}
          aria-label={`${open ? "Hide" : "Show"} details of ${name}`}
          onClick={(e) => {
            e.stopPropagation();
            onToggle();
          }}
        >
          <Icon name="forward" />
        </button>
      </div>
      {open && (
        <div className="xfer-details" id={detailsId}>
          {children}
        </div>
      )}
    </li>
  );
}

function Facts({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="xfer-facts">
      {items.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function DownloadDetails({ d, onOpenModels, onOpenModel, error }: { d: DownloadStatus; onOpenModels: () => void; onOpenModel?: (filesId: string) => void; error: string | null }) {
  const running = isActive(d);
  const items: [string, ReactNode][] = [];
  if (d.source) items.push(["From", d.source === "peers" ? "other people" : SOURCE_LABEL[d.source]]);
  if (d.destination) items.push(["To", <code key="to">{d.destination}</code>]);
  const eta = running && d.phase === "downloading" ? formatEta(d.etaSeconds) : "";
  if (d.total > 0) items.push(["Size", running || d.resumable ? `${formatBytes(d.downloaded)} of ${formatBytes(d.total)}${eta ? ` · ${eta}` : ""}` : formatBytes(d.total)]);
  if (d.finishedAt) items.push([d.phase === "done" ? "Finished" : "Stopped", timeAgo(Math.floor(d.finishedAt / 1000))]);
  if (d.resumable && !d.paused && d.resumeAt) items.push(["Resumes", resumesIn(d.resumeAt)]);
  if (d.phase === "done" && d.startedAt && d.finishedAt && d.finishedAt > d.startedAt && d.total > 0) items.push(["Average", formatRate(d.total / ((d.finishedAt - d.startedAt) / 1000))]);
  return (
    <>
      <Facts items={items} />
      <CatalogLine d={d} onOpenModel={onOpenModel} />
      {d.phase === "error" && d.message && d.message !== "Cancelled" && d.message !== "Paused" && <div className={d.resumable ? "small muted" : "small err"}>{d.message}</div>}
      {d.phase === "done" && d.message && <div className="small muted">{d.message}</div>}
      {d.warning && <Notice tone="warn">{d.warning}</Notice>}
      {d.note && d.phase !== "error" && <Notice tone="info">{d.note}</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      {d.phase === "done" && (d.runCommand || d.shareId) && (
        <div className="row-actions">
          {d.runCommand && <CopyButton text={d.runCommand} label="Copy run command" />}
          {d.shareId && (
            <button type="button" className="btn btn-ghost btn-small" onClick={onOpenModels}>
              Share it
            </button>
          )}
        </div>
      )}
    </>
  );
}

function ShareDetails({ s, peers }: { s: SeedingRow; peers: PeerRow[] }) {
  const items: [string, ReactNode][] = [
    ["Files", String(s.blobs)],
    ["Uploaded", formatBytes(s.uploaded)],
    ["Peers", s.peers > 0 && s.seeds !== undefined && s.downloaders !== undefined ? `${s.peers} (${s.downloaders} downloading, ${s.seeds} complete)` : String(s.peers)],
  ];
  if (s.known !== undefined && s.known > s.peers) items.push(["Seen", `${s.known} on the BitTorrent network`]);
  return (
    <>
      {shareLabel(s.name) !== s.name && <code className="xfer-path">{s.name.replace(/^(gguf|repo):/, "")}</code>}
      <Facts items={items} />
      {peers.length > 0 ? (
        <table className="peer-table" data-testid="peer-list">
          <thead>
            <tr>
              <th>Client</th>
              <th>Address</th>
              <th title="How much of the file it has">Has</th>
              <th>Sent</th>
              <th>
                <Icon name="up" label="Upload speed" />
              </th>
            </tr>
          </thead>
          <tbody>
            {peers.map((p) => (
              <tr key={p.id} className={p.connected ? "" : "peer-gone"} title={p.connected ? undefined : `Left ${timeAgo(Math.floor(p.lastSeen / 1000))}`}>
                <td>{p.halo ? "Halo Catalog" : p.client || "BitTorrent client"}</td>
                <td className="mono">{p.address}</td>
                <td>{peerHas(p)}</td>
                <td>{formatBytes(p.uploaded)}</td>
                <td>{p.connected && p.uploadSpeed > 0 ? formatRate(p.uploadSpeed) : "–"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="small muted">Nobody connected right now.</p>
      )}
    </>
  );
}

/** A download's line: its progress bar while it runs, its state after. */
function downloadMiddle(d: DownloadStatus, status: Status): ReactNode {
  if (isActive(d) || d.resumable || d.paused) {
    const pct = d.total > 0 ? Math.min(100, (d.downloaded / d.total) * 100) : 0;
    return (
      <span className="xfer-progress" title={status.label}>
        <Progress value={d.downloaded} total={d.total || 1} />
        <span className="xfer-pct">{d.total > 0 ? `${pct.toFixed(pct < 10 ? 1 : 0)}%` : ""}</span>
      </span>
    );
  }
  return <span className={`small ${status.tone === "err" ? "err" : "muted"}`}>{d.total > 0 ? `${status.label} · ${formatBytes(d.total)}` : status.label}</span>;
}

/**
 * Everything moving on this machine in one place: the speed graph, then one list of what is
 * downloading, being shared or finished, a line each. A click opens the details.
 */
export function ActivityScreen({ onOpenModels, onOpenModel }: { onOpenModels: () => void; onOpenModel?: (filesId: string) => void }) {
  const { data, error, reload } = usePoll(() => api().activity(), 5000);
  const { list, clear } = useDownloads();
  const [filter, setFilter] = useState<Filter>("all");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [rowErrors, setRowErrors] = useState<Record<string, string | null>>({});
  const toggle = (id: string) =>
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  const active = list.filter(isActive);
  // Stopped before the end, with data on disk: listed with the downloads until resumed or cancelled.
  const unfinished = list.filter((d) => !isActive(d) && d.resumable);
  const finished = list.filter((d) => !isActive(d) && !d.resumable);
  const downloading = [...active, ...unfinished];
  const totalLeft = downloading.reduce((n, d) => n + Math.max(0, d.total - d.downloaded), 0);
  const seeding = data?.seeding ?? [];
  const peers = data?.peers ?? [];
  // A shared model can also be downloading (another file of it, or a resume): its speed comes from the download list.
  const downSpeed = (filesId: string | null) => {
    const ds = filesId ? active.filter((d) => d.filesId === filesId && d.phase === "downloading") : [];
    return ds.length > 0 ? ds.reduce((n, d) => n + (d.speed ?? 0), 0) : null;
  };
  const checks = data?.spotChecks;
  const checked = checks ? checks.passed + checks.missed : 0;
  const reachable = data?.reach.state === "reachable";

  const downloadRow = (d: DownloadStatus) => {
    const status = downloadStatus(d);
    const running = isActive(d);
    return (
      <XferRow
        key={`dl:${d.filesId}`}
        id={`dl:${d.filesId}`}
        name={d.name}
        source={d.source}
        status={status}
        middle={downloadMiddle(d, status)}
        down={running && d.phase === "downloading" ? (d.speed ?? 0) : null}
        up={null}
        peers={running && d.source === "peers" ? d.peers : null}
        warn={d.warning}
        controls={<DownloadControls d={d} onError={(m) => setRowErrors((e) => ({ ...e, [d.filesId]: m }))} />}
        open={open.has(`dl:${d.filesId}`)}
        onToggle={() => toggle(`dl:${d.filesId}`)}
      >
        <DownloadDetails d={d} onOpenModels={onOpenModels} onOpenModel={onOpenModel} error={rowErrors[d.filesId] ?? null} />
      </XferRow>
    );
  };
  const shareRow = (s: SeedingRow) => {
    const status = shareStatus(s);
    const label = shareLabel(s.name);
    return (
      <XferRow
        key={`share:${s.name}`}
        id={`share:${s.name}`}
        name={label}
        title={s.name}
        status={status}
        middle={<span className="small muted">{s.uploaded > 0 ? `${formatBytes(s.uploaded)} sent` : status.label}</span>}
        down={downSpeed(s.filesId)}
        up={s.state === "sharing" ? (s.uploadSpeed ?? 0) : null}
        peers={s.state === "sharing" ? s.peers : null}
        open={open.has(`share:${s.name}`)}
        onToggle={() => toggle(`share:${s.name}`)}
      >
        <ShareDetails s={s} peers={peers.filter((p) => p.model === s.name)} />
      </XferRow>
    );
  };

  const counts: Record<Filter, number> = { all: downloading.length + seeding.length + finished.length, downloading: downloading.length, sharing: seeding.length, finished: finished.length };
  const FILTERS: [Filter, string][] = [
    ["all", "All"],
    ["downloading", "Downloads"],
    ["sharing", "Sharing"],
    ["finished", "Finished"],
  ];
  const show = (f: Filter) => filter === "all" || filter === f;
  const empty =
    counts[filter] === 0
      ? filter === "downloading"
        ? "Nothing downloading."
        : filter === "sharing"
          ? "Not sharing anything yet. Switch a model on in My models."
          : filter === "finished"
            ? "Nothing finished this session."
            : "Nothing downloading or shared yet."
      : null;

  return (
    <section className="screen" id="activity">
      <header className="screen-head">
        <div className="head-line">
          <h2>Activity</h2>
          {reachable && data && (
            <span className="reach-ok small" data-reach="reachable" title={`Other people can connect to you at ${data.reach.publicIp}:${data.reach.port}${data.reach.routerOpened ? " (your router opened the port)" : ""}`}>
              <span className="dot dot-ok" /> Reachable
            </span>
          )}
        </div>
      </header>
      {error && <Notice tone="error">{error}</Notice>}
      {data?.indexerErrors.map((e) => (
        <Notice key={e} tone="warn">
          {e}
        </Notice>
      ))}
      {data && !reachable && (seeding.some((s) => s.state === "sharing") || data.reach.state === "blocked") && <ReachPanel reach={data.reach} />}
      {data?.notCounted && (
        <Notice tone="warn">
          <span data-not-counted>{data.notCounted}</span>
        </Notice>
      )}

      <NetPanel active={active.length} stopped={unfinished.length} totalLeft={totalLeft} />

      <div className="section-row xfer-bar">
        <div className="segmented xfer-filters" role="radiogroup" aria-label="Show">
          {FILTERS.map(([f, label]) => (
            <button key={f} type="button" role="radio" aria-checked={filter === f} className={filter === f ? "on" : ""} data-filter={f} data-section={f === "all" ? undefined : f} onClick={() => setFilter(f)}>
              {label}
              {counts[f] > 0 && <span className="xfer-count">{counts[f]}</span>}
            </button>
          ))}
        </div>
        <span className="xfer-bar-actions">
          {filter === "finished" && finished.length > 0 && (
            <button type="button" className="btn btn-ghost btn-small" onClick={clear}>
              Clear
            </button>
          )}
          {data && seeding.length > 0 && <PauseSharingButton paused={data.sharingPaused} onDone={reload} />}
        </span>
      </div>

      {empty ? (
        <p className="muted small xfer-empty">{empty}</p>
      ) : (
        <div className="xfer-table">
          <div className="xfer-head" aria-hidden="true">
            <span />
            <span>Name</span>
            <span>Progress</span>
            <span className="xfer-num">
              <Icon name="down" />
            </span>
            <span className="xfer-num">
              <Icon name="up" />
            </span>
            <span className="xfer-num">Peers</span>
            <span />
            <span />
          </div>
          <ul className="xfer-list">
            {show("downloading") && downloading.map(downloadRow)}
            {show("sharing") && seeding.map(shareRow)}
            {show("finished") && finished.map(downloadRow)}
          </ul>
        </div>
      )}

      <details className="xfer-fold" data-section="spot-checks">
        <summary title="Now and then the network asks for a random piece of a model you share. Answering shows you really have it.">
          Spot checks{checked > 0 ? ` · ${checks!.passed} of ${checked} passed` : " · none yet"}
        </summary>
        {data && data.challenges.length === 0 && <p className="muted small">They start a few minutes after you begin sharing.</p>}
        <ul className="list compact">
          {data?.challenges.map((c, i) => (
            <li key={`${c.infohash}-${c.at}-${i}`} className="row">
              <span className={c.ok ? "ok" : "err"}>{c.ok ? "Passed" : "Missed"}</span>
              <span className="muted small">
                {timeAgo(c.at)} · {c.ms} ms{c.error ? ` · ${c.error}` : ""}
              </span>
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}
