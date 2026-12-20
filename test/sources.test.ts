import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, readlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gitBlobOid, type FetchImpl } from "../src/download.js";
import { parseHfRef } from "../src/hf.js";
import { listLocalModels, manifestPath, MEDIA_MODEL, parseModelName } from "../src/ollama.js";
import {
  adviseGguf,
  downloadOption,
  hfRefFromPaste,
  hfSearchUrl,
  lookupDirectLink,
  lookupHuggingFace,
  lookupModelScope,
  lookupOllamaLibrary,
  parseDirectLink,
  parseHfSearch,
  parseModelScopeRef,
  parseOllamaLibraryRef,
  parseSourceSpec,
  type GgufOption,
} from "../src/sources/index.js";
import { ggufBytes } from "./gguf-fixture.js";
import { safetensorsBytes, sha256, tinyRepoFiles } from "./repo-fixture.js";

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

type Route = (url: string, init?: RequestInit) => Response | undefined;
function router(...routes: Route[]) {
  const calls: Array<{ url: string; headers: Headers }> = [];
  const fetchImpl: FetchImpl = async (input, init) => {
    const url = String(input);
    calls.push({ url, headers: new Headers(init?.headers) });
    for (const r of routes) {
      const res = r(url, init);
      if (res) return res;
    }
    return new Response("not found", { status: 404 });
  };
  return { fetchImpl, calls };
}
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

// ── Hugging Face ──────────────────────────────────────────────────────────────

function fakeHfRepo(repo: string, files: Record<string, Buffer>, opts: { lfs?: (p: string) => boolean; corrupt?: string; gated?: boolean; redirectTo?: string } = {}): Route {
  const lfs = opts.lfs ?? ((p: string) => /\.(safetensors|gguf|bin)$/.test(p));
  const tree = [
    { type: "file", path: ".gitattributes", oid: "a".repeat(40), size: 10 },
    ...Object.entries(files).map(([path, b]) => (lfs(path) ? { type: "file", path, oid: "b".repeat(40), size: 134, lfs: { oid: sha256(b), size: b.length } } : { type: "file", path, oid: gitBlobOid(b), size: b.length })),
  ];
  return (url, init) => {
    if (opts.gated && url.startsWith("https://huggingface.co/") && !new Headers(init?.headers).get("authorization")) return new Response("gated", { status: 401 });
    if (url === `https://huggingface.co/api/models/${repo}/revision/main`) return json({ id: repo, sha: COMMIT });
    if (url === `https://huggingface.co/api/models/${repo}/tree/${COMMIT}?recursive=true`) return json(tree);
    const prefix = `https://huggingface.co/${repo}/resolve/${COMMIT}/`;
    if (url.startsWith(prefix)) {
      const path = decodeURIComponent(url.slice(prefix.length));
      let b = files[path];
      if (!b) return undefined;
      if (opts.redirectTo && lfs(path)) return new Response(null, { status: 302, headers: { location: `${opts.redirectTo}/${encodeURIComponent(path)}` } });
      if (opts.corrupt === path) b = Buffer.concat([b.subarray(0, -1), Buffer.from([b[b.length - 1]! ^ 1])]);
      return new Response(new Uint8Array(b), { status: 200 });
    }
    if (opts.redirectTo && url.startsWith(`${opts.redirectTo}/`)) {
      const b = files[decodeURIComponent(url.slice(opts.redirectTo.length + 1))];
      return b ? new Response(new Uint8Array(b), { status: 200 }) : undefined;
    }
    return undefined;
  };
}

test("sources: spec parsing routes each input to its source", () => {
  assert.deepEqual(parseSourceSpec("hf:org/repo@v1"), { source: "huggingface", input: "org/repo@v1" });
  assert.deepEqual(parseSourceSpec("ollama:llama3.1:8b"), { source: "ollama", input: "llama3.1:8b" });
  assert.deepEqual(parseSourceSpec("modelscope:Qwen/Qwen2.5-0.5B-Instruct"), { source: "modelscope", input: "Qwen/Qwen2.5-0.5B-Instruct" });
  assert.equal(parseSourceSpec("https://huggingface.co/org/repo/blob/main/x.gguf")!.source, "huggingface");
  assert.equal(parseSourceSpec("https://www.modelscope.cn/models/Qwen/X")!.source, "modelscope");
  assert.equal(parseSourceSpec("https://ollama.com/library/llama3.2:3b")!.source, "ollama");
  assert.equal(parseSourceSpec("https://example.org/m.gguf")!.source, "url");
  assert.equal(parseSourceSpec("llama3.2:3b"), null, "a catalog name is not a source");
  assert.deepEqual(parseHfRef(`https://huggingface.co/org/repo/resolve/main/sub/m.gguf?revision=${COMMIT}`), { repo: "org/repo", revision: COMMIT, file: "sub/m.gguf" });
  assert.deepEqual(parseHfRef("https://huggingface.co/org/repo?revision=dev"), { repo: "org/repo", revision: "dev" });
});

