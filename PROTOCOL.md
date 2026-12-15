# Halo Catalog protocol

This is what an independent implementation needs: the data that goes on-chain, how it is hashed and signed, the off-chain messages between seeders and indexers, and how the files are turned into torrents. The code is the reference (`src/manifest.ts`, `src/protocol.ts`, `src/proof.ts`, `src/torrent.ts`, `src/indexer/`); where this document and the code disagree, the code is what runs and this document has a bug.

Terms: a **manifest** is a signed description of a model's files. A **listing** is a manifest as it appears on-chain. The **publisher** is the address that signed it. A **source** (in code: upstream) is the place a manifest says its files come from.

## 1. Registry

One contract, `ModelRegistry` (`contracts/src/ModelRegistry.sol`), with no owner, no storage, no admin and no upgrade path. On Base mainnet (chain 8453) it is at `0xdbe000832AEAB2c6Bb61ee40dfdB08262E641B1a`, deployed in block 69409160.

```solidity
event Published(bytes32 indexed filesId, bytes32 indexed manifestHash, address indexed sender, bytes manifest);
event Attested(bytes32 indexed filesId, bytes32 indexed manifestHash, address indexed attester);

function publish(bytes32 filesId, bytes32 manifestHash, bytes calldata manifest) external; // manifest: 1 to 65536 bytes
function attest(bytes32 filesId, bytes32 manifestHash) external;
```

The contract checks nothing but sizes and non-zero hashes. `sender` is whoever sent the transaction and may be a relayer; the publisher is the signer inside the manifest. Everything else is decided by readers.

## 2. Canonical JSON and hashes

Canonical JSON is RFC 8785 (JCS): object keys sorted, no insignificant whitespace, strings as UTF-8. A hash of a value is `"0x" + hex(SHA-256(JCS(value)))`.

- `filesId = hash([{sha256, size}, …])` over every file of the manifest, sorted by `sha256` then `size`. It names the bytes and nothing else: two publishers with the same files get the same `filesId`, whatever they call them.
- `manifestHash = hash(body)`, the whole manifest body (name, licence, source, files with their torrent references, publisher, creation time).

## 3. Manifests

A signed manifest is `{ "body": {…}, "manifestHash": "0x…", "signature": "0x…" }` and nothing else. The body has exactly these fields:

| Field | Type | Notes |
|---|---|---|
| `version` | `1` or `2` | `2` is `1` plus the optional fields marked "version 2" (section 10) |
| `kind` | `"ollama"` \| `"files"` \| `"repo"` | see below |
| `name` | string, 1 to 300 chars | the Ollama model name (`llama3.2:3b`, `hf.co/org/repo:Q4_K_M`) or, for `repo`, `org/name` |
| `format` | `"gguf"` (kinds `ollama`, `files`); `"gguf"` or `"safetensors"` (`repo`) | |
| `license` | string, 1 to 200 chars | the publisher's statement of the licence. Free text. Nobody checks it |
| `licenseFile` | `{ sha256, size }`, optional, version 2 | the exact licence text, by hash (below) |
| `upstream` | object, optional | the source (section 5) |
| `files` | list of file objects | 1 to 256 (`repo`: its own cap) |
| `filesId` | `0x` + 64 hex | must equal the hash in section 2 |
| `createdAt` | whole number of seconds, ≥ 0 | the publisher's clock; not trusted for ordering |
| `publisher` | address | must be the signer |
| `ollamaManifest` | string, kind `ollama` only | the raw Ollama registry manifest, byte for byte |

A file is `{ path, size, sha256, mediaType, torrent? }` (kind `repo` adds `role`). `sha256` is lowercase hex; `size` a whole number; `torrent` is `{ infohash, pieceLength }`, and in version 2 may add `{ infohashV2, piecesRoot }`, both or neither (section 9).

- **`ollama`**: an Ollama model. `path` is `blobs/sha256-<sha256>`; the files are exactly the config and layers of `ollamaManifest` (same digests, sizes and media types); only allow-listed layer types; weights, projectors and adapters must be GGUF.
- **`files`**: plain GGUF files. `path` is a bare file name ending `.gguf`; one model, or one complete llama.cpp split set in order, then projectors.
- **`repo`**: a repository snapshot. `path` is a safe relative path; each file has a `role` (`weights`, `config`, `tokenizer`, `template`, `docs`) and the media type its name implies; pickle formats and code are refused (`src/safety.ts`).

**`licenseFile`** pins the licence text the publisher refers to: the SHA-256 and size (at most 1 MiB) of the exact file. For kind `ollama` it must be one of the manifest's own licence layers, and for kind `repo` one of its own top-level licence files (`LICENSE*`, `LICENCE*`, `COPYING*`, `NOTICE*`, `USE_POLICY*`), so the text travels with the model. Kind `files` has no licence text of its own; there it names the licence file of the source at the pinned revision. It is still the publisher's statement. An indexer may report whether that exact text is a licence file of the named source (`witness.licenseTextAtSource`).

