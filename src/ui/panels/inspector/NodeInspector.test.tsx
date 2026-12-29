import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { connect, type GraphDoc } from '../../../shared';
import { ApiRequestError } from '../../api/client';
import { NodeTypeIcon, nodeTypeColor as sharedTypeColor } from '../../components/NodeTypeIcon';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { makeGraph, makeNode, makeNodeType, makeServerState } from '../../test/fixtures';
import { Inspector } from '../Inspector';
import { defaultAgentPrompt, resetAskDraftsForTests } from './AskAgent';
import { docOf, freezeClock, renderWithTheme, resetAll, seed, toasts } from './testUtils';

function synth(): GraphDoc {
  let g = makeGraph([
    makeNode('slider1', 'ui/slider', { action: 'Cutoff slider', outputs: [{ name: 'value', connection: [] }] }),
    makeNode('osc1', 'audio/oscillator', {
      action: 'A **warm** saw',
      inputs: [{ name: 'frequency', connection: [] }],
      outputs: [{ name: 'signal', connection: [] }],
    }),
    makeNode('dac1', 'audio/dac', { inputs: [{ name: 'left', connection: [] }] }),
  ]);
  g = connect(g, { node: 'slider1', index: 0 }, { node: 'osc1', index: 0 });
  g = connect(g, { node: 'osc1', index: 0 }, { node: 'dac1', index: 0 });
  return g;
}

const oscType = makeNodeType({
  description: 'Sine/square/saw/triangle oscillator',
  color: '#7e57c2',
  icon: 'waves',
  function: 'Generates a **periodic** signal.',
  approach: 'Web Audio `OscillatorNode`.',
  deliverables: '',
  preconditions: 'Must reach a dac.',
  inputs: [{ name: 'frequency', description: 'Hz, default 440' }],
  outputs: [{ name: 'signal' }],
});

function show(nodeId: string, graph: GraphDoc = synth(), extra: Partial<Parameters<typeof seed>[0]> = {}) {
  seed({ graphs: { main: graph }, nodeTypes: { 'audio/oscillator': oscType }, activeGraph: 'main', selection: { graph: 'main', nodes: [nodeId] }, ...extra });
  return renderWithTheme(<Inspector />);
}
const node = (id: string) => docOf('main').nodes.find((n) => n.id === id)!;

beforeEach(() => {
  resetAll();
  resetAskDraftsForTests();
});
afterEach(() => vi.restoreAllMocks());

