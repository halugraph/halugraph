/**
 * The e2e harness's fake agent CLIs (e2e/fake-agents/, `startProject({ fakeAgents })` in e2e/project.ts —
 * spec §11 "Tests"): they answer `--version` like the real CLIs, and a launch from the agent launcher runs
 * the project's real python client (`hello` + a `wait` loop), so the Agent panel shows them connected.
 * Everything runs for real: the server process, its PTY terminal, the login shell, the wrapper, the client.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { TERMINAL_TOKEN_HEADER } from '../../src/shared/api';
import type { AgentCliInfo, ServerState, TerminalInfo } from '../../src/shared/types';
import { removeTree } from '../../src/server/testSpawn';
import { FAKE_AGENTS_DIR, installFakeAgents, startProject, withPath } from '../../e2e/project';
import { FAKE_GEMINI_KEY, startFakeGemini, type FakeGemini } from '../../src/cloud/testing/fakeGemini';

const WIN = process.platform === 'win32';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PROMPT = 'Read AGENTS.md and strictly follow it.';

// On Windows node-pty reads ConPTY output in a worker thread, which inherits `--import e2e/parent-watch.mjs`;
// the preload must leave worker threads alone (isMainThread), else the worker exits and terminals stay blank.
const PARENT_WATCH_READY = !WIN || /isMainThread/.test(fs.readFileSync(path.join(REPO, 'e2e', 'parent-watch.mjs'), 'utf8'));
const PARENT_WATCH_REASON = 'e2e/parent-watch.mjs exits node-pty\'s ConPTY worker thread on Windows (needs an isMainThread guard — requested from its owner)';

const tmpDirs: string[] = [];
async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tmpDirs.map((d) => removeTree(d)));
});

async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, ms: number, what: () => string): Promise<T> {
  const end = performance.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (performance.now() > end) throw new Error(`timed out: ${what()}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Run a fake CLI the way a shell would: the sh wrapper (POSIX) or the .cmd through cmd.exe (Windows). */
