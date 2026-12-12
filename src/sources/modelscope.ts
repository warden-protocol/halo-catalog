import type { FetchImpl } from "../download.js";
import { ggufFilesFromTree, hfModelsFromFiles, type TreeEntry } from "../hf.js";
import { ggufOptions, missingShards, snapshotFilesFromTree, snapshotOption } from "./huggingface.js";
import type { LookupOptions, SourceListing } from "./types.js";

/**
 * ModelScope (modelscope.cn), Hugging Face-like. Checked against the live API:
 *   GET /api/v1/models/<org>/<name>/revisions
 *       → Data.RevisionMap.Branches[] / Tags[] of { Revision, Sha }   (default branch "master")
 *   GET /api/v1/models/<org>/<name>/repo/files?Revision=<sha>&Recursive=true
 *       → Data.Files[] of { Path, Size, Sha256, IsLFS, Type: "blob" | "tree" }
 *   GET /models/<org>/<name>/resolve/<sha>/<path>   (file bytes; LFS files redirect to a CDN)
 * Every file, LFS or not, comes with its SHA-256, and listing at a commit sha pins it.
 */

export const MODELSCOPE_ORIGIN = "https://www.modelscope.cn";
const REPO = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;
const COMMIT = /^[0-9a-f]{40}$/;

export interface ModelScopeRef {
  repo: string;
  revision: string; // default "master"
}

