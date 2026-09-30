import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { connect, graphInterface, type GraphDoc } from '../../../shared';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { makeGraph, makeNode } from '../../test/fixtures';
import { Inspector } from '../Inspector';
import { answerDialog, docOf, openDialogs, renderWithTheme, resetAll, seed, toasts } from './testUtils';

const voice = (): GraphDoc =>
  makeGraph([
    makeNode('f', 'graph-input', { outputs: [{ name: 'freq', connection: [] }] }),
    makeNode('g', 'graph-input', { outputs: [{ name: 'gate', connection: [] }] }),
    makeNode('s', 'graph-output', { inputs: [{ name: 'signal', connection: [] }] }),
  ]);

function main(subgraph: Partial<Parameters<typeof makeNode>[2]> = {}): GraphDoc {
  let g = makeGraph([
    makeNode('kb', 'ui/keyboard', { outputs: [{ name: 'note', connection: [] }] }),
    makeNode('v1', 'subgraph', { graph: 'synth/voice', inputs: [{ name: 'freq', connection: [] }, { name: 'old', connection: [] }], outputs: [], ...subgraph }),
  ]);
  g = connect(g, { node: 'kb', index: 0 }, { node: 'v1', index: 0 });
  return g;
}

function show(g: GraphDoc = main(), extra: Record<string, GraphDoc> = {}) {
  const openGraph = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
  seed({
    graphs: { main: g, 'synth/voice': voice(), 'synth/filter': makeGraph(), fx: makeGraph(), ...extra },
    activeGraph: 'main',
    selection: { graph: 'main', nodes: ['v1'] },
  });
  renderWithTheme(<Inspector />);
  return { openGraph };
}
const v1 = () => docOf('main').nodes.find((n) => n.id === 'v1')!;
const region = () => screen.getByRole('region', { name: 'Subgraph' });
const combo = () => within(region()).getByRole('combobox', { name: 'Target graph' });

beforeEach(() => resetAll());
afterEach(() => vi.restoreAllMocks());

