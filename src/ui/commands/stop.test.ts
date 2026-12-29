/**
 * *(installers, spec §7.7, §14.5)* File → Stop halugraph…: local mode only, the confirmation, unsaved changes saved
 * first, `POST /api/shutdown`, then the stopped state the status bar shows (until the server is back).
 */
import { STORAGE_SCOPE_META } from '../../shared/api';
import { DESKTOP_TEXT } from '../../shared/desktop';
import { useStore } from '../state/store';
import { resetUiForTests, useUi } from '../state/ui';
import { makeGraph, makeHlg, makeHosted, makeProject, makeServerState } from '../test/fixtures';
import { STOP_TITLE, nextStopped, resetStoppedForTests, rootArg, stopHalugraph, stopVisible, stoppedText, useStopped } from './stop';

const initial = useStore.getState();

/** Answer the next local dialog; returns it. */
async function answerNextDialog(action: string) {
  await vi.waitFor(() => expect(useUi.getState().localDialogs.length).toBeGreaterThan(0));
  const d = useUi.getState().localDialogs[0];
  useUi.getState().resolveLocalDialog(d.id, { action });
  return d;
}

beforeEach(() => {
  resetUiForTests();
  resetStoppedForTests();
  useStore.setState(initial, true);
  useStore.setState({ ready: true, wsConnected: true, hlg: makeHlg({ name: 'My Synth ✨' }), server: makeServerState({ project: makeProject({ root: '/home/ada/my synth' }) }) });
});
afterEach(() => {
  document.head.querySelectorAll(`meta[name="${STORAGE_SCOPE_META}"]`).forEach((m) => m.remove());
  vi.restoreAllMocks();
});

describe('stopVisible', () => {
  it('local mode with a loaded project only', () => {
    expect(stopVisible()).toBe(true);
    useStore.setState({ server: null });
    expect(stopVisible()).toBe(false); // not before the project is known (no flash in the cloud)
    useStore.setState({ server: makeServerState({ project: makeProject({ hosted: makeHosted() }) }) });
    expect(stopVisible()).toBe(false);
    useStore.setState({ server: makeServerState() });
    const meta = document.createElement('meta');
    meta.name = STORAGE_SCOPE_META;
    meta.content = '1234567.p1';
    document.head.appendChild(meta);
    expect(stopVisible()).toBe(false); // the gateway's page, even if the workspace left `hosted` out
  });
});