/** Accept "org/name", "org/name@rev", "modelscope:org/name" and modelscope.cn links. */
export function parseModelScopeRef(input: string): ModelScopeRef {
  let s = input.trim().replace(/^modelscope:/i, "");
  s = s.replace(/^https?:\/\//i, "").replace(/^(www\.)?modelscope\.(cn|ai)\/(models\/)?/i, "");
  s = s.replace(/[?#].*$/, "").replace(/\/+$/, "");
  let revision = "master";
  const at = s.indexOf("@");
  if (at > 0) {
    revision = s.slice(at + 1) || "master";
    s = s.slice(0, at);
  }
  const parts = s.split("/");
  if (parts.length >= 4 && (parts[2] === "resolve" || parts[2] === "file" || parts[2] === "tree")) revision = decodeURIComponent(parts[3]!);
  s = parts.slice(0, 2).join("/");
  if (parts.length > 2 && !["resolve", "file", "tree", "files", "summary", "feedback"].includes(parts[2]!)) throw new Error("Paste a ModelScope model like org/model-name, or its modelscope.cn link.");
  if (!REPO.test(s)) throw new Error("That doesn't look like a ModelScope model name (org/model-name).");
  if (!/^[\w.\-/]{1,200}$/.test(revision) || revision.includes("..")) throw new Error("That revision name isn't valid.");
  return { repo: s, revision };
}

export function modelScopeResolveUrl(repo: string, revision: string, path: string): string {
  return `${MODELSCOPE_ORIGIN}/models/${repo}/resolve/${revision}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** ModelScope answered that the model or revision isn't there (or isn't public any more). */
export class ModelScopeGone extends Error {}

interface MsEnvelope<T> {
  Code?: number;
  Success?: boolean;
  Message?: string;
  Data?: T;
}

async function msJson<T>(url: string, fetchImpl: FetchImpl, signal?: AbortSignal): Promise<T> {
  const res = await fetchImpl(url, { headers: { accept: "application/json" }, signal: signal ?? AbortSignal.timeout(20_000) });
  if (res.status === 404) throw new ModelScopeGone("ModelScope doesn't have that model or revision.");
  if (res.status === 401 || res.status === 403) throw new ModelScopeGone("This ModelScope model needs a login, which isn't supported.");
  if (!res.ok) throw new Error(`ModelScope answered ${res.status}.`);
  const body = (await res.json()) as MsEnvelope<T>;
  if (body.Success === false || (body.Code !== undefined && body.Code !== 200) || body.Data === undefined) throw new Error(body.Message ? `ModelScope: ${body.Message}` : "Unexpected answer from ModelScope.");
  return body.Data;
}

interface MsRevision {
  Revision?: string;
  Sha?: string;
  CommitId?: string;
}

/** Resolve a branch or tag to its commit sha (a 40-hex revision is used as is). */
export async function resolveModelScopeRevision(ref: ModelScopeRef, fetchImpl: FetchImpl = fetch, signal?: AbortSignal): Promise<string> {
  if (COMMIT.test(ref.revision)) return ref.revision;
  const data = await msJson<{ RevisionMap?: { Branches?: MsRevision[]; Tags?: MsRevision[] } }>(`${MODELSCOPE_ORIGIN}/api/v1/models/${ref.repo}/revisions`, fetchImpl, signal);
  const all = [...(data.RevisionMap?.Branches ?? []), ...(data.RevisionMap?.Tags ?? [])];
  const hit = all.find((r) => r.Revision === ref.revision);
  const sha = (hit?.Sha ?? hit?.CommitId ?? "").toLowerCase();
  if (!hit) throw new Error(`ModelScope has no branch or tag named ${ref.revision}.`);
  if (!COMMIT.test(sha)) throw new Error("ModelScope didn't say which version that is.");
  return sha;
}

export interface MsFile {
  Path?: string;
  Name?: string;
  Size?: number;
  Sha256?: string;
  IsLFS?: boolean;
  Type?: string;
}

/** ModelScope files as Hugging Face-style tree entries (sha256 as lfs.oid for every file). */
export function treeFromModelScope(files: MsFile[]): TreeEntry[] {
  const out: TreeEntry[] = [];
  for (const f of files) {
    if (f?.Type !== "blob" || typeof f.Path !== "string" || typeof f.Size !== "number") continue;
    const sha = typeof f.Sha256 === "string" ? f.Sha256.toLowerCase() : "";
    out.push({ type: "file", path: f.Path, size: f.Size, ...(/^[0-9a-f]{64}$/.test(sha) ? { lfs: { oid: sha, size: f.Size } } : {}) });
  }
  return out;
}

export async function listModelScopeFiles(repo: string, sha: string, fetchImpl: FetchImpl = fetch, signal?: AbortSignal): Promise<MsFile[]> {
  const data = await msJson<{ Files?: MsFile[] }>(`${MODELSCOPE_ORIGIN}/api/v1/models/${repo}/repo/files?Revision=${sha}&Recursive=true`, fetchImpl, signal);
  if (!Array.isArray(data.Files)) throw new Error("Unexpected answer from ModelScope.");
  return data.Files;
}

/** List a ModelScope repo: GGUF variants and/or a whole-repo snapshot, pinned to a commit. */
export async function lookupModelScope(input: string | ModelScopeRef, opts: LookupOptions = {}): Promise<SourceListing> {
  const ref = typeof input === "string" ? parseModelScopeRef(input) : input;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sha = await resolveModelScopeRevision(ref, fetchImpl, opts.signal);
  const raw = await listModelScopeFiles(ref.repo, sha, fetchImpl, opts.signal);
  const entries = treeFromModelScope(raw);
  const urlFor = (p: string) => modelScopeResolveUrl(ref.repo, sha, p);
  const { files, refused } = snapshotFilesFromTree(ref.repo, sha, entries, opts);
  for (const f of files) {
    f.url = urlFor(f.path);
    f.lfs = raw.find((r) => r.Path === f.path)?.IsLFS === true;
  }
  const indexes: Array<{ path: string; json: unknown }> = [];
  for (const f of files.filter((x) => x.path.endsWith(".safetensors.index.json"))) {
    const res = await fetchImpl(f.url, { signal: opts.signal ?? AbortSignal.timeout(20_000) }).catch(() => null);
    if (res?.ok) indexes.push({ path: f.path, json: await res.json().catch(() => null) });
  }
  // The Hugging Face cache is keyed by Hugging Face repo and commit, so ModelScope models go to Ollama or a folder.
  const found = snapshotOption(files, missingShards(files.map((f) => f.path), indexes));
  const snap = found ? { ...found, targets: ["folder" as const] } : null;
  const gguf = hfModelsFromFiles(ref.repo, ggufFilesFromTree(entries));
  const ggufListing = { repo: ref.repo, revision: ref.revision, commit: sha, models: gguf.models, incomplete: gguf.incomplete, incompleteModels: gguf.incompleteModels, upstream: { hub: "modelscope" as const, repo: ref.repo, commit: sha } };
  const variants = ggufOptions(ggufListing, urlFor).map((o) => ({ ...o, installName: o.installName.replace(/^hf\.co\//, "modelscope.cn/"), targets: o.targets.filter((t) => t !== "hf-cache") }));
  return {
    source: "modelscope",
    repo: ref.repo,
    revision: ref.revision,
    pinned: sha,
    options: [...(snap ? [snap] : []), ...variants],
    refused,
    incomplete: gguf.incomplete,
    ggufUpstream: ggufListing.upstream,
    repoUpstream: { source: "modelscope", repo: ref.repo, revision: sha, ...(ref.revision !== sha ? { ref: ref.revision } : {}) },
  };
}

/** The licence a ModelScope model card states (Data.License, e.g. "apache-2.0"), or null. */
export async function modelScopeLicense(repo: string, fetchImpl: FetchImpl = fetch, signal?: AbortSignal): Promise<string | null> {
  const data = await msJson<{ License?: unknown }>(`${MODELSCOPE_ORIGIN}/api/v1/models/${repo}`, fetchImpl, signal);
  return typeof data.License === "string" && data.License.trim() ? data.License.trim().slice(0, 100) : null;
}
