# Working on Catalog

Instructions for coding agents (any of them; `CLAUDE.md` only points here). The README says what the project is and how it works; this file says how to work in it.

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

- **Open pull requests; don't merge them, publish a release or deploy without being asked.**
- **This repository is public.** Nothing in a commit, a pull request or a release note may name a person or hold a secret, a key, an IP address, a machine name, a local path with a user name, or a wallet address other than the registry's and those in `known/publishers.json`. No AI attribution lines in commits or pull requests.
- **Wording:** "early software", never "proof of concept" or "testers". The project is source-agnostic: Hugging Face, Ollama, ModelScope, LM Studio and plain folders are equals.
- **Nothing about points, scores or rewards** in the app, the catalog page, the API or the docs.
- **Protocol first:** no delisting at the protocol level, and nothing the project runs may be required. Public data must not pair a wallet with an IP address.
- **Interface:** less text. Prefer an icon or a short mark with a tooltip to a sentence, and fold explanations away. No tinted pills. Icons need an accessible name.
- **Don't rename** the `halo-models` prefixes in signed messages, the `halo-models-desktop` data folder or the `HALO_MODELS_*` settings: existing installs depend on them.
- Throwaway test scaffolding stays local and untracked.

## Maintainers

- **Commits and merges** to `main` carry the project's work address as author and committer (the one on every existing commit). Check with `git log --format='%ae|%ce'` before pushing.
- **Never merge with `gh pr merge` or GitHub's merge button**: GitHub signs those with a personal address. Merge locally (`git merge --no-ff`) and push `main`.
- Releases: [RELEASING.md](RELEASING.md).
