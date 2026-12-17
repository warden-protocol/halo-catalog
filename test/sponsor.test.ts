import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { test } from "node:test";
import { getAddress, NonceManager, Transaction, Wallet, type JsonRpcProvider } from "ethers";
import { buildRevocation, signRevocation } from "../src/manifest.js";
import { deployRegistry, latestBlock, readRegistryEvents, sendRegistryCall, publishArgs } from "../src/registry.js";
import { fetchSponsorInfo, NoGasError, sponsorCovers, walletCanPay, type SponsorInfo } from "../src/sponsor.js";
import { HAS_ANVIL, startAnvil } from "./anvil.js";

const FILES_ID = `0x${"ab".repeat(32)}`;

/** A sponsor that behaves like Halo's facilitator: checks the call, funds the sender, relays the signed bytes. */
async function fakeSponsor(provider: JsonRpcProvider, funder: NonceManager, registry: string, opts: { decline?: boolean; maxManifestBytes?: number; attest?: boolean } = {}) {
  const seen: string[] = [];
  const server: Server = createServer((req, res) => {
    handle(req, res).catch((err: Error) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: err.message } }));
    });
  });
  async function handle(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && req.url === "/catalog/sponsor") {
      return json(200, {
        version: 1,
        enabled: true,
        mode: "fund-relay",
        chainId: 31337,
        registry,
        maxManifestBytes: opts.maxManifestBytes ?? 24576,
        maxFeePerGas: "10000000000",
        maxPriorityFeePerGas: "5000000000",
        methods: { publish: { path: "/catalog/sponsor-publish", maxGas: "1000000" }, attest: opts.attest === false ? null : { path: "/catalog/sponsor-attest", maxGas: "100000" } },
      });
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { transaction } = JSON.parse(raw) as { transaction: string };
    seen.push(req.url ?? "");
    if (opts.decline) {
      return json(503, { version: 1, status: "rejected", phase: "validation", error: { code: "sponsorship_quota_exhausted", message: "daily limit reached", retryable: true } });
    }
    const tx = Transaction.from(transaction);
    assert.equal(tx.to?.toLowerCase(), registry.toLowerCase());
    const need = tx.gasLimit * tx.maxFeePerGas!;
    const funding = await funder.sendTransaction({ to: tx.from!, value: need });
    while (!(await provider.getTransactionReceipt(funding.hash))) await new Promise((r) => setTimeout(r, 50));
    const hash = await provider.send("eth_sendRawTransaction", [transaction]);
    while (!(await provider.getTransactionReceipt(hash))) await new Promise((r) => setTimeout(r, 50));
    return json(200, { version: 1, status: "confirmed", phase: "complete", transaction: hash, consumer: tx.from, fundingTransactions: [funding.hash] });
  }
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, seen, close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }) };
}

test("a wallet with no ETH publishes, revokes and vouches through a gas sponsor, and stays the sender", { skip: !HAS_ANVIL && "anvil not installed" }, async () => {
  const anvil = await startAnvil();
  const registryAddr = await deployRegistry(anvil.signer(3));
  const sponsor = await fakeSponsor(anvil.provider, anvil.signer(0), registryAddr);
  try {
    const info = await fetchSponsorInfo(sponsor.url);
    assert.ok(info);
    assert.equal(info.registry, getAddress(registryAddr));
    assert.ok(sponsorCovers(info, "publish", registryAddr, 31337, 100));
    assert.ok(!sponsorCovers(info, "publish", registryAddr, 8453, 100), "another chain");
    assert.ok(!sponsorCovers(info, "publish", registryAddr, 31337, 30000), "too large");

    const broke = new NonceManager(Wallet.createRandom().connect(anvil.provider));
    const me = await broke.getAddress();
    assert.equal(await anvil.provider.getBalance(me), 0n);
    // The sponsor is only for wallets that can't pay: this one can't, a funded one can.
    assert.equal(await walletCanPay(anvil.provider, me, "publish"), false);
    assert.equal(await walletCanPay(anvil.provider, await anvil.signer(1).getAddress(), "publish"), true);
    // A revocation is the smallest signed thing this wallet can publish.
    const signed = await signRevocation(buildRevocation(FILES_ID, [`0x${"cd".repeat(32)}`], me, "test"), broke);
    let announced = "";
    const sent = await sendRegistryCall(registryAddr, broke, "publish", publishArgs(signed), { sponsor: info, onSent: (h) => (announced = h) });
    assert.equal(sent.sponsored, true);
    assert.equal(announced, sent.hash);

    const vouch = await sendRegistryCall(registryAddr, broke, "attest", [FILES_ID, signed.manifestHash], { sponsor: info });
    assert.equal(vouch.sponsored, true);
    const events = await readRegistryEvents(anvil.provider, registryAddr, 0, await latestBlock(anvil.provider));
    const published = events.find((e) => e.kind === "published");
    const attested = events.find((e) => e.kind === "attested");
    assert.equal(published?.kind === "published" && getAddress(published.sender), me, "the wallet, not the sponsor, sent it");
    assert.equal(attested?.kind === "attested" && getAddress(attested.attester), me, "the vouch is the wallet's");
    assert.deepEqual(sponsor.seen, ["/catalog/sponsor-publish", "/catalog/sponsor-attest"]);
  } finally {
    await sponsor.close();
    anvil.stop();
  }
});

