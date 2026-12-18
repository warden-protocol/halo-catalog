import { useEffect, useState } from "react";
import type { UpdateStatus } from "../shared/api.js";
import { api, CAN_INSTALL_UPDATES, errorText, ON_SERVER } from "./ui.js";

const DISMISSED_KEY = "halo-models.update-dismissed";

/**
 * A newer version, said once at the top of the app. The Mac app fetches it (by itself, or when
 * "Install it" is pressed if automatic updates are off) and offers to restart. On Windows
 * and the server the notice links to the release.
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
        {CAN_INSTALL_UPDATES && s.state === "ready" && (
          <button type="button" className="btn btn-small" data-action="install-update" onClick={() => void api().installUpdate().catch((e) => setError(errorText(e)))}>
            Restart to update
          </button>
        )}
        {s.state === "available" && s.url &&
          (ON_SERVER ? (
            <a className="btn btn-small" href={s.url} target="_blank" rel="noopener noreferrer">
              See the release
            </a>
          ) : (
            <>
              {CAN_INSTALL_UPDATES && (
                <button type="button" className="btn btn-small" data-action="download-update" onClick={() => void api().downloadUpdate().catch((e) => setError(errorText(e)))}>
                  Install it
                </button>
              )}
              <button type="button" className={CAN_INSTALL_UPDATES ? "btn btn-ghost btn-small" : "btn btn-small"} data-action="open-release" onClick={() => void api().openRelease().catch((e) => setError(errorText(e)))}>
                {CAN_INSTALL_UPDATES ? "What's new" : "See the release"}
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
