#!/usr/bin/env node
/**
 * `npm run package` (spec §14.1, §14.8, §14.9; installers): the desktop packages of a release, made from a built
 * `dist/` on the development machine — never on ornio — into `dist/downloads/`:
 *
 *   halugraph-<R>-windows-setup.exe   the NSIS installer (makensis) with the Windows payload
 *   halugraph-<R>-windows.tar.gz      the Windows payload, for the updater
 *   halugraph-<R>-macos.tar.gz        the macOS payload
 *   halugraph-<R>-linux.tar.gz        the Linux payload
 *   install.sh                        the one-liner's script, rendered with both archives' names, sizes and SHA-256
 *   latest.json                       the manifest (unsigned: `npm run sign-release` adds latest.json.sig)
 *   latest.json.sig                   only with --signing-key <unencrypted test key> (tests, wip builds)
 *
 * usage: npm run package -- [--dist <dir>] [--out <dir>] [--allow-dirty] [--signing-key <test key>]
 *                           [--release-name <R>] [--seq <n>] [--only windows,macos,linux]
 *
 * A payload (spec §14.1) is an allow list of the checkout's and `dist/`'s files — `bin/halugraph.js`,
 * `dist/server/cli.mjs`, this OS's two PTY prebuilds, `dist/ui/`, `templates/project/` … — plus `package.json`,
 * `LICENSE`, `THIRD_PARTY_NOTICES.txt` and `desktop/` (this OS's launchers, icons and templates from `packaging/`,
 * rendered with `renderTemplate`; `desktop/release.json` with `seq` and `channel`). The archives are made by GNU tar
 * (`--sort=name --format=pax --mtime=@<commit time> --owner=0 --group=0 --numeric-owner`, modes 0755 / 0644) piped
 * through `gzip -n -9`: the same `dist/` and `seq` give the same bytes. `halugraph.exe` is built with zig at the
 * version `packaging/toolchain.json` pins, the installer with makensis; neither is ever downloaded (a missing one
 * stops the build and names where it comes from; `--only macos,linux` needs neither). Every file is held to its
 * budget (`PACKAGE_BUDGETS`), and the output folder is replaced as a whole (a fresh `<out>.partial-<random>`, then
 * renamed), so a failed run leaves the earlier set in place.
 *
 * The rules and texts come from `src/shared/desktop.ts` (Node ≥ 22.18 strips its types; older Node gets it through
 * esbuild). Tests: scripts/package.test.ts (a fake dist/ and a fixture packaging/ folder through the API below).
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from 'node:crypto';
import { accessSync, constants, createWriteStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RT as PE_RT, isSystemDll, manifestOf, readPe } from '../packaging/windows/pe.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** A TypeScript module of src/shared: Node's type stripping (22.18+), else an esbuild bundle (no new dependency). */
export async function importShared(rel) {
  const file = join(REPO, ...rel.split('/'));
  try {
    return await import(pathToFileURL(file).href);
  } catch (err) {
    if (!/ERR_UNKNOWN_FILE_EXTENSION|ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING|ERR_NO_TYPESCRIPT/.test(String(err?.code))) throw err;
    const { build } = await import('esbuild');
    const r = await build({ entryPoints: [file], bundle: true, format: 'esm', platform: 'neutral', write: false, logLevel: 'silent' });
    return import(`data:text/javascript;base64,${Buffer.from(r.outputFiles[0].text).toString('base64')}`);
  }
}

const D = await importShared('src/shared/desktop.ts');
const { RELEASE_KEYS } = await importShared('src/shared/releaseKeys.ts');

export const USAGE =
  'usage: npm run package -- [--dist <dir>] [--out <dir>] [--allow-dirty] [--signing-key <test key>] [--release-name <R>] [--seq <n>] [--only windows,macos,linux]';

/** The three payloads, in the manifest's order. */
export const PAYLOAD_OSES = ['windows', 'macos', 'linux'];
const PTY_OS = { windows: 'win32', macos: 'darwin', linux: 'linux' };
export const DEFAULT_TOOLCHAIN_FILE = join(REPO, 'packaging', 'toolchain.json');
/** The lowest GNU tar with `--sort=name`. */
const GNU_TAR_MIN = [1, 28];

export class UsageError extends Error {}

// ---------------------------------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------------------------------

