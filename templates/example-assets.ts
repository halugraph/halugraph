/**
 * Generates the attachment files of the seeded example graph `graphs/examples/sketch-to-app.yml`
 * (spec §4.3, §12) — deterministically, byte for byte, on any machine:
 *
 *  - `assets/<sha256[0:16]>-tap-the-bell.sketch.png` — a layout sketch as the built-in sketch pad saves it:
 *    an RGB PNG of the drawing plus an `iTXt` chunk `vibegraph-sketch` holding the editable strokes as
 *    JSON (the format of src/ui/attachments/sketch/model.ts), so "Edit sketch" reopens it and the
 *    compiler agent's Read tool sees a real picture;
 *  - `assets/<sha256[0:16]>-chime.wav` — a soft bell chime (440 Hz, 0.8 s, 16-bit mono, 22.05 kHz),
 *    embedded in the compiled app.
 *
 * Determinism: only IEEE-754 arithmetic that is exact or correctly rounded everywhere (+ − × ÷, sqrt) —
 * sines, cosines and exponentials are Taylor series / repeated products, never Math.sin/exp/hypot (their
 * last bit may differ between JavaScript engines); randomness is a fixed-seed mulberry32; the PNG is
 * compressed by the small DEFLATE encoder below (fixed Huffman codes, greedy LZ77), not by zlib, whose
 * output may change between zlib versions. `example-assets.test.ts` checks that the committed files equal
 * what this module generates.
 *
 * Regenerate (rewrites the files and the references in the example graph):
 *   npx tsx templates/example-assets.ts
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Deterministic math
// ---------------------------------------------------------------------------

const PI = 3.141592653589793;
const TAU = 2 * PI;

/** sin(x) by a Taylor series after range reduction to [-π, π] (exact-operation arithmetic only). */
export function dsin(x: number): number {
  let r = x - TAU * Math.floor((x + PI) / TAU);
  // fold into [-π/2, π/2]: sin(π − r) = sin(r)
  if (r > PI / 2) r = PI - r;
  else if (r < -PI / 2) r = -PI - r;
  const r2 = r * r;
  let term = r;
  let sum = r;
  for (let n = 1; n <= 12; n++) {
    term *= -r2 / ((2 * n) * (2 * n + 1));
    sum += term;
  }
  return sum;
}

export function dcos(x: number): number {
  return dsin(x + PI / 2);
}

/** A small seeded PRNG (mulberry32): same seed → same sequence everywhere. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// The sketch (src/ui/attachments/sketch/model.ts, format "vibegraph-sketch" version 1)
// ---------------------------------------------------------------------------

type Pt = [number, number];
type SketchPoint = [number, number, number];

export type SketchStroke =
  | { id: string; kind: 'pen'; color: string; width: number; points: SketchPoint[] }
  | { id: string; kind: 'line' | 'arrow' | 'rect' | 'ellipse'; color: string; width: number; from: Pt; to: Pt; fill?: true };

export interface SketchDoc {
  format: 'vibegraph-sketch';
  version: 1;
  width: number;
  height: number;
  paper: 'white';
  strokes: SketchStroke[];
}

/** The sketch pad's palette (model.ts PALETTE). */
const INK = '#1d1d1f';
const TOMATO = '#e5484d';
const TANGERINE = '#f76b15';
const SKY = '#0090ff';
const VIOLET = '#8e4ec6';
/** model.ts FILL_ALPHA: the soft tint inside a filled rect / ellipse. */
const FILL_ALPHA = 0.18;

/**
 * Capital letters as pen strokes on a 4 × 6 grid (x right, y down) — the artist wrote the labels with
 * the pen, so they stay pen strokes in the sketch (what the PNG shows is exactly what the pad reopens).
 */
