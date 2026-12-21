<p align="center"><img src="desktop/src/renderer/assets/halo-mark.svg" alt="Halo" width="96" height="96"></p>

<h1 align="center">Catalog</h1>

Catalog is an open catalog of open-weight AI models that nobody owns, with the files shared peer-to-peer. This repository (`halo-catalog`) holds all of it: the registry contract, the indexer, the apps and the command line.

## Download

| For | Get it | Then |
|---|---|---|
| **Mac** (Apple silicon, macOS 13 or later) | [**Catalog for Mac**](https://github.com/warden-protocol/halo-catalog/releases/latest/download/Catalog-mac-arm64.dmg) | Open the `.dmg` and drag Catalog into Applications |
| **Windows** 10 and 11 (x64) | [**Catalog for Windows**](https://github.com/warden-protocol/halo-catalog/releases/latest/download/Catalog-win-x64-setup.exe) | Run it. It isn't signed yet: if SmartScreen warns, choose "More info", then "Run anyway" |
| **umbrelOS** | App Store → ⋯ → Community App Stores | Add `https://github.com/warden-protocol/halo-umbrel-store`, then install Catalog |
| **ZimaOS, CasaOS** | App Store → add source | Add `https://cdn.jsdelivr.net/gh/warden-protocol/halo-catalog@homelab-store/store.json`, then install Catalog |
| **Any server with Docker** (x86-64, ARM) | `ghcr.io/warden-protocol/halo-catalog` | [Run it on a server](#run-it-on-a-server-docker) |
| **An indexer** of your own | `ghcr.io/warden-protocol/halo-catalog-indexer`, or the Linux package in the [latest release](https://github.com/warden-protocol/halo-catalog/releases/latest) | [Run your own indexer](#run-your-own-indexer) |

The apps update themselves. Every file, with its SHA-256, is in the [latest release](https://github.com/warden-protocol/halo-catalog/releases/latest).

**The problem it addresses.** Open models live on a handful of websites. A model can be taken down, a mirror can serve altered files, and a copy passed along by someone else comes with no way to tell whether it is the real thing.

**What it does about it.**

- **A listing is a signed statement**: "these exact files, by SHA-256, are this model, under this licence, from this source". Listings are published as events on Base through a registry contract that has no owner and no admin. Nobody, Halo included, can edit or remove one.
- **The files are not stored by anyone in particular.** They move over BitTorrent between people who already have them, or come straight from the source the listing names (Hugging Face, the Ollama library, ModelScope, a link).
- **Anyone can run the catalog.** An indexer reads the listings from Base and serves a searchable catalog. Every indexer arrives at the same one, and the apps compare them.
- **Every download is checked** against the signed SHA-256 list before it is saved, whoever sent it. A listing whose files match the source it names, or whose publisher you trust, shows as verified.

**What it is not.** It does not run models: use LM Studio, llama.cpp, Ollama, transformers, MLX or whatever you like with the files. It is not a hosting service, and a listing says nothing about whether a model is safe or what its licence allows. It has no token. It is separate from production Halo: nothing here talks to the Halo relay, vault or production indexer.

## What is in this repository

| Piece | What it is for | Where |
|---|---|---|
| **Catalog for Mac** | Browse the catalog, download from any source, keep models in one folder, share what you have | `desktop/` |
| **Catalog server** (Docker) | The same app for a machine that stays on, opened from a browser | `Dockerfile`, [Run it on a server](#run-it-on-a-server-docker) |
| **Indexer** (Docker, Linux package, CLI) | Reads the registry and serves the catalog page and API. Run your own | `src/indexer/`, `Dockerfile.indexer`, [Run your own indexer](#run-your-own-indexer) |
| **`halo-share`** command line | Everything the apps do, scriptable: publish, share, download, verify | `src/cli.ts`, [Usage](#usage) |
| **Registry contract** | The on-chain record of listings: events only, no owner, no upgrade path | `contracts/` |
| **Protocol and checks** | The formats, and how to check a listing with standard tools only | [PROTOCOL.md](PROTOCOL.md), [VERIFY.md](VERIFY.md), [THREAT_MODEL.md](THREAT_MODEL.md) |

The registry is live on Base mainnet at `0xdbe000832AEAB2c6Bb61ee40dfdB08262E641B1a` (deployed in block 69409160).

## How it works, in short

1. **Publish.** Someone who has a model's files signs a listing with their wallet (the file hashes, a name, the licence, the source) and sends it to the registry. This costs a network fee of well under a cent, which a [gas sponsor](#gas-sponsors) can pay instead. Publishing the same files again adds a voice to the same listing; it does not make a second model.
2. **Index.** Indexers read the registry's events, check every signature, and build the catalog. They also check the named source where they can, and test at random that the people who say they are sharing a file really have it.
3. **Find.** An app asks one or more indexers. The app checks the signatures again itself, so an indexer can hide a listing but cannot forge one.
4. **Download.** The files come from other people over BitTorrent, from the named source, or from both. Each piece is checked on arrival and each whole file against the listing's SHA-256 before it is kept.
5. **Share.** Whoever has the files can share them from where they already are, with no copy made. Sharing something already listed costs nothing.

### The same thing as a picture

```mermaid
flowchart TB
    P["<b>Publisher</b><br/>has the model files"]
    L["<b>Signed listing</b><br/>SHA-256 of every file<br/>name, licence, source<br/>signed by the publisher's wallet"]
    R[("<b>Registry on Base</b><br/>events only<br/>no owner, no admin, no upgrade")]
    I1["<b>Indexer</b><br/>run by anyone"]
    I2["<b>Indexer</b><br/>run by anyone else"]
    A["<b>Your app</b><br/>checks the signature again<br/>knows the SHA-256 it must get"]
    S["<b>People sharing</b><br/>BitTorrent"]
    U["<b>Named source</b><br/>e.g. Hugging Face"]
    V{"Does every file match<br/>the SHA-256 in the listing?"}
    K["<b>Kept</b><br/>and can be shared on"]
    X["<b>Thrown away</b>"]

    P -- "1 signs" --> L
    L -- "2 one transaction" --> R
    R -- "3 same events, same rules" --> I1
    R -- "3 same events, same rules" --> I2
    I1 -- "4 catalog + signed listing" --> A
    I2 -. "second opinion" .-> A
    S -- "5 pieces of the files" --> A
    U -. "5 or the files directly" .-> A
    A --> V
    V -- yes --> K
    V -- no --> X
    K -. "6 shares from where the files are" .-> S
```

**Why the catalog can't be rewritten**

- **The registry only writes events.** It has no owner, no admin key and no way to be upgraded, so there is no function that edits or deletes a listing. A listing, once in a block on Base, is there for as long as the chain is.
- **Every listing carries its publisher's signature.** Changing one character of a listing breaks the signature, and anyone can check it without asking anyone.
- **The catalog is not stored anywhere special.** Every indexer rebuilds it from the same events with the same rules and publishes a fingerprint of the result. Two indexers that disagree at the same block are visibly different, and anyone can start a third and see for themselves.
- **An indexer can hide a listing from its own page, but not forge one.** The app checks signatures itself and can ask several indexers.

**Why a torrent from a stranger can be trusted to be the right files**

- **The listing names the files by their SHA-256**, and that listing is what was signed and put on the chain. The torrent is only a way to move bytes.
- **Each piece is checked as it arrives** against the torrent's hashes, so a bad sender is dropped early.
- **Each whole file is hashed when it is complete** and compared with the SHA-256 in the listing. A file that differs by one byte is thrown away and never reaches your models folder.
- **So it doesn't matter who sends the bytes.** The people sharing are never trusted; the hash is.

**What that does and doesn't prove.** It proves you received exactly the files the listing describes. It does not prove the listing describes what its name says: anyone can publish a listing. That is what the two marks are for: "Matches" followed by the source's name means your machine confirmed the files are byte-identical to the source the listing names, and "Verified" means an address you trust published or vouched for it. Neither is a safety review. See [Trust, verification and abuse resistance](#trust-verification-and-abuse-resistance).

The sections from [How it works in detail](#how-it-works-in-detail) on go through each part.

## Get started

- **Download it:** see [Download](#download).
- **Run the Mac app from source:** `cd desktop && npm install && npm start`. The Windows installer builds with `npm run package:win:unsigned` (on Windows or a Mac).
- **Run it on a home server:** [Run it on a server (Docker)](#run-it-on-a-server-docker). On umbrelOS, ZimaOS or CasaOS, install it from the app store: see [homelab/](homelab/README.md).
- **Run an indexer:** [Run your own indexer](#run-your-own-indexer).
- **Use the command line:** `npm install`, then `npm run cli -- --help`. See [Usage](#usage).
- **Check a listing yourself**, with `cast`, `curl`, `jq` and `shasum` only: [VERIFY.md](VERIFY.md).

This is early software and has had no external audit. Read [Limitations](#limitations) before relying on it.

## Status

Everything below is built and tested: 224 unit and integration tests (including property tests of the GGUF and safetensors parsers), plus `npm run mesh`, which runs the full flow end to end with real processes.

| Piece | Where |
|---|---|
| Signed manifests (EIP-712), Ollama scan, file policy, verify, install | `src/manifest.ts`, `src/ollama.ts` |
| `ModelRegistry`: event-only, no owner, admin, storage or upgrade path | `contracts/` (Foundry) |
| Deterministic one-torrent-per-blob (same blob → same infohashes for everyone); hybrid BitTorrent v1 + v2 with a SHA-256 hash tree | `src/torrent.ts`, `src/merkle.ts` |
| Indexer that anyone can run; rebuilds the catalog from chain events, or starts from another indexer's snapshot | `src/indexer/` |
| Seeding challenges (random piece over the BitTorrent wire, checked against the SHA-256 tree; SHA-1 for older v1 torrents) | `src/challenge.ts`, `src/hashproof.ts`, `src/indexer/` |
| Engines: built-in WebTorrent and your own Transmission (JSON-RPC) | `src/engine/` |
| `publish` / `seed` / `pull` / `indexer` / `attest` / `deploy-registry` CLI | `src/cli.ts`, `src/commands/` |
| Plain GGUF files (LM Studio, Hugging Face cache, any folder): scan, share in place, install into Ollama | `src/gguf.ts`, `src/folders.ts`, `src/install.ts` |
| Direct Hugging Face downloads, pinned to a commit and checked against HF's SHA-256 | `src/hf.ts` |
| Sources: Hugging Face (any repo, plus search), the Ollama library, ModelScope, a plain link | `src/sources/`, `src/download.ts` |
| File safety policy for repository files (safetensors header check, pickle and code refused) | `src/safety.ts` |
| Repository snapshots (kind `"repo"`), the Hugging Face cache layout, upstream fallback | `src/manifest.ts`, `src/hfcache.ts`, `src/repos.ts`, `src/upstream.ts` |
| macOS app (Catalog) | `desktop/` |
| The same app as a server with a web interface (Docker) | `desktop/src/server/`, `Dockerfile` |
| Indexer as a Docker image and a Linux package | `Dockerfile.indexer`, `docker/indexer/`, `scripts/package-indexer-linux.sh` |
| GGUF pre-download check (split parts, adapters, projectors) from a range read | `src/ggufcheck.ts` |

### What `npm run mesh` proves

It runs on a local chain with two independent indexers and four Ollama installs:

1. Operator A publishes a model on-chain, and operator B attests that it holds identical files.
2. A and B both seed in place.
3. Consumer C pulls the model by name. The client verifies the signature and every SHA-256, then installs the model into Ollama's layout.
4. A goes offline, and consumer D still pulls the model from B alone.
5. Both indexers independently challenge the seeders. B passes and counts as a seeder; offline A fails and doesn't.

## How it works in detail

The steps below follow a model kept in Ollama. Plain GGUF files and whole repositories work the same way; the sections after this one cover them.

1. **Manifest.** `halo-share manifest <model>` reads the model from Ollama (`~/.ollama/models`). Ollama stores each file under its own SHA-256, so the files are already content-addressed. The command checks the file policy and signs a manifest with the operator wallet (EIP-712). Each manifest carries two hashes:
   - `filesId` covers only the file hashes. It is the model's identity: two operators with identical bytes get the same `filesId`.
   - `manifestHash` covers everything else (name, licence, upstream repo, torrent references).
2. **File policy.** Only Ollama layer types on the allowlist are accepted. Weights, projectors and adapters must start with the `GGUF` magic bytes, which rules out pickle formats (`.bin`, `.pt` and similar run code when loaded). Small layers such as templates and params are capped at 1 MiB. Paths must be exactly `blobs/sha256-<hex>`.
3. **Verify and install.** The client checks the signature, recomputes both hashes, re-hashes every downloaded file, and only then writes the Ollama manifest. The model then appears in `ollama list` without being re-imported.

### Plain GGUF files and Hugging Face

Models don't have to live in Ollama. A manifest has a `kind`:

- `"ollama"`: an Ollama model. Files are its blobs (`blobs/sha256-<hex>`) and the raw Ollama manifest is embedded. Unchanged since the first release; its EIP-712 typed data (`ModelManifest`) is unchanged too, so old signatures stay valid.
- `"files"`: plain GGUF files under their original names: one file, or a complete llama.cpp split set (`-00001-of-0000N.gguf`), plus any `mmproj` projector. Signed with a separate typed struct, `ModelFilesManifest`, which also names the kind, so a signature for one kind can't be passed off as the other.

Both kinds hash every file with plain SHA-256, and every torrent is still named `sha256-<hex>`. That means the same weights join one swarm whether they sit in Ollama, LM Studio or the Hugging Face cache. Folder files are seeded in place through a `sha256-<hex>` symlink, so nothing is copied. Hugging Face cache blobs are already named by their SHA-256, so they need no hashing. Other files are hashed once, and the hash is cached by path, size and modification time.

**Installing a GGUF into Ollama without Ollama running.** The verified files become blobs, and then the app writes the config blob and the manifest the way `ollama create` does (server/create.go):

```json
{"model_format":"gguf","model_family":"<general.architecture>","model_families":["<arch>"],"model_type":"<parameter count, e.g. 3.2B>","file_type":"<quantization, e.g. Q4_K_M>"}
```

The layers are the weights (`application/vnd.ollama.image.model`, one per split part, in order), then any projector. A split set also gets `"requires":"0.35.0"`, the first Ollama version that loads split GGUFs. A few architectures get the renderer, parser and stop token that `ollama create` adds for them (gemma4, laguna, nemotron_h).

**Chat templates.** The app writes no template layer. Ollama 0.30 and later fall back to the GGUF's own `tokenizer.chat_template` when a model has no Go template: `ollama show` reports `template_source: gguf_chat_template`. This was checked against a real Ollama 0.40.22: a model installed by the app chats with the embedded template. Before 0.30, Ollama used `{{ .Prompt }}` for such a model, so chat replies would come out badly formatted. Testers need a current Ollama. GGUFs without an embedded template also get raw completion, and Ollama warns about that in its own log.

**Hugging Face.** `halo-share hf org/repo[@revision]` (or Get a model in the app) resolves the revision to a commit and lists the repo's `.gguf` files from the tree API. Their `lfs.oid` is the SHA-256. The download goes straight from `huggingface.co/<repo>/resolve/<commit>/<file>` to this machine, resumes if interrupted, and is refused unless its SHA-256 matches. The model installs as `hf.co/<org>/<repo>:<quant>`, Ollama's own naming. Sharing it afterwards records `upstream: <repo>@<commit>`. A manifest matches its source only when *every* file in it is in that repo at that commit: all split parts and projectors of a `"files"` manifest, every file at its path for a `"repo"` snapshot. A kind `"ollama"` manifest that names a Hugging Face or ModelScope repo is never a match, because Ollama's own layers (config, template, parameters, system prompt, adapter) are not files of a weights repo; the app shares models it installed from Hugging Face as kind `"files"`, which can be checked. Gated repos, which need a Hugging Face login, are not supported yet.

### Getting models from anywhere

Catalog (the app) and `halo-share` work with any downloader and any runtime. A model can come from four sources, all downloaded straight to this machine (Halo hosts nothing) and all verified before anything is installed:

| Source | Spec | Pinned to | Verified by |
|---|---|---|---|
| Hugging Face | `hf:org/repo[@rev]`, any huggingface.co / hf.co link (incl. `/blob/`, `/resolve/`, `?revision=`) | the resolved commit | LFS files: `lfs.oid` (SHA-256). Small non-LFS files: the git blob id (sha1 of `blob <len>\0` + content); their SHA-256 is computed for the manifest |
| Ollama library | `ollama:llama3.1:8b`, `user/model:tag`, ollama.com links | the manifest bytes (its SHA-256) | every layer is named by its SHA-256 |
| ModelScope | `modelscope:org/repo[@rev]`, modelscope.cn links | the branch's commit sha | the SHA-256 ModelScope lists for every file |
| Direct link | any `https://…/file.gguf` or `.safetensors` | — | the expected SHA-256 if given; it is always computed and printed |

A Hugging Face repo offers each GGUF quantization separately (as before) and, for safetensors models, a **whole-repo snapshot**: config, tokenizer, chat template, licence and every `*.safetensors` shard. `--include` / `--exclude` globs narrow it; a `*.safetensors.index.json` that names a missing shard marks the snapshot incomplete. Ollama library models install into Ollama's store without the Ollama app (blobs plus the manifest, byte for byte), or are saved to a folder as the GGUF weights (and projector) under readable names plus a `Modelfile` with Ollama's template, system prompt, parameters and licence (and the template on its own as `<model>-<tag>.template`). The same works for Ollama models downloaded from peers.

**Unusable GGUFs are refused before downloading.** A split model works only with every part. Listings show split sets with parts missing from the repo as unavailable, with the reason. Before any GGUF download (every source, peers and the upstream fallback) the start of each weights file is read (HTTP range request, the first torrent pieces, or a local copy) and its `split.no` / `split.count` and `general.type` checked against the files being downloaded: a lone part, parts out of order, or an adapter or projector chosen as the model is refused with a plain reason. The read grows 512 KB → 4 MB → 16 MB → 48 MB only until the metadata is complete (a large-vocabulary first part keeps its split keys after the vocabulary, about 11 MB in); errors, timeouts and servers that ignore Range make the check step aside, and the finished files are still checked (`src/ggufcheck.ts`).

ModelScope's API was checked against the live service: `GET /api/v1/models/<id>/revisions` gives `{Revision, Sha}` per branch and tag, `GET /api/v1/models/<id>/repo/files?Revision=<sha>&Recursive=true` lists `{Path, Size, Sha256, IsLFS, Type}`, and `GET /models/<id>/resolve/<sha>/<path>` serves the bytes.

**Gated models.** Set `HF_TOKEN` or paste a token in Settings. The desktop app uses the system's secure storage and the server seals the token with its password. Only huggingface.co receives the token. Redirects never carry it to the CDN. Without a token, a gated repo hides its fingerprints, and the app says it needs one instead of showing an empty model.

**Upgrading an older desktop profile.** Halo Catalog encrypts any older plaintext wallet passphrase or saved token before using it. If this fails, Settings shows a warning and the original files stay in place. Unlock secure storage and restart the app. You can still confirm **Show backup** to recover your wallet, or remove the saved token. Keep any older copies of the profile private.

**Finding a model.** The app (and `src/sources/hfsearch.ts`) searches `GET https://huggingface.co/api/models?search=…&sort=downloads|trendingScore&filter=gguf|safetensors&expand[]=…`, shows popular models before you type, says whose model each result is (original, variant or unofficial) and whether it is gated, and recommends a GGUF size: Q4_K_M when it fits in 75% of this machine's memory, otherwise the largest that fits.

**Install targets.** `ollama` (GGUF models), `hf-cache` and `folder`. The Hugging Face cache target writes huggingface_hub's own layout, so transformers, vLLM, MLX and LM Studio find the model without downloading it again:

```
~/.cache/huggingface/hub/models--<org>--<name>/blobs/<etag>               # SHA-256 for LFS files, git blob id otherwise
~/.cache/huggingface/hub/models--<org>--<name>/snapshots/<commit>/<path>   # relative symlink to ../../blobs/<etag>
~/.cache/huggingface/hub/models--<org>--<name>/refs/main                   # the commit
```

A fresh download from the Hub moves `refs/<branch>`; a copy from peers only creates a missing ref. Folder saves keep relative paths in `<folder>/<repo name>/` and leave a hidden `.halo-source.json` with the upstream, so sharing the folder later records where it came from. A folder with that note (or a diffusers `model_index.json`) is read as one model with all its subfolders, so an image or video model's components stay together.

### File safety policy

Repository files are allowed only if they are plain data:

- weights: `*.safetensors` (header checked: 8-byte little-endian length, a JSON table, tensor offsets inside the file) and `*.gguf` (magic bytes);
- `*.json` (must parse), `tokenizer.model` and other SentencePiece models (including Mistral's versioned `tokenizer.model.v3` and `spm.model`), `*.tiktoken` and `tiktoken.model`, `merges.txt` / `vocab.txt` and other `.txt`, `*.jinja` chat templates, `*.md`, `LICENSE` / `NOTICE` / `USAGE_POLICY`.

Refused, with the reason shown: pickle formats (`.bin`, `.pt`, `.pth`, `.ckpt`, `.pkl`, `.joblib`, `.npy`, …), which run code when loaded, and program code (`.py`, `.sh`, `.so`, `.js`, `.ipynb`, …). Anything else (`.h5`, `.onnx`, images) is skipped as not on the list. Non-weights files are capped at 64 MiB. Paths must be relative, without `..`, hidden segments or unusual characters, at most 8 levels deep, and unique ignoring case.

### Repository snapshots: manifest kind `"repo"`

A third manifest kind holds a multi-file snapshot. Each file keeps its relative path and carries a `role` (`weights`, `config`, `tokenizer`, `template`, `docs`) and a media type that must match its name; `format` is `"safetensors"` or `"gguf"` after the weights; the optional upstream is `{source: "huggingface" | "modelscope", repo, revision: <40-hex commit>, ref?}`. `filesId` is still the SHA-256 over the sorted `(sha256, size)` pairs. It is signed with its own EIP-712 primary type, which names the kind:

```
ModelRepoManifest(bytes32 manifestHash, bytes32 filesId, string kind, string name, string license)
```

Kinds `"ollama"` and `"files"`, their typed data and existing signatures are unchanged (a fixture signed by the previous code is verified in the tests). Seeding still uses one torrent per distinct file named `sha256-<hex>`, so a tokenizer or shard shared by several models is one swarm. HF cache snapshots and plain model folders (a folder with `config.json` and `*.safetensors`, such as LM Studio's MLX models) are found by `scan` / `seed --folder` and shared in place. The indexer accepts the new kind with no configuration change (an indexer started before this change must be restarted to run the new code); its witness checks every file at its path: LFS SHA-256s from Hugging Face's listing, small files fetched (within a budget) and hashed, or ModelScope's listed SHA-256s.

**Upstream fallback.** When a file has no seeders, or peers stall or send bad bytes, `pull` downloads it from the manifest's upstream instead: the Hugging Face or ModelScope repo at the signed commit, or the Ollama library for a library model. It is checked against the signed SHA-256 like peer data. `--no-upstream` turns this off. Peers count as stalled after 2 minutes without data (`--stall <seconds>`), or after 15 seconds when nobody is known to be there: no seeder is listed, or the ones listed haven't passed a challenge lately. The stall ends every wait, including the wait for a torrent's metadata when no indexer serves the `.torrent`. After the first stall the rest of that model's files go straight to the upstream instead of waiting on peers once per file. When there is no upstream either, `pull` stops after the short stall (a minute when the DHT is the only way left to find someone) and says that nobody is sharing the file, instead of waiting for `--timeout`. An Ollama listing that names a Hugging Face or ModelScope repo can only come from peers: the config blob Ollama generates is not a file of that repo, and `pull` says so before it downloads the weights from the source.

### Transport plan: reuse the user's own torrent client

There is one single-file torrent per blob, named `sha256-<hex>`. Pointing a torrent client's download directory at `~/.ollama/models/blobs` therefore makes **any** client seed in place, with no copying. It also deduplicates blobs that several models share.

`TorrentEngine` adapters, in order of preference:

1. **Transmission**, over its JSON-RPC API (`transmission-daemon`, or the desktop app with remote access enabled).
2. **Built-in fallback** (WebTorrent), for users who don't run a torrent client.

**Transmission reads the files itself**, so it has to see them at the same paths as Catalog does. On one machine that is always true. When Transmission runs in its own container, mount the models folder into it unchanged (`/models` in both, for example). Files outside Ollama are seeded through links named `sha256-<hex>`: with the built-in engine they live in the data folder (`seed-links`), with Transmission in `.halo-seed-links` inside the download folder, which Transmission must reach anyway to download. If Transmission can't see a folder, the model's line says so, names the folder, and sharing is tried again by itself every few minutes, so fixing the mount is enough.

Seeding challenges use the standard BitTorrent protocol. The challenger asks the seeder's advertised `ip:port` for a random piece and checks it against the torrent: the SHA-256 hash tree of a hybrid torrent, the SHA-1 piece hash of an older v1 one. With the `.torrent` in hand this works whichever client the seeder runs. Without it, a hybrid torrent's piece can still be checked against the pieces root in the signed manifest, with a short proof only this project's engine supplies; the app sends indexers its `.torrent` files every few minutes, so that case is brief. Proving that an endpoint belongs to a wallet needs a BEP 10 extension (below), which only the built-in engine speaks: with Transmission, peers still find you through its DHT, but indexers don't count you as seeding.

**DHT.** The built-in engine joins the mainline DHT (on by default; `--no-dht`, `HALO_MODELS_DHT=0` or the app's Settings turn it off), using the same port number over UDP. Torrents are public, so peers are found with every indexer offline, and a blob can be fetched knowing only its infohash: the metadata comes from peers (BEP 9) and must describe exactly the signed file. `pull --manifest <signed.json>` installs from a manifest file with no indexer at all. Without the DHT (`--no-dht`) and without an indexer's `.torrent`, the metadata can only come from peers given with `--peer` or found on the local network.

**Local peers.** The built-in engine also looks for peers on the same network (Local Service Discovery, BEP 14), so two machines behind one router find each other directly. It is on by default; `--no-lsd` on `pull` and `seed`, or `HALO_MODELS_LSD=0`, turns it off.

### Gas sponsors

Publishing and vouching each cost a small network fee in ETH on Base. A gas sponsor can pay it for a wallet that doesn't have enough ETH, so a new wallet can still publish. A wallet with enough ETH always pays its own fee. The wallet still signs its own transaction and is its sender on-chain, so a vouch is still that wallet's. The sponsor checks the call (for a publish, that the listing is signed by the sender), sends the wallet the fee, and relays the signed transaction. It cannot change what was signed.

It is optional. With no sponsor, one that is switched off, or one that declines (it has daily limits), the wallet pays as before. For a manual publish or vouch the app asks again before paying from the wallet. The app and the CLI (`--gas-sponsor <url>`, or `HALO_MODELS_GAS_SPONSOR`) default to Halo's facilitator; set it to empty to always pay from the wallet. Anyone can run a sponsor: it answers `GET /catalog/sponsor` with what it accepts and takes `POST {"version":1,"transaction":"<signed raw transaction>"}` on the paths it names. The sponsor sees the wallet address and the request's IP address, as any RPC endpoint does. Nothing about it is published.

### Auto Catalog and wallet consent

Auto Catalog is off by default. In Settings, choose the models, storage and pruning limits, and maximum execution fee. Confirm in the app's own window or enter the server password. This lets Auto Catalog download popular models, publish permanent listings from your wallet under the licence the source states, and share the files. It can do this with no page open and after a restart. Your wallet pays the network fee unless a sponsor covers it, including when a sponsor declines.

**The execution fee limit applies to each transaction.** The default is 0.0001 ETH. Base's data fees are extra and there is no cumulative spending limit. Use a dedicated wallet with only the funds you intend to spend. Pause Auto Catalog to stop new signatures. A transaction already signed may still go through and models already shared stay shared.

Starting again or changing an Auto Catalog option, the RPC, the registry or the sponsor requires fresh confirmation. Pause it before replacing your wallet. On upgrade, earlier settings and downloaded models are kept, but automatic publishing waits for your confirmation. `HALO_CATALOG_AUTO=1` alone no longer starts it. `HALO_CATALOG_AUTO_MAX_FEE_ETH` sets the initial execution fee limit.

## Trust, verification and abuse resistance

There is no delisting at the protocol level: the registry has no owner, and indexers are dumb, verifiable mirrors. Trust is decided by the app on the user's machine (`src/trust.ts`). The full picture is in [THREAT_MODEL.md](THREAT_MODEL.md); what an interface may hide and how to report a listing is in [CONTENT_POLICY.md](CONTENT_POLICY.md).

- **Two statuses, never mixed.** "Verified · <label>" means an address the user trusts published or vouched for the model (and hasn't revoked it). "Matches <source>" (for example "Matches huggingface.co/org/repo @ abc1234") means this machine itself confirmed that *every* file is byte-identical to the source the listing names: Hugging Face (LFS SHA-256 at the signed commit; small files fetched and hashed), ModelScope (its listed SHA-256), or the Ollama library (the registry manifest's layer digests and sizes, all of them). The source is always shown next to the status, with the date it was checked. A match proves "identical to the named source", not that the source belongs to the model's author, so whose model it is is a separate mark (`src/standing.ts`). The app shows one of three: **Original** (a lab's own account, naming no other account's model as its base: "Original · Qwen"), a **variant** (the repository says it was made from another account's model: "Quantized from Qwen/Qwen3-4B (stated) · known converter", or "· unofficial account"), or **Unofficial**. The account lists are in `src/lookalike.ts`: `LAB_SOURCES` holds each lab's account with a page of the lab's own that links to it, and `CONVERTER_ORGS` the well-known converters, which are never the owner of what they carry. The base model is read from the repository's own tags on Hugging Face; it is the uploader's statement, and a changed file has a different fingerprint, so nothing can check it, which is why the label says "stated". An Ollama library match reads **Ollama library · Q4_K_M** (or F16): the precision comes from the release's config layer, fetched by digest and hashed. At full precision (F32, F16, BF16) it counts as an original in the Originals filter; quantized, it counts as quantized; until the precision is read, it is in neither. The indexer's catalog page shows the same labels, from the base model and precision its witness read at the source (`witness.sourceBase` and `witness.sourceFileType` in the API; until it has read them, from the account alone). The CLI shows the simpler "Official org", for a lab's own account or the Ollama library's own `library/` namespace. Every verified or matched surface says "Identical to the named source. Not a safety review.": written out on a model's page and on the indexer's catalog page, and in the app's lists once per screen and on each mark's tooltip. Matches are re-checked (the app after a day; an indexer daily, a few per sync), and a source that has since disappeared reads "Source no longer available — matched on <date>". The indexer's own verdict is only a hint to clients. Attester counts are shown but never decide anything, because addresses cost nothing.
- **Trusted publishers** are a list of addresses with names: in the app's Settings, `HALO_MODELS_TRUSTED` at run time, or built into the app: the known publishers in [`known/publishers.json`](known/publishers.json) (organisations add themselves by pull request, with a signature and a proof on their own site, see [CONTRIBUTING.md](CONTRIBUTING.md)) plus `HALO_MODELS_DEFAULT_TRUSTED` (comma-separated `address[:label]`) when the app is built. Known indexers come the same way from [`known/indexers.json`](known/indexers.json); a built-in indexer the user removes stays removed (`dismissedIndexers`). An entry withdrawn from a known list (a rotated key, a shut-down indexer) is taken off installs on update. The CLI takes `--trusted` or `HALO_MODELS_TRUSTED`. Built-in addresses show in Settings with their label and a "Built in" tag, and in badges ("Verified · Halo"). They are added to an existing install's saved list on the next start; one the user removes stays removed (`dismissedTrusted`).
- **Vouching** is an on-chain attestation (`attest(filesId, manifestHash)`), from the CLI (`halo-share attest`) or the app's model page ("Vouch for this model", Publishers tab and the Use this model panel). The app explains what it means before sending one small transaction from its wallet, waits for the receipt across Base RPCs, and says how to fund the wallet when there is no ETH for gas and no gas sponsor pays. A vouch makes a model verified only for people who trust that address. The page lists who vouched (trusted labels first). The app counts its own wallet's vouch at once, marked pending until an indexer lists it. It is unavailable for revoked listings, when this wallet already published or vouched for the manifest, or when no indexer can be reached.
- **Where files came from is remembered.** Every Get a model download (Hugging Face GGUF or snapshot, ModelScope, Ollama library) and every catalog download whose upstream this machine confirmed records that source by file SHA-256 (`src/provenance.ts`, `sources.json` in the app's data folder), so it survives renames, moves and restarts and goes into the manifest when the files are shared, whatever folder they ended up in. For files already on disk the app infers a source and records it only after checking every file: the Hugging Face cache (`models--org--name/snapshots/<commit>`), LM Studio and the download folder (`<folder>/<org>/<repo>/…`, at the repo's current commit, matched against LFS SHA-256), and local Ollama models (against the library manifest of that name).
- **Adding the source to an existing listing.** A model that is published but unverified, whose files match a known source, gets "Add its source" in My models: one transaction that publishes another manifest for the same files, with the same name and licence as the listing, now naming the source. The source is checked on whichever manifest names one, so the files then match it.
- **Unverified** models stay visible (a collapsed section in the Catalog) and installable, after a confirmation that explains what the signature does and doesn't prove. The CLI asks, or needs `--allow-unverified` when it isn't interactive.
- **Names and licences.** A model is named by the first trusted publisher's manifest for its files; else, when this machine confirmed the files against a named source, by the listing named after that source (`hf.co/<org>/<repo>:<quant>`, `<org>/<repo>`, or the library's `<model>:<tag>`); else by the earliest manifest in chain order (block, log index), never the newest. Anyone can publish a listing for files they only know the hashes of, so an earlier listing under an arbitrary name must not put that name (or its licence) on a model confirmed against its source, and a later listing that merely adds a source under some other name can't rename anything. When manifests for the same files disagree, the app, the CLI and the catalog page say so, prominently, and list the other names.
- **Look-alikes** (`src/lookalike.ts`, shared with Hugging Face search and run on the catalog page too): names and source orgs one or two edits from a known lab, quantizer or model family; letters from other alphabets (NFKC plus a table of Cyrillic, Greek and other look-alikes folded to Latin; any non-ASCII letter in a name is flagged); a known org's name with something added (`Qwen-GGUF`, `meta-llama-official`); hidden, zero-width or text-direction characters (flagged, and refused in manifests altogether); and a known family's name under an org that isn't on the known list (a plain note). It only warns.
- **Licences.** A manifest's `license` is the publisher's own statement: free text, signed, permanent, checked by nobody. Nothing presents it as fact. Everywhere it reads "Licence (publisher's statement): X". When a witness could read the source's model card (Hugging Face `cardData.license`, ModelScope `License`) it is stored and shown as "source says: Y", with a warning when the two differ. A source that is gated says "Gated at the source: you need to accept its terms there", and the app asks before downloading it. When publishing, the app pre-fills the licence only from the source's own model card (or a well-known licence text inside an Ollama model) and says so; otherwise the person must choose. There is no default and no guess from the name. Models come from third parties and are provided as is.
- **Licence text and terms.** A listing can pin the exact licence text by SHA-256: an Ollama model's licence layer, a repository's own `LICENSE`, or for plain GGUF files the `LICENSE` of the source at the pinned commit. The indexer says whether that text is a licence file of the named source. Next to the licence, "Permissive", "Has use conditions", "Non-commercial only" or "Terms not recognised" is read from the licence's identifier alone, and the catalog can be filtered by it. None of this checks that the licence applies.
- **Publishing once.** Publishing is idempotent: before sending, the client looks for the same listing by the same wallet (same files, name, licence, source and torrents; the signing time and a pinned licence text don't count) on the indexers and in the chain's recent logs for that `filesId`, and reuses it. Files that already have a listing are published with that listing's kind of torrent, which the client learns from an indexer: publishing without one (`--indexer` absent or unreachable) uses the current kind, and seeders then share both. The app asks in a native dialog, with what will be signed and about what it costs, before every transaction, and before showing the wallet's backup.
- **The Ollama library as an upstream.** Kinds `"ollama"` and `"files"` may name `{ "source": "ollama", "repo": "library/qwen", "revision": "<tag>", "manifestDigest": "sha256:<hex>" }`, the registry manifest the files were pulled from. It sits in the body, so `manifestHash` and the signature cover it; the EIP-712 types are unchanged and older manifests verify as before. The witness (indexer and app) fetches the registry manifest by digest when the registry serves that (the public one serves tags only), else by tag: when the bytes hash to the pinned digest, every layer digest and size must match (kind `"ollama"`: exactly its layers; kind `"files"`: every file is one of them); when the tag has moved on, a layer match still confirms the files, but a mismatch is "couldn't tell", never a failure.
- **Revocations** are manifests of kind `"revoke"` with their own EIP-712 primary type, `ModelRevocation(bytes32 manifestHash, bytes32 filesId, string kind, bytes32[] revokes, string reason)`, published with the existing `publish()` call (no contract change). They apply only to manifests signed by the same publisher. Indexers mark those manifests revoked and serve the signed revocations so clients check them; the app shows "Revoked by publisher" and never counts them as verified. `halo-share revoke <filesId> <manifestHash>[,...]`.
- **Find by hash**: `GET /files/<sha256>` lists every manifest that contains a file; `halo-share find <file|sha256>` verifies each answer and reports "Matches <source>" (with "Official org" when it applies) or "No known source".
- **Verify models you already have** (My models, "Verify all my models" or "Verify what it is" on one): for a model that came from anywhere (a torrent, a link, an old disk). Add its folder in Settings, and the app reads the files and looks for those exact SHA-256 fingerprints in three places: a source remembered or suggested by where the files sit, Hugging Face, and the Catalog. For a GGUF file with no hint of its origin it searches Hugging Face with the file's name and with what the file's own header says (the models it was made from, its base name and size, its name), then compares fingerprints with up to 15 repositories, well-known accounts first. A name only decides where to look, so a misleading one cannot produce a match. The result is one of: "Identical to <source>" (with "Official org", a warning when the account's name imitates a well-known one, and what the file is called there when the name here differs), "Published by <someone you trust>", "In the Catalog, with no confirmed source", "Withdrawn from the Catalog by its publisher", or "No match". "No match" means nothing confirms what the file is; a model someone converted themselves ends up there too. A match says the files are identical to that source, not that they are safe. The search covers GGUF files; safetensors folders are compared with the source their location names and with the catalog (`src/identify.ts`).
- **Chat templates**: the model details show the GGUF's `tokenizer.chat_template`, read from the local copy or from the first pieces of the torrent (each checked against the torrent's piece hashes), and compare it with the upstream release's template (fetched with an HTTP range request), highlighting a difference.
- **Ollama versions**: installing a GGUF into Ollama warns when Ollama is older than 0.30 (0.35 for split models).

Indexers:

- **Endpoint ownership.** A seed claim doesn't reserve an endpoint for whoever posts first. The indexer dials the claimed endpoint and, over the BitTorrent connection, asks for a wallet signature over a fresh nonce (BEP 10 extension `halo_proof`, `src/proof.ts`; message `halo-models endpoint proof\n<JCS {type, version, address, infohash, nonce}>`). The seeder answers only a request that presents a secret it issued: a random per-indexer `proofToken` (192 bits, rotated every 6 hours) that it sends to each indexer over HTTPS with its seed claim. Anyone else who connects gets no answer at all, so a stranger can't make a seeder sign with its wallet. An indexer sends the token when it has one; an indexer talking to an older seeder (no token) asks without, and that still works; a current seeder never answers a tokenless request, so an indexer older than this change can't prove it. Only the proven wallet's claim is listed or challenged, and it replaces everyone else's claims there. Unproven endpoints are never handed to downloaders. Host names are resolved first, and private or loopback addresses are not dialled unless `--allow-private-endpoints` is set (a local test mesh).
- **Seeders** are counted only when their latest challenge in the last 30 minutes passed (`seeders`); proven but unchallenged ones are reported as `claimedSeeders`. Other BitTorrent clients that hold a whole file and pass the same piece check are counted as `publicSeeders`, by network. The indexer finds them on the DHT (on by default; `--no-public-seeders` turns this off) and publishes only counts. Torrents made elsewhere that hold the same bytes can be sent as aliases (`halo-share alias <file.torrent>`, `POST /aliases`). The indexer checks them against the catalog's own torrents, counts their seeders too, and downloads can use their swarms. See PROTOCOL.md.
- **Developer note: `/points` is off by default.** `halo-share indexer --points` (or `HALO_INDEXER_POINTS=1`) makes an indexer keep a per-wallet tally of passed challenges, capped per hour per wallet and per network of the proven endpoint (/24 for IPv4, /64 for IPv6), and serve it at `GET /points`. Without the option nothing is tallied, `/points` answers 404 and the API index doesn't list it; the app and the catalog page never read or show it. Challenges and `/challenges` are unaffected.
- **Ordering**: listings that match their named source first, then challenge-passed seeders, then name. Each catalog entry lists every manifest with its attesters and revoked flag, so clients apply their own trust.
- **Sync.** The indexer reads the chain 2000 blocks at a time and stores each range with its cursor in one transaction, so a failed request never loses the ranges before it. An RPC that answers 429 is asked again for the same range after 1, 2, 4… seconds (five times) before the pass gives up until the next poll.

- **Rate limits**: per-IP token buckets for writes (`POST /seeds`, `POST /torrents`), probes (`/reach`) and reads, answering 429 with `retry-after`; at most 4 endpoints per wallet and 16 live claims per posting IP; bodies capped at 64 KiB (JSON) and 2 MiB (torrents).
- **Caller IP**: from the socket. Behind a gateway such as a Cloudflare Worker, from `x-halo-client-ip` only when the request also carries `x-halo-proxy-secret` equal to the secret in `--proxy-secret-file <path>` (or `HALO_INDEXER_PROXY_SECRET`), compared in constant time; without the secret both headers are ignored. `CF-Connecting-IP` / `X-Forwarded-For` on requests from loopback (a local tunnel) are used only with `--trust-proxy-headers`, and only a proxy that overwrites those headers itself makes that safe. Headers are never logged.
- **Finality**: the indexer reads only up to the chain's `safe` block (`--finality safe|finalized|latest`, default `safe`; `latest` is for local chains). Base makes a block about every 200 ms, so counting blocks is not a margin: "10 blocks behind" is two seconds. When the RPC doesn't serve the tag, the indexer stays about 60 seconds of blocks behind the head, from block times it measures. `--confirmations` (default 10) is an extra margin on top. `/health` reports `finality` and the measured `blockSeconds`; the page and the app use that for "published X ago" when a block's own timestamp isn't known yet, never an assumed constant.
- **Fingerprints**: `/health` reports `fingerprint` (SHA-256 over the sorted manifest, revocation and attestation hashes up to `fingerprintBlock`, the synced block), and `GET /fingerprint?block=N` gives it at an earlier block. The app compares its indexers at the lowest block they all reached and warns when they disagree; their catalogs are merged by manifest.
- **Seeder privacy**: no response of this API pairs a seeder's wallet with its network endpoint. `/models/:filesId` lists `seeders` as `{ endpoint, infohashes, passed }` (one row per proven endpoint), without the wallet or exact times; `/challenges` lists wallets without endpoints (`{ address, ok, at, ms }`); a seeder signs an endpoint proof only for an indexer it gave a token to. That is not anonymity. The indexers a seeder posts claims to know both. A listing's publisher is public and is usually its first seeder, so with one publisher and one endpoint the pairing is obvious, and someone who watches both lists over time can often match the rest. Anyone who downloads from a seeder, or looks in the DHT, sees its IP address. See THREAT_MODEL.md.
- **On-chain proof**: every stored manifest, vouch (attestation) and revocation keeps the transaction it came in (`tx_hash`), the account that sent it (`sender`, which may be a relayer rather than the signer) and its block's timestamp (`block_time`, read from the block header once per block). `/catalog` entries carry `proof: { manifestHash, txHash, blockNumber, blockTime, publisher, sender }`, the transaction that first published the manifest the entry is named by (its calldata holds the whole signed manifest), and each `manifests[]` summary has `txHash`, `blockTime` and `sender`; `/models/:filesId` adds `onChain: { manifests, vouches, revocations }` with the same fields. All of it is additive and display-only: the fingerprint is unchanged, and older clients ignore it. Block headers are fetched after the cursor advances, so a failing lookup never holds back the sync; missing times are filled on a later pass.
- **Catalog page**: open an indexer's URL in a browser to browse the Catalog. `/` lists the models (search, sort by most seeded / recently published / name / size, filter by GGUF / repo snapshot / Ollama, by what the stated licence broadly allows, matching its source only), and `/m/<filesId>` is a model's page: publishers, licence, size, proven seeders, the upstream repository at its commit with the witness verdict, the signed file list (SHA-256, infohash), every manifest, vouch and revocation with its transaction on Basescan and its exact time, seeder counts and freshness (never addresses or endpoints), an Identity card that starts with the publish transaction and explains the Files ID and Listing hash, every address (registry, publishers, vouchers, senders) linked to Basescan, an "On-chain proof" line under the title (the first publish transaction, linked to basescan.org, or sepolia.basescan.org on Base Sepolia, with a copy button), and how to fetch it with the Halo Models app or `halo-share pull <filesId> --indexer <url>`. Halo hosts no model files: the page links to the named source, and gives a magnet link and (when the indexer holds it) the `.torrent` file for every file. It shows the status as described above ("Matches <source>", "Official org", checked date, gated, licence differs, publishers disagree, look-alike warnings, a no-warranty line) and makes no third-party requests: system fonts, no analytics. The page is one static document (`src/indexer/page.ts`) whose inline script reads the same JSON API (`/health`, `/catalog`, `/models/:filesId`) and renders catalog strings with `textContent` only; the server never puts catalog data in the HTML. It is served with a strict Content-Security-Policy (inline script and style pinned by SHA-256, no other origin at all, `connect-src 'self'`, `frame-ancestors 'none'`), `nosniff`, a referrer policy, an ETag, `Vary: Accept` and `Cache-Control: private, max-age=60` (the same address answers with JSON or the page, so shared caches stay out of it), and counts against the read rate limit. Every GET route also answers HEAD. A `.torrent` is served as a download named `<infohash>.torrent`. A magnet link carries the source as a web seed only when the file's exact address there is known: a repository listing's files and Ollama library blobs do, a GGUF listing's files (recorded by name only) don't. JSON clients are unaffected: every API path returns JSON as before; only a request that asks for `text/html` at `/models/<filesId>` is redirected (303) to `/m/<filesId>`, and `/` returns a small JSON index to `Accept: application/json`. `/health` also reports `seedersOnline` (distinct wallets whose latest challenge in the last 30 minutes passed) and `publicSeedersOnline` (networks of other BitTorrent clients that passed a check in that time). The page shows the sum of both, with the split in a tooltip.
- **Source witness**: a manifest whose source couldn't be reached when it arrived is checked again after each sync, at most every 10 minutes; one that can't be decided for another reason (an Ollama model naming a weights repo) or that matched is looked at again daily, at most a few per sync. The indexer stores when it last got a verdict (`witnessedAt`), why not (`upstreamReason`), the source's licence and whether it is gated, and serves them per manifest and as `entry.witness`. A match whose source has gone is reported as `source-gone` with `upstreamVerified: null`.
- **One event can't stop the sync.** Every manifest and revocation is checked field by field before anything else looks at it (types, sizes, no unknown fields, no control or text-direction characters). Each event is stored on its own: whatever goes wrong with one is logged, recorded in `skipped_events` (counted in `/health`) and skipped. A range of blocks is stored together with the cursor in one transaction.
- **Starting an indexer.** `--from-block` defaults to the registry's deploy block when this build knows the registry (Base mainnet: 69409160), else 0. Reading from there needs an RPC that serves logs that far back, which most free RPCs don't; the indexer says so plainly when the RPC refuses. The alternative is a **catalog snapshot**: `halo-share snapshot export --db <indexer.db>` (or `--indexer <url>`, or `GET /snapshot` on any indexer) writes every registry event up to a block as JSON lines with the fingerprint at that block and prints its SHA-256; with a wallet it is signed. `halo-share indexer --snapshot <file|url> --snapshot-peer <another indexer>` starts an empty database from one and then continues from the chain. What that trusts: manifests and revocations verify by their publishers' signatures, exactly as from the chain; vouches and block positions are not signed by anyone, so each event is checked against its transaction receipt when the RPC still has it (a mismatch refuses the snapshot), and the events must reproduce the snapshot's fingerprint; completeness can't be seen from the file, so the fingerprint is compared with what other indexers publish for that block (`--snapshot-peer`). Without a peer or receipts, a snapshot could be missing events or carry a forged vouch, and the indexer says which checks it could not make. The signature only says who made the file.
- **Torrent store**: at most 4 GiB and 200,000 `.torrent` files; when full, torrents that no standing manifest refers to are dropped first, then uploads are refused. One address may add 256 MiB a day.
- **Database**: an existing indexer database is migrated in place on start; no resync is needed. Schema 4 adds the witness columns and the seeders' proof tokens, and clears verdicts stored under the older rule (first weights layer only) so they are decided again under "every file" on the next passes. Earlier schemas' notes still apply: old seed claims are proven again when seeders re-post them, and rows stored before schema 3 get their transaction and block time filled in from the logs of just their blocks.

## Usage

```bash
npm install
npm test

npm run cli -- scan
HALO_SHARE_PRIVATE_KEY=0x... npm run cli -- manifest llama3.2:3b --license llama3.2 --out llama.manifest.json
npm run cli -- verify llama.manifest.json --files                 # an Ollama model: re-hashes its blobs
npm run cli -- verify gguf.manifest.json --files --folder ~/models  # a GGUF or repository listing: the folder its files are in
```

Plain GGUF files: `scan` also lists LM Studio and Hugging Face cache models (add more with `--folder <dir>`); `manifest --gguf <file>` and `publish --gguf <file>` share one; `seed --folder <dir>` seeds them; `pull <name> --to <folder>` saves a GGUF model's files into a folder instead of Ollama; `hf <org/repo> [--get <quant|file>] [--to <folder>]` downloads from Hugging Face. `verify --files` looks for a GGUF listing's files in `--folder <dir>` or among Ollama's blobs, and for a repository's files in `--folder <dir>` or the Hugging Face cache snapshot of its commit.

Any source:

```bash
npm run cli -- get hf:Qwen/Qwen2.5-0.5B-Instruct                  # whole safetensors repo → Hugging Face cache
npm run cli -- get hf:bartowski/Llama-3.2-3B-Instruct-GGUF --get Q4_K_M   # one GGUF → Ollama
npm run cli -- get ollama:llama3.2:3b [--to <folder>]               # Ollama library, no Ollama app needed
npm run cli -- get modelscope:Qwen/Qwen2.5-0.5B-Instruct --to ~/models
npm run cli -- get https://example.org/model-Q4_K_M.gguf --sha256 <hex>
npm run cli -- get hf:org/repo --list                              # what would be downloaded; what is refused and why; GGUF files that can't make a model
npm run cli -- get hf:org/repo --get model-Q4_K_M.gguf             # a quantization, a path, or just a file name (found in any subfolder)
npm run cli -- publish --repo ~/.cache/huggingface/hub/models--org--name/snapshots/<commit> --license apache-2.0 ...   # named org/name, source org/name@<commit>
npm run cli -- pull org/name --indexer <url> [--hf-cache | --to <folder>] [--no-upstream] [--trusted 0x…:Name] [--allow-unverified]
npm run cli -- pull --manifest signed.json [--no-dht] [--no-lsd]   # no indexer needed: peers from the DHT or the local network, or the upstream
npm run cli -- find ~/models/model-Q4_K_M.gguf --indexer <url>      # where does this file come from?
npm run cli -- revoke <filesId> <manifestHash> --rpc <url> --registry <addr> --reason "wrong licence"
npm run cli -- indexer --rpc <url> --registry <addr> [--finality safe] [--snapshot <file|url> --snapshot-peer <url>] [--proxy-secret-file <path>]
npm run cli -- snapshot export --db halo-indexer.db [--keystore <path>]   # every registry event so far, as JSON lines; prints its hash
scripts/verify.sh <publish tx hash>                                # check a listing with cast, curl, jq and shasum only (VERIFY.md)
```

`get <spec>` is `pull --from <spec>`; targets are `--ollama`, `--hf-cache` or `--to <folder>` (default: Ollama for GGUF, the Hugging Face cache for Hugging Face snapshots). `--upstream` for `publish` also accepts `modelscope:org/repo@<commit>`. `--sha256 <hex>` works with every source: the download is refused unless one of its files has that SHA-256 (before downloading when the source publishes its hashes, otherwise after, and the file is deleted). `pull <name>` looks the name up in the catalog; a name that also reads as a source, such as `hf.co/org/repo:Q4_K_M`, is the catalog's when an indexer lists it and Hugging Face's otherwise. `get` and `pull --from` always go to the source. `publish --repo` and `publish --gguf` recognise a path inside the Hugging Face cache, including one snapshot folder, and record the repo and commit as the source; hashes taken from the cache's blob names are confirmed by hashing first (`--fast` skips that).

Use `--keystore <path>` with `HALO_SHARE_PASSPHRASE` to sign with an encrypted keystore, such as a Halo operator keystore. Use `--upstream org/repo@<commit>` to record the Hugging Face source. Use `--fast` to trust Ollama's blob names instead of re-hashing every file.

## Run it on a server (Docker)

The server runs the desktop engine and serves the same screens in your browser. The examples keep the web interface on the host's loopback address. Only the peer sharing port is published to the network.

Create a private file named `.halo-catalog-password` beside the Compose file, with one long, unique password on a single line. Set its permissions to `600`. **If you already have a data volume, use its existing password.** Keep a secure backup of that password separately from the volume.

Run as the ordinary user who owns the password file and models folder.

```sh
export PUID="$(id -u)" PGID="$(id -g)"
mkdir -p models
docker compose -f docker-compose.example.yml up -d
```

Open `http://localhost:8780` on that host. Compose mounts the password file as a read-only secret. The server must be able to read it after switching to your user.

<details>
<summary>Using docker run</summary>

```sh
docker run -d --name halo-catalog --restart unless-stopped \
  --mount "type=bind,src=$PWD/.halo-catalog-password,dst=/run/secrets/catalog_password,readonly" \
  -e HALO_CATALOG_PASSWORD_FILE=/run/secrets/catalog_password \
  -e PUID="$(id -u)" -e PGID="$(id -g)" \
  -p 127.0.0.1:8780:8780 -p 16881:16881/tcp -p 16881:16881/udp \
  -v halo-data:/data -v "$PWD/models:/models" \
  ghcr.io/warden-protocol/halo-catalog:latest
```

</details>

**Remote access over HTTPS.** Use a reverse proxy on the same host. For example, put the following in a [Caddyfile](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) and replace the example domain with your own. The proxy must preserve the original Host and set `X-Forwarded-Proto` to `https` for secure cookies. Caddy does both for this HTTP upstream. Keep the application port private.

```caddyfile
catalog.example.com {
    reverse_proxy 127.0.0.1:8780
}
```

The published image supports `linux/amd64` and `linux/arm64` and includes catalog defaults. To build locally, run `docker build -t halo-catalog .` and set `HALO_MODELS_INDEXERS` and `HALO_MODELS_REGISTRY`.

| Setting | What it is |
|---|---|
| `HALO_CATALOG_PASSWORD` (or `HALO_CATALOG_PASSWORD_FILE`) | Required, at least 8 characters. Signs you in, and seals the wallet and the Hugging Face token in `/data`. Keep it the same for as long as you keep that volume: a different password can't open the wallet |
| `HALO_MODELS_INDEXERS`, `HALO_MODELS_REGISTRY`, `HALO_MODELS_RPC`, `HALO_MODELS_TRUSTED` | The catalog to use, as in the Mac app. They are the defaults; what you save in Settings wins |
| `HALO_MODELS_GAS_SPONSOR` | Who pays the network fee to publish and vouch when the wallet doesn't have enough ETH (default: Halo's facilitator; empty: the wallet always pays) |
| `PUID`, `PGID` | The user the server runs as (default 1000:1000), so files in the models folder belong to you. The container starts as root only to drop to this user; `--user` works too |
| `/data` | The wallet, settings and state. Small. Back it up, or note the wallet's backup from Settings |
| `/models` | Where models are downloaded and shared from. Hugging Face cache downloads go to `/models/.cache/huggingface` and Ollama-format models to `/models/ollama` (`HF_HOME`, `OLLAMA_MODELS`) |
| `HALO_CATALOG_FOLDERS` | More folders the interface may use, separated by `:` (mount them too): an existing Ollama models folder, a Hugging Face cache |
| `8780` | The web interface (`HALO_CATALOG_PORT`) |
| `16881` TCP and UDP | Sharing (`HALO_CATALOG_SHARE_PORT`). Forward it on your router to this machine so people outside your network can download from you. The port inside the container, the published port and the forwarded port must be the same number, because it is the one announced to peers: to change it, change all three |

What is different from the Mac app:

- **Folders are typed, not picked**, and only folders inside `/models` or `HALO_CATALOG_FOLDERS` are accepted.
- **A wallet you already have can replace the one the app made** (Settings, in both builds): paste its private key or recovery phrase. The app shows both addresses and asks before anything changes, the replaced wallet is kept in a backup file beside the new one, and listings published from the old address stay under it. On the server what you paste travels from the browser to the server, so only do it over HTTPS or on a network you trust.
- **Enter the password again** to publish manually, add a source, vouch, show the wallet backup or authorize [Auto Catalog](#auto-catalog-and-wallet-consent). Once authorized, Auto Catalog can publish without a page open.
- **The interface is served over plain HTTP.** On your own network that is usually fine. To reach it from outside, put it behind a reverse proxy with HTTPS; never expose port 8780 to the internet as it is. The wallet's backup is shown in the browser, so only ask for it over HTTPS or on a network you trust.
- **One password, one user.** Whoever knows it can use the wallet. Sessions end when the server restarts.

**Ports.** The defaults (8780 for the interface, 16881 for sharing, 8790 for an indexer) were chosen to stay clear of what a home server usually runs: 8080 is qBittorrent's and many other interfaces', and 6881 is the usual BitTorrent port. The Mac app keeps 6881.

`cd desktop && npm run server` runs the same thing without Docker (Node 22; set the same variables, and `HALO_CATALOG_DATA` / `HALO_CATALOG_MODELS` to folders of yours).

## Run your own indexer

An indexer reads the registry's events from Base, checks every signature, and serves the catalog: the page at `/` and the API the apps use. Anyone can run one. There is a Docker image and a plain Linux build.

```sh
docker run -d --name halo-catalog-indexer --restart unless-stopped \
  -e HALO_MODELS_RPC='https://base-rpc.publicnode.com' \
  -p 8790:8790 -v halo-catalog-indexer-data:/data \
  ghcr.io/warden-protocol/halo-catalog-indexer:latest
```

Then open `http://<the machine>:8790`, and `/health` shows how far it has read. `docker-compose.indexer.example.yml` has the same as a compose file. To build it yourself: `docker build -f Dockerfile.indexer -t halo-catalog-indexer .`. The image is published for `linux/amd64` and `linux/arm64`, runs as `PUID:PGID` (default 1000:1000), and defaults to the registry on Base mainnet with source checks against Hugging Face switched on.

Without Docker: `scripts/package-indexer-linux.sh` writes `release/halo-catalog-indexer-<version>-linux-<arch>.tar.gz`, a folder with the indexer, the Node that runs it, a systemd unit and a settings file (`INSTALL.txt` inside has the steps). It needs a 64-bit Linux with glibc 2.28 or newer and nothing else.

| Setting | What it is |
|---|---|
| `HALO_MODELS_RPC` | Required. A Base JSON-RPC endpoint |
| `HALO_MODELS_REGISTRY` | The registry (the image defaults to the one on Base mainnet) |
| `HALO_INDEXER_SNAPSHOT`, `HALO_INDEXER_SNAPSHOT_PEERS` | Start from another indexer's `/snapshot` when the RPC doesn't serve old logs, and name one or more other indexers (comma-separated) that must report the same fingerprint |
| `HALO_INDEXER_HF_WITNESS` | `1` checks the sources listings name on Hugging Face (on in the image), `0` doesn't |
| `HALO_INDEXER_PROXY_SECRET` (or `_FILE`) | Behind a gateway: the secret it sends with the caller's address (see Caller IP above) |
| `/data` | The catalog database. Safe to delete: it is rebuilt from Base |
| `8790` | The page and the API (`HALO_INDEXER_PORT`) |

`halo-share indexer --help` lists every option; each has a variable.

To use it, add its address in the app's Settings, or in `HALO_MODELS_INDEXERS` for the server build. An app with two or more indexers compares them and warns when they disagree. To offer it to people outside your network, put it behind a reverse proxy with HTTPS; the indexer itself speaks plain HTTP.

**How indexers stay in step.** They don't talk to each other. Each one reads the same events from Base and applies the same rules, so each arrives at the same catalog on its own, and the `fingerprint` in `/health` lets anyone see that they did. Two things are not on the chain and are sent by the apps to every indexer they are set to use: which seeders are online (signed seed claims, repeated every few minutes) and `.torrent` files. So a new indexer has the whole catalog as soon as it has read the chain, but it only counts the seeders whose apps know its address. Each indexer also makes its own spot checks and its own source checks; those results are its own observations, not shared state. The one time an indexer reads from another is a snapshot start, and then it checks the snapshot's signatures, its transactions and a second indexer's fingerprint.

## Updates

The packaged apps and server look for a newer version once a day, and once shortly after they start. The look is one request to GitHub for this repository's latest published release. Nothing about the install is sent with it, and it can be switched off in Settings (or with `HALO_CATALOG_UPDATE_CHECK=0`).

- **The Windows app** shows a notice with a link to this project's release page. Windows installers are unsigned. The app leaves downloading and running `Halo-Catalog-<version>-win-x64-setup.exe` to you, even if an earlier version saved a preference for automatic updates.
- **The Mac app** downloads the new version in the background and installs it the next time the app quits, or at once from "Restart to update". macOS only installs an update signed by the same developer as the running app.
- **The server build** shows a notice with a link to the release. A container is replaced, not patched: load or pull the new image and start the container again with the same volumes.

This only works for releases people can reach: the repository (or at least its releases) has to be public, and a draft release is never offered.

A release that the Mac app can update to needs these files from `desktop/out/` attached, with their names unchanged: `Halo-Catalog-<version>-mac-arm64.zip` and `latest-mac.yml`. The `.dmg` is for first installs. The tag must be `v<version>`.

## Documents

- [VERIFY.md](VERIFY.md): check a listing yourself, step by step, with `cast`, `curl`, `jq` and `shasum`.
- [PROTOCOL.md](PROTOCOL.md): manifests, hashing, signatures, events, sources, seed claims and proofs, torrents, versioning.
- [THREAT_MODEL.md](THREAT_MODEL.md): what each check protects and what it does not.
- [CONTENT_POLICY.md](CONTENT_POLICY.md): the protocol never delists; what an interface may hide; how to report.
- [CONTRIBUTING.md](CONTRIBUTING.md): code, and adding your organisation as a known publisher or your indexer to the app's defaults.

## Limitations

This is early software. Know these before you rely on it.

- **A match is not a safety review.** "Matches <source>" means the files are identical to the source the publisher named. It does not mean the source is the model's author, that the model is what its name says, or that it is safe to run. Nothing here inspects what a model does.
- **A listing is permanent; a file is not.** Listings stay on Base. The files are available only while someone seeds them or the named source is online. A model nobody seeds, whose source is gone, can't be downloaded.
- **Rebuilding from Base needs history.** A new indexer needs an RPC that serves logs back to the registry's deploy block, or a snapshot from another indexer. Free public RPCs mostly serve neither old logs nor many log requests.
- **Indexers are few.** There is one hosted indexer, and anyone can run another (Run your own indexer). A seeder is only counted by the indexers its app is set to use, so a new indexer shows every listing but few seeders at first. The app compares indexers when it has more than one; with one, an indexer that leaves listings out goes unnoticed.
- **Licences are statements.** The licence shown is what the publisher said. Nobody checks it, and the catalog does not know whether a model may be redistributed. A listing can pin the exact licence text by hash, and an indexer says whether that text is a licence file of the named source; that shows which text is meant, not that it applies. "Permissive", "Has use conditions" and "Non-commercial only" are read from the licence's identifier alone. Gating is reported when the source says so; the files can still travel between peers.
- **Older listings and other clients still rest on SHA-1 in transit.** New listings use hybrid torrents, and this project's client checks every piece against a SHA-256 hash tree. Listings published before that are BitTorrent v1 only, and a v1-only client (Transmission, for one) checks a hybrid torrent's pieces with SHA-1. In both cases the whole-file SHA-256 against the signed manifest is what decides; a third-party client's user has to run that check themselves (VERIFY.md).
- **Data moves over the v1 protocol.** The built-in engine does not speak the BitTorrent v2 wire protocol, so it meets peers in the v1 swarm only. A v2-only client can't exchange with it.
- **Publishing is public and permanent.** The publisher's wallet address is on-chain for good. A listing can be marked revoked, never removed.
- **Deleting a model here doesn't delete its listing.** "Delete…" in My models stops sharing a model and removes its files from this machine (to the Trash on a Mac, for good on a server). The listing stays on Base, and anyone else who holds the files can keep sharing them.
- **Sharing reveals your IP address.** Anyone you share with, and anyone who looks in the DHT, sees it. The wallet-to-endpoint pairing is not published, but it can often be worked out (see Seeder privacy).
- **Anyone can list files they don't hold**, under any name, by copying public hashes. The naming rules and warnings limit the damage; they don't make names authoritative.
- **Ollama models that name a Hugging Face or ModelScope repo can't be confirmed** against it, by design. Listings published that way before this rule show as unverified until their files are also shared as plain GGUF (`kind "files"`).
- **The lists of labs and converters are short and hand-kept.** "Original" only appears for a lab account on the list. A real lab that is missing reads "Unofficial" and may get a look-alike note. Hugging Face's own "verified" badge is not used: it doesn't say an account is the lab that made a model.
- **A variant's base model is a statement.** "Quantized from X (stated)" repeats what the uploader wrote on the repository. Nothing can confirm a changed file derives from X.
- **Old and new versions.** A seeder from this version doesn't answer proof requests from an indexer older than it (no token), so it isn't counted there. Update indexers first.
- **A Mac app and a Docker image are the packaged clients.** The indexer's systemd unit has not been run on a real machine yet. The Docker image is new and has had far less use than the Mac app. A Windows installer builds (see Get started) but has not been run on a real Windows machine yet, and isn't signed. A Linux desktop build is planned. The CLI runs anywhere Node 22 does.
- **Built-in engine only for counting.** Seeding with Transmission works, but only the built-in engine answers endpoint proofs, so only it is counted as a seeder.
- **Gated Hugging Face repos need a token**, and the app can't accept a model's terms for you.
- **No external audit.** The project has reviewed and attacked its own code (THREAT_MODEL.md). Nobody independent has. The contract has no owner and can't be fixed in place: a flaw there means a successor registry.
- **Dependency advisories remain** in the BitTorrent stack (`ip`, through `bittorrent-tracker`) and in build tooling; `npm audit` lists them.

## Logos

The app shows a small logo next to a model (its family, read from the name, else the account it sits under: `src/brands.ts`) and next to a source (Hugging Face, Ollama, ModelScope, LM Studio). A logo only says what a name refers to. It is never a statement that the owner published or checked the files; "Official org" and "Matches <source>" are the marks for that. The files come from lobe-icons (MIT) and each logo is its owner's trademark (`src/logos/NOTICE.md`).

## Licence

The code in this repository is under the [Apache License 2.0](LICENSE). The contract sources in `contracts/` are marked MIT in their headers, as deployed. Models listed in the catalog are not covered by either: each carries the licence its publisher stated.

## Design

The full research note, covering architecture, build plan and regulatory posture, is in the Halo repo at `RESEARCH/model-sharing-torrent-research.md`.
