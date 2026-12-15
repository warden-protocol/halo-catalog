import { once } from "node:events";
import DHT from "bittorrent-dht";

/**
 * Finding the other BitTorrent clients in a torrent's swarm: anyone who added the same torrent
 * (by magnet link, .torrent file or this project's app) and announced it on the mainline DHT.
 * The indexer counts those that pass a piece check as public seeders. It never publishes who
 * they are.
 */
export interface PeerFinder {
  /** "host:port" of peers announced for this v1 infohash (40 hex), at most `max` of them. Never throws. */
  find(infohash: string, opts: { max: number; timeoutMs: number }): Promise<string[]>;
  close?(): Promise<void>;
}

export const DEFAULT_LOOKUP_TIMEOUT_MS = 30_000;

/**
 * A mainline DHT node (BEP 5) that only looks peers up: it never announces itself for a
 * torrent. It still answers other nodes' queries, as every DHT node does.
 */
export function dhtPeerFinder(opts: { port?: number; bootstrap?: string[] | false; log?: (msg: string) => void } = {}): PeerFinder {
  let started: Promise<any> | null = null;
  let closed = false;
  /** Lookups in progress, ended at once by close(). */
  const running = new Set<() => void>();
  const start = () =>
    (started ??= (async () => {
      const dht = new DHT({ ...(opts.bootstrap !== undefined ? { bootstrap: opts.bootstrap } : {}) });
      dht.on("error", (err: Error) => opts.log?.(`DHT: ${err.message}`));
      dht.on("warning", () => {});
      dht.listen(opts.port ?? 0);
      if (opts.bootstrap !== false) await Promise.race([once(dht, "ready"), new Promise((r) => setTimeout(r, 30_000))]);
      return dht;
    })());
  return {
    async find(infohash, { max, timeoutMs }) {
      if (closed || !/^[0-9a-f]{40}$/i.test(infohash)) return [];
      let dht: any;
      try {
        dht = await start();
      } catch (err) {
        opts.log?.(`DHT failed to start: ${(err as Error).message}`);
        return [];
      }
      const want = infohash.toLowerCase();
      const found = new Set<string>();
      return new Promise<string[]>((resolve) => {
        let abort: (() => void) | null = null;
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          running.delete(done);
          clearTimeout(timer);
          dht.off("peer", onPeer);
          abort?.();
          resolve([...found]);
        };
        const onPeer = (peer: { host: string; port: number }, ih: Buffer) => {
          if (Buffer.from(ih).toString("hex") !== want) return;
          if (!peer?.host || !(peer.port > 0)) return;
          found.add(peer.host.includes(":") ? `[${peer.host}]:${peer.port}` : `${peer.host}:${peer.port}`);
          if (found.size >= max) done();
        };
        const timer = setTimeout(done, timeoutMs);
        running.add(done);
        dht.on("peer", onPeer);
        try {
          abort = dht.lookup(want, () => done());
        } catch {
          done();
        }
      });
    },
    async close() {
      closed = true;
      for (const done of [...running]) done();
      if (!started) return;
      const dht = await started.catch(() => null);
      if (dht) await new Promise<void>((r) => dht.destroy(() => r()));
    },
  };
}