const GLYPHS: Record<string, Pt[][]> = {
  A: [[[0, 6], [2, 0], [4, 6]], [[1, 3.6], [3, 3.6]]],
  B: [[[0, 6], [0, 0], [3, 0], [4, 1], [4, 2], [3, 3], [0, 3]], [[3, 3], [4, 4], [4, 5], [3, 6], [0, 6]]],
  C: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 5], [1, 6], [3, 6], [4, 5]]],
  D: [[[0, 0], [0, 6], [3, 6], [4, 5], [4, 1], [3, 0], [0, 0]]],
  E: [[[4, 0], [0, 0], [0, 6], [4, 6]], [[0, 3], [3, 3]]],
  G: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 5], [1, 6], [3, 6], [4, 5], [4, 3.5], [2.5, 3.5]]],
  H: [[[0, 0], [0, 6]], [[4, 0], [4, 6]], [[0, 3], [4, 3]]],
  I: [[[2, 0], [2, 6]], [[1, 0], [3, 0]], [[1, 6], [3, 6]]],
  K: [[[0, 0], [0, 6]], [[4, 0], [0, 3.6]], [[1.4, 2.6], [4, 6]]],
  L: [[[0, 0], [0, 6], [4, 6]]],
  M: [[[0, 6], [0, 0], [2, 3.6], [4, 0], [4, 6]]],
  N: [[[0, 6], [0, 0], [4, 6], [4, 0]]],
  O: [[[1, 0], [3, 0], [4, 1], [4, 5], [3, 6], [1, 6], [0, 5], [0, 1], [1, 0]]],
  P: [[[0, 6], [0, 0], [3, 0], [4, 1], [4, 2], [3, 3], [0, 3]]],
  R: [[[0, 6], [0, 0], [3, 0], [4, 1], [4, 2], [3, 3], [0, 3]], [[2, 3], [4, 6]]],
  S: [[[4, 1], [3, 0], [1, 0], [0, 1], [0, 2], [1, 3], [3, 3], [4, 4], [4, 5], [3, 6], [1, 6], [0, 5]]],
  T: [[[0, 0], [4, 0]], [[2, 0], [2, 6]]],
  U: [[[0, 0], [0, 5], [1, 6], [3, 6], [4, 5], [4, 0]]],
  W: [[[0, 0], [1, 6], [2, 3], [3, 6], [4, 0]]],
  Y: [[[0, 0], [2, 3], [4, 0]], [[2, 3], [2, 6]]],
  '.': [[[1.8, 5.7], [2.2, 6]]],
  ',': [[[2, 5.4], [1.4, 7]]],
  '!': [[[2, 0], [2, 4.2]], [[1.8, 5.7], [2.2, 6]]],
  '+': [[[0.5, 3], [3.5, 3]], [[2, 1.5], [2, 4.5]]],
};

const r2 = (v: number) => Math.round(v * 100) / 100;

