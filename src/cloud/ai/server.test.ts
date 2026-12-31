/**
 * `halugraph-cloud ai-broker` (spec §13.17 Secrets and environment, The broker): the process around the broker —
 * never root, never the process backend, cloud.yaml from the unit's credential copy, Google's key from the
 * `gemini-api-key` credential (missing or malformed: the broker runs, off — never a startup error, never logged), the
 * state folder, the control socket, the drain on SIGTERM and the exit on an unhandled rejection. The broker itself is a
 * stub here (a stand-in for broker.ts's `AiBroker`): the stub records what `runAiBroker` gives it and what it asks.
 *
 * Never a real call: the stub broker calls nothing, and the upstream a test may give must be loopback.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { utcDay } from '../../shared/halugraphAi';
import { aiKeyOf } from '../aiKey';
import { brandedConfig } from '../brandPack';
import { FAKE_GEMINI_KEY, startFakeGemini, type FakeGemini } from '../testing/fakeGemini';
import { packCopy } from '../testing/samplePack';
import { encodeControlAnswer, encodeControlRefusal } from './protocol';
import { AI_DRAIN_MS, runAiBroker, type AiBrokerFactoryOptions, type RunAiBrokerIo } from './server';
import { GOOGLE_GEMINI_ORIGIN } from './upstream';

const linuxOnly = process.platform === 'win32';
const SENTINEL_KEY = 'AIzaSy-sentinel-never-logged-0123456789abcdef';

function ask(p: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(p);
    const chunks: Buffer[] = [];
    s.on('connect', () => s.write(line + '\n'));
    s.on('data', (c: Buffer) => chunks.push(c));
    s.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
    s.on('error', reject);
  });
}

async function eventually(fn: () => boolean, ms = 5_000): Promise<void> {
  const until = performance.now() + ms;
  while (!fn()) {
    if (performance.now() > until) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Until the broker said it listens (after its control socket listens and its hello): then a control request is answered. */
async function listening(logs: string[]): Promise<void> {
  await eventually(() => logs.some((l) => /^halugraph-cloud ai-broker .* listening on /.test(l)), 10_000);
}