/** The CLI's flags (spec §14.9 step 1) → `packageRelease` options. Throws `UsageError`. */
export function parsePackageArgs(argv) {
  const o = { dist: join(REPO, 'dist'), allowDirty: false };
  const value = (i, flag) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new UsageError(`${flag} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dist') o.dist = resolve(value(i++, a));
    else if (a === '--out') o.out = resolve(value(i++, a));
    else if (a === '--signing-key') o.signingKey = resolve(value(i++, a));
    else if (a === '--allow-dirty') o.allowDirty = true;
    else if (a === '--release-name') {
      const r = value(i++, a);
      if (!D.RELEASE_NAME_RE.test(r)) throw new UsageError(`--release-name ${JSON.stringify(r)} is not a release name (letters, digits, . + -; not starting with . or -)`);
      o.releaseName = r;
    } else if (a === '--seq') {
      const s = value(i++, a);
      const n = Number(s);
      if (!/^[1-9][0-9]*$/.test(s) || !Number.isSafeInteger(n)) throw new UsageError(`--seq ${JSON.stringify(s)} is not an integer from 1 to 2^53 − 1`);
      o.seq = n;
    } else if (a === '--only') {
      const list = (argv[i + 1] ?? '').split(',').filter(Boolean);
      i++;
      const bad = list.find((x) => !PAYLOAD_OSES.includes(x));
      if (list.length === 0 || bad !== undefined) throw new UsageError(`--only takes windows, macos and linux, separated by commas${bad !== undefined ? ` (not ${bad})` : ''}`);
      o.only = [...new Set(list)];
    } else throw new UsageError(`unknown option ${a}`);
  }
  return o;
}

// ---------------------------------------------------------------------------------------------------
// Small rules
// ---------------------------------------------------------------------------------------------------

/** Payload paths that break spec §14.1 Names: not ASCII, or 200 characters or longer. */
export function pathProblems(paths) {
  const out = [];
  for (const p of paths) {
    if (!/^[\x20-\x7e]*$/.test(p)) out.push(`${p} is not ASCII (spec §14.1 Names)`);
    else if (p.length >= 200) out.push(`${p} is 200 characters or longer (spec §14.1 Names)`);
  }
  return out;
}

/** null when `tar --version`'s text is GNU tar 1.28 or newer (`--sort=name`), else the problem. */
export function gnuTarProblem(versionText) {
  const first = String(versionText ?? '').split('\n')[0].trim();
  const m = /GNU tar\)?\s+(\d+)\.(\d+)/.exec(first);
  const ok = m && (Number(m[1]) > GNU_TAR_MIN[0] || (Number(m[1]) === GNU_TAR_MIN[0] && Number(m[2]) >= GNU_TAR_MIN[1]));
  return ok ? null : `GNU tar ${GNU_TAR_MIN.join('.')} or newer is needed for reproducible archives (--sort=name) (found: ${first || 'none'})`;
}

/** `{kind, name, size}` over their budgets (spec §14.1; `launcher` = halugraph.exe): one sentence each. */
export function budgetProblems(files) {
  return files
    .filter((f) => D.PACKAGE_BUDGETS[f.kind] !== undefined && f.size > D.PACKAGE_BUDGETS[f.kind])
    .map((f) => `${f.name} is ${f.size} bytes, over its budget of ${D.PACKAGE_BUDGETS[f.kind]} bytes (spec §14.1)`);
}

/** A test key must not be one of the release keys: those sign only through `npm run sign-release` (spec §14.9). */
export function releaseKeyRefusal(keyId, releaseKeys = RELEASE_KEYS) {
  return releaseKeys.some((k) => k.id === keyId)
    ? `the --signing-key ${keyId} is a release key (RELEASE_KEYS): release manifests are signed only by npm run sign-release, at a terminal (spec §14.9)`
    : null;
}

/** Compare dotted version strings numerically (`3.10` > `3.8`). */
function versionAtLeast(found, min) {
  const a = String(found).split('.').map(Number);
  const b = String(min).split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    if (x !== y) return x > y;
  }
  return true;
}

/** Code-unit order (never localeCompare: the result must not depend on the machine's locale). */
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** Version order: numeric parts numerically. */
function byVersion(a, b) {
  const pa = String(a).split(/[.+-]/);
  const pb = String(b).split(/[.+-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '';
    const y = pb[i] ?? '';
    if (x === y) continue;
    if (/^\d+$/.test(x) && /^\d+$/.test(y)) return Number(x) - Number(y);
    return byText(x, y);
  }
  return 0;
}

// ---------------------------------------------------------------------------------------------------
// THIRD_PARTY_NOTICES.txt
// ---------------------------------------------------------------------------------------------------

const LICENSE_FILE_RE = /^(licen[cs]e|notice|copying)([.\-_].*)?$/i;

/**
 * `THIRD_PARTY_NOTICES.txt` (spec §14.9 step 4): one section per non-dev package of `package-lock.json` (`lock`)
 * that has a license file — `licenseFiles(lockPath)` gives `[{name, text}]` — sorted by name (then version); the
 * packages without one are listed at the end with the license their package declares. LF line ends.
 */
export function thirdPartyNotices(lock, licenseFiles, version) {
  const packages = Object.entries(lock?.packages ?? {})
    .filter(([key, entry]) => key.includes('node_modules/') && !entry?.dev && !entry?.link)
    .map(([key, entry]) => ({ key, name: entry.name ?? key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length), version: entry.version ?? '', license: entry.license ?? 'no license declared' }))
    .sort((a, b) => byText(a.name, b.name) || byVersion(a.version, b.version));
  const lf = (t) => `${String(t).replace(/\r\n?/g, '\n').replace(/\s+$/, '')}\n`;
  const parts = [
    `THIRD_PARTY_NOTICES.txt — halugraph ${version}\n`,
    'halugraph itself is MIT-licensed (LICENSE). It bundles the open-source packages below; each section is one\npackage with the license file(s) it ships, sorted by name.\n',
  ];
  const without = [];
  for (const p of packages) {
    const files = [...licenseFiles(p.key)].sort((a, b) => byText(a.name.toUpperCase().startsWith('NOTICE') ? `~${a.name}` : a.name, b.name.toUpperCase().startsWith('NOTICE') ? `~${b.name}` : b.name));
    if (files.length === 0) {
      without.push(`  ${p.name} ${p.version} (${p.license})`);
      continue;
    }
    parts.push(`== ${p.name} ${p.version} (${p.license}) ==\n`);
    for (const f of files) parts.push(`--- ${f.name} ---\n${lf(f.text)}`);
  }
  if (without.length) parts.push(`Packages without a license file of their own (the license their package declares):\n${without.join('\n')}\n`);
  return parts.join('\n');
}

/** `licenseFiles` for `thirdPartyNotices`: the first of `roots` that has the package's folder with license files. */
function licenseFilesFrom(roots) {
  return (lockPath) => {
    for (const root of roots) {
      const dir = join(root, ...lockPath.split('/'));
      let names;
      try {
        names = statSync(dir).isDirectory() ? readdirSync(dir) : [];
      } catch {
        continue;
      }
      const files = names.filter((n) => LICENSE_FILE_RE.test(n)).filter((n) => statSync(join(dir, n)).isFile());
      if (files.length) return files.map((name) => ({ name, text: readFileSync(join(dir, name), 'utf8') }));
    }
    return [];
  };
}

// ---------------------------------------------------------------------------------------------------
// Templates (spec §14.9 Templates)
// ---------------------------------------------------------------------------------------------------

/** `TEXT_<key>` = `shQuote(<text>)` for every `DESKTOP_TEXT` text, unfilled (the scripts fill `<B>`, `<P>` …). */
function shTextValues() {
  return Object.fromEntries(Object.entries(D.DESKTOP_TEXT).map(([k, v]) => [`TEXT_${k}`, D.shQuote(v)]));
}

const ROW_IDS = ['node', 'git', 'python', 'agent'];
const depMinimum = (id) => D.DESKTOP_DEPENDENCIES.find((d) => d.id === id).minimum;

/**
 * The values of `packaging/posix/install.sh`'s placeholders (spec §14.9 Templates), each `shQuote`d: the release, the
 * origin, both archives' name / size / SHA-256, the minimums, every `DESKTOP_TEXT` text (`TEXT_<key>`), and the
 * report rows (`ROW_<id>_LABEL`, `ROW_<id>_MISSING_<os>`, `ROW_<id>_OLD_<os>` with `<found>` left for install.sh).
 * Also `MACOS_PREVIEW` (`'1'` while macOS is a preview, else `''`; `macosPreview` overrides `MACOS_PREVIEW` — tests only).
 */
export function installShValues({ release, origin, linux, macos, macosPreview }) {
  const q = D.shQuote;
  const v = {
    RELEASE: q(release),
    ORIGIN: q(origin),
    LINUX_NAME: q(linux.name),
    LINUX_SIZE: q(String(linux.size)),
    LINUX_SHA256: q(linux.sha256),
    MACOS_NAME: q(macos.name),
    MACOS_SIZE: q(String(macos.size)),
    MACOS_SHA256: q(macos.sha256),
    NODE_MIN: q(depMinimum('node')),
    PYTHON_MIN: q(depMinimum('python')),
    MACOS_PREVIEW: q((macosPreview ?? D.MACOS_PREVIEW) ? '1' : ''),
    ...shTextValues(),
  };
  for (const id of ROW_IDS) {
    v[`ROW_${id}_LABEL`] = q(D.dependencyRow(id, 'linux', { status: 'ok' }).label);
    for (const os of ['linux', 'macos']) {
      v[`ROW_${id}_MISSING_${os}`] = q(D.reportDetail(D.dependencyRow(id, os, { status: 'missing' })));
      if (id === 'node' || id === 'python') v[`ROW_${id}_OLD_${os}`] = q(D.reportDetail(D.dependencyRow(id, os, { status: 'old', found: '<found>' })));
    }
  }
  return v;
}

/** `install.sh` from its template (`renderInstallSh`, spec §14.9): every placeholder filled but the install-time ones. */
export function renderInstallSh(template, info) {
  return D.renderTemplate(template, installShValues(info), D.INSTALL_TIME_PLACEHOLDERS);
}

/**
 * The payload's `desktop/` sources (spec §14.9 step 4) in `packaging/`: [source, name in desktop/, how it is rendered]
 * — `sh`: `TEXT_<key>` filled (shQuote), install-time placeholders kept; `keep`: only install-time placeholders allowed;
 * `verbatim`: copied as it stands (no placeholder allowed).
 */
export const DESKTOP_SOURCES = {
  windows: [
    ['windows/halugraph.cmd', 'halugraph.cmd', 'verbatim'],
    ['windows/halugraph', 'halugraph', 'sh'],
  ],
  linux: [
    ['posix/halugraph', 'halugraph', 'sh'],
    ['posix/uninstall.sh', 'uninstall.sh', 'sh'],
    ['posix/halugraph.desktop.in', 'halugraph.desktop.in', 'keep'],
  ],
  macos: [
    ['posix/halugraph', 'halugraph', 'sh'],
    ['posix/uninstall.sh', 'uninstall.sh', 'sh'],
    ['macos/Info.plist.in', 'Info.plist.in', 'keep'],
    ['macos/app.sh.in', 'app.sh.in', 'sh'],
  ],
};
/** The icons in each payload's `desktop/` (scripts/desktop-icons.mjs names them). */
export const DESKTOP_ICONS = {
  windows: ['halugraph.ico'],
  linux: ['halugraph.svg', 'halugraph-48.png', 'halugraph-128.png', 'halugraph-256.png'],
  macos: ['halugraph.icns'],
};
/** Payload files that are executable whatever the checkout's modes (spec §14.1 Modes). */
const FORCE_EXEC = [/^bin\/halugraph\.js$/, /^desktop\/(halugraph|uninstall\.sh)$/, /\/spawn-helper$/, /^templates\/project\/tools\/cmd\/halugraph-client$/];

function shown(file) {
  const rel = relative(REPO, file);
  return rel && !rel.startsWith('..') ? rel.split(sep).join('/') : file;
}

/** One desktop source rendered for the payload (errors name the file). */
function renderDesktopSource(file, mode) {
  const text = readFileSync(file, 'utf8');
  try {
    if (mode === 'sh') return D.renderTemplate(text, shTextValues(), D.INSTALL_TIME_PLACEHOLDERS);
    if (mode === 'keep') return D.renderTemplate(text, {}, D.INSTALL_TIME_PLACEHOLDERS);
    const m = /@@[A-Za-z0-9_]+@@/.exec(text);
    if (m) throw new Error(`${m[0]} in a file that is copied as it stands`);
    return text;
  } catch (err) {
    throw new Error(`${shown(file)}: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------------------------------
// The manifest (spec §14.8)
// ---------------------------------------------------------------------------------------------------

/** `latest.json`: one line in the key order of spec §14.8, then LF. */
export function manifestText({ seq, release, version, commit, node, files }) {
  return `${JSON.stringify({ schema: D.MANIFEST_SCHEMA, seq, release, version, commit, node, files: files.map(({ kind, name, size, sha256 }) => ({ kind, name, size, sha256 })) })}\n`;
}

// ---------------------------------------------------------------------------------------------------
// halugraph.exe: the PE checks
// ---------------------------------------------------------------------------------------------------

/**
 * What the build checks of a PE file (spec §14.9 step 5): `{machine, subsystem, imports: [dll names], manifest:
 * text | null, iconGroups}`, read by the one PE reader, `packaging/windows/pe.mjs` (`readPe`). Throws "not a Windows
 * program (…)" on anything it cannot read.
 */
export function inspectPe(bytes) {
  let pe;
  try {
    pe = readPe(bytes);
  } catch (err) {
    const why = String(err?.message ?? err).replace(/^not a PE file: /, '');
    throw new Error(`not a Windows program (${err instanceof RangeError ? `truncated: ${why}` : why})`);
  }
  return {
    machine: pe.machine,
    subsystem: pe.subsystem,
    imports: pe.imports.map((i) => i.dll),
    manifest: manifestOf(pe),
    iconGroups: pe.resources.filter((r) => r.type === PE_RT.GROUP_ICON).length,
  };
}

/** The launcher checks of spec §14.9 step 5: x86-64, GUI, system DLLs only, the Common-Controls 6.0 manifest, ≤ 128 KiB. */
export function launcherProblems(bytes) {
  let pe;
  try {
    pe = inspectPe(bytes);
  } catch (err) {
    return [`halugraph.exe is ${err.message}`];
  }
  const out = [];
  if (pe.machine !== 0x8664) out.push(`halugraph.exe is not an x86-64 program (machine 0x${pe.machine.toString(16)})`);
  if (pe.subsystem !== 2) out.push(`halugraph.exe is not a GUI program (subsystem ${pe.subsystem})`);
  for (const dll of pe.imports) if (!isSystemDll(dll)) out.push(`halugraph.exe imports ${dll}, which is not a Windows system DLL`);
  if (pe.manifest === null) out.push('halugraph.exe has no RT_MANIFEST resource (the Common-Controls 6.0 dependency, spec §14.3)');
  else if (!/name="Microsoft\.Windows\.Common-Controls"/.test(pe.manifest) || !/version="6\.0\.0\.0"/.test(pe.manifest))
    out.push("halugraph.exe's manifest does not depend on Microsoft.Windows.Common-Controls 6.0.0.0 (spec §14.3)");
  out.push(...budgetProblems([{ kind: 'launcher', name: 'halugraph.exe', size: bytes.length }]));
  return out;
}

// ---------------------------------------------------------------------------------------------------
// Tools (never downloaded)
// ---------------------------------------------------------------------------------------------------

function run(cmd, args, { env, cwd, timeout = 120_000 } = {}) {
  return new Promise((resolvePromise) => {
    execFile(cmd, args, { env, cwd, timeout, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) =>
      resolvePromise({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), error: err }),
    );
  });
}

/** `name` on `env.PATH` (an executable regular file), or null. */
function which(name, env) {
  for (const dir of String(env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      // not here
    }
  }
  return null;
}

/** `packaging/toolchain.json` (spec §14.9 Tools): `{zig: {version, url, sha256, tarball?}, makensis: {minimum}}`. */
export function readToolchain(file = DEFAULT_TOOLCHAIN_FILE) {
  let t;
  try {
    t = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`${shown(file)} is missing or not JSON (it pins zig and the lowest makensis, spec §14.9): ${err.message}`);
  }
  if (typeof t?.zig?.version !== 'string' || typeof t?.zig?.url !== 'string' || typeof t?.zig?.sha256 !== 'string' || typeof t?.makensis?.minimum !== 'string')
    throw new Error(`${shown(file)} needs zig.version, zig.url, zig.sha256 and makensis.minimum`);
  return t;
}

