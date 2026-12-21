# Reporting a security issue

Please keep security details private while the maintainers investigate.

1. Open the repository's [Security tab](https://github.com/warden-protocol/halo-catalog/security). If **Report a vulnerability** is available, use it to submit a private report.
2. If the private form is unavailable, [open an issue](https://github.com/warden-protocol/halo-catalog/issues/new) asking **only** for a private security contact. Wait for a maintainer to arrange a private channel before sharing details.

In the private report, include the affected component, version or commit, operating system, expected behavior, observed behavior and impact. Include only the minimum sanitized evidence needed. Never send wallet keys, recovery phrases, passphrases, tokens, private data folders or unredacted logs.

Please use local fixtures and a disposable development chain for any demonstrations. Avoid other people's machines, accounts, funds and data. Coordinate disclosure with the maintainers so users can obtain a fix or mitigation first.

## What to report

This repository covers the CLI, desktop and server apps, peer-to-peer transfer, indexer, registry contract, build and release tooling. See the [threat model](THREAT_MODEL.md) for what each check protects and the [protocol](PROTOCOL.md) for signed data formats.

For a listing or licensing concern, follow the [content policy](CONTENT_POLICY.md). For an ordinary software bug, use a public issue with sensitive information removed.
