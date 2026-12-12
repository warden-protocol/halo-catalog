import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { getAddress, toUtf8Bytes, verifyMessage, type Provider } from "ethers";
import type { IndexerDb } from "./indexer/db.js";
import { registryInterface, type RegistryEvent } from "./registry.js";

/**
 * Catalog snapshots: every registry event an indexer holds up to a block, as JSON lines, so a
 * new indexer can start without an RPC that serves the whole history.
 *
 *   line 1      { type: "halo-models/catalog-snapshot", version: 1, chainId, registry, fromBlock,
 *                 toBlock, events, fingerprint, createdAt }
 *   lines 2..n  { kind: "published", blockNumber, logIndex, txHash, sender, filesId, manifestHash, manifest }
 *               { kind: "attested",  blockNumber, txHash, filesId, manifestHash, attester }
 *   last line   (optional) { type: "halo-models/snapshot-signature", sha256, signer, signature }
 *
 * `manifest` is the event's payload as text: the signed manifest or revocation exactly as it was
 * published. `sha256` is the SHA-256 of every byte before the signature line (the "snapshot
 * hash" the export prints); the signature is EIP-191 over "halo-models catalog snapshot\n<sha256>".
 *
 * What a snapshot proves, and what it doesn't (see importSnapshot in the indexer):
 *   - Manifests and revocations are self-verifying: each carries its publisher's signature, and
 *     the importer checks them exactly as it checks events read from the chain. A snapshot can't
 *     forge or alter one.
 *   - Vouches (Attested events), block positions and transaction hashes are NOT signed by anyone.
 *     The importer checks each against its transaction receipt when the RPC still has it (most
 *     nodes keep receipts long after they stop serving old logs), and refuses the snapshot on
 *     any mismatch.
 *   - Completeness can't be seen from the file: a snapshot could leave events out. The header's
 *     fingerprint must equal the one the importer computes, and should be compared with what
 *     other indexers publish for the same block (GET /fingerprint?block=<toBlock>,
 *     `indexer --snapshot-peer <url>`). The signature only says who made the file.
 *   - After the import the indexer continues from the chain itself at toBlock + 1.
 */

export const SNAPSHOT_TYPE = "halo-models/catalog-snapshot";
export const SNAPSHOT_SIGNATURE_TYPE = "halo-models/snapshot-signature";
export const MAX_SNAPSHOT_BYTES = 512 * 1024 * 1024;

export interface SnapshotHeader {
  type: typeof SNAPSHOT_TYPE;
  version: 1;
  chainId: number;
  registry: string;
  fromBlock: number;
  toBlock: number;
  events: number;
  fingerprint: string;
  createdAt: number;
}

export type SnapshotEvent =
  | { kind: "published"; blockNumber: number; logIndex: number; txHash: string | null; sender: string; filesId: string; manifestHash: string; manifest: string }
  | { kind: "attested"; blockNumber: number; txHash: string | null; filesId: string; manifestHash: string; attester: string };

export interface Snapshot {
  header: SnapshotHeader;
  events: SnapshotEvent[];
  /** SHA-256 (hex) of the header and event lines. */
  sha256: string;
  /** Who signed it, when a valid signature line is present. */
  signer: string | null;
}

export function snapshotMessage(sha256: string): string {
  return `halo-models catalog snapshot\n${sha256}`;
}

/** The snapshot lines (header first) for everything `db` holds up to `toBlock`. Deterministic for a given database and block. */
export function* snapshotLines(db: IndexerDb, meta: { chainId: number; registry: string; fromBlock: number; toBlock: number; createdAt: number }): Generator<string> {
  const raw = db.db;
  const published = raw
    .prepare(
      `SELECT block_number, log_index, tx_hash, sender, files_id, manifest_hash, publisher, json FROM manifests WHERE block_number <= ?
       UNION ALL SELECT block_number, log_index, tx_hash, sender, files_id, manifest_hash, publisher, json FROM revocations WHERE block_number <= ?
       ORDER BY block_number, log_index`,
    )
    .all(meta.toBlock, meta.toBlock) as Array<{ block_number: number; log_index: number; tx_hash: string | null; sender: string | null; files_id: string; manifest_hash: string; publisher: string; json: string }>;
  // A publisher's own vouch is implied by its Published event; only separate Attested events are exported.
  const attested = raw
    .prepare(
      `SELECT a.block_number, a.tx_hash, a.files_id, a.manifest_hash, a.attester FROM attestations a
       LEFT JOIN manifests m ON m.manifest_hash = a.manifest_hash AND m.files_id = a.files_id
       WHERE a.block_number <= ? AND NOT (m.publisher IS NOT NULL AND m.publisher = a.attester AND m.block_number = a.block_number)
       ORDER BY a.block_number, a.files_id, a.manifest_hash, a.attester`,
    )
    .all(meta.toBlock) as Array<{ block_number: number; tx_hash: string | null; files_id: string; manifest_hash: string; attester: string }>;
  const header: SnapshotHeader = {
    type: SNAPSHOT_TYPE,
    version: 1,
    chainId: meta.chainId,
    registry: getAddress(meta.registry),
    fromBlock: meta.fromBlock,
    toBlock: meta.toBlock,
    events: published.length + attested.length,
    fingerprint: db.fingerprint(meta.toBlock),
    createdAt: meta.createdAt,
  };
  yield JSON.stringify(header);
  // Chain order: by block, published events (which carry a log index) before that block's vouches.
  let a = 0;
  const att = (r: (typeof attested)[number]): SnapshotEvent => ({ kind: "attested", blockNumber: Number(r.block_number), txHash: r.tx_hash, filesId: r.files_id, manifestHash: r.manifest_hash, attester: r.attester });
  for (const p of published) {
    while (a < attested.length && Number(attested[a]!.block_number) < Number(p.block_number)) yield JSON.stringify(att(attested[a++]!));
    const ev: SnapshotEvent = { kind: "published", blockNumber: Number(p.block_number), logIndex: Number(p.log_index), txHash: p.tx_hash, sender: p.sender ?? p.publisher, filesId: p.files_id, manifestHash: p.manifest_hash, manifest: p.json };
    yield JSON.stringify(ev);
  }
  while (a < attested.length) yield JSON.stringify(att(attested[a++]!));
}

