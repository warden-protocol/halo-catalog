import { NO_WARRANTY_NOTE, type OllamaStatus, type WalletInfo } from "../../shared/api.js";
import { useDownloadDir } from "../targets.js";
import { api, ON_SERVER, ON_WINDOWS, PathText, shortAddress, thisDevice } from "../ui.js";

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
  const ollamaFound = ollama ? ollama.modelsDirExists || ollama.apiReachable : false;
  const downloadDir = useDownloadDir();
  return (
    <div className="firstrun" id="first-run">
      <div className="firstrun-card">
        <img className="hero-mark" src="./assets/halo-mark.svg" alt="" />
        <div className="spectrum-rule hero-rule" aria-hidden="true" />
        <h1>Welcome to Halo Catalog</h1>
        <p className="lead">
          Download open-weight models from Hugging Face, the Ollama library, ModelScope or other people, keep them in one place, and share the
          ones you have. Every download is checked file by file before it's saved. Running models is up to the app you like: LM Studio,
          llama.cpp, Ollama, transformers{ON_WINDOWS ? "" : " or MLX"}.
        </p>

        <ol className="steps">
          <li className={ollama ? "done" : ""} data-step="models">
            <div className="step-title">Your models</div>
            {ollama === null && <div className="step-body">Looking for models on {thisDevice}…</div>}
            {ollama && (
              <div className="step-body">
                <span>
                  Downloads go to your Halo Catalog folder{downloadDir ? <>, <PathText path={downloadDir} />,</> : ""} and everything there can be shared.
                  Add other folders, like LM Studio's or the Hugging Face cache, in Settings.
                </span>
              </div>
            )}
          </li>
          <li className={ollama ? "done" : ""} data-step="ollama">
            <div className="step-title">Ollama (optional)</div>
            <div className="step-body">
              <span>
                {ollamaFound
                  ? `Found Ollama${ollama!.modelCount ? ` with ${ollama!.modelCount} model${ollama!.modelCount === 1 ? "" : "s"}` : ""}. Those can be shared too, and downloads can go straight into it.`
                  : "You don't need Ollama. It's one way to run models; LM Studio, llama.cpp and others can open the files in your Halo Catalog folder."}
                {ollama && !ollamaFound && (
                  <>
                    {" "}
                    <button type="button" className="link" onClick={() => void api().openOllamaDownload()}>
                      Get Ollama
                    </button>{" "}
                    if you'd like to run models with it.
                  </>
                )}
              </span>
            </div>
          </li>
          <li className={wallet ? "done" : walletError ? "todo" : ""} data-step="wallet">
            <div className="step-title">Your wallet</div>
            <div className="step-body">
              {wallet && (
                <p>
                  We made one for you: <code>{shortAddress(wallet.address)}</code>. It signs what you share. It stays on {thisDevice}
                  {wallet.keychainProtected ? (ON_SERVER ? ", sealed with this server's password" : ON_WINDOWS ? ", encrypted" : ", locked by your keychain") : ""}. You can view a backup later in Settings. Listings you
                  publish are public and permanent, and people you share with can see your IP address.
                </p>
              )}
              {!wallet && !walletError && "Creating a wallet for you…"}
              {walletError && `Couldn't create your wallet: ${walletError}`}
            </div>
          </li>
        </ol>

        <p className="small muted" data-no-warranty>
          {NO_WARRANTY_NOTE}
        </p>
        {/* Pinned to the bottom of the window while the page scrolls, so it's never below the fold. */}
        <div className="firstrun-foot">
          <button type="button" className="btn btn-primary btn-large" id="get-started" disabled={!wallet} onClick={onDone}>
            Get started
          </button>
        </div>
      </div>
    </div>
  );
}
