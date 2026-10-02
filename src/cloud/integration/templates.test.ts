/**
 * Gateway in process (spec §13.11): a new project from a template (spec §13.8) end to end — the harness serves the
 * template repositories over anonymous, read-only smart HTTP on loopback and lists them in `project_templates`; the
 * dashboard API starts the operation, the real supervisor (process backend) clones in the workspace with a clean git
 * environment, checks, renames into place and commits the dialog's title as the user. A template that is no project,
 * holds a link out of the project, cannot be fetched or is too large is refused with the gateway's own words and
 * leaves nothing behind (no project, no staging folder, no running git).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseHlgYaml } from '../../shared/yaml';
import type { CloudHarness, HarnessSession, HarnessTemplate } from '../testing/harness';
import { descendantProcesses, finishedOperation, makeFakeBuilds, openProject, startCloudHarness } from '../testing/harness';

const skip = process.platform === 'win32';
const ALICE = { id: 3101, login: 'alice', name: 'Alice', password: 'alice-password' };

/** More files than a template may have (spec §13.8: at most 50 000 tree entries) — tiny, all the same blob. */
function manyFiles(): Record<string, string> {
  const files: Record<string, string> = {};
  for (let i = 0; i <= 50_000; i++) files[`many/${i % 64}/${i}.txt`] = 'x';
  return files;
}

const TEMPLATES: HarnessTemplate[] = [
  {
    id: 'haluworld',
    title: 'haluworld',
    description: 'Hello, world: a small halugraph project to start from.',
    content: { kind: 'project', name: 'haluworld', description: 'Hello, world: a small halugraph project to start from.', files: { 'graphs/hello.yml': 'description: Say hello.\nnodes: []\n', 'README.md': '# haluworld\n' } },
  },
  { id: 'broken', title: 'Broken', description: 'Only a README.', content: { kind: 'files', files: { 'README.md': 'nothing to see here\n' } } },
  { id: 'gone', title: 'Gone', description: 'Nothing at its URL.', content: { kind: 'missing' } },
  { id: 'linky', title: 'Linky', description: 'A link out of the project.', content: { kind: 'project', files: { k: { symlink: '/etc/passwd' } } } },
  { id: 'huge', title: 'Huge', description: 'Too many files.', content: { kind: 'project', files: { 'README.md': 'many\n' } } },
];

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' }, encoding: 'utf8' }).trim();

async function createFrom(s: HarnessSession, slug: string, template: string, extra: Record<string, unknown> = {}): Promise<{ start: number; op: any }> {
  const r = await s.post('/_/api/projects', { slug, template, ...extra });
  if (r.status !== 202) return { start: r.status, op: r.json() };
  expect(r.json().operation).toMatchObject({ kind: 'create', state: 'running', template });
  return { start: 202, op: await finishedOperation(s, `/_/api/operations/${r.json().operation.id}`, 240_000) };
}

