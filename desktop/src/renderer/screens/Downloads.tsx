import { useState } from "react";
import type { DownloadStatus } from "../../shared/api.js";
import { formatEta, formatRate, HISTORY_SECONDS, isActive, type TransferSample, useTransferStats } from "../transfers.js";
import { api, CopyButton, Empty, errorText, formatBytes, Icon, Notice, Progress, timeAgo } from "../ui.js";

export const SOURCE_LABEL: Record<NonNullable<DownloadStatus["source"]>, string> = {
  peers: "From other people",
  huggingface: "Hugging Face",
  modelscope: "ModelScope",
  ollama: "Ollama library",
  url: "Direct link",
};

export const PHASE_LABEL: Record<DownloadStatus["phase"], string> = {
  queued: "Queued",
  finding: "Finding peers",
  downloading: "Downloading",
  verifying: "Checking files",
  installing: "Checking and installing",
  done: "Done",
  error: "Stopped",
};

/** Download and upload speed now, the totals, and the last 90 seconds as a graph. */
export function NetPanel({ active, stopped = 0, totalLeft }: { active: number; stopped?: number; totalLeft: number }) {
  const { stats, history, peakDown, peakUp } = useTransferStats();
  return (
    <div className="net-panel">
      <div className="net-figures">
        <div className="net-figure">
          <span className="net-label">
            <span className="net-dot net-dot-down" aria-hidden="true" />
            Download
          </span>
          <span className="net-value">{formatRate(stats?.downloadRate ?? 0)}</span>
          <span className="net-meta">
            peak {formatRate(peakDown)}
            {stats?.downloadLimit ? ` · limit ${formatRate(stats.downloadLimit)}` : ""}
          </span>
        </div>
        <div className="net-figure">
          <span className="net-label">
            <span className="net-dot net-dot-up" aria-hidden="true" />
            Upload
          </span>
          <span className="net-value">{formatRate(stats?.uploadRate ?? 0)}</span>
          <span className="net-meta">
            peak {formatRate(peakUp)}
            {stats?.uploadLimit ? ` · limit ${formatRate(stats.uploadLimit)}` : ""}
          </span>
        </div>
        <div className="net-figure">
          <span className="net-label">Shared in total</span>
          <span className="net-value">{formatBytes(stats?.uploadedTotal ?? 0)}</span>
          <span className="net-meta">
            {stats?.peers ?? 0} peer{stats?.peers === 1 ? "" : "s"} connected
          </span>
        </div>
        <div className="net-figure">
          <span className="net-label">Left to download</span>
          <span className="net-value">{formatBytes(totalLeft)}</span>
          <span className="net-meta">
            {active} running{stopped > 0 ? ` · ${stopped} not finished` : ""}
          </span>
        </div>
      </div>
      <NetGraph history={history} />
    </div>
  );
}

/**
 * Pause, resume and cancel for one download, as icons. Pause keeps what was downloaded; Cancel
 * stops it, deletes that and drops it from the list. Nothing shows for a download that is finished
 * or can't be stopped.
 */
export function DownloadControls({ d, onError }: { d: DownloadStatus; onError?: (message: string | null) => void }) {
  const [busy, setBusy] = useState<"pause" | "resume" | "cancel" | null>(null);
  const run = (what: "pause" | "resume" | "cancel", call: () => Promise<unknown>) => {
    setBusy(what);
    onError?.(null);
    call()
      .catch((e) => onError?.(errorText(e)))
      .finally(() => setBusy(null));
  };
  const running = isActive(d) && d.cancellable;
  if (!running && !d.resumable) return null;
  return (
    <span className="dl-controls" data-download-controls={d.filesId}>
      {running && (
        <button type="button" className="icon-btn" data-action="pause-download" aria-label={`Pause ${d.name}`} title="Pause: keeps what was downloaded" disabled={busy !== null} onClick={() => run("pause", () => api().pauseDownload(d.filesId))}>
          <Icon name="pause" />
        </button>
      )}
      {d.resumable && (
        <button type="button" className="icon-btn" data-action="resume" aria-label={`Resume ${d.name}`} title="Resume from where it stopped" disabled={busy !== null} onClick={() => run("resume", () => api().resumeDownload(d.filesId))}>
          <Icon name="play" />
        </button>
      )}
      <button
        type="button"
        className="icon-btn icon-btn-danger"
        data-action="cancel-download"
        aria-label={`Cancel ${d.name}`}
        title="Cancel: stops it and deletes what was downloaded so far"
        disabled={busy !== null}
        onClick={() => run("cancel", () => api().cancelDownload(d.filesId))}
      >
        <Icon name="close" />
      </button>
    </span>
  );
}

