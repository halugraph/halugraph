/**
 * The start page (spec §14.6; installers): the desktop start's last fallback when no native folder picker can run
 * (`--desktop` only). A listener on `127.0.0.1`, an ephemeral port, TCP only, behind §5.3's Host / Origin guard and
 * Fetch Metadata check; a one-time token → an HttpOnly cookie; the page of `startPageHtml.ts`; and the routes
 * `GET /start/api/folders`, `GET /start/api/recent`, `POST /start/api/open` (types: `Start*` of `src/shared/api.ts`).
 *
 * - **The token.** `open(url)` gets `http://127.0.0.1:<port>/start/<token>/` (32 random bytes, base64url). The first
 *   `GET` of exactly that path answers 303 to `/start/` and sets `hlg_start_<port>=<32 random bytes>; HttpOnly;
 *   SameSite=Strict; Path=/start/`; the token is then spent (404). Every other request needs the cookie, else 404 —
 *   so a token read from the browser's command line (`/proc/<pid>/cmdline`) is worth nothing once used. A request
 *   the guard refuses never spends the token.
 * - **Open** runs §14.5 step 4 (`classifyFolder`) on `path` or `path/newFolder` (the name: `newFolderProblem`):
 *   refused → 400 `{error}`; the question and no `confirm` → 409 `{ask}`; else `startProject(folder)` → 200 `{url}`.
 *   Nothing is created before the verdict: a new folder is created by the start (§5.1 init). A failed start → 500
 *   `{error: "<errorTitle>: <message>", hint?}` and the page stays. One start at a time (a second → 503).
 * - **The end.** After a 200 the listener closes once the answer is flushed: `done` is `'opened'`, or `'running'`
 *   when `startProject` found the project already running (the CLI then exits 3). Without an open, it ends 15 min
 *   (`lifetimeMs`) after the last request that carried the cookie (or spent the token): `'expired'` (exit 1).
 *   Requests without the cookie do not keep it alive; a start in progress does. `close()` ends it as `'expired'`.
 *
 * `startProject` is §14.5 step 5 (init when needed, the server in this process, `recent.json`); it must not open a
 * browser — the page navigates to the URL itself. Every clock and timer is injected (`now`, `schedule`).
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import type { ApiError, StartFoldersResponse, StartOpenAsk, StartOpenResponse, StartRecentResponse } from '../../shared/api';
import { DESKTOP_TEXT, START_PAGE_LIFETIME_MS, fillText, parseRecentJson } from '../../shared/desktop';
import { nonPortableNameProblem } from '../../shared/names';
import { pathFor } from '../paths';
import { checkFetchMetadata, checkRequest, type SecurityOptions } from '../security';
import { classifyFolder, type FolderClass, type GitFacts } from './classify';
import { START_PAGE_CSP, START_PAGE_HTML } from './startPageHtml';

/** The cookie is `hlg_start_<port>`: two start pages on one host never share it. */
export const START_COOKIE_PREFIX = 'hlg_start_';
/** The largest `POST /start/api/open` body. */
export const START_BODY_LIMIT = 64 * 1024;
/** The longest path the routes accept. */
const PATH_MAX = 4096;
/** The longest new folder name, in bytes of UTF-8 (the common file-system limit). */
const NAME_MAX_BYTES = 255;

/**
 * The start page's own answers (spec §14.6). The question and the refusals are `DESKTOP_TEXT`'s (§14.5); these are
 * the ones only the page needs: a path that is not a full one, a folder that does not exist, a new folder's name,
 * a second open while one starts.
 */
