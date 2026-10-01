import { WS_CLOSE_WORKSPACE_STOPPING } from '../../shared/api';
import type { CloudOperation } from '../../shared/cloudApi';
import { ApiRequestError } from '../api/client';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { T0, makeGraph } from '../test/fixtures';
import type { CloudClient } from './client';
import { restartWorkspace } from './restart';
import { endSessionFromCloseCode, reportSessionEnd, resetCloudSessionForTests, useCloudSession } from './session';

const initial = useStore.getState();
const op = (patch: Partial<CloudOperation> = {}): CloudOperation => ({ id: 'r1', kind: 'restart', state: 'running', startedAt: T0, ...patch });

function client(ops: Array<CloudOperation | Error>, start: () => Promise<unknown> = async () => ({ operation: op() })) {
  return {
    me: vi.fn(),
    restartWorkspace: vi.fn(start),
    operation: vi.fn(async () => {
      const next = ops.length > 1 ? ops.shift()! : ops[0];
      if (next instanceof Error) throw next;
      return { operation: next };
    }),
  } as unknown as CloudClient & { restartWorkspace: ReturnType<typeof vi.fn>; operation: ReturnType<typeof vi.fn> };
}

async function answer(action: string) {
  await vi.waitFor(() => expect(useUi.getState().localDialogs).toHaveLength(1));
  const d = useUi.getState().localDialogs[0];
  useUi.getState().resolveLocalDialog(d.id, { action });
  return d;
}

const sleep = () => Promise.resolve();

beforeEach(() => {
  useStore.setState(initial, true);
  resetUiForTests();
  resetCloudSessionForTests();
});

describe('Restart workspace (spec §13.6 item 3)', () => {
  it('Cancel does nothing', async () => {
    const c = client([op({ state: 'done' })]);
    const reload = vi.fn();
    const p = restartWorkspace({ client: c, reload, sleep });
    const d = await answer('Cancel');
    await p;
    expect(d.title).toBe('Restart workspace?');
    expect(d.actions).toEqual(['Cancel', 'Restart workspace']);
    expect(c.restartWorkspace).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('restarts, waits for the operation and reloads; the stop it causes is not "your workspace stopped"', async () => {
    const c = client([op(), op({ state: 'done' })]);
    const reload = vi.fn();
    const p = restartWorkspace({ client: c, reload, sleep: async () => void endSessionFromCloseCode(WS_CLOSE_WORKSPACE_STOPPING) });
    await answer('Restart workspace');
    await p;
    expect(c.restartWorkspace).toHaveBeenCalledTimes(1);
    expect(c.operation).toHaveBeenCalledWith('r1');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(useCloudSession.getState().ended).toBeNull();
  });

  it('with unsaved changes it saves first', async () => {
    const save = vi.fn(async () => ({ commit: 'abc', message: 'Save', written: [], deleted: [] }));
    const g = makeGraph();
    useStore.setState({ save, graphs: { main: { name: 'main', doc: g, base: g, dirty: true, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null } } });
    const c = client([op({ state: 'done' })]);
    const p = restartWorkspace({ client: c, reload: vi.fn(), sleep });
    const d = await answer('Save and restart');
    await p;
    expect(d.actions).toEqual(['Cancel', 'Save and restart']);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.invocationCallOrder[0]).toBeLessThan(c.restartWorkspace.mock.invocationCallOrder[0]);
  });

  it('a failed save stops before anything restarts', async () => {
    const save = vi.fn(async () => {
      throw new ApiRequestError(500, { error: 'disk full' });
    });
    const g = makeGraph();
    useStore.setState({ save, graphs: { main: { name: 'main', doc: g, base: g, dirty: true, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null } } });
    const c = client([op({ state: 'done' })]);
    const p = restartWorkspace({ client: c, reload: vi.fn(), sleep });
    await answer('Save and restart');
    await p;
    expect(c.restartWorkspace).not.toHaveBeenCalled();
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error', title: 'Restart workspace' });
  });

  it('a refused restart says why and leaves the session alone', async () => {
    const c = client([op()], async () => {
      throw new ApiRequestError(409, { error: 'a push is running', hint: 'try again when it is done' });
    });
    const reload = vi.fn();
    const p = restartWorkspace({ client: c, reload, sleep });
    await answer('Restart workspace');
    await p;
    expect(reload).not.toHaveBeenCalled();
    expect(useCloudSession.getState().restarting).toBe(false);
    expect(useUi.getState().toasts.at(-1)?.message).toBe('a push is running\ntry again when it is done');
  });

  it('a failed operation says why and stops expecting the stop', async () => {
    const c = client([op({ state: 'failed', error: { code: 'cloud-capacity', message: 'halugraph.com is busy', hint: 'try again in a few minutes' } })]);
    const reload = vi.fn();
    const p = restartWorkspace({ client: c, reload, sleep });
    await answer('Restart workspace');
    await p;
    expect(reload).not.toHaveBeenCalled();
    expect(useCloudSession.getState().restarting).toBe(false);
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error', message: 'halugraph.com is busy\ntry again in a few minutes' });
  });

  it('keeps polling through a few network errors (the gateway is busy), then reloads', async () => {
    const c = client([new Error('down'), new Error('down'), op({ state: 'done' })]);
    const reload = vi.fn();
    const p = restartWorkspace({ client: c, reload, sleep });
    await answer('Restart workspace');
    await p;
    expect(c.operation).toHaveBeenCalledTimes(3);
    expect(reload).toHaveBeenCalled();
  });

  it('stops polling when the session ends (signed out meanwhile)', async () => {
    const c = client([op()]);
    const reload = vi.fn();
    let n = 0;
    const p = restartWorkspace({
      client: c,
      reload,
      sleep: async () => {
        if (++n === 3) reportSessionEnd('signed-out');
      },
    });
    await answer('Restart workspace');
    await p;
    expect(reload).not.toHaveBeenCalled();
    expect(c.operation.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('a malformed answer to the restart is an error, not a hang', async () => {
    const c = client([op()], async () => ({ nope: true }));
    const p = restartWorkspace({ client: c, reload: vi.fn(), sleep });
    await answer('Restart workspace');
    await p;
    expect(c.operation).not.toHaveBeenCalled();
    expect(useUi.getState().toasts.at(-1)?.level).toBe('error');
  });
});
