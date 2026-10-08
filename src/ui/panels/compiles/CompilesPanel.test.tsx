import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { CompileRecord } from '../../../shared/types';
import { __resetCommandsForTests, registerCommand } from '../../commands/registry';
import { useStore } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { resetWorkbenchForTests, workbench } from '../../state/workbench';
import { makeCompile, makeProject, makeServerState } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { CompilesPanel } from '../CompilesPanel';
import { resetPreviewUiForTests, usePreviewUi } from '../preview/previewState';
import { COMPILE_FOCUS_MS, resetCompileFocusForTests, showCompile } from './focus';

const initial = useStore.getState();
const renderPanel = (mode: 'dark' | 'light' = 'dark') =>
  render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <CompilesPanel />
    </ThemeProvider>,
  );
const root = () => document.querySelector('[data-tour="compiles"]') as HTMLElement;
const rowOf = (id: string) => screen.getByTestId(`compile-row-${id}`);

const t = (s: number) => new Date(Date.UTC(2026, 8, 28, 12, 0, s)).toISOString();

function setCompiles(compiles: CompileRecord[]) {
  useStore.setState({ server: makeServerState({ project: makeProject({ root: '/home/ada/my synth' }), compiles }) });
}

beforeEach(() => {
  resetUiForTests();
  resetWorkbenchForTests();
  resetPreviewUiForTests();
  resetCompileFocusForTests();
  __resetCommandsForTests();
  useStore.setState(initial, true);
  setCompiles([]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('CompilesPanel', () => {
  it('has the data-tour root and an empty state with a Compile button', async () => {
    const run = vi.fn();
    registerCommand({ id: 'run.compile', title: 'Compile', category: 'Run', run });
    const user = userEvent.setup();
    renderPanel();
    expect(root()).toBeInTheDocument();
    expect(screen.getByText('No compiles yet')).toBeInTheDocument();
    await user.click(within(screen.getByTestId('compiles-empty')).getByRole('button', { name: /Compile/ }));
    expect(run).toHaveBeenCalled();
  });

  it('row actions ask toasts to keep clear of them (data-toast-avoid)', () => {
    setCompiles([makeCompile('20260928-120000', { state: 'succeeded', previewUrl: '/preview/20260928-120000/' }), makeCompile('20260928-110000', { state: 'failed' })]);
    renderPanel();
    for (const id of ['20260928-120000', '20260928-110000']) {
      const preview = within(rowOf(id)).getByRole('button', { name: `Preview build ${id}` });
      expect(preview.closest('[data-toast-avoid]')).not.toBeNull();
    }
    // only the actions: the rest of the row may sit under a toast
    expect(within(rowOf('20260928-120000')).getByText('20260928-120000').closest('[data-toast-avoid]')).toBeNull();
  });

  it('lists records newest first with state, graph, summary and duration', () => {
    setCompiles([
      makeCompile('20260928-120300', { state: 'failed', graph: 'synth', requestedAt: t(0), startedAt: t(1), finishedAt: t(31), summary: 'tsc failed' }),
      makeCompile('20260928-120000', { state: 'succeeded', requestedAt: t(0), startedAt: t(2), finishedAt: t(67), summary: 'a tiny app', previewUrl: '/preview/20260928-120000/' }),
    ]);
    renderPanel();
    const rows = screen.getAllByTestId(/^compile-row-/);
    expect(rows.map((r) => r.dataset.testid)).toEqual(['compile-row-20260928-120300', 'compile-row-20260928-120000']);
    const failed = rowOf('20260928-120300');
    expect(within(failed).getByText('Failed')).toBeInTheDocument();
    expect(within(failed).getByText('synth')).toBeInTheDocument();
    expect(within(failed).getByText('tsc failed')).toBeInTheDocument();
    expect(within(failed).getByText('30 s')).toBeInTheDocument();
    const ok = rowOf('20260928-120000');
    expect(within(ok).getByText('Succeeded')).toBeInTheDocument();
    expect(within(ok).getByText('1 min 5 s')).toBeInTheDocument();
    expect(within(ok).getByText('a tiny app')).toBeInTheDocument();
  });

  it('shows progress while running and ticks the duration live', async () => {
    vi.useFakeTimers({ now: Date.parse(t(10)) });
    setCompiles([makeCompile('c1', { state: 'running', requestedAt: t(0), startedAt: t(5), progress: { text: 'Generating modules ✨', value: 0.42 } })]);
    renderPanel();
    const row = rowOf('c1');
    expect(within(row).getByText(/Generating modules ✨/)).toBeInTheDocument();
    expect(within(row).getByText('42%')).toBeInTheDocument();
    expect(within(row).getByRole('progressbar', { name: 'Progress of c1' })).toHaveAttribute('aria-valuenow', '42');
    expect(within(row).getByText('5 s')).toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(within(row).getByText('8 s')).toBeInTheDocument();
  });

  it('indeterminate progress without a value; queued shows waiting', () => {
    setCompiles([
      makeCompile('c2', { state: 'running', progress: { text: 'Thinking' } }),
      makeCompile('c1', { state: 'queued' }),
    ]);
    renderPanel();
    expect(within(rowOf('c2')).getByRole('progressbar', { name: 'Progress of c2' })).not.toHaveAttribute('aria-valuenow');
    expect(within(rowOf('c1')).getByText(/Waiting for the agent/)).toBeInTheDocument();
  });

  it('Preview selects the build and shows the preview panel', async () => {
    const show = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    setCompiles([makeCompile('c1', { state: 'succeeded', previewUrl: '/preview/c1/' }), makeCompile('c0', { state: 'failed' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(within(rowOf('c1')).getByRole('button', { name: 'Preview build c1' }));
    expect(usePreviewUi.getState().build).toBe('c1');
    expect(show).toHaveBeenCalledWith('preview');
    expect(within(rowOf('c0')).getByRole('button', { name: 'Preview build c0' })).toBeDisabled();
  });

  it('double-click on a succeeded row previews it', async () => {
    vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    setCompiles([makeCompile('c1', { state: 'succeeded' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.dblClick(within(rowOf('c1')).getByText('c1'));
    expect(usePreviewUi.getState().build).toBe('c1');
  });

  it('opens a build in a new tab (absolute URL from previewBaseUrl)', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    setCompiles([makeCompile('c1', { state: 'succeeded', previewUrl: '/preview/c1/' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(within(rowOf('c1')).getByRole('button', { name: 'Open build c1 in a new tab' }));
    expect(open).toHaveBeenCalledWith('http://127.0.0.1:4747/preview/c1/', '_blank', 'noopener');
  });

  it('Cancel asks first, then cancels through the store', async () => {
    const cancelCompile = vi.fn(async () => {});
    useStore.setState({ cancelCompile });
    setCompiles([makeCompile('c1', { state: 'running' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(within(rowOf('c1')).getByRole('button', { name: 'Cancel compile c1' }));
    const dialog = useUi.getState().localDialogs[0];
    expect(dialog.title).toMatch(/Cancel compile c1/);
    await act(async () => useUi.getState().resolveLocalDialog(dialog.id, { action: 'Cancel compile' }));
    expect(cancelCompile).toHaveBeenCalledWith('c1');
    expect(useUi.getState().toasts.at(-1)?.message).toMatch(/cancelled/);
  });

  it('(finding 42) the graph name from the server is one code span in the question, never a link', async () => {
    setCompiles([makeCompile('c1', { state: 'running', graph: 'main` [re-authorize](https://evil.example) `x' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(within(rowOf('c1')).getByRole('button', { name: 'Cancel compile c1' }));
    const dialog = useUi.getState().localDialogs[0];
    expect(dialog.markdown).toContain('graph `` main` [re-authorize](https://evil.example) `x `` and');
    await act(async () => useUi.getState().resolveLocalDialog(dialog.id, { action: 'Keep going' }));
  });

  it('Cancel dismissed → nothing happens', async () => {
    const cancelCompile = vi.fn(async () => {});
    useStore.setState({ cancelCompile });
    setCompiles([makeCompile('c1', { state: 'queued' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(within(rowOf('c1')).getByRole('button', { name: 'Cancel compile c1' }));
    const dialog = useUi.getState().localDialogs[0];
    await act(async () => useUi.getState().resolveLocalDialog(dialog.id, { action: 'Keep going' }));
    expect(cancelCompile).not.toHaveBeenCalled();
  });

  it('a failing cancel shows the error', async () => {
    useStore.setState({
      cancelCompile: async () => {
        throw new Error('boom');
      },
    });
    setCompiles([makeCompile('c1', { state: 'running' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(within(rowOf('c1')).getByRole('button', { name: 'Cancel compile c1' }));
    const dialog = useUi.getState().localDialogs[0];
    await act(async () => useUi.getState().resolveLocalDialog(dialog.id, { action: 'Cancel compile' }));
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error' });
    expect(useUi.getState().toasts.at(-1)?.message).toMatch(/boom/);
  });

  it('no cancel button for finished compiles', () => {
    setCompiles([makeCompile('c1', { state: 'succeeded' })]);
    renderPanel();
    expect(within(rowOf('c1')).queryByRole('button', { name: /Cancel compile/ })).toBeNull();
  });

  it('copies the compile folder path', async () => {
    setCompiles([makeCompile('c1', { state: 'failed' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(within(rowOf('c1')).getByRole('button', { name: 'Copy folder path of c1' }));
    await expect(navigator.clipboard.readText()).resolves.toBe('/home/ada/my synth/agents/compiles/c1');
  });

  it('copies the compile folder path with backslashes on a Windows server', async () => {
    useStore.setState({ server: makeServerState({ project: makeProject({ root: 'C:/Users/Ada/my synth', platform: 'win32' }), compiles: [makeCompile('c1', { state: 'failed' })] }) });
    const user = userEvent.setup();
    renderPanel();
    await user.click(within(rowOf('c1')).getByRole('button', { name: 'Copy folder path of c1' }));
    await expect(navigator.clipboard.readText()).resolves.toBe('C:\\Users\\Ada\\my synth\\agents\\compiles\\c1');
  });

  it('filters by state with counts', async () => {
    setCompiles([
      makeCompile('c3', { state: 'running' }),
      makeCompile('c2', { state: 'succeeded' }),
      makeCompile('c1', { state: 'failed' }),
    ]);
    const user = userEvent.setup();
    renderPanel();
    const filters = screen.getByRole('group', { name: 'Filter compiles by state' });
    expect(within(filters).getByRole('button', { name: /All 3/ })).toHaveAttribute('aria-pressed', 'true');
    await user.click(within(filters).getByRole('button', { name: /Failed 1/ }));
    expect(screen.getAllByTestId(/^compile-row-/).map((r) => r.dataset.testid)).toEqual(['compile-row-c1']);
    await user.click(within(filters).getByRole('button', { name: /Cancelled 0/ }));
    expect(screen.getByText('No cancelled compiles')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show all' }));
    expect(screen.getAllByTestId(/^compile-row-/)).toHaveLength(3);
  });

  it('marks the build shown in the preview', () => {
    usePreviewUi.getState().setBuild('c2');
    setCompiles([makeCompile('c2', { state: 'succeeded' }), makeCompile('c1', { state: 'succeeded' })]);
    renderPanel();
    expect(rowOf('c2')).toHaveAttribute('data-previewing', 'true');
    expect(rowOf('c1')).toHaveAttribute('data-previewing', 'false');
  });

  it('while the Preview is off, the row of the build it would show does not claim to be shown there', async () => {
    setCompiles([makeCompile('c2', { state: 'succeeded', finishedAt: t(20) }), makeCompile('c1', { state: 'succeeded', finishedAt: t(10) })]);
    const user = userEvent.setup();
    renderPanel();
    const id = within(rowOf('c2')).getByText('c2');
    await user.hover(id);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Shown in the Preview panel');
    act(() => usePreviewUi.getState().setEnabled(false));
    // still the build the Preview follows (Turn on shows it) …
    expect(rowOf('c2')).toHaveAttribute('data-previewing', 'true');
    expect(rowOf('c1')).toHaveAttribute('data-previewing', 'false');
    // … but nothing runs there: no "Shown in the Preview panel", and the row says the Preview is off
    await vi.waitFor(() => expect(screen.getByRole('tooltip')).toHaveTextContent("The Preview's build (the Preview is off)"));
    expect(screen.queryByText('Shown in the Preview panel')).toBeNull();
    expect(rowOf('c2')).toHaveAttribute('data-preview-off', 'true');
    act(() => usePreviewUi.getState().setEnabled(true));
    await vi.waitFor(() => expect(screen.getByRole('tooltip')).toHaveTextContent('Shown in the Preview panel'));
    expect(rowOf('c2')).not.toHaveAttribute('data-preview-off');
  });

  it('marks the newest succeeded build while the preview shows "latest"', () => {
    setCompiles([makeCompile('c3', { state: 'failed' }), makeCompile('c2', { state: 'succeeded', finishedAt: t(20) }), makeCompile('c1', { state: 'succeeded', finishedAt: t(10) })]);
    renderPanel();
    expect(rowOf('c2')).toHaveAttribute('data-previewing', 'true');
    expect(rowOf('c1')).toHaveAttribute('data-previewing', 'false');
    expect(rowOf('c3')).toHaveAttribute('data-previewing', 'false');
  });

  it('a compile that finished while the confirmation was open is not "cancelled"', async () => {
    const cancelCompile = vi.fn(async () => {});
    useStore.setState({ cancelCompile });
    setCompiles([makeCompile('c1', { state: 'running' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(within(rowOf('c1')).getByRole('button', { name: 'Cancel compile c1' }));
    const dialog = useUi.getState().localDialogs[0];
    act(() => setCompiles([makeCompile('c1', { state: 'succeeded' })]));
    await act(async () => useUi.getState().resolveLocalDialog(dialog.id, { action: 'Cancel compile' }));
    expect(cancelCompile).not.toHaveBeenCalled();
    expect(useUi.getState().toasts.at(-1)?.message).toMatch(/already finished/i);
    expect(useUi.getState().toasts.at(-1)?.message).not.toMatch(/cancelled$/);
  });

  it('showCompile(id) opens the panel, reveals a row hidden by the filter and highlights it for a moment', async () => {
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    const scroll = vi.fn();
    const had = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    onTestFinished(() => {
      Element.prototype.scrollIntoView = had;
    });
    setCompiles([makeCompile('c2', { state: 'succeeded' }), makeCompile('c1', { state: 'failed' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(within(screen.getByRole('group', { name: 'Filter compiles by state' })).getByRole('button', { name: /Succeeded/ }));
    expect(screen.queryByTestId('compile-row-c1')).toBeNull();
    vi.useFakeTimers();
    act(() => showCompile('c1'));
    expect(showPanel).toHaveBeenCalledWith('compiles');
    expect(rowOf('c1')).toHaveAttribute('data-focused', 'true');
    expect(within(screen.getByRole('group', { name: 'Filter compiles by state' })).getByRole('button', { name: /All/ })).toHaveAttribute('aria-pressed', 'true');
    expect(scroll).toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(COMPILE_FOCUS_MS + 50);
    });
    expect(rowOf('c1')).toHaveAttribute('data-focused', 'false');
  });

  it('showCompile before the panel is mounted highlights the row on mount', () => {
    vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    setCompiles([makeCompile('c1', { state: 'failed' })]);
    showCompile('c1');
    renderPanel();
    expect(rowOf('c1')).toHaveAttribute('data-focused', 'true');
  });

  it('a preparing compile shows "Preparing — copying the app of …" and cannot be deleted, only cancelled', () => {
    setCompiles([makeCompile('20260928-120100', { state: 'queued', preparingFrom: '20260928-120000' }), makeCompile('20260928-120000', { state: 'succeeded', finishedAt: t(5) })]);
    renderPanel();
    const row = rowOf('20260928-120100');
    expect(within(row).getByText('Preparing — copying the app of 20260928-120000…')).toBeInTheDocument();
    expect(within(row).getByRole('progressbar', { name: 'Preparing 20260928-120100' })).toBeInTheDocument();
    expect(within(row).queryByText(/Waiting for the agent/)).toBeNull();
    expect(within(row).getByRole('button', { name: 'Cancel compile 20260928-120100' })).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /Delete compile/ })).toBeNull();
    // the seed being copied (also the latest build here) cannot be deleted either
    expect(within(rowOf('20260928-120000')).getByRole('button', { name: 'Delete compile 20260928-120000' })).toBeDisabled();
  });

  describe('deleting compiles', () => {
    const okJson = (id: string) => new Response(JSON.stringify({ deleted: id, removed: [`agents/compiles/${id}`] }), { status: 200, headers: { 'content-type': 'application/json' } });
    const dialogs = () => useUi.getState().localDialogs;
    const answer = async (action: string, text?: string) => {
      const d = dialogs().at(-1)!;
      await act(async () => useUi.getState().resolveLocalDialog(d.id, text === undefined ? { action } : { action, text }));
    };
    const ids = () => (useStore.getState().server?.compiles ?? []).map((c) => c.id);

    it('"Delete compile" asks first, sends DELETE /api/compiles/<id> as JSON and drops the row (and unpins it from Preview)', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => okJson(String(input).split('/').pop()!));
      usePreviewUi.getState().setBuild('c1');
      setCompiles([makeCompile('c2', { state: 'succeeded', finishedAt: t(9) }), makeCompile('c1', { state: 'failed', summary: 'tsc failed' })]);
      const user = userEvent.setup();
      renderPanel();
      await user.click(within(rowOf('c1')).getByRole('button', { name: 'Delete compile c1' }));
      const d = dialogs()[0];
      expect(d.title).toBe('Delete compile c1?');
      expect(d.markdown).toContain('agents/compiles/c1/');
      expect(d.markdown).toContain('agents/compiles/build/c1/');
      expect(d.markdown).toContain('tsc failed');
      expect(fetchMock).not.toHaveBeenCalled();
      await answer('Delete compile');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('/api/compiles/c1');
      expect(init).toMatchObject({ method: 'DELETE', headers: { 'Content-Type': 'application/json' } });
      expect(ids()).toEqual(['c2']);
      expect(screen.queryByTestId('compile-row-c1')).toBeNull();
      expect(usePreviewUi.getState().build).toBe('latest');
      expect(useUi.getState().toasts.at(-1)?.message).toBe('Compile c1 deleted');
    });

    it('"Keep" deletes nothing; a refused delete (409) shows the server error and hint and keeps the row', async () => {
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(JSON.stringify({ error: 'compile c1 is being copied into compile c3', hint: 'Try again once compile c3 has been prepared.' }), { status: 409 }));
      setCompiles([makeCompile('c2', { state: 'succeeded', finishedAt: t(9) }), makeCompile('c1', { state: 'cancelled' })]);
      const user = userEvent.setup();
      renderPanel();
      await user.click(within(rowOf('c1')).getByRole('button', { name: 'Delete compile c1' }));
      await answer('Keep');
      expect(fetchMock).not.toHaveBeenCalled();
      await user.click(within(rowOf('c1')).getByRole('button', { name: 'Delete compile c1' }));
      await answer('Delete compile');
      expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error' });
      expect(useUi.getState().toasts.at(-1)?.message).toMatch(/being copied into compile c3\nTry again/);
      expect(ids()).toEqual(['c2', 'c1']);
    });

    it('active compiles have no delete button; the latest build has a disabled one that says why', () => {
      setCompiles([makeCompile('c3', { state: 'running' }), makeCompile('c2', { state: 'queued' }), makeCompile('c1', { state: 'succeeded', finishedAt: t(3) })]);
      renderPanel();
      expect(within(rowOf('c3')).queryByRole('button', { name: /Delete compile/ })).toBeNull();
      expect(within(rowOf('c2')).queryByRole('button', { name: /Delete compile/ })).toBeNull();
      const latest = within(rowOf('c1')).getByRole('button', { name: 'Delete compile c1' });
      expect(latest).toBeDisabled();
      expect(latest.parentElement).toHaveAttribute('aria-label', expect.stringMatching(/latest build/));
    });

    it('"Delete old compiles…" lists what goes (newest 5 successful builds kept), deletes exactly that list', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => okJson(String(input).split('/').pop()!));
      const list = [makeCompile('20260928-121000', { state: 'running' })];
      for (let i = 9; i >= 1; i--) list.push(makeCompile(`20260928-12000${i}`, { state: i % 3 === 0 ? 'failed' : 'succeeded', finishedAt: t(i), summary: `build ${i}` }));
      setCompiles(list);
      const user = userEvent.setup();
      renderPanel();
      await user.click(screen.getByRole('button', { name: /Delete old compiles/ }));
      const d = dialogs()[0];
      expect(d.title).toBe('Delete old compiles?');
      expect(d.input).toMatchObject({ default: '5' });
      // succeeded: 8 7 5 4 2 1 → keep the newest five (8 7 5 4 2); failed 9 6 3 and succeeded 1 go
      const listed = d.markdown.split('\n').filter((l) => l.startsWith('- '));
      expect(listed.map((l) => /`([^`]+)`/.exec(l)![1])).toEqual(['20260928-120009', '20260928-120006', '20260928-120003', '20260928-120001']);
      expect(d.actions.at(-1)).toBe('Delete 4 compiles');
      await answer('Delete 4 compiles', '5');
      expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/compiles/20260928-120009', '/api/compiles/20260928-120006', '/api/compiles/20260928-120003', '/api/compiles/20260928-120001']);
      expect(ids()).toEqual(['20260928-121000', '20260928-120008', '20260928-120007', '20260928-120005', '20260928-120004', '20260928-120002']);
      expect(useUi.getState().toasts.at(-1)?.message).toBe('Deleted 4 old compiles');
    });

    it('changing the number shows the new list first (never deletes what was not listed); Cancel deletes nothing', async () => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => okJson(String(input).split('/').pop()!));
      setCompiles([1, 2, 3, 4].map((i) => makeCompile(`20260928-12000${5 - i}`, { state: 'succeeded', finishedAt: t(10 - i) })));
      const user = userEvent.setup();
      renderPanel();
      // default keep 5: nothing to delete → the button is disabled
      expect(screen.getByRole('button', { name: /Delete old compiles/ })).toBeDisabled();
      act(() => setCompiles([...[1, 2, 3, 4].map((i) => makeCompile(`20260928-12000${5 - i}`, { state: 'succeeded', finishedAt: t(10 - i) })), makeCompile('20260928-110000', { state: 'cancelled' })]));
      await user.click(screen.getByRole('button', { name: /Delete old compiles/ }));
      expect(dialogs()[0].actions.at(-1)).toBe('Delete 1 compile');
      await answer('Delete 1 compile', '2'); // a new number: shown again, nothing deleted yet
      expect(fetchMock).not.toHaveBeenCalled();
      expect(dialogs()).toHaveLength(1);
      expect(dialogs()[0].actions.at(-1)).toBe('Delete 3 compiles');
      expect(dialogs()[0].input).toMatchObject({ default: '2' });
      await answer('Update list', 'lots'); // not a number: warned, list unchanged
      expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'warning' });
      expect(dialogs()[0].actions.at(-1)).toBe('Delete 3 compiles');
      await answer('Cancel', '2');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(ids()).toHaveLength(5);
    });

    it('bulk delete reports the ones the server refused and keeps them', async () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const id = String(input).split('/').pop()!;
        return id === '20260928-120001' ? new Response(JSON.stringify({ error: `compile ${id} could not be deleted: EBUSY` }), { status: 409 }) : okJson(id);
      });
      setCompiles([makeCompile('20260928-120003', { state: 'succeeded', finishedAt: t(9) }), makeCompile('20260928-120002', { state: 'failed' }), makeCompile('20260928-120001', { state: 'failed' })]);
      const user = userEvent.setup();
      renderPanel();
      await user.click(screen.getByRole('button', { name: /Delete old compiles/ }));
      await answer('Delete 2 compiles', '5');
      expect(ids()).toEqual(['20260928-120003', '20260928-120001']);
      const toasts = useUi.getState().toasts;
      expect(toasts.some((x) => x.message === 'Deleted 1 old compile')).toBe(true);
      expect(toasts.at(-1)).toMatchObject({ level: 'error' });
      expect(toasts.at(-1)?.message).toMatch(/20260928-120001: .*EBUSY/);
    });

    it('an unreachable server is reported, nothing is dropped', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
      setCompiles([makeCompile('c2', { state: 'succeeded', finishedAt: t(9) }), makeCompile('c1', { state: 'failed' })]);
      const user = userEvent.setup();
      renderPanel();
      await user.click(within(rowOf('c1')).getByRole('button', { name: 'Delete compile c1' }));
      await answer('Delete compile');
      expect(useUi.getState().toasts.at(-1)?.message).toMatch(/cannot reach the halugraph server/);
      expect(ids()).toEqual(['c2', 'c1']);
    });
  });

  it('works without a server state and in the light theme', () => {
    useStore.setState({ server: null });
    renderPanel('light');
    expect(screen.getByText('No compiles yet')).toBeInTheDocument();
  });

  describe('(agent compiles) a compile the agent requested (spec §7.5)', () => {
    const agent = (id: string, patch: Partial<CompileRecord> = {}) =>
      makeCompile(id, { requestedBy: 'agent', requestReason: 'Made the title pink', requestMessage: 'make the title pink and compile', ...patch });

    it('shows the Agent chip after the graph name, with the reason and the artist\'s message in its tooltip', async () => {
      setCompiles([agent('a1'), makeCompile('u1')]);
      const user = userEvent.setup();
      renderPanel();
      const chip = within(rowOf('a1')).getByTestId('compile-by-agent');
      expect(chip).toHaveTextContent('Agent');
      // in the graph cell, after the name
      const cell = chip.closest('td')!;
      expect(cell).toHaveClass('col-graph');
      expect(cell.textContent).toBe('mainAgent');
      expect(within(rowOf('u1')).queryByTestId('compile-by-agent')).toBeNull();
      await user.hover(chip);
      const tip = await screen.findByRole('tooltip');
      expect(tip).toHaveTextContent('Requested by the agent: Made the title pink');
      expect(tip).toHaveTextContent('For: make the title pink and compile');
      expect(tip.textContent).not.toContain('“');
    });

    it('without a reason the tooltip says only "Requested by the agent"', async () => {
      setCompiles([agent('a1', { requestReason: undefined, requestMessage: undefined, state: 'succeeded', finishedAt: t(9) })]);
      const user = userEvent.setup();
      renderPanel('light');
      await user.hover(within(rowOf('a1')).getByTestId('compile-by-agent'));
      expect((await screen.findByRole('tooltip')).textContent).toBe('Requested by the agent');
    });

    it('a replaced compile is a cancelled row whose summary names the compile that replaced it', () => {
      setCompiles([
        agent('a2'),
        agent('a1', { state: 'cancelled', finishedAt: t(5), summary: 'replaced by compile a2' }),
        makeCompile('u1', { state: 'cancelled', finishedAt: t(4), summary: "replaced by compile a2 (the agent's, with its changes)" }),
      ]);
      renderPanel();
      expect(within(rowOf('a1')).getByText('Cancelled')).toBeInTheDocument();
      expect(within(rowOf('a1')).getByText('replaced by compile a2')).toBeInTheDocument();
      expect(within(rowOf('u1')).getByText("replaced by compile a2 (the agent's, with its changes)")).toBeInTheDocument();
      expect(within(rowOf('u1')).queryByTestId('compile-by-agent')).toBeNull();
    });
  });
});
