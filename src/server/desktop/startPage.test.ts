/**
 * The start page (spec §14.6; installers): the one-time token → cookie exchange, the Host / Origin / Fetch Metadata
 * guard, the routes, the verdicts of §14.5 step 4 through `POST /start/api/open`, the end of the listener, and the
 * 15-minute lifetime on an injected clock and a hand-driven timer (no wall-clock assertion). Every test builds its
 * own world (`home`, `<H>`) in a temp folder; `startProject` is a fake that records what it was asked to start,
 * except in "with the real server", which starts real project servers in this process.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { StartFoldersResponse } from '../../shared/api';
import { DESKTOP_TEXT, START_PAGE_LIFETIME_MS, fillText } from '../../shared/desktop';
import { makeRng } from '../../shared/testHelpers';
import { AlreadyRunningError, startServer, type RunningServer } from '../server';
import { removeTree } from '../testSpawn';
import type { GitFacts } from './classify';
import {
  START_BODY_LIMIT,
  START_TEXT,
  listFolders,
  newFolderProblem,
  parentFolder,
  sortFolderNames,
  startPathProblem,
  startStartPage,
  type StartPage,
  type StartPageOptions,
} from './startPage';

const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

let world: string;
let home: string;
const pages: StartPage[] = [];
beforeEach(async () => {
  world = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-start ✨ ')));
  home = path.join(world, 'home dir ü');
  await fsp.mkdir(home);
});
afterEach(async () => {
  await Promise.all(pages.splice(0).map((p) => p.close()));
  await removeTree(world);
});

/** A timer the test fires by hand (the lifetime check). */
function fakeTimer() {
  let pending: { fn: () => void; ms: number } | null = null;
  return {
    schedule(fn: () => void, ms: number): () => void {
      const t = { fn, ms };
      pending = t;
      return () => {
        if (pending === t) pending = null;
      };
    },
    /** Run the pending check (as if its time had come). */
    fire(): void {
      const t = pending;
      pending = null;
      t?.fn();
    },
    get ms(): number | null {
      return pending?.ms ?? null;
    },
  };
}

interface Started {
  folder: string;
  /** Whether the folder existed when the start was asked for (the start creates a new one, §14.6). */
  existed: boolean;
}

interface Harness {
  page: StartPage;
  port: number;
  token: string;
  opened: string[];
  started: Started[];
  clock: { t: number };
  timer: ReturnType<typeof fakeTimer>;
  /** `hlg_start_<port>=<value>` after `enter`. */
  cookie: string;
  ended: () => string | null;
}

const PROJECT_URL = 'http://127.0.0.1:4747/';

async function launch(over: Partial<StartPageOptions> = {}): Promise<Harness> {
  const opened: string[] = [];
  const started: Started[] = [];
  const clock = { t: 1_000_000 };
  const timer = fakeTimer();
  const page = await startStartPage({
    home,
    halugraphHome: '',
    git: async () => null,
    open: (url) => opened.push(url),
    startProject: async (folder) => {
      started.push({ folder, existed: fs.existsSync(folder) });
      return { url: PROJECT_URL };
    },
    now: () => clock.t,
    schedule: (fn, ms) => timer.schedule(fn, ms),
    ...over,
  });
  pages.push(page);
  let end: string | null = null;
  void page.done.then((e) => (end = e));
  const m = /^http:\/\/127\.0\.0\.1:(\d+)\/start\/([A-Za-z0-9_-]+)\/$/.exec(page.url);
  if (!m) throw new Error(`unexpected start page URL ${page.url}`);
  return { page, port: Number(m[1]), token: m[2], opened, started, clock, timer, cookie: '', ended: () => end };
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: any;
}

interface ReqOptions {
  method?: string;
  headers?: Record<string, string | undefined>;
  body?: string | Buffer;
  /** Send the harness cookie (default true once `enter` ran). */
  cookie?: boolean;
}

function req(h: Pick<Harness, 'port' | 'cookie'>, urlPath: string, o: ReqOptions = {}): Promise<Reply> {
  const headers: Record<string, string> = { host: `127.0.0.1:${h.port}` };
  if (o.cookie !== false && h.cookie) headers.cookie = h.cookie;
  for (const [k, v] of Object.entries(o.headers ?? {})) {
    if (v === undefined) delete headers[k];
    else headers[k] = v;
  }
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: h.port, path: urlPath, method: o.method ?? 'GET', headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: any = null;
        try {
          json = JSON.parse(text);
        } catch {
          // not JSON
        }
        resolve({ status: res.statusCode!, headers: res.headers, text, json });
      });
      res.on('error', reject);
    });
    r.on('error', reject);
    if (o.body !== undefined) r.write(o.body);
    r.end();
  });
}

function postOpen(h: Harness, body: unknown, headers: Record<string, string> = {}): Promise<Reply> {
  return req(h, '/start/api/open', { method: 'POST', headers: { 'content-type': 'application/json', origin: `http://127.0.0.1:${h.port}`, ...headers }, body: JSON.stringify(body) });
}

/** Use the token like the browser: GET /start/<token>/ → 303 + the cookie, kept in the harness. */
async function enter(h: Harness): Promise<Reply> {
  const r = await req(h, `/start/${h.token}/`, { cookie: false });
  const set = r.headers['set-cookie']?.[0];
  if (r.status !== 303 || !set) throw new Error(`token exchange failed: ${r.status} ${r.text}`);
  h.cookie = set.split(';')[0];
  return r;
}

/** Every path below `dir` (relative, sorted) — "nothing was created". */
async function snapshot(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const e of await fsp.readdir(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      out.push(path.relative(dir, p));
      if (e.isDirectory()) await walk(p);
    }
  };
  await walk(dir);
  return out.sort();
}

