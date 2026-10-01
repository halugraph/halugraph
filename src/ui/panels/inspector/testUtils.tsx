/**
 * Test helpers for the Inspector: render inside the app theme, seed the global store with docs, answer
 * local dialogs. Test-only (imported by *.test.tsx files next to it).
 */
import { render } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { ReactNode } from 'react';
import type { GraphDoc, NodeTypeDef } from '../../../shared';
import { __resetCommandsForTests } from '../../commands/registry';
import { __resetPendingAddNodesForTests } from '../../state/events';
import { useStore, type DocState, type GraphState, type Selection } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { resetWorkbenchForTests } from '../../state/workbench';
import { makeServerState, makeHlg } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { resetFieldFocusForTests } from './focus';

const initial = useStore.getState();

export function graphState(name: string, doc: GraphDoc): GraphState {
  return { name, doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null };
}

export function nodeTypeState(name: string, doc: NodeTypeDef): DocState<NodeTypeDef> {
  return { name, doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true };
}

export interface SeedOptions {
  graphs: Record<string, GraphDoc>;
  nodeTypes?: Record<string, NodeTypeDef>;
  activeGraph?: string | null;
  selection?: Partial<Selection>;
  main?: string;
}

/** Reset every global the Inspector touches, then seed the store (ready, with a server state). */
export function seed({ graphs, nodeTypes = {}, activeGraph = null, selection = {}, main = 'main' }: SeedOptions): void {
  useStore.setState(
    {
      ...initial,
      ready: true,
      server: makeServerState(),
      hlg: makeHlg({ main }),
      hlgBase: makeHlg({ main }),
      graphs: Object.fromEntries(Object.entries(graphs).map(([n, d]) => [n, graphState(n, d)])),
      nodeTypes: Object.fromEntries(Object.entries(nodeTypes).map(([n, d]) => [n, nodeTypeState(n, d)])),
      activeGraph,
      selection: { graph: null, nodes: [], edges: [], ...selection },
    },
    true,
  );
}

/** Reset globals (call in beforeEach). */
export function resetAll(): void {
  resetUiForTests();
  resetWorkbenchForTests();
  __resetCommandsForTests();
  __resetPendingAddNodesForTests();
  resetFieldFocusForTests();
  useStore.setState(initial, true);
}

/** Render inside the app theme. */
export function renderWithTheme(ui: ReactNode, mode: 'dark' | 'light' = 'dark') {
  return render(<ThemeProvider theme={createAppTheme(mode)}>{ui}</ThemeProvider>);
}

/** The current doc of a graph in the global store. */
export function docOf(name: string): GraphDoc {
  return useStore.getState().graphs[name].doc;
}

/** Answer the oldest pending local dialog (showDialog). Returns its title and body. */
export function answerDialog(action: string, text?: string): { title: string; markdown: string } {
  const d = useUi.getState().localDialogs[0];
  if (!d) throw new Error('no local dialog is open');
  useUi.getState().resolveLocalDialog(d.id, text === undefined ? { action } : { action, text });
  return { title: d.title, markdown: d.markdown };
}

/** The pending local dialogs. */
export function openDialogs() {
  return useUi.getState().localDialogs;
}

/**
 * Freeze Date.now (the store's clock) so a typing burst is one undo step however slow the test
 * machine is (edits with the same coalesce key merge within 500 ms). Restored by vi.restoreAllMocks.
 */
export function freezeClock(at = Date.now()) {
  return vi.spyOn(Date, 'now').mockReturnValue(at);
}

/** Toast messages shown so far (newest first). */
export function toasts() {
  return useUi.getState().notifications;
}