/** Build a whole snapshot in memory: its bytes (without a signature line) and their SHA-256. */
export function buildSnapshot(db: IndexerDb, meta: { chainId: number; registry: string; fromBlock: number; toBlock: number; createdAt: number }): { bytes: Buffer; sha256: string; header: SnapshotHeader } {
  const lines = [...snapshotLines(db, meta)];
  const bytes = Buffer.from(lines.join("\n") + "\n");
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex"), header: JSON.parse(lines[0]!) as SnapshotHeader };
}

/** The signature line for a snapshot with this hash. */
export async function signSnapshot(sha256: string, signer: { getAddress(): Promise<string>; signMessage(m: string): Promise<string> }): Promise<string> {
  return JSON.stringify({ type: SNAPSHOT_SIGNATURE_TYPE, sha256, signer: getAddress(await signer.getAddress()), signature: await signer.signMessage(snapshotMessage(sha256)) }) + "\n";
}

const HASH32 = /^0x[0-9a-f]{64}$/;
const isInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isAddr = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
const isTx = (v: unknown): v is string | null => v === null || (typeof v === "string" && HASH32.test(v));

/** Parse and check a snapshot's structure, hash and (if present) signature. Throws on anything malformed. */
export function parseSnapshot(bytes: Buffer): Snapshot {
  if (bytes.length > MAX_SNAPSHOT_BYTES) throw new Error("snapshot is too large");
  const text = bytes.toString("utf8");
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.length < 1) throw new Error("empty snapshot");
  let signer: string | null = null;
  let bodyEnd = text.length;
  let last: unknown;
  try {
    last = JSON.parse(lines.at(-1)!);
  } catch {
    throw new Error("snapshot has a line that isn't JSON");
  }
  const sig = last as { type?: unknown; sha256?: unknown; signer?: unknown; signature?: unknown };
  const signed = lines.length > 1 && sig?.type === SNAPSHOT_SIGNATURE_TYPE;
  if (signed) {
    lines.pop();
    bodyEnd = lines.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);
  }
  const body = signed ? bytes.subarray(0, bodyEnd) : bytes;
  const sha256 = createHash("sha256").update(body).digest("hex");
  if (signed) {
    if (sig.sha256 !== sha256) throw new Error("snapshot signature is for different contents");
    if (typeof sig.signature !== "string" || !isAddr(sig.signer)) throw new Error("bad snapshot signature");
    let recovered: string;
    try {
      recovered = getAddress(verifyMessage(snapshotMessage(sha256), sig.signature));
    } catch {
      throw new Error("bad snapshot signature");
    }
    if (recovered !== getAddress(sig.signer)) throw new Error("snapshot signature is not from the signer it names");
    signer = recovered;
  }
  let h: SnapshotHeader;
  try {
    h = JSON.parse(lines[0]!) as SnapshotHeader;
  } catch {
    throw new Error("snapshot header isn't JSON");
  }
  if (h?.type !== SNAPSHOT_TYPE || h.version !== 1) throw new Error("not a catalog snapshot");
  if (!isInt(h.chainId) || !isAddr(h.registry) || !isInt(h.fromBlock) || !isInt(h.toBlock) || !isInt(h.events) || !isInt(h.createdAt)) throw new Error("bad snapshot header");
  if (typeof h.fingerprint !== "string" || !HASH32.test(h.fingerprint)) throw new Error("bad snapshot fingerprint");
  if (h.events !== lines.length - 1) throw new Error(`snapshot says ${h.events} events but holds ${lines.length - 1}`);
  const events: SnapshotEvent[] = [];
  let prevBlock = -1;
  for (const line of lines.slice(1)) {
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(line) as Record<string, unknown>;
    } catch {
      throw new Error("snapshot has a line that isn't JSON");
    }
    if (!e || typeof e !== "object" || !isInt(e.blockNumber) || e.blockNumber > h.toBlock || e.blockNumber < prevBlock) throw new Error("snapshot events are out of order or past its last block");
    prevBlock = e.blockNumber;
    if (typeof e.filesId !== "string" || !HASH32.test(e.filesId) || typeof e.manifestHash !== "string" || !HASH32.test(e.manifestHash) || !isTx(e.txHash)) throw new Error("bad snapshot event");
    if (e.kind === "published") {
      if (!isInt(e.logIndex) || !isAddr(e.sender) || typeof e.manifest !== "string") throw new Error("bad snapshot event");
      events.push({ kind: "published", blockNumber: e.blockNumber, logIndex: e.logIndex, txHash: e.txHash as string | null, sender: e.sender, filesId: e.filesId, manifestHash: e.manifestHash, manifest: e.manifest });
    } else if (e.kind === "attested") {
      if (!isAddr(e.attester)) throw new Error("bad snapshot event");
      events.push({ kind: "attested", blockNumber: e.blockNumber, txHash: e.txHash as string | null, filesId: e.filesId, manifestHash: e.manifestHash, attester: e.attester });
    } else throw new Error("unknown snapshot event kind");
  }
  return { header: h, events, sha256, signer };
}

