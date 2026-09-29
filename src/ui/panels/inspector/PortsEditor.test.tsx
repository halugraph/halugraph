import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { addPort, connect, renamePort, type GraphDoc } from '../../../shared';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { makeGraph, makeNode, makeNodeType } from '../../test/fixtures';
import { Inspector } from '../Inspector';
import { answerDialog, docOf, openDialogs, renderWithTheme, resetAll, seed } from './testUtils';

function patch(): GraphDoc {
  let g = makeGraph([
    makeNode('slider1', 'ui/slider', { outputs: [{ name: 'value', connection: [] }, { name: 'element', connection: [] }] }),
    makeNode('osc1', 'audio/oscillator', {
      inputs: [
        { name: 'frequency', connection: [], extra: { type: 'number' } },
        { name: '', connection: [] },
        { name: 'detune', connection: [] },
      ],
      outputs: [{ name: 'signal', connection: [] }],
    }),
    makeNode('dac1', 'audio/dac', { inputs: [{ name: 'left', connection: [] }, { name: 'right', connection: [] }] }),
  ]);
  g = connect(g, { node: 'slider1', index: 0 }, { node: 'osc1', index: 0 });
  g = connect(g, { node: 'slider1', index: 0 }, { node: 'osc1', index: 1 });
  g = connect(g, { node: 'osc1', index: 0 }, { node: 'dac1', index: 0 });
  g = connect(g, { node: 'osc1', index: 0 }, { node: 'dac1', index: 1 });
  return g;
}

function show(nodeId = 'osc1', graph = patch()) {
  seed({
    graphs: { main: graph },
    // every port of osc1 is declared (a defined port each): one group, moves across all of them
    nodeTypes: { 'audio/oscillator': makeNodeType({ inputs: [{ name: 'frequency', description: 'Hz, default 440' }, { name: '' }, { name: 'detune' }], outputs: [{ name: 'signal' }] }) },
    activeGraph: 'main',
    selection: { graph: 'main', nodes: [nodeId] },
  });
  return renderWithTheme(<Inspector />);
}
const node = (id: string) => docOf('main').nodes.find((n) => n.id === id)!;
const inputs = () => screen.getByRole('region', { name: 'Inputs' });
const outputs = () => screen.getByRole('region', { name: 'Outputs' });

beforeEach(() => resetAll());
afterEach(() => vi.restoreAllMocks());

