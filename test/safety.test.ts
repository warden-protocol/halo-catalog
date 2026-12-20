import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MEDIA_MODEL, MEDIA_PROJECTOR } from "../src/ollama.js";
import {
  checkFileOnDisk,
  checkPathSet,
  checkRelativePath,
  classifyFile,
  matchesFilters,
  MEDIA_JINJA,
  MEDIA_JSON,
  MEDIA_SAFETENSORS,
  MEDIA_SENTENCEPIECE,
  parseSafetensorsHeader,
  readSafetensorsHeader,
} from "../src/safety.js";
import { safetensorsBytes } from "./repo-fixture.js";

test("safety: allowed files get a role and media type", () => {
  const ok = (p: string) => {
    const c = classifyFile(p);
    assert.ok(c.ok, `${p} should be allowed`);
    return [c.role, c.mediaType];
  };
  assert.deepEqual(ok("model-00001-of-00002.safetensors"), ["weights", MEDIA_SAFETENSORS]);
  assert.deepEqual(ok("text_encoder/model.safetensors"), ["weights", MEDIA_SAFETENSORS]);
  assert.deepEqual(ok("Tiny-Q4_K_M.gguf"), ["weights", MEDIA_MODEL]);
  assert.deepEqual(ok("mmproj-tiny-f16.gguf"), ["weights", MEDIA_PROJECTOR]);
  assert.deepEqual(ok("config.json"), ["config", MEDIA_JSON]);
  assert.deepEqual(ok("model.safetensors.index.json"), ["config", MEDIA_JSON]);
  assert.deepEqual(ok("tokenizer.json"), ["tokenizer", MEDIA_JSON]);
  assert.deepEqual(ok("special_tokens_map.json"), ["tokenizer", MEDIA_JSON]);
  assert.deepEqual(ok("tokenizer.model"), ["tokenizer", MEDIA_SENTENCEPIECE]);
  assert.deepEqual(ok("cl100k_base.tiktoken")[0], "tokenizer");
  assert.deepEqual(ok("merges.txt")[0], "tokenizer");
  assert.deepEqual(ok("vocab.txt")[0], "tokenizer");
  assert.deepEqual(ok("chat_template.jinja"), ["template", MEDIA_JINJA]);
  assert.deepEqual(ok("README.md")[0], "docs");
  assert.deepEqual(ok("LICENSE")[0], "docs");
  assert.deepEqual(ok("LICENSE.txt")[0], "docs");
  assert.deepEqual(ok("USE_POLICY.md")[0], "docs");
  // Tokenizers some families ship under other names: Mistral (versioned), DeBERTa (spm), Kimi (tiktoken ranks); gpt-oss's policy.
  assert.deepEqual(ok("tokenizer.model.v3"), ["tokenizer", MEDIA_SENTENCEPIECE]);
  assert.deepEqual(ok("spm.model"), ["tokenizer", MEDIA_SENTENCEPIECE]);
  assert.deepEqual(ok("tiktoken.model")[0], "tokenizer");
  assert.deepEqual(ok("USAGE_POLICY")[0], "docs");
});

test("safety: pickle formats and code are refused with a reason; hidden files are skipped", () => {
  for (const p of ["pytorch_model.bin", "model.pt", "consolidated.00.pth", "sd.ckpt", "x.pkl", "scaler.joblib", "arr.npy", "original/params.bin"]) {
    const c = classifyFile(p);
    assert.ok(!c.ok && c.kind === "pickle", p);
    assert.match(c.reason, /run code/);
  }
  for (const p of ["modeling_custom.py", "setup.sh", "lib.so", "run.exe", "handler.js", "notebook.ipynb"]) {
    const c = classifyFile(p);
    assert.ok(!c.ok && c.kind === "code", p);
  }
  for (const p of ["tf_model.h5", "model.onnx", "flax_model.msgpack", "image.png", "spm.vocab", "foo.model", "tokenizer.model.v", "tokenizer.model.bak"]) {
    assert.equal(classifyFile(p).ok, false, p);
  }
  const hidden = classifyFile(".gitattributes");
  assert.ok(!hidden.ok && hidden.kind === "hidden");
  assert.ok(!classifyFile(".cache/model.safetensors").ok);
});

