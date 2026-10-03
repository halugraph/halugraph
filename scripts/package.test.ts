/**
 * `npm run package` (scripts/package.mjs; spec §14.1, §14.8, §14.9; installers WP8). Always against a fake `dist/`
 * in a temp folder (`--dist <tmp> --out <tmp> --allow-dirty`), never the shared `dist/`, with the repository's own
 * bin/, templates/project/, LICENSE and package-lock.json. The desktop sources come from a fixture `packaging/`
 * folder (the API's `packagingDir`), so these tests do not wait for packaging/'s own files (WP6, WP7); the end-to-end
 * runs against the real packaging/ skip, naming the missing file, until those exist. The steps that need zig or
 * makensis skip naming the missing tool (spec §14.10).
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeRng } from '../src/shared/testHelpers';
import {
  DESKTOP_TEXT,
  INSTALL_TIME_PLACEHOLDERS,
  NODE_MIN_MAJOR,
  PACKAGE_BUDGETS,
  formatSize,
  parseManifest,
  parseReleaseJson,
  parseSignatureLine,
  shQuote,
  type Manifest,
} from '../src/shared/desktop';
import { RELEASE_KEYS } from '../src/shared/releaseKeys';
import { spawnNodeWatched } from '../src/server/testSpawn';
import { REPO, VERSION, fakeDist, fixturePackaging, installShPlaceholders, listTar, put, removeTmpDirs, syntheticPe, tarFile, testKey, tmp } from './packageTestKit';

const SCRIPT = path.join(REPO, 'scripts', 'package.mjs');
afterAll(removeTmpDirs);

type Os = 'windows' | 'macos' | 'linux';
interface Toolchain {
  zig: { version: string; tarball?: string; url: string; sha256: string };
  makensis: { minimum: string };
}
interface PackageOptions {
  repo?: string;
  dist: string;
  out?: string;
  releaseName?: string;
  seq?: number;
  only?: Os[];
  allowDirty?: boolean;
  signingKey?: string;
  packagingDir?: string;
  toolchain?: Toolchain;
  env?: NodeJS.ProcessEnv;
  now?: number;
  log?: (line: string) => void;
}
interface PackageResult {
  release: string;
  seq: number;
  out: string;
  files: { kind: string; name: string; size: number; sha256: string }[];
  line: string;
}
interface Pe {
  machine: number;
  subsystem: number;
  imports: string[];
  manifest: string | null;
  iconGroups: number;
}
interface PackageModule {
  DEFAULT_TOOLCHAIN_FILE: string;
  parsePackageArgs(argv: string[]): Omit<PackageOptions, 'packagingDir' | 'toolchain' | 'env' | 'now' | 'log'>;
  packageRelease(opts: PackageOptions): Promise<PackageResult>;
  stagePayload(os: Os, o: { repo?: string; dist: string; into: string; release: string; seq: number; channel: 'release' | 'test'; notices: string; packagingDir: string; launcher?: Buffer }): Promise<string[]>;
  pathProblems(paths: string[]): string[];
  thirdPartyNotices(lock: unknown, licenseFiles: (lockPath: string) => { name: string; text: string }[], version: string): string;
  installShValues(info: { release: string; origin: string; linux: { name: string; size: number; sha256: string }; macos: { name: string; size: number; sha256: string } }): Record<string, string>;
  renderInstallSh(template: string, info: Parameters<PackageModule['installShValues']>[0]): string;
  readToolchain(file?: string): Toolchain;
  manifestText(m: Omit<Manifest, 'schema'>): string;
  inspectPe(bytes: Buffer): Pe;
  launcherProblems(bytes: Buffer): string[];
  budgetProblems(files: { kind: string; name: string; size: number }[]): string[];
  findZig(o: { env: NodeJS.ProcessEnv; toolchain: Toolchain }): Promise<{ path: string; version: string }>;
  findMakensis(o: { env: NodeJS.ProcessEnv; toolchain: Toolchain }): Promise<{ path: string; version: string }>;
  gnuTarProblem(versionText: string): string | null;
  releaseKeyRefusal(keyId: string, releaseKeys: readonly { id: string; publicKey: string }[]): string | null;
  buildLauncher(o: { packagingDir: string; zig: string; work: string }): Promise<Buffer>;
}
const load = async () => (await import(pathToFileURL(SCRIPT).href)) as PackageModule;

const TOOLCHAIN: Toolchain = {
  zig: { version: '0.17.0', url: 'https://ziglang.org/download/0.17.0/zig-x86_64-linux-0.17.0.tar.xz', sha256: '1cbe9df9f27e6b78d14ccbca43b6703a404ef79ef1c463de901d7f088d4e2026' },
  makensis: { minimum: '3.08' },
};

// ---- tools present on this machine (skips name the missing one) ----------------------------------------------

function toolVersion(cmd: string, args: string[]): string | null {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 20_000 });
  return r.status === 0 ? r.stdout.trim() : null;
}
const ZIG_OK = toolVersion(process.env.HALUGRAPH_ZIG || 'zig', ['version']) === TOOLCHAIN.zig.version;
const MAKENSIS_OK = toolVersion(process.env.HALUGRAPH_MAKENSIS || 'makensis', ['-VERSION']) !== null;
const SH_TOOLS = toolVersion('sh', ['-c', 'echo ok']) === 'ok';
const WINDOWS_TOOLS = ZIG_OK && MAKENSIS_OK;
const zigSkip = ZIG_OK ? '' : ` — skipped: zig ${TOOLCHAIN.zig.version} is not on the PATH (HALUGRAPH_ZIG)`;
const nsisSkip = MAKENSIS_OK ? '' : ' — skipped: makensis is not on the PATH (HALUGRAPH_MAKENSIS)';
const REAL_PACKAGING = ['packaging/posix/install.sh', 'packaging/posix/halugraph', 'packaging/posix/uninstall.sh', 'packaging/posix/halugraph.desktop.in', 'packaging/macos/Info.plist.in', 'packaging/macos/app.sh.in'];
const realPackagingMissing = () => REAL_PACKAGING.find((f) => !fs.existsSync(path.join(REPO, f))) ?? null;

const BASE = { allowDirty: true, toolchain: TOOLCHAIN, log: () => {} } as const;
const NOW = Date.UTC(2026, 9, 3, 12, 0, 0);

// ---- arguments ------------------------------------------------------------------------------------------------

describe('scripts/package.mjs — arguments', () => {
  it('parses the flags of spec §14.9 step 1', async () => {
    const { parsePackageArgs } = await load();
    expect(
      parsePackageArgs(['--dist', 'd', '--out', 'o', '--release-name', `${VERSION}-r2`, '--seq', '7', '--only', 'linux,macos', '--allow-dirty', '--signing-key', 'k.pem']),
    ).toEqual({ dist: path.resolve('d'), out: path.resolve('o'), releaseName: `${VERSION}-r2`, seq: 7, only: ['linux', 'macos'], allowDirty: true, signingKey: path.resolve('k.pem') });
    expect(parsePackageArgs([])).toEqual({ dist: path.join(REPO, 'dist'), allowDirty: false });
  });

  it('refuses unknown flags, a bad --only, a bad --seq and a release name that is not a release name', async () => {
    const { parsePackageArgs } = await load();
    expect(() => parsePackageArgs(['--bogus'])).toThrow(/--bogus/);
    expect(() => parsePackageArgs(['--only', 'linux,beos'])).toThrow(/--only.*beos/);
    expect(() => parsePackageArgs(['--only', ''])).toThrow(/--only/);
    for (const bad of ['0', '-1', '1.5', 'x', String(2 ** 53)]) expect(() => parsePackageArgs(['--seq', bad]), bad).toThrow(/--seq/);
    for (const bad of ['..', '-x', '.r', 'a b', 'a/b']) expect(() => parsePackageArgs(['--release-name', bad]), bad).toThrow(/--release-name/);
  });

  it('the CLI prints the usage error and exits 2', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--bogus'], { encoding: 'utf8', timeout: 60_000 });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/^package: unknown option --bogus/m);
    expect(r.stderr).toMatch(/usage: npm run package --/);
  });
});

// ---- small pure parts --------------------------------------------------------------------------------------------

describe('scripts/package.mjs — rules', () => {
  it('pathProblems: a non-ASCII path, a path of 200 characters or more', async () => {
    const { pathProblems } = await load();
    expect(pathProblems(['bin/halugraph.js', 'dist/ui/a b.js'])).toEqual([]);
    expect(pathProblems(['dist/ui/ü.js'])).toEqual(['dist/ui/ü.js is not ASCII (spec §14.1 Names)']);
    const long = `templates/${'x'.repeat(190)}`;
    expect(pathProblems([long])).toEqual([`${long} is 200 characters or longer (spec §14.1 Names)`]);
  });

  it('gnuTarProblem: GNU tar 1.28 or newer is needed (--sort=name)', async () => {
    const { gnuTarProblem } = await load();
    expect(gnuTarProblem('tar (GNU tar) 1.35\nCopyright …')).toBeNull();
    expect(gnuTarProblem('tar (GNU tar) 1.28')).toBeNull();
    expect(gnuTarProblem('tar (GNU tar) 1.27.1')).toMatch(/GNU tar 1\.28 or newer.*1\.27\.1/);
    expect(gnuTarProblem('bsdtar 3.7.4 - libarchive 3.7.4')).toMatch(/GNU tar 1\.28 or newer.*bsdtar/);
  });

  it('budgetProblems: names the file and both sizes; the launcher has its own budget', async () => {
    const { budgetProblems } = await load();
    expect(budgetProblems([{ kind: 'linux', name: 'halugraph-x-linux.tar.gz', size: PACKAGE_BUDGETS.linux }])).toEqual([]);
    expect(budgetProblems([{ kind: 'linux', name: 'halugraph-x-linux.tar.gz', size: PACKAGE_BUDGETS.linux + 1 }])).toEqual([
      `halugraph-x-linux.tar.gz is ${PACKAGE_BUDGETS.linux + 1} bytes, over its budget of ${PACKAGE_BUDGETS.linux} bytes (spec §14.1)`,
    ]);
    expect(budgetProblems([{ kind: 'launcher', name: 'halugraph.exe', size: 128 * 1024 + 1 }])[0]).toMatch(/^halugraph\.exe is 131073 bytes, over its budget of 131072 bytes/);
    expect(budgetProblems([{ kind: 'install-sh', name: 'install.sh', size: 32 * 1024 + 1 }])).toHaveLength(1);
  });

  it('thirdPartyNotices: one section per non-dev package with a license file, sorted by name; dev packages left out; the others listed', async () => {
    const { thirdPartyNotices } = await load();
    const lock = {
      packages: {
        '': { name: 'halugraph', version: '0.1.0' },
        'node_modules/zeta': { version: '1.0.0', license: 'MIT' },
        'node_modules/@scope/alpha': { version: '2.0.0', license: 'ISC' },
        'node_modules/beta': { version: '3.0.0', license: 'Apache-2.0' },
        'node_modules/devonly': { version: '1.0.0', dev: true, license: 'MIT' },
        'node_modules/opt': { version: '1.0.0', optional: true, license: 'MIT' },
        'node_modules/both': { version: '1.0.0', devOptional: true, license: 'MIT' },
        'node_modules/beta/node_modules/zeta': { version: '0.9.0', license: 'MIT' },
        'node_modules/nolicense': { version: '5.0.0', license: 'BSD-2-Clause' },
      },
    };
    const files: Record<string, { name: string; text: string }[]> = {
      'node_modules/zeta': [{ name: 'LICENSE', text: 'zeta license\r\n' }],
      'node_modules/@scope/alpha': [{ name: 'LICENSE.md', text: 'alpha license' }],
      'node_modules/beta': [
        { name: 'LICENSE', text: 'beta license' },
        { name: 'NOTICE', text: 'beta notice' },
      ],
      'node_modules/devonly': [{ name: 'LICENSE', text: 'dev license' }],
      'node_modules/opt': [{ name: 'LICENSE', text: 'opt license' }],
      'node_modules/both': [{ name: 'LICENSE', text: 'both license' }],
      'node_modules/beta/node_modules/zeta': [{ name: 'LICENSE', text: 'old zeta license' }],
    };
    const text = thirdPartyNotices(lock, (p) => files[p] ?? [], '0.1.0');
    expect(text).not.toContain('dev license');
    const heads = [...text.matchAll(/^== (.+) ==$/gm)].map((m) => m[1]);
    expect(heads).toEqual(['@scope/alpha 2.0.0 (ISC)', 'beta 3.0.0 (Apache-2.0)', 'both 1.0.0 (MIT)', 'opt 1.0.0 (MIT)', 'zeta 0.9.0 (MIT)', 'zeta 1.0.0 (MIT)']);
    expect(text.indexOf('beta license')).toBeLessThan(text.indexOf('beta notice'));
    expect(text).toContain('--- NOTICE ---\nbeta notice');
    expect(text).not.toContain('\r');
    expect(text).toMatch(/without a license file of their own[\s\S]*nolicense 5\.0\.0 \(BSD-2-Clause\)/);
    expect(text.endsWith('\n')).toBe(true);
  });

  it('installShValues: every placeholder of spec §14.9 Templates, each shQuoted; texts unfilled; the rows from reportDetail', async () => {
    const { installShValues } = await load();
    const f = (kind: string) => ({ name: `halugraph-${VERSION}-x-${kind}.tar.gz`, size: kind === 'linux' ? 2098765 : 2101234, sha256: (kind === 'linux' ? 'a' : 'b').repeat(64) });
    const v = installShValues({ release: `${VERSION}-x`, origin: 'https://halugraph.com', linux: f('linux'), macos: f('macos') });
    for (const name of installShPlaceholders()) expect(v[name], name).toBeDefined();
    for (const key of Object.keys(DESKTOP_TEXT)) expect(v[`TEXT_${key}`], key).toBe(shQuote(DESKTOP_TEXT[key as keyof typeof DESKTOP_TEXT]));
    expect(v.RELEASE).toBe(shQuote(`${VERSION}-x`));
    expect(v.LINUX_SIZE).toBe(shQuote('2098765'));
    expect(v.MACOS_SHA256).toBe(shQuote('b'.repeat(64)));
    expect(v.NODE_MIN).toBe(shQuote(String(NODE_MIN_MAJOR)));
    expect(v.PYTHON_MIN).toBe(shQuote('3.8'));
    expect(v.ROW_node_LABEL).toBe(shQuote('Node.js 22 or newer'));
    expect(v.ROW_agent_LABEL).toBe(shQuote('an AI agent'));
    expect(v.ROW_git_MISSING_linux).toBe(shQuote('every save is a git commit — https://git-scm.com/downloads'));
    expect(v.ROW_node_OLD_macos).toBe(shQuote('<found> is too old — https://nodejs.org/en/download'));
    expect(v.ROW_agent_MISSING_linux).toBe(
      shQuote('none found — Claude Code https://code.claude.com/docs/en/setup, Codex https://developers.openai.com/codex/cli or OpenCode https://opencode.ai/docs/'),
    );
    for (const k of INSTALL_TIME_PLACEHOLDERS) expect(v[k], k).toBeUndefined();
  });

  it('renderInstallSh: fills every placeholder, keeps the install-time ones, names a placeholder without a value', async () => {
    const { renderInstallSh } = await load();
    const info = { release: `${VERSION}-x`, origin: 'https://halugraph.com', linux: { name: 'l', size: 1, sha256: 'a'.repeat(64) }, macos: { name: 'm', size: 2, sha256: 'b'.repeat(64) } };
    expect(renderInstallSh('r=@@RELEASE@@ b=@@B@@ e=@@EXEC@@', info)).toBe(`r='${VERSION}-x' b=@@B@@ e=@@EXEC@@`);
    expect(() => renderInstallSh('x=@@NOPE@@', info)).toThrow(/@@NOPE@@/);
  });

  it('readToolchain: packaging/toolchain.json pins zig (version, URL, SHA-256) and the lowest makensis; a broken one is named', async () => {
    const { readToolchain } = await load();
    if (fs.existsSync(path.join(REPO, 'packaging', 'toolchain.json'))) {
      const t = readToolchain();
      expect(t.zig.version).toBe(TOOLCHAIN.zig.version);
      expect(t.zig.url).toBe(TOOLCHAIN.zig.url);
      expect(t.zig.sha256).toBe(TOOLCHAIN.zig.sha256);
      expect(t.makensis.minimum).toBe(TOOLCHAIN.makensis.minimum);
    }
    const bad = path.join(await tmp(), 'toolchain.json');
    await put(bad, '{"zig": {"version": "0.17.0"}}');
    expect(() => readToolchain(bad)).toThrow(/needs zig\.version, zig\.url, zig\.sha256 and makensis\.minimum/);
    expect(() => readToolchain(path.join(path.dirname(bad), 'none.json'))).toThrow(/missing or not JSON/);
  });

  it('manifestText: one line in the key order of spec §14.8, LF; parseManifest accepts it', async () => {
    const { manifestText } = await load();
    const files = (['windows-setup', 'windows', 'macos', 'linux', 'install-sh'] as const).map((kind) => ({
      kind,
      name: kind === 'install-sh' ? 'install.sh' : `halugraph-${VERSION}-x-${kind}.${kind === 'windows-setup' ? 'exe' : 'tar.gz'}`,
      size: 10,
      sha256: 'c'.repeat(64),
    }));
    const text = manifestText({ seq: 5, release: `${VERSION}-x`, version: VERSION, commit: 'x', node: 22, files });
    expect(text.endsWith('}\n')).toBe(true);
    expect(text.split('\n')).toHaveLength(2);
    expect(Object.keys(JSON.parse(text))).toEqual(['schema', 'seq', 'release', 'version', 'commit', 'node', 'files']);
    expect(Object.keys(JSON.parse(text).files[0])).toEqual(['kind', 'name', 'size', 'sha256']);
    const parsed = parseManifest(text, { need: ['windows-setup', 'windows', 'macos', 'linux', 'install-sh'] });
    expect(parsed.ok).toBe(true);
  });
});

// ---- tools ---------------------------------------------------------------------------------------------------------

describe('scripts/package.mjs — tools (never downloaded)', () => {
  /** A PATH holding fake `zig` / `makensis` that print `version`. */
  async function fakeTools(tools: Record<string, string>): Promise<string> {
    const dir = await tmp('hlg-pkg-bin-');
    for (const [name, out] of Object.entries(tools)) await put(path.join(dir, name), `#!/bin/sh\necho '${out}'\n`, 0o755);
    return dir;
  }

  it.skipIf(!SH_TOOLS)('zig: the pinned version from HALUGRAPH_ZIG or the PATH; another version is not used and the hint names the tarball, URL and SHA-256', async () => {
    const { findZig } = await load();
    const good = await fakeTools({ zig: '0.17.0' });
    expect(await findZig({ env: { PATH: good }, toolchain: TOOLCHAIN })).toEqual({ path: path.join(good, 'zig'), version: '0.17.0' });
    const other = await fakeTools({ zig: '0.16.0' });
    const err = await findZig({ env: { PATH: other }, toolchain: TOOLCHAIN }).catch((e: Error) => e.message);
    expect(err).toContain('zig 0.17.0 is needed to build halugraph.exe');
    expect(err).toContain(`zig 0.16.0 at ${path.join(other, 'zig')}`);
    expect(err).toContain('zig-x86_64-linux-0.17.0.tar.xz');
    expect(err).toContain(TOOLCHAIN.zig.url);
    expect(err).toContain(TOOLCHAIN.zig.sha256);
    expect(err).toContain('unpack it anywhere (no root) and put it on the PATH, or set HALUGRAPH_ZIG');
    expect(err).toContain('--only macos,linux');
    const none = await findZig({ env: { PATH: await tmp('hlg-pkg-empty-') }, toolchain: TOOLCHAIN }).catch((e: Error) => e.message);
    expect(none).toContain('(found: none)');
    // HALUGRAPH_ZIG wins over the PATH, and is held to the pin too
    expect((await findZig({ env: { PATH: other, HALUGRAPH_ZIG: path.join(good, 'zig') }, toolchain: TOOLCHAIN })).path).toBe(path.join(good, 'zig'));
    await expect(findZig({ env: { PATH: good, HALUGRAPH_ZIG: path.join(other, 'zig') }, toolchain: TOOLCHAIN })).rejects.toThrow(/0\.16\.0/);
  });

  it.skipIf(!SH_TOOLS)('makensis: HALUGRAPH_MAKENSIS or the PATH, at least the pinned minimum; the hint names apt and the no-root lines', async () => {
    const { findMakensis } = await load();
    const good = await fakeTools({ makensis: 'v3.10-2' });
    expect(await findMakensis({ env: { PATH: good }, toolchain: TOOLCHAIN })).toEqual({ path: path.join(good, 'makensis'), version: '3.10' });
    const old = await fakeTools({ makensis: 'v3.06.1' });
    const err = await findMakensis({ env: { PATH: old }, toolchain: TOOLCHAIN }).catch((e: Error) => e.message);
    expect(err).toContain('makensis 3.08 or newer is needed to build the Windows installer (found: makensis 3.06.1');
    expect(err).toContain('sudo apt install nsis');
    expect(err).toContain('apt-get download nsis nsis-common');
    expect(err).toContain('HALUGRAPH_MAKENSIS=');
    expect(err).toContain('NSISDIR=');
    expect(err).toContain('--only macos,linux');
    const none = await findMakensis({ env: { PATH: await tmp('hlg-pkg-empty-') }, toolchain: TOOLCHAIN }).catch((e: Error) => e.message);
    expect(none).toContain('(found: none)');
    expect((await findMakensis({ env: { PATH: old, HALUGRAPH_MAKENSIS: path.join(good, 'makensis') }, toolchain: TOOLCHAIN })).version).toBe('3.10');
  });

  it('a run that needs Windows stops at once, naming them, when the Windows sources are missing', async () => {
    const { packageRelease } = await load();
    const packagingDir = await fixturePackaging();
    fs.rmSync(path.join(packagingDir, 'windows', 'installer.nsi'));
    const out = path.join(await tmp(), 'downloads');
    const err = await packageRelease({ ...BASE, dist: await fakeDist(), out, packagingDir }).catch((e: Error) => e.message);
    expect(err).toMatch(/the Windows package needs .*windows\/installer\.nsi — To package without Windows: --only macos,linux/);
    expect(fs.existsSync(out)).toBe(false);
  });

  it.skipIf(!SH_TOOLS)('a run that needs Windows stops before writing anything when zig is missing', async () => {
    const { packageRelease } = await load();
    const dist = await fakeDist();
    const out = path.join(await tmp(), 'downloads');
    // the fake makensis first, then the system folders (tar, gzip) — but not ~/.local/bin, where zig is
    const PATH = [await fakeTools({ makensis: 'v3.10-2' }), '/usr/bin', '/bin'].join(path.delimiter);
    const err = await packageRelease({ ...BASE, dist, out, packagingDir: await fixturePackaging(), env: { ...process.env, PATH, HALUGRAPH_ZIG: '' } }).catch(
      (e: Error) => e.message,
    );
    expect(err).toContain('zig 0.17.0 is needed');
    expect(fs.existsSync(out)).toBe(false);
    expect(fs.existsSync(`${out}.partial`)).toBe(false);
  });
});

