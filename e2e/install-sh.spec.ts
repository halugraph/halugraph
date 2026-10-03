/**
 * *(installers)* The one-liner end to end (spec §14.10 "Linux, e2e"; §14.4, §14.7, §14.8): the real `install.sh`
 * against a real gateway serving `--downloads-dir` (`e2e/cloud.ts` `startCloud`, the harness of `halugraph-cloud dev`),
 * with packages from the real build script (`scripts/package.mjs`) over a real server bundle — never the shared
 * `dist/`: `scripts/build.mjs --server-only --no-cloud --outdir <tmp>` plus the run's UI build, then two package sets
 * from it (`--release-name <R1> --seq 1000`, `--release-name <R2> --seq 2000`), each signed with a **test key**
 * made here (`--signing-key`, `channel: "test"`; never the release key).
 *
 * The gateway requires all five kinds (spec §13.14 Downloads), so the sets are the full ones: zig and makensis must be
 * on this machine; without them the file skips, naming the missing tool (spec §14.10 named `--only linux,macos`
 * here, which no gateway accepts — a spec difference reported with the integration).
 *
 *  1. `curl -fsSL <gateway>/install.sh | sh` (dash) in a temp `HOME` installs `<R1>`: `current`, `install.json`
 *     (`source` = the gateway), `~/.local/bin/halugraph`;
 *  2. the installed `halugraph` starts a project (`--port 0 --no-open`): `GET /api/project` names the installed
 *     release (`ProjectInfo.install`), and `halugraph stop <project>` stops it;
 *  3. `halugraph update` against a second gateway serving the second set (`HALUGRAPH_UPDATE_URL`, the test channel)
 *     switches `current` to `<R2>`; the updater's pid (from `update.lock`) is recorded for the leftover guard;
 *  4. the first set served again does **not** switch back (a lower `seq`: a replay);
 *  5. `halugraph uninstall --yes` leaves `HOME` exactly as before the install (paths, modes, link targets, sizes).
 * The same install and uninstall also run under busybox sh (when present; the title says so otherwise).
 *
 * Every world: temp `HOME`, `HALUGRAPH_HOME` outside it, `TMPDIR`, `HALUGRAPH_NO_UPDATE=1` (no background check), the
 * OpenCode guards (`worldEnv`), a fake `BROWSER`. Servers run with the parent-watch preload (`NODE_OPTIONS`) and are
 * recorded in the leftover ledger. Linux only: the gateway is (spec §13); the one-liner's sh rules on every POSIX
 * shell are packaging/posix*.test.ts's.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type TestInfo } from '@playwright/test';
import { DESKTOP_TEXT, fillText, keyIdOf } from '../src/shared/desktop';
import { PARENT_WATCH_URL, forceKill, removeTreeSync, spawnNodeWatched } from '../src/server/testSpawn';
import { startCloud, type Cloud } from './cloud';
import { recordProcess, waitForExit, worldEnv } from './project';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VERSION: string = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version;
const TOOLCHAIN = JSON.parse(readFileSync(join(REPO, 'packaging', 'toolchain.json'), 'utf8')) as { zig: { version: string }; makensis: { minimum: string } };
const R1 = `${VERSION}-e2e1`;
const R2 = `${VERSION}-e2e2`;
const LEDGER = process.env.HALUGRAPH_E2E_LEDGER;

/** What a full package set needs here, or null: zig at the pinned version and makensis (spec §14.9 step 2). */
function missingTool(): string | null {
  const zig = spawnSync(process.env.HALUGRAPH_ZIG || 'zig', ['version'], { encoding: 'utf8', timeout: 30_000 });
  if (zig.status !== 0 || zig.stdout.trim() !== TOOLCHAIN.zig.version) return `zig ${TOOLCHAIN.zig.version}`;
  const nsis = spawnSync(process.env.HALUGRAPH_MAKENSIS || 'makensis', ['-VERSION'], { encoding: 'utf8', timeout: 30_000 });
  if (nsis.status !== 0) return 'makensis';
  return null;
}
const MISSING = process.platform === 'linux' ? missingTool() : null;
const BUSYBOX = spawnSync('busybox', ['sh', '-c', 'exit 0'], { timeout: 10_000 }).status === 0;

test.skip(process.platform !== 'linux', 'install.sh against the dev gateway: cloud mode is Linux-only (spec §13); the sh rules on every POSIX shell are packaging/posix*.test.ts');
test.skip(MISSING !== null, `the gateway needs all five kinds (spec §13.14), so the sets are full ones — skipped: ${MISSING} is not on this machine (spec §14.9 step 2)`);
test.describe.configure({ mode: 'serial' });

interface Sets {
  dir: string;
  publicKey: string;
  g1: Cloud;
  g2: Cloud;
}
let sets: Sets | null = null;

