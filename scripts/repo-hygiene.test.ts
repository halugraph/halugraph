/**
 * Repository hygiene (M4, spec §10): the tree must check out cleanly on Windows and macOS, whose disks
 * are case-insensitive and whose file names have rules Linux does not enforce.
 *
 * Checked over every file of the repository (`git ls-files --cached --others --exclude-standard`, i.e.
 * tracked files plus new files not ignored yet, minus files deleted in the working tree):
 *
 * - no two paths (files or folders — also a file next to a folder) that are equal ignoring case (NFC,
 *   case-folded);
 * - no two MODULES equal ignoring case and extension (`.ts .tsx .mts .cts .js .jsx .mjs .cjs .d.ts`):
 *   `./docs/NodeReference` resolves to either of `NodeReference.tsx` / `nodeReference.ts` on a
 *   case-insensitive disk. A `.d.ts` next to the `.js` / `.mjs` / `.cjs` it declares (same spelling) is
 *   fine. Likewise a folder module `Foo/index.ts` next to a file module `foo.ts`;
 * - no characters Windows forbids in names (`< > : " | ? * \`, control characters), no segment ending in
 *   a space or a dot, and no reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM0-9`, `LPT0-9`,
 *   `CONIN$`, `CONOUT$`, also with an extension: `nul.txt`);
 * - paths shorter than 200 characters (a checkout under C:\Users\<name>\… stays below MAX_PATH);
 * - line endings follow .gitattributes: text files are LF (no CRLF), `eol=crlf` files (cmd.exe batch
 *   files) are CRLF throughout, binary files are left alone; a file git would treat as binary (NUL bytes)
 *   is marked binary explicitly.
 *
 * The Windows-side checkout of scripts/win-test.mjs has no `.git`: the file list then comes from a
 * throw-away git directory pointed at the checkout (`--git-dir <tmp> --work-tree <root>`), which honours
 * .gitignore and .gitattributes the same way. The checks are mutation-tested against fixture repositories
 * whose bad paths exist only in the git index (a case collision cannot even be created on NTFS).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Longest allowed repository-relative path, in UTF-16 code units (what Windows counts). */
export const MAX_PATH_LENGTH = 199;

/** Files the Windows-side checkout of scripts/win-test.mjs adds that are not part of the repository. */
const HARNESS_FILE = /^(\.win-test-[^/]*|test-results-[^/]*\/.*)$/;

// ---------------------------------------------------------------------------------------------------
// git helpers
// ---------------------------------------------------------------------------------------------------

interface GitCtx {
  /** Extra leading arguments (`--git-dir … --work-tree …` for a checkout without .git). */
  args: string[];
  root: string;
  cleanup(): void;
}

function git(ctx: GitCtx, args: string[], input?: string): string {
  return execFileSync('git', [...ctx.args, ...args], { cwd: ctx.root, encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'] });
}

/** A git context for `root`: its own repository, or a throw-away one when `root` has no `.git`. */
export function gitContext(root: string): GitCtx {
  if (fs.existsSync(path.join(root, '.git'))) return { args: [], root, cleanup: () => {} };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-hygiene-'));
  execFileSync('git', ['init', '-q', tmp], { stdio: 'ignore' });
  return {
    args: ['--git-dir', path.join(tmp, '.git'), '--work-tree', root, '-c', 'core.quotepath=off'],
    root,
    cleanup: () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }),
  };
}

const split0 = (s: string) => s.split('\0').filter((x) => x !== '');

/**
 * The repository's files, `/`-separated and relative to the root: tracked + untracked-not-ignored,
 * minus files deleted in the working tree (unless `includeDeleted`, used by index-only fixtures).
 */