describe.skipIf(linuxOnly)('halugraph-cloud ai-broker (spec §13.17 The broker) — cloud mode is Linux-only (spec §13)', () => {
  let dir: string;
  let creds: string;
  let state: string;
  let controlSocket: string;
  let logs: string[];
  let calls: string[];
  let given: AiBrokerFactoryOptions[];
  let stop: () => void;
  let stopSignal: Promise<void>;
  let events: EventEmitter;
  let drainGate: Promise<void> | null;

  const yaml = (extra = '') =>
    [
      'public_url: https://halugraph.test',
      'preview_domain: preview.test',
      'github: { app_id: 1, app_slug: halugraph, client_id: Iv23abc }',
      `data_dir: ${JSON.stringify(path.join(dir, 'data'))}`,
      `docker: { wsd_socket: ${JSON.stringify(path.join(dir, 'run wsd', 'wsd.sock'))} }`,
      extra,
      '',
    ].join('\n');

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ai broker ü-'));
    creds = path.join(dir, 'credentials');
    state = path.join(dir, 'state');
    controlSocket = path.join(dir, 'run', 'halugraph-ai', 'control.sock');
    await fsp.mkdir(creds, { recursive: true });
    await fsp.writeFile(path.join(creds, 'cloud.yaml'), yaml());
    await fsp.writeFile(path.join(creds, 'gemini-api-key'), `${SENTINEL_KEY}\n`);
    logs = [];
    calls = [];
    given = [];
    drainGate = null;
    events = new EventEmitter();
    stopSignal = new Promise<void>((r) => (stop = r));
  });
  afterEach(async () => {
    stop();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  /** The io of a test run: the stub broker and usage store, the credentials folder, an own stop signal. */
  function io(over: Partial<RunAiBrokerIo> = {}): RunAiBrokerIo {
    return {
      env: { CREDENTIALS_DIRECTORY: creds, STATE_DIRECTORY: state },
      stdout: (l) => logs.push(l),
      stderr: (l) => logs.push(l),
      getuid: () => 1000,
      platform: 'linux',
      stopSignal,
      processEvents: events,
      controlSocket,
      drainMs: 50,
      createBroker: async (o) => {
        given.push(o);
        calls.push('create');
        return {
          async control(line: string) {
            calls.push(`control ${JSON.parse(line).verb}`);
            return encodeControlAnswer({ protocol: 1, version: o.version, state: o.key === null ? { on: false, reason: 'no gemini-api-key credential' } : { on: true }, model: 'gemini-3.8-flash', day: '2026-10-11' });
          },
          async drain(ms: number) {
            calls.push(`drain ${ms}`);
            if (drainGate) await drainGate;
          },
          async close() {
            calls.push('close');
          },
        };
      },
      openUsage: async (o) => {
        calls.push(`usage ${o.dir}`);
        return { close: async () => void calls.push('usage close') } as unknown as Awaited<ReturnType<NonNullable<RunAiBrokerIo['openUsage']>>>;
      },
      ...over,
    };
  }

  it('the local model’s socket: the fixed path, only with ai.local', async () => {
    const start = async (over: Partial<RunAiBrokerIo> = {}) => {
      logs = [];
      stopSignal = new Promise<void>((r) => (stop = r));
      const run = runAiBroker([], io(over));
      await listening(logs);
      stop();
      expect(await run).toBe(0);
      return given.at(-1)!;
    };
    expect(await start()).not.toHaveProperty('localSocket');
    await fsp.writeFile(path.join(creds, 'cloud.yaml'), yaml('ai: { local: { model: test-35b, name: Test 35B, context_tokens: 131072 } }'));
    expect(await start()).toMatchObject({ localSocket: '/run/halugraph-local/llm.sock' });
    expect(await start({ localSocket: '/tmp/own.sock' })).toMatchObject({ localSocket: '/tmp/own.sock' });
  });

  it('root → exit 1 "must not run as root"; nothing is started', async () => {
    expect(await runAiBroker([], io({ getuid: () => 0 }))).toBe(1);
    expect(logs.join('\n')).toMatch(/must not run as root/);
    expect(calls).toEqual([]);
  });

  it('not Linux → exit 1', async () => {
    expect(await runAiBroker([], io({ platform: 'darwin' }))).toBe(1);
    expect(logs.join('\n')).toMatch(/Linux/);
  });

  it('backend: process → exit 1 (the process backend runs the broker in-process: halugraph-cloud dev, tests)', async () => {
    await fsp.writeFile(
      path.join(creds, 'cloud.yaml'),
      [
        'public_url: http://hlg.localhost:0',
        'preview_domain: hlgpv.localhost',
        'preview_port: 0',
        'listen: 127.0.0.1:0',
        'insecure_dev: true',
        'backend: process',
        `data_dir: ${JSON.stringify(path.join(dir, 'data'))}`,
        "github: { app_id: 1, app_slug: halugraph-dev, client_id: dev, api_url: 'http://127.0.0.1:9999/api', web_url: 'http://127.0.0.1:9999', git_url: 'http://127.0.0.1:9999' }",
        '',
      ].join('\n'),
    );
    expect(await runAiBroker([], io())).toBe(1);
    expect(logs.join('\n')).toMatch(/backend: process/);
    expect(calls).toEqual([]);
  });

  it('an unknown argument → exit 2; --help → 0', async () => {
    expect(await runAiBroker(['--port', '1'], io())).toBe(2);
    logs = [];
    expect(await runAiBroker(['--help'], io())).toBe(0);
    expect(logs.join('\n')).toMatch(/halugraph-cloud ai-broker \[--config <cloud\.yaml>\]/);
  });

  it('cloud.yaml: the credential copy by default, --config overrides; malformed or none → exit 1', async () => {
    const other = path.join(dir, 'other config.yaml');
    await fsp.writeFile(other, yaml().replace('preview.test', 'other-preview.test'));
    const run = runAiBroker(['--config', other], io());
    await eventually(() => given.length === 1);
    expect(given[0].config.previewDomain).toBe('other-preview.test');
    stop();
    expect(await run).toBe(0);

    await fsp.writeFile(path.join(creds, 'cloud.yaml'), 'public_url: [');
    logs = [];
    expect(await runAiBroker([], io())).toBe(1);
    expect(logs.join('\n')).toMatch(/cloud\.yaml/);
    logs = [];
    expect(await runAiBroker([], io({ env: { STATE_DIRECTORY: state } }))).toBe(1);
    expect(logs.join('\n')).toMatch(/CREDENTIALS_DIRECTORY|--config/);
  });

  it('(brands, spec §13.18) the pack cloud.yaml names is read as the gateway reads it: its brand goes to the broker; one that cannot be used → exit 1', async () => {
    const pack = await packCopy((y) => `${y}\nagents: [claude]\n`);
    const empty = await packCopy((y) => `${y}\nagents: []\n`);
    try {
      // a docker backend takes only root's packs (as the gateway): this test's user is not root
      await fsp.writeFile(path.join(creds, 'cloud.yaml'), yaml(`brand: ${JSON.stringify(pack.dir)}`));
      expect(await runAiBroker([], io())).toBe(1);
      expect(logs.join('\n')).toMatch(/the brand .* cannot be used/);
      expect(given).toEqual([]);
      const readPack: RunAiBrokerIo['brandedConfig'] = (c) => brandedConfig({ ...c, backend: 'process' }).then((r) => ({ ...r, config: { ...r.config, backend: c.backend } }));
      const run = runAiBroker([], io({ brandedConfig: readPack }));
      await eventually(() => given.length === 1);
      expect(given[0].config.brand?.agents).toEqual(['claude']);
      stop();
      expect(await run).toBe(0);
      await fsp.writeFile(path.join(creds, 'cloud.yaml'), yaml(`brand: ${JSON.stringify(empty.dir)}`));
      logs = [];
      expect(await runAiBroker([], io({ brandedConfig: readPack }))).toBe(1);
      expect(logs.join('\n')).toMatch(/"agents" is empty/);
    } finally {
      await pack.close();
      await empty.close();
    }
  });

  it('the key: read from the credential and trimmed; never in any log line', async () => {
    const run = runAiBroker([], io());
    await eventually(() => given.length === 1);
    expect(given[0].key).toBe(SENTINEL_KEY);
    stop();
    expect(await run).toBe(0);
    expect(logs.join('\n')).not.toContain(SENTINEL_KEY);
    expect(logs.join('\n')).not.toContain('AIzaSy');
  });

  it.each([
    ['no key file', null, null],
    ['an empty file', '', 'malformed'],
    ['only white space', ' \n\t\n', 'malformed'],
    ['a control character inside', 'AIza\u0007Sy-x', 'malformed'],
    ['more than 512 bytes', 'k'.repeat(513), 'malformed'],
    ['512 bytes exactly', 'k'.repeat(512), 'k'.repeat(512)],
  ] as const)('the key credential: %s → the broker runs (null: off, malformed: off — never a startup error)', async (_what, content, want) => {
    if (content === null) await fsp.rm(path.join(creds, 'gemini-api-key'));
    else await fsp.writeFile(path.join(creds, 'gemini-api-key'), content);
    const run = runAiBroker([], io());
    await eventually(() => given.length === 1);
    expect(given[0].key).toBe(want);
    await listening(logs);
    // the control socket answers (a gateway sees the broker's state)
    expect(JSON.parse(await ask(controlSocket, '{"verb":"hello"}'))).toMatchObject({ ok: true });
    stop();
    expect(await run).toBe(0);
    if (content) expect(logs.join('\n')).not.toContain(content.trim() || '\u0000');
  });

  it('a key file that is a link is not followed (malformed)', async () => {
    const elsewhere = path.join(dir, 'elsewhere');
    await fsp.writeFile(elsewhere, SENTINEL_KEY);
    await fsp.rm(path.join(creds, 'gemini-api-key'));
    await fsp.symlink(elsewhere, path.join(creds, 'gemini-api-key'));
    const run = runAiBroker([], io());
    await eventually(() => given.length === 1);
    expect(given[0].key).toBe('malformed');
    stop();
    expect(await run).toBe(0);
  });

  it('the state folder from $STATE_DIRECTORY (made 0700); the usage store opened there and given to the broker', async () => {
    const run = runAiBroker([], io());
    await eventually(() => given.length === 1);
    expect(given[0].stateDir).toBe(state);
    expect(fs.statSync(state).mode & 0o777).toBe(0o700);
    expect(calls[0]).toBe(`usage ${state}`);
    expect(given[0].usage).not.toBeNull();
    stop();
    expect(await run).toBe(0);
  });

  it('a usage store that cannot be opened → the broker gets none (off), logged; it still runs', async () => {
    const run = runAiBroker([], io({ openUsage: async () => { throw new Error('ENOSPC: no space left'); } }));
    await eventually(() => given.length === 1);
    expect(given[0].usage).toBeNull();
    expect(logs.join('\n')).toMatch(/ENOSPC/);
    stop();
    expect(await run).toBe(0);
  });

  it("production's upstream is Google's fixed address with remoteUpstream, over IPv6 (ipv4 when cloud.yaml says so)", async () => {
    const run = runAiBroker([], io());
    await eventually(() => given.length === 1);
    expect(given[0].upstream).toEqual({ origin: GOOGLE_GEMINI_ORIGIN, family: 6 });
    expect(given[0].remoteUpstream).toBe(true);
    stop();
    await run;
  });

  it('a test upstream must be loopback: then no remoteUpstream; anything else → exit 1, nothing started', async () => {
    const run = runAiBroker([], io({ upstream: { origin: 'http://127.0.0.1:9', family: 4 } }));
    await eventually(() => given.length === 1);
    expect(given[0].upstream).toEqual({ origin: 'http://127.0.0.1:9', family: 4 });
    expect(given[0].remoteUpstream).toBeUndefined();
    stop();
    await run;
    given = [];
    calls = [];
    expect(await runAiBroker([], io({ upstream: { origin: 'https://generativelanguage.googleapis.com', family: 6 } }))).toBe(1);
    expect(await runAiBroker([], io({ upstream: { origin: 'http://10.0.0.1:80', family: 4 } }))).toBe(1);
    expect(given).toEqual([]);
  });

  it('the control socket: listening while it runs; another broker on it → exit 1', async () => {
    const run = runAiBroker([], io());
    await listening(logs);
    expect(JSON.parse(await ask(controlSocket, '{"verb":"hello"}'))).toMatchObject({ ok: true, protocol: 1 });
    const second = await runAiBroker([], io());
    expect(second).toBe(1);
    expect(logs.join('\n')).toMatch(/another halugraph AI broker/);
    stop();
    expect(await run).toBe(0);
  });

  it('SIGTERM: control requests are refused busy, the broker drains (≤ the drain time), closes, the store is flushed, the socket goes; exit 0', async () => {
    let release = () => {};
    drainGate = new Promise<void>((r) => (release = r));
    const run = runAiBroker([], io());
    await listening(logs);
    stop();
    await eventually(() => calls.includes('drain 50'));
    // while it drains, the gateway's control requests get busy
    expect(JSON.parse(await ask(controlSocket, '{"verb":"hello"}'))).toEqual(JSON.parse(encodeControlRefusal('the halugraph AI service is stopping — try again in a moment', 'busy')));
    expect(calls).not.toContain('close');
    release();
    expect(await run).toBe(0);
    expect(calls.slice(calls.indexOf('drain 50'))).toEqual(['drain 50', 'close', 'usage close']);
    expect(fs.existsSync(controlSocket)).toBe(false);
    expect(logs.join('\n')).toMatch(/stopping/);
  });

  it('the drain time is 30 s by default (spec §13.17 The broker: TimeoutStopSec=40 leaves the flush its time)', () => {
    expect(AI_DRAIN_MS).toBe(30_000);
  });

  it('an unhandled rejection → logged, exit 1, the control socket closed (systemd restarts the unit)', async () => {
    const run = runAiBroker([], io());
    await listening(logs);
    events.emit('unhandledRejection', new Error('the thing nobody caught'));
    expect(await run).toBe(1);
    expect(logs.join('\n')).toMatch(/the thing nobody caught/);
    expect(fs.existsSync(controlSocket)).toBe(false);
    expect(events.listenerCount('unhandledRejection')).toBe(0);
  });
});

