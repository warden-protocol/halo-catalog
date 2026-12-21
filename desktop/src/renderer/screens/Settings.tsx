import { useEffect, useState } from "react";
import { MATCH_NOTE, NO_WARRANTY_NOTE, type BackupInfo, type DetectedFolder, type Settings, type TrustedPublisher, type UpdateStatus, type WalletInfo } from "../../shared/api.js";
import { api, CAN_INSTALL_UPDATES, CopyButton, errorText, Notice, ON_SERVER, fileBrowser, ON_WINDOWS, PathText, secretKept, thisDevice, trayName } from "../ui.js";
import { ViewOnBase } from "./catalogParts.js";
import { WalletCard } from "../WalletCard.js";
import { AutoCatalogSection, markAutoCatalogSetUp } from "./AutoCatalog.js";

export function SettingsScreen({ wallet, walletError, focus, onStarted }: { wallet: WalletInfo | null; walletError: string | null; focus?: "auto-catalog-setup"; onStarted?: () => void }) {
  const [form, setForm] = useState<Settings | null>(null);
  const [indexerText, setIndexerText] = useState("");
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [backup, setBackup] = useState<BackupInfo | null>(null);
  const [detected, setDetected] = useState<DetectedFolder[]>([]);

  useEffect(() => {
    void api().detectFolders().then(setDetected, () => {});
    void api()
      .getSettings()
      .then((s) => {
        setForm(s);
        setIndexerText(s.indexers.join("\n"));
      });
  }, []);

  if (!form) return <section className="screen" id="settings" />;
  const set = (patch: Partial<Settings>) => {
    setSaved(false);
    setForm({ ...form, ...patch });
  };

  const save = async (patch: Partial<Settings> = {}, rethrow = false) => {
    setError(null);
    try {
      const next = await api().saveSettings({
        ...form,
        ...patch,
        indexers: indexerText
          .split(/[\s,]+/)
          .map((s) => s.trim())
          .filter(Boolean),
      });
      setForm(next);
      setIndexerText(next.indexers.join("\n"));
      setSaved(true);
      if (next.autoCatalog.enabled) markAutoCatalogSetUp();
      return next;
    } catch (e) {
      setError(errorText(e));
      if (rethrow) throw e;
    }
  };

  return (
    <section className="screen" id="settings">
      <header className="screen-head">
        <div>
          <h2>Settings</h2>
          <p className="sub">The defaults work for most people. Change these only if you run your own indexer or want another network address.</p>
        </div>
      </header>

      {!!form.resetOnLoad?.length && (
        <Notice tone="warn">
          <span data-settings-reset>
            Some saved settings couldn't be read and were set back to their defaults: {form.resetOnLoad.join(", ")}. Everything else was kept. Check them below and save.
          </span>
        </Notice>
      )}

      <form
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <fieldset>
          <legend>Network</legend>
          <label className="field">
            <span>Indexers</span>
            <textarea rows={3} value={indexerText} placeholder="https://indexer.example.org" onChange={(e) => (setSaved(false), setIndexerText(e.target.value))} name="indexers" />
            <small>Catalog servers, one per line. Anyone can run one; the app checks everything they say.</small>
          </label>
          <label className="field">
            <span>Base network address (RPC)</span>
            <input value={form.rpcUrl} onChange={(e) => set({ rpcUrl: e.target.value })} name="rpcUrl" />
          </label>
          <label className="field">
            <span>Registry address</span>
            <input value={form.registry} placeholder="0x…" onChange={(e) => set({ registry: e.target.value })} name="registry" />
            <small>
              The on-chain list of published models. Only needed to share models that are new to the network. <ViewOnBase kind="address" value={form.registry} />
            </small>
          </label>
          <label className="field">
            <span>Gas sponsor</span>
            <input value={form.gasSponsor} placeholder="none: the wallet pays" onChange={(e) => set({ gasSponsor: e.target.value })} name="gasSponsor" />
            <small title="It pays the network fee for your wallet's own signed transaction; it can't change what is signed. If it declines, the wallet pays.">Pays the network fee when the wallet can't. Empty: the wallet pays.</small>
          </label>
        </fieldset>

        <fieldset>
          <legend>Sharing</legend>
          <div className="field">
            <span>Torrent engine</span>
            <div className="segmented" role="radiogroup">
              <button type="button" role="radio" aria-checked={form.engine.kind === "builtin"} className={form.engine.kind === "builtin" ? "on" : ""} onClick={() => set({ engine: { kind: "builtin" } })}>
                Built-in
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={form.engine.kind === "transmission"}
                className={form.engine.kind === "transmission" ? "on" : ""}
                onClick={() => set({ engine: { kind: "transmission", rpcUrl: "http://127.0.0.1:9091/transmission/rpc" } })}
              >
                Use my Transmission
              </button>
            </div>
            <small>Built-in works for almost everyone. If you already run Transmission, it can do the sharing instead.</small>
          </div>
          {form.engine.kind === "transmission" && (
            <>
              <label className="field">
                <span>Transmission address</span>
                <input value={form.engine.rpcUrl} onChange={(e) => set({ engine: { ...form.engine, kind: "transmission", rpcUrl: e.target.value } })} />
              </label>
              <div className="field-row">
                <label className="field">
                  <span>Username (optional)</span>
                  <input value={form.engine.username ?? ""} onChange={(e) => set({ engine: { ...form.engine, kind: "transmission", rpcUrl: (form.engine as { rpcUrl: string }).rpcUrl, username: e.target.value } })} />
                </label>
                <label className="field">
                  <span>Password (optional)</span>
                  <input type="password" value={form.engine.password ?? ""} onChange={(e) => set({ engine: { ...form.engine, kind: "transmission", rpcUrl: (form.engine as { rpcUrl: string }).rpcUrl, password: e.target.value } })} />
                </label>
              </div>
              <small className="hint" data-transmission-folders>
                Transmission reads the files itself, so it must see your model folders at the same paths as {ON_SERVER ? "this server" : "this app"} does. If
                it runs in its own container, mount them there unchanged. Sharing goes through links kept in <code>.halo-seed-links</code> inside the
                download folder, <PathText path={form.downloadDir} />.
              </small>
            </>
          )}
          <div className="field-row">
            <label className="field">
              <span>Listening port</span>
              <input type="number" min={1024} max={65535} value={form.listenPort} onChange={(e) => set({ listenPort: Number(e.target.value) })} name="listenPort" />
            </label>
            <label className="field">
              <span>Public address (optional)</span>
              <input value={form.advertiseHost} placeholder="Automatic" onChange={(e) => set({ advertiseHost: e.target.value })} name="advertiseHost" />
            </label>
          </div>
          <small className="hint">So people outside your home network can download from you and you count as a seeder, enter your public IP here and forward the listening port on your router.</small>
          <label className="check">
            <input type="checkbox" checked={form.dht} onChange={(e) => set({ dht: e.target.checked })} name="dht" />
            <span>Also find people sharing through the BitTorrent network (DHT), so downloads keep working when indexers are down</span>
          </label>
          {form.engine.kind === "transmission" && (
            <Notice tone="warn">
              <span data-transmission-uncounted>
                With Transmission you are not counted as a seeder. People can still download from you (they find you through Transmission's own
                DHT), but indexers can only confirm an address with the built-in engine, so the catalog shows 0 seeders for a model only you
                share. Choose Built-in to be counted.
              </span>
            </Notice>
          )}
          {!ON_SERVER && (
            <label className="check">
              <input type="checkbox" checked={form.startAtLogin} onChange={(e) => set({ startAtLogin: e.target.checked })} name="startAtLogin" />
              <span>Start Catalog when I log in (it opens in {trayName})</span>
            </label>
          )}
        </fieldset>

        <UpdatesSection
          mode={form.checkForUpdates === false ? "off" : form.autoInstallUpdates === false || !CAN_INSTALL_UPDATES ? "tell" : "auto"}
          onMode={(m) => set({ checkForUpdates: m !== "off", ...(CAN_INSTALL_UPDATES ? { autoInstallUpdates: m === "auto" || (m === "off" && form.autoInstallUpdates !== false) } : {}) })}
        />

        <AutoCatalogSection
          value={form.autoCatalog}
          onChange={(autoCatalog) => set({ autoCatalog })}
          setup={
            focus === "auto-catalog-setup" && !form.autoCatalog.enabled
              ? {
                  onConfirm: async () => {
                    const next = await save({ autoCatalog: { ...form.autoCatalog, enabled: true } }, true);
                    if (next?.autoCatalog.enabled) onStarted?.();
                  },
                }
              : undefined
          }
        />

        <fieldset data-section="speed">
          <legend>Speed limits</legend>
          <div className="field-row">
            <SpeedLimit id="download-limit" label="Download limit" value={form.downloadLimit} onChange={(downloadLimit) => set({ downloadLimit })} />
            <SpeedLimit id="upload-limit" label="Upload limit" value={form.uploadLimit} onChange={(uploadLimit) => set({ uploadLimit })} />
          </div>
          <small className="hint">
            The download limit covers everything together: Hugging Face, the Ollama library, ModelScope, links and other people. The upload limit
            is what you share with others. With a lower upload limit you still count as a seeder, as long as you answer spot checks in time. Changes apply as soon
            as you save.
          </small>
        </fieldset>

        {error && <Notice tone="error">{error}</Notice>}
        {saved && <Notice tone="ok">Saved.</Notice>}
        <div className="actions">
          <button type="submit" className="btn btn-primary" id="save-settings">
            Save settings
          </button>
        </div>
      </form>

      <TrustedSection
        trusted={form.trusted}
        onSave={async (trusted) => {
          setError(null);
          try {
            const next = await api().saveSettings({ ...(await api().getSettings()), trusted });
            setForm({ ...form, trusted: next.trusted });
          } catch (e) {
            setError(errorText(e));
          }
        }}
      />

      <DownloadFolderSection
        dir={form.downloadDir}
        onChange={(next) => {
          setForm({ ...form, downloadDir: next.downloadDir, modelFolders: next.modelFolders });
          void api().detectFolders().then(setDetected, () => {});
        }}
        onError={setError}
      />

      <FoldersSection
        folders={form.modelFolders}
        downloadDir={form.downloadDir}
        detected={detected}
        onChange={(next) => {
          setForm({ ...form, modelFolders: next.modelFolders });
          void api().detectFolders().then(setDetected, () => {});
        }}
        onError={setError}
      />

      <HfTokenSection onError={setError} />

      <fieldset className="form">
        <legend>Wallet</legend>
        {walletError && <Notice tone="warn">{walletError}</Notice>}
        {wallet && <WalletCard wallet={wallet} />}
        <p className="small muted">
          Your wallet lives only on {thisDevice}{wallet?.keychainProtected ? (ON_SERVER ? " and is sealed with the password this server was started with" : ON_WINDOWS ? ", stored encrypted" : " and is locked with your macOS keychain") : ""}. If you delete the app's data
          without a backup, the wallet is gone.{ON_SERVER ? " A backup is shown in this browser: only ask for it over HTTPS or on a network you trust." : ""}
        </p>
        {!backup ? (
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() =>
              api()
                .showBackup()
                .then(setBackup, (e) => setError(errorText(e)))
            }
          >
            Show backup
          </button>
        ) : (
          <div className="panel danger" data-panel="backup">
            <h4>Keep this secret</h4>
            <p>Anyone with these words can use your wallet. Write them down somewhere safe and never share them, not even with someone who says they are from Halo.</p>
            {backup.mnemonic && (
              <div className="secret">
                <code>{backup.mnemonic}</code>
                <CopyButton text={backup.mnemonic} />
              </div>
            )}
            <details>
              <summary>Private key</summary>
              <div className="secret">
                <code>{backup.privateKey}</code>
                <CopyButton text={backup.privateKey} />
              </div>
            </details>
            <div className="actions">
              <button type="button" className="btn btn-ghost" onClick={() => setBackup(null)}>
                Hide
              </button>
            </div>
          </div>
        )}
        <ReplaceWallet />
      </fieldset>
      <fieldset className="form" data-section="about">
        <legend>About</legend>
        <p className="small muted" data-no-warranty>
          {NO_WARRANTY_NOTE}
        </p>
        <p className="small muted">
          Catalog uses the Base network. Listings you publish are public and permanent, and people you share with can see your IP address. Licences shown are each publisher's own
          statement. "Matches source" means: {MATCH_NOTE.charAt(0).toLowerCase() + MATCH_NOTE.slice(1)}
        </p>
      </fieldset>
    </section>
  );
}