export const START_TEXT = {
  notAbsolute: '“<path>” is not a full path. Type one that starts at the top, like the home folder.',
  badPath: 'That path cannot be used. Type another one.',
  noSuchFolder: 'There is no folder <path>.',
  nameEmpty: 'Type a name for the new folder.',
  nameDots: '“<name>” is not a folder name — pick another name.',
  nameCharacters: 'A folder name cannot hold / \\ < > : " | ? * or control characters — pick another name.',
  nameTrailingSpace: '“<name>” ends with a space, which Windows drops — pick another name, so the project also opens there.',
  nameTooLong: 'The name is too long — pick a shorter one.',
  busy: 'halugraph is already opening a project.',
  badRequest: 'Send JSON: {"path": "<a full path>", "newFolder"?: "<name>", "confirm"?: true}.',
  notFound: 'not found',
  notFoundPage: 'Not found. A start page link works once — open halugraph again for a new one.',
  methodNotAllowed: 'method not allowed',
  jsonOnly: 'Content-Type must be application/json',
  tooLarge: 'the request body is too large',
  internal: 'the start page could not answer this request',
} as const;

/** How the start page ended: a project opened, one was already running (exit 3), or no project in time (exit 1). */
export type StartPageEnd = 'opened' | 'running' | 'expired';

export interface StartPageOptions {
  /** The user's home folder: the first listing, and §14.5's rules. */
  home: string;
  /** `$HALUGRAPH_HOME`; `''` = not set (`<home>/.halugraph`). `recent.json` is `<H>/desktop/recent.json`. */
  halugraphHome: string;
  platform?: NodeJS.Platform;
  /** For `classifyFolder` (OneDrive, `XDG_CONFIG_HOME`). Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** For `classifyFolder` (default `gitFacts`). */
  git?: (dir: string) => Promise<GitFacts | null>;
  /** Opens the token URL in the browser (§5.1 opener). Errors are ignored. */
  open(url: string): void;
  /**
   * §14.5 step 5 for a folder the rules let through (canonical; missing for a new one): init when needed, start the
   * project's server in this process, `recent.json`. Never opens a browser. Already running → its URL and
   * `alreadyRunning: true`. A thrown error's `message` (and `hint`) reach the page.
   */
  startProject(folder: string): Promise<{ url: string; alreadyRunning?: boolean }>;
  /** Default `START_PAGE_LIFETIME_MS` (15 min). */
  lifetimeMs?: number;
  /** Default `Date.now`. */
  now?: () => number;
  /** Schedules the lifetime check, returns its cancel (default `setTimeout`; tests fire it by hand). */
  schedule?: (fn: () => void, ms: number) => () => void;
}