const WITHOUT_WINDOWS = 'To package without Windows: --only macos,linux';
/** The Windows sources the build itself names (spec §14.9 steps 5 and 7). */
export const WINDOWS_SOURCES = ['windows/launcher.c', 'windows/launcher.rc', 'windows/installer.nsi', 'windows/render.mjs', 'windows/halugraph.cmd', 'windows/halugraph'];

/** zig at the pinned version: `HALUGRAPH_ZIG`, else `zig` on the PATH (spec §14.9 step 2). */
export async function findZig({ env, toolchain }) {
  const pin = toolchain.zig.version;
  const file = env.HALUGRAPH_ZIG ? env.HALUGRAPH_ZIG : which('zig', env);
  let found = 'none';
  if (file) {
    const r = await run(file, ['version'], { env, timeout: 30_000 });
    const version = r.code === 0 ? r.stdout.trim() : null;
    if (version === pin) return { path: file, version };
    found = version ? `zig ${version} at ${file}` : `${file}, which does not run`;
  }
  throw new Error(
    `zig ${pin} is needed to build halugraph.exe (found: ${found}). Get ${toolchain.zig.tarball ?? basename(toolchain.zig.url)} from ${toolchain.zig.url} (SHA-256 ${toolchain.zig.sha256}), unpack it anywhere (no root) and put it on the PATH, or set HALUGRAPH_ZIG. ${WITHOUT_WINDOWS}`,
  );
}

