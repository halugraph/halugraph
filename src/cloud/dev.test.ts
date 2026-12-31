import fs from 'node:fs';
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cdKeyProblem } from '../shared/cdKey';
import { SAMPLE_PACK } from './testing/samplePack';
import { findKey, hashCdKey, readSignup } from './auth/signupStore';
import { signupConfig } from './config';
import { removeTree } from '../server/testSpawn';
import { DEV_AUTH_FILE, DEV_GEMINI_TEXT, DEV_LOCAL_TEXT, DEV_PASSWORD_USERS, DEV_PUBLISH_DOMAIN, DEV_TEMPLATES, DEV_USAGE, DEV_USERS, fileDataDirAuth, GEMINI_KEY_ENV_NAMES, geminiKeyEnvProblem, runDev, type DataDirAuth, type DevDeps, type DevHarnessOptions } from './dev';
import { ogHash, ogPng } from './gateway/serverTestKit';
import type { AiConfig } from './contracts';
import { HARNESS_AI_LOCAL, harnessAiModels, type CloudHarnessOptions } from './testing/harness';

/**
 * Every option runDev hands the harness is one the real harness has (runDev imports it untyped): an option the harness
 * lacks — as `ogDir` once was, parsed and announced but dropped — fails the typecheck here.
 */
type DroppedOptions = Exclude<keyof DevHarnessOptions, keyof CloudHarnessOptions>;
const NO_DROPPED_OPTIONS: [DroppedOptions] extends [never] ? true : DroppedOptions = true;

const HERE = path.dirname(new URL(import.meta.url).pathname);
const HARNESS = path.join(HERE, 'testing', 'harness.ts');
const GATEWAY = path.join(HERE, 'gateway', 'server.ts');

/** The kind each data folder was first used with, in memory (`fileDataDirAuth` keeps it in the folder). */
function memoryDataDirAuth(initial: Record<string, 'github' | 'password'> = {}) {
  const kinds = new Map(Object.entries(initial));
  const events: string[] = [];
  const auth: DataDirAuth = {
    read: async (dir) => (events.push(`read ${dir}`), kinds.get(dir) ?? null),
    record: async (dir, kind) => {
      events.push(`record ${dir} ${kind}`);
      if (!kinds.has(dir)) kinds.set(dir, kind);
    },
  };
  return { auth, kinds, events };
}

