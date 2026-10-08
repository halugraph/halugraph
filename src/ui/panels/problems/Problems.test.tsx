import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { Diagnostic } from '../../../shared/types';
import { __resetCommandsForTests, registerCommand } from '../../commands/registry';
import { onUiEvent } from '../../state/events';
import { useStore } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { resetWorkbenchForTests, workbench } from '../../state/workbench';
import { makeAll, makeGraph, makeNode, makeNodeType, makeServerState } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { Problems } from '../Problems';
import { FILTERS_STORAGE_KEY } from './model';
import { resetCompileFocusForTests, useCompileFocus } from '../compiles/focus';

const initial = useStore.getState();
const renderPanel = (mode: 'dark' | 'light' = 'dark') =>
  render(
    <ThemeProvider theme={createAppTheme(mode)}>
      <Problems />
    </ThemeProvider>,
  );

const d = (id: string, patch: Partial<Diagnostic> = {}): Diagnostic => ({
  id,
  severity: 'error',
  code: 'some-code',
  message: `message ${id}`,
  source: 'validator',
  ...patch,
});

/** Load docs into the store; the store's debounced validation runs now (fake timers) so it cannot overwrite the test's problems later. */
function seedDocs() {
  vi.useFakeTimers();
  try {
    seedDocsNow();
    vi.runOnlyPendingTimers();
  } finally {
    vi.useRealTimers();
  }
}

function seedDocsNow() {
  const all = makeAll(
    {
      main: makeGraph([makeNode('app', 'output'), makeNode('osc1', 'audio/oscillator', { inputs: [{ name: 'frequency', connection: [] }] })]),
      'synth/voice': makeGraph([]),
    },
    { 'ui/slider': makeNodeType() },
  );
  const graphs = Object.fromEntries(
    Object.entries(all.graphs).map(([name, g]) => [
      name,
      { name, doc: g.graph, base: g.graph, dirty: false, diagnostics: [], conflict: false, onDisk: true, file: g.file, past: [], future: [], lastEdit: null },
    ]),
  );
  const nodeTypes = Object.fromEntries(
    Object.entries(all.nodes).map(([name, n]) => [name, { name, doc: n.nodeType, base: n.nodeType, dirty: false, diagnostics: [], conflict: false, onDisk: true, file: n.file }]),
  );
  useStore.setState({ graphs, nodeTypes, hlg: all.hlg });
}

function setProblems(validation: Diagnostic[], server: Diagnostic[] = [], connected = false) {
  useStore.setState({ validation, server: makeServerState({ diagnostics: server, agent: { connected, waiting: connected } }) });
}

const tree = () => screen.getByRole('tree', { name: 'Problems' });
const rowByText = (text: string | RegExp) => screen.getByText(text).closest('[role="treeitem"]') as HTMLElement;
const active = () => {
  const id = tree().getAttribute('aria-activedescendant');
  return id ? document.getElementById(id) : null;
};

beforeEach(() => {
  resetUiForTests();
  resetWorkbenchForTests();
  resetCompileFocusForTests();
  useStore.setState(initial, true);
  seedDocs();
  setProblems([]);
});
afterEach(() => vi.restoreAllMocks());

