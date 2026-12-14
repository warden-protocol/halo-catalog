import { useEffect, useState } from "react";
import type { Activity, SeedingRow, TransferSample } from "../shared/api.js";
import { HaloMark } from "./screens/Downloads.js";
import { formatRate, HISTORY_SECONDS, useTransferStats } from "./transfers.js";
import { api, formatBytes, Icon, ModelLogo, PauseSharingButton } from "./ui.js";

/**
 * The panel under the menu bar icon: what is going out and coming in right now, the last 90
 * seconds as a graph, and what is being shared. It is the app's own page in a small window
 * (opened with #tray), so it shows the same numbers as the Activity screen.
 */
export function TrayPanel() {
  const { stats, history, peakDown, peakUp } = useTransferStats();
  const [activity, setActivity] = useState<Activity | null>(null);
  useEffect(() => {
    let alive = true;
    const tick = () => api().activity().then((a) => alive && setActivity(a), () => {});
    void tick();
    const t = window.setInterval(tick, 3000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, []);
  const sharing = (activity?.seeding ?? []).filter((s) => s.state === "sharing");
  const peers = stats?.peers ?? activity?.peersTotal ?? 0;
  // Busiest first: who is connected now, then what has been sent.
  const rows = [...sharing].sort((a, b) => b.peers - a.peers || b.uploaded - a.uploaded || a.name.localeCompare(b.name)).slice(0, 3);
  const act = (what: "open" | "activity" | "quit") => void api().trayAction(what).catch(() => {});
  return (
    <div className="tray-panel" data-panel="tray">
      <header className="tray-head">
        <HaloMark />
        <div className="tray-title">
          <strong>Halo Catalog</strong>
          <span className="tray-status" data-tray-status>
            {activity === null ? "Starting…" : activity.sharingPaused ? "Sharing paused" : sharing.length === 0 ? "Not sharing" : `Sharing ${sharing.length} model${sharing.length === 1 ? "" : "s"} · ${peers} peer${peers === 1 ? "" : "s"}`}
          </span>
        </div>
        {activity && activity.seeding.length > 0 && <PauseSharingButton paused={activity.sharingPaused} iconOnly onDone={() => void api().activity().then(setActivity, () => {})} />}
      </header>

      <div className="tray-rates">
        <div className="tray-rate tray-up" title="What you are sending to other people">
          <Icon name="up" label="Upload" />
          <span>{formatRate(stats?.uploadRate ?? 0)}</span>
        </div>
        <div className="tray-rate tray-down" title="What you are downloading">
          <Icon name="down" label="Download" />
          <span>{formatRate(stats?.downloadRate ?? 0)}</span>
        </div>
      </div>

      <TrayGraph history={history} peakUp={peakUp} peakDown={peakDown} />

      <section className="tray-section">
        <div className="tray-section-head">
          <span>Sharing now</span>
          {activity && <span title="Sent to other people since the app started">{formatBytes(activity.uploadedTotal)} sent</span>}
        </div>
        {rows.length === 0 ? (
          <p className="tray-empty">{activity === null ? "…" : activity.sharingPaused ? "Paused. Nothing is being uploaded." : "Nothing is being shared. Switch a model on in My models."}</p>
        ) : (
          <ul className="tray-list">
            {rows.map((r) => (
              <TrayRow key={r.filesId ?? r.name} row={r} />
            ))}
          </ul>
        )}
        {sharing.length > rows.length && (
          <button type="button" className="tray-more" onClick={() => act("activity")}>
            and {sharing.length - rows.length} more
          </button>
        )}
      </section>

      <footer className="tray-actions">
        <button type="button" className="tray-btn tray-btn-primary" data-action="tray-open" onClick={() => act("open")}>
          Open Halo Catalog
        </button>
        <button type="button" className="tray-btn" data-action="tray-quit" onClick={() => act("quit")}>
          Quit
        </button>
      </footer>
    </div>
  );
}

function TrayRow({ row }: { row: SeedingRow }) {
  return (
    <li className="tray-row" data-tray-model={row.name}>
      <ModelLogo names={[row.name]} />
      <span className="tray-row-name" title={row.name}>
        {row.name}
      </span>
      <span className="tray-row-meta">
        {row.peers > 0 ? `${row.peers} peer${row.peers === 1 ? "" : "s"}` : row.uploaded > 0 ? formatBytes(row.uploaded) : "idle"}
      </span>
    </li>
  );
}

/** One bar a second: upload grows up from the middle line, download grows down. Each half has its own scale, named at its edge. */
function TrayGraph({ history, peakUp, peakDown }: { history: TransferSample[]; peakUp: number; peakDown: number }) {
  const W = 288;
  const H = 96;
  const MID = H / 2;
  const maxUp = Math.max(8 * 1000, peakUp, ...history.map((s) => s.up));
  const maxDown = Math.max(8 * 1000, peakDown, ...history.map((s) => s.down));
  const idle = !history.some((s) => s.up >= 1 || s.down >= 1);
  const step = W / HISTORY_SECONDS;
  const bar = Math.max(1, step - 1);
  const x = (i: number) => (HISTORY_SECONDS - history.length + i) * step;
  const h = (v: number, max: number) => (v < 1 ? 0 : Math.max(1.5, (v / max) * (MID - 6)));
  return (
    <div className="tray-graph" data-graph={idle ? "idle" : "traffic"}>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={idle ? "No traffic in the last 90 seconds" : "Upload and download speed over the last 90 seconds"}>
        {history.map((s, i) => (
          <g key={i}>
            {s.up >= 1 && <rect className="tray-bar-up" x={x(i)} width={bar} y={MID - 1 - h(s.up, maxUp)} height={h(s.up, maxUp)} rx="0.75" />}
            {s.down >= 1 && <rect className="tray-bar-down" x={x(i)} width={bar} y={MID + 1} height={h(s.down, maxDown)} rx="0.75" />}
          </g>
        ))}
        <line className="tray-mid" x1="0" x2={W} y1={MID} y2={MID} />
      </svg>
      {idle ? (
        <span className="tray-graph-idle">No traffic in the last {HISTORY_SECONDS} s</span>
      ) : (
        <>
          <span className="tray-scale tray-scale-up">{formatRate(maxUp)}</span>
          <span className="tray-scale tray-scale-down">{formatRate(maxDown)}</span>
        </>
      )}
      <div className="tray-axis">
        <span>{HISTORY_SECONDS} s ago</span>
        <span>now</span>
      </div>
    </div>
  );
}
