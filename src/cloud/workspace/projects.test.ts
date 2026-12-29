import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../../server/testSpawn';
import type { Clock } from '../contracts';
import { startAnonymousGitServer, type AnonymousGitServer } from '../testing/fakeGitHttp';
import { agentFilesCheck, readAgentFilesRecord } from './agentFiles';
import { Git } from '../../server/git';
import { ProjectDirs, ProjectError, STAGING_RE } from './projects';
import { cloneTemplate } from './templates';

const POSIX = process.platform !== 'win32';
let dir: string;
let home: string;
let now: number;
const clock: Clock = { now: () => now };

function gitEnv(): NodeJS.ProcessEnv {
  return { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' };
}

function dirs(): ProjectDirs {
  return new ProjectDirs({ home, clock, env: gitEnv() });
}

async function fakeProject(at: string, name = 'P'): Promise<void> {
  await fsp.mkdir(at, { recursive: true });
  await fsp.writeFile(path.join(at, '.hlg'), `halugraph: 0.1.0\nname: ${name}\ndescription: ""\nmain: main\n`);
}

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ws projects ü-'));
  home = path.join(dir, 'home');
  await fsp.mkdir(path.join(home, 'projects'), { recursive: true });
  await fsp.writeFile(path.join(home, '.gitconfig'), '[user]\n\tname = T\n\temail = t@example.invalid\n');
  now = Date.UTC(2026, 9, 1, 12, 0, 0);
});
afterEach(async () => {
  await removeTree(dir);
});

describe('project discovery (spec §13.1: ~/projects/*/ with a .hlg)', () => {
  it('lists folders with a .hlg and a valid slug, with their names, sorted', async () => {
    await fakeProject(path.join(home, 'projects', 'b-proj'), 'Bee');
    await fakeProject(path.join(home, 'projects', 'a-proj'), 'Ä Name');
    await fsp.mkdir(path.join(home, 'projects', 'no-hlg'));
    await fakeProject(path.join(home, 'projects', 'Bad Name'));
    await fakeProject(path.join(home, 'projects', 'con')); // a Windows device name is never a slug
    await fsp.writeFile(path.join(home, 'projects', 'file'), 'x');
    await fsp.mkdir(path.join(home, 'projects', 'hlg-dir', '.hlg'), { recursive: true });
    const list = await dirs().list();
    expect(list.map((p) => [p.slug, p.name])).toEqual([
      ['a-proj', 'Ä Name'],
      ['b-proj', 'Bee'],
    ]);
  });
  it('a missing ~/projects lists nothing', async () => {
    await removeTree(path.join(home, 'projects'));
    expect(await dirs().list()).toEqual([]);
  });
  it.skipIf(!POSIX)('POSIX: a symlinked project folder resolves only inside the home (cloud mode is Linux-only, spec §13)', async () => {
    await fakeProject(path.join(dir, 'outside', 'proj'));
    await fakeProject(path.join(home, 'elsewhere', 'proj'), 'Inside');
    await fsp.symlink(path.join(dir, 'outside', 'proj'), path.join(home, 'projects', 'evil'));
    await fsp.symlink(path.join(home, 'elsewhere', 'proj'), path.join(home, 'projects', 'good'));
    await fsp.symlink('../../outside/proj', path.join(home, 'projects', 'rel-evil'));
    await fsp.symlink(home, path.join(home, 'projects', 'home-itself'));
    const d = dirs();
    expect((await d.list()).map((p) => p.slug)).toEqual(['good']);
    expect(await d.resolve('evil')).toBeNull();
    expect(await d.resolve('rel-evil')).toBeNull();
    expect(await d.resolve('home-itself')).toBeNull();
    expect(await d.resolve('good')).toBe(await fsp.realpath(path.join(home, 'elsewhere', 'proj')));
  });
  it('resolve refuses invalid slugs without touching the disk', async () => {
    const d = dirs();
    for (const bad of ['', '..', '../x', 'a/b', 'A', '-a', 'a-', 'con', 'x'.repeat(41), 'a\u0000']) expect(await d.resolve(bad), bad).toBeNull();
  });
});

