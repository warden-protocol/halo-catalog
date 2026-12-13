import { createHash } from "node:crypto";
import { toUtf8Bytes, Wallet } from "ethers";
import { canonicalHash } from "../src/hash.js";
import { Indexer, type IndexerConfig } from "../src/indexer/index.js";
import { computeFilesId, signManifest, type ModelManifestBody, type SignedManifest } from "../src/manifest.js";
import { registryInterface } from "../src/registry.js";

/** A fake chain and an indexer wired to it, for tests that need exact control over logs and blocks (no network, no anvil). */

export const REGISTRY = "0x00000000000000000000000000000000000000AA";
export const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const MODEL = "application/vnd.ollama.image.model";

export type Loose = Record<string, unknown>;

export type AnyWallet = ReturnType<typeof Wallet.createRandom> | Wallet;

export async function filesManifest(w: AnyWallet, o: { name: string; license?: unknown; files?: Loose[]; upstream?: unknown; extra?: Loose; omit?: string[] }): Promise<SignedManifest> {
  const files = (o.files ?? [{ path: "model.gguf", size: 1000, sha256: sha(o.name) }]).map((f) => ({ mediaType: MODEL, ...f }));
  let filesId: string;
  try {
    filesId = computeFilesId(files as never);
  } catch {
    filesId = `0x${sha("x")}`;
  }
  const body: Loose = {
    // Version 2 when it carries a version 2 field (a hybrid torrent reference, a licence text by hash).
    version: o.extra?.licenseFile !== undefined || files.some((f) => { const t = (f as Loose).torrent as Loose | undefined; return !!t && typeof t === "object" && (t.piecesRoot !== undefined || t.infohashV2 !== undefined); }) ? 2 : 1,
    kind: "files",
    name: o.name,
    format: "gguf",
    license: o.license ?? "MIT",
    ...(o.upstream ? { upstream: o.upstream } : {}),
    files,
    filesId,
    createdAt: 1765500000,
    publisher: w.address,
    ...(o.extra ?? {}),
  };
  for (const k of o.omit ?? []) delete body[k];
  try {
    return await signManifest(body as unknown as ModelManifestBody, w);
  } catch {
    // A shape that can't even be signed: it must be refused before the signature is looked at.
    return { body: body as unknown as ModelManifestBody, manifestHash: canonicalHash(body), signature: `0x${"1b".repeat(65)}` };
  }
}

/** A fake chain: logs the registry "emitted", served through the same getLogs path sync() uses. */
export class FakeChain {
  head = 100;
  logs: Array<Record<string, unknown> & { blockNumber: number }> = [];
  publish(m: { manifestHash: string; body: { filesId: string } }, block: number, raw?: string) {
    const enc = registryInterface.encodeEventLog("Published", [m.body.filesId, m.manifestHash, "0x00000000000000000000000000000000000000b0", toUtf8Bytes(raw ?? JSON.stringify(m))]);
    this.logs.push({ address: REGISTRY, topics: enc.topics, data: enc.data, blockNumber: block, transactionHash: "0x" + sha("tx" + this.logs.length), index: this.logs.length, blockHash: "0x" + "0".repeat(64), transactionIndex: 0, removed: false });
  }
  /** The "safe" / "finalized" blocks, when this chain's RPC serves those tags (null: it answers nothing for them). */
  tags: { safe?: number; finalized?: number } | null = null;
  /** Seconds between blocks (block timestamps follow it). */
  blockSeconds = 1;
  sent: string[] = [];
  provider() {
    const header = (n: number) => ({ number: "0x" + n.toString(16), timestamp: "0x" + Math.floor(1765500000 + n * this.blockSeconds).toString(16) });
    return {
      send: async (m: string, p: unknown[] = []) => {
        this.sent.push(`${m}:${String(p[0] ?? "")}`);
        if (m === "eth_blockNumber") return "0x" + this.head.toString(16);
        if (m === "eth_getBlockByNumber") {
          const tag = p[0] as string;
          if (tag === "latest") return header(this.head);
          if (tag === "safe" || tag === "finalized") {
            if (!this.tags) throw new Error("the method eth_getBlockByNumber does not support that tag");
            const n = this.tags[tag];
            return n === undefined ? null : header(n);
          }
        }
        return null;
      },
      getLogs: async (f: { fromBlock: number; toBlock: number }) => this.logs.filter((l) => l.blockNumber >= f.fromBlock && l.blockNumber <= f.toBlock),
      getBlock: async (b: number) => ({ number: b, timestamp: Math.floor(1765500000 + b * this.blockSeconds) }),
      destroy() {},
    };
  }
}

export function makeIndexer(chain: FakeChain, cfg: Partial<IndexerConfig> = {}): Indexer & { logs: string[] } {
  const logs: string[] = [];
  const ix = new Indexer({ rpcUrl: "http://unused", registry: REGISTRY, fromBlock: 0, dbPath: ":memory:", port: 0, host: "127.0.0.1", pollMs: 1000, challengeIntervalMs: 0, confirmations: 0, finality: "latest", log: (m: string) => logs.push(m), ...cfg }) as Indexer & { logs: string[] };
  (ix as unknown as { provider: unknown }).provider = chain.provider();
  ix.logs = logs;
  return ix;
}

