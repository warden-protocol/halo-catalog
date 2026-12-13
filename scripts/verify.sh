#!/bin/sh
# Reproduce a Halo Catalog listing from Base with cast + curl + jq + shasum + xxd, and nothing
# from this repository. See VERIFY.md for what each step proves.
# usage: scripts/verify.sh <publish tx hash> [workdir]
#   RPC=<url>  a Base RPC (default https://mainnet.base.org). Any node works for these calls:
#              they read one transaction and its receipt, not historical logs.
set -eu
TX="$1"
WORK="${2:-.}"
RPC="${RPC:-https://mainnet.base.org}"
REG=0xdbe000832AEAB2c6Bb61ee40dfdB08262E641B1a
cd "$WORK"

echo "== 1. the transaction went to the registry"
TO=$(cast tx "$TX" to --rpc-url "$RPC")
echo "to: $TO"
[ "$(echo "$TO" | tr A-Z a-z)" = "$(echo "$REG" | tr A-Z a-z)" ] || { echo "FAIL: not the registry"; exit 1; }
STATUS=$(cast receipt "$TX" status --rpc-url "$RPC")
echo "status: $STATUS"

echo "== 2. decode publish(filesId, manifestHash, manifest)"
cast tx "$TX" input --rpc-url "$RPC" > input.hex
cast calldata-decode 'publish(bytes32,bytes32,bytes)' "$(cat input.hex)" > decoded.txt
ARG_FILES=$(sed -n 1p decoded.txt)
ARG_HASH=$(sed -n 2p decoded.txt)
sed -n 3p decoded.txt | sed 's/^0x//' | xxd -r -p > manifest.json
echo "filesId arg:      $ARG_FILES"
echo "manifestHash arg: $ARG_HASH"

echo "== 3. recompute both hashes (JCS = sorted keys, compact)"
H1=0x$(jq -cSj .body manifest.json | shasum -a 256 | cut -d' ' -f1)
H2=0x$(jq -cSj '[.body.files[] | {sha256, size}] | sort_by(.sha256, .size)' manifest.json | shasum -a 256 | cut -d' ' -f1)
echo "manifestHash: $H1"
echo "filesId:      $H2"
[ "$H1" = "$ARG_HASH" ] && [ "$H1" = "$(jq -r .manifestHash manifest.json)" ] || { echo "FAIL: manifestHash"; exit 1; }
[ "$H2" = "$ARG_FILES" ] && [ "$H2" = "$(jq -r .body.filesId manifest.json)" ] || { echo "FAIL: filesId"; exit 1; }

echo "== 4. EIP-712 signature is the publisher's"
KIND=$(jq -r .body.kind manifest.json)
case "$KIND" in
  ollama) PRIMARY=ModelManifest; FIELDS='[{"name":"manifestHash","type":"bytes32"},{"name":"filesId","type":"bytes32"},{"name":"name","type":"string"},{"name":"license","type":"string"}]'
          MSG=$(jq -c '{manifestHash, filesId: .body.filesId, name: .body.name, license: .body.license}' manifest.json) ;;
  files)  PRIMARY=ModelFilesManifest ;;
  repo)   PRIMARY=ModelRepoManifest ;;
  *) echo "kind $KIND not handled by this script"; exit 1 ;;
esac
if [ "$KIND" != ollama ]; then
  FIELDS='[{"name":"manifestHash","type":"bytes32"},{"name":"filesId","type":"bytes32"},{"name":"kind","type":"string"},{"name":"name","type":"string"},{"name":"license","type":"string"}]'
  MSG=$(jq -c '{manifestHash, filesId: .body.filesId, kind: .body.kind, name: .body.name, license: .body.license}' manifest.json)
fi
cat > typed.json <<EOF
{"types":{"EIP712Domain":[{"name":"name","type":"string"},{"name":"version","type":"string"},{"name":"chainId","type":"uint256"}],"$PRIMARY":$FIELDS},
 "primaryType":"$PRIMARY","domain":{"name":"Halo Models","version":"1","chainId":8453},"message":$MSG}
EOF
PUB=$(jq -r .body.publisher manifest.json)
cast wallet verify --data --from-file --address "$PUB" typed.json "$(jq -r .signature manifest.json)"
echo "publisher: $PUB"

echo "== 5. compare every file with the source the manifest names (Hugging Face only here)"
HUB=$(jq -r '.body.upstream.hub // .body.upstream.source // "none"' manifest.json)
if [ "$HUB" = huggingface ]; then
  REPO=$(jq -r .body.upstream.repo manifest.json)
  COMMIT=$(jq -r '.body.upstream.commit // .body.upstream.revision' manifest.json)
  curl -fsS -m 30 "https://huggingface.co/api/models/$REPO/revision/$COMMIT?blobs=true" > hf.json
  echo "repo $REPO @ $COMMIT (HF says sha=$(jq -r .sha hf.json), gated=$(jq -r .gated hf.json), licence tag=$(jq -r '.cardData.license // "none"' hf.json))"
  # A listing matches its source only when EVERY file does. For an Ollama model that includes
  # Ollama's own layers (config, template, system prompt ...), which a weights repo never holds.
  jq -r '.body.files[] | "\(.sha256) \(.size) \(.path)"' manifest.json | while read -r SHA SIZE NAME; do
    HIT=$(jq -r --arg s "$SHA" --argjson z "$SIZE" '[.siblings[] | select(.lfs.sha256 == $s and .lfs.size == $z) | .rfilename] | first // ""' hf.json)
    if [ -n "$HIT" ]; then echo "MATCH    $NAME == $REPO/$HIT"; else echo "NO MATCH $NAME"; fi
  done > matches.txt
  cat matches.txt
  if grep -q '^NO MATCH' matches.txt; then echo "RESULT: not every file is in the named source (or it is a small non-LFS file this script doesn't fetch)"; else echo "RESULT: every file is identical to a file of $REPO at $COMMIT"; fi
else
  echo "upstream: $HUB (not checked by this script)"
fi