/** Build the example sketch: the "Tap the bell" app, as an artist would scribble it (1280 × 800, white paper). */
export function buildSketch(): SketchDoc {
  const rand = mulberry32(0x5eed);
  const strokes: SketchStroke[] = [];
  let n = 0;
  const id = () => `s${++n}`;
  const wobble = (amount: number) => (rand() - 0.5) * 2 * amount;
  const pen = (color: string, width: number, pts: Pt[], jitter = 0.8) => {
    strokes.push({ id: id(), kind: 'pen', color, width, points: pts.map(([x, y]) => [r2(x + wobble(jitter)), r2(y + wobble(jitter)), 0.5]) });
  };
  const shape = (kind: 'line' | 'arrow' | 'rect' | 'ellipse', color: string, width: number, from: Pt, to: Pt, fill = false) => {
    strokes.push({ id: id(), kind, color, width, from, to, ...(fill ? { fill: true as const } : {}) });
  };
  /** Handwritten capitals: `size` = letter height in px, (x, y) = top-left of the first letter. */
  const write = (text: string, x: number, y: number, size: number, color: string, width: number) => {
    const unit = size / 6;
    let cx = x;
    for (const ch of text) {
      if (ch === ' ') {
        cx += unit * 3.6;
        continue;
      }
      const glyph = GLYPHS[ch];
      if (!glyph) throw new Error(`no glyph for ${JSON.stringify(ch)}`);
      for (const line of glyph) pen(color, width, line.map(([gx, gy]) => [cx + gx * unit, y + gy * unit]), unit * 0.12);
      cx += unit * 5.6;
    }
  };
  const textWidth = (text: string, size: number) => {
    const unit = size / 6;
    return [...text].reduce((w, ch) => w + (ch === ' ' ? unit * 3.6 : unit * 5.6), 0) - unit * 1.6;
  };
  const centered = (text: string, cx: number, y: number, size: number, color: string, width: number) => write(text, cx - textWidth(text, size) / 2, y, size, color, width);

  // the page (a phone-ish app screen in a landscape sketch)
  shape('rect', INK, 4, [360, 40], [920, 760]);
  // title
  centered('TAP THE BELL', 640, 96, 46, INK, 4);
  pen(INK, 2, [[440, 168], [640, 172], [840, 167]], 1.5);
  // the big round button with a bell inside
  shape('ellipse', TOMATO, 8, [470, 230], [810, 570], true);
  const bell: Pt[] = [
    [566, 470], [582, 458], [590, 430], [592, 392], [600, 356], [618, 330], [640, 322],
    [662, 330], [680, 356], [688, 392], [690, 430], [698, 458], [714, 470], [566, 470],
  ];
  pen(INK, 6, bell, 1.2);
  shape('ellipse', INK, 5, [630, 300], [650, 320]);
  shape('ellipse', INK, 5, [626, 474], [654, 502], true);
  // it rings: sound waves on both sides
  for (const [i, r] of [[0, 34], [1, 58]] as const) {
    const arc = (cx: number, dir: 1 | -1): Pt[] => {
      const out: Pt[] = [];
      for (let k = 0; k <= 8; k++) {
        const t = -0.7 + (1.4 * k) / 8;
        out.push([cx + dir * r * dcos(t), 400 + r * dsin(t)]);
      }
      return out;
    };
    pen(TANGERINE, 5 - i, arc(720, 1), 1);
    pen(TANGERINE, 5 - i, arc(560, -1), 1);
  }
  // status line under the button
  centered('RINGING...', 640, 612, 34, INK, 3);
  pen(INK, 2, [[520, 672], [760, 668]], 1.5);
  // notes for the compiler, outside the page
  write('BIG + ROUND,', 960, 250, 26, SKY, 3);
  write('GLOWS WHEN', 960, 296, 26, SKY, 3);
  write('IT RINGS', 960, 342, 26, SKY, 3);
  shape('arrow', SKY, 4, [956, 330], [822, 400]);
  write('SHOWS', 960, 610, 26, SKY, 3);
  write('RINGING...', 960, 656, 26, SKY, 3);
  shape('arrow', SKY, 4, [956, 650], [790, 632]);
  write('DARK, CALM', 60, 90, 26, VIOLET, 3);
  write('PAGE', 60, 136, 26, VIOLET, 3);
  shape('arrow', VIOLET, 4, [196, 150], [372, 212]);
  return { format: 'vibegraph-sketch', version: 1, width: 1280, height: 800, paper: 'white', strokes };
}

/** The sketch JSON exactly as the sketch pad's `serializeSketch` writes it (compact, format first). */
export function sketchJson(doc: SketchDoc): string {
  return JSON.stringify({
    format: doc.format,
    version: doc.version,
    width: doc.width,
    height: doc.height,
    paper: doc.paper,
    strokes: doc.strokes.map((s) =>
      s.kind === 'pen'
        ? { id: s.id, kind: s.kind, color: s.color, width: s.width, points: s.points }
        : { id: s.id, kind: s.kind, color: s.color, width: s.width, from: s.from, to: s.to, ...(s.fill ? { fill: true } : {}) },
    ),
  });
}

// ---------------------------------------------------------------------------
// Rasterizer (anti-aliased round-capped polylines, soft fills)
// ---------------------------------------------------------------------------

function hexColor(hex: string): [number, number, number] {
  const v = hex.slice(1);
  return [parseInt(v.slice(0, 2), 16), parseInt(v.slice(2, 4), 16), parseInt(v.slice(4, 6), 16)];
}

