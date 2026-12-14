import assert from "node:assert/strict";
import { test } from "node:test";
import { peerDownload } from "../src/commands/pull.js";
import type { TorrentEngine } from "../src/engine/types.js";

/** An engine whose downloads never finish, and which notes what it was asked to drop. */
function stuckEngine() {
  const removed: string[] = [];
  const engine = {
    kind: "transmission",
    download: () => new Promise<void>(() => {}),
    remove: async (infohash: string) => {
      removed.push(infohash);
    },
  } as unknown as TorrentEngine;
  return { engine, removed };
}

test("stop: stopping a download from peers ends it at once and drops the torrent (its data stays)", async () => {
  const { engine, removed } = stuckEngine();
  const ctl = new AbortController();
  const started = Date.now();
  const run = peerDownload(engine, Buffer.from("t"), "ab".repeat(20), "/nowhere", 60_000, null, ctl.signal);
  setTimeout(() => ctl.abort(new Error("Cancelled")), 20);
  await assert.rejects(run, /Cancelled/);
  assert.ok(Date.now() - started < 2_000, "it didn't wait for the download");
  assert.deepEqual(removed, ["ab".repeat(20)]);
});

test("stop: a download already stopped doesn't start", async () => {
  const { engine } = stuckEngine();
  let asked = false;
  (engine as { download: unknown }).download = () => {
    asked = true;
    return Promise.resolve();
  };
  const ctl = new AbortController();
  ctl.abort(new Error("Cancelled"));
  await assert.rejects(peerDownload(engine, Buffer.from("t"), "cd".repeat(20), "/nowhere", 60_000, null, ctl.signal), /Cancelled/);
  assert.equal(asked, false);
});
