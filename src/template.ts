import net from "node:net";
import Wire from "bittorrent-protocol";
import { newPeerId, parseEndpoint } from "./challenge.js";
import { fetchFollow, type FetchImpl } from "./download.js";
import { GgufTruncatedError, parseGgufBuffer, readGgufInfo } from "./gguf.js";
import type { PrefixFetcher } from "./ggufcheck.js";
import { hfAuthHeaders, HF_ORIGIN, hfResolveUrl, listHfTree } from "./hf.js";
import { upstreamLabel, upstreamOf, type ModelManifestBody } from "./manifest.js";
import { DEFAULT_HOST, MEDIA_MANIFEST_V2, MEDIA_MODEL, parseModelName, parseOllamaManifest } from "./ollama.js";
import { listModelScopeFiles, modelScopeResolveUrl } from "./sources/modelscope.js";
import { ollamaBlobUrl, ollamaManifestUrl } from "./sources/ollama.js";
import { pieceHash } from "./merkle.js";
import { BLOCK_LENGTH, pieceSize, sha1Hex, type TorrentInfo } from "./torrent.js";

/**
 * The chat template inside a GGUF (tokenizer.chat_template) decides how prompts are laid out,
 * and a modified one can change a model's behaviour without touching its weights' names. The
 * app shows it read-only, and when the upstream release is known, compares the two.
 *
 * Only the header is read, never the weights: from the local file, from the first pieces of
 * the torrent (each checked against its SHA-1 from the torrent, whose infohash is signed), or
 * from the upstream with an HTTP range request.
 */

/** A header bigger than this isn't worth fetching just to show a template. */
export const TEMPLATE_MAX_HEADER = 48 * 1024 * 1024;

export async function templateFromFile(path: string): Promise<string | null> {
  return (await readGgufInfo(path)).chatTemplate;
}

/** Read the header from a growing prefix: 2 MiB, then 8, 32, 48. */
async function templateFromPrefix(size: number, fetchPrefix: (bytes: number) => Promise<Buffer>): Promise<string | null> {
  let buf: Buffer = Buffer.alloc(0);
  for (const want of [2, 8, 32, 48].map((m) => Math.min(size, m * 1024 * 1024))) {
    if (want <= buf.length) continue;
    buf = await fetchPrefix(want);
    try {
      return (await parseGgufBuffer(buf, size)).chatTemplate;
    } catch (err) {
      if (!(err instanceof GgufTruncatedError)) throw err;
      if (want >= size) throw err;
    }
  }
  throw new Error("the GGUF header is too large to read just for its template");
}

/** The template of a remote GGUF, via HTTP range requests (the token, if any, only goes to its origin). */
export async function templateFromUrl(url: string, size: number, opts: { fetchImpl?: FetchImpl; headers?: Record<string, string>; authOrigin?: string; timeoutMs?: number } = {}): Promise<string | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  return templateFromPrefix(size, async (bytes) => {
    const res = await fetchFollow(url, { headers: { ...opts.headers, range: `bytes=0-${bytes - 1}` }, authOrigin: opts.authOrigin, signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) }, fetchImpl);
    if (res.status !== 206 && res.status !== 200) throw new Error(`the upstream answered ${res.status}`);
    // A server that ignores Range sends everything: read only what we asked for.
    const reader = res.body!.getReader();
    const chunks: Buffer[] = [];
    let n = 0;
    while (n < bytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      n += value.length;
    }
    await reader.cancel().catch(() => undefined);
    return Buffer.concat(chunks).subarray(0, bytes);
  });
}

/** Fetch whole pieces from one peer over the BitTorrent wire, each checked against its SHA-1. */
export function fetchPieces(endpoint: string, info: TorrentInfo, indices: number[], timeoutMs = 30_000): Promise<Buffer[]> {
  const { host, port } = parseEndpoint(endpoint);
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = net.connect({ host, port });
    const wire: any = new Wire("tcpOutgoing");
    const out: Buffer[] = [];
    const finish = (err: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        wire.destroy();
      } catch {
        /* ignore */
      }
      socket.destroy();
      if (err) reject(err);
      else resolve(out);
    };
    const timer = setTimeout(() => finish(new Error("timed out reading from the peer")), timeoutMs);
    let started = false;
    const next = (k: number) => {
      if (k === indices.length) return finish(null);
      const index = indices[k]!;
      const length = pieceSize(info, index);
      const blocks: Buffer[] = [];
      let got = 0;
      const n = Math.ceil(length / BLOCK_LENGTH);
      for (let b = 0; b < n; b++) {
        const len = Math.min(BLOCK_LENGTH, length - b * BLOCK_LENGTH);
        wire.request(index, b * BLOCK_LENGTH, len, (err: Error | null, buf: Uint8Array | null) => {
          if (settled) return;
          if (err || !buf || buf.length !== len) return finish(new Error(`the peer didn't send piece ${index}`));
          blocks[b] = Buffer.from(buf);
          if (++got === n) {
            const piece = Buffer.concat(blocks, length);
            // A hybrid torrent's piece is checked against its SHA-256 tree, an older one against its SHA-1 hash.
            const good = info.v2
              ? pieceHash(piece, info.pieceLength, info.pieces.length === 1).toString("hex") === String(info.v2.pieceLayer[index]).toLowerCase()
              : sha1Hex(piece) === String(info.pieces[index]).toLowerCase();
            if (!good) return finish(new Error(`piece ${index} doesn't match the torrent`));
            out.push(piece);
            next(k + 1);
          }
        });
      }
    };
    socket.on("error", (e) => finish(e));
    socket.on("close", () => finish(new Error("the peer closed the connection")));
    wire.on("error", (e: Error) => finish(e));
    wire.on("handshake", (got: string) => {
      if (got.toLowerCase() !== info.infohash) return finish(new Error("the peer answered for another torrent"));
      wire.interested();
    });
    wire.on("unchoke", () => {
      if (started) return;
      started = true;
      next(0);
    });
    socket.on("connect", () => {
      socket.pipe(wire).pipe(socket);
      wire.handshake(info.infohash, newPeerId(), {});
    });
  });
}

