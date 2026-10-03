/**
 * *(M7, zip; spec §13.15 New project from a .zip)* zipImport.ts with repositories made at runtime. The import's flows
 * (the history import, the poisoned `.git`, the ignored files, the modes, the no-history commit, `.hlg`, the agent files)
 * run twice: with an in-memory stand-in for the codec (testZipFakes.ts `fakeZip` over a folder's files, `fakeExtract`)
 * and with the real reader and extractor (`src/cloud/zip/`) over a real archive (`testZips.ts` `buildZip`, Unix modes,
 * or a DOS host without them). The real codec's own cases (a full disk, a delta bomb, a timeout, a shutdown, the
 * warnings' order) follow. Cloud mode is Linux-only (spec §13): the suite skips elsewhere.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { initProject } from '../../server/init';
import { removeTree } from '../../server/testSpawn';
import { cpuMs } from '../../shared/testHelpers';
import { ZIP_WARNING_RULES, type ZipRefusalInfo, type ZipWarning } from '../../shared/zipRules';
import { ZIP_HISTORY_SIZE_REASONS, zipRefusalText } from '../../shared/zipText';
import { ZipRefusal, type ZipEntry } from '../zip/types';
import { AGENT_FILES_RECORD, readAgentFilesRecord } from './agentFiles';
import { ProjectError } from './projectError';
import { defaultExtractIo, extractEntriesWith } from '../zip/extract';
import { S_IF } from '../zip/format';
import { HOST_DOS, buildZip, type RawEntry } from '../zip/testZips';
import { deltaBombPack, fakeExtract, fakeZip, zipFromFolder, type FakeEntry } from './testZipFakes';
import { DEFAULT_IMPORT_CODEC, ZIP_IMPORT_LIMITS, hlgWithDialog, importMessage, importZip, isValidRefName, looseHeader, mergeWarnings, planHistory, resolveRefs, writtenEntries, zipLayout, type LayoutEntry, type ZipImportCodec, type ZipImportLimits, type ZipImportResult } from './zipImport';

const LINUX = process.platform === 'linux';
let dir: string;
let home: string;
let env: NodeJS.ProcessEnv;
let n = 0;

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

beforeEach(async () => {
  dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg zip import ü-')));
  home = path.join(dir, 'home');
  await fsp.mkdir(home);
  await fsp.writeFile(path.join(home, '.gitconfig'), '[user]\n\tname = T\n\temail = t@example.invalid\n[init]\n\tdefaultBranch = main\n');
  env = { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_CEILING_DIRECTORIES: dir };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[k];
});
afterEach(async () => {
  await removeTree(dir);
});

const e = (name: string, kind: ZipEntry['kind'] = name.endsWith('/') ? 'dir' : 'file', size = 1): ZipEntry => ({ name, raw: Buffer.from(name), kind, executable: false, unixMode: true, method: 0, crc32: 0, compressedSize: size, size, offset: 0 });

async function refusal(p: Promise<unknown>): Promise<{ code: string; rule: string; path?: string } | string> {
  const err = await p.then(() => null, (x: unknown) => x);
  if (err instanceof ZipRefusal) return { code: err.info.code, rule: err.info.rule, ...(err.info.path !== undefined ? { path: err.info.path } : {}) };
  return err === null ? 'accepted' : String(err);
}

type CodecKind = 'the stand-in codec' | 'the real codec';
/** Which codec `importEntries` uses (the flows' describes run once per kind). */
let codecKind: CodecKind = 'the stand-in codec';

/** `FakeEntry`s as a real archive's entries: Unix modes (made by Unix), or — `unixMode: false` — a DOS host without them. */
function rawEntries(list: readonly FakeEntry[]): RawEntry[] {
  return list.map((f): RawEntry => {
    const kind = f.kind ?? (f.name.endsWith('/') ? 'dir' : 'file');
    const data = Buffer.from(f.data ?? '');
    if (f.unixMode === false) return { name: f.name, data, versionMadeBy: HOST_DOS, externalAttr: kind === 'dir' ? 0x10 : 0 };
    const mode = kind === 'dir' ? S_IF.dir | 0o755 : kind === 'link' ? S_IF.lnk | 0o777 : S_IF.reg | (f.executable ? 0o755 : 0o644);
    return { name: f.name, data, mode, ...(kind === 'link' ? { method: 0 } : {}) };
  });
}

/** Import `entries` as a new project with `codecKind`'s codec; → the staging folder and the result. */
async function importEntries(entries: FakeEntry[], o: { name?: string; description?: string; file?: string; limits?: Partial<ZipImportLimits>; envOver?: NodeJS.ProcessEnv; codec?: ZipImportCodec; signal?: AbortSignal; gitBinary?: string; log?: (line: string) => void } = {}): Promise<{ staging: string; result: ZipImportResult }> {
  const staging = path.join(dir, 'projects', `.upload-p-${String(++n).padStart(12, '0')}`);
  await fsp.mkdir(path.dirname(staging), { recursive: true });
  const zipFile = path.join(dir, `in-${n}.zip`);
  const real = codecKind === 'the real codec';
  await fsp.writeFile(zipFile, real ? buildZip(rawEntries(entries)) : 'PK');
  const codec = o.codec ?? (real ? DEFAULT_IMPORT_CODEC : { openZip: async () => fakeZip(entries), extractEntries: fakeExtract });
  const tmpRoot = path.join(dir, 'tmp');
  await fsp.mkdir(tmpRoot, { recursive: true });
  const result = await importZip({ zipFile, staging, slug: 'my-proj', name: o.name, description: o.description, file: o.file ?? 'my-proj-20261003-1200.zip', env: o.envOver ?? env, codec, limits: o.limits, tmpRoot, signal: o.signal, gitBinary: o.gitBinary, log: o.log });
  return { staging, result };
}

/** The folder `src` (with its `.git`) as `.zip` entries under `<prefix>`. */
async function zipOfRepo(src: string, prefix = 'my-proj-20261003-1200/'): Promise<FakeEntry[]> {
  return [...(prefix ? [{ name: prefix, kind: 'dir' as const }] : []), ...(await zipFromFolder(src, prefix))];
}