/** Snapshot events as the indexer's sync handles them. Vouches get log indexes after every published event of their block. */
export function toRegistryEvents(events: SnapshotEvent[]): RegistryEvent[] {
  let n = 1_000_000;
  return events.map((e) =>
    e.kind === "published"
      ? { kind: "published", filesId: e.filesId, manifestHash: e.manifestHash, sender: e.sender, manifestJson: e.manifest, blockNumber: e.blockNumber, txHash: e.txHash ?? "", logIndex: e.logIndex }
      : { kind: "attested", filesId: e.filesId, manifestHash: e.manifestHash, attester: e.attester, blockNumber: e.blockNumber, txHash: e.txHash ?? "", logIndex: n++ },
  );
}

export interface ReceiptCheck {
  /** Events whose transaction receipt holds exactly that registry event. */
  confirmed: number;
  /** Events that couldn't be checked: no transaction hash, or the RPC no longer has the receipt. */
  unchecked: number;
}

/**
 * Check snapshot events against their transaction receipts: the receipt must be in the stated
 * block and hold a log from the registry with exactly that event. Throws on the first event that
 * isn't there (a forged vouch, a moved manifest); counts the ones the RPC can't answer for.
 */
export async function checkSnapshotReceipts(provider: Pick<Provider, "getTransactionReceipt">, registry: string, events: SnapshotEvent[], concurrency = 8): Promise<ReceiptCheck> {
  const reg = registry.toLowerCase();
  const out: ReceiptCheck = { confirmed: 0, unchecked: 0 };
  const expected = (e: SnapshotEvent) =>
    e.kind === "published"
      ? registryInterface.encodeEventLog("Published", [e.filesId, e.manifestHash, e.sender, toUtf8Bytes(e.manifest)])
      : registryInterface.encodeEventLog("Attested", [e.filesId, e.manifestHash, e.attester]);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const e = events[next++];
      if (!e) return;
      if (!e.txHash) {
        out.unchecked++;
        continue;
      }
      const receipt = await provider.getTransactionReceipt(e.txHash).catch(() => null);
      if (!receipt) {
        out.unchecked++;
        continue;
      }
      const want = expected(e);
      const found =
        receipt.blockNumber === e.blockNumber &&
        receipt.logs.some(
          (l) =>
            l.address.toLowerCase() === reg &&
            l.data.toLowerCase() === want.data.toLowerCase() &&
            l.topics.length === want.topics.length &&
            l.topics.every((t, i) => t.toLowerCase() === want.topics[i]!.toLowerCase()) &&
            (e.kind !== "published" || l.index === e.logIndex),
        );
      if (!found) throw new Error(`snapshot event not found on-chain: ${e.kind} in tx ${e.txHash} (block ${e.blockNumber})`);
      out.confirmed++;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker));
  return out;
}

/** Read a snapshot from a file path or an http(s) URL (size capped). */
export async function loadSnapshot(source: string, fetchImpl: typeof fetch = fetch): Promise<Buffer> {
  if (!/^https?:\/\//i.test(source)) return readFile(source);
  const res = await fetchImpl(source, { signal: AbortSignal.timeout(10 * 60_000), headers: { accept: "application/x-ndjson" } });
  if (!res.ok || !res.body) throw new Error(`couldn't download the snapshot (HTTP ${res.status})`);
  const chunks: Buffer[] = [];
  let n = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > MAX_SNAPSHOT_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new Error("snapshot is too large");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}
