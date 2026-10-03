/**
 * *(M7, zip; spec §13.15 In the workspace)* The supervisor's project-archive routes against real git in temp homes:
 * `GET /control/zip`, the check, the download stream (with the test writer of testZipFakes.ts), uploads and a new
 * project from a `.zip` (with the fake reader / extractor), and the client's methods against them. The real codec's
 * bytes are WP-1's and WP-2b's tests. Cloud mode is Linux-only (spec §13): the suite skips elsewhere.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { removeTree } from '../../server/testSpawn';
import type { ZipWarning } from '../../shared/zipRules';
import { zipWarningsText } from '../../shared/zipText';
import type { Clock } from '../contracts';
import { createSupervisorClient } from './client';
import { DEFAULT_ZIP_CODEC } from './projectZip';
import { WORKSPACE_KEY_HEADER } from './protocol';
import { BUNDLE_TMP_DIR, startSupervisor, type RunningSupervisor, type SupervisorOptions } from './supervisor';
import { writeFakeProjectServer } from './testFakes';
import { fakeExtract, fakeZip, materializingWriter, type FakeEntry } from './testZipFakes';

const LINUX = process.platform === 'linux';
const KEY = 'z'.repeat(43);
const STEM = 'p1-20261003-1200';
let dir: string;
let home: string;
let now: number;
const clock: Clock = { now: () => now };
let sup: RunningSupervisor | null = null;
const logs: string[] = [];

function env(): NodeJS.ProcessEnv {
  return { ...process.env, HOME: home, HALUGRAPH_HOME: path.join(dir, 'hlg-home'), GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: dir };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env: env(), encoding: 'utf8' }).trim();
}

let writers: ReturnType<typeof materializingWriter>[] = [];
async function start(extra: Partial<SupervisorOptions> = {}): Promise<RunningSupervisor> {
  const out = path.join(dir, 'zips');
  sup = await startSupervisor({
    home,
    host: '127.0.0.1',
    port: 0,
    key: KEY,
    clock,
    log: (l) => logs.push(l),
    identity: { id: 42, login: 'artist', name: 'An Artist' },
    env: env(),
    command: await writeFakeProjectServer(dir),
    stopGraceMs: 1500,
    zipCodec: {
      ...DEFAULT_ZIP_CODEC,
      createZipWriter: () => {
        const w = materializingWriter(path.join(out, String(writers.length)));
        writers.push(w);
        return w;
      },
    },
    ...extra,
  });
  return sup;
}

interface Answer {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  json: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

function call(method: string, urlPath: string, o: { json?: unknown; body?: Buffer | string; headers?: Record<string, string> } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { [WORKSPACE_KEY_HEADER]: KEY, ...(o.headers ?? {}) };
    let payload: Buffer | undefined;
    if (o.json !== undefined) {
      payload = Buffer.from(JSON.stringify(o.json));
      headers['content-type'] = 'application/json';
    } else if (o.body !== undefined) payload = Buffer.from(o.body);
    if (payload) headers['content-length'] = String(payload.length);
    const req = http.request({ host: '127.0.0.1', port: sup!.port, method, path: urlPath, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        let json: unknown = null;
        try {
          json = JSON.parse(body.toString('utf8'));
        } catch {
          // not JSON
        }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json });
      });
      res.on('error', reject);
      res.on('aborted', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks), json: null }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/** Start a download; resolves once the headers arrived (the body still streaming). */
