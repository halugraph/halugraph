/**
 * The folder rules of spec §14.5 step 4 (`classifyFolder`) and the project search of §5.1's no-path rule
 * (`projectContaining`), on temp worlds: `<world>/home` is the home folder, `<world>/hh` is `$HALUGRAPH_HOME`.
 * The Windows and XDG rules are also tested as pure path lists with a `platform` argument.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DESKTOP_TEXT, fillText, itemsText } from '../../shared/desktop';
import { removeTree } from '../testSpawn';
import { classifyFolder, gitFacts, isFileSystemRoot, parseUserDirs, projectContaining, samePath, searchVerdict, userFolderCandidates, type ClassifyOptions } from './classify';

let world: string;
let home: string;
let hh: string;
let opts: ClassifyOptions;

// git sees none of the developer's config (a global hooks path, a template) and never a repository around os.tmpdir()
const savedEnv = { ...process.env };
let gitConfigDir: string;
beforeAll(async () => {
  gitConfigDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-classify-gitconfig-'));
  const cfg = path.join(gitConfigDir, 'gitconfig');
  await fsp.writeFile(cfg, '');
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) });
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) delete process.env[k];
});
afterAll(async () => {
  for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
  Object.assign(process.env, savedEnv);
  await removeTree(gitConfigDir);
});

beforeEach(async () => {
  world = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-classify ✨ ')));
  home = path.join(world, 'home');
  hh = path.join(world, 'hh');
  await fsp.mkdir(home);
  opts = { home, halugraphHome: hh, env: { XDG_CONFIG_HOME: path.join(world, 'config') } };
});
afterEach(async () => {
  await removeTree(world);
});

async function mkdir(...parts: string[]): Promise<string> {
  const dir = path.join(...parts);
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}
async function touch(file: string, text = ''): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, text);
}
const project = async (dir: string) => touch(path.join(dir, '.hlg'), 'name: p\n');
/** git with a config of its own (no user config needed). */
function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, stdio: 'ignore' });
}
const refusal = (reason: string, message: string) => expect.objectContaining({ kind: 'refused', reason, message });

describe('rule 1: an install folder or $HALUGRAPH_HOME', () => {
  it('an install folder, and anything inside it, is refused', async () => {
    const base = await mkdir(home, '.local', 'share', 'halugraph');
    await touch(path.join(base, 'current'), '0.1.0-x\n');
    await touch(path.join(base, 'install.json'), JSON.stringify({ installer: 'install.sh' }));
    expect(await classifyFolder(base, opts)).toEqual(refusal('install-folder', fillText(DESKTOP_TEXT.refusedOther, { path: base })));
    const inner = path.join(base, 'versions', '0.1.0-x', 'proj');
    expect(await classifyFolder(inner, opts)).toEqual(refusal('install-folder', fillText(DESKTOP_TEXT.refusedOther, { path: inner })));
  });

  it('a project inside an install folder is refused too (rule 1 before rule 3)', async () => {
    const base = await mkdir(world, 'b');
    await touch(path.join(base, 'current'), 'r\n');
    await touch(path.join(base, 'install.json'), '{"installer":"setup.exe"}');
    await project(path.join(base, 'p'));
    expect((await classifyFolder(path.join(base, 'p'), opts)).kind).toBe('refused');
  });

  it('$HALUGRAPH_HOME and anything inside it, even before it exists', async () => {
    expect(await classifyFolder(hh, opts)).toEqual(refusal('halugraph-home', fillText(DESKTOP_TEXT.refusedOther, { path: hh })));
    expect(await classifyFolder(path.join(hh, 'desktop', 'x'), opts)).toMatchObject({ kind: 'refused', reason: 'halugraph-home' });
    expect((await classifyFolder(path.join(world, 'hh2'), opts)).kind).toBe('new');
  });
});

