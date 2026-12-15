import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { challengePiece } from "../challenge.js";
import { proveEndpoint } from "../proof.js";
import { startIndexer, type IndexerConfig } from "../indexer/index.js";
import { dhtPeerFinder } from "../indexer/swarm.js";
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
  --no-public-seeders         Don't look for other BitTorrent clients seeding the catalog's files.
                              By default the indexer joins the mainline DHT (UDP), finds the peers
                              of each torrent it holds, and counts those that pass the same piece
                              check as public seeders. Only counts are published.
  --dht-port <n>              UDP port of that DHT node (default: any free port)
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

Every option can also be set by a variable, and the flag wins: HALO_MODELS_RPC, HALO_MODELS_REGISTRY,
HALO_INDEXER_FROM_BLOCK, _SNAPSHOT, _SNAPSHOT_PEERS (comma-separated), _SNAPSHOT_SKIP_RECEIPTS, _DB,
_PORT, _HOST, _POLL, _HF_WITNESS, _CHALLENGE_INTERVAL, _PUBLIC_SEEDERS, _DHT_PORT, _FINALITY, _CONFIRMATIONS,
_ALLOW_PRIVATE_ENDPOINTS, _PROXY_SECRET, _PROXY_SECRET_FILE, _TRUST_PROXY_HEADERS. On/off ones take 1 or 0.
`;

function int(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return n;
}

function flag(value: string | undefined, name: string): boolean {
  if (value === undefined || value === "" || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new Error(`${name} must be 1 or 0`);
}

type Env = Record<string, string | undefined>;

/** What the indexer is started with, minus the functions and the log. */
export type IndexerSettings = Omit<IndexerConfig, "challenge" | "prove" | "log" | "findPeers"> & { challengeIntervalMs: number; publicSeeders: boolean; dhtPort?: number };

/**
 * Read the command line and the environment. A flag wins over its variable, so one image or one
 * service file can be configured by variables alone. Returns "help" for --help and null when the
 * RPC or the registry is missing.
 */
export function indexerSettings(args: string[], env: Env = process.env): IndexerSettings | "help" | null {
  const { values } = parseArgs({
    args,
    options: {
      rpc: { type: "string" },
      registry: { type: "string" },
      "from-block": { type: "string" },
      snapshot: { type: "string" },
      "snapshot-peer": { type: "string", multiple: true },
      "snapshot-skip-receipts": { type: "boolean" },
      db: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      poll: { type: "string" },
      "hf-witness": { type: "boolean" },
      "challenge-interval": { type: "string" },
      "no-public-seeders": { type: "boolean" },
      "dht-port": { type: "string" },
      confirmations: { type: "string" },
      finality: { type: "string" },
      "allow-private-endpoints": { type: "boolean" },
      points: { type: "boolean" },
      "proxy-secret-file": { type: "string" },
      "trust-proxy-headers": { type: "boolean" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) return "help";
  const set = (v: string | undefined): string | undefined => (v === undefined || v.trim() === "" ? undefined : v.trim());
  const rpcUrl = values.rpc ?? set(env.HALO_MODELS_RPC);
  const registry = values.registry ?? set(env.HALO_MODELS_REGISTRY);
  if (!rpcUrl || !registry) return null;
  const finality = (values.finality ?? set(env.HALO_INDEXER_FINALITY) ?? "safe") as Finality;
  if (!["safe", "finalized", "latest"].includes(finality)) throw new Error("--finality must be safe, finalized or latest");
  const secretFile = values["proxy-secret-file"] ?? set(env.HALO_INDEXER_PROXY_SECRET_FILE);
  const proxySecret = (secretFile ? readFileSync(secretFile, "utf8") : (env.HALO_INDEXER_PROXY_SECRET ?? "")).trim();
  if (proxySecret && proxySecret.length < 16) throw new Error("the proxy secret must be at least 16 characters");
  const fromBlock = values["from-block"] ?? set(env.HALO_INDEXER_FROM_BLOCK);
  const snapshot = values.snapshot ?? set(env.HALO_INDEXER_SNAPSHOT);
  const snapshotPeers = values["snapshot-peer"] ?? (set(env.HALO_INDEXER_SNAPSHOT_PEERS)?.split(",").map((s) => s.trim()).filter(Boolean) ?? []);
  return {
    rpcUrl,
    registry,
    ...(fromBlock !== undefined ? { fromBlock: int(fromBlock, "--from-block", 0) } : {}),
    ...(snapshot ? { snapshot: { source: snapshot, peers: snapshotPeers, skipReceipts: values["snapshot-skip-receipts"] ?? flag(env.HALO_INDEXER_SNAPSHOT_SKIP_RECEIPTS, "HALO_INDEXER_SNAPSHOT_SKIP_RECEIPTS") } } : {}),
    dbPath: values.db ?? set(env.HALO_INDEXER_DB) ?? "halo-indexer.db",
    port: int(values.port ?? set(env.HALO_INDEXER_PORT), "--port", 8790),
    host: values.host ?? set(env.HALO_INDEXER_HOST) ?? "127.0.0.1",
    pollMs: int(values.poll ?? set(env.HALO_INDEXER_POLL), "--poll", 4000),
    hfWitness: values["hf-witness"] ?? flag(env.HALO_INDEXER_HF_WITNESS, "HALO_INDEXER_HF_WITNESS"),
    challengeIntervalMs: int(values["challenge-interval"] ?? set(env.HALO_INDEXER_CHALLENGE_INTERVAL), "--challenge-interval", 300_000),
    publicSeeders: values["no-public-seeders"] ? false : set(env.HALO_INDEXER_PUBLIC_SEEDERS) === undefined ? true : flag(env.HALO_INDEXER_PUBLIC_SEEDERS, "HALO_INDEXER_PUBLIC_SEEDERS"),
    ...(values["dht-port"] ?? set(env.HALO_INDEXER_DHT_PORT) ? { dhtPort: int(values["dht-port"] ?? set(env.HALO_INDEXER_DHT_PORT), "--dht-port", 0) } : {}),
    confirmations: int(values.confirmations ?? set(env.HALO_INDEXER_CONFIRMATIONS), "--confirmations", 10),
    finality,
    allowPrivateEndpoints: values["allow-private-endpoints"] ?? flag(env.HALO_INDEXER_ALLOW_PRIVATE_ENDPOINTS, "HALO_INDEXER_ALLOW_PRIVATE_ENDPOINTS"),
    points: values.points ?? flag(env.HALO_INDEXER_POINTS, "HALO_INDEXER_POINTS"),
    ...(proxySecret ? { proxySecret } : {}),
    trustProxyHeaders: values["trust-proxy-headers"] ?? flag(env.HALO_INDEXER_TRUST_PROXY_HEADERS, "HALO_INDEXER_TRUST_PROXY_HEADERS"),
  };
}

export async function cmdIndexer(args: string[]): Promise<number> {
  const settings = indexerSettings(args);
  if (settings === "help") {
    console.log(USAGE);
    return 0;
  }
  if (!settings) {
    console.error(USAGE);
    return 2;
  }
  const { registry, publicSeeders, dhtPort, ...rest } = settings;
  const log = (m: string) => console.error(`${new Date().toISOString()} [indexer] ${m}`);
  const challenges = settings.challengeIntervalMs > 0;
  const ix = await startIndexer({
    ...rest,
    registry,
    challenge: challenges ? challengePiece : null,
    findPeers: challenges && publicSeeders ? dhtPeerFinder({ port: dhtPort, log }) : null,
    prove: proveEndpoint,
    // Sync and challenge failures go to stderr with a timestamp, so a rate-limited RPC is visible.
    log,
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
