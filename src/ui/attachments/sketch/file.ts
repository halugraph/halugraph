/**
 * Sketch files (spec §12): a PNG named `<name>.sketch.png` whose iTXt chunk `halugraph-sketch` holds the
 * sketch JSON. Pure byte-level helpers; the pixels come from dom.ts (canvas.toBlob).
 */
import { SketchFormatError, parseSketch, serializeSketch, type ParsedSketch, type Sketch } from './model';
import { PngError, SKETCH_KEYWORD, isPng, readITxt, readITxtText, withITxt } from './png';

export const SKETCH_SUFFIX = '.sketch.png';
export const DEFAULT_SKETCH_NAME = 'sketch';

/** A display name without a trailing `.sketch.png` / `.png` (case-insensitive); "sketch" when empty. */
export function sketchBaseName(name: string): string {
  const trimmed = name.trim();
  const lower = trimmed.toLowerCase();
  let base = trimmed;
  if (lower.endsWith(SKETCH_SUFFIX)) base = trimmed.slice(0, -SKETCH_SUFFIX.length);
  else if (lower.endsWith('.png')) base = trimmed.slice(0, -4);
  base = base.trim();
  return base || DEFAULT_SKETCH_NAME;
}

/** The original file name uploaded for a sketch named `name`: `<base>.sketch.png`. */
export function sketchFileName(name: string): string {
  return `${sketchBaseName(name)}${SKETCH_SUFFIX}`;
}

/** Whether a file name / asset path follows the sketch convention. */
export function isSketchFileName(file: string): boolean {
  return file.toLowerCase().endsWith(SKETCH_SUFFIX);
}

/** The pixels plus the sketch JSON as an iTXt chunk (before IEND). Throws PngError for bad pixels. */
export function encodeSketchPng(pixels: Uint8Array, sketch: Sketch): Uint8Array {
  return withITxt(pixels, SKETCH_KEYWORD, serializeSketch(sketch));
}

export type DecodedSketchFile = ({ kind: 'sketch' } & ParsedSketch) | { kind: 'image'; /** Why a sketch file opens as a plain picture. */ note?: string };

/**
 * What an attachment's bytes are for the pad: `sketch` (a PNG with our chunk → editable strokes) or
 * `image` (any other picture → drawn over as a background). Throws PngError for a broken PNG and
 * SketchFormatError when the chunk exists but is not readable sketch data.
 */
export function decodeSketchFile(bytes: Uint8Array): DecodedSketchFile {
  if (!isPng(bytes)) return { kind: 'image' };
  const text = readITxt(bytes, SKETCH_KEYWORD);
  if (text === null) return { kind: 'image' };
  return { kind: 'sketch', ...parseSketch(text) };
}

/**
 * What the pad opens (async): like `decodeSketchFile`, but a compressed chunk (another tool re-saved the
 * PNG) is inflated, and sketch data that cannot be read opens as a picture with a `note` instead of
 * refusing — the artist can still draw over it. Rejects with PngError for a broken PNG.
 */
export async function readSketchFile(bytes: Uint8Array): Promise<DecodedSketchFile> {
  if (!isPng(bytes)) return { kind: 'image' };
  const text = await readITxtText(bytes, SKETCH_KEYWORD);
  if (text === null) return { kind: 'image' };
  try {
    return { kind: 'sketch', ...parseSketch(text) };
  } catch (e) {
    if (!(e instanceof SketchFormatError)) throw e;
    return { kind: 'image', note: `Its editable strokes could not be read (${e.message}); its picture is the background now.` };
  }
}

export { PngError };
