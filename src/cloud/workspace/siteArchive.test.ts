import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { MAX_SITE_DEPTH, MAX_SITE_PATH_TOTAL_BYTES } from '../../shared/sitePaths';
import { removeTree } from '../../server/testSpawn';
import {
  SITE_ABORT_CHANGED,
  SiteArchiveRefused,
  planSiteArchive,
  resolveSiteBuild,
  siteArchiveHeader,
  walkSiteBuild,
  writeSiteArchive,
  type SiteArchivePlan,
} from './siteArchive';

const skipWin = process.platform === 'win32';
const LIMITS = { maxFiles: 5000, maxBytes: 100 * 1024 * 1024 };

let dir: string;
let root: string;
beforeEach(async () => {
  dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg site archive ü-')));
  root = path.join(dir, 'projects', 'my synth');
  await fsp.mkdir(root, { recursive: true });
});
afterEach(async () => {
  await removeTree(dir);
});

/** A compile record (and, for a succeeded one, its build folder with index.html unless `files` says otherwise). */
async function compile(id: string, o: { state?: string; finishedAt?: string; files?: Record<string, string | Buffer> | null } = {}): Promise<string> {
  const rec = path.join(root, 'agents', 'compiles', id);
  await fsp.mkdir(rec, { recursive: true });
  const state = o.state ?? 'succeeded';
  await fsp.writeFile(path.join(rec, 'compile.json'), JSON.stringify({ id, graph: 'main', requestedAt: '2026-10-01T10:00:00.000Z', state, ...(o.finishedAt ? { finishedAt: o.finishedAt } : {}) }));
  const build = path.join(root, 'agents', 'compiles', 'build', id);
  if (o.files !== null) {
    await fsp.mkdir(build, { recursive: true });
    for (const [name, body] of Object.entries(o.files ?? { 'index.html': `<h1>${id}</h1>` })) {
      await fsp.mkdir(path.dirname(path.join(build, name)), { recursive: true });
      await fsp.writeFile(path.join(build, name), body);
    }
  }
  return build;
}

async function refusalOf(p: Promise<unknown>): Promise<SiteArchiveRefused> {
  try {
    await p;
  } catch (e) {
    if (e instanceof SiteArchiveRefused) return e;
    throw e;
  }
  throw new Error('expected a refusal');
}

/** A trusting parser of an archive (the gateway's hostile one is siteReceive.ts). */
function parseArchive(buf: Buffer): { header: Record<string, unknown>; files: [string, Buffer][]; end: 'end' | 'abort' | 'cut' } {
  const nl = buf.indexOf(0x0a);
  const header = JSON.parse(buf.subarray(0, nl).toString('utf8')) as Record<string, unknown>;
  let at = nl + 1;
  const files: [string, Buffer][] = [];
  while (at + 2 <= buf.length) {
    const len = buf.readUInt16BE(at);
    at += 2;
    if (len === 0) return { header, files, end: at === buf.length ? 'end' : 'cut' };
    if (len === 0xffff) return { header, files, end: buf[at] === 1 && at + 1 === buf.length ? 'abort' : 'cut' };
    const p = buf.subarray(at, at + len).toString('utf8');
    at += len;
    const size = buf.readUInt32BE(at);
    at += 4;
    files.push([p, buf.subarray(at, at + size)]);
    at += size;
  }
  return { header, files, end: 'cut' };
}

async function collect(plan: SiteArchivePlan): Promise<{ outcome: string; bytes: Buffer }> {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c: Buffer) => chunks.push(c));
  const outcome = await writeSiteArchive(plan, out);
  return { outcome, bytes: Buffer.concat(chunks) };
}

