import type { OllamaStatus, WalletInfo } from "../../shared/api.js";
import { api, shortAddress } from "../ui.js";

export function FirstRun({
  ollama,
  wallet,
  walletError,
  onDone,
}: {
  ollama: OllamaStatus | null;
  wallet: WalletInfo | null;
  walletError: string | null;
  onDone: () => void;
}) {
  const ollamaReady = ollama ? ollama.modelsDirExists || ollama.apiReachable : null;
  return (
    <div className="firstrun" id="first-run">
      <div className="firstrun-card">
        <img className="hero-mark" src="./assets/halo-mark.svg" alt="" />
        <div className="spectrum-rule hero-rule" aria-hidden="true" />
        <h1>Welcome to Halo Models</h1>
        <p className="lead">
          Share the AI models you already have with other testers, and download theirs. Every download is checked against the publisher's
          signed fingerprint before it reaches Ollama.
        </p>

        <ol className="steps">
          <li className={ollamaReady ? "done" : ollamaReady === false ? "todo" : ""} data-step="ollama">
            <div className="step-title">Ollama</div>
            {ollamaReady === null && <div className="step-body">Looking for Ollama…</div>}
            {ollamaReady && (
              <div className="step-body">
                Found it{ollama?.modelCount ? ` — ${ollama.modelCount} model${ollama.modelCount === 1 ? "" : "s"} on this Mac` : ""}.
                {!ollama?.apiReachable && " (It isn't running right now, which is fine for sharing.)"}
              </div>
            )}
            {ollamaReady === false && (
              <div className="step-body">
                <p>
                  Halo Models works together with Ollama, the free app that runs AI models on your Mac. Install it, open it once, then come back
                  here — this screen updates by itself.
                </p>
                <button type="button" className="btn btn-primary" onClick={() => void api().openOllamaDownload()}>
                  Get Ollama
                </button>
              </div>
            )}
          </li>
          <li className={wallet ? "done" : walletError ? "todo" : ""} data-step="wallet">
            <div className="step-title">Your wallet</div>
            <div className="step-body">
              {wallet && (
                <p>
                  We made one for you: <code>{shortAddress(wallet.address)}</code>. It signs what you share and collects your points. It stays on
                  this Mac{wallet.keychainProtected ? ", locked by your keychain" : ""}. You can view a backup later in Settings.
                </p>
              )}
              {!wallet && !walletError && "Creating a wallet for you…"}
              {walletError && `Couldn't create your wallet: ${walletError}`}
            </div>
          </li>
        </ol>

        <button type="button" className="btn btn-primary btn-large" id="get-started" disabled={!ollamaReady || !wallet} onClick={onDone}>
          Get started
        </button>
      </div>
    </div>
  );
}
