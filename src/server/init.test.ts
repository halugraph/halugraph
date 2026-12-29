import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseHlgYaml } from '../shared/yaml';
import { HALUGRAPH_VERSION } from '../shared/version';
import { Git } from './git';
import { INIT_COMMIT_MESSAGE, REQUIRED_GITIGNORE, ensureGitignoreRules, initProject, isProject, oneLine } from './init';
import { isStoreError } from './paths';
import { ProjectStore } from './store';
import { rmrf } from './fsutil';

const tmpDirs: string[] = [];
async function tmp(prefix = 'hlg-init-'): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => rmrf(d)));
});

let env: NodeJS.ProcessEnv;
beforeAll(async () => {
  const home = await tmp('hlg-init-home-');
  const cfg = path.join(home, 'gitconfig');
  await fsp.writeFile(cfg, '');
  env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' });
}

const NOW = new Date('2026-09-28T18:00:00.000Z');

/** A tiny template so most tests stay fast; one test uses the real one. */
async function miniTemplate(): Promise<string> {
  const t = await tmp('hlg-init-tpl-');
  await fsp.writeFile(path.join(t, '_hlg'), '# marker\nhalugraph: {{HALUGRAPH_VERSION}}\nname: >-\n  {{PROJECT_NAME}}\ndescription: >-\n  {{PROJECT_DESCRIPTION}}\nmain: main\ncreated: {{CREATED}}\n');
  await fsp.writeFile(path.join(t, '_gitignore'), 'util/instance.json\nutil/*.sock\n');
  await fsp.writeFile(path.join(t, 'README.md'), '# {{PROJECT_NAME}}\n');
  await fsp.mkdir(path.join(t, 'graphs'));
  await fsp.writeFile(path.join(t, 'graphs', 'main.yml'), 'description: ""\nnodes: []\n');
  await fsp.mkdir(path.join(t, 'tools', 'cmd'), { recursive: true });
  await fsp.writeFile(path.join(t, 'tools', 'cmd', 'halugraph-client'), '#!/usr/bin/env python3\n');
  return t;
}

async function readHlg(root: string) {
  const parsed = parseHlgYaml(await fsp.readFile(path.join(root, '.hlg'), 'utf8'));
  expect(parsed.diagnostics).toEqual([]);
  return parsed.value;
}

describe('oneLine', () => {
  it('collapses line breaks and trims', () => {
    expect(oneLine('  a\n b \r\n\n c  ')).toBe('a b c');
    expect(oneLine('')).toBe('');
    expect(oneLine('tab\there')).toBe('tab\there');
  });
});

describe('ensureGitignoreRules', () => {
  it('appends only the missing rules, keeps CRLF line endings, handles empty files', async () => {
    const dir = await tmp();
    const crlf = path.join(dir, 'crlf');
    await fsp.writeFile(crlf, 'a\r\n  util/instance.json  \r\n');
    expect(await ensureGitignoreRules(crlf)).toBe(true);
    const text = await fsp.readFile(crlf, 'utf8');
    expect(text.startsWith('a\r\n  util/instance.json  \r\n\r\n# halugraph')).toBe(true);
    expect(text.replace(/\r\n/g, '')).not.toContain('\n'); // no bare LF introduced
    expect(text.split('\r\n').filter((l) => l.trim() === 'util/instance.json')).toHaveLength(1);
    expect(await ensureGitignoreRules(crlf)).toBe(false); // idempotent

    const empty = path.join(dir, 'empty');
    await fsp.writeFile(empty, '');
    expect(await ensureGitignoreRules(empty)).toBe(true);
    const lines = (await fsp.readFile(empty, 'utf8')).split('\n');
    expect(lines[0]).toMatch(/^# halugraph/);
    expect(lines.slice(1, -1)).toEqual([...REQUIRED_GITIGNORE]);
  });

  it('leaves complete files, folders and missing paths alone', async () => {
    const dir = await tmp();
    const full = path.join(dir, 'full');
    const content = `${REQUIRED_GITIGNORE.join('\n')}\n`;
    await fsp.writeFile(full, content);
    expect(await ensureGitignoreRules(full)).toBe(false);
    expect(await fsp.readFile(full, 'utf8')).toBe(content);
    await fsp.mkdir(path.join(dir, 'folder'));
    expect(await ensureGitignoreRules(path.join(dir, 'folder'))).toBe(false);
    expect(await ensureGitignoreRules(path.join(dir, 'missing'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'missing'))).toBe(false);
  });
});

describe('isProject', () => {
  it('is true only when .hlg is a file', async () => {
    const dir = await tmp();
    expect(await isProject(dir)).toBe(false);
    expect(await isProject(path.join(dir, 'missing'))).toBe(false);
    await fsp.mkdir(path.join(dir, '.hlg'));
    expect(await isProject(dir)).toBe(false);
    const other = await tmp();
    await fsp.writeFile(path.join(other, '.hlg'), 'name: x\n');
    expect(await isProject(other)).toBe(true);
  });
});

describe('initProject', () => {
  it('seeds the real template into a new nested folder, git-inits and commits', async () => {
    const root = path.join(await tmp(), 'new projects', 'my synth ü');
    const res = await initProject(root, { now: NOW, git: { env } });
    expect(res.root).toBe(root);
    expect(res.gitInitialized).toBe(true);
    expect(res.skipped).toEqual([]);
    expect(res.created).toContain('.hlg');
    expect(res.created).toContain('AGENTS.md');
    expect(res.created).toContain('tools/cmd/halugraph-client');
    expect(await isProject(root)).toBe(true);
    const hlg = await readHlg(root);
    expect(hlg).toMatchObject({ halugraph: HALUGRAPH_VERSION, name: 'my synth ü', description: '', main: 'main', created: NOW.toISOString() });
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(git(root, 'log', '--format=%s').trim()).toBe(INIT_COMMIT_MESSAGE);
    expect(INIT_COMMIT_MESSAGE).toBe('halugraph: initialize project');
    expect(git(root, 'status', '--porcelain')).toBe('');
    expect(git(root, 'ls-files', '-s', 'tools/cmd/halugraph-client')).toMatch(/^100755 /);
    expect(git(root, 'ls-files', '.hlg', '.gitignore').trim().split('\n').sort()).toEqual(['.gitignore', '.hlg']);
  });

  it('writes name and description exactly, even with YAML-hostile characters', async () => {
    const root = await tmp();
    const name = 'yes: "quoted" #hash ü 🎛️ @at `tick';
    const description = 'multi\nline: description\n\n- with a dash';
    await initProject(root, { name, description, now: NOW, git: { env }, templateDir: await miniTemplate() });
    const hlg = await readHlg(root);
    expect(hlg.name).toBe(name);
    expect(hlg.description).toBe('multi line: description - with a dash');
    expect(await fsp.readFile(path.join(root, 'README.md'), 'utf8')).toBe(`# ${name}\n`);
  });

  it('falls back to the folder name for a blank name', async () => {
    const root = path.join(await tmp(), 'folder name');
    await initProject(root, { name: '  \n ', now: NOW, git: { env }, templateDir: await miniTemplate() });
    expect((await readHlg(root)).name).toBe('folder name');
  });

  it('repairs a .hlg the template substitution could not express', async () => {
    const t = await miniTemplate();
    // a template whose raw substitution would produce broken YAML for this name
    await fsp.writeFile(path.join(t, '_hlg'), 'halugraph: {{HALUGRAPH_VERSION}}\nname: {{PROJECT_NAME}}\ndescription: {{PROJECT_DESCRIPTION}}\nmain: main\n');
    const root = await tmp();
    await initProject(root, { name: 'a: b: [c', description: '{x', now: NOW, git: { env }, templateDir: t });
    expect(await readHlg(root)).toMatchObject({ name: 'a: b: [c', description: '{x', main: 'main', halugraph: HALUGRAPH_VERSION });
  });

  it('never overwrites existing files and commits what is in the folder', async () => {
    const root = await tmp();
    await fsp.writeFile(path.join(root, 'README.md'), 'mine');
    await fsp.writeFile(path.join(root, 'notes.txt'), 'user file');
    const res = await initProject(root, { now: NOW, git: { env }, templateDir: await miniTemplate() });
    expect(res.skipped).toEqual(['README.md']);
    expect(await fsp.readFile(path.join(root, 'README.md'), 'utf8')).toBe('mine');
    expect(git(root, 'ls-files').split('\n')).toContain('notes.txt');
  });

  it('is idempotent: a second run creates nothing and makes no commit', async () => {
    const root = await tmp();
    const t = await miniTemplate();
    const first = await initProject(root, { now: NOW, git: { env }, templateDir: t });
    const second = await initProject(root, { now: new Date(), git: { env }, templateDir: t });
    expect(second.created).toEqual([]);
    expect(second.skipped).toEqual(first.created);
    expect(second.commit).toBeNull();
    expect(second.gitInitialized).toBe(false);
    expect(git(root, 'rev-list', '--count', 'HEAD').trim()).toBe('1');
  });

  it('restores deleted template files on re-init and commits them', async () => {
    const root = await tmp();
    const t = await miniTemplate();
    await initProject(root, { now: NOW, git: { env }, templateDir: t });
    await fsp.rm(path.join(root, 'README.md'));
    // restoring an uncommitted deletion with identical content leaves nothing to commit
    const restored = await initProject(root, { now: NOW, git: { env }, templateDir: t });
    expect(restored.created).toEqual(['README.md']);
    expect(restored.commit).toBeNull();
    // after the deletion was committed, re-init restores the file and commits it
    await fsp.rm(path.join(root, 'README.md'));
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'drop readme');
    const again = await initProject(root, { now: NOW, git: { env }, templateDir: t });
    expect(again.created).toEqual(['README.md']);
    expect(again.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  it('uses an existing repository rooted at the folder without re-initializing it', async () => {
    const root = await tmp();
    git(root, 'init', '-q');
    await fsp.writeFile(path.join(root, 'old.txt'), 'x');
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'existing history');
    const before = git(root, 'rev-parse', 'HEAD').trim();
    const res = await initProject(root, { now: NOW, git: { env }, templateDir: await miniTemplate() });
    expect(res.gitInitialized).toBe(false);
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(git(root, 'rev-parse', 'HEAD~1').trim()).toBe(before);
  });

  it('inside a parent repository: no nested repository and no commit', async () => {
    const parent = await tmp('hlg-init-parent-');
    git(parent, 'init', '-q');
    const root = path.join(parent, 'sub project');
    const res = await initProject(root, { now: NOW, git: { env }, templateDir: await miniTemplate() });
    expect(res.gitInitialized).toBe(false);
    expect(res.commit).toBeNull();
    expect(fs.existsSync(path.join(root, '.git'))).toBe(false);
    expect(await new Git(root, { env }).head()).toBeNull();
    expect(await isProject(root)).toBe(true);
  });

  it('inside a parent repository that ignores the folder: own repository + commit, and saves work', async () => {
    const parent = await tmp('hlg-init-dotfiles-');
    git(parent, 'init', '-q');
    await fsp.writeFile(path.join(parent, '.gitignore'), '*\n!.gitignore\n'); // a $HOME dotfiles repo
    const root = path.join(parent, 'projects', 'my synth');
    const res = await initProject(root, { now: NOW, git: { env }, templateDir: await miniTemplate() });
    expect(res.gitInitialized).toBe(true);
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(fs.existsSync(path.join(root, '.git'))).toBe(true);
    const repoGit = new Git(root, { env });
    expect(await repoGit.toplevel()).toBe(root);
    await fsp.writeFile(path.join(root, 'graphs', 'main.yml'), 'description: changed\nnodes: []\n');
    expect(await repoGit.commitAll('Save: graphs main')).toMatch(/^[0-9a-f]{40}$/);
  });

  it('adds the required ignore rules to an existing .gitignore (keeping the user’s lines) and is idempotent', async () => {
    const root = await tmp();
    git(root, 'init', '-q');
    await fsp.writeFile(path.join(root, '.gitignore'), '# mine\n*.log\nnode_modules/'); // no trailing newline
    const res = await initProject(root, { now: NOW, git: { env }, templateDir: await miniTemplate() });
    expect(res.skipped).toContain('.gitignore');
    const text = await fsp.readFile(path.join(root, '.gitignore'), 'utf8');
    expect(text.startsWith('# mine\n*.log\nnode_modules/\n')).toBe(true);
    const lines = text.split('\n').map((l) => l.trim());
    for (const rule of REQUIRED_GITIGNORE) expect(lines, rule).toContain(rule);
    expect(lines.filter((l) => l === 'node_modules/')).toHaveLength(1); // present already → not repeated
    // the runtime files and build outputs are really ignored, and nothing is left uncommitted
    await fsp.mkdir(path.join(root, 'agents', 'compiles', 'build', 'x'), { recursive: true });
    await fsp.writeFile(path.join(root, 'agents', 'compiles', 'build', 'x', 'index.html'), '<h1>');
    await fsp.mkdir(path.join(root, 'util'), { recursive: true });
    await fsp.writeFile(path.join(root, 'util', 'instance.json'), '{}');
    expect(git(root, 'status', '--porcelain')).toBe('');
    expect(git(root, 'ls-files').split('\n')).toContain('.gitignore');
    await initProject(root, { now: NOW, git: { env }, templateDir: await miniTemplate() });
    expect(await fsp.readFile(path.join(root, '.gitignore'), 'utf8')).toBe(text);
  });

  it('re-running init on a complete project does not commit the user’s pending changes', async () => {
    const root = await tmp();
    const t = await miniTemplate();
    await initProject(root, { now: NOW, git: { env }, templateDir: t });
    await fsp.writeFile(path.join(root, 'README.md'), 'work in progress');
    const again = await initProject(root, { now: NOW, git: { env }, templateDir: t });
    expect(again.commit).toBeNull();
    expect(git(root, 'status', '--porcelain').trim()).toBe('M README.md');
  });

  // In a repository the user already works in, init commits only what it created (and the .gitignore
  // rules it added) — never the user's own pending edits, staged or not.
  it('re-init restoring template files commits only those files; the user’s pending work stays pending', async () => {
    const root = await tmp();
    const t = await miniTemplate();
    await initProject(root, { now: NOW, git: { env }, templateDir: t });
    await fsp.rm(path.join(root, 'README.md'));
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'drop readme');
    await fsp.writeFile(path.join(root, 'graphs', 'main.yml'), 'description: "half done"\nnodes: []\n'); // unstaged edit
    await fsp.writeFile(path.join(root, 'sketch notes.txt'), 'ideas'); // untracked
    await fsp.writeFile(path.join(root, 'staged.txt'), 'staged');
    git(root, 'add', 'staged.txt'); // staged by the user
    const again = await initProject(root, { now: NOW, git: { env }, templateDir: t });
    expect(again.created).toEqual(['README.md']);
    expect(again.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(git(root, 'show', '--name-only', '--format=%s', 'HEAD').trim().split('\n')).toEqual([INIT_COMMIT_MESSAGE, '', 'README.md']);
    expect(git(root, 'status', '--porcelain').split('\n').filter(Boolean).sort()).toEqual([' M graphs/main.yml', '?? "sketch notes.txt"', 'A  staged.txt']);
  });

  it('init in an existing repository commits the seeded files and the amended .gitignore only', async () => {
    const root = await tmp();
    git(root, 'init', '-q');
    await fsp.writeFile(path.join(root, 'old.txt'), 'x');
    await fsp.writeFile(path.join(root, '.gitignore'), '*.md\n'); // the user's; README.md is ignored by it
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'existing history');
    await fsp.writeFile(path.join(root, 'old.txt'), 'pending edit');
    const res = await initProject(root, { now: NOW, git: { env }, templateDir: await miniTemplate() });
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    const committed = git(root, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort();
    expect(committed).toEqual(['.gitignore', '.hlg', 'graphs/main.yml', 'tools/cmd/halugraph-client']);
    expect(git(root, 'status', '--porcelain').trim()).toBe('M old.txt');
    expect(fs.existsSync(path.join(root, 'README.md'))).toBe(true); // created, but ignored by the user's rules
    expect(git(root, 'ls-tree', 'HEAD', 'tools/cmd/halugraph-client')).toMatch(/^100755 /);
  });

  it('the launcher is committed as 100755 where git ignores the executable bit (core.fileMode=false: Windows), in an existing repository too', async () => {
    const root = await tmp('hlg init mode ü-');
    git(root, 'init', '-q');
    git(root, 'config', 'core.fileMode', 'false');
    await fsp.writeFile(path.join(root, 'old.txt'), 'x');
    git(root, 'add', '-A');
    git(root, '-c', 'user.name=u', '-c', 'user.email=u@x', 'commit', '-q', '-m', 'existing history');
    await fsp.writeFile(path.join(root, 'staged.txt'), 's');
    git(root, 'add', 'staged.txt'); // the user's staged work stays staged
    const res = await initProject(root, { now: NOW, git: { env }, templateDir: await miniTemplate() });
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(git(root, 'ls-tree', 'HEAD', 'tools/cmd/halugraph-client')).toMatch(/^100755 /);
    expect(git(root, 'ls-files', '-s', 'tools/cmd/halugraph-client')).toMatch(/^100755 /);
    expect(git(root, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n')).not.toContain('staged.txt');
    expect(git(root, 'status', '--porcelain').trim()).toBe('A  staged.txt');
  });

  it('init in a repository without commits yet keeps the user’s staged files staged', async () => {
    const root = await tmp();
    git(root, 'init', '-q');
    await fsp.writeFile(path.join(root, 'mine.txt'), 'x');
    git(root, 'add', 'mine.txt');
    const res = await initProject(root, { now: NOW, git: { env }, templateDir: await miniTemplate() });
    expect(res.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(git(root, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n')).not.toContain('mine.txt');
    expect(git(root, 'status', '--porcelain').trim()).toBe('A  mine.txt');
  });

  it('seeds the real template with a hostile name: every JSON / YAML file still parses', async () => {
    const root = await tmp();
    const name = 'a: "b" {c} [d] #e \\ ü 🎛️';
    await initProject(root, { name, description: name, now: NOW, git: { env } });
    const files = git(root, 'ls-files').trim().split('\n');
    for (const rel of files.filter((f) => f.endsWith('.json'))) {
      expect(() => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8')), rel).not.toThrow();
    }
    const { ctx, diagnostics } = await new ProjectStore(root).loadContext();
    expect(diagnostics).toEqual([]);
    expect(ctx.main).toBe('main');
    expect((await readHlg(root)).name).toBe(name);
  });

  it('the real template’s .gitignore contains every rule spec §2 requires', async () => {
    const root = await tmp();
    await initProject(root, { now: NOW, git: { env } });
    const lines = (await fsp.readFile(path.join(root, '.gitignore'), 'utf8')).split('\n').map((l) => l.trim());
    expect(REQUIRED_GITIGNORE).toEqual(['node_modules/', 'util/*.sock', 'util/instance.json', 'agents/tmp/*', '!agents/tmp/README.md', 'agents/compiles/build/', 'agents/compiles/node_modules/', '.claude/settings.local.json', 'CLAUDE.local.md']);
    for (const rule of REQUIRED_GITIGNORE) expect(lines, rule).toContain(rule);
    // (plugins, spec §2) Claude Code's personal files stay out of saves even where git's global excludes do not apply
    const empty = path.join(await tmp(), 'empty excludes');
    await fsp.writeFile(empty, '');
    for (const rel of ['.claude/settings.local.json', 'CLAUDE.local.md']) git(root, '-c', `core.excludesFile=${empty}`, 'check-ignore', '-q', rel);
  });

  it("(plugins) a folder that already holds Claude Code's personal files (no repository yet): init works, they stay untracked", async () => {
    const root = await tmp();
    await fsp.mkdir(path.join(root, '.claude'));
    await fsp.writeFile(path.join(root, '.claude', 'settings.local.json'), '{"permissions":{"allow":["Bash(ls)"]}}');
    await fsp.writeFile(path.join(root, 'CLAUDE.local.md'), '# my notes');
    const result = await initProject(root, { now: NOW, git: { env } });
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/);
    const tracked = git(root, 'ls-files').split('\n');
    expect(tracked).toContain('.claude/settings.json');
    expect(tracked).not.toContain('.claude/settings.local.json');
    expect(tracked).not.toContain('CLAUDE.local.md');
    expect(await fsp.readFile(path.join(root, 'CLAUDE.local.md'), 'utf8')).toBe('# my notes');
  });

  it('refuses when git is missing, before touching the folder', async () => {
    const root = path.join(await tmp(), 'never created');
    const err = await initProject(root, { now: NOW, git: { env, binary: '/nonexistent/git' }, templateDir: await miniTemplate() }).catch((e: unknown) => e);
    expect(isStoreError(err)).toBe(true);
    expect((err as Error).message).toMatch(/git/);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('refuses a path that is a file', async () => {
    const dir = await tmp();
    const file = path.join(dir, 'file');
    await fsp.writeFile(file, 'x');
    const err = await initProject(file, { now: NOW, git: { env }, templateDir: await miniTemplate() }).catch((e: unknown) => e);
    expect(isStoreError(err)).toBe(true);
    expect((err as { status: number }).status).toBe(400);
  });

  it('accepts a relative path', async () => {
    const dir = await tmp();
    const rel = path.relative(process.cwd(), path.join(dir, 'rel project'));
    const res = await initProject(rel, { now: NOW, git: { env }, templateDir: await miniTemplate() });
    expect(res.root).toBe(path.join(dir, 'rel project'));
    expect(await isProject(res.root)).toBe(true);
  });

  it('defaults created to the current time', async () => {
    const root = await tmp();
    const before = Date.now();
    await initProject(root, { git: { env }, templateDir: await miniTemplate() });
    const created = Date.parse((await readHlg(root)).created ?? '');
    expect(created).toBeGreaterThanOrEqual(before - 1000);
    expect(created).toBeLessThanOrEqual(Date.now() + 1000);
  });
});

describe('(tracked prompts, spec §2.2, §6.7) the stored conversation', () => {
  const choice = (root: string): Promise<'on' | 'off' | null> => new Git(root, { env }).conversationChoice();

  it('on when one call creates the project and its repository; the user\'s later choice survives another init', async () => {
    const root = path.join(await tmp(), 'new ü');
    const templateDir = await miniTemplate();
    await initProject(root, { now: NOW, git: { env }, templateDir });
    expect(await choice(root)).toBe('on');
    expect(fs.existsSync(path.join(root, 'agents', 'conversation'))).toBe(false);
    await new Git(root, { env }).setConversationChoice('off');
    await initProject(root, { now: NOW, git: { env }, templateDir });
    expect(await choice(root)).toBe('off');
  });

  it('nothing is set in a repository that was there, for a nested project, a clone, or when .hlg was there already', async () => {
    const templateDir = await miniTemplate();
    const own = await tmp();
    git(own, 'init', '--quiet');
    await initProject(own, { now: NOW, git: { env }, templateDir });
    expect(await choice(own)).toBeNull();
    const nested = path.join(own, 'sub');
    await initProject(nested, { now: NOW, git: { env }, templateDir });
    expect(await choice(nested)).toBeNull();
    expect(git(own, 'config', '--local', '--list')).not.toMatch(/halugraph/);

    const fresh = path.join(await tmp(), 'fresh');
    await initProject(fresh, { now: NOW, git: { env }, templateDir });
    const clone = path.join(await tmp(), 'clone');
    git(own, 'clone', '--quiet', fresh, clone);
    await fsp.rm(path.join(clone, 'README.md'));
    await initProject(clone, { now: NOW, git: { env }, templateDir });
    expect(await choice(clone)).toBeNull();

    // a project whose .git is gone (unpacked without history): a new repository, not a new project
    const unpacked = await tmp();
    await fsp.writeFile(path.join(unpacked, '.hlg'), 'halugraph: 0.1.0\nname: x\ndescription: ""\nmain: main\n');
    const res = await initProject(unpacked, { now: NOW, git: { env }, templateDir });
    expect(res.gitInitialized).toBe(true);
    expect(await choice(unpacked)).toBeNull();
  });
});
