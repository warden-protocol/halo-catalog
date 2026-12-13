#!/bin/sh
# Starts the server as an ordinary user. Started as root (the default), it takes the user and
# group from PUID / PGID (default 1000:1000), makes sure the data folder belongs to them, and
# drops root before anything else runs. Started with `--user`, it just runs.
set -e
if [ "$(id -u)" = "0" ]; then
  PUID="${PUID:-1000}"
  PGID="${PGID:-1000}"
  case "$PUID$PGID" in *[!0-9]*) echo "PUID and PGID must be numbers." >&2; exit 1 ;; esac
  if [ "$PUID" = "0" ]; then echo "Refusing to run the server as root: set PUID to an ordinary user's id." >&2; exit 1; fi
  mkdir -p "$HALO_CATALOG_DATA"
  chown -R "$PUID:$PGID" "$HALO_CATALOG_DATA"
  # The models folder is yours and may be large: it is never re-owned, only made if missing.
  [ -d "$HALO_CATALOG_MODELS" ] || { mkdir -p "$HALO_CATALOG_MODELS" && chown "$PUID:$PGID" "$HALO_CATALOG_MODELS"; }
  exec setpriv --reuid "$PUID" --regid "$PGID" --clear-groups "$@"
fi
exec "$@"
