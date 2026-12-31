import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AlreadyRunningError, StartupError, startServer, type RunningServer, type StartOptions } from '../../server/server';
import { removeTree } from '../../server/testSpawn';
import { readAgentFilesRecord, recordPulledAgentFiles, removeAgentFilesRecord, writeAgentFilesRecord } from './agentFiles';
import { diskRefusal } from '../../shared/cloudNames';
import { usageGate } from '../gateway/usage';
import { createAgentCompileGate, DISK_STATE_MAX_AGE_MS, hostedStartOptions, parseProjectServerSpec, readDiskState, runProjectServer, type StatfsNumbers } from './projectServer';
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
      hosted: { info: s.hosted, previewBaseUrl: s.previewBaseUrl, codexSandbox: 'none', agentFiles: readAgentFilesRecord, dismissAgentFiles: removeAgentFilesRecord, pulledAgentFiles: recordPulledAgentFiles, agentCompileGate: expect.any(Function) },
      log,
    });
  });
  it('(agent compiles) takes the disk state file: an absolute path; anything else refuses the spec', () => {
    const file = path.join(dir, 'hlg-disk-abcdef', 'disk.json');
    const parsed = parseProjectServerSpec(spec({ diskStateFile: file }));
    if (typeof parsed === 'string') throw new Error(parsed);
    expect(parsed.diskStateFile).toBe(file);
    const plain = parseProjectServerSpec(spec());
    if (typeof plain === 'string') throw new Error(plain);
    expect('diskStateFile' in plain).toBe(false);
    for (const bad of ['disk.json', '', 42, null, `/tmp/${'x'.repeat(5000)}`, '/tmp/a\u0000b']) {
      expect(parseProjectServerSpec(spec({ diskStateFile: bad })), JSON.stringify(bad)).toMatch(/diskStateFile/);
    }
  });
  it('(M7, zip) hands the project server the agent-files record: read and Hide this note (spec §11.6, §13.15)', async () => {
    const parsed = parseProjectServerSpec(spec());
    if (typeof parsed === 'string') throw new Error(parsed);
    const hosted = hostedStartOptions(parsed, () => undefined).hosted!;
    expect(hosted.agentFiles).toBe(readAgentFilesRecord);
    expect(hosted.dismissAgentFiles).toBe(removeAgentFilesRecord);
    expect(hosted.pulledAgentFiles).toBe(recordPulledAgentFiles);
    const root = path.join(dir, 'p');
    await fsp.mkdir(path.join(root, '.git'), { recursive: true });
    expect(await hosted.agentFiles!(root)).toBeNull();
    await writeAgentFilesRecord(root, { changed: ['.mcp.json'], count: 1 }, 'github');
    expect(await hosted.agentFiles!(root)).toEqual({ changed: ['.mcp.json'], count: 1, source: 'github' });
    await hosted.dismissAgentFiles!(root);
    expect(await hosted.agentFiles!(root)).toBeNull();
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
  it('(brands, spec §13.18) takes the names of the site, and refuses what are none', () => {
    const names = { name: 'Sample Studio', site: 'studio.example.org', aiName: 'Sample AI', ownAi: false };
    expect(parseProjectServerSpec(spec({ names }))).toMatchObject({ names });
    expect('names' in (parseProjectServerSpec(spec()) as object)).toBe(false);
    for (const bad of [null, 'x', { ...names, name: '<b>' }]) expect(parseProjectServerSpec(spec({ names: bad }))).toMatch(/names/);
  });
  it('(brands, spec §13.18) hands the offered AIs to startServer as hosted.agents; absent stays absent', () => {
    for (const agents of [['site', 'codex'], []]) {
      const parsed = parseProjectServerSpec(spec({ agents }));
      if (typeof parsed === 'string') throw new Error(parsed);
      expect(hostedStartOptions(parsed, () => undefined).hosted!.agents).toEqual(agents);
    }
    const plain = parseProjectServerSpec(spec());
    if (typeof plain === 'string') throw new Error(plain);
    expect('agents' in plain || 'agents' in hostedStartOptions(plain, () => undefined).hosted!).toBe(false);
    expect(parseProjectServerSpec(spec({ agents: 'site' }))).toMatch(/agents/);
  });
  it('(halugraph AI, spec §13.17 Start options) takes the workspace\'s OpenCode files and hands them to startServer as hosted.ai', () => {
    const ai = { model: 'gemini-3.8-flash', opencodeConfig: '/tmp/halugraph-ai/opencode.json', launcher: '/tmp/halugraph-ai/opencode' };
    const parsed = parseProjectServerSpec(spec({ ai: { ...ai, extra: 'dropped' } }));
    if (typeof parsed === 'string') throw new Error(parsed);
    expect(parsed.ai).toEqual(ai);
    expect(hostedStartOptions(parsed, () => undefined).hosted!.ai).toEqual(ai);
    // the process backend's paths (spaces, non-ASCII) are fine
    const dev = { model: 'gemini-3-pro-preview', opencodeConfig: '/data dir ä/run/7/ai-files/opencode.json', launcher: '/data dir ä/run/7/ai-files/opencode' };
    const parsedDev = parseProjectServerSpec(spec({ ai: dev }));
    const several = { ...ai, models: [ai.model, 'gemini-helium'] };
    const parsedSeveral = parseProjectServerSpec(spec({ ai: several }));
    if (typeof parsedSeveral === 'string') throw new Error(parsedSeveral);
    expect(parsedSeveral.ai).toEqual(several);
    expect(hostedStartOptions(parsedSeveral, () => undefined).hosted!.ai).toEqual(several);
    if (typeof parsedDev === 'string') throw new Error(parsedDev);
    expect(parsedDev.ai).toEqual(dev);
    // (the local model) its id and name; a malformed one is left out, the rest stays
    const local = { model: 'local-test-35b', name: 'Test 35B' };
    for (const [given, kept] of [
      [{ ...local, contextTokens: 1 }, { ...ai, local }],
      [{ ...local, model: ai.model }, ai],
      [null, ai],
    ]) {
      const withLocal = parseProjectServerSpec(spec({ ai: { ...ai, local: given } }));
      if (typeof withLocal === 'string') throw new Error(withLocal);
      expect(withLocal.ai).toStrictEqual(kept);
      expect(hostedStartOptions(withLocal, () => undefined).hosted!.ai).toEqual(kept);
    }
    // absent stays absent, all the way to startServer
    const plain = parseProjectServerSpec(spec());
    if (typeof plain === 'string') throw new Error(plain);
    expect('ai' in plain).toBe(false);
    expect('ai' in hostedStartOptions(plain, () => undefined).hosted!).toBe(false);
    // the start options' `ai` (model, thinking, limits) is not the spec's: the spec's own shape is checked
    for (const bad of [
      null,
      'gemini-3.8-flash',
      { model: 'gemini-3.8-flash', thinking: 'medium', contextTokens: 1048576, maxOutputTokens: 32000 },
      { ...ai, models: [] },
      { ...ai, models: ['gemini-helium', ai.model] },
      { ...ai, models: [ai.model, ai.model] },
      { ...ai, models: [ai.model, 'x'] },
      { ...ai, models: [ai.model, 'gemini-a', 'gemini-b', 'gemini-c', 'gemini-d'] },
      { ...ai, models: 'gemini-3.8-flash' },
      { ...ai, model: 'x' },
      { ...ai, model: "gemini-3'x" },
      { ...ai, opencodeConfig: 'opencode.json' },
      { ...ai, launcher: './opencode' },
      { ...ai, launcher: '' },
      { ...ai, launcher: 42 },
      { ...ai, launcher: '/tmp/a\u0000b' },
      { ...ai, opencodeConfig: `/tmp/${'x'.repeat(5000)}` },
      { model: ai.model, opencodeConfig: ai.opencodeConfig },
    ]) {
      expect(parseProjectServerSpec(spec({ ai: bad })), JSON.stringify(bad)).toMatch(/^ai\b/);
    }
  });
});