describe('target graph select', () => {
  it('lists every other graph grouped by folder, plus "New graph…"', async () => {
    const user = userEvent.setup();
    show();
    expect(combo()).toHaveTextContent('synth/voice');
    await user.click(combo());
    const listbox = await screen.findByRole('listbox');
    // folder headers are shown but are not options; options are named with the full graph name
    const all = within(listbox).getAllByRole('option');
    expect(all.map((o) => o.textContent)).toEqual(['fx', 'filter', 'voice', 'New graph…']);
    expect(all.map((o) => o.getAttribute('data-value'))).toEqual(['fx', 'synth/filter', 'synth/voice', '\u0000new']);
    expect(within(listbox).getByRole('option', { name: 'synth/voice' })).toHaveAttribute('aria-selected', 'true');
    const header = within(listbox).getByText('synth/');
    expect(header).toHaveAttribute('role', 'presentation');
    expect(header).not.toHaveAttribute('tabindex');
    expect(within(listbox).queryByRole('option', { name: 'main' })).toBeNull();
  });

  it('folder headers can’t be chosen, by mouse or keyboard', async () => {
    const user = userEvent.setup();
    show();
    await user.click(combo());
    const listbox = await screen.findByRole('listbox');
    await user.click(within(listbox).getByText('synth/'));
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    expect(v1().graph).toBe('synth/voice');
    // from "fx" the arrow key goes straight to the first graph of the folder
    within(listbox).getByRole('option', { name: 'fx' }).focus();
    await user.keyboard('{ArrowDown}');
    expect(document.activeElement).toHaveAccessibleName('synth/filter');
    await user.keyboard('{Enter}');
    expect(v1().graph).toBe('synth/filter');
  });

  it('choosing a graph points the node at it and mirrors its interface (one undo step)', async () => {
    const user = userEvent.setup();
    show(main({ graph: undefined, inputs: [], outputs: [] }), { 'lib/pad': voice() });
    expect(combo()).toHaveTextContent('Choose a graph…');
    await user.click(combo());
    await user.click(await screen.findByRole('option', { name: 'lib/pad' }));
    expect(v1().graph).toBe('lib/pad');
    expect(v1().inputs.map((p) => p.name)).toEqual(['freq', 'gate']);
    expect(v1().outputs.map((p) => p.name)).toEqual(['signal']);
    expect(useStore.getState().graphs.main.past).toHaveLength(1);
  });

  it('switching targets keeps wires on ports whose names survive', async () => {
    const user = userEvent.setup();
    show(main(), { 'lib/pad': voice() });
    await user.click(combo());
    await user.click(await screen.findByRole('option', { name: 'lib/pad' }));
    expect(v1().inputs[0]).toEqual({ name: 'freq', connection: ['kb.note'] });
  });

  it('shows the target interface and opens the target graph', async () => {
    const user = userEvent.setup();
    const { openGraph } = show();
    expect(within(region()).getByTestId('subgraph-interface')).toHaveTextContent('In: freq, gate · Out: signal');
    await user.click(within(region()).getByRole('button', { name: 'Open graph' }));
    expect(openGraph).toHaveBeenCalledWith('synth/voice');
  });

  it('explains an empty target and disables "Open graph"', () => {
    show(main({ graph: undefined }));
    expect(within(region()).getByText(/Pick the graph this node runs/)).toBeInTheDocument();
    expect(within(region()).getByRole('button', { name: 'Open graph' })).toBeDisabled();
  });

  it('flags a missing target (kept selectable as "(missing)")', async () => {
    const user = userEvent.setup();
    show(main({ graph: 'gone/away' }));
    expect(within(region()).getByText(/There is no graph named/)).toBeInTheDocument();
    expect(within(region()).getByRole('button', { name: 'Open graph' })).toBeDisabled();
    await user.click(combo());
    expect(await screen.findByRole('option', { name: 'gone/away (missing)' })).toBeInTheDocument();
  });

  it('flags a node that calls its own graph (listed as "this graph", not as missing)', async () => {
    const user = userEvent.setup();
    show(main({ graph: 'main' }));
    expect(within(region()).getByText(/can’t contain itself/)).toBeInTheDocument();
    await user.click(combo());
    expect(await screen.findByRole('option', { name: 'main (this graph)' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /missing/ })).toBeNull();
  });

  it('says so when there is no other graph', async () => {
    const user = userEvent.setup();
    vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    seed({ graphs: { main: main({ graph: undefined }) }, activeGraph: 'main', selection: { graph: 'main', nodes: ['v1'] } });
    renderWithTheme(<Inspector />);
    await user.click(combo());
    expect(await screen.findByText('No other graphs yet')).toBeInTheDocument();
  });
});

describe('port mismatch', () => {
  it('warns with the missing / extra ports and syncs them', async () => {
    const user = userEvent.setup();
    show();
    const warning = within(region()).getByTestId('subgraph-mismatch');
    expect(warning).toHaveTextContent('missing gate, signal; extra old.');
    // the header does not repeat the validator's version of this warning
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    expect(screen.queryByRole('list', { name: 'Problems of this node' })).toBeNull();
    await user.click(within(warning).getByRole('button', { name: 'Sync ports' }));
    expect(v1().inputs).toEqual([
      { name: 'freq', connection: ['kb.note'] },
      { name: 'gate', connection: [] },
    ]);
    expect(v1().outputs).toEqual([{ name: 'signal', connection: [] }]);
    expect(within(region()).queryByTestId('subgraph-mismatch')).toBeNull();
  });

  it('reports a pure reorder', () => {
    show(main({ inputs: [{ name: 'gate', connection: [] }, { name: 'freq', connection: [] }], outputs: [{ name: 'signal', connection: [] }] }));
    expect(within(region()).getByTestId('subgraph-mismatch')).toHaveTextContent('(different order)');
  });

  it('no warning when the ports match', () => {
    const iface = graphInterface(voice());
    show(main({ inputs: iface.inputs.map((p) => ({ name: p.name, connection: [] })), outputs: iface.outputs.map((p) => ({ name: p.name, connection: [] })) }));
    expect(within(region()).queryByTestId('subgraph-mismatch')).toBeNull();
  });
});

