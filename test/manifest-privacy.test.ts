import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import { HashCache, hashModelFiles, scanGgufFolder } from "../src/folders.js";
import { buildFilesManifest, buildRepoManifest, checkFilesPolicy, checkRepoPolicy, GGUF_FILE_NAME, type FilesManifestBody, type RepoManifestBody } from "../src/manifest.js";
import { MEDIA_MODEL } from "../src/ollama.js";
import { hashRepoFiles, scanRepoFolder } from "../src/repos.js";
import { writeGguf } from "./gguf-fixture.js";
import { tinyRepoFiles, writeTree } from "./repo-fixture.js";

/** Published manifests never carry local paths: no absolute path, no home directory, no user name. */

const PUBLISHER = Wallet.createRandom().address;
const USERNAME_LIKE = "jdoe-private-9431";

function assertNoLocalPaths(body: object, root: string) {
  const json = JSON.stringify(body);
  for (const leak of [root, tmpdir(), homedir(), USERNAME_LIKE, "/Users/", "/home/", "C:\\\\", "\\\\"]) {
    assert.ok(!json.includes(leak), `manifest contains ${JSON.stringify(leak)}: ${json}`);
  }
  const user = userInfo().username;
  if (user.length >= 4) assert.ok(!json.includes(user), "manifest contains the local user name");
  for (const f of (body as { files: Array<{ path: string }> }).files) {
    assert.ok(!f.path.startsWith("/") && !f.path.startsWith("~") && !/^[A-Za-z]:/.test(f.path) && !f.path.split("/").includes(".."), `bad path ${f.path}`);
  }
}

test("kind files: the app's publish path (scan a folder, hash, build) records bare file names only", async () => {
  const root = await mkdtemp(join(tmpdir(), "halo-privacy-"));
  try {
    const dir = join(root, "Users", USERNAME_LIKE, "Library", "models", "Tiny-GGUF");
    await mkdir(dir, { recursive: true });
    await writeGguf(join(dir, "Tiny-Q4_K_M.gguf"));
    const scan = await scanGgufFolder(join(root, "Users", USERNAME_LIKE, "Library", "models"));
    const model = scan.models[0]!;
    assert.ok(model, "the folder scan finds the model");
    const inputs = await hashModelFiles(model, new HashCache(null));
    assert.ok(inputs.every((i) => i.path.includes(USERNAME_LIKE)), "inputs know where the file is on disk…");
    const body = await buildFilesManifest(inputs, PUBLISHER, { name: "tiny:q4", license: "MIT", now: 1 });
    assert.deepEqual(body.files.map((f) => f.path), ["Tiny-Q4_K_M.gguf"], "…but the manifest records the bare name");
    assertNoLocalPaths(body, root);

    // A file name with a directory in it is refused, whatever the caller passes.
    for (const fileName of [join(dir, "Tiny-Q4_K_M.gguf"), `~/${USERNAME_LIKE}/x.gguf`, "../x.gguf", "sub/x.gguf", "C:\\x.gguf", ".hidden.gguf"]) {
      assert.equal(GGUF_FILE_NAME.test(fileName), false, fileName);
      await assert.rejects(buildFilesManifest([{ ...inputs[0]!, fileName }], PUBLISHER, { name: "tiny:q4", license: "MIT", now: 1 }), /unsafe or unexpected file name/, fileName);
    }
    const forged: FilesManifestBody = { ...body, files: [{ ...body.files[0]!, path: `/Users/${USERNAME_LIKE}/x.gguf`, mediaType: MEDIA_MODEL }] };
    assert.throws(() => checkFilesPolicy(forged), /unsafe or unexpected file name/, "indexers and clients refuse such a manifest too");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("kind repo: paths are relative to the repository and validated; absolute, home and parent paths are refused", async () => {
  const root = await mkdtemp(join(tmpdir(), "halo-privacy-"));
  try {
    const repoDir = join(root, "home", USERNAME_LIKE, "hf", "org", "tiny");
    await writeTree(repoDir, tinyRepoFiles());
    const scan = await scanRepoFolder(join(root, "home", USERNAME_LIKE, "hf"));
    const model = scan.models[0]!;
    assert.ok(model, "the folder scan finds the repository");
    const inputs = await hashRepoFiles(model, new HashCache(null));
    const body = await buildRepoManifest(inputs, PUBLISHER, { name: "org/tiny", license: "MIT", now: 1 });
    assertNoLocalPaths(body, root);
    assert.ok(body.files.some((f) => f.path === "config.json"));

    for (const path of [join(repoDir, "config.json"), `~/${USERNAME_LIKE}/config.json`, "../config.json", "a/../../config.json", "C:\\config.json", "/config.json"]) {
      await assert.rejects(buildRepoManifest([{ ...inputs.find((i) => i.path === "config.json")!, path }, ...inputs.filter((i) => i.path !== "config.json")], PUBLISHER, { name: "org/tiny", license: "MIT", now: 1 }), Error, path);
      const forged: RepoManifestBody = { ...body, files: body.files.map((f) => (f.path === "config.json" ? { ...f, path } : f)) };
      assert.throws(() => checkRepoPolicy(forged), Error, path);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