describe('header', () => {
  it('shows title, type link, description and opens the type definition', async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(workbench, 'openNodeType').mockImplementation(() => {});
    show('osc1');
    expect(screen.getByRole('heading', { name: 'osc1' })).toBeInTheDocument();
    expect(screen.getByText('Sine/square/saw/triangle oscillator')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Open node type audio/oscillator' }));
    expect(open).toHaveBeenCalledWith('audio/oscillator');
    expect(screen.queryByTestId('special-badge')).toBeNull();
  });

  it('uses the label as the title', () => {
    show('osc1', makeGraph([makeNode('osc1', 'audio/oscillator', { label: 'Lead osc' })]));
    expect(screen.getByRole('heading', { name: 'Lead osc' })).toBeInTheDocument();
  });

  it('flags unknown types', () => {
    show('slider1');
    expect(screen.getByText(/unknown type/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Open node type/ })).toBeNull();
  });

  it.each(['constructor', '__proto__', 'toString', ''])('survives the odd type name %j', (type) => {
    const err = vi.spyOn(console, 'error');
    show('n', makeGraph([makeNode('n', type)]));
    expect(screen.getByTestId('node-inspector')).toBeInTheDocument();
    expect(screen.getByText(/unknown type/)).toBeInTheDocument();
    expect(err).not.toHaveBeenCalled();
  });

  it.each([
    ['output', 'App'],
    ['freeform', 'Freeform'],
    ['graph-input', 'Graph input'],
    ['graph-output', 'Graph output'],
    ['subgraph', 'Subgraph'],
    ['comment', 'Comment'],
  ])('badges the special type %s as "%s" (known even without a definition)', (type, badge) => {
    show('n', makeGraph([makeNode('n', type)]));
    expect(screen.getByTestId('special-badge')).toHaveTextContent(badge);
    expect(screen.queryByText(/unknown type/)).toBeNull();
  });

  it('reveals the node and deletes it', async () => {
    const user = userEvent.setup();
    const reveal = vi.spyOn(workbench, 'revealNode').mockImplementation(() => {});
    show('osc1');
    await user.click(screen.getByRole('button', { name: 'Show in graph' }));
    expect(reveal).toHaveBeenCalledWith('main', 'osc1');
    await user.click(screen.getByRole('button', { name: 'Delete node' }));
    expect(docOf('main').nodes.map((n) => n.id)).toEqual(['slider1', 'dac1']);
    // peers lost their wires to the deleted node
    expect(node('slider1').outputs[0].connection).toEqual([]);
    expect(useStore.getState().selection.nodes).toEqual([]);
    expect(screen.getByTestId('graph-inspector')).toBeInTheDocument();
  });

  it('uses the app-wide type color and icon (the same as the canvas, Library and Explorer)', () => {
    const shared = render(<NodeTypeIcon type="audio/oscillator" def={oscType} />);
    const sharedIcon = shared.container.querySelector('svg')!.getAttribute('data-testid');
    shared.unmount();
    show('osc1');
    const tile = screen.getByTestId('type-color');
    expect(tile).toHaveAttribute('data-color', sharedTypeColor('audio/oscillator', oscType));
    expect(tile.querySelector('svg')).toHaveAttribute('data-testid', sharedIcon);
  });

  it.each(['tomato', 'rgb(10 20 30 / 50%)', 'not a color', 'red; background: url(https://evil.example/x)'])(
    'a node type color %j never breaks the view nor leaks into the CSS',
    (color) => {
      const err = vi.spyOn(console, 'error');
      show('n', makeGraph([makeNode('n', 'x/y', { inputs: [{ name: 'a', connection: [] }] })]), { nodeTypes: { 'x/y': makeNodeType({ color }) } });
      expect(screen.getByTestId('node-inspector')).toBeInTheDocument();
      expect(screen.getByTestId('type-color')).toHaveAttribute('data-color', sharedTypeColor('x/y', makeNodeType({ color })));
      expect(document.head.innerHTML).not.toContain('evil.example');
      expect(err).not.toHaveBeenCalled();
    },
  );

  it("lists the node's problems (from validation and the agent)", async () => {
    show('slider1');
    act(() =>
      useStore.setState({
        server: makeServerState({ diagnostics: [{ id: 'a1', severity: 'warning', code: 'x', message: 'The agent is confused', source: 'agent', graph: 'main', node: 'slider1' }] }),
      }),
    );
    const list = await screen.findByRole('list', { name: 'Problems of this node' });
    expect(within(list).getByText('The agent is confused')).toBeInTheDocument();
    // the validator reports the unknown type once validation ran
    expect(await within(list).findByText(/ui\/slider/)).toBeInTheDocument();
  });
});

describe('header problems', () => {
  it('shows the first 3 (errors first), each with its full text on hover, and links to the rest', async () => {
    const user = userEvent.setup();
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    show('osc1');
    const diag = (i: number, severity: 'error' | 'warning') => ({ id: `d${i}`, severity, code: 'x', message: `Problem ${i} ${'long '.repeat(40)}`, source: 'agent' as const, graph: 'main', node: 'osc1' });
    act(() => useStore.setState({ server: makeServerState({ diagnostics: [diag(1, 'warning'), diag(2, 'warning'), diag(3, 'error'), diag(4, 'warning'), diag(5, 'warning')] }) }));
    const list = await screen.findByRole('list', { name: 'Problems of this node' });
    const items = within(list).getAllByRole('listitem').filter((li) => li.hasAttribute('title'));
    expect(items.map((li) => li.textContent?.split(' ').slice(0, 2).join(' '))).toEqual(['Problem 3', 'Problem 1', 'Problem 2']);
    expect(items[0]).toHaveAttribute('title', expect.stringContaining('Problem 3 long long'));
    await user.click(within(list).getByRole('button', { name: '2 more in Problems' }));
    expect(showPanel).toHaveBeenCalledWith('problems');
  });
});

