import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { ConfirmFact, ConfirmView } from "../shared/api.js";

function Fact({ f }: { f: ConfirmFact }) {
  return (
    <div className="confirm-fact" title={f.hint}>
      <dt>{f.label}</dt>
      <dd className={f.mono ? "mono" : undefined}>{f.value}</dd>
    </div>
  );
}

/**
 * What a person is asked to allow, laid out for a human: the thing it is about, the few facts that
 * matter, one sentence on what it means, and the exact ids and addresses folded under Details.
 * Used by the desktop app's confirmation window and by the web page's question card.
 */
export function ConfirmCard({
  view,
  children,
  error,
  busy,
  acceptDisabled,
  onCancel,
  onToggleDetails,
  cancelAutoFocus,
}: {
  view: ConfirmView;
  /** Anything to fill in before accepting (the web page's password). */
  children?: ReactNode;
  error?: string | null;
  busy?: boolean;
  acceptDisabled?: boolean;
  onCancel: () => void;
  onToggleDetails?: () => void;
  cancelAutoFocus?: boolean;
}) {
  return (
    <div className={`confirm-card ${view.tone === "danger" ? "confirm-danger" : ""}`} data-confirm>
      <header className="confirm-head">
        <img className="confirm-mark" src="./assets/halo-mark.svg" alt="" />
        <h2 id="ask-title">{view.title}</h2>
      </header>
      {view.subject && <p className="confirm-subject mono">{view.subject}</p>}
      {view.facts.length > 0 && (
        <dl className="confirm-facts">
          {view.facts.map((f) => (
            <Fact key={f.label} f={f} />
          ))}
        </dl>
      )}
      {view.note && <p className="confirm-note">{view.note}</p>}
      {view.details.length > 0 && (
        <details className="confirm-details" onToggle={onToggleDetails}>
          <summary>Details</summary>
          <dl className="confirm-facts">
            {view.details.map((f) => (
              <Fact key={f.label} f={f} />
            ))}
          </dl>
        </details>
      )}
      {children}
      {error && (
        <p className="small err" role="alert">
          {error}
        </p>
      )}
      <div className="ask-actions confirm-actions">
        <button type="button" className="btn btn-ghost" data-ask-action="cancel" disabled={busy} onClick={onCancel} autoFocus={cancelAutoFocus}>
          Cancel
        </button>
        <button type="submit" className={`btn ${view.tone === "danger" ? "btn-danger" : "btn-primary"}`} data-ask-action="accept" disabled={busy || acceptDisabled}>
          {view.button}
        </button>
      </div>
    </div>
  );
}

type Bridge = { view(): Promise<ConfirmView>; ready(height: number): Promise<void>; answer(ok: boolean): Promise<void> };

/** The desktop app's confirmation window (index.html#confirm), opened and owned by the main process. */
export function ConfirmWindow() {
  const bridge = (window as unknown as { haloConfirm?: Bridge }).haloConfirm;
  const [view, setView] = useState<ConfirmView | null>(null);
  const [busy, setBusy] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    void bridge?.view().then(setView);
  }, []);
  const fit = () => {
    if (form.current) void bridge?.ready(Math.ceil(form.current.getBoundingClientRect().height));
  };
  useLayoutEffect(() => {
    if (view) requestAnimationFrame(fit);
  }, [view]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") answer(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  const answer = (ok: boolean) => {
    if (busy) return;
    setBusy(true);
    void bridge?.answer(ok);
  };
  if (!view) return null;
  return (
    <form
      ref={form}
      className="confirm-window"
      role="dialog"
      aria-labelledby="ask-title"
      onSubmit={(e) => {
        e.preventDefault();
        answer(true);
      }}
    >
      <ConfirmCard view={view} busy={busy} onCancel={() => answer(false)} onToggleDetails={() => requestAnimationFrame(fit)} cancelAutoFocus />
    </form>
  );
}
