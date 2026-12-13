import { useEffect, useRef, useState } from "react";
import type { DownloadStatus, TransferStats } from "../shared/api.js";
import { api } from "./ui.js";

/** Every download this session, kept up to date from the main process (survives switching screens). */
export function useDownloads(): { list: DownloadStatus[]; clear: () => void } {
  const [byId, setById] = useState<Record<string, DownloadStatus>>({});
  useEffect(() => {
    let alive = true;
    void api()
      .downloads()
      .then((all) => alive && setById((prev) => ({ ...Object.fromEntries(all.map((d) => [d.filesId, d])), ...prev })));
    const off = api().onDownload((d) => setById((prev) => ({ ...prev, [d.filesId]: d })));
    return () => {
      alive = false;
      off();
    };
  }, []);
  const list = Object.values(byId).sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  return {
    list,
    clear: () =>
      void api()
        .clearDownloads()
        .then((all) => setById(Object.fromEntries(all.map((d) => [d.filesId, d])))),
  };
}

export const HISTORY_SECONDS = 90;

export interface TransferSample {
  down: number;
  up: number;
}

/** Network totals polled once a second, with the last 90 seconds for the graph. */
export function useTransferStats(): { stats: TransferStats | null; history: TransferSample[]; peakDown: number; peakUp: number } {
  const [stats, setStats] = useState<TransferStats | null>(null);
  const history = useRef<TransferSample[]>([]);
  const peaks = useRef({ down: 0, up: 0 });
  useEffect(() => {
    let alive = true;
    const tick = () =>
      api()
        .transferStats()
        .then((s) => {
          if (!alive) return;
          history.current = [...history.current, { down: s.downloadRate, up: s.uploadRate }].slice(-HISTORY_SECONDS);
          peaks.current = { down: Math.max(peaks.current.down, s.downloadRate), up: Math.max(peaks.current.up, s.uploadRate) };
          setStats(s);
        }, () => {});
    void tick();
    const t = window.setInterval(tick, 1000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, []);
  return { stats, history: history.current, peakDown: peaks.current.down, peakUp: peaks.current.up };
}

/** Decimal units (1 MB/s = 1,000,000 bytes/s), the same as the speed limit settings. */
export function formatRate(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond < 1) return "0 B/s";
  const units = ["B/s", "KB/s", "MB/s", "GB/s"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytesPerSecond) / Math.log(1000)));
  const v = bytesPerSecond / 1000 ** i;
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

export function formatEta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "";
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))} s left`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min left`;
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return `${h} h ${m} min left`;
}

export function isActive(d: DownloadStatus): boolean {
  return d.phase !== "done" && d.phase !== "error";
}
