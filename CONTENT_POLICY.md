# Content policy

## The protocol never delists

The registry is a contract with no owner. Nobody, including the people who wrote it, can remove or change a listing. A publisher can mark their own listing as revoked; it stays on-chain, shown as revoked.

Indexers are mirrors of the chain. The indexer in this repository lists every valid listing on its JSON API and has no way to hide one. Anyone can run an indexer.

## Halo hosts no model files

The hosted indexer stores listings, the small `.torrent` files that describe them, and which endpoints currently seed them. Model files move between people's own computers, or come straight from the source a listing names.

## What an interface may choose not to show

What a person sees is decided by the interface they use, not by the protocol.

**The hosted catalog page** (the web page an indexer serves) and **the default view of the Mac app** may:

- sort and group listings (trusted first, then listings that match their named source, then the rest);
- warn: unverified, revoked, publishers disagree, a look-alike name, a licence that differs from the source's, gated at the source, a source that is no longer available;
- ask for confirmation before a download;
- stop showing a listing in that page or that default view, for one of the reasons below.

Reasons a listing may be hidden from the hosted page or the app's default view:

1. A court order or other binding legal requirement that applies to the operator of that page or the publisher of that app.
2. A notice from a rights holder that the operator has reviewed and found credible.
3. Files whose purpose is to harm the person who loads them (for example a file built to exploit a model runtime), once confirmed.
4. Content that is illegal to distribute in the operator's jurisdiction.

Hiding is not delisting. A hidden listing is still on-chain, still on every other indexer, still served by this indexer's JSON API unless a legal requirement says otherwise, and still installable by its Files ID from the command line. Where a listing is hidden, the page or app should say that something was hidden and why, when it lawfully can.

At the time of writing nothing is hidden: the page and the app show every valid listing.

## Trust is yours

The app marks a listing "Verified" only for publishers and vouchers you have chosen to trust, and "Matches <source>" only when it has itself found every file identical to the source the listing names. Neither is a safety review. Models come from third parties and are provided as is.

## Reporting

To report a listing (rights, safety, legal), write to:

**Contact: _to be filled in by the team (an email address or form)_**

Include the listing's Files ID or its page address, what the problem is, and, for a rights notice, who you are and what you hold the rights to. A report can lead to a listing being hidden from the hosted page and the app's default view. It cannot remove anything from the chain, and nobody can.

To withdraw something you published yourself, revoke it: `halo-share revoke <filesId> <manifestHash>`.