/** The centre lines of a stroke, like model.ts `strokePolylines` (ellipse: 64 segments; arrow: shaft + head). */
function polylines(s: SketchStroke): Pt[][] {
  switch (s.kind) {
    case 'pen':
      return [s.points.map(([x, y]) => [x, y] as Pt)];
    case 'line':
      return [[s.from, s.to]];
    case 'arrow': {
      // model.ts arrowHead: size max(12, 3.5 w), barbs ±π/7 around the shaft direction
      const size = Math.max(12, s.width * 3.5);
      const dx = s.to[0] - s.from[0];
      const dy = s.to[1] - s.from[1];
      const len = Math.sqrt(dx * dx + dy * dy) || 1;
      const ux = dx / len;
      const uy = dy / len;
      const c = dcos(PI / 7);
      const sn = dsin(PI / 7);
      const barb = (sign: 1 | -1): Pt => [s.to[0] - size * (ux * c + sign * uy * sn), s.to[1] - size * (uy * c - sign * ux * sn)];
      return [[s.from, s.to], [barb(-1), s.to, barb(1)]];
    }
    case 'rect': {
      const [x0, x1] = [Math.min(s.from[0], s.to[0]), Math.max(s.from[0], s.to[0])];
      const [y0, y1] = [Math.min(s.from[1], s.to[1]), Math.max(s.from[1], s.to[1])];
      return [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]];
    }
    case 'ellipse': {
      const cx = (s.from[0] + s.to[0]) / 2;
      const cy = (s.from[1] + s.to[1]) / 2;
      const rx = Math.abs(s.to[0] - s.from[0]) / 2;
      const ry = Math.abs(s.to[1] - s.from[1]) / 2;
      const out: Pt[] = [];
      for (let i = 0; i <= 64; i++) out.push([cx + rx * dcos((i / 64) * TAU), cy + ry * dsin((i / 64) * TAU)]);
      return [out];
    }
  }
}

/** Renders the sketch to RGB bytes (width × height × 3), white paper, strokes in order. */
export function renderSketch(doc: SketchDoc): Uint8Array {
  const { width: W, height: H } = doc;
  const rgb = new Float64Array(W * H * 3).fill(255);
  const cover = new Float64Array(W * H);
  const blend = (color: string, alpha: number, x0: number, y0: number, x1: number, y1: number) => {
    const [r, g, b] = hexColor(color);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const i = y * W + x;
        const a = cover[i] * alpha;
        if (a > 0) {
          rgb[i * 3] += (r - rgb[i * 3]) * a;
          rgb[i * 3 + 1] += (g - rgb[i * 3 + 1]) * a;
          rgb[i * 3 + 2] += (b - rgb[i * 3 + 2]) * a;
        }
        cover[i] = 0;
      }
    }
  };
  for (const s of doc.strokes) {
    const half = s.width / 2; // pen at pressure 0.5: pressureWidth(w, 0.5) = w
    const lines = polylines(s);
    let bx0 = W;
    let by0 = H;
    let bx1 = 0;
    let by1 = 0;
    const grow = (x0: number, y0: number, x1: number, y1: number) => {
      bx0 = Math.min(bx0, Math.max(0, Math.floor(x0)));
      by0 = Math.min(by0, Math.max(0, Math.floor(y0)));
      bx1 = Math.max(bx1, Math.min(W - 1, Math.ceil(x1)));
      by1 = Math.max(by1, Math.min(H - 1, Math.ceil(y1)));
    };
    // soft fill first (a separate layer at FILL_ALPHA), then the outline
    if (s.kind !== 'pen' && s.fill) {
      const cx = (s.from[0] + s.to[0]) / 2;
      const cy = (s.from[1] + s.to[1]) / 2;
      const rx = Math.abs(s.to[0] - s.from[0]) / 2;
      const ry = Math.abs(s.to[1] - s.from[1]) / 2;
      grow(cx - rx, cy - ry, cx + rx, cy + ry);
      for (let y = by0; y <= by1; y++) {
        for (let x = bx0; x <= bx1; x++) {
          const nx = (x + 0.5 - cx) / rx;
          const ny = (y + 0.5 - cy) / ry;
          cover[y * W + x] = s.kind === 'rect' || nx * nx + ny * ny <= 1 ? 1 : 0;
        }
      }
      blend(s.color, FILL_ALPHA, bx0, by0, bx1, by1);
      bx0 = W;
      by0 = H;
      bx1 = 0;
      by1 = 0;
    }
    for (const line of lines) {
      for (let k = 0; k < line.length; k++) {
        const a = line[k];
        const b = line[Math.min(k + 1, line.length - 1)];
        const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) - half - 1));
        const x1 = Math.min(W - 1, Math.ceil(Math.max(a[0], b[0]) + half + 1));
        const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1]) - half - 1));
        const y1 = Math.min(H - 1, Math.ceil(Math.max(a[1], b[1]) + half + 1));
        grow(x0, y0, x1, y1);
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];
        const len2 = dx * dx + dy * dy;
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            const px = x + 0.5 - a[0];
            const py = y + 0.5 - a[1];
            let t = len2 === 0 ? 0 : (px * dx + py * dy) / len2;
            t = t < 0 ? 0 : t > 1 ? 1 : t;
            const ex = px - t * dx;
            const ey = py - t * dy;
            const c = half + 0.5 - Math.sqrt(ex * ex + ey * ey);
            const i = y * W + x;
            if (c > cover[i]) cover[i] = c > 1 ? 1 : c;
          }
        }
      }
    }
    if (bx1 >= bx0 && by1 >= by0) blend(s.color, 1, bx0, by0, bx1, by1);
  }
  const out = new Uint8Array(W * H * 3);
  for (let i = 0; i < out.length; i++) out[i] = Math.round(rgb[i]);
  return out;
}