describe.skipIf(skip)('new project from a template through the gateway (spec §13.8) — cloud mode is Linux-only (spec §13)', () => {
  let h: CloudHarness;
  let tmp: string;
  let alice: HarnessSession;
  let projects: string;
  const savedHome = process.env.HALUGRAPH_HOME;

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg templates ü-'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    const templates = TEMPLATES.map((t) => (t.id === 'huge' ? { ...t, content: { kind: 'project' as const, files: manyFiles() } } : t));
    h = await startCloudHarness({ users: [ALICE], templates, ...(await makeFakeBuilds(tmp)) });
    alice = await h.signIn('alice');
    projects = path.join(h.dataDir, 'homes', String(ALICE.id), 'projects');
  }, 120_000);

  afterAll(async () => {
    await h?.close();
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(descendantProcesses().filter((p) => /halugraph-cloud|halugraph\.js|http-backend|\bgit\b/.test(p.args))).toEqual([]);
  }, 60_000);

  it('/_/api/me offers the configured templates (never their URLs); an unknown one is refused before anything starts', async () => {
    const me = (await alice.get('/_/api/me')).json();
    expect(me.projectTemplates.map((t: { id: string }) => t.id)).toEqual(['haluworld', 'broken', 'gone', 'linky', 'huge']);
    expect(JSON.stringify(me)).not.toContain(h.templateGit!.url);
    const r = await alice.post('/_/api/projects', { slug: 'nope', template: 'not-there' });
    expect(r.status).toBe(400);
    expect(r.json()).toEqual({ error: 'that template is not offered here', hint: 'Reload the page and choose another one.', code: 'unknown-template' });
  });

  it('creates from haluworld: its history plus one commit of .hlg as the user, no remote, the dialog\'s title; the project opens with no remote', async () => {
    const { op } = await createFrom(alice, 'hello', 'haluworld', { name: 'Hello there' });
    expect(op).toMatchObject({ state: 'done', template: 'haluworld', project: { slug: 'hello', name: 'Hello there', url: `${h.url}/alice/hello/` } });
    const root = path.join(projects, 'hello');
    // the template's history (halugraph init, then its files) and the .hlg commit, as Alice
    expect(git(root, 'log', '--format=%s|%an').split('\n')).toEqual(['halugraph: new project hello from the template haluworld|Alice', 'template files|Template Maker', 'halugraph: initialize project|Template Maker']);
    expect(git(root, 'show', '--name-only', '--format=', 'HEAD')).toBe('.hlg');
    expect(parseHlgYaml(fs.readFileSync(path.join(root, '.hlg'), 'utf8')).value).toMatchObject({ name: 'Hello there', description: 'Hello, world: a small halugraph project to start from.' });
    expect(fs.readFileSync(path.join(root, 'graphs', 'hello.yml'), 'utf8')).toContain('Say hello.');
    // no remote, no remote-tracking refs, no tags, nothing about a remote in its configuration
    expect(git(root, 'remote')).toBe('');
    expect(git(root, 'for-each-ref', 'refs/remotes', 'refs/tags')).toBe('');
    expect(fs.readFileSync(path.join(root, '.git', 'config'), 'utf8')).not.toMatch(/\[(remote|branch) /);
    expect(git(root, 'status', '--porcelain')).toBe('');
    expect(fs.readdirSync(projects).filter((n) => n.startsWith('.'))).toEqual([]);
    // the dashboard lists it; the project starts; its git says there is no remote
    const me = (await alice.get('/_/api/me')).json();
    expect(me.projects.find((p: { slug: string }) => p.slug === 'hello')).toMatchObject({ name: 'Hello there' });
    await openProject(alice, 'hello', 180_000);
    const remote = await alice.get('/alice/hello/api/git/remote');
    expect(remote.status, remote.text).toBe(200);
    expect(remote.json()).toMatchObject({ branch: 'main', remote: null });
    // audited with the template
    const audit = (await h.gateway.deps.audit.read(undefined, 500)).entries.filter((e) => e.event === 'project-created' && e.target === 'hello');
    expect(audit.map((e) => [e.result, e.reason])).toEqual(
      expect.arrayContaining([
        ['ok', 'started (template haluworld)'],
        ['ok', 'done (template haluworld)'],
      ]),
    );
  }, 300_000);

  it.each([
    ['broken', 'broken-one', 'not-a-project', 'the template “Broken” is not a halugraph project (it has no usable .hlg file at its root)'],
    ['gone', 'gone-one', 'template-unavailable', 'the template “Gone” could not be downloaded'],
    ['linky', 'linky-one', 'template-invalid', "the template “Linky” did not pass halugraph's checks"],
  ])('%s → %s fails with %s in the gateway\'s words and leaves nothing behind', async (template, slug, code, message) => {
    const { op } = await createFrom(alice, slug, template);
    expect(op).toMatchObject({ state: 'failed', template, error: { code, message } });
    expect(fs.existsSync(path.join(projects, slug))).toBe(false);
    expect(fs.readdirSync(projects).filter((n) => n.startsWith('.'))).toEqual([]);
    expect((await alice.get('/_/api/me')).json().projects.map((p: { slug: string }) => p.slug)).not.toContain(slug);
    const audit = (await h.gateway.deps.audit.read(undefined, 500)).entries.filter((e) => e.event === 'project-created' && e.target === slug);
    expect(audit.map((e) => e.reason)).toEqual(expect.arrayContaining([`started (template ${template})`, `${code} (template ${template})`]));
    expect(descendantProcesses().filter((p) => /\bgit (clone|fetch|index-pack|remote-http)/.test(p.args))).toEqual([]);
  }, 240_000);

  it('an unreachable repository (nothing listens on its port) → template-unavailable, nothing left behind', async () => {
    const closed = await new Promise<number>((resolve) => {
      const srv = net.createServer();
      srv.listen(0, '127.0.0.1', () => {
        const port = (srv.address() as net.AddressInfo).port;
        srv.close(() => resolve(port));
      });
    });
    // added to the running gateway's configuration (the harness lists only what it serves)
    h.gateway.deps.config.projectTemplates!.push({ id: 'offline', title: 'Offline', description: 'Nobody home.', repo: `http://127.0.0.1:${closed}/templates/offline.git` });
    const { op } = await createFrom(alice, 'offline-one', 'offline');
    expect(op).toMatchObject({ state: 'failed', template: 'offline', error: { code: 'template-unavailable', message: 'the template “Offline” could not be downloaded' } });
    expect(fs.existsSync(path.join(projects, 'offline-one'))).toBe(false);
    expect(fs.readdirSync(projects).filter((n) => n.startsWith('.'))).toEqual([]);
  }, 240_000);

  it('a template larger than the limits (50 001 files) → template-too-large, and nothing is left behind', async () => {
    const { op } = await createFrom(alice, 'huge-one', 'huge');
    expect(op).toMatchObject({ state: 'failed', template: 'huge', error: { code: 'template-too-large', message: 'the template “Huge” is larger than halugraph accepts for a template', hint: 'Nothing was created. Tell the administrator.' } });
    expect(fs.existsSync(path.join(projects, 'huge-one'))).toBe(false);
    expect(fs.readdirSync(projects).filter((n) => n.startsWith('.'))).toEqual([]);
    // the supervisor's own words went to the gateway's journal only
    expect(JSON.stringify(op)).not.toMatch(/50000|files/);
  }, 240_000);

  it('a create from a template while another runs → 409 busy; afterwards it goes ahead', async () => {
    const first = await alice.post('/_/api/projects', { slug: 'first-of-two', template: 'haluworld' });
    expect(first.status).toBe(202);
    const second = await alice.post('/_/api/projects', { slug: 'second-of-two', template: 'haluworld' });
    expect(second.status).toBe(409);
    expect(second.json().code).toBe('busy');
    expect(await finishedOperation(alice, `/_/api/operations/${first.json().operation.id}`, 240_000)).toMatchObject({ state: 'done' });
    const { op } = await createFrom(alice, 'second-of-two', 'haluworld', { description: 'My own words.' });
    expect(op).toMatchObject({ state: 'done' });
    expect(parseHlgYaml(fs.readFileSync(path.join(projects, 'second-of-two', '.hlg'), 'utf8')).value).toMatchObject({ name: 'second-of-two', description: 'My own words.' });
  }, 300_000);
});

