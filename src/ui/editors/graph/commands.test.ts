import { getCommand, getCommands } from '../../commands/registry';
import { useStore } from '../../state/store';
import { activeGraphEditor, graphCommands, registerGraphEditor, resetGraphEditorsForTests, type GraphEditorHandle } from './commands';
import { useGraphPrefs } from './prefs';
import { docNow, gnode, seedStore } from './test-utils';

function handle(graph: string) {
  const h = { graph, fitView: vi.fn(), quickAdd: vi.fn(), tidy: vi.fn(), toggleSource: vi.fn(), copy: vi.fn(), paste: vi.fn() };
  const typed: GraphEditorHandle = h; // the mocks satisfy the handle interface
  void typed;
  return h;
}

beforeEach(() => {
  resetGraphEditorsForTests();
  seedStore({ main: { description: '', nodes: [gnode('a'), gnode('b')] }, other: { description: '', nodes: [] } });
});

describe('graph commands', () => {
  it('all have the Graph category, canvas-scoped keys, unique ids', () => {
    const cmds = graphCommands();
    expect(new Set(cmds.map((c) => c.id)).size).toBe(cmds.length);
    for (const c of cmds) {
      expect(c.category).toBe('Graph');
      if (c.keys) expect(c.keyScope).toBe('canvas');
    }
  });

  it('are registered while at least one editor is mounted (ref-counted)', () => {
    expect(getCommand('graph.fitView')).toBeUndefined();
    const off1 = registerGraphEditor(handle('main'));
    const off2 = registerGraphEditor(handle('other'));
    expect(getCommands().filter((c) => c.category === 'Graph').length).toBe(graphCommands().length);
    off1();
    off1(); // idempotent
    expect(getCommand('graph.fitView')).toBeDefined();
    off2();
    expect(getCommand('graph.fitView')).toBeUndefined();
  });

  it('act on the editor of the active graph', () => {
    const main = handle('main');
    const other = handle('other');
    registerGraphEditor(main);
    registerGraphEditor(other);
    useStore.getState().setActiveGraph('other');
    expect(activeGraphEditor()).toBe(other);
    void getCommand('graph.fitView')!.run();
    expect(other.fitView).toHaveBeenCalled();
    expect(main.fitView).not.toHaveBeenCalled();
    useStore.getState().setActiveGraph('main');
    for (const [id, fn] of [
      ['graph.addNode', 'quickAdd'],
      ['graph.tidy', 'tidy'],
      ['graph.toggleSource', 'toggleSource'],
      ['graph.paste', 'paste'],
    ] as const) {
      void getCommand(id)!.run();
      expect(main[fn]).toHaveBeenCalled();
    }
  });

  it('enablement follows the active editor and the selection', () => {
    registerGraphEditor(handle('main'));
    useStore.getState().setActiveGraph(null);
    expect(getCommand('graph.fitView')!.when!()).toBe(false);
    useStore.getState().setActiveGraph('main');
    expect(getCommand('graph.fitView')!.when!()).toBe(true);
    expect(getCommand('graph.duplicate')!.when!()).toBe(false);
    expect(getCommand('graph.delete')!.when!()).toBe(false);
    useStore.getState().setSelection({ graph: 'main', nodes: ['a'], edges: [] });
    expect(getCommand('graph.duplicate')!.when!()).toBe(true);
    expect(getCommand('graph.renameNode')!.when!()).toBe(true);
    useStore.getState().setSelection({ graph: 'main', nodes: ['a', 'b'], edges: [] });
    expect(getCommand('graph.renameNode')!.when!()).toBe(false);
    useStore.getState().setSelection({ graph: 'main', nodes: [], edges: ['e'] });
    expect(getCommand('graph.delete')!.when!()).toBe(true);
    expect(getCommand('graph.copy')!.when!()).toBe(false);
  });

  it('selection commands edit the graph', () => {
    const h = handle('main');
    registerGraphEditor(h);
    useStore.getState().setActiveGraph('main');
    void getCommand('graph.selectAll')!.run();
    expect(useStore.getState().selection.nodes).toEqual(['a', 'b']);
    void getCommand('graph.duplicate')!.run();
    expect(docNow().nodes).toHaveLength(4);
    void getCommand('graph.cut')!.run();
    expect(h.copy).toHaveBeenCalled();
    expect(docNow().nodes).toHaveLength(2);
    useStore.getState().setSelection({ graph: 'main', nodes: ['a'], edges: [] });
    void getCommand('graph.delete')!.run();
    expect(docNow().nodes.map((n) => n.id)).toEqual(['b']);
  });

  it('toggles preferences', () => {
    registerGraphEditor(handle('main'));
    const snap = useGraphPrefs.getState().snap;
    void getCommand('graph.toggleSnap')!.run();
    expect(useGraphPrefs.getState().snap).toBe(!snap);
    const minimap = useGraphPrefs.getState().minimap;
    void getCommand('graph.toggleMinimap')!.run();
    expect(useGraphPrefs.getState().minimap).toBe(!minimap);
    // M3: attachment thumbnails on nodes (spec §12 Canvas)
    expect(getCommand('graph.toggleThumbnails')?.title).toBe('Toggle attachment thumbnails');
    const thumbs = useGraphPrefs.getState().thumbnails;
    void getCommand('graph.toggleThumbnails')!.run();
    expect(useGraphPrefs.getState().thumbnails).toBe(!thumbs);
    expect(localStorage.getItem('halugraph.graph.thumbnails')).toBe(thumbs ? '0' : '1');
  });

  it('does nothing without an active editor', () => {
    registerGraphEditor(handle('main'));
    useStore.getState().setActiveGraph('other');
    expect(getCommand('graph.selectAll')!.run()).toBeUndefined();
    expect(useStore.getState().selection.nodes).toEqual([]);
  });
});