function labelOf(testInfo: TestInfo): string {
  return `${testInfo.file.split(/[\\/]/).pop()}:${testInfo.line} › ${testInfo.title}`;
}

/** Run a node script watched by the runner (parent-watch), resolve with its exit code and output. */
function runNode(args: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number | null; out: string }> {
  return new Promise((resolvePromise) => {
    const child = spawnNodeWatched(args, { cwd: REPO, env });
    let out = '';
    child.stdout!.on('data', (d: Buffer) => (out += d.toString('utf8')));
    child.stderr!.on('data', (d: Buffer) => (out += d.toString('utf8')));
    const timer = setTimeout(() => forceKill(child), timeoutMs);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolvePromise({ code, out });
    });
  });
}

test.beforeAll(async ({}, testInfo) => {
  testInfo.setTimeout(900_000);
  const uiDir = process.env.HALUGRAPH_E2E_UI_DIR;
  if (!uiDir) throw new Error('HALUGRAPH_E2E_UI_DIR is not set — run through playwright.config.ts (global-setup.ts)');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'hlg-e2e-install-sets-')));
  const label = labelOf(testInfo);
  try {
    // a real server bundle with all six PTY packages (from the build's cache) and the run's UI build
    const dist = join(dir, 'dist');
    const built = await runNode([join(REPO, 'scripts', 'build.mjs'), '--server-only', '--no-cloud', '--outdir', dist], { ...process.env }, 600_000);
    expect(built.code, built.out).toBe(0);
    cpSync(uiDir, join(dist, 'ui'), { recursive: true }); // Linux only (AGENTS.md: fs.cp loses non-ASCII paths on Windows)
    // the test key (never the release key): its public half reaches the gateways and the updater as HALUGRAPH_UPDATE_KEYS
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const key = join(dir, 'test signing.key');
    writeFileSync(key, privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, { mode: 0o600 });
    const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x!, 'base64url');
    const pub = raw.toString('base64');
    for (const [release, seq] of [
      [R1, 1000],
      [R2, 2000],
    ] as const) {
      const out = join(dir, release);
      const r = await runNode([join(REPO, 'scripts', 'package.mjs'), '--dist', dist, '--out', out, '--allow-dirty', '--signing-key', key, '--release-name', release, '--seq', String(seq)], { ...process.env }, 900_000);
      if (/PTY packages .* are incomplete/.test(r.out)) test.skip(true, `the build's PTY cache lacks a platform package (npm run build with network access once): ${r.out.trim()}`);
      expect(r.code, r.out).toBe(0);
      expect(r.out).toContain(`package: ${release} seq ${seq} `);
      expect(r.out).toContain(`signed with the test key ${keyIdOf(raw)}`);
    }
    const g1 = await startCloud({ downloadsDir: join(dir, R1), downloadKeys: pub, label: `${label} (set 1)` });
    let g2: Cloud;
    try {
      g2 = await startCloud({ downloadsDir: join(dir, R2), downloadKeys: pub, label: `${label} (set 2)` });
    } catch (e) {
      await g1.close();
      throw e;
    }
    sets = { dir, publicKey: pub, g1, g2 };
  } catch (e) {
    removeTreeSync(dir);
    throw e;
  }
});

test.afterAll(async () => {
  if (!sets) return;
  await Promise.all([sets.g1.close(), sets.g2.close()]);
  removeTreeSync(sets.dir);
  sets = null;
});

/** One user's world: HOME, HALUGRAPH_HOME outside it, TMPDIR, the projects folder, a fake browser. */
interface World {
  base: string;
  home: string;
  hh: string;
  projects: string;
  env: NodeJS.ProcessEnv;
  /** `<B>` = `$XDG_DATA_HOME/halugraph` (worldEnv: `<HOME>/.local/share`). */
  b: string;
  /** `~/.local/bin/halugraph`. */
  command: string;
  dispose(): void;
}

function makeWorld(name: string): World {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `hlg-e2e-install-${name}-`)));
  const home = join(base, 'home ✨');
  const hh = join(base, 'halugraph home');
  const projects = join(base, 'projects');
  const tmp = join(base, 'tmp');
  for (const d of [home, projects, tmp]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, 'gitconfig'), '');
  writeFileSync(join(home, '.profile'), '# a file of the user\n');
  const browserLog = join(base, 'browser.log');
  const fakeBrowser = join(base, 'fake-browser.sh');
  writeFileSync(fakeBrowser, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${browserLog}'\n`, { mode: 0o755 });
  const env: NodeJS.ProcessEnv = {
    ...worldEnv(home),
    HALUGRAPH_HOME: hh,
    TMPDIR: tmp,
    HALUGRAPH_NO_UPDATE: '1',
    BROWSER: fakeBrowser,
    // Node 22 first (install.sh checks it; the launcher finds it on the PATH)
    PATH: [dirname(process.execPath), process.env.PATH ?? '/usr/bin:/bin'].join(delimiter),
  };
  delete env.HALUGRAPH_DOWNLOAD_URL;
  delete env.HALUGRAPH_UPDATE_URL;
  delete env.HALUGRAPH_UPDATE_KEYS;
  return {
    base,
    home,
    hh,
    projects,
    env,
    b: join(home, '.local', 'share', 'halugraph'),
    command: join(home, '.local', 'bin', 'halugraph'),
    dispose: () => removeTreeSync(base),
  };
}

