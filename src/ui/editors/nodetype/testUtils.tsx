/**
 * Test helpers shared by the NodeTypeEditor test files (not a test file itself).
 */
import { act, render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { EditorView } from '@uiw/react-codemirror';
import type { GraphDoc, NodeTypeDef } from '../../../shared/types';
import { __resetPendingAddNodesForTests } from '../../state/events';
import { useStore, type DocState, type GraphState } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { resetWorkbenchForTests } from '../../state/workbench';
import { makeGraph, makeNode, makeNodeType, makeServerState } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { __resetNodeTypeHistoryForTests } from './history';
import { NodeTypeEditor } from './NodeTypeEditor';

const initial = useStore.getState();

/** Install jsdom polyfills and reset global state before each test (call at the top of a test file). */
export function setupEditorTests(): void {
  beforeAll(installRangePolyfill);
  beforeEach(resetAll);
}

/** jsdom has no layout: CodeMirror measures text ranges. */
export function installRangePolyfill(): void {
  const proto = Range.prototype as unknown as Record<string, unknown>;
  const rect = { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) };
  proto.getClientRects ??= () => Object.assign([], { item: () => null });
  proto.getBoundingClientRect ??= () => rect;
}

export const setupUser = () => userEvent.setup({ delay: null });

/**
 * Stop the clock for undo coalescing (edits with one key merge within 500 ms of wall time — a busy
 * machine can be slower than that between two typed characters). Restored by resetAll().
 */
export function freezeClock(at = 1_000_000): void {
  vi.spyOn(Date, 'now').mockReturnValue(at);
}

export function docState(name: string, doc: NodeTypeDef, patch: Partial<DocState<NodeTypeDef>> = {}): DocState<NodeTypeDef> {
  return { name, doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true, ...patch };
}

export function graphState(name: string, doc: GraphDoc): GraphState {
  return { name, doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null };
}

export const DAC: NodeTypeDef = makeNodeType({
  description: 'Speakers',
  category: 'Audio',
  color: '#7e57c2',
  icon: 'speaker',
  function: 'Plays **audio**.',
  approach: 'Web Audio.',
  deliverables: 'Sound.',
  preconditions: 'Something wired.',
  inputs: [{ name: 'left', description: 'L' }, { name: 'right' }, { name: 'volume', extra: { default: 0.8 } }],
  outputs: [],
});

export function seed(opts: { types?: Record<string, NodeTypeDef | DocState<NodeTypeDef>>; graphs?: Record<string, GraphDoc>; activeGraph?: string | null } = {}) {
  const types = opts.types ?? { 'audio/dac': DAC, 'audio/osc': makeNodeType({ category: 'Audio' }), 'ui/button': makeNodeType({ category: 'UI' }) };
  const graphs = opts.graphs ?? {
    main: makeGraph([makeNode('app', 'output'), makeNode('dac1', 'audio/dac', { label: 'Speakers' })]),
    'synth/voice': makeGraph([makeNode('dac2', 'audio/dac'), makeNode('x', 'ui/button')]),
  };
  useStore.setState({
    ...initial,
    ready: true,
    hlg: { halugraph: '0.1.0', name: 'demo', description: '', main: 'main' },
    server: makeServerState(),
    nodeTypes: Object.fromEntries(Object.entries(types).map(([n, d]) => [n, 'doc' in d && 'base' in d ? (d as DocState<NodeTypeDef>) : docState(n, d as NodeTypeDef)])),
    graphs: Object.fromEntries(Object.entries(graphs).map(([n, g]) => [n, graphState(n, g)])),
    activeGraph: opts.activeGraph === undefined ? 'main' : opts.activeGraph,
  });
}

export const THEMES = { dark: createAppTheme('dark'), light: createAppTheme('light') };

export function renderEditor(name = 'audio/dac', mode: 'dark' | 'light' = 'dark') {
  return render(
    <ThemeProvider theme={THEMES[mode]}>
      <NodeTypeEditor name={name} />
    </ThemeProvider>,
  );
}

export const doc = (name = 'audio/dac') => useStore.getState().nodeTypes[name].doc;

/** Put text into the CodeMirror editor inside `container` (replacing everything). */
export async function setCm(container: HTMLElement, text: string) {
  const content = container.querySelector('.cm-content') as HTMLElement;
  const view = EditorView.findFromDOM(content);
  if (!view) throw new Error('no CodeMirror view');
  await act(async () => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
  });
}

export function cmText(container: HTMLElement): string {
  const view = EditorView.findFromDOM(container.querySelector('.cm-content') as HTMLElement);
  return view?.state.doc.toString() ?? '';
}

/** Answer the first open local dialog. */
export async function answerDialog(action: string, text?: string) {
  await waitFor(() => expect(useUi.getState().localDialogs.length).toBeGreaterThan(0));
  const d = useUi.getState().localDialogs[0];
  await act(async () => {
    useUi.getState().resolveLocalDialog(d.id, text === undefined ? { action } : { action, text });
  });
}

/** Reset every global the editor touches. */
export function resetAll(): void {
  useStore.setState(initial, true);
  resetUiForTests();
  resetWorkbenchForTests();
  __resetNodeTypeHistoryForTests();
  __resetPendingAddNodesForTests();
  vi.restoreAllMocks();
}
