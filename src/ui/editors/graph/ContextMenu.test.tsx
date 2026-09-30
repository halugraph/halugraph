import { Profiler } from 'react';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { connect, moveNodes, type GraphDoc } from '../../../shared';
import { useStore } from '../../state/store';
import { createAppTheme } from '../../theme';
import { CanvasContextMenu, type MenuActions, type MenuRequest } from './ContextMenu';
import { createEditorUiStore, GraphEditorContext } from './editorContext';
import { registerCommand } from '../../commands/registry';
import { att } from './test-attachments';
import { gnode, port, seedStore } from './test-utils';


function actions(): MenuActions & Record<string, ReturnType<typeof vi.fn>> {
  const names = [
    'addNode',
    'paste',
    'selectAll',
    'fitView',
    'tidy',
    'openTarget',
    'editAction',
    'renameNode',
    'duplicate',
    'copy',
    'deleteSelection',
    'disconnectNode',
    'extract',
    'askAgent',
    'deleteEdge',
    'disconnectPort',
    'renamePort',
    'removePort',
    'addPort',
    'editPort',
    'promotePort',
    'runAttachmentCommand',
    'openAttachment',
    'drawOver',
  ];
  // Object.fromEntries loses the key types; every MenuActions key is filled with a vi.fn above.
  return Object.fromEntries(names.map((n) => [n, vi.fn()])) as MenuActions & Record<string, ReturnType<typeof vi.fn>>;
}

function graph(): GraphDoc {
  let g: GraphDoc = {
    description: '',
    nodes: [
      gnode('a'),
      gnode('b'),
      gnode('sub', 'subgraph', { graph: 'other', inputs: [], outputs: [] }),
      gnode('note', 'comment', { inputs: [], outputs: [] }),
      gnode('x', 'nope/type'),
    ],
  };
  g = connect(g, { node: 'a', index: 0 }, { node: 'b', index: 0 });
  g = connect(g, { node: 'b', index: 0 }, { node: 'a', index: 1 });
  return g;
}

function setup(request: MenuRequest | null) {
  seedStore({ main: graph(), other: { description: '', nodes: [] } });
  const a = actions();
  const onClose = vi.fn();
  const utils = render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <CanvasContextMenu graph="main" request={request} actions={a} onClose={onClose} />
    </ThemeProvider>,
  );
  return { ...utils, a, onClose, user: userEvent.setup() };
}

const at = { x: 10, y: 10 };
const items = (menu: HTMLElement) => within(menu).getAllByRole('menuitem').map((i) => i.textContent);

