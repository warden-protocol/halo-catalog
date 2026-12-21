import { createReadStream, readFileSync } from "node:fs";
import { constants } from "node:fs";
import { access, mkdir, realpath, rm, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, extname, isAbsolute, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ConfirmView, DownloadStatus, VouchStatus } from "../shared/api.js";
import { IPC } from "../shared/api.js";
import { cleanView, confirmText, viewDetail } from "../main/confirm.js";
import { Core, setDeviceName, SpendUnanswered, type SpendRequest } from "../main/core.js";
import { UpdateWatch } from "../main/updates.js";
import { registerHandlers } from "../main/handlers.js";
import { TokenStore } from "../main/secrets.js";
import { SettingsStore } from "../main/settings.js";
import { LocalWallet } from "../main/wallet.js";
import { Asks, type AskEvent, type Unanswered } from "./asks.js";
import { Auth, SESSION_COOKIE, SESSION_IDLE_MS, sessionFromCookie } from "./auth.js";
import { PasswordVault } from "./vault.js";

/**
 * Catalog as a server: the same engine and the same screens as the Mac app, reached from a
 * browser. Made for a machine that stays on (a home server, a NAS, a container): it downloads
 * models into a folder and keeps sharing them.
 *
 *   HALO_CATALOG_PASSWORD        the password for the web interface, at least 8 characters (required;
 *                                or HALO_CATALOG_PASSWORD_FILE, a file that holds it). It also seals
 *                                the wallet and the Hugging Face token in the data folder.
 *   HALO_CATALOG_DATA            where the wallet, settings and state live           (default /data)
 *   HALO_CATALOG_MODELS          where models are downloaded and shared from         (default /models)
 *   HALO_CATALOG_FOLDERS         more folders the interface may use, separated by ":" (optional)
 *   HALO_CATALOG_PORT / _HOST    where the web interface listens                     (default 8780, 0.0.0.0)
 *   HALO_CATALOG_SHARE_PORT      the port models are shared on, until Settings says otherwise (default 6881;
 *                                16881 in the Docker image)
 *   HALO_MODELS_INDEXERS, HALO_MODELS_REGISTRY, HALO_MODELS_RPC, HALO_MODELS_TRUSTED
 *                                the catalog to use, as in the Mac app
 *
 * Everything under /api needs a session (a cookie set by a successful login), except the login
 * itself. The interface's files are public: they hold no data.
 */

const here = dirname(fileURLToPath(import.meta.url));
const builtWebDir = join(here, "../web");
declare const __HALO_VERSION__: string | undefined;
const VERSION = typeof __HALO_VERSION__ === "string" ? __HALO_VERSION__ : "dev";

const MAX_BODY = 512 * 1024;
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".ico": "image/x-icon",
};
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export interface ServerConfig {
  password: string;
  dataDir: string;
  modelsDir: string;
  folders: string[];
  port: number;
  host: string;
  log?: (msg: string) => void;
  /** Tests: how long a question to the person stays open. */
  askTimeoutMs?: number;
  /** Where the interface's files are (default: next to the server, as built). */
  webDir?: string;
  /** False keeps a built server from looking for newer versions (tests). */
  updateCheck?: boolean;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const file = env.HALO_CATALOG_PASSWORD_FILE?.trim();
  const password = (file ? readFileSync(file, "utf8").replace(/\r?\n$/, "") : env.HALO_CATALOG_PASSWORD) ?? "";
  if (password.length < 8) throw new Error("Set HALO_CATALOG_PASSWORD (at least 8 characters): it protects the web interface and seals this server's wallet.");
  const abs = (v: string | undefined, fallback: string) => (v && isAbsolute(v.trim()) ? normalize(v.trim()) : fallback);
  const port = Number(env.HALO_CATALOG_PORT ?? 8780);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("HALO_CATALOG_PORT must be a port number.");
  return {
    password,
    dataDir: abs(env.HALO_CATALOG_DATA, "/data"),
    modelsDir: abs(env.HALO_CATALOG_MODELS, "/models"),
    folders: (env.HALO_CATALOG_FOLDERS ?? "")
      .split(":")
      .map((f) => f.trim())
      .filter((f) => isAbsolute(f))
      .map((f) => normalize(f)),
    port,
    host: env.HALO_CATALOG_HOST?.trim() || "0.0.0.0",
  };
}

/** Is `path` the folder `root` or inside it? Both absolute and normalised. */
export function isInside(path: string, root: string): boolean {
  const r = root.endsWith(sep) ? root : root + sep;
  return path === root || path.startsWith(r);
}

export interface RunningServer {
  url: string;
  port: number;
  core: Core;
  stop(): Promise<void>;
}

