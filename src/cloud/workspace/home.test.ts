import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../../server/testSpawn';
import { emailHostOf, identityFromEnv, parseHostName, parseIdentity, seedGitConfig, seedHome, workspaceEmail } from './home';

let dir: string;
beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ws home ä-'));
});
afterEach(async () => {
  await removeTree(dir);
});

function gitConfig(file: string, key: string): string {
  return execFileSync('git', ['config', '--file', file, '--get', key], { encoding: 'utf8' }).trim();
}

describe('seedHome (spec §13.4 first start)', () => {
  it('creates ~/projects and ~/.gitconfig with the GitHub name and noreply address', async () => {
    const home = path.join(dir, 'home');
    await fsp.mkdir(home);
    const r = await seedHome({ home, identity: { id: 1234567, login: 'skmp', name: 'Stefanos "K" M\n[core]\n\tfsmonitor = evil' }, skelDir: null });
    expect(r.seeded).toBe(true);
    expect(fs.statSync(path.join(home, 'projects')).isDirectory()).toBe(true);
    const cfg = path.join(home, '.gitconfig');
    expect(gitConfig(cfg, 'user.name')).toBe('Stefanos "K" M [core] fsmonitor = evil');
    expect(gitConfig(cfg, 'user.email')).toBe('1234567+skmp@users.noreply.github.com');
    // the injected section header stayed inside the value
    expect(() => gitConfig(cfg, 'core.fsmonitor')).toThrow();
  });
  it('uses the login when there is no name, and leaves an existing .gitconfig alone', async () => {
    const home = path.join(dir, 'home');
    await fsp.mkdir(home);
    await seedHome({ home, identity: { id: 1, login: 'some-artist' }, skelDir: null });
    expect(gitConfig(path.join(home, '.gitconfig'), 'user.name')).toBe('some-artist');
    await fsp.writeFile(path.join(home, '.gitconfig'), '[user]\n\tname = Mine\n');
    const again = await seedHome({ home, identity: { id: 1, login: 'renamed' }, skelDir: null });
    expect(again.seeded).toBe(false);
    expect(gitConfig(path.join(home, '.gitconfig'), 'user.name')).toBe('Mine');
  });
  it('a password user (id 2^50 + n, auth: password) gets <login>@<public host>, never a GitHub noreply address', async () => {
    const home = path.join(dir, 'home');
    await fsp.mkdir(home);
    const alice = { id: 2 ** 50 + 1, login: 'alice', name: 'Alice A' };
    const r = await seedHome({ home, identity: alice, skelDir: null, emailHost: 'halugraph.com' });
    expect(r).toEqual({ seeded: true });
    const cfg = path.join(home, '.gitconfig');
    expect(gitConfig(cfg, 'user.name')).toBe('Alice A');
    expect(gitConfig(cfg, 'user.email')).toBe('alice@halugraph.com');
    expect(fs.readFileSync(cfg, 'utf8')).not.toMatch(/noreply/);
    expect(fs.readdirSync(home).sort()).toEqual(['.gitconfig', 'projects']); // no temporary file left
  });
  it('seedGitConfig: concurrent callers write one .gitconfig, and never over one the user made', async () => {
    const home = path.join(dir, 'home');
    await fsp.mkdir(home);
    const carol = { id: 2 ** 50 + 3, login: 'carol' };
    const wrote = await Promise.all(Array.from({ length: 6 }, () => seedGitConfig({ home, identity: carol, emailHost: 'halugraph.com' })));
    expect(wrote.filter(Boolean).length).toBe(1);
    expect(gitConfig(path.join(home, '.gitconfig'), 'user.email')).toBe('carol@halugraph.com');
    expect(fs.readdirSync(home)).toEqual(['.gitconfig']);
    // a .gitconfig made while git writes the temporary file wins
    const other = path.join(dir, 'other home');
    await fsp.mkdir(other);
    const mine = '[user]\n\temail = carol@mine.example\n';
    const seeding = seedGitConfig({ home: other, identity: carol, emailHost: 'halugraph.com' });
    await fsp.writeFile(path.join(other, '.gitconfig'), mine);
    expect(await seeding).toBe(false);
    expect(fs.readFileSync(path.join(other, '.gitconfig'), 'utf8')).toBe(mine);
    expect(fs.readdirSync(other)).toEqual(['.gitconfig']);
  });
  it('a password user without a known public host: no .gitconfig yet (it comes with the first project start)', async () => {
    const home = path.join(dir, 'home');
    await fsp.mkdir(home);
    const r = await seedHome({ home, identity: { id: 2 ** 50 + 7, login: 'bob' }, skelDir: null });
    expect(r).toEqual({ seeded: false, needsEmailHost: true });
    expect(fs.existsSync(path.join(home, '.gitconfig'))).toBe(false);
    expect(fs.statSync(path.join(home, 'projects')).isDirectory()).toBe(true);
    // the first project start knows the host
    expect(await seedGitConfig({ home, identity: { id: 2 ** 50 + 7, login: 'bob' }, emailHost: 'hlg.example.org' })).toBe(true);
    expect(gitConfig(path.join(home, '.gitconfig'), 'user.email')).toBe('bob@hlg.example.org');
    expect(gitConfig(path.join(home, '.gitconfig'), 'user.name')).toBe('bob');
    // never twice: the user's own edits stay
    await fsp.writeFile(path.join(home, '.gitconfig'), '[user]\n\temail = bob@mine.example\n');
    expect(await seedGitConfig({ home, identity: { id: 2 ** 50 + 7, login: 'bob' }, emailHost: 'other.example' })).toBe(false);
    expect(gitConfig(path.join(home, '.gitconfig'), 'user.email')).toBe('bob@mine.example');
  });
  it('a GitHub user keeps the noreply form whatever the public host', async () => {
    const home = path.join(dir, 'home');
    await fsp.mkdir(home);
    expect(await seedHome({ home, identity: { id: 2 ** 50 - 1, login: 'big-id' }, skelDir: null, emailHost: 'halugraph.com' })).toEqual({ seeded: true });
    expect(gitConfig(path.join(home, '.gitconfig'), 'user.email')).toBe(`${2 ** 50 - 1}+big-id@users.noreply.github.com`);
  });
  it('workspaceEmail / emailHostOf: the address of each kind of user', () => {
    expect(workspaceEmail({ id: 42, login: 'skmp' }, null)).toBe('42+skmp@users.noreply.github.com');
    expect(workspaceEmail({ id: 42, login: 'skmp' }, 'halugraph.com')).toBe('42+skmp@users.noreply.github.com');
    expect(workspaceEmail({ id: 2 ** 50 + 3, login: 'carol' }, 'halugraph.com')).toBe('carol@halugraph.com');
    expect(workspaceEmail({ id: 2 ** 50 + 3, login: 'carol' }, null)).toBeNull();
    expect(emailHostOf('https://halugraph.com')).toBe('halugraph.com');
    expect(emailHostOf('https://HALUGRAPH.com:8443')).toBe('halugraph.com');
    expect(emailHostOf('http://hlg.localhost:37701')).toBe('hlg.localhost');
    expect(emailHostOf('https://halugraph.com.')).toBe('halugraph.com');
    expect(emailHostOf('https://bücher.example')).toBe('xn--bcher-kva.example');
    expect(emailHostOf('http://127.0.0.1:8080')).toBe('127.0.0.1');
    expect(emailHostOf('http://[::1]:8080')).toBe('[::1]');
    for (const bad of ['', 'not a url', 'file:///etc', 'https://', 'mailto:x@y']) expect(emailHostOf(bad), bad).toBeNull();
    // the URL parser accepts an underscore, an e-mail domain does not: such a public_url is refused with auth: password
    // (src/cloud/config.ts cloudConfigProblem), so no workspace ever starts without its host
    for (const bad of ['http://my_host.example', 'https://demo_1.halugraph.com:8443']) {
      expect(new URL(bad).hostname, bad).toContain('_');
      expect(emailHostOf(bad), bad).toBeNull();
    }
    expect(parseHostName('Halugraph.COM.')).toBe('halugraph.com');
    expect(parseHostName('[::1]')).toBe('[::1]');
    expect(parseHostName('a'.repeat(63))).toBe('a'.repeat(63));
    for (const bad of ['', '.', '..', 'a..b', '-', 'a b', 'a@b', 'a/b', 'a:80', 'a\nb', 'bücher.example', '[::1', 'x'.repeat(254)]) expect(parseHostName(bad), JSON.stringify(bad)).toBeNull();
  });
  it('without an identity writes no .gitconfig but still makes ~/projects', async () => {
    const home = path.join(dir, 'home');
    await seedHome({ home, identity: null, skelDir: null });
    expect(fs.existsSync(path.join(home, '.gitconfig'))).toBe(false);
    expect(fs.statSync(path.join(home, 'projects')).isDirectory()).toBe(true);
  });
  it('copies the skeleton into an empty home only', async () => {
    const skel = path.join(dir, 'skel');
    await fsp.mkdir(path.join(skel, '.config', 'x'), { recursive: true });
    await fsp.writeFile(path.join(skel, '.bashrc'), 'echo hi\n');
    await fsp.writeFile(path.join(skel, '.config', 'x', 'y.conf'), 'y');
    const home = path.join(dir, 'home');
    await fsp.mkdir(home);
    await seedHome({ home, identity: null, skelDir: skel });
    expect(fs.readFileSync(path.join(home, '.bashrc'), 'utf8')).toBe('echo hi\n');
    expect(fs.readFileSync(path.join(home, '.config', 'x', 'y.conf'), 'utf8')).toBe('y');
    // not empty any more: a changed .bashrc is never overwritten
    await fsp.writeFile(path.join(home, '.bashrc'), 'mine\n');
    await seedHome({ home, identity: null, skelDir: skel });
    expect(fs.readFileSync(path.join(home, '.bashrc'), 'utf8')).toBe('mine\n');
  });
  it('a missing skeleton folder is fine', async () => {
    const home = path.join(dir, 'home');
    await seedHome({ home, identity: null, skelDir: path.join(dir, 'nope') });
    expect(fs.existsSync(path.join(home, 'projects'))).toBe(true);
  });
  // *(plugins)* every home on halugraph.com is the root of a new ext4 volume (spec §13.5): mkfs.ext4 leaves lost+found
  // there, so such a home is still empty — /etc/skel (the bash files, Claude Code's plugin registry) must reach it
  it('a new volume\'s home holds only ext4\'s lost+found: still empty, it gets the skeleton (lost+found untouched)', async () => {
    const skel = path.join(dir, 'skel');
    await fsp.mkdir(path.join(skel, '.claude', 'plugins'), { recursive: true });
    await fsp.writeFile(path.join(skel, '.bashrc'), 'echo hi\n');
    await fsp.writeFile(path.join(skel, '.claude', 'plugins', 'known_marketplaces.json'), '{}\n');
    const home = path.join(dir, 'home');
    await fsp.mkdir(path.join(home, 'lost+found'), { recursive: true, mode: 0o700 });
    await seedHome({ home, identity: null, skelDir: skel });
    expect(fs.readdirSync(home).sort()).toEqual(['.bashrc', '.claude', 'lost+found', 'projects']);
    expect(fs.readFileSync(path.join(home, '.claude', 'plugins', 'known_marketplaces.json'), 'utf8')).toBe('{}\n');
    expect(fs.readdirSync(path.join(home, 'lost+found'))).toEqual([]);
    // lost+found next to anything else: not empty, nothing copied
    const used = path.join(dir, 'used home');
    await fsp.mkdir(path.join(used, 'lost+found'), { recursive: true });
    await fsp.writeFile(path.join(used, '.profile'), 'mine\n');
    await seedHome({ home: used, identity: null, skelDir: skel });
    expect(fs.readdirSync(used).sort()).toEqual(['.profile', 'lost+found', 'projects']);
  });
});

