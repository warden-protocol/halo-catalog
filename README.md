# halo-models

Proof of concept for sharing open-weight models peer-to-peer. Operators seed the models they already run. A public registry holds signed, hash-verified manifests, and anyone can run an indexer. Every download is checked against the publisher's signed SHA-256 list before it is installed.

This runs on its own test mesh and is **separate from production Halo**: nothing here talks to the Halo relay, vault or production indexer.

## Status

Everything below is built and tested: 63 unit and integration tests, plus `npm run mesh`, which runs the full flow end to end with real processes.

| Piece | Where |
|---|---|
| Signed manifests (EIP-712), Ollama scan, file policy, verify, install | `src/manifest.ts`, `src/ollama.ts` |
| `ModelRegistry`: event-only, no owner, admin, storage or upgrade path | `contracts/` (Foundry) |
| Deterministic one-torrent-per-blob (same blob → same infohash for everyone) | `src/torrent.ts` |
| Indexer that anyone can run; rebuilds the catalog from chain events | `src/indexer/` |
| Seeding challenges (random piece over the BitTorrent wire, SHA-1 checked) and points | `src/challenge.ts`, `src/indexer/` |
| Engines: built-in WebTorrent and your own Transmission (JSON-RPC) | `src/engine/` |
| `publish` / `seed` / `pull` / `indexer` / `attest` / `deploy-registry` CLI | `src/cli.ts`, `src/commands/` |
| Plain GGUF files (LM Studio, Hugging Face cache, any folder): scan, share in place, install into Ollama | `src/gguf.ts`, `src/folders.ts`, `src/install.ts` |
| Direct Hugging Face downloads, pinned to a commit and checked against HF's SHA-256 | `src/hf.ts` |
| macOS app for testers | `desktop/` |

### What `npm run mesh` proves

It runs on a local chain with two independent indexers and four Ollama installs:

1. Operator A publishes a model on-chain, and operator B attests that it holds identical files.
2. A and B both seed in place.
3. Consumer C pulls the model by name. The client verifies the signature and every SHA-256, then installs the model into Ollama's layout.
4. A goes offline, and consumer D still pulls the model from B alone.
5. Both indexers independently challenge the seeders. B passes and earns points; offline A fails and earns none.

## How it works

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

**Hugging Face.** `halo-share hf org/repo[@revision]` (or Discover in the app) resolves the revision to a commit and lists the repo's `.gguf` files from the tree API. Their `lfs.oid` is the SHA-256. The download goes straight from `huggingface.co/<repo>/resolve/<commit>/<file>` to this machine, resumes if interrupted, and is refused unless its SHA-256 matches. The model installs as `hf.co/<org>/<repo>:<quant>`, Ollama's own naming. Sharing it afterwards records `upstream: <repo>@<commit>`. The indexer's witness marks a `"files"` manifest as upstream-verified only if *every* file (all split parts and projectors) is in that repo at that commit. Gated repos, which need a Hugging Face login, are not supported yet.

### Transport plan: reuse the user's own torrent client

There is one single-file torrent per blob, named `sha256-<hex>`. Pointing a torrent client's download directory at `~/.ollama/models/blobs` therefore makes **any** client seed in place, with no copying. It also deduplicates blobs that several models share.

`TorrentEngine` adapters, in order of preference:

1. **Transmission**, over its JSON-RPC API (`transmission-daemon`, or the desktop app with remote access enabled).
2. **qBittorrent**, over its Web API. qBittorrent is built on libtorrent and supports BitTorrent v2.
3. **Built-in fallback** (WebTorrent), for users who don't run a torrent client.

Seeding challenges use the standard BitTorrent protocol. The challenger asks the seeder's advertised `ip:port` for a random piece and checks it against the piece hash in the torrent file. This works whichever client the seeder runs.

## Usage

```bash
npm install
npm test

npm run cli -- scan
HALO_SHARE_PRIVATE_KEY=0x... npm run cli -- manifest llama3.2:3b --license llama3.2 --out llama.manifest.json
npm run cli -- verify llama.manifest.json --files
```

Plain GGUF files: `scan` also lists LM Studio and Hugging Face cache models (add more with `--folder <dir>`); `manifest --gguf <file>` and `publish --gguf <file>` share one; `seed --folder <dir>` seeds them; `pull <name> --to <folder>` saves a GGUF model's files into a folder instead of Ollama; `hf <org/repo> [--get <quant|file>] [--to <folder>]` downloads from Hugging Face.

Use `--keystore <path>` with `HALO_SHARE_PASSPHRASE` to sign with an encrypted keystore, such as a Halo operator keystore. Use `--upstream org/repo@<commit>` to record the Hugging Face source. Use `--fast` to trust Ollama's blob names instead of re-hashing every file.

## Design

The full research note, covering architecture, build plan and regulatory posture, is in the Halo repo at `RESEARCH/model-sharing-torrent-research.md`.
