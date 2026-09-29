import { emitUiEvent } from '../../state/events';
import { useStore } from '../../state/store';
import { makeNodeType } from '../../test/fixtures';
import {
  __resetNodeTypeHistoryForTests,
  canRedoNodeType,
  canUndoNodeType,
  editNodeType,
  installNodeTypeHistorySync,
  redoNodeType,
  undoNodeType,
  useNodeTypeHistory,
} from './history';

const initial = useStore.getState();

function seed(name = 'my/type') {
  useStore.setState({
    ...initial,
    ready: true,
    nodeTypes: {
      [name]: { name, doc: makeNodeType({ description: 'A' }), base: makeNodeType({ description: 'A' }), dirty: false, diagnostics: [], conflict: false, onDisk: true },
    },
  });
}

const doc = (name = 'my/type') => useStore.getState().nodeTypes[name].doc;

beforeEach(() => {
  useStore.setState(initial, true);
  __resetNodeTypeHistoryForTests();
  seed();
});

describe('editNodeType', () => {
  it('applies the edit through the store (dirty) and records an undo step', () => {
    expect(editNodeType('my/type', (d) => ({ ...d, description: 'B' }))).toBe(true);
    expect(doc().description).toBe('B');
    expect(useStore.getState().nodeTypes['my/type'].dirty).toBe(true);
    expect(canUndoNodeType('my/type')).toBe(true);
    expect(canRedoNodeType('my/type')).toBe(false);
  });

  it('ignores no-op and structurally equal edits', () => {
    expect(editNodeType('my/type', (d) => d)).toBe(false);
    expect(editNodeType('my/type', (d) => ({ ...d }))).toBe(false);
    expect(canUndoNodeType('my/type')).toBe(false);
  });

  it('returns false for unknown types', () => {
    expect(editNodeType('nope', (d) => ({ ...d, description: 'x' }))).toBe(false);
    expect(undoNodeType('nope')).toBe(false);
    expect(redoNodeType('nope')).toBe(false);
  });

  it('coalesces edits with the same key within the window into one step', () => {
    editNodeType('my/type', (d) => ({ ...d, description: 'AB' }), { coalesce: 'description' }, 1000);
    editNodeType('my/type', (d) => ({ ...d, description: 'ABC' }), { coalesce: 'description' }, 1200);
    editNodeType('my/type', (d) => ({ ...d, description: 'ABCD' }), { coalesce: 'description' }, 1600);
    expect(undoNodeType('my/type')).toBe(true);
    expect(doc().description).toBe('A');
    expect(canUndoNodeType('my/type')).toBe(false);
  });

  it('does not coalesce different keys or after the window', () => {
    editNodeType('my/type', (d) => ({ ...d, description: 'B' }), { coalesce: 'description' }, 1000);
    editNodeType('my/type', (d) => ({ ...d, category: 'X' }), { coalesce: 'category' }, 1100);
    editNodeType('my/type', (d) => ({ ...d, category: 'XY' }), { coalesce: 'category' }, 5000);
    undoNodeType('my/type');
    expect(doc().category).toBe('X');
    undoNodeType('my/type');
    expect(doc().category).toBeUndefined();
    expect(doc().description).toBe('B');
    undoNodeType('my/type');
    expect(doc().description).toBe('A');
  });
});

describe('undo / redo', () => {
  it('redo re-applies and a new edit clears the redo stack', () => {
    editNodeType('my/type', (d) => ({ ...d, description: 'B' }));
    undoNodeType('my/type');
    expect(canRedoNodeType('my/type')).toBe(true);
    expect(redoNodeType('my/type')).toBe(true);
    expect(doc().description).toBe('B');
    undoNodeType('my/type');
    editNodeType('my/type', (d) => ({ ...d, description: 'C' }));
    expect(canRedoNodeType('my/type')).toBe(false);
  });

  it('undo back to the disk version clears the dirty flag', () => {
    editNodeType('my/type', (d) => ({ ...d, description: 'B' }));
    undoNodeType('my/type');
    expect(useStore.getState().nodeTypes['my/type'].dirty).toBe(false);
  });

  it('an external change (reload) becomes its own step: undo returns to the last edited version first', () => {
    editNodeType('my/type', (d) => ({ ...d, description: 'B' }));
    // e.g. the file was reloaded from disk
    useStore.getState().updateNodeType('my/type', (d) => ({ ...d, description: 'DISK' }));
    undoNodeType('my/type');
    expect(doc().description).toBe('B');
    undoNodeType('my/type');
    expect(doc().description).toBe('A');
  });

  it('exposes reactive state for buttons', () => {
    expect(useNodeTypeHistory.getState().stacks['my/type']).toBeUndefined();
    editNodeType('my/type', (d) => ({ ...d, description: 'B' }));
    expect(useNodeTypeHistory.getState().stacks['my/type'].past).toHaveLength(1);
  });
});

describe('sync with renames / removals', () => {
  it('moves the stack on rename and drops it on removal', () => {
    const off = installNodeTypeHistorySync();
    editNodeType('my/type', (d) => ({ ...d, description: 'B' }));
    emitUiEvent('docRenamed', { kind: 'node', from: 'my/type', to: 'my/other' });
    expect(useNodeTypeHistory.getState().stacks['my/type']).toBeUndefined();
    expect(useNodeTypeHistory.getState().stacks['my/other'].past).toHaveLength(1);
    emitUiEvent('docRemoved', { kind: 'node', name: 'my/other' });
    expect(useNodeTypeHistory.getState().stacks['my/other']).toBeUndefined();
    // graph events are ignored
    editNodeType('my/type', (d) => ({ ...d, description: 'C' }));
    emitUiEvent('docRemoved', { kind: 'graph', name: 'my/type' });
    expect(useNodeTypeHistory.getState().stacks['my/type']).toBeDefined();
    off();
  });

  it('installing twice is idempotent (one subscription)', () => {
    const off1 = installNodeTypeHistorySync();
    const off2 = installNodeTypeHistorySync();
    editNodeType('my/type', (d) => ({ ...d, description: 'B' }));
    emitUiEvent('docRenamed', { kind: 'node', from: 'my/type', to: 'x/y' });
    expect(useNodeTypeHistory.getState().stacks['x/y'].past).toHaveLength(1);
    off1();
    off2();
  });
});