describe('Problems — rendering', () => {
  it('has its data-tour root and a friendly empty state', () => {
    renderPanel();
    expect(document.querySelector('[data-tour="problems"]')).toBeInTheDocument();
    expect(screen.getByText('No problems — nice patching!')).toBeInTheDocument();
  });

  it('shows validation and server problems grouped by file with counts', () => {
    setProblems(
      [d('v1', { graph: 'main', node: 'osc1', message: 'Unknown node type' }), d('v2', { severity: 'warning', graph: 'main', message: 'No output wired' })],
      [d('a1', { source: 'agent', nodeType: 'ui/slider', message: 'Slider has no range', compileId: '20260928-120000' })],
    );
    renderPanel();
    const main = screen.getByTestId('problem-group-graph:main');
    expect(main).toHaveTextContent('main');
    expect(main).toHaveTextContent('graphs/main.yml');
    expect(within(main).getByLabelText('1 error')).toBeInTheDocument();
    expect(within(main).getByLabelText('1 warning')).toBeInTheDocument();
    const slider = screen.getByTestId('problem-group-nodeType:ui/slider');
    expect(slider).toHaveTextContent('ui/slider');
    const row = rowByText('Slider has no range');
    expect(within(row).getByText('agent')).toBeInTheDocument();
    expect(within(row).getByText('20260928-120000')).toBeInTheDocument();
    expect(rowByText('Unknown node type')).toHaveTextContent('osc1');
  });

  it('shows the port location, and the port name for unknown ports (index -1)', () => {
    setProblems(
      [d('v1', { graph: 'main', node: 'osc1', port: { side: 'input', index: 0 }, message: 'Dangling link' })],
      [d('a1', { source: 'agent', graph: 'main', node: 'osc1', port: { side: 'input', index: -1, name: 'cutoff' }, message: 'No such port' })],
    );
    renderPanel();
    expect(rowByText('Dangling link')).toHaveTextContent('osc1 › in frequency');
    expect(rowByText('No such port')).toHaveTextContent('osc1 › in cutoff');
  });

  it('shows file:line for problems in generated files', () => {
    setProblems([], [d('a1', { source: 'agent', file: 'agents/compiles/c1/app/src/main.ts', line: 12, column: 4, message: 'TS2322' })]);
    renderPanel();
    expect(screen.getByTestId('problem-group-file:agents/compiles/c1/app/src/main.ts')).toBeInTheDocument();
    expect(rowByText('TS2322')).toHaveTextContent('Ln 12, Col 4');
  });

  it('renders in the light theme', () => {
    setProblems([d('v1', { graph: 'main' })]);
    renderPanel('light');
    expect(tree()).toBeInTheDocument();
  });

  it('updates live when problems change', () => {
    renderPanel();
    act(() => setProblems([d('v1', { graph: 'main', message: 'Now broken' })]));
    expect(screen.getByText('Now broken')).toBeInTheDocument();
    act(() => setProblems([]));
    expect(screen.getByText('No problems — nice patching!')).toBeInTheDocument();
  });
});

