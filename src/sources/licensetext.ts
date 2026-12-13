import { createHash } from "node:crypto";
import { fetchFollow } from "../download.js";
import { HF_ORIGIN, hfAuthHeaders } from "../hf.js";
import { licensePathsFirst } from "../license.js";
import { MAX_LICENSE_FILE_BYTES, type LicenseFileRef, type UpstreamInfo } from "../manifest.js";
import { MEDIA_MANIFEST_V2, parseOllamaManifest } from "../ollama.js";
import { listModelScopeFiles } from "./modelscope.js";
import { ollamaManifestUrlFor } from "./ollama.js";

/**
 * The licence text a source publishes next to a model, pinned by SHA-256: the repo's LICENSE file
 * at the pinned commit (Hugging Face, ModelScope), or the licence layer of an Ollama library
 * release. A listing of plain GGUF files carries no licence text of its own, so this is what its
 * manifest can point at. Returns null when the source has none, isn't pinned, or can't be read:
 * a listing then simply pins no text. Never a guess.
 */
export async function sourceLicenseFile(up: UpstreamInfo, opts: { fetchImpl?: typeof fetch; hfToken?: string; timeoutMs?: number } = {}): Promise<(LicenseFileRef & { path: string }) | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  try {
    if (up.source === "huggingface") {
      if (!/^[\w.-]+\/[\w.-]+$/.test(up.repo) || !/^[0-9a-f]{40}$/.test(up.revision)) return null;
      const headers = { accept: "application/json", ...hfAuthHeaders(opts.hfToken) };
      const res = await fetchImpl(`${HF_ORIGIN}/api/models/${up.repo}/revision/${up.revision}`, { headers, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }
      const siblings = ((await res.json()) as { siblings?: Array<{ rfilename?: unknown }> }).siblings ?? [];
      const path = licensePathsFirst(siblings.map((s) => s?.rfilename).filter((n): n is string => typeof n === "string"))[0];
      if (!path) return null;
      const file = await fetchFollow(`${HF_ORIGIN}/${up.repo}/resolve/${up.revision}/${encodeURIComponent(path)}`, { headers: hfAuthHeaders(opts.hfToken), signal: AbortSignal.timeout(timeoutMs) }, fetchImpl);
      if (!file.ok || !file.body) return null;
      const h = createHash("sha256");
      let size = 0;
      const reader = file.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_LICENSE_FILE_BYTES) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        h.update(value);
      }
      return size > 0 ? { sha256: h.digest("hex"), size, path } : null;
    }
    if (up.source === "modelscope") {
      const files = (await listModelScopeFiles(up.repo, up.revision, fetchImpl, AbortSignal.timeout(timeoutMs))).filter((f) => f.Type === "blob" && typeof f.Path === "string" && typeof f.Sha256 === "string");
      const path = licensePathsFirst(files.map((f) => f.Path!))[0];
      const f = files.find((x) => x.Path === path);
      if (!f || !/^[0-9a-f]{64}$/i.test(f.Sha256!) || typeof f.Size !== "number" || f.Size <= 0 || f.Size > MAX_LICENSE_FILE_BYTES) return null;
      return { sha256: f.Sha256!.toLowerCase(), size: f.Size, path: path! };
    }
    if (up.source === "ollama") {
      if (!up.manifestDigest) return null;
      const res = await fetchImpl(ollamaManifestUrlFor(up.repo, up.revision), { headers: { accept: MEDIA_MANIFEST_V2 }, signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return null;
      }
      const raw = await res.text();
      // Only the release the listing pins: a tag that has moved on says nothing about it.
      if (raw.length > 1024 * 1024 || `sha256:${createHash("sha256").update(raw).digest("hex")}` !== up.manifestDigest) return null;
      const layer = parseOllamaManifest(raw).layers.find((l) => l.mediaType === "application/vnd.ollama.image.license" && l.size > 0 && l.size <= MAX_LICENSE_FILE_BYTES);
      return layer ? { sha256: layer.digest.replace(/^sha256:/, ""), size: layer.size, path: "the licence layer" } : null;
    }
  } catch {
    // Unreachable or unreadable: pin nothing.
  }
  return null;
}