describe('HostedInfo.publishUrl (spec §13.13): the spec → startServer → ProjectInfo.hosted', () => {
  const url = 'https://skmp.halugraph.cc/my-synth/';
  it('is parsed and passed on in hosted.info; absent stays absent; a non-http(s) URL refuses the spec', () => {
    const base = spec();
    const parsed = parseProjectServerSpec(spec({ hosted: { ...base.hosted, publishUrl: url } }));
    if (typeof parsed === 'string') throw new Error(parsed);
    expect(parsed.hosted.publishUrl).toBe(url);
    expect(hostedStartOptions(parsed, () => undefined).hosted!.info.publishUrl).toBe(url);
    const plain = parseProjectServerSpec(base);
    if (typeof plain === 'string') throw new Error(plain);
    expect('publishUrl' in plain.hosted).toBe(false);
    expect(parseProjectServerSpec(spec({ hosted: { ...base.hosted, publishUrl: 'javascript:alert(1)' } }))).toMatch(/hosted\.publishUrl/);
  });

  it('reaches ProjectInfo.hosted of a real project server (GET /api/project)', async () => {
    // a real server in-process, hermetic: its own HALUGRAPH_HOME and an empty git configuration
    const saved = process.env.HALUGRAPH_HOME;
    process.env.HALUGRAPH_HOME = path.join(dir, 'hlghome');
    const gitconfig = path.join(dir, 'gitconfig');
    await fsp.writeFile(gitconfig, '');
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1', HOME: dir, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
    for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
    let server: RunningServer | undefined;
    try {
      const base = spec();
      const out: string[] = [];
      const run = runProjectServer([await specFile(spec({ hosted: { ...base.hosted, publishUrl: url } }))], {
        start: async (o) => (server = await startServer({ ...o, git: { env } })),
        out: (l) => out.push(l),
        err: () => undefined,
        forceExit: false,
      });
      await vi.waitFor(() => expect(out.length).toBeGreaterThan(0), { timeout: 20_000 });
      const ready = JSON.parse(out[0]) as { ready?: { port: number } };
      expect(ready.ready).toBeDefined();
      const info = (await (await fetch(`http://127.0.0.1:${ready.ready!.port}/api/project`)).json()) as { hosted?: Record<string, unknown> };
      expect(info.hosted?.publishUrl).toBe(url);
      expect(info.hosted?.publicUrl).toBe(base.hosted.publicUrl);
      await server!.close();
      expect(await run).toBe(0);
    } finally {
      await server?.close().catch(() => undefined);
      if (saved === undefined) delete process.env.HALUGRAPH_HOME;
      else process.env.HALUGRAPH_HOME = saved;
    }
  }, 30_000);
});