describe('id field', () => {
  it('renames on Enter, rewrites peer links and follows the selection', async () => {
    const user = userEvent.setup();
    show('osc1');
    const id = screen.getByLabelText('Id');
    await user.clear(id);
    await user.type(id, 'lead{Enter}');
    expect(docOf('main').nodes.map((n) => n.id)).toEqual(['slider1', 'lead', 'dac1']);
    expect(node('slider1').outputs[0].connection).toEqual(['lead.frequency']);
    expect(node('dac1').inputs[0].connection).toEqual(['lead.signal']);
    expect(useStore.getState().selection.nodes).toEqual(['lead']);
    expect(screen.getByTestId('node-inspector')).toHaveAttribute('data-node', 'lead');
    expect(screen.getByLabelText('Id')).toHaveFocus();
    expect(screen.getByLabelText('Id')).toHaveValue('lead');
  });

  it('renames on blur and ignores surrounding spaces', async () => {
    const user = userEvent.setup();
    show('osc1');
    const id = screen.getByLabelText('Id');
    await user.clear(id);
    await user.type(id, '  bass  ');
    await user.click(screen.getByLabelText('Label'));
    expect(node('bass')).toBeDefined();
  });

  it('shows why an id is invalid, with a suggestion, and never applies it', async () => {
    const user = userEvent.setup();
    show('osc1');
    const id = screen.getByLabelText('Id');
    await user.clear(id);
    await user.type(id, 'my osc');
    expect(screen.getByText(/can’t contain spaces\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use “my_osc”' })).toBeInTheDocument();
    expect(id).toHaveAttribute('aria-invalid', 'true');
    await user.keyboard('{Enter}');
    expect(node('osc1')).toBeDefined();
    await user.clear(id);
    await user.type(id, '9lives');
    expect(screen.getByText(/must start with a letter or _/)).toBeInTheDocument();
    await user.clear(id);
    expect(screen.getByText('An id is required.')).toBeInTheDocument();
  });

  it('applies the suggested fix with one click, keeping the focus in the field', async () => {
    const user = userEvent.setup();
    show('osc1');
    const id = screen.getByLabelText('Id');
    await user.clear(id);
    await user.type(id, 'my osc');
    await user.click(screen.getByRole('button', { name: 'Use “my_osc”' }));
    expect(docOf('main').nodes.map((n) => n.id)).toEqual(['slider1', 'my_osc', 'dac1']);
    expect(node('slider1').outputs[0].connection).toEqual(['my_osc.frequency']);
    expect(useStore.getState().selection.nodes).toEqual(['my_osc']);
    expect(screen.getByLabelText('Id')).toHaveValue('my_osc');
    expect(screen.getByLabelText('Id')).toHaveFocus();
    expect(screen.queryByRole('button', { name: /^Use / })).toBeNull();
  });

  it('the fix is reachable with Tab; tabbing past it reverts the draft', async () => {
    const user = userEvent.setup();
    show('osc1');
    const id = screen.getByLabelText('Id');
    await user.clear(id);
    await user.type(id, 'dac1');
    expect(screen.getByText('Another node already uses “dac1”.')).toBeInTheDocument();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Use “dac2”' })).toHaveFocus();
    await user.tab();
    expect(screen.getByLabelText('Id')).toHaveValue('osc1');
    expect(screen.queryByRole('button', { name: /^Use / })).toBeNull();
    await user.clear(screen.getByLabelText('Id'));
    await user.type(screen.getByLabelText('Id'), 'dac1');
    await user.tab();
    await user.keyboard('{Enter}');
    expect(docOf('main').nodes.map((n) => n.id)).toEqual(['slider1', 'dac2', 'dac1']);
    expect(screen.getByLabelText('Id')).toHaveFocus();
  });

  it('rejects an id another node uses', async () => {
    const user = userEvent.setup();
    show('osc1');
    const id = screen.getByLabelText('Id');
    await user.clear(id);
    await user.type(id, 'dac1{Enter}');
    expect(screen.getByText('Another node already uses “dac1”.')).toBeInTheDocument();
    expect(docOf('main').nodes.map((n) => n.id)).toEqual(['slider1', 'osc1', 'dac1']);
  });

  it('reverts on Escape and on blur with an invalid draft', async () => {
    const user = userEvent.setup();
    show('osc1');
    const id = screen.getByLabelText('Id');
    await user.clear(id);
    await user.type(id, 'other{Escape}');
    expect(id).toHaveValue('osc1');
    await user.clear(id);
    await user.type(id, 'bad id');
    await user.click(screen.getByLabelText('Label'));
    expect(id).toHaveValue('osc1');
    expect(screen.queryByText(/can’t contain spaces/)).toBeNull();
    expect(node('osc1')).toBeDefined();
  });

  it('is one undo step', async () => {
    const user = userEvent.setup();
    show('osc1');
    const id = screen.getByLabelText('Id');
    await user.clear(id);
    await user.type(id, 'x{Enter}');
    act(() => useStore.getState().undo('main'));
    expect(docOf('main').nodes[1].id).toBe('osc1');
    expect(node('slider1').outputs[0].connection).toEqual(['osc1.frequency']);
  });
});

describe('drafts belong to their node', () => {
  it('an id draft is not carried over to another node when the selection changes under it', async () => {
    const user = userEvent.setup();
    show('osc1');
    const id = screen.getByLabelText('Id');
    await user.clear(id);
    await user.type(id, 'zzz');
    act(() => useStore.getState().setSelection({ nodes: ['dac1'] }));
    expect(screen.getByLabelText('Id')).toHaveValue('dac1');
    fireEvent.blur(screen.getByLabelText('Id'));
    expect(docOf('main').nodes.map((n) => n.id)).toEqual(['slider1', 'osc1', 'dac1']);
  });

  it('a port name draft is not carried over to another node either', async () => {
    const user = userEvent.setup();
    show('osc1');
    const name = screen.getByLabelText('Input 0 name');
    await user.clear(name);
    await user.type(name, 'zzz');
    act(() => useStore.getState().setSelection({ nodes: ['dac1'] }));
    expect(screen.getByLabelText('Input 0 name')).toHaveValue('left');
    fireEvent.blur(screen.getByLabelText('Input 0 name'));
    expect(node('dac1').inputs[0].name).toBe('left');
    expect(node('osc1').inputs[0].name).toBe('frequency');
  });
});

describe('label field', () => {
  it('sets the label as you type (one undo step) and removes it when cleared', async () => {
    const user = userEvent.setup();
    freezeClock();
    show('osc1');
    const label = screen.getByLabelText('Label');
    expect(label).toHaveAttribute('placeholder', 'osc1');
    await user.type(label, 'Lead');
    expect(node('osc1').label).toBe('Lead');
    expect(screen.getByRole('heading', { name: 'Lead' })).toBeInTheDocument();
    expect(useStore.getState().graphs.main.past).toHaveLength(1);
    await user.clear(label);
    expect('label' in node('osc1')).toBe(false);
  });
});

describe('action editor', () => {
  it('is bound to the node, counts characters and words, coalesces typing into one undo step', async () => {
    const user = userEvent.setup();
    freezeClock();
    show('osc1');
    const action = screen.getByLabelText('Action');
    expect(action).toHaveValue('A **warm** saw');
    expect(screen.getByTestId('action-stats')).toHaveTextContent('14 characters · 3 words');
    await user.click(action);
    await user.type(action, ' bass');
    expect(node('osc1').action).toBe('A **warm** saw bass');
    expect(screen.getByTestId('action-stats')).toHaveTextContent('19 characters · 4 words');
    expect(useStore.getState().graphs.main.past).toHaveLength(1);
    act(() => useStore.getState().undo('main'));
    expect(screen.getByLabelText('Action')).toHaveValue('A **warm** saw');
  });

  it('separates typing bursts into separate undo steps', async () => {
    const user = userEvent.setup();
    const now = Date.now();
    const clock = freezeClock(now);
    show('osc1');
    const action = screen.getByLabelText('Action');
    await user.click(action);
    await user.type(action, '!');
    clock.mockReturnValue(now + 2000);
    await user.type(action, '?');
    expect(useStore.getState().graphs.main.past).toHaveLength(2);
  });

  it('shows singular counts and a type-specific placeholder', () => {
    show('osc1', makeGraph([makeNode('osc1', 'audio/oscillator', { action: 'x' })]));
    expect(screen.getByTestId('action-stats')).toHaveTextContent('1 character · 1 word');
    expect(screen.getByLabelText('Action').getAttribute('placeholder')).toMatch(/e\.g\./);
  });

  it('previews markdown and goes back to writing with a double-click or Enter', async () => {
    const user = userEvent.setup();
    show('osc1');
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    const preview = screen.getByTestId('action-preview');
    expect(within(preview).getByText('warm').tagName).toBe('STRONG');
    await user.dblClick(preview);
    await waitFor(() => expect(screen.getByLabelText('Action')).toHaveFocus());
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    screen.getByTestId('action-preview').focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByLabelText('Action')).toHaveFocus());
  });

  it('links in the preview work with the keyboard (Enter on a link is not "edit"); no button around them', async () => {
    const user = userEvent.setup();
    show('n', makeGraph([makeNode('n', 'ui/button', { action: 'See [the docs](https://example.com/docs) for details.' })]));
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    const preview = screen.getByRole('region', { name: /Action preview/ });
    expect(preview).toBe(screen.getByTestId('action-preview'));
    const link = within(preview).getByRole('link', { name: 'the docs' });
    // the link is not nested in a button (interactive content inside a button is unreachable for AT)
    expect(link.closest('[role="button"]')).toBeNull();
    link.focus();
    fireEvent.keyDown(link, { key: 'Enter' });
    expect(screen.getByTestId('action-preview')).toBeInTheDocument();
    expect(screen.queryByLabelText('Action')).toBeNull();
    // Enter on the preview itself still starts editing
    fireEvent.keyDown(preview, { key: 'Enter' });
    await waitFor(() => expect(screen.getByLabelText('Action')).toHaveFocus());
  });

  it('previews an empty action with a hint', async () => {
    const user = userEvent.setup();
    show('n', makeGraph([makeNode('n', 'ui/button')]));
    await user.click(screen.getByRole('button', { name: 'Preview' }));
    expect(screen.getByText(/Nothing written yet/)).toBeInTheDocument();
  });

  it('keeps the mode when switching nodes, and edits the right node', async () => {
    const user = userEvent.setup();
    show('osc1');
    await user.type(screen.getByLabelText('Action'), '1');
    act(() => useStore.getState().setSelection({ nodes: ['slider1'] }));
    expect(screen.getByLabelText('Action')).toHaveValue('Cutoff slider');
    await user.type(screen.getByLabelText('Action'), '2');
    expect(node('slider1').action).toBe('Cutoff slider2');
    expect(node('osc1').action).toBe('A **warm** saw1');
  });

  it('follows external changes (agent edits, undo from the canvas)', () => {
    show('osc1');
    act(() => useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'osc1' ? { ...n, action: 'From the agent' } : n)) })));
    expect(screen.getByLabelText('Action')).toHaveValue('From the agent');
  });

  it('handles unicode', async () => {
    const user = userEvent.setup();
    show('n', makeGraph([makeNode('n', 'ui/button')]));
    await user.type(screen.getByLabelText('Action'), 'Größer ✨ 🎹');
    expect(node('n').action).toBe('Größer ✨ 🎹');
    expect(screen.getByTestId('action-stats')).toHaveTextContent('10 characters · 3 words');
  });
});