/** Every entry below `dir`: path, type, mode, size or link target (the uninstall must restore it exactly). */
function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const r = `${rel}/${name}`;
      const st = lstatSync(p);
      const mode = (st.mode & 0o7777).toString(8);
      if (st.isSymbolicLink()) out.push(`${r} -> ${readlinkSync(p)}`);
      else if (st.isDirectory()) {
        out.push(`${r}/ ${mode}`);
        walk(p, r);
      } else out.push(`${r} ${mode} ${st.size}`);
    }
  };
  walk(dir, '');
  return out;
}

/**
 * A program (not node) with the world's env; resolves with its exit code and output. `watched`: the Node process it
 * becomes (the launcher `exec`s node) gets the parent-watch preload through `NODE_OPTIONS` and stops when the runner
 * dies — for servers only: a CLI ends by itself, and the preload would reach the Node processes it starts with stdin
 * closed (the updater's `--version` check), which it ends at once.
 */
function run(command: string, args: string[], env: NodeJS.ProcessEnv, o: { cwd?: string; timeoutMs?: number; watched?: boolean; onSpawn?: (c: ChildProcess) => void } = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    // stdin: a pipe never written (its end is the parent-watch signal)
    const child = spawn(command, args, { cwd: o.cwd, env: o.watched ? { ...env, NODE_OPTIONS: `--import=${PARENT_WATCH_URL}` } : env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin!.on('error', () => undefined);
    o.onSpawn?.(child);
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
    child.stderr!.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
    const timer = setTimeout(() => forceKill(child), o.timeoutMs ?? 120_000);
    child.on('error', reject);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
  });
}

/** The one-liner, as a user types it: `curl -fsSL <origin>/install.sh | <shell>`. */
function oneLiner(w: World, origin: string, shell: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return run('sh', ['-c', 'curl -fsSL "$0/install.sh" | "$@"', origin, ...shell], { ...w.env, HALUGRAPH_DOWNLOAD_URL: origin }, { cwd: w.home, timeoutMs: 300_000 });
}

const origin = (c: Cloud) => c.origin;