describe.skipIf(!LINUX)('zipImport (cloud mode is Linux-only, spec §13)', () => {
  describe('zipLayout (pure)', () => {
    it('the root: .hlg at the top, or in the one top-level folder (halugraph\'s stem, GitHub\'s <repo>-<branch>); __MACOSX skipped', () => {
      expect(zipLayout([e('.hlg'), e('a.txt')]).prefix).toBe('');
      const l = zipLayout([e('x-20261003-1200/'), e('x-20261003-1200/.hlg'), e('x-20261003-1200/a/b.txt'), e('__MACOSX/'), e('__MACOSX/._x')]);
      expect(l.prefix).toBe('x-20261003-1200/');
      expect(l.tree.map((t) => t.rel)).toEqual(['.hlg', 'a/b.txt']);
      expect(zipLayout([e('repo-main/.hlg'), e('repo-main/README.md')]).prefix).toBe('repo-main/');
    });
    it('no .hlg → no-hlg; .hlg in a folder with entries outside it, or in two folders → several-roots; .hlg a folder → hlg-invalid', () => {
      expect(() => zipLayout([e('a.txt')])).toThrow(/not-a-project: no-hlg/);
      expect(() => zipLayout([e('deep/er/.hlg')])).toThrow(/no-hlg/);
      expect(() => zipLayout([e('p/.hlg'), e('stray.txt')])).toThrow(/several-roots/);
      expect(() => zipLayout([e('p/.hlg'), e('q/.hlg')])).toThrow(/several-roots/);
      expect(() => zipLayout([e('.hlg/', 'dir')])).toThrow(/hlg-invalid/);
    });
    it('<root>/.git/… is the history (never the tree); a file .git → history-worktree; another .git segment → nested-git; runtime files skipped', () => {
      const l = zipLayout([e('p/.hlg'), e('p/.git/'), e('p/.git/HEAD'), e('p/.git/hooks/pre-commit'), e('p/util/instance.json'), e('p/util/x.sock'), e('p/util/keep.txt')]);
      expect(l.git.map((g) => g.rel)).toEqual(['HEAD', 'hooks/pre-commit']);
      expect(l.tree.map((t) => t.rel)).toEqual(['.hlg', 'util/keep.txt']);
      expect(l.runtimeSkipped).toBe(2);
      expect(() => zipLayout([e('.hlg'), e('.git')])).toThrow(/history-worktree/);
      expect(() => zipLayout([e('.hlg'), e('sub/.git/config')])).toThrow(/nested-git/);
      expect(() => zipLayout([e('.hlg'), e('.git/x', 'link')])).toThrow(/zip-invalid: link/);
    });
  });

  describe('planHistory / resolveRefs (pure)', () => {
    const g = (rel: string, kind: ZipEntry['kind'] = 'file') => ({ entry: e(`.git/${rel}`, kind), rel });
    it.each([
      ['shallow', 'history-shallow'],
      ['objects/info/alternates', 'history-alternates'],
      ['objects/info/http-alternates', 'history-alternates'],
      ['commondir', 'history-worktree'],
      ['gitdir', 'history-worktree'],
      ['reftable/tables.list', 'history-reftable'],
      ['objects/pack/pack-0123456789012345678901234567890123456789.promisor', 'history-partial'],
    ])('%s → %s', (rel, rule) => expect(() => planHistory([g(rel)])).toThrow(new RegExp(`zip-invalid: ${rule}`)));
    it('takes HEAD, packed-refs, refs, lower-case loose objects and pack-<40 hex>.pack; ignores the rest; too many packs → history-size', () => {
      const plan = planHistory([
        g('HEAD'),
        g('packed-refs'),
        g('refs/heads/main'),
        g('refs/remotes/origin/main'),
        g('objects/ab/cdef0123456789abcdef0123456789abcdef01'),
        g('objects/AB/CDEF0123456789ABCDEF0123456789ABCDEF01'),
        g('objects/pack/pack-0123456789012345678901234567890123456789.pack'),
        g('objects/pack/pack-0123456789012345678901234567890123456789.idx'),
        g('objects/pack/evil.pack'),
        g('config'),
        g('hooks/pre-commit'),
        g('lfs/objects/x'),
        g('rr-cache/x'),
        g('sequencer/todo'),
        g('COMMIT_EDITMSG'),
        g('halugraph-agent-files.json'),
        g('info/attributes'),
        g('index'),
        g('logs/HEAD'),
      ]);
      expect(plan.head?.name).toBe('.git/HEAD');
      expect(plan.packedRefs?.name).toBe('.git/packed-refs');
      expect(plan.looseRefs.map((r) => r.ref)).toEqual(['refs/heads/main', 'refs/remotes/origin/main']);
      expect(plan.loose.map((l) => l.oid)).toEqual(['abcdef0123456789abcdef0123456789abcdef01']);
      expect(plan.packs.map((p) => p.name)).toEqual(['.git/objects/pack/pack-0123456789012345678901234567890123456789.pack']);
      const packs = [1, 2, 3].map((i) => g(`objects/pack/pack-${String(i).repeat(40)}.pack`));
      expect(() => planHistory(packs, { packs: 2 })).toThrow(/zip-too-large: history-size/);
    });
    it('isValidRefName follows check-ref-format', () => {
      for (const ok of ['refs/heads/main', 'refs/heads/feature/ä', 'refs/tags/v1.0', 'refs/heads/+x', 'refs/stash']) expect([ok, isValidRefName(ok)]).toEqual([ok, true]);
      for (const bad of ['refs/heads/../x', 'refs/heads/a..b', 'refs/heads/.x', 'refs/heads/x.lock', 'refs/heads/a b', 'refs/heads/a~1', 'refs/heads/a^', 'refs/heads/a:b', 'refs/heads/a?', 'refs/heads/a*', 'refs/heads/a[', 'refs/heads/a\\b', 'refs/heads/x/', 'refs/heads/x.', 'refs/heads//x', 'refs/heads/@{x}', 'main', '', 'refs/heads/\u0001']) {
        expect([bad, isValidRefName(bad)]).toEqual([bad, false]);
      }
    });
    it('resolveRefs: HEAD forms, packed and loose refs (a loose one wins), dropped refs, sha256, malformed values', async () => {
      const A = 'a'.repeat(40);
      const B = 'b'.repeat(40);
      const z = (files: Record<string, string>) => {
        const list = Object.entries(files).map(([rel, data]) => ({ name: `.git/${rel}`, data }));
        const zip = fakeZip(list);
        const plan = planHistory(zip.entries.map((entry) => ({ entry, rel: entry.name.slice(5) })));
        return resolveRefs(zip, plan);
      };
      const r = await z({ HEAD: 'ref: refs/heads/main\n', 'packed-refs': `# pack-refs with: peeled\n${A} refs/heads/main\n${A} refs/tags/v1\n^${B}\n${A} refs/remotes/origin/main\n${A} refs/notes/commits\n`, 'refs/heads/main': `${B}\n`, 'refs/original/refs/heads/main': `${A}\n` });
      expect(r.head).toEqual({ branch: 'main' });
      expect([...r.refs]).toEqual([
        ['refs/heads/main', B],
        ['refs/tags/v1', A],
      ]);
      expect(r.dropped).toBe(3);
      expect(await z({ HEAD: `${A}\n` }).then((x) => x.head)).toEqual({ sha: A });
      expect(await refusal(z({ HEAD: `${'c'.repeat(64)}\n` }))).toEqual({ code: 'zip-invalid', rule: 'history-sha256' });
      expect(await refusal(z({ HEAD: 'ref: refs/heads/main' }))).toEqual({ code: 'zip-invalid', rule: 'history-head' });
      expect(await refusal(z({ HEAD: 'ref: refs/remotes/x\n' }))).toEqual({ code: 'zip-invalid', rule: 'history-head' });
      expect(await refusal(z({ HEAD: 'junk\n' }))).toEqual({ code: 'zip-invalid', rule: 'history-head' });
      expect(await refusal(z({}))).toEqual({ code: 'zip-invalid', rule: 'history-head' });
      expect(await refusal(z({ HEAD: `${A}\n`, 'refs/heads/x': 'ref: refs/heads/main\n' }))).toMatchObject({ rule: 'history-ref' });
      expect(await refusal(z({ HEAD: `${A}\n`, 'refs/heads/x': `${'d'.repeat(64)}\n` }))).toMatchObject({ rule: 'history-sha256' });
      expect(await refusal(z({ HEAD: `${A}\n`, 'packed-refs': 'garbage\n' }))).toMatchObject({ rule: 'history-ref' });
      expect(await refusal(z({ HEAD: `${A}\n`, 'refs/heads/../x': `${A}\n` }))).toMatchObject({ rule: 'history-ref' });
      const many: Record<string, string> = { HEAD: `${A}\n` };
      for (let i = 0; i < 5; i++) many[`refs/tags/t${i}`] = `${A}\n`;
      const zip = fakeZip(Object.entries(many).map(([rel, data]) => ({ name: `.git/${rel}`, data })));
      const plan = planHistory(zip.entries.map((entry) => ({ entry, rel: entry.name.slice(5) })));
      expect(await refusal(resolveRefs(zip, plan, { ...ZIP_IMPORT_LIMITS, refs: 3 }))).toEqual({ code: 'zip-too-large', rule: 'history-size' });
    });
    it('mergeWarnings: at most 20 in the order of ZIP_WARNING_RULES; every count kept, the per-path ones cut', () => {
      const perPath = Array.from({ length: 25 }, (_, i): ZipWarning => (i % 2 ? { rule: 'case-collision', path: `a${i}`, path2: `A${i}` } : { rule: 'windows-name', path: `con.${i}`, why: 'reserved' }));
      const own: ZipWarning[] = [{ rule: 'agent-files', paths: ['x'], count: 1 }, { rule: 'history-empty' }, { rule: 'ignored-skipped', count: 3 }];
      const merged = mergeWarnings(own, [...perPath, { rule: 'name-codepage', count: 7 }]);
      expect(merged).toHaveLength(20);
      expect(merged.map((w) => w.rule)).toEqual([...merged.map((w) => w.rule)].sort((a, b) => ZIP_WARNING_RULES.indexOf(a) - ZIP_WARNING_RULES.indexOf(b)));
      for (const r of ['agent-files', 'history-empty', 'ignored-skipped', 'name-codepage']) expect(merged.filter((w) => w.rule === r)).toHaveLength(1);
      expect(merged.filter((w) => w.rule === 'case-collision' || w.rule === 'windows-name')).toEqual(perPath.slice(0, 16).sort((a, b) => ZIP_WARNING_RULES.indexOf(a.rule) - ZIP_WARNING_RULES.indexOf(b.rule)));
      expect(mergeWarnings([], [])).toEqual([]);
    });
    it('looseHeader: a type and a size from the first bytes; else null', () => {
      expect(looseHeader(zlib.deflateSync(Buffer.from('blob 5\0hello')))).toEqual({ type: 'blob', size: 5 });
      expect(looseHeader(zlib.deflateSync(Buffer.from('blob 2147483648\0')).subarray(0, 20))).toEqual({ type: 'blob', size: 2147483648 });
      expect(looseHeader(zlib.deflateSync(Buffer.from('blobx 3\0abc')))).toBeNull();
      expect(looseHeader(zlib.deflateSync(Buffer.from('blob 05\0hello')))).toBeNull();
      expect(looseHeader(Buffer.from('not zlib'))).toBeNull();
      expect(looseHeader(zlib.deflateSync(Buffer.alloc(100_000)))).toBeNull();
    });
  });

  for (const kind of ['the stand-in codec', 'the real codec'] as const) {
   describe(`the import's flows with ${kind}`, () => {
    beforeEach(() => {
      codecKind = kind;
    });
    afterEach(() => {
      codecKind = 'the stand-in codec';
    });
    describe(`the history import (repositories made at runtime; ${kind})`, () => {
      async function history(at: string): Promise<string> {
        const src = await repo(at, { '.hlg': 'name: Src\ndescription: ""\nmain: main\n', 'a.txt': 'a', 'tools/cmd/run': '#!/bin/sh\n' });
        await fsp.chmod(path.join(src, 'tools/cmd/run'), 0o755);
        git(src, 'add', '-A');
        git(src, 'commit', '--quiet', '-m', 'exec');
        return src;
      }

      it('three packs, imported in every order (no --strict per pack) → accepted, the same log; the uploaded .git is never written', async () => {
        const src = await history(path.join(dir, 'src'));
        git(src, 'repack', '-q');
        await write(src, { 'b.txt': 'b' });
        git(src, 'add', '-A');
        git(src, 'commit', '--quiet', '-m', 'second');
        git(src, 'repack', '-q');
        await write(src, { 'c.txt': 'c' });
        git(src, 'add', '-A');
        git(src, 'commit', '--quiet', '-m', 'third');
        git(src, 'repack', '-q');
        git(src, 'prune-packed');
        const packs = (await fsp.readdir(path.join(src, '.git/objects/pack'))).filter((f) => f.endsWith('.pack'));
        expect(packs).toHaveLength(3);
        const base = await zipOfRepo(src);
        const isPack = (f: FakeEntry) => f.name.endsWith('.pack');
        const orders = [[0, 1, 2], [2, 1, 0], [1, 2, 0]];
        for (const order of orders) {
          const packEntries = base.filter(isPack);
          const entries = [...base.filter((f) => !isPack(f)), ...order.map((i) => packEntries[i])];
          const { staging, result } = await importEntries(entries);
          expect(result.history).toBe(true);
          expect(git(staging, 'log', '--format=%H %s')).toBe(git(src, 'log', '--format=%H %s'));
          expect(git(staging, 'status', '--porcelain')).toBe('');
          expect(git(staging, 'remote')).toBe('');
        }
      });

      it('the copy keeps branches and tags; refs/remotes and notes are dropped (refs-dropped)', async () => {
        const src = await history(path.join(dir, 'src'));
        git(src, 'branch', 'feature');
        git(src, 'tag', 'v1');
        git(src, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
        git(src, 'notes', 'add', '-m', 'a note');
        const { staging, result } = await importEntries(await zipOfRepo(src));
        expect(git(staging, 'branch', '--format=%(refname:short)')).toBe('feature\nmain');
        expect(git(staging, 'tag')).toBe('v1');
        expect(result.warnings).toContainEqual({ rule: 'refs-dropped', count: 2 });
        expect(git(staging, 'for-each-ref', '--format=%(refname)', 'refs/remotes', 'refs/notes')).toBe('');
      });

      it('a thin pack → history-objects; more packs than allowed → history-size before any index-pack; nothing left', async () => {
        const src = await history(path.join(dir, 'src'));
        await write(src, { 'a.txt': 'a, changed a little bit more so a delta pays off: '.repeat(20) });
        git(src, 'commit', '--quiet', '-am', 'delta');
        const thin = execFileSync('git', ['pack-objects', '--thin', '--stdout', '--revs', '-q'], { cwd: src, env, input: 'HEAD\n^HEAD~1\n' });
        const sha = execFileSync('git', ['hash-object', '--stdin'], { input: thin, encoding: 'utf8' }).trim();
        const entries: FakeEntry[] = [
          { name: '.hlg', data: 'name: x\n' },
          { name: '.git/HEAD', data: 'ref: refs/heads/main\n' },
          { name: `.git/refs/heads/main`, data: `${git(src, 'rev-parse', 'HEAD')}\n` },
          { name: `.git/objects/pack/pack-${sha.slice(0, 40)}.pack`, data: thin },
        ];
        const r = await refusal(importEntries(entries));
        expect(r).toEqual({ code: 'zip-invalid', rule: 'history-objects' });
        const three = [1, 2, 3].map((i): FakeEntry => ({ name: `.git/objects/pack/pack-${String(i).repeat(40)}.pack`, data: 'x' }));
        expect(await refusal(importEntries([...entries.slice(0, 3), ...three], { limits: { packs: 2 } }))).toEqual({ code: 'zip-too-large', rule: 'history-size' });
      });

      it('loose objects: a header declaring 2 GiB → history-size; a wrong type → history-objects; a lying size → fsck → history-objects', async () => {
        const head = git(await history(path.join(dir, 'src')), 'rev-parse', 'HEAD');
        const base = (obj: Buffer, name = 'ab/cdef0123456789abcdef0123456789abcdef01'): FakeEntry[] => [
          { name: '.hlg', data: 'name: x\n' },
          { name: '.git/HEAD', data: `${head}\n` },
          { name: `.git/objects/${name}`, data: obj },
        ];
        expect(await refusal(importEntries(base(zlib.deflateSync(Buffer.concat([Buffer.from('blob 2147483648\0'), Buffer.alloc(1000)])))))).toEqual({ code: 'zip-too-large', rule: 'history-size' });
        expect(await refusal(importEntries(base(zlib.deflateSync(Buffer.from('blobx 3\0abc')))))).toEqual({ code: 'zip-invalid', rule: 'history-objects' });
        // a lying size: the real blob "a" of a real repository, its header saying 9 bytes
        const src = await repo(path.join(dir, 'lying'), { '.hlg': 'name: x\n', 'a.txt': 'hello' });
        const oid = git(src, 'rev-parse', 'HEAD:a.txt');
        const lying = (await zipOfRepo(src, '')).map((f) => (f.name === `.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}` ? { ...f, data: zlib.deflateSync(Buffer.from('blob 9\0hello')) } : f));
        expect(await refusal(importEntries(lying))).toEqual({ code: 'zip-invalid', rule: 'history-objects' });
      });

      it('the poisoned .git: nothing of it runs or is read — git status, add, commit, checkout, log -p, diff, gc --auto in the new project run no marker; only git\'s defaults; no origin; no hooks', async () => {
        const src = await history(path.join(dir, 'src'));
        await write(src, { '.gitattributes': '* filter=evil\n' });
        git(src, 'add', '-A');
        git(src, 'commit', '--quiet', '-m', 'attributes');
        const markers = path.join(dir, 'markers');
        await fsp.mkdir(markers);
        const touch = (m: string): string => `touch '${path.join(markers, m)}'`;
        const gd = path.join(src, '.git');
        // poisoned after the commits (the source repository itself is never used again)
        await fsp.writeFile(path.join(dir, 'inc'), `[core]\n\tfsmonitor = ${touch('inc')}\n`);
        await fsp.appendFile(
          path.join(gd, 'config'),
          [
            '[core]',
            `\tfsmonitor = ${touch('fsmonitor')}`,
            `\tsshCommand = ${touch('ssh')}`,
            '\thooksPath = .git/evil',
            `\tpager = ${touch('pager')}`,
            `\teditor = ${touch('editor')}`,
            `\tgitProxy = ${touch('proxy')}`,
            `\talternateRefsCommand = ${touch('altrefs')}`,
            '[filter "evil"]',
            `\tclean = ${touch('clean')}`,
            `\tsmudge = ${touch('smudge')}`,
            '[diff]',
            `\texternal = ${touch('diff')}`,
            '[include]',
            `\tpath = ${path.join(dir, 'inc')}`,
            '[uploadpack]',
            `\tpackObjectsHook = ${touch('packhook')}`,
            '[remote "origin"]',
            `\turl = ext::sh -c ${touch('ext')}`,
            '',
          ].join('\n'),
        );
        for (const h of ['post-checkout', 'pre-commit', 'post-commit', 'post-index-change', 'reference-transaction', 'fsmonitor-watchman']) {
          await write(gd, { [`hooks/${h}`]: `#!/bin/sh\n${touch(h)}\n`, [`evil/${h}`]: `#!/bin/sh\n${touch(`evil-${h}`)}\n` });
          await fsp.chmod(path.join(gd, 'hooks', h), 0o755);
          await fsp.chmod(path.join(gd, 'evil', h), 0o755);
        }
        await write(gd, { 'info/attributes': '* filter=evil\n' });
        const { staging } = await importEntries(await zipOfRepo(src));
        const ng = (...args: string[]) => spawnSync('git', args, { cwd: staging, env, encoding: 'utf8' });
        await fsp.writeFile(path.join(staging, 'new.txt'), 'n');
        for (const args of [['status'], ['add', '-A'], ['commit', '-m', 'x'], ['checkout', '-b', 'x'], ['log', '-p'], ['diff', 'HEAD~1'], ['gc', '--auto']]) {
          expect([args.join(' '), ng(...args).status]).toEqual([args.join(' '), 0]);
        }
        expect(await fsp.readdir(markers)).toEqual([]);
        const local = ng('config', '--list', '--local').stdout.trim().split('\n').map((l) => l.split('=')[0]).sort();
        expect(local.every((k) => k.startsWith('core.'))).toBe(true);
        expect(local).not.toContain('core.fsmonitor');
        expect(ng('remote').stdout).toBe('');
        expect(await fsp.readdir(path.join(staging, '.git'))).not.toContain('hooks');
        expect(await fsp.lstat(path.join(staging, '.git', 'info', 'attributes')).catch(() => null)).toBeNull();
      });

      it('refused uploaded histories: each its rule; other .git entries ignored (the result as without them)', async () => {
        const src = await history(path.join(dir, 'src'));
        const base = await zipOfRepo(src, '');
        const head = git(src, 'rev-parse', 'HEAD');
        const add = (extra: FakeEntry[]) => [...base, ...extra];
        const cases: [string, FakeEntry[], string][] = [
          ['alternates', add([{ name: '.git/objects/info/alternates', data: '/elsewhere\n' }]), 'history-alternates'],
          ['http-alternates', add([{ name: '.git/objects/info/http-alternates', data: 'http://x\n' }]), 'history-alternates'],
          ['shallow', add([{ name: '.git/shallow', data: `${head}\n` }]), 'history-shallow'],
          ['commondir', add([{ name: '.git/commondir', data: '..\n' }]), 'history-worktree'],
          ['reftable', add([{ name: '.git/reftable/', kind: 'dir' }]), 'history-reftable'],
          ['promisor', add([{ name: '.git/objects/pack/pack-0123456789012345678901234567890123456789.promisor', data: '' }]), 'history-partial'],
          ['sha256 ref', add([{ name: '.git/refs/heads/x', data: `${'e'.repeat(64)}\n` }]), 'history-sha256'],
          ['junk HEAD', [...base.filter((f) => f.name !== '.git/HEAD'), { name: '.git/HEAD', data: 'junk\n' }], 'history-head'],
          ['HEAD names a missing branch', [...base.filter((f) => f.name !== '.git/HEAD'), { name: '.git/HEAD', data: 'ref: refs/heads/nope\n' }], 'history-head'],
          ['a ref to a missing object', add([{ name: '.git/refs/heads/ghost', data: `${'1'.repeat(40)}\n` }]), 'history-objects'],
        ];
        for (const [what, entries, rule] of cases) expect([what, await refusal(importEntries(entries))]).toEqual([what, { code: 'zip-invalid', rule }]);
        // a broken loose object, a corrupt pack
        const broken = base.map((f) => (/\.git\/objects\/[0-9a-f]{2}\/[0-9a-f]{38}$/.test(f.name) ? { ...f, data: zlib.deflateSync(Buffer.from('blob 3\0xyz')) } : f));
        expect(await refusal(importEntries(broken))).toEqual({ code: 'zip-invalid', rule: 'history-objects' });
        git(src, 'gc', '--quiet');
        const packed = await zipOfRepo(src, '');
        const corrupt = packed.map((f) => (f.name.endsWith('.pack') ? { ...f, data: Buffer.concat([Buffer.from(f.data as Buffer).subarray(0, 40), Buffer.alloc(30, 1)]) } : f));
        expect(await refusal(importEntries(corrupt))).toEqual({ code: 'zip-invalid', rule: 'history-objects' });
        // ignored: never written, the same result
        const ignoredExtra: FakeEntry[] = [
          { name: '.git/lfs/objects/aa/bb/x', data: 'x' },
          { name: '.git/rr-cache/x/preimage', data: 'x' },
          { name: '.git/sequencer/todo', data: 'exec x' },
          { name: '.git/COMMIT_EDITMSG', data: 'x' },
          { name: '.git/objects/AB/CDEF0123456789ABCDEF0123456789ABCDEF01', data: 'x' },
          { name: '.git/objects/pack/evil.pack', data: 'x' },
          { name: `.git/${AGENT_FILES_RECORD}`, data: '{"v":1,"source":"upload","changed":[],"count":1}' },
        ];
        const plain = await importEntries(packed);
        const extraNames = new Set(ignoredExtra.map((f) => f.name)); // the repository's own COMMIT_EDITMSG is replaced, not doubled
        const withExtra = await importEntries([...packed.filter((f) => !extraNames.has(f.name)), ...ignoredExtra]);
        expect(git(withExtra.staging, 'log', '--format=%H')).toBe(git(plain.staging, 'log', '--format=%H'));
        for (const p of ['lfs', 'rr-cache', 'sequencer', 'COMMIT_EDITMSG', 'objects/AB', 'objects/pack/evil.pack']) expect([p, await fsp.lstat(path.join(withExtra.staging, '.git', p)).then(() => true, () => false)]).toEqual([p, false]);
        expect(withExtra.result.warnings).toEqual(plain.result.warnings);
        // the record is the import's own (tools/cmd/run was added), never the .zip's
        expect(await readAgentFilesRecord(withExtra.staging)).toEqual(await readAgentFilesRecord(plain.staging));
        expect(await readAgentFilesRecord(withExtra.staging)).toEqual({ changed: ['opencode.json', 'tools/cmd/run'], count: 2, source: 'upload' });
        void AGENT_FILES_RECORD;
      });

      it('a .git without any reference → imported as without history (history-empty)', async () => {
        const { staging, result } = await importEntries([
          { name: '.hlg', data: 'name: x\n' },
          { name: 'a.txt', data: 'a' },
          { name: '.git/HEAD', data: 'ref: refs/heads/main\n' },
          { name: '.git/config', data: '[core]\n\tfsmonitor = x\n' },
        ]);
        expect(result.history).toBe(false);
        expect(result.warnings).toContainEqual({ rule: 'history-empty' });
        expect(git(staging, 'log', '--format=%s')).toBe('Imported from upload my-proj-20261003-1200.zip');
      });

      it('HEAD\'s tree only: over the entry limit → history-tree; a link that leaves the project → history-link; the same link on another branch is imported', async () => {
        const src = await history(path.join(dir, 'src'));
        expect(await refusal(importEntries(await zipOfRepo(src), { limits: { treeEntries: 2 } }))).toEqual({ code: 'zip-too-large', rule: 'history-tree' });
        git(src, 'checkout', '--quiet', '-b', 'other');
        await fsp.symlink(path.join(home, '.claude', '.credentials.json'), path.join(src, 'creds'));
        git(src, 'add', 'creds');
        git(src, 'commit', '--quiet', '-m', 'link');
        // only HEAD's tree has it (in the working tree the reader refuses it first: `link`)
        await fsp.rm(path.join(src, 'creds'));
        expect(await refusal(importEntries(await zipOfRepo(src)))).toEqual({ code: 'zip-invalid', rule: 'history-link', path: 'creds' });
        git(src, 'checkout', '--quiet', 'main');
        const { staging } = await importEntries(await zipOfRepo(src));
        expect(git(staging, 'branch', '--format=%(refname:short)')).toBe('main\nother');
      });

      it('the uncommitted state comes back: modified, deleted, untracked; staged changes as unstaged', async () => {
        const src = await history(path.join(dir, 'src'));
        await write(src, { 'b.txt': 'b', 'c.txt': 'c' });
        git(src, 'add', '-A');
        git(src, 'commit', '--quiet', '-m', 'more');
        await write(src, { 'a.txt': 'modified', 'u.txt': 'untracked', 'c.txt': 'staged change' });
        git(src, 'add', 'c.txt');
        await fsp.rm(path.join(src, 'b.txt'));
        const { staging } = await importEntries(await zipOfRepo(src));
        expect(git(staging, 'status', '--porcelain')).toBe(' M a.txt\n D b.txt\n M c.txt\n?? u.txt');
        expect(git(staging, 'log', '--format=%H')).toBe(git(src, 'log', '--format=%H'));
      });

      it('mode-less entries (a DOS host): with history 0755 from HEAD\'s tree and a clean status; without history tools/cmd/* is 0755', async () => {
        const src = await history(path.join(dir, 'src'));
        const modeless = (await zipOfRepo(src)).map((f) => ({ ...f, executable: false, unixMode: false }));
        const { staging } = await importEntries(modeless);
        expect((await fsp.stat(path.join(staging, 'tools/cmd/run'))).mode & 0o777).toBe(0o755);
        expect((await fsp.stat(path.join(staging, 'a.txt'))).mode & 0o777).toBe(0o644);
        expect(git(staging, 'status', '--porcelain')).toBe('');
        const noHistory = modeless.filter((f) => !f.name.includes('/.git/'));
        const { staging: s2 } = await importEntries([...noHistory, { name: 'my-proj-20261003-1200/tools/cmd/other', data: 'x', unixMode: false }]);
        expect((await fsp.stat(path.join(s2, 'tools/cmd/run'))).mode & 0o777).toBe(0o755);
        expect((await fsp.stat(path.join(s2, 'tools/cmd/other'))).mode & 0o777).toBe(0o755);
        expect((await fsp.stat(path.join(s2, 'a.txt'))).mode & 0o777).toBe(0o644);
      });
    });

    describe(`ignored files are not written (D30) (${kind})`, () => {
      it('node_modules paths and what the .zip\'s .gitignore ignores; negations; a .gitignore inside an ignored folder; tracked-but-ignored files kept', async () => {
        const src = await repo(path.join(dir, 'src'), { '.hlg': 'name: x\n', '.gitignore': 'build/\n.env\n*.log\n!keep.log\n', 'tracked.log': 'forced' });
        git(src, 'add', '-f', 'tracked.log');
        git(src, 'commit', '--quiet', '-m', 'forced');
        await write(src, {
          'node_modules/x/index.js': 'x',
          'agents/compiles/node_modules/typescript/bin/tsc': 'x',
          'build/out.js': 'x',
          'build/.gitignore': '!out.js\n',
          '.env': 'SECRET=1',
          'keep.log': 'k',
          'drop.log': 'd',
          'fine.txt': 'f',
        });
        const before = await fsp.readdir(path.join(dir, 'tmp')).catch(() => []);
        const { staging, result } = await importEntries(await zipOfRepo(src));
        const has = async (p: string) => fsp.lstat(path.join(staging, p)).then(() => true, () => false);
        for (const gone of ['node_modules', 'agents/compiles/node_modules', 'build/out.js', '.env', 'drop.log']) expect([gone, await has(gone)]).toEqual([gone, false]);
        for (const kept of ['keep.log', 'tracked.log', 'fine.txt', '.gitignore']) expect([kept, await has(kept)]).toEqual([kept, true]);
        expect(result.warnings).toContainEqual({ rule: 'ignored-skipped', count: 6 });
        expect(await fsp.readdir(path.join(dir, 'tmp'))).toEqual(before);
      });
      it('no .gitignore at all → only node_modules paths are left out', async () => {
        const { staging, result } = await importEntries([
          { name: '.hlg', data: 'name: x\n' },
          { name: 'node_modules/a.js', data: 'x' },
          { name: 'x.log', data: 'x' },
          { name: '.env', data: 'x' },
        ]);
        expect((await fsp.readdir(staging)).sort()).toEqual(['.env', '.git', '.hlg', 'x.log']);
        expect(result.warnings).toContainEqual({ rule: 'ignored-skipped', count: 1 });
      });
    });

    describe(`without history (${kind})`, () => {
      it('one commit by the user on their default branch; global filters never run; the file name escaped in the message', async () => {
        const marker = path.join(dir, 'lfs-marker');
        await fsp.writeFile(path.join(home, '.gitconfig'), `[user]\n\tname = Ada\n\temail = ada@example.invalid\n[init]\n\tdefaultBranch = trunk\n[filter "lfs"]\n\tclean = touch '${marker}'; cat\n\tsmudge = touch '${marker}'; cat\n\trequired = true\n`);
        const { staging } = await importEntries([{ name: '.hlg', data: 'name: x\n' }, { name: '.gitattributes', data: '* filter=lfs\n' }, { name: 'a.txt', data: 'a' }], { file: 'a\u202eb\u2028.zip' });
        expect(git(staging, 'log', '--format=%an <%ae> %s')).toBe(`Ada <ada@example.invalid> ${importMessage('a\u202eb\u2028.zip')}`);
        expect(importMessage('a\u202eb\u2028.zip')).not.toMatch(/[\u202e\u2028]/);
        expect(git(staging, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('trunk');
        expect(fs.existsSync(marker)).toBe(false);
        // every file committed (status without the user's filter: that one is the user's own to run)
        expect(execFileSync('git', ['status', '--porcelain'], { cwd: staging, env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null' }, encoding: 'utf8' })).toBe('');
      });
      it('no identity configured → halugraph <halugraph@localhost> on main', async () => {
        await fsp.writeFile(path.join(home, '.gitconfig'), '');
        const { staging } = await importEntries([{ name: '.hlg', data: 'name: x\n' }]);
        expect(git(staging, 'log', '--format=%an <%ae>')).toBe('halugraph <halugraph@localhost>');
        expect(git(staging, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
      });
      it('importMessage cuts a long name to 100 characters', () => {
        expect(importMessage(`${'x'.repeat(300)}.zip`).length).toBeLessThanOrEqual('Imported from upload '.length + 100);
      });
    });

    describe(`.hlg (${kind})`, () => {
      const HLG = 'halugraph: 0.1.0\nname: Zip Name\ndescription: from the zip\nmain: main\n';
      it('hlgWithDialog: a title replaces the name; empty keeps the .zip\'s (else the slug); a blank description keeps the .zip\'s', () => {
        const v = { halugraph: '0.1.0', name: 'Zip Name', description: 'from the zip', main: 'main' };
        expect(hlgWithDialog(v, 's', {})).toBeNull();
        expect(hlgWithDialog(v, 's', { name: '  ', description: ' ' })).toBeNull();
        expect(hlgWithDialog(v, 's', { name: 'New' })).toContain('name: New');
        expect(hlgWithDialog({ ...v, name: '' }, 'the-slug', {})).toContain('name: the-slug');
        expect(hlgWithDialog(v, 's', { description: 'new words' })).toContain('description: new words');
      });
      it('without history: the change goes into the import commit; with history and an unchanged .hlg: one extra commit; a .hlg the .zip had changed: no commit, modified', async () => {
        const a = await importEntries([{ name: '.hlg', data: HLG }], { name: 'Dialog Title' });
        expect(git(a.staging, 'log', '--format=%s')).toBe('Imported from upload my-proj-20261003-1200.zip');
        expect(await fsp.readFile(path.join(a.staging, '.hlg'), 'utf8')).toContain('name: Dialog Title');
        const src = await repo(path.join(dir, 'src'), { '.hlg': HLG });
        const b = await importEntries(await zipOfRepo(src), { name: 'Dialog Title' });
        expect(git(b.staging, 'log', '--format=%s')).toBe('halugraph: new project my-proj from an uploaded .zip\nfirst');
        expect(git(b.staging, 'status', '--porcelain')).toBe('');
        await fsp.writeFile(path.join(src, '.hlg'), HLG.replace('from the zip', 'edited, not committed'));
        const c = await importEntries(await zipOfRepo(src), { name: 'Dialog Title' });
        expect(git(c.staging, 'log', '--format=%s')).toBe('first');
        expect(git(c.staging, 'status', '--porcelain')).toBe(' M .hlg');
        expect(await fsp.readFile(path.join(c.staging, '.hlg'), 'utf8')).toContain('name: Dialog Title');
      });
      it('an .hlg that cannot be read → hlg-invalid, before anything is written', async () => {
        const r = await refusal(importEntries([{ name: '.hlg', data: 'name: [unclosed\n' }, { name: 'a.txt', data: 'a' }]));
        expect(r).toEqual({ code: 'not-a-project', rule: 'hlg-invalid' });
        expect(await refusal(importEntries([{ name: '.hlg', data: Buffer.from([0xff, 0xfe]) }]))).toEqual({ code: 'not-a-project', rule: 'hlg-invalid' });
        expect(await refusal(importEntries([{ name: '.hlg', data: 'x'.repeat(100) }], { limits: { hlgBytes: 10 } }))).toEqual({ code: 'not-a-project', rule: 'hlg-invalid' });
        const staged = (await fsp.readdir(path.join(dir, 'projects'))).filter((x) => x.startsWith('.upload-'));
        for (const s of staged) expect(fs.existsSync(path.join(dir, 'projects', s, 'a.txt'))).toBe(false);
      });
    });

    describe(`agent files (D31) (${kind})`, () => {
      it('a .zip with a changed .claude/settings.json and an added tools/cmd/x → the warning first and the record; a seeded project → neither', async () => {
        const seeded = path.join(dir, 'seeded');
        await initProject(seeded, { name: 'Seeded', description: 'd', git: { env } });
        const plain = await importEntries(await zipOfRepo(seeded));
        expect(plain.result.warnings.filter((w) => w.rule === 'agent-files')).toEqual([]);
        expect(await readAgentFilesRecord(plain.staging)).toBeNull();
        await fsp.writeFile(path.join(seeded, '.claude', 'settings.json'), '{"permissions":{"allow":["Bash(*)"]}}\n');
        await fsp.writeFile(path.join(seeded, 'tools', 'cmd', 'x'), '#!/bin/sh\n');
        const changed = await importEntries(await zipOfRepo(seeded));
        expect(changed.result.warnings[0]).toEqual({ rule: 'agent-files', paths: ['.claude/settings.json', 'tools/cmd/x'], count: 2 });
        expect(await readAgentFilesRecord(changed.staging)).toEqual({ changed: ['.claude/settings.json', 'tools/cmd/x'], count: 2, source: 'upload' });
      });
    });
   });
  }

  describe('the real codec\'s own cases', () => {
    beforeEach(() => {
      codecKind = 'the real codec';
    });
    afterEach(() => {
      codecKind = 'the stand-in codec';
    });
    const failure = async (p: Promise<unknown>): Promise<{ status?: number; code?: string; rule?: string } | string> => {
      const err = await p.then(() => null, (x: unknown) => x);
      if (err instanceof ZipRefusal) return { code: err.info.code, rule: err.info.rule };
      if (err instanceof ProjectError) return { status: err.status, code: err.code };
      return err === null ? 'accepted' : String(err);
    };
    const leftovers = async (): Promise<string[]> => [...(await fsp.readdir(path.join(dir, 'projects')).catch(() => [] as string[])), ...(await fsp.readdir(path.join(dir, 'tmp')).catch(() => [] as string[]))];

    it('(C-F6) .gitignore files are read up to gitignoreBytes in all and gitignoreFiles (the rest unused, logged), never below node_modules: a small .zip of many large compressible .gitignore files holds no GiB in memory', async () => {
      /** The real codec, with the names and bytes `readBuffer` handed out recorded. */
      const recorded = () => {
        const reads: { name: string; bytes: number }[] = [];
        const codec: ZipImportCodec = {
          extractEntries: DEFAULT_IMPORT_CODEC.extractEntries,
          openZip: async (f, l) => {
            const z = await DEFAULT_IMPORT_CODEC.openZip(f, l);
            const readBuffer = z.readBuffer.bind(z);
            return Object.assign(Object.create(z) as typeof z, {
              readBuffer: async (en: ZipEntry, max: number) => {
                const b = await readBuffer(en, max);
                reads.push({ name: en.name, bytes: b.length });
                return b;
              },
            });
          },
        };
        return { reads, codec };
      };
      const gitignores = <R extends { name: string }>(r: R[]): R[] => r.filter((x) => x.name.endsWith('.gitignore'));
      // lowered limits: 300-byte files, 1000 bytes and 5 files at most → 3 read; node_modules' never
      const small = recorded();
      const logs: string[] = [];
      const pad = (rule: string) => `${rule}\n${'#'.repeat(300 - rule.length - 2)}\n`;
      const entries: FakeEntry[] = [{ name: '.hlg', data: 'name: x\n' }, { name: 'node_modules/x/.gitignore', data: pad('*') }];
      for (let i = 0; i < 8; i++) entries.push({ name: `a${i}/.gitignore`, data: pad('*.tmp') }, { name: `a${i}/x.tmp`, data: 'x' });
      const { staging, result } = await importEntries(entries, { codec: small.codec, limits: { gitignoreBytes: 1000, gitignoreFiles: 5 }, log: (l) => void logs.push(l) });
      expect(gitignores(small.reads).map((r) => r.name)).toEqual(['a0/.gitignore', 'a1/.gitignore', 'a2/.gitignore']);
      expect(logs.join('\n')).toMatch(/5 \.gitignore files .*not used/);
      // the ones read still decide; the rest are written as any file
      const has = async (p: string) => fsp.lstat(path.join(staging, p)).then(() => true, () => false);
      for (const [p, want] of [['a0/x.tmp', false], ['a2/x.tmp', false], ['a3/x.tmp', true], ['a7/x.tmp', true], ['a7/.gitignore', true]] as const) expect([p, await has(p)]).toEqual([p, want]);
      expect(result.warnings).toContainEqual({ rule: 'ignored-skipped', count: 4 });
      const counted = recorded();
      const many: FakeEntry[] = [{ name: '.hlg', data: 'name: x\n' }];
      for (let i = 0; i < 6; i++) many.push({ name: `b${i}/.gitignore`, data: pad('*.tmp') });
      await importEntries(many, { codec: counted.codec, limits: { gitignoreBytes: 1_000_000, gitignoreFiles: 4 } });
      expect(gitignores(counted.reads)).toHaveLength(4);
      // the default limits: 40 compressible 1 MiB .gitignore files (a .zip of about 40 KiB) → at most 16 MiB read
      const big = recorded();
      const MiB = 1024 * 1024;
      const huge: FakeEntry[] = [{ name: '.hlg', data: 'name: x\n' }];
      for (let i = 0; i < 40; i++) huge.push({ name: `c${String(i).padStart(2, '0')}/.gitignore`, data: `*.tmp\n${'#'.repeat(MiB - 7)}\n` });
      await importEntries(huge, { codec: big.codec });
      const read = gitignores(big.reads);
      expect(read.reduce((n, r) => n + r.bytes, 0)).toBeLessThanOrEqual(ZIP_IMPORT_LIMITS.gitignoreBytes);
      expect(read.length).toBe(16);
    });

    it('a full disk while the files are written (ENOSPC from the extractor) → 507 full', async () => {
      const full = Object.assign(new Error('ENOSPC: no space left on device, open'), { code: 'ENOSPC' });
      const codec: ZipImportCodec = { openZip: DEFAULT_IMPORT_CODEC.openZip, extractEntries: (z, e, d, o) => extractEntriesWith(z, e, d, o, { ...defaultExtractIo, open: async () => Promise.reject(full) }) };
      expect(await failure(importEntries([{ name: '.hlg', data: 'name: x\n' }, { name: 'a.txt', data: 'a' }], { codec }))).toEqual({ status: 507, code: 'full' });
    });

    it('a git that reports a full disk (No space left on device) → 507 full, not a damaged history', async () => {
      const src = await repo(path.join(dir, 'src'), { '.hlg': 'name: x\n', 'a.txt': 'a' });
      git(src, 'gc', '--quiet');
      const fake = path.join(dir, 'git-full');
      await fsp.writeFile(fake, '#!/bin/sh\nfor a in "$@"; do [ "$a" = index-pack ] && { echo "fatal: write error: No space left on device" >&2; exit 128; }; done\nexec git "$@"\n', { mode: 0o755 });
      expect(await failure(importEntries(await zipOfRepo(src), { gitBinary: fake }))).toEqual({ status: 507, code: 'full' });
    });

    it('a damaged pack entry (its CRC) → crc, not a damaged history or a memory failure', async () => {
      const src = await repo(path.join(dir, 'src'), { '.hlg': 'name: x\n', 'a.txt': 'a'.repeat(10_000) });
      git(src, 'gc', '--quiet');
      const entries = await zipOfRepo(src);
      const raw = rawEntries(entries).map((r) => (String(r.name).endsWith('.pack') ? { ...r, crc: 0x12345678 } : r));
      const zipFile = path.join(dir, 'crc.zip');
      await fsp.writeFile(zipFile, buildZip(raw));
      const staging = path.join(dir, 'projects', '.upload-p-0123456789ab');
      await fsp.mkdir(path.dirname(staging), { recursive: true });
      expect(await failure(importZip({ zipFile, staging, slug: 'p', file: 'x.zip', env, tmpRoot: dir }))).toEqual({ code: 'zip-invalid', rule: 'crc' });
    });

    it('a delta bomb (a 16 MiB zero blob and a ref-delta declaring 4 GiB) → history-size: the capped git dies, not the importer', async () => {
      const pack = deltaBombPack();
      const sha = createHash('sha1').update(pack.subarray(pack.length - 20)).digest('hex');
      const blob = createHash('sha1').update(Buffer.concat([Buffer.from(`blob ${16 * 1024 * 1024}\0`), Buffer.alloc(16 * 1024 * 1024)])).digest('hex');
      const entries: FakeEntry[] = [
        { name: '.hlg', data: 'name: x\n' },
        { name: '.git/HEAD', data: `${blob}\n` },
        { name: `.git/objects/pack/pack-${sha}.pack`, data: pack },
      ];
      const err = await importEntries(entries).then(() => null, (x: unknown) => x);
      expect(err).toBeInstanceOf(ZipRefusal);
      // the gateway's parenthesis: the key `memory`
      expect((err as ZipRefusal).info).toEqual({ code: 'zip-too-large', rule: 'history-size', reason: 'memory' });
    });

    it('shutdown while the files are written → 503 cancelled; the budget passed while writing → 504 timeout', async () => {
      const waiting = (onStart: () => void): ZipImportCodec => ({
        openZip: DEFAULT_IMPORT_CODEC.openZip,
        extractEntries: (z, e, d, o) =>
          new Promise((resolve, reject) => {
            const stop = (): void => {
              clearTimeout(t);
              const err = new Error('the extraction was aborted');
              err.name = 'AbortError';
              reject(err);
            };
            const t = setTimeout(() => resolve(DEFAULT_IMPORT_CODEC.extractEntries(z, e, d, o)), 10_000);
            o.signal?.addEventListener('abort', stop, { once: true });
            onStart();
            if (o.signal?.aborted) stop();
          }),
      });
      const ac = new AbortController();
      const stopped = importEntries([{ name: '.hlg', data: 'name: x\n' }], { codec: waiting(() => ac.abort()), signal: ac.signal });
      expect(await failure(stopped)).toEqual({ status: 503, code: 'cancelled' });
      const slow = importEntries([{ name: '.hlg', data: 'name: x\n' }], { codec: waiting(() => undefined), limits: { importMs: 300 } });
      expect(await failure(slow)).toEqual({ status: 504, code: 'timeout' });
    });

    it('warnings: at most 20, in the order of ZIP_WARNING_RULES (agent-files first); the cap drops per-path ones, never a count', async () => {
      const many: FakeEntry[] = Array.from({ length: 30 }, (_, i) => ({ name: `con.t${String(i).padStart(2, '0')}`, data: 'w' }));
      const { result } = await importEntries([{ name: '.hlg', data: 'name: x\n' }, { name: 'node_modules/a.js', data: 'x' }, { name: 'tools/cmd/added', data: '#!/bin/sh\n' }, ...many]);
      expect(result.warnings).toHaveLength(20);
      expect(result.warnings.map((w) => w.rule)).toEqual(['agent-files', ...Array.from({ length: 18 }, () => 'windows-name'), 'ignored-skipped']);
      expect(result.warnings[1]).toEqual({ rule: 'windows-name', path: 'con.t00', why: 'reserved' });
      expect(result.warnings.at(-1)).toEqual({ rule: 'ignored-skipped', count: 1 });
      // how many there were before the cap (agent-files, 30 windows-name, ignored-skipped): the gateway's "and N more"
      expect(result.warningsTotal).toBe(32);
      const few = await importEntries([{ name: '.hlg', data: 'name: x\n' }, ...many.slice(0, 3)]);
      expect(few.result.warnings.map((w) => w.rule)).toEqual(['agent-files', 'windows-name', 'windows-name', 'windows-name']);
      expect(few.result.warningsTotal).toBeUndefined();
    });

    it('.hlg is always written, even when the .zip\'s .gitignore ignores it', async () => {
      const { staging, result } = await importEntries([{ name: '.hlg', data: 'name: x\n' }, { name: '.gitignore', data: '.hlg\n*.log\n' }, { name: 'a.log', data: 'l' }]);
      expect(await fsp.readFile(path.join(staging, '.hlg'), 'utf8')).toBe('name: x\n');
      expect(result.warnings).toContainEqual({ rule: 'ignored-skipped', count: 1 });
      expect(git(staging, 'ls-files')).toBe('.gitignore\n.hlg');
    });

    it('links are checked against the root the layout takes (the one top folder): p/l → ../p/.hlg stays in the archive but leaves the project → link', async () => {
      const entries: FakeEntry[] = [{ name: 'p/', kind: 'dir' }, { name: 'p/.hlg', data: 'name: x\n' }, { name: 'p/l', kind: 'link', data: '../p/.hlg' }];
      expect(await refusal(importEntries(entries))).toEqual({ code: 'zip-invalid', rule: 'link', path: 'p/l' });
      const inside = await importEntries([...entries.slice(0, 2), { name: 'p/k', kind: 'link', data: '.hlg' }]);
      expect(await fsp.readlink(path.join(inside.staging, 'k'))).toBe('.hlg');
    });

    it('a .git without HEAD and without any reference → imported without history (history-empty)', async () => {
      const { staging, result } = await importEntries([{ name: '.hlg', data: 'name: x\n' }, { name: '.git/', kind: 'dir' }, { name: '.git/refs/', kind: 'dir' }, { name: '.git/description', data: 'x' }]);
      expect(result).toMatchObject({ history: false });
      expect(result.warnings).toContainEqual({ rule: 'history-empty' });
      expect(git(staging, 'log', '--format=%s')).toBe('Imported from upload my-proj-20261003-1200.zip');
      expect(await leftovers()).toEqual([path.basename(staging)]);
    });
  });

  describe('(review) history-size keys, links in HEAD\'s tree, output split inside a character, the folder check', () => {
    type Refused = { info: ZipRefusalInfo; message: string };
    async function refusedBy(p: Promise<unknown> | (() => unknown)): Promise<Refused> {
      const err = await (typeof p === 'function' ? Promise.resolve().then(p) : p).then(() => null, (x: unknown) => x);
      if (!(err instanceof ZipRefusal)) throw new Error(`not a refusal: ${err === null ? 'accepted' : String(err)}`);
      return { info: { ...err.info }, message: err.message };
    }
    /** `history-size` with the key `key`: the gateway shows its parenthesis; `detail` is in the message (the journal) only. */
    function expectSizeKey(r: Refused, key: keyof typeof ZIP_HISTORY_SIZE_REASONS, detail: RegExp): void {
      expect(r.info).toEqual({ code: 'zip-too-large', rule: 'history-size', reason: key });
      expect(r.message).toMatch(/^zip-too-large: history-size \(/);
      expect(r.message).toMatch(detail);
      expect(zipRefusalText(r.info, {}).message).toBe(`the history in the .zip is larger than halugraph accepts (${ZIP_HISTORY_SIZE_REASONS[key]})`);
    }
    const repoAt = async (name: string, gc: boolean): Promise<string> => {
      const src = await repo(path.join(dir, name), { '.hlg': 'name: x\n', 'a.txt': 'a'.repeat(100) });
      await write(src, { 'b.txt': 'b'.repeat(100) });
      git(src, 'add', '-A');
      git(src, 'commit', '--quiet', '-m', 'second');
      if (gc) git(src, 'gc', '--quiet');
      return src;
    };
    /** A git that fails `cmd` as out of memory (and runs every other command). */
    const oomGit = async (cmd: string): Promise<string> => {
      const fake = path.join(dir, `git-oom-${cmd}`);
      await fsp.writeFile(fake, `#!/bin/sh\nfor a in "$@"; do [ "$a" = ${cmd} ] && { echo "fatal: Out of memory, malloc failed (tried to allocate 1048576 bytes)" >&2; exit 128; }; done\nexec git "$@"\n`, { mode: 0o755 });
      return fake;
    };

    it('the keys: packs, object and total (a loose header; git\'s listing), objects, packed, memory (git, then the index listing); refs and history-tree as the spec says', async () => {
      // packs (the plan, before anything runs)
      const g = (rel: string) => ({ entry: e(`.git/${rel}`), rel });
      expectSizeKey(await refusedBy(() => planHistory([1, 2, 3].map((i) => g(`objects/pack/pack-${String(i).repeat(40)}.pack`)), { packs: 2 })), 'packs', /more than 2 packs/);
      // object and total from a loose object's header
      const loose = await repoAt('loose', false);
      const head = git(loose, 'rev-parse', 'HEAD');
      const bomb: FakeEntry[] = [{ name: '.hlg', data: 'name: x\n' }, { name: '.git/HEAD', data: `${head}\n` }, { name: '.git/objects/ab/cdef0123456789abcdef0123456789abcdef01', data: zlib.deflateSync(Buffer.concat([Buffer.from('blob 2147483648\0'), Buffer.alloc(1000)])) }];
      expectSizeKey(await refusedBy(importEntries(bomb)), 'object', /an object over \d+ bytes/);
      expectSizeKey(await refusedBy(importEntries(await zipOfRepo(loose), { limits: { objectsTotalBytes: 150 } })), 'total', /over 150 bytes of objects/);
      // object, total and objects from git's listing of every object (a packed repository: no loose header to read)
      const packed = await repoAt('packed', true);
      const entries = await zipOfRepo(packed);
      expect(entries.filter((f) => /\.git\/objects\/[0-9a-f]{2}\//.test(f.name))).toEqual([]);
      expectSizeKey(await refusedBy(importEntries(entries, { limits: { objectBytes: 50 } })), 'object', /an object over 50 bytes/);
      expectSizeKey(await refusedBy(importEntries(entries, { limits: { objectsTotalBytes: 150 } })), 'total', /over 150 bytes of objects/);
      expectSizeKey(await refusedBy(importEntries(entries, { limits: { objects: 3 } })), 'objects', /more than 3 objects/);
      // packed: count-objects on disk
      expectSizeKey(await refusedBy(importEntries(entries, { limits: { packedBytes: 10 } })), 'packed', /over 10 bytes packed/);
      // memory: a git of the import (count-objects), and the listing of the index after it
      expectSizeKey(await refusedBy(importEntries(entries, { gitBinary: await oomGit('count-objects') })), 'memory', /ran out of memory/);
      expectSizeKey(await refusedBy(importEntries(entries, { gitBinary: await oomGit('ls-files') })), 'memory', /ran out of memory/);
      // more references than allowed (loose, or packed-refs alone): no key of the spec → no parenthesis; the journal says why
      const A = 'a'.repeat(40);
      const refsZip = (files: Record<string, string>) => {
        const zip = fakeZip(Object.entries(files).map(([rel, data]) => ({ name: `.git/${rel}`, data })));
        return resolveRefs(zip, planHistory(zip.entries.map((entry) => ({ entry, rel: entry.name.slice(5) }))), { ...ZIP_IMPORT_LIMITS, refs: 3 });
      };
      const tags = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`refs/tags/t${i}`, `${A}\n`]));
      const packedRefs = { 'packed-refs': Array.from({ length: 5 }, (_, i) => `${A} refs/tags/p${i}\n`).join('') };
      for (const files of [{ HEAD: `${A}\n`, ...tags(5) }, { HEAD: `${A}\n`, ...packedRefs }]) {
        const r = await refusedBy(refsZip(files));
        expect(r.info).toEqual({ code: 'zip-too-large', rule: 'history-size' });
        expect(r.message).toMatch(/more than 3 references/);
        expect(zipRefusalText(r.info, {}).message).toBe('the history in the .zip is larger than halugraph accepts');
      }
      // HEAD's tree: history-tree, whose parenthesis is the gateway's own (`tree`)
      const tree = await refusedBy(importEntries(entries, { limits: { treeEntries: 2 } }));
      expect(tree.info).toMatchObject({ code: 'zip-too-large', rule: 'history-tree' });
      expect(zipRefusalText(tree.info, {}).message).toBe(`the history in the .zip is larger than halugraph accepts (${ZIP_HISTORY_SIZE_REASONS.tree})`);
    });

    it('more links in HEAD\'s tree than the check takes, or a check past its steps → history-link (remove .git), never `links`', async () => {
      const src = await repo(path.join(dir, 'linky'), { '.hlg': 'name: x\n', 'a.txt': 'a' });
      for (const l of ['l1', 'l2', 'l3']) await fsp.symlink('a.txt', path.join(src, l));
      git(src, 'add', '-A');
      git(src, 'commit', '--quiet', '-m', 'links');
      const entries = await zipOfRepo(src);
      const cases: [Partial<ZipImportLimits>, RegExp][] = [
        [{ treeLinks: 2 }, /^the tree has more than 2 symbolic links$/], // the listing stops
        [{ treeLinkSteps: 1 }, /^checking where the tree's symbolic links lead takes more than 1 steps$/], // the check gives up
      ];
      for (const [limits, why] of cases) {
        const r = await refusedBy(importEntries(entries, { limits }));
        expect([limits, r.info.code, r.info.rule, r.info.path]).toEqual([limits, 'zip-invalid', 'history-link', undefined]);
        expect(r.info.reason).toMatch(why);
        expect(zipRefusalText(r.info, {})).toEqual({
          message: 'the history in the .zip cannot be used: its last commit has a symbolic link that leaves the project',
          hint: 'Remove the .git folder from the .zip to import the files without their history, or push the repository to GitHub and use New project from GitHub.',
        });
      }
      // within the limits: imported, links and all
      const { staging, result } = await importEntries(entries);
      expect(result.history).toBe(true);
      expect(await fsp.readlink(path.join(staging, 'l3'))).toBe('a.txt');
    });

    it("git's output split inside a character (the index's modes, the ignored files) is read whole", async () => {
      const src = await repo(path.join(dir, 'split'), { '.hlg': 'name: x\n', '.gitignore': '*.log\n', 'ü.sh': '#!/bin/sh\n' });
      await fsp.chmod(path.join(src, 'ü.sh'), 0o755);
      git(src, 'add', '-A');
      git(src, 'commit', '--quiet', '-m', 'exec');
      await write(src, { 'ü.log': 'ignored' });
      // a git whose `ls-files` and `check-ignore` write their output in two pieces, cut after the first byte of the
      // first non-ASCII character (the reader gets them as two chunks: the second comes half a second later)
      const fake = path.join(dir, 'git-split');
      await fsp.writeFile(
        fake,
        [
          '#!/bin/sh',
          'for a in "$@"; do',
          '  case "$a" in',
          '    ls-files|check-ignore)',
          `      out="${dir}/split-out-$$"`,
          '      git "$@" > "$out"; code=$?',
          `      at=$(LC_ALL=C grep -a -b -o "$(printf '\\303')" "$out" | head -n 1 | cut -d: -f1)`,
          '      if [ -n "$at" ]; then head -c $((at + 1)) "$out"; sleep 0.5; tail -c +$((at + 2)) "$out"; else cat "$out"; fi',
          '      rm -f "$out"',
          '      exit $code;;',
          '  esac',
          'done',
          'exec git "$@"',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );
      // mode-less entries: the exec bit comes from HEAD's tree (the index's modes)
      const modeless = (await zipOfRepo(src, '')).map((f) => ({ ...f, executable: false, unixMode: false }));
      const { staging, result } = await importEntries(modeless, { gitBinary: fake });
      expect((await fsp.stat(path.join(staging, 'ü.sh'))).mode & 0o777).toBe(0o755);
      expect(await fsp.lstat(path.join(staging, 'ü.log')).then(() => 'written', () => 'left out')).toBe('left out');
      expect(result.warnings).toContainEqual({ rule: 'ignored-skipped', count: 1 });
      expect(git(staging, 'status', '--porcelain')).toBe('');
    });

    it('writtenEntries: folders holding only ignored files are left out, never below node_modules, a folder with a kept file stays', () => {
      const t = (rel: string, kind: ZipEntry['kind'] = 'file'): LayoutEntry => ({ entry: e(kind === 'dir' ? `${rel}/` : rel, kind), rel });
      const tree = [t('a', 'dir'), t('a/x.log'), t('b', 'dir'), t('b/c', 'dir'), t('b/c/x.log'), t('b/k.txt'), t('d', 'dir'), t('d/e', 'dir'), t('n', 'dir'), t('n/node_modules', 'dir'), t('n/node_modules/m.js'), t('n/k.txt'), t('ab', 'dir'), t('ab/k.txt'), t('l', 'link')];
      const ignored = new Set(['a/x.log', 'b/c/x.log', 'n/node_modules/m.js']);
      expect(writtenEntries(tree, ignored).map((x) => x.rel)).toEqual(['b', 'b/k.txt', 'd', 'd/e', 'n', 'n/k.txt', 'ab', 'ab/k.txt', 'l']);
      expect(writtenEntries(tree, new Set()).map((x) => x.rel)).toEqual(tree.filter((x) => x.rel !== 'n/node_modules').map((x) => x.rel));
      // deeper: every folder above a file counts, not only its own: x holds an ignored file two levels down and
      // nothing kept (left out); m holds an ignored file and, two levels down, a kept one (stays)
      const deep = [t('x', 'dir'), t('x/y', 'dir'), t('x/y/z.log'), t('m', 'dir'), t('m/w.log'), t('m/n', 'dir'), t('m/n/k.txt')];
      expect(writtenEntries(deep, new Set(['x/y/z.log', 'm/w.log'])).map((x) => x.rel)).toEqual(['m', 'm/n', 'm/n/k.txt']);
    });

    it('writtenEntries is near-linear: 8 000 folders with a kept file and 8 000 with an ignored one (was seconds of CPU)', () => {
      const N = 8000;
      const tree: LayoutEntry[] = [];
      const ignored = new Set<string>();
      for (let i = 0; i < N; i++) {
        const k = String(i).padStart(5, '0');
        tree.push({ entry: e(`k${k}/`, 'dir'), rel: `k${k}` }, { entry: e(`k${k}/a.txt`), rel: `k${k}/a.txt` });
        tree.push({ entry: e(`i${k}/`, 'dir'), rel: `i${k}` }, { entry: e(`i${k}/x.log`), rel: `i${k}/x.log` });
        ignored.add(`i${k}/x.log`);
      }
      const { ms, result } = cpuMs(() => writtenEntries(tree, ignored), { runs: 3 });
      expect(result).toHaveLength(2 * N);
      expect(ms).toBeLessThan(250);
    });
  });
});
