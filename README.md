# halo-models

Proof of concept for sharing open-weight models peer-to-peer. Operators seed the models they already run. A public registry holds signed, hash-verified manifests, and anyone can run an indexer. Every download is checked against the publisher's signed SHA-256 list before it is installed.

This runs on its own test mesh and is **separate from production Halo**: nothing here talks to the Halo relay, vault or production indexer.

## Status

Everything below is built and tested: 138 unit and integration tests (including property tests of the GGUF and safetensors parsers), plus `npm run mesh`, which runs the full flow end to end with real processes.

| Piece | Where |
|---|---|
| Signed manifests (EIP-712), Ollama scan, file policy, verify, install | `src/manifest.ts`, `src/ollama.ts` |
| `ModelRegistry`: event-only, no owner, admin, storage or upgrade path | `contracts/` (Foundry) |
| Deterministic one-torrent-per-blob (same blob → same infohash for everyone) | `src/torrent.ts` |
| Indexer that anyone can run; rebuilds the catalog from chain events | `src/indexer/` |
| Seeding challenges (random piece over the BitTorrent wire, SHA-1 checked) | `src/challenge.ts`, `src/indexer/` |
| Engines: built-in WebTorrent and your own Transmission (JSON-RPC) | `src/engine/` |
| `publish` / `seed` / `pull` / `indexer` / `attest` / `deploy-registry` CLI | `src/cli.ts`, `src/commands/` |
| Plain GGUF files (LM Studio, Hugging Face cache, any folder): scan, share in place, install into Ollama | `src/gguf.ts`, `src/folders.ts`, `src/install.ts` |
| Direct Hugging Face downloads, pinned to a commit and checked against HF's SHA-256 | `src/hf.ts` |
| Sources: Hugging Face (any repo, plus search), the Ollama library, ModelScope, a plain link | `src/sources/`, `src/download.ts` |
| File safety policy for repository files (safetensors header check, pickle and code refused) | `src/safety.ts` |
| Repository snapshots (kind `"repo"`), the Hugging Face cache layout, upstream fallback | `src/manifest.ts`, `src/hfcache.ts`, `src/repos.ts`, `src/upstream.ts` |
| macOS app for testers (Halo Catalog) | `desktop/` |
| GGUF pre-download check (split parts, adapters, projectors) from a range read | `src/ggufcheck.ts` |

### What `npm run mesh` proves

It runs on a local chain with two independent indexers and four Ollama installs:

1. Operator A publishes a model on-chain, and operator B attests that it holds identical files.
2. A and B both seed in place.
3. Consumer C pulls the model by name. The client verifies the signature and every SHA-256, then installs the model into Ollama's layout.
4. A goes offline, and consumer D still pulls the model from B alone.
5. Both indexers independently challenge the seeders. B passes and counts as a seeder; offline A fails and doesn't.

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

**Hugging Face.** `halo-share hf org/repo[@revision]` (or Get a model in the app) resolves the revision to a commit and lists the repo's `.gguf` files from the tree API. Their `lfs.oid` is the SHA-256. The download goes straight from `huggingface.co/<repo>/resolve/<commit>/<file>` to this machine, resumes if interrupted, and is refused unless its SHA-256 matches. The model installs as `hf.co/<org>/<repo>:<quant>`, Ollama's own naming. Sharing it afterwards records `upstream: <repo>@<commit>`. The indexer's witness marks a `"files"` manifest as upstream-verified only if *every* file (all split parts and projectors) is in that repo at that commit. Gated repos, which need a Hugging Face login, are not supported yet.

### Getting models from anywhere

Halo Catalog (the app) and `halo-share` work with any downloader and any runtime. A model can come from four sources, all downloaded straight to this machine (Halo hosts nothing) and all verified before anything is installed:

| Source | Spec | Pinned to | Verified by |
|---|---|---|---|
| Hugging Face | `hf:org/repo[@rev]`, any huggingface.co / hf.co link (incl. `/blob/`, `/resolve/`, `?revision=`) | the resolved commit | LFS files: `lfs.oid` (SHA-256). Small non-LFS files: the git blob id (sha1 of `blob <len>\0` + content); their SHA-256 is computed for the manifest |
| Ollama library | `ollama:llama3.1:8b`, `user/model:tag`, ollama.com links | the manifest bytes (its SHA-256) | every layer is named by its SHA-256 |
| ModelScope | `modelscope:org/repo[@rev]`, modelscope.cn links | the branch's commit sha | the SHA-256 ModelScope lists for every file |
| Direct link | any `https://…/file.gguf` or `.safetensors` | — | the expected SHA-256 if given; it is always computed and printed |