function runFake(dir: string, agent: string, args: string[], env: NodeJS.ProcessEnv): { code: number | null; out: string } {
  const r = WIN
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${path.join(dir, `${agent}.cmd`)}" ${args.map((a) => `"${a}"`).join(' ')}"`], { env, encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true, cwd: dir })
    : spawnSync(path.join(dir, agent), args, { env, encoding: 'utf8', cwd: dir });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe('the fake agent CLIs (e2e/fake-agents)', () => {
  it('are shipped for sh (LF, executable) and cmd.exe (CRLF) — claude, codex and (OpenCode) opencode', () => {
    for (const f of ['opencode', 'opencode.cmd']) expect(fs.readdirSync(FAKE_AGENTS_DIR)).toContain(f);
    for (const agent of ['claude', 'codex', 'opencode']) {
      const sh = fs.readFileSync(path.join(FAKE_AGENTS_DIR, agent), 'utf8');
      expect(sh.startsWith('#!/bin/sh\n')).toBe(true);
      expect(sh).not.toContain('\r');
      if (!WIN) expect(fs.statSync(path.join(FAKE_AGENTS_DIR, agent)).mode & 0o111).not.toBe(0);
      const cmd = fs.readFileSync(path.join(FAKE_AGENTS_DIR, `${agent}.cmd`), 'utf8');
      expect(cmd.startsWith('@echo off\r\n')).toBe(true);
      expect(cmd.split('\n').slice(0, -1).every((l) => l.endsWith('\r'))).toBe(true);
    }
  });

  it('installFakeAgents: copies the chosen CLIs, sets versions / detection PATH / log / node, puts the folder first on PATH', async () => {
    const dir = path.join(await tmp('hlg-fakeagents-'), 'fake agents ✨');
    const base = WIN ? { Path: 'C:\\Windows' } : { PATH: '/usr/bin' };
    const { env, agents } = installFakeAgents(dir, { claude: false, codex: '0.1.2504251709', opencode: false }, base);
    expect(fs.readdirSync(dir).sort()).toEqual(['codex', 'codex.cmd', 'fake-agent.mjs']);
    if (!WIN) expect(fs.statSync(path.join(dir, 'codex')).mode & 0o111).not.toBe(0);
    expect(env).toMatchObject({ HLG_FAKE_NODE: process.execPath, HALUGRAPH_AGENT_PATH: dir, HLG_FAKE_CODEX_VERSION: '0.1.2504251709', HLG_FAKE_AGENT_LOG: path.join(dir, 'launches.jsonl') });
    expect(env.HLG_FAKE_CLAUDE_VERSION).toBeUndefined();
    expect(WIN ? env.Path : env.PATH).toBe(WIN ? `${dir};C:\\Windows` : `${dir}:/usr/bin`);
    expect(agents.launches()).toEqual([]);
  });

  it('withPath prepends under the spelling the environment uses', () => {
    expect(withPath({ PATH: '/bin' }, ['/a', '/b'], 'linux')).toEqual({ PATH: '/a:/b:/bin' });
    expect(withPath({}, ['/a'], 'linux')).toEqual({ PATH: '/a' });
    expect(withPath({ Path: 'C:\\x' }, ['D:\\y'], 'win32')).toEqual({ Path: 'D:\\y;C:\\x' });
    expect(withPath({ PATH: 'C:\\x' }, ['D:\\y'], 'win32')).toEqual({ PATH: 'D:\\y;C:\\x' });
    expect(withPath({ PATH: '/bin' }, [], 'linux')).toEqual({});
  });

  it('answer --version like the real CLIs (defaults and overrides) and log nothing for it', async () => {
    const dir = path.join(await tmp('hlg-fakeagents-v-'), 'bin dir');
    const { env, agents } = installFakeAgents(dir, { codex: '0.1.2504251709' });
    const full = { ...process.env, ...env };
    expect(runFake(dir, 'claude', ['--version'], full)).toEqual({ code: 0, out: expect.stringMatching(/^2\.1\.285 \(Claude Code\)\r?\n$/) });
    expect(runFake(dir, 'codex', ['--version'], full).out.trim()).toBe('0.1.2504251709');
    const def = installFakeAgents(path.join(dir, 'defaults'), {});
    expect(runFake(def.agents.dir, 'codex', ['--version'], { ...process.env, ...def.env }).out.trim()).toBe('codex-cli 0.159.2');
    expect(agents.launches()).toEqual([]);
  });

  it('a launch outside a project logs its arguments and fails politely (no client there)', async () => {
    const dir = path.join(await tmp('hlg-fakeagents-l-'), 'bin');
    const { env, agents } = installFakeAgents(dir, {});
    const r = runFake(dir, 'claude', [PROMPT], { ...process.env, ...env });
    expect(r.out).toContain(`fake claude: started with: ${PROMPT}`);
    expect(r.code).toBe(1);
    expect(agents.launches()).toEqual([{ agent: 'claude', args: [PROMPT], cwd: fs.realpathSync(dir) }]);
  });
});

/**
 * *(OpenCode, spec §11.9)* The fake `opencode` keeps the real argument contract (OpenCode 1.18.34, measured): a bare
 * positional is the folder to open — a prompt passed that way prints the real error and exits 0 —, `--prompt
 * <text>` is the first message, and without one it waits for the artist to type it.
 */
describe('(OpenCode) the fake opencode', () => {
  /** Its own copy of the fake (only `opencode`; no harness around it). */
  async function install(prefix: string, extraEnv: NodeJS.ProcessEnv = {}): Promise<{ dir: string; env: NodeJS.ProcessEnv; log: () => Record<string, unknown>[] }> {
    const dir = path.join(await tmp(prefix), 'fake agents ✨');
    await fsp.mkdir(dir, { recursive: true });
    for (const f of ['fake-agent.mjs', 'opencode', 'opencode.cmd']) await fsp.copyFile(path.join(FAKE_AGENTS_DIR, f), path.join(dir, f));
    const logFile = path.join(dir, 'launches.jsonl');
    const env: NodeJS.ProcessEnv = { ...process.env, HLG_FAKE_NODE: process.execPath, HLG_FAKE_AGENT_LOG: logFile };
    delete env.HLG_FAKE_OPENCODE_VERSION;
    Object.assign(env, extraEnv);
    const log = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Record<string, unknown>) : []);
    return { dir, env, log };
  }

  /** Like `runFake`, with text on stdin (the line the artist types). */
  function runWithInput(dir: string, args: string[], env: NodeJS.ProcessEnv, input: string, cwd = dir): { code: number | null; out: string } {
    const r = WIN
      ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `""${path.join(dir, 'opencode.cmd')}" ${args.map((a) => `"${a}"`).join(' ')}"`], { env, input, encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true, cwd })
      : spawnSync(path.join(dir, 'opencode'), args, { env, input, encoding: 'utf8', cwd });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  }

  it('--version (and -v) prints 1.18.34, or HLG_FAKE_OPENCODE_VERSION verbatim (the broken-install placeholder too); nothing is logged', async () => {
    const { dir, env, log } = await install('hlg-fakeoc-v-');
    expect(runFake(dir, 'opencode', ['--version'], env)).toEqual({ code: 0, out: expect.stringMatching(/^1\.18\.34\r?\n$/) });
    expect(runFake(dir, 'opencode', ['-v'], env).out.trim()).toBe('1.18.34');
    expect(runFake(dir, 'opencode', ['--version'], { ...env, HLG_FAKE_OPENCODE_VERSION: '0.0.55' }).out.trim()).toBe('0.0.55');
    const placeholder = "opencode-ai's postinstall script was not run";
    expect(runFake(dir, 'opencode', ['--version'], { ...env, HLG_FAKE_OPENCODE_VERSION: placeholder }).out.trim()).toBe(placeholder);
    expect(log()).toEqual([]);
  });

  it('a bare prompt is taken as the folder to open: the real error, exit 0 (as the real one), logged as refused; no client is run', async () => {
    const { dir, env, log } = await install('hlg-fakeoc-bare-');
    const r = runFake(dir, 'opencode', [PROMPT], env);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Error: Failed to change directory to ${path.resolve(fs.realpathSync(dir), PROMPT)}`);
    expect(r.out).not.toContain('hello');
    expect(log()).toEqual([{ agent: 'opencode', args: [PROMPT], cwd: fs.realpathSync(dir), refused: true }]);
    // flags first do not change that: the first leftover positional must be an existing folder
    expect(runFake(dir, 'opencode', ['--model', 'x/y', PROMPT], env).code).toBe(0);
    expect(log()[1]).toMatchObject({ args: ['--model', 'x/y', PROMPT], refused: true });
  });

  it('--prompt <text> is a launch (also after other flags, or after an existing folder): logged with its arguments, then it says hello', async () => {
    const { dir, env, log } = await install('hlg-fakeoc-p-');
    const cwd = fs.realpathSync(dir);
    for (const args of [['--prompt', PROMPT], ['.', '--prompt', PROMPT], ['--model', 'x/y', '--prompt', PROMPT], [`--prompt=${PROMPT}`]]) {
      const r = runFake(dir, 'opencode', args, env);
      expect(r.out, args.join(' ')).toContain(`fake opencode: started with: ${args.join(' ')}`);
      expect(r.out).not.toContain('Failed to change directory');
      // outside a project the client cannot say hello: it gives up politely, like the other fakes
      expect(r.out).toContain('fake opencode: hello failed');
      expect(r.code).toBe(1);
    }
    expect(log()).toEqual([
      { agent: 'opencode', args: ['--prompt', PROMPT], cwd },
      { agent: 'opencode', args: ['.', '--prompt', PROMPT], cwd },
      { agent: 'opencode', args: ['--model', 'x/y', '--prompt', PROMPT], cwd },
      { agent: 'opencode', args: [`--prompt=${PROMPT}`], cwd },
    ]);
  });

  it('plain `opencode` (no model set up): logged with no arguments, says it waits for the prompt, reads one typed line, then says hello', async () => {
    const { dir, env, log } = await install('hlg-fakeoc-plain-');
    const r = runWithInput(dir, [], env, `${PROMPT}\n`);
    expect(r.out).toContain('fake opencode: started with: ');
    expect(r.out).toMatch(/fake opencode: no first prompt — type it/);
    expect(r.out).toContain(`fake opencode: prompt typed: ${PROMPT}`);
    expect(r.out).toContain('fake opencode: hello failed'); // no project here
    expect(log()).toEqual([{ agent: 'opencode', args: [], cwd: fs.realpathSync(dir) }]);
    // input closed before a line: it says so and stops (never hangs)
    const closed = runWithInput(dir, [], env, '');
    expect(closed.out).toContain('fake opencode: the input ended before a prompt was typed');
    expect(closed.code).toBe(1);
  });

  it('an unknown agent name is refused (exit 2)', async () => {
    const { dir, env } = await install('hlg-fakeoc-u-');
    const r = spawnSync(process.execPath, [path.join(dir, 'fake-agent.mjs'), 'gemini', '--version'], { env, encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('unknown agent "gemini"');
  });
});

