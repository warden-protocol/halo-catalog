import { useEffect, useRef, useState, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { makeApi } from "../shared/bridge.js";
import { App } from "./App.js";
import { ConfirmCard } from "./ConfirmCard.js";
import type { ConfirmView } from "../shared/api.js";

// The server's web interface: the same screens as the Mac app, with the API carried over HTTP
// instead of Electron IPC, a sign-in first, and the questions a native dialog asks on the Mac
// (confirm this transaction, which folder) asked in the page.

interface Reply<T> {
  ok: boolean;
  value?: T;
  error?: string;
}

async function post<T>(path: string, body: unknown): Promise<Reply<T>> {
  const res = await fetch(path, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json", "x-halo-request": "1" },
    body: JSON.stringify(body),
  });
  // The session ended (the server restarted, or it was left unused): back to the sign-in.
  if (res.status === 401 && path !== "/api/login") {
    location.reload();
    return new Promise(() => {});
  }
  return (await res.json()) as Reply<T>;
}

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const r = await post<T>("/api/call", { channel, args: args.map((a) => (a === undefined ? null : a)) });
  if (!r.ok) throw new Error(r.error ?? "It didn't work.");
  return r.value as T;
}

type AskEvent = { id: string } & ({ kind: "confirm"; message: string; detail: string; button: string; view: ConfirmView } | { kind: "folder"; title: string; roots: string[]; suggestion: string });

const listeners = new Map<string, Set<(value: unknown) => void>>();
let onAsk: (ask: AskEvent) => void = () => {};
let onAskClosed: (id: string) => void = () => {};
const waitingAsks: AskEvent[] = [];

function subscribe<T>(channel: string, cb: (value: T) => void): () => void {
  let set = listeners.get(channel);
  if (!set) listeners.set(channel, (set = new Set()));
  const fn = cb as (value: unknown) => void;
  set.add(fn);
  return () => void set.delete(fn);
}

function connectEvents(): void {
  const es = new EventSource("/api/events");
  es.addEventListener("ipc", (e) => {
    const { channel, payload } = JSON.parse((e as MessageEvent<string>).data) as { channel: string; payload: unknown };
    for (const cb of listeners.get(channel) ?? []) cb(payload);
  });
  es.addEventListener("ask", (e) => onAsk(JSON.parse((e as MessageEvent<string>).data) as AskEvent));
  es.addEventListener("ask-closed", (e) => {
    const { id } = JSON.parse((e as MessageEvent<string>).data) as { id: string };
    const i = waitingAsks.findIndex((a) => a.id === id);
    if (i >= 0) waitingAsks.splice(i, 1);
    onAskClosed(id);
  });
  // EventSource reconnects by itself; when the session is gone the next call reloads to the sign-in.
}

function copyText(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  // Plain http on a home network is not a "secure context", where the clipboard API is off.
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.append(area);
  area.select();
  try {
    document.execCommand("copy");
  } finally {
    area.remove();
  }
  return Promise.resolve();
}

/** Open the page the server checked and returned, in a new tab that can't reach this one. */
async function openChecked(channelCall: () => Promise<string>): Promise<void> {
  // Opened now, while the click still counts, and pointed at the address once the server has checked it.
  const tab = window.open("about:blank", "_blank");
  try {
    const url = await channelCall();
    if (!/^https:\/\//.test(String(url))) throw new Error("That page can't be opened from here.");
    if (tab) {
      tab.opener = null;
      tab.location.replace(url);
    }
  } catch (err) {
    tab?.close();
    throw err;
  }
}

function installApi(): void {
  const base = makeApi(invoke, subscribe);
  let linked = /^0x[0-9a-fA-F]{64}$/.test(new URLSearchParams(location.search).get("model") ?? "") ? new URLSearchParams(location.search).get("model")!.toLowerCase() : null;
  if (linked) history.replaceState(null, "", location.pathname);
  window.haloModels = {
    ...base,
    copy: (text) => copyText(String(text)),
    openOllamaDownload: () => openChecked(() => invoke<string>("hm:open-ollama-download")),
    openHubLink: (url) => openChecked(() => invoke<string>("hm:open-hub-link", String(url))),
    openExplorer: (url) => openChecked(() => invoke<string>("hm:open-explorer", String(url))),
    // "/?model=0x…" opens that model, as a halo-catalog:// link does in the Mac app.
    takeOpenModel: async () => {
      const id = linked;
      linked = null;
      return id;
    },
  };
}

function SignIn({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy || !password) return;
    setBusy(true);
    setError(null);
    post("/api/login", { password })
      .then((r) => (r.ok ? onDone() : setError(r.error ?? "That isn't the password.")))
      .catch(() => setError("The server didn't answer."))
      .finally(() => setBusy(false));
  };
  return (
    <div className="firstrun" id="sign-in">
      <form className="firstrun-card signin-card" onSubmit={submit}>
        <img className="hero-mark" src="./assets/halo-mark.svg" alt="" />
        <div className="spectrum-rule hero-rule" aria-hidden="true" />
        <h1>Catalog</h1>
        <p className="lead">This server downloads open-weight models and shares them. Sign in with the password it was started with.</p>
        <label className="signin-field">
          <span className="small muted">Password</span>
          <input type="password" name="password" autoComplete="current-password" autoFocus value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && (
          <p className="small err" role="alert">
            {error}
          </p>
        )}
        <button type="submit" className="btn btn-primary" id="sign-in-button" disabled={busy || !password}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
    </div>
  );
}