test("hf snapshot: lists allowed files pinned to the commit, refuses pickle and code with reasons", async () => {
  const repo = "org/Tiny-Instruct";
  const files: Record<string, Buffer> = { ...tinyRepoFiles(), "pytorch_model.bin": Buffer.from("pickle"), "modeling_tiny.py": Buffer.from("import os"), "Tiny-Q4_K_M.gguf": ggufBytes() };
  const hf = router(fakeHfRepo(repo, files));
  const l = await lookupHuggingFace(repo, { fetchImpl: hf.fetchImpl });
  assert.equal(l.pinned, COMMIT);
  assert.deepEqual(l.repoUpstream, { source: "huggingface", repo, revision: COMMIT, ref: "main" });
  const snap = l.options.find((o) => o.kind === "snapshot")!;
  assert.ok(snap && snap.kind === "snapshot" && snap.format === "safetensors");
  assert.deepEqual(snap.files.map((f) => f.path), ["LICENSE", "chat_template.jinja", "config.json", "generation_config.json", "model.safetensors", "tokenizer.json", "tokenizer_config.json"]);
  const cfg = snap.files.find((f) => f.path === "config.json")!;
  assert.equal(cfg.sha256, null, "non-LFS: no SHA-256 from the API");
  assert.equal(cfg.gitOid, gitBlobOid(files["config.json"]!));
  assert.equal(snap.files.find((f) => f.path === "model.safetensors")!.sha256, sha256(files["model.safetensors"]!));
  assert.deepEqual(l.refused.map((r) => [r.path, r.kind]).sort(), [["modeling_tiny.py", "code"], ["pytorch_model.bin", "pickle"]]);
  assert.ok(l.options.some((o) => o.kind === "gguf"), "GGUF files are offered as variants, not in the snapshot");
  const only = await lookupHuggingFace(repo, { fetchImpl: hf.fetchImpl, include: ["*.json"] });
  assert.equal(only.options.find((o) => o.kind === "snapshot"), undefined, "no weights selected → no snapshot");
});

test("hf snapshot: downloads into the Hugging Face cache layout, verifying git blob ids and SHA-256", async () => {
  const repo = "org/Tiny-Instruct";
  const files = tinyRepoFiles();
  const hf = router(fakeHfRepo(repo, files));
  const l = await lookupHuggingFace(repo, { fetchImpl: hf.fetchImpl });
  const cache = await mkdtemp(join(tmpdir(), "halo-hub-"));
  const r = await downloadOption(l, l.options.find((o) => o.kind === "snapshot")!, { kind: "hf-cache", cache }, { fetchImpl: hf.fetchImpl });
  const repoDir = join(cache, "models--org--Tiny-Instruct");
  assert.equal(r.where, join(repoDir, "snapshots", COMMIT));
  assert.equal(await readFile(join(repoDir, "refs", "main"), "utf8"), COMMIT);
  // LFS files are named by SHA-256, the others by git blob id; snapshot entries are relative symlinks.
  assert.equal(await readlink(join(r.where, "model.safetensors")), `../../blobs/${sha256(files["model.safetensors"]!)}`);
  assert.equal(await readlink(join(r.where, "config.json")), `../../blobs/${gitBlobOid(files["config.json"]!)}`);
  assert.deepEqual(await readFile(join(r.where, "tokenizer.json")), files["tokenizer.json"]);
  assert.deepEqual(r.files.find((f) => f.path === "config.json")!.sha256, sha256(files["config.json"]!), "SHA-256 computed for the manifest");
  assert.equal(r.share.kind, "repo");
  assert.deepEqual(await readdir(cache), ["models--org--Tiny-Instruct"], "staging cleaned up");

  // A tampered small file fails its git blob id check; nothing is installed.
  const bad = router(fakeHfRepo(repo, files, { corrupt: "config.json" }));
  const cache2 = await mkdtemp(join(tmpdir(), "halo-hub-"));
  const l2 = await lookupHuggingFace(repo, { fetchImpl: bad.fetchImpl });
  await assert.rejects(downloadOption(l2, l2.options[0]!, { kind: "hf-cache", cache: cache2 }, { fetchImpl: bad.fetchImpl }), /fingerprint/);
  assert.deepEqual((await readdir(cache2)).filter((n) => n.startsWith("models--")), [], "nothing installed (verified files stay staged for a retry)");

  // Into a folder: a sub-folder named after the repo, original relative paths, plus a source note.
  const folder = await mkdtemp(join(tmpdir(), "halo-snapfolder-"));
  const f = await downloadOption(l, l.options[0]!, { kind: "folder", dir: folder }, { fetchImpl: hf.fetchImpl });
  assert.equal(f.where, join(folder, "Tiny-Instruct"));
  assert.ok((await readdir(f.where)).includes(".halo-source.json"));
  await assert.rejects(downloadOption(l, l.options[0]!, { kind: "ollama", root: folder }, { fetchImpl: hf.fetchImpl }), /Hugging Face cache or a folder/);
});