async function refused(h: Harness, urlPath: string): Promise<NodeJS.ErrnoException> {
  return req(h, urlPath).then(
    () => {
      throw new Error('the listener still answers');
    },
    (err: NodeJS.ErrnoException) => err,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------------------------------------------------------

describe('newFolderProblem (the name of a new folder: §3.2 portable names, no separators or Windows-illegal characters)', () => {
  it('accepts ordinary, unicode and dotted names', () => {
    for (const ok of ['my synth ✨', 'Ünïcödé', 'a.b', 'synth-2', ' leading space', 'x'.repeat(255), '..foo', '名前']) expect(newFolderProblem(ok), ok).toBeNull();
  });
  it('refuses an empty or blank name', () => {
    for (const bad of ['', ' ', '\t']) expect(newFolderProblem(bad)).toBe(START_TEXT.nameEmpty);
  });
  it('refuses . and ..', () => {
    for (const bad of ['.', '..']) expect(newFolderProblem(bad)).toBe(fillText(START_TEXT.nameDots, { name: bad }));
  });
  it('refuses separators, < > : " | ? * and control characters', () => {
    const bad = ['a/b', 'a\\b', '/', 'a<b', 'a>b', 'C:', 'a"b', 'a|b', 'a?', 'a*', 'a\u0000b', 'a\u0001', 'a\u001f', 'a\u007f', 'line\nbreak'];
    for (const name of bad) expect(newFolderProblem(name), JSON.stringify(name)).toBe(START_TEXT.nameCharacters);
  });
  it('refuses Windows device names and a trailing dot (nonPortableNameProblem), and a trailing space', () => {
    expect(newFolderProblem('con')).toBe('“con” is a reserved device name on Windows — pick another name, so the project also opens there.');
    expect(newFolderProblem('NUL.txt')).toBe('“NUL.txt” is a reserved device name on Windows — pick another name, so the project also opens there.');
    expect(newFolderProblem('Com1')).toBe('“Com1” is a reserved device name on Windows — pick another name, so the project also opens there.');
    expect(newFolderProblem('synth.')).toBe('“synth.” ends with a dot, which Windows drops — pick another name, so the project also opens there.');
    expect(newFolderProblem('synth ')).toBe(fillText(START_TEXT.nameTrailingSpace, { name: 'synth ' }));
  });
  it('refuses a name longer than 255 bytes of UTF-8', () => {
    expect(newFolderProblem('x'.repeat(256))).toBe(START_TEXT.nameTooLong);
    expect(newFolderProblem('✨'.repeat(86))).toBe(START_TEXT.nameTooLong); // 258 bytes
    expect(newFolderProblem('✨'.repeat(85))).toBeNull(); // 255 bytes
  });
  it('refuses a non-string', () => {
    expect(newFolderProblem(42 as unknown as string)).toBe(START_TEXT.nameEmpty);
  });
});

describe('startPathProblem / parentFolder (pure, by the platform rules)', () => {
  it('POSIX: absolute paths only, no NUL', () => {
    expect(startPathProblem('/home/me', 'linux')).toBeNull();
    expect(startPathProblem('relative/x', 'linux')).toBe(fillText(START_TEXT.notAbsolute, { path: 'relative/x' }));
    expect(startPathProblem('', 'linux')).toBe(fillText(START_TEXT.notAbsolute, { path: '' }));
    expect(startPathProblem('C:\\Users', 'linux')).toBe(fillText(START_TEXT.notAbsolute, { path: 'C:\\Users' }));
    expect(startPathProblem('/a\u0000b', 'darwin')).toBe(START_TEXT.badPath);
    expect(startPathProblem(`/${'x'.repeat(5000)}`, 'linux')).toBe(START_TEXT.badPath);
  });
  it('Windows: a drive or UNC path; C:x and \\x are not full paths', () => {
    expect(startPathProblem('C:\\Users\\me', 'win32')).toBeNull();
    expect(startPathProblem('c:/Users/me', 'win32')).toBeNull();
    expect(startPathProblem('\\\\server\\share\\x', 'win32')).toBeNull();
    for (const bad of ['C:x', 'C:', 'x\\y', '\\x', '/x']) expect(startPathProblem(bad, 'win32'), bad).toBe(fillText(START_TEXT.notAbsolute, { path: bad }));
  });
  it('the parent folder, null at a root', () => {
    expect(parentFolder('/a/b', 'linux')).toBe('/a');
    expect(parentFolder('/a', 'linux')).toBe('/');
    expect(parentFolder('/', 'linux')).toBeNull();
    expect(parentFolder('C:\\a\\b', 'win32')).toBe('C:\\a');
    expect(parentFolder('C:\\a', 'win32')).toBe('C:\\');
    expect(parentFolder('C:\\', 'win32')).toBeNull();
    expect(parentFolder('\\\\server\\share\\x', 'win32')).toBe('\\\\server\\share\\');
    expect(parentFolder('\\\\server\\share\\', 'win32')).toBeNull();
  });
});

describe('sortFolderNames', () => {
  it('ignores letter case, puts dot-folders last, and is a total order (seeded shuffles give one result)', () => {
    const names = ['b', 'A', 'a', 'c ✨', '.hidden', '.Config', 'B', 'Ä', '10', '9', '_x', 'zz'];
    const expected = sortFolderNames(names);
    expect(expected).toEqual(['10', '9', '_x', 'A', 'a', 'B', 'b', 'c ✨', 'zz', 'Ä', '.Config', '.hidden']);
    for (const seed of [1, 2, 3, 42, 4711]) {
      const rng = makeRng(seed);
      const shuffled = [...names];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(rng.next() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      expect(sortFolderNames(shuffled), `seed ${seed}`).toEqual(expected);
    }
  });
});

describe('listFolders', () => {
  it('lists subfolders only (links to folders too), sorted; files, broken links and failing entries are skipped', async () => {
    for (const d of ['b', 'A', 'c ✨', '.hidden']) await fsp.mkdir(path.join(home, d));
    await fsp.writeFile(path.join(home, 'file.txt'), 'x');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await fsp.symlink(path.join(home, 'b'), path.join(home, 'link to b'), linkType);
    await fsp.symlink(path.join(home, 'gone'), path.join(home, 'dangling'), linkType);
    expect(await listFolders(home)).toEqual(['A', 'b', 'c ✨', 'link to b', '.hidden']);
  });
  it('an entry whose stat fails with EPERM (a legacy junction on Windows) is skipped', async () => {
    await fsp.mkdir(path.join(home, 'real'));
    await fsp.symlink(path.join(home, 'real'), path.join(home, 'Application Data'), process.platform === 'win32' ? 'junction' : 'dir');
    const stat = async (p: string) => {
      if (path.basename(p) === 'Application Data') throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return fsp.stat(p);
    };
    expect(await listFolders(home, stat)).toEqual(['real']);
  });
  it.skipIf(process.platform === 'win32' || IS_ROOT)('POSIX (permissions; root reads everything — counterpart: the EPERM test above): a link into an unreadable folder is skipped', async () => {
    const locked = path.join(world, 'locked');
    await fsp.mkdir(path.join(locked, 'inner'), { recursive: true });
    await fsp.symlink(path.join(locked, 'inner'), path.join(home, 'into locked'));
    await fsp.mkdir(path.join(home, 'open'));
    await fsp.chmod(locked, 0o000);
    try {
      expect(await listFolders(home)).toEqual(['open']);
    } finally {
      await fsp.chmod(locked, 0o755);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The listener, the token, the cookie
// ---------------------------------------------------------------------------------------------------------------

describe('the listener and the one-time token', () => {
  it('listens on 127.0.0.1 (ephemeral port) and opens the token URL once', async () => {
    const h = await launch();
    expect(h.opened).toEqual([h.page.url]);
    expect(h.port).toBeGreaterThan(0);
    expect(h.port).not.toBe(4747);
    expect(Buffer.from(h.token, 'base64url')).toHaveLength(32);
    expect(Buffer.from(h.token, 'base64url').toString('base64url')).toBe(h.token);
    // nothing listens on another address of this port
    const other = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
      const s = http.get({ host: '::1', port: h.port, path: '/', family: 6 }, () => resolve(null));
      s.on('error', (e) => resolve(e));
    });
    expect(other?.code).toMatch(/ECONNREFUSED|EADDRNOTAVAIL|ENETUNREACH|EAFNOSUPPORT/);
  });

  it('listens on 127.0.0.1 only: another loopback address (Linux) and this machine’s other addresses are refused', async () => {
    const h = await launch();
    const others = Object.values(os.networkInterfaces())
      .flat()
      .filter((a): a is os.NetworkInterfaceInfo => !!a && a.family === 'IPv4' && a.address !== '127.0.0.1')
      .map((a) => a.address);
    if (process.platform === 'linux') others.push('127.0.0.2'); // the whole 127/8 reaches lo on Linux
    for (const address of others) {
      const err = await new Promise<NodeJS.ErrnoException | null>((resolve) => {
        const sock = net.connect({ host: address, port: h.port, timeout: 5000 }, () => {
          sock.destroy();
          resolve(null);
        });
        sock.on('timeout', () => {
          sock.destroy();
          resolve(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
        });
        sock.on('error', (e) => resolve(e));
      });
      expect(err, `${address} accepted a connection`).not.toBeNull();
    }
    expect((await req(h, '/start/')).status).toBe(404); // 127.0.0.1 answers
  });

  it('two start pages get different tokens, ports and cookie names', async () => {
    const a = await launch();
    const b = await launch();
    expect(a.token).not.toBe(b.token);
    expect(a.port).not.toBe(b.port);
    await enter(a);
    await enter(b);
    expect(a.cookie.split('=')[0]).toBe(`hlg_start_${a.port}`);
    expect(b.cookie.split('=')[0]).toBe(`hlg_start_${b.port}`);
    // a's cookie does not open b
    expect((await req({ port: b.port, cookie: a.cookie }, '/start/')).status).toBe(404);
  });

  it('the first GET of /start/<token>/ answers 303 to /start/ with the cookie; the token is then spent', async () => {
    const h = await launch();
    const first = await req(h, `/start/${h.token}/`);
    expect(first.status).toBe(303);
    expect(first.headers.location).toBe('/start/');
    expect(first.headers['cache-control']).toBe('no-store');
    const set = first.headers['set-cookie'];
    expect(set).toHaveLength(1);
    const m = /^hlg_start_(\d+)=([A-Za-z0-9_-]{43}); HttpOnly; SameSite=Strict; Path=\/start\/$/.exec(set![0]);
    expect(m, set![0]).not.toBeNull();
    expect(Number(m![1])).toBe(h.port);
    expect(Buffer.from(m![2], 'base64url')).toHaveLength(32);
    expect(m![2]).not.toBe(h.token);
    expect(set![0]).not.toMatch(/Secure|Domain|Max-Age|Expires/i);
    // spent: 404, with or without the cookie
    expect((await req(h, `/start/${h.token}/`)).status).toBe(404);
    expect((await req({ port: h.port, cookie: `hlg_start_${h.port}=${m![2]}` }, `/start/${h.token}/`)).status).toBe(404);
  });

  it('near misses of the token answer 404 and do not spend it', async () => {
    const h = await launch();
    const flipped = (h.token[0] === 'A' ? 'B' : 'A') + h.token.slice(1);
    for (const p of [`/start/${h.token}`, `/start/${h.token}/x`, `/start/${flipped}/`, `/start/${h.token.slice(1)}/`, `/start/${h.token}//`, `/START/${h.token}/`, `/start/${h.token}/a`, `/start/${h.token}%2F`, `/start/${h.token}/?x=1`]) {
      expect((await req(h, p)).status, p).toBe(404);
    }
    for (const method of ['POST', 'HEAD', 'PUT']) expect((await req(h, `/start/${h.token}/`, { method })).status, method).toBe(404);
    // a refused Host does not spend it either
    expect((await req(h, `/start/${h.token}/`, { headers: { host: 'evil.example' } })).status).toBe(403);
    expect((await enter(h)).status).toBe(303);
  });

  it('every route without the cookie, with a wrong one or with another name answers 404 — and nothing happens', async () => {
    const h = await launch();
    const before = await snapshot(world);
    await enter(h);
    const value = h.cookie.split('=')[1];
    const wrong = [
      undefined,
      `hlg_start_${h.port}=${randomBytes(32).toString('base64url')}`,
      `hlg_start_${h.port}=${value.slice(0, -1)}`,
      `hlg_start_${h.port}=${value}x`,
      `hlg_start_${h.port + 1}=${value}`,
      `hlg_start=${value}`,
      `x=${value}`,
      `hlg_start_${h.port}=`,
    ];
    for (const cookie of wrong) {
      const c = { port: h.port, cookie: cookie ?? '' };
      for (const p of ['/start/', '/start/api/folders', `/start/api/folders?path=${encodeURIComponent(home)}`, '/start/api/recent', '/start/api/nothing', '/', '/favicon.ico']) {
        expect((await req(c, p)).status, `${cookie} ${p}`).toBe(404);
      }
      const post = await req(c, '/start/api/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: home, newFolder: 'x' }) });
      expect(post.status, `${cookie} open`).toBe(404);
    }
    expect(h.started).toEqual([]);
    expect(await snapshot(world)).toEqual(before);
    // the right cookie among others works
    expect((await req({ port: h.port, cookie: `a=b; ${h.cookie}; c=d` }, '/start/')).status).toBe(200);
  });
});

describe('the guard (§5.3 Host / Origin, Fetch Metadata, JSON only)', () => {
  it('a wrong or missing Host → 403', async () => {
    const h = await launch();
    await enter(h);
    for (const host of ['evil.example', `evil.example:${h.port}`, `127.0.0.1.nip.io:${h.port}`, 'localhost.evil.com', 'a:b:c', `[::2]:${h.port}`]) {
      const r = await req(h, '/start/', { headers: { host } });
      expect(r.status, host).toBe(403);
      expect(r.json.error).toMatch(/Host/);
    }
    expect((await req(h, '/start/', { headers: { host: `localhost:${h.port}` } })).status).toBe(200);
    // no Host at all (HTTP/1.0 over a raw socket: Node's client always sends one)
    const raw = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(h.port, '127.0.0.1', () => sock.end(`GET /start/ HTTP/1.0\r\nCookie: ${h.cookie}\r\n\r\n`));
      let text = '';
      sock.on('data', (c) => (text += c.toString('latin1')));
      sock.on('end', () => resolve(text));
      sock.on('error', reject);
    });
    expect(raw.split('\r\n')[0]).toMatch(/^HTTP\/1\.[01] 403 Forbidden$/);
  });

  it('a foreign Origin → 403 (another site, another port of this host, "null"); the own origin passes', async () => {
    const h = await launch();
    await enter(h);
    for (const origin of ['http://evil.example', `http://127.0.0.1:${h.port + 1}`, 'http://127.0.0.1:4747', 'null', `https://127.0.0.1:${h.port}`]) {
      expect((await req(h, '/start/api/folders', { headers: { origin } })).status, origin).toBe(403);
      expect((await postOpen(h, { path: home, newFolder: 'x' }, { origin })).status, origin).toBe(403);
    }
    expect(h.started).toEqual([]);
    expect((await req(h, '/start/api/folders', { headers: { origin: `http://127.0.0.1:${h.port}` } })).status).toBe(200);
  });

  it('a no-cors request of another page of this host (Sec-Fetch-Site same-site / cross-site) → 403; a navigation passes', async () => {
    const h = await launch();
    await enter(h);
    for (const site of ['same-site', 'cross-site']) {
      expect((await req(h, '/start/api/folders', { headers: { 'sec-fetch-site': site, 'sec-fetch-mode': 'no-cors' } })).status, site).toBe(403);
    }
    expect((await req(h, '/start/', { headers: { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate' } })).status).toBe(200);
    expect((await req(h, '/start/api/folders', { headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors' } })).status).toBe(200);
  });

  it('POST open needs application/json (415 otherwise: what a form or a no-preflight fetch can send) and at most 64 KiB (413)', async () => {
    const h = await launch();
    await enter(h);
    const body = JSON.stringify({ path: home, newFolder: 'x' });
    for (const type of [undefined, 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonx']) {
      const r = await req(h, '/start/api/open', { method: 'POST', headers: { 'content-type': type }, body });
      expect(r.status, String(type)).toBe(415);
    }
    const big = JSON.stringify({ path: home, newFolder: 'x', pad: 'x'.repeat(START_BODY_LIMIT) });
    expect((await req(h, '/start/api/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body: big })).status).toBe(413);
    expect((await req(h, '/start/api/open', { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8' }, body })).status).toBe(200);
    expect(h.started.map((s) => s.folder)).toEqual([path.join(home, 'x')]);
  });

  it('every answer carries no-store, nosniff, CORP same-origin and no-referrer; the page its CSP with the script and style hashes', async () => {
    const h = await launch();
    await enter(h);
    for (const p of ['/start/', '/start/api/folders', '/start/api/recent', '/start/api/nope', '/nope']) {
      const r = await req(h, p);
      expect(r.headers['cache-control'], p).toBe('no-store');
      expect(r.headers['x-content-type-options'], p).toBe('nosniff');
      expect(r.headers['cross-origin-resource-policy'], p).toBe('same-origin');
      expect(r.headers['referrer-policy'], p).toBe('no-referrer');
      expect(r.headers['access-control-allow-origin'], p).toBeUndefined();
    }
    const page = await req(h, '/start/');
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.headers['x-frame-options']).toBe('DENY');
    const scripts = [...page.text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts).toHaveLength(1);
    expect(scripts[0][1]).toBe('');
    const styles = [...page.text.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/g)];
    expect(styles).toHaveLength(1);
    const hash = (s: string) => `'sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}'`;
    const csp = String(page.headers['content-security-policy']);
    const directives = Object.fromEntries(csp.split(';').map((d) => d.trim().split(/\s+/)).map(([k, ...v]) => [k, v.join(' ')]));
    expect(directives).toEqual({
      'default-src': "'none'",
      'script-src': hash(scripts[0][2]),
      'style-src': hash(styles[0][1]),
      'img-src': 'data:',
      'connect-src': "'self'",
      'base-uri': "'none'",
      'form-action': "'none'",
      'frame-ancestors': "'none'",
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The routes
// ---------------------------------------------------------------------------------------------------------------

describe('GET /start/api/folders', () => {
  it('without a path: the home folder — subfolders only, sorted, its parent', async () => {
    for (const d of ['b', 'A', 'c ✨', '.hidden']) await fsp.mkdir(path.join(home, d));
    await fsp.writeFile(path.join(home, 'notes.txt'), 'x');
    const h = await launch();
    await enter(h);
    const r = await req(h, '/start/api/folders');
    expect(r.status).toBe(200);
    expect(r.json as StartFoldersResponse).toEqual({ path: home, parent: world, folders: ['A', 'b', 'c ✨', '.hidden'] });
  });

  it('any absolute path can be typed (outside the home folder too); the path is normalized', async () => {
    const outside = path.join(world, 'elsewhere ✨');
    await fsp.mkdir(path.join(outside, 'one'), { recursive: true });
    const h = await launch();
    await enter(h);
    const r = await req(h, `/start/api/folders?path=${encodeURIComponent(`${outside}${path.sep}one${path.sep}..${path.sep}`)}`);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ path: outside, parent: world, folders: ['one'] });
    const top = path.parse(world).root;
    const root = await req(h, `/start/api/folders?path=${encodeURIComponent(top)}`);
    expect(root.status).toBe(200);
    expect(root.json.path).toBe(top);
    expect(root.json.parent).toBeNull();
    expect(Array.isArray(root.json.folders)).toBe(true);
  });

  it('a relative path, a file, a missing folder → 400 with the texts', async () => {
    await fsp.writeFile(path.join(home, 'a file'), 'x');
    const h = await launch();
    await enter(h);
    const ask = (p: string) => req(h, `/start/api/folders?path=${encodeURIComponent(p)}`);
    expect(await ask('relative')).toMatchObject({ status: 400, json: { error: fillText(START_TEXT.notAbsolute, { path: 'relative' }) } });
    expect(await ask(path.join(home, 'a file'))).toMatchObject({ status: 400, json: { error: fillText(DESKTOP_TEXT.refusedNotFolder, { path: path.join(home, 'a file') }) } });
    expect(await ask(path.join(home, 'nope'))).toMatchObject({ status: 400, json: { error: fillText(START_TEXT.noSuchFolder, { path: path.join(home, 'nope') }) } });
    expect((await req(h, '/start/api/folders?path=')).json.error).toBe(fillText(START_TEXT.notAbsolute, { path: '' }));
  });

  it.skipIf(process.platform === 'win32' || IS_ROOT)('POSIX (permissions; root reads everything — counterpart: listFolders EPERM): an unreadable folder → 400 refusedUnreadable', async () => {
    const locked = path.join(home, 'locked');
    await fsp.mkdir(locked);
    await fsp.chmod(locked, 0o000);
    try {
      const h = await launch();
      await enter(h);
      const r = await req(h, `/start/api/folders?path=${encodeURIComponent(locked)}`);
      expect(r).toMatchObject({ status: 400, json: { error: fillText(DESKTOP_TEXT.refusedUnreadable, { path: locked }) } });
    } finally {
      await fsp.chmod(locked, 0o755);
    }
  });

  it('wrong methods → 405', async () => {
    const h = await launch();
    await enter(h);
    for (const [method, p] of [['POST', '/start/api/folders'], ['POST', '/start/api/recent'], ['GET', '/start/api/open'], ['DELETE', '/start/'], ['POST', '/start/']]) {
      expect((await req(h, p, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : '{}' })).status, `${method} ${p}`).toBe(405);
    }
  });
});

describe('GET /start/api/recent', () => {
  async function writeRecent(hh: string, value: string): Promise<void> {
    await fsp.mkdir(path.join(hh, 'desktop'), { recursive: true });
    await fsp.writeFile(path.join(hh, 'desktop', 'recent.json'), value);
  }

  it('the folders of <H>/desktop/recent.json that exist (missing ones and files dropped), newest first', async () => {
    const a = path.join(world, 'a ✨');
    const b = path.join(world, 'b');
    await fsp.mkdir(a);
    await fsp.mkdir(b);
    await fsp.writeFile(path.join(world, 'f'), 'x');
    await writeRecent(path.join(home, '.halugraph'), JSON.stringify({ folders: [b, path.join(world, 'gone'), path.join(world, 'f'), 42, a] }));
    const h = await launch();
    await enter(h);
    expect(await req(h, '/start/api/recent')).toMatchObject({ status: 200, json: { folders: [b, a] } });
  });

  it('reads $HALUGRAPH_HOME when it is set', async () => {
    const hh = path.join(world, 'custom hh');
    const a = path.join(world, 'a');
    await fsp.mkdir(a);
    await writeRecent(hh, JSON.stringify({ folders: [a] }));
    const h = await launch({ halugraphHome: hh });
    await enter(h);
    expect((await req(h, '/start/api/recent')).json).toEqual({ folders: [a] });
  });

  it('a missing, empty or unusable file reads as nothing', async () => {
    const h = await launch();
    await enter(h);
    expect((await req(h, '/start/api/recent')).json).toEqual({ folders: [] });
    for (const junk of ['', 'not json', '[]', '{"folders": "x"}', '\uFEFF{"folders": 1}']) {
      await writeRecent(path.join(home, '.halugraph'), junk);
      expect((await req(h, '/start/api/recent')).json, junk).toEqual({ folders: [] });
    }
  });
});

describe('POST /start/api/open', () => {
  it('a non-empty folder outside a repository → 409 with confirmText; nothing started or written; then confirm → 200', async () => {
    const notes = path.join(home, 'notes ✨');
    await fsp.mkdir(notes);
    await fsp.writeFile(path.join(notes, 'a.txt'), 'x');
    await fsp.writeFile(path.join(notes, '.DS_Store'), 'x');
    const h = await launch();
    await enter(h);
    const before = await snapshot(world);
    const ask = await postOpen(h, { path: notes });
    expect(ask).toMatchObject({ status: 409, json: { ask: fillText(DESKTOP_TEXT.confirmText, { name: 'notes ✨', items: '1 item' }) } });
    expect(h.started).toEqual([]);
    expect(await snapshot(world)).toEqual(before);
    expect(h.ended()).toBeNull();
    const yes = await postOpen(h, { path: notes, confirm: true });
    expect(yes).toMatchObject({ status: 200, json: { url: PROJECT_URL } });
    expect(h.started).toEqual([{ folder: notes, existed: true }]);
  });

  it('inside a git repository → 409 with confirmTextRepo naming the repository', async () => {
    const repo = path.join(home, 'repo');
    const sub = path.join(repo, 'sub');
    await fsp.mkdir(sub, { recursive: true });
    await fsp.writeFile(path.join(sub, 'a'), 'x');
    await fsp.writeFile(path.join(sub, 'b'), 'x');
    const git = async (dir: string): Promise<GitFacts | null> => (dir.startsWith(repo) ? { top: repo, hasCommits: true } : null);
    const h = await launch({ git });
    await enter(h);
    expect(await postOpen(h, { path: sub })).toMatchObject({ status: 409, json: { ask: fillText(DESKTOP_TEXT.confirmTextRepo, { name: 'sub', items: '2 items', repo }) } });
    expect(h.started).toEqual([]);
  });

  it('refusals → 400 with their texts (home, Documents, <H>, a root, a file), confirm or not; nothing started', async () => {
    const docs = path.join(home, 'Documents');
    await fsp.mkdir(docs);
    await fsp.writeFile(path.join(home, 'a file'), 'x');
    const hh = path.join(home, '.halugraph');
    await fsp.mkdir(hh);
    const h = await launch();
    await enter(h);
    const cases: [unknown, string][] = [
      [{ path: home }, DESKTOP_TEXT.refusedHome],
      [{ path: home, confirm: true }, DESKTOP_TEXT.refusedHome],
      [{ path: docs }, fillText(DESKTOP_TEXT.refusedUserFolder, { path: docs })],
      [{ path: home, newFolder: 'Documents' }, fillText(DESKTOP_TEXT.refusedUserFolder, { path: docs })],
      [{ path: hh }, fillText(DESKTOP_TEXT.refusedOther, { path: hh })],
      [{ path: home, newFolder: '.halugraph' }, fillText(DESKTOP_TEXT.refusedOther, { path: hh })],
      [{ path: path.join(hh, 'deeper') }, fillText(DESKTOP_TEXT.refusedOther, { path: path.join(hh, 'deeper') })],
      [{ path: path.parse(world).root }, fillText(DESKTOP_TEXT.refusedOther, { path: path.parse(world).root })],
      [{ path: path.join(home, 'a file') }, fillText(DESKTOP_TEXT.refusedNotFolder, { path: path.join(home, 'a file') })],
    ];
    const before = await snapshot(world);
    for (const [body, error] of cases) expect(await postOpen(h, body), JSON.stringify(body)).toMatchObject({ status: 400, json: { error } });
    expect(h.started).toEqual([]);
    expect(await snapshot(world)).toEqual(before);
  });

  it('a project, or a folder inside one → that project, with no question', async () => {
    const proj = path.join(home, 'synth');
    await fsp.mkdir(path.join(proj, 'graphs', 'deep'), { recursive: true });
    await fsp.writeFile(path.join(proj, '.hlg'), 'x');
    const h = await launch();
    await enter(h);
    expect(await postOpen(h, { path: path.join(proj, 'graphs', 'deep') })).toMatchObject({ status: 200, json: { url: PROJECT_URL } });
    expect(h.started).toEqual([{ folder: proj, existed: true }]);
  });

  it('a new folder is never created before the verdict: the start gets a missing folder and creates it', async () => {
    const h = await launch();
    await enter(h);
    const before = await snapshot(world);
    expect(await postOpen(h, { path: home, newFolder: 'my synth ✨' })).toMatchObject({ status: 200, json: { url: PROJECT_URL } });
    expect(h.started).toEqual([{ folder: path.join(home, 'my synth ✨'), existed: false }]);
    expect(await snapshot(world)).toEqual(before); // the fake start creates nothing
  });

  it('an empty folder or one holding only ignorable entries → new, no question', async () => {
    const empty = path.join(home, 'empty');
    await fsp.mkdir(empty);
    await fsp.writeFile(path.join(empty, 'Thumbs.db'), 'x');
    const h = await launch();
    await enter(h);
    expect((await postOpen(h, { path: empty })).status).toBe(200);
    expect(h.started).toEqual([{ folder: empty, existed: true }]);
  });

  it('a new folder name Windows cannot store, or with a separator → 400 with the name rules text; nothing created', async () => {
    const h = await launch();
    await enter(h);
    const before = await snapshot(world);
    for (const name of ['con', 'Aux.v2', 'synth.', 'synth ', 'a/b', '..', 'a\\b', 'a:b', 'a*', 'a?', 'a|b', 'a"b', 'a<b', 'a>b', 'a\u0007', '', 'x'.repeat(256)]) {
      const r = await postOpen(h, { path: home, newFolder: name });
      expect(r.status, JSON.stringify(name)).toBe(400);
      expect(r.json.error, JSON.stringify(name)).toBe(newFolderProblem(name));
    }
    expect(h.started).toEqual([]);
    expect(await snapshot(world)).toEqual(before);
  });

  it('a new folder name that exists runs the rules on it (a non-empty one asks)', async () => {
    await fsp.mkdir(path.join(home, 'old'));
    await fsp.writeFile(path.join(home, 'old', 'x'), 'x');
    const h = await launch();
    await enter(h);
    expect((await postOpen(h, { path: home, newFolder: 'old' })).status).toBe(409);
  });

  it('malformed requests → 400', async () => {
    const h = await launch();
    await enter(h);
    const raw = (body: string) => req(h, '/start/api/open', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    for (const body of ['', 'not json', '[]', 'null', '"x"', '{}', '{"path": 42}', JSON.stringify({ path: home, newFolder: 7 }), JSON.stringify({ path: home, confirm: 'yes' }), JSON.stringify({ path: home, confirm: false })]) {
      const r = await raw(body);
      expect(r.status, body).toBe(400);
      expect(typeof r.json.error, body).toBe('string');
    }
    expect((await raw(JSON.stringify({ path: 'relative' }))).json.error).toBe(fillText(START_TEXT.notAbsolute, { path: 'relative' }));
    expect(h.started).toEqual([]);
  });

  it('200: the listener closes once the answer is flushed, and done is "opened"', async () => {
    const h = await launch();
    await enter(h);
    const r = await postOpen(h, { path: home, newFolder: 'new' });
    expect(r).toMatchObject({ status: 200, json: { url: PROJECT_URL } });
    expect(await h.page.done).toBe('opened');
    expect((await refused(h, '/start/')).code).toBe('ECONNREFUSED');
    expect(h.timer.ms).toBeNull(); // no lifetime check left
  });

  it('already running → 200 with that instance URL, done is "running"', async () => {
    const theirs = 'http://127.0.0.1:4800/';
    const h = await launch({ startProject: async () => ({ url: theirs, alreadyRunning: true }) });
    await enter(h);
    expect(await postOpen(h, { path: home, newFolder: 'p' })).toMatchObject({ status: 200, json: { url: theirs } });
    expect(await h.page.done).toBe('running');
    expect((await refused(h, '/start/')).code).toBe('ECONNREFUSED');
  });

  it('a failed start → 500 with errorTitle, the error and its hint; the page stays and a second try works', async () => {
    let fail = true;
    const started: string[] = [];
    const h = await launch({
      startProject: async (folder) => {
        started.push(folder);
        if (fail) throw Object.assign(new Error('git is not installed (or not on PATH)'), { hint: 'Install git and start halugraph again.' });
        return { url: PROJECT_URL };
      },
    });
    await enter(h);
    const r = await postOpen(h, { path: home, newFolder: 'my synth' });
    expect(r).toMatchObject({
      status: 500,
      json: { error: `${fillText(DESKTOP_TEXT.errorTitle, { name: 'my synth' })}: git is not installed (or not on PATH)`, hint: 'Install git and start halugraph again.' },
    });
    expect(h.ended()).toBeNull();
    fail = false;
    expect((await postOpen(h, { path: home, newFolder: 'my synth' })).status).toBe(200);
    expect(started).toEqual([path.join(home, 'my synth'), path.join(home, 'my synth')]);
    expect(await h.page.done).toBe('opened');
  });

  it('a second open while one is starting → 503; only one project starts', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let asked!: () => void;
    const askedP = new Promise<void>((r) => (asked = r));
    const started: string[] = [];
    const h = await launch({
      startProject: async (folder) => {
        started.push(folder);
        asked();
        await gate;
        return { url: PROJECT_URL };
      },
    });
    await enter(h);
    const first = postOpen(h, { path: home, newFolder: 'one' });
    await askedP;
    const second = await postOpen(h, { path: home, newFolder: 'two' });
    expect(second).toMatchObject({ status: 503, json: { error: START_TEXT.busy } });
    release();
    expect((await first).status).toBe(200);
    expect(started).toEqual([path.join(home, 'one')]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Lifetime (an injected clock and a timer fired by hand: order, never durations)
// ---------------------------------------------------------------------------------------------------------------

describe('the lifetime (15 minutes after the last request)', () => {
  const L = START_PAGE_LIFETIME_MS;

  it('the default is 15 minutes; checked when it would end', async () => {
    const h = await launch();
    expect(L).toBe(15 * 60 * 1000);
    expect(h.timer.ms).toBe(L);
  });

  it('still alive one millisecond before the end; at the end: done "expired" and the listener closed', async () => {
    const h = await launch();
    const t0 = h.clock.t;
    h.clock.t = t0 + L - 1;
    h.timer.fire();
    expect(h.timer.ms).toBe(1);
    expect((await req(h, '/start/')).status).toBe(404); // still answering (no cookie: not a use)
    expect(h.ended()).toBeNull();
    h.clock.t = t0 + L;
    h.timer.fire();
    expect(await h.page.done).toBe('expired');
    expect((await refused(h, '/start/')).code).toBe('ECONNREFUSED');
    expect(h.timer.ms).toBeNull();
  });

  it('a request with the cookie restarts the 15 minutes; one without does not', async () => {
    const h = await launch();
    const t0 = h.clock.t;
    h.clock.t = t0 + 60_000;
    await enter(h); // the token's use counts
    h.clock.t = t0 + 10 * 60_000;
    expect((await req(h, '/start/api/folders')).status).toBe(200);
    h.clock.t = t0 + 12 * 60_000;
    expect((await req(h, '/start/api/folders', { cookie: false })).status).toBe(404);
    h.clock.t = t0 + 15 * 60_000;
    h.timer.fire();
    expect(h.ended()).toBeNull();
    expect(h.timer.ms).toBe(10 * 60_000); // until 15 min after the request at 10 min
    h.clock.t = t0 + 25 * 60_000 - 1;
    h.timer.fire();
    expect(h.ended()).toBeNull();
    h.clock.t = t0 + 25 * 60_000;
    h.timer.fire();
    expect(await h.page.done).toBe('expired');
  });

  it('never ends while a project is starting', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let asked!: () => void;
    const askedP = new Promise<void>((r) => (asked = r));
    const h = await launch({
      startProject: async () => {
        asked();
        await gate;
        return { url: PROJECT_URL };
      },
    });
    await enter(h);
    const answer = postOpen(h, { path: home, newFolder: 'slow' });
    await askedP;
    h.clock.t += 60 * 60_000;
    h.timer.fire();
    expect(h.ended()).toBeNull();
    release();
    expect((await answer).status).toBe(200);
    expect(await h.page.done).toBe('opened');
  });

  it('a lifetimeMs option replaces the 15 minutes', async () => {
    const h = await launch({ lifetimeMs: 1000 });
    expect(h.timer.ms).toBe(1000);
    h.clock.t += 1000;
    h.timer.fire();
    expect(await h.page.done).toBe('expired');
  });

  it('close() ends it as "expired" (idempotent); an open() that throws is ignored', async () => {
    const h = await launch({
      open: () => {
        throw new Error('no browser');
      },
    });
    await h.page.close();
    await h.page.close();
    expect(await h.page.done).toBe('expired');
    expect((await refused(h, '/start/')).code).toBe('ECONNREFUSED');
  });

  it('with the default timer and clock it ends by itself (a short lifetime)', async () => {
    const page = await startStartPage({ home, halugraphHome: '', open: () => undefined, startProject: async () => ({ url: PROJECT_URL }), lifetimeMs: 20 });
    pages.push(page);
    expect(await page.done).toBe('expired');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// With the real server (project servers started in this process)
// ---------------------------------------------------------------------------------------------------------------

describe('with the real server', () => {
  const running: RunningServer[] = [];
  let gitEnv: NodeJS.ProcessEnv;
  const savedHome = process.env.HALUGRAPH_HOME;
  let base: string;
  beforeAll(async () => {
    base = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-start-real-')));
    process.env.HALUGRAPH_HOME = path.join(base, 'hlghome');
    const cfg = path.join(base, 'gitconfig');
    await fsp.writeFile(cfg, '');
    gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: base, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
    for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete gitEnv[k];
  });
  afterAll(async () => {
    await Promise.all(running.map((s) => s.close()));
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    await removeTree(base);
  });

  /** What the desktop flow passes (WP2 owns the real one): start without opening a browser; already running → its URL. */
  function startProjectWith(binary?: string) {
    return async (folder: string) => {
      try {
        const s = await startServer({ root: folder, port: 0, uiDir: null, socket: false, terminal: { enabled: false }, git: { env: gitEnv, ...(binary ? { binary } : {}) } });
        running.push(s);
        return { url: s.url };
      } catch (err) {
        if (err instanceof AlreadyRunningError) return { url: err.url, alreadyRunning: true };
        throw err;
      }
    };
  }

  it('New folder → the start creates and initializes it; a second start page on it → the running URL, "running"', async () => {
    const h = await launch({ startProject: startProjectWith() });
    await enter(h);
    const folder = path.join(home, 'my synth ✨');
    const r = await postOpen(h, { path: home, newFolder: 'my synth ✨' });
    expect(r.status).toBe(200);
    expect(await h.page.done).toBe('opened');
    expect(fs.existsSync(path.join(folder, '.hlg'))).toBe(true);
    const info = await fetch(new URL('api/project', r.json.url)).then((x) => x.json());
    expect(info.root).toBe(folder);

    const again = await launch({ startProject: startProjectWith() });
    await enter(again);
    expect(await postOpen(again, { path: folder })).toMatchObject({ status: 200, json: { url: r.json.url } });
    expect(await again.page.done).toBe('running');
  });

  it('a startup error (no git) → 500 with the hint, and the new folder was not created', async () => {
    const h = await launch({ startProject: startProjectWith(path.join(base, 'no such git')) });
    await enter(h);
    const r = await postOpen(h, { path: home, newFolder: 'never' });
    expect(r.status).toBe(500);
    expect(r.json.error).toBe(`${fillText(DESKTOP_TEXT.errorTitle, { name: 'never' })}: git is not installed (or not on PATH)`);
    expect(r.json.hint).toMatch(/Install git/);
    expect(fs.existsSync(path.join(home, 'never'))).toBe(false);
    expect(h.ended()).toBeNull();
  });
});
