/**
 * Looks for a newer release once a day, for the desktop apps and the server.
 *
 * It asks GitHub for the project's latest published release and compares version numbers.
 * Nothing about this install is sent: one plain GET, no identifiers, and it can be switched off
 * in Settings. What happens with the answer is up to the host: the Mac app downloads and installs
 * updates signed by the same developer. Windows and the server only show the release page.
 */
import type { UpdateStatus } from "../shared/api.js";

export const RELEASES_API = "https://api.github.com/repos/warden-protocol/halo-catalog/releases/latest";
const RELEASE_PAGE = "https://github.com/warden-protocol/halo-catalog/releases/tag/";
const DAY_MS = 24 * 60 * 60 * 1000;

function parts(v: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Is version `a` newer than `b`? Only plain x.y.z versions count; anything else is never newer. */
export function isNewer(a: string, b: string): boolean {
  const x = parts(a);
  const y = parts(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
}

/** The latest release a feed answer names, if it is a published x.y.z release of this project. */
export function latestRelease(body: unknown): { version: string; url: string } | null {
  const r = body as { tag_name?: unknown; html_url?: unknown; draft?: unknown; prerelease?: unknown } | null;
  if (!r || r.draft === true || r.prerelease === true || typeof r.tag_name !== "string" || typeof r.html_url !== "string") return null;
  const p = parts(r.tag_name);
  if (!p || r.tag_name !== r.tag_name.trim() || r.html_url !== RELEASE_PAGE + r.tag_name) return null;
  return { version: p.join("."), url: r.html_url };
}

export interface UpdateWatchOptions {
  current: string;
  /** Read each time: the Settings switch. */
  enabled: () => boolean;
  onChange: (s: UpdateStatus) => void;
  /** Called when a newer release is first seen (the Mac app starts its download here). */
  onAvailable?: (version: string) => void;
  feed?: string;
  fetchImpl?: typeof fetch;
  intervalMs?: number;
  /** How long after start the first look happens. */
  firstCheckMs?: number;
  log?: (m: string) => void;
  now?: () => number;
}

export class UpdateWatch {
  private state: UpdateStatus;
  private timer: NodeJS.Timeout | null = null;
  private first: NodeJS.Timeout | null = null;
  private checking: Promise<UpdateStatus> | null = null;
  private lastCheck = 0;
  private told: string | null = null;
  /** The last look was one the person asked for: its answer stands although the daily look is off. */
  private asked = false;

  constructor(private readonly opts: UpdateWatchOptions) {
    this.state = { current: opts.current, latest: null, url: null, state: opts.enabled() ? "unknown" : "off", checkedAt: null };
  }

  status(): UpdateStatus {
    if (!this.opts.enabled() && !this.asked && this.state.state !== "off") this.state = { ...this.state, state: "off", latest: null, url: null };
    return { ...this.state };
  }

  /** The host reports its own progress (downloading, ready to install), or that it gave up (back to "available"). */
  set(state: "available" | "downloading" | "ready"): void {
    if (!this.state.latest || this.state.state === "off" || this.state.state === state) return;
    this.state = { ...this.state, state };
    this.opts.onChange(this.status());
  }

  start(): void {
    if (this.timer) return;
    const interval = this.opts.intervalMs ?? DAY_MS;
    const now = this.opts.now ?? Date.now;
    this.first = setTimeout(() => void this.check(), this.opts.firstCheckMs ?? 20_000);
    this.first.unref?.();
    // Looked at every 10 minutes, so a day that passed while the machine slept still counts.
    this.timer = setInterval(() => {
      if (now() - this.lastCheck >= interval) void this.check();
    }, Math.min(interval, 10 * 60_000));
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.first) clearTimeout(this.first);
    this.timer = this.first = null;
  }

  /**
   * Look now. Never throws: a failed look leaves what was known and is tried again next time.
   * `asked` is a look the person asked for themselves ("Check now"): it runs even when the daily
   * look is switched off, and its answer is kept until the next start.
   */
  check(asked = false): Promise<UpdateStatus> {
    this.checking ??= this.look(asked).finally(() => (this.checking = null));
    return this.checking;
  }

  private async look(asked: boolean): Promise<UpdateStatus> {
    const now = this.opts.now ?? Date.now;
    this.lastCheck = now();
    if (asked) this.asked = true;
    if (!this.opts.enabled() && !asked) {
      this.asked = false;
      this.state = { current: this.opts.current, latest: null, url: null, state: "off", checkedAt: null };
      this.opts.onChange(this.status());
      return this.status();
    }
    try {
      const res = await (this.opts.fetchImpl ?? fetch)(this.opts.feed ?? RELEASES_API, {
        headers: { accept: "application/vnd.github+json", "user-agent": "halo-catalog-update-check" },
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const latest = latestRelease(await res.json());
      const checkedAt = now();
      if (latest && isNewer(latest.version, this.opts.current)) {
        // Keep "downloading" / "ready" when the same version was already found.
        const same = this.state.latest === latest.version && (this.state.state === "downloading" || this.state.state === "ready");
        this.state = { current: this.opts.current, latest: latest.version, url: latest.url, state: same ? this.state.state : "available", checkedAt };
        if (this.told !== latest.version) {
          this.told = latest.version;
          this.opts.onAvailable?.(latest.version);
        }
      } else {
        this.state = { current: this.opts.current, latest: null, url: null, state: "current", checkedAt };
      }
    } catch (err) {
      this.opts.log?.(`update check: ${(err as Error).message}`);
      if (this.state.state === "off") this.state = { ...this.state, state: "unknown" };
    }
    this.opts.onChange(this.status());
    return this.status();
  }
}

interface Installer {
  download(): void;
  install(): void;
}

/** Only a packaged Mac app gets an installer. A saved preference cannot enable it on Windows. */
export function startDesktopUpdates(opts: Omit<UpdateWatchOptions, "onAvailable"> & {
  platform: NodeJS.Platform;
  packaged: boolean;
  automatic: () => boolean;
  macInstaller: (watch: UpdateWatch) => Installer;
}): { status(): UpdateStatus; check(): Promise<UpdateStatus>; stop(): void } & Partial<Installer> {
  const { platform, packaged, automatic, macInstaller, ...options } = opts;
  const watch = new UpdateWatch({
    ...options,
    onAvailable: () => {
      if (installer && automatic()) installer.download();
    },
  });
  const installer = packaged && platform === "darwin" ? macInstaller(watch) : undefined;
  if (packaged) watch.start();
  return {
    status: () => watch.status(),
    check: () => (packaged ? watch.check(true) : Promise.resolve(watch.status())),
    stop: () => watch.stop(),
    ...installer,
  };
}
