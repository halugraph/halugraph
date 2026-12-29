/**
 * *(brands, spec §13.18)* Without an `agents` list halugraph's launcher path is byte for byte what it was before the list
 * existed: the SHA-256 of the project page, `/me`, the start options, the project server's spec and options, `GET
 * /api/agents/available` and every launch refusal stands in offerBaseline.json, taken from the code before the
 * list's first line. The pages of the gateway are in gateway/brandBaseline.test.ts. No agent CLI is run: the detector's probe is fake.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { isStoreError } from '../server/paths';
import { AgentDetector, registerAgentRoutes } from '../server/terminal/agents';
import type { CloudLimits } from '../shared/cloudApi';
import type { AgentCli } from '../shared/types';
import { apiRoutes } from './gateway/apiRoutes';
import { createOperationStore } from './gateway/operations';
import { request as kitRequest, startKit } from './gateway/serverTestKit';
import { createWorkspaceManager, startOptionsFor } from './gateway/workspaces';
import { harnessAiConfig } from './testing/harness';
import { fakeDeps, fakeSupervisor, invokeRoute, profile, testConfig } from './testing/serviceFakes';
import { hostedStartOptions, parseProjectServerSpec } from './workspace/projectServer';
import { asStartOptions } from './workspace/protocol';

const FILE = path.join(__dirname, 'offerBaseline.json');
const linux = process.platform !== 'win32';
const got: Record<string, string> = {};
const texts: string[] = [];

const note = (name: string, v: unknown) => {
  if (name in got) throw new Error(`twice: ${name}`);
  const text = typeof v === 'string' ? v : JSON.stringify(v);
  texts.push(text);
  got[name] = createHash('sha256').update(text).digest('hex');
};

const dirs: string[] = [];
const AI = { model: 'gemini-3.8-flash', thinking: 'medium' as const, contextTokens: 1_048_576, maxOutputTokens: 32_000 };

function startOptions(): void {
  const user = { id: 7, login: 'skmp' };
  const project = { id: 'abcdef012345', slug: 'my-synth', previewId: 'abcdefghijklmnop' };
  for (const auth of ['github', 'password'] as const)
    for (const withAi of [false, true])
      for (const canPublish of [false, true]) {
        const config = testConfig({ auth, publicUrl: 'https://halugraph.com', previewDomain: 'halugraph-preview.com', ...(withAi ? { ai: harnessAiConfig() } : {}) });
        const limits = { maxRunningProjects: 4, maxAttachmentBytes: 95 * 1024 * 1024 } as CloudLimits;
        const o = startOptionsFor(config, user, project, '0.7.1', limits, canPublish, withAi ? AI : undefined);
        const name = `${auth} ai=${withAi} publish=${canPublish}`;
        note(`start options ${name}`, o);
        const checked = asStartOptions(JSON.parse(JSON.stringify(o)), 'my-synth');
        note(`checked options ${name}`, checked);
        if (!checked.ok) throw new Error(checked.error);
        const { maxRunningProjects: _m, ai: _ai, ...rest } = checked.value;
        const spec = parseProjectServerSpec({ root: '/home/artist/projects/my-synth', ...rest, ...(withAi ? { ai: { model: AI.model, opencodeConfig: '/tmp/a/opencode.json', launcher: '/tmp/a/opencode' } } : {}) });
        note(`spec ${name}`, spec);
        if (typeof spec === 'string') throw new Error(spec);
        note(`hosted options ${name}`, hostedStartOptions(spec, () => undefined));
      }
}

async function me(): Promise<void> {
  const base = fakeDeps({ users: [profile(1, 'alice', 1, [{ id: 'aaaaaaaaaaaa', slug: 'synth', previewId: 'abcdefghijklmnop', createdAt: '2026-09-01T00:00:00.000Z' }])] });
  const operations = createOperationStore(base.clock);
  const workspaces = createWorkspaceManager({ ...base, operations, supervisorClient: () => fakeSupervisor(), pollIntervalMs: 0 });
  const user = (await base.users.get(1))!;
  const ai = { infoFor: async () => ({ model: AI.model, usedMicroUsd: 1, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-02T00:00:00.000Z' }) };
  for (const withAi of [false, true]) {
    const r = await invokeRoute(apiRoutes({ ...base, workspaces, operations, ...(withAi ? { ai } : {}) } as never), { method: 'GET', path: '/api/me', user });
    note(`me ai=${withAi}`, { status: r.status, json: r.json });
  }
}

async function projectPage(): Promise<void> {
  const k = await startKit();
  try {
    const r = await kitRequest(k, { path: '/skmp/synth/', cookie: 'skmp-cookie' });
    const { date: _date, ...headers } = r.headers;
    if (r.status !== 200 || !r.text.includes('halugraph-storage-scope')) throw new Error(`the project page: ${r.status}`);
    note('project page', { status: r.status, headers, body: r.text });
  } finally {
    await k.close();
  }
}

async function launcherRoutes(): Promise<void> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg offer-'));
  dirs.push(dir);
  const all: AgentCli[] = ['claude', 'codex', 'opencode'];
  const outputs: Record<AgentCli, string> = { claude: '2.1.285 (Claude Code)', codex: 'codex-cli 0.159.2', opencode: '1.18.34' };
  for (const [name, found, withAi, hosted] of [
    ['local', all, false, false],
    ['hosted', all, false, true],
    ['hosted with ai', all, true, true],
    ['hosted, none found', [], true, true],
  ] as const) {
    const bin = path.join(dir, name);
    await fsp.mkdir(bin);
    for (const f of found) await fsp.writeFile(path.join(bin, f), '#!/bin/sh\n', { mode: 0o755 });
    const detector = new AgentDetector({
      env: { PATH: bin },
      probe: async (file) => ({ output: outputs[path.basename(file) as AgentCli], code: 0, timedOut: false }),
      loginHints: hosted,
      ...(withAi ? { halugraphAi: { model: AI.model, opencodeConfig: '/a/opencode.json', launcher: '/a/opencode' }, isRegularFile: () => true } : {}),
    });
    const app = express();
    app.use(express.json());
    app.use('/api/agents', registerAgentRoutes(express.Router(), {
      detector,
      platform: 'linux',
      ...(hosted ? { hosted: true } : {}),
      createSession: async (o) => ({ id: 't1', title: o.title ?? '', kind: 'agent', agent: o.agent, shell: 'bash', cols: 80, rows: 24, running: true, createdAt: '2026-10-01T00:00:00.000Z' }) as never,
    }));
    app.use(((err, _req, res, _next) => {
      if (isStoreError(err)) res.status(err.status).json({ error: err.message, hint: err.hint });
      else res.status(500).json({ error: String(err) });
    }) as express.ErrorRequestHandler);
    const say = (r: request.Response) => ({ status: r.status, body: JSON.parse(JSON.stringify(r.body).replaceAll(dir, '<dir>')) as unknown });
    note(`available ${name}`, say(await request(app).get('/api/agents/available')));
    for (const body of [...all.map((agent) => ({ agent })), { agent: 'opencode', ai: 'halugraph' }, { agent: 'x' }]) {
      note(`launch ${name} ${JSON.stringify(body)}`, say(await request(app).post('/api/agents/launch').send({ ...body, cols: 80, rows: 24 })));
    }
  }
}

describe.skipIf(!linux)('(brands) without a list of AIs not a byte changes [cloud mode is Linux-only (spec §13)]', () => {
  afterAll(async () => {
    for (const d of dirs) await fsp.rm(d, { recursive: true, force: true });
  });
  it('every digest is the one taken before the list existed, and no answer names one', async () => {
    startOptions();
    await me();
    await projectPage();
    await launcherRoutes();
    expect(Object.keys(got).length).toBeGreaterThan(50);
    expect(got).toEqual(JSON.parse(fs.readFileSync(FILE, 'utf8')));
    for (const t of texts) expect(t).not.toMatch(/"offered"|"agents":\["|halugraph-offered/);
  });
});