/** makensis at least the pinned minimum: `HALUGRAPH_MAKENSIS`, else the PATH (`NSISDIR` passes through). */
export async function findMakensis({ env, toolchain }) {
  const min = toolchain.makensis.minimum;
  const file = env.HALUGRAPH_MAKENSIS ? env.HALUGRAPH_MAKENSIS : which('makensis', env);
  let found = 'none';
  if (file) {
    const r = await run(file, ['-VERSION'], { env, timeout: 30_000 });
    const m = r.code === 0 ? /(\d+(?:\.\d+)+)/.exec(r.stdout) : null;
    if (m && versionAtLeast(m[1], min)) return { path: file, version: m[1] };
    found = m ? `makensis ${m[1]} at ${file}` : `${file}, which does not run`;
  }
  throw new Error(
    `makensis ${min} or newer is needed to build the Windows installer (found: ${found}). Install it with: sudo apt install nsis — or without root: cd ~/.cache && apt-get download nsis nsis-common && dpkg -x nsis_*.deb nsis && dpkg -x nsis-common_*.deb nsis, then set HALUGRAPH_MAKENSIS=~/.cache/nsis/usr/bin/makensis NSISDIR=~/.cache/nsis/usr/share/nsis. ${WITHOUT_WINDOWS}`,
  );
}

