// Draws the panel's icon (src/panel/assets/icon.svg) as PNG files for phones: the home screen icon on iPhone and iPad
// (apple-touch-icon, 180 px) and the web app manifest's 192 and 512 px icons. No dependencies: the icon is two squares
// and one polygon, filled with 4 × 4 samples per pixel for smooth edges, written with node:zlib.
//   node scripts/make-icons.js
import { deflateSync } from "node:zlib";
import { writeFileSync } from "node:fs";

const INK = [0x1c, 0x1b, 0x1b];
const BONE = [0xfc, 0xf9, 0xf8];
const RED = [0xff, 0x3e, 0x3e];
// The glyph, on the SVG's 120 × 120 grid: M26 30h42v40H44L26 90z
const GLYPH = [[26, 30], [68, 30], [68, 70], [44, 70], [26, 90]];
const BIT = [74, 70, 94, 90]; // x1, y1, x2, y2

const inPolygon = (x, y, poly) => {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
const colourAt = (x, y) => (inPolygon(x, y, GLYPH) ? BONE : x >= BIT[0] && x < BIT[2] && y >= BIT[1] && y < BIT[3] ? RED : INK);

function png(size) {
  const S = 4;
  const raw = Buffer.alloc(size * (size * 3 + 1));
  for (let py = 0; py < size; py++) {
    raw[py * (size * 3 + 1)] = 0; // filter: none
    for (let px = 0; px < size; px++) {
      const sum = [0, 0, 0];
      for (let sy = 0; sy < S; sy++)
        for (let sx = 0; sx < S; sx++) {
          const c = colourAt(((px + (sx + 0.5) / S) * 120) / size, ((py + (sy + 0.5) / S) * 120) / size);
          for (let k = 0; k < 3; k++) sum[k] += c[k];
        }
      for (let k = 0; k < 3; k++) raw[py * (size * 3 + 1) + 1 + px * 3 + k] = Math.round(sum[k] / (S * S));
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour, no alpha: a home screen icon is never see-through
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

const out = new URL("../src/panel/assets/", import.meta.url);
for (const [name, size] of [["apple-touch-icon.png", 180], ["icon-192.png", 192], ["icon-512.png", 512]]) {
  writeFileSync(new URL(name, out), png(size));
  console.log(`${name} ${size}×${size}`);
}
