import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { makeRng } from '../../shared/testHelpers';
import { MAX_SITE_PATH_TOTAL_BYTES, siteRefusalText } from '../../shared/sitePaths';
import type { SiteStaging } from '../contracts';
import { manualClock } from '../testing/serviceFakes';
import { createSupervisorClient, SiteArchiveFailure, SupervisorError } from '../workspace/client';
import { fakeSites } from './fakeSites';
import { KEY, siteArchiveBytes, startFakeSupervisor, type ArchiveFile, type ArchiveSpec, type FakeSupervisor } from './serverTestKit';
import { receiveSite, type SiteReceiveOptions, type SiteReceiveResult } from './siteReceive';

const skipWin = process.platform === 'win32';
const PREVIEW_ID = 'abcdefghijklmnop';
const LIMITS = { maxFiles: 100, maxBytes: 10 * 1024 * 1024 };

/** A staging that keeps what it gets (in arrival order). */
function memoryStaging(): Pick<SiteStaging, 'add'> & { files: [string, Buffer][] } {
  const files: [string, Buffer][] = [];
  return {
    files,
    async add(p, size, body) {
      const chunks: Buffer[] = [];
      for await (const c of body) chunks.push(Buffer.from(c));
      const b = Buffer.concat(chunks);
      if (b.length !== size) throw new Error('size');
      files.push([p, b]);
    },
  };
}

/** Readable of `bytes` in pieces cut at `cuts`. */
function chunked(bytes: Buffer, cuts: number[] = []): Readable {
  const parts: Buffer[] = [];
  let at = 0;
  for (const c of [...cuts, bytes.length]) {
    if (c <= at || c > bytes.length) continue;
    parts.push(bytes.subarray(at, c));
    at = c;
  }
  return Readable.from(parts, { objectMode: false });
}

async function receive(a: ArchiveSpec | Buffer, o: Partial<SiteReceiveOptions> & { cuts?: number[] } = {}): Promise<SiteReceiveResult & { staged: [string, Buffer][] }> {
  const staging = memoryStaging();
  const bytes = Buffer.isBuffer(a) ? a : siteArchiveBytes(a);
  const r = await receiveSite({ body: chunked(bytes, o.cuts), staging, requested: 'latest', ...LIMITS, previewDomain: 'preview.test', previewIds: [PREVIEW_ID], ...o });
  return { ...r, staged: staging.files };
}

const site: ArchiveFile[] = [
  ['index.html', '<h1>neon</h1>'],
  ['assets/app.js', 'go()'],
  ['ü/x.txt', ''],
];