test("hf snapshot: two names that differ only in letter case keep one, the other is listed as skipped", async () => {
  const { snapshotFilesFromTree } = await import("../src/sources/huggingface.js");
  const r = snapshotFilesFromTree("org/R", COMMIT, [
    { type: "file", path: "README.md", size: 10, oid: "a".repeat(40) },
    { type: "file", path: "README.MD", size: 11, oid: "b".repeat(40) },
    { type: "file", path: "model.safetensors", size: 10, oid: "c".repeat(40), lfs: { oid: "d".repeat(64), size: 10 } },
  ] as never);
  assert.deepEqual(r.files.map((f) => f.path), ["README.MD", "model.safetensors"]);
  assert.deepEqual(r.refused.map((f) => [f.path, f.kind]), [["README.md", "path"]]);
});

test("hf: a token is sent to huggingface.co only, never to the CDN it redirects to", async () => {
  const repo = "org/Gated";
  const files = tinyRepoFiles();
  const hf = router(fakeHfRepo(repo, files, { gated: true, redirectTo: "https://cdn.example.net/x" }));
  await assert.rejects(lookupHuggingFace(repo, { fetchImpl: hf.fetchImpl, hfToken: "" }), /token/i);
  const before = hf.calls.length;
  const l = await lookupHuggingFace(repo, { fetchImpl: hf.fetchImpl, hfToken: "hf_secret" });
  const cache = await mkdtemp(join(tmpdir(), "halo-hub-"));
  await downloadOption(l, l.options[0]!, { kind: "hf-cache", cache }, { fetchImpl: hf.fetchImpl });
  const cdn = hf.calls.filter((c) => c.url.startsWith("https://cdn.example.net/"));
  assert.ok(cdn.length > 0);
  assert.ok(cdn.every((c) => !c.headers.get("authorization")), "no token on the CDN");
  assert.ok(hf.calls.slice(before).filter((c) => c.url.startsWith("https://huggingface.co/")).every((c) => c.headers.get("authorization") === "Bearer hf_secret"));
});

// ── Hugging Face search ───────────────────────────────────────────────────────

test("hf search: URL, response parsing, pasted references, variant advice", () => {
  const url = new URL(hfSearchUrl({ query: "qwen 2.5", format: "gguf", sort: "trending", limit: 20 }));
  assert.equal(url.pathname, "/api/models");
  assert.equal(url.searchParams.get("search"), "qwen 2.5");
  assert.equal(url.searchParams.get("filter"), "gguf");
  assert.equal(url.searchParams.get("sort"), "trendingScore");
  assert.ok(url.searchParams.getAll("expand[]").includes("gated"));
  assert.equal(new URL(hfSearchUrl({ query: "", format: "any" })).searchParams.get("filter"), null);

  // Shape as returned by the live API.
  const results = parseHfSearch([
    { _id: "1", id: "Qwen/Qwen2.5-1.5B-Instruct-GGUF", author: "Qwen", gated: false, lastModified: "2024-09-20T06:31:38.000Z", likes: 228, downloads: 1081644, tags: ["gguf", "chat", "text-generation"] },
    { _id: "2", id: "meta-llama/Llama-3.2-1B-Instruct", author: "meta-llama", gated: "manual", likes: 9, downloads: 5, tags: ["transformers", "safetensors"], pipeline_tag: "text-generation" },
    { _id: "3", id: "someone/thing", downloads: 1, tags: [] },
    { _id: "4", id: "../bad" },
  ]);
  assert.deepEqual(results.map((r) => [r.id, r.official, r.gated, r.formats.join(",")]), [
    ["Qwen/Qwen2.5-1.5B-Instruct-GGUF", true, false, "gguf"],
    ["meta-llama/Llama-3.2-1B-Instruct", true, true, "safetensors"],
    ["someone/thing", false, false, ""],
  ]);
  assert.equal(results[2]!.author, "someone");
  assert.throws(() => parseHfSearch({ error: "x" }));

  assert.deepEqual(hfRefFromPaste("bartowski/Llama-3.2-3B-Instruct-GGUF"), { repo: "bartowski/Llama-3.2-3B-Instruct-GGUF", revision: "main" });
  assert.deepEqual(hfRefFromPaste("hf.co/org/repo"), { repo: "org/repo", revision: "main" });
  assert.equal(hfRefFromPaste(`https://huggingface.co/org/repo/blob/${COMMIT}/a.gguf`)!.file, "a.gguf");
  assert.equal(hfRefFromPaste("llama 3 8b"), null, "words are a search");
  assert.equal(hfRefFromPaste("qwen"), null);

  const GiB = 1024 ** 3;
  const opt = (quant: string, size: number): GgufOption => ({ kind: "gguf", id: quant, label: quant, quant, split: false, installName: quant, size, files: [], targets: ["ollama"] });
  const options = [opt("Q2_K", 3 * GiB), opt("Q4_K_M", 5 * GiB), opt("Q6_K", 7 * GiB), opt("Q8_0", 9 * GiB), opt("F16", 16 * GiB)];
  const on16 = adviseGguf(options, 16 * GiB);
  assert.equal(on16.find((a) => a.recommended)!.id, "Q4_K_M");
  assert.match(on16.find((a) => a.id === "Q2_K")!.hint, /Smaller and faster, lower quality/);
  assert.equal(on16.find((a) => a.id === "F16")!.fit, "too-big");
  assert.match(on16.find((a) => a.id === "F16")!.hint, /Too big/);
  assert.equal(on16.find((a) => a.id === "Q4_K_M")!.group, "Q4");
  // Too little memory for Q4_K_M: the largest that fits.
  assert.equal(adviseGguf(options, 5 * GiB).find((a) => a.recommended)!.id, "Q2_K");
  assert.equal(adviseGguf([opt("Q5_K_M", 5 * GiB), opt("Q8_0", 9 * GiB)], 16 * GiB).find((a) => a.recommended)!.id, "Q8_0");
});

