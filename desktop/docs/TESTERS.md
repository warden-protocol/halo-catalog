# Halo Catalog — tester guide

Halo Catalog downloads, catalogues and shares open-weight models: get new ones straight from Hugging Face, the Ollama library, ModelScope, a link or other testers, keep them in one folder, and share what you have. Running models is up to the app you like: LM Studio, llama.cpp, Ollama, transformers or MLX. This is a proof of concept on a test network. It is separate from production Halo.

## Before you start

1. Have your **indexer address** ready. The test organiser sends it with your invite.
2. Optional: an app to run models, such as LM Studio, llama.cpp or Ollama (https://ollama.com/download). Halo Catalog doesn't need any of them to download, share or publish.

## Install

**Updating from Halo Models?** It's the same app under a new name. Install Halo Catalog, then move the old **Halo Models** app to the Bin. Your wallet, settings, shared models and Hugging Face token carry over: the app keeps its data folder and keychain entry.

1. Download the file for your Mac:
   - Apple silicon (M1 or later): `Halo Catalog-<version>-mac-arm64.dmg`
   - Intel: `Halo Catalog-<version>-mac-x64.dmg`
2. Open the `.dmg` and drag **Halo Catalog** into **Applications**.
3. **First launch only:** this test build isn't signed by Apple, so macOS blocks a normal double-click.
   - In Applications, **right-click** (or Control-click) **Halo Catalog** and choose **Open**.
   - Click **Open** in the dialog.
   - If macOS only offers "Move to Bin" or "Done", click **Done**. Then go to **System Settings → Privacy & Security**, scroll down to the message about Halo Catalog, and click **Open Anyway**.
   - After that, Halo Catalog opens normally.

## Using it

- **First run.** The app looks for models on your Mac and creates a wallet for you. Downloads go into your **Halo Catalog folder** (`~/Halo/Catalog`, in your home folder; it never syncs to iCloud), each model in a folder of its own; change it in **Settings → Download folder**. Everything in it can be shared, and LM Studio, llama.cpp and other apps can open the files there. The wallet signs what you share. You never need to type a seed phrase.
- **Settings.** Paste the indexer address from your invite and click **Save settings**.
- **My models.** Models in your Halo Catalog folder, in Ollama if you use it, and in the folders you add in **Settings → Model folders** (LM Studio, the Hugging Face cache, any folder). That includes full safetensors models, not just GGUF files. Switch **Share** on for any model.
  - If other testers already share the same model, it starts sharing straight away. There is no fee.
  - If the model is new to the network, the app first publishes it. Publishing costs a very small network fee (well under one cent), paid in ETH on Base. If your wallet is empty, the app shows your wallet address. Ask the organiser for a little test ETH.
- **Get a model.** Pick where it comes from:
  - **Hugging Face:** start typing (for example "qwen" or "llama 3.2") or paste a model name or link. For GGUF models, the app recommends a size that fits your Mac's memory. For full models (safetensors), it lists the files it will download. Files that could run code (pickle `.bin`/`.pt`, Python) are skipped, and the app says why.
  - **Ollama library:** type a name like `llama3.2:3b`. You don't need the Ollama app for this.
  - **ModelScope:** paste a name like `Qwen/Qwen2.5-0.5B-Instruct`.
  - **Direct link:** paste an https link to a `.gguf` or `.safetensors` file. If the website lists the SHA-256, paste that too.
  Then choose where it goes: the **Halo Catalog folder** (the default), the **Hugging Face cache** (used by transformers, MLX, vLLM and LM Studio), **Ollama** (to run it with Ollama) or **another folder**. The app remembers your last choice. Ollama library models saved to a folder become a GGUF file plus a `Modelfile` that keeps Ollama's chat template and settings (`ollama create <name> -f Modelfile` rebuilds it). When it's done, you can share it straight away.
  - A GGUF that can't work is refused before the download starts: a model split into several files with parts missing from the repository is shown as unavailable, and a single file whose header says it is one part of a split model is refused with the reason, after reading only its first few hundred KB.
  - Gated models (Llama, Gemma and others) need a Hugging Face token: accept the licence on huggingface.co, then paste a read token in **Settings → Hugging Face**.
- **Catalog.** Models other testers share. Models someone you trust published come first, marked **Verified · their name** (add publishers in **Settings → Trusted publishers**). So do models whose every file the app found identical to the source their listing names on Hugging Face, ModelScope or the Ollama library: those read **Matches** with the source next to it, plus **Official org** when a well-known lab or publisher runs that source. A match means identical to the named source. It is not a safety review. Everything else is under **Unverified**: you can still download it, but the app asks first, because anyone can publish anything. **Details** shows who published a model and its chat template. Pick where it goes (the Halo Catalog folder by default) and click **Download**: every file is checked against the publisher's signed fingerprint. If nobody is sharing a model right now but it came from Hugging Face or ModelScope, the files come from there instead, checked the same way.
- **Where a model comes from.** A model you got through **Get a model** remembers where it came from, even if you move or rename its files, and sharing it records that source so everyone can check the files against it. For files that were already on your Mac (LM Studio, the Hugging Face cache, Ollama), the app works it out and only records it after checking every file against that source. If a model you already published shows as unverified but its files match a known source, **My models** offers **Add its source**: one small transaction that publishes the same files with the same name and licence, now naming the source.
- **Licences.** When you publish, you state the licence the files were released under. It is signed and permanent. The app fills it in only from the source's own model card, and says so; otherwise you choose. Everywhere else a licence is shown as the publisher's statement, next to what the source says when the app could read it. A model that is gated at its source says so, and asks before downloading.
- **Public and permanent.** Listings you publish stay on Base for good, and people you share with can see your IP address. Models come from third parties and are provided as is.
- **Vouching.** On a model's page (**Publishers**, or the **Use this model** panel), **Vouch for this model** signs on Base, from this app's wallet, that these exact files match the listing. It costs a tiny transaction fee and makes the model verified for people who trust your address; anyone can vouch, but a vouch only counts for the people who trust that address. The page lists who vouched.
- **Activity.** Shows what you're sharing and how your spot checks went. Now and then the network asks you for a random piece of a model you share. Answering shows you really have the files, so you count as a seeder and others can rely on the seeder numbers they see.
- **Closing the window** doesn't stop sharing. Halo Catalog stays in the menu bar (the ring icon at the top of the screen). To stop completely, choose **Quit Halo Catalog** from that menu.

## Good to know

- **Keychain prompt.** Your wallet's password is kept in the macOS keychain. After an update, macOS may ask whether Halo Catalog may use it. Click **Always Allow**.
- **Sharing outside your home network.** Other testers need to reach your Mac to download from you, and the network needs to reach it for you to count as a seeder. Put your public IP address in **Settings → Public address** and forward the listening port (6881 by default) on your router.
- **Backing up your wallet.** Go to **Settings → Show backup**. Keep the words private. If you delete the app's data without a backup, your wallet is gone.
- **App data** is stored in `~/Library/Application Support/halo-models-desktop` (the folder kept its old name, so nothing moves when you update).

## For maintainers: signed and notarised builds

Signing is wired up. `npm run package:mac` builds an app that opens with a normal double-click: Developer ID signature, hardened runtime, notarised by Apple, ticket stapled. Once testers get signed builds, the right-click → Open step above goes away, and so do repeated keychain prompts after updates.

What the Mac doing the build needs:

1. **A "Developer ID Application" certificate with its private key** in the login keychain. This is the only certificate type Apple accepts for apps distributed outside the App Store. "Apple Development" and "Apple Distribution" / "Mac App Distribution" certificates won't work.
   - In Xcode: Settings → Accounts → (team) → Manage Certificates → **+** → **Developer ID Application**.
   - Only the team's Account Holder, or an Admin who has been given access to Developer ID certificates, can create one.
   - Another Mac can export it as a `.p12` and set `CSC_LINK` / `CSC_KEY_PASSWORD` instead.
2. **Notarisation credentials**, either:
   - a notarytool keychain profile: `xcrun notarytool store-credentials halo-notary --apple-id <apple id> --team-id <TEAM ID> --password <app-specific password>`, then `export APPLE_KEYCHAIN_PROFILE=halo-notary`, or
   - an App Store Connect API key: `APPLE_API_KEY` (path to the `.p8`), `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`.

`scripts/preflight-sign.cjs` checks both before building. Afterwards, `scripts/verify-signed.cjs` runs `codesign --verify --deep --strict`, `stapler validate` and `spctl --assess` on each app, which are the same checks a tester's Mac makes. The entitlements are in `build/entitlements.mac.plist`: only `allow-jit` and `allow-unsigned-executable-memory`, which Electron needs. There is no App Sandbox, so incoming BitTorrent connections need no entitlement. Prebuilt native modules for other platforms are left out of the bundle.

`npm run package:mac:unsigned` still produces an unsigned build for quick local tests.

Auto-update (electron-updater) is out of scope for this proof of concept.
