import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import {
  buildRepoManifest,
  computeFilesId,
  computeManifestHash,
  EIP712_DOMAIN,
  EIP712_TYPES_FILES,
  EIP712_TYPES_REPO,
  eip712TypesFor,
  signManifest,
  verifyFilesOnDisk,
  verifyManifest,
  type RepoFileInput,
  type RepoManifestBody,
  type SignedManifest,
} from "../src/manifest.js";
import { sha256, tinyRepoFiles, writeTree } from "./repo-fixture.js";

const signer = new Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

async function tinyRepo(fill = 1) {
  const dir = await mkdtemp(join(tmpdir(), "halo-repo-"));
  const files = tinyRepoFiles(fill);
  await writeTree(dir, files);
  const inputs: RepoFileInput[] = Object.entries(files).map(([path, b]) => ({ path, diskPath: join(dir, path), size: b.length }));
  return { dir, files, inputs };
}

async function signedRepo() {
  const fx = await tinyRepo();
  const body = await buildRepoManifest(fx.inputs, signer.address, {
    name: "org/Tiny-Instruct",
    license: "Apache-2.0",
    upstream: { source: "huggingface", repo: "org/Tiny-Instruct", revision: COMMIT, ref: "main" },
    now: 1_800_000_000,
  });
  return { ...fx, signed: await signManifest(body, signer) };
}

function resign(body: RepoManifestBody): Promise<SignedManifest> {
  return signManifest({ ...body, filesId: computeFilesId(body.files) }, signer);
}

test("repo manifest: builds, signs and verifies; files sorted by path with roles; on-disk check passes", async () => {
  const { signed, dir, files } = await signedRepo();
  const b = signed.body as RepoManifestBody;
  assert.equal(b.kind, "repo");
  assert.equal(b.format, "safetensors");
  assert.deepEqual(
    b.files.map((f) => [f.path, f.role]),
    [
      ["LICENSE", "docs"],
      ["chat_template.jinja", "template"],
      ["config.json", "config"],
      ["generation_config.json", "config"],
      ["model.safetensors", "weights"],
      ["tokenizer.json", "tokenizer"],
      ["tokenizer_config.json", "tokenizer"],
    ],
  );
  assert.equal(b.files.find((f) => f.path === "model.safetensors")!.sha256, sha256(files["model.safetensors"]!));
  // filesId is still sha256 over the sorted (sha256, size) pairs: paths don't change identity.
  assert.equal(b.filesId, computeFilesId(Object.values(files).map((buf) => ({ sha256: sha256(buf), size: buf.length }))));
  assert.equal(verifyManifest(signed), signer.address);
  assert.equal(verifyManifest(JSON.parse(JSON.stringify(signed))), signer.address);
  assert.deepEqual(await verifyFilesOnDisk(signed, dir), []);
  assert.equal(eip712TypesFor("repo"), EIP712_TYPES_REPO);
  assert.deepEqual(Object.keys(EIP712_TYPES_REPO), ["ModelRepoManifest"]);
});

test("repo manifest: a signature for another kind or typed struct does not verify", async () => {
  const { signed } = await signedRepo();
  const b = signed.body as RepoManifestBody;
  // Signed as a "files" struct (same fields, other primary type): refused.
  const filesSig = await signer.signTypedData(EIP712_DOMAIN, EIP712_TYPES_FILES, { manifestHash: signed.manifestHash, filesId: b.filesId, kind: "repo", name: b.name, license: b.license });
  assert.throws(() => verifyManifest({ ...signed, signature: filesSig }), /signature/);
  // Relabelled as kind "files" with a recomputed hash: the structure and the signature both fail.
  const relabelled = { ...b, kind: "files", format: "gguf" } as unknown as RepoManifestBody;
  assert.throws(() => verifyManifest({ ...signed, body: relabelled, manifestHash: computeManifestHash(relabelled) }));
  // Tampering with the upstream (covered by manifestHash) breaks it.
  const moved = { ...b, upstream: { ...b.upstream!, repo: "evil/Tiny" } };
  assert.throws(() => verifyManifest({ ...signed, body: moved, manifestHash: computeManifestHash(moved) }), /signature/);
});