export interface StartPage {
  /** The token URL handed to `open`: `http://127.0.0.1:<port>/start/<token>/`. */
  url: string;
  /** Settles once the listener is closed. */
  done: Promise<StartPageEnd>;
  /** Close the listener now (idempotent); `done` becomes `'expired'` unless it already ended. */
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------------------------------------------

/**
 * Why `name` cannot be a new folder's name, or null (spec §14.6): not empty, not `.` / `..`, no `/ \ < > : " | ? *`
 * or control character, not a name Windows cannot store (`nonPortableNameProblem`: a device name, a trailing dot),
 * no trailing space (Windows drops it, §10), at most 255 bytes of UTF-8 — on every platform, so a project made
 * anywhere opens on Windows too.
 */
export function newFolderProblem(name: string): string | null {
  if (typeof name !== 'string' || name.trim() === '') return START_TEXT.nameEmpty;
  if (name === '.' || name === '..') return fillText(START_TEXT.nameDots, { name });
  // eslint-disable-next-line no-control-regex
  if (/[/\\<>:"|?*\u0000-\u001f\u007f]/.test(name)) return START_TEXT.nameCharacters;
  const portable = nonPortableNameProblem(name);
  if (portable) return `${portable.replace(/"([^"]*)"/, '“$1”')} — pick another name, so the project also opens there.`;
  if (name.endsWith(' ')) return fillText(START_TEXT.nameTrailingSpace, { name });
  if (Buffer.byteLength(name, 'utf8') > NAME_MAX_BYTES) return START_TEXT.nameTooLong;
  return null;
}

/** Why `p` cannot be used as a typed path (not absolute by `platform`'s rules, a NUL, too long), or null. */
export function startPathProblem(p: string, platform: NodeJS.Platform = process.platform): string | null {
  if (typeof p !== 'string') return START_TEXT.badPath;
  if (p.includes('\u0000') || p.length > PATH_MAX) return START_TEXT.badPath;
  const pp = pathFor(platform);
  // win32: `\x` is "absolute" for node but names the current drive; require a drive or a UNC share
  const absolute = platform === 'win32' ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(p) : pp.isAbsolute(p);
  return absolute ? null : fillText(START_TEXT.notAbsolute, { path: p });
}

/** The parent of an absolute folder path, or null at a file-system root (`/`, `C:\`, `\\server\share\`). */
export function parentFolder(p: string, platform: NodeJS.Platform = process.platform): string | null {
  const pp = pathFor(platform);
  const r = pp.resolve(p);
  return pp.parse(r).root === r ? null : pp.dirname(r);
}

/** Folder names in the page's order: ignoring letter case (ties by code units), names starting with `.` last. */
export function sortFolderNames(names: readonly string[]): string[] {
  const key = (n: string) => n.toLowerCase();
  const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...names].sort((a, b) => {
    const da = a.startsWith('.') ? 1 : 0;
    const db = b.startsWith('.') ? 1 : 0;
    return da - db || cmp(key(a), key(b)) || cmp(a, b);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The file system
// ---------------------------------------------------------------------------------------------------------------

/**
 * The subfolders of `dir` (sorted): folders, and links / junctions that lead to one. An entry whose `stat` fails
 * (a broken link, `EPERM` on a legacy junction, `EACCES`) is skipped. Throws when `dir` cannot be listed.
 */
export async function listFolders(dir: string, stat: (p: string) => Promise<{ isDirectory(): boolean }> = (p) => fsp.stat(p)): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fsp.readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory()) out.push(e.name);
    else if (e.isSymbolicLink() || (!e.isFile() && !e.isFIFO() && !e.isSocket() && !e.isBlockDevice() && !e.isCharacterDevice())) {
      const st = await stat(path.join(dir, e.name)).catch(() => null);
      if (st?.isDirectory()) out.push(e.name);
    }
  }
  return sortFolderNames(out);
}

/** The folders of `<H>/desktop/recent.json` that are folders now, newest first (an unusable file: none). */
async function existingRecent(halugraphHome: string): Promise<string[]> {
  const text = await fsp.readFile(path.join(halugraphHome, 'desktop', 'recent.json'), 'utf8').catch(() => null);
  if (text === null) return [];
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const f of parseRecentJson(value)) {
    const st = await fsp.stat(f).catch(() => null);
    if (st?.isDirectory()) out.push(f);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------------------------------------------

const TOKEN_PATH_RE = /^\/start\/([A-Za-z0-9_-]{43})\/$/;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Every value of cookie `name` in a Cookie header. */
function cookieValues(header: string | undefined, name: string): string[] {
  const out: string[] = [];
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) out.push(part.slice(eq + 1).trim());
  }
  return out;
}

function commonHeaders(res: http.ServerResponse): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(text));
  res.end(text);
}

function sendError(res: http.ServerResponse, status: number, error: string, hint?: string): void {
  const body: ApiError & { hint?: string } = hint ? { error, hint } : { error };
  sendJson(res, status, body);
}

function notFound(res: http.ServerResponse, pathname: string): void {
  if (pathname.startsWith('/start/api/')) return sendError(res, 404, START_TEXT.notFound);
  res.statusCode = 404;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end(`${START_TEXT.notFoundPage}\n`);
}

function isJson(contentType: string | undefined): boolean {
  return (contentType ?? '').split(';')[0].trim().toLowerCase() === 'application/json';
}

