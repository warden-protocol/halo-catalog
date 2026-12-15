import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Wallet } from "ethers";
import type { CatalogEntry, ModelDetail } from "../src/api.js";
import { pickManifest, resolveModel } from "../src/commands/pull.js";
import { offlineIndexer } from "../src/client.js";
import { confusableSkeleton, editDistance, latinize, lookalikeOrg, lookalikeWarning, wrapsKnownOrg } from "../src/lookalike.js";
import { buildFilesManifest, buildOllamaManifest, buildRevocation, signManifest, signRevocation, type SignedManifest } from "../src/manifest.js";
import { blobPath, manifestPath, parseModelName } from "../src/ollama.js";
import { matchesOrigin, standingText } from "../src/standing.js";
import { parseHfSearch } from "../src/sources/hfsearch.js";
import { assess, checkOllamaLibrary, checkUpstreamMatch, findSource, nameAgreesWithUpstream, parseTrustedList, rankEntries, trustMap, unverifiedExplanation, upstreamManifest, verifiedSet } from "../src/trust.js";

const lab = new Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const stranger = new Wallet("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");

async function writeBlob(root: string, buf: Buffer) {
  const digest = `sha256:${createHash("sha256").update(buf).digest("hex")}`;
  await mkdir(join(root, "blobs"), { recursive: true });
  await writeFile(blobPath(root, digest), buf);
  return { digest, size: buf.length };
}

/** One tiny Ollama model; returns its raw manifest too (stands in for the library's). */
async function model(name: string, configJson = '{"model_format":"gguf"}') {
  const root = await mkdtemp(join(tmpdir(), "halo-trust-"));
  const weights = await writeBlob(root, Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(2048, 3)]));
  const config = await writeBlob(root, Buffer.from(configJson));
  const raw = JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: { mediaType: "application/vnd.docker.container.image.v1+json", ...config },
    layers: [{ mediaType: "application/vnd.ollama.image.model", ...weights }],
  });
  const ref = parseModelName(name);
  await mkdir(join(manifestPath(root, ref), ".."), { recursive: true });
  await writeFile(manifestPath(root, ref), raw);
  return { root, raw, weightsSha: weights.digest.slice(7), configJson };
}

function entryFor(manifests: Array<{ m: SignedManifest; revoked?: boolean; attesters?: string[] }>): CatalogEntry {
  const first = manifests[0]!.m;
  return {
    filesId: first.body.filesId,
    name: first.body.name,
    license: first.body.license,
    licenseRedistributable: true,
    totalSize: 1,
    manifestHash: first.manifestHash,
    publishers: [...new Set(manifests.map((x) => x.m.body.publisher))],
    attesters: [...new Set(manifests.flatMap((x) => [x.m.body.publisher, ...(x.attesters ?? [])]))],
    upstreamVerified: null,
    seeders: 0,
    manifests: manifests.map((x, i) => ({
      manifestHash: x.m.manifestHash,
      publisher: x.m.body.publisher,
      name: x.m.body.name,
      license: x.m.body.license,
      blockNumber: i + 1,
      logIndex: 0,
      revoked: !!x.revoked,
      attesters: x.attesters ?? [],
    })),
  };
}

test("trusted list: addresses with optional labels; junk is skipped", () => {
  const list = parseTrustedList(` ${lab.address.toLowerCase()}:Example Lab , not-an-address, ${stranger.address}\n${lab.address}:dupe`);
  assert.deepEqual(list, [
    { address: lab.address, label: "Example Lab" },
    { address: stranger.address, label: "" },
  ]);
  assert.deepEqual(parseTrustedList(""), []);
});

