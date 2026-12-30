/**
 * *(plugins)* The driver of e2e/claude-plugins-tui.spec.ts: one Claude Code session typed by hand into a real halugraph
 * terminal, against the scripted fake Messages API (templates/claudeFakeApi.ts) — never a model.
 *
 * `runClaudeTui(job)` starts the fake API and a halugraph server for a NEW project (`startProject`: `worldEnv`'s guards
 * over the job's allow-listed environment, then the fake API's address, a dummy key, the scratch home and the mark),
 * opens a terminal (`POST /api/terminals` + `/ws/terminal/<id>`, with the token of the UI page — what the UI does), types
 * `claude "Read AGENTS.md and strictly follow it."` into its shell (the launcher's line, typed by hand: the launcher
 * itself is tested with the fake CLIs), answers the trust question of the untrusted folder, waits for the first
 * main-loop request at the fake API, types `/exit`, closes the terminal and stops the server. The terminal's
 * environment is `terminalEnv`'s (src/server/terminal/shells.ts): `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1` unless the
 * server's environment has it (`job.syncOff`: the user's off switch, `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=`).
 *
 * Run in-process (the spec imports it), or as a script inside an empty network namespace — the fake API, the server, its
 * PTY and Claude Code all in there, nothing reaches the network:
 *
 *   bwrap --unshare-net … node --import tsx e2e/claude-plugins-tui.driver.ts <job.json>   (writes the result to job.out)
 *
 * A script file, never `node -e` (the PTY's rule, AGENTS.md "Terminals are code execution").
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { TERMINAL_TOKEN_HEADER, TERMINAL_TOKEN_META, type TerminalControlMessage } from '../src/shared/api';
import { stripAnsi } from '../src/server/terminal/testTerminal';
import { startClaudeFakeApi, type ClaudeFakeRequest } from '../templates/claudeFakeApi';
import { CLAUDE_TEST_MARK, FAKE_API_KEY, processesWithMark } from '../templates/claudeTestEnv';
import { startProject } from './project';

/** The first prompt the launcher types (spec §11.6), typed here by hand. */
export const TUI_PROMPT = 'Read AGENTS.md and strictly follow it.';
/** The fake API's answer to the first main-loop request: on the screen, it proves the fake API was the model. */
export const FAKE_ANSWER = 'HLG-FAKE-ANSWER-7f3a';

export interface ClaudeTuiJob {
  /** The real CLI (absolute path). */
  claude: string;
  /** The UI build the server serves (`HALUGRAPH_E2E_UI_DIR`). */
  uiDir: string;
  /** The test's own folder: the world, the agent folder and the job files go under it. */
  base: string;
  /** The scratch home (templates/claudeTestEnv.ts `claudeTestHome`). */
  home: string;
  /** The server's environment before `worldEnv` (an allow list: `claudeTestEnv` without the model variables). */
  baseEnv: Record<string, string>;
  /** The server starts with `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=` (empty): the user's off switch (spec §11.2). */
  syncOff: boolean;
  /** `CLAUDE_TEST_MARK`'s value: every process of the run carries it. */
  mark: string;
  /** The leftover ledger ('' inside a namespace: its pids mean nothing outside). */
  ledger: string;
  label: string;
  timeoutMs: number;
  /** Script mode: where the result goes (JSON). */
  out?: string;
}

export interface ClaudeTuiResult {
  /** What happened, with times (s since the start), for the failure messages. */
  steps: string[];
  /** Claude Code showed `FAKE_ANSWER`: the fake API answered the first request (no other model did). */
  answered: boolean;
  /** The first main-loop request (tools offered, the last message the user's), null: none came. */
  first: { text: string; tools: string[]; body: string } | null;
  /** Every request the fake API received: `<method> <path> (<n> tools)`. */
  requests: string[];
  /** The terminal's raw output (the tail), for a failure's analysis. */
  raw: string;
  /** The terminal's output, escape sequences removed (the tail). */
  screen: string;
  /** Claude Code's version line (`claude --version` typed into the same terminal before the session). */
  version: string;
  /** Processes of the run still alive after the terminal closed (the server aside). */
  leftAfterClose: string[];
  error: string | null;
}

