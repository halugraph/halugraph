/**
 * *(tracked prompts, spec §6.7)* A whole server with the real store: a talk, a save, a restart. The commit holds the
 * files; the new run has them behind GET and in hello only — no event, notification, dialog or log line of the old one.
 * An existing project stores nothing until its user chose. Terminals are off: no agent CLI is looked for.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { CONVERSATION_FILE_RE } from '../shared/conversation';
import { ConversationStore } from './conversation';
import { Git } from './git';
import { initProject } from './init';
import { startServer, type RunningServer } from './server';
import { removeTree } from './testSpawn';

const dirs: string[] = [];
const running: RunningServer[] = [];
let env: NodeJS.ProcessEnv;
let home: string;

async function tmp(prefix: string): Promise<string> {
  const dir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}
beforeAll(async () => {
  home = await tmp('hlg-convsrv-home-');
  vi.stubEnv('HALUGRAPH_HOME', home);
  await fsp.writeFile(path.join(home, 'gitconfig'), '');
  env = { ...process.env, GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', HOME: home, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  for (const k of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_DIR', 'GIT_WORK_TREE']) delete env[k];
});
afterAll(async () => {
  await Promise.all(running.map((s) => s.close()));
  vi.unstubAllEnvs();
  await Promise.all(dirs.map((d) => removeTree(d)));
});

async function start(root: string): Promise<RunningServer> {
  const s = await startServer({ root, port: 0, uiDir: null, git: { env }, terminal: { enabled: false } });
  running.push(s);
  return s;
}
async function send(s: RunningServer, method: string, url: string, body?: unknown): Promise<any> {
  const res = await fetch(new URL(url, s.url), { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const json = await res.json();
  expect(res.status, JSON.stringify(json)).toBe(200);
  return json;
}
const names = async (root: string): Promise<string[]> => fsp.readdir(path.join(root, 'agents', 'conversation')).catch(() => []);

it('talk, save, restart: the commit holds it, the new run has it as data only', async () => {
  const root = path.join(await tmp('hlg conv srv ü-'), 'proj ✨');
  const first = await start(root);
  expect((await send(first, 'GET', '/api/state')).conversation).toEqual({ choice: 'on', files: 0 });
  await send(first, 'POST', '/api/agent/message', { text: 'hello there' });
  await send(first, 'POST', '/api/agent/message', { text: 'zanzibar', keep: false });
  await send(first, 'POST', '/api/agent/notify', { message: 'done it' });
  const { dialog } = await send(first, 'POST', '/api/dialogs', { title: 'Q?', markdown: 'which' });
  await send(first, 'POST', '/api/save', { message: 'S' });
  const [file] = await names(root);
  expect(file).toMatch(CONVERSATION_FILE_RE);
  expect((await new Git(root, { env }).tracked([`agents/conversation/${file}`])).size).toBe(1);
  const text = await fsp.readFile(path.join(root, 'agents', 'conversation', file), 'utf8');
  expect(text).toContain('hello there');
  expect(text).not.toContain('zanzibar');
  // sent right before the stop: still written, into a new file
  await send(first, 'POST', '/api/agent/notify', { message: 'last words' });
  const closed = vi.spyOn(ConversationStore.prototype, 'close');
  await first.close();
  expect(closed).toHaveBeenCalledTimes(1); // it waits for the queue
  closed.mockRestore();
  expect(await names(root)).toHaveLength(2);

  const second = await start(root);
  const state = second.bridge.getState();
  expect([state.pendingEvents, state.notifications, state.dialogs, state.tasks]).toEqual([0, [], [], []]);
  expect(state.log.map((l) => l.source)).toEqual(['server']);
  const page = await send(second, 'GET', '/api/conversation');
  expect(page.entries.map((e: { from: string; text: string }) => `${e.from}:${e.text}`)).toEqual(['user:hello there', 'agent:done it', 'question:which', 'agent:last words']);
  expect(page.entries[2].id).toBe(dialog.id);
  const hello = await send(second, 'POST', '/api/agent/hello', { name: 'A' });
  expect(hello.conversation.map((e: { text: string }) => e.text)).toEqual(['hello there', 'done it', 'which', 'last words']);
  expect(second.bridge.getState().pendingEvents).toBe(0);
  expect(await send(second, 'POST', '/api/conversation/delete', { id: page.entries[0].id })).toEqual({ deleted: 1, inHistory: true });
  expect(await send(second, 'POST', '/api/conversation/delete', { id: page.entries[3].id })).toEqual({ deleted: 1, inHistory: false });
});

it('files removed while nobody looked: the next hello does not have them', async () => {
  const root = path.join(await tmp('hlg conv srv ü-'), 'gone');
  const s = await start(root);
  await send(s, 'POST', '/api/agent/message', { text: 'hello gone' });
  expect((await send(s, 'POST', '/api/agent/hello', { name: 'A' })).conversation).toHaveLength(1);
  await fsp.rm(path.join(root, 'agents', 'conversation'), { recursive: true });
  expect(await send(s, 'POST', '/api/agent/hello', { name: 'A' })).not.toHaveProperty('conversation');
});

it('the end of a terminal reaches the bridge', async () => {
  const s = await start(path.join(await tmp('hlg conv srv ü-'), 'term'));
  const ended = vi.spyOn(s.bridge, 'terminalEnded');
  s.terminals.emit('exited', 't1-abcdef');
  expect(ended.mock.calls).toEqual([['t1-abcdef']]);
});

it('an existing project: nothing stored until the user chooses; the choice reaches every window', async () => {
  const root = path.join(await tmp('hlg conv srv ü-'), 'old');
  await initProject(root, { name: 'Old', git: { env } });
  // a project from before the feature has no value
  execFileSync('git', ['config', '--local', '--unset', 'halugraph.conversation'], { cwd: root, env });
  const s = await start(root);
  await send(s, 'POST', '/api/agent/message', { text: 'before' });
  expect((await send(s, 'GET', '/api/state')).conversation).toEqual({ choice: 'unset', files: 0 });
  expect(s.bridge.getState().log.at(-1)).not.toHaveProperty('stored');
  await send(s, 'POST', '/api/save', { message: 'S' });
  expect(fs.existsSync(path.join(root, 'agents', 'conversation'))).toBe(false);

  const ws = new WebSocket(new URL('/ws', s.url.replace('http', 'ws')));
  const choices: string[] = [];
  ws.on('message', (m) => {
    const msg = JSON.parse(String(m));
    if (msg.type === 'state') choices.push(msg.state.conversation.choice);
  });
  await vi.waitFor(() => expect(choices.at(-1)).toBe('unset'), 5000);
  await send(s, 'POST', '/api/conversation', { store: true });
  await vi.waitFor(() => expect(choices.at(-1)).toBe('on'), 5000);
  ws.close();
  await send(s, 'POST', '/api/agent/message', { text: 'after' });
  expect((await send(s, 'GET', '/api/conversation')).entries.map((e: { text: string }) => e.text)).toEqual(['after']);
});

it('delete all asks the whole history: on another branch, and after committed deletions one by one', async () => {
  const root = path.join(await tmp('hlg conv srv ü-'), 'hist');
  const s = await start(root);
  const g = (...args: string[]): string => execFileSync('git', args, { cwd: root, env, encoding: 'utf8' });
  await send(s, 'POST', '/api/agent/message', { text: 'SECRET' });
  await send(s, 'POST', '/api/save', { message: 'S' });
  const [{ id }] = (await send(s, 'GET', '/api/conversation')).entries;
  const branch = g('rev-parse', '--abbrev-ref', 'HEAD').trim();
  g('checkout', '--quiet', '-b', 'other', 'HEAD~1');
  // one entry whose file is not in this checkout: not found, and the answer says a commit has it
  const res = await fetch(new URL('/api/conversation/delete', s.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) });
  expect([res.status, await res.json()]).toMatchObject([404, { inHistory: true }]);
  expect(await send(s, 'POST', '/api/conversation/delete', { all: true })).toEqual({ deleted: 0, inHistory: true });
  await vi.waitFor(async () => expect((await send(s, 'GET', '/api/state')).conversation).toEqual({ choice: 'on', files: 0, committed: true }), 5000);

  g('checkout', '--quiet', branch);
  expect(await send(s, 'POST', '/api/conversation/delete', { id })).toEqual({ deleted: 1, inHistory: true });
  await send(s, 'POST', '/api/save', { message: 'S2' });
  await send(s, 'POST', '/api/agent/message', { text: 'new' });
  await vi.waitFor(async () => expect(await names(root)).toHaveLength(1), 5000);
  expect(await send(s, 'POST', '/api/conversation/delete', { all: true })).toEqual({ deleted: 1, inHistory: true });
});
