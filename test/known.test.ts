import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import { checkIndexerHealth, checkKnownLists, checkPublisherProof, knownDefaults, publisherClaimMessage, type KnownIndexer, type KnownPublisher } from "../src/known.js";

const lab = new Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const other = new Wallet("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");

async function publisher(over: Partial<KnownPublisher> = {}, signer = lab): Promise<KnownPublisher> {
  const p = { address: lab.address, label: "Example Lab", website: "https://lab.example", proof: "https://lab.example/.well-known/halo-catalog.json", added: "2026-12-14", ...over };
  return { ...p, signature: over.signature ?? (await signer.signMessage(publisherClaimMessage(p))) };
}

const indexer: KnownIndexer = { url: "https://indexer.lab.example", operator: "Example Lab", added: "2026-12-14" };

test("the repository's own known lists are valid", async () => {
  const read = async (name: string) => JSON.parse(await readFile(join(import.meta.dirname, "..", "known", name), "utf8")) as unknown;
  assert.deepEqual(checkKnownLists({ publishers: await read("publishers.json"), indexers: await read("indexers.json") }), []);
});

test("a signed publisher and an indexer pass", async () => {
  assert.deepEqual(checkKnownLists({ publishers: [await publisher()], indexers: [indexer] }), []);
});

test("the claim message is fixed text a person can read before signing", () => {
  assert.equal(
    publisherClaimMessage({ address: lab.address.toLowerCase(), label: "Example Lab", website: "https://lab.example" }),
    `halo-models known publisher\naddress: ${lab.address}\nlabel: Example Lab\nwebsite: https://lab.example`,
  );
});

test("a signature by another key, or over other fields, fails", async () => {
  const byOther = await publisher({}, other);
  assert.match(checkKnownLists({ publishers: [byOther], indexers: [] }).join(), /signature isn't by/);
  const relabelled = { ...(await publisher()), label: "Someone Else" };
  assert.match(checkKnownLists({ publishers: [relabelled], indexers: [] }).join(), /signature isn't by/);
});

test("bad entries are named with what to fix", async () => {
  const errors = checkKnownLists({
    publishers: [
      await publisher({ address: lab.address.toLowerCase() }),
      await publisher({ label: "Lab, Inc" }),
      await publisher({ website: "http://lab.example" }),
      await publisher({ added: "14/12/2026" }),
      await publisher({ withdrawn: "2026-12-15" }),
      { ...(await publisher()), extra: 1 },
    ],
    indexers: [
      { ...indexer, url: "http://plain.example" },
      { ...indexer, url: "https://slash.example/" },
      indexer,
      indexer,
    ],
  }).join("\n");
  assert.match(errors, /checksummed form/);
  assert.match(errors, /without commas/);
  assert.match(errors, /"website" should be an https/);
  assert.match(errors, /YYYY-MM-DD/);
  assert.match(errors, /needs a short "reason"/);
  assert.match(errors, /unknown field "extra"/);
  assert.match(errors, /"url" should be an https/);
  assert.match(errors, /no trailing slash/);
  assert.match(errors, /listed twice/);
});

test("the same address twice is refused", async () => {
  const p = await publisher();
  assert.match(checkKnownLists({ publishers: [p, p], indexers: [] }).join(), /listed twice/);
});

test("withdrawn entries leave the defaults and are listed to take off installs", async () => {
  const live = await publisher();
  const gone = { ...(await publisher({ address: other.address, label: "Old Key" }, other)), withdrawn: "2026-12-20", reason: "key rotated" };
  assert.deepEqual(checkKnownLists({ publishers: [live, gone], indexers: [indexer, { ...indexer, url: "https://old.example", withdrawn: "2026-12-20", reason: "shut down" }] }), []);
  const d = knownDefaults({ publishers: [live, gone], indexers: [indexer, { ...indexer, url: "https://old.example", withdrawn: "2026-12-20", reason: "shut down" }] });
  assert.deepEqual(d.trusted, [`${lab.address}:Example Lab`]);
  assert.deepEqual(d.withdrawnPublishers, [other.address]);
  assert.deepEqual(d.indexers, ["https://indexer.lab.example"]);
  assert.deepEqual(d.withdrawnIndexers, ["https://old.example"]);
});

function fakeFetch(routes: Record<string, { status?: number; body: string }>): typeof fetch {
  return (async (url: string | URL | Request) => {
    const r = routes[String(url)];
    if (!r) throw new Error("connection refused");
    return new Response(r.body, { status: r.status ?? 200 });
  }) as typeof fetch;
}

test("online: the proof must be on the publisher's domain (or an org page) and list the address", async () => {
  const p = await publisher();
  const ok = await checkPublisherProof(p, fakeFetch({ [p.proof]: { body: JSON.stringify({ publishers: [p.address.toLowerCase()] }) } }));
  assert.deepEqual(ok, { ok: true, where: "domain" });
  const missing = await checkPublisherProof(p, fakeFetch({ [p.proof]: { body: "{}" } }));
  assert.match(missing.problem ?? "", /doesn't contain/);
  const elsewhere = await checkPublisherProof({ ...p, proof: "https://pastebin.example/x" }, fakeFetch({}));
  assert.match(elsewhere.problem ?? "", /neither lab\.example nor/);
  const org = await checkPublisherProof({ ...p, proof: "https://huggingface.co/example-lab/README.md" }, fakeFetch({ "https://huggingface.co/example-lab/README.md": { body: `key ${p.address}` } }));
  assert.deepEqual(org, { ok: true, where: "org" });
});

test("online: an indexer must answer /health for the right chain and registry", async () => {
  const health = (body: object) => fakeFetch({ [`${indexer.url}/health`]: { body: JSON.stringify(body) } });
  const registry = "0x00000000000000000000000000000000000000aa";
  assert.deepEqual(await checkIndexerHealth(indexer, { chainId: 8453, registry }, health({ ok: true, chainId: 8453, registry, syncedBlock: 5 })), { ok: true, syncedBlock: 5 });
  assert.match((await checkIndexerHealth(indexer, { chainId: 8453 }, health({ ok: true, chainId: 1 }))).problem ?? "", /chain 1/);
  assert.match((await checkIndexerHealth(indexer, { chainId: 8453, registry }, health({ ok: true, chainId: 8453, registry: "0xbb" }))).problem ?? "", /registry 0xbb/);
  assert.match((await checkIndexerHealth(indexer, { chainId: 8453 }, fakeFetch({}))).problem ?? "", /couldn't be fetched/);
});