describe('CanvasContextMenu', () => {
  it('is closed without a request', () => {
    setup(null);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('does not re-render while closed when the graph or the selection changes (drag frames)', () => {
    seedStore({ main: graph() });
    let renders = 0;
    render(
      <Profiler id="menu" onRender={() => renders++}>
        <ThemeProvider theme={createAppTheme('dark')}>
          <CanvasContextMenu graph="main" request={null} actions={actions()} onClose={vi.fn()} />
        </ThemeProvider>
      </Profiler>,
    );
    renders = 0;
    act(() => useStore.getState().updateGraph('main', (g) => moveNodes(g, { a: { x: 5, y: 5 } })));
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['a'], edges: [] }));
    expect(renders).toBe(0);
  });

  it('canvas menu', async () => {
    const { a, onClose, user } = setup({ target: { kind: 'canvas' }, anchor: at });
    const menu = screen.getByRole('menu', { name: 'Graph main' });
    expect(items(menu).map((t) => t?.replace(/(Space|Ctrl\+.|F)$/, ''))).toEqual(['Add node…', 'Paste', 'Select all', 'Fit view', 'Tidy up']);
    await user.click(within(menu).getByRole('menuitem', { name: /Add node/ }));
    expect(onClose).toHaveBeenCalled();
    expect(a.addNode).toHaveBeenCalled();
  });

  it('node menu with keyboard hints and actions receiving the node id', async () => {
    const { a, user } = setup({ target: { kind: 'node', nodeId: 'a' }, anchor: at });
    const menu = screen.getByRole('menu', { name: 'Node a' });
    const texts = items(menu).join('|');
    for (const t of ['Open definition', 'Edit action', 'Rename…', 'Duplicate', 'Copy', 'Disconnect all', 'Extract to subgraph…', 'Ask agent about this node…', 'Delete']) expect(texts).toContain(t);
    expect(within(menu).getByText('Ctrl+D')).toBeInTheDocument();
    await user.click(within(menu).getByRole('menuitem', { name: /Disconnect all/ }));
    expect(a.disconnectNode).toHaveBeenCalledWith('a');
  });

  it.each([
    ['openTarget', /Open definition/],
    ['editAction', /Edit action/],
    ['renameNode', /Rename/],
    ['askAgent', /Ask agent/],
  ])('node menu → %s(id)', async (action, name) => {
    const { a, user } = setup({ target: { kind: 'node', nodeId: 'a' }, anchor: at });
    await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name }));
    expect(a[action]).toHaveBeenCalledWith('a');
  });

  it.each([
    ['duplicate', /Duplicate/],
    ['copy', /Copy/],
    ['extract', /Extract/],
    ['deleteSelection', /^Delete/],
  ])('node menu → %s() on the selection', async (action, name) => {
    const { a, user } = setup({ target: { kind: 'node', nodeId: 'a' }, anchor: at });
    await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name }));
    expect(a[action]).toHaveBeenCalled();
  });

  it('says how many nodes a selection action affects', () => {
    seedStore({ main: graph() });
    useStore.getState().setSelection({ graph: 'main', nodes: ['a', 'b', 'x'], edges: [] });
    const a = actions();
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <CanvasContextMenu graph="main" request={{ target: { kind: 'node', nodeId: 'b' }, anchor: at }} actions={a} onClose={() => {}} />
      </ThemeProvider>,
    );
    const texts = items(screen.getByRole('menu')).join('|');
    expect(texts).toContain('Duplicate 3 nodes');
    expect(texts).toContain('Delete 3 nodes');
    expect(texts).toContain('Extract 3 nodes to subgraph…');
  });

  it('subgraph nodes open their graph; unknown types cannot open a definition; comments edit notes', () => {
    const { unmount } = setup({ target: { kind: 'node', nodeId: 'sub' }, anchor: at });
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: /Open subgraph/ })).not.toHaveAttribute('aria-disabled');
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: /Disconnect all/ })).toHaveAttribute('aria-disabled', 'true');
    unmount();
    const r = setup({ target: { kind: 'node', nodeId: 'x' }, anchor: at });
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: /Open definition/ })).toHaveAttribute('aria-disabled', 'true');
    r.unmount();
    setup({ target: { kind: 'node', nodeId: 'note' }, anchor: at });
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: /Edit note/ })).toBeInTheDocument();
  });

  it('wire menu', async () => {
    const { a, user } = setup({ target: { kind: 'edge', edgeId: 'a.0->b.0' }, anchor: at });
    const menu = screen.getByRole('menu', { name: 'Wire' });
    await user.click(within(menu).getByRole('menuitem', { name: /Delete wire/ }));
    expect(a.deleteEdge).toHaveBeenCalledWith('a.0->b.0');
  });

  it('port menu counts wires and passes the port', async () => {
    const port0 = { node: 'b', side: 'output' as const, index: 0 };
    const { a, user } = setup({ target: { kind: 'port', port: port0 }, anchor: at });
    const menu = screen.getByRole('menu', { name: 'Output port' });
    expect(items(menu)).toEqual(['Disconnect', 'Rename…', 'Add output', 'Remove port']);
    await user.click(within(menu).getByRole('menuitem', { name: 'Disconnect' }));
    expect(a.disconnectPort).toHaveBeenCalledWith(port0);
  });

  it('port menu: unwired ports cannot be disconnected; missing ports show nothing', () => {
    const { unmount } = setup({ target: { kind: 'port', port: { node: 'a', side: 'input', index: 0 } }, anchor: at });
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Disconnect' })).toHaveAttribute('aria-disabled', 'true');
    unmount();
    setup({ target: { kind: 'port', port: { node: 'a', side: 'input', index: 9 } }, anchor: at });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('node menu: Add input / Add output (the + handle from the keyboard), not on comments', async () => {
    const { a, user, unmount } = setup({ target: { kind: 'node', nodeId: 'a' }, anchor: at });
    await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Add output' }));
    expect(a.addPort).toHaveBeenCalledWith('a', 'output');
    unmount();
    setup({ target: { kind: 'node', nodeId: 'note' }, anchor: at });
    expect(items(screen.getByRole('menu')).join('|')).not.toContain('Add input');
  });

  it('custom port menu: Edit name & description…, Add input, Add to node type defaults, Remove port', async () => {
    seedStore({ main: { description: '', nodes: [gnode('a', 'ui/slider', { inputs: [port('min'), port('wobble')] }), gnode('x', 'nope/type'), gnode('sub', 'subgraph', { graph: 'other', inputs: [port('extra')], outputs: [] })] }, other: { description: '', nodes: [] } });
    const a = actions();
    const { unmount } = render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <CanvasContextMenu graph="main" request={{ target: { kind: 'port', port: { node: 'a', side: 'input', index: 1 } }, anchor: at }} actions={a} onClose={() => {}} />
      </ThemeProvider>,
    );
    const menu = screen.getByRole('menu', { name: 'Input port' });
    expect(items(menu)).toEqual(['Disconnect', 'Edit name & description…', 'Add input', 'Add to node type defaults', 'Remove port']);
    await userEvent.setup().click(within(menu).getByRole('menuitem', { name: 'Add to node type defaults' }));
    expect(a.promotePort).toHaveBeenCalledWith({ node: 'a', side: 'input', index: 1 });
    unmount();
    // unknown types and built-in special types cannot take defaults
    for (const port0 of [{ node: 'x', side: 'input' as const, index: 0 }, { node: 'sub', side: 'input' as const, index: 0 }]) {
      const r = render(
        <ThemeProvider theme={createAppTheme('dark')}>
          <CanvasContextMenu graph="main" request={{ target: { kind: 'port', port: port0 }, anchor: at }} actions={actions()} onClose={() => {}} />
        </ThemeProvider>,
      );
      const texts = items(screen.getByRole('menu'));
      expect(texts).toContain('Edit name & description…');
      expect(texts).not.toContain('Add to node type defaults');
      r.unmount();
    }
  });

  it('the port a drop on + just created (even a defined one: a subgraph’s mirrored port) offers Edit name & description…', () => {
    const other: GraphDoc = { description: '', nodes: [gnode('gi', 'graph-input', { inputs: [], outputs: [port('extra')] })] };
    seedStore({ main: { description: '', nodes: [gnode('sub', 'subgraph', { graph: 'other', inputs: [port('extra')], outputs: [] })] }, other });
    const ui = createEditorUiStore();
    const request: MenuRequest = { target: { kind: 'port', port: { node: 'sub', side: 'input', index: 0 } }, anchor: at };
    const view = (
      <ThemeProvider theme={createAppTheme('dark')}>
        <GraphEditorContext.Provider value={{ graph: 'main', ui, focusCanvas: () => {} }}>
          <CanvasContextMenu graph="main" request={request} actions={actions()} onClose={() => {}} />
        </GraphEditorContext.Provider>
      </ThemeProvider>
    );
    const r = render(view);
    expect(items(screen.getByRole('menu'))).toContain('Rename…'); // defined, not fresh
    r.unmount();
    ui.setState({ freshPort: { node: 'sub', side: 'input', index: 0 } });
    render(view);
    const texts = items(screen.getByRole('menu'));
    expect(texts).toContain('Edit name & description…');
    expect(texts).not.toContain('Rename…');
    expect(texts).not.toContain('Add to node type defaults');
  });

  it('a menu for a node that no longer exists does not open', () => {
    setup({ target: { kind: 'node', nodeId: 'ghost' }, anchor: at });
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('port menu with several wires', () => {
    let g = graph();
    g = connect(g, { node: 'a', index: 0 }, { node: 'x', index: 0 });
    seedStore({ main: { ...g, nodes: [...g.nodes] } });
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <CanvasContextMenu graph="main" request={{ target: { kind: 'port', port: { node: 'a', side: 'output', index: 0 } }, anchor: at }} actions={actions()} onClose={() => {}} />
      </ThemeProvider>,
    );
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Disconnect 2 wires' })).toBeInTheDocument();
  });
});