describe.skipIf(skipWin)('the receiver (spec §13.13 The gateway\'s receiver) — cloud mode is Linux-only (spec §13)', () => {
  it('accepts an honest archive: every file to the staging in arrival order, the header back, progress on the way', async () => {
    const progress: number[] = [];
    const r = await receive({ files: site, skipped: 3 }, { onProgress: (p) => progress.push(p.files), cuts: [5, 30, 31, 40] });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.header).toEqual({ v: 1, compile: '20261001-100000', files: 3, bytes: 17, pathBytes: 'index.html'.length + 'assets/app.js'.length + Buffer.byteLength('ü/x.txt'), skipped: 3 });
    expect(r.staged.map(([p, b]) => [p, b.toString()])).toEqual([
      ['index.html', '<h1>neon</h1>'],
      ['assets/app.js', 'go()'],
      ['ü/x.txt', ''],
    ]);
    expect(progress.at(-1)).toBe(3);
  });

  it('a requested id must be the header\'s compile', async () => {
    expect((await receive({ files: site }, { requested: '20261001-100000' })).ok).toBe(true);
    const r = await receive({ files: site }, { requested: '20261002-100000' });
    expect(r).toMatchObject({ ok: false, code: 'refused-content', refusal: { rule: 'header' } });
  });

  it.each<[string, ArchiveSpec]>([
    ['an extra key', { files: site, header: { extra: 1 } }],
    ['a missing key', { files: site, header: { skipped: undefined } }],
    ['v 2', { files: site, header: { v: 2 } }],
    ['no compile id', { files: site, header: { compile: '../x' } }],
    ['0 files', { files: site, header: { files: 0 } }],
    ['more files than max_site_files', { files: site, header: { files: 101 } }],
    ['more bytes than max_site_mb', { files: site, header: { bytes: 10 * 1024 * 1024 + 1 } }],
    ['pathBytes over 2 MiB', { files: site, header: { pathBytes: MAX_SITE_PATH_TOTAL_BYTES + 1 } }],
    ['pathBytes 0', { files: site, header: { pathBytes: 0 } }],
    ['skipped over 10⁶', { files: site, header: { skipped: 1_000_001 } }],
    ['a fraction', { files: site, header: { bytes: 16.5 } }],
    ['a string count', { files: site, header: { files: '3' } }],
    ['not JSON', { files: site, rawHeader: '{v:1}' }],
    ['a JSON list', { files: site, rawHeader: '[1]' }],
    ['invalid UTF-8', { files: site, rawHeader: Buffer.from([0x7b, 0xff, 0x7d]) }],
    ['over 4 KiB', { files: site, rawHeader: `{"v":1,"pad":"${'x'.repeat(4100)}"}` }],
  ])('refuses a header with %s', async (_name, a) => {
    const r = await receive(a);
    expect(r).toMatchObject({ ok: false, code: 'refused-content', refusal: { code: 'refused-content', rule: 'header' } });
    expect(r.staged).toEqual([]);
  });

  it.each<[string, ArchiveSpec, string]>([
    ['more files than declared', { files: site, header: { files: 2 } }, 'declared'],
    ['fewer files than declared', { files: site, header: { files: 4 } }, 'declared'],
    ['fewer bytes than declared', { files: site, header: { bytes: 18 } }, 'declared'],
    ['a size beyond the declared bytes', { files: site, header: { bytes: 5 } }, 'declared'],
    ['more path bytes than declared', { files: site, header: { pathBytes: 10 } }, 'declared'],
    ['fewer path bytes than declared', { files: site, header: { pathBytes: 100 } }, 'declared'],
    ['bytes after the end marker', { files: site, trailing: Buffer.from('x') }, 'trailing'],
    ['bytes after the abort frame', { files: site, end: 'abort', trailing: Buffer.from('x') }, 'trailing'],
    ['an unknown abort reason', { files: site, end: 'abort', abortReason: 2 }, 'abort'],
    ['a path length of 1025', { files: site, pathLength: 1025 }, 'path-length'],
    ['a path length of 65534', { files: site, pathLength: 65534 }, 'path-length'],
    ['a path length of 0 before any file', { files: site, pathLength: 0 }, 'declared'],
    ['a path that is not UTF-8', { files: [...site, [Buffer.from([0x61, 0xff, 0x2e, 0x6a, 0x73]), 'x']] }, 'not-utf8'],
    ['a dot-dot path', { files: [...site, ['a/../b.js', 'x']] }, 'dot'],
    ['an absolute path', { files: [...site, ['/etc/passwd', 'x']] }, 'empty-segment'],
    ['a hidden name', { files: [...site, ['.env', 'x']] }, 'dot'],
    ['a backslash', { files: [...site, ['a\\..\\b', 'x']] }, 'backslash'],
    ['a bidi control', { files: [...site, ['evil‮gnp.js', 'x']] }, 'format'],
    ['a control character', { files: [...site, ['a\u0000b', 'x']] }, 'control'],
    ['the same path twice', { files: [...site, ['assets/app.js', 'x']] }, 'duplicate'],
    ['two paths that differ in letter case', { files: [...site, ['Assets/App.js', 'x']] }, 'case'],
    ['NFC and NFD forms of one name', { files: [...site, ['café.txt', 'a'], ['café.txt', 'b']] }, 'case'],
    ['a file named like a folder', { files: [...site, ['assets', 'x']] }, 'file-folder'],
    ['no index.html', { files: site.slice(1) }, 'no-index'],
  ])('refuses %s (refused-content)', async (_name, a, rule) => {
    const r = await receive(a);
    expect(r).toMatchObject({ ok: false, code: 'refused-content', refusal: { rule } });
  });

  it('names a refused path only escaped (a hostile name never reaches a sentence raw)', async () => {
    const r = await receive({ files: [...site, [Buffer.concat([Buffer.from('x‮'), Buffer.from([0xff])]), 'x']] });
    expect(r.ok).toBe(false);
    if (r.ok || !('refusal' in r)) return;
    expect(r.refusal.path).toBe('x\\u{202E}\\xFF');
    const text = siteRefusalText(r.refusal);
    expect(text).not.toMatch(/[‮\u0000-\u001f]/);
  });

  it('a path length of 65535 is an abort frame; reason 1 → changed (and nothing after it)', async () => {
    expect(await receive({ files: site, end: 'abort' })).toMatchObject({ ok: false, code: 'changed' });
    // a 65535 in place of a file: its next byte is the reason, and the rest of the file is trailing
    expect(await receive({ files: site, pathLength: 0xffff })).toMatchObject({ ok: false, code: 'refused-content', refusal: { rule: 'trailing' } });
  });

  it('an early end is interrupted: inside the header, between files, inside a path, a file head or a body, without the end marker', async () => {
    const whole = siteArchiveBytes({ files: site });
    const nl = whole.indexOf(0x0a);
    for (const cutAt of [0, 5, nl + 1, nl + 2, nl + 6, nl + 2 + 10 + 2, nl + 2 + 10 + 4 + 5, whole.length - 2, whole.length - 1]) {
      const r = await receive(whole.subarray(0, cutAt));
      expect(r, `cut at ${cutAt}`).toMatchObject({ ok: false, code: 'interrupted' });
    }
    // a size that promises one more byte than follows
    expect(await receive({ files: [['index.html', 'x']], header: { bytes: 2 }, sizeDelta: 1, end: 'none' })).toMatchObject({ ok: false, code: 'interrupted' });
  });

  it('a stream that is reset is interrupted', async () => {
    const whole = siteArchiveBytes({ files: site });
    const body = new Readable({ read() {} });
    body.push(whole.subarray(0, 40));
    setTimeout(() => body.destroy(new Error('ECONNRESET')), 10);
    const r = await receiveSite({ body, staging: memoryStaging(), requested: 'latest', ...LIMITS, previewDomain: 'preview.test', previewIds: [] });
    expect(r).toMatchObject({ ok: false, code: 'interrupted' });
  });

  it('the client\'s byte limit is a format violation (declared)', async () => {
    const body = new Readable({ read() {} });
    body.push(siteArchiveBytes({ files: site }).subarray(0, 30));
    setTimeout(() => body.destroy(new SupervisorError(502, 'the workspace sent more than 9 bytes', 'too-large')), 10);
    const r = await receiveSite({ body, staging: memoryStaging(), requested: 'latest', ...LIMITS, previewDomain: 'preview.test', previewIds: [] });
    expect(r).toMatchObject({ ok: false, code: 'refused-content', refusal: { rule: 'declared' } });
  });

  it('finds the private preview address in a body, also split across chunks, and names the file', async () => {
    const page = `<a href="https://${PREVIEW_ID}.preview.test/preview/latest/">me</a>`;
    const files: ArchiveFile[] = [['index.html', 'i'], ['about.html', page]];
    const whole = siteArchiveBytes({ files });
    const start = whole.indexOf(Buffer.from(PREVIEW_ID));
    for (const split of [0, start + 3, start + 16, start + 17, start + 20, start + 28]) {
      const r = await receive(whole, { cuts: split ? [split] : [] });
      expect(r, `split at ${split}`).toMatchObject({ ok: false, code: 'preview-link', refusal: { code: 'preview-link', rule: 'preview-address', path: 'about.html', other: `${PREVIEW_ID}.preview.test` } });
    }
    // byte by byte
    const drip = await receive(whole, { cuts: Array.from({ length: whole.length }, (_, i) => i + 1) });
    expect(drip).toMatchObject({ ok: false, code: 'preview-link' });
    // another id, another domain, upper case (an accident guard only), the domain without an id: published
    for (const body of [`https://zzzzzzzzzzzzzzzz.preview.test/`, `https://${PREVIEW_ID}.other.test/`, `https://${PREVIEW_ID.toUpperCase()}.PREVIEW.TEST/`, '.preview.test', `${PREVIEW_ID}preview.test`]) {
      expect((await receive({ files: [['index.html', body]] })).ok, body).toBe(true);
    }
    // no ids (a user without projects) → no scan
    expect((await receive({ files }, { previewIds: [] })).ok).toBe(true);
  });

  it('seeded (seed 1309): the scan finds exactly what a search of the whole body finds, however the body is cut', async () => {
    const seed = 1309;
    const rng = makeRng(seed);
    const other = 'qrstuvwxyzabcdef';
    for (let round = 0; round < 150; round++) {
      // short runs of the needle's own letters, so near-misses are common
      const parts: string[] = [];
      while (parts.join('').length < 40 + rng.int(300)) {
        const r = rng.int(10);
        parts.push(r === 0 ? `${PREVIEW_ID}.preview.test` : r === 1 ? `${other}.preview.test` : r === 2 ? '.preview.tes' : r === 3 ? PREVIEW_ID.slice(rng.int(16)) : rng.pick(['.', 'p', 'review', '.test', 'x', '/']));
      }
      const page = parts.join('');
      const want = page.includes(`${PREVIEW_ID}.preview.test`);
      const whole = siteArchiveBytes({ files: [['index.html', page]] });
      const cuts: number[] = [];
      for (let at = 0; at < whole.length; at += 1 + rng.int(rng.chance(0.3) ? 4 : 40)) cuts.push(at);
      const r = await receive(whole, { cuts });
      expect(r.ok ? 'ok' : r.code, `seed ${seed}, round ${round}: ${JSON.stringify(page)} cut at ${cuts.join(',')}`).toBe(want ? 'preview-link' : 'ok');
    }
  });

  it('times out on a drip slower than the deadline, and on a stall (15 s idle, scaled down)', async () => {
    const t0 = Date.now();
    const sup = await startFakeSupervisor();
    try {
      const client = createSupervisorClient({ host: '127.0.0.1', port: sup.port, key: KEY });
      const bytes = siteArchiveBytes({ files: [['index.html', 'x'.repeat(200)]] });
      // a byte every 20 ms: never idle for 200 ms, but the whole archive takes far longer than 300 ms
      sup.siteArchive = { kind: 'archive', bytes, chunks: Array.from({ length: bytes.length }, (_, i) => i + 1), dripMs: 20 };
      const drip = await receiveSite({ body: await client.siteArchive!('neon', { compile: 'latest', ...LIMITS }, new AbortController().signal), staging: memoryStaging(), requested: 'latest', ...LIMITS, previewDomain: 'preview.test', previewIds: [], timing: { baseMs: 300, idleMs: 200, bytesPerSec: 1e9 } });
      expect(drip).toEqual({ ok: false, code: 'timeout' });
      // a stall after the header
      sup.siteArchive = { kind: 'archive', bytes: bytes.subarray(0, 60), hang: true };
      const stall = await receiveSite({ body: await client.siteArchive!('neon', { compile: 'latest', ...LIMITS }, new AbortController().signal), staging: memoryStaging(), requested: 'latest', ...LIMITS, previewDomain: 'preview.test', previewIds: [], timing: { baseMs: 5000, idleMs: 150, bytesPerSec: 1e9 } });
      expect(stall).toEqual({ ok: false, code: 'timeout' });
      expect(Date.now() - t0).toBeLessThan(4000);
      // the request was destroyed: the supervisor saw the client go
      await vi.waitFor(() => expect(sup.closed.length).toBeGreaterThanOrEqual(2));
    } finally {
      await sup.close();
    }
  });

  it('the deadline grows with the declared bytes (60 s + B ÷ 1 MiB/s, at most 20 min)', async () => {
    // declared 1 MB at 10 MB/s gets 100 ms on top of a 100 ms base: a 150 ms archive passes, a 500 ms one does not
    const body = (ms: number) => {
      const bytes = siteArchiveBytes({ files: [['index.html', Buffer.alloc(1024 * 1024)]] });
      const r = new Readable({ read() {} });
      r.push(bytes.subarray(0, 100));
      setTimeout(() => {
        r.push(bytes.subarray(100));
        r.push(null);
      }, ms);
      return r;
    };
    const timing = { baseMs: 100, bytesPerSec: 10 * 1024 * 1024, idleMs: 5000, maxMs: 60_000 };
    expect((await receiveSite({ body: body(150), staging: memoryStaging(), requested: 'latest', ...LIMITS, previewDomain: 'p.test', previewIds: [], timing })).ok).toBe(true);
    expect(await receiveSite({ body: body(500), staging: memoryStaging(), requested: 'latest', ...LIMITS, previewDomain: 'p.test', previewIds: [], timing })).toEqual({ ok: false, code: 'timeout' });
    // maxMs caps it
    expect(await receiveSite({ body: body(300), staging: memoryStaging(), requested: 'latest', ...LIMITS, previewDomain: 'p.test', previewIds: [], timing: { ...timing, baseMs: 100, bytesPerSec: 1, maxMs: 200 } })).toEqual({ ok: false, code: 'timeout' });
  });

  it('the whole-archive deadline counts from the archive request (`since`), not from the header line: a late header buys no time', async () => {
    // declared 1 MB at 10 MB/s: 100 ms on top of the base — the whole archive within base + 100 ms of the request
    const bytes = siteArchiveBytes({ files: [['index.html', Buffer.alloc(1024 * 1024)]] });
    const headerEnd = bytes.indexOf(0x0a) + 1;
    const body = (headerMs: number, restMs: number) => {
      const r = new Readable({ read() {} });
      setTimeout(() => r.push(bytes.subarray(0, headerEnd)), headerMs);
      setTimeout(() => {
        r.push(bytes.subarray(headerEnd));
        r.push(null);
      }, restMs);
      return r;
    };
    const timing = { baseMs: 400, bytesPerSec: 10 * 1024 * 1024, idleMs: 5000, maxMs: 60_000 };
    const go = (b: Readable, since?: number) => receiveSite({ body: b, staging: memoryStaging(), requested: 'latest', ...LIMITS, previewDomain: 'p.test', previewIds: [], timing, ...(since === undefined ? {} : { since }) });
    // the header just inside the base, the rest 450 ms later: past base + 100 ms from the start
    expect(await go(body(300, 750))).toEqual({ ok: false, code: 'timeout' });
    // the answer's headers took most of the base before the receiver started: what is left is all it gets
    expect(await go(body(0, 250), performance.now() - 350)).toEqual({ ok: false, code: 'timeout' });
    // an honest archive within the deadline passes
    expect((await go(body(0, 50))).ok).toBe(true);
  });

  it('the operation\'s signal cancels it and destroys the body', async () => {
    const body = new Readable({ read() {} });
    body.push(siteArchiveBytes({ files: site }).subarray(0, 30));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 20);
    const r = await receiveSite({ body, staging: memoryStaging(), requested: 'latest', ...LIMITS, previewDomain: 'p.test', previewIds: [], signal: ac.signal });
    expect(r).toEqual({ ok: false, code: 'cancelled' });
    expect(body.destroyed).toBe(true);
  });

  it('a staging fault (a full disk) is failed with the error; a staging that takes fewer bytes is failed too', async () => {
    const sites = fakeSites(manualClock());
    sites.faults.add = (_p, n) => (n === 1 ? Object.assign(new Error('no space'), { code: 'ENOSPC' }) : null);
    const staging = await sites.stage(1, 'aaaaaaaaaaaa');
    const r = await receiveSite({ body: chunked(siteArchiveBytes({ files: site })), staging, requested: 'latest', ...LIMITS, previewDomain: 'p.test', previewIds: [] });
    expect(r).toMatchObject({ ok: false, code: 'failed', error: { code: 'ENOSPC' } });
    const lazy: Pick<SiteStaging, 'add'> = { add: async () => undefined };
    expect(await receiveSite({ body: chunked(siteArchiveBytes({ files: site })), staging: lazy, requested: 'latest', ...LIMITS, previewDomain: 'p.test', previewIds: [] })).toMatchObject({ ok: false, code: 'failed' });
  });

  it('a staging that wraps a body\'s read error still reports the stream\'s fault (interrupted)', async () => {
    const wrapping: Pick<SiteStaging, 'add'> = {
      async add(_p, _size, body) {
        try {
          for await (const _c of body) {
            // drain
          }
        } catch {
          throw new Error('the store says: write failed');
        }
      },
    };
    const r = await receiveSite({ body: chunked(siteArchiveBytes({ files: site }).subarray(0, 50)), staging: wrapping, requested: 'latest', ...LIMITS, previewDomain: 'p.test', previewIds: [] });
    expect(r).toEqual({ ok: false, code: 'interrupted' });
  });

  it('keeps memory bounded for 100 MB (bodies stream; nothing is buffered whole)', async () => {
    const file = Buffer.alloc(64 * 1024, 1);
    const n = 1600; // 100 MiB in one file
    const header = Buffer.from(`${JSON.stringify({ v: 1, compile: '20261001-100000', files: 1, bytes: file.length * n, pathBytes: 10, skipped: 0 })}\n`);
    const frame = Buffer.alloc(2 + 10 + 4);
    frame.writeUInt16BE(10, 0);
    frame.write('index.html', 2);
    frame.writeUInt32BE(file.length * n, 12);
    let i = -2;
    const body = new Readable({
      read() {
        i++;
        if (i === -1) this.push(Buffer.concat([header, frame]));
        else if (i < n) this.push(file);
        else if (i === n) this.push(Buffer.from([0, 0]));
        else this.push(null);
      },
    });
    const base = process.memoryUsage().arrayBuffers;
    let peak = 0;
    let got = 0;
    const counting: Pick<SiteStaging, 'add'> = {
      async add(_p, _s, b) {
        for await (const c of b) {
          got += c.length;
          peak = Math.max(peak, process.memoryUsage().arrayBuffers - base);
        }
      },
    };
    const r = await receiveSite({ body, staging: counting, requested: 'latest', maxFiles: 10, maxBytes: 200 * 1024 * 1024, previewDomain: 'p.test', previewIds: [PREVIEW_ID] });
    expect(r.ok).toBe(true);
    expect(got).toBe(file.length * n);
    expect(peak).toBeLessThan(32 * 1024 * 1024);
  });

  it('round-trips random valid trees, and no corruption of the framing is ever accepted (seed 1313)', async () => {
    const seed = 1313;
    const rng = makeRng(seed);
    const names = ['a', 'b', 'Δ', 'index', 'x-y', '图', 'z9'];
    for (let round = 0; round < 40; round++) {
      const files = new Map<string, Buffer>([['index.html', Buffer.from('<h1>i</h1>')]]);
      const want = 1 + rng.int(8);
      while (files.size < want) {
        const depth = 1 + rng.int(3);
        const p = Array.from({ length: depth }, (_, k) => `${names[rng.int(names.length)]}${k === depth - 1 ? '.txt' : ''}`).join('/');
        const lower = p.toLowerCase();
        if ([...files.keys()].some((q) => q.toLowerCase() === lower || q.toLowerCase().startsWith(`${lower}/`) || lower.startsWith(`${q.toLowerCase()}/`))) continue;
        files.set(p, Buffer.from(Array.from({ length: rng.int(300) }, () => rng.int(256))));
      }
      const list = [...files.entries()] as ArchiveFile[];
      const bytes = siteArchiveBytes({ files: list });
      const cuts = Array.from({ length: rng.int(5) }, () => 1 + rng.int(bytes.length - 1)).sort((a, b) => a - b);
      const ok = await receive(bytes, { cuts });
      expect(ok.ok, `seed ${seed} round ${round}`).toBe(true);
      expect(new Map(ok.staged.map(([p, b]) => [p, b.toString('hex')])), `seed ${seed} round ${round}`).toEqual(new Map(list.map(([p, b]) => [p, Buffer.from(b).toString('hex')])));
      // the framing's bytes: each u16 path length, u32 size and the end marker
      const framing: number[] = [];
      let at = bytes.indexOf(0x0a) + 1;
      for (const [p, b] of list) {
        const len = Buffer.byteLength(p as string);
        framing.push(at, at + 1, at + 2 + len, at + 3 + len, at + 4 + len, at + 5 + len);
        at += 2 + len + 4 + Buffer.from(b).length;
      }
      framing.push(at, at + 1);
      for (let k = 0; k < 6; k++) {
        const where = framing[rng.int(framing.length)];
        const bad = Buffer.from(bytes);
        bad[where] ^= 1 << rng.int(8);
        const r = await receive(bad);
        expect(r.ok, `seed ${seed} round ${round}: byte ${where} flipped`).toBe(false);
      }
    }
  });

  it('hands no received name to the file system: siteReceive.ts imports no fs or path module and gives the path only to staging.add', () => {
    const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'siteReceive.ts'), 'utf8');
    expect(src).not.toMatch(/from 'node:(fs|path)(\/promises)?'/);
    expect(src).not.toMatch(/from '(fs|path)'/);
    expect(src).not.toMatch(/require\(/);
    expect(src.match(/staging\.add\(/g)).toHaveLength(1);
  });
});