describe('create', () => {
  it('runs halugraph init in ~/projects/<slug> with the given name and a commit', async () => {
    const d = dirs();
    const root = await d.create('my-synth', { name: 'My Synth', description: 'a synth' });
    expect(root).toBe(await fsp.realpath(path.join(home, 'projects', 'my-synth')));
    const hlg = await fsp.readFile(path.join(root, '.hlg'), 'utf8');
    expect(hlg).toContain('My Synth');
    expect(execFileSync('git', ['log', '--format=%s'], { cwd: root, env: gitEnv(), encoding: 'utf8' })).toContain('halugraph: initialize project');
    // no leftovers of the staging folder
    expect(fs.readdirSync(path.join(home, 'projects'))).toEqual(['my-synth']);
    expect((await d.list()).map((p) => p.slug)).toEqual(['my-synth']);
  });
  it('(tracked prompts, spec §6.7) a new project stores its conversation, a template project asks', async () => {
    const choice = (root: string) => new Git(root, { env: gitEnv() }).conversationChoice();
    const d = dirs();
    const own = await d.create('mine', {});
    expect(await choice(own)).toBe('on');
    const clone = (async ({ dest }: { dest: string }) => {
      execFileSync('git', ['clone', '--quiet', own, dest], { env: gitEnv() });
      return { sha: '', branch: 'main' };
    }) as typeof cloneTemplate;
    const copy = await d.createFromTemplate('copy', { template: { id: 't', url: 'https://example.invalid/t.git' } }, { clone });
    expect(await choice(copy)).toBeNull();
  });
  it('defaults the name to the slug', async () => {
    const d = dirs();
    const root = await d.create('plain', {});
    expect(await d.readName(root)).toBe('plain');
  });
  it('refuses an existing name (folder, file or symlink) and invalid slugs', async () => {
    const d = dirs();
    await fsp.mkdir(path.join(home, 'projects', 'taken'));
    await fsp.writeFile(path.join(home, 'projects', 'file'), '');
    await expect(d.create('taken', {})).rejects.toMatchObject({ status: 409, code: 'exists' });
    await expect(d.create('file', {})).rejects.toMatchObject({ status: 409 });
    await expect(d.create('Bad', {})).rejects.toMatchObject({ status: 400 });
    await expect(d.create('nul', {})).rejects.toBeInstanceOf(ProjectError);
  });
});

describe('staging folders (spec §13.1, §13.8: never a half-made project)', () => {
  it('stagingPath gives .import- / .creating- / .template-<slug>-<12 hex> names that STAGING_RE (the start-up sweep) knows', () => {
    const d = dirs();
    for (const kind of ['import', 'creating', 'template', 'upload'] as const) {
      const p = d.stagingPath(kind, 'my-synth');
      expect(path.dirname(p)).toBe(path.join(home, 'projects'));
      expect(path.basename(p)).toMatch(new RegExp(`^\\.${kind}-my-synth-[0-9a-f]{12}$`));
      expect(STAGING_RE.exec(path.basename(p))?.[1]).toBe('my-synth');
    }
    expect(() => d.stagingPath('template', 'Bad Slug')).toThrow(ProjectError);
    for (const other of ['.template-x', '.templates-x-0123456789ab', 'template-x-0123456789ab', '.template-x-0123456789aB']) expect(STAGING_RE.test(other), other).toBe(false);
  });
  it.skipIf(!POSIX)('stagingLeftovers lists .template-* folders too, never a link or a file (POSIX: cloud mode is Linux-only, spec §13)', async () => {
    const projects = path.join(home, 'projects');
    await fsp.mkdir(path.join(projects, '.template-a-0123456789ab'));
    await fsp.mkdir(path.join(projects, '.creating-b-0123456789ab'));
    await fsp.mkdir(path.join(projects, '.import-c-0123456789ab'));
    await fsp.symlink(dir, path.join(projects, '.template-d-0123456789ab'));
    await fsp.writeFile(path.join(projects, '.template-e-0123456789ab'), '');
    await fsp.mkdir(path.join(projects, '.template-Bad-0123456789ab'));
    expect((await dirs().stagingLeftovers()).map((p) => path.basename(p))).toEqual(['.creating-b-0123456789ab', '.import-c-0123456789ab', '.template-a-0123456789ab']);
    // (M7, zip) a .zip's staging folder too
    await fsp.mkdir(path.join(projects, '.upload-f-0123456789ab'));
    expect((await dirs().stagingLeftovers()).map((p) => path.basename(p))).toContain('.upload-f-0123456789ab');
  });
});

