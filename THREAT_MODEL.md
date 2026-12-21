# Threat model

What Catalog protects, from whom, by which check, and what it does not protect. This is early software on Base mainnet; it has had one hostile review and one security audit, both by the project itself, and no external audit.

## What is worth protecting

1. **The files a person installs.** They should be the files the listing they chose describes.
2. **A person's judgement.** What the catalog page, the app and the CLI say about a listing ("Verified · X", "Matches <source>", a licence) should be exactly as strong as what was checked.
3. **The seeder's wallet key and funds.** The app holds a wallet that signs listings and pays small fees.
4. **The link between a wallet and an IP address.**
5. **Availability of the catalog**: indexers keep syncing, and a new one can be started.
6. **The seeder's machine and network**: nothing a listing, a model card or a link contains should reach beyond the model files.

## Who might attack

- **A publisher.** Anyone with a wallet and a few cents. Can publish any well-formed manifest for any files whose hashes they know, under any name and licence, naming any source.
- **A peer.** Anyone who can open a TCP connection to a seeder, or serve data to a downloader.
- **An indexer operator**, including the hosted one. Can omit, reorder or invent what it serves.
- **A source operator**: whoever controls a Hugging Face, ModelScope or Ollama account a listing names.
- **A web page or local program** on the user's Mac that is not the app.
- **A network observer** between any two parties.

## What each check does and does not do

| Check | Stops | Does not stop |
|---|---|---|
| SHA-256 of every file against the signed manifest (client) | A peer, mirror or network swapping bytes on the way | A publisher who put modified weights in the listing in the first place |
| EIP-712 signature and both hashes (client and indexer) | An indexer inventing or altering a listing; a relayer changing what it relays | Someone re-publishing a valid manifest elsewhere (accepted, see below) |
| Strict shape of every field (client and indexer) | A manifest built to crash or stall whatever stores or shows it; names and licences with hidden or text-direction characters | Misleading text made of ordinary letters |
| "Matches <source>": every file identical to the named source at the pinned revision (indexer as a hint, app and CLI for real) | A listing that names a source its files don't come from; an Ollama model that adds an adapter, system prompt or template to real weights | A source that is itself malicious, or run by someone other than the model's author. A match is not a safety review |
| "Official org" mark (known-orgs list) | Reading a match with an unknown account as a match with a well-known lab | A well-known account being compromised; an org missing from the list |
| Look-alike guard (app, CLI and page) | Names one or two edits from a known org or family; letters from other alphabets; a known org's name with something added; hidden characters | A convincing name that resembles nothing on the list |
| "Verified · X" (trusted publisher or voucher, chosen by the user) | Anyone the user has not chosen being shown as verified | The trusted address signing something bad, or its key being stolen |
| Naming rule (trusted publisher; else the listing named after a confirmed source; else the earliest) and "Publishers disagree" | A later publisher renaming someone's files; a squatter's earlier listing putting its name on a model confirmed against its source | Whoever publishes first naming files nobody trusted has listed and no source confirms |
| Licence shown as "the publisher's statement", next to what the source says | A hard-coded list being presented as legal fact | A wrong statement. Nobody verifies licences |
| Revocation (same publisher only) | Someone else withdrawing a listing | Copies already downloaded |
| Reading only up to the chain's `safe` block | A reorganisation leaving events in an indexer that the chain no longer has | An RPC that lies. Run more than one indexer and compare fingerprints |
| Fingerprint comparison between indexers (app) | One indexer leaving listings out, unnoticed | All of a user's indexers colluding |
| Endpoint proof with a per-indexer token | Squatting someone's endpoint; a stranger getting a seeder to sign with its wallet | The indexers a seeder posts claims to: they know wallet and endpoint |
| Piece challenges | Claiming to seed without the data | A seeder that serves challenges and throttles everyone else |
| SHA-256 hash tree per file, its root in the signed manifest (hybrid torrents) | A piece crafted to collide under SHA-1 being written or passing a spot check; a `.torrent` whose tree isn't the manifest's | Listings published before version 2 (v1 torrents); pieces as checked by a v1-only client. The whole-file SHA-256 covers both |
| Licence text pinned by hash, and "the same text as a licence file of the source" (indexer) | "The licence is X" with no text behind it; a publisher pinning a text the source doesn't carry and it going unnoticed | A text that is at the source but isn't the licence that applies. Nobody verifies licences |
| Per-event isolation and transactional ranges (indexer) | One event halting the sync | An RPC outage |
| Snapshot checks (signatures, receipts, fingerprint, peers) | A forged or altered snapshot when receipts or a peer are available | An incomplete snapshot when neither is |
| File policy (GGUF magic, safetensors header, no pickle, no code, path rules) | Formats that execute code when loaded; path traversal | Bugs in the runtime that loads the model; what the weights make the model say |
| Modelfile quoting that refuses what it can't express | A system prompt or template breaking out into other instructions | |
| Host check on pasted links and their redirects | Fetching from this machine or the local network | DNS that changes its answer between the check and the connection |
| Native confirmation in the main process, Touch ID when present | A compromised page spending from the wallet or reading its backup alone | Malware with the user's own privileges and patience |
| Electron fuses, sandboxed renderer, strict CSP, sanitised model cards, error boundary | Another program driving the app's binary as Node; a model card running script, navigating the window or blanking it | A vulnerability in Electron itself |
| Rate limits, body caps, torrent store ceiling, caller IP only from a keyed proxy | Cheap exhaustion of an indexer | A determined, distributed flood |

