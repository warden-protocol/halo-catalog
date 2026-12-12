import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { HashCache, hashModelFiles, hashesKnown, linkForSeeding, scanGgufFolder } from "../src/folders.js";
import { ggufModelName, groupGgufFiles, humanNumber, quantFromName, readGgufInfo, splitGgufName } from "../src/gguf.js";
import { blobPath, installGgufIntoOllama, listLocalModels, manifestPath, MEDIA_MODEL, MEDIA_PROJECTOR, parseModelName, parseOllamaManifest } from "../src/ollama.js";
import { CHATML, writeGguf } from "./gguf-fixture.js";

const tmp = (p: string) => mkdtemp(join(tmpdir(), p));

test("gguf: reads architecture, quantization, chat template and parameter count; skips the vocabulary", async () => {
  const dir = await tmp("halo-gguf-");
  const f = await writeGguf(join(dir, "m.gguf"), { arch: "qwen2", fileType: 15, chatTemplate: CHATML, tensors: [[1000, 1000], [500, 2]], vocab: 5000 });
  const info = await readGgufInfo(f.path);
  assert.equal(info.version, 3);
  assert.equal(info.architecture, "qwen2");
  assert.equal(info.fileTypeName, "Q4_K_M");
  assert.equal(info.chatTemplate, CHATML);
  assert.equal(info.parameterCount, 1_001_000);
  assert.equal(info.blockCount, 2);
  assert.equal(info.splitCount, null);
  await writeFile(join(dir, "bad.gguf"), "not a gguf at all");
  await assert.rejects(readGgufInfo(join(dir, "bad.gguf")), /not a GGUF/);
});

test("gguf: names, split sets, quant labels and Ollama-style sizes", () => {
  assert.deepEqual(splitGgufName("Qwen3-72B-Q4_K_M-00002-of-00003.gguf"), { prefix: "Qwen3-72B-Q4_K_M", index: 2, count: 3 });
  assert.equal(splitGgufName("model.gguf"), null);
  assert.equal(quantFromName("Llama-3.2-3B-Instruct-Q4_K_M"), "Q4_K_M");
  assert.equal(quantFromName("gemma-2b-it-IQ3_XXS"), "IQ3_XXS");
  assert.equal(quantFromName("phi-4-f16"), "F16");
  assert.equal(ggufModelName("Llama-3.2-3B-Instruct-Q4_K_M", "bartowski/Llama-3.2-3B-Instruct-GGUF"), "hf.co/bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M");
  assert.equal(ggufModelName("My Model (v2)"), "my-model-v2-:latest");
  assert.equal(humanNumber(3_212_749_888), "3.2B");
  assert.equal(humanNumber(494_032_768), "494.03M");
  assert.equal(humanNumber(7_000_000_000), "7B");
  const groups = groupGgufFiles([
    { rel: "a/x-00001-of-00002.gguf", size: 1 },
    { rel: "a/x-00002-of-00002.gguf", size: 1 },
    { rel: "a/mmproj-x-f16.gguf", size: 1 },
    { rel: "a/y.gguf", size: 1 },
    { rel: "a/y.gguf.part", size: 1 },
    { rel: "b/z-00001-of-00003.gguf", size: 1 },
  ]);
  assert.deepEqual(
    groups.map((g) => [g.dir, g.stem, g.weights.length, g.projectors.length, g.split, g.incomplete?.expected ?? null]),
    [
      ["a", "x", 2, 1, true, null],
      ["a", "y", 1, 1, false, null],
      ["b", "z", 1, 0, true, 3],
    ],
  );
});

