import assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { linkForSeeding } from "../src/folders.js";
import { installIntoHfCache } from "../src/hfcache.js";
import { LinkError, placeLink, pruneLinks, sameFile, type LinkOps } from "../src/links.js";

const tmp = (p: string) => mkdtemp(join(tmpdir(), p));
const sha = (c: string) => c.repeat(64);

function denied(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** Windows without Developer Mode: no symlinks; hard links work. */
const noSymlinks: LinkOps = {
  symlink: async () => {
    throw denied("EPERM");
  },
  link: (e, p) => link(e, p),
};

/** Same, and the file is on another drive than the folder the link goes in. */
function otherDrive(driveOf: (p: string) => string): LinkOps {
  return {
    symlink: noSymlinks.symlink,
    link: async (e, p) => {
      if (driveOf(e) !== driveOf(p)) throw denied("EXDEV");
      await link(e, p);
    },
  };
}

test("links: a symlink where allowed, else a hard link to the same bytes; placing it again does nothing", async () => {
  const dir = await tmp("halo-links-");
  const file = join(dir, "model.gguf");
  await writeFile(file, "weights");

  assert.equal(await placeLink(join(dir, "a"), file, file), "symlink");
  assert.equal(await readlink(join(dir, "a")), file);
  assert.equal(await placeLink(join(dir, "a"), file, file), "exists");

  assert.equal(await placeLink(join(dir, "b"), file, file, noSymlinks), "hardlink");
  assert.equal((await lstat(join(dir, "b"))).isSymbolicLink(), false);
  assert.equal(await sameFile(join(dir, "b"), file), true);
  assert.equal(await placeLink(join(dir, "b"), file, file, noSymlinks), "exists");

  // A stale link to some other file is replaced.
  const other = join(dir, "other.gguf");
  await writeFile(other, "different");
  assert.equal(await placeLink(join(dir, "b"), other, other, noSymlinks), "hardlink");
  assert.equal(await readFile(join(dir, "b"), "utf8"), "different");
});

test("links: neither kind possible (FAT32/exFAT) is a clear error, and across drives is EXDEV", async () => {
  const dir = await tmp("halo-links-");
  const file = join(dir, "model.gguf");
  await writeFile(file, "weights");
  const none: LinkOps = { symlink: async () => Promise.reject(denied("EPERM")), link: async () => Promise.reject(denied("EPERM")) };
  await assert.rejects(placeLink(join(dir, "x"), file, file, none), (e: unknown) => e instanceof LinkError && /can't link/.test(e.message));
  const far = otherDrive((p) => (p.startsWith(join(dir, "d")) ? "D" : "C"));
  await assert.rejects(placeLink(join(dir, "d-link"), file, file, far), (e: unknown) => e instanceof LinkError && e.code === "EXDEV");
});

test("links: seeding without symlinks uses hard links, and a folder on the file's own drive when it is elsewhere", async () => {
  const root = await tmp("halo-seed-");
  const linkDir = join(root, "C", "seed-links");
  const here = join(root, "C", "model.gguf");
  const there = join(root, "D", "models", "big.gguf");
  await mkdir(join(root, "C"), { recursive: true });
  await mkdir(join(root, "D", "models"), { recursive: true });
  await writeFile(here, "c-bytes");
  await writeFile(there, "d-bytes");
  const driveOf = (p: string) => (p.startsWith(join(root, "D")) ? "D" : "C");
  const ops = otherDrive(driveOf);
  const dDir = join(root, "D", ".halo-catalog-seed-links");

  assert.equal(await linkForSeeding(linkDir, here, sha("a"), ops, () => join(root, "C", "unused")), linkDir);
  assert.equal(await readFile(join(linkDir, `sha256-${sha("a")}`), "utf8"), "c-bytes");

  assert.equal(await linkForSeeding(linkDir, there, sha("b"), ops, () => dDir), dDir);
  assert.equal(await readFile(join(dDir, `sha256-${sha("b")}`), "utf8"), "d-bytes");
  assert.deepEqual(await readdir(linkDir), [`sha256-${sha("a")}`]);
});

test("links: pruning removes hard links whose original is gone and dangling symlinks, nothing else", async () => {
  const dir = await tmp("halo-prune-");
  const links = join(dir, "links");
  await mkdir(links);
  const kept = join(dir, "kept.gguf");
  const deleted = join(dir, "deleted.gguf");
  const deletedToo = join(dir, "deleted-too.gguf");
  await writeFile(kept, "k");
  await writeFile(deleted, "d");
  await writeFile(deletedToo, "t");
  await link(kept, join(links, `sha256-${sha("1")}`));
  await link(deleted, join(links, `sha256-${sha("2")}`));
  await symlink(deletedToo, join(links, `sha256-${sha("3")}`));
  await writeFile(join(links, "notes.txt"), "not a link of ours");
  await rm(deleted);
  await rm(deletedToo);

  assert.equal(await pruneLinks(links), 2);
  assert.deepEqual((await readdir(links)).sort(), ["notes.txt", `sha256-${sha("1")}`]);
  assert.equal(await readFile(kept, "utf8"), "k");
});

test("links: the Hugging Face cache gets hard links into blobs/ when symlinks are refused", async () => {
  const dir = await tmp("halo-hf-");
  const src = join(dir, "dl.safetensors");
  await writeFile(src, "tensor-bytes");
  const commit = "c".repeat(40);
  const shaHex = sha("e");
  const snap = await installIntoHfCache(join(dir, "hub"), "org/model", commit, [{ path: "model.safetensors", size: 12, sha256: shaHex, lfs: true, src }], { ref: "main" }, noSymlinks);
  const entry = join(snap, "model.safetensors");
  assert.equal((await lstat(entry)).isSymbolicLink(), false);
  assert.equal(await sameFile(entry, join(dir, "hub", "models--org--model", "blobs", shaHex)), true);
  assert.equal(await readFile(entry, "utf8"), "tensor-bytes");
});