/** The request body as text, at most `START_BODY_LIMIT` bytes (413 beyond). */
function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > START_BODY_LIMIT) {
      req.resume();
      return reject(new HttpError(413, START_TEXT.tooLarge));
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > START_BODY_LIMIT) {
        req.removeAllListeners('data');
        req.resume();
        reject(new HttpError(413, START_TEXT.tooLarge));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

interface OpenRequest {
  path: string;
  newFolder?: string;
  confirm?: true;
}

function parseOpenRequest(text: string): OpenRequest {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, START_TEXT.badRequest);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new HttpError(400, START_TEXT.badRequest);
  const v = value as Record<string, unknown>;
  if (typeof v.path !== 'string') throw new HttpError(400, START_TEXT.badRequest);
  if (v.newFolder !== undefined && typeof v.newFolder !== 'string') throw new HttpError(400, START_TEXT.badRequest);
  if (v.confirm !== undefined && v.confirm !== true) throw new HttpError(400, START_TEXT.badRequest);
  return { path: v.path, ...(v.newFolder !== undefined ? { newFolder: v.newFolder as string } : {}), ...(v.confirm === true ? { confirm: true as const } : {}) };
}

/**
 * Start the start page: listen on 127.0.0.1 (ephemeral port), hand the token URL to `open`, and answer until a
 * project opens or the lifetime ends (see the module header).
 */