describe('startProject({ fakeAgents }) with a real server', () => {
  let uiDir: string;
  beforeAll(async () => {
    uiDir = await tmp('hlg-fakeagents-ui-');
    await fsp.writeFile(path.join(uiDir, 'index.html'), '<!doctype html>\n<html><head>\n<meta charset="utf-8"><title>halugraph</title></head><body><div id="root"></div></body></html>');
  });

  async function tokenOf(url: string): Promise<string> {
    const m = /<meta name="halugraph-terminal-token" content="([^"]+)">/.exec(await (await fetch(url)).text());
    if (!m) throw new Error('no terminal token in the served page');
    return m[1];
  }

  it('the launcher sees exactly the fakes: claude left out is missing although a real one may be installed; the obsolete codex is outdated', async () => {
    const hlg = await startProject({ uiDir, fakeAgents: { claude: false, codex: '0.1.2504251709' } });
    try {
      const token = await tokenOf(hlg.url);
      const res = await fetch(`${hlg.url}api/agents/available`, { headers: { [TERMINAL_TOKEN_HEADER]: token } });
      const { agents } = (await res.json()) as { agents: AgentCliInfo[] };
      expect(agents[0]).toMatchObject({ id: 'claude', found: false });
      expect(agents[1]).toMatchObject({ id: 'codex', found: true, outdated: true, version: '0.1.2504251709' });
      expect(path.dirname(agents[1].path!)).toBe(hlg.fakeAgents!.dir);
    } finally {
      await hlg.dispose();
    }
  }, 60_000);

  it.skipIf(!PARENT_WATCH_READY)(`Start agent → the fake claude runs in a terminal tab with the prompt, connects through the real client, and answers messages${PARENT_WATCH_READY ? '' : ` (skipped: ${PARENT_WATCH_REASON})`}`, async () => {
    const hlg = await startProject({ uiDir, fakeAgents: {} });
    try {
      const token = await tokenOf(hlg.url);
      const headers = { 'content-type': 'application/json', [TERMINAL_TOKEN_HEADER]: token };
      const launch = await fetch(`${hlg.url}api/agents/launch`, { method: 'POST', headers, body: JSON.stringify({ agent: 'claude', cols: 100, rows: 30 }) });
      const body = (await launch.json()) as { terminal: TerminalInfo };
      expect(launch.status, JSON.stringify(body)).toBe(200);
      expect(body.terminal).toMatchObject({ kind: 'agent', agent: 'claude', title: 'Claude Code' });
      const launches = await until(() => hlg.fakeAgents!.launches().length > 0 && hlg.fakeAgents!.launches(), 30_000, () => `a launch of the fake claude\n${hlg.output()}`);
      expect(launches).toEqual([{ agent: 'claude', args: [PROMPT], cwd: hlg.root }]);
      const state = await until(
        async () => {
          const s = (await hlg.api.get('/api/state')) as ServerState;
          return s.agent?.connected && s.agent.name === 'Claude Code' ? s : undefined;
        },
        30_000,
        () => 'the fake agent to connect',
      );
      expect(state.agent?.name).toBe('Claude Code'); // of its terminal, not the one it gives
      // (the OpenCode counterpart is below: its launch line depends on the model check)
      // a message from the Agent panel reaches it; it answers with a notification
      await hlg.api.post('/api/agent/message', { text: 'hello fake ✨' });
      await until(
        async () => {
          const s = (await hlg.api.get('/api/state')) as ServerState & { notifications?: { message: string }[] };
          return JSON.stringify(s).includes('fake claude got: hello fake ✨');
        },
        30_000,
        () => 'the fake agent to answer the message',
      );
      // the shell outlives the agent: another program in the same tab is believed, and told its own way to wait
      if (process.platform !== 'win32') {
        const tab = attachTerminal(hlg.url, token, body.terminal.id);
        tab.type('\x03');
        await until(async () => !((await hlg.api.get('/api/state')) as ServerState).agent?.waiting, 30_000, () => `the fake agent to stop\n${tab.text().slice(-1500)}`);
        tab.type('tools/cmd/halugraph-client hello --name Codex\r');
        await until(async () => ((await hlg.api.get('/api/state')) as ServerState).agent?.name === 'Codex', 30_000, () => `Codex to say hello\n${tab.text().slice(-1500)}`);
        await until(() => tab.text().includes('wait --timeout 280'), 30_000, () => tab.text().slice(-1500));
        tab.close();
      }
    } finally {
      await hlg.dispose();
    }
  }, 120_000);

  /**
   * *(OpenCode)* The guard environment of every test server (spec §11.9): no update check, no models fetch, Zen
   * off, and none of the developer's model credentials (`*_API_KEY`, `OPENCODE_AUTH_CONTENT`; empty values count as
   * unset for the launcher's model check, spec §11.6). OpenCode's folders are the test's own (absolute `XDG_*`):
   * HOME is the test world, but on Windows OpenCode — and so the model check — uses USERPROFILE, the developer's.
   */
  function openCodeGuardEnv(xdg: string): Record<string, string> {
    const env: Record<string, string> = {
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_CONFIG_CONTENT: '{"disabled_providers":["opencode"]}',
      OPENCODE_AUTH_CONTENT: '',
      OPENCODE_CONFIG: '',
      XDG_CONFIG_HOME: path.join(xdg, 'config'),
      XDG_DATA_HOME: path.join(xdg, 'data'),
    };
    for (const k of Object.keys(process.env)) if (/_API_KEY$/i.test(k)) env[k] = '';
    return env;
  }

  /** A terminal's output (binary frames, ANSI stripped) and its input. */
  function attachTerminal(url: string, token: string, id: string): { text: () => string; type: (s: string) => void; close: () => void } {
    const u = new URL(`ws/terminal/${encodeURIComponent(id)}`, url.replace(/^http/, 'ws'));
    u.searchParams.set('token', token);
    const ws = new WebSocket(u.href, { origin: new URL(url).origin });
    let out = '';
    ws.on('message', (data, isBinary) => {
      if (isBinary) out += Buffer.from(data as Buffer).toString('utf8');
    });
    const opened = new Promise<void>((resolve) => ws.once('open', () => resolve()));
    return {
      // eslint-disable-next-line no-control-regex
      text: () => out.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g, '').replace(/\r/g, ''),
      type: (s) => void opened.then(() => ws.send(Buffer.from(s))),
      close: () => ws.terminate(),
    };
  }

  it.skipIf(!PARENT_WATCH_READY)(`(OpenCode) Start agent → the fake opencode: without a model it starts plain and connects once the prompt is typed into its tab; with one (set up meanwhile: checked again at launch) the line carries --prompt${PARENT_WATCH_READY ? '' : ` (skipped: ${PARENT_WATCH_REASON})`}`, async () => {
    const xdg = await tmp('hlg-fakeoc-xdg-');
    const hlg = await startProject({ uiDir, fakeAgents: {}, env: openCodeGuardEnv(xdg) });
    const sockets: { close: () => void }[] = [];
    try {
      // (`fakeAgents: {}` installs all three fakes)
      const token = await tokenOf(hlg.url);
      const headers = { 'content-type': 'application/json', [TERMINAL_TOKEN_HEADER]: token };
      const available = async () => ((await (await fetch(`${hlg.url}api/agents/available?refresh=1`, { headers })).json()) as { agents: AgentCliInfo[] }).agents;
      const before = (await available()).find((a) => a.id === 'opencode');
      expect(before).toMatchObject({ id: 'opencode', found: true, version: '1.18.34', firstPrompt: false });
      expect(path.dirname(before!.path!)).toBe(hlg.fakeAgents!.dir);
      const launch = async () => {
        const res = await fetch(`${hlg.url}api/agents/launch`, { method: 'POST', headers, body: JSON.stringify({ agent: 'opencode', cols: 100, rows: 30 }) });
        const body = (await res.json()) as { terminal: TerminalInfo };
        expect(res.status, JSON.stringify(body)).toBe(200);
        expect(body.terminal).toMatchObject({ kind: 'agent', agent: 'opencode', title: 'OpenCode' });
        const term = attachTerminal(hlg.url, token, body.terminal.id);
        sockets.push(term);
        return { id: body.terminal.id, term };
      };

      // 1. no model: plain `opencode`, which waits for the typed prompt
      const plain = await launch();
      await until(() => plain.term.text().includes('no first prompt — type it'), 30_000, () => `the fake opencode waiting for its prompt\n${plain.term.text().slice(-1500)}`);
      expect(hlg.fakeAgents!.launches()).toEqual([{ agent: 'opencode', args: [], cwd: hlg.root }]);
      plain.term.type(`${PROMPT}\r`);
      await until(() => plain.term.text().includes(`fake opencode: prompt typed: ${PROMPT}`) && plain.term.text().includes('fake opencode: connected to'), 30_000, () => plain.term.text().slice(-1500));
      const state = (await hlg.api.get('/api/state')) as ServerState;
      expect(state.agent?.name).toBe('OpenCode');
      expect((await fetch(`${hlg.url}api/terminals/${encodeURIComponent(plain.id)}`, { method: 'DELETE', headers })).status).toBe(200);

      // 2. a model set up meanwhile (`opencode auth login` writes OpenCode's auth.json into its data folder):
      //    the launch looks again, so the very next Start passes the prompt
      await fsp.mkdir(path.join(xdg, 'data', 'opencode'), { recursive: true });
      await fsp.writeFile(path.join(xdg, 'data', 'opencode', 'auth.json'), '{"fake":{"type":"api","key":"not-a-key"}}');
      const prompted = await launch();
      await until(() => prompted.term.text().includes('fake opencode: connected to'), 30_000, () => prompted.term.text().slice(-1500));
      expect(prompted.term.text()).not.toContain('no first prompt');
      expect(hlg.fakeAgents!.launches()).toEqual([
        { agent: 'opencode', args: [], cwd: hlg.root },
        { agent: 'opencode', args: ['--prompt', PROMPT], cwd: hlg.root },
      ]);
      expect((await available()).find((a) => a.id === 'opencode')?.firstPrompt).toBeUndefined();
    } finally {
      for (const s of sockets) s.close();
      await hlg.dispose();
    }
  }, 150_000);
});

