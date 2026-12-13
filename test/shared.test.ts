import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Wallet } from "ethers";
import { HAS_ANVIL, startAnvil, type Anvil } from "./anvil.js";
import { signSeedClaim, verifySeedClaim, type SeedClaim } from "../src/protocol.js";
import { attestManifest, deployRegistry, latestBlock, publishManifest, readRegistryEvents } from "../src/registry.js";
import { createBlobTorrent, pieceLengthFor, readTorrent } from "../src/torrent.js";
import type { SignedManifest } from "../src/manifest.js";


async function blobFile(bytes: number) {
  const dir = await mkdtemp(join(tmpdir(), "halo-blob-"));
  const buf = randomBytes(bytes);
  const path = join(dir, `sha256-${createHash("sha256").update(buf).digest("hex")}`);
  await writeFile(path, buf);
  return { path, buf };
}

test("piece length is deterministic and bounded", () => {
  assert.equal(pieceLengthFor(1), 256 * 1024);
  assert.equal(pieceLengthFor(4 * 1024 ** 3), 2 * 1024 * 1024);
  assert.equal(pieceLengthFor(800 * 1024 ** 3), 16 * 1024 * 1024);
});

test("two operators derive the same infohash for the same blob", async () => {
  const { path, buf } = await blobFile(700_000);
  const a = await createBlobTorrent(path, buf.length);
  const b = await createBlobTorrent(path, buf.length, { announce: ["udp://tracker.example:6969"], urlList: ["https://x/y"] });
  assert.equal(a.infohash, b.infohash);
  const info = await readTorrent(b.torrent);
  assert.equal(info.pieces.length, 3);
  assert.equal(info.name, path.split("/").pop());
});

test("rejects files not named after their blob hash", async () => {
  const dir = await mkdtemp(join(tmpdir(), "halo-blob-"));
  await writeFile(join(dir, "model.gguf"), "GGUF");
  await assert.rejects(createBlobTorrent(join(dir, "model.gguf"), 4), /blob file name/);
});

test("seed claims sign and verify, and reject tampering and staleness", async () => {
  const w = Wallet.createRandom();
  const claim: SeedClaim = {
    type: "halo-models/seed-claim",
    version: 1,
    address: w.address,
    endpoint: "127.0.0.1:51413",
    infohashes: ["a".repeat(40)],
    timestamp: 1_800_000_000,
  };
  const s = await signSeedClaim(claim, w);
  assert.equal(verifySeedClaim(s, 1_800_000_010), w.address);
  assert.throws(() => verifySeedClaim({ ...s, claim: { ...claim, endpoint: "10.0.0.1:1" } }, 1_800_000_010), /signature/);
  assert.throws(() => verifySeedClaim(s, 1_800_009_999), /expired/);
});

let anvil: Anvil | undefined;
before(async () => {
  if (HAS_ANVIL) anvil = await startAnvil();
});
after(() => anvil?.stop());

test("registry publishes and attests; events round-trip", { skip: !HAS_ANVIL && "anvil not installed" }, async () => {
  const provider = anvil!.provider;
  const signer = anvil!.signer(0);
  const registry = await deployRegistry(signer);
  const fake = { body: { filesId: "0x" + "11".repeat(32) }, manifestHash: "0x" + "22".repeat(32), signature: "0x" } as unknown as SignedManifest;
  await publishManifest(registry, signer, fake);
  await attestManifest(registry, signer, fake.body.filesId, fake.manifestHash);
  const events = await readRegistryEvents(provider, registry, 0, await latestBlock(provider));
  assert.equal(events.length, 2);
  assert.equal(events[0]!.kind, "published");
  assert.equal(events[1]!.kind, "attested");
  if (events[0]!.kind === "published") assert.deepEqual(JSON.parse(events[0]!.manifestJson), fake);
});
