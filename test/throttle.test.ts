import assert from "node:assert/strict";
import test from "node:test";
import { RateLimiter } from "../src/throttle.js";

test("the rate limiter caps the combined rate and can be switched off", async () => {
  const l = new RateLimiter();
  let t = Date.now();
  await l.take(10 * 1024 * 1024); // no limit: immediate
  assert.ok(Date.now() - t < 50);

  l.setRate(1024 * 1024); // 1 MiB/s, burst 256 KiB
  t = Date.now();
  await Promise.all([l.take(256 * 1024), l.take(256 * 1024)]); // shared: ~0.25 s beyond the first burst
  const ms = Date.now() - t;
  assert.ok(ms >= 150 && ms < 1500, `took ${ms} ms`);

  const ctl = new AbortController();
  const p = l.take(50 * 1024 * 1024, ctl.signal);
  ctl.abort();
  await assert.rejects(p);

  l.setRate(0);
  t = Date.now();
  await l.take(50 * 1024 * 1024);
  assert.ok(Date.now() - t < 50);
});
