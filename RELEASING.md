# Releasing

A release is built and published by hand, from a Mac that holds the signing certificate. The values it needs (the Apple API key's location, its key ID and issuer ID, and the registry and RPC a release build ships with) are **not in this repository**. On the release machine they are in `~/.halo-models-test/release.env`; load them with:

```sh
set -a; . ~/.halo-models-test/release.env; set +a
```

The indexers and trusted publishers a release ships with come from `known/*.json`; `HALO_MODELS_DEFAULT_INDEXERS` and `HALO_MODELS_DEFAULT_TRUSTED` only add to them and are normally empty. A build without `HALO_MODELS_DEFAULT_REGISTRY` and `HALO_MODELS_DEFAULT_RPC` ships with no catalog. Before a release, run `npm run known -- check --online --registry "$HALO_MODELS_DEFAULT_REGISTRY"`.

1. Merge what goes in, run every check above on `main`.
2. `cd desktop && npm version <x.y.z> --no-git-tag-version`, commit as "Version x.y.z", push `main`.
3. **Mac app** (signed and notarized): delete the previous version's files from `desktop/out` by name first (the notarize step handles every `.dmg` it finds there), then `npm run package:mac`. Verify with `spctl -a -vv -t exec "out/mac-arm64/Catalog.app"` and `xcrun stapler validate out/Halo-Catalog-<v>-mac-arm64.dmg`.
4. **Docker images**, once per architecture (`amd64`, `arm64`):
   ```sh
   docker build --platform linux/<arch> -f Dockerfile \
     --build-arg HALO_MODELS_DEFAULT_INDEXERS="$HALO_MODELS_DEFAULT_INDEXERS" \
     --build-arg HALO_MODELS_DEFAULT_REGISTRY="$HALO_MODELS_DEFAULT_REGISTRY" \
     --build-arg HALO_MODELS_DEFAULT_RPC="$HALO_MODELS_DEFAULT_RPC" \
     --build-arg HALO_MODELS_DEFAULT_TRUSTED="$HALO_MODELS_DEFAULT_TRUSTED" \
     -t halo-catalog:<v>-<arch> .
   docker build --platform linux/<arch> -f Dockerfile.indexer -t halo-catalog-indexer:<v>-<arch> .
   ```
   Save each with `docker save | gzip`. Start both images once per architecture and check they answer (the app on 8780, the indexer's `/health` on 8790).
5. **Linux indexer packages:** `scripts/package-indexer-linux.sh amd64 arm64 --out <dir>`.
6. **Fixed-name copies** for the README's download links (`releases/latest/download/<name>`): copy `Halo-Catalog-<v>-mac-arm64.dmg` to `Catalog-mac-arm64.dmg` and `Halo-Catalog-<v>-win-x64-setup.exe` to `Catalog-win-x64-setup.exe`. The versioned files stay: the apps update from them.
7. **Checksums:** `SHA256SUMS.txt` over the `.dmg` files, the `.zip`, the `.exe` files and every `.tar.gz`; verify it.
8. **Publish**, only when asked: push each image to `ghcr.io/warden-protocol/<image>:<v>-<arch>`, join them with `docker buildx imagetools create` under `<v>` and `latest`, then `gh release create v<v> --target <full commit>` with every file. The Mac app updates itself from `Halo-Catalog-<v>-mac-arm64.zip` and `latest-mac.yml` on the latest published release.

The Windows installer (`npm run package:win:unsigned`) is unsigned for now and needs the same `HALO_MODELS_DEFAULT_*` values.

The hosted indexer is deployed from a project kept outside this repository. Updating it is a separate step after a release that changes `src/indexer`, and is done only when asked.