describe('listing', () => {
  it('lists ports with counts, names, unnamed placeholders and type descriptions', () => {
    show();
    expect(within(inputs()).getByLabelText('3')).toBeInTheDocument();
    expect(within(inputs()).getByLabelText('Input 0 name')).toHaveValue('frequency');
    expect(within(inputs()).getByLabelText('Input 1 name')).toHaveValue('');
    expect(within(inputs()).getByLabelText('Input 1 name')).toHaveAttribute('placeholder', '(unnamed #1)');
    // the type's description is the placeholder of the port's own description field
    expect(within(inputs()).getByLabelText('Input 0 description')).toHaveAttribute('placeholder', 'Hz, default 440');
    expect(within(outputs()).getByLabelText('Output 0 name')).toHaveValue('signal');
  });

  it('shows wires as chips with direction', () => {
    show();
    expect(within(screen.getByTestId('port-input-0')).getByText('← slider1.value')).toBeInTheDocument();
    const out = within(screen.getByTestId('port-output-0'));
    expect(out.getByText('→ dac1.left')).toBeInTheDocument();
    expect(out.getByText('→ dac1.right')).toBeInTheDocument();
    // the × icon is hidden from assistive tech: the chip announces its Delete key instead
    expect(out.getByRole('button', { name: 'Wired to dac1.left — show in graph' })).toHaveAttribute('aria-keyshortcuts', 'Delete Backspace');
    // the unnamed port of osc1 is referenced by index from the slider
    show('slider1');
    expect(screen.getAllByText('→ osc1.#1').length).toBeGreaterThan(0);
  });

  it("prefers the port's own description over the type's", () => {
    show('osc1', makeGraph([makeNode('osc1', 'audio/oscillator', { inputs: [{ name: 'frequency', connection: [], description: 'Pitch from the keyboard' }] })]));
    expect(within(inputs()).getByLabelText('Input 0 description')).toHaveValue('Pitch from the keyboard');
  });

  it('shows an empty state per side', () => {
    show('n', makeGraph([makeNode('n', 'ui/button')]));
    expect(within(inputs()).getByText(/No inputs — add one with \+/)).toBeInTheDocument();
    expect(within(outputs()).getByText(/No outputs/)).toBeInTheDocument();
  });

  it('marks dangling links', () => {
    show('n', makeGraph([makeNode('n', 'ui/button', { outputs: [{ name: 'o', connection: ['ghost.in'] }] })]));
    expect(screen.getByRole('button', { name: 'Dangling link ghost.in' })).toHaveAttribute('aria-keyshortcuts', 'Delete Backspace');
  });

  it('removes a dangling link with its × (one undo step), keeping real wires and Port.extra', async () => {
    const user = userEvent.setup();
    const g = patch();
    const withGhost: GraphDoc = {
      ...g,
      nodes: g.nodes.map((n) => (n.id === 'osc1' ? { ...n, inputs: n.inputs.map((p, i) => (i === 0 ? { ...p, connection: [...p.connection, 'ghost.x'] } : p)) } : n)),
    };
    show('osc1', withGhost);
    const row = within(screen.getByTestId('port-input-0'));
    await user.click(row.getByLabelText('Remove dangling link ghost.x'));
    expect(node('osc1').inputs[0]).toEqual({ name: 'frequency', connection: ['slider1.value'], extra: { type: 'number' } });
    expect(row.queryByLabelText('Dangling link ghost.x')).toBeNull();
    expect(useStore.getState().graphs.main.past).toHaveLength(1);
    act(() => useStore.getState().undo('main'));
    expect(node('osc1').inputs[0].connection).toEqual(['slider1.value', 'ghost.x']);
    // keyboard: Delete on the focused chip
    const chip = within(screen.getByTestId('port-input-0')).getByRole('button', { name: 'Dangling link ghost.x' });
    chip.focus();
    fireEvent.keyDown(chip, { key: 'Delete' });
    fireEvent.keyUp(chip, { key: 'Delete' });
    expect(node('osc1').inputs[0].connection).toEqual(['slider1.value']);
  });

  it('fills the port dot only for real wires (a dangling link is not a wire)', () => {
    const first = show('n', makeGraph([makeNode('n', 'ui/button', { outputs: [{ name: 'o', connection: ['ghost.in'] }, { name: 'p', connection: [] }] })]));
    expect(within(screen.getByTestId('port-output-0')).getByTestId('port-dot')).toHaveAttribute('data-wired', 'false');
    first.unmount();
    show();
    expect(within(screen.getByTestId('port-input-0')).getByTestId('port-dot')).toHaveAttribute('data-wired', 'true');
    expect(within(screen.getByTestId('port-input-2')).getByTestId('port-dot')).toHaveAttribute('data-wired', 'false');
  });

  it('chip click reveals the peer; its delete disconnects exactly that wire', async () => {
    const user = userEvent.setup();
    const reveal = vi.spyOn(workbench, 'revealNode').mockImplementation(() => {});
    show();
    await user.click(screen.getByRole('button', { name: /Wired to dac1.right/ }));
    expect(reveal).toHaveBeenCalledWith('main', 'dac1');
    await user.click(screen.getByLabelText('Disconnect dac1.left'));
    expect(node('osc1').outputs[0].connection).toEqual(['dac1.right']);
    expect(node('dac1').inputs[0].connection).toEqual([]);
    await user.click(within(screen.getByTestId('port-input-0')).getByLabelText('Disconnect slider1.value'));
    expect(node('osc1').inputs[0].connection).toEqual([]);
    expect(node('slider1').outputs[0].connection).toEqual(['osc1.#1']);
  });

  it('a focused chip disconnects with Delete', async () => {
    show();
    const chip = screen.getByRole('button', { name: /Wired to dac1.left/ });
    chip.focus();
    fireEvent.keyDown(chip, { key: 'Delete' });
    fireEvent.keyUp(chip, { key: 'Delete' });
    expect(node('osc1').outputs[0].connection).toEqual(['dac1.right']);
  });
});