describe('New graph…', () => {
  it('asks for a name, creates the graph with an input and an output, points the node at it and opens it', async () => {
    const user = userEvent.setup();
    const { openGraph } = show(main({ graph: undefined, label: 'Lead voice', inputs: [], outputs: [] }));
    await user.click(combo());
    await user.click(await screen.findByRole('option', { name: 'New graph…' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    expect(openDialogs()[0].input?.default).toBe('Lead_voice');
    answerDialog('Create', '  graphs\\lib/lead.yml ');
    await waitFor(() => expect(openGraph).toHaveBeenCalledWith('graphs/lib/lead'));
    const created = docOf('graphs/lib/lead');
    expect(created.nodes.map((n) => n.type)).toEqual(['graph-input', 'graph-output']);
    expect(useStore.getState().graphs['graphs/lib/lead'].dirty).toBe(true);
    expect(v1().graph).toBe('graphs/lib/lead');
    expect(v1().inputs.map((p) => p.name)).toEqual(['in']);
    expect(v1().outputs.map((p) => p.name)).toEqual(['out']);
  });

  it('suggests a name in the current graph folder', async () => {
    const user = userEvent.setup();
    vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    seed({ graphs: { 'songs/intro': main({ graph: undefined }), 'songs/v1': makeGraph() }, activeGraph: 'songs/intro', selection: { graph: 'songs/intro', nodes: ['v1'] } });
    renderWithTheme(<Inspector />);
    await user.click(combo());
    await user.click(await screen.findByRole('option', { name: 'New graph…' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    expect(openDialogs()[0].input?.default).toBe('songs/v12');
    answerDialog('Cancel');
  });

  it('cancel / empty name change nothing', async () => {
    const user = userEvent.setup();
    const { openGraph } = show();
    const before = Object.keys(useStore.getState().graphs);
    await user.click(combo());
    await user.click(await screen.findByRole('option', { name: 'New graph…' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    answerDialog('Cancel');
    await user.click(combo());
    await user.click(await screen.findByRole('option', { name: 'New graph…' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    answerDialog('Create', '   ');
    await act(async () => {});
    expect(Object.keys(useStore.getState().graphs)).toEqual(before);
    expect(openGraph).not.toHaveBeenCalled();
    expect(v1().graph).toBe('synth/voice');
  });

  it('asks again, saying why, for an existing or invalid name — then creates the valid one', async () => {
    const user = userEvent.setup();
    const { openGraph } = show();
    await user.click(combo());
    await user.click(await screen.findByRole('option', { name: 'New graph…' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    answerDialog('Create', 'fx');
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    expect(openDialogs()[0].markdown).toMatch(/already exists/);
    expect(openDialogs()[0].input?.default).toBe('fx');
    answerDialog('Create', 'bad name!');
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    expect(openDialogs()[0].markdown).toMatch(/not a valid graph name/);
    // names / folders that differ only in letter case (one file on macOS / Windows)
    answerDialog('Create', 'FX');
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    expect(openDialogs()[0].markdown).toMatch(/“fx” already exists \(names are not case-sensitive\)/);
    answerDialog('Create', 'Synth/pad');
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    expect(openDialogs()[0].markdown).toMatch(/folder “Synth” differs only in letter case from “synth”/);
    // names Windows cannot store (spec §10)
    answerDialog('Create', 'lib/nul');
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    expect(openDialogs()[0].markdown).toMatch(/“nul” is a reserved device name on Windows — pick another name/);
    expect(v1().graph).toBe('synth/voice');
    answerDialog('Create', 'lib/lead');
    await waitFor(() => expect(openGraph).toHaveBeenCalledWith('lib/lead'));
    expect(v1().graph).toBe('lib/lead');
    expect(toasts()).toHaveLength(0);
  });

  it('a name that is the current graph is refused too', async () => {
    const user = userEvent.setup();
    show();
    await user.click(combo());
    await user.click(await screen.findByRole('option', { name: 'New graph…' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    answerDialog('Create', 'main');
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    expect(openDialogs()[0].markdown).toMatch(/already exists/);
    answerDialog('Cancel');
    await act(async () => {});
    expect(v1().graph).toBe('synth/voice');
  });
});