async function checkArchiveTools(env) {
  const tar = await run('tar', ['--version'], { env, timeout: 30_000 });
  const problem = gnuTarProblem(tar.code === 0 ? tar.stdout : '');
  if (problem) throw new Error(problem);
  const gzip = await run('gzip', ['--version'], { env, timeout: 30_000 });
  if (gzip.code !== 0) throw new Error('gzip is needed for the archives (found: none)');
}

// ---------------------------------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------------------------------

/**
 * `requirements.nsh` (spec §14.9 step 7, Templates): rendered by `<packagingDir>/windows/render.mjs`
 * `renderRequirementsNsh({release, origin})` from its `requirements.nsh.in` (the installer's own template).
 */
async function renderRequirements(packagingDir, release) {
  const file = join(packagingDir, 'windows', 'render.mjs');
  if (!existsSync(file)) throw new Error(`${shown(file)} is missing (it renders requirements.nsh, spec §14.9 step 7)`);
  const { renderRequirementsNsh } = await import(pathToFileURL(file).href);
  return renderRequirementsNsh({ release, origin: D.DOWNLOAD_ORIGIN });
}

/**
 * Build `halugraph.exe` (spec §14.9 step 5) in `work`: the files of `<packagingDir>/windows/` with `halugraph.ico`
 * next to them (launcher.rc names it), `zig cc … launcher.c launcher.rc … -o halugraph.exe`. Returns its bytes.
 */
export async function buildLauncher({ packagingDir, zig, work, env = process.env, icons }) {
  await mkdir(work, { recursive: true });
  const src = join(packagingDir, 'windows');
  for (const e of await readdir(src, { withFileTypes: true })) if (e.isFile()) await copyFile(join(src, e.name), join(work, e.name));
  const ico = icons?.['halugraph.ico'] ?? (await loadIcons())['halugraph.ico'];
  await writeFile(join(work, 'halugraph.ico'), ico);
  const args = ['cc', '-target', 'x86_64-windows-gnu', '-Os', '-s', '-municode', '-Wl,--subsystem,windows', 'launcher.c', 'launcher.rc', '-lole32', '-lshell32', '-lcomctl32', '-luuid', '-lversion', '-o', 'halugraph.exe'];
  const r = await run(zig, args, { env, cwd: work, timeout: 300_000 });
  if (r.code !== 0) throw new Error(`zig could not build halugraph.exe: ${(r.stderr || r.stdout).trim().split('\n').slice(0, 20).join('\n')}`);
  return readFile(join(work, 'halugraph.exe'));
}

let iconCache = null;
async function loadIcons() {
  if (!iconCache) {
    const icons = await import(pathToFileURL(join(REPO, 'scripts', 'desktop-icons.mjs')).href);
    iconCache = icons.desktopIconFiles(await icons.loadDesktopIconData());
  }
  return iconCache;
}

/** The payload allow list (spec §14.1): `{from: repo | dist, src, dest, tree?}`, `dest` relative to the payload. */
export function payloadSources(os) {
  const pty = PTY_OS[os];
  const nm = 'server/node_modules/@lydell';
  return [
    { from: 'repo', src: 'bin/halugraph.js', dest: 'bin/halugraph.js' },
    ...(os === 'windows' ? [{ from: 'repo', src: 'bin/halugraph.cmd', dest: 'bin/halugraph.cmd' }] : []),
    { from: 'dist', src: 'server/cli.mjs', dest: 'dist/server/cli.mjs' },
    { from: 'dist', src: `${nm}/node-pty`, dest: `dist/${nm}/node-pty`, tree: true },
    { from: 'dist', src: `${nm}/node-pty-${pty}-x64`, dest: `dist/${nm}/node-pty-${pty}-x64`, tree: true },
    { from: 'dist', src: `${nm}/node-pty-${pty}-arm64`, dest: `dist/${nm}/node-pty-${pty}-arm64`, tree: true },
    { from: 'dist', src: 'ui', dest: 'dist/ui', tree: true },
    { from: 'dist', src: 'build-info.json', dest: 'dist/build-info.json' },
    { from: 'repo', src: 'templates/project', dest: 'templates/project', tree: true },
    { from: 'repo', src: 'LICENSE', dest: 'LICENSE' },
  ];
}

/** Never in a payload, even inside an allowed tree: source maps, Windows debug symbols (spec §14.1). */
const EXCLUDED_FILE_RE = /\.(map|pdb)$/i;

async function putFile(file, bytes, exec) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, bytes);
  await chmod(file, exec ? 0o755 : 0o644);
}