describe('renaming', () => {
  it('renames on Enter; peers follow; extra keys are preserved', async () => {
    const user = userEvent.setup();
    show();
    const name = within(inputs()).getByLabelText('Input 0 name');
    await user.clear(name);
    await user.type(name, 'freq{Enter}');
    expect(node('osc1').inputs[0]).toEqual({ name: 'freq', connection: ['slider1.value'], extra: { type: 'number' } });
    expect(node('slider1').outputs[0].connection).toEqual(['osc1.freq', 'osc1.#1']);
  });

  it('allows unnamed ports (peers link by index)', async () => {
    const user = userEvent.setup();
    show();
    const name = within(inputs()).getByLabelText('Input 0 name');
    await user.clear(name);
    await user.keyboard('{Enter}');
    expect(node('osc1').inputs[0].name).toBe('');
    expect(node('slider1').outputs[0].connection).toEqual(['osc1.#0', 'osc1.#1']);
    expect(within(inputs()).getByLabelText('Input 0 name')).toHaveAttribute('placeholder', '(unnamed #0)');
  });

  it('refuses a duplicate name on the same side', async () => {
    const user = userEvent.setup();
    show();
    const name = within(inputs()).getByLabelText('Input 2 name');
    await user.clear(name);
    await user.type(name, 'frequency');
    expect(within(inputs()).getByText('Another input is already called “frequency”.')).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(node('osc1').inputs[2].name).toBe('detune');
    // same name on the other side is fine
    const out = within(outputs()).getByLabelText('Output 0 name');
    await user.clear(out);
    await user.type(out, 'frequency{Enter}');
    expect(node('osc1').outputs[0].name).toBe('frequency');
  });

  it('Escape reverts a draft', async () => {
    const user = userEvent.setup();
    show();
    const name = within(inputs()).getByLabelText('Input 2 name');
    await user.type(name, 'xyz{Escape}');
    expect(name).toHaveValue('detune');
    expect(node('osc1').inputs[2].name).toBe('detune');
  });
});

