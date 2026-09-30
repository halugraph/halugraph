import { act, screen, waitFor, within } from '@testing-library/react';
import { serializeNodeTypeYaml } from '../../../shared';
import type { Diagnostic, NodeTypeDef } from '../../../shared/types';
import { api } from '../../api/client';
import { registerCommand } from '../../commands/registry';
import { onUiEvent, takePendingAddNode } from '../../state/events';
import { useStore, type DocState } from '../../state/store';
import { useUi } from '../../state/ui';
import { attachDockApi, workbench } from '../../state/workbench';
import { makeNodeType, makeServerState } from '../../test/fixtures';
import { DAC, answerDialog, cmText, doc, docState, renderEditor, seed, setCm, setupEditorTests, setupUser } from './testUtils';

setupEditorTests();

describe('NodeTypeEditor — YAML tab', () => {
  it('shows the serialized YAML and applies valid edits', async () => {
    const user = setupUser();
    seed();
    const { container } = renderEditor();
    await user.click(screen.getByRole('tab', { name: 'YAML' }));
    expect(cmText(container)).toBe(serializeNodeTypeYaml(DAC));
    expect(screen.getByTestId('yaml-status')).toHaveTextContent('Applied');
    await setCm(container, 'description: From YAML\nfunction: Does it\n');
    expect(doc().description).toBe('From YAML');
    expect(doc().function).toBe('Does it');
    expect(doc().inputs).toBeUndefined();
  });

  it('does not apply invalid YAML and lists the errors with line numbers', async () => {
    const user = setupUser();
    seed();
    const { container } = renderEditor();
    await user.click(screen.getByRole('tab', { name: 'YAML' }));
    await setCm(container, 'description: [broken\n');
    expect(doc().description).toBe('Speakers');
    expect(screen.getByTestId('yaml-status')).toHaveTextContent(/error/);
    expect(within(screen.getByRole('list', { name: 'YAML problems' })).getAllByText(/line \d+/).length).toBeGreaterThan(0);
  });

  it('warnings still apply', async () => {
    const user = setupUser();
    seed();
    const { container } = renderEditor();
    await user.click(screen.getByRole('tab', { name: 'YAML' }));
    await setCm(container, 'function: a\nFunction: b\n');
    expect(doc().function).toBe('a');
    expect(screen.getByTestId('yaml-status')).toHaveTextContent('1 warning');
  });

  it('follows changes made elsewhere and can reformat', async () => {
    const user = setupUser();
    seed();
    const { container } = renderEditor();
    await user.click(screen.getByRole('tab', { name: 'YAML' }));
    act(() => useStore.getState().updateNodeType('audio/dac', (d) => ({ ...d, description: 'External' })));
    await waitFor(() => expect(cmText(container)).toContain('description: External'));
    await setCm(container, 'description:    External\n');
    expect(screen.getByRole('button', { name: 'Reformat' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Reformat' }));
    // @uiw/react-codemirror holds external value updates for 200 ticks of a 1 ms setInterval after the last
    // edit: ~0.2 s on Linux, but ~3 s on Windows, where Node's timers tick every ~15.6 ms
    await waitFor(() => expect(cmText(container)).toBe(serializeNodeTypeYaml(doc())), { timeout: 8000 });
    expect(screen.getByRole('button', { name: 'Reformat' })).toBeDisabled();
  });

  describe('a file on disk that is not valid YAML', () => {
    const RAW = 'description: Speakers\nfunction: |\n  Plays audio.\ninputs: [left, right\n';
    const yamlError: Diagnostic = {
      id: 'yaml:yaml-syntax:audio/dac:4:9',
      severity: 'error',
      code: 'yaml-syntax',
      message: 'Missing , or ] in flow sequence',
      source: 'yaml',
      nodeType: 'audio/dac',
      file: 'nodes/audio/dac.yaml',
      line: 4,
      column: 9,
    };
    // What the server could read of RAW: the ports are lost.
    const readable = makeNodeType({ description: 'Speakers', function: 'Plays audio.\n' });
    const broken = (patch: Partial<DocState<NodeTypeDef>> = {}) => docState('audio/dac', readable, { diagnostics: [yamlError], file: 'nodes/audio/dac.yaml', ...patch });
    const nodeResponse = (text: string) => ({ name: 'audio/dac', file: 'nodes/audio/dac.yaml', text, nodeType: readable, diagnostics: [yamlError] });

    it('the YAML tab shows the file as it is on disk (not what could be read of it), and a fix applies', async () => {
      const user = setupUser();
      seed({ types: { 'audio/dac': broken() } });
      const getNode = vi.spyOn(api, 'getNode').mockResolvedValue(nodeResponse(RAW));
      const { container } = renderEditor();
      // The Definition tab points there.
      await user.click(screen.getByRole('button', { name: 'Fix it in the YAML tab' }));
      expect(screen.getByRole('tab', { name: 'YAML' })).toHaveAttribute('aria-selected', 'true');
      await waitFor(() => expect(cmText(container)).toBe(RAW));
      expect(getNode).toHaveBeenCalledWith('audio/dac');
      expect(screen.getByText(/this is the file as it is on disk/i)).toBeInTheDocument();
      expect(screen.getByTestId('yaml-status')).toHaveTextContent(/error/);
      // Nothing was applied: the doc is what the server read, still clean.
      expect(useStore.getState().nodeTypes['audio/dac'].dirty).toBe(false);
      await setCm(container, RAW.replace('right\n', 'right]\n'));
      expect(doc().inputs).toEqual([{ name: 'left' }, { name: 'right' }]);
      expect(screen.queryByText(/this is the file as it is on disk/i)).not.toBeInTheDocument();
    });

    it('a repair that changes nothing the form shows (e.g. a missing bracket) is written by the next Save (no direct file write)', async () => {
      // The YAML reader often recovers everything from a small slip, so the fixed text equals what
      // the form already has: the type is marked for rewrite, so Save writes the (valid) file.
      const user = setupUser();
      seed({ types: { 'audio/dac': broken() } });
      vi.spyOn(api, 'getNode').mockResolvedValue(nodeResponse(RAW));
      const putNode = vi.spyOn(api, 'putNode').mockResolvedValue(undefined);
      const save = vi.spyOn(api, 'save').mockResolvedValue({ commit: 'c0ffee', message: 'Save', written: [], deleted: [] });
      vi.spyOn(api, 'history').mockResolvedValue({ commits: [] });
      const runSave = vi.fn();
      const offCmd = registerCommand({ id: 'file.save', title: 'Save', category: 'File', run: runSave });
      const { container } = renderEditor();
      await user.click(screen.getByRole('tab', { name: 'YAML' }));
      await waitFor(() => expect(cmText(container)).toBe(RAW));
      expect(useStore.getState().isDirty()).toBe(false);
      const fixed = serializeNodeTypeYaml(readable);
      await setCm(container, fixed);
      // unsaved now (tab dot, Save button), although the content is what the form had
      expect(useStore.getState().nodeTypes['audio/dac']).toMatchObject({ dirty: true, rewrite: true });
      expect(useStore.getState().isDirty()).toBe(true);
      expect(screen.getByText(/save.*writes the repaired file/i)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Save' }));
      expect(runSave).toHaveBeenCalledTimes(1);
      await act(async () => {
        await useStore.getState().save();
      });
      expect(save.mock.calls[0][0].nodes).toEqual({ 'audio/dac': readable });
      expect(putNode).not.toHaveBeenCalled();
      expect(useStore.getState().nodeTypes['audio/dac'].dirty).toBe(false);
      offCmd();
    });

    it('never replaces what you already typed when the file arrives late', async () => {
      const user = setupUser();
      seed({ types: { 'audio/dac': broken() } });
      let resolve!: (v: ReturnType<typeof nodeResponse>) => void;
      vi.spyOn(api, 'getNode').mockReturnValue(new Promise((r) => (resolve = r)));
      const { container } = renderEditor();
      await user.click(screen.getByRole('tab', { name: 'YAML' }));
      // Half-typed (not valid yet, so nothing is applied and the type stays clean).
      await setCm(container, 'description: [still typing\n');
      expect(useStore.getState().nodeTypes['audio/dac'].dirty).toBe(false);
      await act(async () => resolve(nodeResponse(RAW)));
      expect(cmText(container)).toBe('description: [still typing\n');
      expect(screen.queryByText(/this is the file as it is on disk/i)).not.toBeInTheDocument();
    });

    it('falls back to the readable part when the file cannot be loaded', async () => {
      const user = setupUser();
      seed({ types: { 'audio/dac': broken() } });
      const getNode = vi.spyOn(api, 'getNode').mockRejectedValue(new Error('offline'));
      const { container } = renderEditor();
      await user.click(screen.getByRole('tab', { name: 'YAML' }));
      await waitFor(() => expect(getNode).toHaveBeenCalled());
      await act(async () => {});
      expect(cmText(container)).toBe(serializeNodeTypeYaml(readable));
    });

    it('does not fetch for clean files, or when the type has unsaved edits (they are what Save writes)', async () => {
      const user = setupUser();
      seed({ types: { 'audio/dac': broken({ dirty: true }), 'audio/osc': makeNodeType() } });
      const getNode = vi.spyOn(api, 'getNode').mockResolvedValue(nodeResponse(RAW));
      const { container, unmount } = renderEditor();
      await user.click(screen.getByRole('tab', { name: 'YAML' }));
      expect(cmText(container)).toBe(serializeNodeTypeYaml(readable));
      unmount();
      renderEditor('audio/osc');
      await user.click(screen.getByRole('tab', { name: 'YAML' }));
      expect(getNode).not.toHaveBeenCalled();
    });
  });

  it('the form shows what the YAML tab applied', async () => {
    const user = setupUser();
    seed();
    const { container } = renderEditor();
    await user.click(screen.getByRole('tab', { name: 'YAML' }));
    await setCm(container, serializeNodeTypeYaml({ ...DAC, description: 'Round trip' }));
    await user.click(screen.getByRole('tab', { name: /Definition/ }));
    expect(screen.getByLabelText('Description')).toHaveValue('Round trip');
  });
});

describe('NodeTypeEditor — usages & adding', () => {
  it('lists usages per graph; clicking a node reveals it, clicking a graph opens it', async () => {
    const user = setupUser();
    seed();
    const reveal = vi.spyOn(workbench, 'revealNode').mockImplementation(() => {});
    const open = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    renderEditor();
    const list = screen.getByRole('list', { name: 'Usages' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Reveal node dac1 in main' }));
    expect(reveal).toHaveBeenCalledWith('main', 'dac1');
    expect(screen.getByText('Speakers · dac1')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Open graph synth/voice' }));
    expect(open).toHaveBeenCalledWith('synth/voice');
  });

  it('adds to the active graph (requestAddNode + open)', async () => {
    const user = setupUser();
    seed({ activeGraph: 'synth/voice' });
    const open = vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    const seen: unknown[] = [];
    const off = onUiEvent('addNode', (e) => seen.push(e));
    renderEditor();
    await user.click(screen.getByRole('button', { name: 'Add to graph synth/voice' }));
    expect(seen).toEqual([{ graph: 'synth/voice', type: 'audio/dac' }]);
    expect(takePendingAddNode('synth/voice')).toEqual([{ graph: 'synth/voice', type: 'audio/dac' }]);
    expect(open).toHaveBeenCalledWith('synth/voice');
    off();
  });

  it('falls back to the main graph and offers every graph in the menu', async () => {
    const user = setupUser();
    seed({ activeGraph: null });
    vi.spyOn(workbench, 'openGraph').mockImplementation(() => {});
    renderEditor();
    expect(screen.getByRole('button', { name: 'Add to graph main' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Add to another graph' }));
    await user.click(await screen.findByRole('menuitem', { name: /synth\/voice/ }));
    expect(takePendingAddNode('synth/voice')).toEqual([{ graph: 'synth/voice', type: 'audio/dac' }]);
  });

  it('is disabled without graphs', () => {
    seed({ graphs: {}, activeGraph: null });
    renderEditor();
    for (const b of screen.getAllByRole('button', { name: 'Add to graph' })) expect(b).toBeDisabled();
    for (const b of screen.getAllByRole('button', { name: 'Add to another graph' })) expect(b).toBeDisabled();
  });

  it('the usages chip switches back to the form', async () => {
    const user = setupUser();
    seed();
    renderEditor();
    await user.click(screen.getByRole('tab', { name: 'YAML' }));
    await user.click(screen.getByRole('button', { name: /show usages/ }));
    expect(screen.getByRole('list', { name: 'Usages' })).toBeInTheDocument();
  });
});

describe('NodeTypeEditor — validation, conflicts, agent problems', () => {
  it('shows validator problems (no function) and counts them on the tab', () => {
    seed({ types: { 'x/y': makeNodeType({ function: '' }) } });
    renderEditor('x/y');
    expect(within(screen.getByRole('list', { name: 'Problems' })).getByText(/has no function/)).toBeInTheDocument();
    expect(screen.getByLabelText('1 problems')).toBeInTheDocument();
  });

  it('shows YAML diagnostics from disk and agent-reported problems for this type', () => {
    seed({
      types: {
        'audio/dac': docState('audio/dac', DAC, {
          diagnostics: [{ id: 'yaml:a', severity: 'warning', code: 'yaml-duplicate-key', message: 'Duplicate key "Function"', source: 'yaml', line: 3 }],
        }),
      },
    });
    useStore.setState({
      server: makeServerState({
        diagnostics: [
          { id: 'agent:1', severity: 'error', code: 'x', message: 'dac approach contradicts preconditions', source: 'agent', nodeType: 'audio/dac' },
          { id: 'agent:2', severity: 'error', code: 'x', message: 'other type problem', source: 'agent', nodeType: 'ui/button' },
        ],
      }),
    });
    renderEditor();
    const problems = screen.getByRole('list', { name: 'Problems' });
    expect(within(problems).getByText('Duplicate key "Function"')).toBeInTheDocument();
    expect(within(problems).getByText('dac approach contradicts preconditions')).toBeInTheDocument();
    expect(within(problems).queryByText('other type problem')).toBeNull();
  });

  it('shows a conflict banner with Reload / Keep mine', async () => {
    const user = setupUser();
    seed({ types: { 'audio/dac': docState('audio/dac', DAC, { conflict: true, dirty: true }) } });
    const resolve = vi.fn(async () => {});
    useStore.setState({ resolveConflict: resolve });
    renderEditor();
    expect(screen.getByText(/changed on disk/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reload' }));
    expect(resolve).toHaveBeenCalledWith('node', 'audio/dac', 'reload');
    await user.click(screen.getByRole('button', { name: 'Keep mine' }));
    expect(resolve).toHaveBeenCalledWith('node', 'audio/dac', 'keep');
  });

  it('a failing reload shows an error toast instead of an unhandled rejection', async () => {
    const user = setupUser();
    seed({ types: { 'audio/dac': docState('audio/dac', DAC, { conflict: true, dirty: true, onDisk: false }) } });
    useStore.setState({ resolveConflict: vi.fn(async () => Promise.reject(new Error('offline'))) });
    renderEditor();
    await user.click(screen.getByRole('button', { name: 'Discard mine' }));
    await waitFor(() => expect(useUi.getState().toasts.some((t) => t.message.includes('offline'))).toBe(true));
  });
});

describe('NodeTypeEditor — more actions', () => {
  it('renames through a dialog (store.renameNodeType)', async () => {
    const user = setupUser();
    seed();
    renderEditor();
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Rename…' }));
    await answerDialog('Rename', ' audio/speakers.yaml ');
    expect(useStore.getState().nodeTypes['audio/speakers']).toBeDefined();
    expect(useStore.getState().nodeTypes['audio/dac']).toBeUndefined();
    expect(useStore.getState().graphs.main.doc.nodes[1].type).toBe('audio/speakers');
  });

  it('refuses to rename onto an existing type', async () => {
    const user = setupUser();
    seed();
    renderEditor();
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Rename…' }));
    await answerDialog('Rename', 'audio/osc');
    expect(useStore.getState().nodeTypes['audio/dac']).toBeDefined();
    expect(useUi.getState().toasts.some((t) => t.message.includes('already exists'))).toBe(true);
  });

  // The server refuses names that differ only in case (macOS / Windows file systems), like the Explorer.
  it.each([
    ['Rename…', 'Rename', 'Audio/OSC', /already exists/],
    ['Rename…', 'Rename', 'audio/DAC', /letter case/],
    ['Rename…', 'Rename', 'audio/my synth', /space/i],
    ['Duplicate…', 'Duplicate', 'UI/Button', /already exists/],
  ])('%s refuses %s → "%s" with a clear message', async (item, action, to, message) => {
    const user = setupUser();
    seed();
    const openType = vi.spyOn(workbench, 'openNodeType').mockImplementation(() => {});
    renderEditor();
    const before = Object.keys(useStore.getState().nodeTypes).sort();
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.click(screen.getByRole('menuitem', { name: item }));
    await answerDialog(action, to);
    expect(Object.keys(useStore.getState().nodeTypes).sort()).toEqual(before);
    expect(useUi.getState().toasts.some((t) => message.test(t.message))).toBe(true);
    expect(openType).not.toHaveBeenCalled();
  });

  it('duplicates and opens the copy', async () => {
    const user = setupUser();
    seed();
    const openType = vi.spyOn(workbench, 'openNodeType').mockImplementation(() => {});
    renderEditor();
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Duplicate…' }));
    expect(useUi.getState().localDialogs[0].input?.default).toBe('audio/dac-copy');
    await answerDialog('Duplicate', 'audio/dac-copy');
    expect(useStore.getState().nodeTypes['audio/dac-copy'].doc).toEqual(DAC);
    expect(useStore.getState().nodeTypes['audio/dac-copy'].doc).not.toBe(DAC);
    expect(openType).toHaveBeenCalledWith('audio/dac-copy');
  });

  it('deletes after confirmation (mentioning usages) and not when cancelled', async () => {
    const user = setupUser();
    seed();
    renderEditor();
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    expect(useUi.getState().localDialogs[0].markdown).toMatch(/2 nodes use/);
    await answerDialog('Cancel');
    expect(useStore.getState().nodeTypes['audio/dac']).toBeDefined();
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Delete…' }));
    await answerDialog('Delete');
    expect(useStore.getState().nodeTypes['audio/dac']).toBeUndefined();
    expect(useStore.getState().pendingDeletes.nodes).toContain('audio/dac');
  });

  it('discard unsaved changes is only enabled when dirty and reloads from disk', async () => {
    const user = setupUser();
    seed();
    const reload = vi.fn(async () => {});
    useStore.setState({ reloadFromDisk: reload });
    renderEditor();
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    expect(screen.getByRole('menuitem', { name: 'Discard unsaved changes' })).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Escape}');
    await user.type(screen.getByLabelText('Description'), '!');
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Discard unsaved changes' }));
    expect(reload).toHaveBeenCalledWith('node', 'audio/dac');
  });

  // Like the Explorer (panels/explorer/actions.ts lockedReason): vibegraph and the compiler rely on
  // the six special types by name, so they can be edited and duplicated but never renamed or deleted.
  it.each(['output', 'comment', 'subgraph'])('built-in %s cannot be renamed or deleted (both say why)', async (name) => {
    const user = setupUser();
    seed({ types: { [name]: makeNodeType({ function: 'Built in.' }) } });
    renderEditor(name);
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    const rename = screen.getByRole('menuitem', { name: /Rename/ });
    const del = screen.getByRole('menuitem', { name: /Delete/ });
    for (const item of [rename, del]) {
      expect(item).toHaveAttribute('aria-disabled', 'true');
      expect(item).toHaveTextContent(/built-in/i);
    }
    expect(screen.getByRole('menuitem', { name: /Duplicate/ })).not.toHaveAttribute('aria-disabled');
    expect(useStore.getState().nodeTypes[name]).toBeDefined();
  });

  it('copies the YAML', async () => {
    const user = setupUser();
    seed();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderEditor();
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    await user.click(screen.getByRole('menuitem', { name: 'Copy YAML' }));
    expect(writeText).toHaveBeenCalledWith(serializeNodeTypeYaml(DAC));
  });
});

describe('NodeTypeEditor — keyboard', () => {
  it('takes focus on mount and Ctrl+Z / Ctrl+Shift+Z undo/redo outside text fields', async () => {
    const user = setupUser();
    seed();
    renderEditor();
    const root = screen.getByLabelText('Node type audio/dac');
    await waitFor(() => expect(root).toHaveFocus());
    await user.click(screen.getByRole('button', { name: 'Blue (UI) #42a5f5' }));
    expect(doc().color).toBe('#42a5f5');
    await user.keyboard('{Control>}z{/Control}');
    expect(doc().color).toBe('#7e57c2');
    await user.keyboard('{Control>}{Shift>}z{/Shift}{/Control}');
    expect(doc().color).toBe('#42a5f5');
  });

  it('takes the focus again whenever its tab becomes active — but never from its own fields', async () => {
    seed();
    let listener: ((e: { isActive: boolean }) => void) | null = null;
    const dispose = vi.fn();
    const panel = { api: { isActive: false, onDidActiveChange: (cb: (e: { isActive: boolean }) => void) => ((listener = cb), { dispose }) } };
    // A minimal stand-in for dockview: only getPanel(id) is used by the editor.
    attachDockApi({ getPanel: (id: string) => (id === 'node:audio/dac' ? panel : undefined) } as unknown as Parameters<typeof attachDockApi>[0]);
    const { unmount } = renderEditor();
    const root = screen.getByLabelText('Node type audio/dac');
    const outside = document.createElement('button');
    document.body.appendChild(outside);
    outside.focus();
    act(() => listener!({ isActive: true }));
    await waitFor(() => expect(root).toHaveFocus());
    const description = screen.getByLabelText('Description');
    description.focus();
    act(() => listener!({ isActive: true }));
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(description).toHaveFocus();
    unmount();
    expect(dispose).toHaveBeenCalled();
    outside.remove();
    attachDockApi(null);
  });

  it('Ctrl+Z inside a text field is left to the field', async () => {
    const user = setupUser();
    seed();
    renderEditor();
    await user.click(screen.getByRole('button', { name: 'Blue (UI) #42a5f5' }));
    screen.getByLabelText('Description').focus();
    await user.keyboard('{Control>}z{/Control}');
    expect(doc().color).toBe('#42a5f5');
  });
});