describe.skipIf(skip)('new project from a template with auth: password (spec §13.8) — cloud mode is Linux-only (spec §13)', () => {
  it('creates from haluworld; the first Push asks where to send it (no-remote)', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg templates pw ü-'));
    const savedHome = process.env.HALUGRAPH_HOME;
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    const h = await startCloudHarness({ auth: 'password', users: [ALICE], templates: [TEMPLATES[0]], ...(await makeFakeBuilds(tmp)) });
    try {
      const alice = await h.signIn('alice');
      const { op } = await createFrom(alice, 'hello', 'haluworld');
      expect(op).toMatchObject({ state: 'done', project: { slug: 'hello', name: 'hello' } });
      const me = (await alice.get('/_/api/me')).json();
      const root = path.join(h.dataDir, 'homes', String(me.user.id), 'projects', 'hello');
      expect(git(root, 'log', '-1', '--format=%s|%ae')).toBe(`halugraph: new project hello from the template haluworld|alice@hlg.localhost`);
      await openProject(alice, 'hello', 180_000);
      const push = await alice.post('/alice/hello/api/git/push', {});
      expect(push.status, push.text).toBe(409);
      expect(push.json().code).toBe('no-remote');
    } finally {
      await h.close();
      if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
      else process.env.HALUGRAPH_HOME = savedHome;
      await fsp.rm(tmp, { recursive: true, force: true });
    }
    expect(descendantProcesses().filter((p) => /halugraph-cloud|halugraph\.js|http-backend/.test(p.args))).toEqual([]);
  }, 300_000);
});