describe('Problems — navigation', () => {
  it('click on a node problem reveals the node', async () => {
    const reveal = vi.spyOn(workbench, 'revealNode').mockImplementation(() => {});
    setProblems([d('v1', { graph: 'main', node: 'osc1', message: 'Broken osc' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByText('Broken osc'));
    expect(reveal).toHaveBeenCalledWith('main', 'osc1');
  });

  it('graph-level problems open the graph; node types open their editor; .hlg shows the welcome page', async () => {
    const openGraph = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    const openNodeType = vi.spyOn(workbench, 'openNodeType').mockImplementation(() => {});
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    setProblems([d('v1', { graph: 'synth/voice', message: 'G' }), d('v2', { nodeType: 'ui/slider', message: 'N' }), d('v3', { code: 'missing-main', message: 'P' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByText('G'));
    expect(openGraph).toHaveBeenCalledWith('synth/voice');
    await user.click(screen.getByText('N'));
    expect(openNodeType).toHaveBeenCalledWith('ui/slider');
    await user.click(screen.getByText('P'));
    expect(showPanel).toHaveBeenCalledWith('welcome');
  });

  it('problems without a target just get selected', async () => {
    const reveal = vi.spyOn(workbench, 'revealNode').mockImplementation(() => {});
    setProblems([], [d('a1', { source: 'agent', file: 'agents/x.ts', message: 'Generated code' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByText('Generated code'));
    expect(reveal).not.toHaveBeenCalled();
    expect(active()).toBe(rowByText('Generated code'));
  });

  it('compile chip opens the compiles panel at that compile', async () => {
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    const reveal = vi.spyOn(workbench, 'revealNode').mockImplementation(() => {});
    setProblems([], [d('a1', { source: 'agent', graph: 'main', compileId: 'c1', message: 'x' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: 'Show compile c1' }));
    expect(showPanel).toHaveBeenCalledWith('compiles');
    expect(useCompileFocus.getState().id).toBe('c1');
    expect(reveal).not.toHaveBeenCalled(); // the chip does not also navigate the row
  });
});

describe('Problems — keyboard', () => {
  it('arrows move the active row, Enter navigates, Left/Right collapse and expand groups', async () => {
    const reveal = vi.spyOn(workbench, 'revealNode').mockImplementation(() => {});
    setProblems([d('v1', { graph: 'main', node: 'osc1', message: 'First' }), d('v2', { graph: 'main', node: 'app', message: 'Second' }), d('v3', { nodeType: 'ui/slider', message: 'Third' })]);
    const user = userEvent.setup();
    renderPanel();
    act(() => tree().focus());
    // WAI-ARIA tree: focusing a tree without an active item focuses the first one
    expect(active()).toBe(screen.getByTestId('problem-group-graph:main'));
    await user.keyboard('{ArrowDown}');
    expect(active()).toBe(rowByText('First'));
    await user.keyboard('{ArrowDown}');
    expect(active()).toBe(rowByText('Second'));
    await user.keyboard('{Enter}');
    expect(reveal).toHaveBeenCalledWith('main', 'app');
    await user.keyboard('{ArrowLeft}');
    expect(active()).toBe(screen.getByTestId('problem-group-graph:main'));
    await user.keyboard('{ArrowLeft}');
    expect(screen.getByTestId('problem-group-graph:main')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('First')).toBeNull();
    await user.keyboard('{ArrowDown}');
    expect(active()).toBe(screen.getByTestId('problem-group-nodeType:ui/slider'));
    await user.keyboard('{Home}');
    expect(active()).toBe(screen.getByTestId('problem-group-graph:main'));
    await user.keyboard('{ArrowRight}');
    expect(screen.getByText('First')).toBeInTheDocument();
    await user.keyboard('{ArrowRight}');
    expect(active()).toBe(rowByText('First'));
    await user.keyboard('{End}');
    expect(active()).toBe(rowByText('Third'));
  });

  it('Delete dismisses an agent problem, not a validator one', async () => {
    const dismiss = vi.fn(async () => {});
    useStore.setState({ dismissDiagnostic: dismiss });
    setProblems([d('v1', { graph: 'main', message: 'Validator one' })], [d('a1', { source: 'agent', graph: 'main', message: 'Agent one' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByText('Validator one'));
    await user.keyboard('{Delete}');
    expect(dismiss).not.toHaveBeenCalled();
    await user.click(screen.getByText('Agent one'));
    await user.keyboard('{Delete}');
    expect(dismiss).toHaveBeenCalledWith('a1');
  });

  it('after the active problem goes away (dismissed, fixed) the next row becomes active', async () => {
    const agent = [
      d('a1', { source: 'agent', graph: 'main', message: 'Agent one' }),
      d('a2', { source: 'agent', graph: 'main', message: 'Agent two' }),
      d('a3', { source: 'agent', graph: 'main', message: 'Agent three' }),
    ];
    useStore.setState({
      dismissDiagnostic: async (id: string) => {
        const s = useStore.getState().server!;
        useStore.setState({ server: { ...s, diagnostics: s.diagnostics.filter((x) => x.id !== id) } });
      },
    });
    setProblems([], agent);
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByText('Agent two'));
    await user.keyboard('{Delete}');
    await act(async () => {});
    expect(screen.queryByText('Agent two')).toBeNull();
    expect(active()).toBe(rowByText('Agent three'));
    expect(tree()).toHaveFocus();
    await user.keyboard('{Delete}');
    await act(async () => {});
    expect(active()).toBe(rowByText('Agent one')); // the last row went away: the one before it
  });

  it('Tab into the tree shows where the keyboard is', async () => {
    setProblems([d('v1', { graph: 'main', message: 'First' })]);
    const user = userEvent.setup();
    renderPanel();
    screen.getByRole('button', { name: 'Collapse all' }).focus();
    await user.tab();
    expect(tree()).toHaveFocus();
    expect(active()).toBe(screen.getByTestId('problem-group-graph:main'));
  });

  it('ArrowUp from nothing starts at the top; PageDown / PageUp jump; ArrowDown in the search moves into the list', async () => {
    setProblems(Array.from({ length: 15 }, (_, i) => d(`v${i}`, { graph: 'main', message: `Problem ${i}` })));
    const user = userEvent.setup();
    renderPanel();
    act(() => tree().focus());
    await user.keyboard('{ArrowUp}');
    expect(active()).toBe(screen.getByTestId('problem-group-graph:main'));
    await user.keyboard('{PageDown}');
    expect(active()).toBe(rowByText('Problem 9'));
    await user.keyboard('{PageDown}{PageDown}');
    expect(active()).toBe(rowByText('Problem 14'));
    await user.keyboard('{PageUp}');
    expect(active()).toBe(rowByText('Problem 4'));
    await user.click(screen.getByRole('textbox', { name: 'Filter problems' }));
    await user.keyboard('{ArrowDown}');
    expect(tree()).toHaveFocus();
  });

  it('other keys are left alone (no preventDefault)', () => {
    setProblems([d('v1', { graph: 'main' })]);
    renderPanel();
    const ev = new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true });
    tree().dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
  });

  it('Space toggles a group', async () => {
    setProblems([d('v1', { graph: 'main', message: 'First' })]);
    const user = userEvent.setup();
    renderPanel();
    act(() => tree().focus()); // the group (first row) becomes active
    await user.keyboard('{ }');
    expect(screen.queryByText('First')).toBeNull();
    await user.keyboard('{ }');
    expect(screen.getByText('First')).toBeInTheDocument();
  });
});

describe('Problems — groups', () => {
  it('click on a group header collapses / expands it', async () => {
    setProblems([d('v1', { graph: 'main', message: 'First' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByTestId('problem-group-graph:main'));
    expect(screen.queryByText('First')).toBeNull();
    await user.click(screen.getByTestId('problem-group-graph:main'));
    expect(screen.getByText('First')).toBeInTheDocument();
  });

  it('collapse all / expand all', async () => {
    setProblems([d('v1', { graph: 'main', message: 'First' }), d('v2', { nodeType: 'ui/slider', message: 'Second' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: 'Collapse all' }));
    expect(screen.queryByText('First')).toBeNull();
    expect(screen.queryByText('Second')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Expand all' }));
    expect(screen.getByText('First')).toBeInTheDocument();
  });
});

describe('Problems — filters', () => {
  beforeEach(() => {
    setProblems(
      [d('e1', { graph: 'main', message: 'An error' }), d('w1', { severity: 'warning', graph: 'main', message: 'A warning' }), d('i1', { severity: 'info', graph: 'main', message: 'An info' })],
      [d('a1', { source: 'agent', severity: 'warning', graph: 'main', message: 'Agent warning' })],
    );
  });

  it('severity toggles show counts, filter and are remembered', async () => {
    const user = userEvent.setup();
    renderPanel();
    const warnings = screen.getByRole('button', { name: 'Warnings (2)' });
    expect(warnings).toHaveAttribute('aria-pressed', 'true');
    await user.click(warnings);
    expect(warnings).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByText('A warning')).toBeNull();
    expect(screen.queryByText('Agent warning')).toBeNull();
    expect(screen.getByText('An error')).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(FILTERS_STORAGE_KEY)!).severities.warning).toBe(false);
    expect(screen.getByRole('button', { name: 'Errors (1)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Infos (1)' })).toBeInTheDocument();
  });

  it('starts with remembered toggles', () => {
    localStorage.setItem(FILTERS_STORAGE_KEY, JSON.stringify({ severities: { info: false } }));
    renderPanel();
    expect(screen.queryByText('An info')).toBeNull();
    expect(screen.getByRole('button', { name: 'Infos (1)' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('source filter menu', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: /Sources/ }));
    await user.click(screen.getByRole('menuitemcheckbox', { name: /validator/ }));
    await user.keyboard('{Escape}');
    expect(screen.queryByText('An error')).toBeNull();
    expect(screen.getByText('Agent warning')).toBeInTheDocument();
  });

  it('search filters; Esc clears; nothing matching shows "Clear filters"', async () => {
    const user = userEvent.setup();
    renderPanel();
    const search = screen.getByRole('textbox', { name: 'Filter problems' });
    await user.type(search, 'agent');
    expect(screen.getByText('Agent warning')).toBeInTheDocument();
    expect(screen.queryByText('An error')).toBeNull();
    await user.keyboard('{Escape}');
    expect(search).toHaveValue('');
    expect(screen.getByText('An error')).toBeInTheDocument();
    await user.type(search, 'zzz');
    expect(screen.getByText('No problems match your filters')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(search).toHaveValue('');
    expect(screen.getByText('An error')).toBeInTheDocument();
  });

  it('shows how many problems are hidden', async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.type(screen.getByRole('textbox', { name: 'Filter problems' }), 'agent');
    expect(screen.getByTestId('problems-shown')).toHaveTextContent('1 of 4');
  });
});

describe('Problems — agent actions', () => {
  it('dismiss button only for agent / server problems', async () => {
    const dismiss = vi.fn(async () => {});
    useStore.setState({ dismissDiagnostic: dismiss });
    setProblems([d('v1', { graph: 'main', message: 'Validator one' })], [d('a1', { source: 'server', graph: 'main', message: 'Server one' })]);
    const user = userEvent.setup();
    renderPanel();
    expect(within(rowByText('Validator one')).queryByRole('button', { name: /Dismiss/ })).toBeNull();
    await user.click(within(rowByText('Server one')).getByRole('button', { name: 'Dismiss problem' }));
    expect(dismiss).toHaveBeenCalledWith('a1');
  });

  it('a failing dismiss shows an error toast', async () => {
    useStore.setState({
      dismissDiagnostic: async () => {
        throw new Error('nope');
      },
    });
    setProblems([], [d('a1', { source: 'agent', graph: 'main', message: 'Agent one' })]);
    const user = userEvent.setup();
    renderPanel();
    await user.click(within(rowByText('Agent one')).getByRole('button', { name: 'Dismiss problem' }));
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error' });
  });

  it('Clear agent problems (enabled only when there are some)', async () => {
    const clear = vi.fn(async () => {});
    useStore.setState({ clearAgentDiagnostics: clear });
    setProblems([d('v1', { graph: 'main' })]);
    const user = userEvent.setup();
    const { unmount } = renderPanel();
    expect(screen.getByRole('button', { name: 'Clear agent problems' })).toBeDisabled();
    unmount();
    setProblems([], [d('a1', { source: 'agent', graph: 'main' })]);
    renderPanel();
    await user.click(screen.getByRole('button', { name: 'Clear agent problems' }));
    expect(clear).toHaveBeenCalled();
  });

  it('Ask agent to fix sends the visible problems with context', async () => {
    const send = vi.fn(async () => {});
    useStore.setState({ sendAgentMessage: send });
    setProblems([d('v1', { graph: 'main', node: 'osc1', message: 'Broken osc' }), d('w1', { severity: 'warning', graph: 'main', node: 'app', message: 'Meh' })], [], true);
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: 'Warnings (1)' })); // hide the warning
    await user.click(screen.getByRole('button', { name: /Ask agent to fix/ }));
    expect(send).toHaveBeenCalledTimes(1);
    const [text, context] = send.mock.calls[0] as unknown as [string, unknown];
    expect(text).toContain('Broken osc');
    expect(text).not.toContain('Meh');
    expect(context).toEqual({ graph: 'main', nodes: ['osc1'] });
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'success' });
  });

  it('(agent compiles) Ask agent to fix marks its message as generated: origin problems (spec §7.2)', async () => {
    const send = vi.fn(async () => {});
    useStore.setState({ sendAgentMessage: send });
    setProblems([d('v1', { graph: 'main', node: 'osc1', message: 'Broken osc' })], [], true);
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: /Ask agent to fix/ }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]).toHaveLength(3);
    expect((send.mock.calls[0] as unknown[])[2]).toBe('problems');
  });

  it('Ask agent to fix saves unsaved edits first (the agent reads the files)', async () => {
    const order: string[] = [];
    useStore.setState({
      save: vi.fn(async () => (order.push('save'), { commit: 'c', message: 'Save', written: [], deleted: [] })),
      sendAgentMessage: vi.fn(async () => void order.push('send')),
    });
    setProblems([d('v1', { graph: 'main', node: 'osc1', message: 'Broken osc' })], [], true);
    useStore.setState((s) => ({ hlgDirty: true, hlg: s.hlg ?? { halugraph: '0.1.0', name: 'x', description: '', main: 'main' } }));
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: /Ask agent to fix/ }));
    await vi.waitFor(() => expect(order).toEqual(['save', 'send']));
  });

  it('Ask agent to fix without an agent queues and explains how to connect', async () => {
    const send = vi.fn(async () => {});
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    useStore.setState({ sendAgentMessage: send });
    setProblems([d('v1', { graph: 'main' })], [], false);
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByRole('button', { name: /Ask agent to fix/ }));
    expect(send).toHaveBeenCalled();
    const toast = useUi.getState().toasts.at(-1)!;
    expect(toast.level).toBe('warning');
    expect(toast.message).toMatch(/waits|queue/i);
    toast.actions![0].run();
    expect(showPanel).toHaveBeenCalledWith('agent');
  });

  it('Ask agent to fix is disabled with nothing visible, and reports errors', async () => {
    useStore.setState({
      sendAgentMessage: async () => {
        throw new Error('offline');
      },
    });
    const { unmount } = renderPanel();
    expect(screen.getByRole('button', { name: /Ask agent to fix/ })).toBeDisabled();
    unmount();
    setProblems([d('v1', { graph: 'main' })], [], true);
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /Ask agent to fix/ }));
    await act(async () => {});
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error' });
  });
});