describe('an empty $HALUGRAPH_HOME is not set (spec §5.1: the default ~/.halugraph)', () => {
  it('does not refuse everything under the working folder; <home>/.halugraph is refused instead', async () => {
    const empty = { ...opts, halugraphHome: '' };
    const underCwd = path.join(process.cwd(), 'hlg-classify-no-such-folder');
    expect(await classifyFolder(underCwd, empty)).not.toMatchObject({ reason: 'halugraph-home' });
    expect(await classifyFolder(path.join(world, 'free'), empty)).toEqual({ kind: 'new', path: path.join(world, 'free') });
    expect(await classifyFolder(path.join(home, '.halugraph', 'x'), empty)).toMatchObject({ kind: 'refused', reason: 'halugraph-home' });
  });
});

describe('rule 2: the home folder and file-system roots', () => {
  it('home is refused, also when it holds .hlg', async () => {
    expect(await classifyFolder(home, opts)).toEqual(refusal('home', DESKTOP_TEXT.refusedHome));
    await project(home);
    expect(await classifyFolder(home, opts)).toEqual(refusal('home', DESKTOP_TEXT.refusedHome));
    expect(await classifyFolder(`${home}${path.sep}`, opts)).toMatchObject({ kind: 'refused', reason: 'home' });
  });

  it('the file-system root is refused', async () => {
    const root = path.parse(world).root;
    expect(await classifyFolder(root, opts)).toEqual(refusal('root', fillText(DESKTOP_TEXT.refusedOther, { path: root })));
  });

  it('isFileSystemRoot per platform (pure)', () => {
    expect(isFileSystemRoot('/', 'linux')).toBe(true);
    expect(isFileSystemRoot('/home', 'linux')).toBe(false);
    expect(isFileSystemRoot('C:\\', 'win32')).toBe(true);
    expect(isFileSystemRoot('c:/', 'win32')).toBe(true);
    expect(isFileSystemRoot('C:\\Users', 'win32')).toBe(false);
    expect(isFileSystemRoot('\\\\server\\share\\', 'win32')).toBe(true);
    expect(isFileSystemRoot('\\\\server\\share', 'win32')).toBe(true);
    expect(isFileSystemRoot('\\\\server\\share\\x', 'win32')).toBe(false);
    expect(isFileSystemRoot('\\\\?\\C:\\', 'win32')).toBe(true);
  });
});