// ---------------------------------------------------------------------------
// PNG encoder (RGB 8-bit, adaptive filters, fixed-Huffman DEFLATE, iTXt)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (const v of bytes) {
    a = (a + v) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

class BitWriter {
  private bytes: number[] = [];
  private cur = 0;
  private n = 0;
  /** Write `count` bits of `value`, least significant first (DEFLATE's bit order). */
  bits(value: number, count: number): void {
    for (let i = 0; i < count; i++) {
      this.cur |= ((value >>> i) & 1) << this.n;
      if (++this.n === 8) {
        this.bytes.push(this.cur);
        this.cur = 0;
        this.n = 0;
      }
    }
  }
  /** Write a Huffman code (most significant bit first). */
  code(value: number, count: number): void {
    for (let i = count - 1; i >= 0; i--) this.bits((value >>> i) & 1, 1);
  }
  finish(): Uint8Array {
    if (this.n > 0) this.bytes.push(this.cur);
    return Uint8Array.from(this.bytes);
  }
}

const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function writeLiteralLength(w: BitWriter, sym: number): void {
  if (sym < 144) w.code(0x30 + sym, 8);
  else if (sym < 256) w.code(0x190 + sym - 144, 9);
  else if (sym < 280) w.code(sym - 256, 7);
  else w.code(0xc0 + sym - 280, 8);
}