// ---- the payloads -----------------------------------------------------------------------------------------------

describe('scripts/package.mjs — payloads and archives (--only linux,macos: no zig, no makensis)', () => {
  let result: PackageResult;
  let out: string;
  let key: Awaited<ReturnType<typeof testKey>>;
  let dist: string;

  beforeAll(async () => {
    const { packageRelease } = await load();
    dist = await fakeDist();
    out = path.join(await tmp(), 'out dir ü', 'downloads');
    key = await testKey();
    result = await packageRelease({ ...BASE, dist, out, only: ['linux', 'macos'], seq: 1791012345, signingKey: key.file, packagingDir: await fixturePackaging(), now: NOW });
  }, 120_000);

  it('writes the linux and macOS archives, install.sh, latest.json and latest.json.sig — nothing else', () => {
    expect(fs.readdirSync(out).sort()).toEqual([`halugraph-${result.release}-linux.tar.gz`, `halugraph-${result.release}-macos.tar.gz`, 'install.sh', 'latest.json', 'latest.json.sig'].sort());
    expect(result.release).toBe(`${VERSION}-abc1234`);
    expect(result.seq).toBe(1791012345);
    expect(fs.existsSync(`${out}.partial`)).toBe(false);
  });

  it('the Linux payload is exactly the allow list (spec §14.1): no cloud.mjs, no dashboard, no other OS\'s PTY, no source maps; modes 0755 / 0644, owner 0 / 0', () => {
    const entries = listTar(path.join(out, `halugraph-${result.release}-linux.tar.gz`));
    const names = entries.map((e) => e.name);
    const files = entries.filter((e) => e.mode.startsWith('-'));
    for (const must of [
      'bin/halugraph.js',
      'dist/server/cli.mjs',
      'dist/server/node_modules/@lydell/node-pty/index.js',
      'dist/server/node_modules/@lydell/node-pty-linux-x64/prebuilds/linux-x64/pty.node',
      'dist/server/node_modules/@lydell/node-pty-linux-arm64/prebuilds/linux-arm64/pty.node',
      'dist/ui/index.html',
      'dist/ui/assets/index-abc.js',
      'dist/build-info.json',
      'templates/project/AGENTS.md',
      'templates/project/tools/cmd/halugraph-client',
      'package.json',
      'LICENSE',
      'THIRD_PARTY_NOTICES.txt',
      'desktop/release.json',
      'desktop/halugraph',
      'desktop/uninstall.sh',
      'desktop/halugraph.desktop.in',
      'desktop/halugraph.svg',
      'desktop/halugraph-48.png',
      'desktop/halugraph-128.png',
      'desktop/halugraph-256.png',
    ])
      expect(names, must).toContain(must);
    for (const never of ['dist/server/cloud.mjs', 'dist/dashboard', 'dist/ui/assets/index-abc.js.map', 'bin/halugraph.cmd', 'bin/halugraph-cloud.js', 'desktop/halugraph.icns', 'desktop/Info.plist.in'])
      expect(names, never).not.toContain(never);
    expect(names.filter((n) => /node-pty-(darwin|win32)/.test(n))).toEqual([]);
    expect(names.filter((n) => /^(src|docs|deploy|e2e|scripts|packaging)(\/|$)/.test(n))).toEqual([]);
    // the top level: no folder around the entries
    expect([...new Set(names.map((n) => n.split('/')[0]))].sort()).toEqual(['LICENSE', 'THIRD_PARTY_NOTICES.txt', 'bin', 'desktop', 'dist', 'package.json', 'templates']);
    for (const e of entries) expect(e.owner, e.name).toBe('0/0');
    // executable: what is executable in the checkout (spec §14.1 Modes), and always these
    const exec = new Set(['bin/halugraph.js', 'templates/project/tools/cmd/halugraph-client', 'desktop/halugraph', 'desktop/uninstall.sh']);
    for (const f of files.filter((x) => x.name.startsWith('templates/'))) if (fs.statSync(path.join(REPO, ...f.name.split('/'))).mode & 0o111) exec.add(f.name);
    for (const f of files) expect(f.mode, f.name).toBe(exec.has(f.name) ? '-rwxr-xr-x' : '-rw-r--r--');
    for (const d of entries.filter((e) => e.mode.startsWith('d'))) expect(d.mode, d.name).toBe('drwxr-xr-x');
    expect(entries.filter((e) => !/^[-d]/.test(e.mode))).toEqual([]); // no links, devices
    const dates = new Set(entries.map((e) => e.date));
    expect(dates.size).toBe(1); // one fixed mtime
  });

  it('the macOS payload: the darwin PTY packages (spawn-helper 0755), Info.plist.in, app.sh.in, halugraph.icns', () => {
    const entries = listTar(path.join(out, `halugraph-${result.release}-macos.tar.gz`));
    const names = entries.map((e) => e.name);
    for (const must of ['desktop/halugraph', 'desktop/uninstall.sh', 'desktop/Info.plist.in', 'desktop/app.sh.in', 'desktop/halugraph.icns', 'dist/server/node_modules/@lydell/node-pty-darwin-arm64/prebuilds/darwin-arm64/pty.node'])
      expect(names, must).toContain(must);
    for (const never of ['desktop/halugraph.desktop.in', 'desktop/halugraph.svg', 'desktop/halugraph-48.png', 'desktop/halugraph.ico']) expect(names, never).not.toContain(never);
    expect(names.filter((n) => /node-pty-(linux|win32)/.test(n))).toEqual([]);
    for (const p of ['darwin-arm64', 'darwin-x64']) expect(entries.find((e) => e.name.endsWith(`${p}/spawn-helper`))!.mode).toBe('-rwxr-xr-x');
  });

  it('package.json, release.json and build-info.json in the payload', () => {
    const archive = path.join(out, `halugraph-${result.release}-linux.tar.gz`);
    expect(JSON.parse(tarFile(archive, 'package.json'))).toEqual({ name: 'halugraph', version: VERSION, type: 'module', private: true, license: 'MIT' });
    const rel = JSON.parse(tarFile(archive, 'desktop/release.json'));
    expect(rel).toEqual({ release: result.release, seq: 1791012345, channel: 'test' });
    expect(parseReleaseJson(rel)).toEqual(rel);
    expect(JSON.parse(tarFile(archive, 'dist/build-info.json'))).toEqual({ version: VERSION, commit: 'abc1234', dirty: false });
    expect(tarFile(archive, 'LICENSE')).toBe(fs.readFileSync(path.join(REPO, 'LICENSE'), 'utf8'));
    const notices = tarFile(archive, 'THIRD_PARTY_NOTICES.txt');
    expect(notices).toMatch(/^== react \d/m);
    expect(notices).toMatch(/^== @lydell\/node-pty-win32-x64 \d/m); // from dist/server/node_modules (not installed here)
    expect(notices).not.toMatch(/^== vitest /m); // a dev dependency
  });

  it('the desktop sources are rendered at the build: texts shQuoted, install-time placeholders kept', () => {
    const archive = path.join(out, `halugraph-${result.release}-linux.tar.gz`);
    const launcher = tarFile(archive, 'desktop/halugraph');
    expect(launcher).toContain(`msg=${shQuote(DESKTOP_TEXT.nodeNeededCli)}\n`);
    expect(launcher).toContain('B=@@B@@\nH=@@H@@\n');
    expect(tarFile(archive, 'desktop/uninstall.sh')).toContain("line='Exec=@@EXEC@@ --desktop'");
    expect(tarFile(archive, 'desktop/halugraph.desktop.in')).toContain('Exec=@@EXEC@@ --desktop\nTryExec=@@TRYEXEC@@\n');
    const mac = path.join(out, `halugraph-${result.release}-macos.tar.gz`);
    expect(tarFile(mac, 'desktop/app.sh.in')).toBe('#!/bin/sh\nexec @@B@@/halugraph --desktop\n');
  });

  it('the icons in desktop/ are the generated ones', async () => {
    const icons = (await import(pathToFileURL(path.join(REPO, 'scripts', 'desktop-icons.mjs')).href)) as {
      desktopIconFiles(d: unknown): Record<string, Buffer>;
      loadDesktopIconData(): Promise<unknown>;
    };
    const files = icons.desktopIconFiles(await icons.loadDesktopIconData());
    const r = spawnSync('tar', ['-xzOf', path.join(out, `halugraph-${result.release}-macos.tar.gz`), 'desktop/halugraph.icns']);
    expect(Buffer.from(r.stdout).equals(files['halugraph.icns'])).toBe(true);
    const svg = tarFile(path.join(out, `halugraph-${result.release}-linux.tar.gz`), 'desktop/halugraph.svg');
    expect(svg).toBe(files['halugraph.svg'].toString('utf8'));
  });

  it('install.sh: rendered (names, sizes and SHA-256 of both archives), install-time placeholders kept, sh -n passes, within 32 KiB', () => {
    const text = fs.readFileSync(path.join(out, 'install.sh'), 'utf8');
    const linux = result.files.find((f) => f.kind === 'linux')!;
    const macos = result.files.find((f) => f.kind === 'macos')!;
    expect(text).toContain(`=${shQuote(linux.sha256)}\n`);
    expect(text).toContain(`=${shQuote(String(macos.size))}\n`);
    expect(text).toContain(`=${shQuote(result.release)}\n`);
    expect(text).toContain('sed "s|@@B@@|x|"');
    expect(text.match(/@@[A-Za-z0-9_]+@@/g)).toEqual(['@@B@@']);
    expect(spawnSync('sh', ['-n', path.join(out, 'install.sh')]).status).toBe(0);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(32 * 1024);
  });

  it('the manifest: parseManifest accepts it, its seq is the payloads\', every file\'s size and SHA-256 match; the signature verifies by key id (test channel)', () => {
    const bytes = fs.readFileSync(path.join(out, 'latest.json'));
    const parsed = parseManifest(bytes, { need: ['linux', 'macos', 'install-sh'] });
    expect(parsed.ok).toBe(true);
    const m = (parsed as { manifest: Manifest }).manifest;
    expect(m.seq).toBe(1791012345);
    expect(m.release).toBe(result.release);
    expect(m.version).toBe(VERSION);
    expect(m.commit).toBe('abc1234');
    expect(m.node).toBe(NODE_MIN_MAJOR);
    expect(m.files.map((f) => f.kind)).toEqual(['macos', 'linux', 'install-sh']);
    for (const f of m.files) {
      const data = fs.readFileSync(path.join(out, f.name));
      expect(data.length, f.name).toBe(f.size);
      expect(crypto.createHash('sha256').update(data).digest('hex'), f.name).toBe(f.sha256);
    }
    const sig = parseSignatureLine(fs.readFileSync(path.join(out, 'latest.json.sig'), 'utf8'));
    expect(sig.ok).toBe(true);
    if (!sig.ok) return;
    expect(sig.keyId).toBe(key.id);
    const pub = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(key.publicKey, 'base64').toString('base64url') }, format: 'jwk' });
    expect(crypto.verify(null, bytes, pub, Buffer.from(sig.signature))).toBe(true);
    expect(crypto.verify(null, Buffer.concat([bytes, Buffer.from(' ')]), pub, Buffer.from(sig.signature))).toBe(false);
  });

  it('the log line: package: <R> seq <seq> (makensis …, zig …) — the sizes', () => {
    expect(result.line).toMatch(new RegExp(`^package: ${result.release.replace(/[.]/g, '\\.')} seq 1791012345 \\(makensis not used, zig not used\\) — `));
    const linux = result.files.find((f) => f.kind === 'linux')!;
    expect(result.line).toContain(`${linux.name} ${formatSize(linux.size)}`);
  });

  it('two runs of the same dist and seq give the same archive and install.sh bytes', async () => {
    const { packageRelease } = await load();
    const out2 = path.join(await tmp(), 'downloads');
    const again = await packageRelease({ ...BASE, dist, out: out2, only: ['linux', 'macos'], seq: 1791012345, signingKey: key.file, packagingDir: await fixturePackaging(), now: NOW + 3_600_000 });
    expect(again.files).toEqual(result.files);
    for (const name of fs.readdirSync(out)) expect(fs.readFileSync(path.join(out2, name)).equals(fs.readFileSync(path.join(out, name))), name).toBe(true);
  }, 120_000);
});