// ── ModelScope ────────────────────────────────────────────────────────────────

test("modelscope: resolves the branch to a commit, lists files with SHA-256, downloads and verifies", async () => {
  const repo = "Qwen/Tiny-Instruct";
  const files: Record<string, Buffer> = { ...tinyRepoFiles(), "configuration.json": Buffer.from("{}"), "model.pt": Buffer.from("pickle") };
  const ms = router((url) => {
    if (url === `https://www.modelscope.cn/api/v1/models/${repo}/revisions`) {
      return json({ Code: 200, Success: true, Data: { RevisionMap: { Branches: [{ Revision: "master", Sha: COMMIT }], Tags: [] } } });
    }
    if (url === `https://www.modelscope.cn/api/v1/models/${repo}/repo/files?Revision=${COMMIT}&Recursive=true`) {
      return json({
        Code: 200,
        Success: true,
        Data: {
          Files: [
            { Path: ".gitattributes", Name: ".gitattributes", Size: 10, Sha256: "1".repeat(64), IsLFS: false, Type: "blob" },
            { Path: "sub", Name: "sub", Size: 0, Sha256: "", IsLFS: false, Type: "tree" },
            ...Object.entries(files).map(([p, b]) => ({ Path: p, Name: p, Size: b.length, Sha256: sha256(b), IsLFS: p.endsWith(".safetensors"), Type: "blob", Revision: "f".repeat(40) })),
          ],
        },
      });
    }
    const prefix = `https://www.modelscope.cn/models/${repo}/resolve/${COMMIT}/`;
    if (url.startsWith(prefix)) {
      const b = files[decodeURIComponent(url.slice(prefix.length))];
      return b ? new Response(new Uint8Array(b)) : undefined;
    }
    return undefined;
  });
  assert.deepEqual(parseModelScopeRef("https://modelscope.cn/models/Qwen/Tiny-Instruct/files"), { repo, revision: "master" });
  assert.deepEqual(parseModelScopeRef("modelscope:Qwen/Tiny-Instruct@v1"), { repo, revision: "v1" });
  const l = await lookupModelScope(repo, { fetchImpl: ms.fetchImpl });
  assert.equal(l.pinned, COMMIT);
  assert.deepEqual(l.repoUpstream, { source: "modelscope", repo, revision: COMMIT, ref: "master" });
  const snap = l.options[0]!;
  assert.equal(snap.kind, "snapshot");
  assert.ok(snap.files.every((f) => f.sha256 && /^[0-9a-f]{64}$/.test(f.sha256)), "every file has a SHA-256");
  assert.deepEqual(snap.targets, ["folder"]);
  assert.deepEqual(l.refused.map((r) => r.path), ["model.pt"]);
  const folder = await mkdtemp(join(tmpdir(), "halo-ms-"));
  const r = await downloadOption(l, snap, { kind: "folder", dir: folder }, { fetchImpl: ms.fetchImpl });
  assert.deepEqual(await readFile(join(r.where, "model.safetensors")), files["model.safetensors"]);
  assert.deepEqual(r.share, { kind: "repo", name: repo, dir: r.where, upstream: l.repoUpstream });
  await assert.rejects(lookupModelScope("Qwen/Tiny-Instruct@nope", { fetchImpl: ms.fetchImpl }), /no branch or tag/);
});

// ── Ollama library ────────────────────────────────────────────────────────────

