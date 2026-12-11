# halo-models

Proof of concept for sharing open-weight models peer-to-peer. Operators seed the models they already run. A public registry holds signed, hash-verified manifests, and anyone can run an indexer. Every download is checked against the publisher's signed SHA-256 list before it is installed.

This runs on its own test mesh and is **separate from production Halo**: nothing here talks to the Halo relay, vault or production indexer.

## Status

| Piece | State |
|---|---|
| Signed manifests (EIP-712), Ollama scan, file policy, verify, install | **done** (`src/`, 10 tests) |
| `ModelRegistry` contract on Base (event-only, no owner) | next |
| Indexer reading registry events (run two to show anyone can) | planned |
| Torrent transport: Transmission/qBittorrent adapters + built-in fallback | planned |
| Seeding challenges and points | planned (week 2) |

## How it works

1. **Manifest.** `halo-share manifest <model>` reads the model from Ollama (`~/.ollama/models`). Ollama stores each file under its own SHA-256, so the files are already content-addressed. The command checks the file policy and signs a manifest with the operator wallet (EIP-712). Each manifest carries two hashes:
   - `filesId` covers only the file hashes. It is the model's identity: two operators with identical bytes get the same `filesId`.
   - `manifestHash` covers everything else (name, licence, upstream repo, torrent references).
2. **File policy.** Only Ollama layer types on the allowlist are accepted. Weights, projectors and adapters must start with the `GGUF` magic bytes, which rules out pickle formats (`.bin`, `.pt` and similar run code when loaded). Small layers such as templates and params are capped at 1 MiB. Paths must be exactly `blobs/sha256-<hex>`.
3. **Verify and install.** The client checks the signature, recomputes both hashes, re-hashes every downloaded file, and only then writes the Ollama manifest. The model then appears in `ollama list` without being re-imported.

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

Use `--keystore <path>` with `HALO_SHARE_PASSPHRASE` to sign with an encrypted keystore, such as a Halo operator keystore. Use `--upstream org/repo@<commit>` to record the Hugging Face source. Use `--fast` to trust Ollama's blob names instead of re-hashing every file.

## Design

The full research note, covering architecture, build plan and regulatory posture, is in the Halo repo at `RESEARCH/model-sharing-torrent-research.md`.