describe('scripts/package.mjs — runs', () => {
  it('without --signing-key: no latest.json.sig, and the payloads say channel "release"; seq = now in seconds', async () => {
    const { packageRelease } = await load();
    const out = path.join(await tmp(), 'downloads');
    const r = await packageRelease({ ...BASE, dist: await fakeDist(), out, only: ['linux'], packagingDir: await fixturePackaging(), now: NOW });
    expect(r.seq).toBe(Math.floor(NOW / 1000));
    expect(fs.readdirSync(out).sort()).toEqual([`halugraph-${r.release}-linux.tar.gz`, 'latest.json']);
    expect(JSON.parse(tarFile(path.join(out, `halugraph-${r.release}-linux.tar.gz`), 'desktop/release.json')).channel).toBe('release');
    // --only linux: install.sh needs both archives, so it is left out (and the manifest does not name it)
    expect(JSON.parse(fs.readFileSync(path.join(out, 'latest.json'), 'utf8')).files.map((f: { kind: string }) => f.kind)).toEqual(['linux']);
  }, 120_000);

  it('a dirty build is refused without --allow-dirty; --release-name names the files, release.json and the manifest', async () => {
    const { packageRelease } = await load();
    const dist = await fakeDist({ dirty: true });
    const out = path.join(await tmp(), 'downloads');
    const err = await packageRelease({ ...BASE, allowDirty: false, dist, out, only: ['linux'], packagingDir: await fixturePackaging(), now: NOW }).catch((e: Error) => e.message);
    expect(err).toMatch(/build-info\.json says dirty: true .*--allow-dirty/);
    expect(fs.existsSync(out)).toBe(false);
    const r = await packageRelease({ ...BASE, dist, out, only: ['linux', 'macos'], releaseName: `${VERSION}-second`, seq: 9, packagingDir: await fixturePackaging(), now: NOW });
    expect(r.release).toBe(`${VERSION}-second`);
    expect(fs.existsSync(path.join(out, `halugraph-${VERSION}-second-linux.tar.gz`))).toBe(true);
    expect(JSON.parse(tarFile(path.join(out, `halugraph-${VERSION}-second-linux.tar.gz`), 'desktop/release.json'))).toEqual({ release: `${VERSION}-second`, seq: 9, channel: 'release' });
    expect(JSON.parse(fs.readFileSync(path.join(out, 'latest.json'), 'utf8')).release).toBe(`${VERSION}-second`);
    const bad = await packageRelease({ ...BASE, dist, out, only: ['linux'], releaseName: 'other-name', packagingDir: await fixturePackaging() }).catch((e: Error) => e.message);
    expect(bad).toContain(`does not start with the version ${VERSION}-`);
  }, 120_000);

  it('inputs: a dist without cli.mjs, without the UI or with an incomplete PTY set is refused, naming what is missing', async () => {
    const { packageRelease } = await load();
    const packagingDir = await fixturePackaging();
    const noCli = await fakeDist();
    await fsp.rm(path.join(noCli, 'server', 'cli.mjs'));
    expect(await packageRelease({ ...BASE, dist: noCli, out: path.join(await tmp(), 'o'), only: ['linux'], packagingDir }).catch((e: Error) => e.message)).toMatch(/server\/cli\.mjs.*npm run build/);
    const noPty = await fakeDist();
    await fsp.rm(path.join(noPty, 'server', 'node_modules', '@lydell', 'node-pty-win32-arm64'), { recursive: true });
    expect(await packageRelease({ ...BASE, dist: noPty, out: path.join(await tmp(), 'o'), only: ['linux'], packagingDir }).catch((e: Error) => e.message)).toMatch(/node-pty-win32-arm64 is missing/);
  }, 120_000);

  it('a non-ASCII path in the payload is refused, naming it', async () => {
    const { packageRelease } = await load();
    const dist = await fakeDist({ extra: { 'ui/assets/café.js': 'x\n' } });
    const out = path.join(await tmp(), 'downloads');
    const err = await packageRelease({ ...BASE, dist, out, only: ['linux'], packagingDir: await fixturePackaging() }).catch((e: Error) => e.message);
    expect(err).toContain('dist/ui/assets/café.js is not ASCII');
    expect(fs.existsSync(out)).toBe(false);
  }, 120_000);

  it('a symbolic link in a copied tree is refused (a payload holds no links)', async () => {
    const { packageRelease } = await load();
    const dist = await fakeDist();
    await fsp.symlink('index.html', path.join(dist, 'ui', 'link.html'));
    const err = await packageRelease({ ...BASE, dist, out: path.join(await tmp(), 'o'), only: ['linux'], packagingDir: await fixturePackaging() }).catch((e: Error) => e.message);
    expect(err).toMatch(/dist\/ui\/link\.html is a symbolic link/);
  }, 120_000);

  it('a desktop source with a placeholder that has no value stops the build, naming the file and the placeholder', async () => {
    const { packageRelease } = await load();
    const packagingDir = await fixturePackaging();
    await put(path.join(packagingDir, 'posix', 'uninstall.sh'), '#!/bin/sh\nx=@@TEXT_noSuchText@@\n');
    const err = await packageRelease({ ...BASE, dist: await fakeDist(), out: path.join(await tmp(), 'o'), only: ['linux'], packagingDir }).catch((e: Error) => e.message);
    expect(err).toContain('posix/uninstall.sh');
    expect(err).toContain('@@TEXT_noSuchText@@');
  }, 120_000);

  it('install.sh that fails sh -n stops the build', async () => {
    const { packageRelease } = await load();
    const packagingDir = await fixturePackaging({ installSh: '#!/bin/sh\nmain() {\n  if then\n}\nmain "$@"\n' });
    const err = await packageRelease({ ...BASE, dist: await fakeDist(), out: path.join(await tmp(), 'o'), only: ['linux', 'macos'], packagingDir }).catch((e: Error) => e.message);
    expect(err).toMatch(/install\.sh does not pass sh -n/);
  }, 120_000);

  it('budgets: an oversized payload fails naming the file and both sizes, and the earlier set in --out survives', async () => {
    const { packageRelease } = await load();
    const packagingDir = await fixturePackaging();
    const out = path.join(await tmp(), 'downloads');
    const first = await packageRelease({ ...BASE, dist: await fakeDist(), out, only: ['linux'], seq: 1, packagingDir });
    const before = fs.readdirSync(out).sort();
    const rng = makeRng(20261003);
    const noise = Buffer.alloc(PACKAGE_BUDGETS.linux + 200_000);
    for (let i = 0; i < noise.length; i++) noise[i] = rng.int(256);
    const big = await fakeDist({ extra: { 'ui/assets/big.bin': noise } });
    const err = await packageRelease({ ...BASE, dist: big, out, only: ['linux'], seq: 2, packagingDir }).catch((e: Error) => e.message);
    expect(err, 'seed 20261003').toMatch(new RegExp(`halugraph-${first.release}-linux\\.tar\\.gz is \\d+ bytes, over its budget of ${PACKAGE_BUDGETS.linux} bytes`));
    expect(fs.readdirSync(out).sort()).toEqual(before);
    expect(JSON.parse(fs.readFileSync(path.join(out, 'latest.json'), 'utf8')).seq).toBe(1);
    expect(fs.readdirSync(path.dirname(out)).filter((n) => n !== 'downloads')).toEqual([]); // no partial set left
  }, 180_000);

  it('a folder named <out>.partial that is not this run’s is never touched (S-SEC-9): the run builds in a fresh folder of its own', async () => {
    const { packageRelease } = await load();
    const packagingDir = await fixturePackaging();
    const parent = await tmp();
    const out = path.join(parent, 'o');
    await put(path.join(`${out}.partial`, 'my-notes', 'todo.txt'), 'mine\n');
    await put(path.join(`${out}.old-${process.pid}`, 'keep.txt'), 'mine too\n');
    const r = await packageRelease({ ...BASE, dist: await fakeDist(), out, only: ['linux'], seq: 5, packagingDir });
    expect(fs.readFileSync(path.join(`${out}.partial`, 'my-notes', 'todo.txt'), 'utf8')).toBe('mine\n');
    expect(fs.readFileSync(path.join(`${out}.old-${process.pid}`, 'keep.txt'), 'utf8')).toBe('mine too\n');
    expect(fs.readdirSync(out).sort()).toEqual([`halugraph-${r.release}-linux.tar.gz`, 'latest.json']);
    // and a second run (replacing the set) leaves the same two folders and nothing else
    await packageRelease({ ...BASE, dist: await fakeDist(), out, only: ['linux'], seq: 6, packagingDir });
    expect(fs.readdirSync(parent).sort()).toEqual(['o', 'o.old-' + process.pid, 'o.partial'].sort());
  }, 180_000);

  it('--out is replaced only when it is empty or a set this script wrote: any other folder is refused and left as it was', async () => {
    const { packageRelease } = await load();
    const packagingDir = await fixturePackaging();
    const dist = await fakeDist();
    const foreign = await tmp('hlg-pkg-foreign-');
    await put(path.join(foreign, 'notes.txt'), 'mine\n');
    await put(path.join(foreign, 'latest.json'), '{}\n');
    const err = await packageRelease({ ...BASE, dist, out: foreign, only: ['linux'], packagingDir }).catch((e: Error) => e.message);
    expect(err).toContain(`${foreign} exists and is not a downloads folder of this script`);
    expect(fs.readdirSync(foreign).sort()).toEqual(['latest.json', 'notes.txt']);
    const withFolder = await tmp('hlg-pkg-foreign-');
    await fsp.mkdir(path.join(withFolder, 'sub'));
    await put(path.join(withFolder, 'latest.json'), '{}\n');
    expect(await packageRelease({ ...BASE, dist, out: withFolder, only: ['linux'], packagingDir }).catch((e: Error) => e.message)).toMatch(/not a downloads folder/);
    expect(fs.existsSync(path.join(withFolder, 'sub'))).toBe(true);
    const empty = await tmp('hlg-pkg-empty-out-');
    const r = await packageRelease({ ...BASE, dist, out: empty, only: ['linux'], packagingDir });
    expect(fs.readdirSync(empty).sort()).toEqual([`halugraph-${r.release}-linux.tar.gz`, 'latest.json']);
  }, 120_000);

  it('a --signing-key that is a release key (in RELEASE_KEYS) or not an unencrypted ed25519 key is refused', async () => {
    const { packageRelease } = await load();
    const packagingDir = await fixturePackaging();
    const dist = await fakeDist();
    const bad = path.join(await tmp(), 'bad.key');
    await put(bad, 'not a key\n');
    expect(await packageRelease({ ...BASE, dist, out: path.join(await tmp(), 'o'), only: ['linux'], signingKey: bad, packagingDir }).catch((e: Error) => e.message)).toMatch(
      /--signing-key .* is not an unencrypted ed25519 key/,
    );
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    const enc = path.join(await tmp(), 'enc.key');
    await put(enc, privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'x' }) as string);
    expect(await packageRelease({ ...BASE, dist, out: path.join(await tmp(), 'o'), only: ['linux'], signingKey: enc, packagingDir }).catch((e: Error) => e.message)).toMatch(
      /not an unencrypted ed25519 key.*npm run sign-release/,
    );
  }, 120_000);

  it('releaseKeyRefusal: a test key must not be a release key (those sign only through npm run sign-release)', async () => {
    const { releaseKeyRefusal } = await load();
    const key = await testKey();
    expect(releaseKeyRefusal(key.id, RELEASE_KEYS)).toBeNull();
    expect(releaseKeyRefusal(key.id, [{ id: key.id, publicKey: key.publicKey }])).toMatch(/is a release key \(RELEASE_KEYS\).*npm run sign-release/);
  });
});