function fakeRegistry(model: string, tag: string, weights: Buffer, extra: Array<{ mediaType: string; buf: Buffer }> = []) {
  const blobs = new Map<string, Buffer>();
  const layer = (mediaType: string, buf: Buffer) => {
    const sha = sha256(buf);
    blobs.set(sha, buf);
    return { mediaType, digest: `sha256:${sha}`, size: buf.length };
  };
  const raw = JSON.stringify({
    schemaVersion: 2,
    mediaType: "application/vnd.docker.distribution.manifest.v2+json",
    config: layer("application/vnd.docker.container.image.v1+json", Buffer.from('{"model_format":"gguf"}')),
    layers: [layer(MEDIA_MODEL, weights), layer("application/vnd.ollama.image.template", Buffer.from("{{ .Prompt }}")), ...extra.map((e) => layer(e.mediaType, e.buf))],
  });
  return router((url, init) => {
    if (url === `https://registry.ollama.ai/v2/library/${model}/manifests/${tag}`) {
      assert.equal(new Headers(init?.headers).get("accept"), "application/vnd.docker.distribution.manifest.v2+json");
      return new Response(raw);
    }
    const m = new RegExp(`^https://registry\\.ollama\\.ai/v2/library/${model}/blobs/sha256:([0-9a-f]{64})$`).exec(url);
    if (m && blobs.has(m[1]!)) return new Response(new Uint8Array(blobs.get(m[1]!)!));
    return undefined;
  });
}

