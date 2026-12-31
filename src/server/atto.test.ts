/**
 * The atto programs of a project (spec §15.1): listing, reading, hostile files, live updates. Real folders, a real server.
 * Pipes, links and file modes are POSIX: Windows has no pipes in a folder and needs a right to make links (its rules are the same code).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import type { AttoFileResponse, AttoListResponse, AttoMessage } from '../shared/atto/contract';
import { AttoIndex, attoNameOf } from './atto';
import { rmrf } from './fsutil';
import { startServer, type RunningServer } from './server';

const posix = process.platform !== 'win32';
const dirs: string[] = [];
const servers: RunningServer[] = [];
const savedHome = process.env.HALUGRAPH_HOME;

async function tmp(): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-at-')));
  dirs.push(dir);
  return dir;
}
beforeAll(async () => {
  process.env.HALUGRAPH_HOME = await tmp();
});
afterAll(async () => {
  await Promise.all(servers.map((s) => s.close()));
  if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
  else process.env.HALUGRAPH_HOME = savedHome;
  await Promise.all(dirs.map((d) => rmrf(d)));
});

async function put(root: string, rel: string, content: string | Uint8Array): Promise<string> {
  const file = path.join(root, rel);
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content);
  return file;
}
const brief = (l: AttoListResponse) => l.files.map((f) => [f.name, f.refused ?? 'text']);

describe('attoNameOf', () => {
  it.each([
    ['atto/env.atto', 'env'],
    ['atto/audio/env.atto', 'audio/env'],
    ['atto/env.yml', null],
    ['atto/.atto', null],
    ['atto/.hidden.atto', null],
    ['atto/a b.atto', null],
    ['atto/../x.atto', null],
    ['atto/a/../../x.atto', null],
    ['graphs/env.atto', null],
    ['env.atto', null],
  ])('%s → %s', (rel, name) => expect(attoNameOf(rel)).toBe(name));
});

describe('AttoIndex', () => {
  it('is empty without the folder, and lists by name with a version that follows the bytes', async () => {
    const root = await tmp();
    const index = new AttoIndex(root);
    expect(await index.refresh()).toEqual({ files: [], left: 0 });
    expect(fs.existsSync(path.join(root, 'atto'))).toBe(false);

    await put(root, 'atto/b.atto', 'two');
    await put(root, 'atto/a/x.atto', 'one');
    await put(root, 'atto/a/notes.md', 'x');
    await put(root, 'atto/.git/x.atto', 'x');
    await put(root, 'atto/not a name.atto', 'x');
    const first = await index.refresh();
    expect(first).toMatchObject({ files: [{ name: 'a/x', file: 'atto/a/x.atto', bytes: 3 }, { name: 'b', bytes: 3 }], left: 1 });
    expect(first.files[0].version).toMatch(/^[0-9a-f]{16}$/);
    await put(root, 'atto/c.atto', 'one');
    expect((await index.refresh()).files.map((f) => f.version)).toEqual([first.files[0].version, first.files[1].version, first.files[0].version]);
  });

  it('emits a change only when the listing is another one, and reads a named file again although size and times are the same', async () => {
    const root = await tmp();
    const file = await put(root, 'atto/a.atto', 'one');
    const at = new Date(1_700_000_000_000);
    await fsp.utimes(file, at, at);
    const index = new AttoIndex(root);
    const changes: AttoListResponse[] = [];
    index.on('change', (l: AttoListResponse) => changes.push(l));
    await index.refresh();
    await index.refresh();
    expect(changes).toHaveLength(1);
    // A disk whose times are coarse: nothing but the bytes is different.
    const stat = vi.spyOn(fsp, 'stat').mockResolvedValue(await fsp.stat(file));
    try {
      await fsp.writeFile(file, 'two');
      await index.refresh(['atto/a.atto']);
    } finally {
      stat.mockRestore();
    }
    expect(changes).toHaveLength(2);
    expect(changes[1].files[0].version).not.toBe(changes[0].files[0].version);
  });

  it('refuses what is too large or no text, and lists it with the reason', async () => {
    const root = await tmp();
    await put(root, 'atto/large.atto', 'x'.repeat(101));
    await put(root, 'atto/full.atto', 'x'.repeat(100));
    await put(root, 'atto/nul.atto', 'a\0b');
    await put(root, 'atto/latin.atto', new Uint8Array([0x61, 0xe9, 0x62]));
    await put(root, 'atto/empty.atto', '');
    await fsp.mkdir(path.join(root, 'atto/folder.atto'));
    const index = new AttoIndex(root, { files: 10, fileBytes: 100 });
    expect(brief(await index.refresh())).toEqual([['empty', 'text'], ['full', 'text'], ['large', 'large'], ['latin', 'not-text'], ['nul', 'not-text']]);
    expect(await index.read('large')).toEqual({ name: 'large', file: 'atto/large.atto', bytes: 101, version: '', refused: 'large' });
    expect(await index.read('empty')).toMatchObject({ text: '', bytes: 0 });
  });

  it('counts the files over the limit', async () => {
    const root = await tmp();
    for (let i = 0; i < 7; i++) await put(root, `atto/f${i}.atto`, String(i));
    const l = await new AttoIndex(root, { files: 5, fileBytes: 100 }).refresh();
    expect([l.files.length, l.left]).toEqual([5, 2]);
  });

  it('a named file over the limit of the listing is told, so that a page that shows it reads it again', async () => {
    const root = await tmp();
    for (let i = 0; i < 4; i++) await put(root, `atto/f${i}.atto`, String(i));
    const index = new AttoIndex(root, { files: 2, fileBytes: 100 });
    await index.refresh();
    const changes = vi.fn();
    index.on('change', changes);
    await index.refresh();
    await index.refresh(['atto/f1.atto']);
    expect(changes).not.toHaveBeenCalled();
    await index.refresh(['atto/f3.atto']);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it.runIf(posix)('a file that becomes a link out of the project while it is opened is not read', async () => {
    const root = path.join(await tmp(), 'p');
    const file = await put(root, 'atto/a.atto', 'inside');
    const secret = await put(root, '../secret', 'outside');
    const real = fsp.open;
    const open = vi.spyOn(fsp, 'open').mockImplementation(async (...args) => {
      await fsp.rm(file);
      await fsp.symlink(secret, file);
      const handle = await real(...args);
      await fsp.rm(file);
      await fsp.writeFile(file, 'inside');
      return handle;
    });
    try {
      expect(await new AttoIndex(root).read('a')).toMatchObject({ refused: 'unreadable' });
    } finally {
      open.mockRestore();
    }
    expect(await new AttoIndex(root).read('a')).toMatchObject({ text: 'inside' });
  });

  it('never leaves the folder by a name', async () => {
    const root = await tmp();
    await put(root, 'secret.atto', 'secret');
    await put(root, 'atto/a.atto', 'a');
    const index = new AttoIndex(root);
    for (const name of ['../secret', '..', 'a/../../secret', '/etc/passwd', 'C:/x', 'a\\..\\b', '', 'a\0', 'a ']) await expect(index.read(name), name).rejects.toMatchObject({ status: 400 });
    expect(await index.read('nope')).toBeNull();
    expect(await index.read('A')).toBeNull();
  });

  it.runIf(posix)('is not held or led out by pipes, devices and links', async () => {
    const root = await tmp();
    const outside = await tmp();
    await put(outside, 'x.atto', 'outside');
    await put(root, 'inside.txt', 'inside');
    await put(root, 'atto/ok.atto', 'ok');
    const at = (name: string) => path.join(root, 'atto', name);
    execFileSync('mkfifo', [at('pipe.atto')]);
    await fsp.symlink('/dev/zero', at('zero.atto'));
    await fsp.symlink('/etc/passwd', at('passwd.atto'));
    await fsp.symlink(outside, at('folder'));
    await fsp.symlink('/etc', at('etc.atto'));
    await fsp.symlink(at('nothing'), at('gone.atto'));
    await fsp.symlink(at('loop.atto'), at('loop.atto'));
    await fsp.symlink('..', at('circle'));
    await fsp.symlink('../inside.txt', at('link.atto'));
    const index = new AttoIndex(root);
    const start = performance.now();
    expect(brief(await index.refresh())).toEqual([
      ['etc', 'unreadable'], ['gone', 'unreadable'], ['link', 'text'], ['loop', 'unreadable'], ['ok', 'text'], ['passwd', 'unreadable'], ['pipe', 'unreadable'], ['zero', 'unreadable'],
    ]);
    for (const name of ['etc', 'loop', 'passwd', 'pipe', 'zero']) expect((await index.read(name))!.text, name).toBeUndefined();
    expect((await index.read('link'))!.text).toBe('inside');
    expect(await index.read('folder/x')).toBeNull();
    expect(await index.read('circle/atto/ok')).toBeNull();
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it.runIf(posix)('does not follow atto/ itself when it is a link, and says when a file is closed to us', async () => {
    const outside = await tmp();
    await put(outside, 'x.atto', 'outside');
    const root = await tmp();
    await fsp.symlink(outside, path.join(root, 'atto'));
    expect(await new AttoIndex(root).refresh()).toEqual({ files: [], left: 0 });
    expect(await new AttoIndex(root).read('x')).toBeNull();

    if (process.getuid?.() === 0) return; // root reads everything
    const other = await tmp();
    await fsp.chmod(await put(other, 'atto/a.atto', 'a'), 0);
    expect(brief(await new AttoIndex(other).refresh())).toEqual([['a', 'unreadable']]);
  });

  it('does not read a file of 1 GB', async () => {
    const root = await tmp();
    const file = await put(root, 'atto/huge.atto', '');
    await fsp.truncate(file, 1024 ** 3); // without blocks on most disks
    const before = process.memoryUsage().rss;
    expect(await new AttoIndex(root).refresh()).toMatchObject({ files: [{ name: 'huge', bytes: 1024 ** 3, version: '', refused: 'large' }] });
    expect(process.memoryUsage().rss - before).toBeLessThan(100 * 1024 * 1024);
  });
});

describe('the server', () => {
  async function start(poll: boolean) {
    const root = path.join(await tmp(), 'p');
    const s = await startServer({ root, port: 0, uiDir: null, poll, git: { env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: await tmp() } } });
    servers.push(s);
    const got: AttoMessage[] = [];
    const ws = new WebSocket(new URL('ws', s.url.replace('http', 'ws')));
    ws.on('message', (data) => {
      const m = JSON.parse(String(data)) as { type: string };
      if (m.type === 'atto') got.push(m as AttoMessage);
    });
    await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
    const until = async (what: (names: string[]) => boolean) => {
      const end = Date.now() + 8000;
      while (!got.length || !what(got[got.length - 1].files.map((f) => f.name))) {
        if (Date.now() > end) throw new Error(`no such listing: ${JSON.stringify(got)}`);
        await new Promise((r) => setTimeout(r, 10));
      }
      return got[got.length - 1];
    };
    const get = async (p: string) => {
      const res = await fetch(new URL(p, s.url));
      return { status: res.status, json: (await res.json()) as unknown };
    };
    return { root, s, got, until, get, close: () => ws.close() };
  }

  it('answers for the listing and one file, 400 and 404 for others, and has no route that writes', async () => {
    const h = await start(false);
    expect(await h.get('/api/atto')).toEqual({ status: 200, json: { files: [], left: 0 } });
    expect(fs.existsSync(path.join(h.root, 'atto'))).toBe(false);
    await put(h.root, 'atto/a/env.atto', 'atto core 1\nunit env\n');
    expect(((await h.get('/api/atto')).json as AttoListResponse).files.map((f) => f.name)).toEqual(['a/env']);
    const one = await h.get('/api/atto/file?name=a%2Fenv');
    expect(one).toMatchObject({ status: 200, json: { name: 'a/env', file: 'atto/a/env.atto', text: 'atto core 1\nunit env\n' } });
    expect((one.json as AttoFileResponse).refused).toBeUndefined();
    for (const [query, status] of [['', 400], ['?name=', 400], ['?name=..%2F..%2Fetc', 400], ['?name=%2Fetc%2Fpasswd', 400], ['?name=a&name=b', 400], ['?name=nope', 404]] as const) {
      expect((await h.get(`/api/atto/file${query}`)).status, query).toBe(status);
    }
    for (const method of ['PUT', 'POST', 'DELETE', 'PATCH']) {
      const res = await fetch(new URL('/api/atto/file?name=a%2Fenv', h.s.url), { method, headers: { 'content-type': 'application/json' }, body: '{"text":"x"}' });
      expect(res.status, method).toBe(404);
    }
    expect(fs.readFileSync(path.join(h.root, 'atto/a/env.atto'), 'utf8')).toBe('atto core 1\nunit env\n');
    h.close();
  });

  it.each([['native events', false], ['polling', true]])('tells the page of every change on disk: %s', async (_, polling) => {
    const h = await start(polling);
    // The folder comes later than the server.
    await put(h.root, 'atto/a.atto', 'one');
    const first = await h.until((n) => n.join() === 'a');
    await fsp.writeFile(path.join(h.root, 'atto/a.atto'), 'two');
    const end = Date.now() + 8000;
    while (h.got[h.got.length - 1].files[0].version === first.files[0].version) {
      if (Date.now() > end) throw new Error('no new version');
      await new Promise((r) => setTimeout(r, 10));
    }
    const { version } = h.got[h.got.length - 1].files[0];
    await fsp.rename(path.join(h.root, 'atto/a.atto'), path.join(h.root, 'atto/b.atto'));
    expect((await h.until((n) => n.join() === 'b')).files[0].version).toBe(version);
    await fsp.rm(path.join(h.root, 'atto'), { recursive: true });
    await h.until((n) => n.length === 0);
    // Not one for a graph, and the state says that something is not saved yet.
    const count = h.got.length;
    await put(h.root, 'graphs/other.yml', 'description: x\nnodes: []\n');
    await put(h.root, 'atto/c.atto', 'x');
    await h.until((n) => n.join() === 'c');
    expect(h.got.length).toBe(count + 1);
    h.close();
  });

  // chokidar tells nothing of a write that comes right after one that it told.
  it('the last of several quick writes is always seen', async () => {
    const h = await start(false);
    const file = await put(h.root, 'atto/a.atto', 'start');
    await h.until((n) => n.includes('a'));
    const gaps = [[80, 35], [90, 20], [70, 45], [100, 30], [60, 40], [95, 45], [85, 25], [105, 35]];
    for (const [i, gap] of gaps.entries()) {
      await fsp.writeFile(file, `${i} one`);
      for (const [k, ms] of gap.entries()) {
        await new Promise((r) => setTimeout(r, ms));
        await fsp.writeFile(file, `${i} ${k} later`);
      }
      const want = (await h.get('/api/atto/file?name=a')).json as AttoFileResponse;
      const end = Date.now() + 3000;
      while (h.got[h.got.length - 1].files[0].version !== want.version) {
        if (Date.now() > end) throw new Error(`the last write of round ${i} was never told`);
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    h.close();
  }, 30_000);

  // The watcher lists a new folder and only then watches it: about every second file that comes between the two was never told.
  it('a program written right after its new folder is always seen', async () => {
    const h = await start(false);
    for (let i = 0; i < 12; i++) {
      await fsp.mkdir(path.join(h.root, `atto/f${i}`), { recursive: true });
      await fsp.writeFile(path.join(h.root, `atto/f${i}/x.txt`), '');
      await fsp.writeFile(path.join(h.root, `atto/f${i}/y.txt`), '');
      await fsp.writeFile(path.join(h.root, `atto/f${i}/a.atto`), 'x');
      await h.until((n) => n.includes(`f${i}/a`));
    }
    h.close();
  }, 30_000);

  it.runIf(posix)('a link to /etc is not watched, and the graphs still are', async () => {
    const h = await start(false);
    await fsp.mkdir(path.join(h.root, 'atto'));
    await fsp.symlink('/etc', path.join(h.root, 'atto/etc'));
    await fsp.symlink('/usr', path.join(h.root, 'atto/usr.atto'));
    await put(h.root, 'atto/a.atto', 'x');
    expect((await h.until((n) => n.includes('a'))).files.map((f) => [f.name, f.refused])).toEqual([['a', undefined], ['usr', 'unreadable']]);
    h.close();
  });
});