describe('type-specific fields', () => {
  it('output: the action describes the whole app', () => {
    show('app', makeGraph([makeNode('app', 'output')]));
    expect(screen.getByText(/describes the whole app/)).toBeInTheDocument();
  });

  it('comment: a Note editor, no ports, no type summary, no agent box', () => {
    show('c', makeGraph([makeNode('c', 'comment', { action: 'hello' })]));
    expect(screen.getByLabelText('Note')).toHaveValue('hello');
    expect(screen.queryByRole('region', { name: 'Inputs' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'What this node type does' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Ask the agent' })).toBeNull();
  });

  it('freeform: edits function / approach / deliverables / preconditions', async () => {
    const user = userEvent.setup();
    freezeClock();
    show('f', makeGraph([makeNode('f', 'freeform', { function: 'old' })]));
    const region = screen.getByRole('region', { name: 'Definition' });
    const fn = within(region).getByLabelText('Function');
    expect(fn).toHaveValue('old');
    await user.type(fn, '!');
    await user.type(within(region).getByLabelText('Approach'), 'Canvas 2D');
    await user.type(within(region).getByLabelText('Deliverables'), 'An element');
    await user.type(within(region).getByLabelText('Preconditions'), 'None');
    expect(node('f')).toMatchObject({ function: 'old!', approach: 'Canvas 2D', deliverables: 'An element', preconditions: 'None' });
    expect(useStore.getState().graphs.main.past).toHaveLength(4);
  });

  it('library nodes have no freeform / subgraph / graph port sections', () => {
    show('osc1');
    expect(screen.queryByRole('region', { name: 'Definition' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Subgraph' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Graph input' })).toBeNull();
  });
});

describe('what this node type does', () => {
  it('is collapsed by default and renders the definition as markdown', async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(workbench, 'openNodeType').mockImplementation(() => {});
    show('osc1');
    const region = screen.getByRole('region', { name: 'What this node type does' });
    const toggle = within(region).getByRole('button', { name: /What this node type does/i });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(within(region).getByText('periodic').tagName).toBe('STRONG');
    expect(within(region).getByText('Approach')).toBeInTheDocument();
    expect(within(region).queryByText('Deliverables')).toBeNull(); // empty parts are skipped
    expect(within(region).getByText('Must reach a dac.')).toBeInTheDocument();
    await user.click(within(region).getByRole('button', { name: /Open the definition/ }));
    expect(open).toHaveBeenCalledWith('audio/oscillator');
  });

  it('remembers that it was opened', async () => {
    const user = userEvent.setup();
    const { unmount } = show('osc1');
    await user.click(screen.getByRole('button', { name: /What this node type does/i }));
    unmount();
    renderWithTheme(<Inspector />);
    expect(screen.getByRole('button', { name: /What this node type does/i })).toHaveAttribute('aria-expanded', 'true');
  });

  it('explains a missing definition', async () => {
    const user = userEvent.setup();
    show('slider1');
    await user.click(screen.getByRole('button', { name: /What this node type does/i }));
    expect(screen.getByText(/There is no definition for/)).toBeInTheDocument();
  });
});

describe('ask the agent', () => {
  it('keeps the question of a node while the Inspector is built again, and only of that node', async () => {
    const user = userEvent.setup();
    const box = () => screen.getByLabelText('Question for the agent');
    const first = show('osc1');
    await user.type(box(), 'Why?');
    first.unmount();
    const other = show('slider1');
    expect(box()).toHaveValue('');
    other.unmount();
    show('osc1');
    expect(box()).toHaveValue('Why?');
  });

  it('sends the question with the node as context, clears the box and confirms', async () => {
    const user = userEvent.setup();
    const send = vi.fn(async () => {});
    show('osc1');
    useStore.setState({ sendAgentMessage: send, server: makeServerState({ agent: { connected: true, waiting: true } }) });
    await user.type(screen.getByLabelText('Question for the agent'), 'Why so quiet?');
    await user.click(screen.getByRole('button', { name: 'Ask the agent about this node' }));
    expect(send).toHaveBeenCalledWith('Why so quiet?', { graph: 'main', nodes: ['osc1'] });
    await waitFor(() => expect(screen.getByLabelText('Question for the agent')).toHaveValue(''));
    expect(toasts()[0].message).toBe('Asked the agent about osc1');
    expect(screen.queryByText(/No agent is connected/)).toBeNull();
  });

  it('saves unsaved edits before it sends (the agent reads the files)', async () => {
    const user = userEvent.setup();
    const order: string[] = [];
    show('osc1');
    useStore.getState().updateGraph('main', (g) => ({ ...g, description: 'unsaved' }));
    useStore.setState({
      save: vi.fn(async () => (order.push('save'), { commit: 'c', message: 'Save', written: [], deleted: [] })),
      sendAgentMessage: vi.fn(async () => void order.push('send')),
    });
    await user.type(screen.getByLabelText('Question for the agent'), 'Why so quiet?');
    await user.click(screen.getByRole('button', { name: 'Ask the agent about this node' }));
    await waitFor(() => expect(order).toEqual(['save', 'send']));
  });

  it('asks for a review when the box is empty; Enter sends, Shift+Enter adds a line', async () => {
    const user = userEvent.setup();
    const send = vi.fn(async () => {});
    show('osc1');
    useStore.setState({ sendAgentMessage: send });
    await user.click(screen.getByLabelText('Question for the agent'));
    await user.keyboard('{Enter}');
    expect(send).toHaveBeenLastCalledWith(defaultAgentPrompt('osc1'), { graph: 'main', nodes: ['osc1'] }, 'review');
    await user.type(screen.getByLabelText('Question for the agent'), 'a{Shift>}{Enter}{/Shift}b');
    expect(screen.getByLabelText('Question for the agent')).toHaveValue('a\nb');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('(agent compiles) the review an empty box sends is marked generated (origin review); a typed question is not (spec §7.2)', async () => {
    const user = userEvent.setup();
    const send = vi.fn(async () => {});
    show('osc1');
    useStore.setState({ sendAgentMessage: send });
    await user.click(screen.getByRole('button', { name: 'Ask the agent about this node' }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenLastCalledWith(defaultAgentPrompt('osc1'), { graph: 'main', nodes: ['osc1'] }, 'review');
    // only blanks count as empty: still the generated review
    await user.type(screen.getByLabelText('Question for the agent'), '   ');
    await user.click(screen.getByRole('button', { name: 'Ask the agent about this node' }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send).toHaveBeenLastCalledWith(defaultAgentPrompt('osc1'), { graph: 'main', nodes: ['osc1'] }, 'review');
    await user.clear(screen.getByLabelText('Question for the agent'));
    await user.type(screen.getByLabelText('Question for the agent'), 'Make it louder and compile');
    await user.click(screen.getByRole('button', { name: 'Ask the agent about this node' }));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    expect(send).toHaveBeenLastCalledWith('Make it louder and compile', { graph: 'main', nodes: ['osc1'] });
  });

  it('says when no agent is connected and links to the Agent panel', async () => {
    const user = userEvent.setup();
    const showPanel = vi.spyOn(workbench, 'showPanel').mockImplementation(() => {});
    const send = vi.fn(async () => {});
    show('osc1');
    useStore.setState({ sendAgentMessage: send });
    expect(screen.getByText(/No agent is connected/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'How to connect' }));
    expect(showPanel).toHaveBeenCalledWith('agent');
    await user.click(screen.getByRole('button', { name: 'Ask the agent about this node' }));
    await waitFor(() => expect(toasts()[0]?.message).toMatch(/queued/));
  });

  it('reports a failure with the server hint and keeps the text', async () => {
    const user = userEvent.setup();
    const send = vi.fn(async () => {
      throw new ApiRequestError(503, { error: 'server stopped', hint: 'Start it again' });
    });
    show('osc1');
    useStore.setState({ sendAgentMessage: send });
    await user.type(screen.getByLabelText('Question for the agent'), 'hello');
    await user.click(screen.getByRole('button', { name: 'Ask the agent about this node' }));
    await waitFor(() => expect(toasts()[0]?.level).toBe('error'));
    expect(toasts()[0].message).toContain('Start it again');
    expect(screen.getByLabelText('Question for the agent')).toHaveValue('hello');
    expect(screen.getByRole('button', { name: 'Ask the agent about this node' })).toBeEnabled();
  });

  it('forgets a question typed for another node, so it is never sent about the wrong node', async () => {
    const user = userEvent.setup();
    const send = vi.fn(async () => {});
    show('osc1');
    useStore.setState({ sendAgentMessage: send });
    await user.type(screen.getByLabelText('Question for the agent'), 'Why so quiet?');
    act(() => useStore.getState().setSelection({ nodes: ['dac1'] }));
    expect(screen.getByTestId('node-inspector')).toHaveAttribute('data-node', 'dac1');
    expect(screen.getByLabelText('Question for the agent')).toHaveValue('');
    await user.click(screen.getByRole('button', { name: 'Ask the agent about this node' }));
    expect(send).toHaveBeenCalledWith(defaultAgentPrompt('dac1'), { graph: 'main', nodes: ['dac1'] }, 'review'); // the generated review
  });

  it('keeps the question when the node is renamed in the Inspector, and asks about the new id', async () => {
    const user = userEvent.setup();
    const send = vi.fn(async () => {});
    show('osc1');
    // the rename is an unsaved edit: sending saves it first (the agent reads the files)
    const save = vi.fn(async () => ({ commit: 'c', message: 'Save', written: [], deleted: [] }));
    useStore.setState({ sendAgentMessage: send, save });
    await user.type(screen.getByLabelText('Question for the agent'), 'Why?');
    const id = screen.getByLabelText('Id');
    await user.clear(id);
    await user.type(id, 'lead{Enter}');
    expect(screen.getByLabelText('Id')).toHaveFocus();
    expect(screen.getByLabelText('Question for the agent')).toHaveValue('Why?');
    await user.click(screen.getByRole('button', { name: 'Ask the agent about this node' }));
    await waitFor(() => expect(send).toHaveBeenCalledWith('Why?', { graph: 'main', nodes: ['lead'] }));
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('disables the button while sending', async () => {
    const user = userEvent.setup();
    let release!: () => void;
    const send = vi.fn(() => new Promise<void>((r) => (release = r)));
    show('osc1');
    useStore.setState({ sendAgentMessage: send });
    await user.click(screen.getByRole('button', { name: 'Ask the agent about this node' }));
    expect(screen.getByRole('button', { name: 'Ask the agent about this node' })).toBeDisabled();
    fireEvent.keyDown(screen.getByLabelText('Question for the agent'), { key: 'Enter' });
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => release());
    expect(screen.getByRole('button', { name: 'Ask the agent about this node' })).toBeEnabled();
  });
});