/** The question the server is waiting on, if any: a transaction to confirm with the password, or a folder to type. */
function Questions() {
  const [asks, setAsks] = useState<AskEvent[]>(() => waitingAsks.splice(0));
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    onAsk = (ask) => setAsks((list) => (list.some((a) => a.id === ask.id) ? list : [...list, ask]));
    // Answered in another tab, or out of time on the server.
    onAskClosed = (id) => setAsks((list) => list.filter((a) => a.id !== id));
    return () => {
      onAsk = (ask) => void waitingAsks.push(ask);
      onAskClosed = () => {};
    };
  }, []);
  const ask = asks[0];
  useEffect(() => {
    setText(ask?.kind === "folder" ? ask.suggestion : "");
    setError(null);
    input.current?.focus();
  }, [ask?.id]);
  if (!ask) return null;
  const answer = (value: unknown) => {
    setBusy(true);
    setError(null);
    post("/api/answer", { id: ask.id, answer: value })
      .then((r) => {
        // Accepted, or no longer open (it timed out, or another tab answered): either way it is done here.
        if (r.ok || /no longer open/.test(r.error ?? "")) setAsks((list) => list.filter((a) => a.id !== ask.id));
        else setError(r.error ?? "That wasn't accepted.");
      })
      .catch(() => setError("The server didn't answer."))
      .finally(() => setBusy(false));
  };
  const confirm = ask.kind === "confirm";
  return (
    <div className="ask-backdrop" role="presentation">
      <form
        className="ask-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="ask-title"
        data-ask={ask.kind}
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && text) answer(confirm ? { ok: true, password: text } : { path: text });
        }}
      >
        {confirm ? (
          <ConfirmCard view={ask.view} error={error} busy={busy} acceptDisabled={!text} onCancel={() => answer({ ok: false })}>
            <label className="signin-field">
              <span className="small muted">Your password, to confirm</span>
              <input ref={input} type="password" name="confirm-password" autoComplete="current-password" value={text} onChange={(e) => setText(e.target.value)} />
            </label>
          </ConfirmCard>
        ) : (
          <>
            <h2 id="ask-title">{ask.title}</h2>
            <p className="small muted">
              Type a folder on the server. It can be {ask.roots.map((r, i) => (
                <span key={r}>
                  {i > 0 ? " or " : ""}
                  <code>{r}</code>
                </span>
              ))}{" "}
              or any folder inside; it is made if it isn't there yet.
            </p>
            <label className="signin-field">
              <span className="small muted">Folder</span>
              <input ref={input} type="text" name="folder" spellCheck={false} autoComplete="off" value={text} onChange={(e) => setText(e.target.value)} />
            </label>
            {error && (
              <p className="small err" role="alert">
                {error}
              </p>
            )}
            <div className="ask-actions">
              <button type="button" className="btn btn-ghost" data-ask-action="cancel" disabled={busy} onClick={() => answer({ path: null })}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" data-ask-action="accept" disabled={busy || !text}>
                Use this folder
              </button>
            </div>
          </>
        )}
      </form>
    </div>
  );
}

function Root() {
  const [state, setState] = useState<"loading" | "signed-out" | "signed-in" | "unreachable">("loading");
  const check = () =>
    fetch("/api/session", { credentials: "same-origin" })
      .then((r) => r.json() as Promise<{ authed: boolean }>)
      .then((s) => {
        if (s.authed) {
          installApi();
          onAsk = (ask) => void waitingAsks.push(ask);
          connectEvents();
        }
        setState(s.authed ? "signed-in" : "signed-out");
      })
      .catch(() => setState("unreachable"));
  useEffect(() => void check(), []);
  if (state === "loading") return null;
  if (state === "unreachable")
    return (
      <div className="firstrun">
        <div className="firstrun-card signin-card">
          <h1>Catalog</h1>
          <p className="lead">The server isn't answering. Check that it is running, then reload this page.</p>
        </div>
      </div>
    );
  if (state === "signed-out") return <SignIn onDone={() => void check()} />;
  return (
    <>
      <App />
      <button
        type="button"
        className="btn btn-ghost btn-small signout"
        id="sign-out"
        onClick={() => void post("/api/logout", {}).finally(() => location.reload())}
      >
        Sign out
      </button>
      <Questions />
    </>
  );
}

createRoot(document.getElementById("root")!).render(<Root />);