function DownloadFolderSection({ dir, onChange, onError }: { dir: string; onChange: (s: Settings) => void; onError: (msg: string | null) => void }) {
  const [iCloud, setICloud] = useState(false);
  useEffect(() => {
    void api()
      .downloadDirSyncsToICloud()
      .then(setICloud, () => setICloud(false));
  }, [dir]);
  return (
    <fieldset className="form" data-section="download-folder">
      <legend>Download folder</legend>
      <p className="small muted">
        Models you download are saved here, each in a folder of its own, unless you pick another place when you download. It's always one of your
        model folders, so everything in it can be shared. LM Studio, llama.cpp and other apps can open the files from here too.{ON_SERVER ? "" : ON_WINDOWS ? " Tip: pin the folder to Quick access in File Explorer to keep it one click away." : " Tip: drag the folder into Finder's sidebar to keep it one click away."}
      </p>
      <div className="address" data-testid="download-dir">
        <PathText path={dir} />
      </div>
      {iCloud && (
        <Notice tone="warn">
          This folder syncs to iCloud (Desktop &amp; Documents Folders is on), so every model saved here would also upload to iCloud. To keep
          models on {thisDevice} only, choose a folder outside Documents and Desktop, for example a new folder in your home folder.
        </Notice>
      )}
      <div className="actions">
        <button
          type="button"
          className="btn btn-ghost"
          data-action="change-download-dir"
          onClick={() => {
            onError(null);
            api()
              .chooseDownloadDir()
              .then(onChange, (e) => onError(errorText(e)));
          }}
        >
          Change…
        </button>
        {!ON_SERVER && (
          <button
          type="button"
          className="btn btn-ghost"
          data-action="show-download-dir"
          onClick={() => {
            onError(null);
            api()
              .showDownloadDir()
              .catch((e) => onError(errorText(e)));
          }}
        >
          Show in {fileBrowser}
        </button>
        )}
      </div>
    </fieldset>
  );
}

