/**
 * The attachment files of the seeded example graph `graphs/examples/sketch-to-app.yml` (spec §4.3, §12):
 * they are exactly what `example-assets.ts` generates, content-addressed like uploads, a PNG any decoder
 * reads (checked with zlib, independent of the encoder) whose `halugraph-sketch` iTXt chunk the sketch pad
 * reopens without a warning, and a small, click-free WAV.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { assetFileName, attachmentKind, isAssetPath, sanitizeAssetName } from '../src/shared/attachments';
import { makeRng } from '../src/shared/testHelpers';
import { isTextTemplate } from '../src/server/templates';
import { parseSketch, serializeSketch } from '../src/ui/attachments/sketch/model';
import { readITxt, readPngChunks } from '../src/ui/attachments/sketch/png';
import {
  CHIME,
  EXAMPLE_GRAPH,
  buildSketch,
  chimeSamples,
  crc32,
  dcos,
  deflateFixed,
  dsin,
  exampleAssets,
  mulberry32,
  renderSketch,
  sketchJson,
  writeExampleAssets,
} from './example-assets';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT = path.join(HERE, 'project');

const generated = exampleAssets();
const ASSETS = [generated.sketch, generated.chime];

describe('deterministic building blocks', () => {
  it('dsin / dcos match Math.sin / Math.cos to 1e-12 over many periods', () => {
    const rng = makeRng(0x51e);
    for (let i = 0; i < 20000; i++) {
      const x = (rng.next() - 0.5) * 2000;
      expect(Math.abs(dsin(x) - Math.sin(x)), `seed 0x51e, x=${x}`).toBeLessThan(1e-12);
      expect(Math.abs(dcos(x) - Math.cos(x)), `seed 0x51e, x=${x}`).toBeLessThan(1e-12);
    }
    expect(dsin(0)).toBe(0);
  });

  it('mulberry32 is a fixed sequence', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const xs = Array.from({ length: 5 }, () => a());
    expect(Array.from({ length: 5 }, () => b())).toEqual(xs);
    for (const x of xs) expect(x >= 0 && x < 1).toBe(true);
  });

  it.each([1, 2, 3, 4, 5])('deflateFixed output inflates back with zlib (seeded random data, seed %i)', (seed) => {
    const rng = makeRng(seed);
    const kind = seed % 3;
    const len = Math.floor(rng.next() * 70000);
    const data = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      // random bytes, long runs, or a small alphabet with repeats (exercises every match length/distance)
      data[i] = kind === 0 ? Math.floor(rng.next() * 256) : kind === 1 ? (i >> 9) & 0xff : 'abcab'.charCodeAt(Math.floor(rng.next() * 5));
    }
    const packed = deflateFixed(data);
    expect(Buffer.from(zlib.inflateSync(packed)).equals(Buffer.from(data)), `seed ${seed}`).toBe(true);
    expect(deflateFixed(data)).toEqual(packed);
  });

  it('deflateFixed handles empty input and 258-byte-plus runs', () => {
    for (const data of [new Uint8Array(0), new Uint8Array(1), new Uint8Array(100000).fill(7)]) {
      expect(Buffer.from(zlib.inflateSync(deflateFixed(data))).equals(Buffer.from(data))).toBe(true);
    }
  });

  it('crc32 is the PNG CRC', () => {
    expect(crc32(new TextEncoder().encode('IEND'))).toBe(0xae426082);
  });
});

describe('committed files = generator output (npx tsx templates/example-assets.ts)', () => {
  /** The attachment files (assets/README.md is the folder's explanation for the artist, not an attachment). */
  const committed = () => fs.readdirSync(path.join(PROJECT, 'assets')).filter((n) => n !== 'README.md').sort();

  it('templates/project/assets holds exactly the generated files, byte for byte', () => {
    expect(committed()).toEqual(ASSETS.map((a) => a.file.slice('assets/'.length)).sort());
    for (const a of ASSETS) {
      expect(Buffer.from(fs.readFileSync(path.join(PROJECT, a.file))).equals(Buffer.from(a.bytes)), `${a.file} differs — rerun the generator`).toBe(true);
    }
  });

  it('generating twice gives identical bytes', () => {
    const again = exampleAssets();
    expect(again.sketch.bytes).toEqual(generated.sketch.bytes);
    expect(again.chime.bytes).toEqual(generated.chime.bytes);
  });

  it('names are content addresses exactly as the server names uploads (src/shared assetFileName)', () => {
    for (const a of ASSETS) {
      const sha = createHash('sha256').update(a.bytes).digest('hex');
      expect(a.sha256).toBe(sha);
      expect(a.file).toBe(assetFileName(sha, a.original));
      expect(sanitizeAssetName(a.original)).toBe(a.original);
      expect(isAssetPath(a.file)).toBe(true);
    }
    expect(attachmentKind({ file: generated.sketch.file, mime: 'image/png' })).toBe('sketch');
    expect(attachmentKind({ file: generated.chime.file, mime: 'audio/wav' })).toBe('audio');
  });

  it('the example graph references both files, and no graph references anything else in assets/', () => {
    const graph = fs.readFileSync(path.join(PROJECT, EXAMPLE_GRAPH), 'utf8');
    for (const a of ASSETS) expect(graph).toContain(`file: ${a.file}`);
    const refs = [...graph.matchAll(/file: (assets\/\S+)/g)].map((m) => m[1]).sort();
    expect(refs).toEqual(ASSETS.map((a) => a.file).sort());
  });

  it('halugraph init copies them verbatim (binary files get no placeholder substitution)', () => {
    for (const a of ASSETS) expect(isTextTemplate(a.file), a.file).toBe(false);
  });
});

