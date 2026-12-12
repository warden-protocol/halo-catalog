import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import {
  buildOllamaManifest,
  computeManifestHash,
  signManifest,
  verifyFilesOnDisk,
  verifyManifest,
  type SignedManifest,
} from "../src/manifest.js";
import { blobPath, installOllamaModel, listLocalModels, manifestPath, parseModelName } from "../src/ollama.js";

const signer = new Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");

async function writeBlob(root: string, content: Buffer | string) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  const digest = `sha256:${createHash("sha256").update(buf).digest("hex")}`;
  await mkdir(join(root, "blobs"), { recursive: true });
  await writeFile(blobPath(root, digest), buf);
  return { digest, size: buf.length };
}

/** A tiny fake Ollama install with one model. */
async function fakeOllama(opts: { weights?: Buffer; weightsType?: string } = {}) {
  const root = await mkdtemp(join(tmpdir(), "halo-models-"));
  const weights = await writeBlob(root, opts.weights ?? Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(4096, 7)]));
  const template = await writeBlob(root, "{{ .Prompt }}");
  const config = await writeBlob(root, JSON.stringify({ model_format: "gguf", model_family: "llama" }));
  const raw = JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: { mediaType: "application/vnd.docker.container.image.v1+json", ...config },
    layers: [
      { mediaType: opts.weightsType ?? "application/vnd.ollama.image.model", ...weights },
      { mediaType: "application/vnd.ollama.image.template", ...template },
    ],
  });
  const ref = parseModelName("tiny:1b");
  await mkdir(join(manifestPath(root, ref), ".."), { recursive: true });
  await writeFile(manifestPath(root, ref), raw);
  return { root, raw, weights };
}

async function signedFixture() {
  const fx = await fakeOllama();
  const body = await buildOllamaManifest(fx.root, "tiny:1b", signer.address, { license: "Apache-2.0", now: 1_800_000_000 });
  return { ...fx, signed: await signManifest(body, signer) };
}

test("parses Ollama model names", () => {
  assert.deepEqual(parseModelName("llama3.2"), { host: "registry.ollama.ai", namespace: "library", model: "llama3.2", tag: "latest" });
  assert.deepEqual(parseModelName("user/m:q4"), { host: "registry.ollama.ai", namespace: "user", model: "m", tag: "q4" });
  assert.deepEqual(parseModelName("hf.co/org/m:Q8_0"), { host: "hf.co", namespace: "org", model: "m", tag: "Q8_0" });
  assert.throws(() => parseModelName("../etc/passwd"));
  assert.throws(() => parseModelName("a/b/c/d"));
});

test("builds, signs and verifies a manifest", async () => {
  const { signed, root } = await signedFixture();
  assert.equal(verifyManifest(signed), signer.address);
  assert.equal(signed.body.files.length, 3);
  assert.deepEqual(await verifyFilesOnDisk(signed, root), []);
  const models = await listLocalModels(root);
  assert.deepEqual(models.map((m) => m.name), ["tiny:1b"]);
});

test("filesId is independent of name, licence and publisher", async () => {
  const fx = await fakeOllama();
  const a = await buildOllamaManifest(fx.root, "tiny:1b", signer.address, { license: "Apache-2.0" });
  const other = Wallet.createRandom();
  const b = await buildOllamaManifest(fx.root, "tiny:1b", other.address, { license: "MIT", now: 1 });
  assert.equal(a.filesId, b.filesId);
  assert.notEqual(computeManifestHash(a), computeManifestHash(b));
});

test("rejects a tampered body even with a recomputed hash", async () => {
  const { signed } = await signedFixture();
  const body = { ...signed.body, license: "MIT" };
  const forged: SignedManifest = { ...signed, body, manifestHash: computeManifestHash(body) };
  assert.throws(() => verifyManifest(forged), /signature/);
});

test("rejects a manifest whose files were swapped", async () => {
  const { signed } = await signedFixture();
  const files = signed.body.files.map((f, i) => (i === 1 ? { ...f, sha256: "0".repeat(64), path: `blobs/sha256-${"0".repeat(64)}` } : f));
  assert.throws(() => verifyManifest({ ...signed, body: { ...signed.body, files } as SignedManifest["body"] }), /does not match/);
});

