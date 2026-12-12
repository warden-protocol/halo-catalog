import assert from "node:assert/strict";
import { test } from "node:test";
import { Wallet } from "ethers";
import type { ModelDetail } from "../src/api.js";
import { checkUpstream, witnessUpstream, type FetchImpl } from "../src/indexer/witness.js";
import { computeFilesId, signManifest, verifyManifest, type ModelManifestBody } from "../src/manifest.js";
import { MEDIA_CONFIG, MEDIA_MODEL } from "../src/ollama.js";
import { assess, checkUpstreamMatch, MATCH_NOTE, sourceRef } from "../src/trust.js";

const REPO = "SomeOrg/Real-GGUF";
const COMMIT = "81a0b3d826fcfb27cdc3a04ee91df94218a451d7";
const WEIGHTS = "34d9cc83a8dd23b866add5a3ea7195b4712df3431734aac3d5143177f84d49c7";
const WEIGHTS_SIZE = 3_763_560_608;
const fake = (n: number) => n.toString(16).padStart(64, "a");

/** A Hugging Face that lists exactly one LFS file (the real weights) at the pinned commit. */
function hf(extra: Record<string, unknown> = {}, status = 200): FetchImpl {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === `https://huggingface.co/api/models/${REPO}/revision/${COMMIT}?blobs=true`) {
      if (status !== 200) return new Response("no", { status });
      return new Response(JSON.stringify({ siblings: [{ rfilename: "real-Q4_K_M.gguf", size: WEIGHTS_SIZE, lfs: { sha256: WEIGHTS, size: WEIGHTS_SIZE } }, { rfilename: "README.md", size: 10 }], ...extra }), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as FetchImpl;
}

/** A kind "ollama" manifest whose weights are the repo's, plus whatever other layers are asked for. */
function ollamaBody(publisher: string, extraLayers: Array<{ mediaType: string; sha256: string; size: number }>): ModelManifestBody {
  const layers = [{ mediaType: MEDIA_CONFIG, sha256: fake(1), size: 487 }, { mediaType: MEDIA_MODEL, sha256: WEIGHTS, size: WEIGHTS_SIZE }, ...extraLayers];
  const ollamaManifest = JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: { mediaType: layers[0]!.mediaType, digest: `sha256:${layers[0]!.sha256}`, size: layers[0]!.size },
    layers: layers.slice(1).map((l) => ({ mediaType: l.mediaType, digest: `sha256:${l.sha256}`, size: l.size })),
  });
  const files = layers.map((l) => ({ path: `blobs/sha256-${l.sha256}`, size: l.size, sha256: l.sha256, mediaType: l.mediaType }));
  return {
    version: 1,
    kind: "ollama",
    name: "qwen4-official:latest",
    format: "gguf",
    license: "Apache-2.0",
    upstream: { hub: "huggingface", repo: REPO, commit: COMMIT },
    ollamaManifest,
    files,
    filesId: computeFilesId(files),
    createdAt: 1,
    publisher,
  } as ModelManifestBody;
}

test("badge bypass: an Ollama manifest with real weights plus an adapter, system prompt and template is never 'matches source'", async () => {
  const wallet = Wallet.createRandom();
  const body = ollamaBody(wallet.address, [
    { mediaType: "application/vnd.ollama.image.adapter", sha256: fake(2), size: 50_000_000 }, // a LoRA from nowhere
    { mediaType: "application/vnd.ollama.image.system", sha256: fake(3), size: 900 },
    { mediaType: "application/vnd.ollama.image.template", sha256: fake(4), size: 1200 },
  ]);
  const signed = await signManifest(body, wallet);
  assert.equal(verifyManifest(signed), wallet.address, "the manifest itself is well formed and signed");

  // The indexer's witness.
  assert.equal(await checkUpstream(body, hf()), null, "extra layers are not in the repo: not verified");
  const w = await witnessUpstream(body, hf());
  assert.match(w.reason ?? "", /adapter/);

  // The app's own check and verdict.
  const check = await checkUpstreamMatch(body, { fetchImpl: hf() });
  assert.equal(check?.match, null);
  assert.doesNotMatch(check!.detail, /every (file|layer)/i);
  const detail = {
    entry: { filesId: body.filesId, manifests: [{ manifestHash: signed.manifestHash, publisher: wallet.address, attesters: [], revoked: false }], publishers: [wallet.address], attesters: [] },
    manifests: [signed],
    revocations: [],
  } as unknown as ModelDetail;
  const a = assess(detail, body.filesId, new Map(), check);
  assert.equal(a.verified, false);
  assert.equal(a.reason, null);
});

