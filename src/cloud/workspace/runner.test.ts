/**
 * ProjectRunner on its own, with the fake project server (testFakes.ts). The supervisor tests cover it behind
 * the HTTP routes; supervisor.real.test.ts with real project servers. Linux / macOS only: cloud mode is
 * Linux-only (spec §13).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pidAlive } from '../../server/terminal/killTree';
import { removeTree } from '../../server/testSpawn';
import { ProjectRunner, type ProjectServerSpec } from './runner';
import { FAKE_TOKEN, writeFakeProjectServer } from './testFakes';

const POSIX = process.platform !== 'win32';
let dir: string;
let runner: ProjectRunner | null = null;
const logs: string[] = [];

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ws runner-'));
  logs.length = 0;
});
afterEach(async () => {
  await runner?.stopAll();
  runner = null;
  await removeTree(dir);
});

async function project(slug: string, markers: string[] = []): Promise<ProjectServerSpec> {
  const root = path.join(dir, slug);
  await fsp.mkdir(root, { recursive: true });
  for (const m of markers) await fsp.writeFile(path.join(root, m), '');
  return {
    root,
    publicOrigin: 'http://hlg.localhost:1',
    maxAttachmentMb: 10,
    hosted: { publicUrl: `http://hlg.localhost:1/a/${slug}/`, basePath: `/a/${slug}`, storageScope: '1.abcdefabcdef', login: 'a', project: slug, dashboardUrl: 'http://hlg.localhost:1/a/', signInUrl: 'http://hlg.localhost:1/_/auth/login', version: '0.1.0' },
    previewBaseUrl: 'http://abcdefghijklmnop.hlgpv.localhost:1/preview/',
    codexSandbox: 'none',
  };
}

async function make(o: { readyTimeoutMs?: number; stopGraceMs?: number } = {}): Promise<ProjectRunner> {
  runner = new ProjectRunner({ clock: { now: () => Date.UTC(2026, 9, 1) }, log: (l) => logs.push(l), env: { ...process.env, HOME: dir }, command: await writeFakeProjectServer(dir), ...o });
  return runner;
}

describe.skipIf(!POSIX)('ProjectRunner (cloud mode is Linux-only, spec §13)', () => {
  it('starts, lists, shares a start in flight, stops', async () => {
    const r = await make();
    const spec = await project('p1');
    const [a, b] = await Promise.all([r.start('p1', spec, 2), r.start('p1', spec, 2)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ slug: 'p1', root: spec.root, terminalToken: FAKE_TOKEN, startedAt: '2026-10-01T00:00:00.000Z' });
    expect(r.list().map((p) => p.slug)).toEqual(['p1']);
    expect(r.get('p1')?.pid).toBe(a.pid);
    await r.stop('p1');
    expect(pidAlive(a.pid)).toBe(false);
    expect(r.get('p1')).toBeNull();
    await r.stop('p1');
  });
  it('a project server that exits on its own is forgotten', async () => {
    const r = await make();
    const s = await r.start('p1', await project('p1'), 2);
    process.kill(s.pid, 'SIGKILL');
    for (let i = 0; i < 100 && r.get('p1'); i++) await new Promise((res) => setTimeout(res, 20));
    expect(r.get('p1')).toBeNull();
    expect(logs.some((l) => l.includes('exited'))).toBe(true);
  });
  it('the limit counts starts in flight', async () => {
    const r = await make();
    const p1 = r.start('p1', await project('p1'), 1);
    await expect(r.start('p2', await project('p2'), 1)).rejects.toMatchObject({ status: 409, code: 'too-many-projects', running: ['p1'] });
    await p1;
  });
  it('a start that never gets ready fails, is killed and forgotten', async () => {
    const r = await make({ readyTimeoutMs: 300 });
    const spec = await project('quiet', ['fake-no-ready']);
    await expect(r.start('quiet', spec, 2)).rejects.toMatchObject({ code: 'start-failed' });
    expect(r.slugs()).toEqual([]);
    const pid = Number(fs.readFileSync(path.join(spec.root, 'fake-pid'), 'utf8'));
    for (let i = 0; i < 50 && pidAlive(pid); i++) await new Promise((res) => setTimeout(res, 20));
    expect(pidAlive(pid)).toBe(false);
  });
  it('(halugraph AI, spec §13.17) the spec file carries ai (the OpenCode files) to the project server as written; without it, none', async () => {
    const r = await make();
    const ai = { model: 'gemini-3.8-flash', opencodeConfig: path.join(dir, 'ai files', 'opencode.json'), launcher: path.join(dir, 'ai files', 'opencode') };
    const withAi: ProjectServerSpec = { ...(await project('p1')), ai };
    await r.start('p1', withAi, 2);
    expect(JSON.parse(fs.readFileSync(path.join(withAi.root, 'fake-spec.json'), 'utf8')).ai).toEqual(ai);
    const plain = await project('p2');
    await r.start('p2', plain, 2);
    expect('ai' in JSON.parse(fs.readFileSync(path.join(plain.root, 'fake-spec.json'), 'utf8'))).toBe(false);
  });
  it('stopAll stops every project server in parallel', async () => {
    const r = await make({ stopGraceMs: 200 });
    const all = await Promise.all(['a1', 'b1', 'c1'].map(async (s) => r.start(s, await project(s, s === 'b1' ? ['fake-ignore-shutdown'] : []), 3)));
    await r.stopAll();
    expect(all.map((p) => pidAlive(p.pid))).toEqual([false, false, false]);
  });
});