export async function startStartPage(opts: StartPageOptions): Promise<StartPage> {
  const platform = opts.platform ?? process.platform;
  const pp = pathFor(platform);
  const now = opts.now ?? (() => Date.now());
  const lifetime = opts.lifetimeMs ?? START_PAGE_LIFETIME_MS;
  const schedule =
    opts.schedule ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    });
  const halugraphHome = opts.halugraphHome || pp.join(opts.home, '.halugraph');
  const token = randomBytes(32).toString('base64url');
  const secret = randomBytes(32).toString('base64url');
  let port = 0;
  let cookieName = '';
  let tokenLive = true;
  let lastUse = now();
  let starting = false;
  let ended = false;
  let cancelCheck: (() => void) | null = null;
  let resolveDone!: (end: StartPageEnd) => void;
  const done = new Promise<StartPageEnd>((r) => (resolveDone = r));
  const security: SecurityOptions = { host: '127.0.0.1', port: () => port || null };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (res.headersSent) return void res.destroy();
      if (err instanceof HttpError) sendError(res, err.status, err.message, err.hint);
      else sendError(res, 500, START_TEXT.internal);
    });
  });
  server.on('clientError', (_err, socket) => socket.destroy());

  let closing: Promise<void> | null = null;
  const end = (kind: StartPageEnd): Promise<void> => {
    if (!closing) {
      ended = true;
      cancelCheck?.();
      cancelCheck = null;
      closing = new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }).then(() => resolveDone(kind));
    }
    return closing;
  };

  const check = (): void => {
    cancelCheck = null;
    if (ended) return;
    if (starting) return arm(lifetime);
    const idle = now() - lastUse;
    if (idle >= lifetime) return void end('expired');
    arm(lifetime - idle);
  };
  const arm = (ms: number): void => {
    cancelCheck = schedule(check, Math.max(0, ms));
  };

  const classify = (folder: string): Promise<FolderClass> =>
    classifyFolder(folder, { home: opts.home, halugraphHome: opts.halugraphHome, platform, env: opts.env, git: opts.git });

  async function folders(params: URLSearchParams): Promise<StartFoldersResponse> {
    const raw = params.get('path');
    let dir = pp.resolve(opts.home);
    if (raw !== null) {
      const problem = startPathProblem(raw, platform);
      if (problem) throw new HttpError(400, problem);
      dir = pp.resolve(raw);
    }
    let names: string[];
    try {
      names = await listFolders(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw new HttpError(400, fillText(START_TEXT.noSuchFolder, { path: dir }));
      if (code === 'ENOTDIR') throw new HttpError(400, fillText(DESKTOP_TEXT.refusedNotFolder, { path: dir }));
      throw new HttpError(400, fillText(DESKTOP_TEXT.refusedUnreadable, { path: dir }));
    }
    return { path: dir, parent: parentFolder(dir, platform), folders: names };
  }

  async function openFolder(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!isJson(req.headers['content-type'])) throw new HttpError(415, START_TEXT.jsonOnly);
    const body = parseOpenRequest(await readBody(req));
    const problem = startPathProblem(body.path, platform);
    if (problem) throw new HttpError(400, problem);
    if (body.newFolder !== undefined) {
      const nameProblem = newFolderProblem(body.newFolder);
      if (nameProblem) throw new HttpError(400, nameProblem);
    }
    if (starting) throw new HttpError(503, START_TEXT.busy);
    starting = true;
    try {
      const target = body.newFolder !== undefined ? pp.join(pp.resolve(body.path), body.newFolder) : pp.resolve(body.path);
      const verdict = await classify(target);
      let folder: string;
      if (verdict.kind === 'refused') throw new HttpError(400, verdict.message);
      if (verdict.kind === 'ask' && !body.confirm) {
        const ask: StartOpenAsk = { ask: verdict.text };
        return sendJson(res, 409, ask);
      }
      if (verdict.kind === 'project') folder = verdict.root;
      else folder = verdict.path;
      let started: { url: string; alreadyRunning?: boolean };
      try {
        started = await opts.startProject(folder);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const hint = (err as { hint?: unknown }).hint;
        throw new HttpError(500, `${fillText(DESKTOP_TEXT.errorTitle, { name: pp.basename(folder) })}: ${message}`, typeof hint === 'string' ? hint : undefined);
      }
      ended = true; // no more requests count; the listener closes after this answer
      cancelCheck?.();
      cancelCheck = null;
      const kind: StartPageEnd = started.alreadyRunning ? 'running' : 'opened';
      res.once('close', () => void end(kind));
      const answer: StartOpenResponse = { url: started.url };
      sendJson(res, 200, answer);
    } finally {
      if (!ended) {
        starting = false;
        lastUse = now();
      }
    }
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    commonHeaders(res);
    const rejection = checkRequest(req, security) ?? checkFetchMetadata(req);
    if (rejection) return sendError(res, rejection.status, rejection.error, rejection.hint);
    const raw = req.url ?? '';
    const q = raw.indexOf('?');
    const pathname = q < 0 ? raw : raw.slice(0, q);
    const method = req.method ?? 'GET';

    const tokenMatch = q < 0 ? TOKEN_PATH_RE.exec(pathname) : null;
    if (tokenMatch && method === 'GET' && tokenLive && !ended && sameSecret(tokenMatch[1], token)) {
      tokenLive = false;
      lastUse = now();
      res.statusCode = 303;
      res.setHeader('Location', '/start/');
      res.setHeader('Set-Cookie', `${cookieName}=${secret}; HttpOnly; SameSite=Strict; Path=/start/`);
      return void res.end();
    }
    if (ended || !cookieValues(req.headers.cookie, cookieName).some((v) => sameSecret(v, secret))) return notFound(res, pathname);
    lastUse = now();

    const allow = (m: string) => {
      if (method === m) return true;
      res.setHeader('Allow', m);
      sendError(res, 405, START_TEXT.methodNotAllowed);
      return false;
    };
    if (pathname === '/start/') {
      if (!allow('GET')) return;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Security-Policy', START_PAGE_CSP);
      res.setHeader('X-Frame-Options', 'DENY');
      return void res.end(START_PAGE_HTML);
    }
    if (pathname === '/start/api/folders') {
      if (!allow('GET')) return;
      return sendJson(res, 200, await folders(new URLSearchParams(q < 0 ? '' : raw.slice(q + 1))));
    }
    if (pathname === '/start/api/recent') {
      if (!allow('GET')) return;
      const answer: StartRecentResponse = { folders: await existingRecent(halugraphHome) };
      return sendJson(res, 200, answer);
    }
    if (pathname === '/start/api/open') {
      if (!allow('POST')) return;
      return openFolder(req, res);
    }
    return notFound(res, pathname);
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  port = (server.address() as { port: number }).port;
  cookieName = `${START_COOKIE_PREFIX}${port}`;
  const url = `http://127.0.0.1:${port}/start/${token}/`;
  lastUse = now();
  arm(lifetime);
  try {
    opts.open(url);
  } catch {
    // best effort, like every browser opener (§5.1)
  }
  return { url, done, close: () => end('expired') };
}
