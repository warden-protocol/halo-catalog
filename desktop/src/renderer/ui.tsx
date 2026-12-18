import { useEffect, useRef, useState, type ReactNode } from "react";
import type { HaloModelsApi } from "../shared/api.js";
import { modelBrand, sourceBrand, type Brand } from "../shared/brands.js";

declare global {
  interface Window {
    haloModels: HaloModelsApi;
  }
}

export const api = (): HaloModelsApi => window.haloModels;

// Set when the interface is built for the server (Docker): the same screens, reached from a
// browser. The build also rewrites "this Mac" to "this server" in the screens' text (scripts/build.cjs).
declare const __HALO_SERVER__: boolean | undefined;
export const ON_SERVER = typeof __HALO_SERVER__ !== "undefined" && __HALO_SERVER__ === true;

/** The desktop app running on Windows (the same screens name Mac and Windows things differently). */
export const ON_WINDOWS = !ON_SERVER && typeof navigator !== "undefined" && /^Win/i.test(navigator.platform);

/** Windows and the server show release notices only. The main process enforces this too. */
export const CAN_INSTALL_UPDATES = !ON_SERVER && typeof navigator !== "undefined" && /^Mac/i.test(navigator.platform);

/** How the screens name the machine they run on: "this Mac", "this PC" or "this server". */
export const thisDevice = ON_SERVER ? "this server" : ON_WINDOWS ? "this PC" : "this Mac";
export const ThisDevice = thisDevice.charAt(0).toUpperCase() + thisDevice.slice(1);
/** How a sealed secret is kept (Electron's safeStorage), finishing "It's …". On Windows that's DPAPI, which reads as "sent to Microsoft" if named after the account. */
export const secretKept = ON_SERVER ? "sealed with this server's password" : ON_WINDOWS ? "stored encrypted on this PC" : "kept in your keychain";
/** The tools that run full (safetensors) models here: MLX is Apple silicon only. */
export const fullModelTools = ON_WINDOWS ? "transformers and vLLM" : "transformers, MLX and vLLM";

/** A path as people read it: the home folder as ~ (macOS, Linux and Windows). */
export function tildePath(p: string): string {
  return p.replace(/^(\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=$|[\\/])/i, "~");
}

/** A long path cut in the middle so it fits on one line: "~/…/org/model". The whole path is in its tooltip. */
export function shortPath(p: string): string {
  const t = tildePath(p);
  const sep = t.includes("\\") && !t.includes("/") ? "\\" : "/";
  const parts = t.split(sep);
  // parts[0] is "~", a drive ("C:") or "" (an absolute Unix path).
  if (parts.length <= 4) return t;
  return [parts[0], "…", ...parts.slice(-2)].join(sep);
}