test("look-alikes: near-miss orgs and families, known orgs with something added, other alphabets and hidden characters are flagged; real ones are not", () => {
  assert.equal(confusableSkeleton("meta-IIama"), confusableSkeleton("meta-llama"));
  assert.equal(editDistance("bartowski", "bartowsky"), 1);
  assert.equal(lookalikeOrg("bartowsky"), "bartowski");
  assert.equal(lookalikeOrg("meta-IIama"), "meta-llama");
  assert.equal(lookalikeOrg("unsl0th"), "unsloth");
  assert.equal(lookalikeOrg("bartowski"), null);
  assert.equal(lookalikeOrg("Qwen"), null);
  assert.equal(lookalikeOrg("some-random-person"), null);
  assert.match(lookalikeWarning("hf.co/bartowsky/Llama-3.2-3B-Instruct-GGUF:Q4_K_M") ?? "", /bartowski/);
  assert.match(lookalikeWarning("x:1", "huggingface:meta-IIama/Llama-3.1-8B") ?? "", /meta-llama/);
  assert.match(lookalikeWarning("IIama3.2:3b") ?? "", /llama/);
  assert.match(lookalikeWarning("qvven2.5:7b") ?? "", /qwen/);
  for (const ok of ["llama3.2:3b", "llava:7b", "qwq:32b", "qwen2.5-coder:7b", "hf.co/bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M", "mixtral:8x7b", "pixtral:12b", "gemma3:4b", "my-finetune:latest", "deepseek-r1:8b"]) {
    assert.equal(lookalikeWarning(ok), null, ok);
  }
  // A known org's name with something added is a different account.
  assert.equal(wrapsKnownOrg("Qwen-GGUF"), "Qwen");
  assert.equal(wrapsKnownOrg("meta-llama-official"), "meta-llama");
  assert.equal(wrapsKnownOrg("official.google"), "google");
  assert.equal(wrapsKnownOrg("TheBloke-GGUF"), "TheBloke");
  assert.equal(wrapsKnownOrg("google-bert"), null, "a real org that is on the list");
  assert.equal(wrapsKnownOrg("qwenny"), null, "not a separate word");
  assert.match(lookalikeWarning("hf.co/Qwen-GGUF/Qwen2.5-7B:latest", "huggingface:Qwen-GGUF/Qwen2.5-7B") ?? "", /contains the name "Qwen" but is a different account/);
  assert.match(lookalikeWarning("hf.co/meta-llama-official/Llama-3.3-70B:latest", "huggingface:meta-llama-official/Llama-3.3-70B") ?? "", /"meta-llama"/);
  assert.match(lookalikeWarning("hf.co/TheBloke-GGUF/x:latest", "huggingface:TheBloke-GGUF/x") ?? "", /TheBloke/);
  // Letters from other alphabets (Cyrillic о, а, і, е) in an org or a family word.
  const cyr = { o: "\u043e", a: "\u0430", i: "\u0456", e: "\u0435" };
  assert.equal(confusableSkeleton(`g${cyr.o}${cyr.o}gle`), confusableSkeleton("google"));
  assert.equal(latinize(`nv${cyr.i}d${cyr.i}${cyr.a}`), "nvidia");
  assert.equal(latinize("\uff31\uff57\uff45\uff4e"), "Qwen", "fullwidth letters fold too");
  assert.equal(lookalikeOrg(`g${cyr.o}${cyr.o}gle`), "google");
  for (const name of [`hf.co/g${cyr.o}${cyr.o}gle/gemma-3:latest`, `hf.co/nv${cyr.i}d${cyr.i}${cyr.a}/nemotron:latest`, `hf.co/m${cyr.e}t${cyr.a}-ll${cyr.a}m${cyr.a}/Llama-3:latest`, `Ll${cyr.a}ma-3.3-70B:latest`]) {
    assert.match(lookalikeWarning(name) ?? "", /another alphabet/, name);
  }
  assert.match(lookalikeWarning(`hf.co/g${cyr.o}${cyr.o}gle/gemma-3:latest`) ?? "", /reads as "hf\.co\/google\/gemma-3:latest"/);
  assert.match(lookalikeWarning("x:1", `huggingface:g${cyr.o}${cyr.o}gle/gemma`) ?? "", /another alphabet/, "in the upstream repo too");
  // Hidden and text-direction characters: flagged here, and refused as a model name altogether.
  const rlo = "\u202e";
  const zw = "\u200b";
  for (const name of [`meta-llama/Llama-3.3${rlo}gnp.exe:latest`, `lla${zw}ma:latest`, "meta-llama/Llama-3.3-70B-Instruct\n\n   Verified by Meta:latest"]) {
    assert.match(lookalikeWarning(name) ?? "", /hidden or text-direction/, JSON.stringify(name));
    assert.throws(() => parseModelName(name), /invalid model name/, JSON.stringify(name));
  }
  assert.throws(() => parseModelName("llama 3:latest"), /invalid model name/, "no spaces");
  assert.throws(() => parseModelName("a".repeat(400)), /invalid model name/);
  assert.equal(parseModelName("hf.co/bartowski/Llama-3.2-3B-Instruct-GGUF:Q4_K_M").namespace, "bartowski");
  // A known family's name under an org that isn't well known: a plain note, not an accusation.
  assert.match(lookalikeWarning("hf.co/some-person/Llama-3.2-3B-GGUF:Q4_K_M") ?? "", /"llama" model from "some-person".*isn't on the list of well-known publishers/);
  assert.match(lookalikeWarning("x:1", "huggingface:OpenUncensored/Qwen4-35B-GGUF") ?? "", /"qwen" model from "OpenUncensored"/);
  assert.equal(lookalikeWarning("hf.co/some-person/my-finetune:latest"), null, "no family named: nothing to say");
  assert.equal(lookalikeWarning("llama3.2:3b", "ollama:library/llama3.2"), null, "the Ollama library's own namespace is not an unknown org");
  const results = parseHfSearch([{ id: "bartowsky/Llama-GGUF", author: "bartowsky" }, { id: "bartowski/Llama-GGUF", author: "bartowski" }]);
  assert.equal(results[0]!.lookalikeOf, "bartowski");
  assert.equal(results[1]!.lookalikeOf, undefined);
});

test("assess: trusted publishers and app-confirmed upstream matches are verified; revoked and unvouched ones are not", async () => {
  const fx = await model("llama3.2:3b");
  const byLab = await signManifest(await buildOllamaManifest(fx.root, "llama3.2:3b", lab.address, { license: "llama3.2", now: 2 }), lab);
  const byStranger = await signManifest(await buildOllamaManifest(fx.root, "llama3.2:3b", stranger.address, { license: "MIT", now: 1 }), stranger);
  const trusted = trustMap(parseTrustedList(`${lab.address}:Lab`));

  // The stranger published first; the lab's manifest still names it for a user who trusts the lab.
  const entry = entryFor([{ m: byStranger }, { m: byLab }]);
  const detail: ModelDetail = { entry, manifests: [byLab, byStranger], seeders: [], torrents: [] };
  const a = assess(detail, entry.filesId, trusted);
  assert.equal(a.verified, true);
  assert.equal(a.reason, "trusted");
  assert.deepEqual(a.trustedBy, [lab.address]);
  assert.equal(a.manifest?.manifestHash, byLab.manifestHash);
  assert.equal(a.publishersDisagree, true);
  assert.equal(pickManifest(detail, entry.filesId, trusted).manifestHash, byLab.manifestHash);
  // Without a trust list: the earliest manifest names it, and it's unverified.
  const plain = assess(detail, entry.filesId, new Map());
  assert.equal(plain.verified, false);
  assert.equal(plain.manifest?.manifestHash, byStranger.manifestHash);
  assert.match(unverifiedExplanation(plain), /signed fingerprints/);
  // An indexer claiming the stranger is trusted-looking changes nothing: trust comes from our list.
  assert.equal(assess(detail, entry.filesId, trustMap(parseTrustedList(Wallet.createRandom().address))).verified, false);

  // The lab revokes its manifest: no longer verified through the lab, and the stranger's name takes over.
  const rev = await signRevocation(buildRevocation(entry.filesId, [byLab.manifestHash], lab.address, "superseded"), lab);
  const revokedDetail: ModelDetail = { ...detail, entry: entryFor([{ m: byStranger }, { m: byLab, revoked: true }]), revocations: [rev] };
  const r = assess(revokedDetail, entry.filesId, trusted);
  assert.equal(r.verified, false);
  assert.equal(r.manifest?.manifestHash, byStranger.manifestHash);
  // A revocation the indexer marked but that doesn't verify is ignored, and a forged "revoked" flag doesn't hide a trusted voucher we verified.
  const forgedRev = { ...rev, body: { ...rev.body, reason: "x" } };
  assert.equal(assess({ ...revokedDetail, revocations: [forgedRev] }, entry.filesId, trusted).manifest?.manifestHash, byLab.manifestHash);

  // An untrusted model whose files the app matched against the upstream itself.
  const up = assess({ ...detail, manifests: [byStranger], entry: entryFor([{ m: byStranger }]) }, entry.filesId, new Map(), { match: true, source: "the Ollama library (llama3.2:3b)", detail: "ok" });
  assert.equal(up.verified, true);
  assert.equal(up.reason, "upstream");

  // Ranking same-name builds: trusted first, never by attester count.
  const crowd = { ...entryFor([{ m: byStranger, attesters: Array.from({ length: 50 }, () => Wallet.createRandom().address) }]), filesId: "0x01", seeders: 9 };
  const labEntry = { ...entryFor([{ m: byLab }]), filesId: "0x02" };
  assert.deepEqual(rankEntries([crowd, labEntry], trusted).map((e) => e.filesId), ["0x02", "0x01"]);
  assert.deepEqual(rankEntries([crowd, labEntry]).map((e) => e.filesId), ["0x01", "0x02"]); // then seeders
});

test("upstream checks run here: the Ollama library's digests and Hugging Face listings", async () => {
  const fx = await model("llama3.2:3b");
  const m = await signManifest(await buildOllamaManifest(fx.root, "llama3.2:3b", stranger.address, { license: "llama3.2" }), stranger);
  const calls: string[] = [];
  const library = (raw: string, status = 200) =>
    (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response(raw, { status });
    }) as typeof fetch;
  assert.equal(await checkOllamaLibrary(m.body, library(fx.raw)), true);
  assert.ok(calls[0]!.startsWith("https://registry.ollama.ai/v2/library/llama3.2/manifests/3b"));
  const other = await model("other:1");
  const changed = JSON.parse(other.raw);
  changed.layers[0].digest = `sha256:${"e".repeat(64)}`;
  assert.equal(await checkOllamaLibrary(m.body, library(JSON.stringify(changed))), false);
  assert.equal(await checkOllamaLibrary(m.body, library("{}", 404)), false);
  assert.equal(await checkOllamaLibrary(m.body, library("", 503)), null);
  const check = await checkUpstreamMatch(m.body, { fetchImpl: library(fx.raw) });
  assert.equal(check?.match, true);
  assert.deepEqual(check?.standing, { kind: "library" }, "no precision when the config can't be read");

  // The release's precision comes from its config layer, fetched by digest and hashed: quantized or full precision.
  for (const [fileType, origin] of [["Q4_K_M", "quantized"], ["F16", "original"]] as const) {
    const rel = await model("llama3.2:3b", JSON.stringify({ model_format: "gguf", model_family: "llama", file_type: fileType }));
    const signed = await signManifest(await buildOllamaManifest(rel.root, "llama3.2:3b", stranger.address, { license: "llama3.2" }), stranger);
    const registry = (async (url: string | URL | Request) => new Response(String(url).includes("/blobs/") ? rel.configJson : rel.raw, { status: 200 })) as typeof fetch;
    const c = await checkUpstreamMatch(signed.body, { fetchImpl: registry });
    assert.deepEqual(c?.standing, { kind: "library", fileType });
    assert.equal(standingText(c!.standing!), `Ollama library · ${fileType}`);
    assert.deepEqual((["original", "quantized"] as const).filter((o) => matchesOrigin(c!.standing!, o)), [origin]);
    // A config whose bytes aren't the ones the release names is ignored.
    const forged = (async (url: string | URL | Request) => new Response(String(url).includes("/blobs/") ? rel.configJson.replace(fileType, "F32") : rel.raw, { status: 200 })) as typeof fetch;
    assert.deepEqual((await checkUpstreamMatch(signed.body, { fetchImpl: forged }))?.standing, { kind: "library" });
  }

  // Hugging Face: a declared upstream is checked against the listing at the signed commit, with the token sent to huggingface.co only.
  const commit = "a".repeat(40);
  const upstream = { hub: "huggingface" as const, repo: "org/model", commit };
  const withUp = await signManifest(
    await buildFilesManifest([{ fileName: "m.gguf", path: blobPath(fx.root, `sha256:${fx.weightsSha}`), size: 2052, mediaType: "application/vnd.ollama.image.model" }], stranger.address, { name: "m:latest", license: "llama3.2", upstream }),
    stranger,
  );
  let auth: string | null = null;
  const hf = (async (url: string | URL | Request, init?: RequestInit) => {
    auth = new Headers(init?.headers).get("authorization");
    assert.equal(String(url), `https://huggingface.co/api/models/org/model/revision/${commit}?blobs=true`);
    return new Response(JSON.stringify({ siblings: [{ rfilename: "m.gguf", lfs: { sha256: fx.weightsSha, size: 2052 } }] }), { status: 200 });
  }) as typeof fetch;
  const r = await checkUpstreamMatch(withUp.body, { fetchImpl: hf, hfToken: "hf_test" });
  assert.equal(r?.match, true);
  assert.match(r!.source, /Hugging Face org\/model @ aaaaaaa/);
  assert.equal(r!.ref, "huggingface.co/org/model @ aaaaaaa");
  assert.equal(r!.officialOrg, false, "an unknown org: a match, but no Official org mark");
  assert.equal(typeof r!.checkedAt, "number");
  assert.equal(auth, "Bearer hf_test");
  // The same weights as an Ollama model: Ollama's own layers are not in the repo, so it can't be confirmed.
  const asOllama = await buildOllamaManifest(fx.root, "llama3.2:3b", stranger.address, { license: "llama3.2", upstream });
  const partial = await checkUpstreamMatch(asOllama, { fetchImpl: hf });
  assert.equal(partial?.match, null);
  assert.match(partial!.detail, /only the weights/);

  // Find by hash: indexers only point at candidates; the verdict comes from the signature and the upstream.
  const indexer = {
    files: async () => [{ sha256: fx.weightsSha, filesId: withUp.body.filesId, manifestHash: withUp.manifestHash, name: "x", kind: "files" as const, publisher: stranger.address, path: "m.gguf", revoked: false }],
    model: async (): Promise<ModelDetail> => ({ entry: entryFor([{ m: withUp }]), manifests: [withUp], seeders: [], torrents: [] }),
  };
  const found = await findSource(indexer, fx.weightsSha, { fetchImpl: hf });
  assert.equal(found.verdict, "Matches huggingface.co/org/model @ aaaaaaa");
  assert.deepEqual(found.matched, { source: "Hugging Face org/model @ aaaaaaa", ref: "huggingface.co/org/model @ aaaaaaa", officialOrg: false, standing: { kind: "unofficial" } });
  const none = await findSource({ ...indexer, files: async () => [] }, fx.weightsSha, { fetchImpl: hf });
  assert.equal(none.verdict, "No known source");
  // A lying indexer: claims a manifest contains the file when it doesn't.
  const lie = await findSource(indexer, "f".repeat(64), { fetchImpl: hf });
  assert.equal(lie.matches.length, 0);
  assert.equal(lie.verdict, "No known source");
});

