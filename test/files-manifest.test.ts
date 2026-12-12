import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import {
  buildFilesManifest,
  buildOllamaManifest,
  computeFilesId,
  computeManifestHash,
  EIP712_DOMAIN,
  EIP712_TYPES,
  signManifest,
  verifyFilesOnDisk,
  verifyManifest,
  type FilesManifestBody,
  type GgufFileInput,
  type SignedManifest,
} from "../src/manifest.js";
import { blobPath, manifestPath, MEDIA_MODEL, MEDIA_PROJECTOR, parseModelName } from "../src/ollama.js";
import { ggufFilesIdOfOllamaModel } from "../src/commands/seed.js";
import { writeGguf } from "./gguf-fixture.js";

const signer = new Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");

async function folderModel() {
  const dir = await mkdtemp(join(tmpdir(), "halo-files-"));
  const w = await writeGguf(join(dir, "Tiny-Q4_K_M.gguf"), { fileType: 15 });
  const p = await writeGguf(join(dir, "mmproj-tiny-f16.gguf"), { kind: "mmproj", arch: "clip" });
  const inputs: GgufFileInput[] = [
    { fileName: "mmproj-tiny-f16.gguf", path: p.path, size: p.size, mediaType: MEDIA_PROJECTOR },
    { fileName: "Tiny-Q4_K_M.gguf", path: w.path, size: w.size, mediaType: MEDIA_MODEL },
  ];
  return { dir, w, p, inputs };
}

async function signedFiles(upstream = false) {
  const fx = await folderModel();
  const body = await buildFilesManifest(fx.inputs, signer.address, {
    name: "hf.co/org/Tiny-GGUF:Q4_K_M",
    license: "Apache-2.0",
    now: 1_800_000_000,
    ...(upstream ? { upstream: { hub: "huggingface" as const, repo: "org/Tiny-GGUF", commit: "c".repeat(40) } } : {}),
  });
  return { ...fx, signed: await signManifest(body, signer) };
}

function resign(body: FilesManifestBody): Promise<SignedManifest> {
  return signManifest({ ...body, filesId: computeFilesId(body.files) }, signer);
}

test("files manifest: builds, signs, verifies and checks the files on disk", async () => {
  const { signed, dir, w, p } = await signedFiles(true);
  assert.equal(signed.body.kind, "files");
  assert.equal(signed.body.format, "gguf");
  assert.ok(!("ollamaManifest" in signed.body));
  // weights first, then projectors, named by their original file names
  assert.deepEqual(signed.body.files.map((f) => [f.path, f.sha256, f.mediaType]), [
    ["Tiny-Q4_K_M.gguf", w.sha256, MEDIA_MODEL],
    ["mmproj-tiny-f16.gguf", p.sha256, MEDIA_PROJECTOR],
  ]);
  assert.equal(verifyManifest(signed), signer.address);
  assert.deepEqual(await verifyFilesOnDisk(signed, dir), []);
  // JSON round trip (as it travels on-chain) still verifies
  assert.equal(verifyManifest(JSON.parse(JSON.stringify(signed))), signer.address);
});

test("files manifest: same bytes give the same filesId as the Ollama install of them", async () => {
  const { signed, w, p } = await signedFiles();
  // An Ollama model holding the same weights + projector (plus its own config/template).
  const root = await mkdtemp(join(tmpdir(), "halo-ollama-"));
  await mkdir(join(root, "blobs"), { recursive: true });
  const blob = async (buf: Buffer) => {
    const digest = `sha256:${createHash("sha256").update(buf).digest("hex")}`;
    await writeFile(blobPath(root, digest), buf);
    return { digest, size: buf.length };
  };
  const manifest = {
    schemaVersion: 2,
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: { mediaType: "application/vnd.docker.container.image.v1+json", ...(await blob(Buffer.from("{}\n"))) },
    layers: [
      { mediaType: MEDIA_MODEL, ...(await blob(w.bytes)) },
      { mediaType: MEDIA_PROJECTOR, ...(await blob(p.bytes)) },
      { mediaType: "application/vnd.ollama.image.template", ...(await blob(Buffer.from("{{ .Prompt }}"))) },
    ],
  };
  assert.equal(ggufFilesIdOfOllamaModel(manifest)!.filesId, signed.body.filesId);
  const ref = parseModelName("tiny:latest");
  await mkdir(join(manifestPath(root, ref), ".."), { recursive: true });
  await writeFile(manifestPath(root, ref), JSON.stringify(manifest));
  const asOllama = await buildOllamaManifest(root, "tiny:latest", signer.address, { license: "Apache-2.0" });
  assert.notEqual(asOllama.filesId, signed.body.filesId, "the Ollama identity also covers config and template");
});