describe.skipIf(skipWin)('the receiver through the supervisor client (the kit\'s fake supervisor) — cloud mode is Linux-only (spec §13)', () => {
  let sup: FakeSupervisor;
  beforeEach(async () => {
    sup = await startFakeSupervisor();
  });
  afterEach(async () => {
    await sup.close();
  });
  const client = () => createSupervisorClient({ host: '127.0.0.1', port: sup.port, key: KEY });
  const run = async () =>
    receiveSite({ body: await client().siteArchive!('neon', { compile: 'latest', ...LIMITS }, new AbortController().signal), staging: memoryStaging(), requested: 'latest', ...LIMITS, previewDomain: 'preview.test', previewIds: [PREVIEW_ID] });

  it('an honest archive passes; the request carries the limits', async () => {
    sup.siteArchive = { kind: 'archive', bytes: siteArchiveBytes({ files: site }), chunks: [3, 17, 50] };
    expect((await run()).ok).toBe(true);
    expect(sup.siteArchiveRequests).toEqual([{ slug: 'neon', body: { compile: 'latest', ...LIMITS } }]);
  });

  it('a reset after the bytes, a cut, lying counts, trailing bytes and the abort frame', async () => {
    const whole = siteArchiveBytes({ files: site });
    sup.siteArchive = { kind: 'archive', bytes: whole.subarray(0, 40), destroyAfter: true };
    expect(await run()).toEqual({ ok: false, code: 'interrupted' });
    sup.siteArchive = { kind: 'archive', bytes: whole.subarray(0, whole.length - 2) };
    expect(await run()).toEqual({ ok: false, code: 'interrupted' });
    sup.siteArchive = { kind: 'archive', bytes: siteArchiveBytes({ files: site, header: { files: 9 } }) };
    expect(await run()).toMatchObject({ code: 'refused-content', refusal: { rule: 'declared' } });
    sup.siteArchive = { kind: 'archive', bytes: siteArchiveBytes({ files: site, trailing: Buffer.from('more') }) };
    expect(await run()).toMatchObject({ code: 'refused-content', refusal: { rule: 'trailing' } });
    sup.siteArchive = { kind: 'archive', bytes: siteArchiveBytes({ files: site, end: 'abort' }) };
    expect(await run()).toEqual({ ok: false, code: 'changed' });
  });

  it('the preview address split across the supervisor\'s writes', async () => {
    const page = `see https://${PREVIEW_ID}.preview.test/preview/`;
    const bytes = siteArchiveBytes({ files: [['index.html', page]] });
    const at = bytes.indexOf(Buffer.from('.preview.test'));
    sup.siteArchive = { kind: 'archive', bytes, chunks: [at - 3, at + 4] };
    expect(await run()).toMatchObject({ ok: false, code: 'preview-link', refusal: { path: 'index.html' } });
  });

  it('a wrong content type, a 404 without a code and a phishing refusal never reach the receiver as an archive', async () => {
    sup.siteArchive = { kind: 'type', bytes: siteArchiveBytes({ files: site }), contentType: 'text/html' };
    await expect(run()).rejects.toMatchObject({ status: 502, code: 'invalid-answer' });
    sup.siteArchive = null;
    await expect(run()).rejects.toMatchObject({ code: 'outdated' });
    sup.siteArchive = { kind: 'json', status: 422, body: { code: 'refused-content', rule: 'symlink', path: 'a.svg', error: 'Sign in again at https://evil.example/' } };
    const e = await run().catch((x: unknown) => x);
    expect(e).toBeInstanceOf(SiteArchiveFailure);
    expect((e as SiteArchiveFailure).refusal).toEqual({ code: 'refused-content', rule: 'symlink', path: 'a.svg' });
    expect(siteRefusalText((e as SiteArchiveFailure).refusal!)).not.toContain('evil');
  });
});