A Hugging Face repo offers each GGUF quantization separately (as before) and, for safetensors models, a **whole-repo snapshot**: config, tokenizer, chat template, licence and every `*.safetensors` shard. `--include` / `--exclude` globs narrow it; a `*.safetensors.index.json` that names a missing shard marks the snapshot incomplete. Ollama library models install into Ollama's store without the Ollama app (blobs plus the manifest, byte for byte), or are saved to a folder as the GGUF weights (and projector) under readable names plus a `Modelfile` with Ollama's template, system prompt, parameters and licence (and the template on its own as `<model>-<tag>.template`). The same works for Ollama models downloaded from peers.

**Unusable GGUFs are refused before downloading.** A split model works only with every part. Listings show split sets with parts missing from the repo as unavailable, with the reason. Before any GGUF download (every source, peers and the upstream fallback) the start of each weights file is read (HTTP range request, the first torrent pieces, or a local copy) and its `split.no` / `split.count` and `general.type` checked against the files being downloaded: a lone part, parts out of order, or an adapter or projector chosen as the model is refused with a plain reason. The read grows 512 KB → 4 MB → 16 MB → 48 MB only until the metadata is complete (a large-vocabulary first part keeps its split keys after the vocabulary, about 11 MB in); errors, timeouts and servers that ignore Range make the check step aside, and the finished files are still checked (`src/ggufcheck.ts`).

ModelScope's API was checked against the live service: `GET /api/v1/models/<id>/revisions` gives `{Revision, Sha}` per branch and tag, `GET /api/v1/models/<id>/repo/files?Revision=<sha>&Recursive=true` lists `{Path, Size, Sha256, IsLFS, Type}`, and `GET /models/<id>/resolve/<sha>/<path>` serves the bytes.

