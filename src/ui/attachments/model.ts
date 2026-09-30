/**
 * Attachments UI model (M3, spec §12): formatting, per-kind presentation, pasted-file naming and the
 * asset facts selector. Pure helpers (no React except the `useAssetInfo` hook at the end).
 */
import { attachmentKind, type AssetInfo, type Attachment, type AttachmentKind, type AttachmentRole } from '../../shared';
import { useStore } from '../state/store';
import { formatDuration } from './duration';

/** Above this size the UI warns that git history grows (spec §12 Size). */
export const BIG_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** "0 B", "912 B", "1.2 KB", "34 KB", "5.0 MB", "1.1 GB" (1024-based, like file managers on Windows). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** The one duration formatter ("0.8 s", "0:05", "1:02:03"), shared with the canvas and the viewer. */
export { formatClock, formatDuration } from './duration';

/** Kind of an attachment for the UI (MIME + the `.sketch.png` convention); lower-cases the MIME. */
export function kindOf(a: Pick<Attachment, 'file' | 'mime'>): AttachmentKind {
  return attachmentKind({ mime: a.mime?.toLowerCase(), file: a.file });
}

/** Short type label for the meta line: "PNG", "Sketch", "WebM audio", "CSV", "PDF" … */
export function typeLabel(a: Pick<Attachment, 'file' | 'mime'>): string {
  const kind = kindOf(a);
  if (kind === 'sketch') return 'Sketch';
  const mime = (a.mime ?? '').toLowerCase().split(';')[0].trim();
  const sub = mime.split('/')[1] ?? '';
  const special: Record<string, string> = {
    'image/svg+xml': 'SVG',
    'image/jpeg': 'JPEG',
    'application/pdf': 'PDF',
    'application/json': 'JSON',
    'text/csv': 'CSV',
    'text/plain': 'Text',
    'text/markdown': 'Markdown',
    'audio/mpeg': 'MP3',
    'audio/wav': 'WAV',
    'audio/x-wav': 'WAV',
    'audio/wave': 'WAV',
    'audio/webm': 'WebM audio',
    'audio/ogg': 'Ogg audio',
    'video/webm': 'WebM video',
    'video/mp4': 'MP4 video',
    'video/quicktime': 'QuickTime video',
    'font/ttf': 'Font',
    'font/otf': 'Font',
    'font/woff': 'Font',
    'font/woff2': 'Font',
    'application/octet-stream': '',
  };
  if (Object.hasOwn(special, mime) && special[mime]) return special[mime];
  const ext = /\.([a-z0-9]{1,8})$/i.exec(a.file)?.[1];
  if (ext) return ext.toUpperCase();
  const generic = Object.hasOwn(special, mime); // e.g. octet-stream: says nothing
  if (!generic && sub && /^[a-z0-9.+-]+$/.test(sub) && sub.length <= 12) return sub.toUpperCase();
  return 'File';
}

/** One meta line under an attachment's name: "PNG · 120 KB · 800×600" / "WebM audio · 0:12 · 90 KB". */
export function metaLine(a: Pick<Attachment, 'file' | 'mime'>, info: AssetInfo | undefined): string {
  const parts = [typeLabel(a)];
  if (info) {
    if (info.width && info.height) parts.push(`${info.width}×${info.height}`);
    if (info.duration !== undefined && Number.isFinite(info.duration)) parts.push(formatDuration(info.duration));
    parts.push(formatBytes(info.size));
  }
  return parts.join(' · ');
}

/** Short and long role labels (toggle, tooltips). */
export const ROLE_TEXT: Record<AttachmentRole, { short: string; long: string }> = {
  reference: { short: 'Reference', long: 'Reference — guides the agent, never shipped in the app' },
  embed: { short: 'Embed', long: 'Embed — shipped in the app, read at runtime with ctx.attachment(name)' },
};

/** The file name part of an asset path without the content-address prefix: "assets/3f9a…-kick.wav" → "kick.wav". */
export function originalName(file: string): string {
  const base = file.slice(file.lastIndexOf('/') + 1);
  const m = /^[0-9a-f]{16}-(.+)$/.exec(base);
  return m ? m[1] : base;
}

/**
 * A pasted clipboard file with a better name: browsers call every pasted screenshot "image.png" —
 * it becomes "screenshot.png" (the extension is kept). Other files keep their names.
 */