/** e2fsprogs' mkfs.ext4 and debugfs, when this machine has them (they need no root on an image file). */
const e2fs = (name: string) => ['/usr/sbin', '/sbin', ...(process.env.PATH ?? '').split(path.delimiter)].map((d) => path.join(d, name)).find((p) => fs.existsSync(p));
const MKFS = process.platform === 'linux' ? e2fs('mkfs.ext4') : undefined;
const DEBUGFS = process.platform === 'linux' ? e2fs('debugfs') : undefined;

describe.skipIf(!MKFS || !DEBUGFS)(`seedHome's premise: a new volume made with wsd's own mkfs.ext4 arguments has lost+found at its root, and nothing else (Linux: cloud mode, spec §13; the lost+found case above runs everywhere)${MKFS && DEBUGFS ? '' : ' (skipped: needs mkfs.ext4 and debugfs, e2fsprogs)'}`, () => {
  it('the volume\'s root, as debugfs lists it: ., .. and lost+found (root-owned, 0700)', async () => {
    const { planCreate } = await import('../wsd/volumes');
    const image = path.join(dir, 'home.img');
    for (const c of planCreate({ image, seq: 1, uid: 1234, bytes: 64 * 1024 * 1024, preallocate: false })) {
      execFileSync(c.file === 'mkfs.ext4' ? MKFS! : c.file, c.args, { stdio: 'ignore' });
    }
    const ls = execFileSync(DEBUGFS!, ['-R', 'ls -l /', image], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const names = ls
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .filter((f) => f.length >= 9)
      // `<inode> <mode> (<type>) <uid> <gid> <size> <date> <time> <name>` (older debugfs: no `(<type>)`)
      .map((f) => ({ name: f[f.length - 1], mode: f[1], uid: f[/^\(\d+\)$/.test(f[2]) ? 3 : 2] }));
    expect(names.map((n) => n.name).sort()).toEqual(['.', '..', 'lost+found']);
    expect(names.find((n) => n.name === 'lost+found')).toMatchObject({ mode: '40700', uid: '0' });
  });
});

describe.skipIf(process.platform === 'win32')('seedHome: a broken ~/projects is moved aside, never fatal (finding #47; POSIX: cloud mode is Linux-only, spec §13)', () => {
  const NOW = Date.UTC(2026, 9, 1, 12, 0, 0);
  const ASIDE = 'projects.broken-20261001T120000Z';
  let home: string;
  beforeEach(async () => {
    home = path.join(dir, 'home');
    await fsp.mkdir(home);
  });
  const freshProjects = () => {
    const st = fs.lstatSync(path.join(home, 'projects'));
    expect(st.isDirectory() && !st.isSymbolicLink()).toBe(true);
    expect(fs.readdirSync(path.join(home, 'projects'))).toEqual([]);
  };

  it('a file: moved aside with its content, a new folder made', async () => {
    await fsp.writeFile(path.join(home, 'projects'), 'my notes');
    const r = await seedHome({ home, identity: null, skelDir: null, now: NOW });
    expect(r.movedAside).toBe(ASIDE);
    expect(fs.readFileSync(path.join(home, ASIDE), 'utf8')).toBe('my notes');
    freshProjects();
  });
  it('a link out of the home: the link is moved aside, its target untouched', async () => {
    await fsp.mkdir(path.join(dir, 'outside'));
    await fsp.writeFile(path.join(dir, 'outside', 'x'), 'x');
    await fsp.symlink(path.join(dir, 'outside'), path.join(home, 'projects'));
    const r = await seedHome({ home, identity: null, skelDir: null, now: NOW });
    expect(r.movedAside).toBe(ASIDE);
    expect(fs.readlinkSync(path.join(home, ASIDE))).toBe(path.join(dir, 'outside'));
    expect(fs.readdirSync(path.join(dir, 'outside'))).toEqual(['x']);
    freshProjects();
  });
  it('a dangling link, a link to the home itself and a link to a file: moved aside; two in one second get a suffix', async () => {
    await fsp.symlink(path.join(dir, 'nowhere'), path.join(home, 'projects'));
    expect((await seedHome({ home, identity: null, skelDir: null, now: NOW })).movedAside).toBe(ASIDE);
    freshProjects();
    await fsp.rmdir(path.join(home, 'projects'));
    await fsp.symlink('.', path.join(home, 'projects'));
    expect((await seedHome({ home, identity: null, skelDir: null, now: NOW })).movedAside).toBe(`${ASIDE}-2`);
    freshProjects();
    await fsp.rmdir(path.join(home, 'projects'));
    await fsp.writeFile(path.join(home, 'file'), 'f');
    await fsp.symlink('file', path.join(home, 'projects'));
    expect((await seedHome({ home, identity: null, skelDir: null, now: NOW })).movedAside).toBe(`${ASIDE}-3`);
    freshProjects();
    expect(fs.readlinkSync(path.join(home, ASIDE))).toBe(path.join(dir, 'nowhere'));
  });
  it('a link to a folder inside the home is kept', async () => {
    await fsp.mkdir(path.join(home, 'work', 'projects'), { recursive: true });
    await fsp.symlink('work/projects', path.join(home, 'projects'));
    const r = await seedHome({ home, identity: null, skelDir: null, now: NOW });
    expect(r.movedAside).toBeUndefined();
    expect(fs.readlinkSync(path.join(home, 'projects'))).toBe('work/projects');
  });
});

describe('identity sources', () => {
  it('parseIdentity validates id, login and name', () => {
    expect(parseIdentity('1234567', 'skmp', 'S K')).toEqual({ id: 1234567, login: 'skmp', name: 'S K' });
    expect(parseIdentity('1', 'Skmp', undefined)).toEqual({ id: 1, login: 'skmp' });
    expect(parseIdentity('0', 'skmp', undefined)).toBeNull();
    expect(parseIdentity('1.5', 'skmp', undefined)).toBeNull();
    expect(parseIdentity('12', 'bad login', undefined)).toBeNull();
    expect(parseIdentity(undefined, 'skmp', undefined)).toBeNull();
    expect(parseIdentity('99999999999999999999', 'skmp', undefined)).toBeNull();
  });
  it('identityFromEnv reads HALUGRAPH_USER_ID / _LOGIN / _NAME', () => {
    expect(identityFromEnv({ HALUGRAPH_USER_ID: '5', HALUGRAPH_USER_LOGIN: 'a-b', HALUGRAPH_USER_NAME: 'Ä B' })).toEqual({ id: 5, login: 'a-b', name: 'Ä B' });
    expect(identityFromEnv({})).toBeNull();
  });
});
