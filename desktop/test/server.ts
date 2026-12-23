/**
 * The server (Docker) build: sign-in, sealed secrets, the HTTP API in front of the same handlers
 * as the Mac app, and the questions asked in the page. No network, no chain.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Settings } from "../src/shared/api.js";
import { Asks } from "../src/server/asks.js";
import { Auth } from "../src/server/auth.js";
import { configFromEnv, isInside, startServer, type RunningServer } from "../src/server/index.js";
import { PasswordVault } from "../src/server/vault.js";

const work = mkdtempSync(join(tmpdir(), "hm-server-"));
let passed = 0;
async function check(name: string, fn: () => void | Promise<void>) {
  await fn();
  passed++;
  console.log(`ok   ${name}`);
}

const PASSWORD = "correct-horse-battery";

/** A browser, as far as the server can tell: keeps the cookie, marks its requests. */
class Browser {
  cookie = "";
  constructor(readonly base: string) {}
  async post(path: string, body: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(this.base + path, { method: "POST", headers: { "content-type": "application/json", "x-halo-request": "1", ...(this.cookie ? { cookie: this.cookie } : {}), ...headers }, body: JSON.stringify(body) });
    const set = res.headers.get("set-cookie");
    if (set) this.cookie = set.split(";")[0]!;
    return { status: res.status, body: (await res.json()) as { ok: boolean; value?: unknown; error?: string }, setCookie: set };
  }
  call(channel: string, ...args: unknown[]) {
    return this.post("/api/call", { channel, args });
  }
  /** Open the event stream and collect what arrives. */
  async events(): Promise<{ asks: Array<Record<string, unknown>>; close: () => void }> {
    const ctl = new AbortController();
    const res = await fetch(this.base + "/api/events", { headers: { cookie: this.cookie }, signal: ctl.signal });
    assert.equal(res.status, 200);
    const asks: Array<Record<string, unknown>> = [];
    void (async () => {
      const reader = res.body!.getReader();
      let buf = "";
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += Buffer.from(value).toString("utf8");
          let i: number;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const frame = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const event = /^event: (.*)$/m.exec(frame)?.[1];
            const data = /^data: (.*)$/m.exec(frame)?.[1];
            if (event === "ask" && data) asks.push(JSON.parse(data) as Record<string, unknown>);
          }
        }
      } catch {
        // closed
      }
    })();
    return { asks, close: () => ctl.abort() };
  }
}

