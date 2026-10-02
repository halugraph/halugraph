/**
 * *(M7, spec §13.14 What is public)* The public host's few public files, answered from memory by exact path in
 * `handlePublic`, after the `bad-request` / `redirect` cases and before the session is read (a crawler's request
 * never touches the session store), GET / HEAD only, the query ignored:
 *
 * | path | type | `Cache-Control` | `X-Robots-Tag` | CORP |
 * |---|---|---|---|---|
 * | `/robots.txt` | text/plain | `public, max-age=3600` | `noindex, nofollow` | same-origin |
 * | `/sitemap.xml` | application/xml | `public, max-age=3600` | `noindex, nofollow` | same-origin |
 * | `/favicon.svg` (+ `default-src 'none'`), `/favicon.ico`, `/apple-touch-icon.png`, `/apple-touch-icon-precomposed.png` | the mark | `public, max-age=86400` | none | cross-origin |
 * | `/_/og/editor-<16 hex>.png` | an installed picture by its hash | `public, max-age=31536000, immutable` (every release) | none | cross-origin |
 *
 * Another 16-hex name under `/_/og/` → 302 to the 1× picture's path (`no-store`, never a 301: a rollback can make an
 * older picture current again); no picture installed → not a public file (the caller's 404 page).
 *
 * **The pictures** (`readOgImages`): `<og_dir>/editor.png` (1200 × 630, ≤ 4 MiB; the share tags' picture) and,
 * optionally, `editor@2x.png` (2400 × 1260, ≤ 8 MiB; the landing page's `srcset` only), read **once at start** and
 * kept in memory with the first 16 hex digits of their SHA-256 (the URL names the content). A file is accepted only as
 * a regular file (lstat, then opened with `O_NOFOLLOW`: never a symlink) that `sniffAsset` finds to be a PNG of
 * exactly its size; the 2× picture only with an accepted 1× one. A refusal is a reason the gateway logs (`gateway: no
 * link-preview picture (<reason>)`, `gateway: no 2× picture (<reason>)`); it never stops the start.
 * `defaultOgDir`: `<app>/og` from the bundle (ornio: the release's own folder), none from the sources — tests and
 * `npm run dev:cloud` show a picture only with `--og-dir`.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { SNIFF_HEAD_BYTES, sniffAsset } from '../../server/assetSniff';
import { NOINDEX, OG_MAX_BYTES, OG_PATH_RE, OG_SIZES, ogImagePath, robotsTxt, sitemapXml } from './site';
import { APPLE_TOUCH_ICON_PNG_BASE64, FAVICON_ICO_BASE64, SITE_ICON_SVG } from './siteIconData';

export const OG_FILE = 'editor.png';
export const OG_FILE_2X = 'editor@2x.png';
/** The exact paths of the public files besides the og route, in the spec's order. */
export const PUBLIC_FILE_PATHS = ['/robots.txt', '/sitemap.xml', '/favicon.svg', '/favicon.ico', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png'] as const;

export interface OgPicture {
  bytes: Buffer;
  /** The first 16 hex digits of the SHA-256 of `bytes`. */
  hash: string;
}

export interface OgImages {
  x1: OgPicture;
  x2?: OgPicture;
  /** Why there is no 2× picture (logged), when there is none. */
  x2Problem?: string;
}

/** A public file's answer: 200 with the bytes, or the og route's 302 (an empty body). */
export interface PublicAnswer {
  status: 200 | 302;
  /** Complete: the default `X-Robots-Tag` is removed before these are written (present here where it belongs). */
  headers: Record<string, string>;
  body: Buffer;
}

export interface PublicFiles {
  readonly byPath: ReadonlyMap<string, PublicAnswer>;
  /** The installed pictures by hash (empty without a picture). */
  readonly og: ReadonlyMap<string, PublicAnswer>;
  /** The 1× picture's path (the 302's target), or null without a picture. */
  readonly ogPath: string | null;
}

/** `<app>/og` when the gateway runs from the bundle; none from the sources. */
export function defaultOgDir(appRoot: string, fromSource: boolean): string | null {
  return fromSource ? null : path.join(appRoot, 'og');
}

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const MIB = 1024 * 1024;

/** One picture: a regular file, a PNG of exactly `size`, at most `max` bytes; a reason otherwise. Never throws. */
async function readPicture(dir: string, name: string, size: readonly [number, number], max: number): Promise<OgPicture | { reason: string }> {
  const file = path.join(dir, name);
  let st: fs.Stats;
  try {
    st = await fsp.lstat(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { reason: code === 'ENOENT' ? `${name} is missing` : `${name} cannot be read (${code ?? (e as Error).message})` };
  }
  if (st.isSymbolicLink()) return { reason: `${name} is a symbolic link` };
  if (!st.isFile()) return { reason: `${name} is not a regular file` };
  const tooBig = (n: number) => ({ reason: `${name} is larger than ${max / MIB} MiB (${n} bytes)` });
  if (st.size > max) return tooBig(st.size);
  let bytes: Buffer;
  try {
    // opened without following a link (swapped in since the lstat), checked again on the open file, read to at most max + 1
    const h = await fsp.open(file, fs.constants.O_RDONLY | O_NOFOLLOW);
    try {
      const fst = await h.stat();
      if (!fst.isFile()) return { reason: `${name} is not a regular file` };
      if (fst.size > max) return tooBig(fst.size);
      const buf = Buffer.alloc(Math.min(fst.size, max) + 1);
      let got = 0;
      for (;;) {
        const { bytesRead } = await h.read(buf, got, buf.length - got, got);
        if (bytesRead === 0) break;
        got += bytesRead;
        if (got === buf.length) break;
      }
      if (got > max) return tooBig(got);
      bytes = buf.subarray(0, got);
    } finally {
      await h.close();
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { reason: code === 'ELOOP' ? `${name} is a symbolic link` : `${name} cannot be read (${code ?? (e as Error).message})` };
  }
  const sniffed = sniffAsset({ head: bytes.subarray(0, SNIFF_HEAD_BYTES), size: bytes.length, name });
  if (sniffed.mime !== 'image/png') return { reason: `${name} is not a PNG (${sniffed.mime})` };
  if (sniffed.width !== size[0] || sniffed.height !== size[1]) return { reason: `${name} is ${sniffed.width} × ${sniffed.height}, not ${size[0]} × ${size[1]}` };
  return { bytes, hash: createHash('sha256').update(bytes).digest('hex').slice(0, 16) };
}

/** The release's link-preview pictures in `dir` (see the module header). Never throws. */
export async function readOgImages(dir: string): Promise<OgImages | { reason: string }> {
  try {
    let st: fs.Stats;
    try {
      st = await fsp.stat(dir);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      return { reason: code === 'ENOENT' || code === 'ENOTDIR' ? `the folder ${dir} does not exist` : `the folder ${dir} cannot be read (${code ?? (e as Error).message})` };
    }
    if (!st.isDirectory()) return { reason: `${dir} is not a folder` };
    const x1 = await readPicture(dir, OG_FILE, OG_SIZES.x1, OG_MAX_BYTES.x1);
    if ('reason' in x1) return x1;
    const x2 = await readPicture(dir, OG_FILE_2X, OG_SIZES.x2, OG_MAX_BYTES.x2);
    return 'reason' in x2 ? { x1, x2Problem: x2.reason } : { x1, x2 };
  } catch (e) {
    return { reason: `the pictures cannot be read (${(e as Error)?.message ?? String(e)})` };
  }
}

const ICON_ICO = Buffer.from(FAVICON_ICO_BASE64, 'base64');
const ICON_TOUCH = Buffer.from(APPLE_TOUCH_ICON_PNG_BASE64, 'base64');
const ICON_SVG = Buffer.from(SITE_ICON_SVG, 'utf8');

const PRIVATE_TEXT = { 'cache-control': 'public, max-age=3600', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'same-origin', 'x-robots-tag': NOINDEX };
const ICON = { 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'cross-origin' };
const OG = { 'content-type': 'image/png', 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff', 'cross-origin-resource-policy': 'cross-origin' };

/** Every public answer of this gateway, built once at start (`publicUrl` and `auth` from the configuration). */
export function buildPublicFiles(o: { publicUrl: string; auth: 'github' | 'password'; og: OgImages | null }): PublicFiles {
  const base = o.publicUrl.replace(/\/+$/, '');
  const ogPath = o.og ? ogImagePath(o.og.x1.hash) : null;
  const text = (type: string, body: string): PublicAnswer => ({ status: 200, headers: { 'content-type': type, ...PRIVATE_TEXT }, body: Buffer.from(body, 'utf8') });
  const icon = (type: string, body: Buffer, extra: Record<string, string> = {}): PublicAnswer => ({ status: 200, headers: { 'content-type': type, ...ICON, ...extra }, body });
  const byPath = new Map<string, PublicAnswer>([
    ['/robots.txt', text('text/plain; charset=utf-8', robotsTxt({ publicUrl: base, auth: o.auth }))],
    ['/sitemap.xml', text('application/xml; charset=utf-8', sitemapXml({ publicUrl: base, ogImageUrl: ogPath === null ? null : `${base}${ogPath}` }))],
    ['/favicon.svg', icon('image/svg+xml', ICON_SVG, { 'content-security-policy': "default-src 'none'" })],
    ['/favicon.ico', icon('image/x-icon', ICON_ICO)],
    ['/apple-touch-icon.png', icon('image/png', ICON_TOUCH)],
    ['/apple-touch-icon-precomposed.png', icon('image/png', ICON_TOUCH)],
  ]);
  const og = new Map<string, PublicAnswer>();
  if (o.og) for (const p of [o.og.x1, o.og.x2]) if (p) og.set(p.hash, { status: 200, headers: { ...OG }, body: p.bytes });
  return { byPath, og, ogPath };
}

const EMPTY = Buffer.alloc(0);

/** The public answer for `rawPath` (the raw path without its query), or null when it is not a public file. */
export function publicFileFor(rawPath: string, files: PublicFiles): PublicAnswer | null {
  const file = files.byPath.get(rawPath);
  if (file) return file;
  if (files.ogPath === null) return null;
  const m = OG_PATH_RE.exec(rawPath);
  if (!m) return null;
  return files.og.get(m[1]) ?? { status: 302, headers: { location: files.ogPath, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }, body: EMPTY };
}
