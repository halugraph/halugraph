import { STORAGE_SCOPE_META, WS_CLOSE_ACCESS_REMOVED, WS_CLOSE_SIGNED_OUT, WS_CLOSE_WORKSPACE_STOPPING } from '../../shared/api';
import {
  confirmSessionEnd,
  onSessionEnded,
  reportSessionEnd,
  resetCloudSessionForTests,
  sessionEnded,
  sessionEndedByClose,
  setSessionProbeForTests,
  setWorkspaceRestarting,
  useCloudSession,
} from './session';

beforeEach(() => resetCloudSessionForTests());
afterEach(() => {
  resetCloudSessionForTests();
  document.head.querySelectorAll(`meta[name="${STORAGE_SCOPE_META}"]`).forEach((m) => m.remove());
});

/** The page as the gateway serves it (the storage-scope meta). */
function hostedPage() {
  const meta = document.createElement('meta');
  meta.name = STORAGE_SCOPE_META;
  meta.content = 'u1.p1';
  document.head.appendChild(meta);
}

/** `GET /_/api/me` answers `status` (a fake; counts the calls). */
function probe(status: number | (() => Promise<number>)) {
  const fn = vi.fn(typeof status === 'number' ? async () => status : status);
  setSessionProbeForTests(fn);
  return fn;
}