/** zlib stream (RFC 1950/1951): one fixed-Huffman block, greedy LZ77 with a hash chain. Deterministic. */
export function deflateFixed(data: Uint8Array): Uint8Array {
  const w = new BitWriter();
  w.bits(1, 1); // BFINAL
  w.bits(1, 2); // BTYPE = 01 (fixed Huffman)
  const WINDOW = 32768;
  const head = new Map<number, number>();
  const prev = new Int32Array(data.length).fill(-1);
  const hash = (i: number) => (data[i] << 16) | (data[i + 1] << 8) | data[i + 2];
  const insert = (i: number) => {
    if (i + 2 >= data.length) return;
    const h = hash(i);
    prev[i] = head.get(h) ?? -1;
    head.set(h, i);
  };
  let i = 0;
  while (i < data.length) {
    let bestLen = 0;
    let bestDist = 0;
    if (i + 2 < data.length) {
      let cand = head.get(hash(i)) ?? -1;
      let chain = 0;
      while (cand >= 0 && i - cand <= WINDOW && chain++ < 64) {
        let len = 0;
        while (len < 258 && i + len < data.length && data[cand + len] === data[i + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = i - cand;
          if (len === 258) break;
        }
        cand = prev[cand];
      }
    }
    if (bestLen >= 3) {
      let li = LENGTH_BASE.length - 1;
      while (LENGTH_BASE[li] > bestLen) li--;
      writeLiteralLength(w, 257 + li);
      w.bits(bestLen - LENGTH_BASE[li], LENGTH_EXTRA[li]);
      let di = DIST_BASE.length - 1;
      while (DIST_BASE[di] > bestDist) di--;
      w.code(di, 5);
      w.bits(bestDist - DIST_BASE[di], DIST_EXTRA[di]);
      for (let k = 0; k < bestLen; k++) insert(i + k);
      i += bestLen;
    } else {
      writeLiteralLength(w, data[i]);
      insert(i);
      i++;
    }
  }
  writeLiteralLength(w, 256);
  const body = w.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let k = 0; k < 4; k++) out[4 + k] = type.charCodeAt(k);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** PNG filter per row: the one with the smallest sum of absolute (signed) values (the usual heuristic). */
function filterRows(rgb: Uint8Array, width: number, height: number): Uint8Array {
  const stride = width * 3;
  const out = new Uint8Array(height * (stride + 1));
  const candidate = new Uint8Array(stride);
  const best = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = rgb.subarray(y * stride, (y + 1) * stride);
    const up = y > 0 ? rgb.subarray((y - 1) * stride, y * stride) : null;
    let bestType = 0;
    let bestScore = Infinity;
    for (let type = 0; type <= 4; type++) {
      let score = 0;
      for (let x = 0; x < stride; x++) {
        const a = x >= 3 ? row[x - 3] : 0;
        const b = up ? up[x] : 0;
        const c = up && x >= 3 ? up[x - 3] : 0;
        let pred = 0;
        if (type === 1) pred = a;
        else if (type === 2) pred = b;
        else if (type === 3) pred = (a + b) >> 1;
        else if (type === 4) {
          const p = a + b - c;
          const pa = Math.abs(p - a);
          const pb = Math.abs(p - b);
          const pc = Math.abs(p - c);
          pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        }
        const v = (row[x] - pred) & 0xff;
        candidate[x] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        bestType = type;
        best.set(candidate);
      }
    }
    out[y * (stride + 1)] = bestType;
    out.set(best, y * (stride + 1) + 1);
  }
  return out;
}

/** iTXt data: keyword, NUL, compression flag 0, method 0, empty language tag + translated keyword, UTF-8 text. */
export function iTxtData(keyword: string, text: string): Uint8Array {
  const enc = new TextEncoder();
  const k = enc.encode(keyword);
  const t = enc.encode(text);
  const out = new Uint8Array(k.length + 5 + t.length);
  out.set(k, 0);
  // bytes k.length .. k.length+4 are: NUL, compression flag 0, method 0, NUL (language), NUL (translated)
  out.set(t, k.length + 5);
  return out;
}

export const SKETCH_KEYWORD = 'vibegraph-sketch';

/** A PNG (RGB, 8 bit) of `rgb` with the sketch JSON in an iTXt chunk before the image data. */
export function encodePng(rgb: Uint8Array, width: number, height: number, sketch: string): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: RGB
  const parts = [
    Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10),
    chunk('IHDR', ihdr),
    chunk('iTXt', iTxtData(SKETCH_KEYWORD, sketch)),
    chunk('IDAT', deflateFixed(filterRows(rgb, width, height))),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

// ---------------------------------------------------------------------------
// The chime (WAV, PCM 16-bit mono)
// ---------------------------------------------------------------------------

export const CHIME = { sampleRate: 22050, seconds: 0.8, frequency: 440 } as const;

/**
 * A soft bell: 440 Hz with two quiet inharmonic partials (×2.76, ×5.4), a 6 ms attack and exponential
 * decays (faster for the higher partials), peaking around −6 dBFS. Samples are 16-bit little-endian.
 */