describe.skipIf(skipWin)('the build to publish (spec §13.13 The snapshot copy, step 4) — cloud mode is Linux-only (spec §13)', () => {
  it('an id: its record must say succeeded, its build folder must hold index.html', async () => {
    const build = await compile('20261001-100000');
    expect(await resolveSiteBuild(root, '20261001-100000')).toEqual({ id: '20261001-100000', dir: build });
    await compile('20261001-110000', { state: 'failed' });
    for (const id of ['20261001-110000', '20261002-000000', '../x', 'latest2', '20261001-100000-1']) {
      const r = await refusalOf(resolveSiteBuild(root, id));
      expect([r.status, r.body.code], id).toEqual([404, 'no-such-build']);
    }
  });

  it('latest: the succeeded record that finished last (ties → the newer id), with no project server running', async () => {
    expect((await refusalOf(resolveSiteBuild(root, 'latest'))).body).toMatchObject({ code: 'nothing-built' });
    expect((await refusalOf(resolveSiteBuild(root, 'latest'))).status).toBe(409);
    await compile('20261001-100000', { finishedAt: '2026-10-01T12:00:00.000Z' });
    await compile('20261001-090000', { finishedAt: '2026-10-01T13:00:00.000Z' });
    await compile('20261001-120000', { state: 'failed', finishedAt: '2026-10-01T14:00:00.000Z' });
    expect((await resolveSiteBuild(root, 'latest')).id).toBe('20261001-090000');
    await compile('20261001-090000-2', { finishedAt: '2026-10-01T13:00:00.000Z' });
    expect((await resolveSiteBuild(root, 'latest')).id).toBe('20261001-090000-2');
    // a record that is no JSON, a folder that is no compile id, and a record naming another id count for nothing
    await fsp.mkdir(path.join(root, 'agents', 'compiles', '20261003-000000'), { recursive: true });
    await fsp.writeFile(path.join(root, 'agents', 'compiles', '20261003-000000', 'compile.json'), '{not json');
    await fsp.mkdir(path.join(root, 'agents', 'compiles', 'zzz'), { recursive: true });
    await fsp.writeFile(path.join(root, 'agents', 'compiles', 'zzz', 'compile.json'), JSON.stringify({ id: 'zzz', state: 'succeeded', finishedAt: '2030-01-01' }));
    await fsp.mkdir(path.join(root, 'agents', 'compiles', '20261004-000000'), { recursive: true });
    await fsp.writeFile(path.join(root, 'agents', 'compiles', '20261004-000000', 'compile.json'), JSON.stringify({ id: '20261001-100000', state: 'succeeded', finishedAt: '2030-01-01' }));
    expect((await resolveSiteBuild(root, 'latest')).id).toBe('20261001-090000-2');
  });

  it('refuses a record or a build reached through a link, a record over 1 MiB, and a build without a regular index.html', async () => {
    // compile.json a link to a succeeded record elsewhere
    const elsewhere = path.join(dir, 'elsewhere.json');
    await fsp.writeFile(elsewhere, JSON.stringify({ id: '20261001-100000', state: 'succeeded' }));
    await compile('20261001-100000');
    await fsp.rm(path.join(root, 'agents', 'compiles', '20261001-100000', 'compile.json'));
    await fsp.symlink(elsewhere, path.join(root, 'agents', 'compiles', '20261001-100000', 'compile.json'));
    expect((await refusalOf(resolveSiteBuild(root, '20261001-100000'))).body.code).toBe('no-such-build');
    // a record over 1 MiB
    await compile('20261001-110000');
    await fsp.writeFile(path.join(root, 'agents', 'compiles', '20261001-110000', 'compile.json'), JSON.stringify({ id: '20261001-110000', state: 'succeeded', pad: 'x'.repeat(1024 * 1024) }));
    expect((await refusalOf(resolveSiteBuild(root, '20261001-110000'))).body.code).toBe('no-such-build');
    // the build folder a link (inside the project, outside it)
    await compile('20261001-120000', { files: null });
    const outside = path.join(dir, 'outside');
    await fsp.mkdir(outside);
    await fsp.writeFile(path.join(outside, 'index.html'), 'secret');
    await fsp.mkdir(path.join(root, 'agents', 'compiles', 'build'), { recursive: true });
    await fsp.symlink(outside, path.join(root, 'agents', 'compiles', 'build', '20261001-120000'));
    expect((await refusalOf(resolveSiteBuild(root, '20261001-120000'))).body.code).toBe('no-such-build');
    await compile('20261001-130000', { files: null });
    await fsp.symlink(path.join(root, 'agents', 'compiles', 'build', '20261001-100000'), path.join(root, 'agents', 'compiles', 'build', '20261001-130000'));
    expect((await refusalOf(resolveSiteBuild(root, '20261001-130000'))).body.code).toBe('no-such-build');
    // index.html missing, a folder, a link
    await compile('20261001-140000', { files: { 'other.html': 'x' } });
    await compile('20261001-150000', { files: { 'index.html/x': 'x' } });
    const b = await compile('20261001-160000', { files: { 'real.html': 'x' } });
    await fsp.symlink('real.html', path.join(b, 'index.html'));
    for (const id of ['20261001-140000', '20261001-150000', '20261001-160000']) expect((await refusalOf(resolveSiteBuild(root, id))).body.code, id).toBe('no-such-build');
  });

  it('refuses agents/compiles/build reached through a link', async () => {
    await compile('20261001-100000', { files: null });
    const elsewhere = path.join(dir, 'builds');
    await fsp.mkdir(path.join(elsewhere, '20261001-100000'), { recursive: true });
    await fsp.writeFile(path.join(elsewhere, '20261001-100000', 'index.html'), 'x');
    await fsp.symlink(elsewhere, path.join(root, 'agents', 'compiles', 'build'));
    expect((await refusalOf(resolveSiteBuild(root, '20261001-100000'))).body.code).toBe('no-such-build');
  });
});

