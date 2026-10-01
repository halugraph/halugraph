/**
 * Test helpers for the graph editor: seed the global store with graphs / node types and reset every
 * piece of global UI state between tests.
 */
import type { GraphDoc, GraphNode, NodeTypeDef, Port } from '../../../shared';
import { __resetCommandsForTests } from '../../commands/registry';
import { __resetPendingAddNodesForTests } from '../../state/events';
import { useStore, type GraphState } from '../../state/store';
import { resetUiForTests } from '../../state/ui';
import { resetWorkbenchForTests } from '../../state/workbench';
import { makeServerState, makeHlg } from '../../test/fixtures';
import { setInternalClipboard } from './clipboard';
import { resetGraphPrefsForTests } from './prefs';

const initialStore = useStore.getState();

/** A port (test data). */
export function port(name: string, connection: string[] = []): Port {
  return { name, connection };
}

/** A graph node (test data). */
export function gnode(id: string, type = 'ui/slider', patch: Partial<GraphNode> = {}): GraphNode {
  return { id, type, action: '', inputs: [port('min'), port('max')], outputs: [port('value'), port('element')], position: { x: 0, y: 0 }, ...patch };
}

/** A clean on-disk GraphState (test data). */
export function graphState(name: string, doc: GraphDoc): GraphState {
  return { name, doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null };
}

/** A node type definition (test data). */
export function typeDef(patch: Partial<NodeTypeDef> = {}): NodeTypeDef {
  return { function: 'does things', approach: '', deliverables: '', preconditions: '', ...patch };
}

/** A small standard library for tests. */
export const TEST_TYPES: Record<string, NodeTypeDef> = {
  'ui/slider': typeDef({ description: 'A slider', category: 'UI', color: '#42a5f5', icon: 'tune', inputs: [{ name: 'min' }, { name: 'max', description: 'Upper bound' }], outputs: [{ name: 'value' }, { name: 'element' }] }),
  'ui/button': typeDef({ description: 'A button', category: 'UI', color: '#42a5f5', icon: 'smart_button', inputs: [{ name: 'label' }], outputs: [{ name: 'element' }, { name: 'clicked' }] }),
  'audio/dac': typeDef({ description: 'Speakers', category: 'Audio', color: '#7e57c2', icon: 'speaker', inputs: [{ name: 'left' }, { name: 'right' }] }),
  'input/mouse': typeDef({ description: 'Mouse', category: 'Input', outputs: [{ name: 'x' }, { name: 'y' }] }),
  output: typeDef({ description: 'The app', category: 'Core', color: '#f9a825', icon: 'web', inputs: [{ name: 'content' }, { name: 'title' }, { name: 'style' }] }),
  comment: typeDef({ description: 'A note', category: 'Core', color: '#fff176', icon: 'sticky_note_2' }),
  subgraph: typeDef({ description: 'Use another graph', category: 'Core', color: '#5c6bc0', icon: 'account_tree' }),
  'graph-input': typeDef({ description: 'Graph input', category: 'Core', icon: 'login', outputs: [{ name: 'in' }] }),
  'graph-output': typeDef({ description: 'Graph output', category: 'Core', icon: 'logout', inputs: [{ name: 'out' }] }),
  freeform: typeDef({ description: 'Freeform', category: 'Core', icon: 'edit_note' }),
};

/** Reset global state and seed the store (ready, with graphs + node types). */
export function seedStore(graphs: Record<string, GraphDoc>, nodeTypes: Record<string, NodeTypeDef> = TEST_TYPES): void {
  useStore.setState(initialStore, true);
  resetUiForTests();
  resetWorkbenchForTests();
  __resetCommandsForTests();
  __resetPendingAddNodesForTests();
  setInternalClipboard(null);
  resetGraphPrefsForTests();
  useStore.setState({
    ready: true,
    hlg: makeHlg(),
    hlgBase: makeHlg(),
    server: makeServerState(),
    graphs: Object.fromEntries(Object.entries(graphs).map(([n, d]) => [n, graphState(n, d)])),
    nodeTypes: Object.fromEntries(
      Object.entries(nodeTypes).map(([n, d]) => [n, { name: n, doc: d, base: d, dirty: false, diagnostics: [], conflict: false, onDisk: true }]),
    ),
  });
}

/** Reset the store to its pristine initial state (no project). */
export function resetStore(): void {
  useStore.setState(initialStore, true);
  resetUiForTests();
  resetWorkbenchForTests();
  __resetCommandsForTests();
  __resetPendingAddNodesForTests();
  setInternalClipboard(null);
  resetGraphPrefsForTests();
}

/** Current doc of a graph (throws when missing — tests only). */
export function docNow(name = 'main'): GraphDoc {
  const g = useStore.getState().graphs[name];
  if (!g) throw new Error(`no graph ${name}`);
  return g.doc;
}