test("folders: finds single files, complete split sets and projectors; skips partial and fake files", async () => {
  const lm = await tmp("halo-lmstudio-");
  const single = await writeGguf(join(lm, "lmstudio-community", "Llama-3.2-1B-GGUF", "Llama-3.2-1B-Instruct-Q8_0.gguf"), { fileType: 7 });
  const proj = await writeGguf(join(lm, "lmstudio-community", "Llama-3.2-1B-GGUF", "mmproj-model-f16.gguf"), { kind: "mmproj", arch: "clip" });
  for (let i = 1; i <= 3; i++) await writeGguf(join(lm, "big", `Big-Q4_K_M-0000${i}-of-00003.gguf`), { split: { no: i - 1, count: 3 } });
  await writeGguf(join(lm, "broken", "Half-00001-of-00002.gguf"), { split: { no: 0, count: 2 } });
  await writeFile(join(lm, "big", "Other.gguf.part"), "GGUF....");
  await writeFile(join(lm, "big", "fake.gguf"), "not gguf");
  await mkdir(join(lm, ".hidden"), { recursive: true });
  await writeGguf(join(lm, ".hidden", "secret.gguf"));

  const scan = await scanGgufFolder(lm);
  assert.equal(scan.exists, true);
  const byStem = Object.fromEntries(scan.models.map((m) => [m.stem, m]));
  assert.deepEqual(Object.keys(byStem).sort(), ["Big-Q4_K_M", "Llama-3.2-1B-Instruct-Q8_0"]);
  const llama = byStem["Llama-3.2-1B-Instruct-Q8_0"]!;
  assert.deepEqual(llama.files.map((f) => [f.fileName, f.mediaType]), [
    ["Llama-3.2-1B-Instruct-Q8_0.gguf", MEDIA_MODEL],
    ["mmproj-model-f16.gguf", MEDIA_PROJECTOR],
  ]);
  assert.equal(llama.size, single.size + proj.size);
  assert.equal(llama.source, "folder");
  assert.equal(llama.suggestedName, "llama-3.2-1b-instruct-q8_0:latest");
  const big = byStem["Big-Q4_K_M"]!;
  assert.equal(big.split, true);
  assert.deepEqual(big.files.map((f) => f.fileName), ["Big-Q4_K_M-00001-of-00003.gguf", "Big-Q4_K_M-00002-of-00003.gguf", "Big-Q4_K_M-00003-of-00003.gguf"]);
  assert.deepEqual(scan.incomplete.map((i) => [i.stem, i.have, i.expected]), [["Half", 1, 2]]);

  // Hashing goes through the cache: the second pass reads nothing.
  const cacheFile = join(await tmp("halo-cache-"), "hashes.json");
  const cache = await new HashCache(cacheFile).load();
  assert.equal(hashesKnown(llama, cache), false);
  const inputs = await hashModelFiles(llama, cache);
  assert.deepEqual(inputs.map((i) => i.sha256), [single.sha256, proj.sha256]);
  const reloaded = await new HashCache(cacheFile).load();
  assert.equal(hashesKnown(llama, reloaded), true);

  // Seeding in place goes through a sha256-named symlink, never a copy.
  const links = await tmp("halo-links-");
  await linkForSeeding(links, single.path, single.sha256);
  assert.deepEqual(await readdir(links), [`sha256-${single.sha256}`]);
  assert.deepEqual(await readFile(join(links, `sha256-${single.sha256}`)), single.bytes);
});

test("folders: Hugging Face cache snapshots resolve to blobs whose names are the SHA-256", async () => {
  const hub = await tmp("halo-hfhub-");
  const repoDir = join(hub, "models--bartowski--Qwen2.5-0.5B-Instruct-GGUF");
  const commit = "a".repeat(40);
  const blob = await writeGguf(join(repoDir, "blobs", "tmp"), { fileType: 15 });
  const blobFile = join(repoDir, "blobs", blob.sha256);
  await writeFile(blobFile, blob.bytes);
  await mkdir(join(repoDir, "snapshots", commit), { recursive: true });
  await symlink(`../../blobs/${blob.sha256}`, join(repoDir, "snapshots", commit, "Qwen2.5-0.5B-Instruct-Q4_K_M.gguf"));
  // a dangling link (download never finished) is ignored
  await symlink(`../../blobs/${"b".repeat(64)}.incomplete`, join(repoDir, "snapshots", commit, "Qwen2.5-0.5B-Instruct-Q8_0.gguf"));

  const scan = await scanGgufFolder(hub);
  assert.equal(scan.models.length, 1);
  const m = scan.models[0]!;
  assert.equal(m.source, "huggingface");
  assert.deepEqual(m.upstream, { repo: "bartowski/Qwen2.5-0.5B-Instruct-GGUF", commit });
  assert.equal(m.files[0]!.sha256, blob.sha256, "known without hashing");
  assert.equal(m.files[0]!.realPath, await realpath(blobFile));
  assert.equal(m.suggestedName, "hf.co/bartowski/Qwen2.5-0.5B-Instruct-GGUF:Q4_K_M");
  assert.equal(hashesKnown(m, new HashCache(null)), true);
});

