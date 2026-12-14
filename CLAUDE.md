# Working on Halo Catalog

Instructions for coding agents. The README says what the project is and how it works; this file says how to work in it.

## Layout

- `src/`: the protocol package: manifests, the indexer (`src/indexer`, including its catalog page), torrents, sources, the CLI. Shared by everything else.
- `desktop/`: the app. `src/main` (the core, Electron main), `src/renderer` (the screens), `src/server` (the same screens served from Docker), `src/shared` (types and the bridge).
- `known/`: the known publishers and indexers every build carries, added by pull request (see CONTRIBUTING.md). `npm run known -- check` validates them; the tests do too.
- `contracts/`: the registry contract (Foundry). It is deployed and has no owner: it can't be changed in place.
- `Dockerfile` (the app as a server), `Dockerfile.indexer`, `scripts/package-indexer-linux.sh`.

## Checks before opening a pull request

```sh
npm run typecheck && npm test                 # root: protocol, indexer, catalog page
cd desktop && npm run typecheck
npm run test:unit && npm run test:server      # the app's core and the server build
npm run smoke                                 # the real app, headless, against a fake indexer
npm run test:e2e                              # two cores and a local chain (slower)
```

`SMOKE_SHOT_DIR=<dir> SMOKE_SIZE=1080x740 npm run smoke` saves pictures of the screens at the window's default size. Look at them for layout changes: a browser preview hides flaws the real window shows.

## Rules

- **Commits and merges** carry the project's work address as author and committer (the one on every existing commit). Check with `git log --format='%ae|%ce'` before pushing.
- **Never merge with `gh pr merge` or GitHub's merge button**: GitHub signs those with a personal address. Merge locally (`git merge --no-ff`) and push `main`.
- **Open pull requests; don't merge them, publish a release or deploy without being asked.**
- **This repository is public.** Nothing in a commit, a pull request or a release note may name a person or hold a secret, a key, an IP address, a machine name, a local path with a user name, or a wallet address other than the registry's and those in `known/publishers.json`. No AI attribution lines in commits or pull requests.
- **Wording:** "early software", never "proof of concept" or "testers". The project is source-agnostic: Hugging Face, Ollama, ModelScope, LM Studio and plain folders are equals.
- **Nothing about points, scores or rewards** in the app, the catalog page, the API or the docs.
- **Protocol first:** no delisting at the protocol level, and nothing the project runs may be required. Public data must not pair a wallet with an IP address.
- **Interface:** less text. Prefer an icon or a short mark with a tooltip to a sentence, and fold explanations away. No tinted pills. Icons need an accessible name.
- **Don't rename** the `halo-models` prefixes in signed messages, the `halo-models-desktop` data folder or the `HALO_MODELS_*` settings: existing installs depend on them.
- Throwaway test scaffolding stays local and untracked.

## Releasing

A release is built and published by hand, from a Mac that holds the signing certificate. The values it needs (the Apple API key's location, its key ID and issuer ID, and the registry and RPC a release build ships with) are **not in this repository**. On the release machine they are in `~/.halo-models-test/release.env`; load them with:

```sh
set -a; . ~/.halo-models-test/release.env; set +a
```

The indexers and trusted publishers a release ships with come from `known/*.json`; `HALO_MODELS_DEFAULT_INDEXERS` and `HALO_MODELS_DEFAULT_TRUSTED` only add to them and are normally empty. A build without `HALO_MODELS_DEFAULT_REGISTRY` and `HALO_MODELS_DEFAULT_RPC` ships with no catalog. Before a release, run `npm run known -- check --online --registry "$HALO_MODELS_DEFAULT_REGISTRY"`.

1. Merge what goes in, run every check above on `main`.
2. `cd desktop && npm version <x.y.z> --no-git-tag-version`, commit as "Version x.y.z", push `main`.
3. **Mac app** (signed and notarized): delete the previous version's files from `desktop/out` by name first (the notarize step handles every `.dmg` it finds there), then `npm run package:mac`. Verify with `spctl -a -vv -t exec "out/mac-arm64/Halo Catalog.app"` and `xcrun stapler validate out/Halo-Catalog-<v>-mac-arm64.dmg`.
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
6. **Checksums:** `SHA256SUMS.txt` over the `.dmg`, the `.zip` and every `.tar.gz`; verify it.
7. **Publish**, only when asked: push each image to `ghcr.io/warden-protocol/<image>:<v>-<arch>`, join them with `docker buildx imagetools create` under `<v>` and `latest`, then `gh release create v<v> --target <full commit>` with every file. The Mac app updates itself from `Halo-Catalog-<v>-mac-arm64.zip` and `latest-mac.yml` on the latest published release.

The Windows installer (`npm run package:win:unsigned`) is unsigned for now and needs the same `HALO_MODELS_DEFAULT_*` values.

The hosted indexer is deployed from a project kept outside this repository. Updating it is a separate step after a release that changes `src/indexer`, and is done only when asked.