describe('stopHalugraph', () => {
  it('asks first (title, text with the project name, Cancel / Stop); Cancel stops nothing', async () => {
    const shutdown = vi.fn(async () => undefined);
    const run = stopHalugraph({ shutdown });
    const d = await answerNextDialog('Cancel');
    await run;
    expect(d.title).toBe(DESKTOP_TEXT.stopConfirmTitle);
    expect(d.markdown).toContain("Stop halugraph for My Synth ✨? Terminals and a running compile end, and the agent's connection closes.");
    expect(d.actions).toEqual(['Cancel', DESKTOP_TEXT.stopConfirmButton]);
    expect(shutdown).not.toHaveBeenCalled();
    expect(useStopped.getState().stopped).toBeNull();
  });

  it('Stop: POST /api/shutdown, then the stopped state names the root', async () => {
    const shutdown = vi.fn(async () => undefined);
    const run = stopHalugraph({ shutdown });
    await answerNextDialog(DESKTOP_TEXT.stopConfirmButton);
    await run;
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(useStopped.getState().stopped).toEqual({ root: '/home/ada/my synth', disconnected: false });
  });

  it('a project name with Markdown characters is shown literally', async () => {
    useStore.setState({ hlg: makeHlg({ name: '*bold* _x_ [a](javascript:1) `c` <b>' }) });
    const run = stopHalugraph({ shutdown: async () => undefined });
    const d = await answerNextDialog('Cancel');
    await run;
    expect(d.markdown).toContain('\\*bold\\* \\_x\\_ \\[a\\]\\(javascript:1\\) \\`c\\` \\<b\\>');
  });

  it('unsaved changes are saved first (and the question says so); a failed save stops nothing', async () => {
    const order: string[] = [];
    useStore.setState({ hlgDirty: true, isDirty: () => true, save: vi.fn(async () => (order.push('save'), { commit: 'c', message: 'Save', written: [], deleted: [] })) } as never);
    const shutdown = vi.fn(async () => void order.push('shutdown'));
    const run = stopHalugraph({ shutdown });
    const d = await answerNextDialog(DESKTOP_TEXT.stopConfirmButton);
    await run;
    expect(d.markdown).toContain('Your unsaved changes are saved first.');
    expect(order).toEqual(['save', 'shutdown']);

    resetUiForTests();
    resetStoppedForTests();
    useStore.setState({
      save: async () => {
        throw new Error('git commit failed');
      },
    } as never);
    const shutdown2 = vi.fn(async () => undefined);
    const run2 = stopHalugraph({ shutdown: shutdown2 });
    await answerNextDialog(DESKTOP_TEXT.stopConfirmButton);
    await run2;
    expect(shutdown2).not.toHaveBeenCalled();
    expect(useStopped.getState().stopped).toBeNull();
    expect(useUi.getState().toasts[0]).toMatchObject({ level: 'error', title: STOP_TITLE, message: 'git commit failed' });
  });

  it('docs that changed on disk: Overwrite / Cancel first; Cancel stops nothing', async () => {
    const g = makeGraph();
    const conflicted = { main: { name: 'main', doc: g, base: g, dirty: true, diagnostics: [], conflict: true, onDisk: true, past: [], future: [], lastEdit: null } };
    const save = vi.fn(async () => ({ commit: 'c', message: 'Save', written: [], deleted: [] }));
    useStore.setState({ graphs: conflicted, save });
    const shutdown = vi.fn(async () => undefined);
    for (const answer of ['Cancel', 'Overwrite']) {
      const run = stopHalugraph({ shutdown });
      await answerNextDialog(DESKTOP_TEXT.stopConfirmButton);
      await vi.waitFor(() => expect(useUi.getState().localDialogs[0]?.title).toBe('Overwrite changes on disk?'));
      await answerNextDialog(answer);
      await run;
      expect(save).toHaveBeenCalledTimes(answer === 'Cancel' ? 0 : 1);
      expect(shutdown).toHaveBeenCalledTimes(answer === 'Cancel' ? 0 : 1);
    }
  });

  it('a clean project: no save, no sentence about it', async () => {
    const save = vi.fn();
    useStore.setState({ isDirty: () => false, save } as never);
    const run = stopHalugraph({ shutdown: async () => undefined });
    const d = await answerNextDialog(DESKTOP_TEXT.stopConfirmButton);
    await run;
    expect(save).not.toHaveBeenCalled();
    expect(d.markdown).not.toContain('saved first');
  });

  it('a failed shutdown request: an error toast, not stopped', async () => {
    const run = stopHalugraph({
      shutdown: async () => {
        throw new Error('cannot reach the halugraph server');
      },
    });
    await answerNextDialog(DESKTOP_TEXT.stopConfirmButton);
    await run;
    expect(useStopped.getState().stopped).toBeNull();
    expect(useUi.getState().toasts[0]).toMatchObject({ level: 'error', title: STOP_TITLE });
  });

  it('in cloud mode (or not loaded) it does nothing at all', async () => {
    const shutdown = vi.fn(async () => undefined);
    useStore.setState({ server: makeServerState({ project: makeProject({ hosted: makeHosted() }) }) });
    await stopHalugraph({ shutdown });
    useStore.setState({ server: null });
    await stopHalugraph({ shutdown });
    expect(useUi.getState().localDialogs).toEqual([]);
    expect(shutdown).not.toHaveBeenCalled();
  });
});

describe('the stopped line', () => {
  it('quotes the root for the shell the user types in (spec §5.1), plain when it needs nothing', () => {
    expect(rootArg('posix', '/home/ada/synth')).toBe('/home/ada/synth');
    expect(rootArg('posix', '/home/ada/my synth')).toBe("'/home/ada/my synth'");
    expect(rootArg('posix', "/home/ada/ada's")).toBe("'/home/ada/ada'\\''s'");
    expect(rootArg('gitbash', 'C:\\Users\\Ada\\my synth')).toBe("'C:\\Users\\Ada\\my synth'");
    expect(rootArg('cmd', 'C:\\Users\\Ada\\synth')).toBe('C:\\Users\\Ada\\synth');
    expect(rootArg('cmd', 'C:\\Users\\Ada\\my synth 100%')).toBe('"C:\\Users\\Ada\\my synth 100"^%""');
    expect(rootArg('powershell', 'C:\\Users\\Ada\\my synth')).toBe("'C:\\Users\\Ada\\my synth'");
    expect(rootArg('powershell', "C:\\Users\\Ada\\it’s")).toBe("'C:\\Users\\Ada\\it’’s'");
  });

  it('stoppedText fills stoppedStatus', () => {
    expect(stoppedText('/home/ada/my synth', 'posix')).toBe("halugraph stopped. Open it again from the halugraph icon, or run: halugraph '/home/ada/my synth'");
  });

  it('nextStopped: kept while connected right after the stop, marked when the connection drops, cleared when it comes back', () => {
    const s0 = { root: '/r', disconnected: false };
    expect(nextStopped(null, false)).toBeNull();
    expect(nextStopped(s0, true)).toBe(s0); // the answer came before the socket closed
    const s1 = nextStopped(s0, false);
    expect(s1).toEqual({ root: '/r', disconnected: true });
    expect(nextStopped(s1, false)).toBe(s1);
    expect(nextStopped(s1, true)).toBeNull(); // the server is back (started again)
  });
});