function FoldersSection({
  folders,
  downloadDir,
  detected,
  onChange,
  onError,
}: {
  folders: string[];
  downloadDir: string;
  detected: DetectedFolder[];
  onChange: (s: Settings) => void;
  onError: (msg: string) => void;
}) {
  const run = (p: Promise<Settings>) => p.then(onChange, (e) => onError(errorText(e)));
  const others = folders.filter((f) => f !== downloadDir);
  const offer = detected.filter((d) => !others.includes(d.path) && d.path !== downloadDir);
  const label = (path: string) => detected.find((d) => d.path === path)?.label;
  return (
    <fieldset className="form" data-section="folders">
      <legend>Model folders</legend>
      <p className="small muted">
        The app shares models from these folders and from Ollama, if you use it: .gguf files, and full models (a folder with config.json and
        .safetensors files), such as LM Studio's models or your Hugging Face cache. Files stay where they are.
      </p>
      <ul className="list compact" data-testid="folder-list">
        <li className="row" data-folder="downloads">
          <div className="row-main">
            <div className="row-title">Catalog downloads</div>
            <div className="row-sub small muted">
              <PathText path={downloadDir} /> · change it under Download folder
            </div>
          </div>
        </li>
        {others.map((f) => (
          <li key={f} className="row">
            <div className="row-main">
              <div className="row-title">{label(f) ?? "Folder"}</div>
              <div className="row-sub small muted">
                <PathText path={f} />
              </div>
            </div>
            <button type="button" className="btn btn-ghost btn-small" onClick={() => void run(api().removeFolder(f))}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      {offer.length > 0 && (
        <ul className="list compact" data-testid="folder-suggestions">
          {offer.map((d) => (
            <li key={d.path} className="row">
              <div className="row-main">
                <div className="row-title">{d.label}</div>
                <div className="row-sub small muted">
                  Found on {thisDevice} · <PathText path={d.path} />
                </div>
              </div>
              <button type="button" className="btn btn-ghost btn-small" onClick={() => void run(api().addFolder(d.path))}>
                Add
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="actions">
        <button type="button" className="btn btn-ghost" onClick={() => void run(api().addFolder())}>
          Add a folder…
        </button>
      </div>
    </fieldset>
  );
}

function TrustedSection({ trusted, onSave }: { trusted: TrustedPublisher[]; onSave: (t: TrustedPublisher[]) => Promise<void> }) {
  const [address, setAddress] = useState("");
  const [label, setLabel] = useState("");
  return (
    <fieldset className="form" data-section="trusted">
      <legend>Trusted publishers</legend>
      <p className="small muted">
        Models published or vouched for by these addresses show as "Verified · their name" in the Catalog and come first. Anyone can publish
        anything, so everything else stays visible, marked Unverified, and asks before downloading. A model also counts when {thisDevice} checks
        that every one of its files is identical to the source its listing names (on Hugging Face, ModelScope or the Ollama library): it then
        shows "Matches" with that source next to it, and "Official org" only when a well-known lab or publisher runs that source. None of
        this is a safety review.
      </p>
      {trusted.length > 0 ? (
        <ul className="list compact" data-testid="trusted-list">
          {trusted.map((t) => (
            <li key={t.address} className="row">
              <div className="row-main">
                <div className="row-title">
                  {t.label || "No name"}
                  {t.builtIn && (
                    <span className="pill" title="Comes with this build of Catalog. You can remove it.">
                      Built in
                    </span>
                  )}
                </div>
                <div className="row-sub small muted">
                  <code>{t.address}</code> <ViewOnBase kind="address" value={t.address} />
                </div>
              </div>
              <button type="button" className="btn btn-ghost btn-small" onClick={() => void onSave(trusted.filter((x) => x.address !== t.address))}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="small">You don't trust any publisher yet.</p>
      )}
      <form
        className="field-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (!address.trim()) return;
          void onSave([...trusted, { address: address.trim(), label: label.trim() }]).then(() => {
            setAddress("");
            setLabel("");
          });
        }}
      >
        <input value={address} placeholder="0x… publisher address" aria-label="Publisher address" spellCheck={false} onChange={(e) => setAddress(e.target.value)} name="trusted-address" />
        <input value={label} placeholder="Name (optional)" aria-label="Publisher name" onChange={(e) => setLabel(e.target.value)} name="trusted-label" />
        <button type="submit" className="btn btn-ghost" disabled={!address.trim()}>
          Trust
        </button>
      </form>
    </fieldset>
  );
}

function HfTokenSection({ onError }: { onError: (e: string | null) => void }) {
  const [isSet, setIsSet] = useState<boolean | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [token, setToken] = useState("");
  useEffect(() => {
    void api().hfTokenSet().then(setIsSet, (e) => setLoadError(errorText(e)));
  }, []);
  const save = (value: string | null) => {
    onError(null);
    api()
      .setHfToken(value)
      .then(
        (v) => {
          setIsSet(v);
          setLoadError(null);
          setToken("");
        },
        (e) => onError(errorText(e)),
      );
  };
  return (
    <fieldset className="form" data-section="hf-token">
      <legend>Hugging Face</legend>
      <p className="small muted">
        Some models (Llama, Gemma and others) are gated: Hugging Face asks you to accept their licence first. To download those, accept the licence
        on huggingface.co, then paste a read token from your Hugging Face settings here. It's {secretKept} and only ever sent to Hugging
        Face.
      </p>
      {loadError && <Notice tone="warn">{loadError}</Notice>}
      {isSet || loadError ? (
        <div className="actions">
          {isSet && (
            <span className="ok">
              <span className="dot dot-ok" /> A token is saved
            </span>
          )}
          <button type="button" className="btn btn-ghost btn-small" onClick={() => save(null)}>
            Remove it
          </button>
        </div>
      ) : (
        <form
          className="field-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (token.trim()) save(token.trim());
          }}
        >
          <label className="field">
            <input type="password" value={token} placeholder="hf_…" aria-label="Hugging Face token" autoComplete="off" spellCheck={false} onChange={(e) => setToken(e.target.value)} />
          </label>
          <button type="submit" className="btn btn-ghost" disabled={!token.trim()}>
            Save token
          </button>
        </form>
      )}
    </fieldset>
  );
}

const SPEED_PRESETS_MB = [0, 1, 2, 5, 10, 25, 50, 100];

/** A speed limit picker in MB/s: common presets plus a custom value; 0 means no limit. */
function SpeedLimit({ id, label, value, onChange }: { id: string; label: string; value: number; onChange: (bytesPerSecond: number) => void }) {
  const mb = value / 1_000_000;
  const preset = SPEED_PRESETS_MB.includes(mb);
  const [custom, setCustom] = useState(!preset);
  return (
    <label className="field" htmlFor={id}>
      <span>{label}</span>
      <div className="speed-limit">
        <select
          id={id}
          name={id}
          value={custom ? "custom" : String(mb)}
          onChange={(e) => {
            if (e.target.value === "custom") {
              setCustom(true);
              return;
            }
            setCustom(false);
            onChange(Number(e.target.value) * 1_000_000);
          }}
        >
          {SPEED_PRESETS_MB.map((p) => (
            <option key={p} value={String(p)}>
              {p === 0 ? "No limit" : `${p} MB/s`}
            </option>
          ))}
          <option value="custom">Custom…</option>
        </select>
        {custom && (
          <span className="speed-custom">
            <input
              id={`${id}-custom`}
              type="number"
              min={0.1}
              step={0.1}
              value={mb > 0 ? String(mb) : ""}
              placeholder="MB/s"
              aria-label={`${label} in MB/s`}
              onChange={(e) => onChange(Math.max(0, Math.round(Number(e.target.value || 0) * 1_000_000)))}
            />
            <span className="muted small">MB/s</span>
          </span>
        )}
      </div>
    </label>
  );
}

/**
 * Use a wallet you already have instead of the one this app made. What is pasted goes straight to
 * the app's own process, which asks before anything changes; it is never shown again here.
 */
function ReplaceWallet() {
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = () => {
    setBusy(true);
    setError(null);
    api()
      .replaceWallet(secret)
      .then(
        () => {
          setSecret("");
          // Every screen shows the wallet somewhere: start them again with the new one.
          window.location.reload();
        },
        (e) => {
          setError(errorText(e));
          setBusy(false);
        },
      );
  };
  return (
    <details className="replace-wallet" data-panel="replace-wallet">
      <summary>Use a wallet you already have</summary>
      <p className="small muted">
        Paste its private key or its recovery phrase. This app will then share, publish and vouch as that wallet. The wallet it replaces is kept in a
        backup file on {thisDevice}; show its backup first if you may need it.
        {ON_SERVER ? " What you paste is sent to the server by this browser: only do this over HTTPS or on a network you trust." : ""}
      </p>
      <form
        className="field-row"
        onSubmit={(e) => {
          e.preventDefault();
          if (secret.trim() && !busy) submit();
        }}
      >
        <input
          type="password"
          name="wallet-secret"
          value={secret}
          autoComplete="off"
          spellCheck={false}
          placeholder="Private key (0x…) or recovery phrase"
          aria-label="Private key or recovery phrase"
          onChange={(e) => setSecret(e.target.value)}
        />
        <button type="submit" className="btn" disabled={busy || !secret.trim()}>
          {busy ? "Replacing…" : "Replace wallet"}
        </button>
      </form>
      {error && error !== "Cancelled." && <Notice tone="error">{error}</Notice>}
    </details>
  );
}

type UpdateMode = "auto" | "tell" | "off";

/** How Catalog hears about a newer version, and a look on request. The choice is saved with the rest of the form. */
function UpdatesSection({ mode, onMode }: { mode: UpdateMode; onMode: (m: UpdateMode) => void }) {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [checking, setChecking] = useState(false);
  const [updateError, setUpdateError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void api()
      .updateStatus()
      .then((s) => alive && setStatus(s), () => {});
    const off = api().onUpdate((s) => setStatus(s));
    return () => {
      alive = false;
      off();
    };
  }, []);
  const check = () => {
    setChecking(true);
    void api()
      .checkUpdate()
      .then(setStatus, () => {})
      .finally(() => setChecking(false));
  };
  const options: Array<{ id: UpdateMode; label: string }> = [
    ...(CAN_INSTALL_UPDATES ? [{ id: "auto" as const, label: "Install updates automatically (downloaded in the background, installed when you restart)" }] : []),
    { id: "tell", label: CAN_INSTALL_UPDATES ? "Only tell me when there is a newer version. I decide when to install it." : "Tell me when there is a newer version" },
    { id: "off", label: "Don't look for updates" },
  ];
  const found =
    !status || status.state === "unknown" || status.state === "off"
      ? null
      : status.state === "current"
        ? "This is the latest version."
        : status.state === "ready"
          ? `Version ${status.latest} is downloaded and ready.`
          : status.state === "downloading"
            ? `Version ${status.latest} is downloading…`
            : `Version ${status.latest} is available.`;
  return (
    <fieldset data-section="updates">
      <legend>Updates</legend>
      <div role="radiogroup" aria-label="Updates" className="radio-list">
        {options.map((o) => (
          <label key={o.id} className="check">
            <input type="radio" name="updates" value={o.id} checked={mode === o.id} onChange={() => onMode(o.id)} />
            <span>{o.label}</span>
          </label>
        ))}
      </div>
      <div className="update-check small" data-update-state={status?.state}>
        <span className="muted">
          {status?.current ? `This is version ${status.current}. ` : ""}
          {found ?? (mode === "off" ? "Catalog isn't looking for updates." : "Not checked yet.")}
          {status?.checkedAt ? ` Checked ${new Date(status.checkedAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.` : ""}
        </span>
        {CAN_INSTALL_UPDATES && status?.state === "ready" ? (
          // Already downloaded: the one thing left is to restart into it.
          <button type="button" className="btn btn-small" data-action="install-update" onClick={() => void api().installUpdate().catch((e) => setUpdateError(errorText(e)))}>
            Restart to update
          </button>
        ) : status?.state === "available" && ON_WINDOWS && status.url ? (
          <button type="button" className="btn btn-small" data-action="open-release" onClick={() => void api().openRelease().catch((e) => setUpdateError(errorText(e)))}>
            See the release
          </button>
        ) : status?.state === "available" && CAN_INSTALL_UPDATES ? (
          <button type="button" className="btn btn-small" data-action="download-update" onClick={() => void api().downloadUpdate().catch((e) => setUpdateError(errorText(e)))}>
            Install it
          </button>
        ) : (
          <button type="button" className="btn btn-ghost btn-small" data-action="check-update" disabled={checking} onClick={check}>
            {checking ? "Checking…" : "Check now"}
          </button>
        )}
      </div>
      {updateError && <div className="small err">{updateError}</div>}
      {ON_WINDOWS && <small className="hint">Windows installers are unsigned. Install updates manually from the release page.</small>}
      <small className="hint">Looking for a version asks GitHub once a day. Nothing about {thisDevice} is sent.</small>
    </fieldset>
  );
}