function openZip(slug: string, body: unknown): Promise<{ res: http.IncomingMessage; req: http.ClientRequest; first: Promise<Buffer>; done: Promise<{ body: Buffer; complete: boolean }> }> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port: sup!.port, method: 'POST', path: `/control/projects/${slug}/zip`, headers: { [WORKSPACE_KEY_HEADER]: KEY, 'content-type': 'application/json', 'content-length': String(payload.length) }, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      let gotFirst!: (b: Buffer) => void;
      const first = new Promise<Buffer>((r) => (gotFirst = r));
      const done = new Promise<{ body: Buffer; complete: boolean }>((r) => {
        res.on('data', (c: Buffer) => {
          if (chunks.length === 0) gotFirst(c);
          chunks.push(c);
        });
        res.on('end', () => r({ body: Buffer.concat(chunks), complete: res.complete }));
        res.on('close', () => r({ body: Buffer.concat(chunks), complete: res.complete }));
        res.on('error', () => r({ body: Buffer.concat(chunks), complete: false }));
      });
      resolve({ res, req, first, done });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function project(slug: string, files: Record<string, string> = { 'a.txt': 'a' }): Promise<string> {
  const root = path.join(home, 'projects', slug);
  await fsp.mkdir(root, { recursive: true });
  git(root, 'init', '--quiet', '--initial-branch=main');
  await fsp.writeFile(path.join(root, '.hlg'), `name: ${slug}\n`);
  for (const [f, t] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await fsp.writeFile(path.join(root, f), t);
  }
  git(root, 'add', '-A');
  git(root, 'commit', '--quiet', '-m', 'first');
  return root;
}

function gate(): { wait: () => Promise<void>; open: () => void } {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { wait: () => p, open };
}

beforeEach(async () => {
  dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg sv zip-')));
  home = path.join(dir, 'home');
  await fsp.mkdir(path.join(home, 'projects'), { recursive: true });
  await fsp.writeFile(path.join(home, '.gitconfig'), '[user]\n\tname = T\n\temail = t@example.invalid\n');
  now = Date.UTC(2026, 9, 3, 12, 0, 0);
  writers = [];
  logs.length = 0;
});
afterEach(async () => {
  await sup?.close();
  sup = null;
  await removeTree(dir);
});