## The server (Docker) build

The Mac app's page can only talk to its own process. The server's page is reached over a network, so it has what the Mac app gets from the operating system built in:

| Check | Stops | Does not stop |
|---|---|---|
| A password; sessions in an HttpOnly, SameSite=Strict cookie; wrong passwords slowed down per address and overall | Anyone on the network using the wallet or the downloads; guessing the password at a useful rate | Someone who knows the password. A weak password, eventually |
| Same-origin checks on every request that changes anything (Origin, Sec-Fetch-Site, and a header only the page's own script sends) | Another website driving the API through the signed-in person's browser | A malicious browser extension |
| The password again for manual transactions, showing the wallet backup and authorizing Auto Catalog | A stolen session cookie being enough to spend or to read the key | Someone who has the password |
| Secrets in `/data` sealed with a key derived from the password (scrypt, AES-256-GCM) | A copy of the data volume giving up the wallet | A copy of the volume plus the password, or the running container's memory |
| Folders limited to the mounted models folders, links that lead out refused | The interface being used to write elsewhere in the container | Whatever is mounted into those folders |
| Runs as an ordinary user; the interface's files are the only thing served without a session | A flaw in the server becoming root in the container | A container given more than it needs (privileged, the Docker socket) |

Not covered: the interface is plain HTTP, so on a network you don't trust the password and the session can be read in transit. Put it behind HTTPS before reaching it from outside.

## Auto Catalog

Auto Catalog is off until confirmed in the native window (with Touch ID where available) or with the server password. The approval covers unattended publishing, including wallet-paid fees if sponsorship is unavailable or declined. It persists across restarts for the same wallet, Auto Catalog options, RPC, registry and gas sponsor. Changing that scope requires new confirmation. The approval record relies on the integrity of the local profile, like other settings.

Before signing each transaction, the app checks that approval still applies, the destination is the configured registry, the transfer value is zero and the gas limit times the maximum gas price fits the approved execution fee. This applies to both sponsored and wallet-paid transactions. Base's separate data fees and cumulative spending are outside the limit. Pausing stops new signatures. Previously signed transactions may still be included.

## What a seeder reveals

- **To everyone:** the wallet address that published a listing (on-chain, permanent), and, to anyone who downloads from it or looks in the DHT, the IP address that seeds a file.
- **To the indexers it uses:** its wallet address together with its endpoint.
- **Not directly published:** the pairing of wallet and endpoint. `/models/:filesId` lists endpoints without wallets and `/challenges` lists wallets without endpoints, and a seeder no longer signs for strangers.
- **Still inferable:** a listing's publisher is usually its first seeder, so with one publisher and one endpoint the pairing is obvious. Someone who watches both lists over time can often match the rest, the fewer seeders the easier. Treat the wallet as linkable to the IP address. Use a VPN and a wallet with no other history if that matters.

## Accepted by design

- **No delisting at protocol level.** The registry has no owner and nothing is ever removed. What an interface shows is that interface's choice (CONTENT_POLICY.md).
- **Signatures are not bound to one registry.** The EIP-712 domain has a chain id and no verifying contract. A valid manifest can be re-published by anyone, on this registry or a successor. It cannot be altered, a duplicate changes nothing, and its publisher can revoke it anywhere. Relaying and successor registries depend on this (PROTOCOL.md section 3). The consequence to keep in mind: a manifest appearing on a registry is not its publisher's endorsement of that registry.
- **Anyone can list files they don't hold.** Hashes of public files are public. The naming rule and "Publishers disagree" limit what that buys.
- **Vouch counts mean nothing.** They are shown, never used.
- **Public seeder counts can be padded, at a price.** A peer only counts if it serves a random piece of the real file, and one network (/24 or /64) counts once. So padding the count means holding the file and serving it from many networks, which is what a seeder does anyway. Indexers keep only the network of these peers, never publish it, and reach them only through peer lists the DHT already makes public.
- **Aliases are checked by sampling.** A torrent tied to a catalog file by size alone is used after three random pieces match, and is rejected at the first piece that differs. One that differs only in a few pieces can be used until a check finds them. A download from it then fails the whole-file SHA-256 check and is thrown away, so the cost is wasted bandwidth, never a wrong file. The check relies on SHA-1 piece hashes, like BitTorrent v1 itself. An alias tied by its v2 root relies on SHA-256.

## Tried and defended

Attacks attempted during the audit that did not work, and why.

- **Path traversal** through a `files` manifest's file name or an Ollama model name: refused by the name rules before any path is built.
- **Parser exhaustion and prototype pollution**: a safetensors header claiming a huge length, a GGUF claiming a giant key count, an Ollama manifest with huge sizes or `__proto__` keys: reads are bounded, and parsed values are read field by field, never merged into other objects.
- **Script, navigation and exfiltration from a model card**: `<script>`, `<img onerror>`, `<svg>`, `<math>` mutation tricks, `javascript:` links, forms, iframes, meta refresh, `<noscript>`/`<template>` breakouts, credentialed and port-suffixed hub look-alike URLs: removed by the sanitiser; only plain Hugging Face and ModelScope links open, and the main process checks them again.
- **HTML injection through names, licences and transaction hashes on the catalog page**: the server never puts catalog data in the HTML, and the script writes text only; explorer links are built from validated hashes.
- **Passing a spot check without the file, by publishing a second listing**: a manifest that pairs a victim's infohash with a tiny made-up file and its root let a peer holding nothing pass the root check, and made honest seeders fail it. Found in review and fixed: a root is used only when every manifest naming the infohash agrees; otherwise the `.torrent` decides, and a seeder that can't supply a proof is not marked as failing.
- **Splitting a model's swarm by re-listing it in the other torrent form**: seeders used to follow the newest listing and downloaders the earliest. Seeders now seed every torrent the standing listings name for their files.
- **A hybrid torrent re-encoded so its hash tree goes unread** (same infohash, top-level keys out of order): refused instead of being read as plain v1.
- **A made-up licence text shown as "the same text as the source's"** by pairing it with a later listing's finding: the finding is only reported for the listing it is about.
- **Crafted bencode, proofs and piece layers** (deep nesting, unsorted or repeated keys, oversized lengths, wrong-length proofs, a right piece at the wrong index, a layer that doesn't reach its root): refused; hostile 2 MiB inputs are read in about a tenth of a second.
- **Numeric and local hosts in pasted links** (`2130706433`, `0x7f000001`, `127.1`, `0177.0.0.1`, `169.254.169.254`): refused.
- **Squatting a seeder's endpoint**, **forged caller IP headers**, **forged seed claims**: refused by proof, proxy secret and signature.
- **A revocation signed by someone else**, **an attestation counted as trust**: ignored.

## Putting in a wallet you already have

Settings accepts a private key or a recovery phrase in place of the wallet the app made.

| Check | Stops | Does not stop |
|---|---|---|
| The change needs the same confirmation as showing the backup: the native dialog and Touch ID on a Mac, the password in the page on the server | A compromised page swapping the wallet for one an attacker holds, so that later publishes and vouches are theirs | Someone at the unlocked Mac, or with the server's password |
| Both addresses are shown before anything changes; the key or phrase is never shown again, logged, or repeated in an error | Confirming the wrong wallet; the secret leaking through a message | A key that was already exposed before it was pasted. A key used elsewhere is only as safe as this machine from then on |
| The replaced wallet is copied to `keystore.replaced-<time>.json`, opened by the same passphrase; the new one is written in one atomic step | Losing the old wallet, or ending up with neither after a crash | Funds on the old address being forgotten: the app no longer shows it |
| On the server the secret travels from the browser to the server | | Anyone who can read that connection when it is plain HTTP. The page says so; use HTTPS or a trusted network |

## Updates

The packaged builds look for a newer version once a day by asking GitHub for this repository's latest published release.

| Check | Stops | Does not stop |
|---|---|---|
| The Mac app's update is installed by macOS only when it is signed by the same developer as the running app | A tampered download, a look-alike release, someone in the network path serving their own build | Whoever holds the project's signing key or can publish a release in this repository: they can ship anything to every Mac that updates. Auto-update makes those two things as sensitive as the app itself |
| The release link shown is accepted only if it is a release page of this repository, and only for a plain `x.y.z` version newer than the running one | A feed answer that points the notice somewhere else, or that offers a downgrade | GitHub knowing the address that asked, once a day. Settings switches the look off |
| The Windows app only links to the release page until installers are signed | Automatic installation of an unsigned update | A person manually installing an unsigned download |
| The server build never downloads or runs anything from an update: it shows a notice | A bad release replacing a running server | Someone following the notice to a bad release by hand |

## Not addressed

- No external audit. The contract is 37 lines and has been read many times; the client and indexer are much larger.
- Denial of service against one indexer by volume. Anyone can run another.
- A compromised Hugging Face, ModelScope or Ollama account, or one of those services serving different listings to different callers.
- Malicious weights. Nothing here inspects what a model does.
- Legal questions about a model's licence. The catalog records what publishers state.
- Traffic analysis of BitTorrent. Peers see each other's addresses.