test("ollama library: resolves the manifest, downloads blobs by digest, installs without Ollama, or extracts the GGUF", async () => {
  assert.deepEqual(parseOllamaLibraryRef("ollama:llama3.1:8b"), { host: "registry.ollama.ai", namespace: "library", model: "llama3.1", tag: "8b" });
  assert.deepEqual(parseOllamaLibraryRef("https://ollama.com/library/qwen3"), { host: "registry.ollama.ai", namespace: "library", model: "qwen3", tag: "latest" });
  assert.deepEqual(parseOllamaLibraryRef("someone/model:q4"), { host: "registry.ollama.ai", namespace: "someone", model: "model", tag: "q4" });
  assert.throws(() => parseOllamaLibraryRef("hf.co/org/repo:Q4"), /Ollama library/);

  const weights = ggufBytes({ arch: "llama" });
  const reg = fakeRegistry("tiny", "1b", weights);
  const l = await lookupOllamaLibrary("tiny:1b", { fetchImpl: reg.fetchImpl });
  const o = l.options[0]!;
  assert.equal(o.kind, "ollama");
  assert.equal(o.files.length, 3);
  const root = await mkdtemp(join(tmpdir(), "halo-ollib-"));
  const r = await downloadOption(l, o, { kind: "ollama", root }, { fetchImpl: reg.fetchImpl });
  assert.equal(r.runCommand, "ollama run tiny:1b");
  assert.deepEqual((await listLocalModels(root)).map((m) => m.name), ["tiny:1b"]);
  assert.equal(await readFile(manifestPath(root, parseModelName("tiny:1b")), "utf8"), o.kind === "ollama" ? o.rawManifest : "", "manifest written byte for byte");

  // To a folder, without Ollama: the GGUF under a readable name, plus a Modelfile keeping the template, parameters and licence.
  const full = fakeRegistry("tiny", "1b", weights, [
    { mediaType: "application/vnd.ollama.image.params", buf: Buffer.from(JSON.stringify({ stop: ["<|im_end|>", "<|end|>"], temperature: 0.6 })) },
    { mediaType: "application/vnd.ollama.image.license", buf: Buffer.from("Tiny licence text") },
    { mediaType: "application/vnd.ollama.image.system", buf: Buffer.from("You are tiny.") },
  ]);
  const lf = await lookupOllamaLibrary("tiny:1b", { fetchImpl: full.fetchImpl });
  const folder = await mkdtemp(join(tmpdir(), "halo-ollibf-"));
  const f = await downloadOption(lf, lf.options[0]!, { kind: "folder", dir: folder }, { fetchImpl: full.fetchImpl });
  assert.deepEqual((await readdir(folder)).filter((n) => !n.startsWith(".")).sort(), ["Modelfile", "tiny-1b.gguf", "tiny-1b.template"]);
  assert.deepEqual(await readFile(join(folder, "tiny-1b.gguf")), weights);
  assert.equal(await readFile(join(folder, "tiny-1b.template"), "utf8"), "{{ .Prompt }}");
  assert.equal(
    await readFile(join(folder, "Modelfile"), "utf8"),
    [
      "# tiny:1b, saved by Catalog. To use it in Ollama: ollama create tiny:1b -f Modelfile",
      "FROM ./tiny-1b.gguf",
      'TEMPLATE """{{ .Prompt }}"""',
      'SYSTEM """You are tiny."""',
      'PARAMETER stop "<|im_end|>"',
      'PARAMETER stop "<|end|>"',
      "PARAMETER temperature 0.6",
      'LICENSE """Tiny licence text"""',
      "",
    ].join("\n"),
  );
  assert.deepEqual(f.extras, ["Modelfile", "tiny-1b.template"]);
  assert.equal(f.share.kind, "files");
  assert.deepEqual(f.share.kind === "files" && f.share.fileNames, ["tiny-1b.gguf"]);
  assert.deepEqual(await readdir(join(folder, ".halo-downloads")).catch(() => []), [], "small layers don't linger in staging");

  // A layer type outside the policy: nothing offered, with the reason.
  const odd = fakeRegistry("odd", "latest", weights, [{ mediaType: "application/x-shellscript", buf: Buffer.from("rm -rf /") }]);
  const lo = await lookupOllamaLibrary("odd", { fetchImpl: odd.fetchImpl });
  assert.equal(lo.options.length, 0);
  assert.match(lo.refused[0]!.reason, /isn't allowed/);
  await assert.rejects(lookupOllamaLibrary("missing:1b", { fetchImpl: odd.fetchImpl }), /no model called missing:1b/);
});

// ── Direct link ───────────────────────────────────────────────────────────────

test("direct link: https only, public hosts, weights files only; SHA-256 checked when given and always computed", async () => {
  assert.throws(() => parseDirectLink("http://example.org/m.gguf"), /https/);
  assert.throws(() => parseDirectLink("https://127.0.0.1/m.gguf"), /IP address/);
  assert.throws(() => parseDirectLink("https://localhost/m.gguf"), /local/);
  assert.throws(() => parseDirectLink("https://u:p@example.org/m.gguf"), /password/);
  const st = safetensorsBytes();
  const gg = ggufBytes();
  const web = router((url, init) => {
    if (url === "https://example.org/files/model.safetensors") return init?.method === "HEAD" ? new Response(null, { headers: { "content-length": String(st.length) } }) : new Response(new Uint8Array(st));
    if (url === "https://example.org/files/tiny-Q4_K_M.gguf") return new Response(init?.method === "HEAD" ? null : new Uint8Array(gg));
    if (url === "https://example.org/files/fake.gguf") return new Response(init?.method === "HEAD" ? null : "<html>not a model</html>");
    return undefined;
  });
  await assert.rejects(lookupDirectLink("https://example.org/files/pytorch_model.bin", { fetchImpl: web.fetchImpl }), /Pickle/);
  await assert.rejects(lookupDirectLink("https://example.org/files/config.json", { fetchImpl: web.fetchImpl }), /\.gguf or \.safetensors/);

  const l = await lookupDirectLink("https://example.org/files/model.safetensors", { fetchImpl: web.fetchImpl, sha256: sha256(st) });
  assert.equal(l.options[0]!.size, st.length);
  assert.deepEqual(l.options[0]!.targets, ["folder"]);
  const dir = await mkdtemp(join(tmpdir(), "halo-link-"));
  const r = await downloadOption(l, l.options[0]!, { kind: "folder", dir }, { fetchImpl: web.fetchImpl });
  assert.equal(r.files[0]!.sha256, sha256(st));
  const wrong = await lookupDirectLink("https://example.org/files/model.safetensors", { fetchImpl: web.fetchImpl, sha256: "0".repeat(64) });
  await assert.rejects(downloadOption(wrong, wrong.options[0]!, { kind: "folder", dir: await mkdtemp(join(tmpdir(), "halo-link-")) }, { fetchImpl: web.fetchImpl }), /SHA-256 you entered/);

  // No expected hash: computed; GGUF installs into Ollama.
  const g = await lookupDirectLink("https://example.org/files/tiny-Q4_K_M.gguf", { fetchImpl: web.fetchImpl });
  const root = await mkdtemp(join(tmpdir(), "halo-linko-"));
  const gr = await downloadOption(g, g.options[0]!, { kind: "ollama", root }, { fetchImpl: web.fetchImpl });
  assert.equal(gr.files[0]!.sha256, sha256(gg));
  assert.equal((await listLocalModels(root)).length, 1);
  // Not really a GGUF: refused by content and deleted.
  const fake = await lookupDirectLink("https://example.org/files/fake.gguf", { fetchImpl: web.fetchImpl });
  const froot = await mkdtemp(join(tmpdir(), "halo-linkf-"));
  await assert.rejects(downloadOption(fake, fake.options[0]!, { kind: "ollama", root: froot }, { fetchImpl: web.fetchImpl }), /not a GGUF/);
  assert.deepEqual(await readdir(froot), []);
});

test("hf cache + folder scan: refs are only moved on a fresh download; plain model folders and missing shards are detected", async () => {
  const { installIntoHfCache } = await import("../src/hfcache.js");
  const { scanRepoFolder } = await import("../src/repos.js");
  const { writeFile, mkdir } = await import("node:fs/promises");
  const cache = await mkdtemp(join(tmpdir(), "halo-hubref-"));
  const src = async (b: Buffer) => {
    const p = join(await mkdtemp(join(tmpdir(), "halo-s-")), "x");
    await writeFile(p, b);
    return p;
  };
  const st = safetensorsBytes();
  const other = "f".repeat(40);
  await installIntoHfCache(cache, "org/M", other, [{ path: "model.safetensors", size: st.length, sha256: sha256(st), lfs: true, src: await src(st) }], { ref: "main" });
  await installIntoHfCache(cache, "org/M", COMMIT, [{ path: "model.safetensors", size: st.length, sha256: sha256(st), lfs: true, src: await src(st) }], { ref: "main" });
  assert.equal(await readFile(join(cache, "models--org--M", "refs", "main"), "utf8"), other, "a peer copy doesn't move main");
  await installIntoHfCache(cache, "org/M", COMMIT, [{ path: "model.safetensors", size: st.length, sha256: sha256(st), lfs: true, src: await src(st) }], { ref: "main", overwriteRef: true });
  assert.equal(await readFile(join(cache, "models--org--M", "refs", "main"), "utf8"), COMMIT);

  // LM Studio-style MLX folder: org/name/config.json + shards, one shard missing from the index.
  const lm = await mkdtemp(join(tmpdir(), "halo-lm-"));
  const d = join(lm, "mlx-community", "Tiny-4bit");
  await mkdir(d, { recursive: true });
  await writeFile(join(d, "config.json"), "{}");
  await writeFile(join(d, "model-00001-of-00002.safetensors"), st);
  await writeFile(join(d, "model.safetensors.index.json"), JSON.stringify({ weight_map: { a: "model-00001-of-00002.safetensors", b: "model-00002-of-00002.safetensors" } }));
  await writeFile(join(d, "train.py"), "print()");
  const scan = await scanRepoFolder(lm);
  assert.equal(scan.models.length, 1);
  assert.equal(scan.models[0]!.name, "mlx-community/Tiny-4bit");
  assert.match(scan.models[0]!.incomplete ?? "", /model-00002-of-00002/);
  assert.deepEqual(scan.models[0]!.refused.map((r) => r.path), ["train.py"]);

  // Mistral's own format: params.json + consolidated-*.safetensors, no config.json (saved by this app with its source note).
  const mi = await mkdtemp(join(tmpdir(), "halo-mistral-"));
  const md = join(mi, "mistralai", "Tiny-Preview");
  await mkdir(md, { recursive: true });
  await writeFile(join(md, "params.json"), "{}");
  await writeFile(join(md, "tekken.json"), "{}");
  await writeFile(join(md, "consolidated-00001-of-00001.safetensors"), st);
  await writeFile(join(md, "consolidated.safetensors.index.json"), JSON.stringify({ weight_map: { a: "consolidated-00001-of-00001.safetensors" } }));
  await writeFile(join(md, ".halo-source.json"), JSON.stringify({ source: "huggingface", repo: "mistralai/Tiny-Preview", revision: COMMIT }));
  const ms = await scanRepoFolder(mi);
  assert.equal(ms.models.length, 1, "a Mistral-format folder is a model");
  assert.equal(ms.models[0]!.name, "mistralai/Tiny-Preview");
  assert.equal(ms.models[0]!.incomplete, undefined);
  assert.deepEqual(ms.models[0]!.files.map((f) => f.path), ["consolidated-00001-of-00001.safetensors", "consolidated.safetensors.index.json", "params.json", "tekken.json"]);

  // A diffusers pipeline saved by this app: one model with its component folders, not one per component.
  const df = await mkdtemp(join(tmpdir(), "halo-diffusers-"));
  const dd = join(df, "stabilityai", "Tiny-Diffusion");
  for (const c of ["text_encoder", "unet", "vae"]) {
    await mkdir(join(dd, c), { recursive: true });
    await writeFile(join(dd, c, "config.json"), "{}");
    await writeFile(join(dd, c, "diffusion_pytorch_model.safetensors"), st);
  }
  await writeFile(join(dd, "model_index.json"), "{}");
  await writeFile(join(dd, ".halo-source.json"), JSON.stringify({ source: "huggingface", repo: "stabilityai/Tiny-Diffusion", revision: COMMIT }));
  const ds = await scanRepoFolder(df);
  assert.equal(ds.models.length, 1, "one model, not one per component");
  assert.equal(ds.models[0]!.name, "stabilityai/Tiny-Diffusion");
  assert.equal(ds.models[0]!.files.length, 7);
  // The same pipeline from elsewhere (no note): model_index.json keeps it together too.
  const { rm } = await import("node:fs/promises");
  await rm(join(dd, ".halo-source.json"));
  const ds2 = await scanRepoFolder(df);
  assert.deepEqual(ds2.models.map((m) => [m.name, m.files.length]), [["stabilityai/Tiny-Diffusion", 7]]);

  // A saved sentence-transformers repo keeps its subfolders (1_Pooling/config.json); weights only in a subfolder are found.
  const sb = await mkdtemp(join(tmpdir(), "halo-subfolders-"));
  const sd = join(sb, "org", "Embed");
  await mkdir(join(sd, "1_Pooling"), { recursive: true });
  await writeFile(join(sd, "config.json"), "{}");
  await writeFile(join(sd, "model.safetensors"), st);
  await writeFile(join(sd, "1_Pooling", "config.json"), "{}");
  await writeFile(join(sd, ".halo-source.json"), JSON.stringify({ source: "huggingface", repo: "org/Embed", revision: COMMIT }));
  const cw = join(sb, "Comfy-Org", "Split");
  await mkdir(join(cw, "split_files", "vae"), { recursive: true });
  await writeFile(join(cw, "split_files", "vae", "vae.safetensors"), st);
  await writeFile(join(cw, ".halo-source.json"), JSON.stringify({ source: "huggingface", repo: "Comfy-Org/Split", revision: COMMIT }));
  const ss = await scanRepoFolder(sb);
  assert.deepEqual(ss.models.map((m) => [m.name, m.files.map((f) => f.path)]).sort(), [
    ["Comfy-Org/Split", ["split_files/vae/vae.safetensors"]],
    ["org/Embed", ["1_Pooling/config.json", "config.json", "model.safetensors"]],
  ]);
  // A folder that isn't a saved repo still keeps to its own files: a folder of models isn't one model.
  const lm2 = await mkdtemp(join(tmpdir(), "halo-lm2-"));
  await mkdir(join(lm2, "org", "Outer", "inner"), { recursive: true });
  await writeFile(join(lm2, "org", "Outer", "config.json"), "{}");
  await writeFile(join(lm2, "org", "Outer", "model.safetensors"), st);
  await writeFile(join(lm2, "org", "Outer", "inner", "model.safetensors"), st);
  assert.deepEqual((await scanRepoFolder(lm2)).models.map((m) => m.files.map((f) => f.path)), [["config.json", "model.safetensors"]]);
});

test("hf: a gated repo listed without a token (fingerprints masked) asks for a token instead of offering nothing", async () => {
  const repo = "org/Gated-Masked";
  const hf = router((url) => {
    if (url === `https://huggingface.co/api/models/${repo}/revision/main`) return json({ id: repo, sha: COMMIT });
    if (url === `https://huggingface.co/api/models/${repo}/tree/${COMMIT}?recursive=true`) {
      return json([
        { type: "file", path: "config.json", oid: "3".repeat(40), size: 10 },
        { type: "file", path: "model.safetensors", oid: "5".repeat(40), size: 134, lfs: { oid: "**********", size: 2_000_000, pointerSize: 134 } },
      ]);
    }
    return undefined;
  });
  await assert.rejects(lookupHuggingFace(repo, { fetchImpl: hf.fetchImpl, hfToken: "" }), /token/);
});

test("Hugging Face search estimates a size from the parameter counts", async () => {
  const { estimateSize, Q4_BITS_PER_PARAM } = await import("../src/sources/hfsearch.js");
  const [gguf, st, none] = parseHfSearch([
    { id: "org/Model-GGUF", tags: ["gguf"], gguf: { total: 8_000_000_000 } },
    { id: "org/Model", tags: ["safetensors"], safetensors: { total: 3_000_000_000, parameters: { BF16: 2_000_000_000, F32: 1_000_000_000 } } },
    { id: "org/Other", tags: [] },
  ]);
  assert.equal(gguf!.params, 8_000_000_000);
  assert.equal(gguf!.sizeBasis, "q4");
  assert.equal(gguf!.sizeBytes, Math.round((8_000_000_000 * Q4_BITS_PER_PARAM) / 8));
  assert.equal(st!.sizeBasis, "weights");
  assert.equal(st!.sizeBytes, 2_000_000_000 * 2 + 1_000_000_000 * 4);
  assert.deepEqual([none!.params, none!.sizeBytes, none!.sizeBasis], [null, null, null]);
  assert.deepEqual(estimateSize({ gguf: { total: -1 } }, ["gguf"]), { params: null, sizeBytes: null, sizeBasis: null });
  // A projector-sized GGUF count is ignored; the safetensors filter prefers the safetensors size.
  assert.equal(estimateSize({ gguf: { total: 26_000_000 } }, ["gguf"]).sizeBytes, null);
  const both = { gguf: { total: 8_000_000_000 }, safetensors: { total: 8_000_000_000, parameters: { BF16: 8_000_000_000 } } };
  assert.equal(estimateSize(both, ["gguf", "safetensors"], "safetensors").sizeBasis, "weights");
  assert.equal(estimateSize(both, ["gguf", "safetensors"]).sizeBasis, "q4");
});