test("an Ollama manifest naming a weights repo is 'couldn't tell' even with only Ollama's own config layer; wrong weights are a mismatch", async () => {
  const wallet = Wallet.createRandom();
  const plain = ollamaBody(wallet.address, []);
  const w = await witnessUpstream(plain, hf());
  assert.equal(w.match, null, "the config layer is not a file of the repo");
  assert.match(w.reason ?? "", /only the weights/);

  for (const mediaType of ["application/vnd.ollama.image.system", "application/vnd.ollama.image.messages", "application/vnd.ollama.image.adapter"]) {
    // Even if the repo happened to list a file with that hash, these layers are never covered.
    const body = ollamaBody(wallet.address, [{ mediaType, sha256: WEIGHTS, size: WEIGHTS_SIZE }]);
    assert.equal((await witnessUpstream(body, hf())).match, null, mediaType);
  }

  const wrong = ollamaBody(wallet.address, []);
  const files = wrong.files.map((f) => (f.mediaType === MEDIA_MODEL ? { ...f, sha256: fake(9), path: `blobs/sha256-${fake(9)}` } : f));
  assert.equal((await witnessUpstream({ ...wrong, files } as ModelManifestBody, hf())).match, false);
});

test("the witness reports the source's licence and gating, and tells a missing source from an unreachable one", async () => {
  const wallet = Wallet.createRandom();
  const body = {
    version: 1,
    kind: "files",
    name: "real:Q4_K_M",
    format: "gguf",
    license: "MIT",
    upstream: { hub: "huggingface", repo: REPO, commit: COMMIT },
    files: [{ path: "real-Q4_K_M.gguf", size: WEIGHTS_SIZE, sha256: WEIGHTS, mediaType: MEDIA_MODEL }],
    filesId: computeFilesId([{ sha256: WEIGHTS, size: WEIGHTS_SIZE }]),
    createdAt: 1,
    publisher: wallet.address,
  } as ModelManifestBody;
  assert.deepEqual(await witnessUpstream(body, hf({ gated: "auto", cardData: { license: "apache-2.0" } })), { match: true, gated: true, license: "apache-2.0" });
  assert.deepEqual(await witnessUpstream(body, hf({ gated: false })), { match: true, gated: false });
  const gone = await witnessUpstream(body, hf({}, 404));
  assert.equal(gone.match, null);
  assert.equal(gone.gone, true);
  const down = await witnessUpstream(body, hf({}, 503));
  assert.equal(down.match, null);
  assert.ok(!down.gone);
  // A size that differs from the listing is a mismatch even when the hash is listed.
  const resized = { ...body, files: [{ ...body.files[0]!, size: 5 }] } as ModelManifestBody;
  assert.equal((await witnessUpstream(resized, hf())).match, false);

  const check = await checkUpstreamMatch(body, { fetchImpl: hf({ cardData: { license: "apache-2.0" } }) });
  assert.equal(check?.match, true);
  assert.equal(check?.sourceLicense, "apache-2.0");
  assert.equal(check?.ref, `huggingface.co/${REPO} @ ${COMMIT.slice(0, 7)}`);
  assert.equal(check?.officialOrg, false);
  assert.equal(sourceRef({ source: "ollama", repo: "library/qwen", revision: "0.5b" }), "ollama.com/library/qwen:0.5b");
  assert.equal(MATCH_NOTE, "Identical to the named source. Not a safety review.");
});
