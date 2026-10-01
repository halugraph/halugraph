#!/usr/bin/env node
// Production build (npm run build):
//
//   dist/ui/              the web UI (vite build of src/ui)
//   dist/server/cli.mjs   the server + CLI as ONE self-contained ESM file (esbuild bundle of
//                         src/server/cli.ts with every dependency inlined — no node_modules needed)
//   dist/server/cloud.mjs (M7) the cloud mode binary (halugraph-cloud: gateway, wsd, workspace supervisor,
//                         jobs …; spec §13.1): an esbuild bundle of src/cloud/cli.ts built exactly like cli.mjs
//                         (same externals and banner; it shares the PTY packages below with cli.mjs)
//   dist/dashboard/       (M7) the cloud dashboard and admin page (vite build of src/dashboard with
//                         vite.dashboard.config.ts; served by the gateway at /_/dash/)
//   dist/build-info.json  (M7) {version, commit, dirty}: the release name <version>-<sha7> (deploy/ornio/release.sh)
//   dist/server/node_modules/@lydell/node-pty{,-<os>-<cpu>}/
//                         (M5) the terminal's PTY backend, which cannot be bundled (native code): the main
//                         package plus ALL SIX platform packages (darwin / linux / win32 × arm64 / x64), so
//                         one build runs terminals on every OS (spec §11). The bundle loads it lazily with
//                         createRequire(import.meta.url), which looks in dist/server/node_modules first.
//
// The bundle finds `templates/project` and `dist/ui` by searching upward from its own location
// (src/server/paths.ts), so `<app>/bin`, `<app>/dist`, `<app>/templates` is a complete installation.
//
// PTY packages: the exact versions of package-lock.json. The ones installed in node_modules (this OS's) are
// copied; the others are fetched with `npm pack` into a cache (node_modules/.cache/halugraph-node-pty, or
// $HALUGRAPH_PTY_CACHE), checked against the lockfile's sha512 integrity, and extracted — so repeated builds
// are offline and fast. Windows debug symbols (*.pdb, ~20 MB) are dropped; file modes are kept (macOS needs
// its spawn-helper executable). A package that cannot be had (offline, empty cache) is reported and left
// out: the build still succeeds and that OS falls back (spec §11); make-wip.mjs refuses such a build.
// Offline, the first failed download ends downloading for that build (one timeout, not one per package).
//
// Usage: node scripts/build.mjs [--server-only | --ui-only | --dashboard-only] [--outdir <dist folder>] [--no-pty]
//                               [--no-cloud]
//   --server-only     cli.mjs + cloud.mjs (+ the PTY packages unless --no-pty)
//   --ui-only         dist/ui + dist/dashboard
//   --dashboard-only  dist/dashboard
//   --no-cloud        neither cloud.mjs nor dist/dashboard
// While src/cloud/cli.ts does not exist (a checkout from before M7) the cloud bundle is skipped with a warning.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Defines `require` for bundled CommonJS dependencies (express & co.) inside the ESM bundle. */
const REQUIRE_BANNER = "import { createRequire as __hlgCreateRequire } from 'node:module';\nconst require = __hlgCreateRequire(import.meta.url);";

/** esbuild options for the server bundle (exported for tests). */
export function serverBuildOptions(outdir) {
  return {
    entryPoints: [join(REPO, 'src', 'server', 'cli.ts')],
    outfile: join(outdir, 'server', 'cli.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    // optional native speed-ups of `ws`; it falls back to JS when they are missing. The PTY backends are
    // native too: shipped next to the bundle in dist/server/node_modules (shipPty), loaded lazily.
    external: ['bufferutil', 'utf-8-validate', ...PTY_EXTERNALS],
    banner: { js: REQUIRE_BANNER },
    legalComments: 'none',
    logLevel: 'warning',
  };
}

/** The cloud entry point (M7, spec §13.1). */
export const CLOUD_ENTRY = join(REPO, 'src', 'cloud', 'cli.ts');

/** esbuild options for the cloud bundle: the server bundle's, with the cloud entry and outfile (exported for tests). */
export function cloudBuildOptions(outdir) {
  return { ...serverBuildOptions(outdir), entryPoints: [CLOUD_ENTRY], outfile: join(outdir, 'server', 'cloud.mjs') };
}

/** Where the dashboard is built. */
export function dashboardOutDir(outdir) {
  return join(outdir, 'dashboard');
}

/** `git <args>` in the repository (stdout). */
function gitOutput(args) {
  return execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 20_000 });
}