/** The template of a shared GGUF, from the first pieces of its torrent, trying each peer in turn. */
export async function templateFromPeers(endpoints: string[], info: TorrentInfo, opts: { timeoutMs?: number } = {}): Promise<string | null> {
  const errors: string[] = [];
  for (const ep of endpoints.slice(0, 4)) {
    try {
      const cache: Buffer[] = [];
      return await templateFromPrefix(info.length, async (bytes) => {
        const need = Math.min(info.pieces.length, Math.ceil(bytes / info.pieceLength));
        if (need > cache.length) {
          const more = await fetchPieces(ep, info, Array.from({ length: need - cache.length }, (_, i) => cache.length + i), opts.timeoutMs);
          cache.push(...more);
        }
        return Buffer.concat(cache).subarray(0, bytes);
      });
    } catch (err) {
      errors.push((err as Error).message);
    }
  }
  throw new Error(errors.length ? `couldn't read it from anyone sharing it (${errors[0]})` : "nobody is sharing it right now");
}

/**
 * A prefix reader over the first pieces of a shared file, from the first peer that answers
 * (each piece checked against its SHA-1 from the torrent, whose infohash is signed).
 */
export function peerPrefix(endpoints: string[], info: TorrentInfo, opts: { timeoutMs?: number } = {}): PrefixFetcher {
  const cache: Buffer[] = [];
  return async (bytes) => {
    const want = Math.min(bytes, info.length);
    const need = Math.min(info.pieces.length, Math.ceil(want / info.pieceLength));
    let lastError: Error | null = null;
    for (const ep of endpoints.slice(0, 4)) {
      if (cache.length >= need) break;
      try {
        cache.push(...(await fetchPieces(ep, info, Array.from({ length: need - cache.length }, (_, i) => cache.length + i), opts.timeoutMs ?? 20_000)));
      } catch (err) {
        lastError = err as Error;
      }
    }
    if (cache.length < need) throw lastError ?? new Error("nobody is sharing it right now");
    return Buffer.concat(cache).subarray(0, want);
  };
}

/**
 * Where the upstream's own GGUF is, for comparing templates: for plain GGUF files, the file of
 * the same name at the signed commit (Hugging Face or ModelScope); for an Ollama library model,
 * the library's current weights. Null when there's nothing to compare with.
 */
export async function upstreamGgufUrl(
  body: ModelManifestBody,
  opts: { fetchImpl?: FetchImpl; hfToken?: string; timeoutMs?: number } = {},
): Promise<{ url: string; size: number; headers?: Record<string, string>; authOrigin?: string; label: string } | null> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 20_000);
  const up = upstreamOf(body);
  const weights = body.files.find((f) => f.mediaType === MEDIA_MODEL);
  if (up?.source === "ollama") {
    // The library's own weights layer, at the tag the manifest names.
    const [namespace, model] = up.repo.split("/") as [string, string];
    const res = await fetchImpl(ollamaManifestUrl({ host: DEFAULT_HOST, namespace, model, tag: up.revision }), { headers: { accept: MEDIA_MANIFEST_V2 }, signal });
    if (!res.ok) return null;
    const m = parseOllamaManifest(await res.text());
    const layer = m.layers.find((l) => l.mediaType === MEDIA_MODEL);
    if (!layer) return null;
    return { url: ollamaBlobUrl({ namespace, model }, layer.digest.slice(7)), size: layer.size, label: upstreamLabel(up) };
  }
  if (up && weights && body.kind !== "repo") {
    const name = weights.path.split("/").pop()!;
    if (up.source === "huggingface") {
      const { entries } = await listHfTree({ repo: up.repo, revision: up.revision }, fetchImpl, signal, opts.hfToken);
      const hit = entries.find((e) => e.type === "file" && e.path.split("/").pop() === name);
      if (!hit) return null;
      return { url: hfResolveUrl(up.repo, up.revision, hit.path), size: hit.lfs?.size ?? hit.size ?? 0, headers: hfAuthHeaders(opts.hfToken), authOrigin: HF_ORIGIN, label: `${up.repo} @ ${up.revision.slice(0, 7)}` };
    }
    const files = await listModelScopeFiles(up.repo, up.revision, fetchImpl, signal);
    const hit = files.find((f) => f.Type === "blob" && f.Path?.split("/").pop() === name);
    if (!hit?.Path || typeof hit.Size !== "number") return null;
    return { url: modelScopeResolveUrl(up.repo, up.revision, hit.Path), size: hit.Size, label: `ModelScope ${up.repo} @ ${up.revision.slice(0, 7)}` };
  }
  if (body.kind === "ollama" && !up) {
    const ref = parseModelName(body.name);
    if (ref.host !== DEFAULT_HOST) return null;
    const res = await fetchImpl(ollamaManifestUrl(ref), { headers: { accept: MEDIA_MANIFEST_V2 }, signal });
    if (!res.ok) return null;
    const m = parseOllamaManifest(await res.text());
    const layer = m.layers.find((l) => l.mediaType === MEDIA_MODEL);
    if (!layer) return null;
    return { url: ollamaBlobUrl(ref, layer.digest.slice(7)), size: layer.size, label: `the Ollama library (${body.name})` };
  }
  return null;
}
