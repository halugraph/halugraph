/**
 * The project UI's files, served by the gateway from its own install (spec §13.6) — the workspace never serves HTML,
 * JS or CSS on the public host.
 *
 *   - `installUiBuilds`: at start, copy this gateway's `dist/ui` into `data_dir/ui/<version>/` (atomically: a temp
 *     folder renamed into place) and keep the newest 5 versions (`versions.json`, by install time from the Clock), so
 *     a workspace still running an older version gets its own build. `<version>` is the release name
 *     (`<version>-<sha7>`, spec §13.9), and a folder once written is **never rewritten**: its files are served as
 *     immutable for a year, so another build under the same name keeps the first (logged); only a folder without
 *     its index.html (a crash before the rename) is written again. The exception is a **`-dev` release**
 *     (`isDevRelease`: running from the sources, or a bundle without build-info.json): its name does not name a
 *     build, so a changed build is written again over it (round 4: `halugraph-cloud dev --data-dir` after a new
 *     `npm run build`), and its files are served with `Cache-Control: no-cache`, never as immutable;
 *   - `page(version, metas)`: that version's index.html with its relative asset URLs rewritten to
 *     `/_/ui/<version>/…`, plus the terminal-token and storage-scope metas and, for a brand with a list of AIs, that list (HTML-escaped), and the sha256 hashes of its
 *     inline scripts for the CSP. An unknown version falls back to the current one;
 *   - *(spec §13.14)* `injectAfterCharset` / `replaceTitle`: the password-mode sign-in page's rewrite of the
 *     dashboard template (its share tags right after `<meta charset>`, its own `<title>`), done once by server.ts;
 *   - `createStaticFiles(root, cacheControl?)`: `/_/ui/<version>/…` and `/_/dash/…` files — regular files only (no
 *     symlinks, no dot files, never an `.html` file: pages are served only with their CSP), `Cache-Control: public,
 *     max-age=31536000, immutable` (a `-dev` release's: `no-cache`). Text goes out as gzip to a client that takes it
 *     (`vary: accept-encoding`), packed once per file and kept: the UI is 4 MB, which a phone waits for.
 * Never `fs.cp` (repo rule: it loses non-ASCII paths on Windows); the copy is a plain walk.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { OFFERED_META, STORAGE_SCOPE_META, TERMINAL_TOKEN_META } from '../../shared/api';
import type { AgentOffer } from '../../shared/offeredAgents';
import { escapeHtml } from '../../server/html';
import type { Clock } from '../contracts';
import { inlineScriptHashes } from './csp';

/** How many UI versions `data_dir/ui/` keeps. */
export const KEEP_UI_VERSIONS = 5;
export const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable';
/** The caching of a `-dev` release's files: its name does not name a build. */
export const DEV_CACHE = 'no-cache';

/** A release name that does not name a build (`<version>-dev`, config.ts `devReleaseName`). */
export function isDevRelease(version: string): boolean {
  return /-dev$/.test(version);
}

const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/;

/** A version usable as a folder and URL segment. */
export function isValidVersion(v: string): boolean {
  return VERSION_RE.test(v) && v !== '.' && v !== '..' && !v.includes('..');
}

