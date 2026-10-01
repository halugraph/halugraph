/**
 * Test-only helpers for the Explorer / Library / History tests: seed the global store with docs as
 * if they had been loaded from disk.
 */
import type { GraphDoc, NodeTypeDef } from '../../../shared/types';
import { useStore, type DocState, type GraphState } from '../../state/store';
import { makeServerState, makeHlg } from '../../test/fixtures';

/** A graph as loaded from disk (clean). */
export function graphState(name: string, doc: GraphDoc, patch: Partial<GraphState> = {}): GraphState {
  return {
    name,
    doc,
    base: doc,
    dirty: false,
    diagnostics: [],
    conflict: false,
    onDisk: true,
    past: [],
    future: [],
    lastEdit: null,
    file: `graphs/${name}.yml`,
    ...patch,
  };
}

/** A node type as loaded from disk (clean). */
export function nodeTypeState(name: string, doc: NodeTypeDef, patch: Partial<DocState<NodeTypeDef>> = {}): DocState<NodeTypeDef> {
  return { name, doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true, file: `nodes/${name}.yaml`, ...patch };
}

/** Replace the store's docs (ready, main = `main`). */
export function seedStore(opts: { graphs?: Record<string, GraphDoc>; nodes?: Record<string, NodeTypeDef>; main?: string }): void {
  const hlg = makeHlg({ main: opts.main ?? 'main' });
  useStore.setState({
    ready: true,
    hlg,
    hlgBase: hlg,
    hlgDirty: false,
    server: makeServerState(),
    graphs: Object.fromEntries(Object.entries(opts.graphs ?? {}).map(([n, d]) => [n, graphState(n, d)])),
    nodeTypes: Object.fromEntries(Object.entries(opts.nodes ?? {}).map(([n, d]) => [n, nodeTypeState(n, d)])),
    pendingDeletes: { graphs: [], nodes: [] },
  });
}