describe.skipIf(linuxOnly)("halugraph-cloud ai-broker with the real broker and the fake Gemini (spec §13.17 The broker) — cloud mode is Linux-only (spec §13)", () => {
  let dir: string;
  let creds: string;
  let state: string;
  let controlSocket: string;
  let fake: FakeGemini;
  let logs: string[];
  let stop: () => void;
  let stopSignal: Promise<void>;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg ai real ü-'));
    creds = path.join(dir, 'credentials');
    state = path.join(dir, 'state');
    controlSocket = path.join(dir, 'run', 'control.sock');
    await fsp.mkdir(creds, { recursive: true });
    await fsp.writeFile(
      path.join(creds, 'cloud.yaml'),
      [
        'public_url: https://halugraph.test',
        'preview_domain: preview.test',
        'github: { app_id: 1, app_slug: halugraph, client_id: Iv23abc }',
        `data_dir: ${JSON.stringify(path.join(dir, 'data'))}`,
        `docker: { wsd_socket: ${JSON.stringify(path.join(dir, 'wsd', 'wsd.sock'))} }`,
        'ai:',
        '  model: gemini-3.8-flash',
        '  prices:',
        '    - { model: gemini-3.8-flash, from: 2000-01-01, input: 0.75, output: 3.75, cached_input: 0.075 }',
        '',
      ].join('\n'),
    );
    await fsp.writeFile(path.join(creds, 'gemini-api-key'), `${FAKE_GEMINI_KEY}\n`);
    fake = await startFakeGemini({ key: FAKE_GEMINI_KEY });
    logs = [];
    stopSignal = new Promise<void>((r) => (stop = r));
  });
  afterEach(async () => {
    stop();
    await fake.close();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  const run = (over: Partial<RunAiBrokerIo> = {}) =>
    runAiBroker([], {
      env: { CREDENTIALS_DIRECTORY: creds, STATE_DIRECTORY: state },
      stdout: (l) => logs.push(l),
      stderr: (l) => logs.push(l),
      getuid: () => 1000,
      platform: 'linux',
      stopSignal,
      processEvents: new EventEmitter(),
      controlSocket,
      drainMs: 400,
      upstream: { origin: fake.url, family: 4 },
      ...over,
    });

  async function hello(): Promise<{ state: { on: boolean; reason?: string } }> {
    await listening(logs);
    return JSON.parse(await ask(controlSocket, '{"verb":"hello"}'));
  }

  it.each([
    ['no key file', null, 'no gemini-api-key credential'],
    ['a malformed key', 'AIza\u0001x', 'the gemini-api-key credential is malformed'],
  ] as const)("%s: the broker runs, and hello says why it is off — the key never in a log line", async (_what, content, reason) => {
    if (content === null) await fsp.rm(path.join(creds, 'gemini-api-key'));
    else await fsp.writeFile(path.join(creds, 'gemini-api-key'), content);
    const r = run();
    expect((await hello()).state).toEqual({ on: false, reason });
    stop();
    expect(await r).toBe(0);
    expect(logs.join('\n')).toContain(reason);
    if (content) expect(logs.join('\n')).not.toContain(content);
  });

  it('a good key: on; never in a log line; the safety salt is made once (0600) and kept across runs', async () => {
    const first = run();
    expect((await hello()).state).toEqual({ on: true });
    stop();
    expect(await first).toBe(0);
    const salt = await fsp.readFile(path.join(state, 'safety-salt'));
    expect(salt.length).toBe(32);
    expect(fs.statSync(path.join(state, 'safety-salt')).mode & 0o777).toBe(0o600);
    stopSignal = new Promise<void>((r) => (stop = r));
    const firstLogs = logs.splice(0);
    const second = run();
    await hello();
    logs.unshift(...firstLogs);
    stop();
    expect(await second).toBe(0);
    expect((await fsp.readFile(path.join(state, 'safety-salt'))).equals(salt)).toBe(true);
    expect(logs.join('\n')).not.toContain(FAKE_GEMINI_KEY);
  });

  it('SIGTERM: the listener closes first; a request on an open keep-alive connection gets 503 busy; one that ends within the drain completes; one that does not is cut and charged as reserved; the store is flushed; exit 0', async () => {
    const r = run();
    await hello();
    const seq = 7;
    const aiDir = path.join(dir, 'wsd', 'ws', String(seq), 'ai');
    await fsp.mkdir(aiDir, { recursive: true });
    const key = aiKeyOf('workspace-key-of-alice');
    const sync = JSON.parse(await ask(controlSocket, JSON.stringify({ verb: 'sync', workspaces: [{ userId: 1, login: 'alice', seq, aiKey: key, budgetMicroUsd: 5_000_000 }] })));
    expect(sync.listening).toEqual([{ userId: 1, ok: true }]);
    const sock = path.join(aiDir, 'gemini.sock');
    const body = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] });
    const send = (agent: http.Agent | false) =>
      new Promise<{ status: number; text: string; error?: string }>((resolve) => {
        const req = http.request(
          { socketPath: sock, agent, method: 'POST', path: '/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse', headers: { host: 'localhost', 'content-type': 'application/json', 'x-goog-api-key': key, 'content-length': String(Buffer.byteLength(body)) } },
          (res) => {
            let text = '';
            res.setEncoding('utf8').on('data', (d: string) => (text += d));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
            res.on('error', (e) => resolve({ status: res.statusCode ?? 0, text, error: e.message }));
            res.on('aborted', () => resolve({ status: res.statusCode ?? 0, text, error: 'aborted' }));
          },
        );
        req.on('error', (e) => resolve({ status: 0, text: '', error: e.message }));
        req.end(body);
      });
    // a keep-alive connection, used once
    const keep = new http.Agent({ keepAlive: true, maxSockets: 1 });
    expect((await send(keep)).status).toBe(200);
    // two requests in flight: one that ends within the drain, one that does not
    fake.script([{ chunks: ['a', 'b', 'c'], delayMs: 50 }, { chunks: ['1', '2', '3', '4', '5', '6'], delayMs: 1_000 }]);
    const quick = send(false);
    const slow = send(false);
    await eventually(() => fake.requests.length >= 3);
    stop();
    // the listener goes first: a new connection finds nobody
    await eventually(() => !fs.existsSync(sock));
    // the open keep-alive connection: 503 busy
    const late = await send(keep);
    expect(late.status).toBe(503);
    expect(JSON.parse(late.text).error.details[0].reason).toBe('cloud-ai-busy');
    expect((await quick).status).toBe(200);
    const cut = await slow;
    expect(cut.error ?? (cut.text.includes('6') ? 'complete' : 'cut')).not.toBe('complete');
    expect(await r).toBe(0);
    keep.destroy();
    const day = JSON.parse(await fsp.readFile(path.join(state, `usage-${utcDay(Date.now())}.json`), 'utf8'));
    expect(day.total.chargedAsReserved.requests).toBe(1);
    expect(day.total.requests).toBe(3);
    expect(fs.existsSync(controlSocket)).toBe(false);
  });
});