/** Copy `src` (a file or a tree) to `dest` (payload-relative `rel`), refusing links and special files. */
async function copyInto(src, into, rel) {
  let st;
  try {
    st = await lstat(src);
  } catch {
    throw new Error(`${rel} is missing (${shown(src)}) — run npm run build first`);
  }
  if (st.isSymbolicLink()) throw new Error(`${rel} is a symbolic link — a payload holds no links (spec §14.1)`);
  if (st.isDirectory()) {
    for (const name of (await readdir(src)).sort(byText)) await copyInto(join(src, name), into, `${rel}/${name}`);
    return;
  }
  if (!st.isFile()) throw new Error(`${rel} is not a regular file — a payload holds no devices, FIFOs or sockets (spec §14.1)`);
  if (EXCLUDED_FILE_RE.test(rel)) return;
  const exec = (st.mode & 0o111) !== 0 || FORCE_EXEC.some((re) => re.test(rel));
  await putFile(join(into, ...rel.split('/')), await readFile(src), exec);
}

async function walkFiles(dir, prefix = '') {
  const out = [];
  for (const e of (await readdir(dir, { withFileTypes: true })).sort((a, b) => byText(a.name, b.name))) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...(await walkFiles(join(dir, e.name), rel)));
    else out.push(rel);
  }
  return out;
}

/**
 * Stage one payload tree into `into` (spec §14.1, §14.9 step 4): the allow list, `package.json`, `LICENSE`,
 * `THIRD_PARTY_NOTICES.txt` (`notices`), and `desktop/` — `release.json`, the rendered sources of `packagingDir`,
 * the icons, and on Windows `launcher` (halugraph.exe). Returns the payload's file paths; throws on a path that is
 * not ASCII or too long.
 */
export async function stagePayload(os, { repo = REPO, dist, into, release, seq, channel, notices, packagingDir, launcher, icons }) {
  await mkdir(into, { recursive: true });
  for (const s of payloadSources(os)) await copyInto(join(s.from === 'repo' ? repo : dist, ...s.src.split('/')), into, s.dest);
  const version = JSON.parse(readFileSync(join(dist, 'build-info.json'), 'utf8')).version;
  await putFile(join(into, 'package.json'), `${JSON.stringify({ name: 'halugraph', version, type: 'module', private: true, license: 'MIT' }, null, 2)}\n`, false);
  await putFile(join(into, 'THIRD_PARTY_NOTICES.txt'), notices, false);
  const desktop = join(into, 'desktop');
  await putFile(join(desktop, 'release.json'), `${JSON.stringify({ release, seq, channel }, null, 2)}\n`, false);
  for (const [src, name, mode] of DESKTOP_SOURCES[os]) {
    const file = join(packagingDir, ...src.split('/'));
    if (!existsSync(file)) throw new Error(`${shown(file)} is missing (the ${os} payload's desktop/${name}, spec §14.9 step 4)`);
    const text = renderDesktopSource(file, mode);
    if (mode === 'sh') {
      const check = spawnSync('sh', ['-n'], { input: text, encoding: 'utf8' });
      if (check.status !== 0) throw new Error(`${shown(file)} does not pass sh -n after rendering: ${String(check.stderr).trim()}`);
    }
    await putFile(join(desktop, name), text, FORCE_EXEC.some((re) => re.test(`desktop/${name}`)));
  }
  const iconFiles = icons ?? (await loadIcons());
  for (const name of DESKTOP_ICONS[os]) await putFile(join(desktop, name), iconFiles[name], false);
  if (os === 'windows') {
    if (!launcher) throw new Error('the Windows payload needs halugraph.exe');
    await putFile(join(desktop, 'halugraph.exe'), launcher, false);
  }
  const files = await walkFiles(into);
  const problems = pathProblems(files);
  if (problems.length) throw new Error(problems.slice(0, 10).join('; '));
  return files;
}

