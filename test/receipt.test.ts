import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeFileAtomic } from "../src/atomic.js";
import { waitForReceipt } from "../src/registry.js";

function fakeSigner(answers: Array<"throw" | null | { status: number }>) {
  let i = 0;
  const provider = {
    getNetwork: async () => ({ chainId: 31337n }),
    getTransactionReceipt: async () => {
      const a = answers[Math.min(i++, answers.length - 1)];
      if (a === "throw") throw new Error("server response 403 Forbidden (archive request)");
      return a;
    },
  };
  return { provider } as never;
}

test("receipt wait: a refused or empty lookup means wait, not failed", async () => {
  const r = await waitForReceipt("0xabc", fakeSigner(["throw", null, "throw", { status: 1 }]), { pollMs: 5, timeoutMs: 2000, fallbacks: [] });
  assert.equal((r as unknown as { status: number }).status, 1);
});

test("receipt wait: a reverted transaction fails clearly, a missing one times out with advice", async () => {
  await assert.rejects(waitForReceipt("0xabc", fakeSigner([{ status: 0 }]), { pollMs: 5, timeoutMs: 500, fallbacks: [] }), /reverted/);
  await assert.rejects(waitForReceipt("0xabc", fakeSigner([null]), { pollMs: 5, timeoutMs: 60, fallbacks: [] }), /sent but isn't confirmed yet/);
});

test("atomic writes: overlapping saves of the same file never fail and leave no temp files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "atomic-"));
  const file = join(dir, "cache.json");
  await Promise.all(Array.from({ length: 40 }, (_, i) => writeFileAtomic(file, JSON.stringify({ i }))));
  assert.match(await readFile(file, "utf8"), /^\{"i":\d+\}$/);
  assert.deepEqual(await readdir(dir), ["cache.json"]);
});

test("network errors: a fake certificate is reported as interception, not 'fetch failed'", async () => {
  const { networkError } = await import("../src/download.js");
  const err = Object.assign(new TypeError("fetch failed"), { cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" } });
  assert.match(networkError(err, "files.example").message, /intercepting the secure connection to files\.example/);
  assert.match(networkError(Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }), "x.test").message, /Couldn't find x\.test/);
});