// ---- review (M3): attachment problems get actions -------------------------------------------------
describe('Problems → attachment actions', () => {
  const FILE = 'assets/0123456789abcdef-layout.png';
  beforeEach(() => {
    __resetCommandsForTests();
    // (fake timers: the store's debounced validation runs now, not over the test's problems later)
    vi.useFakeTimers();
    try {
      seedDocsNow();
      useStore.getState().updateGraph('main', (g) => ({
        ...g,
        nodes: g.nodes.map((n) => (n.id === 'osc1' ? { ...n, attachments: [{ file: FILE, name: 'Layout', role: 'reference' as const, mime: 'image/png' }] } : n)),
      }));
      vi.runOnlyPendingTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it('an attachment problem has an Open button → the viewer (by Diagnostic.attachment, else by its file)', async () => {
    const opened: unknown[] = [];
    const off = onUiEvent('openAttachment', (p) => opened.push(p));
    const user = userEvent.setup();
    setProblems([
      d('v1', { code: 'missing-attachment', graph: 'main', node: 'osc1', file: FILE, message: 'missing one' }),
      d('v2', { code: 'attachment-role-mismatch', severity: 'warning', graph: 'main', node: 'osc1', file: 'assets/x', attachment: 'Layout', message: 'role one' }),
      d('v3', { code: 'dangling-link', graph: 'main', node: 'osc1', message: 'not an attachment' }),
    ]);
    renderPanel();
    await user.click(within(rowByText('missing one')).getByRole('button', { name: 'Open attachment Layout' }));
    await user.click(within(rowByText('role one')).getByRole('button', { name: 'Open attachment Layout' }));
    expect(opened).toEqual([
      { graph: 'main', nodeId: 'osc1', name: 'Layout' },
      { graph: 'main', nodeId: 'osc1', name: 'Layout' },
    ]);
    expect(within(rowByText('not an attachment')).queryByRole('button', { name: /Open attachment/ })).toBeNull();
    off();
  });

  it('no Open button when the attachment cannot be found (e.g. the node lost it)', () => {
    setProblems([d('v1', { code: 'missing-attachment', graph: 'main', node: 'osc1', file: 'assets/0123456789abcdef-other.png', message: 'gone one' })]);
    renderPanel();
    expect(within(rowByText('gone one')).queryByRole('button', { name: /Open attachment/ })).toBeNull();
  });

  it('unused-asset has a Clean up… button that runs "Clean up unused attachments…"', async () => {
    const run = vi.fn();
    registerCommand({ id: 'attachments.cleanup', title: 'Clean up unused attachments…', category: 'File', run });
    const user = userEvent.setup();
    setProblems([d('v1', { code: 'unused-asset', severity: 'info', file: 'assets/0123456789abcdef-old.png', message: 'unused one' })]);
    renderPanel();
    await user.click(within(rowByText('unused one')).getByRole('button', { name: 'Clean up unused attachments…' }));
    expect(run).toHaveBeenCalledTimes(1);
  });
});