describe('rule 3: a project, or a folder inside one', () => {
  it('the project itself, a sub-sub-folder, a folder not made yet → the nearest project', async () => {
    const p = await mkdir(home, 'synth ✨');
    await project(p);
    expect(await classifyFolder(p, opts)).toEqual({ kind: 'project', root: p });
    const deep = await mkdir(p, 'graphs', 'a b');
    expect(await classifyFolder(deep, opts)).toEqual({ kind: 'project', root: p });
    expect(await classifyFolder(path.join(p, 'not', 'yet'), opts)).toEqual({ kind: 'project', root: p });
    const nested = await mkdir(p, 'examples', 'inner');
    await project(nested);
    expect(await classifyFolder(path.join(nested, 'x'), opts)).toEqual({ kind: 'project', root: nested });
  });

  it('a .hlg in the home folder is never looked at for a subfolder', async () => {
    await project(home);
    const sub = await mkdir(home, 'new one');
    expect(await classifyFolder(sub, opts)).toEqual({ kind: 'new', path: sub });
  });

  it('a .hlg above the home folder is never looked at', async () => {
    await project(world);
    const sub = await mkdir(home, 'x');
    expect((await classifyFolder(sub, opts)).kind).toBe('new');
  });

  it('outside the home folder the search goes up to (not including) the root', async () => {
    const p = await mkdir(world, 'srv', 'proj');
    await project(p);
    expect(await classifyFolder(path.join(p, 'graphs'), opts)).toEqual({ kind: 'project', root: p });
  });

  it('a .hlg that is a folder does not make a project', async () => {
    const p = await mkdir(home, 'odd');
    await mkdir(p, '.hlg');
    expect((await classifyFolder(p, opts)).kind).toBe('ask');
  });

  it('projectContaining (§5.1 no-path rule): the folder or the nearest parent, never home', async () => {
    const p = await mkdir(home, 'proj');
    await project(p);
    expect(await projectContaining(p, { home })).toBe(p);
    expect(await projectContaining(await mkdir(p, 'a', 'b'), { home })).toBe(p);
    expect(await projectContaining(home, { home })).toBeNull();
    await project(home);
    expect(await projectContaining(home, { home })).toBeNull();
    expect(await projectContaining(await mkdir(home, 'other'), { home })).toBeNull();
    expect(await projectContaining(world, { home })).toBeNull();
  });

  it('`stop` without a path (§5.1) also looks at the home folder, and never above it', async () => {
    const stop = { home, includeHomeAndRoot: true };
    expect(await projectContaining(home, stop)).toBeNull();
    await project(home);
    expect(await projectContaining(home, stop)).toBe(home);
    expect(await projectContaining(await mkdir(home, 'other', 'deep'), stop)).toBe(home);
    const p = await mkdir(home, 'proj');
    await project(p);
    expect(await projectContaining(await mkdir(p, 'x'), stop)).toBe(p);
    // above home is never searched, even with a .hlg there
    await project(world);
    const home2 = await mkdir(world, 'home2');
    expect(await projectContaining(await mkdir(home2, 'sub'), { home: home2, includeHomeAndRoot: true })).toBeNull();
    expect(await projectContaining(await mkdir(home2, 'sub'), { home: `${home2}${path.sep}` })).toBeNull();
  });

  it('a file-system root is never looked at for a start; `stop` looks at it (the root itself, faked)', async () => {
    const outside = await mkdir(world, 'outside', 'deep');
    const rootOnly = async (dir: string) => isFileSystemRoot(dir);
    const everywhere = async () => true; // os.tmpdir() is a shared folder: the real rule would stop there
    expect(await projectContaining(outside, { home, hasProject: rootOnly, searchable: everywhere })).toBeNull();
    expect(await projectContaining(outside, { home, hasProject: rootOnly, includeHomeAndRoot: true, searchable: everywhere })).toBe(path.parse(outside).root);
  });
});