describe('cloud session end (spec §13.6 item 3)', () => {
  it('starts open', () => {
    expect(useCloudSession.getState().ended).toBeNull();
    expect(sessionEnded()).toBe(false);
  });

  it('4401 / 4403 end the session once the gateway confirms (GET /_/api/me → 401)', async () => {
    probe(401);
    await expect(sessionEndedByClose(WS_CLOSE_SIGNED_OUT, true)).resolves.toBe(true);
    expect(useCloudSession.getState().ended).toBe('signed-out');
    resetCloudSessionForTests();
    probe(401);
    await expect(sessionEndedByClose(WS_CLOSE_ACCESS_REMOVED, true)).resolves.toBe(true);
    expect(useCloudSession.getState().ended).toBe('access-removed');
  });

  it('4503 (the workspace stopping) ends it at once, without asking', () => {
    const p = probe(200);
    expect(sessionEndedByClose(WS_CLOSE_WORKSPACE_STOPPING, true)).toBe(true);
    expect(useCloudSession.getState().ended).toBe('workspace-stopped');
    expect(p).not.toHaveBeenCalled();
  });

  it('(finding 16) a 4401 / 4403 the gateway does not confirm (me → 200) is a workspace error, not a sign-out', async () => {
    probe(200);
    await expect(sessionEndedByClose(WS_CLOSE_SIGNED_OUT, true)).resolves.toBe(false);
    await expect(sessionEndedByClose(WS_CLOSE_ACCESS_REMOVED, false)).resolves.toBe(false);
    expect(sessionEnded()).toBe(false);
  });

  it('ignores other close codes of a socket that had opened (an ordinary drop), without asking', () => {
    const p = probe(401);
    hostedPage();
    expect(sessionEndedByClose(1006, true)).toBe(false);
    expect(sessionEndedByClose(4000, true)).toBe(false);
    expect(sessionEndedByClose(null, true)).toBe(false);
    expect(p).not.toHaveBeenCalled();
    expect(sessionEnded()).toBe(false);
  });

  it('(finding 41) on a hosted page an attempt that closed before it opened asks the gateway: a refused upgrade (401) is invisible to the browser', async () => {
    hostedPage();
    const p = probe(401);
    await expect(sessionEndedByClose(1006, false)).resolves.toBe(true);
    expect(p).toHaveBeenCalledTimes(1);
    expect(useCloudSession.getState().ended).toBe('signed-out');
  });

  it('(finding 41) … and keeps reconnecting when the gateway says the session is fine or cannot be reached', async () => {
    hostedPage();
    probe(200);
    await expect(sessionEndedByClose(1006, false)).resolves.toBe(false);
    probe(0);
    await expect(sessionEndedByClose(1006, false)).resolves.toBe(false);
    probe(502);
    await expect(sessionEndedByClose(null, false)).resolves.toBe(false);
    expect(sessionEnded()).toBe(false);
  });

  it('local mode (no meta): a failed attempt never asks', () => {
    const p = probe(401);
    expect(sessionEndedByClose(1006, false)).toBe(false);
    expect(p).not.toHaveBeenCalled();
  });

  it('after the session ended every close stops the loop', () => {
    reportSessionEnd('signed-out');
    expect(sessionEndedByClose(1006, true)).toBe(true);
  });

  it('only ever upgrades: workspace stopped < signed out < access removed', () => {
    reportSessionEnd('workspace-stopped');
    reportSessionEnd('signed-out');
    expect(useCloudSession.getState().ended).toBe('signed-out');
    reportSessionEnd('workspace-stopped');
    expect(useCloudSession.getState().ended).toBe('signed-out');
    reportSessionEnd('access-removed');
    reportSessionEnd('signed-out');
    expect(useCloudSession.getState().ended).toBe('access-removed');
  });

  it('a workspace stop the user asked for (Restart workspace) is not reported', () => {
    setWorkspaceRestarting(true);
    reportSessionEnd('workspace-stopped');
    expect(sessionEnded()).toBe(false);
    reportSessionEnd('signed-out');
    expect(useCloudSession.getState().ended).toBe('signed-out');
  });

  it('listeners run once, on the first end, and can unsubscribe', () => {
    const a = vi.fn();
    const b = vi.fn();
    onSessionEnded(a);
    const offB = onSessionEnded(b);
    offB();
    reportSessionEnd('workspace-stopped');
    reportSessionEnd('access-removed');
    expect(a).toHaveBeenCalledTimes(1);
    expect(a).toHaveBeenCalledWith('workspace-stopped');
    expect(b).not.toHaveBeenCalled();
  });

  it('a listener registered after the end runs at once', () => {
    reportSessionEnd('signed-out');
    const late = vi.fn();
    onSessionEnded(late);
    expect(late).toHaveBeenCalledWith('signed-out');
  });

  it('a throwing listener does not stop the others', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const ok = vi.fn();
    onSessionEnded(() => {
      throw new Error('boom');
    });
    onSessionEnded(ok);
    reportSessionEnd('signed-out');
    expect(ok).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe('confirmSessionEnd (finding 16, spec §13.6 item 3)', () => {
  it('me → 401: signed out', async () => {
    probe(401);
    await expect(confirmSessionEnd('signed-out')).resolves.toBe(true);
    expect(useCloudSession.getState().ended).toBe('signed-out');
  });
  it('me → 403: access removed', async () => {
    probe(403);
    await expect(confirmSessionEnd('signed-out')).resolves.toBe(true);
    expect(useCloudSession.getState().ended).toBe('access-removed');
  });
  it('me → 401 after a 4403: access removed (a revoked session is gone)', async () => {
    probe(401);
    await expect(confirmSessionEnd('access-removed')).resolves.toBe(true);
    expect(useCloudSession.getState().ended).toBe('access-removed');
  });
  it.each([200, 0, 404, 500, 502, 503])('me → %i: the session goes on', async (status) => {
    probe(status);
    await expect(confirmSessionEnd('signed-out')).resolves.toBe(false);
    expect(sessionEnded()).toBe(false);
  });
  it('a probe that throws counts as unknown: the session goes on', async () => {
    probe(async () => {
      throw new Error('boom');
    });
    await expect(confirmSessionEnd('signed-out')).resolves.toBe(false);
  });
  it('many 401s at once ask the gateway once', async () => {
    let release!: (n: number) => void;
    const p = probe(() => new Promise<number>((r) => (release = r)));
    const all = Promise.all([confirmSessionEnd('signed-out'), confirmSessionEnd('signed-out'), confirmSessionEnd('access-removed')]);
    release(401);
    await expect(all).resolves.toEqual([true, true, true]);
    expect(p).toHaveBeenCalledTimes(1);
    expect(useCloudSession.getState().ended).toBe('access-removed');
  });
  it('after a workspace stop a 401 (Save still works then) asks again and can tell it is a sign-out', async () => {
    reportSessionEnd('workspace-stopped');
    probe(401);
    await expect(confirmSessionEnd('signed-out')).resolves.toBe(true);
    expect(useCloudSession.getState().ended).toBe('signed-out');
  });
});
