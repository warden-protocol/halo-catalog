# Halo Catalog on home servers

Packages of the Halo Catalog server and the indexer for umbrelOS, ZimaOS and CasaOS. Both use the published images (`linux/amd64`, `linux/arm64`).

| | Web UI | Sharing |
|---|---|---|
| Halo Catalog | Umbrel `8781`, ZimaOS/CasaOS `8780` | `16881` TCP+UDP, forward it on your router |
| Halo Catalog Indexer | `8790` | |

## ZimaOS

App Store → add source:

```
https://cdn.jsdelivr.net/gh/warden-protocol/halo-catalog@homelab-store/store.json
```

Set your own `HALO_CATALOG_PASSWORD` before installing and keep it: it seals the wallet.

## umbrelOS

App Store → ⋯ → Community App Stores, add:

```
https://github.com/warden-protocol/halo-umbrel-store
```

Sign in with the password Umbrel shows for the app; it also seals the wallet.

## Layout

- `umbrel/`: one folder per app (`umbrel-app.yml`, `docker-compose.yml`), copied to the root of [halo-umbrel-store](https://github.com/warden-protocol/halo-umbrel-store), since umbrelOS reads a store from a repo's root. `assets/` holds the icon and gallery.
- `casaos/`: `Apps/<App>/docker-compose.yml` with an `x-casaos` block, plus the ZimaOS store's `store-config.json`. `.github/workflows/homelab-store.yml` builds it to the `homelab-store` branch.

On ZimaOS and CasaOS the models live in the app's data folder (`/DATA/AppData/halo-catalog/models`): a separate bind would be created by Docker as root and the server couldn't write to it.

## A new release

1. `docker buildx imagetools inspect ghcr.io/warden-protocol/halo-catalog:<v>` (and `halo-catalog-indexer`) for the multi-arch digests.
2. `umbrel/*/docker-compose.yml`: `image: …:<v>@sha256:<digest>`; `umbrel/*/umbrel-app.yml`: `version`.
3. `casaos/Apps/*/docker-compose.yml`: image tag, `version`, `update_at`.
4. In a clone of `getumbrel/umbrel-apps`: `npm run lint:apps -- <app-id> --check-images`.
5. Copy `umbrel/halo-catalog*` to halo-umbrel-store (keep its `submission` line) and send the CasaOS changes to the official store.
