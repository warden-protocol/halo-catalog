import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { IndexerDb } from "../indexer/db.js";
import { buildSnapshot, loadSnapshot, parseSnapshot, signSnapshot } from "../snapshot.js";
import { loadSigner } from "../wallet.js";

export const SNAPSHOT_USAGE = `halo-share snapshot export (--db <indexer.db> | --indexer <url>) [--to-block <n>] [--out <file>] [--keystore <path>]
halo-share snapshot verify <file|url>

  export   Write every registry event an indexer holds (up to a block) as JSON lines, with the
           catalog fingerprint at that block, and print the snapshot hash (SHA-256). With a wallet
           (--keystore, or HALO_SHARE_PRIVATE_KEY) the snapshot is signed, which says who made it.
  verify   Check a snapshot's structure, hash and signature, and print its header.

A snapshot starts another indexer without an RPC that serves the whole history:
  halo-share indexer --snapshot <file|url> --snapshot-peer <another indexer> ...
`;

export async function cmdSnapshot(args: string[]): Promise<number> {
  const [sub, ...rest] = args;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: { db: { type: "string" }, indexer: { type: "string" }, "to-block": { type: "string" }, out: { type: "string" }, keystore: { type: "string" } },
  });
  if (sub === "verify" && positionals[0]) {
    const snap = parseSnapshot(await loadSnapshot(positionals[0]));
    console.log(JSON.stringify({ ...snap.header, sha256: snap.sha256, signer: snap.signer }, null, 2));
    return 0;
  }
  if (sub !== "export" || (!values.db && !values.indexer)) {
    console.error(SNAPSHOT_USAGE);
    return 2;
  }
  let bytes: Buffer;
  let sha256: string;
  if (values.db) {
    const db = new IndexerDb(values.db);
    try {
      const registry = db.getMeta("registry");
      const cursor = db.getMeta("cursor");
      const chainId = Number(db.getMeta("chainId") ?? 0);
      if (!registry || cursor === undefined) throw new Error("that database has not been synced yet");
      if (!chainId) throw new Error("that database doesn't record its chain yet; start the indexer on it once, or export from a running indexer with --indexer <url>");
      const toBlock = values["to-block"] !== undefined ? Number(values["to-block"]) : Number(cursor);
      if (!Number.isSafeInteger(toBlock) || toBlock < 0 || toBlock > Number(cursor)) throw new Error(`--to-block must be at most the synced block (${cursor})`);
      ({ bytes, sha256 } = buildSnapshot(db, { chainId, registry, fromBlock: Number(db.getMeta("fromBlock") ?? 0), toBlock, createdAt: Math.floor(Date.now() / 1000) }));
    } finally {
      db.close();
    }
  } else {
    if (values["to-block"] !== undefined) throw new Error("--to-block needs --db (a running indexer serves its synced block)");
    bytes = await loadSnapshot(`${values.indexer!.replace(/\/+$/, "")}/snapshot`);
    sha256 = createHash("sha256").update(bytes).digest("hex");
  }
  const snap = parseSnapshot(bytes);
  let out = bytes;
  let signer: string | null = null;
  if (values.keystore || process.env.HALO_SHARE_PRIVATE_KEY) {
    const wallet = await loadSigner(values.keystore);
    out = Buffer.concat([bytes, Buffer.from(await signSnapshot(sha256, wallet))]);
    signer = wallet.address;
  }
  const file = values.out ?? `halo-catalog-${snap.header.chainId}-${snap.header.toBlock}.jsonl`;
  await writeFile(file, out);
  console.log(`wrote ${file}: ${snap.header.events} events up to block ${snap.header.toBlock}`);
  console.log(`fingerprint  ${snap.header.fingerprint}`);
  console.log(`snapshot hash (sha256)  ${sha256}`);
  console.log(signer ? `signed by ${signer}` : "unsigned (pass --keystore to sign it)");
  return 0;
}
