# Contributing

Pull requests are welcome: code, documents, and two lists every build of the app carries:

- **Known publishers** (`known/publishers.json`): organisations whose models show as "Verified · <name>".
- **Known indexers** (`known/indexers.json`): catalog servers the app uses by default.

Once a pull request is merged, the entry ships with the next release of the app (Mac, Windows, Docker). Installs pick it up when they update. Users can remove any built-in entry in Settings, and it stays removed. None of it is required: the registry has no owner, anyone can publish, and the app works with any indexer.

## Security reports

Follow the [private reporting instructions](SECURITY.md) before posting details of a security issue.

## Code

Read [CLAUDE.md](CLAUDE.md) first: it lists the checks to run and the project's rules. The short version:

```sh
npm ci && npm run typecheck && npm test
cd desktop && npm ci && npm run typecheck && npm run test:unit && npm run test:server
```

This repository is public: no names of people, secrets, keys, IP addresses or local paths in commits or pull requests.

## Add your organisation as a known publisher

For model makers and converters who publish on the registry (a lab, a company, a well-known quantizer) and want their models marked as theirs.

**1. Pick the address.** The address you publish and vouch with. Use a key kept only for this, ideally on a hardware wallet. Anything it signs counts as verified under your name.

**2. Show the address on your own site.** Serve this file from your website's domain:

```
https://<your domain>/.well-known/halo-catalog.json
```
```json
{ "publishers": ["0xYourAddress"] }
```

A page or file on your domain that shows the address also works, as does a file in a repository owned by your Hugging Face or GitHub organisation. This is what ties the name to the address. Keep it up as long as you're listed.

**3. Sign the claim with the same key.** Print the text to sign:

```sh
npm run known -- message 0xYourAddress "Your Name" https://your.domain
```

Sign it as a personal message (EIP-191, `personal_sign`), for example with `cast wallet sign "<text>"`, MetaMask or a hardware wallet. This proves the address is one you control.

**4. Add your entry** to the end of `known/publishers.json`:

```json
{
  "address": "0xYourAddress",
  "label": "Your Name",
  "website": "https://your.domain",
  "proof": "https://your.domain/.well-known/halo-catalog.json",
  "signature": "0x…",
  "added": "2026-12-14"
}
```

`label` is what users see in badges: your organisation's name, up to 60 characters, no commas. Check it with `npm run known -- check`, then open a pull request titled `Known publisher: <your name>`. Open it from an account of your organisation if you can.

**Rotating or losing a key.** Don't delete the old entry: add `"withdrawn": "<date>"` and a short `"reason"`, and add the new address as a new entry. Withdrawn addresses are taken off every install's trusted list on update, including where a user added them by hand. If the key was stolen, say so in the pull request so it can go out in a release quickly.

## Add an indexer

For anyone running a public indexer (see [Run your own indexer](README.md#run-your-own-indexer)) who wants the app to use it by default. An indexer should:

- answer on `https://`, with `/health` reporting `"ok": true`,
- follow the same registry on Base as the release (it shows in `/health`),
- run a current release of the indexer, and stay up and in sync,
- keep no logs that pair a wallet with an IP address.

Add it to the end of `known/indexers.json`:

```json
{
  "url": "https://indexer.your.domain",
  "operator": "Your Name",
  "contact": "https://your.domain/contact",
  "added": "2026-12-14"
}
```

`operator` is an organisation or project name, not a person's. `contact` is optional. Run `npm run known -- check`, then open a pull request titled `Known indexer: <url>`. To take an indexer off, add `"withdrawn"` and a `"reason"` to its entry.

## What maintainers check before merging

```sh
npm run known -- check --online --registry <the release's registry>
```

It verifies each signature, fetches each proof and looks for the address there, and asks each indexer's `/health` for the chain and registry. Beyond that, by hand:

- **Publishers:** the website really is the organisation's, and the label is its usual name, not a lookalike of another one. For a Hugging Face or GitHub proof, that the organisation is the publisher's own.
- **Indexers:** it has stayed in sync for a few days and its catalog matches another indexer's (`/fingerprint`).

Being listed says who an address belongs to. It is not a review of anyone's models.
