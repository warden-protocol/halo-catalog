#!/bin/sh
# Starts the indexer as an ordinary user. Started as root (the default), it takes the user and
# group from PUID / PGID (default 1000:1000), makes sure the data folder belongs to them, and
# drops root before anything else runs. Started with `--user`, it just runs.
set -e
if [ -z "$HALO_MODELS_RPC" ]; then
  echo "Set HALO_MODELS_RPC to a Base JSON-RPC endpoint (for example -e HALO_MODELS_RPC=https://...)." >&2
  exit 2
fi
if [ "$(id -u)" = "0" ]; then
  PUID="${PUID:-1000}"
  PGID="${PGID:-1000}"
  case "$PUID$PGID" in *[!0-9]*) echo "PUID and PGID must be numbers." >&2; exit 1 ;; esac
  if [ "$PUID" = "0" ]; then echo "Refusing to run the indexer as root: set PUID to an ordinary user's id." >&2; exit 1; fi
  mkdir -p "$HALO_INDEXER_DATA"
  chown -R "$PUID:$PGID" "$HALO_INDEXER_DATA"
  exec setpriv --reuid "$PUID" --regid "$PGID" --clear-groups "$@"
fi
exec "$@"
