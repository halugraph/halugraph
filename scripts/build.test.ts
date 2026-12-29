/**
 * scripts/build.mjs — the M7 parts (spec §13.1, §13.9): the cloud bundle `dist/server/cloud.mjs` (src/cloud/cli.ts,
 * self-contained like cli.mjs, the PTY packages shared), the dashboard `dist/dashboard` (vite.dashboard.config.ts,
 * served by the gateway at /_/dash/ under a CSP that allows only its hashed theme script inline) and
 * `dist/build-info.json` (the release name `<version>-<sha7>` of deploy/ornio/release.sh). The server bundle and the
 * PTY packages are tested in src/server/scripts.test.ts. *(spec §13.4 Network speed)* The workspace supervisor's start
 * loads nothing from outside the bundle but Node's own modules (the metafile's static import closure), and cloud.mjs
 * never names an IFB (`hlgup`, what release.sh --rollback looks for).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { builtinModules } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HALUGRAPH_VERSION } from '../src/shared/version';
import { removeTree, spawnNodeWatched } from '../src/server/testSpawn';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLOUD_ENTRY = path.join(REPO, 'src', 'cloud', 'cli.ts');

interface BuildModule {
  PTY_EXTERNALS: string[];
  serverBuildOptions(outdir: string): Record<string, unknown> & { external: string[]; banner: { js: string } };
  cloudBuildOptions(outdir: string): Record<string, unknown> & { entryPoints: string[]; outfile: string; external: string[]; banner: { js: string } };
  dashboardOutDir(outdir: string): string;
  buildInfo(o?: { git?: (args: string[]) => string }): { version: string; commit: string; dirty: boolean };
  releaseName(info: { version: string; commit: string }): string;
}
const loadBuild = async () => (await import(pathToFileURL(path.join(REPO, 'scripts', 'build.mjs')).href)) as BuildModule;

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

/** Run node with a script file (never `node -e`, AGENTS.md); resolves with the exit code and the output. */
function runNode(args: string[], cwd = REPO, timeoutMs = 120_000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd, env: { ...process.env, HALUGRAPH_FROM_SOURCE: '' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (out += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

const NODE_BUILTIN = /^node:|^(fs|path|os|url|http|https|http2|net|tls|dgram|events|stream|crypto|util|child_process|zlib|buffer|querystring|string_decoder|tty|assert|fs\/promises|stream\/promises|timers|timers\/promises|worker_threads|readline|dns|async_hooks|perf_hooks|module|process|v8|vm)$/;

describe('scripts/build.mjs — cloud bundle options (unit)', () => {
  it('bundles src/cloud/cli.ts into server/cloud.mjs like cli.mjs (same externals and require banner)', async () => {
    const b = await loadBuild();
    const out = path.join('/x', 'dist');
    const cloud = b.cloudBuildOptions(out);
    const server = b.serverBuildOptions(out);
    expect(cloud.entryPoints).toEqual([CLOUD_ENTRY]);
    expect(cloud.outfile).toBe(path.join(out, 'server', 'cloud.mjs'));
    for (const k of ['bundle', 'platform', 'format', 'target', 'legalComments']) expect(cloud[k], k).toEqual(server[k]);
    expect(cloud.external).toEqual(server.external);
    for (const ext of b.PTY_EXTERNALS) expect(cloud.external).toContain(ext); // the PTY packages are shared (dist/server/node_modules)
    expect(cloud.banner).toEqual(server.banner);
  });

  it('the dashboard goes to <outdir>/dashboard', async () => {
    const b = await loadBuild();
    expect(b.dashboardOutDir(path.join('/x', 'dist'))).toBe(path.join('/x', 'dist', 'dashboard'));
  });

  it('vite.dashboard.config.ts: src/dashboard, base /_/dash/, out dist/dashboard, no inline module-preload polyfill', async () => {
    const mod = (await import(pathToFileURL(path.join(REPO, 'vite.dashboard.config.ts')).href)) as { default: Record<string, unknown> & { build: Record<string, unknown> } };
    const cfg = mod.default;
    expect(path.resolve(String(cfg.root))).toBe(path.join(REPO, 'src', 'dashboard'));
    expect(cfg.base).toBe('/_/dash/');
    expect(path.resolve(String(cfg.root), String(cfg.build.outDir))).toBe(path.join(REPO, 'dist', 'dashboard'));
    expect(cfg.build.modulePreload).toEqual({ polyfill: false });
  });
});

describe('package.json (the build and dev scripts of cloud mode)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { bin: Record<string, string>; scripts: Record<string, string>; files?: string[] };
  it('npm run build builds everything (UI, dashboard, server, cloud) through scripts/build.mjs', () => {
    expect(pkg.scripts.build).toBe('node scripts/build.mjs');
    expect(pkg.scripts['build:dashboard']).toBe('vite build --config vite.dashboard.config.ts');
  });
  it('dev:cloud runs halugraph-cloud dev from the sources; the bin entry is the launcher', () => {
    expect(pkg.scripts['dev:cloud']).toBe('HALUGRAPH_FROM_SOURCE=1 node bin/halugraph-cloud.js dev');
    expect(pkg.bin['halugraph-cloud']).toBe('bin/halugraph-cloud.js');
    expect(fs.existsSync(path.join(REPO, pkg.bin['halugraph-cloud']))).toBe(true);
  });
});

describe('scripts/build.mjs — build info (the release name of deploy/ornio/release.sh)', () => {
  it('version from package.json (= HALUGRAPH_VERSION), commit and dirty from git', async () => {
    const b = await loadBuild();
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')) as { version: string };
    expect(pkg.version).toBe(HALUGRAPH_VERSION);
    const calls: string[][] = [];
    const info = b.buildInfo({
      git: (args) => {
        calls.push(args);
        return args[0] === 'rev-parse' ? 'abc1234\n' : ' M src/x.ts\n';
      },
    });
    expect(info).toEqual({ version: pkg.version, commit: 'abc1234', dirty: true });
    expect(calls).toEqual([
      ['rev-parse', '--short=7', 'HEAD'],
      ['status', '--porcelain', '--untracked-files=no'],
    ]);
    expect(b.buildInfo({ git: (a) => (a[0] === 'rev-parse' ? 'abc1234' : '') }).dirty).toBe(false);
  });

  it('outside a git checkout the commit is "nogit" (never a crash)', async () => {
    const b = await loadBuild();
    const info = b.buildInfo({
      git: () => {
        throw new Error('not a git repository');
      },
    });
    expect(info.commit).toBe('nogit');
    expect(info.dirty).toBe(false);
  });

  it('a strange rev-parse answer is not trusted as a path component', async () => {
    const b = await loadBuild();
    expect(b.buildInfo({ git: (a) => (a[0] === 'rev-parse' ? '../../etc\n' : '') }).commit).toBe('nogit');
  });

  it('releaseName = <version>-<sha7>', async () => {
    const b = await loadBuild();
    expect(b.releaseName({ version: '0.1.0', commit: 'abc1234' })).toBe('0.1.0-abc1234');
  });
});

describe('scripts/build.mjs — the dashboard build (real vite build into a temp folder)', () => {
  let out: string;
  beforeAll(async () => {
    out = path.join(await tmp('hlg-dash-build-'), 'dist ✨');
    const r = await runNode([path.join(REPO, 'scripts', 'build.mjs'), '--dashboard-only', '--outdir', out], REPO, 180_000);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/build: dashboard/);
  }, 200_000);

  it('index.html: one module script from /_/dash/, only the theme painter inline (hashed by the gateway, spec §13.6), no event handler, nothing from another origin', async () => {
    const html = await fsp.readFile(path.join(out, 'dashboard', 'index.html'), 'utf8');
    const all = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    const scripts = all.filter(([, attrs]) => /\bsrc=/.test(attrs));
    expect(scripts).toHaveLength(1);
    expect(scripts[0][1]).toMatch(/type="module"/);
    expect(scripts[0][1]).toMatch(/src="\/_\/dash\/assets\/[^"]+\.js"/);
    expect(scripts[0][2].trim()).toBe('');
    // the one inline script: the source's theme painter, kept byte for byte (the gateway allows it by its hash)
    const source = fs.readFileSync(path.join(REPO, 'src', 'dashboard', 'index.html'), 'utf8');
    const inline = (h: string) => [...h.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(([, attrs]) => !/\bsrc=/.test(attrs)).map((m) => m[2]);
    expect(inline(source)).toHaveLength(1);
    expect(inline(html)).toEqual(inline(source));
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/(src|href)=["']?(https?:)?\/\//i);
  });

  it('every asset the page references is under /_/dash/ and exists in the build', async () => {
    const html = await fsp.readFile(path.join(out, 'dashboard', 'index.html'), 'utf8');
    const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((r) => !r.startsWith('data:'));
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(ref, ref).toMatch(/^\/_\/dash\//);
      expect(fs.existsSync(path.join(out, 'dashboard', ...ref.slice('/_/dash/'.length).split('/'))), ref).toBe(true);
    }
  });

  it('the bundle carries the dashboard and not the project UI workbench', async () => {
    const assets = await fsp.readdir(path.join(out, 'dashboard', 'assets'));
    const js = assets.filter((f) => f.endsWith('.js'));
    expect(js.length).toBeGreaterThan(0);
    const code = (await Promise.all(js.map((f) => fsp.readFile(path.join(out, 'dashboard', 'assets', f), 'utf8')))).join('\n');
    expect(code).toContain('New project from GitHub');
    expect(code).not.toContain('dockview'); // the theme module imports dockview types only
    expect(code).not.toMatch(/fonts\.googleapis|fonts\.gstatic/);
  });

  it('writes build-info.json with the release name parts', async () => {
    const info = JSON.parse(await fsp.readFile(path.join(out, 'build-info.json'), 'utf8')) as { version: string; commit: string; dirty: boolean };
    expect(info.version).toBe(HALUGRAPH_VERSION);
    expect(info.commit).toMatch(/^([0-9a-f]{7}|nogit)$/);
    expect(typeof info.dirty).toBe('boolean');
  });
});

// The cloud bundle needs the gateway-core area's src/cloud/cli.ts (M7 builds in parallel): the test names that
// reason while the entry is missing, and runs as soon as it exists.
describe.runIf(fs.existsSync(CLOUD_ENTRY))('scripts/build.mjs — the cloud bundle (needs src/cloud/cli.ts)', () => {
  let app: string;
  beforeAll(async () => {
    app = path.join(await tmp('hlg-cloud-build-'), 'halugraph app');
    const r = await runNode([path.join(REPO, 'scripts', 'build.mjs'), '--server-only', '--no-pty', '--outdir', path.join(app, 'dist')], REPO, 180_000);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/build: cloud/);
    await fsp.mkdir(path.join(app, 'bin'), { recursive: true });
    await fsp.copyFile(path.join(REPO, 'bin', 'halugraph-cloud.js'), path.join(app, 'bin', 'halugraph-cloud.js'));
  }, 200_000);

  it('produces cli.mjs AND cloud.mjs; cloud.mjs is one ESM file whose only static imports are node built-ins', async () => {
    expect(fs.existsSync(path.join(app, 'dist', 'server', 'cli.mjs'))).toBe(true);
    const code = await fsp.readFile(path.join(app, 'dist', 'server', 'cloud.mjs'), 'utf8');
    expect(code.startsWith("import { createRequire as __hlgCreateRequire } from 'node:module';")).toBe(true);
    const specifiers = [...code.matchAll(/^\s*import\s[^'"]*?from\s*["']([^"']+)["']/gm)].map((m) => m[1]);
    for (const s of specifiers) expect(s, s).toMatch(NODE_BUILTIN);
    // release.sh --rollback recognises a release that caps the uplink through an IFB by this literal in its bundle (the
    // IFB's name hlgup<n>, spec §13.9): this release's own bundle never contains it, so a rollback to it is never refused
    expect(code.split('\n').filter((l) => l.includes('hlgup'))).toEqual([]);
  });

  it('the bundle loads from a folder without node_modules and exports run(argv)', async () => {
    const probe = path.join(app, 'probe.mjs');
    await fsp.writeFile(probe, `const m = await import(${JSON.stringify(pathToFileURL(path.join(app, 'dist', 'server', 'cloud.mjs')).href)});\nconsole.log('RUN ' + typeof m.run);\n`);
    const r = await runNode([probe], app);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain('RUN function');
  });

  it('bin/halugraph-cloud.js runs the bundle (an unknown subcommand is refused with a non-zero exit)', async () => {
    const r = await runNode([path.join(app, 'bin', 'halugraph-cloud.js'), 'definitely-not-a-subcommand'], app);
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).not.toMatch(/incomplete|not built/);
  });
});

// *(M7, zip; spec §13.15, owner decision 2026-10-02: "don't have this feature in non cloud builds")* The local server
// bundle is built without a single module of src/cloud/: esbuild's own record of its inputs (the metafile) says so. The
// cloud bundle, built with the same options and its own entry, is the control: the same check finds the zip code there.
describe('scripts/build.mjs — cli.mjs holds no cloud code (esbuild metafile)', () => {
  const cloudInputs = (inputs: string[]) => inputs.filter((i) => /(^|\/)src\/cloud\//.test(i.split(path.sep).join('/')));
  const inputsOf = async (options: Record<string, unknown>): Promise<string[]> => {
    const { build } = await import('esbuild');
    const r = await build({ ...options, metafile: true, write: false, logLevel: 'silent' });
    return Object.keys(r.metafile!.inputs);
  };

  it('cli.mjs: no input under src/cloud/ (the server, its terminals and the shared model are there)', async () => {
    const b = await loadBuild();
    const inputs = await inputsOf(b.serverBuildOptions(await tmp('hlg-cli-meta-')));
    expect(inputs.some((i) => /(^|\/)src\/server\/cli\.ts$/.test(i))).toBe(true);
    expect(inputs.some((i) => /(^|\/)src\/server\/terminal\/agents\.ts$/.test(i))).toBe(true);
    expect(cloudInputs(inputs)).toEqual([]);
  }, 120_000);

  it.runIf(fs.existsSync(CLOUD_ENTRY))('the control: the same check finds the codec and the workspace side of the .zip in cloud.mjs', async () => {
    const b = await loadBuild();
    const inputs = cloudInputs(await inputsOf(b.cloudBuildOptions(await tmp('hlg-cloud-meta-'))));
    for (const f of ['src/cloud/zip/write.ts', 'src/cloud/zip/read.ts', 'src/cloud/workspace/projectZip.ts', 'src/cloud/workspace/zipImport.ts', 'src/cloud/gateway/zipRoutes.ts']) {
      expect(inputs.some((i) => i.split(path.sep).join('/').endsWith(f)), f).toBe(true);
    }
  }, 120_000);
});

// *(spec §13.4 Network speed, G12)* A workspace's uplink cap goes in after its container started, so until then only
// the supervisor may run there (its command is absolute: src/cloud/wsd/docker.ts WORKSPACE_ENTRY). Node resolves a bare
// `require` / `import` that esbuild left external through `$HOME/.node_modules` — in a workspace, the user's volume — so
// the supervisor's start must reach no external module but Node's own: the static import closure (`import` statements
// and `require` calls; an `import()` runs later, on a keyed /control request) of src/cloud/cli.ts and
// src/cloud/workspace/supervisor.ts, read from esbuild's own record of the cloud bundle (the metafile). It reaches none of
// ws, debug or supports-color either, whose optional `require`s (bufferutil, utf-8-validate, supports-color) are such
// externals. The control: the same walk from src/server/ws.ts reaches ws and those externals.
describe.runIf(fs.existsSync(CLOUD_ENTRY))("scripts/build.mjs — the workspace supervisor's start loads nothing from the user's home (esbuild metafile)", () => {
  type MetaInputs = Record<string, { imports: { path: string; kind: string; external?: boolean }[] }>;
  const slash = (p: string) => p.split(path.sep).join('/');
  const isBuiltin = (p: string) => p.startsWith('node:') || builtinModules.includes(p);
  const OUTSIDE = ['node_modules/ws/', 'node_modules/debug/', 'node_modules/supports-color/'];
  let inputs: MetaInputs;
  beforeAll(async () => {
    const b = await loadBuild();
    const { build } = await import('esbuild');
    const r = await build({ ...b.cloudBuildOptions(await tmp('hlg-cloud-closure-')), metafile: true, write: false, logLevel: 'silent', absWorkingDir: REPO });
    inputs = Object.fromEntries(Object.entries(r.metafile!.inputs).map(([k, v]) => [slash(k), { imports: v.imports.map((i) => ({ ...i, path: i.external ? i.path : slash(i.path) })) }]));
  }, 120_000);

  /** The inputs reached from `starts` through `import` statements and `require` calls, and the externals among them. */
  function closure(starts: string[]): { inputs: string[]; externals: string[] } {
    for (const s of starts) expect(inputs[s], `${s} is an input of the cloud bundle`).toBeDefined();
    const seen = new Set<string>();
    const externals = new Set<string>();
    const queue = [...starts];
    while (queue.length > 0) {
      const at = queue.pop()!;
      if (seen.has(at)) continue;
      seen.add(at);
      for (const i of inputs[at]?.imports ?? []) {
        if (i.kind !== 'import-statement' && i.kind !== 'require-call') continue;
        if (i.external) externals.add(i.path);
        else queue.push(i.path);
      }
    }
    return { inputs: [...seen], externals: [...externals] };
  }

  it('src/cloud/cli.ts + src/cloud/workspace/supervisor.ts: every external is a Node built-in, and nothing of ws, debug or supports-color is inside', () => {
    const c = closure(['src/cloud/cli.ts', 'src/cloud/workspace/supervisor.ts']);
    expect(c.externals).toContain('node:http'); // the supervisor listens: the walk does see externals
    expect(c.externals.filter((e) => !isBuiltin(e))).toEqual([]);
    expect(c.inputs.filter((i) => OUTSIDE.some((o) => i.includes(o)))).toEqual([]);
  });

  it('the control: the same walk from src/server/ws.ts reaches ws and its optional externals', () => {
    const c = closure(['src/server/ws.ts']);
    expect(c.inputs.some((i) => i.includes('node_modules/ws/'))).toBe(true);
    expect(c.externals.filter((e) => !isBuiltin(e))).toEqual(expect.arrayContaining(['bufferutil', 'utf-8-validate']));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// libuv's thread pool per subcommand (spec §13.3 Password sign-in: "the launcher sets it for gateway and dev only,
// never for what runs in a workspace")
// ---------------------------------------------------------------------------------------------------------------

/**
 * A preload that reports, once the launcher is done (`beforeExit`), the UV_THREADPOOL_SIZE the process ran with and —
 * Linux, from /proc — how many `libuv-worker` threads it really has. It makes one call on the pool first, so the pool
 * exists by then (created at its first use, with whatever the variable said at that moment).
 */
const POOL_PROBE = `import { readdirSync, readFileSync, stat } from 'node:fs';
let done = false;
process.on('beforeExit', () => {
  if (done) return;
  done = true;
  stat('.', () => {
    let threads = -1;
    try {
      threads = readdirSync('/proc/self/task').filter((t) => {
        try { return readFileSync('/proc/self/task/' + t + '/comm', 'utf8').trim() === 'libuv-worker'; } catch { return false; }
      }).length;
    } catch {}
    process.stderr.write('HLG_POOL ' + JSON.stringify({ env: process.env.UV_THREADPOOL_SIZE ?? null, threads }) + '\\n');
  });
});
`;

describe("bin/halugraph-cloud.js — libuv's thread pool: 8 for the gateway and dev only, never for what runs in a workspace (spec §13.3)", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await tmp('hlg pool ü-');
    await fsp.writeFile(path.join(dir, 'pool-probe.mjs'), POOL_PROBE);
  });

  /** `halugraph-cloud <sub> --definitely-bogus` from the sources (every subcommand refuses the option and returns). */
  function launch(sub: string, env: Record<string, string> = {}): Promise<{ env: string | null; threads: number }> {
    return new Promise((resolve, reject) => {
      const child = spawnNodeWatched(['--import', pathToFileURL(path.join(dir, 'pool-probe.mjs')).href, path.join(REPO, 'bin', 'halugraph-cloud.js'), sub, '--definitely-bogus'], {
        cwd: dir,
        // nothing of the runner's environment decides it (a UV_THREADPOOL_SIZE of the shell would)
        env: { PATH: process.env.PATH ?? '', HOME: dir, HALUGRAPH_HOME: path.join(dir, 'home'), HALUGRAPH_FROM_SOURCE: '1', ...env },
      });
      let out = '';
      child.stdout!.setEncoding('utf8').on('data', (d: string) => (out += d));
      child.stderr!.setEncoding('utf8').on('data', (d: string) => (out += d));
      const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
      child.on('close', (code) => {
        clearTimeout(timer);
        const m = /^HLG_POOL (.*)$/m.exec(out);
        if (!m) reject(new Error(`${sub}: exit ${code}, no pool report:\n${out}`));
        else resolve(JSON.parse(m[1]) as { env: string | null; threads: number });
      });
    });
  }

  // *(halugraph AI)* `ai-broker` (its own unit: libuv's default pool) and `ai usage` (a host tool) too
  const IN_WORKSPACE_OR_HOST = ['workspace', 'project-server', 'job', 'wsd', 'doctor', 'acl', 'users', 'audit', 'workspaces', 'volume', 'sites', 'cdkeys', 'downloads', 'brand', 'ai-broker', 'ai'];

  it('gateway and dev get UV_THREADPOOL_SIZE=8 (an empty value counts as unset); a value the environment gives is kept', async () => {
    const [gateway, dev, empty, given] = await Promise.all([launch('gateway'), launch('dev'), launch('gateway', { UV_THREADPOOL_SIZE: '' }), launch('dev', { UV_THREADPOOL_SIZE: '3' })]);
    expect(gateway.env).toBe('8');
    expect(dev.env).toBe('8');
    expect(empty.env).toBe('8');
    expect(given.env).toBe('3');
  }, 120_000);

  it('every other subcommand runs with the environment as given: the supervisor, project servers and jobs (whose children are the user\'s terminals and agents) and the host tools get no 8', async () => {
    const { CLOUD_SUBCOMMANDS } = await import('../src/cloud/cli');
    expect([...CLOUD_SUBCOMMANDS].filter((s) => s !== 'gateway' && s !== 'dev').sort()).toEqual([...IN_WORKSPACE_OR_HOST].sort());
    const seen = await Promise.all([...IN_WORKSPACE_OR_HOST, 'definitely-not-a-subcommand'].map(async (sub) => [sub, (await launch(sub)).env] as const));
    expect(Object.fromEntries(seen)).toEqual(Object.fromEntries([...IN_WORKSPACE_OR_HOST, 'definitely-not-a-subcommand'].map((s) => [s, null])));
    // a value the operator gives still reaches them (only the launcher's own 8 is the gateway's)
    expect((await launch('workspace', { UV_THREADPOOL_SIZE: '3' })).env).toBe('3');
  }, 180_000);

  // /proc names libuv's threads on Linux only (cloud mode runs on Linux, spec §13); the env checks above run everywhere
  it.runIf(process.platform === 'linux')('…before anything used the pool: the gateway really has 8 libuv threads, a workspace supervisor libuv\'s default 4 (Linux: /proc/self/task)', async () => {
    const [gateway, workspace] = await Promise.all([launch('gateway'), launch('workspace')]);
    expect(gateway.threads).toBe(8);
    expect(workspace.threads).toBe(4);
  }, 120_000);
});
