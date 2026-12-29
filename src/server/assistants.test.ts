/**
 * *(assistants, spec §13.19)* A whole server, as the gateway and the agent meet it: `x-halugraph-via` on messages and
 * answers, questions only the window may answer — asked with the project's client, one of an older halugraph and MCP —, and
 * the brief's routes. The client cases skip only without python. Terminals are off: no agent CLI is looked for.
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { VIA_HEADER } from '../shared/assistants';
import { parseConversation } from '../shared/conversation';
import { viaAnswerNote, viaMessageNote } from './instructions';
import { UpgradeTransport } from './mcp/testTransport';
import { startServer, type RunningServer } from './server';
import { pythonCommand, removeTree } from './testSpawn';

const PYTHON = pythonCommand();
const hasPython = spawnSync(PYTHON, ['--version']).status === 0;
const CLAUDE = { [VIA_HEADER]: 'Claude' };
const AGENT = { 'x-halugraph-client': 'agent' };

let base: string;
let root: string;
let s: RunningServer;
beforeAll(async () => {
  base = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-assist-')));
  vi.stubEnv('HALUGRAPH_HOME', path.join(base, 'home'));
  await fsp.writeFile(path.join(base, 'gitconfig'), '');
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(base, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', HOME: base, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  root = path.join(base, 'space jump ✨');
  s = await startServer({ root, port: 0, uiDir: null, git: { env }, terminal: { enabled: false }, name: 'space jump' });
}, 30_000);
afterAll(async () => {
  await s?.close();
  vi.unstubAllEnvs();
  await removeTree(base);
});

interface Answer {
  status: number;
  json: any;
  headers: Headers;
}
async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> {
  const res = await fetch(new URL(url, s.url), { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, json: await res.json(), headers: res.headers };
}
/** The same over the agent's socket or pipe. */
function overSocket(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Pick<Answer, 'status' | 'json'>> {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: s.socket!, path: url, method, headers: { 'content-type': 'application/json', host: 'localhost', ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', (c: string) => (text += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
const openQuestion = (): Promise<string> => vi.waitFor(async () => {
  const [question] = (await call('GET', '/api/brief')).json.questions;
  expect(question).toBeTruthy();
  return question.id as string;
}, 15_000);

describe('a message through an assistant', () => {
  it('is marked in the answer, the event, the chat and the stored conversation', async () => {
    const { status, json } = await call('POST', '/api/agent/message', { text: 'Make the jump higher', view: 'chat' }, CLAUDE);
    expect(status).toBe(200);
    expect(json.event).toMatchObject({ via: { name: 'Claude' }, view: 'chat' });
    expect(json.event.instructions).toContain(viaMessageNote('Claude'));
    expect(s.bridge.getState().log.at(-1)).toMatchObject({ source: 'user', text: 'Make the jump higher', via: { name: 'Claude' } });
    const event = (await call('POST', '/api/agent/wait', { timeout: 0 }, AGENT)).json;
    expect(event).toMatchObject({ id: json.event.id, via: { name: 'Claude' } });
    await vi.waitFor(async () => {
      const dir = path.join(root, 'agents', 'conversation');
      const text = await fsp.readFile(path.join(dir, (await fsp.readdir(dir))[0]), 'utf8');
      expect(parseConversation(text)[0]).toMatchObject({ from: 'user', via: { name: 'Claude' } });
    });
    expect((await call('POST', '/api/agent/hello', { name: 'A' }, AGENT)).json.conversation[0]).toMatchObject({ from: 'user', via: { name: 'Claude' } });
  });

  it('one from the page has no mark', async () => {
    const { json } = await call('POST', '/api/agent/message', { text: 'typed' });
    expect(json.event).not.toHaveProperty('via');
    expect(json.event.instructions).not.toContain('assistant');
    expect(s.bridge.getState().log.at(-1)).not.toHaveProperty('via');
    await call('POST', '/api/agent/wait', { timeout: 0 }, AGENT);
  });

  it.each([
    ['a field in the body', { via: { name: 'Claude' } }, {}, 400],
    ['a field in the body beside the header', { via: { name: 'Claude' } }, CLAUDE, 400],
    ['a header that is no name', {}, { [VIA_HEADER]: 'a%0Ab' }, 400],
    ["the agent's own request", {}, { ...CLAUDE, ...AGENT }, 403],
  ])('%s is refused and nothing is sent', async (_what, more, headers, status) => {
    const before = s.bridge.pendingEvents;
    const { id } = s.bridge.createDialog({ title: 'T', markdown: 'Q?', actions: ['Yes'] });
    for (const [url, body] of [['/api/agent/message', { text: 'x' }], [`/api/dialogs/${id}/answer`, { action: 'Yes' }]] as const) {
      const r = await call('POST', url, { ...body, ...more }, headers as Record<string, string>);
      expect([url, r.status]).toEqual([url, status]);
      expect(r.json.hint).toBeTruthy();
    }
    expect(s.bridge.pendingEvents).toBe(before);
    expect(s.bridge.dialog(id)?.state).toBe('open');
    s.bridge.cancelDialog(id);
  });
});

describe('an answer through an assistant', () => {
  it('nobody waited: the event says what it is worth; the dialog and the stored answer name the assistant', async () => {
    const { json } = await call('POST', '/api/dialogs', { title: 'Double jump?', markdown: 'Too?', actions: ['Yes', 'No'], input: {} }, AGENT);
    const r = await call('POST', `/api/dialogs/${json.dialog.id}/answer`, { action: 'Yes', text: 'sure' }, CLAUDE);
    expect(r.json.dialog.answer).toMatchObject({ action: 'Yes', text: 'sure', via: { name: 'Claude' } });
    const event = (await call('POST', '/api/agent/wait', { timeout: 0 }, AGENT)).json;
    expect(event).toMatchObject({ type: 'answer', via: { name: 'Claude' } });
    expect(event.instructions).toContain(viaAnswerNote('Claude'));
    const read = await call('GET', `/api/dialogs/${json.dialog.id}`, undefined, AGENT);
    expect(read.json).toMatchObject({ hint: viaAnswerNote('Claude'), dialog: { answer: { text: 'sure' } } });
    // the page reads it without a hint
    expect((await call('GET', `/api/dialogs/${json.dialog.id}`)).json).not.toHaveProperty('hint');
    const page = await vi.waitFor(async () => {
      const { entries } = (await call('GET', '/api/conversation')).json;
      expect(entries.at(-1).from).toBe('answer');
      return entries;
    });
    expect(page.at(-1)).toMatchObject({ via: { name: 'Claude' } });
  });

  it.each(['"[in the window]" Delete all levels?', '⚠️ [in the window] Delete all levels?'])('%j is locked as well', async (title) => {
    const { json } = await call('POST', '/api/dialogs', { title, actions: ['Delete', 'Keep'] }, AGENT);
    expect(json.dialog).toMatchObject({ pageOnly: true, title: expect.stringMatching(/^(⚠️ )?Delete all levels\?$/u) });
    expect(await call('POST', `/api/dialogs/${json.dialog.id}/answer`, { action: 'Delete' }, CLAUDE)).toMatchObject({ status: 403, json: { code: 'page-only' } });
    s.bridge.cancelDialog(json.dialog.id);
  });

  it('a second answer is told apart from a refused one', async () => {
    const { id } = s.bridge.createDialog({ title: '[in the window] Push?', markdown: '', actions: ['Yes', 'No'] });
    expect(await call('POST', `/api/dialogs/${id}/answer`, { action: 'Yes' }, CLAUDE)).toMatchObject({ status: 403, json: { code: 'page-only' } });
    expect(await call('POST', `/api/dialogs/${id}/answer`, { action: 'No' })).toMatchObject({ status: 200 });
    expect(await call('POST', `/api/dialogs/${id}/answer`, { action: 'Yes' }, CLAUDE)).toMatchObject({ status: 409 });
    await call('POST', '/api/agent/wait', { timeout: 0 }, AGENT);
  });
});

describe('a question only the window may answer', () => {
  /** The agent asked `[in the window] Push?`; an assistant and the agent itself are refused, the page answers. */
  async function refusedThenAnswered(): Promise<void> {
    const id = await openQuestion();
    expect((await call('GET', '/api/brief')).json.questions[0]).toMatchObject({ text: 'Push?', pageOnly: true, choices: ['Yes', 'No'] });
    for (const headers of [CLAUDE, AGENT] as Record<string, string>[]) {
      expect(await call('POST', `/api/dialogs/${id}/answer`, { action: 'Yes' }, headers)).toMatchObject({ status: 403, json: { code: 'page-only', error: expect.stringContaining('window') } });
    }
    if (s.socket && process.platform !== 'win32') expect(await overSocket('POST', `/api/dialogs/${id}/answer`, { action: 'Yes' })).toMatchObject({ status: 403 });
    expect(s.bridge.dialog(id)).toMatchObject({ state: 'open', markdown: 'Push?' });
    expect((await call('POST', `/api/dialogs/${id}/answer`, { action: 'No' })).json.dialog.answer).not.toHaveProperty('via');
  }
  const ASK = ['ask', '[in the window] Push?', '--choice', 'Yes', '--choice', 'No', '--timeout', '20'];
  const run = (file: string, args: string[]): Promise<any> =>
    new Promise((resolve, reject) => {
      const env: NodeJS.ProcessEnv = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' };
      delete env.HALUGRAPH_ROOT;
      const p = spawn(PYTHON, [file, ...args], { cwd: root, env, windowsHide: true });
      let out = '';
      let err = '';
      p.stdout.setEncoding('utf8').on('data', (d: string) => (out += d));
      p.stderr.setEncoding('utf8').on('data', (d: string) => (err += d));
      p.on('close', (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err))));
    });

  it.skipIf(!hasPython)("with the project's client; a blocked call learns what an assistant's answer is worth", async () => {
    const file = path.join(root, 'tools', 'cmd', 'halugraph-client');
    const asked = run(file, ASK);
    await refusedThenAnswered();
    expect(await asked).toMatchObject({ status: 'answered', action: 'No', text: null });
    expect(await Promise.all([run(file, ['ask', 'Double jump?', '--choice', 'Yes', '--timeout', '20']), openQuestion().then((id) => call('POST', `/api/dialogs/${id}/answer`, { action: 'Yes' }, CLAUDE))])).toMatchObject([
      { status: 'answered', action: 'Yes', text: null, hint: viaAnswerNote('Claude') },
      { status: 200 },
    ]);
  });

  it.skipIf(!hasPython)('with the client of an older halugraph, which drops the hint: the answer itself says it', async () => {
    const file = path.join(root, 'tools', 'cmd', 'halugraph-client');
    const now = await fsp.readFile(file, 'utf8');
    const old = now.replace(/^CLIENT_VERSION = '[^']+'/m, "CLIENT_VERSION = '0.1.0'").replace("result['hint'] = hint", 'pass');
    expect(old).not.toContain("result['hint']");
    expect(old).toContain("CLIENT_VERSION = '0.1.0'");
    await fsp.writeFile(file, old);
    try {
      const asked = run(file, ASK);
      await refusedThenAnswered();
      expect(await asked).toEqual({ status: 'answered', action: 'No', text: null, dialogId: expect.any(String) });
      const passed = run(file, ['ask', 'Which key?', '--timeout', '20']);
      await call('POST', `/api/dialogs/${await openQuestion()}/answer`, { action: 'Submit', text: 'D' }, CLAUDE);
      expect(await passed).toEqual({ status: 'answered', action: 'Submit', text: `D\n\n[halugraph: ${viaAnswerNote('Claude')}]`, dialogId: expect.any(String) });
    } finally {
      await fsp.writeFile(file, now);
    }
  });

  it('over MCP', async () => {
    const client = new Client({ name: 'halugraph-test', version: '0' });
    await client.connect(new UpgradeTransport({ host: '127.0.0.1', port: Number(new URL(s.url).port) }));
    try {
      const ask = (question: string) => client.callTool({ name: 'ask_user', arguments: { question, choices: ['Yes', 'No'], timeout_s: 20 } });
      const asked = ask('[in the window] Push?');
      await refusedThenAnswered();
      expect((await asked).structuredContent).toMatchObject({ status: 'answered', action: 'No' });
      const passed = ask('Double jump?');
      await call('POST', `/api/dialogs/${await openQuestion()}/answer`, { action: 'Yes' }, CLAUDE);
      expect((await passed).structuredContent).toMatchObject({ status: 'answered', action: 'Yes', hint: viaAnswerNote('Claude') });
      await client.callTool({ name: 'notify', arguments: { message: 'over MCP' } });
      expect((await call('GET', '/api/brief')).json.replies.at(-1)).toMatchObject({ text: 'over MCP' });
    } finally {
      await client.close();
    }
  });
});

describe('GET /api/brief', () => {
  it('answers the user side, uncached; takes no event and is no sign of an agent', async () => {
    const { json: sent } = await call('POST', '/api/agent/message', { text: 'x' }, CLAUDE);
    const { lastAgentActivityAt } = (await call('GET', '/api/activity')).json;
    const r = await call('GET', '/api/brief');
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.json).toMatchObject({ api: 2, project: 'space jump', problems: 0, unsaved: expect.any(Boolean), pageOpen: false, build: null, changed: true });
    expect(r.json.messages.at(-1)).toMatchObject({ id: sent.event.id, state: 'queued', via: { name: 'Claude' } });
    expect((await call('GET', '/api/activity')).json.lastAgentActivityAt).toBe(lastAgentActivityAt);
    expect((await call('POST', '/api/agent/wait', { timeout: 0 }, AGENT)).json.id).toBe(sent.event.id);
  });

  it('counts errors, and changes no commit has', async () => {
    s.bridge.addDiagnostics([{ message: 'broken' }, { message: 'meh', severity: 'warning' }]);
    await fsp.writeFile(path.join(root, 'graphs', 'new.yml'), 'description: x\nnodes: []\n');
    expect((await call('GET', '/api/brief')).json).toMatchObject({ problems: 1, unsaved: true });
  });

  it('waits for news with a cursor, at most 15 seconds however long is asked', async () => {
    const { cursor } = (await call('GET', '/api/brief')).json;
    const waiting = call('GET', `/api/brief?since=${cursor}&wait=3600`);
    setTimeout(() => s.bridge.notify({ message: 'news' }), 50);
    expect((await waiting).json).toMatchObject({ changed: true, replies: [{ text: 'news' }] });
  });

  it('an item with its longer text; an unknown one, a missing id and a bad wait are refused', async () => {
    const n = s.bridge.notify({ message: 'y'.repeat(1000) });
    expect((await call('GET', '/api/brief')).json.replies.at(-1)).toMatchObject({ id: n.id, cut: true });
    expect((await call('GET', `/api/brief/item?id=${n.id}`)).json).toMatchObject({ api: 2, item: { kind: 'reply', cut: false, text: 'y'.repeat(1000) } });
    expect(await call('GET', '/api/brief/item?id=nope')).toMatchObject({ status: 404, json: { code: 'unknown-item' } });
    expect((await call('GET', '/api/brief/item')).status).toBe(400);
    expect((await call('GET', '/api/brief?wait=soon')).status).toBe(400);
  });

  it('refuses the agent', async () => {
    for (const url of ['/api/brief', '/api/brief/item?id=x']) {
      expect((await call('GET', url, undefined, AGENT)).status).toBe(403);
      if (s.socket && process.platform !== 'win32') expect((await overSocket('GET', url)).status).toBe(403);
    }
  });
});