describe.skipIf(!LINUX)('(M7, zip) the supervisor\'s project archives (cloud mode is Linux-only, spec §13)', () => {
  it('GET /control/zip → {zip: 1}; the client\'s probe says true', async () => {
    await start();
    expect((await call('GET', '/control/zip')).json).toEqual({ zip: 1 });
    expect(await createSupervisorClient({ host: '127.0.0.1', port: sup!.port, key: KEY }).zipProbe!()).toBe(true);
  });

  it('the check: the sizes and the history (round trip through the client); 404 for an unknown project', async () => {
    await start();
    await project('p1');
    const c = createSupervisorClient({ host: '127.0.0.1', port: sup!.port, key: KEY });
    const check = await c.zipCheck!('p1');
    expect(check.tree).toEqual({ entries: 2, bytes: (await fsp.stat(path.join(home, 'projects/p1/.hlg'))).size + 1 });
    expect(check.history!.entries).toBeGreaterThan(5);
    expect(check).not.toHaveProperty('historyProblem');
    await expect(c.zipCheck!('nope')).rejects.toMatchObject({ code: 'not-found', status: 404 });
  });

  it('the download: application/zip, the headers and the top folder before the listing; the whole stream; through the client too', async () => {
    const listed = gate();
    await start({ zipHooks: { afterListing: () => listed.wait() } });
    await project('p1');
    const z = await openZip('p1', { history: true, folder: STEM });
    expect(z.res.statusCode).toBe(200);
    expect(z.res.headers['content-type']).toBe('application/zip');
    expect(z.res.headers['cache-control']).toBe('no-store');
    const first = await z.first;
    expect(first.toString()).toContain(`dir ${STEM}/`);
    listed.open();
    const { body, complete } = await z.done;
    expect(complete).toBe(true);
    expect(body.toString()).toMatch(/END\n$/);
    const unpacked = path.join(dir, 'zips', '0', STEM);
    expect(git(unpacked, 'log', '--format=%s')).toBe('first');
    // the client: exactly application/zip, a stream
    const c = createSupervisorClient({ host: '127.0.0.1', port: sup!.port, key: KEY });
    const chunks: Buffer[] = [];
    for await (const ch of await c.zip!('p1', { history: false, folder: STEM }, new AbortController().signal)) chunks.push(ch as Buffer);
    expect(Buffer.concat(chunks).toString()).toMatch(/END\n$/);
  });

  it('refusals before the first byte are JSON: a bad folder or field → 400, no history → 409 history-unavailable, a third stream → 409 busy, no project → 404', async () => {
    const held = gate();
    await start({ zipHooks: { afterListing: () => held.wait() } });
    await project('p1');
    const plain = path.join(home, 'projects', 'plain');
    await fsp.mkdir(plain);
    await fsp.writeFile(path.join(plain, '.hlg'), 'name: plain\n');
    for (const bad of [{ history: true, folder: `${'a'.repeat(33)}-20261003-1200` }, { history: 'yes', folder: STEM }, { history: true }, { history: true, folder: STEM, extra: 1 }]) {
      expect((await call('POST', '/control/projects/p1/zip', { json: bad })).status).toBe(400);
    }
    const nogit = await call('POST', '/control/projects/plain/zip', { json: { history: true, folder: STEM } });
    expect([nogit.status, nogit.json.code, nogit.json.rule]).toEqual([409, 'history-unavailable', 'no-git']);
    expect((await call('POST', '/control/projects/nope/zip', { json: { history: false, folder: STEM } })).status).toBe(404);
    const a = await openZip('p1', { history: false, folder: STEM });
    const b = await openZip('p1', { history: false, folder: STEM });
    const third = await call('POST', '/control/projects/p1/zip', { json: { history: false, folder: STEM } });
    expect([third.status, third.json.code]).toEqual([409, 'busy']);
    held.open();
    expect((await a.done).complete).toBe(true);
    expect((await b.done).complete).toBe(true);
  });

  it('(race) a download takes one of the 2 slots before its history check: two requests held inside that check, a third → 409 busy at once; a rename cuts a held one', async () => {
    // the supervisor's git: `rev-parse --show-toplevel` (historyProblemOf's last step) leaves a mark and waits while
    // `hold` exists (bounded: ~10 s), then runs the real git
    const bin = path.join(dir, 'fakebin');
    const gateDir = path.join(dir, 'gate');
    await fsp.mkdir(bin);
    await fsp.mkdir(gateDir);
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const hold = path.join(gateDir, 'hold');
    await fsp.writeFile(
      path.join(bin, 'git'),
      [
        '#!/bin/sh',
        'for a in "$@"; do',
        `  if [ "$a" = "--show-toplevel" ] && [ -e '${hold}' ]; then`,
        `    : > '${gateDir}/at-'$$`,
        '    i=0',
        `    while [ -e '${hold}' ] && [ $i -lt 500 ]; do sleep 0.02; i=$((i+1)); done`,
        '  fi',
        'done',
        `exec '${realGit}' "$@"`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    await start({ env: { ...env(), PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` } });
    await project('p1');
    const marks = async () => (await fsp.readdir(gateDir)).filter((n) => n.startsWith('at-')).length;
    const until = async (what: string, ok: () => Promise<boolean>) => {
      for (const end = performance.now() + 10_000; !(await ok()); ) {
        if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    await fsp.writeFile(hold, '');
    try {
      const a = openZip('p1', { history: true, folder: STEM });
      const b = openZip('p1', { history: true, folder: STEM });
      await until('both requests inside the history check', async () => (await marks()) >= 2);
      const third = await call('POST', '/control/projects/p1/zip', { json: { history: false, folder: STEM } });
      expect([third.status, third.json?.code]).toEqual([409, 'busy']);
      await fsp.rm(hold);
      expect((await (await a).done).complete).toBe(true);
      expect((await (await b).done).complete).toBe(true);
      // both slots are free again
      expect((await (await openZip('p1', { history: false, folder: STEM })).done).complete).toBe(true);
      // a refusal inside the check gives its slot back (two refusals, then two downloads)
      const plain = path.join(home, 'projects', 'plain');
      await fsp.mkdir(plain);
      await fsp.writeFile(path.join(plain, '.hlg'), 'name: plain\n');
      for (let i = 0; i < 2; i++) expect((await call('POST', '/control/projects/plain/zip', { json: { history: true, folder: STEM } })).json.code).toBe('history-unavailable');
      const c = await openZip('p1', { history: false, folder: STEM });
      const d = await openZip('p1', { history: false, folder: STEM });
      expect([(await c.done).complete, (await d.done).complete]).toEqual([true, true]);
      // a rename while a download waits in its history check cuts it too (its slot was taken, its abort registered)
      await fsp.writeFile(hold, '');
      const before = await marks();
      const held = openZip('p1', { history: true, folder: STEM }).then(
        (z) => z.done,
        () => ({ body: Buffer.alloc(0), complete: false }),
      );
      await until('the held request inside the history check', async () => (await marks()) > before);
      expect((await call('POST', '/control/projects/p1/rename', { json: { to: 'p2' } })).status).toBe(200);
      await fsp.rm(hold);
      expect((await held).complete).toBe(false);
    } finally {
      await fsp.rm(hold, { force: true });
    }
  });

  it('a request that closes stops the reading at once (no END); a rename or a trash of the slug cuts its downloads; never a temp file for the .zip', async () => {
    const held = gate();
    let entries = 0;
    await start({ zipHooks: { afterListing: () => held.wait(), beforeEntry: () => void entries++ } });
    await project('p1', Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}.txt`, 'x'.repeat(10_000)])));
    const tmpBefore = await fsp.readdir(path.join(home, BUNDLE_TMP_DIR));
    const z = await openZip('p1', { history: true, folder: STEM });
    expect(await fsp.readdir(path.join(home, BUNDLE_TMP_DIR))).toEqual(tmpBefore);
    z.req.destroy();
    held.open();
    await new Promise((r) => setTimeout(r, 200));
    expect(writers[0].aborted).toBeTruthy();
    expect(writers[0].finished).toBe(false);
    expect(entries).toBeLessThan(5);
    // rename cuts a running download
    const held2 = gate();
    await sup!.close();
    writers = [];
    await start({ zipHooks: { afterListing: () => held2.wait() } });
    const z2 = await openZip('p1', { history: true, folder: STEM });
    const renamed = call('POST', '/control/projects/p1/rename', { json: { to: 'p2' } });
    const { complete } = await z2.done;
    held2.open();
    expect(complete).toBe(false);
    expect((await renamed).status).toBe(200);
    expect(logs.join('\n')).toMatch(/download of p1/);
  });

  describe('uploads and a new project from a .zip', () => {
    const ZIP: FakeEntry[] = [{ name: 'x/', kind: 'dir' }, { name: 'x/.hlg', data: 'name: From Zip\n' }, { name: 'x/a.txt', data: 'a' }];
    const codec = (entries: FakeEntry[] = ZIP, extract = fakeExtract) => ({ openZip: async () => fakeZip(entries), extractEntries: extract });

    it('POST /control/uploads: application/zip only, saved 0600 under ~/.halugraph-tmp/upload-XXXXXX, over the cap → 413 zip-too-large upload-bytes, a cut body leaves nothing', async () => {
      await start({ maxUploadBytes: 100 });
      const ok = await call('POST', '/control/uploads', { body: 'PK\x03\x04 a zip', headers: { 'content-type': 'application/zip' } });
      expect(ok.status).toBe(200);
      expect(ok.json.upload).toMatch(/^upload-[A-Za-z0-9]{6}$/);
      expect(ok.json.bytes).toBe(10);
      const file = path.join(home, BUNDLE_TMP_DIR, ok.json.upload, 'in.zip');
      expect((await fsp.stat(file)).mode & 0o777).toBe(0o600);
      expect((await call('POST', '/control/uploads', { body: 'x', headers: { 'content-type': 'text/plain' } })).status).toBe(415);
      const big = await call('POST', '/control/uploads', { body: 'x'.repeat(101), headers: { 'content-type': 'application/zip' } });
      expect([big.status, big.json.code, big.json.rule, big.json.limit]).toEqual([413, 'zip-too-large', 'upload-bytes', 100]);
      // a body cut midway: its folder is gone at once
      const before = (await fsp.readdir(path.join(home, BUNDLE_TMP_DIR))).sort();
      await new Promise<void>((resolve) => {
        const req = http.request({ host: '127.0.0.1', port: sup!.port, method: 'POST', path: '/control/uploads', headers: { [WORKSPACE_KEY_HEADER]: KEY, 'content-type': 'application/zip', 'content-length': '90' }, agent: false });
        req.on('error', () => resolve());
        req.write('PK partial');
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 100);
      });
      await new Promise((r) => setTimeout(r, 200));
      expect((await fsp.readdir(path.join(home, BUNDLE_TMP_DIR))).sort()).toEqual(before);
      // the client
      const c = createSupervisorClient({ host: '127.0.0.1', port: sup!.port, key: KEY });
      expect(await c.saveUpload!(Readable.from([Buffer.from('PK\x03\x04')]), 4, new AbortController().signal)).toMatchObject({ bytes: 4 });
    });

    it('POST /control/uploads on a full disk (ENOSPC injected into the saved file) → 507 full, its folder gone at once', async () => {
      await start({
        openUploadFile: () =>
          new Writable({
            write(_chunk, _enc, cb) {
              cb(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }));
            },
          }),
      });
      const before = (await fsp.readdir(path.join(home, BUNDLE_TMP_DIR)).catch(() => [] as string[])).sort();
      const r = await call('POST', '/control/uploads', { body: 'PK\x03\x04 a zip', headers: { 'content-type': 'application/zip' } });
      expect([r.status, r.json.code]).toEqual([507, 'full']);
      expect((await fsp.readdir(path.join(home, BUNDLE_TMP_DIR))).sort()).toEqual(before);
      expect((await call('GET', '/control/zip')).json).toEqual({ zip: 1 });
    });

    it('POST /control/projects/zip: the project and its warnings; the upload removed; invalid requests 400; a missing upload 404 upload-missing', async () => {
      await start({ zipImportCodec: codec() });
      const c = createSupervisorClient({ host: '127.0.0.1', port: sup!.port, key: KEY });
      const up = await c.saveUpload!(Readable.from([Buffer.from('PK')]), 2, new AbortController().signal);
      const made = await c.createFromZip!({ slug: 'from-zip', upload: up.upload, file: 'x.zip', name: 'Mine' });
      expect(made).toMatchObject({ slug: 'from-zip', running: false, name: 'Mine' });
      expect(await fsp.readFile(path.join(home, 'projects/from-zip/a.txt'), 'utf8')).toBe('a');
      await expect(fsp.stat(path.join(home, BUNDLE_TMP_DIR, up.upload))).rejects.toThrow();
      expect((await call('POST', '/control/projects/zip', { json: { slug: 'x', upload: '../upload-abcdef', file: 'x.zip' } })).status).toBe(400);
      expect((await call('POST', '/control/projects/zip', { json: { slug: 'x', upload: 'upload-abcdef', file: 'x.tar' } })).status).toBe(400);
      const gone = await call('POST', '/control/projects/zip', { json: { slug: 'x', upload: 'upload-abcdef', file: 'x.zip' } });
      expect([gone.status, gone.json.code]).toEqual([404, 'upload-missing']);
      // a refusal of the codec: structured JSON, nothing left, the upload removed
      await sup!.close();
      await start({ zipImportCodec: codec([{ name: 'a.txt', data: 'no project' }]) });
      const c2 = createSupervisorClient({ host: '127.0.0.1', port: sup!.port, key: KEY });
      const up2 = await c2.saveUpload!(Readable.from([Buffer.from('PK')]), 2, new AbortController().signal);
      await expect(c2.createFromZip!({ slug: 'bad', upload: up2.upload, file: 'x.zip' })).rejects.toMatchObject({ code: 'not-a-project', status: 422, refusal: { code: 'not-a-project', rule: 'no-hlg' } });
      expect((await fsp.readdir(path.join(home, 'projects'))).sort()).toEqual(['from-zip']);
      await expect(fsp.stat(path.join(home, BUNDLE_TMP_DIR, up2.upload))).rejects.toThrow();
    });

    it('more than 20 warnings: the workspace sends 20 and warningsTotal, the client keeps both, the gateway\'s text ends "and N more warnings."', async () => {
      const perPath = Array.from({ length: 30 }, (_, i): ZipWarning => ({ rule: 'windows-name', path: `con.t${String(i).padStart(2, '0')}`, why: 'reserved' }));
      await start({ zipImportCodec: { openZip: async () => fakeZip(ZIP, { warnings: perPath }), extractEntries: fakeExtract } });
      const up = await call('POST', '/control/uploads', { body: 'PK', headers: { 'content-type': 'application/zip' } });
      // on the wire
      const raw = await call('POST', '/control/projects/zip', { json: { slug: 'many', upload: up.json.upload, file: 'many.zip' } });
      expect(raw.status).toBe(200);
      expect(raw.json.warnings).toHaveLength(20);
      // agent-files (opencode.json missing from the .zip) and 30 windows-name
      expect(raw.json.warningsTotal).toBe(31);
      // through the client, as the gateway reads it
      const c = createSupervisorClient({ host: '127.0.0.1', port: sup!.port, key: KEY });
      const up2 = await c.saveUpload!(Readable.from([Buffer.from('PK')]), 2, new AbortController().signal);
      const made = await c.createFromZip!({ slug: 'many-2', upload: up2.upload, file: 'many.zip' });
      expect(made.warnings).toHaveLength(20);
      expect(made.warningsTotal).toBe(31);
      const text = zipWarningsText(made.warnings!, made.warningsTotal);
      expect(text).toHaveLength(20);
      expect(text[19]).toBe('and 12 more warnings.');
      // 20 or fewer: no warningsTotal
      await sup!.close();
      await start({ zipImportCodec: { openZip: async () => fakeZip(ZIP, { warnings: perPath.slice(0, 3) }), extractEntries: fakeExtract } });
      const c2 = createSupervisorClient({ host: '127.0.0.1', port: sup!.port, key: KEY });
      const up3 = await c2.saveUpload!(Readable.from([Buffer.from('PK')]), 2, new AbortController().signal);
      const few = await c2.createFromZip!({ slug: 'few', upload: up3.upload, file: 'few.zip' });
      expect(few.warnings).toHaveLength(4);
      expect(few.warningsTotal).toBeUndefined();
    });

    it('409 exists while the name is being made; shutdown cancels a running import and removes its staging folder', async () => {
      const slow = gate();
      let started!: () => void;
      const running = new Promise<void>((r) => (started = r));
      const waitingExtract: typeof fakeExtract = async (...args) => {
        started();
        await Promise.race([slow.wait(), new Promise((r) => setTimeout(r, 3000))]);
        return fakeExtract(...args);
      };
      await start({ zipImportCodec: codec(ZIP, waitingExtract) });
      const c = createSupervisorClient({ host: '127.0.0.1', port: sup!.port, key: KEY });
      const up = await c.saveUpload!(Readable.from([Buffer.from('PK')]), 2, new AbortController().signal);
      const making = c.createFromZip!({ slug: 'busy-one', upload: up.upload, file: 'x.zip' }).catch((e: unknown) => e);
      await running;
      const second = await call('POST', '/control/projects', { json: { slug: 'busy-one' } });
      expect([second.status, second.json.code]).toEqual([409, 'exists']);
      expect(second.json.error).toMatch(/a \.zip/);
      expect((await fsp.readdir(path.join(home, 'projects'))).some((n) => n.startsWith('.upload-busy-one-'))).toBe(true);
      const closing = sup!.close();
      slow.open();
      await closing;
      sup = null;
      await making;
      expect((await fsp.readdir(path.join(home, 'projects'))).filter((n) => n.startsWith('.upload-'))).toEqual([]);
    });

    it('the start sweep removes upload-* and .upload-* leftovers; an unclaimed upload goes after 15 minutes', async () => {
      await fsp.mkdir(path.join(home, BUNDLE_TMP_DIR, 'upload-AbCdEf'), { recursive: true, mode: 0o700 });
      await fsp.mkdir(path.join(home, 'projects', '.upload-x-0123456789ab'), { recursive: true });
      await start({ uploadSweepMs: 50 });
      await new Promise((r) => setTimeout(r, 300));
      expect(await fsp.readdir(path.join(home, BUNDLE_TMP_DIR))).not.toContain('upload-AbCdEf');
      expect(await fsp.readdir(path.join(home, 'projects'))).not.toContain('.upload-x-0123456789ab');
      const up = await call('POST', '/control/uploads', { body: 'PK', headers: { 'content-type': 'application/zip' } });
      await new Promise((r) => setTimeout(r, 150));
      expect(await fsp.readdir(path.join(home, BUNDLE_TMP_DIR))).toContain(up.json.upload);
      now += 15 * 60_000 + 1;
      await new Promise((r) => setTimeout(r, 300));
      expect(await fsp.readdir(path.join(home, BUNDLE_TMP_DIR))).not.toContain(up.json.upload);
    });
  });
});