Readers must refuse a manifest with any field of the wrong type, any field not listed here, or any control, invisible or text-direction character (U+0000–001F, 007F–009F, 061C, 200B–200F, 2028–202E, 2060–2069, FEFF) in a name, licence, path, source or reason. A manifest is public input: anyone can put any bytes on-chain.

### Signature (EIP-712)

Domain: `{ name: "Halo Models", version: "1", chainId: 8453 }`. No `verifyingContract`, no salt.

| Kind | Primary type |
|---|---|
| `ollama` | `ModelManifest(bytes32 manifestHash, bytes32 filesId, string name, string license)` |
| `files` | `ModelFilesManifest(bytes32 manifestHash, bytes32 filesId, string kind, string name, string license)` |
| `repo` | `ModelRepoManifest(bytes32 manifestHash, bytes32 filesId, string kind, string name, string license)` |
| revocation | `ModelRevocation(bytes32 manifestHash, bytes32 filesId, string kind, bytes32[] revokes, string reason)` |

`manifestHash` covers the whole body, so the signature covers every field. The recovered signer must equal `body.publisher`.

**Why the domain has no verifying contract.** The signature says "I, this address, state that these files have this name and licence and come from this source". It is a statement about files, not an instruction to a contract, and it is meant to be carried anywhere: published by a relayer, posted to a successor registry, handed over as a file (`pull --manifest`). Binding it to one contract address would make every existing signature void the day a successor registry is deployed. The price is that anyone can re-publish someone's valid manifest on another registry, or again on the same one, without their consent. That is accepted: re-publishing cannot change what was signed, a duplicate is deduplicated by `manifestHash`, and a publisher who no longer stands behind a manifest revokes it (the revocation is just as portable). What a reader must not do is treat "this manifest appears on registry X" as the publisher's endorsement of registry X. The domain and these four types never change: signatures made by the first release still verify (`test/legacy-manifests.json`).

## 4. Revocations

A revocation is a manifest-shaped object published with the same `publish()` call:

```json
{ "body": { "version": 1, "kind": "revoke", "filesId": "0x…", "revokes": ["0x<manifestHash>", …], "reason": "…", "createdAt": 0, "publisher": "0x…" },
  "manifestHash": "0x…", "signature": "0x…" }
```

`revokes` holds 1 to 64 manifest hashes; `reason` is at most 280 characters. It withdraws only manifests with the same `filesId` signed by the same publisher. Nothing is deleted: readers show the manifest as revoked and never count it as verified. There is no un-revoke; publish a new manifest instead.

## 5. Sources

`upstream` is one of:

- `{ "hub": "huggingface" | "modelscope", "repo": "org/name", "commit": "<40 hex>" }` (kinds `ollama`, `files`)
- `{ "source": "huggingface" | "modelscope", "repo": "org/name", "revision": "<40 hex>", "ref"?: "main" }` (kind `repo`)
- `{ "source": "ollama", "repo": "<namespace>/<model>", "revision": "<tag>", "manifestDigest": "sha256:<hex>" }` (kinds `ollama`, `files`): the Ollama library, pinned to the registry manifest's digest

A source is a claim until someone checks it. **A manifest matches its source only when every file in it is byte-identical to a file of that source at the pinned revision.**

- `files` against Hugging Face or ModelScope: every file's SHA-256 and size are in the repository's listing at that commit.
- `repo`: every file is in the listing at its path with the same size and SHA-256 (small files outside Git LFS are fetched and hashed).
- `ollama` against Hugging Face or ModelScope: never a match. An Ollama model also has a config layer and often a template, parameters, system prompt, preset messages or an adapter, and a weights repository holds none of them. If the weights are not in the repository it is a mismatch; otherwise it is "couldn't tell".
- Against the Ollama library: the registry manifest (by digest, else by tag) has exactly the manifest's files as its config and layers (kind `ollama`), or contains every file (kind `files`). If the tag has moved since, a layer match still counts and anything else is "couldn't tell".

A match says the files are identical to the named source. It says nothing about who runs that source or whether the model is safe. Interfaces show the source next to the status and mark the source's account as a well-known org separately (`src/lookalike.ts` `KNOWN_ORGS`; for Ollama, the `library/` namespace).

## 6. Vouches

`attest(filesId, manifestHash)` records that `msg.sender` vouches that these files match this manifest. It is not signed data; it is the transaction itself. A vouch counts only for readers who trust that address. The publisher of a manifest counts as vouching for it. Counts of vouches are never a ranking signal: addresses are free.

