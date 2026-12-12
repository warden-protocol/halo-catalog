import { useState } from "react";
import type { Reachability } from "../shared/api.js";
import { api, errorText, Notice, usePoll } from "./ui.js";

/** Live reachability, polled from the main process (null until the first answer). */
export function useReach(ms = 5000): Reachability | null {
  return usePoll(() => api().activity().then((a) => a.reach), ms).data;
}

/**
 * Can other testers connect to this Mac? Shows the result and, when the router blocks
 * incoming connections, the exact port-forwarding steps plus a "Check again" button.
 * `compact` renders only a one-line warning (used on My models), nothing when fine.
 */
export function ReachPanel({ reach, compact = false, onOpenActivity }: { reach: Reachability | null; compact?: boolean; onOpenActivity?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [fresh, setFresh] = useState<Reachability | null>(null);
  const r = fresh && reach && (reach.checkedAt ?? 0) <= (fresh.checkedAt ?? 0) ? fresh : reach;
  if (!r || r.port === null) return null;

  const recheck = async () => {
    setBusy(true);
    setErr(null);
    try {
      setFresh(await api().checkReach());
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (compact) {
    if (r.state !== "blocked") return null;
    return (
      <Notice tone="warn">
        Other testers can't connect to you yet, so only people on your own network can download from you. Your router is blocking port {r.port}.{" "}
        {onOpenActivity && (
          <button type="button" className="link" onClick={onOpenActivity}>
            How to fix it
          </button>
        )}
      </Notice>
    );
  }

  if (r.state === "checking") return <Notice>Checking whether other testers can connect to you…</Notice>;
  if (r.state === "unknown") return <Notice>Couldn't check whether other testers can connect to you (no indexer answered). Sharing still works on your own network.</Notice>;
  if (r.state === "reachable") {
    return (
      <Notice tone="ok">
        Other testers can connect to you at <code>{r.publicIp}:{r.port}</code>
        {r.routerOpened ? ". Your router opened the port automatically." : "."}
      </Notice>
    );
  }
  return (
    <div className="reach-panel">
      <Notice tone="warn">
        Other testers can't connect to you yet. Downloading works, but only people on your own network can download from you until port {r.port} is
        open on your router.
      </Notice>
      <div className="reach-steps">
        <p className="small">
          {r.routerOpened
            ? "Your router accepted the automatic request, but connections still don't get through. There may be a second router (for example your internet provider's box) in front of it; set up the same forward there."
            : "Halo Catalog asked your router to open the port automatically (UPnP), and it said no. You can either turn on UPnP in your router's settings, or forward the port by hand:"}
        </p>
        <ol className="small">
          <li>Open your router's admin page. It's often http://192.168.1.1 or http://192.168.0.1, or your router's phone app.</li>
          <li>Find <strong>Port forwarding</strong>. It's sometimes under Advanced, NAT or Firewall.</li>
          <li>
            Add a rule: protocol <strong>TCP</strong>, port <code>{r.port}</code>, to <code>{r.lanIp ?? "this Mac"}</code>, port <code>{r.port}</code>.
          </li>
          <li>Come back and press Check again.</li>
        </ol>
        <div className="row-actions">
          <button type="button" className="btn btn-ghost" disabled={busy} onClick={() => void recheck()}>
            {busy ? "Checking…" : "Check again"}
          </button>
        </div>
        {err && <Notice tone="error">{err}</Notice>}
      </div>
    </div>
  );
}
