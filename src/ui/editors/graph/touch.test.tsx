/** The graph by touch (spec §7.3): modes, taps, the bar below the canvas and the sheets. Real gestures: e2e/graph-touch.spec.ts. */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { connect, type GraphDoc } from '../../../shared';
import { useStore } from '../../state/store';
import { resetViewForTests, useView } from '../../state/view';
import { createAppTheme } from '../../theme';
import { resetGraphEditorsForTests } from './commands';
import { edgesOf } from './convert';
import { GraphEditor } from './GraphEditor';
import { docNow, gnode, port, resetStore, seedStore } from './test-utils';

function base(): GraphDoc {
  let g: GraphDoc = {
    description: '',
    nodes: [
      gnode('s1', 'ui/slider', { action: 'Loudness' }),
      gnode('s2', 'ui/slider', { position: { x: 0, y: 200 } }),
      gnode('sub', 'subgraph', { graph: 'other', inputs: [], outputs: [], position: { x: 0, y: 400 } }),
      gnode('app', 'output', { inputs: [port('content'), port('title')], outputs: [], position: { x: 400, y: 0 } }),
    ],
  };
  g = connect(g, { node: 's1', index: 1 }, { node: 'app', index: 0 });
  return g;
}

const canvas = () => screen.getByTestId('graph-canvas');
const nodeEl = (id: string) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;
const press = (el: Element, pointerType: string) => {
  fireEvent.pointerDown(el, { pointerType, button: 0 });
  fireEvent.pointerUp(el, { pointerType, button: 0 });
};
const tap = (el: Element) => {
  press(el, 'touch');
  fireEvent.click(el);
};
const bar = () => screen.findByRole('toolbar', { name: 'Graph actions' });
const selected = () => useStore.getState().selection.nodes;
const past = () => useStore.getState().graphs.main.past.length;
const wires = () => edgesOf(docNow()).map((e) => `${e.source.node}:${e.source.index}>${e.target.node}:${e.target.index}`);

async function renderEditor() {
  const user = userEvent.setup();
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <div style={{ width: 1000, height: 700 }}>
        <GraphEditor name="main" />
      </div>
    </ThemeProvider>,
  );
  await act(async () => new Promise((r) => setTimeout(r, 30)));
  return user;
}

beforeEach(() => {
  resetGraphEditorsForTests();
  resetViewForTests();
  seedStore({ main: base(), other: { description: '', nodes: [] } });
  useStore.getState().setActiveGraph('main');
});
afterEach(() => {
  cleanup();
  resetGraphEditorsForTests();
  resetViewForTests();
  resetStore();
});

describe('when the graph is used by touch', () => {
  it('a mouse changes nothing: no bar, every node can be dragged', async () => {
    await renderEditor();
    press(canvas(), 'mouse');
    await act(async () => new Promise((r) => setTimeout(r, 350)));
    expect(screen.queryByTestId('touch-bar')).toBeNull();
    expect(canvas()).not.toHaveAttribute('data-touch');
    expect(nodeEl('s1')).toHaveClass('draggable');
  });

  it('a finger makes unselected nodes stay put at once, and brings the bar after its release; a mouse press ends it', async () => {
    await renderEditor();
    fireEvent.pointerDown(canvas(), { pointerType: 'touch', button: 0 });
    expect(nodeEl('s1')).not.toHaveClass('draggable');
    await act(async () => new Promise((r) => setTimeout(r, 400)));
    expect(screen.queryByTestId('touch-bar')).toBeNull();
    fireEvent.pointerUp(canvas(), { pointerType: 'touch', button: 0 });
    await bar();
    expect(document.querySelector('.react-flow__minimap')).toBeNull();
    press(canvas(), 'mouse');
    expect(nodeEl('s1')).toHaveClass('draggable');
    expect(document.querySelector('.react-flow__minimap')).not.toBeNull();
    await waitFor(() => expect(screen.queryByTestId('touch-bar')).toBeNull());
  });

  it('the phone form is always by touch; its own bars replace the toolbar, and there is no minimap', async () => {
    act(() => useView.setState({ form: 'phone' }));
    await renderEditor();
    expect(screen.getByTestId('touch-bar')).toBeInTheDocument();
    expect(screen.queryByRole('toolbar', { name: 'Graph main' })).toBeNull();
    expect(document.querySelector('.react-flow__minimap')).toBeNull();
    press(canvas(), 'mouse');
    expect(canvas()).toHaveAttribute('data-touch');
  });
});