## 7. Reading the chain

An indexer reads `Published` and `Attested` in block order up to the chain's `safe` block (or `finalized`; never the head on a public chain), verifies every manifest and revocation as above, ignores what fails, and keeps the rest. For one `filesId`:

- The listing is **named** by the earliest manifest (block, log index) that is not revoked. Clients may prefer a manifest from a publisher they trust, or the one named after a source they confirmed.
- When manifests for the same files disagree on name or licence, readers say so. Anyone can publish a manifest for files they only know the hashes of.

**Fingerprint.** `fingerprint(block) = hash({ block, manifests, revocations, attestations })` where `manifests` and `revocations` are the sorted `manifestHash`es stored up to that block and `attestations` is the sorted list of `"<filesId>:<manifestHash>:<attester in lowercase>"` for attestations of stored manifests. Two indexers that read the same chain agree on it; `GET /fingerprint?block=N` lets anyone compare.

**Snapshots** (`src/snapshot.ts`) carry the raw events up to a block as JSON lines, with that block's fingerprint. Manifests and revocations in a snapshot verify by signature. Vouches and positions do not; an importer checks them against transaction receipts and compares the fingerprint with other indexers.

## 8. Seeders

Off-chain, over HTTPS to each indexer.

**Seed claim** (`POST /seeds`):

```json
{ "claim": { "type": "halo-models/seed-claim", "version": 1, "address": "0x…", "endpoint": "host:port", "infohashes": ["<40 hex>", …], "timestamp": 0 },
  "signature": "0x…", "proofToken": "<32 to 128 hex>" }
```

The signature is EIP-191 over `"halo-models seed claim\n" + JCS(claim)`. Claims expire after 15 minutes and are re-posted every 5. `proofToken` is outside the signed claim: a random secret (at least 128 bits) that the seeder makes up for this one indexer and rotates every few hours.

**Endpoint proof** (BEP 10 extension `halo_proof`). Before an indexer lists an endpoint it connects to it over BitTorrent and sends

```json
{ "type": "halo-models/endpoint-proof-request", "nonce": "<64 hex>", "token": "<the proofToken>" }
```

The seeder answers only when `token` is one it issued (compared in constant time), with `{ proof: { type: "halo-models/endpoint-proof", version: 1, address, infohash, nonce }, signature }`, signed EIP-191 over `"halo-models endpoint proof\n" + JCS(proof)`. Any other request gets no answer at all. An indexer that has no token for a seeder (an older seeder) asks without one; a current seeder does not answer that.

**Challenges.** Every few minutes the indexer asks each proven endpoint for one random piece of one torrent over the plain BitTorrent wire protocol and checks it: against the SHA-256 hash tree for a hybrid torrent, against the SHA-1 piece hash for a v1 torrent. A seeder counts when its latest challenge in the last 30 minutes passed.

**Public seeders.** Any BitTorrent client that adds a catalog torrent joins the same swarm, because the infohash depends only on the file. An indexer may count those clients too. For each catalog torrent it looks the infohash up on the mainline DHT (BEP 5), takes one peer per network (/24 for IPv4, /64 for IPv6), and runs the same piece challenge. A peer passes only if it also says it has every piece (a full bitfield, or BEP 6 have-all), which leaves out clients that are still downloading. It counts when its latest check in the last 30 minutes passed. A model's `publicSeeders` is the lowest count over its files. Hosts that are proven seeders are left out, so nobody is counted twice. Only counts are published, never addresses, and these checks award nothing. Pieces are checked against the torrent's `.torrent` when the indexer holds one. When nobody has uploaded it, the indexer first asks a peer for the torrent's info dictionary (BEP 9, the way a magnet link is opened), and keeps it only if its SHA-1 is the infohash and its name, size, piece length and (for a hybrid torrent) pieces root and v2 infohash are the manifest's. A v1 torrent is whole from that alone and is then served at `/torrents/<infohash>` like an uploaded one. A hybrid torrent's v2 piece layers aren't in the info dictionary, so it is kept only to check pieces on its v1 side.

**Aliases.** The same bytes can sit in a torrent made elsewhere: another name, another piece length, other files beside them. That is another infohash and another swarm. Anyone can send such a `.torrent` to an indexer (`POST /aliases`, or `halo-share alias <file.torrent>`). The indexer ties a file of it to a catalog file in one of two ways:

- **root**: the file's v2 `pieces root` (in a v2 or hybrid torrent) equals the catalog file's. The root covers only the bytes, not the name or piece length.
- **pieces**: the file has the catalog file's size. It is pending until a peer of that swarm serves, three times, the other torrent's pieces covering one random piece of the catalog file's own torrent. Each fetched piece must match the other torrent's SHA-1 hash, so they are its real bytes. The catalog piece cut out of them must then match the catalog torrent. This needs the catalog torrent's `.torrent` at the indexer.

