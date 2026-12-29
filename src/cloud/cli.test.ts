import { CLOUD_SUBCOMMANDS, run, type RunOptions } from './cli';

function io(over: Partial<RunOptions> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: { sub: string; argv: string[] }[] = [];
  const loaders = Object.fromEntries(
    CLOUD_SUBCOMMANDS.map((sub) => [
      sub,
      async () => async (argv: string[]) => {
        calls.push({ sub, argv });
        return sub === 'doctor' ? 2 : 0;
      },
    ]),
  );
  return { out, err, calls, o: { platform: 'linux', stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l), loaders, ...over } as RunOptions };
}

describe('halugraph-cloud (spec §13.1)', () => {
  it('lists every subcommand of the spec', () => {
    expect([...CLOUD_SUBCOMMANDS].sort()).toEqual(['acl', 'ai', 'ai-broker', 'audit', 'brand', 'cdkeys', 'dev', 'doctor', 'downloads', 'gateway', 'job', 'project-server', 'sites', 'users', 'volume', 'workspace', 'workspaces', 'wsd'].sort());
  });

  it.each(CLOUD_SUBCOMMANDS.map((s) => [s]))('dispatches %s with the rest of the arguments and returns its exit code', async (sub) => {
    const t = io();
    const code = await run([sub, '--config', '/etc/x y/cloud.yaml', 'ü'], t.o);
    expect(t.calls).toEqual([{ sub, argv: ['--config', '/etc/x y/cloud.yaml', 'ü'] }]);
    expect(code).toBe(sub === 'doctor' ? 2 : 0);
  });

  it('--help, -h and help print the usage (exit 0); no subcommand prints it to stderr (exit 2)', async () => {
    for (const a of [['--help'], ['-h'], ['help']]) {
      const t = io();
      expect(await run(a, t.o)).toBe(0);
      expect(t.out.join('\n')).toMatch(/gateway/);
      expect(t.out.join('\n')).toMatch(/project-server/);
      // password sign-in (spec §13.3): the ACL's password commands and the dev setup's --auth password
      expect(t.out.join('\n')).toMatch(/acl passwd <login>/);
      expect(t.out.join('\n')).toMatch(/acl hash/);
      expect(t.out.join('\n')).toMatch(/--auth password/);
      // published sites (spec §13.13): the host CLI's takedowns; *(featured)* the Featured page's pins (§13.16)
      expect(t.out.join('\n')).toMatch(/^\s+sites\s+sites \{list,unpublish,block,unblock,featured,pin,unpin,rebuild-index\}: .*Featured page.*§13\.16/m);
      // dev: a fake GitHub, or passwords — never "a fake GitHub" for both
      const dev = t.out.join('\n').split('\n').find((l) => /^\s+dev\s/.test(l));
      expect(dev).toMatch(/fake GitHub, or .*--auth password/);
    }
    const t = io();
    expect(await run([], t.o)).toBe(2);
    expect(t.err.join('\n')).toMatch(/usage/);
  });

  it('an unknown subcommand → exit 2 naming it', async () => {
    const t = io();
    expect(await run(['gatway'], t.o)).toBe(2);
    expect(t.err.join('\n')).toMatch(/unknown subcommand "gatway"/);
    expect(t.calls).toEqual([]);
  });

  it('Windows: exit 1 with the platform message, nothing dispatched (counterpart of the Linux-only cloud tests)', async () => {
    const t = io({ platform: 'win32' });
    expect(await run(['gateway'], t.o)).toBe(1);
    expect(t.err).toEqual(['halugraph-cloud: cloud mode runs on Linux only (spec §13)']);
    expect(t.calls).toEqual([]);
    expect(await run(['--help'], io({ platform: 'win32' }).o)).toBe(1);
  });

  it('macOS runs (the process backend, spec §13)', async () => {
    const t = io({ platform: 'darwin' });
    expect(await run(['dev'], t.o)).toBe(0);
  });

  it('a subcommand that throws → exit 1 with its message', async () => {
    const t = io();
    t.o.loaders = { ...t.o.loaders, gateway: async () => async () => { throw new Error('boom'); } };
    expect(await run(['gateway'], t.o)).toBe(1);
    expect(t.err.join('\n')).toMatch(/boom/);
  });

  it('the default loaders name modules that exist', async () => {
    const { DEFAULT_LOADERS } = await import('./cli');
    expect(Object.keys(DEFAULT_LOADERS).sort()).toEqual([...CLOUD_SUBCOMMANDS].sort());
  });

  it('(installers) downloads loads `downloads --check` (spec §13.9, §13.14 Downloads): exit 1 for a folder that is not there, 2 without --check', async () => {
    const { DEFAULT_LOADERS } = await import('./cli');
    const runner = await DEFAULT_LOADERS.downloads();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await runner(['--check', '/nonexistent/halugraph downloads ✨'])).toBe(1);
      expect(log).toHaveBeenCalledWith('downloads: refused — the folder /nonexistent/halugraph downloads ✨ does not exist');
      expect(await runner([])).toBe(2);
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('the usage names downloads --check', async () => {
    const t = io();
    await run(['--help'], t.o);
    expect(t.out.join('\n')).toMatch(/ downloads +downloads --check <dir> \[--release <R>\]: /);
  });

  it('(halugraph AI, spec §13.17) the usage names ai-broker (the service) and ai usage (read-only, root)', async () => {
    const t = io();
    await run(['--help'], t.o);
    const text = t.out.join('\n');
    expect(text).toMatch(/^\s+ai-broker\s+halugraph AI's broker: .*halugraph-ai\.service/m);
    expect(text).toMatch(/^\s+ai\s+ai usage \[--day YYYY-MM-DD\] \[--json\]: /m);
    // the name is always lower-case
    expect(text).not.toMatch(/Halugraph AI/);
  });

  it('(halugraph AI) ai-broker loads runAiBroker, ai loads runAiUsage (whose --help prints its usage)', async () => {
    const { DEFAULT_LOADERS } = await import('./cli');
    const { runAiBroker } = await import('./ai/server');
    const { runAiUsage, AI_USAGE_HELP } = await import('./ai/usageCli');
    expect(await DEFAULT_LOADERS['ai-broker']()).toBe(runAiBroker);
    const ai = await DEFAULT_LOADERS.ai();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await ai(['--help'])).toBe(0);
      expect(log).toHaveBeenCalledWith(AI_USAGE_HELP);
    } finally {
      log.mockRestore();
    }
    expect(typeof runAiUsage).toBe('function');
  });

  it('sites loads the host CLI of published sites (spec §13.13), whose --help prints its usage', async () => {
    const { DEFAULT_LOADERS } = await import('./cli');
    const { SITES_USAGE } = await import('./gateway/sitesCli');
    const runner = await DEFAULT_LOADERS.sites();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      expect(await runner(['--help'])).toBe(0);
      expect(log).toHaveBeenCalledWith(SITES_USAGE);
    } finally {
      log.mockRestore();
    }
  });
});