test("rejects path traversal in file paths", async () => {
  const { signed } = await signedFixture();
  const files = signed.body.files.map((f, i) => (i === 0 ? { ...f, path: "../../.ssh/authorized_keys" } : f));
  assert.throws(() => verifyManifest({ ...signed, body: { ...signed.body, files } as SignedManifest["body"] }), /unsafe/);
});

test("detects a corrupted blob on disk", async () => {
  const { signed, root, weights } = await signedFixture();
  await appendFile(blobPath(root, weights.digest), "x");
  const failed = await verifyFilesOnDisk(signed, root);
  assert.equal(failed.length, 1);
});

test("refuses weights that are not GGUF (e.g. a pickle)", async () => {
  const pickle = Buffer.concat([Buffer.from([0x80, 0x04, 0x95]), Buffer.alloc(64)]);
  const fx = await fakeOllama({ weights: pickle });
  await assert.rejects(buildOllamaManifest(fx.root, "tiny:1b", signer.address, { license: "MIT" }), /not a GGUF/);
});

test("refuses layer types outside the allowlist", async () => {
  const fx = await fakeOllama({ weightsType: "application/x-python-pickle" });
  await assert.rejects(buildOllamaManifest(fx.root, "tiny:1b", signer.address, { license: "MIT" }), /not allowed/);
});

test("installs a verified package into another Ollama root", async () => {
  const { signed, root, raw } = await signedFixture();
  const target = await mkdtemp(join(tmpdir(), "halo-models-target-"));
  const sources = new Map(signed.body.files.map((f) => [`sha256:${f.sha256}`, join(root, f.path)]));
  await installOllamaModel(target, parseModelName(signed.body.name), raw, sources);
  assert.deepEqual(await verifyFilesOnDisk(signed, target), []);
  assert.deepEqual((await listLocalModels(target)).map((m) => m.name), ["tiny:1b"]);
});

test("Ollama manifests keep the original EIP-712 typed data (old signatures stay valid)", async () => {
  const fx = await fakeOllama();
  const body = await buildOllamaManifest(fx.root, "tiny:1b", signer.address, { license: "Apache-2.0", now: 1_800_000_000 });
  const manifestHash = computeManifestHash(body);
  // Signed exactly as the first release did, with the type spelled out here.
  const signature = await signer.signTypedData({ name: "Halo Models", version: "1", chainId: 8453 }, {
    ModelManifest: [
      { name: "manifestHash", type: "bytes32" },
      { name: "filesId", type: "bytes32" },
      { name: "name", type: "string" },
      { name: "license", type: "string" },
    ],
  }, { manifestHash, filesId: body.filesId, name: body.name, license: body.license });
  assert.equal(verifyManifest({ body, manifestHash, signature }), signer.address);
});

test("revocations: signed with their own typed data, verified, and only apply to the same publisher's manifests", async () => {
  const { buildRevocation, signRevocation, verifyRevocation, revokes, verifyManifest: vm } = await import("../src/manifest.js");
  const { Wallet: W } = await import("ethers");
  const pub = W.createRandom();
  const other = W.createRandom();
  const filesId = `0x${"ab".repeat(32)}` as const;
  const target = { manifestHash: `0x${"cd".repeat(32)}`, body: { filesId, publisher: pub.address } };
  const r = await signRevocation(buildRevocation(filesId, [target.manifestHash.toUpperCase().replace("0X", "0x")], pub.address, "wrong licence", 1_800_000_000), pub);
  assert.equal(verifyRevocation(r), pub.address);
  assert.ok(revokes(r, target));
  assert.ok(!revokes(r, { ...target, body: { ...target.body, publisher: other.address } }), "can't revoke another publisher's manifest");
  assert.ok(!revokes(r, { ...target, manifestHash: `0x${"ef".repeat(32)}` }));
  // Tampering breaks the hash or the signature; a revocation never passes as a model manifest.
  assert.throws(() => verifyRevocation({ ...r, body: { ...r.body, reason: "changed" } }), /manifestHash/);
  const forged = await signRevocation(buildRevocation(filesId, [target.manifestHash], other.address), other);
  assert.throws(() => verifyRevocation({ ...forged, body: { ...forged.body, publisher: pub.address } }));
  assert.throws(() => vm(r as never), /unsupported manifest/);
  assert.throws(() => buildRevocation(filesId, [], pub.address), /1 to 64/);
  assert.throws(() => buildRevocation(filesId, ["0x12"], pub.address), /bad manifestHash/);
});