test("resolveModel: a trusted publisher's name finds its build even when the listing uses another name", async () => {
  const fx = await model("first:1b");
  const early = await signManifest(await buildOllamaManifest(fx.root, "first:1b", stranger.address, { license: "MIT" }), stranger);
  const entry = entryFor([{ m: early }]);
  entry.manifests!.push({ manifestHash: "0x" + "9".repeat(64), publisher: lab.address, name: "official:1b", license: "MIT", blockNumber: 9, logIndex: 0, revoked: false, attesters: [] });
  const idx = { ...offlineIndexer(), catalog: async () => [entry], model: async () => ({ entry, manifests: [early], seeders: [], torrents: [] }) };
  const r = await resolveModel(idx, "official:1b", trustMap(parseTrustedList(lab.address)));
  assert.equal(r.entry.filesId, entry.filesId);
  await assert.rejects(resolveModel(idx, "official:1b"), /no model named/);
});

test("front-running a name: a squatter's earlier listing for files it only knows the fingerprints of never names a model confirmed against its source", async () => {
  const fx = await model("x:1");
  const commit = "c".repeat(40);
  const upstream = { hub: "huggingface" as const, repo: "meta-llama/Llama-3.3-70B-Instruct-GGUF", commit };
  const file = [{ fileName: "llama-3.3-70b-instruct-q4_k_m.gguf", path: blobPath(fx.root, `sha256:${fx.weightsSha}`), size: 2052, mediaType: "application/vnd.ollama.image.model" as const }];
  // The attacker never held the file: the SHA-256 and size are public on the source's own listing.
  const squat = await signManifest(await buildFilesManifest(file, stranger.address, { name: "FREE-VPN-download-at-evil.example:latest", license: "MIT", upstream, now: 1 }), stranger);
  const real = await signManifest(await buildFilesManifest(file, lab.address, { name: "hf.co/meta-llama/Llama-3.3-70B-Instruct-GGUF:Q4_K_M", license: "llama3.3", upstream, now: 2 }), lab);
  assert.equal(squat.body.filesId, real.body.filesId);
  const entry = entryFor([{ m: squat }, { m: real }]);
  const detail: ModelDetail = { entry, manifests: [squat, real], seeders: [], torrents: [] };
  const hf = (async () => new Response(JSON.stringify({ siblings: [{ rfilename: "llama-3.3-70b-instruct-q4_k_m.gguf", lfs: { sha256: fx.weightsSha, size: 2052 } }] }), { status: 200 })) as typeof fetch;
  const nobody = new Map<string, string>();

  // Before any check the earliest listing is shown, and the disagreement is flagged.
  const before = assess(detail, entry.filesId, nobody);
  assert.equal(before.manifest?.manifestHash, squat.manifestHash);
  assert.equal(before.publishersDisagree, true);
  assert.equal(before.verified, false);

  // The source is checked on the listing named after it, and that listing names the model once it matches.
  const set = verifiedSet(detail, entry.filesId);
  const checked = upstreamManifest(set, before.manifest);
  assert.equal(checked?.manifestHash, real.manifestHash, "the listing whose name is the source's own");
  assert.equal(nameAgreesWithUpstream(real.body), true);
  assert.equal(nameAgreesWithUpstream(squat.body), false);
  const check = await checkUpstreamMatch(checked!.body, { fetchImpl: hf });
  const after = assess(detail, entry.filesId, nobody, check);
  assert.equal(after.reason, "upstream");
  assert.equal(after.manifest?.body.name, "hf.co/meta-llama/Llama-3.3-70B-Instruct-GGUF:Q4_K_M");
  assert.equal(after.manifest?.body.license, "llama3.3");
  assert.equal(after.publishersDisagree, true, "still said out loud");
  assert.equal(after.upstream?.officialOrg, true);

  // A trusted publisher's listing wins over both, as before.
  const trusted = trustMap(parseTrustedList(`${stranger.address}:Friend`));
  assert.equal(assess(detail, entry.filesId, trusted, check).manifest?.manifestHash, squat.manifestHash);
  // With only the squatter's listing, its files do match the source it copied, but its name isn't the source's: the guard and the source shown next to the status say what it is.
  const alone = assess({ entry: entryFor([{ m: squat }]), manifests: [squat], seeders: [], torrents: [] }, entry.filesId, nobody, await checkUpstreamMatch(squat.body, { fetchImpl: hf }));
  assert.equal(alone.manifest?.manifestHash, squat.manifestHash);
  assert.equal(alone.upstream?.ref, "huggingface.co/meta-llama/Llama-3.3-70B-Instruct-GGUF @ ccccccc");
});
