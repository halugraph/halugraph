import { emptySketch, serializeSketch, SketchFormatError, type Sketch } from './model';
import { PngError, SKETCH_KEYWORD, readPngChunks, withITxt, writePng } from './png';
import { decodeSketchFile, encodeSketchPng, isSketchFileName, readSketchFile, sketchBaseName, sketchFileName } from './file';

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
const tinyPng = () => Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));

describe('names', () => {
  it.each([
    ['sketch', 'sketch'],
    ['Layout idea', 'Layout idea'],
    ['layout.sketch.png', 'layout'],
    ['Layout.SKETCH.PNG', 'Layout'],
    ['photo.png', 'photo'],
    ['photo.jpg', 'photo.jpg'],
    ['  spaced  ', 'spaced'],
    ['', 'sketch'],
    ['.sketch.png', 'sketch'],
    ['Skizze für die Bühne 🎨', 'Skizze für die Bühne 🎨'],
  ])('sketchBaseName(%j) = %j', (input, base) => {
    expect(sketchBaseName(input)).toBe(base);
    expect(sketchFileName(input)).toBe(`${base}.sketch.png`);
  });

  it('isSketchFileName', () => {
    expect(isSketchFileName('assets/0123456789abcdef-layout.sketch.png')).toBe(true);
    expect(isSketchFileName('assets/x-layout.SKETCH.png')).toBe(true);
    expect(isSketchFileName('assets/x-layout.png')).toBe(false);
  });
});

describe('encode / decode', () => {
  const sketch: Sketch = { ...emptySketch({ width: 640, height: 400, paper: 'dark' }), strokes: [{ id: 's1', kind: 'text', color: '#ffffff', size: 24, at: [10, 10], text: 'Hallo ✨' }] };

  it('round-trips a sketch through the PNG', () => {
    const png = encodeSketchPng(tinyPng(), sketch);
    expect(readPngChunks(png).map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'iTXt', 'IEND']);
    const out = decodeSketchFile(png);
    expect(out).toEqual({ kind: 'sketch', sketch, warnings: [] });
  });

  it('re-encoding replaces the old chunk', () => {
    const once = encodeSketchPng(tinyPng(), sketch);
    const twice = encodeSketchPng(once, emptySketch());
    expect(readPngChunks(twice).filter((c) => c.type === 'iTXt')).toHaveLength(1);
    expect(decodeSketchFile(twice)).toMatchObject({ kind: 'sketch', sketch: { width: 1280, strokes: [] } });
  });

  it('a plain PNG, a JPEG or random bytes are pictures to draw over', () => {
    expect(decodeSketchFile(tinyPng())).toEqual({ kind: 'image' });
    expect(decodeSketchFile(Uint8Array.of(0xff, 0xd8, 0xff, 0xe0))).toEqual({ kind: 'image' });
    expect(decodeSketchFile(new Uint8Array())).toEqual({ kind: 'image' });
  });

  it('a broken PNG throws PngError; foreign JSON in our chunk throws SketchFormatError', () => {
    const broken = tinyPng().slice(0, 30);
    expect(() => decodeSketchFile(broken)).toThrow(PngError);
    const foreign = withITxt(tinyPng(), SKETCH_KEYWORD, '{"format":"other"}');
    expect(() => decodeSketchFile(foreign)).toThrow(SketchFormatError);
    const notJson = withITxt(tinyPng(), SKETCH_KEYWORD, 'hello');
    expect(() => decodeSketchFile(notJson)).toThrow(SketchFormatError);
  });

  it('readSketchFile: a compressed chunk is read; unreadable sketch data opens the picture with a note (M3 review)', async () => {
    const json = serializeSketch(sketch);
    const stream = new Response(new TextEncoder().encode(json) as BodyInit).body!.pipeThrough(new CompressionStream('deflate'));
    const deflated = new Uint8Array(await new Response(stream).arrayBuffer());
    const chunks = readPngChunks(tinyPng());
    const itxt = { type: 'iTXt', data: Uint8Array.from([...new TextEncoder().encode(SKETCH_KEYWORD), 0, 1, 0, 0, 0, ...deflated]) };
    const compressed = writePng([...chunks.slice(0, -1), itxt, chunks[chunks.length - 1]]);
    expect(await readSketchFile(compressed)).toEqual({ kind: 'sketch', sketch, warnings: [] });
    expect(await readSketchFile(encodeSketchPng(tinyPng(), sketch))).toEqual({ kind: 'sketch', sketch, warnings: [] });

    const foreign = await readSketchFile(withITxt(tinyPng(), SKETCH_KEYWORD, '{"format":"other"}'));
    expect(foreign).toMatchObject({ kind: 'image', note: expect.stringMatching(/strokes could not be read/) });
    expect(await readSketchFile(tinyPng())).toEqual({ kind: 'image' });
    await expect(readSketchFile(tinyPng().slice(0, 30))).rejects.toBeInstanceOf(PngError);
  });

  it('encodeSketchPng refuses non-PNG pixels', () => {
    expect(() => encodeSketchPng(new Uint8Array([1, 2, 3]), sketch)).toThrow(PngError);
  });
});