describe.skipIf(skipWin)('pass 1: the walk (spec §13.13 step 5) — cloud mode is Linux-only (spec §13)', () => {
  it('keeps regular files in byte order per folder, skips and counts dot names without entering them', async () => {
    const build = await compile('20261001-100000', {
      files: { 'index.html': 'i', 'b.js': 'bb', 'B.css': 'c', 'assets/app.js': 'app', 'assets/zz/deep.txt': 'd', 'ü.txt': 'u', '.env': 'secret', '.git/config': 'x' },
    });
    // a dot folder holding a link and a FIFO is never entered
    await fsp.symlink('/etc/passwd', path.join(build, '.git', 'link'));
    const w = await walkSiteBuild(build, LIMITS);
    expect(w.files.map((f) => f.path)).toEqual(['B.css', 'b.js', 'index.html', 'ü.txt', 'assets/app.js', 'assets/zz/deep.txt']);
    expect(w.skipped).toBe(2);
    expect(w.bytes).toBe(1 + 2 + 1 + 3 + 1 + 1);
    expect(w.pathBytes).toBe(w.files.reduce((n, f) => n + Buffer.byteLength(f.path), 0));
    expect(w.files.find((f) => f.path === 'ü.txt')!.pathBytes).toEqual(Buffer.from('ü.txt'));
  });

  it.each([
    ['a link inside the build', async (b: string) => fsp.symlink('index.html', path.join(b, 'alias.html')), 'symlink', 'alias.html'],
    ['a link out of the project', async (b: string) => fsp.symlink(path.join(dir, 'secret'), path.join(b, 'assets', 'secret')), 'symlink', 'assets/secret'],
    ['a link inside the project, outside the build', async (b: string) => fsp.symlink(path.join(root, 'graphs'), path.join(b, 'g')), 'symlink', 'g'],
    ['a linked folder', async (b: string) => fsp.symlink(path.join(b, 'assets'), path.join(b, 'more')), 'symlink', 'more'],
    ['a hard link', async (b: string) => fsp.link(path.join(b, 'index.html'), path.join(b, 'copy.html')), 'hard-link', 'copy.html'],
    ['a FIFO', async (b: string) => void execFileSync('mkfifo', [path.join(b, 'assets', 'pipe')]), 'special', 'assets/pipe'],
    ['a control character in a name', async (b: string) => fsp.writeFile(path.join(b, 'a\u0007b.txt'), 'x'), 'control', 'a\\u{0007}b.txt'],
    ['a bidi control in a folder name', async (b: string) => fsp.mkdir(path.join(b, 'x‮y')), 'format', 'x\\u{202E}y'],
    ['a backslash', async (b: string) => fsp.writeFile(path.join(b, 'a\\b'), 'x'), 'backslash', 'a\\b'],
  ])('refuses %s (422 refused-content, naming the path)', async (_name, plant, rule, shown) => {
    const build = await compile('20261001-100000', { files: { 'index.html': 'i', 'assets/app.js': 'a' } });
    await fsp.writeFile(path.join(dir, 'secret'), 's');
    await fsp.mkdir(path.join(root, 'graphs'), { recursive: true });
    await plant(build);
    const r = await refusalOf(walkSiteBuild(build, LIMITS));
    expect(r.status).toBe(422);
    expect(r.body).toMatchObject({ code: 'refused-content', rule, path: shown });
    expect(r.body.error).toContain(shown);
  });

  it('refuses a name that is not UTF-8, sending it escaped', async () => {
    const build = await compile('20261001-100000', { files: { 'index.html': 'i' } });
    await fsp.mkdir(path.join(build, 'assets'));
    fs.writeFileSync(Buffer.concat([Buffer.from(`${build}/assets/bad`), Buffer.from([0xff, 0xfe]), Buffer.from('.png')]), 'x');
    const r = await refusalOf(walkSiteBuild(build, LIMITS));
    expect(r.body).toMatchObject({ code: 'refused-content', rule: 'not-utf8', path: 'assets/bad\\xFF\\xFE.png' });
  });

  it('refuses names that differ only in letter case or Unicode form, and a file named like a folder', async () => {
    for (const [files, rule] of [
      [{ 'index.html': 'i', 'A.png': 'a', 'a.png': 'b' }, 'case'],
      [{ 'index.html': 'i', 'café.txt': 'a', 'café.txt': 'b' }, 'case'],
      [{ 'index.html': 'i', 'Docs/x.txt': 'a', 'docs/X.txt': 'b' }, 'case'],
    ] as const) {
      await removeTree(path.join(root, 'agents'));
      const build = await compile('20261001-100000', { files });
      const r = await refusalOf(walkSiteBuild(build, LIMITS));
      expect(r.body, JSON.stringify(files)).toMatchObject({ code: 'refused-content', rule });
      expect(r.body.other).toBeDefined();
    }
    await removeTree(path.join(root, 'agents'));
    const build = await compile('20261001-100000', { files: { 'index.html': 'i', 'DOCS': 'file', 'docs/a.txt': 'a' } });
    expect((await refusalOf(walkSiteBuild(build, LIMITS))).body).toMatchObject({ rule: 'file-folder' });
  });

  it('refuses a folder 32 levels deep (nothing in it could be published) and accepts 31', async () => {
    const segs = (n: number) => Array.from({ length: n }, (_, i) => `d${i}`).join('/');
    let build = await compile('20261001-100000', { files: { 'index.html': 'i', [`${segs(MAX_SITE_DEPTH - 1)}/f.txt`]: 'x' } });
    const ok = await walkSiteBuild(build, LIMITS);
    expect(ok.files.at(-1)!.path.split('/')).toHaveLength(MAX_SITE_DEPTH);
    await removeTree(path.join(root, 'agents'));
    build = await compile('20261001-100000', { files: { 'index.html': 'i', [`${segs(MAX_SITE_DEPTH)}/f.txt`]: 'x' } });
    expect((await refusalOf(walkSiteBuild(build, LIMITS))).body).toMatchObject({ code: 'refused-content', rule: 'depth', path: segs(MAX_SITE_DEPTH) });
  });

  it('refuses a build over the limits with whole numbers (413 too-large), before any byte', async () => {
    const files: Record<string, string> = { 'index.html': 'i' };
    for (let i = 0; i < 9; i++) files[`f${i}.txt`] = 'x'.repeat(100);
    const build = await compile('20261001-100000', { files });
    let r = await refusalOf(walkSiteBuild(build, { maxFiles: 5, maxBytes: 1e6 }));
    expect([r.status, r.body]).toEqual([413, expect.objectContaining({ code: 'too-large', rule: 'files', count: 10, limit: 5 })]);
    expect(r.body.error).toBe('the build has 10 files (the most is 5)');
    r = await refusalOf(walkSiteBuild(build, { maxFiles: 100, maxBytes: 500 }));
    expect(r.body).toMatchObject({ code: 'too-large', rule: 'bytes', bytes: 901, limit: 500 });
    // entries: folders and skipped names count
    for (let i = 0; i < 12; i++) await fsp.writeFile(path.join(build, `.hidden${i}`), 'h');
    r = await refusalOf(walkSiteBuild(build, { maxFiles: 10, maxBytes: 1e6 }));
    expect(r.body).toMatchObject({ code: 'too-large', rule: 'entries', limit: 20 });
  });

  it('refuses more than 2 MiB of path bytes', async () => {
    const seg = (c: string) => c.repeat(250);
    const deep = `${seg('a')}/${seg('b')}/${seg('c')}`;
    const build = await compile('20261001-100000', { files: { 'index.html': 'i' } });
    await fsp.mkdir(path.join(build, deep), { recursive: true });
    const n = Math.ceil(MAX_SITE_PATH_TOTAL_BYTES / 995) + 1;
    for (let i = 0; i < n; i++) fs.writeFileSync(path.join(build, deep, `${String(i).padStart(6, '0')}${'z'.repeat(236)}`), '');
    const r = await refusalOf(walkSiteBuild(build, { maxFiles: 5000, maxBytes: 1e6 }));
    expect(r.body).toMatchObject({ code: 'too-large', rule: 'path-bytes', limit: MAX_SITE_PATH_TOTAL_BYTES });
    expect(r.body.bytes).toBeGreaterThan(MAX_SITE_PATH_TOTAL_BYTES);
  });

  it('stops when the signal aborts', async () => {
    const build = await compile('20261001-100000');
    const ac = new AbortController();
    ac.abort();
    await expect(walkSiteBuild(build, LIMITS, ac.signal)).rejects.toThrow(/stopped/);
  });
});

