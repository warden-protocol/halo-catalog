// Draws the app icon and the menu-bar (template) icon as PNGs, with no image tooling:
// the Halo mark on a white rounded square, and a monochrome ring for the menu bar.
// Run by scripts/build.cjs.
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

/** Anti-aliased ring coverage at (x,y): 1 inside the ring, 0 outside. */
function ring(x, y, size, inner, outer) {
  const d = Math.hypot(x - size / 2, y - size / 2) / (size / 2);
  const px = 2 / size;
  return clamp((d - inner) / px + 0.5) * clamp((outer - d) / px + 0.5);
}

// The Halo mark (website/assets/halo-mark.svg), in its own 512-unit grid: five columns of
// colour bands under a dark sky, clipped to a circle, inside a cyan ring.
const MARK_TOPS = [227.84, 198.66, 174.08, 198.66, 227.84];
const MARK_BANDS = [
  [25.6, [0xff, 0xff, 0xff]],
  [15.36, [0xff, 0xe8, 0x78]],
  ...[[0xff, 0xc8, 0x00], [0xff, 0x84, 0x00], [0xf0, 0x34, 0x28], [0xd6, 0x1f, 0x8a], [0x96, 0x2c, 0xcd], [0x3c, 0x40, 0xe1], [0x1c, 0x82, 0xf2], [0x00, 0xb4, 0xe6]].map((c) => [36.86, c]),
];
const SKY = [0x08, 0x09, 0x0f];
const RING = [0x00, 0xb4, 0xe6];

/** Colour of the mark at (u,v) in 0..512, or null outside its circle. */
function markAt(u, v) {
  const d = Math.hypot(u - 256, v - 256);
  if (d > 256) return null;
  if (d >= 240.13 - 31.74 / 2) return RING;
  let y = MARK_TOPS[Math.min(4, Math.floor(u / 102.4))];
  if (v < y) return SKY;
  for (const [h, c] of MARK_BANDS) {
    y += h;
    if (v < y) return c;
  }
  return MARK_BANDS[MARK_BANDS.length - 1][1];
}

function appIcon(x, y, size) {
  // macOS-style rounded square in paper white, with the mark centred on it.
  const m = size * 0.1;
  const r = size * 0.18;
  const qx = Math.max(m + r - x, 0, x - (size - m - r));
  const qy = Math.max(m + r - y, 0, y - (size - m - r));
  const sq = clamp(r - Math.hypot(qx, qy) + 0.5);
  if (sq <= 0) return [0, 0, 0, 0];
  // 4x4 supersampling keeps the circle and band edges smooth.
  const inset = size * 0.2;
  const scale = 512 / (size - 2 * inset);
  const acc = [0, 0, 0];
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      const c = markAt((x - 0.5 + (i + 0.5) / 4 - inset) * scale, (y - 0.5 + (j + 0.5) / 4 - inset) * scale) ?? [255, 255, 255];
      acc[0] += c[0];
      acc[1] += c[1];
      acc[2] += c[2];
    }
  }
  return [Math.round(acc[0] / 16), Math.round(acc[1] / 16), Math.round(acc[2] / 16), Math.round(255 * sq)];
}

function trayIcon(x, y, size) {
  const cov = ring(x, y, size, 0.5, 0.9);
  const dot = clamp((size * 0.16 - Math.hypot(x - size / 2, y - size / 2)) / (2 / size) / (size / 2) + 0.5);
  return [0, 0, 0, Math.round(255 * Math.max(cov, dot))];
}

/** Windows tray: the coloured mark itself, edge to edge (a taskbar may be light or dark). */
function winTrayIcon(x, y, size) {
  const scale = 512 / size;
  const acc = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      const c = markAt((x - 0.5 + (i + 0.5) / 4) * scale, (y - 0.5 + (j + 0.5) / 4) * scale);
      if (!c) continue;
      acc[0] += c[0];
      acc[1] += c[1];
      acc[2] += c[2];
      acc[3]++;
    }
  }
  if (!acc[3]) return [0, 0, 0, 0];
  return [Math.round(acc[0] / acc[3]), Math.round(acc[1] / acc[3]), Math.round(acc[2] / acc[3]), Math.round((255 * acc[3]) / 16)];
}

module.exports = function makeIcons(root) {
  const build = path.join(root, "build");
  const main = path.join(root, "dist/main");
  mkdirSync(build, { recursive: true });
  mkdirSync(main, { recursive: true });
  writeFileSync(path.join(build, "icon.png"), png(1024, appIcon));
  writeFileSync(path.join(main, "trayTemplate.png"), png(18, trayIcon));
  writeFileSync(path.join(main, "trayTemplate@2x.png"), png(36, trayIcon));
  writeFileSync(path.join(main, "tray.png"), png(16, winTrayIcon));
  writeFileSync(path.join(main, "tray@2x.png"), png(32, winTrayIcon));
};

if (require.main === module) module.exports(path.resolve(__dirname, ".."));
