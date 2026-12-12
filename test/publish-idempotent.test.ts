import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ModelDetail } from "../src/api.js";
import { offlineIndexer } from "../src/client.js";
import { findEquivalentListing, publishModel } from "../src/commands/publish.js";
import { buildRevocation, signRevocation, type GgufFileInput, type SignedManifest } from "../src/manifest.js";
import { MEDIA_MODEL } from "../src/ollama.js";
import { deployRegistry, latestBlock, publishManifest, readRegistryEvents } from "../src/registry.js";
import { HAS_ANVIL, startAnvil } from "./anvil.js";
import { ggufBytes } from "./gguf-fixture.js";

test("publishing the same listing twice sends one transaction: the chain's recent logs and the indexers are checked first", { skip: !HAS_ANVIL && "anvil not installed" }, async () => {
  const anvil = await startAnvil();
  try {
    const registry = await deployRegistry(anvil.signer(0));
    const signer = anvil.signer(1);
    const dir = await mkdtemp(join(tmpdir(), "halo-idem-"));
    const linkDir = await mkdtemp(join(tmpdir(), "halo-idem-links-"));
    const weights = ggufBytes({ arch: "llama", fileType: 15 });
    await writeFile(join(dir, "Tiny-Q4_K_M.gguf"), weights);
    const files: GgufFileInput[] = [{ fileName: "Tiny-Q4_K_M.gguf", path: join(dir, "Tiny-Q4_K_M.gguf"), size: weights.length, mediaType: MEDIA_MODEL }];
    const publish = (over: Record<string, unknown> = {}) =>
      publishModel({ root: dir, name: "tiny:Q4_K_M", signer, registry, license: "MIT", fast: false, gguf: { files, linkDir }, ...over });
    const published = async () => (await readRegistryEvents(anvil.provider, registry, 0, await latestBlock(anvil.provider))).filter((e) => e.kind === "published");

    const first = await publish();
    assert.equal(first.reused, undefined);
    assert.match(first.txHash, /^0x[0-9a-f]{64}$/);
    assert.equal((await published()).length, 1);

    // Again, a moment later (createdAt differs): nothing is sent; the first listing and its transaction come back.
    await new Promise((r) => setTimeout(r, 1100));
    const second = await publish();
    assert.equal(second.reused, true);
    assert.equal(second.signed.manifestHash, first.signed.manifestHash);
    assert.equal(second.txHash, first.txHash);
    assert.equal((await published()).length, 1, "no second transaction");

    // An indexer that already lists it answers before the chain is asked.
    const detail: ModelDetail = {
      entry: { filesId: first.signed.body.filesId, name: "tiny:Q4_K_M", license: "MIT", licenseRedistributable: true, totalSize: weights.length, manifestHash: first.signed.manifestHash, publishers: [first.signed.body.publisher], attesters: [], upstreamVerified: null, seeders: 0, manifests: [{ manifestHash: first.signed.manifestHash, publisher: first.signed.body.publisher, name: "tiny:Q4_K_M", license: "MIT", blockNumber: 2, logIndex: 0, revoked: false, attesters: [], txHash: first.txHash }] },
      manifests: [first.signed],
      seeders: [],
      torrents: [],
    };
    const indexer = { ...offlineIndexer(), model: async () => detail };
    const noChain = { getAddress: () => signer.getAddress(), provider: null } as never;
    const viaIndexer = await findEquivalentListing({ ...first.signed.body, createdAt: 5 }, { registry, signer: noChain, indexer });
    assert.equal(viaIndexer?.signed.manifestHash, first.signed.manifestHash);
    assert.equal(viaIndexer?.txHash, first.txHash);
    // An indexer can't make us reuse someone else's listing, or a tampered one.
    const forged = { ...first.signed, body: { ...first.signed.body, license: "GPL" } } as SignedManifest;
    assert.equal(await findEquivalentListing({ ...first.signed.body, license: "GPL" }, { registry, signer: noChain, indexer: { ...indexer, model: async () => ({ ...detail, manifests: [forged] }) } }), null);

    // A different statement is a different listing: another licence, another name, another wallet.
    const relicensed = await publish({ license: "Apache-2.0" });
    assert.equal(relicensed.reused, undefined);
    assert.equal((await published()).length, 2);
    const other = await publish({ signer: anvil.signer(2) });
    assert.equal(other.reused, undefined);
    assert.equal((await published()).length, 3);

    // A listing its publisher revoked is not reused: sharing again publishes a fresh one.
    await publishManifest(registry, signer, await signRevocation(buildRevocation(first.signed.body.filesId, [first.signed.manifestHash], await signer.getAddress(), "test"), anvil.wallet(1)));
    const again = await publish();
    assert.equal(again.reused, undefined);
    assert.notEqual(again.signed.manifestHash, first.signed.manifestHash);
    // ...and that fresh one is reused in turn.
    const againTwice = await publish();
    assert.equal(againTwice.reused, true);
    assert.equal(againTwice.signed.manifestHash, again.signed.manifestHash);
    // --republish style override still sends.
    assert.equal((await publish({ republish: true })).reused, undefined);
  } finally {
    anvil.stop();
  }
});
