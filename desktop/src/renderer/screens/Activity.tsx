import type { PeerRow } from "../../shared/api.js";
import { ReachPanel } from "../reach.js";
import { formatRate, isActive, useDownloads } from "../transfers.js";
import { api, formatBytes, Icon, Notice, PauseSharingButton, timeAgo, usePoll, thisDevice } from "../ui.js";
import { DownloadRow, NetPanel } from "./Downloads.js";

function peerDoing(p: PeerRow): string {
  if (p.progress === 1) return "has the whole file";
  if (p.progress === null) return p.connected ? "connected" : "was connected";
  return `${p.connected ? "downloading" : "downloaded"}, has ${Math.floor(p.progress * 100)}%`;
}

/** Upload and download speed for one shared model, the same marks as the sidebar meter. Null hides a direction. */
function ShareSpeeds({ up, down }: { up: number | null; down: number | null }) {
  if (up === null && down === null) return null;
  return (
    <span className="share-speeds" title="Speed for this model right now">
      {down !== null && (
        <span className={down > 0 ? "" : "muted"}>
          <span className="net-dot net-dot-down" aria-hidden="true" /><Icon name="down" label="Download" /> {formatRate(down)}
        </span>
      )}
      {up !== null && (
        <span className={up > 0 ? "" : "muted"}>
          <span className="net-dot net-dot-up" aria-hidden="true" /><Icon name="up" label="Upload" /> {formatRate(up)}
        </span>
      )}
    </span>
  );
}

/**
 * Everything moving on this machine in one place: the speed graph, what is downloading, what is
 * being shared, what finished, and how the spot checks went.
 */
