import { WS_CLOSE_ACCESS_REMOVED, WS_CLOSE_SIGNED_OUT, WS_CLOSE_WORKSPACE_STOPPING } from '../../shared/api';
import {
  endSessionFromCloseCode,
  onSessionEnded,
  reportSessionEnd,
  resetCloudSessionForTests,
  sessionEnded,
  setWorkspaceRestarting,
  useCloudSession,
} from './session';

beforeEach(() => resetCloudSessionForTests());

describe('cloud session end (spec §13.6 item 3)', () => {
  it('starts open', () => {
    expect(useCloudSession.getState().ended).toBeNull();
    expect(sessionEnded()).toBe(false);
  });

  it('maps the gateway close codes', () => {
    expect(endSessionFromCloseCode(WS_CLOSE_SIGNED_OUT)).toBe(true);
    expect(useCloudSession.getState().ended).toBe('signed-out');
    resetCloudSessionForTests();
    endSessionFromCloseCode(WS_CLOSE_ACCESS_REMOVED);
    expect(useCloudSession.getState().ended).toBe('access-removed');
    resetCloudSessionForTests();
    endSessionFromCloseCode(WS_CLOSE_WORKSPACE_STOPPING);
    expect(useCloudSession.getState().ended).toBe('workspace-stopped');
  });

  it('ignores other close codes', () => {
    expect(endSessionFromCloseCode(1006)).toBe(false);
    expect(endSessionFromCloseCode(4000)).toBe(false);
    expect(sessionEnded()).toBe(false);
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
