import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import Wire from "bittorrent-protocol";
import WebTorrent from "webtorrent";
import { challengePiece, pickPiece } from "../src/challenge.js";
import { createBlobTorrent, pieceSize, readTorrent, type TorrentInfo } from "../src/torrent.js";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

/** A minimal fake peer: handshakes, claims every piece, unchokes, and serves `serve(...)` bytes. */
async function fakePeer(
  info: TorrentInfo,
  opts: { serve?: (index: number, offset: number, length: number) => Buffer; bitfieldEmpty?: boolean },
): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    const wire = new Wire("tcpIncoming");
    socket.pipe(wire).pipe(socket);
    wire.on("handshake", (infoHash: string) => {
      wire.handshake(infoHash, randomBytes(20));
      const bits = Buffer.alloc(Math.ceil(info.pieces.length / 8), opts.bitfieldEmpty ? 0x00 : 0xff);
      wire.bitfield(bits);
    });
    wire.on("interested", () => wire.unchoke());
    wire.on("request", (index: number, offset: number, length: number, respond: (e: Error | null, b?: Buffer) => void) => {
      respond(null, opts.serve ? opts.serve(index, offset, length) : Buffer.alloc(length));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

describe("seeding challenges", () => {
  let dir: string;
  let client: any;
  let info: TorrentInfo;
  let content: Buffer;
  let port: number;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "halo-challenge-"));
    content = randomBytes(3 * 1024 * 1024 + 12_345); // short last piece
    const name = `sha256-${createHash("sha256").update(content).digest("hex")}`;
    const path = join(dir, name);
    await writeFile(path, content);
    const t = await createBlobTorrent(path, content.length);
    info = await readTorrent(t.torrent);
    assert.equal(info.infohash, t.infohash);

    port = await freePort();
    client = new WebTorrent({ dht: false, tracker: false, lsd: false, utp: false, natUpnp: false, natPmp: false, torrentPort: port });
    client.on("error", () => {});
    const seeded: any = await new Promise((resolve, reject) => {
      const torrent = client.add(t.torrent, { path: dir });
      torrent.on("error", reject);
      torrent.on("done", () => resolve(torrent));
    });
    assert.equal(seeded.infoHash, info.infohash);
    assert.equal(seeded.progress, 1, "WebTorrent should verify the existing file as complete");
  });

  after(async () => {
    if (client) await new Promise<void>((r) => client.destroy(() => r()));
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("pickPiece stays in range", () => {
    assert.equal(pickPiece(info, () => 0), 0);
    assert.equal(pickPiece(info, () => 0.999999999), info.pieces.length - 1);
    assert.equal(pickPiece(info, () => 1), info.pieces.length - 1);
    for (let i = 0; i < 100; i++) {
      const p = pickPiece(info);
      assert.ok(p >= 0 && p < info.pieces.length);
    }
  });

  test("passes against a real WebTorrent seeder for first, middle and last piece", async () => {
    assert.ok(info.pieces.length >= 3);
    assert.ok(info.lastPieceLength < info.pieceLength, "fixture should have a short last piece");
    const last = info.pieces.length - 1;
    for (const pieceIndex of [0, Math.floor(info.pieces.length / 2), last]) {
      const r = await challengePiece({ endpoint: `127.0.0.1:${port}`, info, pieceIndex, timeoutMs: 15_000 });
      assert.equal(r.ok, true, `piece ${pieceIndex}: ${r.error}`);
      assert.equal(r.pieceIndex, pieceIndex);
      assert.equal(r.infohash, info.infohash);
      assert.equal(r.endpoint, `127.0.0.1:${port}`);
      assert.ok(r.ms >= 0);
    }
    assert.equal(pieceSize(info, last), info.lastPieceLength);
  });

  test("wrong infohash fails quickly", async () => {
    const wrong: TorrentInfo = { ...info, infohash: "ab".repeat(20) };
    const r = await challengePiece({ endpoint: `127.0.0.1:${port}`, info: wrong, pieceIndex: 0, timeoutMs: 5_000 });
    assert.equal(r.ok, false);
    assert.ok(r.error);
    assert.ok(r.ms < 4_000, `took ${r.ms}ms: ${r.error}`);
  });

  test("nothing listening fails quickly", async () => {
    const dead = await freePort();
    const r = await challengePiece({ endpoint: `127.0.0.1:${dead}`, info, pieceIndex: 0, timeoutMs: 5_000 });
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /ECONNREFUSED|closed/);
    assert.ok(r.ms < 2_000, `took ${r.ms}ms`);
  });

  test("bad input never throws", async () => {
    for (const args of [
      { endpoint: "nope", info, pieceIndex: 0 },
      { endpoint: `127.0.0.1:${port}`, info, pieceIndex: -1 },
      { endpoint: `127.0.0.1:${port}`, info, pieceIndex: info.pieces.length },
      { endpoint: `127.0.0.1:${port}`, info: { ...info, infohash: "xyz" }, pieceIndex: 0 },
    ]) {
      const r = await challengePiece(args);
      assert.equal(r.ok, false);
      assert.ok(r.error);
    }
  });

  test("a peer serving wrong bytes fails with a hash mismatch", async () => {
    const peer = await fakePeer(info, { serve: (_i, _o, len) => randomBytes(len) });
    try {
      const r = await challengePiece({ endpoint: `127.0.0.1:${peer.port}`, info, pieceIndex: 1, timeoutMs: 5_000 });
      assert.equal(r.ok, false);
      assert.match(r.error ?? "", /hash mismatch/);
    } finally {
      await peer.close();
    }
  });

  test("a fake peer serving the right bytes passes (wire compatibility)", async () => {
    const peer = await fakePeer(info, {
      serve: (i, o, len) => content.subarray(i * info.pieceLength + o, i * info.pieceLength + o + len),
    });
    try {
      const r = await challengePiece({ endpoint: `127.0.0.1:${peer.port}`, info, pieceIndex: info.pieces.length - 1 });
      assert.equal(r.ok, true, r.error);
    } finally {
      await peer.close();
    }
  });

  test("a peer whose bitfield lacks the piece fails fast", async () => {
    const peer = await fakePeer(info, { bitfieldEmpty: true });
    try {
      const r = await challengePiece({ endpoint: `127.0.0.1:${peer.port}`, info, pieceIndex: 0, timeoutMs: 5_000 });
      assert.equal(r.ok, false);
      assert.match(r.error ?? "", /does not have piece 0/);
      assert.ok(r.ms < 2_000, `took ${r.ms}ms`);
    } finally {
      await peer.close();
    }
  });

  test("a silent peer times out", async () => {
    const sockets = new Set<net.Socket>();
    const server = net.createServer((s) => {
      sockets.add(s);
      s.on("error", () => {});
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const p = (server.address() as net.AddressInfo).port;
    try {
      const r = await challengePiece({ endpoint: `127.0.0.1:${p}`, info, pieceIndex: 0, timeoutMs: 300 });
      assert.equal(r.ok, false);
      assert.match(r.error ?? "", /timed out/);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
