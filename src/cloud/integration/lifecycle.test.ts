/**
 * Gateway in process (spec §13.11): idle stop and restart (a short idle setting → stopped → "Starting…" → back),
 * the dashboard's workspace stop / restart, and nothing left running afterwards.
 */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { CloudHarness, HarnessSession } from '../testing/harness';
import { createProject, descendantProcesses, eventually, finishedOperation, makeFakeBuilds, openProject, startCloudHarness } from '../testing/harness';
import type { WorkspaceManagerExt } from '../gateway/workspaces';

const skip = process.platform === 'win32';
const ALICE = { id: 4001, login: 'alice' };

describe.skipIf(skip)('workspace lifecycle — cloud mode is Linux-only (spec §13)', () => {
  let h: CloudHarness;
  let tmp: string;
  let alice: HarnessSession;
  const savedHome = process.env.HALUGRAPH_HOME;

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg life ü-'));
    process.env.HALUGRAPH_HOME = path.join(tmp, 'halugraph-home');
    // 3 s without activity stops a workspace (the loop is driven by tick() here)
    h = await startCloudHarness({ users: [ALICE], ...(await makeFakeBuilds(tmp)), config: { idle: { stopAfterMin: 0.05, unattendedMaxH: 8 } } });
    alice = await h.signIn('alice');
  }, 60_000);

  afterAll(async () => {
    await h?.close();
    if (savedHome === undefined) delete process.env.HALUGRAPH_HOME;
    else process.env.HALUGRAPH_HOME = savedHome;
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(descendantProcesses().filter((p) => /halugraph-cloud|halugraph\.js|http-backend/.test(p.args))).toEqual([]);
  }, 60_000);

  it('stops an idle workspace and starts it again when the project is opened', async () => {
    const ws = h.gateway.deps.workspaces as WorkspaceManagerExt;
    await createProject(alice, 'synth');
    await openProject(alice, 'synth');
    const startedAround = performance.now();
    expect(ws.status(ALICE.id).status).toBe('running');
    const supervisorPid = descendantProcesses().find((p) => /halugraph-cloud\.js workspace/.test(p.args))?.pid;
    expect(supervisorPid).toBeTruthy();
    await new Promise((r) => setTimeout(r, 3500));
    await ws.tick();
    expect(ws.status(ALICE.id)).toMatchObject({ status: 'stopped', reason: 'idle' });
    // the supervisor and its project servers are gone
    await eventually(async () => (descendantProcesses().some((p) => p.pid === supervisorPid) ? undefined : true), 20_000);
    const audit = await h.gateway.deps.audit.read(undefined, 100);
    expect(audit.entries.some((e) => e.event === 'workspace-stopped' && e.reason === 'idle')).toBe(true);
    // a start within 10 s of the last one is refused (one per user per 10 s): busy, with the remaining wait
    const early = await alice.get('/alice/synth/api/project');
    if (performance.now() - startedAround < 9_000) {
      expect(early.status).toBe(503);
      expect(Number(early.headers['retry-after'])).toBeLessThanOrEqual(10);
    }
    await new Promise((r) => setTimeout(r, Math.max(0, 10_500 - (performance.now() - startedAround))));
    // then the API answers "starting" (503 + Retry-After: 2) while the workspace starts again
    const api = await alice.get('/alice/synth/api/project');
    expect(api.status).toBe(503);
    expect(api.headers['retry-after']).toBe('2');
    expect(api.json()).toMatchObject({ error: 'your workspace is starting' });
    await openProject(alice, 'synth');
    expect(ws.status(ALICE.id).status).toBe('running');
  }, 300_000);

  it('stops and restarts the workspace from the dashboard', async () => {
    const stop = await alice.post('/_/api/workspace/stop', {});
    expect(stop.json().workspace).toMatchObject({ status: 'stopped', reason: 'user' });
    await new Promise((r) => setTimeout(r, 10_000)); // one start per user per 10 s
    const restart = await alice.post('/_/api/workspace/restart', {});
    expect(restart.status).toBe(202);
    const op = await finishedOperation(alice, `/_/api/operations/${restart.json().operation.id}`);
    expect(op).toMatchObject({ kind: 'restart', state: 'done' });
    expect(h.gateway.deps.workspaces.status(ALICE.id).status).toBe('running');
  }, 300_000);
});
