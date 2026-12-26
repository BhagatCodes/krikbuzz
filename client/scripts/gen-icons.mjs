/**
 * Generates the PWA icons straight into client/public.
 *
 * There is no image library in this repo, so this writes PNGs by hand:
 * raw RGBA -> filter byte -> deflate -> IHDR/IDAT/IEND chunks with CRC32.
 * Circles get analytic anti-aliasing (coverage from the distance field),
 * which keeps the edges clean at both 192 and 512 px.
 *
 * Run: node scripts/gen-icons.mjs
 */
import { deflateSync } from "node:zlib";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "public");

/* -------------------------------- palette ------------------------------- */
const BG = [11, 18, 32]; // pitch  #0b1220
const BALL = [248, 113, 113]; // wicket #f87171 - cricket red
const SEAM = [254, 202, 202]; // #fecaca

/* --------------------------------- CRC32 -------------------------------- */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter type 0 (None)
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/* --------------------------------- drawing ------------------------------ */
const clamp = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
/** 1 inside `edge`, 0 outside, smooth across ~1px. */
const coverage = (dist, edge) => clamp(edge - dist + 0.5);
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

function draw(size, { maskable }) {
  const rgba = Buffer.alloc(size * size * 4);
  const cx = size / 2;
  const cy = size / 2;
  // Maskable icons must keep artwork inside the central 80% safe zone.
  const ballR = size * (maskable ? 0.3 : 0.34);
  const seamHalf = Math.max(1, size * 0.016);
  const stitchHalfW = Math.max(1, size * 0.055);
  const stitchHalfH = Math.max(1, size * 0.011);
  const stitchOffsets = [-0.2, -0.11, 0.11, 0.2].map((f) => f * size);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x + 0.5 - cx;
      const dy = y + 0.5 - cy;

      let color = BG;

      const ball = coverage(Math.hypot(dx, dy), ballR);
      if (ball > 0) color = mix(BG, BALL, ball);

      // Vertical seam, clipped to the ball.
      if (ball > 0) {
        const seam = coverage(Math.abs(dx), seamHalf) * ball;
        if (seam > 0) color = mix(color, SEAM, seam);

        // Stitches: short bars either side of the seam.
        for (const oy of stitchOffsets) {
          const inX = Math.abs(dx) > seamHalf && Math.abs(dx) < seamHalf + stitchHalfW;
          const inY = Math.abs(dy - oy) < stitchHalfH;
          if (inX && inY) {
            const edge = Math.min(
              Math.abs(Math.abs(dx) - (seamHalf + stitchHalfW)) + 0.5,
              Math.abs(Math.abs(dy - oy) - stitchHalfH) + 0.5
            );
            const s = coverage(edge, 0.5) * ball;
            if (s > 0) color = mix(color, SEAM, s);
          }
        }
      }

      const i = (y * size + x) * 4;
      rgba[i] = color[0];
      rgba[i + 1] = color[1];
      rgba[i + 2] = color[2];
      rgba[i + 3] = 255;
    }
  }
  return encodePng(size, size, rgba);
}

mkdirSync(OUT, { recursive: true });
const targets = [
  ["icon-192.png", 192, false],
  ["icon-512.png", 512, false],
  ["maskable-512.png", 512, true],
];
for (const [name, size, maskable] of targets) {
  const buf = draw(size, { maskable });
  writeFileSync(join(OUT, name), buf);
  console.log(`wrote public/${name} (${size}x${size}, ${buf.length} bytes)`);
}
