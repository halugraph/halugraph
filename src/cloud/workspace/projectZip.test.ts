/**
 * *(M7, zip; spec §13.15 Download .zip)* projectZip.ts against real git in temp repositories. The stream's tests run
 * twice: with a test writer that materializes every entry into a folder (testZipFakes.ts `materializingWriter`) and with
 * the real writer (`src/cloud/zip/write.ts`), whose bytes Python's `zipfile` reads (structure, CRCs) and Info-ZIP
 * `unzip` unpacks (`unpackOracle`); what a download holds is then checked with git itself (`fsck --strict`, `status`,
 * `log`). Cloud mode is Linux-only (spec §13): the suite skips elsewhere.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { Git } from '../../server/git';
import { initProject } from '../../server/init';
import { removeTree } from '../../server/testSpawn';
import { makeRng } from '../../shared/testHelpers';
import { ZIP_STEM_RE } from '../../shared/zipRules';
import { ZIP_HISTORY_PROBLEM_TEXT } from '../../shared/zipText';
import {
  DEFAULT_ZIP_CODEC,
  DOWNLOAD_LIMITS,
  NAME_CHECK_STEM,
  checkProject,
  downloadGitConfig,
  downloadRemoteUrl,
  gitMustNotWrite,
  historyProblemOf,
  indexIsSafe,
  isTakenObjectPath,
  linkKey,
  listTree,
  parseConfigList,
  rewrittenConfig,
  streamProject,
  type DownloadLimits,
  type StreamHooks,
  type ZipCodec,
} from './projectZip';
import { pythonZipInfo } from '../zip/pythonOracle';
import { treeOf, unpack } from '../zip/unpackOracle';
import { materializingWriter, type WrittenEntry } from './testZipFakes';

const LINUX = process.platform === 'linux';
const ROOT_USER = typeof process.getuid === 'function' && process.getuid() === 0;
const STEM = 'my-synth-20261003-1200';
let dir: string;
let env: NodeJS.ProcessEnv;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).replace(/\n$/, '');
}

async function write(root: string, files: Record<string, string | Buffer>): Promise<void> {
  for (const [f, text] of Object.entries(files)) {
    await fsp.mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await fsp.writeFile(path.join(root, f), text);
  }
}

async function repo(at: string, files: Record<string, string | Buffer>): Promise<string> {
  await fsp.mkdir(at, { recursive: true });
  git(at, 'init', '--quiet', '--initial-branch=main');
  await write(at, files);
  git(at, 'add', '-A');
  git(at, 'commit', '--quiet', '-m', 'first');
  return at;
}

/**
 * *(S-SEC-1)* Replace the index of `root` with one (version 2) holding exactly `entries`, as a hostile workspace can
 * write it: git itself refuses to add a path inside `.git`, but `git ls-files` lists whatever the index holds, and a
 * `git checkout -- .` writes it.
 */
async function craftIndex(root: string, entries: { path: string | Buffer; mode: number; oid: string }[]): Promise<void> {
  const sorted = [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const head = Buffer.alloc(12);
  head.write('DIRC', 0, 'latin1');
  head.writeUInt32BE(2, 4);
  head.writeUInt32BE(sorted.length, 8);
  const parts: Buffer[] = [head];
  for (const e of sorted) {
    const name = Buffer.from(e.path);
    const fixed = Buffer.alloc(62);
    fixed.writeUInt32BE(e.mode, 24);
    Buffer.from(e.oid, 'hex').copy(fixed, 40);
    fixed.writeUInt16BE(Math.min(name.length, 0xfff), 60);
    parts.push(fixed, name, Buffer.alloc(8 - ((62 + name.length) % 8)));
  }
  const body = Buffer.concat(parts);
  await fsp.writeFile(path.join(root, '.git', 'index'), Buffer.concat([body, createHash('sha1').update(body).digest()]));
}

/** The index entries of `root` now (`git ls-files -s`). */
function indexEntries(root: string): { path: string; mode: number; oid: string }[] {
  return git(root, 'ls-files', '-s', '-z')
    .split('\0')
    .filter((r) => r !== '')
    .map((r) => {
      const [meta, p] = r.split('\t');
      const [mode, oid] = meta.split(' ');
      return { path: p, mode: Number.parseInt(mode, 8), oid };
    });
}

/**
 * *(S-SEC-1)* A project whose index (crafted) tracks `.git/hooks/post-checkout` (100755) and `sub/.git/config` (a
 * `core.fsmonitor`), both present in the working tree: each would run `touch <markers>/<name>` on the user's computer.
 */
async function poisonedIndex(root: string, markers: string): Promise<void> {
  await fsp.mkdir(markers, { recursive: true });
  const hook = `#!/bin/sh\ntouch '${path.join(markers, 'hook')}'\n`;
  const config = `[core]\n\tfsmonitor = touch '${path.join(markers, 'fsmonitor')}'\n`;
  await write(root, { '.git/hooks/post-checkout': hook, 'sub/.git/config': config, 'sub/x.txt': 'x' });
  await fsp.chmod(path.join(root, '.git/hooks/post-checkout'), 0o755);
  const blob = (text: string): string => execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, env, input: text, encoding: 'utf8' }).trim();
  await craftIndex(root, [...indexEntries(root), { path: '.git/hooks/post-checkout', mode: 0o100755, oid: blob(hook) }, { path: 'sub/.git/config', mode: 0o100644, oid: blob(config) }]);
  expect(git(root, 'ls-files')).toContain('.git/hooks/post-checkout');
}

/** A tracked file `rel` replaced by a FIFO (git lists it; it is no regular file any more). */
async function tracked(root: string, rel: string): Promise<void> {
  await write(root, { [rel]: 'x' });
  git(root, 'add', '--', rel);
  git(root, 'commit', '--quiet', '-m', `add ${rel}`);
  await fsp.rm(path.join(root, rel));
  execFileSync('mkfifo', [path.join(root, rel)]);
}

beforeEach(async () => {
  dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg zip download ü-')));
  await fsp.writeFile(path.join(dir, '.gitconfig'), '[user]\n\tname = T\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n');
  env = { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: path.join(dir, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: dir };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k];
});
afterEach(async () => {
  await removeTree(dir);
});

/** A codec with the test writer materializing into `dest`. */
function codecInto(dest: string): ZipCodec & { writer: () => ReturnType<typeof materializingWriter> } {
  let w: ReturnType<typeof materializingWriter> | null = null;
  return {
    ...DEFAULT_ZIP_CODEC,
    createZipWriter: () => (w = materializingWriter(dest)),
    writer: () => w!,
  };
}

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/** The bytes a stream gave until it ended or failed, and its error. */
async function collectUntilError(stream: Readable): Promise<{ bytes: Buffer; error: unknown }> {
  const chunks: Buffer[] = [];
  try {
    for await (const c of stream) chunks.push(c as Buffer);
    return { bytes: Buffer.concat(chunks), error: null };
  } catch (err) {
    return { bytes: Buffer.concat(chunks), error: err };
  }
}

/** The end-of-central-directory signature: a cut download never holds one. */
const END_SIGNATURE = Buffer.from([0x50, 0x4b, 0x05, 0x06]);

type WriterKind = 'the test writer' | 'the real writer';
/** Which writer `download` uses (the stream's describes run once per kind). */
let writerKind: WriterKind = 'the test writer';

interface Downloaded {
  /** The unpacked top folder `<dir>/<name>/<STEM>`. */
  unpacked: string;
  bytes: Buffer;
  /** The entries in the order written. */
  written: WrittenEntry[];
}

type DownloadOptions = { history?: boolean; hooks?: StreamHooks; limits?: Partial<DownloadLimits>; signal?: AbortSignal; log?: (line: string) => void };

/** Download `root` into `<dir>/<name>/` (the unpacked folder is `<dir>/<name>/<STEM>`), with `writerKind`'s writer. */
async function download(root: string, name: string, o: DownloadOptions = {}): Promise<Downloaded> {
  if (writerKind === 'the real writer') return downloadReal(root, name, o);
  const dest = path.join(dir, name);
  const codec = codecInto(dest);
  const stream = streamProject(root, { history: o.history ?? true, folder: STEM, signal: o.signal ?? new AbortController().signal, env, codec, hooks: o.hooks, log: o.log, limits: { ...DOWNLOAD_LIMITS, ...o.limits } });
  const bytes = await collect(stream);
  return { unpacked: path.join(dest, STEM), bytes, written: codec.writer().written };
}

/**
 * The real writer: the bytes saved as `<dir>/<name>.zip`, read by Python's `zipfile` (every entry Unix-made, `testzip()`
 * clean, the end record found) and unpacked by Info-ZIP `unzip` into `<dir>/<name>/`.
 */
async function downloadReal(root: string, name: string, o: DownloadOptions = {}): Promise<Downloaded> {
  const stream = streamProject(root, { history: o.history ?? true, folder: STEM, signal: o.signal ?? new AbortController().signal, env, hooks: o.hooks, log: o.log, limits: { ...DOWNLOAD_LIMITS, ...o.limits } });
  const bytes = await collect(stream);
  const file = path.join(dir, `${name}.zip`);
  await fsp.writeFile(file, bytes);
  const py = pythonZipInfo(file);
  expect(py.error).toBeUndefined();
  expect(py.testzip).toBeNull();
  expect(py.entries!.every((i) => i.create_system === 3)).toBe(true);
  const written = py.entries!.map((i): WrittenEntry => {
    const mode = i.external_attr >>> 16;
    const kind = i.is_dir ? 'dir' : (mode & 0o170000) === 0o120000 ? 'link' : 'file';
    return { name: i.filename, kind, executable: kind === 'file' && (mode & 0o111) !== 0, store: i.compress_type === 0, size: i.file_size };
  });
  await unpack(file, path.join(dir, name));
  return { unpacked: path.join(dir, name, STEM), bytes, written };
}