test("files manifest: a signature for one kind is not valid for the other", async () => {
  const { signed } = await signedFiles();
  // Re-labelling as kind "ollama" (even with a recomputed hash) breaks the signature and the structure.
  const relabelled = { ...signed.body, kind: "ollama", ollamaManifest: "{}" } as unknown as FilesManifestBody;
  assert.throws(() => verifyManifest({ ...signed, body: relabelled, manifestHash: computeManifestHash(relabelled) }));
  // A signature made with the old (Ollama) typed data over this body does not verify.
  const legacySig = await signer.signTypedData(EIP712_DOMAIN, EIP712_TYPES, {
    manifestHash: signed.manifestHash,
    filesId: signed.body.filesId,
    name: signed.body.name,
    license: signed.body.license,
  });
  assert.throws(() => verifyManifest({ ...signed, signature: legacySig }), /signature/);
});

test("files manifest: rejects tampering and unsafe structure", async () => {
  const { signed } = await signedFiles();
  const b = signed.body as FilesManifestBody;
  const tampered = { ...b, license: "MIT" };
  assert.throws(() => verifyManifest({ ...signed, body: tampered, manifestHash: computeManifestHash(tampered) }), /signature/);

  const bad = async (files: FilesManifestBody["files"], re: RegExp) => assert.throws(() => verifyManifest({ ...signed, body: { ...b, files, filesId: computeFilesId(files) } }), re);
  await bad(b.files.map((f, i) => (i === 0 ? { ...f, path: "../../.ssh/authorized_keys" } : f)), /unsafe/);
  await bad(b.files.map((f, i) => (i === 0 ? { ...f, path: "sub/dir/model.gguf" } : f)), /unsafe/);
  await bad(b.files.map((f, i) => (i === 0 ? { ...f, path: "model.bin" } : f)), /unsafe/);
  await bad(b.files.map((f, i) => (i === 0 ? { ...f, mediaType: "application/vnd.ollama.image.template" } : f)), /not allowed/);
  await bad([b.files[1]!, b.files[0]!], /before projectors/);
  await bad([b.files[1]!], /no weights/);
  // Two unrelated weights files are not one model.
  await bad([b.files[0]!, { ...b.files[0]!, path: "Other.gguf", sha256: "1".repeat(64) }], /split set/);
  // Ollama-kind fields smuggled into a files manifest are refused even when properly signed.
  const smuggled = await resign({ ...b, ollamaManifest: "{}" } as unknown as FilesManifestBody);
  assert.throws(() => verifyManifest(smuggled), /must not embed/);
});

test("files manifest: split sets must be complete and in order", async () => {
  const dir = await mkdtemp(join(tmpdir(), "halo-split-"));
  const parts = [];
  for (let i = 1; i <= 3; i++) parts.push(await writeGguf(join(dir, `Big-0000${i}-of-00003.gguf`), { split: { no: i - 1, count: 3 } }));
  const inputs: GgufFileInput[] = parts.map((p) => ({ fileName: p.path.split("/").pop()!, path: p.path, size: p.size, mediaType: MEDIA_MODEL }));
  const body = await buildFilesManifest(inputs, signer.address, { name: "big:latest", license: "MIT" });
  assert.equal(verifyManifest(await signManifest(body, signer)), signer.address);
  await assert.rejects(buildFilesManifest([inputs[0]!, inputs[2]!], signer.address, { name: "big:latest", license: "MIT" }), /split set/);
  await assert.rejects(buildFilesManifest([inputs[1]!, inputs[0]!, inputs[2]!], signer.address, { name: "big:latest", license: "MIT" }), /out of order/);
});

test("files manifest: refuses files that are not GGUF or whose hash is wrong", async () => {
  const { inputs, dir } = await folderModel();
  await writeFile(join(dir, "evil.gguf"), Buffer.concat([Buffer.from([0x80, 0x04, 0x95]), Buffer.alloc(64)]));
  await assert.rejects(
    buildFilesManifest([{ fileName: "evil.gguf", path: join(dir, "evil.gguf"), size: 67, mediaType: MEDIA_MODEL }], signer.address, { name: "e:latest", license: "MIT" }),
    /not a GGUF/,
  );
  await assert.rejects(buildFilesManifest([{ ...inputs[1]!, sha256: "0".repeat(64) }], signer.address, { name: "t:latest", license: "MIT" }), /expected sha256/);
});