/**
 * The build's identity: the package version, the short commit (7 hex; "nogit" outside a checkout) and whether
 * tracked files had changes. `o.git` replaces the git call (tests).
 */
export function buildInfo(o = {}) {
  const git = o.git ?? gitOutput;
  const { version } = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
  let commit = 'nogit';
  let dirty = false;
  try {
    const sha = git(['rev-parse', '--short=7', 'HEAD']).trim();
    if (/^[0-9a-f]{7}$/.test(sha)) {
      commit = sha;
      dirty = git(['status', '--porcelain', '--untracked-files=no']).trim() !== '';
    }
  } catch {
    // not a git checkout (an unpacked release): no commit
  }
  return { version, commit, dirty };
}

/** The release folder name of deploy/ornio/release.sh: `<version>-<sha7>` (spec §13.9). */
export function releaseName(info) {
  return `${info.version}-${info.commit}`;
}

// ---------------------------------------------------------------------------
// PTY backend packages (spec §11)
// ---------------------------------------------------------------------------

/** Modules the bundle loads at run time instead of inlining them. */
export const PTY_EXTERNALS = ['@lydell/node-pty', 'node-pty'];
export const PTY_PACKAGE = '@lydell/node-pty';
/** Every platform package of @lydell/node-pty (`<os>-<cpu>`). */
export const PTY_PLATFORMS = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-arm64', 'win32-x64'];
/** The main package first, then one package per platform. */
export const PTY_PACKAGES = [PTY_PACKAGE, ...PTY_PLATFORMS.map((p) => `${PTY_PACKAGE}-${p}`)];

/** Where fetched tarballs are kept between builds. */
export function ptyCacheDir(env = process.env) {
  return env.HALUGRAPH_PTY_CACHE ? resolve(env.HALUGRAPH_PTY_CACHE) : join(REPO, 'node_modules', '.cache', 'halugraph-node-pty');
}

/** version / integrity of each PTY package from package-lock.json (`lock`: its parsed JSON). */
export function ptyLockEntries(lock) {
  const out = {};
  for (const name of PTY_PACKAGES) {
    const entry = lock?.packages?.[`node_modules/${name}`];
    if (entry?.version) out[name] = { version: entry.version, integrity: entry.integrity ?? null };
  }
  return out;
}

/** Is `bytes` the tarball the lockfile's `integrity` (e.g. "sha512-…") names? No integrity → true. */
export function integrityMatches(bytes, integrity) {
  if (!integrity) return true;
  return integrity.split(/\s+/).some((item) => {
    const m = /^(sha\d+)-(.+)$/.exec(item);
    return m !== null && createHash(m[1]).update(bytes).digest('base64') === m[2];
  });
}

/** File names never shipped: Windows debug symbols. */
export function skipPtyFile(relPath) {
  return /\.pdb$/i.test(relPath);
}

/**
 * The regular files of an npm tarball (gzip'ed ustar with pax headers): `[{path, mode, data}]`, paths
 * relative to its `package/` folder. Unsafe paths (absolute, `..`) throw.
 */
export function untarPackage(tgz) {
  const tar = gunzipSync(tgz);
  const files = [];
  let pax = null;
  for (let off = 0; off + 512 <= tar.length; ) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const str = (a, b) => header.subarray(a, b).toString('utf8').replace(/\0[\s\S]*$/, '');
    const size = parseInt(str(124, 136).trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    const data = tar.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x' || type === 'g') {
      if (type === 'x') {
        pax = {};
        for (const rec of data.toString('utf8').split('\n')) {
          const m = /^\d+ ([^=]+)=(.*)$/.exec(rec);
          if (m) pax[m[1]] = m[2];
        }
      }
      continue;
    }
    const prefix = str(345, 500);
    let name = pax?.path ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
    pax = null;
    if (type !== '0' && type !== '7') continue; // folders are implied; npm tarballs have no links
    name = name.replace(/\\/g, '/');
    if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.split('/').includes('..')) throw new Error(`unsafe path in tarball: ${name}`);
    const rel = name.split('/').slice(1).join('/'); // drop the top folder ("package/")
    if (!rel) continue;
    files.push({ path: rel, mode: parseInt(str(100, 108).trim() || '644', 8) & 0o777, data: Buffer.from(data) });
  }
  return files;
}

