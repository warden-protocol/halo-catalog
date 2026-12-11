// Draws the app icon and the menu-bar (template) icon as PNGs, with no image tooling:
// a lime→teal ring ("halo") on black. Run by scripts/build.cjs.
const { deflateSync } = require("node:zlib");
const { mkdirSync, writeFileSync } = require("node:fs");
const path = require("node:path");

const CRC = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
const crc32 = (buf) => {
  let c = -1;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
};
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, pixel) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x + 0.5, y + 0.5, size);
      const o = y * (size * 4 + 1) + 1 + x * 4;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
      raw[o + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const clamp = (v) => Math.max(0, Math.min(1, v));
const lerp = (a, b, t) => Math.round(a + (b - a) * t);

/** Anti-aliased ring coverage at (x,y): 1 inside the ring, 0 outside. */
function ring(x, y, size, inner, outer) {
  const d = Math.hypot(x - size / 2, y - size / 2) / (size / 2);
  const px = 2 / size;
  return clamp((d - inner) / px + 0.5) * clamp((outer - d) / px + 0.5);
}

function appIcon(x, y, size) {
  // macOS-style rounded square, black, with the gradient ring.
  const m = size * 0.1;
  const r = size * 0.18;
  const qx = Math.max(m + r - x, 0, x - (size - m - r));
  const qy = Math.max(m + r - y, 0, y - (size - m - r));
  const sq = clamp(r - Math.hypot(qx, qy) + 0.5);
  if (sq <= 0) return [0, 0, 0, 0];
  const cov = ring(x, y, size, 0.36, 0.56);
  const t = clamp((x + y) / (2 * size));
  const [r1, g1, b1] = [lerp(0xc6, 0x2d, t), lerp(0xf4, 0xe2, t), lerp(0x32, 0xc6, t)];
  const bg = [7, 9, 10];
  return [lerp(bg[0], r1, cov), lerp(bg[1], g1, cov), lerp(bg[2], b1, cov), Math.round(255 * sq)];
}

function trayIcon(x, y, size) {
  const cov = ring(x, y, size, 0.5, 0.9);
  const dot = clamp((size * 0.16 - Math.hypot(x - size / 2, y - size / 2)) / (2 / size) / (size / 2) + 0.5);
  return [0, 0, 0, Math.round(255 * Math.max(cov, dot))];
}

module.exports = function makeIcons(root) {
  const build = path.join(root, "build");
  const main = path.join(root, "dist/main");
  mkdirSync(build, { recursive: true });
  mkdirSync(main, { recursive: true });
  writeFileSync(path.join(build, "icon.png"), png(1024, appIcon));
  writeFileSync(path.join(main, "trayTemplate.png"), png(18, trayIcon));
  writeFileSync(path.join(main, "trayTemplate@2x.png"), png(36, trayIcon));
};

if (require.main === module) module.exports(path.resolve(__dirname, ".."));
