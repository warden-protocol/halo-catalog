import { useEffect, useState } from "react";
import type { UpdateStatus } from "../shared/api.js";
import { api, errorText, ON_SERVER } from "./ui.js";

const DISMISSED_KEY = "halo-models.update-dismissed";

/**
 * A newer version, said once at the top of the app. The Mac app fetches it (by itself, or when
 * "Install it" is pressed if automatic updates are off) and offers to restart; the server build
 * can only point at the release, because a container is replaced.
 * Hiding it lasts until the next version.
 */
export function UpdateNotice() {
  const [s, setS] = useState<UpdateStatus | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(() => {
    try {
      return window.localStorage.getItem(DISMISSED_KEY);
    } catch {
      return null;
    }
  });
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void api()
      .updateStatus()
      .then((v) => alive && setS(v), () => {});
    const off = api().onUpdate((v) => setS(v));
    return () => {
      alive = false;
      off();
    };
  }, []);
  if (!s || !s.latest || (s.state !== "available" && s.state !== "downloading" && s.state !== "ready")) return null;
  // An update that is ready to install is always shown; a notice about one that is only available can be hidden.
  if (s.state !== "ready" && dismissed === s.latest) return null;
  const hide = () => {
    setDismissed(s.latest);
    try {
      window.localStorage.setItem(DISMISSED_KEY, s.latest!);
    } catch {
      // Hidden for this session only.
    }
  };
  return (
    <div className="update-notice" role="status" data-update={s.state} data-version={s.latest}>
      <span>
        {s.state === "ready"
          ? `Halo Catalog ${s.latest} is ready to install.`
          : s.state === "downloading"
            ? `Halo Catalog ${s.latest} is downloading…`
            : ON_SERVER
              ? `Halo Catalog ${s.latest} is available (this is ${s.current}). Load or pull the new image and start the container again with the same volumes; your wallet and models stay.`
              : `Halo Catalog ${s.latest} is available (this is ${s.current}).`}
        {error ? ` ${error}` : ""}
      </span>
      <span className="update-actions">
        {s.state === "ready" && (
          <button type="button" className="btn btn-small" data-action="install-update" onClick={() => void api().installUpdate().catch((e) => setError(errorText(e)))}>
            Restart to update
          </button>
        )}
        {s.state === "available" &&
          (ON_SERVER && s.url ? (
            <a className="btn btn-small" href={s.url} target="_blank" rel="noopener noreferrer">
              See the release
            </a>
          ) : (
            <>
              <button type="button" className="btn btn-small" data-action="download-update" onClick={() => void api().downloadUpdate().catch((e) => setError(errorText(e)))}>
                Install it
              </button>
              <button type="button" className="btn btn-ghost btn-small" onClick={() => void api().openRelease().catch((e) => setError(errorText(e)))}>
                What's new
              </button>
            </>
          ))}
        {s.state !== "ready" && (
          <button type="button" className="btn btn-ghost btn-small" onClick={hide}>
            Hide
          </button>
        )}
      </span>
    </div>
  );
}
