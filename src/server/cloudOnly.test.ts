/**
 * *(M7, zip; spec §13.15 "Not in this version", plan P15)* Project archives exist in cloud mode only: a local server
 * (startServer without `hosted`) has no `.zip` routes, no agent-files field and no dismiss route. A real server on an
 * ephemeral port, its project in a temp folder.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TERMINAL_TOKEN_HEADER } from '../shared/api';
import { startServer, type RunningServer } from './server';
import { removeTree } from './testSpawn';

let base: string;
let s: RunningServer | undefined;
const saved: Record<string, string | undefined> = {};
const KEYS = ['HALUGRAPH_AGENT_PATH', 'HALUGRAPH_HOME'];

beforeAll(async () => {
  for (const k of KEYS) saved[k] = process.env[k];
  base = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg cloud only-'));
  process.env.HALUGRAPH_AGENT_PATH = path.join(base, 'no agents');
  process.env.HALUGRAPH_HOME = path.join(base, 'hlghome');
  const cfg = path.join(base, 'gitconfig');
  await fsp.writeFile(cfg, '');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1', HOME: base, GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()) };
  s = await startServer({ root: path.join(base, 'proj'), port: 0, uiDir: null, git: { env } });
}, 60_000);
afterAll(async () => {
  await s?.close();
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await removeTree(base);
});

describe('local mode has no project archives (spec §13.15: cloud only)', () => {
  it('GET /api/agents/available has no agentFiles key, even with a record in .git', async () => {
    await fsp.writeFile(path.join(s!.root, '.git', 'halugraph-agent-files.json'), '{"v":1,"source":"upload","changed":[".mcp.json"],"count":1}\n');
    const res = await fetch(new URL('api/agents/available?refresh=1', s!.url), { headers: { [TERMINAL_TOKEN_HEADER]: s!.terminalToken } });
    expect(res.status).toBe(200);
    expect(Object.keys((await res.json()) as object)).toEqual(['agents']);
  });
  it('POST /api/agents/agent-files/dismiss → 404 (with the token)', async () => {
    const res = await fetch(new URL('api/agents/agent-files/dismiss', s!.url), { method: 'POST', headers: { 'content-type': 'application/json', [TERMINAL_TOKEN_HEADER]: s!.terminalToken }, body: '{}' });
    expect(res.status).toBe(404);
    await expect(fsp.stat(path.join(s!.root, '.git', 'halugraph-agent-files.json'))).resolves.toBeTruthy();
  });
  it.each([
    ['POST', 'api/project/zip/check'],
    ['POST', 'api/project/zip'],
    ['GET', 'api/project/zip/x'],
  ])('%s /%s → 404', async (method, route) => {
    const res = await fetch(new URL(route, s!.url), method === 'POST' ? { method, headers: { 'content-type': 'application/json' }, body: '{}' } : {});
    expect(res.status).toBe(404);
  });
});