describe.skipIf(!POSIX)('(M7, zip) createFromZip (spec §13.15) — cloud mode is Linux-only (spec §13)', () => {
  it('stages into .upload-<slug>-<12 hex>, renames into place; a taken name → 409 exists; any failure removes the staging folder; a full disk → 507', async () => {
    const d = dirs();
    const seen: string[] = [];
    const ok = async (o: { staging: string }) => {
      seen.push(path.basename(o.staging));
      await fakeProject(o.staging, 'From zip');
      return { warnings: [{ rule: 'history-empty' as const }], commit: 'x', history: false };
    };
    const made = await d.createFromZip('zipped', { zipFile: 'unused', file: 'z.zip' }, { importZip: ok });
    expect(made.root).toBe(path.join(home, 'projects', 'zipped'));
    expect(made.warnings).toEqual([{ rule: 'history-empty' }]);
    expect(seen[0]).toMatch(/^\.upload-zipped-[0-9a-f]{12}$/);
    await expect(d.createFromZip('zipped', { zipFile: 'unused', file: 'z.zip' }, { importZip: ok })).rejects.toMatchObject({ status: 409, code: 'exists' });
    const failing = async (o: { staging: string }) => {
      await fakeProject(o.staging, 'half');
      throw new ProjectError(422, 'refused');
    };
    await expect(d.createFromZip('fails', { zipFile: 'unused', file: 'z.zip' }, { importZip: failing })).rejects.toMatchObject({ status: 422 });
    const full = async (o: { staging: string }) => {
      await fsp.mkdir(o.staging);
      throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    };
    await expect(d.createFromZip('full', { zipFile: 'unused', file: 'z.zip' }, { importZip: full })).rejects.toMatchObject({ status: 507, code: 'full' });
    expect((await fsp.readdir(path.join(home, 'projects'))).filter((n) => n.startsWith('.'))).toEqual([]);
    // a name that appeared while importing
    const racing = async (o: { staging: string }) => {
      await fakeProject(o.staging, 'race');
      await fakeProject(path.join(home, 'projects', 'race'), 'other');
      return { warnings: [], commit: 'x', history: false };
    };
    await expect(d.createFromZip('race', { zipFile: 'unused', file: 'z.zip' }, { importZip: racing })).rejects.toMatchObject({ status: 409, code: 'exists' });
    expect((await fsp.readdir(path.join(home, 'projects'))).filter((n) => n.startsWith('.'))).toEqual([]);
  });
});