test("safety: only safe relative paths", () => {
  for (const p of ["config.json", "a/b/c.json", "model-00001-of-00002.safetensors", "v1.2_final+x/tok.json"]) checkRelativePath(p);
  for (const p of ["", "/etc/passwd", "../x.json", "a/../b.json", "a//b.json", "a\\b.json", "C:x.json", "./a.json", "a/./b.json", "-x.json", "a b.json", "a/b/c/d/e/f/g/h/i.json", "x.json.part", "ünï.json"]) {
    assert.throws(() => checkRelativePath(p), Error, p);
  }
  checkPathSet(["config.json", "sub/config.json"]);
  assert.throws(() => checkPathSet(["Config.json", "config.JSON"]), /duplicate/);
  assert.throws(() => checkPathSet(["sub", "sub/model.safetensors"]), /both a file and a folder/);
});

test("safety: safetensors headers are checked like GGUF magic", async () => {
  const good = safetensorsBytes({ tensors: [["a", 100], ["b", 28]], metadata: { format: "pt" } });
  const h = parseSafetensorsHeader(good, good.length);
  assert.equal(h.tensors, 2);
  assert.equal(h.dataLength, 128);
  assert.deepEqual(h.metadata, { format: "pt" });

  const bad = (buf: Buffer, re: RegExp, size = buf.length) => assert.throws(() => parseSafetensorsHeader(buf, size), re);
  bad(Buffer.from("PK\x03\x04 a zip, i.e. a pickle checkpoint......"), /bad header length|header is longer|not JSON/);
  const huge = Buffer.alloc(16);
  huge.writeBigUInt64LE(10n ** 12n);
  bad(huge, /bad header length/);
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(5n);
  bad(Buffer.concat([len, Buffer.from("hello"), Buffer.alloc(8)]), /not JSON/);
  len.writeBigUInt64LE(2n);
  bad(Buffer.concat([len, Buffer.from("[]"), Buffer.alloc(8)]), /not JSON|not a JSON object/);
  bad(good, /run past the end/, good.length - 1);
  const wrongOffsets = Buffer.from(JSON.stringify({ t: { dtype: "F16", shape: [2], data_offsets: [8, 4] } }));
  const l2 = Buffer.alloc(8);
  l2.writeBigUInt64LE(BigInt(wrongOffsets.length));
  bad(Buffer.concat([l2, wrongOffsets, Buffer.alloc(16)]), /bad offsets/);

  const dir = await mkdtemp(join(tmpdir(), "halo-safety-"));
  await writeFile(join(dir, "model.safetensors"), good);
  assert.equal((await readSafetensorsHeader(join(dir, "model.safetensors"))).tensors, 2);
  await checkFileOnDisk(join(dir, "model.safetensors"), { path: "model.safetensors", size: good.length, mediaType: MEDIA_SAFETENSORS, role: "weights" });
  // A pickle file renamed to .safetensors is refused by its content.
  const pickle = Buffer.concat([Buffer.from([0x80, 0x04, 0x95]), Buffer.alloc(200, 0x41)]);
  await writeFile(join(dir, "evil.safetensors"), pickle);
  await assert.rejects(checkFileOnDisk(join(dir, "evil.safetensors"), { path: "evil.safetensors", size: pickle.length, mediaType: MEDIA_SAFETENSORS, role: "weights" }), /safetensors/);
  // JSON must parse; declared types must match the name.
  await writeFile(join(dir, "config.json"), "{not json");
  await assert.rejects(checkFileOnDisk(join(dir, "config.json"), { path: "config.json", size: 9, mediaType: MEDIA_JSON, role: "config" }), /not valid JSON/);
  await assert.rejects(checkFileOnDisk(join(dir, "model.safetensors"), { path: "model.safetensors", size: good.length, mediaType: MEDIA_JSON, role: "config" }), /wrong kind/);
  await assert.rejects(checkFileOnDisk(join(dir, "model.safetensors"), { path: "pytorch_model.bin", size: good.length, mediaType: MEDIA_SAFETENSORS }), /Pickle/);
});

test("safety: include/exclude globs", () => {
  assert.ok(matchesFilters("model-00001-of-00002.safetensors", ["*.safetensors"]));
  assert.ok(matchesFilters("sub/model.safetensors", ["*.safetensors"]), "a pattern without / matches the file name");
  assert.ok(!matchesFilters("config.json", ["*.safetensors"]));
  assert.ok(matchesFilters("unet/a/b.json", ["unet/**"]));
  assert.ok(matchesFilters("x.json", ["**/x.json"]));
  assert.ok(!matchesFilters("original/consolidated.safetensors", [], ["original/*"]));
  assert.ok(matchesFilters("anything.json"));
});