export function listRepoFiles(ctx: GitCtx, { includeDeleted = false } = {}): string[] {
  const all = new Set(split0(git(ctx, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'])));
  if (!includeDeleted) for (const d of split0(git(ctx, ['ls-files', '-z', '--deleted']))) all.delete(d);
  return [...all].filter((p) => !HARNESS_FILE.test(p)).sort();
}

export interface Attrs {
  /** 'set' | 'unset' | 'auto' | 'unspecified' */
  text: string;
  /** 'lf' | 'crlf' | 'unspecified' */
  eol: string;
  binary: boolean;
}

/** `git check-attr` for many paths at once. */
export function checkAttrs(ctx: GitCtx, paths: readonly string[]): Map<string, Attrs> {
  const out = new Map<string, Attrs>();
  for (const p of paths) out.set(p, { text: 'unspecified', eol: 'unspecified', binary: false });
  if (paths.length === 0) return out;
  const raw = split0(git(ctx, ['check-attr', '-z', '--stdin', 'text', 'eol', 'binary'], paths.join('\0') + '\0'));
  for (let i = 0; i + 2 < raw.length; i += 3) {
    const [p, attr, value] = [raw[i], raw[i + 1], raw[i + 2]];
    const a = out.get(p);
    if (!a) continue;
    if (attr === 'text') a.text = value;
    else if (attr === 'eol') a.eol = value;
    else if (attr === 'binary') a.binary = value === 'set';
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// pure checks (exported for the tests below)
// ---------------------------------------------------------------------------------------------------

/** The key two names share on a case-insensitive disk. */
export function foldKey(p: string): string {
  return p.normalize('NFC').toUpperCase().toLowerCase();
}

/**
 * Groups of paths (files AND the folders they imply, folders with a trailing `/`) that differ only in
 * letter case — also a file next to a folder of that name (`docs/Guide` and `docs/guide/…`).
 */
export function caseCollisions(paths: readonly string[]): string[][] {
  const groups = new Map<string, Set<string>>();
  for (const p of paths) {
    const parts = p.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const sub = parts.slice(0, i).join('/') + (i < parts.length ? '/' : '');
      const key = foldKey(parts.slice(0, i).join('/'));
      const g = groups.get(key) ?? new Set<string>();
      g.add(sub);
      groups.set(key, g);
    }
  }
  return [...groups.values()].filter((g) => g.size > 1).map((g) => [...g].sort());
}

const MODULE_EXT = /(\.d\.ts|\.tsx?|\.mts|\.cts|\.jsx?|\.mjs|\.cjs)$/i;

const INDEX_MODULE = /\/index(\.d\.ts|\.tsx?|\.mts|\.cts|\.jsx?|\.mjs|\.cjs)$/i;

/**
 * Groups of modules that one extension-less import could resolve to on a case-insensitive disk: files
 * equal ignoring case and extension, and a folder module (`Foo/index.ts`) next to a file module whose
 * name differs from the folder only in case (`foo.ts`: `import './Foo'` finds it first there).
 */
export function moduleCollisions(paths: readonly string[]): string[][] {
  const groups = new Map<string, string[]>();
  const stems = new Map<string, string>();
  for (const p of paths) {
    const m = MODULE_EXT.exec(p);
    if (!m) continue;
    const stem = p.slice(0, -m[1].length);
    stems.set(p, stem);
    const key = foldKey(stem);
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  const out: string[][] = [];
  for (const p of paths) {
    const m = INDEX_MODULE.exec(p);
    if (!m) continue;
    const folder = p.slice(0, -m[0].length);
    const files = (groups.get(foldKey(folder)) ?? []).filter((f) => stems.get(f) !== folder);
    if (files.length > 0) out.push([p, ...files].sort());
  }
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    // `x.d.ts` declaring `x.js` / `x.mjs` / `x.cjs` (same spelling) is the one legitimate pair
    if (g.length === 2) {
      const [a, b] = [...g].sort((x, y) => (x.endsWith('.d.ts') ? 1 : 0) - (y.endsWith('.d.ts') ? 1 : 0));
      if (b.endsWith('.d.ts') && /\.(c|m)?js$/.test(a) && a.replace(/\.(c|m)?js$/, '') === b.slice(0, -'.d.ts'.length)) continue;
    }
    out.push([...g].sort());
  }
  return out;
}

const RESERVED = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)$/i;
// eslint-disable-next-line no-control-regex -- control characters are exactly what Windows forbids; `\` is its separator
const ILLEGAL = /[<>:"|?*\\\u0000-\u001f]/;

/** Why a path cannot exist on Windows, or null. */
export function windowsPathProblem(p: string): string | null {
  for (const seg of p.split('/')) {
    const bad = ILLEGAL.exec(seg);
    if (bad) return `"${seg}" contains ${JSON.stringify(bad[0])}, which Windows does not allow in names`;
    if (/[ .]$/.test(seg)) return `"${seg}" ends with a ${seg.endsWith('.') ? 'dot' : 'space'} (Windows drops it)`;
    const base = seg.split('.')[0].replace(/ +$/, '');
    if (RESERVED.test(base)) return `"${seg}" is a reserved device name on Windows`;
  }
  return null;
}

/** Why a file's bytes break the line-ending rules of its attributes, or null. */
export function lineEndingProblem(bytes: Uint8Array, attrs: Attrs): string | null {
  // `binary` unsets `text`; a later `text` (assets/README.md) makes a file text again
  if (attrs.text === 'unset') return null;
  const head = bytes.subarray(0, 8000);
  const looksBinary = head.includes(0);
  if (looksBinary) return attrs.text === 'set' ? 'contains NUL bytes but is marked text' : 'looks binary (NUL bytes) but is not marked binary in .gitattributes';
  let crlf = 0;
  let bareLf = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0x0a) continue;
    if (i > 0 && bytes[i - 1] === 0x0d) crlf++;
    else bareLf++;
  }
  if (attrs.eol === 'crlf') return bareLf > 0 ? `has ${bareLf} LF line ending(s) but .gitattributes says eol=crlf` : null;
  return crlf > 0 ? `has ${crlf} CRLF line ending(s) (the repository is LF; see .gitattributes)` : null;
}

export interface HygieneReport {
  caseCollisions: string[][];
  moduleCollisions: string[][];
  windowsNames: string[];
  longPaths: string[];
  lineEndings: string[];
}

/** Every check over `paths` (line endings only for files that exist in the working tree). */
export function checkRepo(ctx: GitCtx, paths: readonly string[]): HygieneReport {
  const attrs = checkAttrs(ctx, paths);
  const lineEndings: string[] = [];
  for (const p of paths) {
    const abs = path.join(ctx.root, ...p.split('/'));
    let bytes: Uint8Array;
    try {
      const st = fs.lstatSync(abs);
      if (!st.isFile()) continue;
      bytes = fs.readFileSync(abs);
    } catch {
      continue;
    }
    const why = lineEndingProblem(bytes, attrs.get(p)!); // every path has an entry (checkAttrs seeds them)
    if (why) lineEndings.push(`${p}: ${why}`);
  }
  return {
    caseCollisions: caseCollisions(paths),
    moduleCollisions: moduleCollisions(paths),
    windowsNames: paths.flatMap((p) => {
      const why = windowsPathProblem(p);
      return why ? [`${p}: ${why}`] : [];
    }),
    longPaths: paths.filter((p) => p.length > MAX_PATH_LENGTH).map((p) => `${p} (${p.length} characters)`),
    lineEndings,
  };
}

// ---------------------------------------------------------------------------------------------------
// fixtures: repositories whose paths live only in the git index (they need not exist on this disk)
// ---------------------------------------------------------------------------------------------------

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

function fixtureRepo(): GitCtx {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-hygiene-fx-'));
  tmpDirs.push(root);
  execFileSync('git', ['init', '-q', root], { stdio: 'ignore' });
  // a clone with autocrlf must still see the repository's rules (they come from .gitattributes)
  execFileSync('git', ['-C', root, 'config', 'core.autocrlf', 'true'], { stdio: 'ignore' });
  // core.protectNTFS=false: Git for Windows refuses NTFS-invalid names in the index, which is exactly what
  // a commit made on Linux can carry
  return { args: ['-c', 'core.quotepath=off', '-c', 'core.protectNTFS=false'], root, cleanup: () => {} };
}

/** Put `paths` into the fixture's index only (empty blobs), as a Linux commit would carry them. */
function addToIndex(ctx: GitCtx, paths: readonly string[]): void {
  const blob = git(ctx, ['hash-object', '-w', '--stdin'], '').trim();
  git(ctx, ['update-index', '-z', '--index-info'], paths.map((p) => `100644 ${blob}\t${p}`).join('\0') + '\0');
}

function writeFile(ctx: GitCtx, rel: string, content: string | Uint8Array): void {
  const abs = path.join(ctx.root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

// ---------------------------------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------------------------------

describe('the halugraph repository', () => {
  const ctx = gitContext(REPO);
  afterAll(() => ctx.cleanup());
  const files = listRepoFiles(ctx);
  const report = checkRepo(ctx, files);

  it('lists the repository (sanity: the list is complete and /-separated)', () => {
    expect(files.length).toBeGreaterThan(300);
    expect(files).toContain('package.json');
    expect(files).toContain('templates/project/AGENTS.md');
    expect(files).toContain('.gitattributes');
    expect(files.some((f) => f.startsWith('node_modules/'))).toBe(false);
    expect(files.every((f) => !f.includes('\\'))).toBe(true);
  });

  it('has no paths that differ only in letter case', () => {
    expect(report.caseCollisions).toEqual([]);
  });

  it('has no modules one import could resolve to on a case-insensitive disk', () => {
    expect(report.moduleCollisions).toEqual([]);
  });

  it('has no names Windows cannot create', () => {
    expect(report.windowsNames).toEqual([]);
  });

  it(`has no path longer than ${MAX_PATH_LENGTH} characters`, () => {
    expect(report.longPaths).toEqual([]);
  });

  it('follows .gitattributes line endings in the working tree (LF; CRLF only for eol=crlf files)', () => {
    expect(report.lineEndings).toEqual([]);
  });

  it('.gitattributes: LF everywhere, CRLF for batch files, binary media', () => {
    const text = fs.readFileSync(path.join(REPO, '.gitattributes'), 'utf8');
    expect(text.split('\n')).toContain('* text=auto eol=lf');
    const a = checkAttrs(ctx, ['src/x.ts', 'docs/a b.md', 'tools/cmd/x.cmd', 'x.BAT', 'a/b.png', 'c.wav', 'd.woff2', 'e.pdf', 'f.mp4', 'g.flac', 'h.jpg']);
    expect(a.get('src/x.ts')).toEqual({ text: 'auto', eol: 'lf', binary: false });
    expect(a.get('docs/a b.md')).toEqual({ text: 'auto', eol: 'lf', binary: false });
    expect(a.get('tools/cmd/x.cmd')).toMatchObject({ text: 'set', eol: 'crlf' });
    // also in upper / mixed case: git matches patterns case-sensitively on Linux, not on Windows
    expect(a.get('x.BAT')).toMatchObject({ text: 'set', eol: 'crlf' });
    expect(checkAttrs(ctx, ['Build.Cmd']).get('Build.Cmd')).toMatchObject({ text: 'set', eol: 'crlf' });
    for (const p of ['a/b.png', 'c.wav', 'd.woff2', 'e.pdf', 'f.mp4', 'g.flac', 'h.jpg']) expect(a.get(p), p).toMatchObject({ binary: true, text: 'unset' });
    // content-addressed template attachments stay byte-exact whatever their type; their README is text
    const t = checkAttrs(ctx, ['templates/project/assets/0123456789abcdef-notes.csv', 'templates/project/assets/README.md']);
    expect(t.get('templates/project/assets/0123456789abcdef-notes.csv')).toMatchObject({ binary: true, text: 'unset' });
    expect(t.get('templates/project/assets/README.md')).toMatchObject({ text: 'set', eol: 'lf' });
  });

  it('every file with a media extension in the repository is binary', () => {
    const media = files.filter((f) => /\.(png|jpe?g|gif|webp|ico|wav|mp3|ogg|flac|woff2?|ttf|otf|pdf|mp4|webm|zip|gz|tgz|wasm)$/i.test(f));
    const attrs = checkAttrs(ctx, media);
    expect(media.filter((f) => !attrs.get(f)!.binary)).toEqual([]);
  });
});

describe('caseCollisions', () => {
  it('finds files and folders that differ only in case', () => {
    expect(caseCollisions(['a/Readme.md', 'a/README.md', 'b/x'])).toEqual([['a/README.md', 'a/Readme.md']]);
    expect(caseCollisions(['src/UI/a.ts', 'src/ui/b.ts'])).toEqual([['src/UI/', 'src/ui/']]);
    expect(caseCollisions(['a.ts', 'b.ts', 'dir/a.ts'])).toEqual([]);
  });

  it('folds unicode case and normalization (NFC vs NFD, Σ/σ)', () => {
    expect(caseCollisions(['caf\u00e9.md', 'Cafe\u0301.md'])).toHaveLength(1);
    expect(caseCollisions(['ΣΟΦΙΑ.md', 'σοφια.md'])).toHaveLength(1);
    expect(caseCollisions(['ŁÓDŹ/a', 'łódź/b'])).toHaveLength(1);
  });

  it('finds the same file under folders that differ only in case (A/x.ts vs a/x.ts)', () => {
    const groups = caseCollisions(['A/x.ts', 'a/x.ts']);
    expect(groups).toContainEqual(['A/', 'a/']);
    expect(groups).toContainEqual(['A/x.ts', 'a/x.ts']);
    expect(caseCollisions(['src/Lib/deep/a.ts', 'src/lib/other/b.ts'])).toEqual([['src/Lib/', 'src/lib/']]);
  });

  it('finds a file and a folder whose names differ only in case (one of them cannot be created on Windows)', () => {
    expect(caseCollisions(['docs/Guide', 'docs/guide/intro.md'])).toEqual([['docs/Guide', 'docs/guide/']]);
    expect(caseCollisions(['README', 'readme/x.md'])).toHaveLength(1);
  });

  it('is empty for an empty list', () => {
    expect(caseCollisions([])).toEqual([]);
  });
});

describe('moduleCollisions', () => {
  it('finds modules equal ignoring case and extension (the NodeReference case)', () => {
    expect(moduleCollisions(['p/docs/NodeReference.tsx', 'p/docs/nodeReference.ts'])).toEqual([['p/docs/NodeReference.tsx', 'p/docs/nodeReference.ts']]);
    expect(moduleCollisions(['x/a.ts', 'x/a.tsx'])).toEqual([['x/a.ts', 'x/a.tsx']]);
    expect(moduleCollisions(['x/a.mjs', 'x/A.cjs', 'x/a.js'])).toEqual([['x/A.cjs', 'x/a.js', 'x/a.mjs']]);
    expect(moduleCollisions(['t/Foo.test.ts', 't/foo.test.tsx'])).toHaveLength(1);
    expect(moduleCollisions(['a/x.d.ts', 'a/X.ts'])).toHaveLength(1);
  });

  it('finds modules that differ only in case across folders and extensions (A/x.ts vs a/x.tsx)', () => {
    expect(moduleCollisions(['A/x.ts', 'a/x.tsx'])).toEqual([['A/x.ts', 'a/x.tsx']]);
    expect(moduleCollisions(['src/Util.mts', 'src/util.cjs'])).toHaveLength(1);
  });

  it('finds a folder module (index) and a file module one import resolves to differently on a case-insensitive disk', () => {
    // `import './Foo'` means Foo/index.ts on Linux, but finds foo.ts first on Windows / macOS
    expect(moduleCollisions(['src/Foo/index.ts', 'src/foo.ts'])).toEqual([['src/Foo/index.ts', 'src/foo.ts']]);
    expect(moduleCollisions(['src/foo/Index.tsx', 'src/Foo.js'])).toHaveLength(1);
    // the same spelling resolves the same everywhere (the file wins): not a portability problem
    expect(moduleCollisions(['src/foo/index.ts', 'src/foo.ts'])).toEqual([]);
    expect(moduleCollisions(['src/foo/index.ts', 'src/bar.ts', 'src/index.ts'])).toEqual([]);
  });

  it('allows a declaration file next to the JS module it declares', () => {
    expect(moduleCollisions(['bin/tool.js', 'bin/tool.d.ts'])).toEqual([]);
    expect(moduleCollisions(['bin/tool.mjs', 'bin/tool.d.ts'])).toEqual([]);
    expect(moduleCollisions(['bin/Tool.mjs', 'bin/tool.d.ts'])).toHaveLength(1);
  });

  it('ignores non-modules and different folders', () => {
    expect(moduleCollisions(['a/x.ts', 'b/x.ts', 'a/x.md', 'a/X.json', 'a/nodeReference.css'])).toEqual([]);
    expect(moduleCollisions([])).toEqual([]);
  });
});

describe('windowsPathProblem', () => {
  it.each([
    ['graphs/[x]*.yml', '*'],
    ['a/b?.md', '?'],
    ['a/c:d.md', ':'],
    ['a/"q".md', '"'],
    ['a/<x>.md', '<'],
    ['a/x|y.md', '|'],
    ['a/tab\there.md', '\t'],
    ['a/nl\nhere.md', '\n'],
    ['a/back\\slash.md', '\\'], // a separator on Windows: the file would land in a folder "a/back"
  ])('rejects %j (%s)', (p) => {
    expect(windowsPathProblem(p)).toMatch(/does not allow/);
  });

  it.each(['con', 'CON', 'nul.txt', 'Aux.tar.gz', 'dir/com1.ts', 'lpt9', 'COM¹', 'prn .md', 'x/NUL/y.md', 'CONIN$', 'conout$.txt'])('rejects the device name %j', (p) => {
    expect(windowsPathProblem(p)).toMatch(/reserved device name/);
  });

  it.each(['a/b.', 'a /b', 'x/trailing '])('rejects %j (trailing dot or space)', (p) => {
    expect(windowsPathProblem(p)).toMatch(/ends with/);
  });

  it.each(['console.ts', 'nullable.md', 'com10', 'lpt', 'auxiliary/x.ts', 'my synth/a b.yml', 'ünïcødé/日本語.md', '.gitattributes', 'a/.hidden', '[x].md', 'a&b%c.md', "it's.md"])('accepts %j', (p) => {
    expect(windowsPathProblem(p)).toBeNull();
  });
});

describe('lineEndingProblem', () => {
  const enc = (s: string) => new TextEncoder().encode(s);
  const auto: Attrs = { text: 'auto', eol: 'lf', binary: false };
  const crlfAttrs: Attrs = { text: 'set', eol: 'crlf', binary: false };
  const bin: Attrs = { text: 'unset', eol: 'unspecified', binary: true };

  it('LF text passes; CRLF text fails with a count', () => {
    expect(lineEndingProblem(enc('a\nb\n'), auto)).toBeNull();
    expect(lineEndingProblem(enc(''), auto)).toBeNull();
    expect(lineEndingProblem(enc('a\r\nb\nc\r\n'), auto)).toMatch(/2 CRLF/);
    expect(lineEndingProblem(enc('lone \r is fine'), auto)).toBeNull();
  });

  it('eol=crlf files must be CRLF throughout', () => {
    expect(lineEndingProblem(enc('@echo off\r\nexit /b 0\r\n'), crlfAttrs)).toBeNull();
    expect(lineEndingProblem(enc('@echo off\r\nexit /b 0\n'), crlfAttrs)).toMatch(/1 LF .*eol=crlf/);
  });

  it('binary files are never checked; NUL bytes need an explicit binary attribute', () => {
    expect(lineEndingProblem(new Uint8Array([0x89, 0x50, 0x0d, 0x0a, 0x00, 0x0a]), bin)).toBeNull();
    // text again after `binary` (the template's assets/README.md): checked
    expect(lineEndingProblem(enc('a\r\n'), { text: 'set', eol: 'lf', binary: true })).toMatch(/CRLF/);
    expect(lineEndingProblem(new Uint8Array([0x0d, 0x0a, 0x00]), auto)).toMatch(/not marked binary/);
    expect(lineEndingProblem(new Uint8Array([0x00]), { text: 'set', eol: 'lf', binary: false })).toMatch(/marked text/);
  });
});

describe('mutation check: fixture repositories', () => {
  it('reports every class of problem from a repository carrying them (index-only paths)', () => {
    const ctx = fixtureRepo();
    const bad = [
      'src/ui/panels/docs/NodeReference.tsx',
      'src/ui/panels/docs/nodeReference.ts',
      'docs/Readme.md',
      'docs/README.md',
      'graphs/[x]*.yml',
      'templates/con.txt',
      'notes/draft.',
      'notes/todo ',
      `deep/${'x'.repeat(200)}.md`,
      'Lib/x.ts',
      'lib/x.tsx',
    ];
    addToIndex(ctx, [...bad, 'ok/fine.ts']);
    const files = listRepoFiles(ctx, { includeDeleted: true });
    expect(files).toEqual([...bad, 'ok/fine.ts'].sort());
    const r = checkRepo(ctx, files);
    expect(r.caseCollisions).toEqual([['Lib/', 'lib/'], ['docs/README.md', 'docs/Readme.md']]);
    expect(r.moduleCollisions).toEqual([['Lib/x.ts', 'lib/x.tsx'], ['src/ui/panels/docs/NodeReference.tsx', 'src/ui/panels/docs/nodeReference.ts']]);
    expect(r.windowsNames.map((w) => w.split(':')[0])).toEqual(['graphs/[x]*.yml', 'notes/draft.', 'notes/todo ', 'templates/con.txt']);
    expect(r.longPaths).toHaveLength(1);
  });

  it('the fixed tree (the NodeReference model renamed) is clean', () => {
    const ctx = fixtureRepo();
    addToIndex(ctx, ['src/ui/panels/docs/NodeReference.tsx', 'src/ui/panels/docs/nodeReferenceModel.ts', 'docs/README.md']);
    const r = checkRepo(ctx, listRepoFiles(ctx, { includeDeleted: true }));
    expect(r).toEqual({ caseCollisions: [], moduleCollisions: [], windowsNames: [], longPaths: [], lineEndings: [] });
  });

  it('checks line endings with the real .gitattributes (also under core.autocrlf=true)', () => {
    const ctx = fixtureRepo();
    writeFile(ctx, '.gitattributes', fs.readFileSync(path.join(REPO, '.gitattributes')));
    writeFile(ctx, 'ok.md', 'a\nb\n');
    writeFile(ctx, 'crlf.ts', 'a\r\nb\r\n');
    writeFile(ctx, 'tools/run.cmd', '@echo off\nexit /b 0\n');
    writeFile(ctx, 'tools/good.cmd', '@echo off\r\nexit /b 0\r\n');
    writeFile(ctx, 'tools/SETUP.BAT', '@echo off\n'); // upper-case extension: still a batch file
    writeFile(ctx, 'src/crlf-once.ts', 'const a = 1;\nconst b = 2;\r\n'); // one CRLF sneaking in
    writeFile(ctx, 'art/pic.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
    writeFile(ctx, 'data/blob.dat', new Uint8Array([0x0d, 0x0a, 0x00, 0x01]));
    writeFile(ctx, 'ignored/x.log', 'a\r\n');
    writeFile(ctx, '.gitignore', '*.log\n');
    const files = listRepoFiles(ctx);
    expect(files).not.toContain('ignored/x.log');
    const r = checkRepo(ctx, files);
    expect(r.lineEndings.map((l) => l.split(':')[0]).sort()).toEqual(['crlf.ts', 'data/blob.dat', 'src/crlf-once.ts', 'tools/SETUP.BAT', 'tools/run.cmd']);
  });

  it('works on a checkout without .git (the Windows-side copy of scripts/win-test.mjs)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hlg-hygiene-nogit-'));
    tmpDirs.push(root);
    const plain: GitCtx = { args: [], root, cleanup: () => {} };
    writeFile(plain, '.gitignore', 'node_modules/\n');
    writeFile(plain, 'a b/ünï.md', 'x\n');
    writeFile(plain, 'node_modules/x/index.js', 'x\r\n');
    writeFile(plain, '.win-test-run.cmd', '@echo off\r\n');
    writeFile(plain, 'test-results-ui/x.txt', 'x\r\n');
    writeFile(plain, 'bad.ts', 'x\r\n');
    const ctx = gitContext(root);
    try {
      expect(ctx.args).toContain('--work-tree');
      const files = listRepoFiles(ctx);
      expect(files).toEqual(['.gitignore', 'a b/ünï.md', 'bad.ts']);
      expect(checkRepo(ctx, files).lineEndings).toEqual(['bad.ts: has 1 CRLF line ending(s) (the repository is LF; see .gitattributes)']);
    } finally {
      ctx.cleanup();
    }
  });

  it('skips files deleted in the working tree, lists new untracked ones', () => {
    const ctx = fixtureRepo();
    writeFile(ctx, 'kept.ts', 'x\n');
    writeFile(ctx, 'gone.ts', 'x\n');
    git(ctx, ['add', '-A']);
    fs.rmSync(path.join(ctx.root, 'gone.ts'));
    writeFile(ctx, 'new.ts', 'x\n');
    expect(listRepoFiles(ctx)).toEqual(['kept.ts', 'new.ts']);
  });
});