function fakeDeps({ dataDir = '/nowhere', ...extra }: Partial<DevDeps> & { dataDir?: string } = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const started: DevHarnessOptions[] = [];
  const dataDirs = memoryDataDirAuth();
  let closed = 0;
  let stop!: () => void;
  const stopped = new Promise<void>((r) => (stop = r));
  const deps: DevDeps = {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    platform: 'linux',
    env: {},
    appRoot: '/opt/halugraph',
    exists: () => true,
    waitForStop: () => stopped,
    dataDirAuth: dataDirs.auth,
    startHarness: async (o) => {
      dataDirs.events.push('start');
      started.push(o);
      return {
        url: 'http://hlg.localhost:43123',
        dataDir,
        close: async () => {
          closed++;
        },
      };
    },
    ...extra,
  };
  return { deps, out, err, started, stop, closed: () => closed, dataDirs };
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

  it('serves the haluworld sample as a template in both sign-in modes and says so (spec §13.8, §13.11)', async () => {
    expect(DEV_TEMPLATES).toEqual([
      {
        id: 'haluworld',
        title: 'haluworld',
        description: 'Hello, world: a small halugraph project to start from (a sample served by this dev server).',
        content: { kind: 'project', name: 'haluworld', description: 'Hello, world: a small halugraph project to start from.' },
      },
    ]);
    for (const argv of [[], ['--auth', 'password']]) {
      const f = fakeDeps();
      const run = runDev(argv, f.deps);
      await vi.waitFor(() => expect(f.started).toHaveLength(1));
      await vi.waitFor(() => expect(f.out.join('\n')).toContain('Ctrl+C'));
      expect(f.started[0].templates).toEqual(DEV_TEMPLATES);
      expect(f.started[0].templates).not.toBe(DEV_TEMPLATES); // a copy: the harness may not change the constant
      expect(f.out).toContain('  Template: haluworld — New project → Start from (a sample this dev server serves; the real one is on GitHub)');
      expect(f.out.join('\n')).not.toContain('New project → Template');
      // every value of the banner starts in the same column
      const labelled = f.out.filter((l) => /^ {2}[A-Z][A-Za-z ]*:/.test(l));
      expect(labelled.length).toBeGreaterThanOrEqual(5);
      for (const l of labelled) expect(/^ {2}[A-Z][A-Za-z ]*: +/.exec(l)![0].length, l).toBe(12);
      f.stop();
      expect(await run).toBe(0);
    }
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

  it('--preview-same-site puts previews on <id>.hlg.localhost, the public host\'s own site, like ornio (spec §13.7, §13.11); the default stays a separate site', async () => {
    for (const [argv, same] of [[[], false], [['--preview-same-site'], true], [['--preview-same-site', '--auth', 'password', '--port', '4791'], true]] as const) {
      const f = fakeDeps();
      const run = runDev([...argv], f.deps);
      await vi.waitFor(() => expect(f.out.join('\n')).toContain('Ctrl+C'));
      expect(f.started[0].previewSameSite ?? false, argv.join(' ')).toBe(same);
      expect(f.out).toContain(
        same
          ? '  Previews: http://<preview id>.hlg.localhost:43123/ — the site of halugraph itself (like halugraph.com); only for their owner'
          : '  Previews: http://<preview id>.hlgpv.localhost:43123/ — a site of their own; only for their owner',
      );
      f.stop();
      expect(await run).toBe(0);
    }
  });

  it('(spec §13.13) publishing is on for everyone, on hlgpub.localhost: the harness gets it, the banner names alice\'s site', async () => {
    expect(DEV_PUBLISH_DOMAIN).toBe('hlgpub.localhost');
    for (const argv of [[], ['--auth', 'password'], ['--port', '4791', '--preview-same-site']]) {
      const f = fakeDeps();
      const run = runDev(argv, f.deps);
      await vi.waitFor(() => expect(f.out.join('\n')).toContain('Ctrl+C'));
      expect(f.started[0].config?.publish, argv.join(' ')).toEqual({ domain: 'hlgpub.localhost', access: 'everyone', maxSites: 10, maxSiteBytes: 100 * 1024 * 1024, maxSiteFiles: 5000 });
      expect(f.out, argv.join(' ')).toContain("  Sites:    http://alice.hlgpub.localhost:43123/ — alice's published projects (bob's at http://bob.hlgpub.localhost:43123/); everyone may publish");
      f.stop();
      expect(await run).toBe(0);
    }
  });

  it('(featured, spec §13.16) the banner names the Featured page on the apex, right after the sites; the harness keeps the gateway\'s featured defaults', async () => {
    for (const argv of [[], ['--auth', 'password'], ['--port', '4791', '--preview-same-site']]) {
      const f = fakeDeps();
      const run = runDev(argv, f.deps);
      await vi.waitFor(() => expect(f.out.join('\n')).toContain('Ctrl+C'));
      const line = '  Featured: http://hlgpub.localhost:43123/ — the Featured page, once alice pins a published work on the admin page';
      expect(f.out, argv.join(' ')).toContain(line);
      expect(f.out.indexOf(line), argv.join(' ')).toBe(f.out.findIndex((l) => l.startsWith('  Sites:')) + 1);
      // the sweep, its 10-minute grace and the card extractions as in production
      for (const k of ['featuredSweepIntervalMs', 'featuredGraceMs', 'siteCardConcurrency']) expect(f.started[0], `${argv.join(' ')} ${k}`).not.toHaveProperty(k);
      f.stop();
      expect(await run).toBe(0);
    }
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

  it('--auth password: alice / alice-demo (admin) and bob / bob-demo, no fake GitHub, both passwords in the banner (spec §13.11)', async () => {
    const f = fakeDeps();
    const run = runDev(['--auth', 'password'], f.deps);
    await vi.waitFor(() => expect(f.out.join('\n')).toContain('http://hlg.localhost:43123/'));
    expect(f.started).toHaveLength(1);
    const o = f.started[0];
    expect(o.auth).toBe('password');
    expect(o.users.map((u) => [u.login, u.password])).toEqual([
      ['alice', 'alice-demo'],
      ['bob', 'bob-demo'],
    ]);
    expect(o.users).toEqual(DEV_PASSWORD_USERS);
    expect(o.admins).toEqual(['alice']);
    // no fake GitHub: no installations, no GitHub configuration
    expect(o.installations).toEqual([]);
    expect(o.config?.github).toBeUndefined();
    const text = f.out.join('\n');
    expect(text).toMatch(/alice \/ alice-demo \(admin\)/);
    expect(text).toMatch(/bob \/ bob-demo/);
    expect(text).toMatch(/password sign-in/);
    expect(text).not.toMatch(/fake GitHub|synth-sketches/);
    // Push goes to a remote the user names, e.g. a bare repository on this machine
    expect(text).toMatch(/git init --bare/);
    expect(text).toContain('http://hlg.localhost:43123/_/admin/');
    // (assistants, spec §13.19) on, with the one that lives on this machine
    expect(o.config?.assistants).toEqual({ clients: ['claude', 'chatgpt', 'local'], extra: [] });
    expect(text).toContain('npm run assistant:try -- http://hlg.localhost:43123 --password bob-demo');
    f.stop();
    expect(await run).toBe(0);
  });

  it('(sign-up, spec §13.3) --signup with --auth password: open with the defaults, three working CD-Keys in the banner, new ones at each start; none without it', async () => {
    const dataDir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-dev-signup-')));
    try {
      const seen: string[] = [];
      for (let start = 1; start <= 2; start++) {
        const f = fakeDeps({ dataDir });
        const run = runDev(['--auth', 'password', '--signup'], f.deps);
        await vi.waitFor(() => expect(f.out.join('\n')).toContain('Ctrl+C'));
        expect(f.started[0].config?.signup).toEqual(signupConfig());
        expect(f.err).toEqual([]);
        const text = f.out.join('\n');
        expect(text).toContain('Sign up:  http://hlg.localhost:43123/_/signup');
        const keys = text.match(/\b(?:[A-Z0-9]{5}-){4}[A-Z0-9]{5}\b/g) ?? [];
        expect(keys).toHaveLength(3);
        for (const key of keys) expect(cdKeyProblem(key)).toBeNull();
        seen.push(...keys);
        const store = await readSignup(dataDir);
        if (!store.ok) throw new Error(store.error);
        expect(store.data.batches.map((b) => b.id)).toEqual(['friends-1', 'friends-2'].slice(0, start));
        for (const key of keys) expect(findKey(store.data, hashCdKey(key.replaceAll('-', '')))).not.toBeNull();
        f.stop();
        expect(await run).toBe(0);
      }
      expect(new Set(seen).size).toBe(6);
    } finally {
      await removeTree(dataDir);
    }
    const f = fakeDeps();
    const run = runDev(['--auth', 'password'], f.deps);
    await vi.waitFor(() => expect(f.out.join('\n')).toContain('Ctrl+C'));
    expect(f.started[0].config?.signup).toBeUndefined();
    expect(f.out.join('\n')).not.toContain('Sign up');
    f.stop();
    await run;
  });

  it('(brands, spec §13.18) --brand <dir>: the gateway gets the pack, the banner names it; what is wrong with it is told, and one that cannot be used starts nothing', async () => {
    const f = fakeDeps();
    const run = runDev(['--brand', SAMPLE_PACK], f.deps);
    await vi.waitFor(() => expect(f.out.join('\n')).toContain('Ctrl+C'));
    expect(f.started[0].config?.brandDir).toBe(SAMPLE_PACK);
    expect(f.out).toContain(`  Brand:    Sample Studio, from ${SAMPLE_PACK} (start again after a change)`);
    expect(f.err.join('\n')).toMatch(/brand: icon\.svg is not given/);
    f.stop();
    expect(await run).toBe(0);
    const bad = fakeDeps();
    expect(await runDev(['--brand', '/nonexistent/pack'], bad.deps)).toBe(1);
    expect(bad.err.join('\n')).toContain('halugraph-cloud dev: the brand /nonexistent/pack cannot be used: there is no such folder');
    expect(bad.started).toEqual([]);
    const plain = fakeDeps();
    const without = runDev([], plain.deps);
    await vi.waitFor(() => expect(plain.out.join('\n')).toContain('Ctrl+C'));
    expect(plain.started[0].config).not.toHaveProperty('brandDir');
    expect(plain.out.join('\n')).not.toContain('Brand:');
    plain.stop();
    expect(await without).toBe(0);
  });

  it('--auth github is the default spelled out; --auth password combines with --port and --data-dir', async () => {
    const g = fakeDeps();
    const run = runDev(['--auth', 'github'], g.deps);
    await vi.waitFor(() => expect(g.started).toHaveLength(1));
    expect(g.started[0].auth ?? 'github').toBe('github');
    expect(g.started[0].users).toEqual(DEV_USERS);
    g.stop();
    await run;
    const f = fakeDeps();
    const run2 = runDev(['--port', '4791', '--auth', 'password', '--data-dir', 'pw data ✨'], f.deps);
    await vi.waitFor(() => expect(f.started).toHaveLength(1));
    expect(f.started[0]).toMatchObject({ auth: 'password', config: { listen: { port: 4791 }, previewPort: 4791, dataDir: path.resolve('pw data ✨') } });
    f.stop();
    await run2;
  });

  it('--data-dir stays with the --auth of its first use: the other kind is refused before anything starts (alice and bob would be locked out)', async () => {
    const dirA = path.resolve('first github ✨');
    const dirB = path.resolve('first password ✨');
    for (const [dir, first, now] of [
      [dirA, 'github', 'password'],
      [dirB, 'password', 'github'],
    ] as const) {
      const f = fakeDeps();
      f.dataDirs.kinds.set(dir, first);
      expect(await runDev(['--data-dir', dir, ...(now === 'password' ? ['--auth', 'password'] : [])], f.deps)).toBe(1);
      const text = f.err.join('\n');
      expect(text).toContain(dir);
      expect(text).toContain(`first used with --auth ${first}`);
      expect(text).toMatch(new RegExp(`run with --auth ${first}, or give another --data-dir`));
      expect(text).not.toMatch(/usage:/);
      expect(f.started).toHaveLength(0);
      expect(f.dataDirs.kinds.get(dir)).toBe(first);
      // the same kind starts as before
      const g = fakeDeps();
      g.dataDirs.kinds.set(dir, first);
      const run = runDev(['--data-dir', dir, '--auth', first], g.deps);
      await vi.waitFor(() => expect(g.started).toHaveLength(1));
      g.stop();
      expect(await run).toBe(0);
    }
  });

  it('a new --data-dir records its kind once the harness made it (not before, not when the start fails); no --data-dir records nothing', async () => {
    const dir = path.resolve('new dev data ✨');
    const f = fakeDeps();
    const run = runDev(['--auth', 'password', '--data-dir', dir], f.deps);
    await vi.waitFor(() => expect(f.dataDirs.events).toContain(`record ${dir} password`));
    expect(f.dataDirs.events).toEqual([`read ${dir}`, 'start', `record ${dir} password`]);
    f.stop();
    expect(await run).toBe(0);
    const failed = fakeDeps({
      startHarness: async () => {
        throw new Error('listen EADDRINUSE');
      },
    });
    expect(await runDev(['--data-dir', dir], failed.deps)).toBe(1);
    expect(failed.dataDirs.events).toEqual([`read ${dir}`]);
    const temp = fakeDeps();
    const run2 = runDev(['--auth', 'password'], temp.deps);
    await vi.waitFor(() => expect(temp.started).toHaveLength(1));
    temp.stop();
    await run2;
    expect(temp.dataDirs.events).toEqual(['start']);
  });

  it('a kind that cannot be recorded is a warning, not a failure', async () => {
    const f = fakeDeps({
      dataDirAuth: {
        read: async () => null,
        record: async () => {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        },
      },
    });
    const run = runDev(['--data-dir', 'x'], f.deps);
    await vi.waitFor(() => expect(f.err.join('\n')).toMatch(/warning: .*EACCES/));
    f.stop();
    expect(await run).toBe(0);
  });

  it('--og-dir <dir> passes the link-preview pictures\' folder to the gateway (spec §13.14), resolved; none by default', async () => {
    expect(NO_DROPPED_OPTIONS).toBe(true); // (the type does the work: every DevHarnessOptions key is the harness's)
    const f = fakeDeps();
    const run = runDev(['--og-dir', 'my og ✨', '--auth', 'password'], f.deps);
    await vi.waitFor(() => expect(f.started).toHaveLength(1));
    expect(f.started[0].ogDir).toBe(path.resolve('my og ✨'));
    await vi.waitFor(() => expect(f.out.join('\n')).toContain(`Picture:  ${path.resolve('my og ✨')}`));
    f.stop();
    expect(await run).toBe(0);
    const plain = fakeDeps();
    const run2 = runDev([], plain.deps);
    await vi.waitFor(() => expect(plain.started).toHaveLength(1));
    expect('ogDir' in plain.started[0]).toBe(false);
    expect(plain.out.join('\n')).not.toContain('Picture:');
    plain.stop();
    expect(await run2).toBe(0);
  });

  it('(installers) --downloads-dir <dir> passes the desktop packages\' folder to the gateway (spec §13.14 Downloads), resolved, and names the test keys; none by default', async () => {
    const f = fakeDeps();
    const run = runDev(['--downloads-dir', 'my downloads ✨'], f.deps);
    await vi.waitFor(() => expect(f.started).toHaveLength(1));
    expect(f.started[0].downloadsDir).toBe(path.resolve('my downloads ✨'));
    await vi.waitFor(() => expect(f.out.join('\n')).toContain(`Downloads: ${path.resolve('my downloads ✨')} — served (signed with a release key, or a test key in HALUGRAPH_UPDATE_KEYS)`));
    f.stop();
    expect(await run).toBe(0);
    const plain = fakeDeps();
    const run2 = runDev([], plain.deps);
    await vi.waitFor(() => expect(plain.started).toHaveLength(1));
    expect('downloadsDir' in plain.started[0]).toBe(false);
    expect(plain.out.join('\n')).not.toContain('Downloads:');
    plain.stop();
    expect(await run2).toBe(0);
  });

  it('(installers) --downloads-dir that the gateway refuses: its reason on stderr and in the banner, with the hint for a test-key set (C-F3); other gateway lines stay quiet', async () => {
    const f = fakeDeps({
      startHarness: async (o: DevHarnessOptions) => {
        o.log?.('gateway: listening on http://127.0.0.1:43123');
        o.log?.('gateway: no downloads (signed with an unknown key 6a0ce2f2b3fb5579)');
        return { dataDir: '/nowhere', url: 'http://hlg.localhost:43123', close: async () => undefined };
      },
    });
    const run = runDev(['--downloads-dir', 'dl'], f.deps);
    await vi.waitFor(() => expect(f.out.join('\n')).toContain('Downloads:'));
    expect(f.err).toEqual(['halugraph-cloud dev: no downloads (signed with an unknown key 6a0ce2f2b3fb5579)']);
    expect(f.out.join('\n')).toContain(
      `Downloads: ${path.resolve('dl')} — not served: signed with an unknown key 6a0ce2f2b3fb5579 (a set signed with a test key needs its public key in HALUGRAPH_UPDATE_KEYS: npm run package printed it)`,
    );
    f.stop();
    expect(await run).toBe(0);
  });

  it("(halugraph AI, spec §13.17) halugraph AI is on with the fake Gemini, whose reply says it is the fake; the banner says so", async () => {
    const f = fakeDeps();
    const run = runDev([], f.deps);
    await vi.waitFor(() => expect(f.out.join('\n')).toContain('Stop:'));
    // two models to choose from, and with a list the harness's fake is strict
    expect(f.started[0].ai).toEqual(harnessAiModels());
    expect((f.started[0].ai as AiConfig).models!.map((m) => m.model)).toEqual(['gemini-helium', 'gemini-4-carbon']);
    const reply = f.started[0].geminiReply as { chunks: string[] };
    expect(reply.chunks.join('')).toBe('halugraph-cloud dev: this is the fake Gemini — no model was asked.');
    expect(DEV_GEMINI_TEXT).toBe('halugraph-cloud dev: this is the fake Gemini — no model was asked.');
    const line = f.out.find((l) => /^\s+AI:\s/.test(l));
    expect(line).toMatch(/halugraph AI.*fake Gemini.*no model/);
    expect(line).toMatch(/Model for OpenCode/);
    expect(line).toMatch(/Gemini Helium or Gemini 4 Carbon/);
    expect(f.out.join('\n')).not.toMatch(/Halugraph AI/);
    f.stop();
    expect(await run).toBe(0);
  });

  it('(the local model) --local-model offers it, with a fake that says so; without the flag nothing of it', async () => {
    for (const on of [true, false]) {
      const f = fakeDeps();
      const run = runDev(on ? ['--local-model'] : [], f.deps);
      await vi.waitFor(() => expect(f.out.join('\n')).toContain('Stop:'));
      expect((f.started[0].ai as AiConfig).local).toEqual(on ? HARNESS_AI_LOCAL : undefined);
      expect(f.started[0].localReply).toEqual(on ? { chunks: [DEV_LOCAL_TEXT] } : undefined);
      expect(f.out.some((l) => /^\s+Local:\s.*"Test 35B".*fake/.test(l))).toBe(on);
      f.stop();
      expect(await run).toBe(0);
    }
    expect(DEV_USAGE).toContain('--local-model');
  });

  it.each(GEMINI_KEY_ENV_NAMES.map((n) => [n]))('(halugraph AI) refuses to start with %s in its environment: exit 1, nothing started, the value never shown', async (name) => {
    const f = fakeDeps({ env: { PATH: '/usr/bin', [name]: 'AIza-the-value-never-shown' } });
    expect(await runDev([], f.deps)).toBe(1);
    expect(f.started).toHaveLength(0);
    expect(f.err.join('\n')).toContain(name);
    expect([...f.out, ...f.err].join('\n')).not.toContain('AIza-the-value-never-shown');
  });

  it('(assistants, spec §13.19) --fake-agents: workspaces get the fakes first on PATH and as the only place to look; off by default, and only from the sources', async () => {
    const f = fakeDeps({ env: { PATH: '/usr/bin' } });
    const run = runDev(['--fake-agents'], f.deps);
    await vi.waitFor(() => expect(f.out.join('\n')).toContain('--talk'));
    expect(f.started[0].workspaceEnv).toEqual({ HALUGRAPH_AGENT_PATH: '/opt/halugraph/e2e/fake-agents', PATH: '/opt/halugraph/e2e/fake-agents:/usr/bin', HLG_FAKE_NODE: process.execPath, HLG_FAKE_TALKS: '1' });
    f.stop();
    expect(await run).toBe(0);
    const g = fakeDeps();
    const plain = runDev([], g.deps);
    await vi.waitFor(() => expect(g.started).toHaveLength(1));
    expect(g.started[0]).not.toHaveProperty('workspaceEnv');
    g.stop();
    await plain;
    const packaged = fakeDeps({ exists: (p) => !p.includes('e2e') });
    expect(await runDev(['--fake-agents'], packaged.deps)).toBe(1);
    expect(packaged.started).toEqual([]);
  });

  it('refuses bad arguments with the usage (exit 2) and starts nothing', async () => {
    for (const argv of [['--port'], ['--port', 'x'], ['--port', '70000'], ['--port', '-1'], ['--port', '1.5'], ['--bogus'], ['extra'], ['--data-dir'], ['--auth'], ['--auth', 'ldap'], ['--auth', 'Password'], ['--auth', ''], ['--preview-same-site=yes'], ['--preview-same-site', 'yes'], ['--og-dir'], ['--og-dir', ''], ['--downloads-dir'], ['--downloads-dir', ''], ['--brand'], ['--brand', ''], ['--signup'], ['--auth', 'github', '--signup'], ['--signup=yes', '--auth', 'password']]) {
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
    expect(f.out.join('\n')).toMatch(/--auth password/);
    expect(f.out.join('\n')).toMatch(/--preview-same-site +previews on <id>\.hlg\.localhost/);
    expect(f.out.join('\n')).toMatch(/--og-dir <dir> +the landing page's editor screenshot/);
    expect(f.out.join('\n')).toMatch(/--downloads-dir <dir> +the desktop packages/);
    // a data folder stays with the --auth of its first use
    expect(f.out.join('\n')).toMatch(/--data-dir <dir>[\s\S]*first use/);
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
        dataDir: '/nowhere', url: 'http://hlg.localhost:1',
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

describe('(halugraph AI, spec §13.17) geminiKeyEnvProblem: never a Gemini key near halugraph-cloud dev or the harness', () => {
  it('names the three variables', () => {
    expect([...GEMINI_KEY_ENV_NAMES]).toEqual(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY']);
  });

  it('none set → null; others (other *_API_KEY, GOOGLE_CLOUD_PROJECT) do not count', () => {
    expect(geminiKeyEnvProblem({})).toBeNull();
    expect(geminiKeyEnvProblem({ PATH: '/bin', OPENAI_API_KEY: 'x', GOOGLE_CLOUD_PROJECT: 'p' })).toBeNull();
  });

  it('each one set — also empty, also in another letter case — is named; several are all named; never the value', () => {
    for (const n of GEMINI_KEY_ENV_NAMES) expect(geminiKeyEnvProblem({ [n]: 'secret-value' })).toContain(n);
    expect(geminiKeyEnvProblem({ GOOGLE_API_KEY: '' })).toContain('GOOGLE_API_KEY');
    expect(geminiKeyEnvProblem({ gemini_api_key: 'x' })).toContain('gemini_api_key');
    const both = geminiKeyEnvProblem({ GEMINI_API_KEY: 'a', GOOGLE_API_KEY: 'b' })!;
    expect(both).toContain('GEMINI_API_KEY');
    expect(both).toContain('GOOGLE_API_KEY');
    expect(geminiKeyEnvProblem({ GEMINI_API_KEY: 'secret-value' })).not.toContain('secret-value');
    expect(geminiKeyEnvProblem({ GEMINI_API_KEY: 'x' })).toMatch(/fake Gemini/);
  });
});

describe('fileDataDirAuth: the kind a dev data folder was first used with, kept in the folder', () => {
  let dir: string;
  beforeEach(async () => {
    dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg dev kind ü-')));
  });
  afterEach(async () => {
    await removeTree(dir);
  });

  it('a missing or empty folder has none; record writes it once (0600), a later record never changes it', async () => {
    const a = fileDataDirAuth();
    expect(await a.read(path.join(dir, 'not yet'))).toBeNull();
    expect(await a.read(dir)).toBeNull();
    await a.record(dir, 'password');
    expect(await a.read(dir)).toBe('password');
    expect(fs.readFileSync(path.join(dir, DEV_AUTH_FILE), 'utf8')).toBe('password\n');
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, DEV_AUTH_FILE)).mode & 0o777).toBe(0o600);
    await a.record(dir, 'github');
    expect(await a.read(dir)).toBe('password');
  });

  it('a folder from before the record (or with a damaged one): its profiles tell — GitHub ids below 2^50, password ids above', async () => {
    const a = fileDataDirAuth();
    await fsp.mkdir(path.join(dir, 'users', '1001'), { recursive: true });
    await fsp.writeFile(path.join(dir, 'users', '.seq'), '2\n');
    expect(await a.read(dir)).toBe('github');
    await fsp.writeFile(path.join(dir, DEV_AUTH_FILE), 'ldap\n');
    expect(await a.read(dir)).toBe('github');
    const pw = path.join(dir, 'pw');
    await fsp.mkdir(path.join(pw, 'users', String(2 ** 50 + 1)), { recursive: true });
    expect(await a.read(pw)).toBe('password');
    // both kinds: nothing to go by
    await fsp.mkdir(path.join(pw, 'users', '1002'));
    expect(await a.read(pw)).toBeNull();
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
      // from the sources without --og-dir: no picture (spec §13.14)
      expect(landing.body).not.toContain('og:image');
      // signed out, the dashboard sends the browser to the sign-in
      expect((await get('/alice/')).status).toBe(302);
      // (spec §13.13) alice's site host is the gateway's site host: nothing published yet, its 404 (not the 421 of an
      // unknown host); the publish domain itself sends visitors to halugraph
      const site = await new Promise<{ status: number; location?: string }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: '/', headers: { host: `alice.hlgpub.localhost:${port}` } }, (res) => {
          res.resume();
          res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
        });
        req.on('error', reject);
        req.end();
      });
      expect(site.status).toBe(404);
      expect(out.join('\n')).toContain(`  Sites:    http://alice.hlgpub.localhost:${port}/`);
      stop();
      expect(await run).toBe(0);
      // the folder is now a GitHub one: --auth password on it is refused before anything starts
      const again: string[] = [];
      expect(await runDev(['--auth', 'password', '--data-dir', path.join(home, 'data')], { out: (l) => again.push(l), err: (l) => again.push(l), waitForStop: () => Promise.resolve() })).toBe(1);
      expect(again.join('\n')).toMatch(/first used with --auth github/);
    } finally {
      if (prevHome === undefined) delete process.env.HALUGRAPH_HOME;
      else process.env.HALUGRAPH_HOME = prevHome;
      await removeTree(home);
    }
  }, 120_000);

  it('--auth password --og-dir: signs alice in with alice-demo (a wrong password is refused), shows the picture of --og-dir, then stops cleanly', async () => {
    const home = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-dev-pw-')));
    const prevHome = process.env.HALUGRAPH_HOME;
    process.env.HALUGRAPH_HOME = path.join(home, 'hlghome');
    try {
      // the link-preview pictures (spec §13.14 Local use): runDev → the harness → the gateway
      const ogDir = path.join(home, 'og pictures ✨');
      await fsp.mkdir(ogDir);
      const [x1, x2] = [ogPng(1200, 630), ogPng(2400, 1260, 1)];
      await fsp.writeFile(path.join(ogDir, 'editor.png'), x1);
      await fsp.writeFile(path.join(ogDir, 'editor@2x.png'), x2);
      const out: string[] = [];
      let stop!: () => void;
      const stopped = new Promise<void>((r) => (stop = r));
      let exited: number | null = null;
      const run = runDev(['--auth', 'password', '--data-dir', path.join(home, 'data'), '--og-dir', ogDir], { out: (l) => out.push(l), err: (l) => out.push(l), waitForStop: () => stopped });
      void run.then((code) => (exited = code));
      const url = await vi.waitFor(
        () => {
          if (exited !== null) return `exited ${exited}`;
          const m = /(http:\/\/hlg\.localhost:\d+)\//.exec(out.join('\n'));
          if (!m) throw new Error(`not ready:\n${out.join('\n')}`);
          return m[1];
        },
        { timeout: 60_000, interval: 100 },
      );
      expect(url, out.join('\n')).toMatch(/^http:/);
      const port = Number(new URL(url).port);
      const send = (method: string, p: string, body?: string) =>
        new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
          const headers: Record<string, string> = { host: `hlg.localhost:${port}` };
          if (body !== undefined) Object.assign(headers, { origin: url, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'content-length': String(Buffer.byteLength(body)) });
          const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
            let text = '';
            res.setEncoding('utf8').on('data', (d: string) => (text += d));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text, headers: res.headers }));
          });
          req.on('error', reject);
          req.end(body);
        });
      const landing = await send('GET', '/');
      expect(landing.status).toBe(200);
      expect(landing.body).not.toMatch(/GitHub/);
      // the picture of --og-dir: og:image names its content, the 2× one is in the srcset, and the gateway serves both
      const og = `${url}/_/og/editor-${ogHash(x1)}.png`;
      const og2 = `${url}/_/og/editor-${ogHash(x2)}.png`;
      expect(landing.body).toContain(`<meta property="og:image" content="${og}">`);
      expect(landing.body).toContain(`srcset="${og} 1200w, ${og2} 2400w"`);
      for (const [u, bytes] of [[og, x1], [og2, x2]] as const) {
        const pic = await new Promise<{ status: number; type: string; body: Buffer }>((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port, path: new URL(u).pathname, headers: { host: `hlg.localhost:${port}` } }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (d: Buffer) => chunks.push(d));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks) }));
          });
          req.on('error', reject);
          req.end();
        });
        expect([pic.status, pic.type], u).toEqual([200, 'image/png']);
        expect(pic.body.equals(bytes), u).toBe(true);
      }
      const wrong = await send('POST', '/_/auth/password', JSON.stringify({ login: 'alice', password: 'bob-demo' }));
      expect(wrong.status).toBe(401);
      const ok = await send('POST', '/_/auth/password', JSON.stringify({ login: 'alice', password: 'alice-demo' }));
      expect(ok.status, ok.body).toBe(200);
      expect(JSON.parse(ok.body)).toEqual({ redirect: '/alice/' });
      expect(String(ok.headers['set-cookie'])).toMatch(/hlg_session=/);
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