export function ActivityScreen({ onOpenModels, onOpenModel }: { onOpenModels: () => void; onOpenModel?: (filesId: string) => void }) {
  const { data, error, reload } = usePoll(() => api().activity(), 5000);
  const { list, clear } = useDownloads();
  const active = list.filter(isActive);
  // Stopped before the end, with data on disk: listed apart until resumed or removed.
  const unfinished = list.filter((d) => !isActive(d) && d.resumable);
  const finished = list.filter((d) => !isActive(d) && !d.resumable);
  const totalLeft = active.reduce((n, d) => n + Math.max(0, d.total - d.downloaded), 0);
  const sharing = data?.seeding.filter((s) => s.state === "sharing").length ?? 0;
  const peers = data?.peers ?? [];
  const connected = peers.filter((p) => p.connected);
  // A shared model can also be downloading (another file of it, or a resume): its speed comes from the download list.
  const downSpeed = (filesId: string | null) => {
    const ds = filesId ? active.filter((d) => d.filesId === filesId && d.phase === "downloading") : [];
    return ds.length > 0 ? ds.reduce((n, d) => n + (d.speed ?? 0), 0) : null;
  };
  const checks = data?.spotChecks;
  const checked = checks ? checks.passed + checks.missed : 0;
  return (
    <section className="screen" id="activity">
      <header className="screen-head">
        <div>
          <h2>Activity</h2>
          <p className="sub">What {thisDevice} is downloading and sharing right now. Downloads keep going while you use the rest of the app.</p>
        </div>
      </header>
      {error && <Notice tone="error">{error}</Notice>}
      {data?.indexerErrors.map((e) => (
        <Notice key={e} tone="warn">
          {e}
        </Notice>
      ))}
      {data && (sharing > 0 || data.reach.state === "blocked") && <ReachPanel reach={data.reach} />}
      {data?.notCounted && (
        <Notice tone="warn">
          <span data-not-counted>{data.notCounted}</span>
        </Notice>
      )}

      <NetPanel active={active.length} totalLeft={totalLeft} />

      <h3 className="section-title" data-section="downloading">
        Downloading{active.length > 0 ? ` · ${active.length}` : ""}
      </h3>
      {active.length === 0 && <p className="muted small">Nothing downloading. Get a model from Hugging Face, the Ollama library or other people and it shows up here.</p>}
      <ul className="list">
        {active.map((d) => (
          <DownloadRow key={d.filesId} d={d} onOpenModel={onOpenModel} />
        ))}
      </ul>

      {unfinished.length > 0 && (
        <>
          <h3 className="section-title" data-section="unfinished">
            Unfinished · {unfinished.length}
          </h3>
          <p className="muted small">These stopped before the end. Resume carries on from what is already downloaded; Cancel deletes it.</p>
          <ul className="list">
            {unfinished.map((d) => (
              <DownloadRow key={d.filesId} d={d} onOpenModel={onOpenModel} />
            ))}
          </ul>
        </>
      )}

      <div className="section-row">
        <h3 className="section-title" data-section="sharing">
          Sharing{data?.sharingPaused ? " · paused" : sharing > 0 ? ` · ${sharing} model${sharing === 1 ? "" : "s"}` : ""}
        </h3>
        {data && data.seeding.length > 0 && <PauseSharingButton paused={data.sharingPaused} onDone={reload} />}
      </div>
      {data?.sharingPaused && <p className="muted small">Nothing is being uploaded. Your models stay switched on and start again when you resume.</p>}
      {data && data.seeding.length === 0 && <p className="muted small">Not sharing anything yet. Switch on a model in My models.</p>}
      <ul className="list">
        {data?.seeding.map((s) => (
          <li key={s.name} className="row">
            <div className="row-main">
              <div className="row-title">
                <span className="model-name">{s.name}</span>
                <span className={`pill ${s.state === "sharing" ? "pill-teal" : ""}`}>{s.state === "sharing" ? "Sharing" : s.state === "paused" ? "Paused" : s.state}</span>
                <ShareSpeeds up={s.state === "sharing" ? (s.uploadSpeed ?? 0) : null} down={downSpeed(s.filesId)} />
              </div>
              <div className="row-sub muted">
                {s.blobs} file{s.blobs === 1 ? "" : "s"} · {formatBytes(s.uploaded)} uploaded · {s.peers} peer{s.peers === 1 ? "" : "s"} connected
                {s.peers > 0 && s.seeds !== undefined && s.downloaders !== undefined ? ` (${s.downloaders} downloading, ${s.seeds} with the whole file)` : ""}
                {s.known !== undefined && s.known > s.peers ? ` · ${s.known} seen on the BitTorrent network` : ""}
              </div>
            </div>
          </li>
        ))}
      </ul>

      <h3 className="section-title" data-section="peers">
        Peers{connected.length > 0 ? ` · ${connected.length} connected` : ""}
      </h3>
      <p className="muted small">
        Everyone connected for the models you share, whatever BitTorrent program they use: Halo Catalog or any other. Addresses are shortened here
        and never sent anywhere.
      </p>
      {peers.length === 0 && <p className="muted small">Nobody connected right now.</p>}
      {peers.length > 0 && (
        <ul className="list peer-list" data-testid="peer-list">
          {peers.map((p) => (
            <li key={p.id} className={`row peer-row ${p.connected ? "" : "peer-gone"}`}>
              <div className="row-main">
                <div className="row-title">
                  <span className="peer-client">{p.halo ? "Halo Catalog" : p.client || "BitTorrent client"}</span>
                  <span className="muted small mono">{p.address}</span>
                </div>
                <div className="row-sub muted small">
                  {p.model} · {peerDoing(p)} · {formatBytes(p.uploaded)} sent
                  {p.connected && p.uploadSpeed > 0 ? ` · ${formatBytes(p.uploadSpeed)}/s` : ""}
                  {!p.connected ? ` · left ${timeAgo(Math.floor(p.lastSeen / 1000))}` : ""}
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      <div className="section-row">
        <h3 className="section-title" data-section="finished">
          Finished downloads
        </h3>
        {finished.length > 0 && (
          <button type="button" className="btn btn-ghost btn-small" onClick={clear}>
            Clear list
          </button>
        )}
      </div>
      {finished.length === 0 && <p className="muted small">Completed and stopped downloads from this session appear here.</p>}
      <ul className="list">
        {finished.map((d) => (
          <DownloadRow key={d.filesId} d={d} onOpenModels={onOpenModels} onOpenModel={onOpenModel} />
        ))}
      </ul>

      <h3 className="section-title" data-section="spot-checks">
        Spot checks{checked > 0 ? ` · ${checks!.passed} of ${checked} passed` : ""}
      </h3>
      <p className="muted small">Now and then the network asks you for a random piece of a model you share. Answering shows you really have it, so you count as a seeder.</p>
      {data && data.challenges.length === 0 && <p className="muted small">None yet. They start a few minutes after you begin sharing.</p>}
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
    </section>
  );
}
