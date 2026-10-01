import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../../server/testSpawn';
import { identityFromEnv, parseIdentity, seedHome } from './home';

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
  it.skipIf(process.platform === 'win32')('POSIX: ~/projects as a symlink out of the home is refused (cloud mode is Linux-only, spec §13)', async () => {
    const home = path.join(dir, 'home');
    await fsp.mkdir(home);
    await fsp.mkdir(path.join(dir, 'outside'));
    await fsp.symlink(path.join(dir, 'outside'), path.join(home, 'projects'));
    await expect(seedHome({ home, identity: null, skelDir: null })).rejects.toThrow(/outside the home/);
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