// ---- the Windows parts (zig, makensis) ----------------------------------------------------------------------------

describe('scripts/package.mjs — halugraph.exe and the installer', () => {
  it.skipIf(!ZIG_OK)(`inspectPe and launcherProblems on a zig-built launcher: x86-64, GUI subsystem, system DLLs only, RT_MANIFEST with Common-Controls 6.0.0.0 and asInvoker, the icon group; two builds equal${zigSkip}`, async () => {
    const { buildLauncher, inspectPe, launcherProblems } = await load();
    const packagingDir = await fixturePackaging();
    const zig = process.env.HALUGRAPH_ZIG || 'zig';
    const exe = await buildLauncher({ packagingDir, zig, work: await tmp('hlg-pkg-zig-') });
    const pe = inspectPe(exe);
    expect(pe.machine).toBe(0x8664);
    expect(pe.subsystem).toBe(2);
    expect(pe.imports.map((d) => d.toUpperCase())).toContain('COMCTL32.DLL');
    expect(pe.manifest).toContain('Microsoft.Windows.Common-Controls');
    expect(pe.manifest).toContain('6.0.0.0');
    expect(pe.manifest).toContain('asInvoker');
    expect(pe.iconGroups).toBe(1);
    expect(launcherProblems(exe)).toEqual([]);
    expect(exe.length).toBeLessThanOrEqual(PACKAGE_BUDGETS.launcher);
    // zig 0.17.0 writes a fixed TimeDateStamp: two builds are byte-identical
    const again = await buildLauncher({ packagingDir, zig, work: await tmp('hlg-pkg-zig-') });
    expect(again.equals(exe)).toBe(true);
  }, 180_000);

  it.skipIf(!ZIG_OK)(`launcherProblems: no manifest, a console subsystem, over budget, not a PE${zigSkip}`, async () => {
    const { buildLauncher, launcherProblems } = await load();
    const packagingDir = await fixturePackaging();
    await put(path.join(packagingDir, 'windows', 'launcher.rc'), '#include <windows.h>\n1 ICON "halugraph.ico"\n');
    const exe = await buildLauncher({ packagingDir, zig: process.env.HALUGRAPH_ZIG || 'zig', work: await tmp('hlg-pkg-zig-') });
    expect(launcherProblems(exe)).toEqual(['halugraph.exe has no RT_MANIFEST resource (the Common-Controls 6.0 dependency, spec §14.3)']);
    const pe = Buffer.from(exe);
    pe.writeUInt16LE(3, pe.readUInt32LE(0x3c) + 24 + 68); // the console subsystem
    expect(launcherProblems(pe)).toContain('halugraph.exe is not a GUI program (subsystem 3)');
    expect(launcherProblems(Buffer.concat([exe, Buffer.alloc(PACKAGE_BUDGETS.launcher)]))).toContainEqual(expect.stringMatching(/over its budget of 131072 bytes/));
    expect(launcherProblems(Buffer.from('MZ not a PE'))).toEqual([expect.stringMatching(/not a Windows program/)]);
  }, 180_000);

  it('launcherProblems: an import outside the Windows system DLLs is named (a synthetic PE)', async () => {
    const { launcherProblems, inspectPe } = await load();
    const pe = syntheticPe(['KERNEL32.dll', 'api-ms-win-crt-runtime-l1-1-0.dll', 'libstdc++-6.dll']);
    expect(inspectPe(pe).imports).toEqual(['KERNEL32.dll', 'api-ms-win-crt-runtime-l1-1-0.dll', 'libstdc++-6.dll']);
    expect(launcherProblems(pe)).toContain('halugraph.exe imports libstdc++-6.dll, which is not a Windows system DLL');
  });

  it.skipIf(!WINDOWS_TOOLS)(
    `the whole set with zig and makensis: halugraph-<R>-windows-setup.exe and the Windows archive (bin/halugraph.cmd, the win32 PTY with conpty/, desktop/halugraph.exe, .ico, .cmd, halugraph)${zigSkip}${nsisSkip}`,
    async () => {
      const { packageRelease, inspectPe } = await load();
      const out = path.join(await tmp(), 'downloads');
      const key = await testKey();
      const r = await packageRelease({ ...BASE, dist: await fakeDist(), out, seq: 3, signingKey: key.file, packagingDir: await fixturePackaging() });
      expect(r.files.map((f) => f.kind)).toEqual(['windows-setup', 'windows', 'macos', 'linux', 'install-sh']);
      expect(fs.readdirSync(out).sort()).toEqual([...r.files.map((f) => f.name), 'latest.json', 'latest.json.sig'].sort());
      const setup = fs.readFileSync(path.join(out, `halugraph-${r.release}-windows-setup.exe`));
      expect(inspectPe(setup).machine).toBe(0x14c); // NSIS stubs are x86
      expect(setup.length).toBeLessThanOrEqual(PACKAGE_BUDGETS['windows-setup']);
      const win = path.join(out, `halugraph-${r.release}-windows.tar.gz`);
      const names = listTar(win).map((e) => e.name);
      for (const must of [
        'bin/halugraph.js',
        'bin/halugraph.cmd',
        'desktop/halugraph.exe',
        'desktop/halugraph.ico',
        'desktop/halugraph.cmd',
        'desktop/halugraph',
        'dist/server/node_modules/@lydell/node-pty-win32-x64/prebuilds/win32-x64/conpty/conpty.dll',
        'dist/server/node_modules/@lydell/node-pty-win32-arm64/prebuilds/win32-arm64/pty.node',
      ])
        expect(names, must).toContain(must);
      expect(names.filter((n) => /node-pty-(darwin|linux)/.test(n))).toEqual([]);
      expect(tarFile(win, 'desktop/halugraph.cmd')).toBe('@echo off\r\nsetlocal\r\nnode "%~dp0..\\x.js" %* & exit /b\r\n');
      expect(inspectPe(Buffer.from(spawnSync('tar', ['-xzOf', win, 'desktop/halugraph.exe']).stdout)).subsystem).toBe(2);
      expect(r.line).toMatch(/\(makensis 3\.\d+, zig 0\.17\.0\)/);
    },
    240_000,
  );
});