test("ollama: installs a plain GGUF without Ollama running, in the shape `ollama create` writes", async () => {
  const src = await tmp("halo-src-");
  const root = await tmp("halo-ollama-");
  const w = await writeGguf(join(src, "Tiny-Q4_K_M.gguf"), { arch: "qwen2", fileType: 15, chatTemplate: CHATML, tensors: [[2_000_000, 1000]] });
  const p = await writeGguf(join(src, "mmproj-tiny-f16.gguf"), { kind: "mmproj", arch: "clip" });
  const name = "hf.co/org/Tiny-GGUF:Q4_K_M";
  const { raw, config } = await installGgufIntoOllama(root, name, [
    { sha256: w.sha256, size: w.size, mediaType: MEDIA_MODEL, path: w.path },
    { sha256: p.sha256, size: p.size, mediaType: MEDIA_PROJECTOR, path: p.path },
  ]);
  assert.deepEqual(config, { model_format: "gguf", model_family: "qwen2", model_families: ["qwen2"], model_type: "2B", file_type: "Q4_K_M" });

  const manifest = parseOllamaManifest(await readFile(manifestPath(root, parseModelName(name)), "utf8"));
  assert.equal(await readFile(manifestPath(root, parseModelName(name)), "utf8"), raw);
  assert.equal(manifest.schemaVersion, 2);
  assert.equal(manifest.mediaType, "application/vnd.docker.distribution.manifest.v2+json");
  assert.equal(manifest.config.mediaType, "application/vnd.docker.container.image.v1+json");
  assert.deepEqual(manifest.layers, [
    { mediaType: MEDIA_MODEL, digest: `sha256:${w.sha256}`, size: w.size },
    { mediaType: MEDIA_PROJECTOR, digest: `sha256:${p.sha256}`, size: p.size },
  ]);
  // No template layer: Ollama 0.30+ falls back to the GGUF's own tokenizer.chat_template.
  assert.ok(!manifest.layers.some((l) => l.mediaType === "application/vnd.ollama.image.template"));
  // Config blob is the JSON Go's encoder writes (with trailing newline), stored under its own hash.
  const configBytes = await readFile(blobPath(root, manifest.config.digest), "utf8");
  assert.equal(configBytes, `${JSON.stringify(config)}\n`);
  assert.equal(manifest.config.size, Buffer.byteLength(configBytes));
  assert.deepEqual(await readFile(blobPath(root, `sha256:${w.sha256}`)), w.bytes);
  assert.deepEqual((await listLocalModels(root)).map((m) => m.name), [name]);
  // Copied, not moved, unless asked: the source folder is untouched.
  assert.deepEqual((await readdir(src)).sort(), ["Tiny-Q4_K_M.gguf", "mmproj-tiny-f16.gguf"]);
});

test("ollama: a split GGUF installs as ordered model layers and requires Ollama 0.35", async () => {
  const src = await tmp("halo-src-");
  const root = await tmp("halo-ollama-");
  const parts = [];
  for (let i = 1; i <= 3; i++) parts.push(await writeGguf(join(src, `Big-Q8_0-0000${i}-of-00003.gguf`), { fileType: 7, split: { no: i - 1, count: 3 }, tensors: [[1_000_000, 1000]] }));
  const { config, raw } = await installGgufIntoOllama(
    root,
    "big:latest",
    parts.map((p) => ({ sha256: p.sha256, size: p.size, mediaType: MEDIA_MODEL, path: p.path })),
    { move: true },
  );
  assert.equal(config.requires, "0.35.0");
  assert.equal(config.model_type, "3B");
  assert.deepEqual(JSON.parse(raw).layers.map((l: { digest: string }) => l.digest), parts.map((p) => `sha256:${p.sha256}`));
  assert.deepEqual(await readdir(src), [], "moved into the blobs folder");

  // Parts out of order, or a lone part, are refused.
  const one = await writeGguf(join(src, "Lone-00001-of-00002.gguf"), { split: { no: 0, count: 2 } });
  await assert.rejects(installGgufIntoOllama(root, "lone:latest", [{ sha256: one.sha256, size: one.size, mediaType: MEDIA_MODEL, path: one.path }]), /part 1 of 2 of a split model/);
});

test("ollama: gemma4 gets the renderer, parser and stop token `ollama create` adds", async () => {
  const src = await tmp("halo-src-");
  const root = await tmp("halo-ollama-");
  const w = await writeGguf(join(src, "g.gguf"), { arch: "gemma4", fileType: 15 });
  const { config, raw } = await installGgufIntoOllama(root, "g:latest", [{ sha256: w.sha256, size: w.size, mediaType: MEDIA_MODEL, path: w.path }]);
  assert.equal(config.renderer, "gemma4");
  assert.equal(config.parser, "gemma4");
  const params = JSON.parse(raw).layers.find((l: { mediaType: string }) => l.mediaType === "application/vnd.ollama.image.params");
  assert.deepEqual(JSON.parse(await readFile(blobPath(root, params.digest), "utf8")), { stop: ["<turn|>"] });
});
