import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { downloadVerified, isRetryable, type FetchImpl } from "../src/download.js";

const data = new Uint8Array(256 * 1024).map((_, i) => (i * 31) % 251);
const sha = createHash("sha256").update(data).digest("hex");
const file = { url: "https://files.example.org/model.gguf", size: data.length, sha256: sha, name: "model.gguf" };

function rangeOf(init?: RequestInit): number {
  const r = (init?.headers as Record<string, string> | undefined)?.range;
  return r ? Number(/bytes=(\d+)-/.exec(r)![1]) : 0;
}

/** Serves `data` from the requested offset; `cut(n)` decides what each request does. */
function server(cut: (n: number, from: number) => "drop" | "stall" | "early" | "busy" | "ok"): { fetch: FetchImpl; ranges: number[] } {
  const ranges: number[] = [];
  let n = 0;
  const fetchImpl: FetchImpl = async (_url, init) => {
    const from = rangeOf(init);
    ranges.push(from);
    const how = cut(n++, from);
    if (how === "busy") return new Response("busy", { status: 503 });
    const rest = data.subarray(from);
    const half = rest.subarray(0, Math.floor(rest.length / 2));
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (how === "ok") {
          c.enqueue(rest);
          c.close();
          return;
        }
        if (!sent) {
          sent = true;
          c.enqueue(half);
          return;
        }
        if (how === "drop") c.error(new TypeError("terminated"));
        if (how === "early") c.close();
        // "stall": the connection stays open and sends nothing more.
        if (how === "stall") return new Promise<void>(() => {});
      },
    });
    return new Response(body, { status: from > 0 ? 206 : 200, headers: { "content-length": String(rest.length) } });
  };
  return { fetch: fetchImpl, ranges };
}

const quick = { retryDelayMs: 1, idleMs: 100 };

test("a dropped connection resumes from the bytes already written and the file still verifies", async () => {
  const dir = await mkdtemp(join(tmpdir(), "halo-retry-"));
  const s = server((n) => (n < 3 ? "drop" : "ok"));
  const r = await downloadVerified(file, dir, { fetchImpl: s.fetch, ...quick });
  assert.equal(r.sha256, sha);
  assert.deepEqual(await readFile(r.path), Buffer.from(data));
  assert.equal(s.ranges[0], 0);
  for (let i = 1; i < s.ranges.length; i++) assert.ok(s.ranges[i]! > s.ranges[i - 1]!, "each try carries on further");
});

test("a connection that goes quiet is dropped and reopened", async () => {
  const dir = await mkdtemp(join(tmpdir(), "halo-stall-"));
  const s = server((n) => (n === 0 ? "stall" : "ok"));
  const r = await downloadVerified(file, dir, { fetchImpl: s.fetch, ...quick });
  assert.equal(r.sha256, sha);
  assert.equal(s.ranges.length, 2);
  assert.equal(s.ranges[1], data.length / 2);
});

test("a body that ends early and a busy server are tried again", async () => {
  const dir = await mkdtemp(join(tmpdir(), "halo-early-"));
  const s = server((n) => (n === 0 ? "early" : n === 1 ? "busy" : "ok"));
  const r = await downloadVerified(file, dir, { fetchImpl: s.fetch, ...quick });
  assert.equal(r.sha256, sha);
});

test("it gives up after several tries that bring nothing new, keeping the part to resume later", async () => {
  const dir = await mkdtemp(join(tmpdir(), "halo-giveup-"));
  const s = server(() => "busy");
  await assert.rejects(downloadVerified(file, dir, { fetchImpl: s.fetch, ...quick, attempts: 3 }), /answered 503/);
  assert.equal(s.ranges.length, 3);
});

test("refusals are not retried, and cancelling stops at once", async () => {
  const dir = await mkdtemp(join(tmpdir(), "halo-refuse-"));
  let calls = 0;
  const denied: FetchImpl = async () => (calls++, new Response("no", { status: 404 }));
  await assert.rejects(downloadVerified(file, dir, { fetchImpl: denied, ...quick }), /answered 404/);
  assert.equal(calls, 1);
  const ctl = new AbortController();
  const s = server(() => "stall");
  const p = downloadVerified(file, dir, { fetchImpl: s.fetch, ...quick, idleMs: 60_000, signal: ctl.signal });
  setTimeout(() => ctl.abort(new Error("Cancelled")), 30);
  await assert.rejects(p, /Cancelled/);
  assert.equal(s.ranges.length, 1);
});

/** No network for the first `down` requests (the name doesn't resolve), then `data` in one go. */
function offline(down: number): FetchImpl {
  let n = 0;
  return async (_url, init) => {
    if (n++ < down) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "EAI_AGAIN" } });
    const rest = data.subarray(rangeOf(init));
    return new Response(rest, { status: 200, headers: { "content-length": String(rest.length) } });
  };
}

test("while the network is down the download waits for it instead of using up its tries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "halo-retry-"));
  const r = await downloadVerified(file, dir, { fetchImpl: offline(20), ...quick, attempts: 3 });
  assert.equal(r.sha256, sha);
});

test("a download that gives up on its connection says a later resume may get through", async () => {
  const dir = await mkdtemp(join(tmpdir(), "halo-retry-"));
  const err = await downloadVerified(file, dir, { fetchImpl: offline(20), ...quick, attempts: 3, offlineMs: 0 }).catch((e: unknown) => e);
  assert.ok(err instanceof Error);
  assert.equal(isRetryable(err), true);
  // A refusal is not something a resume can get past.
  const refused = await downloadVerified(file, dir, { fetchImpl: async () => new Response("no", { status: 403 }), ...quick }).catch((e: unknown) => e);
  assert.equal(isRetryable(refused), false);
});