export async function startServer(config: ServerConfig): Promise<RunningServer> {
  const log = config.log ?? ((m: string) => console.log(m));
  setDeviceName("this server");
  // Both folders must be writable, and it is better to say so now than when a download fails.
  for (const [dir, what] of [[config.dataDir, "data"], [config.modelsDir, "models"]] as const) {
    try {
      await mkdir(dir, { recursive: true });
      await access(dir, constants.W_OK | constants.X_OK);
    } catch {
      throw new Error(`The ${what} folder ${dir} can't be written to by this server's user (uid ${process.getuid?.() ?? "?"}). In Docker, set PUID and PGID to the owner of the folder you mounted there, or change the folder's owner.`);
    }
  }
  const roots = [...new Set([config.modelsDir, ...config.folders])];
  const webDir = config.webDir ?? builtWebDir;

  const auth = new Auth(config.password);
  const vault = new PasswordVault(config.password);
  const wallet = new LocalWallet(config.dataDir, vault);
  const settings = new SettingsStore(config.dataDir, async () => (await wallet.signer()).address);
  await settings.load();
  // Downloads go to the models folder; a saved download folder is kept only while it is one this server may use.
  const saved = settings.get();
  if (!roots.some((r) => isInside(saved.downloadDir, r))) {
    await settings.save({ ...saved, downloadDir: config.modelsDir, modelFolders: saved.modelFolders.filter((f) => f !== config.modelsDir && roots.some((r) => isInside(f, r))) });
  }
  const tokens = new TokenStore(config.dataDir, vault);
  await tokens.load();

  // Events for the open pages (server-sent events).
  const streams = new Set<ServerResponse>();
  const push = (event: string, data: unknown) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data, jsonSafe)}\n\n`;
    for (const res of streams) res.write(frame);
  };
  const send = (channel: string, payload: unknown) => push("ipc", { channel, payload });
  const asks = new Asks((ask: AskEvent) => push("ask", ask), () => streams.size, config.askTimeoutMs, (id) => push("ask-closed", { id }));

  /** A person confirms with the password, as Touch ID or the app's own confirmation window does on a desktop. */
  const askConfirm = (raw: ConfirmView, message?: string) => {
    const view = cleanView(raw);
    return asks.ask<boolean | Unanswered>(
      { kind: "confirm", message: message ?? view.title, detail: viewDetail(view), button: view.button, view },
      (answer) => {
        const a = answer as { ok?: unknown; password?: unknown };
        if (a?.ok !== true) return { ok: true, value: false };
        return auth.checkPassword(a.password) ? { ok: true, value: true } : { ok: false, error: "That isn't the password." };
      },
      (why) => why,
    );
  };
  /** Yes or no; no answer counts as no. */
  const confirm = async (raw: ConfirmView, message?: string) => (await askConfirm(raw, message)) === true;

  /** A folder typed by the person, which must be one of the folders this server may use (or inside one). */
  const chooseFolder = (title: string) =>
    asks.ask<string | null>(
      { kind: "folder", title, roots, suggestion: settings.get().downloadDir },
      async (answer) => {
        const a = answer as { path?: unknown };
        if (a?.path === null || a?.path === undefined) return { ok: true, value: null };
        if (typeof a.path !== "string" || a.path.length > 1024 || !isAbsolute(a.path.trim())) return { ok: false, error: "Type the folder's full path, starting with /." };
        const wanted = normalize(a.path.trim()).replace(/(.)\/+$/, "$1");
        if (!roots.some((r) => isInside(wanted, r))) return { ok: false, error: `That folder isn't one this server may use. Choose one inside ${roots.join(" or ")}.` };
        try {
          await mkdir(wanted, { recursive: true });
          // A link that leads out of the allowed folders is not inside them.
          const real = await realpath(wanted);
          const realRoots = await Promise.all(roots.map((r) => realpath(r).catch(() => r)));
          if (!realRoots.some((r) => isInside(real, r))) return { ok: false, error: "That folder leads outside the folders this server may use." };
          if (!(await stat(real)).isDirectory()) return { ok: false, error: "That isn't a folder." };
        } catch (err) {
          return { ok: false, error: `That folder can't be used: ${(err as Error).message}` };
        }
        return { ok: true, value: wanted };
      },
      null,
    );

  const core: Core = new Core({
    hfToken: () => tokens.get(),
    addModelFolder: async (path: string) => {
      const current = settings.get();
      if (path !== current.downloadDir && !current.modelFolders.includes(path)) await settings.save({ ...current, modelFolders: [...current.modelFolders, path] });
    },
    dataDir: config.dataDir,
    settings: () => settings.get(),
    signer: () => wallet.signer(),
    onModelsChanged: () => {
      void core.listModels().then(
        (models) => send(IPC.modelsChanged, models),
        () => {},
      );
    },
    onDownload: (status: DownloadStatus) => send(IPC.downloadEvent, status),
    onVouch: (status: VouchStatus) => send(IPC.vouchEvent, status),
    confirmSpend: async (req: SpendRequest) => {
      const t = confirmText(req);
      const answer = await askConfirm(t.view, t.message);
      // No answer is not a "no": say what happened instead of "you cancelled it".
      if (answer === "nobody") throw new SpendUnanswered("Keep Catalog open in your browser to confirm it.");
      if (answer === "timeout") throw new SpendUnanswered("It wasn't confirmed in time.");
      return answer;
    },
    setShared: async (id: string, on: boolean) => {
      const current = settings.get();
      const has = current.shared.includes(id);
      if (on && !has) await settings.save({ ...current, shared: [...current.shared, id] });
      if (!on && has) await settings.save({ ...current, shared: current.shared.filter((n) => n !== id) });
    },
    // No system notifications on a server: Settings and My models show it.
    notify: (title: string, body: string) => log(`${title}: ${body}`),
    log,
  });

  // A container is replaced, not patched: the server only tells the person a newer version exists.
  const feed = /^(https:\/\/|http:\/\/127\.0\.0\.1[:/])/.test(process.env.HALO_CATALOG_UPDATE_BASE ?? "") ? `${process.env.HALO_CATALOG_UPDATE_BASE!.replace(/\/+$/, "")}/release.json` : undefined;
  const updates = new UpdateWatch({
    current: VERSION,
    enabled: () => settings.get().checkForUpdates !== false,
    onChange: (s) => send(IPC.updateEvent, s),
    ...(feed ? { feed } : {}),
    log,
  });
  // A build that knows its version looks; a development or test run doesn't.
  if (VERSION !== "dev" && config.updateCheck !== false) updates.start();

  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  registerHandlers((channel, fn) => handlers.set(channel, fn), core, settings, wallet, tokens, {
    updates: { status: () => updates.status(), check: () => updates.check(true) },
    version: () => VERSION,
    chooseFolder,
    confirm: (view) => confirm(view),
    // A server has no Trash: the file is deleted, which is why the password is asked for first.
    removeFile: (path) => rm(path, { force: true }),
    removal: { button: "Delete", done: "deleted for good" },
    // The page opens the (checked) address it gets back; the server has no screen to open it on.
    openExternal: async () => {},
    showPath: async (dir) => {
      throw new Error(`The folder is ${dir} on the server.`);
    },
    copy: () => {},
    send,
    takeOpenModel: () => null,
    syncLoginItem: () => {},
  });

  void core.applySpeedLimits();
  void wallet.signer().catch((err: Error) => log(`wallet: ${err.message}`));
  void core.restore(settings.get().shared);
  core.auto.start();
  core.startResuming();

  const server = createServer((req, res) => {
    route(req, res).catch((err: unknown) => {
      if (!res.headersSent) json(res, 500, { ok: false, error: "Something went wrong on the server." });
      else res.end();
      log(`request failed: ${(err as Error).message}`);
    });
  });

  function secure(res: ServerResponse) {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("cross-origin-opener-policy", "same-origin");
    res.setHeader("cross-origin-resource-policy", "same-origin");
  }

  function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    secure(res);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
    res.end(JSON.stringify(body, jsonSafe));
  }

  /** A request made by this interface's own page: same origin, and marked by its script. Stops other sites from driving the API with the person's cookie. */
  function sameOrigin(req: IncomingMessage): boolean {
    const origin = req.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== req.headers.host) return false;
      } catch {
        return false;
      }
    }
    const site = req.headers["sec-fetch-site"];
    if (typeof site === "string" && site !== "same-origin" && site !== "none") return false;
    return req.headers["x-halo-request"] === "1";
  }

  function caller(req: IncomingMessage): string {
    return (req.socket.remoteAddress ?? "unknown").replace(/^::ffff:/, "");
  }

  async function body(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += (chunk as Buffer).length;
      // Too large: the rest is read and dropped (so the caller gets a proper answer), up to a point.
      if (size > MAX_BODY * 16) {
        req.destroy();
        throw new HttpProblem(413, "That request is too large.");
      }
      if (size <= MAX_BODY) chunks.push(chunk as Buffer);
    }
    if (size > MAX_BODY) throw new HttpProblem(413, "That request is too large.");
    if (!chunks.length) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch {
      throw new HttpProblem(400, "Bad request");
    }
  }

  function cookie(req: IncomingMessage, token: string, maxAgeSeconds: number): string {
    const https = req.headers["x-forwarded-proto"] === "https";
    return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${https ? "; Secure" : ""}`;
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://server");
    const path = url.pathname;
    const session = sessionFromCookie(req.headers.cookie);
    const authed = auth.check(session);

    if (path === "/healthz") return json(res, 200, { ok: true });
    if (!path.startsWith("/api/")) return serveFile(req, res, path);

    try {
      if (path === "/api/session" && req.method === "GET") return json(res, 200, { authed, version: VERSION });
      if (req.method === "POST" && !sameOrigin(req)) throw new HttpProblem(403, "Rejected request");

      if (path === "/api/login" && req.method === "POST") {
        const who = caller(req);
        const wait = auth.retryAfter(who);
        if (wait > 0) return json(res, 429, { ok: false, error: `Too many wrong passwords. Try again in ${Math.ceil(wait / 60000)} min.` }, { "retry-after": String(Math.ceil(wait / 1000)) });
        const token = auth.login(((await body(req)) as { password?: unknown })?.password, who);
        if (!token) {
          log(`wrong password from ${who}`);
          return json(res, 401, { ok: false, error: "That isn't the password." });
        }
        return json(res, 200, { ok: true }, { "set-cookie": cookie(req, token, Math.floor(SESSION_IDLE_MS / 1000)) });
      }
      if (!authed) throw new HttpProblem(401, "Sign in first.");

      if (path === "/api/logout" && req.method === "POST") {
        auth.logout(session);
        return json(res, 200, { ok: true }, { "set-cookie": cookie(req, "", 0) });
      }
      if (path === "/api/events" && req.method === "GET") {
        secure(res);
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no", connection: "keep-alive" });
        res.write(": connected\n\n");
        streams.add(res);
        for (const ask of asks.open()) res.write(`event: ask\ndata: ${JSON.stringify(ask)}\n\n`);
        const beat = setInterval(() => res.write(": beat\n\n"), 25_000);
        req.on("close", () => {
          clearInterval(beat);
          streams.delete(res);
        });
        return;
      }
      if (path === "/api/call" && req.method === "POST") {
        const b = (await body(req)) as { channel?: unknown; args?: unknown };
        const fn = typeof b?.channel === "string" ? handlers.get(b.channel) : undefined;
        if (!fn || !Array.isArray(b.args) || b.args.length > 8) throw new HttpProblem(400, "Bad request");
        try {
          return json(res, 200, { ok: true, value: (await fn(...b.args)) ?? null });
        } catch (err) {
          // What a handler throws is a message for the person, as over IPC.
          return json(res, 200, { ok: false, error: (err as Error)?.message || "It didn't work." });
        }
      }
      if (path === "/api/answer" && req.method === "POST") {
        const b = (await body(req)) as { id?: unknown; answer?: unknown };
        const problem = await asks.answer(b?.id, b?.answer);
        return json(res, 200, problem ? { ok: false, error: problem } : { ok: true });
      }
      throw new HttpProblem(404, "Not found");
    } catch (err) {
      if (err instanceof HttpProblem) return json(res, err.status, { ok: false, error: err.message });
      throw err;
    }
  }

  async function serveFile(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (req.method !== "GET" && req.method !== "HEAD") {
      secure(res);
      res.writeHead(405).end();
      return;
    }
    const rel = path === "/" ? "index.html" : path.slice(1);
    // Only the interface's own files: a flat set of names, no dot files, nothing outside the folder.
    const file = /^(assets\/)?[A-Za-z0-9][A-Za-z0-9._-]*$/.test(rel) && !rel.includes("..") ? join(webDir, rel) : null;
    const st = file ? await stat(file).catch(() => null) : null;
    secure(res);
    if (!file || !st?.isFile()) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
      return;
    }
    const html = extname(file) === ".html";
    res.writeHead(200, {
      "content-type": MIME[extname(file)] ?? "application/octet-stream",
      "content-length": String(st.size),
      "cache-control": html ? "no-store" : "no-cache",
      ...(html ? { "content-security-policy": CSP } : {}),
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(file).pipe(res);
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  const url = `http://${config.host === "0.0.0.0" ? "localhost" : config.host}:${port}`;
  log(`Catalog ${VERSION}: web interface on port ${port}; models in ${config.modelsDir}; data in ${config.dataDir}`);

  return {
    url,
    port,
    core,
    stop: async () => {
      for (const res of streams) res.end();
      await new Promise<void>((r) => server.close(() => r()));
      server.closeAllConnections?.();
      updates.stop();
      await core.stop();
    },
  };
}

class HttpProblem extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** JSON has no bigint: amounts go over as decimal strings, as the page expects from IPC-safe views. */
function jsonSafe(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}