export function chimeSamples(): Int16Array {
  const { sampleRate, seconds, frequency } = CHIME;
  const count = Math.round(sampleRate * seconds);
  const partials = [
    { ratio: 1, gain: 0.42, decay: 0.9990 },
    { ratio: 2.76, gain: 0.1, decay: 0.9975 },
    { ratio: 5.4, gain: 0.04, decay: 0.9955 },
  ];
  const out = new Int16Array(count);
  const attack = Math.round(sampleRate * 0.006);
  const env = partials.map(() => 1);
  const fadeOut = Math.round(sampleRate * 0.05);
  for (let i = 0; i < count; i++) {
    const t = i / sampleRate;
    let v = 0;
    partials.forEach((p, k) => {
      v += p.gain * env[k] * dsin(TAU * frequency * p.ratio * t);
      env[k] *= p.decay;
    });
    if (i < attack) v *= i / attack;
    if (i >= count - fadeOut) v *= (count - i) / fadeOut;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
  }
  return out;
}

export function encodeWav(samples: Int16Array, sampleRate: number): Uint8Array {
  const out = new Uint8Array(44 + samples.length * 2);
  const v = new DataView(out.buffer);
  const ascii = (o: number, s: string) => {
    for (let k = 0; k < s.length; k++) out[o + k] = s.charCodeAt(k);
  };
  ascii(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  v.setUint32(16, 16, true); // PCM fmt chunk size
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, 1, true); // mono
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true); // byte rate
  v.setUint16(32, 2, true); // block align
  v.setUint16(34, 16, true); // bits per sample
  ascii(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  samples.forEach((s, k) => v.setInt16(44 + k * 2, s, true));
  return out;
}

// ---------------------------------------------------------------------------
// The files
// ---------------------------------------------------------------------------

export interface ExampleAsset {
  /** Original file name (what the artist attached). */
  original: string;
  /** Content-addressed project path `assets/<sha256[0:16]>-<name>` (spec §12). */
  file: string;
  sha256: string;
  mime: string;
  bytes: Uint8Array;
}

function asset(original: string, mime: string, bytes: Uint8Array): ExampleAsset {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  // the original names are already sanitized (lower-case letters, digits, '-' and '.')
  return { original, file: `assets/${sha256.slice(0, 16)}-${original}`, sha256, mime, bytes };
}

/** The two attachment files of graphs/examples/sketch-to-app.yml. */
export function exampleAssets(): { sketch: ExampleAsset; chime: ExampleAsset } {
  const doc = buildSketch();
  const png = encodePng(renderSketch(doc), doc.width, doc.height, sketchJson(doc));
  return {
    sketch: asset('tap-the-bell.sketch.png', 'image/png', png),
    chime: asset('chime.wav', 'audio/wav', encodeWav(chimeSamples(), CHIME.sampleRate)),
  };
}

export const EXAMPLE_GRAPH = 'graphs/examples/sketch-to-app.yml';

/** Writes the files into `projectDir/assets/` (removing older generations) and points the example graph at them. */
export function writeExampleAssets(projectDir: string): ExampleAsset[] {
  const { sketch, chime } = exampleAssets();
  const dir = path.join(projectDir, 'assets');
  fs.mkdirSync(dir, { recursive: true });
  let graph = fs.existsSync(path.join(projectDir, EXAMPLE_GRAPH)) ? fs.readFileSync(path.join(projectDir, EXAMPLE_GRAPH), 'utf8') : null;
  for (const a of [sketch, chime]) {
    for (const old of fs.readdirSync(dir)) {
      if (old.endsWith(`-${a.original}`) && `assets/${old}` !== a.file) fs.rmSync(path.join(dir, old));
    }
    fs.writeFileSync(path.join(projectDir, a.file), a.bytes);
    if (graph !== null) graph = graph.replace(new RegExp(`assets/[0-9a-f]{16}-${a.original.replace(/\./g, '\\.')}`, 'g'), a.file);
  }
  if (graph !== null) fs.writeFileSync(path.join(projectDir, EXAMPLE_GRAPH), graph);
  return [sketch, chime];
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const project = path.join(path.dirname(fileURLToPath(import.meta.url)), 'project');
  for (const a of writeExampleAssets(project)) console.log(`${a.file}  ${a.bytes.length} bytes  ${a.mime}`);
}
