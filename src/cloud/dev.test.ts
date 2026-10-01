import fs from 'node:fs';
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from '../server/testSpawn';
import { DEV_USERS, runDev, type DevDeps, type DevHarnessOptions } from './dev';

const HERE = path.dirname(new URL(import.meta.url).pathname);
const HARNESS = path.join(HERE, 'testing', 'harness.ts');
const GATEWAY = path.join(HERE, 'gateway', 'server.ts');

function fakeDeps(extra: Partial<DevDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const started: DevHarnessOptions[] = [];
  let closed = 0;
  let stop!: () => void;
  const stopped = new Promise<void>((r) => (stop = r));
  const deps: DevDeps = {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    platform: 'linux',
    appRoot: '/opt/halugraph',
    exists: () => true,
    waitForStop: () => stopped,
    startHarness: async (o) => {
      started.push(o);
      return {
        url: 'http://hlg.localhost:43123',
        close: async () => {
          closed++;
        },
      };
    },
    ...extra,
  };
  return { deps, out, err, started, stop, closed: () => closed };
}

describe('halugraph-cloud dev (spec §13.11)', () => {
  it('starts the harness with alice (admin) and bob, prints the URL and how to stop, and closes on stop', async () => {
    const f = fakeDeps();
    const run = runDev([], f.deps);
    await vi.waitFor(() => expect(f.out.join('\n')).toContain('http://hlg.localhost:43123/'));
    expect(f.started).toHaveLength(1);
    expect(f.started[0].users).toEqual(DEV_USERS);
    expect(DEV_USERS.map((u) => u.login)).toEqual(['alice', 'bob']);
    expect(f.started[0].admins).toEqual(['alice']);
    // fake repositories with the app installed, so push targets and import work in development
    expect(f.started[0].installations.map((i) => i.account)).toEqual(['alice', 'bob']);
    expect(f.started[0].installations[0].users).toEqual([{ id: 1001, push: true }]);
    expect(f.started[0].uiDir).toBe(path.join('/opt/halugraph', 'dist', 'ui'));
    expect(f.started[0].dashboardDir).toBe(path.join('/opt/halugraph', 'dist', 'dashboard'));
    const text = f.out.join('\n');
    expect(text).toMatch(/alice \(admin\)/);
    expect(text).toMatch(/bob/);
    expect(text).toContain('http://hlg.localhost:43123/_/admin/');
    expect(text).toMatch(/Ctrl\+C/);
    expect(text).toMatch(/development only/);
    expect(f.closed()).toBe(0);
    f.stop();
    expect(await run).toBe(0);
    expect(f.closed()).toBe(1);
  });

  it('never a real GitHub: no GitHub URL is passed (the harness starts the fake one)', async () => {
    const f = fakeDeps();
    const run = runDev(['--port', '4791'], f.deps);
    await vi.waitFor(() => expect(f.started).toHaveLength(1));
    expect(JSON.stringify(f.started[0])).not.toMatch(/github\.com/);
    expect(f.started[0].config?.github).toBeUndefined();
    f.stop();
    await run;
  });

  it('--port pins the gateway and the preview port (previews are http://<id>.hlgpv.localhost:<port>)', async () => {
    const f = fakeDeps();
    const run = runDev(['--port', '4791'], f.deps);
    await vi.waitFor(() => expect(f.started).toHaveLength(1));
    expect(f.started[0].config).toMatchObject({ listen: { kind: 'tcp', host: '127.0.0.1', port: 4791 }, previewPort: 4791 });
    f.stop();
    await run;
  });

  it('without --port the harness picks a free port', async () => {
    const f = fakeDeps();
    const run = runDev([], f.deps);
    await vi.waitFor(() => expect(f.started).toHaveLength(1));
    expect(f.started[0].config?.listen).toBeUndefined();
    f.stop();
    await run;
  });

  it('--data-dir keeps the dev state (projects, sessions) in a folder of your choice', async () => {
    const f = fakeDeps();
    const run = runDev(['--data-dir', 'my dev data ✨'], f.deps);
    await vi.waitFor(() => expect(f.started).toHaveLength(1));
    expect(f.started[0].config?.dataDir).toBe(path.resolve('my dev data ✨'));
    f.stop();
    await run;
  });

  it('refuses bad arguments with the usage (exit 2) and starts nothing', async () => {
    for (const argv of [['--port'], ['--port', 'x'], ['--port', '70000'], ['--port', '-1'], ['--port', '1.5'], ['--bogus'], ['extra'], ['--data-dir']]) {
      const f = fakeDeps();
      expect(await runDev(argv, f.deps), argv.join(' ')).toBe(2);
      expect(f.err.join('\n'), argv.join(' ')).toMatch(/usage: halugraph-cloud dev/);
      expect(f.started).toHaveLength(0);
    }
  });

  it('--help prints the usage and exits 0', async () => {
    const f = fakeDeps();
    expect(await runDev(['--help'], f.deps)).toBe(0);
    expect(f.out.join('\n')).toMatch(/usage: halugraph-cloud dev/);
    expect(f.started).toHaveLength(0);
  });

  it('on Windows it exits 1 with the platform message (spec §13); the check itself is pure', async () => {
    const f = fakeDeps({ platform: 'win32' });
    expect(await runDev([], f.deps)).toBe(1);
    expect(f.err.join('\n')).toContain('halugraph-cloud: cloud mode runs on Linux only (spec §13)');
    expect(f.started).toHaveLength(0);
  });

  it('a harness that cannot start (port taken) exits 1 with the reason', async () => {
    const f = fakeDeps({
      startHarness: async () => {
        throw Object.assign(new Error('listen EADDRINUSE: address already in use 127.0.0.1:4791'), { code: 'EADDRINUSE' });
      },
    });
    expect(await runDev(['--port', '4791'], f.deps)).toBe(1);
    expect(f.err.join('\n')).toMatch(/EADDRINUSE/);
    expect(f.err.join('\n')).toMatch(/--port/);
  });

  it('says how to build when dist/ui or dist/dashboard is missing (and still starts)', async () => {
    const f = fakeDeps({ exists: (p) => !p.endsWith(path.join('dist', 'dashboard', 'index.html')) });
    const run = runDev([], f.deps);
    await vi.waitFor(() => expect(f.started).toHaveLength(1));
    expect(f.err.join('\n')).toMatch(/dist\/dashboard.*npm run build/s);
    f.stop();
    await run;
  });

  it('a close that fails is reported, and the exit code says so', async () => {
    const f = fakeDeps({
      startHarness: async () => ({
        url: 'http://hlg.localhost:1',
        close: async () => {
          throw new Error('a workspace would not stop');
        },
      }),
    });
    const run = runDev([], f.deps);
    await vi.waitFor(() => expect(f.out.join('\n')).toContain('hlg.localhost'));
    f.stop();
    expect(await run).toBe(1);
    expect(f.err.join('\n')).toMatch(/would not stop/);
  });
});