describe('the layout sketch (PNG + halugraph-sketch iTXt)', () => {
  const png = generated.sketch.bytes;

  it('is a valid RGB PNG with correct CRCs: IHDR, iTXt, IDAT, IEND', () => {
    const chunks = readPngChunks(png);
    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'iTXt', 'IDAT', 'IEND']);
    const ihdr = Buffer.from(chunks[0].data);
    expect([ihdr.readUInt32BE(0), ihdr.readUInt32BE(4), ihdr[8], ihdr[9], ihdr[10], ihdr[11], ihdr[12]]).toEqual([1280, 800, 8, 2, 0, 0, 0]);
  });

  it('its pixels (decoded with zlib + the PNG unfilter, independent of the encoder) are the rendered sketch', () => {
    const idat = readPngChunks(png).find((c) => c.type === 'IDAT')!.data;
    const raw = zlib.inflateSync(idat);
    const W = 1280;
    const H = 800;
    const stride = W * 3;
    expect(raw.length).toBe(H * (stride + 1));
    const out = new Uint8Array(W * H * 3);
    // Plain arithmetic in the inner loop (no expect() per byte: 3 M assertions timed out under load).
    for (let y = 0; y < H; y++) {
      const type = raw[y * (stride + 1)];
      expect(type, `row ${y}: filter type`).toBeLessThanOrEqual(4);
      for (let x = 0; x < stride; x++) {
        const v = raw[y * (stride + 1) + 1 + x];
        const a = x >= 3 ? out[y * stride + x - 3] : 0;
        const b = y > 0 ? out[(y - 1) * stride + x] : 0;
        const c = x >= 3 && y > 0 ? out[(y - 1) * stride + x - 3] : 0;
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
        out[y * stride + x] = (v + pred) & 0xff;
      }
    }
    expect(Buffer.from(out).equals(Buffer.from(renderSketch(buildSketch())))).toBe(true);
    // white paper, dark ink, the tomato button: the picture is not blank
    const colours = new Set<string>();
    for (let i = 0; i < out.length; i += 3 * 97) colours.add(`${out[i]},${out[i + 1]},${out[i + 2]}`);
    expect(colours.has('255,255,255')).toBe(true);
    expect(colours.size).toBeGreaterThan(5);
  });

  it('the sketch pad reopens it: readITxt + parseSketch without a single warning, and re-serializes it byte for byte', () => {
    const json = readITxt(png, 'halugraph-sketch');
    expect(json).toBe(sketchJson(buildSketch()));
    const parsed = parseSketch(json);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.sketch.width).toBe(1280);
    expect(parsed.sketch.height).toBe(800);
    expect(parsed.sketch.paper).toBe('white');
    expect(parsed.sketch.strokes.length).toBe(buildSketch().strokes.length);
    expect(serializeSketch(parsed.sketch)).toBe(json);
  });

  it('uses the pad palette, pen and shape strokes only, unique ids s1…sN', () => {
    const doc = buildSketch();
    const palette = new Set(['#1d1d1f', '#e5484d', '#f76b15', '#ffc53d', '#30a46c', '#0090ff', '#8e4ec6', '#ffffff']);
    doc.strokes.forEach((s, i) => {
      expect(s.id).toBe(`s${i + 1}`);
      expect(palette.has(s.color), s.color).toBe(true);
      expect(['pen', 'line', 'arrow', 'rect', 'ellipse']).toContain(s.kind);
    });
    expect(doc.strokes.some((s) => s.kind === 'ellipse' && s.fill)).toBe(true);
    expect(doc.strokes.some((s) => s.kind === 'arrow')).toBe(true);
  });

  it('stays small (it is committed into every new project)', () => {
    expect(png.length).toBeLessThan(160 * 1024);
  });
});