/**
 * *(halugraph AI, spec §13.17)* The fake `opencode` started with `OPENCODE_CONFIG` naming a config with the `halugraph`
 * provider (what the workspace's launcher exports) talks to it like OpenCode's `@ai-sdk/google`: the first prompt goes to
 * `<baseURL>/models/<model>:streamGenerateContent?alt=sse` with the key behind `{file:}`. Only ever the fake Gemini. The
 * fake runs through node directly (every OS), asynchronously: the fake Gemini answers from this process.
 */
describe('(halugraph AI) the fake opencode with the halugraph provider', () => {
  const MODEL = 'gemini-3.8-flash';
  let fake: FakeGemini;
  let dir: string;
  let aiDir: string;
  let project: string;
  let logFile: string;
  beforeAll(async () => {
    fake = await startFakeGemini();
    const root = await tmp('hlg-fakeoc-ai-');
    dir = path.join(root, 'fake agents ✨');
    await fsp.mkdir(dir);
    await fsp.copyFile(path.join(FAKE_AGENTS_DIR, 'fake-agent.mjs'), path.join(dir, 'fake-agent.mjs'));
    aiDir = path.join(root, 'ai dir');
    await fsp.mkdir(aiDir);
    await fsp.writeFile(path.join(aiDir, 'ai.key'), `${FAKE_GEMINI_KEY}\n`);
    const config = (key: string) => ({
      model: `halugraph/${MODEL}`,
      enabled_providers: ['halugraph'],
      provider: { halugraph: { name: 'halugraph AI', npm: '@ai-sdk/google', options: { baseURL: `${fake.url}/v1beta`, apiKey: `{file:${key}}` }, models: { [MODEL]: {} } } },
    });
    await fsp.writeFile(path.join(aiDir, 'opencode.json'), JSON.stringify(config(path.join(aiDir, 'ai.key'))));
    await fsp.writeFile(path.join(aiDir, 'bad.json'), JSON.stringify(config(path.join(aiDir, 'missing.key'))));
    project = path.join(root, 'project ✨');
    await fsp.mkdir(project);
    await fsp.writeFile(path.join(project, 'AGENTS.md'), '# the manual\n');
    logFile = path.join(root, 'launches.jsonl');
  });
  afterAll(async () => {
    await fake?.close();
  });

  const lines = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Record<string, unknown>) : []);
  function run(args: string[], env: NodeJS.ProcessEnv, input = ''): Promise<{ code: number | null; out: string }> {
    return new Promise((done, fail) => {
      const base: NodeJS.ProcessEnv = { ...process.env, HLG_FAKE_NODE: process.execPath, HLG_FAKE_AGENT_LOG: logFile };
      delete base.OPENCODE_CONFIG;
      const c = spawn(process.execPath, [path.join(dir, 'fake-agent.mjs'), 'opencode', ...args], { cwd: project, env: { ...base, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      let out = '';
      const timer = setTimeout(() => c.kill(), 30_000);
      c.stdout.on('data', (d) => (out += d));
      c.stderr.on('data', (d) => (out += d));
      c.on('error', fail);
      c.on('close', (code) => {
        clearTimeout(timer);
        done({ code, out });
      });
      c.stdin.end(input);
    });
  }
  const withConfig = (file = 'opencode.json') => ({ OPENCODE_CONFIG: path.join(aiDir, file) });

  it('(the local model) named on the command line, the steps go to its own provider in the chat format, never to Gemini', async () => {
    const seen: { url?: string; key?: string; body: Record<string, unknown> }[] = [];
    const server = http.createServer((req, res) => {
      let text = '';
      req.on('data', (d) => (text += d));
      req.on('end', () => {
        seen.push({ url: req.url, key: req.headers.authorization, body: JSON.parse(text) });
        res.writeHead(200, { 'content-type': 'text/event-stream' }).end('data: {"choices":[{"delta":{"content":"Hi "}}]}\n\ndata: {"choices":[{"delta":{"content":"there"}}]}\n\ndata: [DONE]\n\n');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const config = JSON.parse(await fsp.readFile(path.join(aiDir, 'opencode.json'), 'utf8'));
      config.provider['halugraph-local'] = { options: { baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}/local/v1`, apiKey: `{file:${path.join(aiDir, 'ai.key')}}` }, models: { 'local-x': {} } };
      await fsp.writeFile(path.join(aiDir, 'local.json'), JSON.stringify(config));
      const asked = fake.requests.length;
      const r = await run(['--model', 'halugraph-local/local-x', '--prompt', PROMPT], withConfig('local.json'));
      expect(r.out).toContain('fake opencode: halugraph AI said: Hi there');
      expect(seen.map((s) => [s.url, s.key, s.body.model])).toEqual([['/local/v1/chat/completions', `Bearer ${FAKE_GEMINI_KEY}`, 'local-x']]);
      expect(lines().findLast((l) => l.ai)).toMatchObject({ ai: { step: 'start', status: 200, text: 'Hi there', local: true } });
      expect(fake.requests).toHaveLength(asked);
    } finally {
      server.close();
    }
  });

  it('answered: the request OpenCode sends (path, the key, no Origin, its generationConfig, AGENTS.md first), "halugraph AI said: …", the launch record names the config', async () => {
    const before = lines().length;
    const args = ['--model', `halugraph/${MODEL}`, '--prompt', PROMPT];
    const r = await run(args, withConfig());
    expect(r.out).toContain(`fake opencode: halugraph AI said: ${fake.defaultText}`);
    expect(r.out).toContain('fake opencode: hello failed'); // no project server here
    const req = fake.requests.at(-1)!;
    expect(req.path).toBe(`/v1beta/models/${MODEL}:streamGenerateContent`);
    expect(req.query).toEqual({ alt: 'sse' });
    expect(req.headers['x-goog-api-key']).toBe(FAKE_GEMINI_KEY);
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.headers.origin).toBeUndefined();
    const body = req.body as { contents: { role: string; parts: { text: string }[] }[]; generationConfig: unknown };
    expect(body.generationConfig).toEqual({ maxOutputTokens: 32000, thinkingConfig: { thinkingLevel: 'high' } });
    expect(body.contents[0].role).toBe('user');
    expect(body.contents[0].parts[0].text).toMatch(/^<file path="AGENTS.md">\n# the manual/);
    expect(body.contents[0].parts[1].text).toBe(PROMPT);
    expect(lines().slice(before)).toEqual([
      { agent: 'opencode', args, cwd: fs.realpathSync(project), opencodeConfig: path.join(aiDir, 'opencode.json') },
      { agent: 'opencode', ai: { step: 'start', status: 200, text: fake.defaultText } },
    ]);
  });

  it('refused (403, budget used up): says so, sends no hello, waits for a typed line; the input ends → exit 0; the ErrorInfo reason is logged', async () => {
    const text = 'Your halugraph AI budget for today is used up; it resets at 00:00 UTC. You can still use your own AI.';
    fake.script({ status: 403, error: { status: 'PERMISSION_DENIED', message: text, reason: 'cloud-ai-budget-user' } });
    const r = await run(['--prompt', 'go'], withConfig());
    expect(r.code).toBe(0);
    expect(r.out).toContain(`fake opencode: halugraph AI refused: ${text}`);
    expect(r.out).not.toContain('hello failed');
    expect(lines().at(-1)).toEqual({ agent: 'opencode', ai: { step: 'start', status: 403, text, reason: 'cloud-ai-budget-user' } });
  });

  it('refused, then a typed line is sent again and answered', async () => {
    fake.script({ status: 403, error: { status: 'PERMISSION_DENIED', message: 'no', reason: 'cloud-ai-off' } });
    const r = await run(['--prompt', 'go'], withConfig(), 'again\n');
    expect(r.out).toMatch(/halugraph AI refused: no[\s\S]*type a line to send it again[\s\S]*halugraph AI said: /);
    expect((fake.requests.at(-1)!.body as { contents: { parts: { text: string }[] }[] }).contents[0].parts[1].text).toBe('again');
  });

  it('a status OpenCode retries (503) is sent again, then answered', async () => {
    fake.script({ status: 503, error: { status: 'UNAVAILABLE', message: 'busy' } });
    const n = fake.requests.length;
    const r = await run(['--prompt', 'go'], withConfig());
    expect(r.out).toMatch(/answered 503, retrying[\s\S]*halugraph AI said: /);
    expect(fake.requests.length).toBe(n + 2);
  });

  it('the key file is missing: OpenCode\'s "bad file reference", no request', async () => {
    const n = fake.requests.length;
    const r = await run(['--prompt', 'go'], withConfig('bad.json'));
    expect(r.out).toMatch(/halugraph AI failed: bad file reference: .*missing\.key \(ENOENT\)/);
    expect(fake.requests.length).toBe(n);
  });

  it('your own AI — no OPENCODE_CONFIG, or one without the halugraph provider: no request, the launch record as before', async () => {
    const n = fake.requests.length;
    const own = await run(['--prompt', 'go'], {});
    expect(own.out).not.toContain('halugraph AI');
    expect(lines().at(-1)).toEqual({ agent: 'opencode', args: ['--prompt', 'go'], cwd: fs.realpathSync(project) });
    const none = await run(['--prompt', 'go'], withConfig('nope.json'));
    expect(none.out).not.toContain('halugraph AI');
    expect(fake.requests.length).toBe(n);
  });
});