test("repo manifest: unsafe structure is refused even when properly signed", async () => {
  const { signed } = await signedRepo();
  const b = signed.body as RepoManifestBody;
  const bad = async (patch: Partial<RepoManifestBody>, re: RegExp) => assert.throws(() => verifyManifest(awaitSync(patch)), re);
  const awaitSync = (patch: Partial<RepoManifestBody>) => {
    const body = { ...b, ...patch } as RepoManifestBody;
    return { body: { ...body, filesId: computeFilesId(body.files) }, manifestHash: "0x" as `0x${string}`, signature: "0x" };
  };
  const swap = (path: string, f: Partial<RepoManifestBody["files"][number]>) => b.files.map((x) => (x.path === path ? { ...x, ...f } : x));
  await bad({ files: swap("config.json", { path: "../config.json" }) }, /unsafe/);
  await bad({ files: swap("config.json", { path: "/etc/config.json" }) }, /unsafe/);
  await bad({ files: swap("config.json", { path: ".git/config.json" }) }, /unsafe|Hidden/);
  await bad({ files: swap("config.json", { path: "pytorch_model.bin" }) }, /Pickle/);
  await bad({ files: swap("config.json", { path: "modeling.py" }) }, /Program code/);
  await bad({ files: swap("config.json", { path: "Generation_Config.JSON" }) }, /duplicate/);
  await bad({ files: swap("config.json", { role: "weights" }) }, /wrong role/);
  await bad({ files: swap("config.json", { mediaType: "application/vnd.safetensors" }) }, /not allowed/);
  await bad({ files: swap("config.json", { size: 128 * 1024 * 1024 }) }, /too large/);
  await bad({ files: b.files.filter((f) => f.role !== "weights") }, /no weights/);
  await bad({ format: "gguf" }, /format should be safetensors/);
  await bad({ name: "../evil" }, /bad repo name|invalid model name/);
  await bad({ upstream: { source: "huggingface", repo: "org/x", revision: "main" } }, /40-hex/);
  await bad({ upstream: { source: "github", repo: "org/x", revision: COMMIT } as unknown as RepoManifestBody["upstream"] }, /unknown upstream/);
  const smuggled = await resign({ ...b, ollamaManifest: "{}" } as unknown as RepoManifestBody);
  assert.throws(() => verifyManifest(smuggled), /must not embed/);
});

test("repo manifest: building refuses bad content and wrong hashes", async () => {
  const fx = await tinyRepo();
  await assert.rejects(buildRepoManifest([...fx.inputs, { path: "pytorch_model.bin", diskPath: fx.inputs[0]!.diskPath, size: fx.inputs[0]!.size }], signer.address, { name: "org/x", license: "MIT" }), /Pickle/);
  const cfg = fx.inputs.find((i) => i.path === "config.json")!;
  await assert.rejects(buildRepoManifest([...fx.inputs.filter((i) => i !== cfg), { ...cfg, path: "model2.safetensors" }], signer.address, { name: "org/x", license: "MIT" }), /safetensors/);
  await assert.rejects(buildRepoManifest(fx.inputs.map((i) => (i === cfg ? { ...i, sha256: "0".repeat(64) } : i)), signer.address, { name: "org/x", license: "MIT" }), /expected sha256/);
});

test("old kinds: manifests signed before kind repo existed still verify unchanged", () => {
  const legacy = JSON.parse(readFileSync(new URL("./legacy-manifests.json", import.meta.url), "utf8")) as { ollama: SignedManifest; files: SignedManifest };
  assert.equal(verifyManifest(legacy.ollama), signer.address);
  assert.equal(verifyManifest(legacy.files), signer.address);
  assert.equal(computeManifestHash(legacy.ollama.body), legacy.ollama.manifestHash);
  assert.equal(computeManifestHash(legacy.files.body), legacy.files.manifestHash);
  // And a legacy signature can't be moved onto a repo body.
  const asRepo = { ...legacy.files, body: { ...legacy.files.body, kind: "repo", format: "gguf" } } as unknown as SignedManifest;
  assert.throws(() => verifyManifest(asRepo));
});