// ---- the CLI against the real packaging/ ---------------------------------------------------------------------------

describe('scripts/package.mjs — the CLI with the real packaging/ sources', () => {
  const windowsMissing = ['packaging/windows/launcher.c', 'packaging/windows/installer.nsi', 'packaging/windows/halugraph.cmd', 'packaging/windows/halugraph'].find((f) => !fs.existsSync(path.join(REPO, f))) ?? null;
  const why = windowsMissing ? ` — skipped: ${windowsMissing} (WP6) is not there yet` : `${zigSkip}${nsisSkip}`;
  it.skipIf(windowsMissing !== null || !WINDOWS_TOOLS)(`the Windows set from the real packaging/windows: halugraph.exe passes launcherProblems, the installer compiles within budget${why}`, async () => {
    const { packageRelease, launcherProblems } = await load();
    const out = path.join(await tmp(), 'downloads');
    const r = await packageRelease({ ...BASE, toolchain: undefined, dist: await fakeDist(), out, only: ['windows'], seq: 11, signingKey: (await testKey()).file });
    expect(r.files.map((f) => f.kind)).toEqual(['windows-setup', 'windows']);
    const exe = Buffer.from(spawnSync('tar', ['-xzOf', path.join(out, `halugraph-${r.release}-windows.tar.gz`), 'desktop/halugraph.exe']).stdout);
    expect(launcherProblems(exe)).toEqual([]);
    for (const f of r.files) expect(f.size, f.name).toBeLessThanOrEqual(PACKAGE_BUDGETS[f.kind as keyof typeof PACKAGE_BUDGETS]);
  }, 300_000);

  const missing = realPackagingMissing();
  it.skipIf(missing !== null)(
    `npm run package -- --dist <fake> --out <tmp> --allow-dirty --only linux,macos --seq 5 --signing-key <test key>${missing ? ` — skipped: ${missing} (WP7) is not there yet` : ''}`,
    async () => {
      const dist = await fakeDist();
      const out = path.join(await tmp(), 'downloads');
      const key = await testKey();
      const child = spawnNodeWatched([SCRIPT, '--dist', dist, '--out', out, '--allow-dirty', '--only', 'linux,macos', '--seq', '5', '--signing-key', key.file], { cwd: REPO });
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', (d) => (stdout += d));
      child.stderr!.on('data', (d) => (stderr += d));
      const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
      expect(code, stderr).toBe(0);
      expect(stdout).toMatch(/^package: \S+ seq 5 \(makensis not used, zig not used\) — /m);
      expect(spawnSync('sh', ['-n', path.join(out, 'install.sh')]).status).toBe(0);
      const m = parseManifest(fs.readFileSync(path.join(out, 'latest.json')), { need: ['linux', 'macos', 'install-sh'] });
      expect(m.ok).toBe(true);
    },
    180_000,
  );
});
