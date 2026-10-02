import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AlreadyRunningError, StartupError, type RunningServer, type StartOptions } from '../../server/server';
import { removeTree } from '../../server/testSpawn';
import { hostedStartOptions, parseProjectServerSpec, runProjectServer } from './projectServer';
import type { ProjectServerSpec } from './runner';

const TOKEN = 'Z'.repeat(43);
let dir: string;
beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg project server-'));
});
afterEach(async () => {
  await removeTree(dir);
});

function spec(over: Record<string, unknown> = {}): ProjectServerSpec & Record<string, unknown> {
  return {
    root: path.join(dir, 'projects', 'my-synth'),
    publicOrigin: 'https://halugraph.com',
    maxAttachmentMb: 50,
    hosted: {
      publicUrl: 'https://halugraph.com/skmp/my-synth/',
      basePath: '/skmp/my-synth',
      storageScope: '1.abcdefabcdef',
      login: 'skmp',
      project: 'my-synth',
      dashboardUrl: 'https://halugraph.com/skmp/',
      signInUrl: 'https://halugraph.com/_/auth/login?return=%2Fskmp%2Fmy-synth%2F',
      version: '0.1.0',
    },
    previewBaseUrl: 'https://abcdefghijklmnop.halugraph-preview.com/preview/',
    codexSandbox: 'none',
    ...over,
  } as ProjectServerSpec & Record<string, unknown>;
}

async function specFile(value: unknown): Promise<string> {
  const f = path.join(dir, 'spec.json');
  await fsp.writeFile(f, JSON.stringify(value));
  return f;
}

/** A RunningServer stand-in: closes when `close()` is called. */
function fakeServer(token: unknown = TOKEN): RunningServer & { closeCalls: number } {
  let resolve!: () => void;
  const closed = new Promise<void>((r) => (resolve = r));
  const s = {
    url: 'http://127.0.0.1:41234/',
    previewBaseUrl: 'http://127.0.0.1:41235/preview/',
    terminalToken: token,
    closed,
    closeCalls: 0,
    async close() {
      s.closeCalls++;
      resolve();
    },
  };
  return s as unknown as RunningServer & { closeCalls: number };
}

describe('the project-server spec (spec §13.1)', () => {
  it('accepts a full spec and drops unknown fields', () => {
    const s = spec({ extra: 'x' });
    const parsed = parseProjectServerSpec(s);
    expect(parsed).toEqual({ root: s.root, publicOrigin: s.publicOrigin, maxAttachmentMb: 50, hosted: s.hosted, previewBaseUrl: s.previewBaseUrl, codexSandbox: 'none' });
  });
  it('refuses a relative root and every invalid field', () => {
    expect(parseProjectServerSpec(spec({ root: 'relative/path' }))).toMatch(/absolute/);
    expect(parseProjectServerSpec(null)).toMatch(/object/);
    expect(parseProjectServerSpec(spec({ codexSandbox: 'off' }))).toMatch(/codexSandbox/);
    expect(parseProjectServerSpec(spec({ publicOrigin: 'https://halugraph.com/' }))).toMatch(/publicOrigin/);
    expect(parseProjectServerSpec(spec({ maxAttachmentMb: 100 }))).toMatch(/maxAttachmentMb/);
  });
  it('builds the hosted StartOptions of spec §13.1', () => {
    const s = spec() as ProjectServerSpec;
    const log = (): void => undefined;
    expect(hostedStartOptions(s, log)).toEqual({
      root: s.root,
      host: '127.0.0.1',
      port: 0,
      explicitPort: true,
      previewPort: 0,
      open: false,
      uiDir: null,
      allowOrigins: ['https://halugraph.com'],
      maxAttachmentMb: 50,
      hosted: { info: s.hosted, previewBaseUrl: s.previewBaseUrl, codexSandbox: 'none' },
      log,
    });
  });
  it('passes the push mode on to startServer (auth: password: Push runs in the workspace, spec §13.8)', () => {
    const base = spec();
    for (const s of [spec({ push: 'workspace' }), spec({ hosted: { ...base.hosted, push: 'workspace' } }), spec({ push: 'workspace', hosted: { ...base.hosted, push: 'workspace' } })]) {
      const parsed = parseProjectServerSpec(s);
      if (typeof parsed === 'string') throw new Error(parsed);
      expect(parsed.push).toBe('workspace');
      expect(parsed.hosted.push).toBe('workspace');
      const hosted = hostedStartOptions(parsed, () => undefined).hosted!;
      expect(hosted.push).toBe('workspace');
      expect(hosted.info.push).toBe('workspace');
    }
    // absent (auth: github): nothing is added, the server's default (gateway) holds
    const plain = parseProjectServerSpec(spec());
    if (typeof plain === 'string') throw new Error(plain);
    expect('push' in plain).toBe(false);
    expect('push' in hostedStartOptions(plain, () => undefined).hosted!).toBe(false);
    // a value other than gateway / workspace, or two that disagree, is refused
    expect(parseProjectServerSpec(spec({ push: 'origin' }))).toMatch(/push/);
    expect(parseProjectServerSpec(spec({ hosted: { ...base.hosted, push: 'x' } }))).toMatch(/hosted\.push/);
    expect(parseProjectServerSpec(spec({ push: 'gateway', hosted: { ...base.hosted, push: 'workspace' } }))).toMatch(/push/);
  });
});