test('the one-liner installs the first set; the installed halugraph starts and stops a project; halugraph update moves to the second set; the first set served again does not move it back; uninstall leaves HOME as before', async ({}, testInfo) => {
  testInfo.setTimeout(600_000);
  const s = sets!;
  const w = makeWorld('sh');
  const label = labelOf(testInfo);
  try {
    const before = snapshot(w.home);

    // 1. install <R1> from the first gateway
    const inst = await oneLiner(w, origin(s.g1), ['sh']);
    expect(inst.code, `${inst.stdout}\n${inst.stderr}`).toBe(0);
    expect(readFileSync(join(w.b, 'current'), 'utf8')).toBe(`${R1}\n`);
    const installJson = JSON.parse(readFileSync(join(w.b, 'install.json'), 'utf8')) as Record<string, unknown>;
    expect(installJson).toMatchObject({ schema: 1, installer: 'install.sh', source: origin(s.g1), home: w.hh, autoUpdate: true });
    expect(readlinkSync(w.command)).toBe(join(w.b, 'halugraph'));
    expect(JSON.parse(readFileSync(join(w.b, 'versions', R1, 'desktop', 'release.json'), 'utf8'))).toEqual({ release: R1, seq: 1000, channel: 'test' });
    const v = await run(w.command, ['--version'], w.env);
    expect(v.stdout).toBe(`halugraph ${VERSION}\n`);
    const check1 = await run(w.command, ['check'], w.env);
    expect(check1.stdout.split('\n')[0]).toBe(fillText(DESKTOP_TEXT.reportInstalled, { R: R1, B: w.b }));

    // 2. a project from the installed copy: install in ProjectInfo, then halugraph stop <project>
    const project = join(w.projects, 'my project');
    let server: ChildProcess | undefined;
    let output = '';
    const started = new Promise<string>((resolveUrl, reject) => {
      void run(w.command, [project, '--port', '0', '--no-open'], w.env, {
        timeoutMs: 120_000,
        watched: true,
        onSpawn: (c) => {
          server = c;
          recordProcess(LEDGER, { pid: c.pid!, base: w.base, label, command: 'halugraph.js' });
          const onData = (d: Buffer) => {
            output += d.toString('utf8');
            const m = /listening on (http:\/\/\S+)/.exec(output);
            if (m) resolveUrl(m[1].endsWith('/') ? m[1] : `${m[1]}/`);
          };
          c.stdout!.on('data', onData);
          c.stderr!.on('data', onData);
        },
      }).then((r) => reject(new Error(`the installed halugraph exited (${r.code}) before it listened:\n${output}`)));
    });
    const url = await started;
    const info = (await (await fetch(new URL('api/project', url))).json()) as { install?: { release: string; current: string } };
    expect(info.install).toMatchObject({ release: R1, current: R1, autoUpdate: true });
    const stop = await run(w.command, ['stop', project], w.env);
    expect(stop.code, `${stop.stdout}\n${stop.stderr}`).toBe(0);
    expect(await waitForExit(server!, 15_000)).not.toBeNull();

    // 3. halugraph update against the second set (the test channel: a loopback URL and the test key)
    const updateEnv = { ...w.env, HALUGRAPH_UPDATE_URL: origin(s.g2), HALUGRAPH_UPDATE_KEYS: s.publicKey };
    const lock = join(w.b, 'update.lock');
    let recorded = false;
    const watchLock = setInterval(() => {
      if (recorded) return;
      try {
        const pid = (JSON.parse(readFileSync(lock, 'utf8')) as { pid?: unknown }).pid;
        if (typeof pid === 'number') {
          recordProcess(LEDGER, { pid, base: w.base, label, command: 'halugraph.js' });
          recorded = true;
        }
      } catch {
        // no lock (yet, or any more)
      }
    }, 10);
    const up = await run(w.command, ['update'], updateEnv, { timeoutMs: 300_000, onSpawn: (c) => recordProcess(LEDGER, { pid: c.pid!, base: w.base, label, command: 'halugraph.js' }) });
    clearInterval(watchLock);
    expect(up.code, `${up.stdout}\n${up.stderr}`).toBe(0);
    expect(`${up.stdout}${up.stderr}`).toContain(fillText(DESKTOP_TEXT.updateInstalled, { R: R2 }));
    expect(readFileSync(join(w.b, 'current'), 'utf8')).toBe(`${R2}\n`);
    expect(existsSync(lock)).toBe(false);
    const check2 = await run(w.command, ['check'], w.env);
    expect(check2.stdout.split('\n')[0]).toBe(fillText(DESKTOP_TEXT.reportInstalled, { R: R2, B: w.b }));

    // 4. the first set served again (a replay of an older signed manifest): current stays <R2>
    const replay = await run(w.command, ['update'], { ...updateEnv, HALUGRAPH_UPDATE_URL: origin(s.g1) }, { timeoutMs: 300_000 });
    expect(readFileSync(join(w.b, 'current'), 'utf8')).toBe(`${R2}\n`);
    expect(`${replay.stdout}${replay.stderr}`).not.toContain(fillText(DESKTOP_TEXT.updateInstalled, { R: R1 }));

    // 5. uninstall: HOME as before the install
    const un = await run(w.command, ['uninstall', '--yes'], w.env, { timeoutMs: 120_000 });
    expect(un.code, `${un.stdout}\n${un.stderr}`).toBe(0);
    expect(snapshot(w.home)).toEqual(before);
    expect(existsSync(w.b)).toBe(false);
  } finally {
    w.dispose();
  }
});

test(`busybox sh: the one-liner installs, the installed copy runs, busybox sh uninstall.sh --yes leaves HOME as before${BUSYBOX ? '' : ' — skipped: busybox is not on this machine'}`, async ({}, testInfo) => {
  test.skip(!BUSYBOX, 'busybox is not on this machine');
  testInfo.setTimeout(300_000);
  const s = sets!;
  const w = makeWorld('busybox');
  try {
    const before = snapshot(w.home);
    const inst = await oneLiner(w, origin(s.g1), ['busybox', 'sh']);
    expect(inst.code, `${inst.stdout}\n${inst.stderr}`).toBe(0);
    expect(readFileSync(join(w.b, 'current'), 'utf8')).toBe(`${R1}\n`);
    const check = await run(w.command, ['check'], w.env);
    expect(check.stdout.split('\n')[0]).toBe(fillText(DESKTOP_TEXT.reportInstalled, { R: R1, B: w.b }));
    const un = await run('busybox', ['sh', join(w.b, 'uninstall.sh'), '--yes'], w.env, { timeoutMs: 120_000 });
    expect(un.code, `${un.stdout}\n${un.stderr}`).toBe(0);
    expect(snapshot(w.home)).toEqual(before);
  } finally {
    w.dispose();
  }
});