One piece that provably differs rejects the alias for good. Checks go on for as long as an alias stands. Its swarm's peers are counted as public seeders of the file when they hold all of it, and the indexer serves its `.torrent` at `/torrents/<infohash>`. `/models/:filesId` lists usable aliases as `aliases: [{ sha256, infohash, fileIndex, verified: "root" | "pieces" }]`. When a file's own swarm sends nothing, a download fetches just that file from an alias's swarm, checks every piece against that torrent, and checks the whole file against the signed SHA-256 before installing it.

An indexer that does not hold a hybrid torrent's `.torrent` checks the piece against the `piecesRoot` in the signed manifest. It asks the seeder for the proof over a BEP 10 extension named `halo_hashes`:

```json
{ "piece": 12 }
{ "piece": 12, "proof": ["<64 hex>", "…"] }
```

`proof` is the sibling hashes from that piece's node up to the root, lowest first; its length is log2 of the piece count rounded up to a power of two. Everything in it is derived from the file, so anyone may ask. A seeder that does not speak `halo_hashes` can only be challenged by an indexer that holds the `.torrent`; being unable to supply a proof is not a failed challenge.

Nothing in a manifest ties a `piecesRoot` to an `infohash`: anyone can publish a manifest that pairs someone else's infohash with a root of their own. An indexer therefore uses a root this way only when every manifest that names the infohash gives the same size, piece length, root and v2 infohash. When they differ, or one of them names no root, the infohash is challenged with its `.torrent` or not at all. A `.torrent` settles it: its info dictionary hashes to the infohash and carries its own root.

Public responses never pair a wallet with an endpoint: `/models/:filesId` lists endpoints without wallets, `/challenges` lists wallets without endpoints.

## 9. Torrents

One single-file torrent per file, named `sha256-<sha256 of the file>`, with

```
piece length = 256 KiB, doubled while length / piece length > 2048, up to 16 MiB
```

Two forms exist. Both are a pure function of the file's bytes, so everyone who holds the same bytes derives the same infohashes and joins the same swarm. Trackers and web seeds are outside the info dictionary.

- **Hybrid** (new listings): BitTorrent v1 and v2 in one torrent (BEP 52). The info dictionary is `{ file tree, length, meta version: 2, name, piece length, pieces }`, where `file tree` is `{ <name>: { "": { length, pieces root } } }`. `pieces` are the v1 SHA-1 piece hashes; `pieces root` is the top of the file's SHA-256 hash tree (16 KiB blocks, missing leaves are 32 zero bytes). The top-level `piece layers` maps the root to one SHA-256 node per piece, and is absent for a file no longer than one piece. The v1 infohash is the SHA-1 of the info dictionary and the v2 infohash its SHA-256. A single-file hybrid torrent needs no padding files. The manifest records `{ infohash, pieceLength, infohashV2, piecesRoot }`.
- **v1** (listings published before version 2, and files with no data): the info dictionary is `{ length, name, piece length, pieces }`. The manifest records `{ infohash, pieceLength }`.

A client that speaks only v1 reads a hybrid torrent as a v1 torrent; both kinds of client meet in the v1 swarm. A reader must refuse a torrent offered for a hybrid reference unless its pieces root and v2 infohash are the manifest's and its piece layer hashes up to that root. This project's own client exchanges data over the v1 protocol and checks every downloaded piece against the SHA-256 tree before writing it. A client that only has an infohash fetches the metadata from peers and must find exactly that name and length; it then has no piece layer, and relies on the whole-file SHA-256.

A client that publishes a manifest for files that already have a listing uses the torrent form of the earliest standing one, so the files stay in one swarm. Nothing enforces that, so a seeder seeds every torrent the standing manifests name for its files (the same bytes each time), and a downloader offered a `.torrent` that does not match its manifest's reference treats it as absent.

## 10. Versions and successors

- `version` is `1` or `2`. A reader ignores manifests with a version it does not know. New optional body fields are a new version, because readers refuse unknown fields.
- Version 2 adds `licenseFile` and a torrent reference's `infohashV2` and `piecesRoot`, nothing else. A manifest must carry the lowest version that fits its fields: one that uses none of them is version 1, byte for byte as before, and a version 2 manifest that needs none is refused. Signatures, both hashes and the typed data are computed the same way in both versions.
- A new kind gets its own EIP-712 primary type that names the kind. Existing types and the domain are frozen.
- A successor registry is a new contract address. Manifests are valid on any registry (section 3), so an indexer of the successor may import the old registry's events; clients are told which registry an indexer reads (`/health`) and must not mix fingerprints across registries.