const TAG_RE = /<[A-Za-z][^<>]*>/g;
const ATTR_RE = /(\s(?:src|href)\s*=\s*)("([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
const RAW_TEXT_RE = /(<(script|style)\b[^>]*>)([\s\S]*?)(<\/\2\s*>)/gi;

function isRelativeUrl(u: string): boolean {
  if (u === '' || u.startsWith('/') || u.startsWith('#') || u.startsWith('?')) return false;
  return !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(u);
}

/** Rewrite the relative `src` / `href` attributes of tags to `base` (ends with "/"); script and style bodies stay. */
export function rewriteRelativeUrls(html: string, base: string): string {
  const rewriteTags = (text: string) =>
    text.replace(TAG_RE, (tag) =>
      tag.replace(ATTR_RE, (m, lead: string, _all: string, dq?: string, sq?: string, bare?: string) => {
        const value = dq ?? sq ?? bare ?? '';
        if (!isRelativeUrl(value)) return m;
        const next = base + value.replace(/^(\.\/)+/, '');
        if (dq !== undefined) return `${lead}"${next}"`;
        if (sq !== undefined) return `${lead}'${next}'`;
        return `${lead}${next}`;
      }),
    );
  let out = '';
  let last = 0;
  for (const m of html.matchAll(RAW_TEXT_RE)) {
    out += rewriteTags(html.slice(last, m.index) + m[1]) + m[3] + m[4];
    last = m.index! + m[0].length;
  }
  return out + rewriteTags(html.slice(last));
}

/** Put `<meta name content>` tags (escaped) right after `<head>`. */
export function injectMetas(html: string, metas: readonly (readonly [string, string])[]): string {
  const tags = metas.map(([name, content]) => `<meta name="${escapeHtml(name)}" content="${escapeHtml(content)}">`).join('');
  const head = /<head(?:\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + tags + html.slice(head.index + head[0].length);
  return tags + html;
}

/**
 * `html` with comments and the bodies of the given raw-text elements (and their tags) blanked out — the same length,
 * so an index in it is an index in `html`. One pass, leftmost first, as a parser meets them.
 */
function masked(html: string, elements: readonly string[]): string {
  const re = new RegExp(`<!--[\\s\\S]*?(?:-->|$)|<(${elements.join('|')})(?=[\\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>[\\s\\S]*?(?:<\\/\\1\\s*>|$)`, 'gi');
  return html.replace(re, (m) => ' '.repeat(m.length));
}

const OPEN_HEAD_RE = /<head(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>/i;
const META_RE = /<meta(?=[\s/>])((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
const ATTR_NAME_RE = /([^\s"'=<>/]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g;

/**
 * *(spec §13.14 The sign-in page)* Put `tags` right after the first `<meta charset…>` of the head (any case, any
 * attributes; never one in a comment, a script or a style, or in an attribute value), so the charset stays in the
 * first 1024 bytes; without one right after `<head …>`; without a head at the start.
 */
export function injectAfterCharset(html: string, tags: string): string {
  const scan = masked(html, ['script', 'style', 'title', 'textarea', 'template']);
  const head = OPEN_HEAD_RE.exec(scan);
  const from = head ? head.index + head[0].length : 0;
  const close = head ? /<\/head\s*>|<body(?=[\s/>])/i.exec(scan.slice(from)) : /<body(?=[\s/>])/i.exec(scan);
  const to = close ? from + close.index : scan.length;
  const region = scan.slice(from, to);
  for (const m of region.matchAll(META_RE)) {
    const names = [...m[1].matchAll(ATTR_NAME_RE)].map((a) => a[1].toLowerCase());
    if (names.includes('charset')) {
      const at = from + m.index + m[0].length;
      return html.slice(0, at) + tags + html.slice(at);
    }
  }
  return head ? html.slice(0, from) + tags + html.slice(from) : tags + html;
}

/** Replace the first `<title>` element (never one in a comment or a script) with `title`, escaped; none → unchanged. */
export function replaceTitle(html: string, title: string): string {
  const scan = masked(html, ['script', 'style', 'textarea', 'template']);
  const m = /<title(?=[\s/>])(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/title\s*>/i.exec(scan);
  if (!m) return html;
  return `${html.slice(0, m.index)}<title>${escapeHtml(title)}</title>${html.slice(m.index + m[0].length)}`;
}

interface Manifest {
  versions: { version: string; installedAt: number; fingerprint: string }[];
}

async function readManifest(file: string): Promise<Manifest> {
  try {
    const m = JSON.parse(await fsp.readFile(file, 'utf8')) as Manifest;
    if (!Array.isArray(m.versions)) return { versions: [] };
    return { versions: m.versions.filter((v) => v && typeof v.version === 'string' && isValidVersion(v.version) && typeof v.installedAt === 'number') };
  } catch {
    return { versions: [] };
  }
}

/** Regular files below `dir` (relative POSIX paths, sorted by code unit); symlinks and other types are skipped. */
async function listFiles(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  const entries = await fsp.readdir(path.join(dir, rel), { withFileTypes: true });
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await listFiles(dir, r)));
    else if (e.isFile()) out.push(r);
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function fingerprint(dir: string, files: string[]): Promise<string> {
  const h = createHash('sha256');
  for (const f of files) {
    h.update(f).update('\0');
    h.update(await fsp.readFile(path.join(dir, f)));
    h.update('\0');
  }
  return h.digest('hex');
}

async function copyFiles(from: string, to: string, files: string[]): Promise<void> {
  for (const f of files) {
    const dest = path.join(to, ...f.split('/'));
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.copyFile(path.join(from, ...f.split('/')), dest);
  }
}

export interface UiPage {
  html: string;
  /** `'sha256-…'` of each inline script, for the CSP. */
  scriptHashes: string[];
  /** The version actually served (the requested one, or the current one when it is not installed). */
  version: string;
}

export interface UiBuilds {
  readonly current: string;
  has(version: string): boolean;
  page(version: string, metas: { terminalToken: string; storageScope: string; offer?: AgentOffer }): Promise<UiPage>;
  /** Serve `/_/ui<rest>`: `rest` = "/<version>/<file>". false when there is no such file. */
  serve(req: IncomingMessage, res: ServerResponse, rest: string): Promise<boolean>;
}

export interface InstallUiOptions {
  /** This gateway's dist/ui. */
  uiDir: string;
  dataDir: string;
  version: string;
  clock: Clock;
  keep?: number;
  log?: (line: string) => void;
  /** *(brands, spec §13.18)* Puts the site's brand into a build's index.html (`brandHtml.ts`), once per version. */
  dress?: (html: string) => string;
}

/** Copy dist/ui into data_dir/ui/<version>/ and prune old versions (spec §13.6). */
export async function installUiBuilds(o: InstallUiOptions): Promise<UiBuilds> {
  if (!isValidVersion(o.version)) throw new Error(`invalid halugraph version ${JSON.stringify(o.version)}`);
  try {
    await fsp.access(path.join(o.uiDir, 'index.html'));
  } catch {
    throw new Error(`the UI is not built: ${path.join(o.uiDir, 'index.html')} is missing (run "npm run build")`);
  }
  const root = path.join(o.dataDir, 'ui');
  await fsp.mkdir(root, { recursive: true, mode: 0o755 });
  const manifestFile = path.join(root, 'versions.json');
  const manifest = await readManifest(manifestFile);
  const files = await listFiles(o.uiDir);
  const fp = await fingerprint(o.uiDir, files);
  const target = path.join(root, o.version);
  const known = manifest.versions.find((v) => v.version === o.version);
  let present = false;
  try {
    present = (await fsp.stat(path.join(target, 'index.html'))).isFile();
  } catch {
    present = false;
  }
  const dev = isDevRelease(o.version);
  if (present && known?.fingerprint !== fp) {
    if (dev) {
      // a -dev name is served without `immutable`: the new build replaces the old one
      o.log?.(`ui: ${target} holds another build of ${o.version}; rewriting it (a -dev release is never cached as immutable)`);
      present = false;
    } else {
      // served with `immutable`: browsers and Cloudflare keep its files for a year, so it must never change
      o.log?.(`ui: ${target} was written by another build of release ${o.version}; it is kept (a served build never changes) — a new commit gets a new release name`);
    }
  }
  if (!present) {
    const tmp = path.join(root, `.tmp-${randomBytes(6).toString('hex')}`);
    await copyFiles(o.uiDir, tmp, files);
    const old = path.join(root, `.old-${randomBytes(6).toString('hex')}`);
    let moved = false;
    try {
      await fsp.rename(target, old);
      moved = true;
    } catch {
      moved = false;
    }
    await fsp.rename(tmp, target);
    if (moved) await fsp.rm(old, { recursive: true, force: true });
    o.log?.(`ui: installed version ${o.version} into ${target}`);
  }
  const others = manifest.versions.filter((v) => v.version !== o.version);
  const ordered = [...others, { version: o.version, installedAt: known && present ? known.installedAt : o.clock.now(), fingerprint: present && known ? known.fingerprint : fp }].sort((a, b) => b.installedAt - a.installedAt);
  const keep = Math.max(1, o.keep ?? KEEP_UI_VERSIONS);
  const installed: typeof ordered = [];
  for (const v of ordered) {
    if (v.version === o.version) continue;
    try {
      if ((await fsp.lstat(path.join(root, v.version, 'index.html'))).isFile()) installed.push(v);
    } catch {
      // listed but gone: forget it
    }
  }
  const kept = [ordered.find((v) => v.version === o.version)!, ...installed].slice(0, keep);
  const keptNames = new Set(kept.map((v) => v.version));
  for (const entry of await fsp.readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (keptNames.has(entry.name)) continue;
    await fsp.rm(path.join(root, entry.name), { recursive: true, force: true });
  }
  const tmpManifest = `${manifestFile}.${randomBytes(4).toString('hex')}.tmp`;
  await fsp.writeFile(tmpManifest, JSON.stringify({ versions: kept }, null, 2));
  await fsp.rename(tmpManifest, manifestFile);

  const templates = new Map<string, Promise<{ html: string; scriptHashes: string[] }>>();
  const statics = new Map<string, StaticFiles>();
  const template = (v: string) => {
    let t = templates.get(v);
    if (!t) {
      t = fsp.readFile(path.join(root, v, 'index.html'), 'utf8').then((raw) => {
        const own = rewriteRelativeUrls(raw, `/_/ui/${v}/`);
        const html = o.dress ? o.dress(own) : own;
        return { html, scriptHashes: inlineScriptHashes(html) };
      });
      t.catch(() => templates.delete(v));
      templates.set(v, t);
    }
    return t;
  };
  return {
    current: o.version,
    has: (v) => isValidVersion(v) && keptNames.has(v),
    async page(version, metas) {
      const v = isValidVersion(version) && keptNames.has(version) ? version : o.version;
      const t = await template(v);
      return {
        html: injectMetas(t.html, [
          [TERMINAL_TOKEN_META, metas.terminalToken],
          [STORAGE_SCOPE_META, metas.storageScope],
          ...(metas.offer ? [[OFFERED_META, metas.offer.join(' ')] as [string, string]] : []),
        ]),
        scriptHashes: t.scriptHashes,
        version: v,
      };
    },
    async serve(req, res, rest) {
      const m = /^\/([^/]+)(\/.*)$/.exec(rest);
      if (!m || !isValidVersion(m[1]) || !keptNames.has(m[1])) return false;
      let files = statics.get(m[1]);
      if (!files) {
        files = createStaticFiles(path.join(root, m[1]), isDevRelease(m[1]) ? DEV_CACHE : IMMUTABLE_CACHE);
        statics.set(m[1], files);
      }
      return files.serve(req, res, m[2]);
    },
  };
}

const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

/** Text, which gets much smaller. */
const PACKED = new Set(['.js', '.mjs', '.css', '.json', '.map', '.svg', '.txt', '.md']);
/** Below this size (bytes) packing saves nothing. */
const PACK_FROM = 1024;
const pack = promisify(gzip);

/** Whether `Accept-Encoding` takes gzip (`gzip;q=0` does not). */
export function takesGzip(accept: string | string[] | undefined): boolean {
  const part = String(accept ?? '')
    .toLowerCase()
    .split(',')
    .map((p) => p.trim().split(/\s*;\s*/))
    .find(([name]) => name === 'gzip');
  return part !== undefined && !part.slice(1).some((p) => /^q=0(\.0*)?$/.test(p));
}

export interface StaticFiles {
  /** Serve `<root><rest>` (`rest` raw, starting with "/"); false when there is no such file (the caller answers 404). */
  serve(req: IncomingMessage, res: ServerResponse, rest: string): Promise<boolean>;
}

/** Decode a raw path below a static root into safe segments, or null. */
function safeSegments(rest: string): string[] | null {
  if (!rest.startsWith('/')) return null;
  const raw = rest.slice(1).split('/');
  const out: string[] = [];
  for (const r of raw) {
    let s: string;
    try {
      s = decodeURIComponent(r);
    } catch {
      return null;
    }
    if (s === '' || s === '.' || s === '..' || s.startsWith('.') || /[/\\\u0000-\u001f\u007f]/.test(s)) return null;
    out.push(s);
  }
  return out.length > 0 ? out : null;
}

/** Static files below `root` (see the module header). */
export function createStaticFiles(root: string, cacheControl: string = IMMUTABLE_CACHE): StaticFiles {
  /** The packed files by path; `of` names the content (a `-dev` build can change under its name). */
  const packed = new Map<string, { of: string; body: Promise<Buffer> }>();
  const packedFile = (file: string, st: fs.Stats): Promise<Buffer> => {
    const of = `${st.ino}:${st.size}:${st.mtimeMs}`;
    const old = packed.get(file);
    if (old?.of === of) return old.body;
    const body = fsp.readFile(file).then((raw) => pack(raw));
    packed.set(file, { of, body });
    body.catch(() => {
      if (packed.get(file)?.body === body) packed.delete(file);
    });
    return body;
  };
  return {
    async serve(req, res, rest) {
      const segs = safeSegments(rest);
      if (!segs) return false;
      const ext = path.extname(segs[segs.length - 1]).toLowerCase();
      if (ext === '.html' || ext === '.htm') return false;
      const file = path.join(root, ...segs);
      let st: fs.Stats;
      try {
        // every component must be a real directory / file (lstat: a symlink is never followed)
        let p = root;
        for (let i = 0; i < segs.length; i++) {
          p = path.join(p, segs[i]);
          const s = await fsp.lstat(p);
          if (i < segs.length - 1 ? !s.isDirectory() : !s.isFile()) return false;
        }
        st = await fsp.lstat(file);
      } catch {
        return false;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'application/json; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: `${req.method} is not supported here` }));
        return true;
      }
      const packs = PACKED.has(ext) && st.size >= PACK_FROM;
      // a file that cannot be read now goes the plain way, which ends the answer
      const body = packs && takesGzip(req.headers['accept-encoding']) ? await packedFile(file, st).catch(() => null) : null;
      res.writeHead(200, {
        'content-type': TYPES[ext] ?? 'application/octet-stream',
        'content-length': String(body ? body.length : st.size),
        ...(packs ? { vary: 'accept-encoding' } : {}),
        ...(body ? { 'content-encoding': 'gzip' } : {}),
        'cache-control': cacheControl,
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'same-origin',
      });
      if (body || req.method === 'HEAD') {
        res.end(req.method === 'HEAD' ? undefined : body);
        return true;
      }
      await new Promise<void>((resolve) => {
        const stream = fs.createReadStream(file);
        stream.on('error', () => {
          res.destroy();
          resolve();
        });
        res.on('close', () => {
          stream.destroy();
          resolve();
        });
        stream.pipe(res);
      });
      return true;
    },
  };
}