**Gated models.** Set `HF_TOKEN` (or paste a token in the app's Settings, where it is kept in the keychain). The token is only sent to huggingface.co: redirects are followed by hand and never carry it to the CDN. Without a token, a gated repo hides its fingerprints, and the app says it needs one instead of showing an empty model.

**Finding a model.** The app (and `src/sources/hfsearch.ts`) searches `GET https://huggingface.co/api/models?search=…&sort=downloads|trendingScore&filter=gguf|safetensors&expand[]=…`, shows popular models before you type, marks well-known labs and quantizers and gated repos, and recommends a GGUF size: Q4_K_M when it fits in 75% of this machine's memory, otherwise the largest that fits.

**Install targets.** `ollama` (GGUF models), `hf-cache` and `folder`. The Hugging Face cache target writes huggingface_hub's own layout, so transformers, vLLM, MLX and LM Studio find the model without downloading it again:

```
~/.cache/huggingface/hub/models--<org>--<name>/blobs/<etag>               # SHA-256 for LFS files, git blob id otherwise
~/.cache/huggingface/hub/models--<org>--<name>/snapshots/<commit>/<path>   # relative symlink to ../../blobs/<etag>
~/.cache/huggingface/hub/models--<org>--<name>/refs/main                   # the commit
```

A fresh download from the Hub moves `refs/<branch>`; a copy from peers only creates a missing ref. Folder saves keep relative paths in `<folder>/<repo name>/` and leave a hidden `.halo-source.json` with the upstream, so sharing the folder later records where it came from.

### File safety policy

Repository files are allowed only if they are plain data:

- weights: `*.safetensors` (header checked: 8-byte little-endian length, a JSON table, tensor offsets inside the file) and `*.gguf` (magic bytes);
- `*.json` (must parse), `tokenizer.model` and other SentencePiece models, `*.tiktoken`, `merges.txt` / `vocab.txt` and other `.txt`, `*.jinja` chat templates, `*.md`, `LICENSE` / `NOTICE`.

Refused, with the reason shown: pickle formats (`.bin`, `.pt`, `.pth`, `.ckpt`, `.pkl`, `.joblib`, `.npy`, …), which run code when loaded, and program code (`.py`, `.sh`, `.so`, `.js`, `.ipynb`, …). Anything else (`.h5`, `.onnx`, images) is skipped as not on the list. Non-weights files are capped at 64 MiB. Paths must be relative, without `..`, hidden segments or unusual characters, at most 8 levels deep, and unique ignoring case.

### Repository snapshots: manifest kind `"repo"`

A third manifest kind holds a multi-file snapshot. Each file keeps its relative path and carries a `role` (`weights`, `config`, `tokenizer`, `template`, `docs`) and a media type that must match its name; `format` is `"safetensors"` or `"gguf"` after the weights; the optional upstream is `{source: "huggingface" | "modelscope", repo, revision: <40-hex commit>, ref?}`. `filesId` is still the SHA-256 over the sorted `(sha256, size)` pairs. It is signed with its own EIP-712 primary type, which names the kind:

```
ModelRepoManifest(bytes32 manifestHash, bytes32 filesId, string kind, string name, string license)
```

Kinds `"ollama"` and `"files"`, their typed data and existing signatures are unchanged (a fixture signed by the previous code is verified in the tests). Seeding still uses one torrent per distinct file named `sha256-<hex>`, so a tokenizer or shard shared by several models is one swarm. HF cache snapshots and plain model folders (a folder with `config.json` and `*.safetensors`, such as LM Studio's MLX models) are found by `scan` / `seed --folder` and shared in place. The indexer accepts the new kind with no configuration change (an indexer started before this change must be restarted to run the new code); its witness checks every file at its path: LFS SHA-256s from Hugging Face's listing, small files fetched (within a budget) and hashed, or ModelScope's listed SHA-256s.

**Upstream fallback.** When a file has no seeders, or peers stall (2 minutes without data, 15 seconds when nobody claims to seed it) or send bad bytes, `pull` downloads it from the manifest's upstream instead: the Hugging Face or ModelScope repo at the signed commit, or the Ollama library for a library model. It is checked against the signed SHA-256 like peer data. `--no-upstream` turns this off. BitTorrent web seeds (BEP-19) are not used yet.

### Transport plan: reuse the user's own torrent client

There is one single-file torrent per blob, named `sha256-<hex>`. Pointing a torrent client's download directory at `~/.ollama/models/blobs` therefore makes **any** client seed in place, with no copying. It also deduplicates blobs that several models share.

`TorrentEngine` adapters, in order of preference:

1. **Transmission**, over its JSON-RPC API (`transmission-daemon`, or the desktop app with remote access enabled).
2. **qBittorrent**, over its Web API. qBittorrent is built on libtorrent and supports BitTorrent v2.
3. **Built-in fallback** (WebTorrent), for users who don't run a torrent client.

Seeding challenges use the standard BitTorrent protocol. The challenger asks the seeder's advertised `ip:port` for a random piece and checks it against the piece hash in the torrent file. This works whichever client the seeder runs. Proving that an endpoint belongs to a wallet needs a BEP 10 extension (below), which only the built-in engine speaks: with Transmission, peers still find you through its DHT, but indexers don't count you as seeding.

**DHT.** The built-in engine joins the mainline DHT (on by default; `--no-dht`, `HALO_MODELS_DHT=0` or the app's Settings turn it off), using the same port number over UDP. Torrents are public, so peers are found with every indexer offline, and a blob can be fetched knowing only its infohash: the metadata comes from peers (BEP 9) and must describe exactly the signed file. `pull --manifest <signed.json>` installs from a manifest file with no indexer at all.

## Trust, verification and abuse resistance

There is no delisting at the protocol level: the registry has no owner, and indexers are dumb, verifiable mirrors. Trust is decided by the app on the user's machine (`src/trust.ts`):

- **Verified** means an address the user trusts published or attested the model (and hasn't revoked it), or this machine itself confirmed that every file is byte-identical to the upstream release the manifest names: Hugging Face (LFS SHA-256 at the signed commit; small files fetched and hashed), ModelScope (its listed SHA-256), or, for an Ollama library model, the library's manifest digests. Results are cached. The indexer's own upstream flag is only a hint. Attester counts are shown but never decide anything, because addresses cost nothing.
- **Trusted publishers** are a list of addresses with names: in the app's Settings, `HALO_MODELS_TRUSTED` at run time, or `HALO_MODELS_DEFAULT_TRUSTED` (comma-separated `address[:label]`) when the app is built. The repo ships none. The CLI takes `--trusted` or `HALO_MODELS_TRUSTED`. Built-in addresses show in Settings with their label and a "Built in" tag, and in badges ("Verified · Halo"). They are added to an existing install's saved list on the next start; one the user removes stays removed (`dismissedTrusted`).
- **Vouching** is an on-chain attestation (`attest(filesId, manifestHash)`), from the CLI (`halo-share attest`) or the app's model page ("Vouch for this model", Publishers tab and the Use this model panel). The app explains what it means before sending one small transaction from its wallet, waits for the receipt across Base RPCs, and says how to fund the wallet when there is no ETH for gas. A vouch makes a model verified only for people who trust that address. The page lists who vouched (trusted labels first). The app counts its own wallet's vouch at once, marked pending until an indexer lists it. It is unavailable for revoked listings, when this wallet already published or vouched for the manifest, or when no indexer can be reached.
- **Where files came from is remembered.** Every Get a model download (Hugging Face GGUF or snapshot, ModelScope, Ollama library) and every catalog download whose upstream this machine confirmed records that source by file SHA-256 (`src/provenance.ts`, `sources.json` in the app's data folder), so it survives renames, moves and restarts and goes into the manifest when the files are shared, whatever folder they ended up in. For files already on disk the app infers a source and records it only after checking every file: the Hugging Face cache (`models--org--name/snapshots/<commit>`), LM Studio and the download folder (`<folder>/<org>/<repo>/…`, at the repo's current commit, matched against LFS SHA-256), and local Ollama models (against the library manifest of that name).
- **Adding the official source to an existing listing.** A model that is published but unverified, whose files match a known release, gets "Add its official source" in My models: one transaction that publishes another manifest for the same files, with the same name and licence as the listing, now naming the upstream. Names and licences still come from the first trusted publisher's manifest, else the earliest, so this can't rename anything; the upstream is checked on whichever manifest names one, so the files become verified.
- **Unverified** models stay visible (a collapsed section in the Catalog) and installable, after a confirmation that explains what the signature does and doesn't prove. The CLI asks, or needs `--allow-unverified` when it isn't interactive.
- **Names and licences can't be taken over**: a model is named by the first trusted publisher's manifest for its files, else by the earliest manifest in chain order (block, log index), never the newest. When manifests for the same files disagree, the app and the indexer say so.
- **Look-alikes**: names and upstream orgs within one or two edits of a known lab, quantizer or model family, or equal after folding look-alike characters (I/l/1, 0/o, rn/m, vv/w), get a warning (`src/lookalike.ts`, which shares its org list with Hugging Face search).
- **The Ollama library as an upstream.** Kinds `"ollama"` and `"files"` may name `{ "source": "ollama", "repo": "library/qwen", "revision": "<tag>", "manifestDigest": "sha256:<hex>" }`, the registry manifest the files were pulled from. It sits in the body, so `manifestHash` and the signature cover it; the EIP-712 types are unchanged and older manifests verify as before. The witness (indexer and app) fetches the registry manifest by digest when the registry serves that (the public one serves tags only), else by tag: when the bytes hash to the pinned digest, every layer digest and size must match (kind `"ollama"`: exactly its layers; kind `"files"`: every file is one of them); when the tag has moved on, a layer match still confirms the files, but a mismatch is "couldn't tell", never a failure.
- **Revocations** are manifests of kind `"revoke"` with their own EIP-712 primary type, `ModelRevocation(bytes32 manifestHash, bytes32 filesId, string kind, bytes32[] revokes, string reason)`, published with the existing `publish()` call (no contract change). They apply only to manifests signed by the same publisher. Indexers mark those manifests revoked and serve the signed revocations so clients check them; the app shows "Revoked by publisher" and never counts them as verified. `halo-share revoke <filesId> <manifestHash>[,...]`.
- **Find by hash**: `GET /files/<sha256>` lists every manifest that contains a file; `halo-share find <file|sha256>` and the app's "Check where it comes from" verify each answer and report "Matches official release …" or "No known source".
- **Chat templates**: the model details show the GGUF's `tokenizer.chat_template`, read from the local copy or from the first pieces of the torrent (each checked against the torrent's piece hashes), and compare it with the upstream release's template (fetched with an HTTP range request), highlighting a difference.
- **Ollama versions**: installing a GGUF into Ollama warns when Ollama is older than 0.30 (0.35 for split models).

Indexers:

- **Endpoint ownership.** A seed claim no longer reserves an endpoint for whoever posts first. The indexer dials the claimed endpoint and, over the BitTorrent connection, asks for a wallet signature over a fresh nonce (BEP 10 extension `halo_proof`, `src/proof.ts`; message `halo-models endpoint proof\n<JCS {type, version, address, infohash, nonce}>`). Only that wallet's claim is listed or challenged, and it replaces everyone else's claims there. Unproven endpoints are never handed to downloaders, so the indexer can't be used to send clients to someone else's address. Host names are resolved first, and private or loopback addresses are not dialled unless `--allow-private-endpoints` is set (a local test mesh).
- **Seeders** are counted only when their latest challenge in the last 30 minutes passed (`seeders`); proven but unchallenged ones are reported as `claimedSeeders`.
- **Developer note: `/points` is off by default.** `halo-share indexer --points` (or `HALO_INDEXER_POINTS=1`) makes an indexer keep a per-wallet tally of passed challenges, capped per hour per wallet and per network of the proven endpoint (/24 for IPv4, /64 for IPv6), and serve it at `GET /points`. Without the option nothing is tallied, `/points` answers 404 and the API index doesn't list it; the app and the catalog page never read or show it. Challenges and `/challenges` are unaffected.
- **Ordering**: upstream-verified first, then challenge-passed seeders, then name. Each catalog entry lists every manifest with its attesters and revoked flag, so clients apply their own trust.
- **Rate limits**: per-IP token buckets for writes (`POST /seeds`, `POST /torrents`), probes (`/reach`) and reads, answering 429 with `retry-after`; at most 4 endpoints per wallet and 16 live claims per posting IP; bodies capped at 64 KiB (JSON) and 2 MiB (torrents).
- **Caller IP**: from the socket; from `CF-Connecting-IP` / `X-Forwarded-For` only when the request comes from loopback (a local tunnel); or, behind a gateway such as a Cloudflare Worker, from `x-halo-client-ip` only when the request also carries `x-halo-proxy-secret` equal to the secret in `--proxy-secret-file <path>` (or `HALO_INDEXER_PROXY_SECRET`), compared in constant time. Without the secret both headers are ignored. Headers are never logged.
- **Confirmations**: the indexer trails the chain head by `--confirmations` blocks (default 10).
- **Fingerprints**: `/health` reports `fingerprint` (SHA-256 over the sorted manifest, revocation and attestation hashes up to `fingerprintBlock`, the synced block), and `GET /fingerprint?block=N` gives it at an earlier block. The app compares its indexers at the lowest block they all reached and warns when they disagree; their catalogs are merged by manifest.
- **Seeder privacy**: no public response pairs a seeder's wallet with its network endpoint. `/models/:filesId` lists `seeders` as `{ endpoint, infohashes, passed }` (one row per proven endpoint, `passed` = its latest challenge in the last 30 minutes passed), without the wallet or exact times; `/challenges` lists wallets without endpoints (`{ address, ok, at, ms }` only: no endpoint, infohash, piece or error text). The address-to-endpoint mapping stays inside the indexer for proofs and challenges. Clients only need endpoints and infohashes to dial; older indexers' extra fields are ignored.
- **On-chain proof**: every stored manifest, vouch (attestation) and revocation keeps the transaction it came in (`tx_hash`), the account that sent it (`sender`, which may be a relayer rather than the signer) and its block's timestamp (`block_time`, read from the block header once per block). `/catalog` entries carry `proof: { manifestHash, txHash, blockNumber, blockTime, publisher, sender }`, the transaction that first published the manifest the entry is named by (its calldata holds the whole signed manifest), and each `manifests[]` summary has `txHash`, `blockTime` and `sender`; `/models/:filesId` adds `onChain: { manifests, vouches, revocations }` with the same fields. All of it is additive and display-only: the fingerprint is unchanged, and older clients ignore it. Block headers are fetched after the cursor advances, so a failing lookup never holds back the sync; missing times are filled on a later pass.
- **Catalog page**: open an indexer's URL in a browser to browse the Halo Catalog. `/` lists the models (search, sort by most seeded / recently published / name / size, filter by GGUF / repo snapshot / Ollama, upstream-verified only), and `/m/<filesId>` is a model's page: publishers, licence, size, proven seeders, the upstream repository at its commit with the witness verdict, the signed file list (SHA-256, infohash), every manifest, vouch and revocation with its transaction on Basescan and its exact time, seeder counts and freshness (never addresses or endpoints), an Identity card that starts with the publish transaction and explains the Files ID and Listing hash, every address (registry, publishers, vouchers, senders) linked to Basescan, an "On-chain proof" line under the title (the first publish transaction, linked to basescan.org, or sepolia.basescan.org on Base Sepolia, with a copy button), and how to fetch it with the Halo Models app or `halo-share pull <filesId> --indexer <url>`. It links to the upstream, never to a download: Halo hosts no model files. The page is one static document (`src/indexer/page.ts`) whose inline script reads the same JSON API (`/health`, `/catalog`, `/models/:filesId`) and renders catalog strings with `textContent` only; the server never puts catalog data in the HTML. It is served with a strict Content-Security-Policy (inline script and style pinned by SHA-256, `connect-src 'self'`, `frame-ancestors 'none'`), `nosniff`, a referrer policy and an ETag, and counts against the read rate limit. JSON clients are unaffected: every API path returns JSON as before; only a request that asks for `text/html` at `/models/<filesId>` is redirected (303) to `/m/<filesId>`, and `/` returns a small JSON index to `Accept: application/json`. `/health` also reports `seedersOnline` (distinct wallets whose latest challenge in the last 30 minutes passed).
- **Upstream witness retries**: a manifest whose upstream couldn't be checked when it arrived (the hub was down, or the indexer ran without the witness) is checked again after each sync, at most every 10 minutes. Catalog entries take their fallback `upstream` from the naming manifest, else from a later manifest that added one, and each manifest summary carries its own `upstream` and `upstreamVerified`.
- **Database**: an existing indexer database is migrated in place on start (new columns, the file index filled from stored manifests); no resync is needed. Old seed claims start unproven and are proven again when seeders re-post them (every 5 minutes). The `witness_tried_at` column added for witness retries is filled as manifests are checked again. Schema 3 adds `tx_hash`, `sender` and `block_time`; rows stored before have none, so the indexer re-reads the registry logs of just the blocks they sit in (one `getLogs` per 2000-block range that has any, tracked by a `txBackfill` cursor) and fills them in, then fetches their block times. The sync cursor doesn't move and nothing is re-derived, so a hosted indexer only needs a redeploy.

## Usage

```bash
npm install
npm test

npm run cli -- scan
HALO_SHARE_PRIVATE_KEY=0x... npm run cli -- manifest llama3.2:3b --license llama3.2 --out llama.manifest.json
npm run cli -- verify llama.manifest.json --files
```

Plain GGUF files: `scan` also lists LM Studio and Hugging Face cache models (add more with `--folder <dir>`); `manifest --gguf <file>` and `publish --gguf <file>` share one; `seed --folder <dir>` seeds them; `pull <name> --to <folder>` saves a GGUF model's files into a folder instead of Ollama; `hf <org/repo> [--get <quant|file>] [--to <folder>]` downloads from Hugging Face.

Any source:

```bash
npm run cli -- get hf:Qwen/Qwen2.5-0.5B-Instruct                  # whole safetensors repo → Hugging Face cache
npm run cli -- get hf:bartowski/Llama-3.2-3B-Instruct-GGUF --get Q4_K_M   # one GGUF → Ollama
npm run cli -- get ollama:llama3.2:3b [--to <folder>]               # Ollama library, no Ollama app needed
npm run cli -- get modelscope:Qwen/Qwen2.5-0.5B-Instruct --to ~/models
npm run cli -- get https://example.org/model-Q4_K_M.gguf --sha256 <hex>
npm run cli -- get hf:org/repo --list                              # what would be downloaded, and what is refused and why
npm run cli -- publish --repo ~/.cache/huggingface/hub/models--org--name/snapshots/<commit> --license apache-2.0 ...
npm run cli -- pull org/name --indexer <url> [--hf-cache | --to <folder>] [--no-upstream] [--trusted 0x…:Name] [--allow-unverified]
npm run cli -- pull --manifest signed.json                         # no indexer needed: peers from the DHT, or the upstream
npm run cli -- find ~/models/model-Q4_K_M.gguf --indexer <url>      # where does this file come from?
npm run cli -- revoke <filesId> <manifestHash> --rpc <url> --registry <addr> --reason "wrong licence"
npm run cli -- indexer --rpc <url> --registry <addr> [--confirmations 10] [--proxy-secret-file <path>]
```

`get <spec>` is `pull --from <spec>`; targets are `--ollama`, `--hf-cache` or `--to <folder>` (default: Ollama for GGUF, the Hugging Face cache for Hugging Face snapshots). `--upstream` for `publish` also accepts `modelscope:org/repo@<commit>`.

Use `--keystore <path>` with `HALO_SHARE_PASSPHRASE` to sign with an encrypted keystore, such as a Halo operator keystore. Use `--upstream org/repo@<commit>` to record the Hugging Face source. Use `--fast` to trust Ollama's blob names instead of re-hashing every file.

## Design

The full research note, covering architecture, build plan and regulatory posture, is in the Halo repo at `RESEARCH/model-sharing-torrent-research.md`.