describe.skipIf(!POSIX)('createFromTemplate (spec §13.8 New project from a template) — cloud mode is Linux-only (spec §13)', () => {
  let served: string;
  let server: AnonymousGitServer;
  let tplDir: string;
  let url: string;
  const TEMPLATE_HLG = 'halugraph: 0.1.0\nname: haluworld\ndescription: Hello, world.\nmain: main\n';

  beforeAll(async () => {
    tplDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ws tpl ü-'));
    served = path.join(tplDir, 'served');
    const env = { PATH: process.env.PATH, HOME: tplDir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' };
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=M', '-c', 'user.email=m@example.invalid', ...args], { cwd, env, encoding: 'utf8' }).trim();
    const work = path.join(tplDir, 'work');
    await fsp.mkdir(work);
    git(work, 'init', '--quiet', '--initial-branch=main');
    await fsp.writeFile(path.join(work, '.hlg'), TEMPLATE_HLG);
    git(work, 'add', '-A');
    git(work, 'commit', '--quiet', '-m', 'first');
    await fsp.mkdir(path.join(work, 'graphs'));
    await fsp.writeFile(path.join(work, 'graphs', 'main.yml'), 'nodes: []\n');
    git(work, 'add', '-A');
    git(work, 'commit', '--quiet', '-m', 'second');
    const bare = path.join(served, 'templates', 'haluworld.git');
    await fsp.mkdir(path.dirname(bare), { recursive: true });
    git(tplDir, 'clone', '--quiet', '--bare', work, bare);
    server = await startAnonymousGitServer({ root: served });
    url = `${server.url}/templates/haluworld.git`;
  });
  afterAll(async () => {
    await server?.close();
    await removeTree(tplDir);
  });

  const template = () => ({ id: 'haluworld', url, insecureHttp: true });
  const log = (root: string) => execFileSync('git', ['log', '--format=%s|%an <%ae>'], { cwd: root, env: gitEnv(), encoding: 'utf8' }).trim().split('\n');

  it('clones into ~/projects/<slug> with the history; the title becomes .hlg name in one commit of .hlg alone, as the workspace user', async () => {
    const d = dirs();
    const root = await d.createFromTemplate('hello', { name: 'Hello there', template: template() });
    expect(root).toBe(await fsp.realpath(path.join(home, 'projects', 'hello')));
    expect(log(root)).toEqual(['halugraph: new project hello from the template haluworld|T <t@example.invalid>', 'second|M <m@example.invalid>', 'first|M <m@example.invalid>']);
    expect(execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: root, env: gitEnv(), encoding: 'utf8' }).trim()).toBe('.hlg');
    expect(await d.readName(root)).toBe('Hello there');
    expect(fs.readFileSync(path.join(root, '.hlg'), 'utf8')).toContain('description: Hello, world.');
    // (M7, zip; D31) its agent files differ from halugraph's (no opencode.json: listed), yet a template leaves no record
    expect((await agentFilesCheck(root, { paths: ['.hlg', 'graphs/main.yml'] })).count).toBeGreaterThan(0);
    expect(await readAgentFilesRecord(root)).toBeNull();
    expect(execFileSync('git', ['remote'], { cwd: root, env: gitEnv(), encoding: 'utf8' })).toBe('');
    expect(fs.readdirSync(path.join(home, 'projects'))).toEqual(['hello']);
    expect((await d.list()).map((p) => [p.slug, p.name])).toEqual([['hello', 'Hello there']]);
  });

  it('without a title the slug; an empty description keeps the template\'s; a given one replaces it', async () => {
    const d = dirs();
    const a = await d.createFromTemplate('plain', { description: '  ', template: template() });
    expect(await d.readName(a)).toBe('plain');
    expect(fs.readFileSync(path.join(a, '.hlg'), 'utf8')).toContain('description: Hello, world.');
    const b = await d.createFromTemplate('described', { description: 'My band\'s synth ✨', template: template() });
    expect(fs.readFileSync(path.join(b, '.hlg'), 'utf8')).toContain("description: My band's synth ✨");
  });

  it('when the dialog changes nothing (title = the template\'s name, no description) there is no extra commit', async () => {
    const root = await dirs().createFromTemplate('same', { name: 'haluworld', template: template() });
    expect(log(root)).toEqual(['second|M <m@example.invalid>', 'first|M <m@example.invalid>']);
    expect(fs.readFileSync(path.join(root, '.hlg'), 'utf8')).toBe(TEMPLATE_HLG);
  });

  it('a workspace without an identity commits as halugraph <halugraph@localhost>', async () => {
    await fsp.rm(path.join(home, '.gitconfig'));
    const root = await dirs().createFromTemplate('anon', { name: 'Anon', template: template() });
    expect(log(root)[0]).toBe('halugraph: new project anon from the template haluworld|halugraph <halugraph@localhost>');
  });

  it('a taken name → 409 exists, before the clone and when one appears during it; the staging folder is removed', async () => {
    const d = dirs();
    await fsp.mkdir(path.join(home, 'projects', 'taken'));
    await expect(d.createFromTemplate('taken', { template: template() })).rejects.toMatchObject({ status: 409, code: 'exists' });
    expect(fs.readdirSync(path.join(home, 'projects'))).toEqual(['taken']);
    const racing = d.createFromTemplate(
      'racing',
      { template: template() },
      {
        clone: async (o) => {
          const r = await cloneTemplate(o);
          await fsp.mkdir(path.join(home, 'projects', 'racing')); // made from a terminal meanwhile
          return r;
        },
      },
    );
    await expect(racing).rejects.toMatchObject({ status: 409, code: 'exists' });
    expect(fs.readdirSync(path.join(home, 'projects')).sort()).toEqual(['racing', 'taken']);
    expect(fs.readdirSync(path.join(home, 'projects', 'racing'))).toEqual([]); // the other folder is untouched
    await expect(d.createFromTemplate('Bad', { template: template() })).rejects.toMatchObject({ status: 400 });
  });

  it('a full disk (ENOSPC / EDQUOT) → 507 full; any refusal of the clone passes through; nothing is left', async () => {
    const d = dirs();
    for (const code of ['ENOSPC', 'EDQUOT']) {
      const e = await d
        .createFromTemplate('full', { template: template() }, {
          clone: async (o) => {
            await fsp.mkdir(o.dest);
            await fsp.writeFile(path.join(o.dest, 'partial'), 'x');
            throw Object.assign(new Error(`write failed: ${code}`), { code });
          },
        })
        .catch((x: unknown) => x);
      expect(e).toMatchObject({ status: 507, code: 'full' });
      expect(fs.readdirSync(path.join(home, 'projects'))).toEqual([]);
    }
    await expect(d.createFromTemplate('gone', { template: { id: 'gone', url: `${server.url}/templates/gone.git`, insecureHttp: true } })).rejects.toMatchObject({ status: 502, code: 'template-unavailable' });
    expect(fs.readdirSync(path.join(home, 'projects'))).toEqual([]);
  });
});

