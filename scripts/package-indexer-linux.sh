#!/bin/sh
# Builds the indexer as a folder for Linux with its own Node (no Docker needed to run it), and
# packs it: halo-catalog-indexer-<version>-linux-<arch>.tar.gz. Needs Docker to build.
#
#   scripts/package-indexer-linux.sh [amd64|arm64 ...] [--out <dir>]
set -e
cd "$(dirname "$0")/.."
out="release"
archs=""
while [ $# -gt 0 ]; do
  case "$1" in
    --out) out="$2"; shift 2 ;;
    amd64|arm64) archs="$archs $1"; shift ;;
    *) echo "usage: $0 [amd64|arm64 ...] [--out <dir>]" >&2; exit 2 ;;
  esac
done
[ -n "$archs" ] || archs="amd64 arm64"
version="$(node -p "require('./desktop/package.json').version")"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
for arch in $archs; do
  tmp="$(mktemp -d)"
  docker build -f Dockerfile.indexer --platform "linux/$arch" --target package --output "type=local,dest=$tmp" .
  name="halo-catalog-indexer-$version-linux-$arch"
  mv "$tmp/halo-catalog-indexer" "$tmp/$name"
  tar -C "$tmp" -czf "$out/$name.tar.gz" "$name"
  rm -rf "$tmp"
  echo "$out/$name.tar.gz"
done