/** The first line of an error's message. */
function firstLine(err) {
  return String(err?.message ?? err).split('\n')[0];
}

/** The npm CLI as [node, npm-cli.js] (never a shell). */
function npmCommand(env = process.env) {
  const candidates = [
    env.npm_execpath && /npm-cli\.[cm]?js$/.test(env.npm_execpath) ? env.npm_execpath : null,
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), // Windows layout
    join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'), // POSIX layout
  ].filter(Boolean);
  const cli = candidates.find((c) => existsSync(c));
  if (!cli) throw new Error('npm not found next to node (needed to fetch the PTY packages of other platforms)');
  return [process.execPath, cli];
}

/**
 * The npm arguments of `npm pack <name>@<version>` into `workDir`. `--prefer-offline`: npm's own cache is
 * used without asking the registry (the version is exact and the bytes are checked against the lockfile).
 */
export function npmPackArgs(name, version, workDir) {
  return ['pack', `${name}@${version}`, '--pack-destination', workDir, '--loglevel=error', '--ignore-scripts', '--prefer-offline'];
}

const NPM_PACK_TIMEOUT_MS = 120_000;

/** A failed npm pack as one line: npm's own reason (the failed request, else its first error line). */
export function npmPackError(err) {
  if (err?.code === 'ETIMEDOUT') return new Error(`npm pack did not finish within ${NPM_PACK_TIMEOUT_MS / 1000} s (offline?)`);
  const lines = String(err?.stderr ?? '')
    .split(/\r?\n/)
    .map((l) => l.replace(/^npm (?:error|ERR!)\s*/, '').trim())
    .filter((l) => l !== '' && !/^(code|syscall|errno) |^A complete log of this run/.test(l));
  const reason = lines.find((l) => /^request to .* failed/.test(l)) ?? lines[0] ?? firstLine(err);
  return new Error(`npm pack failed: ${reason}`);
}

/** `npm pack <name>@<version>` into `workDir` (the tarball lands there). */
function npmPack(name, version, workDir) {
  const [node, npm] = npmCommand();
  try {
    execFileSync(node, [npm, ...npmPackArgs(name, version, workDir)], {
      cwd: workDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: NPM_PACK_TIMEOUT_MS,
      windowsHide: true,
    });
  } catch (err) {
    throw npmPackError(err);
  }
}

/**
 * The tarball of `<name>@<version>` from `cacheDir`, else fetched with `pack` (npm pack) and cached. Both
 * are checked against the lockfile's `integrity`: a bad cached file is fetched again, a bad download is
 * refused (never cached). The cache file appears atomically (rename), so parallel builds share it.
 */