describe('taps', () => {
  it('select one node, which can then be dragged; the empty canvas clears', async () => {
    await renderEditor();
    tap(nodeEl('s1'));
    expect(selected()).toEqual(['s1']);
    expect(nodeEl('s1')).toHaveClass('draggable');
    tap(nodeEl('s2'));
    expect(selected()).toEqual(['s2']);
    expect(nodeEl('s1')).not.toHaveClass('draggable');
    tap(document.querySelector('.react-flow__pane')!);
    expect(selected()).toEqual([]);
  });

  it('one of several selected nodes becomes the only one', async () => {
    await renderEditor();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1', 's2'], edges: [] }));
    tap(nodeEl('s1'));
    expect(selected()).toEqual(['s1']);
  });

  it('on a port open Connect from that port', async () => {
    await renderEditor();
    tap(nodeEl('s1'));
    tap(nodeEl('s1').querySelector('[data-handleid="in:1"]')!);
    const sheet = await screen.findByRole('dialog', { name: 'Connect' });
    expect(within(sheet).getByRole('button', { name: 'max' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('twice on a node edit its action in the Inspector, not on the canvas', async () => {
    await renderEditor();
    tap(nodeEl('s1'));
    fireEvent.doubleClick(nodeEl('s1').querySelector('.hlg-node__action')!);
    const sheet = await screen.findByRole('dialog', { name: 'Inspector' });
    await waitFor(() => expect(within(sheet).getByDisplayValue('Loudness')).toHaveFocus());
    expect(document.querySelector('.hlg-node__editor')).toBeNull();
  });

  it('a long press opens the menu of what is under the finger, not of the selection; the menu key that of the selection', async () => {
    const user = await renderEditor();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1'], edges: [] }));
    press(nodeEl('app'), 'touch');
    fireEvent.contextMenu(nodeEl('app'), { clientX: 10, clientY: 10 });
    const menu = await screen.findByRole('menu', { name: 'Node app' });
    expect(within(menu).queryByText('F2')).toBeNull();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1'], edges: [] }));
    fireEvent.keyDown(canvas(), { key: 'ContextMenu' });
    fireEvent.contextMenu(canvas());
    expect(await screen.findByRole('menu', { name: 'Node s1' })).toBeInTheDocument();
  });

  it('on + add a port and show it in the Inspector', async () => {
    await renderEditor();
    tap(nodeEl('s1'));
    tap(nodeEl('s1').querySelector('[data-handleid="in:+"]')!);
    expect(docNow().nodes[0].inputs).toHaveLength(3);
    expect(document.querySelector('.hlg-port-editor')).toBeNull();
    expect(await screen.findByRole('dialog', { name: 'Inspector' })).toBeInTheDocument();
    expect(past()).toBe(1);
  });
});

describe('the bar', () => {
  const names = async () => within(await bar()).getAllByRole('button').map((b) => b.textContent);
  it('has the actions of the selection', async () => {
    await renderEditor();
    tap(document.querySelector('.react-flow__pane')!);
    expect(await names()).toEqual(['Add', 'Undo', 'Redo', 'Fit']);
    tap(nodeEl('s1'));
    expect(await names()).toEqual(['Edit', 'Connect', 'Ask', 'More']);
    tap(nodeEl('sub'));
    expect(await names()).toEqual(['Edit', 'Connect', 'Ask', 'Open', 'More']);
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1', 's2'], edges: [] }));
    expect(await bar()).toHaveTextContent('2 selected');
    expect(await names()).toEqual(['Delete', 'Clear']);
  });

  it('names a selected wire and deletes it', async () => {
    const user = await renderEditor();
    press(canvas(), 'touch');
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: [], edges: [edgesOf(docNow())[0].id] }));
    expect(await bar()).toHaveTextContent('s1.element → app.content');
    await user.click(screen.getByRole('button', { name: 'Delete wire' }));
    expect(wires()).toEqual([]);
    expect(past()).toBe(1);
  });

  it('Add opens the Library; a tap on a row adds it, selects it and closes the sheet', async () => {
    const user = await renderEditor();
    press(canvas(), 'touch');
    await user.click(within(await bar()).getByRole('button', { name: 'Add node' }));
    const sheet = await screen.findByRole('dialog', { name: 'Library' });
    await user.click(within(sheet).getByRole('treeitem', { name: /^ui\/button/ }));
    expect(docNow().nodes).toHaveLength(5);
    expect(selected()).toEqual([docNow().nodes[4].id]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('More opens the node menu', async () => {
    const user = await renderEditor();
    tap(nodeEl('s1'));
    await user.click(within(await bar()).getByRole('button', { name: 'More for s1' }));
    expect(await screen.findByRole('menu', { name: 'Node s1' })).toBeInTheDocument();
  });
});

describe('the Connect sheet', () => {
  async function open(node: string) {
    const user = await renderEditor();
    tap(nodeEl(node));
    await user.click(within(await bar()).getByRole('button', { name: 'Connect' }));
    return { user, sheet: await screen.findByRole('dialog', { name: 'Connect' }) };
  }
  const row = (sheet: HTMLElement, node: string, name: string) => within(within(sheet).getByRole('group', { name: node })).getByRole('button', { name });

  it('wires with a tap and takes the wire away with the next, one undo step each', async () => {
    const { user, sheet } = await open('s1');
    expect(sheet).toHaveTextContent('Connect s1');
    await user.click(row(sheet, 'app', 'title'));
    expect(wires()).toContain('s1:0>app:1');
    expect(row(sheet, 'app', 'title')).toHaveAttribute('aria-pressed', 'true');
    expect(past()).toBe(1);
    await user.click(row(sheet, 'app', 'title'));
    expect(wires()).toEqual(['s1:1>app:0']);
    expect(past()).toBe(2);
  });

  it('from an input the wire goes the right way round', async () => {
    const { user, sheet } = await open('s2');
    await user.click(row(sheet, 'Inputs', 'min'));
    expect(sheet).toHaveTextContent('Comes from');
    await user.click(row(sheet, 's1', 'value'));
    expect(wires()).toContain('s1:0>s2:0');
  });

  it('a new port on the other node keeps the sheet on this one', async () => {
    const { user, sheet } = await open('s1');
    await user.click(row(sheet, 's2', 'New input on s2'));
    expect(docNow().nodes[1].inputs).toHaveLength(3);
    expect(wires()).toContain('s1:0>s2:2');
    expect(past()).toBe(1);
    expect(selected()).toEqual(['s1']);
    expect(row(sheet, 's2', 'value')).toHaveAttribute('aria-pressed', 'true');
  });

  it('closes when the node goes away', async () => {
    await open('s1');
    act(() => useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.filter((n) => n.id !== 's1') })));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(useView.getState().sheet).toBeNull();
  });
});

it('a sheet is not open any more when its graph comes back', async () => {
  await renderEditor();
  act(() => useView.getState().openSheet('inspector'));
  expect(await screen.findByRole('dialog', { name: 'Inspector' })).toBeInTheDocument();
  act(() => useStore.getState().setActiveGraph('other'));
  expect(useView.getState().sheet).toBeNull();
});
