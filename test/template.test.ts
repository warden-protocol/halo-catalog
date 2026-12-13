import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WebTorrentEngine } from "../src/engine/webtorrent.js";
import { templateFromFile, templateFromPeers, templateFromUrl } from "../src/template.js";
import { createBlobTorrent, readTorrent } from "../src/torrent.js";
import { CHATML, ggufBytes } from "./gguf-fixture.js";

test("chat template: from the file, from peers' verified pieces, and from an upstream with range requests", async () => {
  // A vocabulary big enough that the template sits past the first piece.
  const bytes = ggufBytes({ arch: "qwen2", fileType: 15, chatTemplate: CHATML, vocab: 60_000, dataBytes: 600 * 1024 });
  const dir = await mkdtemp(join(tmpdir(), "halo-template-"));
  const name = `sha256-${createHash("sha256").update(bytes).digest("hex")}`;
  await writeFile(join(dir, name), bytes);
  assert.equal(await templateFromFile(join(dir, name)), CHATML);

  const bt = await createBlobTorrent(join(dir, name), bytes.length);
  const info = await readTorrent(bt.torrent);
  assert.ok(info.pieces.length > 2);
  const seeder = new WebTorrentEngine();
  const ranges: string[] = [];
  const server = createServer((req, res) => {
    const m = /bytes=(\d+)-(\d+)/.exec(String(req.headers.range));
    ranges.push(String(req.headers.range));
    if (!m) {
      res.writeHead(200);
      return res.end(bytes);
    }
    const [a, b] = [Number(m[1]), Math.min(bytes.length - 1, Number(m[2]))];
    res.writeHead(206, { "content-range": `bytes ${a}-${b}/${bytes.length}` });
    res.end(bytes.subarray(a, b + 1));
  });
  try {
    await seeder.ready();
    await seeder.seed(bt.torrent, dir);
    assert.equal(await templateFromPeers(["127.0.0.1:1", seeder.endpoint()!], info, { timeoutMs: 10_000 }), CHATML, "skips a dead peer");
    await assert.rejects(templateFromPeers([], info), /nobody is sharing/);
    // Pieces are checked against the torrent: a torrent claiming other piece hashes fails.
    // (A hybrid torrent's pieces are checked against its SHA-256 tree, so that is what is bent.)
    assert.ok(info.v2, "new torrents are hybrid");
    const wrong = { ...info, pieces: info.pieces.map(() => "0".repeat(40)), v2: { ...info.v2, pieceLayer: info.v2.pieceLayer.map(() => "0".repeat(64)) } };
    await assert.rejects(templateFromPeers([seeder.endpoint()!], wrong, { timeoutMs: 10_000 }), /doesn't match the torrent/);

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/m.gguf`;
    assert.equal(await templateFromUrl(url, bytes.length), CHATML);
    assert.ok(ranges.every((r) => r.startsWith("bytes=0-")));
  } finally {
    server.close();
    await seeder.stop();
  }
});