describe('structure', () => {
  it('adds a port with a free name and focuses it for typing', async () => {
    const user = userEvent.setup();
    show('n', makeGraph([makeNode('n', 'ui/button', { inputs: [{ name: 'in', connection: [] }] })]));
    await user.click(screen.getByRole('button', { name: 'Add input' }));
    expect(node('n').inputs.map((p) => p.name)).toEqual(['in', 'in1']);
    const added = within(inputs()).getByLabelText('Input 1 name') as HTMLInputElement;
    await waitFor(() => expect(added).toHaveFocus());
    expect([added.selectionStart, added.selectionEnd]).toEqual([0, 3]);
    await user.keyboard('gate{Enter}');
    expect(node('n').inputs.map((p) => p.name)).toEqual(['in', 'gate']);
    await user.click(screen.getByRole('button', { name: 'Add output' }));
    expect(node('n').outputs.map((p) => p.name)).toEqual(['out1']);
  });

  it('adding a port to a collapsed section opens it, so the new port can be named right away', async () => {
    const user = userEvent.setup();
    show('n', makeGraph([makeNode('n', 'ui/button', { inputs: [{ name: 'in', connection: [] }] })]));
    const toggle = within(inputs()).getByRole('button', { name: /Inputs/ });
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(screen.getByRole('button', { name: 'Add input' }));
    expect(node('n').inputs.map((p) => p.name)).toEqual(['in', 'in1']);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => expect(within(inputs()).getByLabelText('Input 1 name')).toHaveFocus());
  });

  it('removes an unwired port immediately', async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole('button', { name: 'Remove detune' }));
    expect(node('osc1').inputs.map((p) => p.name)).toEqual(['frequency', '']);
    expect(openDialogs()).toHaveLength(0);
  });

  it('asks before removing a wired port — Cancel keeps it', async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole('button', { name: 'Remove signal' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    const d = answerDialog('Cancel');
    expect(d.title).toBe('Remove output “signal”?');
    expect(d.markdown).toContain('`dac1.left`');
    expect(d.markdown).toContain('these 2 wires');
    await act(async () => {});
    expect(node('osc1').outputs).toHaveLength(1);
  });

  it('asks before removing a wired port — Remove disconnects and re-indexes peers', async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole('button', { name: 'Remove frequency' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    expect(answerDialog('Remove').markdown).toContain('this wire');
    await waitFor(() => expect(node('osc1').inputs.map((p) => p.name)).toEqual(['', 'detune']));
    // the slider's wire to the removed port is gone; its #1 link now points at #0
    expect(node('slider1').outputs[0].connection).toEqual(['osc1.#0']);
  });

  it('does not remove a different port when the ports changed while the dialog was open', async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole('button', { name: 'Remove signal' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    act(() => useStore.getState().updateGraph('main', (g) => renamePort(g, 'osc1', 'output', 0, 'renamed')));
    answerDialog('Remove');
    await act(async () => {});
    expect(node('osc1').outputs.map((p) => p.name)).toEqual(['renamed']);
  });

  it('moves ports up and down; the ends are disabled', async () => {
    const user = userEvent.setup();
    show();
    expect(screen.getByRole('button', { name: 'Move frequency up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move detune down' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Move frequency down' }));
    expect(node('osc1').inputs.map((p) => p.name)).toEqual(['', 'frequency', 'detune']);
    expect(node('slider1').outputs[0].connection).toEqual(['osc1.frequency', 'osc1.#0']);
    expect(node('osc1').inputs[1].extra).toEqual({ type: 'number' });
    await user.click(screen.getByRole('button', { name: 'Move detune up' }));
    expect(node('osc1').inputs.map((p) => p.name)).toEqual(['', 'detune', 'frequency']);
  });

  it('keyboard: focus follows the moved port, so Enter again moves it further (then flips at the end)', async () => {
    const user = userEvent.setup();
    show();
    screen.getByRole('button', { name: 'Move frequency down' }).focus();
    await user.keyboard('{Enter}');
    expect(node('osc1').inputs.map((p) => p.name)).toEqual(['', 'frequency', 'detune']);
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName('Move frequency down'));
    await user.keyboard('{Enter}');
    expect(node('osc1').inputs.map((p) => p.name)).toEqual(['', 'detune', 'frequency']);
    // at the bottom "down" is disabled: focus lands on the same port's "up"
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName('Move frequency up'));
    await user.keyboard('{Enter}');
    expect(node('osc1').inputs.map((p) => p.name)).toEqual(['', 'frequency', 'detune']);
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName('Move frequency up'));
  });

  it('keyboard: after removing a port, focus stays in the list (next port, else previous, else +)', async () => {
    const user = userEvent.setup();
    show('n', makeGraph([makeNode('n', 'ui/button', { inputs: [{ name: 'a', connection: [] }, { name: 'b', connection: [] }, { name: 'c', connection: [] }] })]));
    screen.getByRole('button', { name: 'Remove b' }).focus();
    await user.keyboard('{Enter}');
    expect(node('n').inputs.map((p) => p.name)).toEqual(['a', 'c']);
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName('Remove c'));
    await user.keyboard('{Enter}');
    expect(node('n').inputs.map((p) => p.name)).toEqual(['a']);
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName('Remove a'));
    await user.keyboard('{Enter}');
    expect(node('n').inputs).toEqual([]);
    await waitFor(() => expect(document.activeElement).toHaveAccessibleName('Add input'));
  });

  it('removes the port the dialog asked about even when ports were inserted meanwhile', async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole('button', { name: 'Remove signal' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    act(() => useStore.getState().updateGraph('main', (g) => addPort(g, 'osc1', 'output', 'fm', 0)));
    answerDialog('Remove');
    await waitFor(() => expect(node('osc1').outputs.map((p) => p.name)).toEqual(['fm']));
    expect(node('dac1').inputs.map((p) => p.connection)).toEqual([[], []]);
  });

  it('each change is one undo step', async () => {
    const user = userEvent.setup();
    show();
    await user.click(screen.getByRole('button', { name: 'Move frequency down' }));
    await user.click(screen.getByRole('button', { name: 'Add output' }));
    expect(useStore.getState().graphs.main.past).toHaveLength(2);
  });
});

