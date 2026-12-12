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
          Share the AI models you already have with other testers, and download theirs or get new ones from Hugging Face, the Ollama library
          or ModelScope. Every download is checked file by file before it's saved. It works with whatever you use to run models: Ollama, LM
          Studio, llama.cpp, transformers or MLX.
        </p>

        <ol className="steps">
          <li className={ollama ? "done" : ""} data-step="models">
            <div className="step-title">Your models</div>
            {ollama === null && <div className="step-body">Looking for models on this Mac…</div>}
            {ollama && (
              <div className="step-body">
                {ollamaReady
                  ? `Found Ollama${ollama.modelCount ? ` with ${ollama.modelCount} model${ollama.modelCount === 1 ? "" : "s"}` : ""}. `
                  : ""}
                You can add folders with model files (LM Studio, the Hugging Face cache, anything else) in Settings, or get a model from
                Hugging Face, the Ollama library or ModelScope. You don't need any particular app.
                {!ollamaReady && (
                  <>
                    {" "}
                    <button type="button" className="link" onClick={() => void api().openOllamaDownload()}>
                      Get Ollama
                    </button>{" "}
                    if you'd like a simple way to run them.
                  </>
                )}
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

        <button type="button" className="btn btn-primary btn-large" id="get-started" disabled={!wallet} onClick={onDone}>
          Get started
        </button>
      </div>
    </div>
  );
}
