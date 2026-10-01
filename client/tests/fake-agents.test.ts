/**
 * The e2e harness's fake agent CLIs (e2e/fake-agents/, `startProject({ fakeAgents })` in e2e/project.ts —
 * spec §11 "Tests"): they answer `--version` like the real CLIs, and a launch from the agent launcher runs
 * the project's real python client (`hello` + a `wait` loop), so the Agent panel shows them connected.
 * Everything runs for real: the server process, its PTY terminal, the login shell, the wrapper, the client.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TERMINAL_TOKEN_HEADER } from '../../src/shared/api';
import type { AgentCliInfo, ServerState, TerminalInfo } from '../../src/shared/types';
import { removeTree } from '../../src/server/testSpawn';
import { FAKE_AGENTS_DIR, installFakeAgents, startProject, withPath } from '../../e2e/project';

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
  it('are shipped for sh (LF, executable) and cmd.exe (CRLF)', () => {
    for (const agent of ['claude', 'codex']) {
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
    const { env, agents } = installFakeAgents(dir, { claude: false, codex: '0.1.2504251709' }, base);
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
          return s.agent?.connected && s.agent.name === 'Fake Claude Code' ? s : undefined;
        },
        30_000,
        () => 'the fake agent to connect',
      );
      expect(state.agent?.name).toBe('Fake Claude Code');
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
    } finally {
      await hlg.dispose();
    }
  }, 120_000);
});