/** The terminal text with the escape sequences and every whitespace removed (Claude Code positions words by cursor moves). */
const squash = (s: string) => stripAnsi(s).replace(/\s+/g, '');

/** The queries a terminal answers that Claude Code sends: DA1, DA2, the cursor position, the background colour. */
const TERMINAL_QUERY = /\x1b\[0?c|\x1b\[>0?c|\x1b\[6n|\x1b\]11;\?(?:\x07|\x1b\\)/;

/** xterm.js's answer to a query (`TERMINAL_QUERY`). */
function queryReply(query: string): string {
  if (/^\x1b\[0?c$/.test(query)) return '\x1b[?1;2c';
  if (/^\x1b\[>0?c$/.test(query)) return '\x1b[>0;276;0c';
  if (query === '\x1b[6n') return '\x1b[1;1R';
  return '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\';
}

/** The terminal token of the UI page (`<meta name="halugraph-terminal-token" content="…">`). */
async function terminalToken(url: string): Promise<string> {
  const html = await (await fetch(url)).text();
  const m = new RegExp(`<meta name="${TERMINAL_TOKEN_META}" content="([^"]+)"`).exec(html);
  if (!m) throw new Error(`no terminal token in the UI page: ${html.slice(0, 300)}`);
  return m[1];
}

/** A new folder holding only `claude` (a link to the real one; Windows: a `claude.cmd` calling it). */
function agentFolder(base: string, real: string): string {
  const dir = fs.mkdtempSync(path.join(base, 'real cli '));
  if (process.platform !== 'win32') fs.symlinkSync(real, path.join(dir, 'claude'));
  else if (/\.cmd$/i.test(real)) fs.copyFileSync(real, path.join(dir, 'claude.cmd'));
  else fs.writeFileSync(path.join(dir, 'claude.cmd'), `@echo off\r\n"${real}" %*\r\nexit /b %ERRORLEVEL%\r\n`);
  return dir;
}

/**
 * Mark the dummy key (`FAKE_API_KEY`) as approved in the scratch home's `.claude.json`, as a user who uses an API key
 * answered once (`customApiKeyResponses`: the key's last 20 characters): no question before the first request.
 */
export function approveFakeKey(home: string): void {
  const file = path.join(home, '.claude.json');
  const json = (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}) as Record<string, unknown>;
  json.customApiKeyResponses = { approved: [FAKE_API_KEY.slice(-20)], rejected: [] };
  fs.writeFileSync(file, JSON.stringify(json, null, 2));
}

/** The first main-loop request: it offers tools and its last message (system messages aside) is the user's. */
export function firstMainRequest(requests: ClaudeFakeRequest[]): ClaudeFakeRequest | undefined {
  return requests.find((q) => q.path === '/v1/messages' && q.tools.length > 0 && q.messages.filter((m) => m.role !== 'system').at(-1)?.role === 'user');
}

/** One session (see the module header). Never throws: a failure is `error`, with the steps and the screen. */
export async function runClaudeTui(job: ClaudeTuiJob): Promise<ClaudeTuiResult> {
  const t0 = performance.now();
  const result: ClaudeTuiResult = { steps: [], answered: false, first: null, requests: [], raw: '', screen: '', version: '', leftAfterClose: [], error: null };
  const step = (what: string) => result.steps.push(`${((performance.now() - t0) / 1000).toFixed(1)}s ${what}`);
  const api = await startClaudeFakeApi({ steps: [{ text: FAKE_ANSWER }] });
  let hlg: Awaited<ReturnType<typeof startProject>> | undefined;
  let ws: WebSocket | undefined;
  let output = '';
  const deadline = t0 + job.timeoutMs;
  /** Wait until `pred` holds (polled every 50 ms), or fail naming `what`. */
  const until = async <T>(what: string, pred: () => T | undefined | null | false, ms = deadline - performance.now()): Promise<T> => {
    const end = Math.min(deadline, performance.now() + ms);
    for (;;) {
      const v = pred();
      if (v) return v;
      if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  try {
    const agents = agentFolder(job.base, job.claude);
    hlg = await startProject({
      uiDir: job.uiDir,
      tmpRoot: job.base,
      name: 'Plugins TUI ✨',
      label: job.label,
      ledger: job.ledger,
      baseEnv: job.baseEnv,
      extraPath: [agents],
      env: {
        HOME: job.home,
        USERPROFILE: job.home,
        ANTHROPIC_BASE_URL: api.url,
        ANTHROPIC_API_KEY: FAKE_API_KEY,
        HALUGRAPH_AGENT_PATH: agents,
        [CLAUDE_TEST_MARK]: job.mark,
        ...(job.syncOff ? { CLAUDE_CODE_SYNC_PLUGIN_INSTALL: '' } : {}),
      },
    });
    step(`server ${hlg.url} for ${hlg.root}`);
    const origin = new URL(hlg.url).origin;
    const token = await terminalToken(hlg.url);
    const created = await fetch(new URL('api/terminals', hlg.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, [TERMINAL_TOKEN_HEADER]: token },
      body: JSON.stringify({ cols: 120, rows: 40 }),
    });
    if (!created.ok) throw new Error(`POST /api/terminals: ${created.status} ${await created.text()}`);
    const id = ((await created.json()) as { terminal: { id: string } }).terminal.id;
    step(`terminal ${id}`);
    const socket = new WebSocket(`${origin.replace(/^http/, 'ws')}/ws/terminal/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`, { headers: { origin } });
    ws = socket;
    let exited: TerminalControlMessage | null = null;
    // the terminal's answers to the queries Claude Code sends, as xterm.js gives them in the UI (never to the replay)
    let replaying = false;
    let answeredTo = 0;
    const answer = () => {
      if (replaying) return;
      const re = new RegExp(TERMINAL_QUERY.source, 'g');
      re.lastIndex = answeredTo;
      for (let m = re.exec(output); m; m = re.exec(output)) {
        const reply = queryReply(m[0]);
        if (reply) socket.send(Buffer.from(reply, 'utf8'));
        answeredTo = re.lastIndex;
      }
      // a query cut at the end of this chunk is read again with the next one
      answeredTo = Math.max(answeredTo, output.length - 16);
    };
    socket.on('message', (data, isBinary) => {
      if (isBinary) {
        output += Buffer.from(data as Buffer).toString('utf8');
        answer();
      } else {
        const m = JSON.parse(String(data)) as TerminalControlMessage;
        if (m.type === 'exit') exited = m;
        if (m.type === 'replay') {
          replaying = m.phase === 'start';
          if (!replaying) answeredTo = output.length;
        }
      }
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
    });
    const type = (text: string) => socket.send(Buffer.from(text, 'utf8'));
    // the shell's prompt, then the version (a line the session's own output never has), then the session
    await until('the shell prompt', () => stripAnsi(output).trim().length > 0, 20_000);
    type('claude --version\r');
    result.version = (await until('claude --version', () => /(\d+\.\d+\.\d+) \(Claude Code\)/.exec(stripAnsi(output)), 30_000))[1];
    step(`claude ${result.version}`);
    const before = output.length;
    type(`claude "${TUI_PROMPT}"\r`);
    // a new folder: the trust question (its default answer is "No, exit" in 2.1.287 and 2.1.358: choose "Yes" by its number)
    const trust = await until('the trust question, or a first request', () => (/Itrustthisfolder/i.test(squash(output.slice(before))) ? 'question' : firstMainRequest(api.requests()) ? 'none' : null));
    if (trust === 'question') {
      const shown = squash(output.slice(before));
      step(`trust question: ${shown.slice(shown.search(/Quicksafetycheck|Doyoutrust|trust/i), shown.search(/Itrustthisfolder/i) + 16)}`);
      const numbered = /1\.Yes,Itrustthisfolder/i.test(shown);
      await new Promise((r) => setTimeout(r, 1000)); // the dialog takes keys once it has read the terminal's answers
      type(numbered ? '1' : '\x1b[B');
      if (!numbered) {
        await until('"Yes" selected', () => /❯Yes,Itrustthisfolder/.test(squash(output.slice(-400))), 10_000);
        await new Promise((r) => setTimeout(r, 300));
        type('\r');
      }
      step(`answered (${numbered ? '"1"' : 'down, enter'})`);
    } else step('no trust question');
    // the dummy key: approved in the home (`approveFakeKey`), else Claude Code asks once whether to use it — "Yes"
    const afterTrust = output.length;
    const asked = await until('a first request, or the API key question', () => (firstMainRequest(api.requests()) ? 'none' : /Detectedacustomapikey/i.test(squash(output.slice(afterTrust))) ? 'key' : null));
    if (asked === 'key') {
      await new Promise((r) => setTimeout(r, 1000));
      type('\x1b[A');
      await until('"Yes" selected', () => /❯Yes/.test(squash(output.slice(-300))), 10_000);
      await new Promise((r) => setTimeout(r, 300));
      type('\r');
      step('API key question answered (Yes: the dummy key)');
    }
    const first = await until('the first main-loop request at the fake API', () => firstMainRequest(api.requests()));
    result.first = { text: first.text, tools: first.tools, body: JSON.stringify(first.body ?? null) };
    step(`first request (${first.tools.length} tools)`);
    // the fake API's answer: Claude Code shows it, then waits for the next prompt
    result.answered = await until('the fake answer on the screen', () => squash(output).includes(FAKE_ANSWER), 30_000).catch(() => false);
    step(result.answered ? 'the fake answer is on the screen' : 'no fake answer on the screen');
    await new Promise((r) => setTimeout(r, 500));
    type('/exit');
    await new Promise((r) => setTimeout(r, 400));
    type('\r');
    const exitedAt = output.length;
    await until('claude to exit (the shell again)', () => processesWithMark(job.mark, []).every((l) => !/(^|\/)claude( |$)|versions\/\d/.test(l.split(': ').slice(1).join(': '))) && output.length > exitedAt, 30_000).catch(() => step('claude did not exit on /exit'));
    step('after /exit');
    const closed = await fetch(new URL(`api/terminals/${encodeURIComponent(id)}`, hlg.url), { method: 'DELETE', headers: { 'content-type': 'application/json', origin, [TERMINAL_TOKEN_HEADER]: token }, body: '{}' });
    if (!closed.ok) throw new Error(`DELETE /api/terminals/${id}: ${closed.status} ${await closed.text()}`);
    step(`terminal closed${exited ? ` (its shell ended: ${JSON.stringify(exited)})` : ''}`);
    const serverPid = Number((await hlg.api.get('/api/project')).pid);
    // the shell, Claude Code and what it started (the MCP relay …) are gone; the server and its helpers stay
    const ours = () => processesWithMark(job.mark, []).filter((l) => !l.startsWith(`${serverPid}: `) && /claude|halugraph-mcp|(^|\/)(ba|da)?sh( |$)/.test(l.split(': ').slice(1).join(': ')));
    await until('no process of the session', () => ours().length === 0, 10_000).catch(() => undefined);
    result.leftAfterClose = ours();
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
    step(`error: ${result.error}`);
  } finally {
    ws?.close();
    result.requests = api.requests().map((q) => `${q.method} ${q.path} (${q.tools.length} tools${q.step !== null ? `, step ${q.step}` : ''})`);
    result.raw = output.slice(-20_000);
    result.screen = stripAnsi(output).slice(-4000);
    await hlg?.dispose().catch((e: unknown) => step(`dispose: ${String(e)}`));
    await api.stop();
  }
  return result;
}

/** Is this file the script node runs (not a module the spec imports)? */
function isScript(): boolean {
  try {
    return !!process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isScript()) {
  const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')) as ClaudeTuiJob;
  runClaudeTui(job).then(
    (r) => {
      fs.writeFileSync(job.out!, JSON.stringify(r));
      process.exit(0);
    },
    (err: unknown) => {
      process.stderr.write(`claude-plugins-tui driver: ${String(err)}\n`);
      process.exit(1);
    },
  );
}
