# Verify a listing yourself

Everything Halo Catalog shows about a model can be checked without this repository, an indexer or the app. You need a Base RPC and four ordinary tools:

- `cast` (from [Foundry](https://book.getfoundry.sh/)), to read a transaction and check an EIP-712 signature
- `curl`, `jq`, `shasum`, `xxd`

Every command below was run against a live listing on Base mainnet on 13 December 2026 (cast 1.10.1). The example is the transaction `0x540463b594854ef82359168d41d76d2f8ed9bd6863e1c2c4abb1bad6c5ac9e17`, which any indexer's model page shows as "Publish transaction".

`scripts/verify.sh <tx> [workdir]` runs all five steps and stops at the first one that fails.

## What you are checking

| Step | Proves | Does not prove |
|---|---|---|
| 1 | The transaction was sent to the registry and succeeded | Who the publisher is (the sender may be a relayer) |
| 2 | What bytes were published | That they are well formed |
| 3 | The two hashes in the event are the hashes of that content | Anything about the files themselves |
| 4 | The publisher address signed exactly this name, licence, file list and source | That the publisher is who you think, or that the licence statement is right |
| 5 | Every file is byte-identical to a file of the named source at the pinned revision | That the source is the model's author, or that the model is safe |
| 6 | The file you downloaded is the file in the listing | |

A match in step 5 means "identical to the named source". It is not a safety review.

## 1. The transaction went to the registry

```sh
RPC=https://mainnet.base.org
REG=0xdbe000832AEAB2c6Bb61ee40dfdB08262E641B1a
TX=0x540463b594854ef82359168d41d76d2f8ed9bd6863e1c2c4abb1bad6c5ac9e17

cast tx "$TX" to --rpc-url "$RPC"            # 0xdbe000832AEAB2c6Bb61ee40dfdB08262E641B1a
cast receipt "$TX" status --rpc-url "$RPC"   # true
cast tx "$TX" blockNumber --rpc-url "$RPC"   # 69605599
```

The registry has no owner, no storage and no upgrade path. You can read its code (`cast code $REG --rpc-url $RPC`) and compare it with `contracts/src/ModelRegistry.sol` compiled with solc 0.8.28.

## 2. Decode what was published

The call is `publish(bytes32 filesId, bytes32 manifestHash, bytes manifest)`. The third argument is the whole signed manifest as UTF-8 JSON.

```sh
cast tx "$TX" input --rpc-url "$RPC" > input.hex
cast calldata-decode 'publish(bytes32,bytes32,bytes)' "$(cat input.hex)" > decoded.txt
sed -n 3p decoded.txt | sed 's/^0x//' | xxd -r -p > manifest.json
jq '.body | {kind, name, license, upstream, publisher, files: (.files | length)}' manifest.json
```

The same bytes are in the transaction's `Published` event (`cast receipt "$TX" logs --rpc-url "$RPC"`; topic 0 is `0xacaaf95d96cd10e9430a950b19fd4611caf4d820d8481dcae9664821e0545c65`).

## 3. Recompute both hashes

`manifestHash` is the SHA-256 of the manifest body in canonical JSON (RFC 8785: keys sorted, no spaces). `filesId` is the SHA-256 of the canonical JSON list of `{sha256, size}` pairs, sorted by hash.

```sh
jq -cSj .body manifest.json | shasum -a 256
jq -cSj '[.body.files[] | {sha256, size}] | sort_by(.sha256, .size)' manifest.json | shasum -a 256
```

The first must equal `.manifestHash` in the file and the second argument of the call; the second must equal `.body.filesId` and the first argument.

`jq -cS` produces RFC 8785 output for the values manifests hold (strings, whole numbers, lists, objects). It would differ for non-integer numbers, which manifests never contain.

## 4. Check the signature

The publisher signs EIP-712 typed data. The domain is `{name: "Halo Models", version: "1", chainId: 8453}` with no verifying contract (see PROTOCOL.md for why). The primary type depends on the kind:

| `body.kind` | Primary type | Fields |
|---|---|---|
| `ollama` | `ModelManifest` | `manifestHash`, `filesId`, `name`, `license` |
| `files` | `ModelFilesManifest` | `manifestHash`, `filesId`, `kind`, `name`, `license` |
| `repo` | `ModelRepoManifest` | `manifestHash`, `filesId`, `kind`, `name`, `license` |

For a `files` manifest:

```sh
cat > typed.json <<EOF
{"types":{"EIP712Domain":[{"name":"name","type":"string"},{"name":"version","type":"string"},{"name":"chainId","type":"uint256"}],
  "ModelFilesManifest":[{"name":"manifestHash","type":"bytes32"},{"name":"filesId","type":"bytes32"},{"name":"kind","type":"string"},{"name":"name","type":"string"},{"name":"license","type":"string"}]},
 "primaryType":"ModelFilesManifest","domain":{"name":"Halo Models","version":"1","chainId":8453},
 "message":$(jq -c '{manifestHash, filesId: .body.filesId, kind: .body.kind, name: .body.name, license: .body.license}' manifest.json)}
EOF
cast wallet verify --data --from-file --address "$(jq -r .body.publisher manifest.json)" typed.json "$(jq -r .signature manifest.json)"
# Validation succeeded. Address 0x27187C343691df9c8ad1B4c88fe4c1738318d3A2 signed this message.
```

Because `manifestHash` covers the whole body, the signature covers every file hash, the source and the publisher address too.

## 5. Compare with the named source

For a Hugging Face source the repository's own listing at the pinned commit gives each large file's SHA-256:

```sh
REPO=$(jq -r .body.upstream.repo manifest.json)
COMMIT=$(jq -r '.body.upstream.commit // .body.upstream.revision' manifest.json)
curl -fsS "https://huggingface.co/api/models/$REPO/revision/$COMMIT?blobs=true" > hf.json
jq -r '.body.files[] | "\(.sha256) \(.size) \(.path)"' manifest.json | while read -r SHA SIZE NAME; do
  jq -r --arg s "$SHA" --argjson z "$SIZE" --arg n "$NAME" \
    '[.siblings[] | select(.lfs.sha256 == $s and .lfs.size == $z) | .rfilename] | if length > 0 then "MATCH    \($n) == \(.[0])" else "NO MATCH \($n)" end' hf.json
done
jq '{gated, licence: .cardData.license}' hf.json
```

A listing matches its source only when every file does. Three things to know:

- Small files that are not in Git LFS (a `config.json`, a tokenizer) have no SHA-256 in this listing. Download them from `https://huggingface.co/<repo>/resolve/<commit>/<path>` and hash them. The indexer and the app do this within a size budget.
- A manifest of kind `ollama` also lists Ollama's own layers (its config, and often a template, system prompt or parameters). A weights repository never holds those, so such a manifest can never be confirmed against a Hugging Face or ModelScope repository, only against the Ollama library (`https://registry.ollama.ai/v2/<namespace>/<model>/manifests/<tag>`, whose layer digests and sizes must be exactly the manifest's files).
- The licence on the model card and the `gated` flag are the source's own statements. The manifest's `license` is the publisher's statement. They can differ.

## 6. Check a file you downloaded

```sh
shasum -a 256 path/to/the-file.gguf
jq -r '.body.files[] | "\(.sha256)  \(.path)"' manifest.json
```

## 7. Check a torrent against the listing

A listing of version 2 records, for each file, the torrent's two infohashes and the top of the file's SHA-256 hash tree:

```sh
jq -r '.body.files[] | "\(.path)\n  v1 infohash  \(.torrent.infohash)\n  v2 infohash  \(.torrent.infohashV2)\n  pieces root  \(.torrent.piecesRoot)"' manifest.json
```

The pieces root depends on the file's bytes alone (BitTorrent v2, BEP 52: 16 KiB blocks, SHA-256, missing leaves are 32 zero bytes). Compute it from a file you hold with the standard library only:

```sh
python3 scripts/pieces-root.py path/to/the-file.gguf
```

Any tool that reads BitTorrent v2 shows the same values for a `.torrent` from the catalog page:

```sh
transmission-show the-file.torrent        # "Hash v1" and "Hash v2"
python3 -W ignore -c 'import libtorrent as lt, sys; t = lt.torrent_info(sys.argv[1]); h = t.info_hashes(); print(h.v1, h.v2, t.files().root(0))' the-file.torrent   # needs: pip install libtorrent
```

The torrents this project makes are byte for byte the ones libtorrent 2.1 builds from the same file at the same piece length; the test suite pins that with values produced by libtorrent. Older listings (version 1) have a v1 infohash only: check their files whole, as in step 6.

## Check an indexer

An indexer is a mirror, and mirrors can be wrong or incomplete.

```sh
I=https://indexer-catalog.runhalo.xyz
curl -fsS "$I/health" | jq '{registry, chainId, syncedBlock, fingerprint}'
curl -fsS "$I/fingerprint?block=69631925"
```

Two honest indexers report the same fingerprint for the same block. The fingerprint is the SHA-256 of the canonical JSON of `{block, manifests, revocations, attestations}`, each a sorted list of hashes (PROTOCOL.md has the exact form). To check one model without an indexer at all, read the registry's events for its `filesId`:

```sh
cast logs --from-block 69605599 --to-block 69605599 --address "$REG" --rpc-url https://base-rpc.publicnode.com
```

## RPC caveats

- Steps 1 to 5 read one transaction and its receipt. Every Base RPC tried serves those for old transactions, including the free `https://mainnet.base.org` and `https://base-rpc.publicnode.com`.
- Reading event logs is different. On the day this was written `https://mainnet.base.org` refused `eth_getLogs` with "request limit reached" after a few calls, and `https://base-rpc.publicnode.com` served logs only for recent blocks. Rebuilding the whole catalog from Base needs an RPC that serves logs back to block 69409160 (the registry's deploy block), or a catalog snapshot from another indexer (`halo-share indexer --snapshot`, README).
- Base produces a block about every 200 ms. A transaction is safe from reorganisation once it is at or below the chain's `safe` block (`cast block safe --field number --rpc-url $RPC`), about a minute behind the head. Indexers read only up to that block.