test("when the sponsor declines, the wallet pays after beforeSelfPay, or stops with NoGasError when it has no ETH", { skip: !HAS_ANVIL && "anvil not installed" }, async () => {
  const anvil = await startAnvil();
  const registry = await deployRegistry(anvil.signer(3));
  const sponsor = await fakeSponsor(anvil.provider, anvil.signer(0), registry, { decline: true });
  try {
    const info = (await fetchSponsorInfo(sponsor.url)) as SponsorInfo;
    const logs: string[] = [];

    const broke = new NonceManager(Wallet.createRandom().connect(anvil.provider));
    const brokeSigned = await signRevocation(buildRevocation(FILES_ID, [`0x${"cd".repeat(32)}`], await broke.getAddress()), broke);
    await assert.rejects(sendRegistryCall(registry, broke, "publish", publishArgs(brokeSigned), { sponsor: info, log: (m) => logs.push(m) }), NoGasError);
    assert.match(logs[0]!, /declined: daily limit reached/);

    const funded = anvil.signer(1);
    const signed = await signRevocation(buildRevocation(FILES_ID, [`0x${"cd".repeat(32)}`], await funded.getAddress()), funded);
    let asked = 0;
    let declinedCode: string | undefined;
    const r = await sendRegistryCall(registry, funded, "publish", publishArgs(signed), {
      sponsor: info,
      beforeSelfPay: async (declined) => {
        asked++;
        declinedCode = declined?.code;
      },
    });
    assert.equal(r.sponsored, false);
    assert.equal(asked, 1);
    assert.equal(declinedCode, "sponsorship_quota_exhausted", "the app learns why, e.g. wallet_can_pay means: pay it yourself");
    assert.match(r.hash, /^0x[0-9a-f]{64}$/);
    await assert.rejects(
      sendRegistryCall(registry, funded, "publish", publishArgs(signed), {
        sponsor: info,
        beforeSelfPay: async () => {
          throw new Error("cancelled");
        },
      }),
      /cancelled/,
    );
  } finally {
    await sponsor.close();
    anvil.stop();
  }
});

test("sponsor info: off, unreachable or malformed means no sponsor", async () => {
  const reply = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });
  assert.equal(await fetchSponsorInfo("https://sponsor.test", reply(404, {})), null);
  assert.equal(await fetchSponsorInfo("https://sponsor.test", reply(200, { version: 1, enabled: false })), null);
  assert.equal(await fetchSponsorInfo("https://sponsor.test", reply(200, { version: 1, enabled: true, mode: "paymaster" })), null);
  assert.equal(await fetchSponsorInfo("not a url"), null);
  assert.equal(
    await fetchSponsorInfo("https://sponsor.test", async () => {
      throw new Error("offline");
    }),
    null,
  );
  const info = await fetchSponsorInfo(
    "https://sponsor.test/",
    reply(200, {
      version: 1,
      enabled: true,
      mode: "fund-relay",
      chainId: 8453,
      registry: "0xdbe000832aeab2c6bb61ee40dfdb08262e641b1a",
      maxManifestBytes: 24576,
      maxFeePerGas: "10000000000",
      maxPriorityFeePerGas: "5000000000",
      methods: { publish: { path: "/catalog/sponsor-publish", maxGas: "1000000" }, attest: null },
    }),
  );
  assert.equal(info?.url, "https://sponsor.test");
  assert.equal(info?.registry, "0xdbe000832AEAB2c6Bb61ee40dfdB08262E641B1a");
  assert.ok(info?.methods.publish);
  assert.equal(info?.methods.attest, undefined);
  assert.ok(!sponsorCovers(info, "attest", "0xdbe000832AEAB2c6Bb61ee40dfdB08262E641B1a", 8453));
});