describe('rule 3 in a shared folder (S-SEC-1): another user cannot plant the project a new folder opens', () => {
  /** A folder like /tmp: writable by everyone, with the sticky bit (made here by the test user, so only the mode differs). */
  async function sharedTmp(...parts: string[]): Promise<string> {
    const dir = await mkdir(world, ...parts);
    await fsp.chmod(dir, 0o1777);
    return dir;
  }

  it.skipIf(process.platform === 'win32')('POSIX: a .hlg in a 1777 parent is not adopted — a new folder there is new, a subfolder is not that project (picker and no-path start alike)', async () => {
    const shared = await sharedTmp('sharedtmp');
    await project(shared); // "touch /tmp/.hlg" by someone else
    const fresh = path.join(shared, 'my-new-project');
    expect(await classifyFolder(fresh, opts)).toEqual({ kind: 'new', path: fresh });
    const scratch = await mkdir(shared, 'scratch');
    expect(await projectContaining(scratch, { home })).toBeNull();
    expect(await projectContaining(scratch, { home, includeHomeAndRoot: true })).toBeNull();
    // the shared folder itself is not looked at either (a terminal `halugraph` in /tmp)
    expect(await projectContaining(shared, { home })).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('POSIX: a world-writable parent (no sticky bit) stops the search too; the folder itself is still looked at', async () => {
    const open = await mkdir(world, 'open');
    await project(open);
    await fsp.chmod(open, 0o777);
    expect(await projectContaining(await mkdir(open, 'sub'), { home })).toBeNull();
    expect(await projectContaining(open, { home })).toBe(open);
    // a project of the user's own below a shared folder is still found from its subfolders
    const shared = await sharedTmp('tmp2');
    const mine = await mkdir(shared, 'mine');
    await project(mine);
    expect(await projectContaining(await mkdir(mine, 'graphs', 'deep'), { home })).toBe(mine);
    expect(await classifyFolder(path.join(mine, 'graphs'), opts)).toEqual({ kind: 'project', root: mine });
  });

  it('searchVerdict (pure): the start folder unless it is a shared temp folder; a parent only when it is the user’s and not writable by everyone; a missing folder is passed', () => {
    const dir = (mode: number, uid = 1000) => ({ uid, mode: 0o040000 | mode });
    expect(searchVerdict(null, 1000, true)).toBe('look');
    expect(searchVerdict(null, 1000, false)).toBe('look');
    expect(searchVerdict(dir(0o755), 1000, false)).toBe('look');
    expect(searchVerdict(dir(0o775), 1000, false)).toBe('look'); // a group's folder of the user's own
    expect(searchVerdict(dir(0o1777, 0), 1000, false)).toBe('stop'); // /tmp
    expect(searchVerdict(dir(0o777), 1000, false)).toBe('stop');
    expect(searchVerdict(dir(0o755, 1001), 1000, false)).toBe('stop'); // another user's
    expect(searchVerdict(dir(0o755, 0), 1000, false)).toBe('stop'); // root's
    expect(searchVerdict(dir(0o1777, 0), 1000, true)).toBe('stop');
    expect(searchVerdict(dir(0o1777, 1000), 1000, true)).toBe('stop');
    expect(searchVerdict(dir(0o777), 1000, true)).toBe('look'); // a folder the user chose (an NTFS mount is 0777)
    expect(searchVerdict(dir(0o755, 1001), 1000, true)).toBe('look');
    expect(searchVerdict(dir(0o755, 1001), undefined, false)).toBe('look'); // no uid (Windows): the platform rule decides
  });

  it('Windows (pure paths): above the chosen folder only inside the home folder — C:\\Users\\Public\\.hlg is never adopted', async () => {
    const hlg = new Set(['C:\\Users\\Public', 'C:\\Users\\Ada\\proj', 'D:\\work\\proj']);
    const o = { home: 'C:\\Users\\Ada', platform: 'win32' as const, hasProject: async (d: string) => hlg.has(d) };
    expect(await projectContaining('C:\\Users\\Public\\Documents\\new', o)).toBeNull();
    expect(await projectContaining('C:\\Users\\Public', o)).toBe('C:\\Users\\Public'); // the folder itself: chosen
    expect(await projectContaining('C:\\Users\\Ada\\proj\\graphs\\x', o)).toBe('C:\\Users\\Ada\\proj');
    expect(await projectContaining('D:\\work\\proj', o)).toBe('D:\\work\\proj');
    expect(await projectContaining('D:\\work\\proj\\graphs', o)).toBeNull(); // outside home: no search above
  });
});

describe('rule 2: a folder that holds the home folder, $HALUGRAPH_HOME or the install folder (C-F11)', () => {
  it('a parent of the home folder is refused (refusedOther), even when it holds .hlg', async () => {
    expect(await classifyFolder(world, opts)).toEqual(refusal('holds-home', fillText(DESKTOP_TEXT.refusedOther, { path: world })));
    await project(world);
    expect(await classifyFolder(world, opts)).toMatchObject({ kind: 'refused', reason: 'holds-home' });
  });

  it('a folder that holds $HALUGRAPH_HOME or the default install folder (elsewhere than home) is refused', async () => {
    const outside = await mkdir(world, 'data');
    const o: ClassifyOptions = { ...opts, halugraphHome: path.join(outside, 'hh', 'inner'), env: { ...opts.env } };
    expect(await classifyFolder(path.join(outside, 'hh'), o)).toEqual(refusal('holds-home', fillText(DESKTOP_TEXT.refusedOther, { path: path.join(outside, 'hh') })));
    const xdg = await mkdir(world, 'xdg');
    const o2: ClassifyOptions = { ...opts, platform: 'linux', env: { ...opts.env, XDG_DATA_HOME: path.join(xdg, 'share') } };
    expect(await classifyFolder(xdg, o2)).toMatchObject({ kind: 'refused', reason: 'holds-home' });
    // a sibling of them is fine
    expect((await classifyFolder(await mkdir(world, 'proj'), o2)).kind).toBe('new');
  });
});

describe('rule 4: the user folders', () => {
  it('Desktop, Documents and Downloads in the home folder are refused; a folder inside them is fine', async () => {
    for (const name of ['Desktop', 'Documents', 'Downloads']) {
      const dir = await mkdir(home, name);
      await touch(path.join(dir, 'a.txt'));
      expect(await classifyFolder(dir, opts)).toEqual(refusal('user-folder', fillText(DESKTOP_TEXT.refusedUserFolder, { path: dir })));
      expect((await classifyFolder(path.join(dir, 'my synth'), opts)).kind).toBe('new');
    }
  });

  // Linux only: user-dirs.dirs is read on Linux; userFolderCandidates (below) covers the rule for every platform
  it.skipIf(process.platform !== 'linux')('the XDG folders of user-dirs.dirs, from XDG_CONFIG_HOME (Linux: the file exists only there)', async () => {
    await touch(
      path.join(world, 'config', 'user-dirs.dirs'),
      `# written by xdg-user-dirs-update\nXDG_DESKTOP_DIR="$HOME/Schreibtisch"\nXDG_DOWNLOAD_DIR="${world}/dl"\nXDG_MUSIC_DIR="$HOME/Musik"\n`,
    );
    const desk = await mkdir(home, 'Schreibtisch');
    const dl = await mkdir(world, 'dl');
    const music = await mkdir(home, 'Musik');
    const linuxOpts = { ...opts, platform: 'linux' as const };
    expect(await classifyFolder(desk, linuxOpts)).toMatchObject({ kind: 'refused', reason: 'user-folder' });
    expect(await classifyFolder(dl, linuxOpts)).toMatchObject({ kind: 'refused', reason: 'user-folder' });
    expect((await classifyFolder(music, linuxOpts)).kind).toBe('new');
  });

  it('parseUserDirs: $HOME and ${HOME} forms, absolute paths; relative values, other lines and bad quotes ignored', () => {
    const text = [
      'XDG_DESKTOP_DIR="$HOME/Desktop"',
      '  XDG_DOCUMENTS_DIR = "${HOME}/Docs a"  ',
      'XDG_DOWNLOAD_DIR="$HOME"',
      'XDG_TEMPLATES_DIR="/abs/templates"',
      'XDG_MUSIC_DIR="relative/music"',
      'XDG_VIDEOS_DIR=$HOME/unquoted',
      '# XDG_PICTURES_DIR="$HOME/p"',
      'XDG_PUBLICSHARE_DIR="$HOMEX/y"',
    ].join('\n');
    expect(parseUserDirs(text, '/home/ada')).toEqual({
      XDG_DESKTOP_DIR: '/home/ada/Desktop',
      XDG_DOCUMENTS_DIR: '/home/ada/Docs a',
      XDG_DOWNLOAD_DIR: '/home/ada',
      XDG_TEMPLATES_DIR: '/abs/templates',
    });
    expect(parseUserDirs('', '/h')).toEqual({});
  });

  it('userFolderCandidates per platform (pure): Linux XDG, Windows OneDrive variables, macOS the three names', () => {
    expect(userFolderCandidates('linux', '/home/ada', {}, 'XDG_DESKTOP_DIR="$HOME/Bureau"\nXDG_MUSIC_DIR="$HOME/M"\n')).toEqual([
      '/home/ada/Desktop',
      '/home/ada/Documents',
      '/home/ada/Downloads',
      '/home/ada/Bureau',
    ]);
    expect(userFolderCandidates('darwin', '/Users/ada', { OneDrive: '/x' }, 'XDG_DESKTOP_DIR="$HOME/x"')).toEqual([
      '/Users/ada/Desktop',
      '/Users/ada/Documents',
      '/Users/ada/Downloads',
    ]);
    expect(
      userFolderCandidates('win32', 'C:\\Users\\Zoë', { OneDrive: 'C:\\Users\\Zoë\\OneDrive', OneDriveCommercial: 'D:\\OneDrive - Corp', OneDriveConsumer: '' }, null),
    ).toEqual([
      'C:\\Users\\Zoë\\Desktop',
      'C:\\Users\\Zoë\\Documents',
      'C:\\Users\\Zoë\\Downloads',
      'C:\\Users\\Zoë\\OneDrive',
      'C:\\Users\\Zoë\\OneDrive\\Desktop',
      'C:\\Users\\Zoë\\OneDrive\\Documents',
      'D:\\OneDrive - Corp',
      'D:\\OneDrive - Corp\\Desktop',
      'D:\\OneDrive - Corp\\Documents',
    ]);
    // a OneDrive at a drive root stays the root (D:\\), never the drive-relative D:
    expect(userFolderCandidates('win32', 'C:\\Users\\Zoë', { OneDrive: 'D:\\' }, null).slice(3)).toEqual(['D:\\', 'D:\\Desktop', 'D:\\Documents']);
    expect(userFolderCandidates('win32', 'C:\\Users\\Zoë', { OneDrive: 'D:\\OneDrive\\' }, null).slice(3, 4)).toEqual(['D:\\OneDrive']);
  });

  it('samePath: Windows and macOS ignore letter case, Linux does not', () => {
    expect(samePath('C:\\Users\\A\\onedrive', 'c:\\users\\a\\OneDrive\\', 'win32')).toBe(true);
    expect(samePath('/Users/a/desktop', '/Users/a/Desktop', 'darwin')).toBe(true);
    expect(samePath('/home/a/desktop', '/home/a/Desktop', 'linux')).toBe(false);
    expect(samePath('/home/a/Desktop/', '/home/a/Desktop', 'linux')).toBe(true);
    expect(samePath('/home/a/Desktop/x', '/home/a/Desktop', 'linux')).toBe(false);
  });
});

describe('rules 5 and 6: new or ask', () => {
  it('a folder that does not exist, an empty one, or one with only ignorable entries → new', async () => {
    expect(await classifyFolder(path.join(home, 'nope ✨'), opts)).toEqual({ kind: 'new', path: path.join(home, 'nope ✨') });
    const empty = await mkdir(home, 'empty');
    expect(await classifyFolder(empty, opts)).toEqual({ kind: 'new', path: empty });
    const junk = await mkdir(home, 'junk');
    for (const n of ['.DS_Store', '.localized', 'desktop.ini', 'Thumbs.db', '.directory']) await touch(path.join(junk, n));
    expect(await classifyFolder(junk, opts)).toEqual({ kind: 'new', path: junk });
  });

  it('only ignorable entries and a .git without a commit → new (real git)', async () => {
    const repo = await mkdir(home, 'fresh repo');
    git(repo, 'init', '-q');
    await touch(path.join(repo, '.DS_Store'));
    expect(await classifyFolder(repo, opts)).toEqual({ kind: 'new', path: repo });
  });

  it('a .git with a commit counts as content → ask, in that repository', async () => {
    const repo = await mkdir(home, 'old repo');
    git(repo, 'init', '-q');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'x');
    expect(await classifyFolder(repo, opts)).toEqual({
      kind: 'ask',
      path: repo,
      items: 1,
      repo,
      text: fillText(DESKTOP_TEXT.confirmTextRepo, { name: 'old repo', items: itemsText(1), repo }),
    });
  });

  it('a non-empty folder → ask with the count of its own entries (ignorable ones left out), no repository', async () => {
    const dir = await mkdir(home, 'stuff ü');
    await touch(path.join(dir, 'a.txt'));
    await touch(path.join(dir, 'sub', 'deep.txt'));
    await touch(path.join(dir, 'Thumbs.db'));
    expect(await classifyFolder(dir, opts)).toEqual({
      kind: 'ask',
      path: dir,
      items: 2,
      text: fillText(DESKTOP_TEXT.confirmText, { name: 'stuff ü', items: itemsText(2) }),
    });
  });

  it('a non-empty folder inside a repository → ask, naming the repository\'s top folder', async () => {
    const top = await mkdir(world, 'code');
    git(top, 'init', '-q');
    git(top, 'commit', '-q', '--allow-empty', '-m', 'x');
    const dir = await mkdir(top, 'app');
    await touch(path.join(dir, 'main.c'));
    const r = await classifyFolder(dir, opts);
    expect(r).toMatchObject({ kind: 'ask', items: 1, repo: top });
    expect(r.kind === 'ask' && r.text).toBe(fillText(DESKTOP_TEXT.confirmTextRepo, { name: 'app', items: '1 item', repo: top }));
  });

  it('an injected git decides: no git on the computer → the plain question', async () => {
    const dir = await mkdir(home, 'x');
    await touch(path.join(dir, '.git', 'HEAD'));
    const r = await classifyFolder(dir, { ...opts, git: async () => null });
    expect(r).toMatchObject({ kind: 'ask', items: 1 });
    expect(r.kind === 'ask' && r.repo).toBeUndefined();
  });

  it("a lone .git that is not this folder's own repository (git found a parent's) is content → ask", async () => {
    const dir = await mkdir(home, 'lone');
    await mkdir(dir, '.git');
    const r = await classifyFolder(dir, { ...opts, git: async () => ({ top: home, hasCommits: false }) });
    expect(r).toMatchObject({ kind: 'ask', items: 1, repo: home });
    expect(await classifyFolder(dir, { ...opts, git: async () => ({ top: dir, hasCommits: false }) })).toEqual({ kind: 'new', path: dir });
  });

  it('git is not asked for an empty folder', async () => {
    let asked = 0;
    await classifyFolder(await mkdir(home, 'e'), { ...opts, git: async () => (asked++, null) });
    expect(asked).toBe(0);
  });

  it('a file is refused (not-folder)', async () => {
    const file = path.join(home, 'notes.txt');
    await touch(file);
    expect(await classifyFolder(file, opts)).toEqual(refusal('not-folder', fillText(DESKTOP_TEXT.refusedNotFolder, { path: file })));
  });

  // POSIX only: Windows has no mode bits to make a folder unlistable (an ACL would be needed); root reads anything
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a folder that cannot be listed is refused (POSIX: chmod 000; Windows needs an ACL)', async () => {
    const dir = await mkdir(home, 'locked');
    await touch(path.join(dir, 'x'));
    await fsp.chmod(dir, 0o000);
    try {
      expect(await classifyFolder(dir, opts)).toEqual(refusal('unreadable', fillText(DESKTOP_TEXT.refusedUnreadable, { path: dir })));
    } finally {
      await fsp.chmod(dir, 0o755);
    }
  });

  it('never writes (a snapshot of the world before and after every rule)', async () => {
    const p = await mkdir(home, 'p');
    await project(p);
    const dir = await mkdir(home, 'q');
    await touch(path.join(dir, 'a'));
    const snap = () => fs.readdirSync(world, { recursive: true }).map(String).sort();
    const before = snap();
    for (const f of [home, p, dir, path.join(home, 'missing'), path.join(hh, 'x'), path.join(home, 'Documents')]) await classifyFolder(f, opts);
    expect(snap()).toEqual(before);
  });
});

describe('gitFacts', () => {
  it('null outside a repository; the top folder and whether it has a commit inside one', async () => {
    const plain = await mkdir(world, 'plain');
    expect(await gitFacts(plain)).toBeNull();
    const repo = await mkdir(world, 'r e p o');
    git(repo, 'init', '-q');
    expect(await gitFacts(repo)).toEqual({ top: repo, hasCommits: false });
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'x');
    expect(await gitFacts(await mkdir(repo, 'sub'))).toEqual({ top: repo, hasCommits: true });
  });

  it('ignores GIT_DIR / GIT_WORK_TREE of the environment (a hook would set them)', async () => {
    const plain = await mkdir(world, 'plain2');
    const other = await mkdir(world, 'other');
    git(other, 'init', '-q');
    const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = path.join(other, '.git');
    process.env.GIT_WORK_TREE = other;
    try {
      expect(await gitFacts(plain)).toBeNull();
    } finally {
      if (saved.dir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved.dir;
      if (saved.tree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = saved.tree;
    }
  });
});