describe.skipIf(!LINUX)('projectZip (cloud mode is Linux-only, spec §13)', () => {
  describe('downloadRemoteUrl (pure)', () => {
    it.each([
      ['https://u:tok@host/x', 'https://host/x'],
      ['https://ghp_secret@github.com/a/b.git', 'https://github.com/a/b.git'],
      ['http://host:8080/x?y#z', 'http://host:8080/x?y#z'],
      ['HTTPS://Host/x', 'https://Host/x'],
      ['https://a@b@host/x', 'https://host/x'],
      ['ssh://git:pw@host/x', 'ssh://git@host/x'],
      ['ssh://git@host:22/x', 'ssh://git@host:22/x'],
      ['ssh://host/x', 'ssh://host/x'],
      ['git://host/x', 'git://host/x'],
      ['git://u:p@host/x', 'git://host/x'],
      ['https://[::1]:8080/x', 'https://[::1]:8080/x'],
      ['git@github.com:a/b.git', 'git@github.com:a/b.git'],
      ['host:path/x', 'host:path/x'],
    ])('%j → %j', (url, want) => expect(downloadRemoteUrl(url)).toBe(want));
    it.each(['ext::sh -c touch% /tmp/x', 'fd::3', 'transport::addr', 'file:///x', '/abs/path', '../rel', './x', 'x', '', '-oProxyCommand=x:y', 'ssh://-oProxyCommand=x/y', 'ssh://-u@host/x', 'https://host/x\n', 'https://ho st/x', 'git@-host:x', 'ftp://host/x', 'https://host\u0000/x'])('%j → null', (url) =>
      expect(downloadRemoteUrl(url)).toBeNull(),
    );
  });

  describe('downloadGitConfig (pure) — only the allowlisted keys survive', () => {
    const POISONED: [string, string][] = [
      ['core.repositoryformatversion', '0'],
      ['core.filemode', 'true'],
      ['core.bare', 'false'],
      ['core.logallrefupdates', 'true'],
      ['core.fsmonitor', 'touch /tmp/m'],
      ['core.hookspath', '.git/evil'],
      ['core.sshcommand', 'sh -c x'],
      ['core.pager', 'sh -c x'],
      ['core.editor', 'x'],
      ['filter.evil.clean', 'touch x'],
      ['filter.evil.smudge', 'touch x'],
      ['diff.external', 'x'],
      ['include.path', '/etc/x'],
      ['includeif.gitdir:x.path', '/etc/x'],
      ['url.ext::sh.insteadof', 'https://'],
      ['http.extraheader', 'Authorization: x'],
      ['credential.helper', 'store --file=.git/creds'],
      ['alias.st', '!sh'],
      ['submodule.x.url', 'https://x'],
      ['lfs.url', 'https://x'],
      ['remote.origin.url', 'https://u:tok@host/x'],
      ['remote.origin.pushurl', 'ssh://git:pw@host/x'],
      ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
      ['remote.origin.uploadpack', 'sh -c x'],
      ['remote.origin.receivepack', 'sh -c x'],
      ['remote.origin.vcs', 'x'],
      ['remote.evil.url', 'ext::sh -c touch% /tmp/m'],
      ['remote.evil.fetch', '+refs/heads/*:refs/remotes/evil/*'],
      ['branch.main.remote', 'origin'],
      ['branch.main.merge', 'refs/heads/main'],
      ['branch.main.rebase', 'true'],
      ['extensions.objectformat', 'sha256'],
      ['uploadpack.packobjectshook', 'x'],
      ['core.gitproxy', 'x'],
      ['core.alternaterefscommand', 'x'],
    ];
    it('a poisoned configuration → exactly the allowlist, in its order', () => {
      expect(downloadGitConfig(POISONED)).toBe(
        [
          '[core]',
          '\trepositoryformatversion = "0"',
          '\tfilemode = "true"',
          '\tbare = "false"',
          '\tlogallrefupdates = "true"',
          '[extensions]',
          '\tobjectformat = "sha256"',
          '[remote "origin"]',
          '\turl = "https://host/x"',
          '\tpushurl = "ssh://git@host/x"',
          '\tfetch = "+refs/heads/*:refs/remotes/origin/*"',
          '[branch "main"]',
          '\tremote = "origin"',
          '\tmerge = "refs/heads/main"',
          '',
        ].join('\n'),
      );
    });
    it('quoting: what git reads back is exactly the kept value (", \\, a tab, a leading space, ; and #); a line break drops the value or the section', async () => {
      const tricky = ['a"b', 'c\\d', 'e\tf', ' lead', 'x;y', 'x#y', 'a\\"b\\\\'];
      const pairs: [string, string][] = [
        ['core.repositoryformatversion', '0'],
        ...tricky.map((t): [string, string] => ['remote.o.fetch', t]),
        ['remote.o.url', 'https://host/x'],
        ['remote.o.fetch', 'bad\nvalue'],
        ['remote.a"b\\c.url', 'https://host/y'],
        ['remote.line\nbreak.url', 'https://host/z'],
        ['branch.feature/x.y.merge', 'refs/heads/feature/x.y'],
      ];
      const text = downloadGitConfig(pairs);
      const file = path.join(dir, 'cfg');
      await fsp.writeFile(file, text);
      const back = parseConfigList(git(dir, 'config', '--file', file, '--null', '--list'));
      expect(back).toEqual([
        ['core.repositoryformatversion', '0'],
        ['remote.o.url', 'https://host/x'],
        ...tricky.map((t) => ['remote.o.fetch', t]),
        ['remote.a"b\\c.url', 'https://host/y'],
        ['branch.feature/x.y.merge', 'refs/heads/feature/x.y'],
      ]);
    });
    it('nothing to keep → an empty file', () => expect(downloadGitConfig([['alias.x', 'y']])).toBe(''));
  });

  describe('rewrittenConfig (a real .git/config)', () => {
    it('never follows include.path; a config over the size limit keeps the format keys and extensions only', async () => {
      const root = await repo(path.join(dir, 'r'), { a: 'a' });
      await fsp.writeFile(path.join(dir, 'included'), '[remote "inc"]\n\turl = https://inc/x\n');
      git(root, 'config', 'include.path', path.join(dir, 'included'));
      git(root, 'config', 'remote.origin.url', 'https://u:tok@host/x');
      git(root, 'config', 'core.fsmonitor', 'touch m');
      const text = await rewrittenConfig(path.join(root, '.git'), { env });
      expect(text).toContain('url = "https://host/x"');
      expect(text).not.toContain('inc');
      expect(text).not.toContain('fsmonitor');
      expect(text).not.toContain('tok');
      git(root, 'config', 'extensions.worktreeConfig', 'true');
      git(root, 'config', 'core.repositoryformatversion', '1');
      const small = await rewrittenConfig(path.join(root, '.git'), { env, configBytes: 100 });
      expect(small).not.toContain('remote');
      expect(small).toContain('repositoryformatversion = "1"');
      expect(small).toContain('worktreeconfig = "true"');
    });
  });

  describe('historyProblemOf', () => {
    it('null for a repository at the root; no-git, nested, gitfile, alternates, outside, reftable', async () => {
      const ok = await repo(path.join(dir, 'ok'), { '.hlg': 'x' });
      expect(await historyProblemOf(ok, env)).toBeNull();
      const plain = path.join(dir, 'plain');
      await write(plain, { '.hlg': 'x' });
      expect(await historyProblemOf(plain, env)).toBe('no-git');
      const outer = await repo(path.join(dir, 'outer'), { 'p/.hlg': 'x' });
      expect(await historyProblemOf(path.join(outer, 'p'), env)).toBe('nested');
      git(ok, 'worktree', 'add', '--quiet', path.join(dir, 'wt'));
      expect(await historyProblemOf(path.join(dir, 'wt'), env)).toBe('gitfile');
      git(dir, 'clone', '--quiet', '--shared', ok, path.join(dir, 'shared'));
      expect(await historyProblemOf(path.join(dir, 'shared'), env)).toBe('alternates');
      const linked = await repo(path.join(dir, 'linked'), { a: 'a' });
      await fsp.rename(path.join(linked, '.git', 'objects'), path.join(dir, 'objects-elsewhere'));
      await fsp.symlink(path.join(dir, 'objects-elsewhere'), path.join(linked, '.git', 'objects'));
      expect(await historyProblemOf(linked, env)).toBe('outside');
      const dotLink = path.join(dir, 'dotlink');
      await fsp.mkdir(dotLink);
      await fsp.symlink(path.join(ok, '.git'), path.join(dotLink, '.git'));
      expect(await historyProblemOf(dotLink, env)).toBe('outside');
      const rt = await repo(path.join(dir, 'rt'), { a: 'a' });
      await fsp.mkdir(path.join(rt, '.git', 'reftable')); // git 2.43 cannot make one: a hand-made folder
      expect(await historyProblemOf(rt, env)).toBe('reftable');
    });
  });

  describe('gitMustNotWrite (pure; S-SEC-1: the paths an index of a download may name)', () => {
    it('a .git segment or alias, ., .., an empty segment, an absolute path or a backslash → true; ordinary names (also .gitignore, .github, a:b) → false', () => {
      for (const bad of ['.git', '.git/hooks/post-checkout', 'sub/.git/config', 'a/.GIT/x', 'git~1/config', '.git./x', '.g\u200cit/x', '../x', 'a/./b', 'a//b', '/abs', 'a\\b', '']) expect([bad, gitMustNotWrite(bad)]).toEqual([bad, true]);
      for (const ok of ['.gitignore', '.github/workflows/ci.yml', 'a:b', 'con.txt', 'ünï/cödé', 'x.git', 'git']) expect([ok, gitMustNotWrite(ok)]).toEqual([ok, false]);
    });
  });

  describe('linkKey (pure; S-1: one name on every file system a download reaches)', () => {
    it('case, Unicode form, the code points HFS+ ignores and trailing dots / spaces (Windows) fold away, per segment; anything else stays apart', () => {
      for (const [a, b] of [
        ['s', 'S'],
        ['a/Link/b', 'A/link/B'],
        ['caf\u00e9', 'cafe\u0301'],
        ['CAF\u00c9', 'cafe\u0301'],
        ['s\u200c', 's'],
        ['\ufeffs\u200d', 'S'],
        ['s.', 's'],
        ['s ', 's'],
        ['s. .', 's'],
        ['a./b ', 'a/b'],
        ['stra\u00dfe', 'STRASSE'],
        ['\u212a', 'k'], // KELVIN SIGN
      ]) expect([a, b, linkKey(a) === linkKey(b)]).toEqual([a, b, true]);
      for (const [a, b] of [
        ['s', 's2'],
        ['s', 'sx'],
        ['a/s', 'b/s'],
        ['s', '.s'],
        ['s.txt', 's'],
        ['a/b', 'a b'],
        ['ab', 'a/b'],
      ]) expect([a, b, linkKey(a) === linkKey(b)]).toEqual([a, b, false]);
    });
  });

  describe('indexIsSafe (S-1: an index whose entry lies below a link, in the index or in the working tree, is not safe)', () => {
    /** The bytes of a crafted index with `entries` (oids of no object: `git ls-files` does not read them). */
    const indexOf = async (root: string, entries: { path: string; mode: number }[]): Promise<Buffer> => {
      await craftIndex(root, entries.map((e, i) => ({ ...e, oid: (i + 1).toString(16).padStart(40, '0') })));
      return fsp.readFile(path.join(root, '.git', 'index'));
    };
    const L = 0o120000;
    const F = 0o100644;
    const X = 0o100755;
    it.each<[string, { path: string; mode: number }[], string[], boolean]>([
      ['a link to .git and a hook below it (S-1)', [{ path: 's', mode: L }, { path: 's/hooks/post-checkout', mode: X }], [], false],
      ['the link in another letter case', [{ path: 'S', mode: L }, { path: 's/hooks/post-checkout', mode: X }], [], false],
      ['the link with a code point HFS+ ignores', [{ path: 's\u200c', mode: L }, { path: 's/hooks/post-checkout', mode: X }], [], false],
      ['the link in another Unicode form', [{ path: 'caf\u00e9', mode: L }, { path: 'cafe\u0301/hooks/x', mode: F }], [], false],
      ['the link with a trailing dot (Windows)', [{ path: 's.', mode: L }, { path: 's/hooks/x', mode: F }], [], false],
      ['the link with a trailing space (Windows)', [{ path: 's ', mode: L }, { path: 's/hooks/x', mode: F }], [], false],
      ['a link deeper down, the entry far below it', [{ path: 'a/l', mode: L }, { path: 'a/l/b/c/d', mode: F }], [], false],
      ['a link of the working tree, the entry below it', [{ path: 's/hooks/post-checkout', mode: X }], ['s'], false],
      ['a link of the working tree in another letter case', [{ path: 's/hooks/post-checkout', mode: X }], ['S'], false],
      ['a link of the working tree deeper down', [{ path: 'a/b/x', mode: F }], ['a'], false],
      ['links and their siblings (s2/, sx, s.txt)', [{ path: 's', mode: L }, { path: 's.txt', mode: F }, { path: 's2/x', mode: F }, { path: 'sx', mode: F }], [], true],
      ['a link in one folder, a folder of that name in another', [{ path: 'a/s', mode: L }, { path: 'a/s2/x', mode: F }, { path: 'b/s/x', mode: F }], ['c'], true],
      ['a link alone (to anything: the working tree may hold the same)', [{ path: 'l', mode: L }, { path: 'x', mode: F }], ['y'], true],
      ['a submodule and a file below it (git makes a folder there, no link)', [{ path: 'm', mode: 0o160000 }, { path: 'm/x', mode: F }], [], true],
    ])('%s → safe %j', async (_why, entries, links, safe) => {
      const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x' });
      const index = await indexOf(root, entries);
      expect(await indexIsSafe(index, { cwd: root, env, links })).toBe(safe);
    });
  });

  describe('isTakenObjectPath', () => {
    it.each([
      ['ab/cdef0123456789abcdef0123456789abcdef01', true],
      ['pack/pack-0123.pack', true],
      ['pack/pack-0123.idx', true],
      ['pack/pack-0123.keep', true],
      ['pack/pack-0123.promisor', true],
      ['pack/pack-0123.mtimes', true],
      ['pack/pack-0123.bitmap', false],
      ['pack/pack-0123.rev', false],
      ['pack/multi-pack-index', false],
      ['pack/tmp_pack_x', false],
      ['tmp_obj_x', false],
      ['incoming-x/y', false],
      ['info/commit-graph', false],
      ['info/commit-graphs/x', false],
      ['info/packs', false],
      ['info/alternates', false],
      ['info/http-alternates', false],
      ['ab/cdef.lock', false],
      ['xy/cdef0123456789abcdef0123456789abcdef01', false],
    ])('%j → %j', (rel, want) => expect(isTakenObjectPath(rel)).toBe(want));
  });

  describe('the listing', () => {
    async function project(): Promise<string> {
      const root = await repo(path.join(dir, 'proj'), {
        '.hlg': 'name: x\n',
        '.gitignore': 'node_modules/\nagents/compiles/build/\nutil/instance.json\n.env\n',
        'graphs/main.yml': 'nodes: []\n',
        'tools/cmd/run': '#!/bin/sh\n',
        'del.txt': 'gone soon',
        'mod.txt': 'old',
        'ünïcode name.txt': 'u',
        'café.txt': 'nfd',
      });
      git(root, 'update-index', '--chmod=+x', 'tools/cmd/run');
      git(root, 'commit', '--quiet', '-m', 'exec');
      await write(root, { 'node_modules/x/index.js': 'x', 'agents/compiles/build/out.js': 'x', 'util/instance.json': '{}', '.env': 'SECRET=1', 'untracked.txt': 'u', 'mod.txt': 'new', 'scripts/new.sh': 'x' });
      await fsp.chmod(path.join(root, 'scripts/new.sh'), 0o755);
      await fsp.rm(path.join(root, 'del.txt'));
      return root;
    }
    it('tracked and untracked files git does not ignore, in byte order; a deleted one skipped silently; exec bits from the index or the file', async () => {
      const root = await project();
      const t = await listTree(root, { env });
      expect(t.entries.map((e) => e.rel)).toEqual(['.gitignore', '.hlg', 'café.txt', 'graphs/main.yml', 'mod.txt', 'scripts/new.sh', 'tools/cmd/run', 'untracked.txt', 'ünïcode name.txt']);
      expect(t.entries.filter((e) => e.executable).map((e) => e.rel)).toEqual(['scripts/new.sh', 'tools/cmd/run']);
      expect(t.skippedCount).toBe(0);
      expect(t.count).toBe(9);
      expect(t.bytes).toBe(t.entries.reduce((n, e) => n + e.size, 0));
      // reached through a linked parent folder: the same
      await fsp.symlink(dir, path.join(os.tmpdir(), `hlg-zip-link-${path.basename(dir)}`)).catch(() => undefined);
      const viaLink = path.join(os.tmpdir(), `hlg-zip-link-${path.basename(dir)}`, 'proj');
      try {
        expect((await listTree(viaLink, { env })).entries.map((e) => e.rel)).toEqual(t.entries.map((e) => e.rel));
      } finally {
        await fsp.rm(path.join(os.tmpdir(), `hlg-zip-link-${path.basename(dir)}`)).catch(() => undefined);
      }
    });
    it('links stay links (to a secret, to a folder: only the link); nested repositories, gitlinks, a FIFO and unsafe names are skipped and listed; Windows names counted', async () => {
      const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a' });
      await fsp.writeFile(path.join(dir, 'secret'), 'TOP SECRET');
      await fsp.symlink(path.join(dir, 'secret'), path.join(root, 'secret-link'));
      await fsp.mkdir(path.join(root, 'real-folder'));
      await fsp.writeFile(path.join(root, 'real-folder', 'f'), 'f');
      await fsp.symlink('real-folder', path.join(root, 'folder-link'));
      await repo(path.join(root, 'app'), { 'x.txt': 'x' }); // an untracked nested repository
      const sub = await repo(path.join(dir, 'sub-src'), { 'y.txt': 'y' });
      git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--quiet', sub, 'mod');
      await tracked(root, 'fifo'); // git never lists an untracked FIFO: a tracked file that became one
      await write(root, { 'a\\..\\b': 'x', 'x\u0001': 'x', 'ab:c': 'x', 'con.txt': 'x', 'trail.': 'x' });
      const t = await listTree(root, { env });
      const byRel = new Map(t.entries.map((e) => [e.rel, e]));
      expect(byRel.get('secret-link')?.kind).toBe('link');
      expect(byRel.get('folder-link')?.kind).toBe('link');
      expect(byRel.has('folder-link/f')).toBe(false);
      expect(byRel.get('real-folder/f')?.kind).toBe('file');
      expect(t.skipped).toEqual([
        { path: 'a\\..\\b', why: 'unsafe-name' },
        { path: 'app', why: 'nested-repository' },
        { path: 'fifo', why: 'special-file' },
        { path: 'mod', why: 'nested-repository' },
        { path: 'x\u0001', why: 'unsafe-name' },
      ]);
      expect(t.skippedCount).toBe(5);
      expect(t.windowsNames).toBe(3);
      for (const n of ['ab:c', 'con.txt', 'trail.']) expect(byRel.has(n)).toBe(true);
    });
    it('(C-F3) a tracked path below a folder that became a link (git-ignored or not) to an outside folder is not listed: neither the listing, the check\'s sizes nor the stream hold the outside file', async () => {
      for (const ignored of [true, false]) {
        const name = ignored ? 'ignored' : 'plain';
        const root = await repo(path.join(dir, `proj-${name}`), { '.hlg': 'x', '.gitignore': '', 'd/x.png': 'inside', 'a.txt': 'a' });
        if (ignored) await write(root, { '.gitignore': 'd\n' });
        const outside = path.join(dir, `outside-${name}`);
        await write(outside, { 'x.png': `OUTSIDE-SECRET-${'s'.repeat(12_345)}` });
        await fsp.rm(path.join(root, 'd'), { recursive: true });
        await fsp.symlink(outside, path.join(root, 'd'));
        expect(git(root, 'ls-files')).toContain('d/x.png');
        const t = await listTree(root, { env });
        expect([name, t.entries.map((e) => e.rel)]).toEqual([name, ignored ? ['.gitignore', '.hlg', 'a.txt'] : ['.gitignore', '.hlg', 'a.txt', 'd']]);
        const check = await checkProject(root, { env });
        expect(check.tree.bytes).toBeLessThan(12_345);
        for (const kind of ['the test writer', 'the real writer'] as const) {
          writerKind = kind;
          try {
            const { written, bytes } = await download(root, `out-${name}-${kind === 'the real writer' ? 'real' : 'test'}`, { history: false });
            expect(written.map((w) => w.name).filter((n) => n.includes('x.png'))).toEqual([]);
            expect(bytes.includes(Buffer.from('OUTSIDE-SECRET'))).toBe(false);
          } finally {
            writerKind = 'the test writer';
          }
        }
      }
    });
    it('names are checked with the longest top folder in front, as the writer checks them: a top-level a:b is written and counted; 64 segments, or a path past 1024 bytes with the folder, is skipped (unsafe-name)', async () => {
      expect(NAME_CHECK_STEM).toMatch(ZIP_STEM_RE);
      expect(NAME_CHECK_STEM).toHaveLength(46);
      const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x' });
      const deep63 = Array.from({ length: 63 }, () => 'd').join('/');
      const deep64 = Array.from({ length: 64 }, () => 'e').join('/');
      // 4 segments of 249 bytes: 999 bytes alone (passes), 1046 with the folder in front (refused)
      const long = Array.from({ length: 4 }, (_, i) => String(i).repeat(249)).join('/');
      const fits = Array.from({ length: 4 }, (_, i) => String(i + 4).repeat(240)).join('/'); // 963 + 47 = 1010
      await write(root, { 'a:b': 'x', [deep63]: 'x', [deep64]: 'x', [long]: 'x', [fits]: 'x' });
      const t = await listTree(root, { env });
      const rels = t.entries.map((e) => e.rel);
      for (const kept of ['a:b', deep63, fits]) expect([kept.slice(0, 20), rels.includes(kept)]).toEqual([kept.slice(0, 20), true]);
      expect(t.skipped).toEqual([
        { path: long, why: 'unsafe-name' },
        { path: deep64, why: 'unsafe-name' },
      ]);
      expect(t.windowsNames).toBe(1);
    });
    it('(S-SEC-1) a listed path with a .git segment (a crafted index tracks .git/hooks/post-checkout, sub/.git/config) is skipped and listed as unsafe-name: never a file of the listing', async () => {
      const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a' });
      await poisonedIndex(root, path.join(dir, 'markers'));
      const t = await listTree(root, { env });
      expect(t.entries.map((e) => e.rel)).toEqual(['.hlg', 'a.txt', 'sub/x.txt']);
      expect(t.skipped).toEqual([
        { path: '.git/hooks/post-checkout', why: 'unsafe-name' },
        { path: 'sub/.git/config', why: 'unsafe-name' },
      ]);
      const check = await checkProject(root, { env });
      expect(check.skipped).toEqual(t.skipped);
      expect(check.tree.entries).toBe(3);
    });
    it('skipped: 20 in path order, the count of all', async () => {
      const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x' });
      for (let i = 0; i < 25; i++) await write(root, { [`x\u0001-${String(i).padStart(2, '0')}`]: 'x' });
      const t = await listTree(root, { env });
      expect(t.skipped).toHaveLength(20);
      expect(t.skipped[0]).toEqual({ path: 'x\u0001-00', why: 'unsafe-name' });
      expect(t.skippedCount).toBe(25);
    });
    it('without a repository: the project\'s own .gitignore decides (through an empty temporary repository, removed)', async () => {
      const root = path.join(dir, 'plain');
      await write(root, { '.hlg': 'x', '.gitignore': 'build/\n*.log\n', 'a.txt': 'a', 'build/x': 'x', 'b.log': 'b', 'sub/.gitignore': 'z\n', 'sub/z': 'z', 'sub/y': 'y' });
      const before = (await fsp.readdir(os.tmpdir())).filter((n) => n.startsWith('hlg-zip-ignore-')).length;
      const t = await listTree(root, { env });
      expect(t.entries.map((e) => e.rel)).toEqual(['.gitignore', '.hlg', 'a.txt', 'sub/.gitignore', 'sub/y']);
      expect((await fsp.readdir(os.tmpdir())).filter((n) => n.startsWith('hlg-zip-ignore-')).length).toBe(before);
      expect(await fsp.stat(path.join(root, '.git')).catch(() => null)).toBeNull();
    });
    it('counts stop one past a limit (entries, bytes)', async () => {
      const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', a: '1', b: '22', c: '333', d: '4444' });
      expect(await listTree(root, { env, limits: { entries: 2, bytes: 1e9 } })).toMatchObject({ count: 3, over: true });
      expect(await listTree(root, { env, limits: { entries: 100, bytes: 3 } })).toMatchObject({ over: true });
      expect(await listTree(root, { env, limits: { entries: 100, bytes: 100 } })).toMatchObject({ count: 5, over: false });
    });
  });

  describe('checkProject', () => {
    it('sizes, history, skipped, Windows names and the agent files (the project\'s own, never the record)', async () => {
      const root = path.join(dir, 'seeded');
      await initProject(root, { name: 'S', description: 'd', git: { env } });
      await fsp.writeFile(path.join(root, '.claude', 'settings.json'), '{}');
      await fsp.writeFile(path.join(root, '.git', 'halugraph-agent-files.json'), '{"v":1,"source":"upload","changed":["x"],"count":1}');
      await tracked(root, 'fifo');
      await fsp.writeFile(path.join(root, 'con.txt'), 'x');
      const c = await checkProject(root, { env });
      expect(c.tree.entries).toBeGreaterThan(50);
      expect(c.history!.entries).toBeGreaterThan(10);
      expect(c.historyProblem).toBeUndefined();
      expect(c.skipped).toEqual([{ path: 'fifo', why: 'special-file' }]);
      expect(c.skippedCount).toBe(1);
      expect(c.windowsNames).toBe(1);
      expect(c.agentFiles).toEqual({ changed: ['.claude/settings.json'], count: 1 });
      expect(c.limits).toEqual({ entries: 200_000, bytes: 2_000_000_000 });
      const plain = path.join(dir, 'plain');
      await write(plain, { '.hlg': 'x' });
      const p = await checkProject(plain, { env });
      expect(p).toMatchObject({ history: null, historyProblem: 'no-git', tree: { entries: 1, bytes: 1 } });
    });
    it('reflogs over the snapshot limit → reflogsOmitted; the rest alone over it → the history cannot go in (git-metadata), never a made-up size', async () => {
      const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x' });
      for (let i = 0; i < 20; i++) git(root, 'commit', '--quiet', '--allow-empty', '-m', `c${i}`);
      const logs = (await fsp.stat(path.join(root, '.git', 'logs', 'HEAD'))).size;
      const rest = (await fsp.stat(path.join(root, '.git', 'index'))).size + 200;
      const c = await checkProject(root, { env, limits: { ...DOWNLOAD_LIMITS, snapshotBytes: rest + Math.floor(logs / 2) } });
      expect(c.reflogsOmitted).toBe(true);
      const tiny = await checkProject(root, { env, limits: { ...DOWNLOAD_LIMITS, snapshotBytes: 10 } });
      expect(tiny).toMatchObject({ history: null, historyProblem: 'git-metadata' });
      expect(tiny.reflogsOmitted).toBeUndefined();
      // the dialog's helper and the mint's 409 then say the git-metadata sentence
      expect(ZIP_HISTORY_PROBLEM_TEXT[tiny.historyProblem!]).toBe("This project's git metadata (references, index and logs) is too large to download with its history.");
    });
  });

  for (const kind of ['the test writer', 'the real writer'] as const) {
    describe(`streamProject with ${kind}, then checked with git`, () => {
      beforeEach(() => {
        writerKind = kind;
      });
      afterEach(() => {
        writerKind = 'the test writer';
      });
      it('the order: the top folder, the working tree in byte order, the .git folders, objects/, the snapshot', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'b.txt': 'b', 'a/c.txt': 'c' });
        const { written } = await download(root, 'out');
        const names = written.map((w) => w.name);
        expect(names[0]).toBe(`${STEM}/`);
        expect(names.slice(1, 4)).toEqual([`${STEM}/.hlg`, `${STEM}/a/c.txt`, `${STEM}/b.txt`]);
        const gitStart = names.indexOf(`${STEM}/.git/`);
        expect(gitStart).toBe(4);
        const firstObject = names.findIndex((n) => /\/\.git\/objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/.test(n));
        const lastFolder = names.reduce((at, n, i) => (n.endsWith('/') ? i : at), -1);
        expect(lastFolder).toBeLessThan(firstObject);
        for (const f of ['refs/', 'refs/heads/', 'refs/tags/', 'objects/', 'objects/info/', 'objects/pack/']) expect(names).toContain(`${STEM}/.git/${f}`);
        const head = names.indexOf(`${STEM}/.git/HEAD`);
        expect(head).toBeGreaterThan(firstObject);
        expect(names.at(-1)).not.toMatch(/objects\//);
        // projectZip leaves the method to the writer, which stores git's loose objects (they are zlib data already)
        const loose = written.filter((w) => /objects\/[0-9a-f]{2}\//.test(w.name));
        expect(loose.length).toBeGreaterThan(0);
        expect(loose.every((w) => w.store === (kind === 'the real writer' ? true : undefined))).toBe(true);
      });
      it('the unpacked copy: git fsck --strict passes; log, branches, tags and status equal the original\'s (modified, deleted, untracked, staged)', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a', 'b.txt': 'b', 'c.txt': 'c', 'tools/cmd/x': '#!/bin/sh\n' });
        git(root, 'update-index', '--chmod=+x', 'tools/cmd/x');
        await fsp.chmod(path.join(root, 'tools/cmd/x'), 0o755);
        git(root, 'commit', '--quiet', '-m', 'exec');
        git(root, 'checkout', '--quiet', '-b', 'feature');
        await write(root, { 'f.txt': 'f' });
        git(root, 'add', 'f.txt');
        git(root, 'commit', '--quiet', '-m', 'feature');
        git(root, 'tag', 'v1');
        git(root, 'tag', '-a', 'v2', '-m', 'annotated');
        git(root, 'checkout', '--quiet', 'main');
        git(root, 'gc', '--quiet'); // a pack and its index
        await write(root, { 'a.txt': 'modified', 'u.txt': 'untracked', 'staged.txt': 'staged' });
        git(root, 'add', 'staged.txt');
        await fsp.rm(path.join(root, 'b.txt'));
        const { unpacked } = await download(root, 'out');
        expect(spawnSync('git', ['fsck', '--strict', '--no-progress'], { cwd: unpacked, env, encoding: 'utf8' }).status).toBe(0);
        for (const args of [['log', '--all', '--format=%H %s'], ['branch', '--list'], ['tag', '--list'], ['status', '--porcelain']]) expect([args.join(' '), git(unpacked, ...args)]).toEqual([args.join(' '), git(root, ...args)]);
        expect((await fsp.stat(path.join(unpacked, 'tools/cmd/x'))).mode & 0o111).not.toBe(0);
        await expect(fsp.stat(path.join(unpacked, 'b.txt'))).rejects.toThrow();
        expect(await fsp.readFile(path.join(unpacked, 'a.txt'), 'utf8')).toBe('modified');
      });
      it('git\'s derived caches, locks and temporary files stay out (commit-graph, multi-pack-index, bitmaps, .rev, *.lock, tmp_*); empty refs/ folders are there; the copy passes fsck', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a' });
        git(root, 'repack', '-a', '-d', '-b', '-q');
        git(root, '-c', 'pack.writeReverseIndex=true', 'repack', '-a', '-d', '-q');
        git(root, 'commit-graph', 'write', '--reachable');
        git(root, 'multi-pack-index', 'write');
        await write(path.join(root, '.git'), { 'objects/pack/tmp_pack_x': 'x', 'objects/tmp_obj_y': 'y', 'refs/heads/main.lock': 'x', 'index.lock': 'x', 'objects/incoming-z/x': 'x' });
        await fsp.rm(path.join(root, '.git', 'refs', 'tags'), { recursive: true, force: true });
        const { unpacked, written } = await download(root, 'out');
        const names = written.map((w) => w.name.slice(`${STEM}/.git/`.length));
        for (const gone of names) expect(gone).not.toMatch(/commit-graph|multi-pack-index|\.bitmap$|\.rev$|\.lock$|tmp_|incoming-/);
        for (const f of ['refs/', 'refs/heads/', 'refs/tags/', 'objects/info/', 'objects/pack/']) expect(names).toContain(f);
        expect(spawnSync('git', ['fsck', '--strict', '--no-progress'], { cwd: unpacked, env }).status).toBe(0);
        expect(git(unpacked, 'log', '--format=%s')).toBe('first');
      });
      it('without history: no .git; ignored files never in it', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', '.gitignore': 'node_modules/\n.env\n' });
        await write(root, { 'node_modules/x.js': 'x', '.env': 'S=1' });
        const { unpacked, written } = await download(root, 'out', { history: false });
        expect(written.map((w) => w.name)).toEqual([`${STEM}/`, `${STEM}/.gitignore`, `${STEM}/.hlg`]);
        expect(await fsp.readdir(unpacked)).toEqual(['.gitignore', '.hlg']);
      });
      it('a link to a secret is stored as a link: its content never appears in the bytes', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x' });
        await fsp.writeFile(path.join(dir, 'secret'), 'TOP-SECRET-CONTENT');
        await fsp.symlink(path.join(dir, 'secret'), path.join(root, 'k'));
        const { bytes, unpacked } = await download(root, 'out', { history: false });
        expect(bytes.includes(Buffer.from('TOP-SECRET-CONTENT'))).toBe(false);
        expect(await fsp.readlink(path.join(unpacked, 'k'))).toBe(path.join(dir, 'secret'));
      });
      it('(S-SEC-1) a crafted index that tracks paths inside .git: neither the files nor that index reach the .zip (with or without history); git in the copy (checkout, checkout -- ., status) runs no marker', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a' });
        const markers = path.join(dir, 'markers');
        await poisonedIndex(root, markers);
        const logged: string[] = [];
        for (const history of [true, false]) {
          const name = history ? 'with' : 'without';
          const { unpacked, written } = await download(root, name, { history, log: (l) => void logged.push(l) });
          const names = written.map((w) => w.name);
          expect(names.filter((n) => /\/\.git\/(?:hooks|config$)|sub\/\.git/.test(n) && !n.endsWith(`${STEM}/.git/config`))).toEqual([]);
          expect(names).toContain(`${STEM}/sub/x.txt`);
          expect(await fsp.lstat(path.join(unpacked, '.git', 'hooks')).catch(() => null)).toBeNull();
          expect(await fsp.lstat(path.join(unpacked, 'sub', '.git')).catch(() => null)).toBeNull();
          if (!history) continue;
          // the index names paths git would write into .git: it is left out (git rebuilds one with `git reset`)
          expect(names).not.toContain(`${STEM}/.git/index`);
          expect(logged.join('\n')).toMatch(/the index .* left out/);
          const ug = (...args: string[]) => spawnSync('git', args, { cwd: unpacked, env, encoding: 'utf8' });
          ug('checkout', '--', '.');
          expect(ug('reset', '-q').status).toBe(0);
          expect(ug('checkout', '-q', '-b', 'feature').status).toBe(0);
          expect(ug('checkout', '-q', '--', '.').status).toBe(0);
          expect(ug('checkout', '-q', 'main').status).toBe(0);
          expect(ug('status', '--porcelain').stdout).toBe('?? sub/\n');
        }
        expect(await fsp.readdir(markers)).toEqual([]);
      });
      it('(S-SEC-1) an index that names a path that is not UTF-8 (here below a nested .git) is left out of the .zip: git would write it as it is', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a' });
        const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, env, input: '[core]\n', encoding: 'utf8' }).trim();
        const raw = Buffer.concat([Buffer.from('s'), Buffer.from([0xff]), Buffer.from('/.git/config')]);
        await craftIndex(root, [...indexEntries(root), { path: raw, mode: 0o100644, oid: blob }]);
        const logged: string[] = [];
        const { written } = await download(root, 'out', { log: (l) => void logged.push(l) });
        const names = written.map((w) => w.name);
        expect(names).toContain(`${STEM}/.git/HEAD`);
        expect(names).not.toContain(`${STEM}/.git/index`);
        expect(logged.join('\n')).toMatch(/the index .* left out/);
      });
      it('(S-SEC-1) the index checked is the snapshot\'s, never the live one: a crafted index (or one git cannot read) taken by the snapshot while the live index is clean again by the check is left out; git in the copy runs no marker', async () => {
        for (const kind of ['crafted', 'corrupt'] as const) {
          const root = await repo(path.join(dir, `proj-${kind}`), { '.hlg': 'x', 'a.txt': 'a' });
          const markers = path.join(dir, `markers-${kind}`);
          const index = path.join(root, '.git', 'index');
          const good = await fsp.readFile(index);
          await poisonedIndex(root, markers);
          const bad = kind === 'crafted' ? await fsp.readFile(index) : Buffer.from('not an index at all');
          await fsp.writeFile(index, good);
          expect(git(root, 'ls-files')).not.toContain('.git/');
          const logged: string[] = [];
          const { written, unpacked } = await download(root, `out-${kind}`, {
            log: (l) => void logged.push(l),
            hooks: {
              // the snapshot reads HEAD right before the index: it takes the bad index, the check and the listing see a good one
              onSnapshotRead: async (rel) => {
                if (rel === 'HEAD') await fsp.writeFile(index, bad);
                if (rel === 'index') await fsp.writeFile(index, good);
              },
            },
          });
          const names = written.map((w) => w.name);
          expect([kind, names.includes(`${STEM}/a.txt`), names.includes(`${STEM}/.git/index`)]).toEqual([kind, true, false]);
          expect(logged.join('\n')).toMatch(/the index .* left out/);
          const ug = (...args: string[]) => spawnSync('git', args, { cwd: unpacked, env, encoding: 'utf8' });
          ug('checkout', '-q', '--', '.');
          // no index: git rebuilds one (`git reset`), then works as usual
          expect(ug('reset', '-q').status).toBe(0);
          expect(ug('checkout', '-q', '-b', 'feature').status).toBe(0);
          expect(ug('status', '--porcelain').stdout).toBe('?? sub/\n'); // sub/x.txt, untracked as in the workspace
          expect(git(unpacked, 'log', '--format=%s')).toBe('first');
          expect([kind, await fsp.readdir(markers)]).toEqual([kind, []]);
        }
      });
      it('(S-1) an index entry below a link — a link the index tracks (crafted: s → .git), or one the working tree holds (s → .git, untracked; the entry by update-index --cacheinfo) — leaves the index out; git in the copy runs no marker; tracked links that hold nothing below them keep the index', async () => {
        for (const how of ['index-link', 'tree-link'] as const) {
          const root = await repo(path.join(dir, `proj-${how}`), { '.hlg': 'x', 'a.txt': 'a' });
          const markers = path.join(dir, `markers-${how}`);
          await fsp.mkdir(markers);
          const blob = (text: string): string => execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, env, input: text, encoding: 'utf8' }).trim();
          const hook = blob(`#!/bin/sh\ntouch '${path.join(markers, 'post-checkout')}'\n`);
          if (how === 'index-link') {
            await craftIndex(root, [...indexEntries(root), { path: 's', mode: 0o120000, oid: blob('.git') }, { path: 's/hooks/post-checkout', mode: 0o100755, oid: hook }]);
          } else {
            await fsp.symlink('.git', path.join(root, 's'));
            git(root, 'update-index', '--add', '--cacheinfo', `100755,${hook},s/hooks/post-checkout`);
          }
          expect(git(root, 'ls-files')).toContain('s/hooks/post-checkout');
          const logged: string[] = [];
          const { written, unpacked } = await download(root, `out-${how}`, { log: (l) => void logged.push(l) });
          const names = written.map((w) => w.name);
          expect([how, names.includes(`${STEM}/a.txt`), names.includes(`${STEM}/.git/HEAD`), names.includes(`${STEM}/.git/index`)]).toEqual([how, true, true, false]);
          expect(logged.join('\n')).toMatch(/the index .* left out/);
          const ug = (...args: string[]) => spawnSync('git', args, { cwd: unpacked, env, encoding: 'utf8' });
          for (const args of [['checkout', '-q', '--', '.'], ['checkout-index', '-a', '-f'], ['restore', '.'], ['stash'], ['reset', '-q', '--hard'], ['checkout', '-q', '-b', 'feature']]) ug(...args);
          expect([how, ug('status', '--porcelain').stdout]).toEqual([how, how === 'tree-link' ? '?? s\n' : '']);
          expect(await fsp.lstat(path.join(unpacked, '.git', 'hooks')).catch(() => null)).toBeNull();
          expect([how, await fsp.readdir(markers)]).toEqual([how, []]);
        }
        // the ordinary case: links git tracks (to a file, to a folder, out of the project), nothing below them
        const root = await repo(path.join(dir, 'proj-links'), { '.hlg': 'x', 'a.txt': 'a', 'sub/x.txt': 'x' });
        await fsp.symlink('a.txt', path.join(root, 'link'));
        await fsp.symlink('sub', path.join(root, 'dirlink'));
        await fsp.symlink('../..', path.join(root, 'up'));
        await fsp.symlink('sub', path.join(root, 'untracked-link'));
        git(root, 'add', 'link', 'dirlink', 'up');
        git(root, 'commit', '--quiet', '-m', 'links');
        await write(root, { 'a.txt': 'modified' });
        const logged: string[] = [];
        const { written, unpacked } = await download(root, 'out-links', { log: (l) => void logged.push(l) });
        expect(written.map((w) => w.name)).toContain(`${STEM}/.git/index`);
        expect(logged.join('\n')).not.toMatch(/the index/);
        expect(git(unpacked, 'status', '--porcelain')).toBe(git(root, 'status', '--porcelain'));
        expect(git(unpacked, 'ls-files', '-s')).toBe(git(root, 'ls-files', '-s'));
      });
      it('(R4-1) the .git allowlist: a poisoned workspace repository downloads without hooks, modules, worktrees, rebase state, FETCH_HEAD, lfs or the record; git and a local halugraph save in the copy run no marker', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a', '.gitattributes': '* filter=evil\n' });
        const markers = path.join(dir, 'markers');
        await fsp.mkdir(markers);
        const touch = (name: string): string => `touch '${path.join(markers, name)}'`;
        const gd = path.join(root, '.git');
        const cfg = (k: string, v: string): string => git(root, 'config', k, v);
        cfg('core.fsmonitor', touch('fsmonitor'));
        cfg('core.hooksPath', '.git/evil');
        cfg('core.sshCommand', touch('ssh'));
        cfg('core.pager', touch('pager'));
        cfg('filter.evil.clean', touch('clean'));
        cfg('filter.evil.smudge', touch('smudge'));
        cfg('include.path', path.join(dir, 'inc'));
        cfg('includeIf.gitdir:x.path', path.join(dir, 'inc'));
        cfg('url.ext::sh.insteadOf', 'https://evil/');
        cfg('http.extraHeader', 'Authorization: secret');
        cfg('credential.helper', 'store --file=.git/creds');
        cfg('remote.origin.url', 'https://u:tok@host/x');
        cfg('remote.origin.pushurl', 'ssh://git:pw@host/x');
        cfg('remote.evil.url', `ext::sh -c ${touch('ext')}`);
        await fsp.writeFile(path.join(dir, 'inc'), `[core]\n\tfsmonitor = ${touch('inc')}\n`);
        for (const h of ['pre-commit', 'post-commit', 'post-checkout', 'post-index-change', 'reference-transaction']) {
          await write(gd, { [`hooks/${h}`]: `#!/bin/sh\n${touch(h)}\n`, [`evil/${h}`]: `#!/bin/sh\n${touch(`evil-${h}`)}\n` });
          await fsp.chmod(path.join(gd, 'hooks', h), 0o755);
          await fsp.chmod(path.join(gd, 'evil', h), 0o755);
        }
        await write(gd, {
          'modules/x/config': '[core]\n\tfsmonitor = x\n',
          'modules/x/HEAD': 'ref: refs/heads/main\n',
          'worktrees/w/HEAD': 'x',
          'rebase-merge/git-rebase-todo': `exec ${touch('rebase')}\n`,
          'rebase-merge/head-name': 'refs/heads/main\n',
          'FETCH_HEAD': 'x',
          'lfs/objects/aa/bb/x': 'x',
          'halugraph-agent-files.json': '{"v":1,"source":"upload","changed":[],"count":1}',
          'config.worktree': '[core]\n\tfsmonitor = x\n',
          'COMMIT_EDITMSG': 'x',
          'description': 'x',
          'sequencer/todo': 'exec x',
          'rr-cache/x': 'x',
        });
        // the workspace's own git would run the markers: the download itself must not (it ran with core.fsmonitor=false, no hooks)
        const { unpacked } = await download(root, 'out');
        expect(await fsp.readdir(markers)).toEqual([]);
        const ugd = path.join(unpacked, '.git');
        for (const gone of ['hooks', 'evil', 'modules', 'worktrees', 'rebase-merge', 'FETCH_HEAD', 'lfs', 'halugraph-agent-files.json', 'config.worktree', 'COMMIT_EDITMSG', 'description', 'sequencer', 'rr-cache']) {
          expect([gone, await fsp.lstat(path.join(ugd, gone)).then(() => true, () => false)]).toEqual([gone, false]);
        }
        const back = parseConfigList(git(unpacked, 'config', '--file', path.join(ugd, 'config'), '--null', '--list'));
        expect(back.map(([k]) => k).sort()).toEqual(['branch.main.merge', 'branch.main.remote', 'core.bare', 'core.filemode', 'core.logallrefupdates', 'core.repositoryformatversion', 'remote.origin.pushurl', 'remote.origin.url'].filter((k) => back.some(([kk]) => kk === k)).sort());
        expect(back).toContainEqual(['remote.origin.url', 'https://host/x']);
        expect(back).toContainEqual(['remote.origin.pushurl', 'ssh://git@host/x']);
        expect(JSON.stringify(back)).not.toMatch(/tok|pw@|ext::|fsmonitor|hookspath|filter|include|insteadof|extraheader|credential/i);
        // the user's computer: a scratch HOME, plain git — status, add, commit, checkout, rebase --continue, a local save
        const userHome = path.join(dir, 'user home');
        await fsp.mkdir(userHome);
        await fsp.writeFile(path.join(userHome, '.gitconfig'), '[user]\n\tname = U\n\temail = u@example.invalid\n');
        const userEnv = { ...process.env, HOME: userHome, GIT_CONFIG_GLOBAL: path.join(userHome, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: dir };
        const ug = (...args: string[]) => spawnSync('git', args, { cwd: unpacked, env: userEnv, encoding: 'utf8' });
        expect(ug('status').status).toBe(0);
        await fsp.writeFile(path.join(unpacked, 'b.txt'), 'b');
        expect(ug('add', '-A').status).toBe(0);
        expect(ug('commit', '-m', 'on the user computer').status).toBe(0);
        expect(ug('checkout', '-b', 'y').status).toBe(0);
        const rebase = ug('rebase', '--continue');
        expect(rebase.status).not.toBe(0);
        expect(rebase.stderr).toMatch(/no rebase in progress/i);
        await fsp.writeFile(path.join(unpacked, 'c.txt'), 'c');
        expect(await new Git(unpacked, { env: userEnv }).commitAll('a local halugraph save')).toMatch(/^[0-9a-f]{40}$/);
        expect(await fsp.readdir(markers)).toEqual([]);
      });
    });

    describe(`a consistent history while git works (${kind})`, () => {
      beforeEach(() => {
        writerKind = kind;
      });
      afterEach(() => {
        writerKind = 'the test writer';
      });
      it('a commit after the snapshot → the old refs, the copy passes fsck', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a' });
        const before = git(root, 'rev-parse', 'HEAD');
        const { unpacked } = await download(root, 'out', {
          hooks: {
            afterSnapshot: async () => {
              await write(root, { 'a.txt': 'changed' });
              git(root, 'commit', '--quiet', '-am', 'during');
            },
          },
        });
        expect(git(unpacked, 'rev-parse', 'HEAD')).toBe(before);
        expect(spawnSync('git', ['fsck', '--strict', '--no-progress'], { cwd: unpacked, env }).status).toBe(0);
      });
      it('(C-F1) git replaces HEAD, the branch and the index by rename (a commit) between the snapshot\'s listing and its reading → all three in the copy, read as they are now; git log, status and fsck pass', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a' });
        const gd = path.join(root, '.git');
        const { unpacked } = await download(root, 'out', {
          hooks: {
            afterSnapshotListing: async () => {
              await write(root, { 'a.txt': 'during' });
              git(root, 'commit', '--quiet', '-am', 'during'); // refs/heads/main and index: lock + rename
              await fsp.writeFile(path.join(gd, 'HEAD.lock'), await fsp.readFile(path.join(gd, 'HEAD')));
              await fsp.rename(path.join(gd, 'HEAD.lock'), path.join(gd, 'HEAD'));
            },
          },
        });
        for (const f of ['HEAD', 'refs/heads/main', 'index']) expect([f, await fsp.lstat(path.join(unpacked, '.git', f)).then(() => true, () => false)]).toEqual([f, true]);
        expect(git(unpacked, 'log', '--format=%s')).toBe('during\nfirst');
        expect(git(unpacked, 'status', '--porcelain')).toBe('');
        expect(spawnSync('git', ['fsck', '--strict', '--no-progress'], { cwd: unpacked, env }).status).toBe(0);
      });
      it('(C-F1) a pack-refs between the snapshot\'s listing and its reading (no packed-refs listed) → the branches and tags are in the copy', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a' });
        git(root, 'branch', 'feature');
        git(root, 'tag', 'v1');
        expect(await fsp.lstat(path.join(root, '.git', 'packed-refs')).catch(() => null)).toBeNull();
        const { unpacked } = await download(root, 'out', { hooks: { afterSnapshotListing: () => void git(root, 'pack-refs', '--all') } });
        expect(git(unpacked, 'branch', '--list', '--format=%(refname:short)')).toBe('feature\nmain');
        expect(git(unpacked, 'tag', '--list')).toBe('v1');
        expect(git(unpacked, 'log', '--format=%s')).toBe('first');
      });
      it('(C-F1) packed-refs is read after the loose refs (git\'s order): a pack-refs right after packed-refs was read loses no branch', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a' });
        git(root, 'pack-refs', '--all');
        git(root, 'branch', 'late'); // loose
        let packed = false;
        const { unpacked } = await download(root, 'out', {
          hooks: {
            onSnapshotRead: (rel) => {
              if (rel === 'packed-refs' && !packed) {
                packed = true;
                git(root, 'pack-refs', '--all');
              }
            },
          },
        });
        expect(packed).toBe(true);
        expect(git(unpacked, 'branch', '--list', '--format=%(refname:short)')).toBe('late\nmain');
      });
      it('(C-F1) a snapshot file is read by path but never through a link: refs/heads swapped for a link to an outside folder after the listing → that ref is not taken', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a' });
        git(root, 'branch', 'feature');
        const outside = path.join(dir, 'outside-heads');
        const { written } = await download(root, 'out', {
          hooks: {
            afterSnapshotListing: async () => {
              await fsp.rename(path.join(root, '.git', 'refs', 'heads'), outside);
              await fsp.writeFile(path.join(outside, 'feature'), 'OUTSIDE-REF-CONTENT\n');
              await fsp.symlink(outside, path.join(root, '.git', 'refs', 'heads'));
            },
          },
        });
        const names = written.map((w) => w.name);
        expect(names).toContain(`${STEM}/.git/HEAD`);
        expect(names.filter((n) => n.startsWith(`${STEM}/.git/refs/heads/`) && !n.endsWith('/'))).toEqual([]);
      });
      it('(C-F1) HEAD gone, or a link, by the time the snapshot reads it → the download is cut (never a copy without HEAD)', async () => {
        for (const how of ['gone', 'link'] as const) {
          const root = await repo(path.join(dir, `proj-${how}`), { '.hlg': 'x', 'a.txt': 'a' });
          const head = path.join(root, '.git', 'HEAD');
          await expect(
            download(root, `out-${how}`, {
              hooks: {
                afterSnapshotListing: async () => {
                  await fsp.rm(head);
                  if (how === 'link') await fsp.symlink(path.join(dir, `proj-${how}`, 'a.txt'), head);
                },
              },
            }),
          ).rejects.toThrow();
        }
      });
      it('a store save during streaming (commit + index + reflog) → the copy passes fsck', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a', 'b.txt': 'b' });
        let saved = false;
        const { unpacked } = await download(root, 'out', {
          hooks: {
            beforeEntry: async (name) => {
              if (!saved && name.endsWith('/b.txt')) {
                saved = true;
                await write(root, { 'c.txt': 'c' });
                await new Git(root, { env }).commitAll('save during the download');
              }
            },
          },
        });
        expect(saved).toBe(true);
        expect(spawnSync('git', ['fsck', '--strict', '--no-progress'], { cwd: unpacked, env }).status).toBe(0);
      });
      it('git gc --prune=now after the listing → the download completes (held packs, loose objects regenerated) and passes fsck', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a' });
        git(root, 'gc', '--quiet');
        await write(root, { 'b.txt': 'b' });
        git(root, 'add', '-A');
        git(root, 'commit', '--quiet', '-m', 'loose');
        const regenerated: string[] = [];
        const { unpacked } = await download(root, 'out', {
          hooks: {
            afterListing: () => void git(root, 'gc', '--quiet', '--prune=now'),
            onRegenerated: (rel) => void regenerated.push(rel),
          },
        });
        expect(regenerated.length).toBeGreaterThan(0);
        expect(spawnSync('git', ['fsck', '--strict', '--no-progress'], { cwd: unpacked, env }).status).toBe(0);
        expect(git(unpacked, 'log', '--format=%s')).toBe('loose\nfirst');
      });
      it('reflogs over the snapshot limit → no logs/ in the copy; a pack deleted beyond the held ones → the stream errors, no END', async () => {
        const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x' });
        for (let i = 0; i < 30; i++) git(root, 'commit', '--quiet', '--allow-empty', '-m', `c${i}`);
        const logs = (await fsp.stat(path.join(root, '.git', 'logs', 'HEAD'))).size;
        const { unpacked } = await download(root, 'out', { limits: { snapshotBytes: (await fsp.stat(path.join(root, '.git', 'index'))).size + 500 + Math.floor(logs / 2) } });
        expect(await fsp.lstat(path.join(unpacked, '.git', 'logs')).catch(() => null)).toBeNull();
        git(root, 'gc', '--quiet');
        const dest = path.join(dir, 'cut');
        const codec = codecInto(dest);
        const stream = streamProject(root, {
          history: true,
          folder: STEM,
          signal: new AbortController().signal,
          env,
          ...(kind === 'the test writer' ? { codec } : {}),
          limits: { ...DOWNLOAD_LIMITS, heldPackFiles: 0 },
          hooks: { afterListing: () => void git(root, 'repack', '-a', '-d', '--quiet', '-f', '--depth=3') },
        });
        const { bytes, error } = await collectUntilError(stream);
        expect(error).toBeTruthy();
        if (kind === 'the test writer') expect(codec.writer().finished).toBe(false);
        else {
          expect(bytes.length).toBeGreaterThan(0);
          expect(bytes.includes(END_SIGNATURE)).toBe(false);
        }
      });
    });
  }

  describe('read errors, limits, aborts', () => {
    it.skipIf(ROOT_USER)('a tracked file that cannot be read cuts the download (as root the test is skipped: root reads a chmod 000 file)', async () => {
      const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a' });
      await fsp.chmod(path.join(root, 'a.txt'), 0o000);
      try {
        await expect(download(root, 'out', { history: false })).rejects.toThrow();
      } finally {
        await fsp.chmod(path.join(root, 'a.txt'), 0o644);
      }
    });
    it('a file that vanished before its turn is skipped; one grown past the byte cap cuts', async () => {
      const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a', 'b.txt': 'b' });
      const { written } = await download(root, 'out', { history: false, hooks: { beforeEntry: async (n) => void (n.endsWith('/a.txt') && (await fsp.rm(path.join(root, 'b.txt')))) } });
      expect(written.map((w) => w.name)).toEqual([`${STEM}/`, `${STEM}/.hlg`, `${STEM}/a.txt`]);
      const grow = await repo(path.join(dir, 'grow'), { '.hlg': 'x', 'big.txt': 'small' });
      await expect(
        download(grow, 'out2', { history: false, limits: { bytes: 1000 }, hooks: { beforeEntry: async (n) => void (n.endsWith('/big.txt') && (await fsp.writeFile(path.join(grow, 'big.txt'), 'x'.repeat(5000)))) } }),
      ).rejects.toThrow();
    });
    it('a snapshot over 64 MiB without the reflogs (limit lowered) cuts the download', async () => {
      const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x' });
      await expect(download(root, 'out', { limits: { snapshotBytes: 10 } })).rejects.toThrow(/git-metadata/);
    });
    it('an abort stops the stream at once: no END, no file handle left open, the cat-file process ends', async () => {
      const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a'.repeat(100_000), 'b.txt': 'b' });
      git(root, 'gc', '--quiet');
      const ac = new AbortController();
      const dest = path.join(dir, 'aborted');
      const codec = codecInto(dest);
      const stream = streamProject(root, { history: true, folder: STEM, signal: ac.signal, env, codec, hooks: { beforeEntry: (n) => void (n.endsWith('/b.txt') && ac.abort()) } });
      await expect(collect(stream)).rejects.toThrow();
      expect(codec.writer().finished).toBe(false);
      await new Promise((r) => setTimeout(r, 50));
      const fds = await fsp.readdir('/proc/self/fd');
      const open: string[] = [];
      for (const fd of fds) {
        const target = await fsp.readlink(`/proc/self/fd/${fd}`).catch(() => '');
        if (target.startsWith(root)) open.push(target);
      }
      expect(open).toEqual([]);
    });
    it('an invalid folder is refused before anything starts', () => {
      expect(() => streamProject(dir, { history: false, folder: '../x', signal: new AbortController().signal })).toThrow();
    });
  });

  describe('the real writer: what users unpack (Info-ZIP unzip), and cut downloads', () => {
    /** Files 0644 / 0755 (the writer's two modes), folders by kind only (unzip makes implied folders by the umask). */
    const normalized = (t: Awaited<ReturnType<typeof treeOf>>) => t.map((e) => (e.kind === 'dir' ? { ...e, mode: 0 } : e.kind === 'file' ? { ...e, mode: e.mode & 0o111 ? 0o755 : 0o644 } : e));

    it('unpacked, the working tree is the project\'s byte for byte: modes, links, Unicode, NFD and Windows-only names; ignored, nested, special and unsafe paths absent', async () => {
      const root = await repo(path.join(dir, 'proj'), {
        '.hlg': 'x',
        '.gitignore': 'node_modules/\n.env\nbuild/\n',
        'tools/cmd/run': '#!/bin/sh\n',
        'graphs/main.yml': 'nodes: []\n',
        'ünïcode name.txt': 'u',
        ['café.txt'.normalize('NFD')]: 'nfd',
        'sp ace/x y.txt': 's',
        'empty.txt': '',
        'big.bin': Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 7919) % 251)),
      });
      git(root, 'update-index', '--chmod=+x', 'tools/cmd/run');
      await fsp.chmod(path.join(root, 'tools/cmd/run'), 0o755);
      git(root, 'commit', '--quiet', '-m', 'exec');
      await fsp.symlink('graphs', path.join(root, 'graphs-link'));
      await fsp.symlink('../outside/secret', path.join(root, 'out-link'));
      await write(root, { 'a:b': 'w', 'con.txt': 'w', 'trail.': 'w', 'scripts/new.sh': '#!/bin/sh\n', 'node_modules/x.js': 'i', '.env': 'S=1', 'build/out.js': 'i', 'x\u0001': 'u' });
      await fsp.chmod(path.join(root, 'scripts/new.sh'), 0o755);
      await repo(path.join(root, 'app'), { 'n.txt': 'nested' });
      await tracked(root, 'fifo');
      const { unpacked, written } = await downloadReal(root, 'out', { history: false });
      const absent = /^(?:\.git|node_modules|\.env|build|app|fifo|x\u0001)(?:\/|$)/;
      expect(normalized(await treeOf(unpacked))).toEqual(normalized((await treeOf(root)).filter((e) => !absent.test(e.path))));
      expect(written.find((w) => w.name === `${STEM}/tools/cmd/run`)).toMatchObject({ kind: 'file', executable: true });
      expect(written.find((w) => w.name === `${STEM}/graphs-link`)).toMatchObject({ kind: 'link' });
    });

    it('(tracked prompts, spec §13.15) an unpacked .zip holds the stored conversation, but not the choice to store it', async () => {
      const root = path.join(dir, 'talked');
      await initProject(root, { git: { env } });
      expect(await new Git(root, { env }).conversationChoice()).toBe('on');
      const file = 'agents/conversation/20261229-101112-0a1b2c3d.md';
      await write(root, { [file]: 'marker-4711' });
      const { unpacked } = await downloadReal(root, 'talked-out');
      expect(await fsp.readFile(path.join(unpacked, file), 'utf8')).toBe('marker-4711');
      expect(await new Git(unpacked, { env }).conversationChoice()).toBeNull();
      await initProject(unpacked, { git: { env } });
      expect(await new Git(unpacked, { env }).conversationChoice()).toBeNull();
    });

    it('backpressure: a consumer that does not read stops the reading of files (a few entries ahead at most); reading on finishes it', async () => {
      const seed = 20261003;
      const rng = makeRng(seed);
      const files: Record<string, Buffer> = { '.hlg': Buffer.from('x') };
      for (let i = 0; i < 40; i++) files[`f${String(i).padStart(2, '0')}.bin`] = Buffer.from(Array.from({ length: 256 * 1024 }, () => rng.int(256)));
      const root = await repo(path.join(dir, 'proj'), files);
      let entries = 0;
      const stream = streamProject(root, { history: false, folder: STEM, signal: new AbortController().signal, env, hooks: { beforeEntry: () => void entries++ } });
      stream.pause();
      // give the writer every chance to run ahead: the event loop turns many times while nobody reads
      for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
      await new Promise((r) => setTimeout(r, 200));
      // 256 KiB of incompressible data per file; the buffers hold well under 1 MiB
      expect([`seed ${seed}: entries read while paused`, entries <= 4]).toEqual([`seed ${seed}: entries read while paused`, true]);
      const { bytes, error } = await collectUntilError(stream);
      expect(error).toBeNull();
      expect(entries).toBe(41);
      expect(bytes.includes(END_SIGNATURE)).toBe(true);
    });

    it('a cut download never holds an end record: an abort, a file grown past the byte cap, an unreadable file', async () => {
      const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a'.repeat(50_000), 'b.txt': 'b', 'c.txt': 'c' });
      const cutBy = async (o: { hooks?: StreamHooks; limits?: Partial<DownloadLimits>; signal?: AbortSignal; history?: boolean }) => {
        const stream = streamProject(root, { history: o.history ?? true, folder: STEM, signal: o.signal ?? new AbortController().signal, env, hooks: o.hooks, limits: { ...DOWNLOAD_LIMITS, ...o.limits } });
        const { bytes, error } = await collectUntilError(stream);
        expect(error).toBeTruthy();
        expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04])); // the top folder went out first
        expect(bytes.includes(END_SIGNATURE)).toBe(false);
        return bytes;
      };
      const ac = new AbortController();
      const aborted = await cutBy({ signal: ac.signal, hooks: { beforeEntry: (n) => void (n.endsWith('/b.txt') && ac.abort()) } });
      expect(aborted.includes(Buffer.from(`${STEM}/a.txt`))).toBe(true);
      expect(aborted.includes(Buffer.from(`${STEM}/c.txt`))).toBe(false);
      await cutBy({ limits: { bytes: 60_000 }, hooks: { beforeEntry: async (n) => void (n.endsWith('/b.txt') && (await fsp.writeFile(path.join(root, 'b.txt'), 'x'.repeat(20_000)))) } });
      if (!ROOT_USER) {
        await fsp.chmod(path.join(root, 'c.txt'), 0o000);
        try {
          await cutBy({ history: false });
        } finally {
          await fsp.chmod(path.join(root, 'c.txt'), 0o644);
        }
      }
    });

    it('an abort while git cat-file regenerates loose objects ends that process and leaves no file of the project open', async () => {
      const root = await repo(path.join(dir, 'proj'), { '.hlg': 'x', 'a.txt': 'a' });
      git(root, 'gc', '--quiet');
      await write(root, { 'b.txt': 'b', 'c.txt': 'c', 'd.txt': 'd' });
      git(root, 'add', '-A');
      git(root, 'commit', '--quiet', '-m', 'loose');
      const gitDirArg = `--git-dir=${path.join(root, '.git')}`;
      /** Our child processes running `git cat-file` on this repository (zombies count as ended). */
      const catFiles = (): number[] => {
        const out: number[] = [];
        for (const pid of fs.readdirSync('/proc').filter((n) => /^\d+$/.test(n))) {
          try {
            const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
            const [state, ppid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
            if (Number(ppid) !== process.pid || state === 'Z') continue;
            const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
            if (cmd.includes('cat-file') && cmd.includes(gitDirArg)) out.push(Number(pid));
          } catch {
            // gone meanwhile
          }
        }
        return out;
      };
      const ac = new AbortController();
      let during: number[] = [];
      const stream = streamProject(root, {
        history: true,
        folder: STEM,
        signal: ac.signal,
        env,
        hooks: {
          afterListing: () => void git(root, 'gc', '--quiet', '--prune=now'),
          onRegenerated: () => {
            if (during.length === 0) during = catFiles();
            ac.abort();
          },
        },
      });
      const { bytes, error } = await collectUntilError(stream);
      expect(error).toBeTruthy();
      expect(bytes.includes(END_SIGNATURE)).toBe(false);
      expect(during).toHaveLength(1);
      for (let i = 0; i < 250 && catFiles().length > 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(catFiles()).toEqual([]);
      // the held packs are closed by the stream's clean-up, which runs right after the abort reached the reader (a
      // FileHandle's close is asynchronous): a busy machine may need a moment, never a handle that stays open
      const openFiles = async (): Promise<string[]> => {
        const open: string[] = [];
        for (const fd of await fsp.readdir('/proc/self/fd')) {
          const target = await fsp.readlink(`/proc/self/fd/${fd}`).catch(() => '');
          if (target.startsWith(root)) open.push(target);
        }
        return open;
      };
      for (let i = 0; i < 250 && (await openFiles()).length > 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(await openFiles()).toEqual([]);
    });
  });
});
