/** *(chat first)* The simple view's top bar: what it offers, and when. */
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { GraphDoc } from '../../shared/types';
import { __resetCommandsForTests, registerCommand } from '../commands/registry';
import { resetStoppedForTests, useStopped } from '../commands/stop';
import { useStore, type GraphState } from '../state/store';
import { resetUiForTests } from '../state/ui';
import { resetViewForTests, useView } from '../state/view';
import { makeCompile, makeGraph, makeHlg, makeNode, makeServerState } from '../test/fixtures';
import { createAppTheme } from '../theme';
import { SimpleBar } from './SimpleBar';

const initial = useStore.getState();
const graphState = (name: string, doc: GraphDoc): GraphState => ({ name, doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null });
const project = (graphs: Record<string, GraphDoc>, built = false) =>
  useStore.setState({
    ready: true,
    wsConnected: true,
    hlg: makeHlg({ name: 'Metronom für Ägypten' }),
    graphs: Object.fromEntries(Object.entries(graphs).map(([n, d]) => [n, graphState(n, d)])),
    server: makeServerState({ compiles: built ? [makeCompile('1', { state: 'succeeded' })] : [] }),
  });
const app = makeNode('app', 'output');
const button = makeNode('start', 'ui/button');
const names = () => screen.getAllByRole('button').map((b) => b.textContent);
const renderBar = () =>
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <SimpleBar />
    </ThemeProvider>,
  );

beforeEach(() => {
  localStorage.clear();
  __resetCommandsForTests();
  resetUiForTests();
  resetStoppedForTests();
  useStore.setState(initial, true);
  resetViewForTests();
  useView.setState({ view: 'simple', narrow: false });
});

it('a new project: its name and the way to the full editor, nothing else', async () => {
  project({ main: makeGraph([app]) });
  renderBar();
  expect(screen.getByTestId('simple-bar')).toHaveTextContent('Metronom für Ägypten');
  expect(names()).toEqual(['Full editor']);
  await userEvent.setup().click(screen.getByTestId('view-full'));
  expect(useView.getState().view).toBe('full');
});

it('Graph, Save and Compile come with the first node, Preview with the first build', () => {
  project({ main: makeGraph([app, button]) });
  renderBar();
  expect(names()).toEqual(['Graph', 'Save', 'Compile', 'Full editor']);
  act(() => project({ main: makeGraph([app, button]) }, true));
  expect(names()).toEqual(['Graph', 'Preview', 'Save', 'Compile', 'Full editor']);
});

it('only a map so far: Graph shows it, nothing to compile', () => {
  project({ main: makeGraph([app]), 'maps/main': makeGraph([button]) });
  renderBar();
  expect(names()).toEqual(['Graph', 'Save', 'Full editor']);
});

it('no App node in the main graph, or no main graph: no Compile', () => {
  project({ main: makeGraph([button]) }, true);
  renderBar();
  expect(names()).not.toContain('Compile');
  act(() => project({ other: makeGraph([app, button]) }, true));
  expect(names()).not.toContain('Compile');
});

it('the part buttons say whether the part is shown, and toggle it', async () => {
  project({ main: makeGraph([app, button]) }, true);
  renderBar();
  const user = userEvent.setup();
  const graph = screen.getByRole('button', { name: 'Graph' });
  expect(graph).toHaveAttribute('aria-pressed', 'false');
  await user.click(graph);
  expect(graph).toHaveAttribute('aria-pressed', 'true');
  expect(useView.getState().shown).toEqual(['graph']);
  await user.click(graph);
  expect(useView.getState().shown).toEqual([]);
});

it('a graph on screen can be hidden although nothing is in it any more', () => {
  project({ main: makeGraph([app]) });
  useView.setState({ shown: ['graph'], chosen: ['graph'] });
  renderBar();
  expect(names()).toContain('Graph');
});

it('Save and Compile run the commands of the full editor', async () => {
  const save = vi.fn();
  const compile = vi.fn();
  registerCommand({ id: 'file.save', title: 'Save', category: 'File', run: save });
  registerCommand({ id: 'run.compile', title: 'Compile', category: 'Run', run: compile });
  project({ main: makeGraph([app, button]) });
  renderBar();
  const user = userEvent.setup();
  await user.click(screen.getByText('Save'));
  await user.click(screen.getByText('Compile'));
  expect(save).toHaveBeenCalledTimes(1);
  expect(compile).toHaveBeenCalledTimes(1);
});

it('a new build that is not on screen: Preview says so', () => {
  project({ main: makeGraph([app, button]) }, true);
  renderBar();
  expect(screen.getByRole('button', { name: 'Preview' })).toBeInTheDocument();
  act(() => useView.setState({ newBuild: true }));
  expect(screen.getByRole('button', { name: 'Preview, new build' })).toBe(screen.getByTestId('part-preview'));
});

describe('the connection note', () => {
  afterEach(() => vi.unstubAllGlobals());
  const inBar = () => screen.getByTestId('simple-bar').contains(screen.getByTestId('connection-note'));

  it('is in the bar where there is room, else on a line of its own; the long one always is', () => {
    project({ main: makeGraph([app]) });
    useStore.setState({ wsConnected: false });
    const { unmount } = renderBar();
    expect(inBar()).toBe(true);
    act(() => useStopped.setState({ stopped: { root: '/home/ada/x', disconnected: false } }));
    expect(inBar()).toBe(false);
    unmount();
    resetStoppedForTests();
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width: 1023.98px'), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
    renderBar();
    expect(screen.getByText('Reconnecting…')).toBeInTheDocument();
    expect(inBar()).toBe(false);
  });

  it('nothing wrong: no line', () => {
    project({ main: makeGraph([app]) });
    renderBar();
    expect(screen.queryByTestId('connection-note')).toBeNull();
  });
});

it('says what is wrong with the connection, in the status bar’s words', () => {
  project({ main: makeGraph([app]) });
  renderBar();
  expect(screen.queryByText('Reconnecting…')).toBeNull();
  act(() => useStore.setState({ wsConnected: false }));
  expect(screen.getByText('Reconnecting…')).toBeInTheDocument();
  act(() => useStopped.setState({ stopped: { root: '/home/ada/x', disconnected: false } }));
  expect(screen.queryByText('Reconnecting…')).toBeNull();
  expect(screen.getByTestId('status-stopped')).toHaveTextContent('halugraph stopped');
});
