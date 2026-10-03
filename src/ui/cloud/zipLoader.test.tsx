/**
 * *(M7, zip; spec §13.15, D29; plan R4-17)* The Download .zip dialog is a lazy chunk: a local page never imports
 * `src/ui/cloud/zip/` (a module-load spy on its two entry modules), not at start, not from the command; a hosted page
 * loads it when the command runs, and the dialog then checks the page's project.
 */
import { act, render, screen, waitFor } from '@testing-library/react';
import { App } from '../App';
import { registerBuiltinCommands } from '../commands/builtin';
import { __resetCommandsForTests, getCommand, isCommandVisible, runCommand } from '../commands/registry';
import { useStore } from '../state/store';
import { resetUiForTests } from '../state/ui';
import { resetWorkbenchForTests } from '../state/workbench';
import { makeHlg, makeHosted, makeProject, makeServerState } from '../test/fixtures';
import { resetCloudSessionForTests } from './session';
import { resetZipChunkForTests, runDownloadZip, useZipChunk } from './zipLoader';

const loads = vi.hoisted(() => ({ flow: 0, host: 0 }));
vi.mock('./zip/downloadFlow', async (importOriginal) => {
  loads.flow++;
  return await importOriginal();
});
vi.mock('./zip/ZipDownloadHost', async (importOriginal) => {
  loads.host++;
  return await importOriginal();
});

const initial = useStore.getState();
let unregister: () => void = () => {};

beforeEach(() => {
  localStorage.clear();
  __resetCommandsForTests();
  resetUiForTests();
  resetWorkbenchForTests();
  resetCloudSessionForTests();
  resetZipChunkForTests();
  useStore.setState(initial, true);
  unregister = registerBuiltinCommands();
});

afterEach(() => {
  unregister();
  document.querySelectorAll('meta[name="halugraph-storage-scope"]').forEach((m) => m.remove());
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

describe('the Download .zip chunk (spec §13.15: cloud only)', () => {
  it('a local page never imports src/ui/cloud/zip/: not at start, not from the command', async () => {
    useStore.setState({ ready: true, wsConnected: true, hlg: makeHlg(), server: makeServerState() });
    render(<App />);
    expect(isCommandVisible(getCommand('cloud.downloadZip')!)).toBe(false);
    await runCommand('cloud.downloadZip');
    await runDownloadZip();
    // give a stray dynamic import every chance to start
    await new Promise((r) => setTimeout(r, 20));
    expect(useZipChunk.getState().wanted).toBe(false);
    expect(loads).toEqual({ flow: 0, host: 0 });
    expect(screen.queryByTestId('zip-download-dialog')).toBeNull();
  });

  it('a hosted page loads it when the command runs, and the dialog checks the page’s project', async () => {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'halugraph-storage-scope');
    meta.setAttribute('content', '1234567.p1');
    document.head.appendChild(meta);
    window.history.replaceState(null, '', '/skmp/my-synth/');
    const calls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      calls.push(String(input));
      return new Response(JSON.stringify({ file: 'my-synth-20261002-1200.zip', tree: { entries: 3, bytes: 1000 }, history: null, historyProblem: 'no-git', limits: { entries: 200000, bytes: 2000000000 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    useStore.setState({ ready: true, wsConnected: true, hlg: makeHlg(), server: makeServerState({ project: makeProject({ hosted: makeHosted() }) }) });
    render(<App />);
    await new Promise((r) => setTimeout(r, 20));
    expect(loads).toEqual({ flow: 0, host: 0 }); // not before it is used
    expect(isCommandVisible(getCommand('cloud.downloadZip')!)).toBe(true);
    await act(() => runCommand('cloud.downloadZip'));
    const dlg = await screen.findByTestId('zip-download-dialog');
    await waitFor(() => expect(dlg).toHaveAttribute('data-state', 'ready'));
    expect(loads.flow).toBeGreaterThan(0);
    expect(loads.host).toBeGreaterThan(0);
    expect(calls.filter((u) => u.includes('/download'))).toEqual(['/_/api/projects/my-synth/download/check']);
  });
});