/** A folder or file path on one line, shortened; the whole path is in its tooltip. */
export function PathText({ path }: { path: string }) {
  return (
    <code className="path" title={path}>
      {shortPath(path)}
    </code>
  );
}
/** Where the app keeps running when its window is closed. */
export const trayName = ON_WINDOWS ? "the taskbar's notification area" : "the menu bar";
/** The file browser. */
export const fileBrowser = ON_WINDOWS ? "File Explorer" : "Finder";
/** The shortcut key shown in hints: ⌘ on a Mac, Ctrl+ elsewhere. */
export const shortcutKey = ON_WINDOWS ? "Ctrl+" : "⌘";

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / 1024 ** i;
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[i]}`;
}

export function shortAddress(a: string): string {
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

export function timeAgo(unixSeconds: number | null): string {
  if (!unixSeconds) return "";
  const s = Math.max(0, Math.floor(Date.now() / 1000 - unixSeconds));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

export function errorText(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  // Electron prefixes errors thrown in main with the channel; testers don't need that.
  return msg.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number>();
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      className="btn btn-ghost btn-small"
      onClick={async () => {
        await api().copy(text);
        setCopied(true);
        window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1600);
      }}
    >
      {copied ? "Copied" : label}
    </button>
  );
}

export function Toggle({ on, busy, disabled, onChange, label }: { on: boolean; busy?: boolean; disabled?: boolean; onChange: (on: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      className={`toggle${on ? " on" : ""}${busy ? " busy" : ""}`}
      disabled={disabled}
      onClick={() => onChange(!on)}
    >
      <span className="knob" />
    </button>
  );
}

export function Notice({ tone = "info", children }: { tone?: "info" | "warn" | "error" | "ok"; children: ReactNode }) {
  // One wrapper so text and inline links flow as a sentence, not as separate flex items.
  return (
    <div className={`notice notice-${tone}`}>
      <span>{children}</span>
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-ring" aria-hidden="true" />
      <h3>{title}</h3>
      {children ? <p>{children}</p> : null}
    </div>
  );
}

export function Progress({ value, total }: { value: number; total: number }) {
  const pct = total > 0 ? Math.min(100, (value / total) * 100) : 0;
  return (
    <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)}>
      {/* scaleX instead of width: no layout work on every progress tick */}
      <div className="progress-fill" style={{ transform: `scaleX(${pct / 100})` }} />
    </div>
  );
}

const ICON_PATHS = {
  back: ["M14.5 6l-6 6 6 6"],
  forward: ["M9.5 6l6 6-6 6"],
  down: ["M12 5v14", "M6.5 13.5L12 19l5.5-5.5"],
  up: ["M12 19V5", "M6.5 10.5L12 5l5.5 5.5"],
  heart: ["M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10z"],
  pause: ["M9 5.5v13", "M15 5.5v13"],
  play: ["M8.5 5.5v13l10-6.5z"],
  close: ["M6.5 6.5l11 11", "M17.5 6.5l-11 11"],
  trash: ["M4.5 7h15", "M9.5 7V4.5h5V7", "M6.5 7l1 12.5h9l1-12.5", "M10 11v5.5", "M14 11v5.5"],
  check: ["M5 12.5l4.5 4.5L19 7.5"],
  alert: ["M12 3.5l9 16h-18z", "M12 10v4", "M12 17v.01"],
  /** Peer to peer (BitTorrent): three connected people. */
  peers: ["M9.8 6a2.2 2.2 0 1 0 4.4 0a2.2 2.2 0 1 0-4.4 0", "M3.8 17.5a2.2 2.2 0 1 0 4.4 0a2.2 2.2 0 1 0-4.4 0", "M15.8 17.5a2.2 2.2 0 1 0 4.4 0a2.2 2.2 0 1 0-4.4 0", "M10.9 7.9l-3.8 7.7", "M13.1 7.9l3.8 7.7", "M8.2 17.5h7.6"],
  link: ["M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1", "M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"],
} as const;

/** Small drawn icons, one stroke weight, coloured by the text around them. */
export function Icon({ name, label }: { name: keyof typeof ICON_PATHS; label?: string }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      {ICON_PATHS[name].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

/** Poll an async loader while the component is mounted. */
export function usePoll<T>(load: () => Promise<T>, ms: number, deps: unknown[] = []): { data: T | null; error: string | null; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    const run = () =>
      load().then(
        (d) => {
          if (alive) {
            setData(d);
            setError(null);
          }
        },
        (e) => alive && setError(errorText(e)),
      );
    void run();
    const t = ms > 0 ? window.setInterval(run, ms) : undefined;
    return () => {
      alive = false;
      window.clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick, ...deps]);
  return { data, error, reload: () => setTick((n) => n + 1) };
}

/** A logo from assets (brand-<id>.svg). Decorative: the text next to it already names the thing. */
export function BrandIcon({ brand, title }: { brand: Brand; title?: string }) {
  return <img className="brand-icon" src={`./assets/brand-${brand.id}.svg`} alt="" title={title ?? brand.label} data-brand={brand.id} />;
}

/**
 * The logo of a model's family, read from its name (then from the account it sits under). When
 * nothing is recognised, a plain initial keeps the names in a list lined up.
 */
export function ModelLogo({ names }: { names: Array<string | null | undefined> }) {
  const brand = modelBrand(...names);
  if (brand) return <BrandIcon brand={brand} title={`${brand.label} (read from the name)`} />;
  const first = names.find((n) => !!n) ?? "";
  const letter = /[a-z0-9]/i.exec(first.replace(/^.*\//, ""))?.[0]?.toUpperCase() ?? "?";
  return (
    <span className="brand-icon brand-initial" aria-hidden="true">
      {letter}
    </span>
  );
}

/** The logo of a source (Hugging Face, Ollama, ModelScope, LM Studio), or nothing. */
export function SourceLogo({ where }: { where: string | null | undefined }) {
  const brand = sourceBrand(where);
  return brand ? <BrandIcon brand={brand} /> : null;
}

/** A long hash, shortened, with its name and a copy button ("Files ID 0x12ab…cdef Copy"). */
export function HashChip({ label, value, title }: { label: string; value: string; title?: string }) {
  const short = value.length > 16 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value;
  return (
    <span className="hash-chip" data-hash={value}>
      <span className="muted" title={title}>
        {label}{" "}
      </span>
      <code title={value}>{short}</code>
      <CopyButton text={value} label="Copy" />
    </span>
  );
}

/**
 * Pause or resume all sharing (uploads). The models stay switched on; while paused nothing is
 * uploaded. The same button is on Activity, My models and the menu bar panel.
 */
export function PauseSharingButton({ paused, onDone, iconOnly }: { paused: boolean; onDone?: () => void; iconOnly?: boolean }) {
  const [busy, setBusy] = useState(false);
  const label = paused ? "Resume sharing" : "Pause sharing";
  return (
    <button
      type="button"
      className={iconOnly ? "icon-btn" : "btn btn-ghost btn-small with-icon"}
      data-action={paused ? "resume-sharing" : "pause-sharing"}
      aria-label={label}
      title={paused ? "Start uploading again" : "Stop uploading for now. Your models stay switched on."}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void api()
          .setSharingPaused(!paused)
          .then(() => onDone?.(), () => {})
          .finally(() => setBusy(false));
      }}
    >
      <Icon name={paused ? "play" : "pause"} />
      {!iconOnly && label}
    </button>
  );
}