export async function fetchTarball(name, { version, integrity }, cacheDir, pack = npmPack) {
  const file = join(cacheDir, `${name.replace(/^@/, '').replace(/\//g, '-')}-${version}.tgz`);
  if (existsSync(file)) {
    const bytes = await readFile(file);
    if (integrityMatches(bytes, integrity)) return bytes;
    await rm(file, { force: true }); // corrupt or tampered: fetch again
  }
  await mkdir(cacheDir, { recursive: true });
  const work = await mkdtemp(join(cacheDir, '.pack-'));
  try {
    await pack(name, version, work);
    const tgz = (await readdir(work)).find((f) => f.endsWith('.tgz'));
    if (!tgz) throw new Error('npm pack produced no tarball');
    const bytes = await readFile(join(work, tgz));
    if (!integrityMatches(bytes, integrity)) throw new Error(`the tarball does not match package-lock.json's integrity (${integrity})`);
    try {
      await rename(join(work, tgz), file);
    } catch (err) {
      // a parallel build cached the same bytes first (Windows refuses to replace a file being read)
      if (!existsSync(file)) throw err;
    }
    return bytes;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/**
 * Put the PTY packages into `<outdir>/server/node_modules/` (see the header). Returns what was shipped and
 * what is missing (with the reason). `opts.nodeModules`: where installed packages are looked up (default:
 * the repo's node_modules); `opts.fetch`: replaces fetchTarball, `opts.pack`: replaces the npm pack download
 * (tests). Offline, the first failed download ends downloading for this build (each would wait for its own
 * timeout); cached tarballs are still used.
 */
export async function shipPty(outdir, opts = {}) {
  const lock = opts.lock ?? JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8'));
  const entries = ptyLockEntries(lock);
  const nodeModules = opts.nodeModules ?? join(REPO, 'node_modules');
  const cacheDir = opts.cacheDir ?? ptyCacheDir();
  const fetchTgz = opts.fetch ?? fetchTarball;
  const download = opts.pack ?? npmPack;
  let downloadFailed = null;
  const pack = async (name, version, workDir) => {
    if (downloadFailed) throw new Error(`not downloaded: an earlier download failed (${downloadFailed})`);
    try {
      await download(name, version, workDir);
    } catch (err) {
      downloadFailed = firstLine(err);
      throw err;
    }
  };
  const dest = join(outdir, 'server', 'node_modules');
  await rm(dest, { recursive: true, force: true }); // never ship a stale version next to a new bundle
  const shipped = [];
  const missing = [];
  for (const name of PTY_PACKAGES) {
    const entry = entries[name];
    if (!entry) {
      missing.push({ name, reason: 'not in package-lock.json' });
      continue;
    }
    const target = join(dest, ...name.split('/'));
    try {
      const installed = join(nodeModules, ...name.split('/'));
      let installedVersion = null;
      try {
        installedVersion = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8')).version;
      } catch {
        // not installed (another OS's package)
      }
      if (installedVersion === entry.version) {
        await cp(installed, target, { recursive: true, filter: (src) => !skipPtyFile(src) });
        shipped.push({ name, version: entry.version, from: 'node_modules' });
        continue;
      }
      const bytes = await fetchTgz(name, entry, cacheDir, pack);
      for (const f of untarPackage(bytes)) {
        if (skipPtyFile(f.path)) continue;
        const out = join(target, ...f.path.split('/'));
        if (!resolve(out).startsWith(resolve(target) + sep)) throw new Error(`unsafe path in tarball: ${f.path}`);
        await mkdir(dirname(out), { recursive: true });
        await writeFile(out, f.data);
        if (process.platform !== 'win32') await chmod(out, f.mode | 0o644);
      }
      shipped.push({ name, version: entry.version, from: 'tarball' });
    } catch (err) {
      await rm(target, { recursive: true, force: true });
      missing.push({ name, reason: firstLine(err) });
    }
  }
  return { dir: dest, shipped, missing };
}

/**
 * What is wrong with the PTY packages of a build in `outdir` (empty = complete): every package of
 * PTY_PACKAGES must be there, in the lockfile's version, without debug symbols, and (checked on POSIX)
 * with the macOS spawn-helper executable. make-wip.mjs refuses a
 * build with problems — a wip build must run terminals on every OS.
 */
export function ptyShipProblems(outdir, lock = JSON.parse(readFileSync(join(REPO, 'package-lock.json'), 'utf8'))) {
  const entries = ptyLockEntries(lock);
  const problems = [];
  for (const name of PTY_PACKAGES) {
    const dir = join(outdir, 'server', 'node_modules', ...name.split('/'));
    let version = null;
    try {
      version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;
    } catch {
      problems.push(`${name} is missing`);
      continue;
    }
    if (entries[name] && version !== entries[name].version) problems.push(`${name} is ${version}, package-lock.json wants ${entries[name].version}`);
    const files = readdirSync(dir, { recursive: true }).map((f) => String(f).split(sep).join('/'));
    const pdb = files.find((f) => skipPtyFile(f));
    if (pdb) problems.push(`${name} ships debug symbols (${pdb})`);
    // macOS runs its shell through spawn-helper: it must stay executable (only checkable where modes exist)
    if (process.platform !== 'win32') {
      for (const f of files.filter((x) => x.endsWith('/spawn-helper'))) {
        if ((statSync(join(dir, ...f.split('/'))).mode & 0o111) === 0) problems.push(`${name}: ${f} is not executable (macOS terminals would fail)`);
      }
    }
  }
  return problems;
}

/** Total size of the files below `dir` in bytes. */
async function treeSize(dir) {
  let total = 0;
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) total += (await stat(join(e.parentPath ?? e.path, e.name))).size;
  }
  return total;
}

