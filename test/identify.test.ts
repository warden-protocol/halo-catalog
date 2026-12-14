import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { FetchImpl } from "../src/download.js";
import { identifyOnHf, namesDiffer, searchWords } from "../src/identify.js";
import { matchHfFiles } from "../src/provenance.js";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A small Hugging Face: a search that answers by substring of the repo id, and each repo's LFS fingerprints. */
function fakeHub(repos: Record<string, Record<string, Buffer>>, opts: { limitAfter?: number } = {}) {
  const calls: string[] = [];
  const fetchImpl: FetchImpl = async (input) => {
    const url = new URL(String(input));
    calls.push(url.pathname + url.search);
    if (opts.limitAfter !== undefined && calls.length > opts.limitAfter) return json({ error: "slow down" }, 429);
    if (url.pathname === "/api/models") {
      const q = (url.searchParams.get("search") ?? "").toLowerCase();
      return json(Object.keys(repos).filter((id) => id.toLowerCase().includes(q)).map((id, i) => ({ id, author: id.split("/")[0], downloads: 1000 - i, tags: ["gguf"] })));
    }
    const m = /^\/api\/models\/([^/]+\/[^/]+)\/revision\/main$/.exec(url.pathname);
    if (m && repos[m[1]!]) {
      return json({ id: m[1], sha: COMMIT, siblings: Object.entries(repos[m[1]!]!).map(([rfilename, b]) => ({ rfilename, lfs: { sha256: sha256(b), size: b.length } })) });
    }
    return json({ error: "not found" }, 404);
  };
  return { fetchImpl, calls };
}

test("search words: the file name without its quantization, split suffix and extension, then the name inside the file", () => {
  assert.deepEqual(searchWords("Llama-3.2-3B-Instruct-Q4_K_M.gguf", "Llama 3.2 3B Instruct"), ["Llama-3.2-3B-Instruct"]);
  assert.deepEqual(searchWords("qwen2.5-7b-instruct-q4_k_m-00001-of-00002.gguf"), ["qwen2.5-7b-instruct"]);
  assert.deepEqual(searchWords("/some/where/Mistral-Nemo.i1-Q5_K_S.gguf"), ["Mistral-Nemo"]);
  assert.deepEqual(searchWords("gemma-3-4b-it-f16.gguf", "Gemma 3 4b It"), ["gemma-3-4b-it"]);
  // A name that says nothing: only what the file says about itself is left.
  assert.deepEqual(searchWords("model.gguf", "Phi 4 Mini"), ["Phi-4-Mini"]);
  assert.deepEqual(searchWords("ggml-model-Q4_K_M.gguf", null), []);
  assert.deepEqual(searchWords("best_uncensored_FAST.gguf", "Qwen2.5 7B Instruct"), ["best_uncensored_FAST", "Qwen2.5-7B-Instruct"]);
  // What the converter wrote: the model it was made from, then its base name and size, then its (often unhelpful) name.
  assert.deepEqual(
    searchWords("x-Q4_K_M.gguf", { name: "Smollm2 135M 8k Lc100K Mix1 Ep2", basename: "smollm2", sizeLabel: "135M", baseModels: ["Llama 3.2 3B Instruct", "https://huggingface.co/meta-llama/Llama-3.2-3B-Instruct/"] }),
    ["Llama-3.2-3B-Instruct", "smollm2-135M", "Smollm2-135M-8k-Lc100K-Mix1-Ep2"],
  );
});

