/**
 * Browser glue of the sketch pad: canvases, images, PNG export, background downscaling, fetching an
 * attachment's bytes. Everything that needs the DOM lives here so the model stays pure; the canvas
 * factory is injectable for tests (jsdom has no 2D canvas).
 */
import { encodeSketchPng } from './file';
import type { Sketch } from './model';
import { renderSketch, type Ctx } from './render';

/** Longest side of a background image stored in a sketch (spec §12: ≤ 1600 px). */
export const MAX_BACKGROUND_SIDE = 1600;
/** JPEG quality of opaque backgrounds. */
export const BACKGROUND_JPEG_QUALITY = 0.88;

/** The canvas surface the helpers need (an HTMLCanvasElement, or a test double). */
export interface CanvasLike {
  width: number;
  height: number;
  getContext(kind: '2d'): (Ctx & { getImageData?: CanvasRenderingContext2D['getImageData'] }) | null;
  toBlob(cb: (blob: Blob | null) => void, type?: string, quality?: number): void;
  toDataURL(type?: string, quality?: number): string;
}

export type CanvasFactory = (width: number, height: number) => CanvasLike;

/** A detached `<canvas>` of the given size. */
export const createCanvas: CanvasFactory = (width, height) => {
  const c = document.createElement('canvas');
  c.width = width;
  c.height = height;
  return c;
};

/** Scale w × h down (never up) so the longest side is at most `max`; at least 1 px each. */
export function downscaleSize(width: number, height: number, max = MAX_BACKGROUND_SIDE): { width: number; height: number } {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const scale = Math.min(1, max / Math.max(w, h));
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

/** Whether RGBA pixel data has any pixel that is not fully opaque. */
export function hasTransparency(data: ArrayLike<number>): boolean {
  for (let i = 3; i < data.length; i += 4) if (data[i] < 255) return true;
  return false;
}

/** The PNG bytes of a canvas (canvas.toBlob). */
export function canvasToPng(canvas: CanvasLike): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) {
        reject(new Error('The browser could not encode the sketch as PNG.'));
        return;
      }
      blob.arrayBuffer().then((buf) => resolve(new Uint8Array(buf)), reject);
    }, 'image/png');
  });
}

function context(canvas: CanvasLike): NonNullable<ReturnType<CanvasLike['getContext']>> {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This browser cannot draw on a canvas.');
  return ctx;
}

/**
 * The finished sketch file: the rendered pixels (paper, background, strokes at the paper size) with the
 * editable JSON in the iTXt chunk.
 */
export async function exportSketchPng(sketch: Sketch, background: CanvasImageSource | null, make: CanvasFactory = createCanvas): Promise<Uint8Array> {
  const canvas = make(sketch.width, sketch.height);
  renderSketch(context(canvas), sketch, { background });
  return encodeSketchPng(await canvasToPng(canvas), sketch);
}

/** Load an image element from a URL (data:, blob: or same-origin). */
export function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('The image could not be read.'));
    img.src = src;
  });
}

/** Decode an image blob (pasted, dropped, picked or fetched). */
export async function blobToImage(blob: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(blob);
  try {
    return await loadImage(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export interface BackgroundSource {
  /** data: URL (JPEG for opaque pictures, PNG when they have transparency). */
  src: string;
  width: number;
  height: number;
}

/** Natural size of an image-like source. */
export function naturalSize(img: CanvasImageSource): { width: number; height: number } {
  const i = img as { naturalWidth?: number; naturalHeight?: number; width?: number | SVGAnimatedLength; height?: number | SVGAnimatedLength }; // any CanvasImageSource; read what exists
  const w = i.naturalWidth || (typeof i.width === 'number' ? i.width : 0);
  const h = i.naturalHeight || (typeof i.height === 'number' ? i.height : 0);
  return { width: w, height: h };
}

/**
 * A self-contained background for the sketch JSON: the image downscaled to ≤ 1600 px on its long side,
 * as a JPEG data URL (PNG when it has transparent pixels).
 */
export function imageToBackground(img: CanvasImageSource, make: CanvasFactory = createCanvas, max = MAX_BACKGROUND_SIDE): BackgroundSource {
  const natural = naturalSize(img);
  if (!(natural.width > 0) || !(natural.height > 0)) throw new Error('The image is empty.');
  const size = downscaleSize(natural.width, natural.height, max);
  const canvas = make(size.width, size.height);
  const ctx = context(canvas);
  ctx.drawImage(img, 0, 0, size.width, size.height);
  let transparent = false;
  try {
    transparent = ctx.getImageData ? hasTransparency(ctx.getImageData(0, 0, size.width, size.height).data) : false;
  } catch {
    transparent = true; // unreadable pixels: keep PNG to be safe
  }
  const src = transparent ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', BACKGROUND_JPEG_QUALITY);
  return { src, ...size };
}

/** GET bytes (the UI origin's /api/assets/…); throws with the status on failure. */
export async function fetchBytes(url: string, fetchImpl: typeof fetch = fetch): Promise<Uint8Array> {
  const res = await fetchImpl(url, { credentials: 'same-origin' });
  if (!res.ok) throw new Error(res.status === 404 ? 'The sketch file is missing from assets/.' : `Could not load the sketch (HTTP ${res.status}).`);
  return new Uint8Array(await res.arrayBuffer());
}