/** `tar … | gzip -n -9 > file` (spec §14.1): sorted, pax, fixed mtime, owner 0, modes 0755 / 0644. */
async function makeArchive(stage, file, mtime, env) {
  const top = (await readdir(stage)).sort(byText);
  const args = [
    '--sort=name',
    '--format=pax',
    `--mtime=@${mtime}`,
    '--owner=0',
    '--group=0',
    '--numeric-owner',
    '--mode=u=rwX,go=rX',
    '--pax-option=exthdr.name=%d/PaxHeaders/%f,delete=atime,delete=ctime',
    '-cf',
    '-',
    '-C',
    stage,
    '--',
    ...top,
  ];
  const childEnv = { ...env, LC_ALL: 'C' };
  await new Promise((resolvePromise, reject) => {
    const tar = spawn('tar', args, { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    const gzip = spawn('gzip', ['-n', '-9'], { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const sink = createWriteStream(file);
    let errors = '';
    tar.stderr.on('data', (d) => (errors += d));
    gzip.stderr.on('data', (d) => (errors += d));
    tar.stdout.pipe(gzip.stdin);
    gzip.stdout.pipe(sink);
    const codes = {};
    let pending = 3;
    const done = () => {
      if (--pending) return;
      if (codes.tar !== 0 || codes.gzip !== 0) reject(new Error(`tar | gzip failed for ${basename(file)} (tar ${codes.tar}, gzip ${codes.gzip}): ${errors.trim()}`));
      else resolvePromise();
    };
    tar.on('error', reject);
    gzip.on('error', reject);
    tar.on('close', (c) => ((codes.tar = c), done()));
    gzip.on('close', (c) => ((codes.gzip = c), done()));
    sink.on('close', done);
  });
}

/** The commit's time (seconds) for the archives' mtime; null when git does not know it. */
function commitTime(repo, commit) {
  if (!/^[0-9a-f]{7,40}$/.test(String(commit))) return null;
  const r = spawnSync('git', ['-C', repo, 'show', '-s', '--format=%ct', `${commit}^{commit}`], { encoding: 'utf8', timeout: 20_000, windowsHide: true });
  const t = Number(String(r.stdout).trim());
  return r.status === 0 && Number.isSafeInteger(t) && t > 0 ? t : null;
}

/** Load and check `--signing-key`: an unencrypted ed25519 PKCS#8 key that is not a release key. */
function loadTestKey(file) {
  let key;
  try {
    key = createPrivateKey(readFileSync(file));
  } catch {
    key = null;
  }
  if (!key || key.asymmetricKeyType !== 'ed25519')
    throw new Error(`--signing-key ${file} is not an unencrypted ed25519 key (a test key; the release key signs only through npm run sign-release)`);
  const raw = Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url');
  const keyId = D.keyIdOf(raw);
  const refusal = releaseKeyRefusal(keyId);
  if (refusal) throw new Error(refusal);
  return { key, keyId, publicKey: raw };
}

/** Is `dir` a set this script wrote (only files of the downloads, latest.json among them) or empty? */
async function replaceableOut(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return true;
    throw err;
  }
  if (entries.length === 0) return true;
  const ours = (e) => e.isFile() && (/^halugraph-[0-9A-Za-z.+-]+-(windows-setup\.exe|windows\.tar\.gz|macos\.tar\.gz|linux\.tar\.gz)$/.test(e.name) || ['install.sh', 'latest.json', 'latest.json.sig'].includes(e.name));
  return entries.some((e) => e.name === 'latest.json') && entries.every(ours);
}

/**
 * Replace `out` by `partial` as a whole (an earlier set stays until the new one is complete). The earlier set moves
 * aside under a name of this run's own (random), never onto a folder that is there already (S-SEC-9).
 */
async function replaceDir(partial, out) {
  if (!existsSync(out)) {
    await rename(partial, out);
    return;
  }
  const old = `${out}.old-${randomBytes(8).toString('hex')}`;
  await rename(out, old);
  try {
    await rename(partial, out);
  } catch (err) {
    await rename(old, out);
    throw err;
  }
  await rm(old, { recursive: true, force: true });
}

const sha256File = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Make the packages (spec §14.9 steps 1–11). Options: `dist`, `out` (default `<dist>/downloads`), `releaseName`,
 * `seq` (default now in seconds), `only` (default all three), `allowDirty`, `signingKey` (an unencrypted test key:
 * `latest.json.sig` and `channel: "test"`); for tests `repo`, `packagingDir`, `toolchain`, `env`, `now` and `log`.
 * Resolves `{release, seq, out, files: [{kind, name, size, sha256}], line}`.
 */
export async function packageRelease(opts) {
  const repo = opts.repo ?? REPO;
  const dist = resolve(opts.dist ?? join(repo, 'dist'));
  const out = resolve(opts.out ?? join(dist, 'downloads'));
  const only = opts.only ?? PAYLOAD_OSES;
  const oses = PAYLOAD_OSES.filter((o) => only.includes(o));
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const log = opts.log ?? ((line) => console.log(line));
  const packagingDir = opts.packagingDir ?? join(repo, 'packaging');

  // 1. inputs
  let info;
  try {
    info = JSON.parse(readFileSync(join(dist, 'build-info.json'), 'utf8'));
  } catch {
    throw new Error(`${shown(join(dist, 'build-info.json'))} is missing or not JSON — run npm run build first`);
  }
  if (typeof info?.version !== 'string' || typeof info?.commit !== 'string') throw new Error(`${shown(join(dist, 'build-info.json'))} has no version and commit`);
  if (info.dirty !== false && !opts.allowDirty)
    throw new Error(`${shown(join(dist, 'build-info.json'))} says dirty: true — a release is packaged from a clean worktree; for a local try, tests or a wip build pass --allow-dirty`);
  const release = opts.releaseName ?? `${info.version}-${info.commit}`;
  if (!D.RELEASE_NAME_RE.test(release)) throw new Error(`${release} is not a release name (spec §14.8)`);
  if (!release.startsWith(`${info.version}-`)) throw new Error(`the release name ${release} does not start with the version ${info.version}- (spec §14.8)`);
  for (const f of ['server/cli.mjs', 'ui/index.html']) if (!existsSync(join(dist, ...f.split('/')))) throw new Error(`${shown(join(dist, ...f.split('/')))} is missing — run npm run build first`);
  const lock = JSON.parse(readFileSync(join(repo, 'package-lock.json'), 'utf8'));
  const { ptyShipProblems } = await import(pathToFileURL(join(REPO, 'scripts', 'build.mjs')).href);
  const pty = ptyShipProblems(dist, lock);
  if (pty.length) throw new Error(`the PTY packages in ${shown(join(dist, 'server', 'node_modules'))} are incomplete: ${pty.join('; ')} — run npm run build with network access once`);
  const seq = opts.seq ?? Math.floor(now / 1000);
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error(`seq ${seq} is not an integer from 1 to 2^53 − 1`);
  const signer = opts.signingKey ? loadTestKey(opts.signingKey) : null;
  const channel = signer ? 'test' : 'release';
  if (!(await replaceableOut(out))) throw new Error(`${out} exists and is not a downloads folder of this script — choose an empty or new folder for --out`);

  // 2. tools
  await checkArchiveTools(env);
  let zig = null;
  let makensis = null;
  if (oses.includes('windows')) {
    const missing = WINDOWS_SOURCES.filter((f) => !existsSync(join(packagingDir, ...f.split('/'))));
    if (missing.length) throw new Error(`the Windows package needs ${missing.map((f) => shown(join(packagingDir, ...f.split('/')))).join(', ')} — ${WITHOUT_WINDOWS}`);
    const toolchain = opts.toolchain ?? readToolchain(join(packagingDir, 'toolchain.json'));
    zig = await findZig({ env, toolchain });
    makensis = await findMakensis({ env, toolchain });
  }

  // 3.–10.
  const icons = await loadIcons();
  const work = await mkdtemp(join(tmpdir(), 'halugraph-package-'));
  // a fresh folder of this run's own next to <out> (the rename into place stays on one file system): a folder that is
  // there already — an <out>.partial of somebody else's — is never deleted (S-SEC-9)
  await mkdir(dirname(out), { recursive: true });
  const partial = await mkdtemp(`${out}.partial-`);
  const files = [];
  try {
    const notices = thirdPartyNotices(lock, licenseFilesFrom([repo, join(dist, 'server')]), info.version);
    const mtime = commitTime(repo, info.commit) ?? seq;
    let launcher = null;
    if (oses.includes('windows')) {
      launcher = await buildLauncher({ packagingDir, zig: zig.path, work: join(work, 'windows-build'), env, icons });
      const problems = launcherProblems(launcher);
      if (problems.length) throw new Error(problems.join('; '));
    }
    for (const os of oses) {
      const stage = join(work, 'stage', os);
      await stagePayload(os, { repo, dist, into: stage, release, seq, channel, notices, packagingDir, launcher, icons });
      if (os === 'windows') {
        const nsis = join(work, 'windows-build');
        const requirements = join(nsis, 'requirements.nsh');
        await writeFile(requirements, await renderRequirements(packagingDir, release));
        const setup = join(partial, D.packageFileName(release, 'windows-setup'));
        const defines = [`-DHLG_REQUIREMENTS=${requirements}`, `-DHLG_PAYLOAD=${stage}`, `-DHLG_OUTFILE=${setup}`];
        const r = await run(makensis.path, ['-V2', '-INPUTCHARSET', 'UTF8', ...defines, 'installer.nsi'], { env, cwd: nsis, timeout: 600_000 });
        if (r.code !== 0 || !existsSync(setup)) throw new Error(`makensis could not build the installer: ${(r.stderr || r.stdout).trim().split('\n').slice(-20).join('\n')}`);
        files.push({ kind: 'windows-setup', path: setup });
      }
      const archive = join(partial, D.packageFileName(release, os));
      await makeArchive(stage, archive, mtime, env);
      files.push({ kind: os, path: archive });
    }
    const described = async (f) => {
      const bytes = await readFile(f.path);
      return { kind: f.kind, name: basename(f.path), size: bytes.length, sha256: sha256File(bytes) };
    };
    let manifestFiles = await Promise.all(files.map(described));
    if (oses.includes('linux') && oses.includes('macos')) {
      const template = join(packagingDir, 'posix', 'install.sh');
      if (!existsSync(template)) throw new Error(`${shown(template)} is missing (install.sh's template, spec §14.9 step 8)`);
      const pick = (kind) => manifestFiles.find((f) => f.kind === kind);
      let text;
      try {
        text = renderInstallSh(readFileSync(template, 'utf8'), { release, origin: D.DOWNLOAD_ORIGIN, linux: pick('linux'), macos: pick('macos') });
      } catch (err) {
        throw new Error(`${shown(template)}: ${err.message}`);
      }
      const file = join(partial, 'install.sh');
      await putFile(file, text, false);
      const check = spawnSync('sh', ['-n', file], { encoding: 'utf8', env });
      if (check.status !== 0) throw new Error(`install.sh does not pass sh -n: ${String(check.stderr).trim()}`);
      files.push({ kind: 'install-sh', path: file });
      manifestFiles = await Promise.all(files.map(described));
    }
    manifestFiles.sort((a, b) => D.PACKAGE_KINDS.indexOf(a.kind) - D.PACKAGE_KINDS.indexOf(b.kind));
    const over = budgetProblems(manifestFiles);
    if (over.length) throw new Error(over.join('; '));
    const manifest = manifestText({ seq, release, version: info.version, commit: info.commit, node: D.NODE_MIN_MAJOR, files: manifestFiles });
    const parsed = D.parseManifest(manifest, { need: manifestFiles.map((f) => f.kind) });
    if (!parsed.ok) throw new Error(`the manifest does not pass parseManifest: ${parsed.error}`);
    const manifestBytes = Buffer.from(manifest, 'utf8');
    await putFile(join(partial, 'latest.json'), manifestBytes, false);
    if (signer) {
      const signature = sign(null, manifestBytes, signer.key);
      if (!verify(null, manifestBytes, createPublicKey(signer.key), signature)) throw new Error('the test signature does not verify');
      await putFile(join(partial, 'latest.json.sig'), D.formatSignatureLine(signer.keyId, signature), false);
    }
    await replaceDir(partial, out);
    const line = `package: ${release} seq ${seq} (makensis ${makensis?.version ?? 'not used'}, zig ${zig?.version ?? 'not used'}) — ${manifestFiles.map((f) => `${f.name} ${D.formatSize(f.size)}`).join(', ')}`;
    log(line);
    if (signer) log(`package: signed with the test key ${signer.keyId} (public key ${signer.publicKey.toString('base64')}); the payloads say channel "test"`);
    return { release, seq, out, files: manifestFiles, line };
  } catch (err) {
    await rm(partial, { recursive: true, force: true });
    throw err;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function main(argv) {
  let options;
  try {
    options = parsePackageArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`package: ${err.message}\n${USAGE}`);
      return 2;
    }
    throw err;
  }
  try {
    await packageRelease(options);
    return 0;
  } catch (err) {
    console.error(`package: ${err.message}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`package: ${err?.stack ?? err}`);
      process.exit(1);
    },
  );
}
