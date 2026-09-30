import { emptySketch } from './model';
import { SKETCH_KEYWORD, readITxt } from './png';
import { canvasToPng, downscaleSize, exportSketchPng, fetchBytes, hasTransparency, imageToBackground, type CanvasLike } from './dom';

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
const tinyPng = () => Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));

/** A canvas double: records drawImage / fillRect calls; toBlob answers the tiny PNG. */
function fakeCanvas(opts: { alpha?: number; blob?: Blob | null; noContext?: boolean } = {}) {
  const made: { width: number; height: number; calls: unknown[][]; dataUrls: unknown[][] }[] = [];
  const factory = (width: number, height: number): CanvasLike => {
    const rec = { width, height, calls: [] as unknown[][], dataUrls: [] as unknown[][] };
    made.push(rec);
    const noop = () => {};
    const ctx = {
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      lineCap: 'butt' as CanvasLineCap,
      lineJoin: 'miter' as CanvasLineJoin,
      globalAlpha: 1,
      font: '',
      textBaseline: 'top' as CanvasTextBaseline,
      save: noop,
      restore: noop,
      beginPath: noop,
      moveTo: noop,
      lineTo: noop,
      quadraticCurveTo: noop,
      closePath: noop,
      stroke: noop,
      fill: noop,
      arc: noop,
      ellipse: noop,
      rect: noop,
      fillRect: (...a: unknown[]) => rec.calls.push(['fillRect', ...a]),
      clearRect: noop,
      strokeRect: noop,
      fillText: noop,
      drawImage: (...a: unknown[]) => rec.calls.push(['drawImage', ...a.slice(1)]),
      setLineDash: noop,
      clip: noop,
      getImageData: (_x: number, _y: number, w: number, h: number) => {
        const data = new Uint8ClampedArray(w * h * 4).fill(255);
        if (opts.alpha !== undefined) data[3] = opts.alpha;
        return { data, width: w, height: h, colorSpace: 'srgb' } as ImageData; // only .data is read
      },
    };
    return {
      width,
      height,
      getContext: () => (opts.noContext ? null : ctx),
      toBlob: (cb) => cb(opts.blob === undefined ? new Blob([tinyPng()], { type: 'image/png' }) : opts.blob),
      toDataURL: (...a: unknown[]) => {
        rec.dataUrls.push(a);
        return a[0] === 'image/png' ? 'data:image/png;base64,AAAA' : 'data:image/jpeg;base64,BBBB';
      },
    };
  };
  return { factory, made };
}

describe('downscaleSize', () => {
  it('caps the long side at 1600, never upscales, keeps ≥ 1 px', () => {
    expect(downscaleSize(3200, 1800)).toEqual({ width: 1600, height: 900 });
    expect(downscaleSize(1000, 4000)).toEqual({ width: 400, height: 1600 });
    expect(downscaleSize(800, 600)).toEqual({ width: 800, height: 600 });
    expect(downscaleSize(10000, 1)).toEqual({ width: 1600, height: 1 });
    expect(downscaleSize(0, 0)).toEqual({ width: 1, height: 1 });
  });
});

it('hasTransparency', () => {
  expect(hasTransparency([0, 0, 0, 255, 1, 1, 1, 255])).toBe(false);
  expect(hasTransparency([0, 0, 0, 255, 1, 1, 1, 254])).toBe(true);
  expect(hasTransparency([])).toBe(false);
});

describe('exportSketchPng', () => {
  it('renders at the paper size and embeds the JSON', async () => {
    const { factory, made } = fakeCanvas();
    const bytes = await exportSketchPng(emptySketch({ width: 800, height: 1280, paper: 'dark' }), null, factory);
    expect(made[0]).toMatchObject({ width: 800, height: 1280 });
    expect(made[0].calls[0]).toEqual(['fillRect', 0, 0, 800, 1280]);
    expect(JSON.parse(readITxt(bytes, SKETCH_KEYWORD)!)).toMatchObject({ width: 800, height: 1280, paper: 'dark' });
  });

  it('fails clearly without a 2D context or a blob', async () => {
    await expect(exportSketchPng(emptySketch(), null, fakeCanvas({ noContext: true }).factory)).rejects.toThrow(/cannot draw/);
    await expect(canvasToPng(fakeCanvas({ blob: null }).factory(1, 1))).rejects.toThrow(/could not encode/);
  });
});

describe('imageToBackground', () => {
  const img = (w: number, h: number) => ({ naturalWidth: w, naturalHeight: h }) as unknown as HTMLImageElement; // only the size is read

  it('downscales and stores opaque pictures as JPEG', () => {
    const { factory, made } = fakeCanvas();
    const bg = imageToBackground(img(3200, 2000), factory);
    expect(bg).toEqual({ src: 'data:image/jpeg;base64,BBBB', width: 1600, height: 1000 });
    expect(made[0].calls[0]).toEqual(['drawImage', 0, 0, 1600, 1000]);
    expect(made[0].dataUrls[0]).toEqual(['image/jpeg', 0.88]);
  });

  it('keeps transparency as PNG', () => {
    expect(imageToBackground(img(10, 10), fakeCanvas({ alpha: 0 }).factory).src).toBe('data:image/png;base64,AAAA');
  });

  it('refuses an empty image', () => {
    expect(() => imageToBackground(img(0, 0), fakeCanvas().factory)).toThrow(/empty/);
  });
});

describe('fetchBytes', () => {
  it('returns the body and explains failures', async () => {
    const ok = vi.fn(async () => new Response(new Uint8Array([1, 2, 3])));
    expect(await fetchBytes('/api/assets/x', ok)).toEqual(new Uint8Array([1, 2, 3]));
    expect(ok).toHaveBeenCalledWith('/api/assets/x', { credentials: 'same-origin' });
    await expect(fetchBytes('/x', async () => new Response('', { status: 404 }))).rejects.toThrow(/missing/);
    await expect(fetchBytes('/x', async () => new Response('', { status: 500 }))).rejects.toThrow(/HTTP 500/);
  });
});