// The real harness belongs to the gateway-services area (M7 builds in parallel): this runs once it exists.
describe.runIf(fs.existsSync(HARNESS) && fs.existsSync(GATEWAY) && process.platform !== 'win32')(
  'halugraph-cloud dev with the real harness (needs src/cloud/testing/harness.ts and src/cloud/gateway/server.ts; cloud mode is Linux-only (spec §13))',
  () => {
  it('serves /_/health and the landing page, then stops cleanly', async () => {
    const home = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-dev-')));
    const prevHome = process.env.HALUGRAPH_HOME;
    process.env.HALUGRAPH_HOME = path.join(home, 'hlghome');
    try {
      const out: string[] = [];
      let stop!: () => void;
      const stopped = new Promise<void>((r) => (stop = r));
      let exited: number | null = null;
      const run = runDev(['--data-dir', path.join(home, 'data')], { out: (l) => out.push(l), err: (l) => out.push(l), waitForStop: () => stopped });
      void run.then((code) => (exited = code));
      const url = await vi.waitFor(
        () => {
          if (exited !== null) return `exited ${exited}`; // started and failed: report it below, not after a timeout
          const m = /(http:\/\/hlg\.localhost:\d+)\//.exec(out.join('\n'));
          if (!m) throw new Error(`not ready:\n${out.join('\n')}`);
          return m[1];
        },
        { timeout: 60_000, interval: 100 },
      );
      expect(url, out.join('\n')).toMatch(/^http:/);
      const port = Number(new URL(url).port);
      // fetch drops a custom Host header; the gateway answers 421 to any host but its own
      const get = (p: string) =>
        new Promise<{ status: number; body: string; type: string }>((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port, path: p, headers: { host: `hlg.localhost:${port}` } }, (res) => {
            let body = '';
            res.setEncoding('utf8').on('data', (d: string) => (body += d));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body, type: String(res.headers['content-type'] ?? '') }));
          });
          req.on('error', reject);
          req.end();
        });
      const health = await get('/_/health');
      expect(health.status, health.body).toBe(200);
      expect(JSON.parse(health.body)).toMatchObject({ ok: true });
      const landing = await get('/');
      expect(landing.status).toBe(200);
      expect(landing.type).toMatch(/text\/html/);
      // signed out, the dashboard sends the browser to the sign-in
      expect((await get('/alice/')).status).toBe(302);
      stop();
      expect(await run).toBe(0);
    } finally {
      if (prevHome === undefined) delete process.env.HALUGRAPH_HOME;
      else process.env.HALUGRAPH_HOME = prevHome;
      await removeTree(home);
    }
  }, 120_000);
  },
);