describe.skipIf(skipWin)('pass 2: the stream (spec §13.13 step 6, Wire format) — cloud mode is Linux-only (spec §13)', () => {
  it('writes the header, every file with its exact bytes, and the end marker', async () => {
    const big = Buffer.alloc(300_000, 7);
    await compile('20261001-100000', { files: { 'index.html': '<h1>✨</h1>', 'assets/big.bin': big, 'empty.txt': '', '.hidden': 'x' } });
    const plan = await planSiteArchive(root, { compile: 'latest', ...LIMITS });
    const { outcome, bytes } = await collect(plan);
    expect(outcome).toBe('end');
    const a = parseArchive(bytes);
    expect(a.end).toBe('end');
    expect(a.header).toEqual({ v: 1, compile: '20261001-100000', files: 3, bytes: big.length + Buffer.byteLength('<h1>✨</h1>'), pathBytes: 'empty.txt'.length + 'index.html'.length + 'assets/big.bin'.length, skipped: 1 });
    expect(Object.keys(a.header)).toEqual(['v', 'compile', 'files', 'bytes', 'pathBytes', 'skipped']);
    expect(a.files.map(([p]) => p)).toEqual(['empty.txt', 'index.html', 'assets/big.bin']);
    expect(a.files[2][1].equals(big)).toBe(true);
    expect(a.files[1][1].toString()).toBe('<h1>✨</h1>');
    expect(siteArchiveHeader(plan).length).toBeLessThanOrEqual(4096);
  });

  it('(tracked prompts, spec §13.13) never holds the stored conversation', async () => {
    await compile('20261001-100000');
    await fsp.mkdir(path.join(root, 'agents', 'conversation'), { recursive: true });
    await fsp.writeFile(path.join(root, 'agents', 'conversation', '20261229-101112-0a1b2c3d.md'), 'marker-4711');
    const { outcome, bytes } = await collect(await planSiteArchive(root, { compile: 'latest', ...LIMITS }));
    expect(outcome).toBe('end');
    expect(parseArchive(bytes).files.map(([p]) => p)).toEqual(['index.html']);
    expect(bytes.includes('marker-4711')).toBe(false);
    expect(bytes.includes('conversation')).toBe(false);
  });

  it('a file that changed before its frame → the abort frame (changed), then the end', async () => {
    const build = await compile('20261001-100000', { files: { 'index.html': 'i', 'z.txt': 'old' } });
    const plan = await planSiteArchive(root, { compile: '20261001-100000', ...LIMITS });
    await fsp.writeFile(path.join(build, 'z.txt'), 'longer now');
    const { outcome, bytes } = await collect(plan);
    expect(outcome).toBe('changed');
    expect(bytes.subarray(-3).equals(SITE_ABORT_CHANGED)).toBe(true);
    expect(parseArchive(bytes)).toMatchObject({ end: 'abort', files: [['index.html', expect.anything()]] });
    // replaced by another file of the same size (a new inode)
    await fsp.writeFile(path.join(build, 'z.txt'), 'old');
    const again = await planSiteArchive(root, { compile: '20261001-100000', ...LIMITS });
    // (made before the old one goes, so the file system cannot hand out the same inode number again)
    await fsp.writeFile(path.join(build, 'z.new'), 'new');
    await fsp.rename(path.join(build, 'z.new'), path.join(build, 'z.txt'));
    expect((await collect(again)).outcome).toBe('changed');
    // replaced by a link
    await fsp.rm(path.join(build, 'z.txt'));
    await fsp.symlink('index.html', path.join(build, 'z.txt'));
    expect((await collect(again)).outcome).toBe('changed');
  });

  it('a file that changed while it was read → the abort frame after its body; one that shrank → a destroyed response', async () => {
    const build = await compile('20261001-100000', { files: { 'index.html': 'i', 'z.bin': Buffer.alloc(200_000, 1) } });
    const plan = await planSiteArchive(root, { compile: '20261001-100000', ...LIMITS });
    const target = path.join(build, 'z.bin');
    /** A destination that runs `onFrame` when the frame of z.bin goes out (the file is open by then). */
    const trap = (onFrame: () => void) => {
      const chunks: Buffer[] = [];
      let fired = false;
      const out = new Writable({
        write(c: Buffer, _e, cb) {
          chunks.push(c);
          if (!fired && c.includes(Buffer.from('z.bin'))) {
            fired = true;
            onFrame();
          }
          cb();
        },
      });
      return { out, chunks };
    };
    const grow = trap(() => fs.appendFileSync(target, 'more'));
    expect(await writeSiteArchive(plan, grow.out)).toBe('changed');
    expect(Buffer.concat(grow.chunks).subarray(-3).equals(SITE_ABORT_CHANGED)).toBe(true);
    fs.writeFileSync(target, Buffer.alloc(200_000, 1));
    const plan2 = await planSiteArchive(root, { compile: '20261001-100000', ...LIMITS });
    const shrink = trap(() => fs.truncateSync(target, 0));
    expect(await writeSiteArchive(plan2, shrink.out)).toBe('truncated');
    expect(shrink.out.destroyed).toBe(true);
    expect(parseArchive(Buffer.concat(shrink.chunks)).end).toBe('cut');
  });

  it('honours backpressure and stops when the reader goes away', async () => {
    const big = Buffer.alloc(3 * 1024 * 1024, 9);
    await compile('20261001-100000', { files: { 'index.html': 'i', 'a.bin': big, 'b.bin': big } });
    const plan = await planSiteArchive(root, { compile: '20261001-100000', ...LIMITS });
    // a slow reader with a small buffer still gets every byte
    const chunks: Buffer[] = [];
    const slow = new Writable({
      highWaterMark: 16 * 1024,
      write(c: Buffer, _e, cb) {
        chunks.push(c);
        setImmediate(cb);
      },
    });
    expect(await writeSiteArchive(plan, slow)).toBe('end');
    const a = parseArchive(Buffer.concat(chunks));
    expect(a.files.map(([p, b]) => [p, b.length])).toEqual([['a.bin', big.length], ['b.bin', big.length], ['index.html', 1]]);
    // a reader that goes away after 1 MB
    let seen = 0;
    const leaving = new Writable({
      highWaterMark: 16 * 1024,
      write(c: Buffer, _e, cb) {
        seen += c.length;
        if (seen > 1024 * 1024) leaving.destroy();
        setImmediate(cb);
      },
    });
    expect(await writeSiteArchive(plan, leaving)).toBe('gone');
    expect(seen).toBeLessThan(2 * 1024 * 1024);
    // an aborted signal stops it too
    const ac = new AbortController();
    ac.abort();
    expect(await writeSiteArchive(plan, new PassThrough(), ac.signal)).toBe('gone');
  });

  it('writes nothing into the home (the project and its build are unchanged)', async () => {
    await compile('20261001-100000', { files: { 'index.html': 'i', 'a/b.txt': 'b' } });
    const snapshot = async () => {
      const out: string[] = [];
      const walk = async (d: string): Promise<void> => {
        for (const e of await fsp.readdir(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          const st = await fsp.lstat(p);
          out.push(`${path.relative(dir, p)} ${st.size} ${st.mtimeMs} ${st.mode}`);
          if (e.isDirectory()) await walk(p);
        }
      };
      await walk(dir);
      return out.sort();
    };
    const before = await snapshot();
    await collect(await planSiteArchive(root, { compile: 'latest', ...LIMITS }));
    expect(await snapshot()).toEqual(before);
  });
});
