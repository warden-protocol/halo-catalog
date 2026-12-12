import { ReachPanel } from "../reach.js";
import { api, Empty, formatBytes, Notice, timeAgo, usePoll } from "../ui.js";

export function ActivityScreen() {
  const { data, error } = usePoll(() => api().activity(), 5000);
  const sharing = data?.seeding.filter((s) => s.state === "sharing").length ?? 0;
  return (
    <section className="screen" id="activity">
      <header className="screen-head">
        <div>
          <h2>Activity</h2>
          <p className="sub">What you're sharing right now, and the points you've earned. Points come from spot checks: now and then the network asks you for a random piece of a model you share.</p>
        </div>
      </header>
      {error && <Notice tone="error">{error}</Notice>}
      {data?.indexerErrors.map((e) => (
        <Notice key={e} tone="warn">
          {e}
        </Notice>
      ))}
      {data && sharing > 0 && <ReachPanel reach={data.reach} />}
      <div className="tiles">
        <Tile label="Sharing" value={`${sharing} model${sharing === 1 ? "" : "s"}`} />
        <Tile label="Uploaded" value={formatBytes(data?.uploadedTotal ?? 0)} />
        <Tile label="Connected peers" value={String(data?.peersTotal ?? 0)} />
        <Tile label="My points" value={data?.points ? String(data.points.points) : "—"} accent />
      </div>
      {data?.points && (
        <p className="small muted">
          {data.points.passed} spot check{data.points.passed === 1 ? "" : "s"} passed, {data.points.failed} missed.
        </p>
      )}

      <h3 className="section-title">Sharing</h3>
      {data && data.seeding.length === 0 && <Empty title="Not sharing anything yet">Switch on a model in My models.</Empty>}
      <ul className="list">
        {data?.seeding.map((s) => (
          <li key={s.name} className="row">
            <div className="row-main">
              <div className="row-title">
                <span className="model-name">{s.name}</span>
                <span className={`pill ${s.state === "sharing" ? "pill-teal" : ""}`}>{s.state === "sharing" ? "Sharing" : s.state}</span>
              </div>
              <div className="row-sub muted">
                {s.blobs} file{s.blobs === 1 ? "" : "s"} · {formatBytes(s.uploaded)} uploaded · {s.peers} peer{s.peers === 1 ? "" : "s"}
              </div>
            </div>
          </li>
        ))}
      </ul>

      <h3 className="section-title">Recent spot checks</h3>
      {data && data.challenges.length === 0 && <p className="muted small">None yet. They start a few minutes after you begin sharing.</p>}
      <ul className="list compact">
        {data?.challenges.map((c, i) => (
          <li key={`${c.infohash}-${c.at}-${i}`} className="row">
            <span className={c.ok ? "ok" : "err"}>{c.ok ? "Passed" : "Missed"}</span>
            <span className="muted small">
              {timeAgo(c.at)} · {c.ms} ms{c.error ? ` · ${c.error}` : ""}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Tile({ label, value, accent }: { label: string; value: string; accent?: boolean }) {
  return (
    <div className={`tile${accent ? " tile-accent" : ""}`}>
      <div className="tile-value">{value}</div>
      <div className="tile-label">{label}</div>
    </div>
  );
}