describe('special nodes', () => {
  it('subgraph ports are read-only and explain why', () => {
    show('v', makeGraph([makeNode('v', 'subgraph', { graph: 'voice', inputs: [{ name: 'freq', connection: [] }] })]));
    expect(within(inputs()).getByText(/Mirrors the graph’s graph-input nodes/)).toBeInTheDocument();
    expect(within(inputs()).getByText('freq')).toBeInTheDocument();
    expect(within(inputs()).queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add input' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull();
  });

  it('graph-input: edits its one port name; shows the effective interface name and wires', async () => {
    const user = userEvent.setup();
    let g = makeGraph([
      makeNode('gi', 'graph-input', { outputs: [{ name: 'in', connection: [] }] }),
      makeNode('gi2', 'graph-input', { outputs: [{ name: 'gate', connection: [] }] }),
      makeNode('osc', 'audio/oscillator', { inputs: [{ name: 'frequency', connection: [] }] }),
    ]);
    g = connect(g, { node: 'gi', index: 0 }, { node: 'osc', index: 0 });
    show('gi', g);
    const region = screen.getByRole('region', { name: 'Graph input' });
    expect(screen.queryByRole('region', { name: 'Inputs' })).toBeNull();
    expect(within(region).getByText('→ osc.frequency')).toBeInTheDocument();
    const name = within(region).getByLabelText('Port name');
    await user.clear(name);
    await user.type(name, 'gate');
    expect(within(region).getByText('Another graph input is already called “gate”.')).toBeInTheDocument();
    await user.clear(name);
    await user.type(name, 'pitch{Enter}');
    expect(node('gi').outputs[0].name).toBe('pitch');
    expect(node('osc').inputs[0].connection).toEqual(['gi.pitch']);
    expect(within(region).getByTestId('graph-port-effective')).toHaveTextContent('an input called pitch');
  });

  it('graph-input: follows renames of the other graph inputs (duplicate check, effective name)', async () => {
    const user = userEvent.setup();
    show(
      'gi',
      makeGraph([
        makeNode('gi', 'graph-input', { outputs: [{ name: 'in', connection: [] }] }),
        makeNode('gi2', 'graph-input', { outputs: [{ name: 'gate', connection: [] }] }),
      ]),
    );
    act(() => useStore.getState().updateGraph('main', (g) => renamePort(g, 'gi2', 'output', 0, 'trigger')));
    const region = screen.getByRole('region', { name: 'Graph input' });
    const name = within(region).getByLabelText('Port name');
    await user.clear(name);
    await user.type(name, 'trigger');
    expect(within(region).getByText('Another graph input is already called “trigger”.')).toBeInTheDocument();
    await user.clear(name);
    await user.type(name, 'gate{Enter}');
    expect(node('gi').outputs[0].name).toBe('gate');
  });

  it('graph-output without a port: typing a name adds it; empty falls back to label / id', async () => {
    const user = userEvent.setup();
    show('go', makeGraph([makeNode('go', 'graph-output', { label: 'Result' })]));
    const region = screen.getByRole('region', { name: 'Graph output' });
    expect(within(region).getByTestId('graph-port-effective')).toHaveTextContent('an output called Result');
    await user.type(within(region).getByLabelText('Port name'), 'sig{Enter}');
    expect(node('go').inputs).toEqual([{ name: 'sig', connection: [] }]);
  });
});

describe('custom ports (spec §7.3)', () => {
  function mixed() {
    seed({
      graphs: {
        main: makeGraph([
          makeNode('osc1', 'audio/oscillator', {
            inputs: [
              { name: 'frequency', connection: [] },
              { name: 'wobble', connection: [], description: 'How much it shakes' },
              { name: 'detune', connection: [] },
              { name: 'gate', connection: [] },
            ],
          }),
        ]),
      },
      nodeTypes: { 'audio/oscillator': makeNodeType({ inputs: [{ name: 'frequency', description: 'Hz' }, { name: 'detune' }] }) },
      activeGraph: 'main',
      selection: { graph: 'main', nodes: ['osc1'] },
    });
    return renderWithTheme(<Inspector />);
  }

  it('lists defined and custom ports in separate groups; custom dots are ringed', () => {
    mixed();
    const defined = screen.getByRole('group', { name: 'Inputs from audio/oscillator' });
    const custom = screen.getByRole('group', { name: 'Custom inputs' });
    expect(within(defined).getByText('From audio/oscillator')).toBeInTheDocument();
    expect(within(custom).getByText('Custom · only this node')).toBeInTheDocument();
    expect(within(defined).getAllByRole('textbox', { name: /Input \d name/ }).map((e) => (e as HTMLInputElement).value)).toEqual(['frequency', 'detune']);
    expect(within(custom).getAllByRole('textbox', { name: /Input \d name/ }).map((e) => (e as HTMLInputElement).value)).toEqual(['wobble', 'gate']);
    expect(within(screen.getByTestId('port-input-1')).getByTestId('port-dot')).toHaveAttribute('data-custom', 'true');
    expect(within(screen.getByTestId('port-input-0')).getByTestId('port-dot')).not.toHaveAttribute('data-custom');
  });

  it('no group captions when all ports are of one kind', () => {
    show();
    expect(screen.queryByText(/Custom · only this node/)).toBeNull();
  });

  it('moves stay within a group (the other group keeps its order)', async () => {
    const user = userEvent.setup();
    mixed();
    expect(screen.getByRole('button', { name: 'Move wobble up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move detune down' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Move wobble down' }));
    expect(node('osc1').inputs.map((p) => p.name)).toEqual(['frequency', 'detune', 'gate', 'wobble']);
    await user.click(screen.getByRole('button', { name: 'Move detune up' }));
    expect(node('osc1').inputs.map((p) => p.name)).toEqual(['detune', 'frequency', 'gate', 'wobble']);
  });

  it('describing a port: live, trailing spaces kept while typing, one undo step per typing burst, trimmed on blur', async () => {
    const user = userEvent.setup();
    // a typing burst = keystrokes within the store's coalesce window: freeze the clock so a slow CI
    // machine does not split the burst
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    mixed();
    const field = screen.getByLabelText('Input 3 description');
    expect(field).toHaveAttribute('placeholder', 'What is gate for? The agent reads this.');
    await user.click(field);
    await user.keyboard('Opens the envelope ');
    expect(node('osc1').inputs[3].description).toBe('Opens the envelope ');
    expect(useStore.getState().graphs.main.past).toHaveLength(1);
    await user.tab();
    expect(node('osc1').inputs[3].description).toBe('Opens the envelope');
    await user.clear(screen.getByLabelText('Input 1 description'));
    expect('description' in node('osc1').inputs[1]).toBe(false);
  });

  it('Add makes a custom port like the canvas + (in1 …) that lands in the custom group', async () => {
    const user = userEvent.setup();
    mixed();
    await user.click(screen.getByRole('button', { name: 'Add input' }));
    expect(node('osc1').inputs[4].name).toBe('in1');
    await waitFor(() => expect(within(screen.getByRole('group', { name: 'Custom inputs' })).getByLabelText('Input 4 name')).toHaveFocus());
  });
});
