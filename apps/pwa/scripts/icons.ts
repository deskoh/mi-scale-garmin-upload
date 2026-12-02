// Draws the app icons and writes them to public/icons as PNG (no image dependencies: a tiny rasterizer and PNG
// encoder). Run with `pnpm icons` after changing the design; the output is committed.
//
// Design: an orange tile with a white bathroom scale whose display shows an upward arrow.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';

type RGBA = [number, number, number, number];
const ORANGE: RGBA = [255, 105, 0, 255];
const WHITE: RGBA = [255, 255, 255, 255];
const INK: RGBA = [40, 40, 48, 255];

/** Signed distance to a rounded rectangle centred at (cx, cy); negative inside. Units: fraction of icon size. */
function roundRect(x: number, y: number, cx: number, cy: number, w: number, h: number, r: number) {
  const qx = Math.abs(x - cx) - w / 2 + r;
  const qy = Math.abs(y - cy) - h / 2 + r;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/** Distance to a line segment, minus half its width. */
function segment(x: number, y: number, ax: number, ay: number, bx: number, by: number, width: number) {
  const px = x - ax;
  const py = y - ay;
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - t * dx, py - t * dy) - width / 2;
}

interface Layer {
  color: RGBA;
  /** Signed distance in icon units (0..1). */
  sdf: (x: number, y: number) => number;
}

/** `glyph` scales the scale drawing around the centre; `fullBleed` fills the whole square (maskable icons). */
function layers(glyph: number, fullBleed: boolean): Layer[] {
  const g = (v: number) => 0.5 + (v - 0.5) * glyph; // position in glyph space -> icon space
  const s = (v: number) => v * glyph; // size in glyph space -> icon space
  const arrow = (ax: number, ay: number, bx: number, by: number): Layer => ({
    color: ORANGE,
    sdf: (x, y) => segment(x, y, g(ax), g(ay), g(bx), g(by), s(0.035)),
  });
  return [
    {
      color: ORANGE,
      sdf: fullBleed ? () => -1 : (x, y) => roundRect(x, y, 0.5, 0.5, 1, 1, 0.22),
    },
    // scale platform
    { color: WHITE, sdf: (x, y) => roundRect(x, y, 0.5, g(0.52), s(0.62), s(0.62), s(0.13)) },
    // display
    { color: INK, sdf: (x, y) => roundRect(x, y, 0.5, g(0.37), s(0.3), s(0.15), s(0.04)) },
    // upward arrow on the display (upload)
    arrow(0.5, 0.41, 0.5, 0.33),
    arrow(0.5, 0.325, 0.465, 0.36),
    arrow(0.5, 0.325, 0.535, 0.36),
    // feet pads
    { color: [235, 235, 240, 255], sdf: (x, y) => roundRect(x, y, g(0.39), g(0.64), s(0.13), s(0.2), s(0.06)) },
    { color: [235, 235, 240, 255], sdf: (x, y) => roundRect(x, y, g(0.61), g(0.64), s(0.13), s(0.2), s(0.06)) },
  ];
}

function render(size: number, glyph: number, fullBleed: boolean): Buffer {
  const ls = layers(glyph, fullBleed);
  const px = Buffer.alloc(size * size * 4);
  const SS = 4; // supersampling per axis
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const u = (x + (sx + 0.5) / SS) / size;
          const v = (y + (sy + 0.5) / SS) / size;
          let c: RGBA = [0, 0, 0, 0];
          for (const l of ls) if (l.sdf(u, v) <= 0) c = l.color;
          const alpha = c[3] / 255;
          r += c[0] * alpha;
          g += c[1] * alpha;
          b += c[2] * alpha;
          a += alpha;
        }
      }
      const i = (y * size + x) * 4;
      px[i] = a ? Math.round(r / a) : 0;
      px[i + 1] = a ? Math.round(g / a) : 0;
      px[i + 2] = a ? Math.round(b / a) : 0;
      px[i + 3] = Math.round((a / (SS * SS)) * 255);
    }
  }
  return encodePng(size, size, px);
}

function encodePng(width: number, height: number, rgba: Buffer): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const out = join(import.meta.dirname, '..', 'public', 'icons');
mkdirSync(out, { recursive: true });
const icons: [name: string, size: number, glyph: number, fullBleed: boolean][] = [
  ['icon-192.png', 192, 1, false],
  ['icon-512.png', 512, 1, false],
  // Maskable: launchers crop to a circle or squircle; keep the drawing inside the central 80% safe zone.
  ['maskable-512.png', 512, 0.78, true],
  // iOS rounds the corners itself and shows transparency as black.
  ['apple-touch-icon.png', 180, 0.9, true],
  ['favicon-32.png', 32, 1, false],
];
for (const [name, size, glyph, fullBleed] of icons) {
  writeFileSync(join(out, name), render(size, glyph, fullBleed));
  console.log(`wrote public/icons/${name}`);
}