test("a file is identified by its fingerprint: a wrong name finds nothing, the name inside the file finds the real repository", async () => {
  const weights = Buffer.from("the real weights of qwen");
  const other = Buffer.from("something else entirely");
  const hub = fakeHub({
    "someone/Qwen2.5-7B-Instruct-GGUF": { "Qwen2.5-7B-Instruct-Q4_K_M.gguf": weights },
    "another/Qwen2.5-7B-Instruct-GGUF": { "qwen-q4.gguf": other },
    "meta-llama/Llama-3.2-3B-Instruct-GGUF": { "Llama-3.2-3B-Instruct-Q4_K_M.gguf": other },
  });
  const files = [{ sha256: sha256(weights), size: weights.length }];

  // Named after another model: the search finds that model's repositories, and none holds this file.
  const lied = await identifyOnHf(files, searchWords("Llama-3.2-3B-Instruct-Q4_K_M.gguf"), { fetchImpl: hub.fetchImpl });
  assert.equal(lied.found, null);
  assert.equal(lied.compared, 1);
  assert.equal(lied.reached, true);

  // The same file, with the name stored inside it as a second thing to search for.
  const r = await identifyOnHf(files, searchWords("Llama-3.2-3B-Instruct-Q4_K_M.gguf", "Qwen2.5 7B Instruct"), { fetchImpl: hub.fetchImpl });
  assert.deepEqual(r.found?.upstream, { hub: "huggingface", repo: "someone/Qwen2.5-7B-Instruct-GGUF", commit: COMMIT });
  assert.deepEqual(r.found?.paths[files[0]!.sha256], ["Qwen2.5-7B-Instruct-Q4_K_M.gguf"]);
  assert.equal(r.found?.official, false);
  assert.equal(namesDiffer("Llama-3.2-3B-Instruct-Q4_K_M.gguf", r.found!.paths[files[0]!.sha256]![0]!), true);
  assert.equal(namesDiffer("sub/qwen2.5-7b-instruct-q4_k_m.gguf", "Qwen2.5-7B-Instruct-Q4_K_M.gguf"), false);

  // Same fingerprint, another size: not the same file.
  assert.equal((await identifyOnHf([{ sha256: files[0]!.sha256, size: 1 }], ["Qwen2.5-7B-Instruct"], { fetchImpl: hub.fetchImpl })).found, null);
});

test("identifying: well-known accounts are compared first, the number of repositories is capped, and a rate limit stops the search", async () => {
  const weights = Buffer.from("weights");
  const files = [{ sha256: sha256(weights), size: weights.length }];
  const many: Record<string, Record<string, Buffer>> = {};
  for (let i = 0; i < 12; i++) many[`user${i}/Thing-GGUF`] = { "Thing-Q4_K_M.gguf": Buffer.from(`not it ${i}`) };
  many["bartowski/Thing-GGUF"] = { "Thing-Q4_K_M.gguf": weights };
  const hub = fakeHub(many);
  const r = await identifyOnHf(files, ["Thing"], { fetchImpl: hub.fetchImpl, maxRepos: 3 });
  assert.equal(r.found?.upstream.repo, "bartowski/Thing-GGUF", "listed last by the search, compared first");
  assert.equal(r.found?.official, false, "a well-known converter is compared first, and is not the model's lab");
  assert.equal(r.found?.standing.kind, "converter");
  assert.equal(hub.calls.length, 2, "one search, one comparison");

  // A misleading name with many repositories doesn't use up the comparisons: the next words still get theirs.
  const second = fakeHub({ ...many, "bartowski/Thing-GGUF": { "x.gguf": Buffer.from("no") }, "someone/Other-GGUF": { "Other-Q4_K_M.gguf": weights } });
  const r2 = await identifyOnHf(files, ["Thing", "Other"], { fetchImpl: second.fetchImpl, maxRepos: 7, perSearch: 4 });
  assert.equal(r2.found?.upstream.repo, "someone/Other-GGUF");
  assert.equal(r2.compared, 5);

  delete many["bartowski/Thing-GGUF"];
  const capped = fakeHub(many);
  const none = await identifyOnHf(files, ["Thing"], { fetchImpl: capped.fetchImpl, maxRepos: 3 });
  assert.deepEqual({ found: none.found, compared: none.compared, limited: none.limited }, { found: null, compared: 3, limited: false });
  assert.equal(capped.calls.length, 4);

  const limited = await identifyOnHf(files, ["Thing"], { fetchImpl: fakeHub(many, { limitAfter: 2 }).fetchImpl });
  assert.deepEqual({ found: limited.found, compared: limited.compared, limited: limited.limited }, { found: null, compared: 1, limited: true });
  const offline: FetchImpl = async () => {
    throw new Error("offline");
  };
  assert.deepEqual(await identifyOnHf(files, ["Thing"], { fetchImpl: offline }), { found: null, compared: 0, reached: false, limited: false });
  assert.deepEqual(await matchHfFiles("user0/Thing-GGUF", "main", files, { fetchImpl: offline }), { state: "unreachable" });
});
