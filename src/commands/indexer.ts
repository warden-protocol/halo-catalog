import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { challengePiece } from "../challenge.js";
import { proveEndpoint } from "../proof.js";
import { startIndexer } from "../indexer/index.js";
import type { Finality } from "../registry.js";

const USAGE = `halo-share indexer --rpc <url> --registry <address> [options]

Run an ownerless catalog indexer. State is rebuilt from registry events plus signed
off-chain messages, so anyone can run one.

Options:
  --rpc <url>                 JSON-RPC endpoint (or HALO_MODELS_RPC)
  --registry <address>        ModelRegistry address (or HALO_MODELS_REGISTRY)
  --from-block <n>            First block to index. Default: the registry's deploy block when this build
                              knows the registry (Base mainnet: 69409160), else 0. Reading from there
                              needs an RPC that serves logs that far back; most free ones don't.
  --snapshot <file|url>       Start an empty database from a catalog snapshot (halo-share snapshot export,
                              or another indexer's /snapshot), then continue from the chain. Signed
                              manifests and revocations are verified as usual; vouches and positions
                              are checked against transaction receipts when the RPC has them.
  --snapshot-peer <url>       Another indexer that must report the snapshot's fingerprint at its last
                              block (repeatable). Without one, nothing checks the snapshot is complete.
  --snapshot-skip-receipts    Don't check snapshot events against transaction receipts.
  --db <path>                 SQLite file (default halo-indexer.db; ":memory:" for ephemeral)
  --port <n>                  HTTP port (default 8790)
  --host <host>               Bind address (default 127.0.0.1)
  --poll <ms>                 Chain poll interval (default 4000)
  --hf-witness                Check declared Hugging Face upstreams
  --challenge-interval <ms>   Piece challenge interval, 0 disables (default 300000)
  --finality <tag>            Read up to the chain's "safe" block (default), its "finalized" block, or
                              "latest" (the head; local chains only). If the RPC doesn't serve the tag,
                              the indexer stays about a minute of blocks behind the head instead.
  --confirmations <n>         Stay this many more blocks behind that (default 10)
  --points                    Developer option, off by default: tally passed challenges per wallet
                              and serve the tally at GET /points (or HALO_INDEXER_POINTS=1).
                              Without it /points answers 404.
  --allow-private-endpoints   Dial seed claims on private / loopback addresses (local test mesh only)
  --proxy-secret-file <path>  Shared secret of a trusted gateway in front of this indexer (or
                              HALO_INDEXER_PROXY_SECRET). Requests carrying x-halo-proxy-secret
                              equal to it are taken to come from x-halo-client-ip; without it
                              both headers are ignored.
  --trust-proxy-headers       Take the caller IP from CF-Connecting-IP / X-Forwarded-For on requests
                              that arrive from loopback (a local reverse proxy or tunnel). Off by
                              default. Only use it when that proxy overwrites those headers itself:
                              one that passes a client's header through lets callers forge their IP.
`;

function int(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a non-negative integer`);
  return n;
}

export async function cmdIndexer(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      rpc: { type: "string" },
      registry: { type: "string" },
      "from-block": { type: "string" },
      snapshot: { type: "string" },
      "snapshot-peer": { type: "string", multiple: true },
      "snapshot-skip-receipts": { type: "boolean", default: false },
      db: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      poll: { type: "string" },
      "hf-witness": { type: "boolean", default: false },
      "challenge-interval": { type: "string" },
      confirmations: { type: "string" },
      finality: { type: "string" },
      "allow-private-endpoints": { type: "boolean", default: false },
      points: { type: "boolean", default: false },
      "proxy-secret-file": { type: "string" },
      "trust-proxy-headers": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const rpcUrl = values.rpc ?? process.env.HALO_MODELS_RPC;
  const registry = values.registry ?? process.env.HALO_MODELS_REGISTRY;
  if (!rpcUrl || !registry) {
    console.error(USAGE);
    return 2;
  }
  const finality = (values.finality ?? process.env.HALO_INDEXER_FINALITY ?? "safe") as Finality;
  if (!["safe", "finalized", "latest"].includes(finality)) throw new Error("--finality must be safe, finalized or latest");
  const challengeIntervalMs = int(values["challenge-interval"], "challenge-interval", 300_000);
  const proxySecret = (values["proxy-secret-file"] ? readFileSync(values["proxy-secret-file"], "utf8") : (process.env.HALO_INDEXER_PROXY_SECRET ?? "")).trim();
  if (values["proxy-secret-file"] && proxySecret.length < 16) throw new Error("--proxy-secret-file must hold a secret of at least 16 characters");
  const ix = await startIndexer({
    rpcUrl,
    registry,
    ...(values["from-block"] !== undefined ? { fromBlock: int(values["from-block"], "from-block", 0) } : {}),
    ...(values.snapshot ? { snapshot: { source: values.snapshot, peers: values["snapshot-peer"] ?? [], skipReceipts: values["snapshot-skip-receipts"] } } : {}),
    dbPath: values.db ?? "halo-indexer.db",
    port: int(values.port, "port", 8790),
    host: values.host ?? "127.0.0.1",
    pollMs: int(values.poll, "poll", 4000),
    hfWitness: values["hf-witness"],
    challenge: challengeIntervalMs > 0 ? challengePiece : null,
    challengeIntervalMs,
    prove: proveEndpoint,
    confirmations: int(values.confirmations, "confirmations", 10),
    finality,
    allowPrivateEndpoints: values["allow-private-endpoints"],
    points: values.points || process.env.HALO_INDEXER_POINTS === "1",
    ...(proxySecret ? { proxySecret } : {}),
    trustProxyHeaders: values["trust-proxy-headers"],
    // Sync and challenge failures go to stderr with a timestamp, so a rate-limited RPC is visible.
    log: (m) => console.error(`${new Date().toISOString()} [indexer] ${m}`),
  });
  console.log(`indexer listening on ${ix.url} (registry ${registry})`);

  await new Promise<void>((resolve) => {
    const onSignal = () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      resolve();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  });
  console.log("stopping indexer…");
  await ix.stop();
  return 0;
}