describe('(halugraph AI, spec §13.17) the spec\'s ai → startServer', () => {
  it('a real project server takes the hand-over (its own check of hosted.ai passes) and starts', async () => {
    const saved = process.env.HALUGRAPH_HOME;
    process.env.HALUGRAPH_HOME = path.join(dir, 'hlghome');
    const gitconfig = path.join(dir, 'gitconfig');
    await fsp.writeFile(gitconfig, '');
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1', HOME: dir, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
    for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
    const files = path.join(dir, 'ai files');
    await fsp.mkdir(files);
    const ai = { model: 'gemini-3.8-flash', opencodeConfig: path.join(files, 'opencode.json'), launcher: path.join(files, 'opencode') };
    await fsp.writeFile(ai.opencodeConfig, '{}', { mode: 0o600 });
    await fsp.writeFile(ai.launcher, '#!/bin/sh\n', { mode: 0o700 });
    let server: RunningServer | undefined;
    let seen: StartOptions | undefined;
    try {
      const out: string[] = [];
      const run = runProjectServer([await specFile(spec({ ai }))], {
        start: async (o) => {
          seen = o;
          return (server = await startServer({ ...o, git: { env } }));
        },
        out: (l) => out.push(l),
        err: () => undefined,
        forceExit: false,
      });
      await vi.waitFor(() => expect(out.length).toBeGreaterThan(0), { timeout: 20_000 });
      expect(JSON.parse(out[0])).toHaveProperty('ready');
      expect(seen?.hosted?.ai).toEqual(ai);
      await server!.close();
      expect(await run).toBe(0);
    } finally {
      await server?.close().catch(() => undefined);
      if (saved === undefined) delete process.env.HALUGRAPH_HOME;
      else process.env.HALUGRAPH_HOME = saved;
    }
  }, 30_000);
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
    // the ready line comes after reading the spec file: waited for, never a fixed pause (a busy machine)
    await vi.waitFor(() => expect(out).toHaveLength(1));
    expect(out).toEqual([JSON.stringify({ ready: { port: 41234, previewPort: 41235, terminalToken: TOKEN } })]);
    expect(opts).toMatchObject({ host: '127.0.0.1', port: 0, uiDir: null });
    await server.close();
    expect(await run).toBe(0);
  });
  it('stops on SIGTERM', async () => {
    const server = fakeServer();
    const out: string[] = [];
    const run = runProjectServer([await specFile(spec())], { start: async () => server, out: (l) => out.push(l), err: () => undefined, forceExit: false });
    // the signal handlers are installed right after the ready line
    await vi.waitFor(() => expect(out).toHaveLength(1));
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

describe.skipIf(process.platform === 'win32')('(agent compiles) the hosted gate of the agent\'s compile requests (spec §13.5; cloud mode is Linux-only)', () => {
  const GIB = 1024 ** 3;
  const NOW = Date.parse('2026-10-01T10:05:00.000Z');
  const FULL = { status: 507, error: 'your workspace is full (49.5 of 50 GB)', hint: 'Delete old compiles (Compiles panel) or projects (dashboard), or empty the trash.' };
  const HOST = { status: 507, error: 'halugraph.com is low on disk space', hint: 'The administrator has been told. Saving still works; uploads, compiles and new projects wait until there is room.' };
  const state = (over: Record<string, unknown> = {}) => ({ level: 'ok', usedBytes: 10 * GIB, quotaBytes: 50 * GIB, hostLow: false, measuredAt: '2026-10-01T10:04:00.000Z', ...over });
  /** A statfs of a 1000-block volume (4 KiB blocks) with `usedPct` % of the blocks and `inodePct` % of 1000 inodes used. */
  const volume = (usedPct: number, inodePct = 0): StatfsNumbers => ({ bsize: 4096, blocks: 1000, bfree: 1000 - usedPct * 10, bavail: 1000 - usedPct * 10, files: 1000, ffree: 1000 - inodePct * 10 });
  let file: string;
  let statfsCalls: string[];
  let measured: StatfsNumbers | Error;

  beforeEach(async () => {
    await fsp.mkdir(path.join(dir, 'hlg-disk-abcdef'), { mode: 0o700 });
    file = path.join(dir, 'hlg-disk-abcdef', 'disk.json');
    statfsCalls = [];
    measured = volume(10);
  });
  const gate = (stateFile: string | undefined = file) =>
    createAgentCompileGate({
      stateFile,
      root: path.join(dir, 'projects', 'my-synth'),
      now: () => NOW,
      statfs: async (p) => {
        statfsCalls.push(p);
        if (measured instanceof Error) throw measured;
        return measured;
      },
    });
  const write = (v: unknown) => fsp.writeFile(file, typeof v === 'string' || Buffer.isBuffer(v) ? v : JSON.stringify(v), { mode: 0o600 });

  it('host low → 507 with the gateway\'s host text, whatever the volume says', async () => {
    for (const level of ['ok', 'full']) {
      await write(state({ level, usedBytes: 49.5 * GIB, hostLow: true }));
      expect(await gate()()).toEqual(HOST);
    }
    // a stale file: the host rule still holds (only the gateway lifts it)
    await write(state({ hostLow: true, measuredAt: '2026-09-01T00:00:00.000Z' }));
    expect(await gate()()).toEqual(HOST);
    await write({ level: null, usedBytes: null, quotaBytes: null, hostLow: true, measuredAt: null });
    expect(await gate()()).toEqual(HOST);
  });
  it('full → 507 with the gateway\'s full text and the file\'s numbers; ok / warn / critical → allowed; no statfs then', async () => {
    measured = volume(99); // never asked: the file has a fresh measurement
    await write(state({ level: 'full', usedBytes: 49.5 * GIB }));
    expect(await gate()()).toEqual(FULL);
    for (const level of ['ok', 'warn', 'critical']) {
      await write(state({ level }));
      expect(await gate()()).toBeNull();
    }
    expect(statfsCalls).toEqual([]);
  });
  it('words it byte for byte like the gateway (usageGate) and the shared diskRefusal', async () => {
    const u = { usedBytes: 49.5 * GIB, quotaBytes: 50 * GIB, ratio: 0.99, level: 'full' as const, measuredAt: '2026-10-01T10:04:00.000Z' };
    const body = (e: ReturnType<typeof usageGate>) => e && { status: e.status, error: e.message, hint: e.hint };
    await write(state({ level: 'full', usedBytes: u.usedBytes, quotaBytes: u.quotaBytes }));
    expect(await gate()()).toEqual(body(usageGate(u, false)));
    await write(state({ hostLow: true }));
    expect(await gate()()).toEqual(body(usageGate(u, true)));
    expect(await gate()()).toEqual(diskRefusal({ level: 'ok', usedBytes: 0, quotaBytes: 0, hostLow: true }));
  });
  it('reads the file for each request: a change applies at the next one', async () => {
    const g = gate();
    await write(state({ level: 'full', usedBytes: 49.5 * GIB }));
    expect(await g()).toEqual(FULL);
    await write(state());
    expect(await g()).toBeNull();
    await write(state({ hostLow: true }));
    expect(await g()).toEqual(HOST);
  });

  describe('without a valid file: statfs of the project\'s volume (bytes and inodes, the higher ratio, ≥ 98 % → full)', () => {
    const cases: [string, () => Promise<unknown>, string?][] = [
      ['no file', async () => undefined],
      ['no file named in the spec', async () => undefined, 'none'],
      ['the folder is gone', async () => fsp.rm(path.dirname(file), { recursive: true })],
      ['malformed JSON', async () => write('{"level":')],
      ['not UTF-8', async () => write(Buffer.concat([Buffer.from(JSON.stringify(state({ hostLow: true })).slice(0, -1)), Buffer.from([0x2c, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])]))],
      ['an empty file', async () => write('')],
      ['a wrong shape', async () => write({ ...state(), hostLow: 'yes' })],
      ['an array', async () => write([state({ hostLow: true })])],
      ['a folder in its place', async () => fsp.mkdir(file)],
      ['no measurement yet (level null)', async () => write({ level: null, usedBytes: null, quotaBytes: null, hostLow: false, measuredAt: null })],
      ['a stale measurement (older than the limit)', async () => write(state({ level: 'ok', measuredAt: new Date(NOW - DISK_STATE_MAX_AGE_MS - 1000).toISOString() }))],
      ['a measurement from the future (a clock off by more than the limit)', async () => write(state({ level: 'ok', measuredAt: new Date(NOW + DISK_STATE_MAX_AGE_MS + 1000).toISOString() }))],
    ];
    it.each(cases)('%s', async (_why, prepare, none) => {
      await prepare();
      const g = gate(none ? undefined : file);
      measured = volume(98);
      expect(await g()).toEqual({ ...FULL, error: `your workspace is full (0 of 0 GB)` });
      measured = volume(10, 98);
      expect((await g())?.error).toBe('your workspace is full (0 of 0 GB)');
      measured = volume(97, 97);
      expect(await g()).toBeNull();
      measured = new Error('ENOSYS');
      expect(await g()).toBeNull(); // statfs failing → allowed (the write fails with ENOSPC as before)
      expect(statfsCalls).toEqual(Array(4).fill(path.join(dir, 'projects', 'my-synth')));
    });
    it('words the statfs numbers like the gateway (GiB, one decimal)', async () => {
      measured = { bsize: 4096, blocks: 50 * 262144, bfree: 0.5 * 262144, bavail: 0, files: 0, ffree: 0 };
      expect(await gate(undefined)()).toEqual(FULL);
    });
    it('a fresh measurement wins over statfs, a stale one does not', async () => {
      measured = volume(99);
      await write(state({ measuredAt: new Date(NOW - DISK_STATE_MAX_AGE_MS + 1000).toISOString() }));
      expect(await gate()()).toBeNull();
      await write(state({ measuredAt: new Date(NOW - DISK_STATE_MAX_AGE_MS - 1000).toISOString() }));
      expect((await gate()())?.status).toBe(507);
    });
  });

  describe('the file is hostile input (the agent can write it): never followed, never large, never blocking', () => {
    it('a link to a valid state → treated as no file', async () => {
      const target = path.join(dir, 'elsewhere.json');
      await fsp.writeFile(target, JSON.stringify(state({ hostLow: true })));
      await fsp.symlink(target, file);
      expect(await readDiskState(file)).toBeNull();
      expect(await gate()()).toBeNull(); // statfs says 10 %
      expect(statfsCalls).toHaveLength(1);
    });
    it('larger than 4 KiB → treated as no file; exactly 4 KiB is read', async () => {
      const json = JSON.stringify(state({ hostLow: true }));
      await write(json + ' '.repeat(4097 - json.length));
      expect((await fsp.stat(file)).size).toBe(4097);
      expect(await readDiskState(file)).toBeNull();
      expect(await gate()()).toBeNull();
      await write(json + ' '.repeat(4096 - json.length));
      expect(await readDiskState(file)).toMatchObject({ hostLow: true });
      expect(await gate()()).toEqual(HOST);
      // a huge sparse file is never read whole
      await fsp.rm(file);
      const fh = await fsp.open(file, 'w');
      await fh.truncate(512 * 1024 * 1024);
      await fh.close();
      expect(await readDiskState(file)).toBeNull();
    });
    it('a FIFO in its place → treated as no file, at once (never blocks waiting for a writer)', async () => {
      execFileSync('mkfifo', [file]);
      expect(await readDiskState(file)).toBeNull();
      expect(await gate()()).toBeNull();
    });
    it('a FIFO whose writer wrote a valid state and closed → still no file: only a regular file is read (POSIX FIFO semantics; the gate is Linux-only, spec §13)', async () => {
      execFileSync('mkfifo', [file]);
      // a reader of our own keeps the pipe's buffer while the writer writes and closes: a plain read would then get
      // the whole state and the end of the stream, like a regular file. Two guards refuse it (`isFile`, and the
      // positional reads fail on a pipe: ESPIPE) — either one alone still refuses it, without both this fails
      const keep = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      try {
        const w = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
        fs.writeSync(w, JSON.stringify(state({ hostLow: true })));
        fs.closeSync(w);
        expect(await readDiskState(file)).toBeNull();
        expect(await gate()()).toBeNull(); // the state still waits in the pipe; statfs says 10 %
        expect(statfsCalls).toHaveLength(1);
      } finally {
        fs.closeSync(keep);
      }
    });
    it('the shape is checked: unknown fields are dropped, a fresh object comes back', async () => {
      await write({ ...state({ level: 'full' }), evil: '<script>' });
      expect(await readDiskState(file)).toEqual(state({ level: 'full' }));
    });
  });

  it('hostedStartOptions wires the gate to the spec\'s file and root', async () => {
    const parsed = parseProjectServerSpec(spec({ diskStateFile: file }));
    if (typeof parsed === 'string') throw new Error(parsed);
    const hosted = hostedStartOptions(parsed, () => undefined).hosted!;
    await write(state({ hostLow: true, measuredAt: new Date().toISOString() }));
    expect(await hosted.agentCompileGate!()).toEqual(HOST);
  });
});