export function namePastedFile(file: File): File {
  const m = /^image\.([a-z0-9]+)$/i.exec(file.name);
  if (!m && file.name !== '') return file;
  const ext = m ? m[1].toLowerCase() : (file.type.split('/')[1] ?? 'bin').replace(/[^a-z0-9]/gi, '') || 'bin';
  return new File([file], `screenshot.${ext}`, { type: file.type, lastModified: file.lastModified });
}

/** Whether a MIME type is text we can preview as such (text/*, JSON, CSV, XML, YAML, JavaScript). */
export function isTextMime(mime: string | undefined): boolean {
  const m = (mime ?? '').toLowerCase().split(';')[0].trim();
  return m.startsWith('text/') || /^application\/(json|xml|yaml|x-yaml|javascript|ld\+json|x-ndjson|csv)$/.test(m) || m.endsWith('+json') || m.endsWith('+xml');
}

/** Facts about an asset file from the store (undefined when not known). */
export function useAssetInfo(file: string): AssetInfo | undefined {
  return useStore((s) => (s.assets && Object.hasOwn(s.assets, file) ? s.assets[file] : undefined));
}

/** Whether the asset is known to be missing (assets are known and the file is not among them). */
export function useAssetMissing(file: string): boolean {
  return useStore((s) => s.assets !== null && !Object.hasOwn(s.assets, file));
}

/**
 * Parse CSV (RFC 4180: quoted fields with "" escapes and line breaks, CRLF / LF / CR rows; a `;` or tab
 * separator when the first line has more of those than commas). At most `maxRows` rows are returned;
 * `truncated` says whether there were more.
 */
export function parseCsv(text: string, maxRows = 1000): { rows: string[][]; truncated: boolean } {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const firstLine = src.slice(0, Math.max(0, src.search(/\r|\n/)) || src.length);
  const count = (ch: string) => firstLine.split(ch).length - 1;
  const sep = count('\t') > count(',') && count('\t') >= count(';') ? '\t' : count(';') > count(',') ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const endRow = () => {
    row.push(field);
    field = '';
    rows.push(row);
    row = [];
  };
  while (i < src.length) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += c;
      i++;
      continue;
    }
    if (c === '"' && field === '') {
      quoted = true;
      i++;
    } else if (c === sep) {
      row.push(field);
      field = '';
      i++;
    } else if (c === '\r' || c === '\n') {
      endRow();
      i += c === '\r' && src[i + 1] === '\n' ? 2 : 1;
      if (rows.length > maxRows) break;
    } else {
      field += c;
      i++;
    }
  }
  if (field !== '' || row.length > 0) endRow();
  const truncated = rows.length > maxRows || i < src.length;
  return { rows: rows.slice(0, maxRows), truncated };
}

/** Pretty JSON for the viewer (2-space indent), or null when the text is not JSON. */
export function prettyJson(text: string): string | null {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return null;
  }
}

/** Zoom steps of the image viewer (fit is separate). */
export const ZOOM_STEPS = [0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8];

/** The next zoom step up / down from `scale`. */
export function stepZoom(scale: number, dir: 1 | -1): number {
  if (dir > 0) return ZOOM_STEPS.find((z) => z > scale + 1e-6) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
  return [...ZOOM_STEPS].reverse().find((z) => z < scale - 1e-6) ?? ZOOM_STEPS[0];
}

/**
 * Zoom around a point: the image point under `at` (container px) stays under it.
 * Returns the new translation for `next` scale given the current `scale` and translation.
 */
export function zoomAround(scale: number, tx: number, ty: number, next: number, at: { x: number; y: number }): { tx: number; ty: number } {
  const k = next / scale;
  return { tx: at.x - (at.x - tx) * k, ty: at.y - (at.y - ty) * k };
}

/** Scale and translation that fit a `w`×`h` image centered into a `cw`×`ch` box (never above `max`). */
export function fitTransform(w: number, h: number, cw: number, ch: number, max = 2): { scale: number; tx: number; ty: number } {
  if (w <= 0 || h <= 0 || cw <= 0 || ch <= 0) return { scale: 1, tx: 0, ty: 0 };
  const scale = Math.min(cw / w, ch / h, max);
  return { scale, tx: (cw - w * scale) / 2, ty: (ch - h * scale) / 2 };
}
