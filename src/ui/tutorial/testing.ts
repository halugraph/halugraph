/**
 * Test helpers for the tutorial (not imported by app code): build a loaded project in the real UI
 * store with the node types the tutorial uses.
 */
import type { GraphDoc, NodeTypeDef } from '../../shared/types';
import type { DocState, GraphState, Store } from '../state/store';
import { useStore } from '../state/store';
import { useView } from '../state/view';
import { makeGraph, makeNode, makeNodeType, makeServerState, makeHlg } from '../test/fixtures';
import { SEEDED_TEXTS } from '../state/seeds';

export const BUTTON_DEF: NodeTypeDef = makeNodeType({
  inputs: [{ name: 'label' }, { name: 'enabled' }],
  outputs: [{ name: 'element' }, { name: 'clicked' }, { name: 'pressed' }],
});
export const LABEL_DEF: NodeTypeDef = makeNodeType({ inputs: [{ name: 'text' }], outputs: [{ name: 'element' }] });
export const OUTPUT_DEF: NodeTypeDef = makeNodeType({ inputs: [{ name: 'content' }, { name: 'title' }, { name: 'style' }], outputs: [] });

/** The seeded main graph (App node + comment). */
export const MAIN_DOC: GraphDoc = makeGraph([
  makeNode('start', 'comment', { action: SEEDED_TEXTS.comment[0] }),
  makeNode('app', 'output', { inputs: [{ name: 'content', connection: [] }], position: { x: 540, y: 120 } }),
]);

/** A GraphState for tests (clean, on disk). */
export function graphState(name: string, doc: GraphDoc, patch: Partial<GraphState> = {}): GraphState {
  return { name, doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null, ...patch };
}

/** A DocState for tests (clean, on disk). */
export function docState<T>(name: string, doc: T, patch: Partial<DocState<T>> = {}): DocState<T> {
  return { name, doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true, ...patch };
}

/** Put a loaded project into the app store (main graph + button/label/output types), open in the full editor unless a view is set. */
export function loadProject(patch: Partial<Store> = {}): void {
  useStore.setState({
    ready: true,
    loadError: null,
    hlg: makeHlg(),
    hlgBase: makeHlg(),
    graphs: { main: graphState('main', MAIN_DOC) },
    nodeTypes: {
      output: docState('output', OUTPUT_DEF),
      'ui/button': docState('ui/button', BUTTON_DEF),
      'ui/label': docState('ui/label', LABEL_DEF),
    },
    server: makeServerState(),
    ...patch,
  });
  if (useView.getState().view === null) useView.setState({ view: 'full' });
}