export function DownloadRow({
  d,
  onOpenModels,
  onOpenModel,
}: {
  d: DownloadStatus;
  onOpenModels?: () => void;
  onOpenModel?: (filesId: string) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const running = isActive(d);
  const pct = d.total > 0 ? Math.min(100, (d.downloaded / d.total) * 100) : 0;
  const stalled = running && d.phase === "downloading" && d.updatedAt !== undefined && Date.now() - d.updatedAt > 5000;
  const details: string[] = [];
  if (running) {
    details.push(d.total > 0 ? `${formatBytes(d.downloaded)} of ${formatBytes(d.total)}` : formatBytes(d.downloaded));
    if (d.phase === "downloading") details.push(stalled ? "waiting for data" : formatRate(d.speed ?? 0));
    const eta = d.phase === "downloading" && !stalled ? formatEta(d.etaSeconds) : "";
    if (eta) details.push(eta);
    if (d.source === "peers") details.push(`${d.peers} peer${d.peers === 1 ? "" : "s"}`);
  } else {
    if (d.resumable && d.total > 0) details.push(`${formatBytes(d.downloaded)} of ${formatBytes(d.total)} downloaded`);
    else if (d.total > 0) details.push(formatBytes(d.phase === "done" ? d.total : d.downloaded));
    if (d.finishedAt) details.push(timeAgo(Math.floor(d.finishedAt / 1000)));
    if (d.phase === "done" && d.startedAt && d.finishedAt && d.finishedAt > d.startedAt && d.total > 0) {
      details.push(`avg ${formatRate(d.total / ((d.finishedAt - d.startedAt) / 1000))}`);
    }
  }
  return (
    <li className="row download-row">
      <div className="row-main">
        <div className="row-title">
          <span className="model-name">{d.name}</span>
          {d.source && <span className="pill">{SOURCE_LABEL[d.source]}</span>}
          <span className={`pill ${d.phase === "done" ? "pill-teal" : ""} ${d.phase === "error" && !d.resumable ? "pill-err" : ""}`}>{d.paused ? "Paused" : d.resumable ? "Not finished" : PHASE_LABEL[d.phase]}</span>
        </div>
        {running && (
          <div className="download-bar">
            <Progress value={d.downloaded} total={d.total || 1} />
            <span className="download-pct">{d.total > 0 ? `${pct.toFixed(pct < 10 ? 1 : 0)}%` : ""}</span>
          </div>
        )}
        <div className="row-sub muted">
          {details.join(" · ")}
          {d.destination ? ` · to ${d.destination}` : ""}
        </div>
        <CatalogLine d={d} onOpenModel={onOpenModel} />
        {d.phase === "error" && d.message && d.message !== "Cancelled" && d.message !== "Paused" && <div className={d.resumable ? "small muted" : "small err"}>{d.message}</div>}
        {d.phase === "done" && d.message && <div className="small muted">{d.message}</div>}
        {d.warning && <Notice tone="warn">{d.warning}</Notice>}
        {d.note && d.phase !== "error" && <Notice tone="info">{d.note}</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
      </div>
      <div className="row-actions">
        <DownloadControls d={d} onError={setError} />
        {d.phase === "done" && d.runCommand && <CopyButton text={d.runCommand} label="Copy run command" />}
        {d.phase === "done" && d.shareId && onOpenModels && (
          <button type="button" className="btn btn-ghost btn-small" onClick={onOpenModels}>
            Share it
          </button>
        )}
      </div>
    </li>
  );
}

/**
 * Is this download in the catalog, and is anyone sharing it now? In words: a download from a
 * source may be new to the catalog, or listed with nobody sharing it any more.
 */
export function catalogText(d: Pick<DownloadStatus, "catalog" | "source" | "phase" | "name">): { text: string; on: boolean } | null {
  const c = d.catalog;
  if (!c || c.state === "unknown") return null;
  const done = d.phase === "done";
  if (c.state === "unlisted") {
    if (d.source === "peers") return null;
    if (d.phase === "error") return { text: "Not in the catalog yet.", on: false };
    return { text: done ? "Not in the catalog yet. Share it to be the first." : "Not in the catalog yet. You can be the first to share it when it finishes.", on: false };
  }
  const as = c.name && c.name !== d.name ? ` as ${c.name}` : "";
  if (c.seeders === undefined) return { text: `In the catalog${as}`, on: false };
  if (c.seeders > 0) return { text: `In the catalog${as} · ${c.seeders} ${c.seeders === 1 ? "person is" : "people are"} sharing it now`, on: true };
  const claimed = c.claimedSeeders ?? 0;
  if (claimed > 0) return { text: `In the catalog${as} · ${claimed} ${claimed === 1 ? "person says they are" : "people say they are"} sharing it (not checked yet)`, on: false };
  const ask = d.source === "peers" || d.phase === "error" ? "" : done ? " Share it to make it available again." : " Share it when it finishes to make it available again.";
  return { text: `In the catalog${as}, but nobody is sharing it right now.${ask}`, on: false };
}

/** The Halo mark, small, in front of a line that is about the Halo catalog. */
export function HaloMark() {
  return <img className="halo-inline" src="./assets/halo-mark.svg" alt="" aria-hidden="true" />;
}

export function CatalogLine({ d, onOpenModel }: { d: DownloadStatus; onOpenModel?: (filesId: string) => void }) {
  const t = catalogText(d);
  if (!t) return null;
  const id = d.catalog?.state === "listed" ? d.catalog.filesId : undefined;
  return (
    <div className="download-catalog small" data-catalog={d.catalog?.state}>
      {d.catalog?.state === "listed" && <HaloMark />}
      <span className={t.on ? "seeders-on" : "muted"}>{t.text}</span>
      {id && onOpenModel && d.source !== "peers" && (
        <button type="button" className="link" onClick={() => onOpenModel(id)}>
          See it in the catalog
        </button>
      )}
    </div>
  );
}

/** Download and upload speed over the last 90 seconds, Steam style. Calm when nothing moves. */
export function NetGraph({ history }: { history: TransferSample[] }) {
  const W = 600;
  const H = 96;
  const BASE = H - 4;
  const peak = Math.max(0, ...history.map((s) => Math.max(s.down, s.up)));
  const idle = peak < 1;
  const max = Math.max(64 * 1000, peak);
  const x = (i: number) => (W * (HISTORY_SECONDS - history.length + i)) / (HISTORY_SECONDS - 1);
  const y = (v: number) => BASE - (v / max) * (H - 12);
  return (
    <div className={`net-graph${idle ? " idle" : ""}`} data-graph={idle ? "idle" : "traffic"}>
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={idle ? "No traffic in the last 90 seconds" : "Download and upload speed over the last 90 seconds"}>
        {!idle && [0.25, 0.5, 0.75].map((f) => <line key={f} className="net-grid" x1="0" x2={W} y1={H * f} y2={H * f} />)}
        <line className="net-baseline" x1="0" x2={W} y1={BASE} y2={BASE} />
        {!idle && (
          <>
            {trafficRuns(history, "down").map((run) => (
              <path key={`a${run[0]}`} className="net-area" d={`${linePath(run, history, "down", x, y)} L${x(run.at(-1)!).toFixed(1)},${BASE} L${x(run[0]!).toFixed(1)},${BASE} Z`} />
            ))}
            {trafficRuns(history, "down").map((run) => (
              <path key={`d${run[0]}`} className="net-line-down" d={linePath(run, history, "down", x, y)} />
            ))}
            {trafficRuns(history, "up").map((run) => (
              <path key={`u${run[0]}`} className="net-line-up" d={linePath(run, history, "up", x, y)} />
            ))}
          </>
        )}
      </svg>
      {idle && <div className="net-idle small muted">No traffic in the last {HISTORY_SECONDS} s</div>}
      <div className="net-axis small muted">
        <span>{HISTORY_SECONDS} s ago</span>
        {!idle && <span>top {formatRate(max)}</span>}
        <span>now</span>
      </div>
    </div>
  );
}

/**
 * Index runs where something moved, so idle stretches draw no coloured line along the floor. A run
 * keeps one zero sample on each side, so a burst rises from and falls back to the baseline.
 */
export function trafficRuns(history: TransferSample[], key: "down" | "up"): number[][] {
  const runs: number[][] = [];
  let run: number[] = [];
  for (let i = 0; i < history.length; i++) {
    const moving = history[i]![key] > 0;
    const edge = (history[i - 1]?.[key] ?? 0) > 0 || (history[i + 1]?.[key] ?? 0) > 0;
    if (moving || edge) run.push(i);
    else if (run.length) {
      runs.push(run);
      run = [];
    }
  }
  if (run.length) runs.push(run);
  // A lone point can't make a line.
  return runs.filter((r) => r.length > 1);
}

function linePath(run: number[], history: TransferSample[], key: "down" | "up", x: (i: number) => number, y: (v: number) => number): string {
  return run.map((i, n) => `${n === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(history[i]![key]).toFixed(1)}`).join(" ");
}