const until = async (what: string, fn: () => boolean) => {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

async function main() {
  await check("vault: secrets are sealed with the password, and only that password opens them", () => {
    const v = new PasswordVault(PASSWORD);
    const sealed = v.encryptString("a wallet passphrase");
    assert.ok(!sealed.includes(Buffer.from("a wallet passphrase")));
    assert.equal(v.decryptString(sealed), "a wallet passphrase");
    assert.notDeepEqual(v.encryptString("a wallet passphrase"), sealed, "a fresh salt and nonce each time");
    assert.throws(() => new PasswordVault("another-password").decryptString(sealed), /sealed with another password/);
    const bent = Buffer.from(sealed);
    bent[bent.length - 1] = bent[bent.length - 1]! ^ 1;
    assert.throws(() => v.decryptString(bent), /sealed with another password/);
    assert.throws(() => v.decryptString(Buffer.from("plain:secret")), /not sealed by this server/);
    assert.throws(() => new PasswordVault(""), /password is required/);
  });

  await check("auth: sessions, expiry, and wrong passwords slowed down per caller and overall", () => {
    let now = 1_000_000;
    const a = new Auth(PASSWORD, () => now);
    assert.throws(() => new Auth("short"), /at least 8/);
    assert.equal(a.login("nope", "10.0.0.5"), null);
    const token = a.login(PASSWORD, "10.0.0.5")!;
    assert.match(token, /^[0-9a-f]{64}$/);
    assert.equal(a.check(token), true);
    assert.equal(a.check(token.replace(/.$/, token.endsWith("0") ? "1" : "0")), false);
    assert.equal(a.check("x"), false);
    assert.equal(a.check(undefined), false);
    now += 8 * 24 * 3600 * 1000;
    assert.equal(a.check(token), false, "an unused session ends");
    const again = a.login(PASSWORD, "10.0.0.5")!;
    a.logout(again);
    assert.equal(a.check(again), false);
    // Eight wrong tries from one address, and that address waits; others don't.
    for (let i = 0; i < 8; i++) a.login("wrong-password", "10.0.0.9");
    assert.ok(a.retryAfter("10.0.0.9") > 0);
    assert.equal(a.login(PASSWORD, "10.0.0.9"), null, "even the right password waits");
    assert.equal(a.retryAfter("10.0.0.7"), 0);
    now += 11 * 60 * 1000;
    assert.equal(a.retryAfter("10.0.0.9"), 0);
    // Many addresses guessing together are slowed down too.
    for (let i = 0; i < 60; i++) a.login("wrong-password", `10.1.0.${i}`);
    assert.ok(a.retryAfter("10.9.9.9") > 0);
  });

  await check("questions: no page, no answer; a refused answer keeps the question open", async () => {
    const sent: unknown[] = [];
    let pages = 0;
    const asks = new Asks((a) => sent.push(a), () => pages, 150);
    assert.equal(await asks.ask({ kind: "confirm", message: "m", detail: "d", button: "b" }, () => ({ ok: true, value: true }), false), false, "nobody is looking");
    pages = 1;
    const p = asks.ask<string | null>({ kind: "folder", title: "t", roots: ["/models"], suggestion: "/models" }, (a) => (a === "good" ? { ok: true, value: "picked" } : { ok: false, error: "no" }), null);
    const id = (sent[0] as { id: string }).id;
    assert.equal(await asks.answer(id, "bad"), "no");
    assert.equal(asks.open().length, 1);
    assert.equal(await asks.answer("unknown", "good"), "This question is no longer open.");
    assert.equal(await asks.answer(id, "good"), null);
    assert.equal(await p, "picked");
    assert.equal(await asks.answer(id, "good"), "This question is no longer open.", "answered once");
    assert.equal(await asks.ask({ kind: "confirm", message: "m", detail: "d", button: "b" }, () => ({ ok: true, value: true }), false), false, "unanswered in time means no");
    assert.equal(await asks.ask({ kind: "confirm", message: "m", detail: "d", button: "b" }, () => ({ ok: true, value: true }), (why) => why), "timeout", "and says why");
    pages = 0;
    assert.equal(await asks.ask({ kind: "confirm", message: "m", detail: "d", button: "b" }, () => ({ ok: true, value: true }), (why) => why), "nobody");
  });

  await check("questions: one at a time, each with its full time; pages hear when one closes", async () => {
    const sent: Array<{ id: string; message: string }> = [];
    const closed: string[] = [];
    const asks = new Asks((a) => sent.push(a as never), () => 1, 200, (id) => closed.push(id));
    const q = (message: string) => asks.ask({ kind: "confirm", message, detail: "d", button: "b" }, (a) => ({ ok: true, value: a === true }), (why) => why);
    const first = q("first");
    const second = q("second");
    assert.deepEqual(sent.map((a) => a.message), ["first"], "the second waits");
    assert.equal(await asks.answer("nope", true), "This question is no longer open.");
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(await asks.answer(sent[0]!.id, true), null);
    assert.equal(await first, true);
    assert.deepEqual(sent.map((a) => a.message), ["first", "second"]);
    assert.deepEqual(asks.open().map((a) => a.id), [sent[1]!.id]);
    // 150 ms already passed while the first was on screen; the second still gets its own 200.
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(asks.open().length, 1, "not out of time yet");
    assert.equal(await second, "timeout");
    assert.deepEqual(closed, [sent[0]!.id, sent[1]!.id]);
  });

  await check("configuration: a password is required; folders must be full paths", () => {
    assert.throws(() => configFromEnv({}), /HALO_CATALOG_PASSWORD/);
    assert.throws(() => configFromEnv({ HALO_CATALOG_PASSWORD: "short" }), /at least 8/);
    const file = join(work, "pw");
    writeFileSync(file, `${PASSWORD}\n`);
    const c = configFromEnv({ HALO_CATALOG_PASSWORD_FILE: file, HALO_CATALOG_FOLDERS: "/srv/a:relative:/srv/b/", HALO_CATALOG_PORT: "9000" });
    assert.equal(c.password, PASSWORD);
    assert.deepEqual([c.dataDir, c.modelsDir, c.port, c.host], ["/data", "/models", 9000, "0.0.0.0"]);
    assert.deepEqual(c.folders, ["/srv/a", "/srv/b/"]);
    assert.throws(() => configFromEnv({ HALO_CATALOG_PASSWORD: PASSWORD, HALO_CATALOG_PORT: "0" }), /port/);
    assert.equal(isInside("/models/a", "/models"), true);
    assert.equal(isInside("/models", "/models"), true);
    assert.equal(isInside("/models-evil", "/models"), false);
    assert.equal(isInside("/", "/models"), false);
  });

  const dataDir = join(work, "data");
  const modelsDir = join(work, "models");
  const webDir = join(work, "web");
  mkdirSync(join(webDir, "assets"), { recursive: true });
  writeFileSync(join(webDir, "index.html"), "<!doctype html><title>Catalog</title>");
  writeFileSync(join(webDir, "app.js"), "// app");
  writeFileSync(join(webDir, "assets", "mark.svg"), "<svg/>");
  writeFileSync(join(webDir, ".secret"), "no");
  const logs: string[] = [];
  let server: RunningServer | null = await startServer({ password: PASSWORD, dataDir, modelsDir, folders: [], port: 0, host: "127.0.0.1", webDir, askTimeoutMs: 4000, log: (m) => logs.push(m) });
  const base = `http://127.0.0.1:${server.port}`;
  try {
    await check("the interface's files are public and nothing else is; the API needs a session", async () => {
      const home = await fetch(base + "/");
      assert.equal(home.status, 200);
      assert.match(home.headers.get("content-security-policy") ?? "", /default-src 'none'.*connect-src 'self'.*frame-ancestors 'none'/);
      assert.equal(home.headers.get("x-content-type-options"), "nosniff");
      assert.equal((await fetch(base + "/app.js")).status, 200);
      assert.equal((await fetch(base + "/assets/mark.svg")).headers.get("content-type"), "image/svg+xml");
      for (const p of ["/.secret", "/assets/../../data/keystore.json", "/%2e%2e/data/keystore.json", "/assets/..%2f..%2fdata%2fkeystore.json", "/data/keystore.json", "/assets/", "/nope.js"]) {
        assert.equal((await fetch(base + p)).status, 404, p);
      }
      assert.equal((await fetch(base + "/", { method: "POST" })).status, 405);
      assert.deepEqual(await (await fetch(base + "/healthz")).json(), { ok: true });
      assert.equal(((await (await fetch(base + "/api/session")).json()) as { authed: boolean }).authed, false);
      const anon = new Browser(base);
      assert.equal((await anon.call("hm:wallet")).status, 401);
      assert.equal((await fetch(base + "/api/events")).status, 401);
      assert.equal((await anon.post("/api/answer", { id: "x", answer: {} })).status, 401);
    });

    const b = new Browser(base);
    await check("sign-in: wrong password refused, right one sets an HttpOnly same-site cookie", async () => {
      assert.equal((await b.post("/api/login", { password: "wrong-password" })).status, 401);
      assert.ok(logs.some((l) => /wrong password from/.test(l)));
      const ok = await b.post("/api/login", { password: PASSWORD });
      assert.equal(ok.status, 200);
      assert.match(ok.setCookie ?? "", /^halo_session=[0-9a-f]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=\d+$/);
      const viaProxy = await new Browser(base).post("/api/login", { password: PASSWORD }, { "x-forwarded-proto": "https" });
      assert.match(viaProxy.setCookie ?? "", /; Secure$/);
      assert.equal(((await (await fetch(base + "/api/session", { headers: { cookie: b.cookie } })).json()) as { authed: boolean }).authed, true);
    });

    await check("calls reach the same handlers as the Mac app; another site can't make them", async () => {
      const v = await b.call("hm:version");
      assert.deepEqual([v.status, v.body.ok, typeof v.body.value], [200, true, "string"]);
      const w = (await b.call("hm:wallet")).body.value as { address: string; keychainProtected: boolean };
      assert.match(w.address, /^0x[0-9a-fA-F]{40}$/);
      assert.equal(w.keychainProtected, true, "sealed with the password");
      const s = (await b.call("hm:get-settings")).body.value as { downloadDir: string };
      assert.equal(s.downloadDir, modelsDir, "downloads go to the models folder");
      const room = (await b.call("hm:free-space", "halo")).body.value as { free: number };
      assert.ok(room.free > 0, "the free space where a download lands");
      assert.equal((await b.call("hm:free-space", "folder")).body.value, null, "unknown until a folder is picked");
      assert.equal((await b.call("hm:free-space", "/etc")).body.error, "Bad request");
      // A handler's refusal is a message, as over IPC.
      const bad = await b.call("hm:model-detail", "not-an-id");
      assert.deepEqual([bad.status, bad.body.ok, bad.body.error], [200, false, "Bad model id"]);
      assert.equal((await b.call("hm:no-such-thing")).status, 400);
      assert.equal((await b.post("/api/call", { channel: "hm:version", args: "x" })).status, 400);
      // Cross-site: another origin, a plain form post (no marker header), or a cross-site fetch.
      assert.equal((await b.call("hm:version")).status, 200);
      assert.equal((await b.post("/api/call", { channel: "hm:version", args: [] }, { origin: "http://evil.example" })).status, 403);
      assert.equal((await b.post("/api/call", { channel: "hm:version", args: [] }, { "x-halo-request": "" })).status, 403);
      assert.equal((await b.post("/api/call", { channel: "hm:version", args: [] }, { "sec-fetch-site": "cross-site" })).status, 403);
      assert.equal((await b.post("/api/call", { channel: "hm:version", args: [] }, { origin: base })).status, 200);
      const big = await fetch(base + "/api/call", { method: "POST", headers: { "content-type": "application/json", "x-halo-request": "1", cookie: b.cookie }, body: JSON.stringify({ channel: "hm:version", args: ["x".repeat(600_000)] }) });
      assert.equal(big.status, 413);
    });

    await check("the secrets on disk are sealed, not readable", () => {
      const pass = readFileSync(join(dataDir, "passphrase.bin"));
      assert.equal(pass.subarray(0, 4).toString(), "hcv1");
      assert.ok(!pass.subarray(0, 6).equals(Buffer.from("plain:")));
      assert.match(readFileSync(join(dataDir, "keystore.json"), "utf8"), /"crypto"|"Crypto"/);
    });

    await check("the wallet's backup needs a person at the page and the password again", async () => {
      // No page open: nobody to ask, so the answer is no.
      const alone = await b.call("hm:show-backup");
      assert.deepEqual([alone.body.ok, alone.body.error], [false, "Cancelled."]);
      const page = await b.events();
      const asked = b.call("hm:show-backup");
      await until("the question", () => page.asks.length === 1);
      const ask = page.asks[0] as { id: string; kind: string; message: string };
      assert.deepEqual([ask.kind, ask.message], ["confirm", "Show this wallet's backup?"]);
      // Someone else's session can't answer without the password, and a wrong password keeps it open.
      assert.deepEqual((await b.post("/api/answer", { id: ask.id, answer: { ok: true, password: "wrong-password" } })).body, { ok: false, error: "That isn't the password." });
      assert.deepEqual((await b.post("/api/answer", { id: ask.id, answer: { ok: true } })).body, { ok: false, error: "That isn't the password." });
      assert.deepEqual((await b.post("/api/answer", { id: ask.id, answer: { ok: true, password: PASSWORD } })).body, { ok: true });
      const backup = (await asked).body.value as { mnemonic?: string; privateKey?: string };
      assert.ok(backup.mnemonic || backup.privateKey, "the backup is returned once confirmed");
      // Cancel means no.
      const second = b.call("hm:show-backup");
      await until("the second question", () => page.asks.length === 2);
      await b.post("/api/answer", { id: (page.asks[1] as { id: string }).id, answer: { ok: false } });
      assert.equal((await second).body.error, "Cancelled.");
      page.close();
    });

    await check("Auto Catalog needs password consent and shows the scope of unattended spending", async () => {
      const read = async () => (await b.call("hm:get-settings")).body.value as Settings;
      const prev = await read();
      const next = { ...prev, autoCatalog: { ...prev.autoCatalog, enabled: true, maxFeeEth: "0.0002" } };
      const save = (s: Settings) => b.call("hm:save-settings", s);
      assert.equal((await save(next)).body.error, "Cancelled.", "no page means no");
      const page = await b.events();
      try {
        const start = save(next);
        await until("consent", () => page.asks.length === 1);
        const ask = page.asks[0] as { id: string; detail: string };
        assert.match(ask.detail, /0.0002 ETH per transaction/);
        assert.match(ask.detail, /without asking again/);
        assert.match(ask.detail, /no total spending limit/);
        await b.post("/api/answer", { id: ask.id, answer: { ok: true, password: "wrong-password" } });
        assert.equal((await read()).autoCatalog.enabled, false);
        await b.post("/api/answer", { id: ask.id, answer: { ok: true, password: PASSWORD } });
        assert.equal((await start).body.ok, true);
        assert.equal((await read()).autoCatalog.enabled, true);
        const change = save({ ...next, autoCatalog: { ...next.autoCatalog, spaceGB: 500 } });
        await until("consent for a new limit", () => page.asks.length === 2);
        await b.post("/api/answer", { id: page.asks[1]!.id, answer: { ok: false } });
        assert.equal((await change).body.error, "Cancelled.");
        assert.equal((await read()).autoCatalog.spaceGB, prev.autoCatalog.spaceGB);
        assert.equal((await save(prev)).body.ok, true, "pausing never asks");
      } finally {
        page.close();
      }
    });

    await check("a wallet you already have replaces this one only after the password, keeps the old one, and survives a restart", async () => {
      const KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // a well-known test key
      const ADDRESS = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
      const before = ((await b.call("hm:wallet")).body.value as { address: string }).address;
      // What is pasted is checked before anyone is asked, and an error never repeats it.
      const bad = await b.call("hm:replace-wallet", "0x1234");
      assert.equal(bad.body.ok, false);
      assert.match(String(bad.body.error), /private key \(64 hex characters\) or a recovery phrase/);
      const typo = await b.call("hm:replace-wallet", "legal winner thank year wave sausage worth useful legal winner thank thank");
      assert.match(String(typo.body.error), /isn't valid/);
      assert.doesNotMatch(String(typo.body.error), /sausage/);
      // No page open: nobody to ask, nothing changes.
      assert.equal((await b.call("hm:replace-wallet", KEY)).body.error, "Cancelled.");
      assert.equal(((await b.call("hm:wallet")).body.value as { address: string }).address, before);
      const page = await b.events();
      const asked = b.call("hm:replace-wallet", KEY);
      await until("the question", () => page.asks.length === 1);
      const ask = page.asks[0] as { id: string; message: string; detail: string };
      assert.equal(ask.message, "Replace this app's wallet?");
      assert.ok(ask.detail.includes(before) && ask.detail.includes(ADDRESS), "both addresses are shown before anything changes");
      assert.ok(!ask.detail.includes(KEY.slice(2)), "the key itself is never shown");
      assert.deepEqual((await b.post("/api/answer", { id: ask.id, answer: { ok: true, password: "wrong-password" } })).body, { ok: false, error: "That isn't the password." });
      assert.equal(((await b.call("hm:wallet")).body.value as { address: string }).address, before, "a wrong password changes nothing");
      assert.deepEqual((await b.post("/api/answer", { id: ask.id, answer: { ok: true, password: PASSWORD } })).body, { ok: true });
      assert.equal(((await asked).body.value as { address: string }).address, ADDRESS);
      assert.equal(((await b.call("hm:wallet")).body.value as { address: string }).address, ADDRESS);
      page.close();
      // The same wallet again is refused without asking.
      assert.match(String((await b.call("hm:replace-wallet", KEY)).body.error), /already uses/);
      // The wallet it replaced is kept beside the new one, opened by the same passphrase.
      const kept = readdirSync(dataDir).filter((f) => /^keystore\.replaced-.*\.json$/.test(f));
      assert.equal(kept.length, 1);
      assert.equal(`0x${String(JSON.parse(readFileSync(join(dataDir, kept[0]!), "utf8")).address)}`.toLowerCase(), before.toLowerCase());
    });

    await check("a folder is typed by the person and must be one the server may use", async () => {
      const outside = join(work, "outside");
      mkdirSync(outside);
      symlinkSync(outside, join(modelsDir, "escape"));
      const page = await b.events();
      const asked = b.call("hm:add-folder");
      await until("the folder question", () => page.asks.length === 1);
      const ask = page.asks[0] as { id: string; kind: string; roots: string[] };
      assert.deepEqual([ask.kind, ask.roots], ["folder", [modelsDir]]);
      const answer = (path: unknown) => b.post("/api/answer", { id: ask.id, answer: { path } }).then((r) => r.body);
      assert.match((await answer("relative/path")).error ?? "", /full path/);
      assert.match((await answer(outside)).error ?? "", /isn't one this server may use/);
      assert.match((await answer(`${modelsDir}/../outside`)).error ?? "", /isn't one this server may use/);
      assert.match((await answer(`${modelsDir}-evil`)).error ?? "", /isn't one this server may use/);
      assert.match((await answer(join(modelsDir, "escape"))).error ?? "", /leads outside/);
      assert.match((await answer(join(modelsDir, "escape", "deeper"))).error ?? "", /leads outside/);
      assert.deepEqual(await answer(join(modelsDir, "extra", "gguf")), { ok: true });
      const settings = (await asked).body.value as { modelFolders: string[] };
      assert.deepEqual(settings.modelFolders, [join(modelsDir, "extra", "gguf")]);
      page.close();
    });

    await check("sign-out ends the session; a restart with another password can't open the wallet", async () => {
      assert.equal((await b.post("/api/logout", {})).status, 200);
      assert.equal((await b.call("hm:wallet")).status, 401);
      await server!.stop();
      server = null;
      const other = await startServer({ password: "a-different-password", dataDir, modelsDir, folders: [], port: 0, host: "127.0.0.1", webDir, log: (m) => logs.push(m) });
      try {
        const o = new Browser(`http://127.0.0.1:${other.port}`);
        await o.post("/api/login", { password: "a-different-password" });
        const w = await o.call("hm:wallet");
        assert.equal(w.body.ok, false);
        assert.match(w.body.error ?? "", /sealed with another password/);
      } finally {
        await other.stop();
      }
      // The right password opens the same wallet again.
      const back = await startServer({ password: PASSWORD, dataDir, modelsDir, folders: [], port: 0, host: "127.0.0.1", webDir, log: (m) => logs.push(m) });
      try {
        const o = new Browser(`http://127.0.0.1:${back.port}`);
        await o.post("/api/login", { password: PASSWORD });
        // ...and it is the wallet that was put in its place earlier, not the one made on first run.
        assert.equal(((await o.call("hm:wallet")).body.value as { address: string }).address, "0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
      } finally {
        await back.stop();
      }
    });
  } finally {
    await server?.stop();
  }
}

main().then(
  () => {
    rmSync(work, { recursive: true, force: true });
    console.log(`SERVER OK (${passed} checks)`);
    process.exit(0);
  },
  (e) => {
    rmSync(work, { recursive: true, force: true });
    console.error("SERVER FAILED:", e);
    process.exit(1);
  },
);