describe('runProjectServer', () => {
  it('prints the ready line with both ports and the terminal token, and returns 0 once the server closed', async () => {
    const out: string[] = [];
    const server = fakeServer();
    let opts: StartOptions | undefined;
    const run = runProjectServer([await specFile(spec())], {
      start: async (o) => {
        opts = o;
        return server;
      },
      out: (l) => out.push(l),
      err: () => undefined,
      forceExit: false,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(out).toEqual([JSON.stringify({ ready: { port: 41234, previewPort: 41235, terminalToken: TOKEN } })]);
    expect(opts).toMatchObject({ host: '127.0.0.1', port: 0, uiDir: null });
    await server.close();
    expect(await run).toBe(0);
  });
  it('stops on SIGTERM', async () => {
    const server = fakeServer();
    const run = runProjectServer([await specFile(spec())], { start: async () => server, out: () => undefined, err: () => undefined, forceExit: false });
    await new Promise((r) => setTimeout(r, 20));
    process.emit('SIGTERM', 'SIGTERM');
    expect(await run).toBe(0);
    expect(server.closeCalls).toBe(1);
  });
  it('a server already running for the project → {"alreadyRunning"} and exit code 3', async () => {
    const out: string[] = [];
    const code = await runProjectServer([await specFile(spec())], {
      start: async () => {
        throw new AlreadyRunningError('/p', 'http://127.0.0.1:5000/', 4321);
      },
      out: (l) => out.push(l),
      err: () => undefined,
      forceExit: false,
    });
    expect(code).toBe(3);
    expect(JSON.parse(out[0])).toEqual({ alreadyRunning: { pid: 4321, url: 'http://127.0.0.1:5000/' } });
  });
  it('a startup error → {"error"} with the hint and exit code 1', async () => {
    const out: string[] = [];
    const code = await runProjectServer([await specFile(spec())], {
      start: async () => {
        throw new StartupError('git is not installed', 'install git');
      },
      out: (l) => out.push(l),
      err: () => undefined,
      forceExit: false,
    });
    expect(code).toBe(1);
    expect(JSON.parse(out[0])).toEqual({ error: { message: 'git is not installed', hint: 'install git' } });
  });
  it('a server without a usable terminal token is closed again and reported', async () => {
    const out: string[] = [];
    const server = fakeServer('short');
    const code = await runProjectServer([await specFile(spec())], { start: async () => server, out: (l) => out.push(l), err: () => undefined, forceExit: false });
    expect(code).toBe(1);
    expect(server.closeCalls).toBe(1);
    expect(JSON.parse(out[0]).error.message).toMatch(/terminal token/);
  });
  it('refuses bad arguments, a missing or invalid spec', async () => {
    const quiet = { out: () => undefined, err: () => undefined, forceExit: false, start: async () => fakeServer() };
    expect(await runProjectServer([], quiet)).toBe(2);
    expect(await runProjectServer(['--exit-with-stdin'], quiet)).toBe(2);
    expect(await runProjectServer([await specFile(spec()), '--bogus'], quiet)).toBe(2);
    expect(await runProjectServer([path.join(dir, 'missing.json')], quiet)).toBe(1);
    expect(await runProjectServer([await specFile({ root: '/x' })], quiet)).toBe(1);
    await fsp.writeFile(path.join(dir, 'bad.json'), '{not json');
    expect(await runProjectServer([path.join(dir, 'bad.json')], quiet)).toBe(1);
  });
});