describe('the chime (WAV)', () => {
  const wav = Buffer.from(generated.chime.bytes);
  const samples = chimeSamples();

  it('is a canonical 44-byte-header PCM WAV: 16-bit mono 22.05 kHz, 0.8 s, under 50 KB', () => {
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    expect(wav.toString('ascii', 8, 16)).toBe('WAVEfmt ');
    expect([wav.readUInt32LE(16), wav.readUInt16LE(20), wav.readUInt16LE(22), wav.readUInt32LE(24), wav.readUInt32LE(28), wav.readUInt16LE(32), wav.readUInt16LE(34)]).toEqual([
      16, 1, 1, 22050, 44100, 2, 16,
    ]);
    expect(wav.toString('ascii', 36, 40)).toBe('data');
    expect(wav.readUInt32LE(40)).toBe(samples.length * 2);
    expect(samples.length / CHIME.sampleRate).toBeCloseTo(0.8, 6);
    expect(wav.length).toBeLessThan(50 * 1024);
    for (let i = 0; i < samples.length; i += 1013) expect(wav.readInt16LE(44 + i * 2)).toBe(samples[i]);
  });

  it('is soft (peak between −9 and −3 dBFS), starts and ends in silence (no clicks)', () => {
    let peak = 0;
    for (const s of samples) peak = Math.max(peak, Math.abs(s));
    const db = 20 * Math.log10(peak / 32768);
    expect(db).toBeGreaterThan(-9);
    expect(db).toBeLessThan(-3);
    expect(Math.abs(samples[0])).toBeLessThan(50);
    expect(Math.abs(samples[samples.length - 1])).toBeLessThan(50);
  });

  it('rings at 440 Hz (Goertzel: the fundamental dominates its neighbours)', () => {
    const power = (f: number) => {
      const k = (2 * Math.PI * f) / CHIME.sampleRate;
      let s1 = 0;
      let s2 = 0;
      for (const x of samples) {
        const s0 = x + 2 * Math.cos(k) * s1 - s2;
        s2 = s1;
        s1 = s0;
      }
      return s1 * s1 + s2 * s2 - 2 * Math.cos(k) * s1 * s2;
    };
    const p440 = power(440);
    for (const f of [220, 330, 523.25, 660, 880]) expect(p440, `${f} Hz`).toBeGreaterThan(power(f) * 20);
  });
});

describe('writeExampleAssets (the regeneration command)', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg assets ✨ '));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('writes the files, removes older generations and repoints the example graph; running it again changes nothing', () => {
    fs.mkdirSync(path.join(tmp, 'assets'));
    fs.mkdirSync(path.join(tmp, 'graphs/examples'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'assets/0000000000000000-chime.wav'), 'old');
    fs.writeFileSync(path.join(tmp, 'assets/1111111111111111-other.png'), 'someone else');
    fs.writeFileSync(
      path.join(tmp, EXAMPLE_GRAPH),
      'a: assets/0000000000000000-chime.wav\nb: assets/ffffffffffffffff-tap-the-bell.sketch.png\nc: assets/1111111111111111-other.png\n',
    );
    writeExampleAssets(tmp);
    expect(fs.readdirSync(path.join(tmp, 'assets')).sort()).toEqual(
      [generated.chime.file, generated.sketch.file, 'assets/1111111111111111-other.png'].map((f) => f.slice('assets/'.length)).sort(),
    );
    const graph = fs.readFileSync(path.join(tmp, EXAMPLE_GRAPH), 'utf8');
    expect(graph).toBe(`a: ${generated.chime.file}\nb: ${generated.sketch.file}\nc: assets/1111111111111111-other.png\n`);
    writeExampleAssets(tmp);
    expect(fs.readFileSync(path.join(tmp, EXAMPLE_GRAPH), 'utf8')).toBe(graph);
  });

  it('works without the graph file (a fresh folder)', () => {
    const written = writeExampleAssets(tmp);
    expect(written.map((a) => a.file).sort()).toEqual(ASSETS.map((a) => a.file).sort());
    for (const a of written) expect(fs.existsSync(path.join(tmp, a.file))).toBe(true);
  });
});