/** Bundle the server into `<outdir>/server/cli.mjs`. */
export async function buildServer(outdir = join(REPO, 'dist')) {
  const { build } = await import('esbuild');
  const options = serverBuildOptions(outdir);
  await build(options);
  return options.outfile;
}

/** Build the UI into `<outdir>/ui` with the repo's vite.config.ts. */
export async function buildUi(outdir = join(REPO, 'dist')) {
  const { build } = await import('vite');
  const outDir = join(outdir, 'ui');
  await build({ configFile: join(REPO, 'vite.config.ts'), logLevel: 'warn', build: { outDir, emptyOutDir: true } });
  return outDir;
}

/** Bundle the cloud binary into `<outdir>/server/cloud.mjs` (M7). */
export async function buildCloud(outdir = join(REPO, 'dist')) {
  const { build } = await import('esbuild');
  const options = cloudBuildOptions(outdir);
  await build(options);
  return options.outfile;
}

/** Build the dashboard into `<outdir>/dashboard` with vite.dashboard.config.ts (M7). */
export async function buildDashboard(outdir = join(REPO, 'dist')) {
  const { build } = await import('vite');
  const outDir = dashboardOutDir(outdir);
  await build({ configFile: join(REPO, 'vite.dashboard.config.ts'), logLevel: 'warn', build: { outDir, emptyOutDir: true } });
  return outDir;
}

/** Write `<outdir>/build-info.json`. */
export async function writeBuildInfo(outdir = join(REPO, 'dist')) {
  const info = buildInfo();
  await mkdir(outdir, { recursive: true });
  await writeFile(join(outdir, 'build-info.json'), `${JSON.stringify(info, null, 2)}\n`);
  return info;
}

async function main() {
  const { values } = parseArgs({
    options: {
      'server-only': { type: 'boolean', default: false },
      'ui-only': { type: 'boolean', default: false },
      'dashboard-only': { type: 'boolean', default: false },
      outdir: { type: 'string' },
      'no-pty': { type: 'boolean', default: false },
      'no-cloud': { type: 'boolean', default: false },
    },
  });
  const only = ['server-only', 'ui-only', 'dashboard-only'].filter((k) => values[k]);
  if (only.length > 1) throw new Error(`--${only.join(' and --')} cannot be combined`);
  const cloud = !values['no-cloud'];
  const outdir = resolve(values.outdir ?? join(REPO, 'dist'));
  const started = Date.now();
  const rel = (p) => relative(process.cwd(), p) || p;
  if (!values['server-only'] && !values['dashboard-only']) {
    const ui = await buildUi(outdir);
    console.log(`build: UI        → ${rel(ui)}`);
  }
  if (cloud && !values['server-only']) {
    const dash = await buildDashboard(outdir);
    console.log(`build: dashboard → ${rel(dash)}`);
  }
  if (!values['ui-only'] && !values['dashboard-only']) {
    const file = await buildServer(outdir);
    console.log(`build: server    → ${rel(file)} (${Math.round(statSync(file).size / 1024)} KB)`);
    if (cloud && existsSync(CLOUD_ENTRY)) {
      const cloudFile = await buildCloud(outdir);
      console.log(`build: cloud     → ${rel(cloudFile)} (${Math.round(statSync(cloudFile).size / 1024)} KB)`);
    } else if (cloud) {
      console.warn(`build: warning: ${rel(CLOUD_ENTRY)} does not exist — dist/server/cloud.mjs not built (spec §13.1)`);
    }
    if (!values['no-pty']) {
      const pty = await shipPty(outdir);
      const size = pty.shipped.length ? ` (${(await treeSize(pty.dir) / 1048576).toFixed(1)} MB)` : '';
      console.log(`build: pty       → ${rel(pty.dir)}: ${pty.shipped.length} of ${PTY_PACKAGES.length} packages${size}`);
      for (const m of pty.missing) console.warn(`build: warning: ${m.name} not shipped (${m.reason}) — terminals on that platform fall back (spec §11)`);
    }
  }
  const info = await writeBuildInfo(outdir);
  console.log(`build: release   → ${releaseName(info)}${info.dirty ? ' (uncommitted changes)' : ''}`);
  console.log(`build: done in ${((Date.now() - started) / 1000).toFixed(1)} s`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`build: failed: ${err?.stack ?? err}`);
    process.exit(1);
  });
}