describe('rename and trash', () => {
  it('renames the folder; refuses a taken or invalid target and a missing source', async () => {
    const d = dirs();
    await fakeProject(path.join(home, 'projects', 'old'));
    await fakeProject(path.join(home, 'projects', 'other'));
    await d.rename('old', 'new');
    expect(fs.existsSync(path.join(home, 'projects', 'new', '.hlg'))).toBe(true);
    expect(fs.existsSync(path.join(home, 'projects', 'old'))).toBe(false);
    await expect(d.rename('new', 'other')).rejects.toMatchObject({ status: 409, code: 'exists' });
    await expect(d.rename('missing', 'x')).rejects.toMatchObject({ status: 404 });
    await expect(d.rename('new', 'BAD')).rejects.toMatchObject({ status: 400 });
    await expect(d.rename('new', 'new')).rejects.toMatchObject({ status: 409 });
  });
  it('moves to ~/.halugraph-trash/<slug>-<yyyymmddThhmmssZ>/, twice in one second gets a suffix', async () => {
    const d = dirs();
    await fakeProject(path.join(home, 'projects', 'p'));
    expect(await d.trash('p')).toBe('p-20261001T120000Z');
    await fakeProject(path.join(home, 'projects', 'p'));
    expect(await d.trash('p')).toBe('p-20261001T120000Z-2');
    expect(fs.readdirSync(path.join(home, '.halugraph-trash')).sort()).toEqual(['p-20261001T120000Z', 'p-20261001T120000Z-2']);
    await expect(d.trash('p')).rejects.toMatchObject({ status: 404 });
  });
  it.skipIf(!POSIX)('POSIX: trashing a symlinked project moves the link, never the target (cloud mode is Linux-only, spec §13)', async () => {
    const d = dirs();
    await fakeProject(path.join(home, 'elsewhere', 'proj'));
    await fsp.symlink(path.join(home, 'elsewhere', 'proj'), path.join(home, 'projects', 'linked'));
    const name = await d.trash('linked');
    expect(fs.lstatSync(path.join(home, '.halugraph-trash', name)).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(home, 'elsewhere', 'proj', '.hlg'))).toBe(true);
    await d.emptyTrash();
    expect(fs.existsSync(path.join(home, 'elsewhere', 'proj', '.hlg'))).toBe(true);
  });
  it('purges entries older than 7 days by their trash name only (never by mtime) and empties on request', async () => {
    const d = dirs();
    const trash = path.join(home, '.halugraph-trash');
    await fsp.mkdir(path.join(trash, 'old-20260920T000000Z', 'x'), { recursive: true });
    await fsp.mkdir(path.join(trash, 'old-20260920T000000Z-2'), { recursive: true });
    await fsp.mkdir(path.join(trash, 'new-20260930T000000Z'), { recursive: true });
    await fsp.mkdir(path.join(trash, 'odd name'), { recursive: true });
    await fsp.utimes(path.join(trash, 'odd name'), new Date(now - 30 * 86400_000), new Date(now - 30 * 86400_000));
    expect((await d.purgeTrash()).sort()).toEqual(['old-20260920T000000Z', 'old-20260920T000000Z-2']);
    expect(fs.readdirSync(trash).sort()).toEqual(['new-20260930T000000Z', 'odd name']);
    await d.emptyTrash();
    expect(fs.readdirSync(trash)).toEqual([]);
    // no trash folder at all is fine
    await removeTree(trash);
    expect(await d.purgeTrash()).toEqual([]);
    await d.emptyTrash();
  });
});

