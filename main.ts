import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";

const W = 1024;
const H = 1024;

// ---------- CRC32 (hand-rolled) ----------
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}

function encodePNG(rgba: Uint8Array, w: number, h: number): Buffer {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0; // filter: none
    raw.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------- Canvas ----------
const img = new Uint8Array(W * H * 4);
type RGB = [number, number, number];

function px(x: number, y: number, c: RGB, alpha: number): void {
  if (x < 0 || y < 0 || x >= W || y >= H || alpha <= 0) return;
  if (alpha > 1) alpha = 1;
  const i = (y * W + x) * 4;
  const inv = 1 - alpha;
  img[i] = Math.round(img[i] * inv + c[0] * alpha);
  img[i + 1] = Math.round(img[i + 1] * inv + c[1] * alpha);
  img[i + 2] = Math.round(img[i + 2] * inv + c[2] * alpha);
  img[i + 3] = 255;
}

// Rasterize a shape with 2x2 supersampling for clean anti-aliased edges.
function rasterize(
  x0: number, y0: number, x1: number, y1: number,
  inside: (x: number, y: number) => boolean,
  c: RGB, opacity = 1,
): void {
  const xa = Math.max(0, Math.floor(x0));
  const xb = Math.min(W - 1, Math.ceil(x1));
  const ya = Math.max(0, Math.floor(y0));
  const yb = Math.min(H - 1, Math.ceil(y1));
  for (let y = ya; y <= yb; y++) {
    for (let x = xa; x <= xb; x++) {
      let n = 0;
      if (inside(x + 0.25, y + 0.25)) n++;
      if (inside(x + 0.75, y + 0.25)) n++;
      if (inside(x + 0.25, y + 0.75)) n++;
      if (inside(x + 0.75, y + 0.75)) n++;
      if (n > 0) px(x, y, c, (n / 4) * opacity);
    }
  }
}

function disc(cx: number, cy: number, r: number, c: RGB, opacity = 1): void {
  rasterize(cx - r, cy - r, cx + r, cy + r,
    (x, y) => (x - cx) * (x - cx) + (y - cy) * (y - cy) <= r * r, c, opacity);
}

function ellipse(cx: number, cy: number, rx: number, ry: number, c: RGB, opacity = 1): void {
  rasterize(cx - rx, cy - ry, cx + rx, cy + ry,
    (x, y) => ((x - cx) * (x - cx)) / (rx * rx) + ((y - cy) * (y - cy)) / (ry * ry) <= 1, c, opacity);
}

function rrect(x: number, y: number, w: number, h: number, r: number, c: RGB, opacity = 1): void {
  rasterize(x, y, x + w, y + h, (pxx, pyy) => {
    const cx = x + w / 2, cy = y + h / 2;
    const hx = w / 2 - r, hy = h / 2 - r;
    const qx = Math.abs(pxx - cx) - hx;
    const qy = Math.abs(pyy - cy) - hy;
    const ox = Math.max(qx, 0), oy = Math.max(qy, 0);
    const d = Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
    return d <= 0;
  }, c, opacity);
}

function poly(points: Array<[number, number]>, c: RGB, opacity = 1): void {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of points) {
    x0 = Math.min(x0, x); y0 = Math.min(y0, y);
    x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  }
  rasterize(x0, y0, x1, y1, (x, y) => {
    let inside = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const [xi, yi] = points[i];
      const [xj, yj] = points[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }, c, opacity);
}

function annulus(cx: number, cy: number, rIn: number, rOut: number, c: RGB, opacity = 1): void {
  rasterize(cx - rOut, cy - rOut, cx + rOut, cy + rOut, (x, y) => {
    const d = Math.hypot(x - cx, y - cy);
    return d >= rIn && d <= rOut;
  }, c, opacity);
}

function thickSeg(x1: number, y1: number, x2: number, y2: number, w: number, c: RGB, opacity = 1): void {
  const r = w / 2;
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  rasterize(Math.min(x1, x2) - r, Math.min(y1, y2) - r, Math.max(x1, x2) + r, Math.max(y1, y2) + r,
    (x, y) => {
      let t = len2 === 0 ? 0 : ((x - x1) * dx + (y - y1) * dy) / len2;
      t = Math.max(0, Math.min(1, t));
      const qx = x1 + t * dx - x, qy = y1 + t * dy - y;
      return qx * qx + qy * qy <= r * r;
    }, c, opacity);
}

function arc(cx: number, cy: number, r: number, a0: number, a1: number, w: number, c: RGB, opacity = 1): void {
  const hr = w / 2;
  rasterize(cx - r - hr, cy - r - hr, cx + r + hr, cy + r + hr, (x, y) => {
    const d = Math.hypot(x - cx, y - cy);
    if (Math.abs(d - r) > hr) return false;
    let a = Math.atan2(y - cy, x - cx);
    while (a < a0) a += Math.PI * 2;
    return a <= a1;
  }, c, opacity);
}

function fillRect(x: number, y: number, w: number, h: number, c: RGB): void {
  for (let yy = Math.max(0, y); yy < Math.min(H, y + h); yy++) {
    for (let xx = Math.max(0, x); xx < Math.min(W, x + w); xx++) px(xx, yy, c, 1);
  }
}

function heart(cx: number, cy: number, s: number, c: RGB, opacity = 1): void {
  // s = overall width of the heart
  disc(cx - s * 0.22, cy - s * 0.12, s * 0.24, c, opacity);
  disc(cx + s * 0.22, cy - s * 0.12, s * 0.24, c, opacity);
  poly([[cx - s * 0.44, cy - s * 0.02], [cx + s * 0.44, cy - s * 0.02], [cx, cy + s * 0.42]], c, opacity);
}

// ---------- Tiny 5x7 bitmap font (letters needed for "BREW BUDDY") ----------
const FONT: Record<string, string[]> = {
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  W: ["10001", "10001", "10001", "10001", "10101", "11011", "10001"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
};

function drawText(s: string, x: number, y: number, scale: number, c: RGB): void {
  let cx = x;
  for (const ch of s) {
    if (ch === " ") { cx += 6 * scale; continue; }
    const g = FONT[ch];
    if (!g) { cx += 6 * scale; continue; }
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 5; col++) {
        if (g[row][col] === "1") fillRect(cx + col * scale, y + row * scale, scale, scale, c);
      }
    }
    cx += 6 * scale;
  }
}