describe('node menu: attachments (M3, spec §12)', () => {
  const photo = att('photo', 'image/png');
  const kick = att('kick', 'audio/wav', { role: 'embed' });
  const notes = att('notes', 'text/plain');

  function setupWith(attachments: ReturnType<typeof att>[], commands: string[] = []) {
    seedStore({ main: { description: '', nodes: [gnode('a', 'ui/slider', { attachments }), gnode('b')] } });
    const offs = commands.map((id) => registerCommand({ id, title: id, category: 'Attachments', run: () => {} }));
    const a = actions();
    const utils = render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <CanvasContextMenu graph="main" request={{ target: { kind: 'node', nodeId: 'a' }, anchor: at }} actions={a} onClose={() => {}} />
      </ThemeProvider>,
    );
    return { ...utils, a, offs, user: userEvent.setup() };
  }

  it('hides Attach file… / Sketch… / Record audio… / Take photo… while their commands are not registered', () => {
    setupWith([]);
    const texts = items(screen.getByRole('menu')).join('|');
    for (const t of ['Attach file…', 'Sketch…', 'Record audio…', 'Take photo…', 'Open attachment']) expect(texts).not.toContain(t);
  });

  it('delegates Attach file… / Sketch… / Record audio… / Take photo… to the registered commands, for this node', async () => {
    const { a, user } = setupWith([], ['attachments.attachFile', 'attachments.sketch', 'attachments.recordAudio', 'attachments.takePhoto']);
    const menu = screen.getByRole('menu');
    expect(items(menu).join('|')).toMatch(/Attach file….*Sketch….*Record audio….*Take photo…/);
    await user.click(within(menu).getByRole('menuitem', { name: 'Sketch…' }));
    expect(a.runAttachmentCommand).toHaveBeenCalledWith('attachments.sketch', 'a');
  });

  it('one attachment: "Open <name>" opens it', async () => {
    const { a, user } = setupWith([photo]);
    await user.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Open “photo”' }));
    expect(a.openAttachment).toHaveBeenCalledWith('a', 'photo');
  });

  it('several: an "Open attachment" submenu lists them (click, or ArrowRight from the keyboard)', async () => {
    const { a, user } = setupWith([photo, kick, notes]);
    const parent = within(screen.getByRole('menu', { name: 'Node a' })).getByRole('menuitem', { name: 'Open attachment' });
    expect(parent).toHaveAttribute('aria-haspopup', 'menu');
    await user.click(parent);
    const sub = await screen.findByRole('menu', { name: 'Open attachment' });
    expect(items(sub)).toEqual(['photoreference', 'kickembed', 'notesreference']);
    await user.keyboard('{Escape}');
    await vi.waitFor(() => expect(screen.queryByRole('menu', { name: 'Open attachment' })).toBeNull());
    act(() => parent.focus());
    await user.keyboard('{ArrowRight}');
    const again = await screen.findByRole('menu', { name: 'Open attachment' });
    await user.click(within(again).getByRole('menuitem', { name: /kick/ }));
    expect(a.openAttachment).toHaveBeenCalledWith('a', 'kick');
  });

  // ---- finish (M3): "Draw over it…" for pictures (not sketches, not missing files)
  it('one picture: "Draw over “photo”…" opens the sketch pad with it; sketches and other files get none', async () => {
    const idea = { ...att('idea', 'image/png'), file: 'assets/0123456789abcdef-idea.sketch.png' };
    const { a, user } = setupWith([photo, idea, kick]);
    const menu = screen.getByRole('menu', { name: 'Node a' });
    expect(items(menu).filter((t) => t.startsWith('Draw over'))).toEqual(['Draw over “photo”…']);
    await user.click(within(menu).getByRole('menuitem', { name: 'Draw over “photo”…' }));
    expect(a.drawOver).toHaveBeenCalledWith('a', 'photo');
  });

  it('several pictures: a "Draw over a picture" submenu; a picture whose file is missing is left out', async () => {
    const shot = att('shot', 'image/jpeg');
    const gone = att('gone', 'image/png');
    const { a, user } = setupWith([photo, shot, gone]);
    act(() => useStore.setState({ assets: Object.fromEntries([photo, shot].map((x) => [x.file, { file: x.file, size: 1, mime: x.mime ?? 'image/png', sha256: 'x' }])) }));
    const parent = within(screen.getByRole('menu', { name: 'Node a' })).getByRole('menuitem', { name: 'Draw over a picture' });
    await user.click(parent);
    const sub = await screen.findByRole('menu', { name: 'Draw over a picture' });
    expect(items(sub)).toEqual(['photo', 'shot']);
    await user.click(within(sub).getByRole('menuitem', { name: 'shot' }));
    expect(a.drawOver).toHaveBeenCalledWith('a', 'shot');
  });

  it('no pictures, or only sketches: no draw-over item', () => {
    setupWith([kick, notes]);
    expect(items(screen.getByRole('menu')).some((t) => t.startsWith('Draw over'))).toBe(false);
  });

  it('several selected nodes: the attachment items act on the clicked node only', async () => {
    seedStore({ main: { description: '', nodes: [gnode('a', 'ui/slider', { attachments: [photo] }), gnode('b')] } });
    useStore.getState().setSelection({ graph: 'main', nodes: ['a', 'b'], edges: [] });
    registerCommand({ id: 'attachments.attachFile', title: 'x', category: 'Attachments', run: () => {} });
    const a = actions();
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <CanvasContextMenu graph="main" request={{ target: { kind: 'node', nodeId: 'a' }, anchor: at }} actions={a} onClose={() => {}} />
      </ThemeProvider>,
    );
    await userEvent.setup().click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Attach file…' }));
    expect(a.runAttachmentCommand).toHaveBeenCalledWith('attachments.attachFile', 'a');
  });
});
