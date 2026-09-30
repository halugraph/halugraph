import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { makeGraph, makeNode, makeNodeType } from '../../test/fixtures';
import { DAC, cmText, doc, freezeClock, renderEditor, seed, setCm, setupEditorTests, setupUser } from './testUtils';

setupEditorTests();

describe('NodeTypeEditor — states', () => {
  it('renders the data-tour root even when nothing is loaded', () => {
    const { container } = renderEditor('audio/dac');
    expect(container.querySelector('[data-tour="node:audio/dac"]')).not.toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Loading');
  });

  it('shows a not-found state with Create and Close', async () => {
    const user = setupUser();
    seed();
    const close = vi.spyOn(workbench, 'closeEditor').mockImplementation(() => {});
    renderEditor('fx/wobble');
    expect(screen.getByRole('heading', { name: 'Node type not found' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Close' }));
    expect(close).toHaveBeenCalledWith('node', 'fx/wobble');
    await user.click(screen.getByRole('button', { name: 'Create fx/wobble' }));
    expect(useStore.getState().nodeTypes['fx/wobble']).toBeDefined();
    expect(await screen.findByRole('heading', { level: 1 })).toHaveTextContent('fx/wobble');
    expect(screen.getByText('New — not saved yet')).toBeInTheDocument();
  });

  it('does not offer Create for invalid names and explains pending deletes', () => {
    seed();
    const { unmount } = renderEditor('bad name/..');
    expect(screen.queryByRole('button', { name: /^Create/ })).toBeNull();
    unmount();
    // a graph may reference a type Windows cannot store (a hand-edited file): no Create, and why
    const second = renderEditor('fx/con');
    expect(screen.queryByRole('button', { name: /^Create/ })).toBeNull();
    expect(screen.getByText(/“con” is a reserved device name on Windows/)).toBeInTheDocument();
    second.unmount();
    useStore.setState({ pendingDeletes: { graphs: [], nodes: ['audio/gone'] } });
    renderEditor('audio/gone');
    expect(screen.getByRole('heading', { name: 'Node type deleted' })).toBeInTheDocument();
  });

  it('renders in the light theme too', () => {
    seed();
    renderEditor('audio/dac', 'light');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('audio/dac');
  });
});

describe('NodeTypeEditor — header', () => {
  it('shows folder + name, description, category, usages and no dirty chip', () => {
    seed();
    renderEditor();
    const h1 = screen.getByRole('heading', { level: 1 });
    expect(h1).toHaveTextContent('audio/dac');
    expect(screen.getAllByText('Speakers').length).toBeGreaterThan(0);
    expect(screen.getByLabelText('Category Audio')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Used by 2 nodes — show usages' })).toBeInTheDocument();
    expect(screen.queryByText('Unsaved')).toBeNull();
  });

  it('shows Unsaved once edited, and the usage chip for unused types', async () => {
    const user = setupUser();
    seed();
    renderEditor('audio/osc');
    expect(screen.getByRole('button', { name: 'Not used yet — show usages' })).toBeInTheDocument();
    await user.type(screen.getByLabelText('Description'), 'x');
    expect(screen.getByText('Unsaved')).toBeInTheDocument();
  });

  it('marks special types', () => {
    seed({ types: { output: makeNodeType({ description: 'The app' }) } });
    renderEditor('output');
    expect(screen.getByText('Built-in special type')).toBeInTheDocument();
    expect(screen.getByText(/This is the app itself/)).toBeInTheDocument();
  });

  it('names the usage count correctly for one node', () => {
    seed({ graphs: { main: makeGraph([makeNode('dac1', 'audio/dac')]) } });
    renderEditor();
    expect(screen.getByRole('button', { name: 'Used by 1 node — show usages' })).toHaveTextContent('Used by 1 node');
  });
});

describe('NodeTypeEditor — appearance fields', () => {
  it('edits the description (coalesced into one undo step) and undo/redo via the header', async () => {
    const user = setupUser();
    freezeClock();
    seed();
    renderEditor();
    const field = screen.getByLabelText('Description');
    await user.clear(field);
    await user.type(field, 'Loud speakers');
    expect(doc().description).toBe('Loud speakers');
    expect(useStore.getState().nodeTypes['audio/dac'].dirty).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(doc().description).toBe('Speakers');
    expect(useStore.getState().nodeTypes['audio/dac'].dirty).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Redo' }));
    expect(doc().description).toBe('Loud speakers');
  });

  it('clearing the description removes the key', async () => {
    const user = setupUser();
    seed();
    renderEditor();
    await user.clear(screen.getByLabelText('Description'));
    expect('description' in doc()).toBe(false);
  });

  it('edits the category with suggestions from existing categories', async () => {
    const user = setupUser();
    seed();
    renderEditor();
    const input = screen.getByRole('combobox', { name: 'Category' });
    await user.clear(input);
    expect('category' in doc()).toBe(false);
    await user.type(input, 'U');
    const listbox = await screen.findByRole('listbox');
    await user.click(within(listbox).getByText('UI'));
    expect(doc().category).toBe('UI');
  });

  it('picks a swatch color, types a hex value, rejects garbage, resets to default', async () => {
    const user = setupUser();
    seed();
    renderEditor();
    await user.click(screen.getByRole('button', { name: 'Blue (UI) #42a5f5' }));
    expect(doc().color).toBe('#42a5f5');
    expect(screen.getByRole('button', { name: 'Blue (UI) #42a5f5' })).toHaveAttribute('aria-pressed', 'true');
    const hex = screen.getByLabelText('Color');
    await user.clear(hex);
    await user.type(hex, 'ABC{Enter}');
    expect(doc().color).toBe('#aabbcc');
    expect(hex).toHaveValue('#aabbcc');
    await user.clear(hex);
    await user.type(hex, 'nope nope{Enter}');
    expect(screen.getByText(/Not a color/)).toBeInTheDocument();
    expect(doc().color).toBe('#aabbcc');
    await user.keyboard('{Escape}');
    expect(hex).toHaveValue('#aabbcc');
    await user.click(screen.getByRole('button', { name: 'Reset color to default' }));
    expect('color' in doc()).toBe(false);
  });

  it('the native color picker sets a color', () => {
    seed();
    renderEditor();
    fireEvent.change(screen.getByLabelText('Pick a custom color'), { target: { value: '#123abc' } });
    expect(doc().color).toBe('#123abc');
  });

  it('dragging through the native color picker is one undo step', async () => {
    const user = setupUser();
    freezeClock();
    seed();
    renderEditor();
    const picker = screen.getByLabelText('Pick a custom color');
    for (const v of ['#111111', '#222222', '#333333', '#444444']) fireEvent.change(picker, { target: { value: v } });
    expect(doc().color).toBe('#444444');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(doc().color).toBe('#7e57c2');
  });

  it.each(['tomato', 'rebeccapurple', 'hsl(200 50% 50%)', 'rgb(10 20 30 / 50%)'])('shows a type whose color is %s (from the file or typed) without crashing', async (color) => {
    const user = setupUser();
    seed({ types: { 'audio/dac': { ...DAC, color } } });
    renderEditor();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('audio/dac');
    expect(screen.getByTestId('node-preview')).toBeInTheDocument();
    // …and typing one into the color field keeps working too.
    const hex = screen.getByLabelText('Color');
    await user.clear(hex);
    await user.type(hex, 'orchid{Enter}');
    expect(doc().color).toBe('orchid');
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('audio/dac');
  });

  it('a Save / Compile applies a typed color first (store flush)', async () => {
    const user = setupUser();
    seed();
    renderEditor();
    const hex = screen.getByLabelText('Color');
    await user.clear(hex);
    await user.type(hex, '#123456');
    expect(doc().color).toBe('#7e57c2');
    act(() => useStore.getState().flushPendingEdits());
    expect(doc().color).toBe('#123456');
  });

  it('refuses colors the canvas cannot show (oklch() …) with a hint', async () => {
    const user = setupUser();
    seed();
    renderEditor();
    const hex = screen.getByLabelText('Color');
    await user.clear(hex);
    await user.type(hex, 'oklch(0.7 0.1 200){Enter}');
    expect(screen.getByText(/Not a color/)).toBeInTheDocument();
    expect(doc().color).toBe('#7e57c2');
  });

  it('edits the icon; unknown names are kept with a hint; known spellings are canonicalized on blur', async () => {
    const user = setupUser();
    seed();
    renderEditor();
    const input = screen.getByRole('combobox', { name: 'Icon' });
    await user.clear(input);
    await user.type(input, 'nonexistent_icon');
    expect(doc().icon).toBe('nonexistent_icon');
    expect(screen.getByText(/Unknown icon/)).toBeInTheDocument();
    await user.clear(input);
    await user.type(input, 'Graphic-Eq');
    await user.tab();
    expect(doc().icon).toBe('graphic_eq');
  });

  it('shows a live preview of the node with its ports', () => {
    seed();
    renderEditor();
    const preview = screen.getByTestId('node-preview');
    expect(preview).toHaveTextContent('dac');
    expect(preview).toHaveTextContent('left');
    expect(preview).toHaveTextContent('volume');
  });
});

describe('NodeTypeEditor — core fields', () => {
  it('shows the four fields and writes CodeMirror edits to the store', async () => {
    seed();
    const { container } = renderEditor();
    for (const f of ['function', 'approach', 'deliverables', 'preconditions']) expect(container.querySelector(`[data-field="${f}"] .cm-editor`)).not.toBeNull();
    const fn = container.querySelector('[data-field="function"]') as HTMLElement;
    expect(cmText(fn)).toBe('Plays **audio**.');
    await setCm(fn, 'Makes *noise*.');
    expect(doc().function).toBe('Makes *noise*.');
    const pre = container.querySelector('[data-field="preconditions"]') as HTMLElement;
    await setCm(pre, '');
    expect(doc().preconditions).toBe('');
  });

  it('toggles a markdown preview', async () => {
    const user = setupUser();
    seed();
    const { container } = renderEditor();
    const fn = container.querySelector('[data-field="function"]') as HTMLElement;
    await user.click(within(fn).getByRole('button', { name: 'Preview' }));
    const preview = screen.getByTestId('preview-function');
    expect(within(preview).getByText('audio').tagName).toBe('STRONG');
    expect(fn.querySelector('.cm-editor')).toBeNull();
    await user.click(within(fn).getByRole('button', { name: 'Write' }));
    expect(fn.querySelector('.cm-editor')).not.toBeNull();
  });

  it('preview of an empty field says so', async () => {
    const user = setupUser();
    seed();
    const { container } = renderEditor('audio/osc');
    const ap = container.querySelector('[data-field="approach"]') as HTMLElement;
    await user.click(within(ap).getByRole('button', { name: 'Preview' }));
    expect(within(ap).getByText('Nothing written yet.')).toBeInTheDocument();
  });

  it('follows external changes (e.g. undo) in the CodeMirror value', async () => {
    seed();
    const { container } = renderEditor();
    act(() => useStore.getState().updateNodeType('audio/dac', (d) => ({ ...d, approach: 'Changed elsewhere' })));
    await waitFor(() => expect(cmText(container.querySelector('[data-field="approach"]') as HTMLElement)).toBe('Changed elsewhere'));
  });
});

describe('NodeTypeEditor — default ports', () => {
  it('lists inputs with extra keys and an empty outputs state', () => {
    seed();
    renderEditor();
    const inputs = screen.getByRole('list', { name: 'Inputs' });
    expect(within(inputs).getAllByRole('listitem')).toHaveLength(3);
    expect(screen.getByLabelText('Input 1 name')).toHaveValue('left');
    expect(screen.getByLabelText('Input 1 description')).toHaveValue('L');
    expect(screen.getByText('default: 0.8')).toBeInTheDocument();
    expect(screen.getByText('No default outputs.')).toBeInTheDocument();
  });

  it('adds a port (focused, unique name), renames and describes it', async () => {
    const user = setupUser();
    seed();
    renderEditor();
    await user.click(screen.getByRole('button', { name: 'Add output' }));
    expect(doc().outputs).toEqual([{ name: 'out' }]);
    const name = screen.getByLabelText('Output 1 name');
    expect(name).toHaveFocus();
    await user.clear(name);
    await user.type(name, 'signal');
    await user.type(screen.getByLabelText('Output 1 description'), 'Audio');
    expect(doc().outputs).toEqual([{ name: 'signal', description: 'Audio' }]);
    await user.click(screen.getByRole('button', { name: 'Add output' }));
    await user.click(screen.getByRole('button', { name: 'Add output' }));
    expect(doc().outputs!.map((p) => p.name)).toEqual(['signal', 'out', 'out2']);
  });

  it('moves ports with buttons and Alt+arrows, and removes them', async () => {
    const user = setupUser();
    seed();
    renderEditor();
    await user.click(screen.getByRole('button', { name: 'Move input 1 down' }));
    expect(doc().inputs!.map((p) => p.name)).toEqual(['right', 'left', 'volume']);
    expect(screen.getByRole('button', { name: 'Move input 1 up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move input 3 down' })).toBeDisabled();
    screen.getByLabelText('Input 3 name').focus();
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(doc().inputs!.map((p) => p.name)).toEqual(['right', 'volume', 'left']);
    expect(screen.getByLabelText('Input 2 name')).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Remove input 2' }));
    expect(doc().inputs!.map((p) => p.name)).toEqual(['right', 'left']);
    expect(doc().inputs![1]).toEqual({ name: 'left', description: 'L' });
  });

  it('reorders by drag and drop', () => {
    seed();
    const { container } = renderEditor();
    const rows = container.querySelectorAll('[data-ports="input"] [data-port-row]');
    const handle = rows[0].querySelector('[draggable="true"]') as HTMLElement;
    fireEvent.dragStart(handle, { dataTransfer: { effectAllowed: '', setData: () => {} } });
    fireEvent.dragOver(rows[2]);
    fireEvent.drop(rows[2]);
    expect(doc().inputs!.map((p) => p.name)).toEqual(['right', 'volume', 'left']);
  });

  it('flags duplicate names inline and in the problem list', async () => {
    const user = setupUser();
    seed();
    renderEditor();
    const second = screen.getByLabelText('Input 2 name');
    await user.clear(second);
    await user.type(second, 'left');
    expect(screen.getAllByText('"left" is already used on this side')).toHaveLength(2);
    expect(within(screen.getByRole('list', { name: 'Problems' })).getByText(/left/)).toBeInTheDocument();
  });

  it('port descriptions wrap instead of being cut off, and Enter does not add a line break', async () => {
    const user = setupUser();
    const long = 'Audio signal (AudioNode) for the left channel — several wires are summed, like a mixer';
    seed({ types: { 'audio/dac': { ...DAC, inputs: [{ name: 'left', description: long }] } } });
    renderEditor();
    const field = screen.getByLabelText('Input 1 description');
    expect(field.tagName).toBe('TEXTAREA');
    expect(field).toHaveValue(long);
    await user.type(field, '{Enter}!');
    expect(doc().inputs![0].description).toBe(`${long}!`);
  });

  it('removing the last port of a list that was not on disk drops the key again', async () => {
    const user = setupUser();
    seed({ types: { 'x/y': makeNodeType() } });
    renderEditor('x/y');
    await user.click(screen.getByRole('button', { name: 'Add input' }));
    expect(doc('x/y').inputs).toEqual([{ name: 'in' }]);
    await user.click(screen.getByRole('button', { name: 'Remove input 1' }));
    expect('inputs' in doc('x/y')).toBe(false);
    expect(useStore.getState().nodeTypes['x/y'].dirty).toBe(false);
  });
});

