// Draws the app icon and the menu-bar (template) icon as PNGs, with no image tooling:
// the Halo mark on a white rounded square, and its silhouette for the menu bar.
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

// The Catalog mark (src/renderer/assets/halo-mark.svg), in its own 200-unit grid: five stepped
// columns of colour bands under a dark sky, clipped to a circle. Each band starts a fixed
// distance below its column's top, so the columns read as one arch in nine layers.
const MARK_TOPS = [89, 78, 68, 78, 89];
const MARK_BANDS = [
  [0, [0xff, 0xff, 0xff]],
  [9, [0xdf, 0xf3, 0xff]],
  [24.375, [0xa8, 0xe1, 0xfa]],
  [39.75, [0x6d, 0xcf, 0xf5]],
  [55.125, [0x24, 0xbd, 0xeb]],
  [70.5, [0x08, 0x9d, 0xe9]],
  [85.875, [0x18, 0x6f, 0xf0]],
  [101.25, [0x1b, 0x54, 0xd2]],
  [116.625, [0x1a, 0x3f, 0xa8]],
];
const SKY = [0x08, 0x09, 0x0f];

/** Colour of the mark at (u,v) in 0..512 (scaled to its 200 grid), or null outside its circle. */
function markAt(u, v) {
  const x = (u * 200) / 512;
  const y = (v * 200) / 512;
  if (Math.hypot(x - 100, y - 100) > 100) return null;
  const top = MARK_TOPS[Math.min(4, Math.max(0, Math.floor(x / 40)))];
  let colour = SKY;
  for (const [offset, c] of MARK_BANDS) if (y >= top + offset) colour = c;
  return colour;
}

/** The mark's silhouette for the menu bar: a thin circle with the stepped arch filled in. */
function markShape(u, v) {
  const x = (u * 200) / 512;
  const y = (v * 200) / 512;
  const d = Math.hypot(x - 100, y - 100);
  if (d > 100) return 0;
  if (d > 86) return 1;
  // At 18 px the mark's steps would vanish: deeper steps, and one cut that reads as the bands.
  const top = [104, 84, 64, 84, 104][Math.min(4, Math.max(0, Math.floor(x / 40)))];
  return y >= top && !(y >= top + 14 && y < top + 26) ? 1 : 0;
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
  const scale = 512 / size;
  let cov = 0;
  for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) cov += markShape((x - 0.5 + (i + 0.5) / 4) * scale, (y - 0.5 + (j + 0.5) / 4) * scale);
  return [0, 0, 0, Math.round((255 * cov) / 16)];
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

module.exports = Object.assign(function makeIcons(root) {
  const build = path.join(root, "build");
  const main = path.join(root, "dist/main");
  mkdirSync(build, { recursive: true });
  mkdirSync(main, { recursive: true });
  writeFileSync(path.join(build, "icon.png"), png(1024, appIcon));
  writeFileSync(path.join(main, "trayTemplate.png"), png(18, trayIcon));
  writeFileSync(path.join(main, "trayTemplate@2x.png"), png(36, trayIcon));
  writeFileSync(path.join(main, "tray.png"), png(16, winTrayIcon));
  writeFileSync(path.join(main, "tray@2x.png"), png(32, winTrayIcon));
}, { favicon: (size) => png(size, winTrayIcon) });

if (require.main === module) module.exports(path.resolve(__dirname, ".."));