// ---------- Palette ----------
const CREAM: RGB = [255, 243, 222];
const CREAM_DARK: RGB = [238, 214, 176];
const TEAL: RGB = [46, 140, 138];
const TEAL_DARK: RGB = [28, 96, 94];
const TEAL_LIGHT: RGB = [127, 196, 190];
const COPPER: RGB = [201, 111, 59];
const ORANGE: RGB = [224, 138, 69];
const OUTLINE: RGB = [58, 46, 40];
const COFFEE: RGB = [90, 52, 24];
const COFFEE_LIGHT: RGB = [122, 74, 38];
const PINK: RGB = [242, 160, 160];
const HEART_RED: RGB = [232, 93, 93];
const WHITE: RGB = [255, 255, 255];
const STEAM: RGB = [214, 196, 172];

// ---------- Scene ----------
function drawScene(): void {
  // Warm cream background with a soft radial glow.
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const d = Math.hypot(x - 512, y - 470);
      const t = Math.min(1, d / 780);
      const r = Math.round(255 - (255 - 239) * t);
      const g = Math.round(247 - (247 - 216) * t);
      const b = Math.round(230 - (230 - 178) * t);
      const i = (y * W + x) * 4;
      img[i] = r; img[i + 1] = g; img[i + 2] = b; img[i + 3] = 255;
    }
  }
  // Extra soft glow right behind the robot.
  for (let y = 60; y < 900; y++) {
    for (let x = 90; x < 934; x++) {
      const d = Math.hypot(x - 512, y - 480);
      if (d < 430) px(x, y, [255, 253, 246], (1 - d / 430) * 0.45);
    }
  }

  // Soft rug + ground shadow under the robot.
  ellipse(512, 872, 305, 48, TEAL_LIGHT, 0.28);
  ellipse(512, 868, 252, 36, OUTLINE, 0.16);

  // ---- Antenna (behind head) ----
  thickSeg(512, 196, 512, 118, 14, OUTLINE);
  thickSeg(512, 196, 512, 118, 8, TEAL_DARK);
  heart(512, 92, 62, HEART_RED);
  disc(500, 82, 6, WHITE, 0.85);

  // ---- Body ----
  rrect(320, 538, 384, 302, 62, OUTLINE);
  rrect(330, 548, 364, 284, 54, TEAL);
  // Belly panel.
  rrect(378, 598, 268, 186, 42, OUTLINE);
  rrect(386, 606, 252, 170, 36, CREAM);
  heart(512, 692, 56, COPPER);
  // Body side shading.
  rrect(330, 548, 40, 284, 54, TEAL_DARK, 0.18);

  // ---- Head ----
  disc(512, 372, 192, OUTLINE);
  disc(512, 372, 184, CREAM);
  // Ear bolts.
  disc(322, 372, 27, OUTLINE);
  disc(322, 372, 20, COPPER);
  disc(322, 372, 9, ORANGE);
  disc(702, 372, 27, OUTLINE);
  disc(702, 372, 20, COPPER);
  disc(702, 372, 9, ORANGE);
  // Head top shine.
  ellipse(440, 260, 90, 34, WHITE, 0.35);

  // ---- Face ----
  // Happy raised eyebrows.
  arc(438, 322, 44, Math.PI * 1.15, Math.PI * 1.85, 10, TEAL_DARK);
  arc(586, 322, 44, Math.PI * 1.15, Math.PI * 1.85, 10, TEAL_DARK);
  // Big glossy eyes.
  ellipse(438, 368, 41, 52, OUTLINE);
  ellipse(586, 368, 41, 52, OUTLINE);
  disc(452, 348, 14, WHITE);
  disc(600, 348, 14, WHITE);
  disc(426, 384, 6, WHITE, 0.9);
  disc(574, 384, 6, WHITE, 0.9);
  // Rosy cheeks.
  ellipse(392, 452, 32, 19, PINK, 0.9);
  ellipse(632, 452, 32, 19, PINK, 0.9);
  // Happy open smile.
  arc(512, 420, 56, Math.PI * 0.14, Math.PI * 0.86, 12, OUTLINE);
  disc(512, 478, 10, OUTLINE);

  // ---- Arms reaching to the mug (behind the mug) ----
  thickSeg(352, 640, 402, 668, 44, OUTLINE);
  thickSeg(352, 640, 402, 668, 32, TEAL);
  thickSeg(672, 640, 622, 668, 44, OUTLINE);
  thickSeg(672, 640, 622, 668, 32, TEAL);

  // ---- Mug ----
  // Handle (behind mug body).
  annulus(650, 672, 34, 56, OUTLINE);
  annulus(650, 672, 40, 50, ORANGE);
  // Mug body.
  rrect(384, 556, 256, 234, 30, OUTLINE);
  rrect(392, 564, 240, 218, 24, ORANGE);
  // Coffee surface.
  ellipse(512, 574, 112, 22, OUTLINE);
  ellipse(512, 572, 104, 18, COFFEE);
  ellipse(512, 570, 66, 11, COFFEE_LIGHT);
  // Cream band with the name.
  rrect(392, 646, 240, 72, 14, CREAM);
  drawText("BREW BUDDY", 422, 664, 3, OUTLINE);
  // Mug shine.
  rrect(408, 596, 18, 120, 9, WHITE, 0.35);

  // ---- Hands gripping the mug (in front) ----
  disc(402, 668, 30, OUTLINE);
  disc(402, 668, 24, CREAM);
  disc(622, 668, 30, OUTLINE);
  disc(622, 668, 24, CREAM);

  // ---- Steam curls above the coffee ----
  const steam1: Array<[number, number]> = [[472, 548], [456, 508], [476, 468], [460, 428]];
  const steam2: Array<[number, number]> = [[556, 548], [572, 508], [552, 468], [568, 428]];
  for (const path of [steam1, steam2]) {
    for (let i = 0; i < path.length - 1; i++) {
      thickSeg(path[i][0], path[i][1], path[i + 1][0], path[i + 1][1], 11, STEAM, 0.85);
    }
    for (const [sx, sy] of path) disc(sx, sy, 6, STEAM, 0.85);
  }

  // ---- Floating hearts near the steam ----
  heart(664, 424, 44, HEART_RED);
  heart(356, 330, 34, PINK);

  // ---- Coffee beans ----
  const beans: Array<[number, number, number]> = [
    [182, 800, 0.5], [848, 806, -0.4], [856, 318, 0.7], [168, 336, -0.6],
  ];
  for (const [bx, by, rot] of beans) {
    ellipse(bx, by, 27, 19, OUTLINE);
    ellipse(bx, by, 22, 15, COFFEE);
    const dx = Math.cos(rot) * 16, dy = Math.sin(rot) * 16;
    thickSeg(bx - dx, by - dy, bx + dx, by + dy, 5, COFFEE_LIGHT);
  }

  // ---- Tiny sparkles ----
  const sparks: Array<[number, number]> = [[300, 210], [724, 226], [806, 560], [216, 560]];
  for (const [sx, sy] of sparks) {
    thickSeg(sx - 12, sy, sx + 12, sy, 6, ORANGE);
    thickSeg(sx, sy - 12, sx, sy + 12, 6, ORANGE);
  }
}

// ---------- Main ----------
function main(): void {
  const outDir = process.env.MAKEFUN_OUTPUT_DIR;
  if (!outDir) throw new Error("MAKEFUN_OUTPUT_DIR is not set");
  mkdirSync(outDir, { recursive: true });
  drawScene();
  const png = encodePNG(img, W, H);
  const outPath = join(outDir, "entry.png");
  writeFileSync(outPath, png);
  try {
    chmodSync(outPath, 0o644);
  } catch {
    // chmod is best-effort only; the file is already written.
  }
}

main();