describe.skipIf(!POSIX)('a ~/.halugraph-trash that is no real folder is never followed (finding #46; POSIX: cloud mode is Linux-only, spec §13)', () => {
  const eightDaysAgo = () => new Date(now - 8 * 86400_000);

  it('a link to the home: purge and empty delete nothing (not ~/projects, not ~/.claude)', async () => {
    await fakeProject(path.join(home, 'projects', 'p'));
    await fsp.mkdir(path.join(home, '.claude'));
    await fsp.writeFile(path.join(home, '.claude', '.credentials.json'), '{}');
    for (const f of ['projects', '.claude']) await fsp.utimes(path.join(home, f), eightDaysAgo(), eightDaysAgo());
    await fsp.symlink('.', path.join(home, '.halugraph-trash'));
    const d = dirs();
    expect(await d.purgeTrash()).toEqual([]);
    await d.emptyTrash();
    expect(fs.readdirSync(home).sort()).toEqual(['.claude', '.gitconfig', '.halugraph-trash', 'projects']);
    expect(fs.existsSync(path.join(home, 'projects', 'p', '.hlg'))).toBe(true);
    expect(fs.existsSync(path.join(home, '.claude', '.credentials.json'))).toBe(true);
  });

  it('a link to another folder: entries with expired trash names there stay; trashing refuses (409) and moves nothing', async () => {
    const elsewhere = path.join(dir, 'elsewhere');
    await fsp.mkdir(path.join(elsewhere, 'old-20260920T000000Z'), { recursive: true });
    await fsp.symlink(elsewhere, path.join(home, '.halugraph-trash'));
    const d = dirs();
    expect(await d.purgeTrash()).toEqual([]);
    await d.emptyTrash();
    expect(fs.readdirSync(elsewhere)).toEqual(['old-20260920T000000Z']);
    await fakeProject(path.join(home, 'projects', 'p'));
    await expect(d.trash('p')).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/halugraph-trash/) });
    expect(fs.existsSync(path.join(home, 'projects', 'p', '.hlg'))).toBe(true);
    expect(fs.readdirSync(elsewhere)).toEqual(['old-20260920T000000Z']);
  });

  it('a file or a dangling link: purge and empty are no-ops, trashing refuses', async () => {
    await fakeProject(path.join(home, 'projects', 'p'));
    const d = dirs();
    await fsp.writeFile(path.join(home, '.halugraph-trash'), 'mine');
    expect(await d.purgeTrash()).toEqual([]);
    await d.emptyTrash();
    await expect(d.trash('p')).rejects.toMatchObject({ status: 409 });
    expect(fs.readFileSync(path.join(home, '.halugraph-trash'), 'utf8')).toBe('mine');
    await fsp.rm(path.join(home, '.halugraph-trash'));
    await fsp.symlink(path.join(dir, 'nowhere'), path.join(home, '.halugraph-trash'));
    expect(await d.purgeTrash()).toEqual([]);
    await expect(d.trash('p')).rejects.toMatchObject({ status: 409 });
    expect(fs.existsSync(path.join(dir, 'nowhere'))).toBe(false);
    expect(fs.existsSync(path.join(home, 'projects', 'p', '.hlg'))).toBe(true);
  });
});
