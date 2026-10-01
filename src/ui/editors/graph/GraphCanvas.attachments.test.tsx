/**
 * Attachments on the graph canvas (M3, spec §12 Canvas): OS file drops, pasted screenshots, the
 * thumbnails toggle, node-menu items, inline audio lifecycle. The upload module is replaced at its
 * boundary (test-attachments.ts); its own behaviour is tested in state/attachments.test.ts.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { updateNode, type GraphDoc } from '../../../shared';
import { registerCommand } from '../../commands/registry';
import { onUiEvent } from '../../state/events';
import { useStore } from '../../state/store';
import { useUi } from '../../state/ui';
import { DROP_HINT, installFileDropGuard } from '../../attachments/fileDropGuard';
import { createAppTheme } from '../../theme';
import { __setAudioFactoryForTests, stopAudio, toggleAudio, useAudioPlayback } from './audioPlayback';
import { audioKey } from './attachmentsView';
import { clipboardToText, getInternalClipboard, setInternalClipboard } from './clipboard';
import { resetGraphEditorsForTests } from './commands';
import { fileDropLabel } from './GraphCanvas';
import { GraphEditor } from './GraphEditor';
import { useGraphPrefs } from './prefs';
import { att, fileTransfer, testFile, uiAttachmentsMock } from './test-attachments';
import { docNow, gnode, port, seedStore } from './test-utils';

vi.mock('../../state/attachments', async () => (await import('./test-attachments')).fakeUiAttachments());

const kick = att('kick', 'audio/wav', { role: 'embed' });
const photo = att('photo', 'image/png');

function base(): GraphDoc {
  return {
    description: '',
    nodes: [
      gnode('s1', 'ui/slider', { position: { x: 0, y: 0 } }),
      gnode('s2', 'ui/slider', { position: { x: 0, y: 300 }, attachments: [kick, photo] }),
      gnode('app', 'output', { inputs: [port('content')], outputs: [], position: { x: 400, y: 0 } }),
    ],
  };
}

function renderEditor() {
  const user = userEvent.setup();
  const utils = render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <div style={{ width: 1000, height: 700 }}>
        <GraphEditor name="main" />
      </div>
    </ThemeProvider>,
  );
  return { ...utils, user };
}

const canvas = () => screen.getByTestId('graph-canvas');
const sel = () => useStore.getState().selection;
const nodeEl = (id: string) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;
const toasts = () => useUi.getState().toasts;

async function ready() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
}

/** A right-click without travel (a menu opens on release). */
function rightClick(target: Element, x = 100, y = 100) {
  fireEvent.pointerDown(target, { button: 2, clientX: x, clientY: y, pointerId: 1 });
  window.dispatchEvent(new PointerEvent('pointerup', { clientX: x, clientY: y, button: 2 }));
  fireEvent.contextMenu(target, { button: 2, clientX: x, clientY: y });
}

async function focused() {
  const r = renderEditor();
  await ready();
  act(() => canvas().focus());
  return r;
}

/** A paste ClipboardEvent (jsdom has no ClipboardEvent / DataTransfer). */
function pasteEvent(opts: { text?: string; files?: File[] }) {
  const ev = new Event('paste', { bubbles: true, cancelable: true });
  const dt = fileTransfer(opts.files ?? []);
  Object.defineProperty(ev, 'clipboardData', { value: { ...dt, getData: (t: string) => (t === 'text/plain' ? (opts.text ?? '') : '') } });
  return ev;
}

beforeEach(() => {
  resetGraphEditorsForTests();
  seedStore({ main: base() });
  useStore.getState().setActiveGraph('main');
  const m = uiAttachmentsMock();
  m.attachFiles.mockReset().mockResolvedValue([]);
  m.createNodesForFiles.mockReset().mockResolvedValue([]);
});

afterEach(() => {
  resetGraphEditorsForTests();
  act(() => stopAudio());
});

describe('dropping OS files', () => {
  it('over a node: highlights it and says so; over empty canvas: the drop frame', async () => {
    renderEditor();
    await ready();
    const dataTransfer = fileTransfer([testFile('shot.png', 'image/png')]);
    expect(fireEvent.dragOver(nodeEl('s1'), { dataTransfer })).toBe(false); // prevented → drop allowed
    expect(nodeEl('s1').querySelector('.hlg-node')).toHaveClass('hlg-file-drop');
    expect(screen.getByTestId('file-drop-hint')).toHaveTextContent('Drop to attach to s1');
    expect(canvas()).toHaveAttribute('data-file-drop', 'node');
    expect(canvas()).not.toHaveAttribute('data-drop-target');
    expect(dataTransfer.dropEffect).toBe('copy');

    fireEvent.dragOver(canvas().querySelector('.react-flow__pane')!, { dataTransfer });
    expect(nodeEl('s1').querySelector('.hlg-node')).not.toHaveClass('hlg-file-drop');
    expect(screen.getByTestId('file-drop-hint')).toHaveTextContent('Drop to add a node for each file');
    expect(canvas()).toHaveAttribute('data-drop-target', 'true');
    expect(canvas()).toHaveAttribute('data-file-drop', 'canvas');

    fireEvent.dragLeave(canvas(), { dataTransfer, relatedTarget: document.body });
    expect(screen.queryByTestId('file-drop-hint')).toBeNull();
    expect(canvas()).not.toHaveAttribute('data-file-drop');
  });

  it('names the node by its label in the hint', async () => {
    useStore.getState().updateGraph('main', (g) => updateNode(g, 's1', { label: 'Volume' }), { history: false });
    renderEditor();
    await ready();
    fireEvent.dragOver(nodeEl('s1'), { dataTransfer: fileTransfer([testFile('a.png', 'image/png')]) });
    expect(screen.getByTestId('file-drop-hint')).toHaveTextContent('Drop to attach to Volume');
    expect(fileDropLabel({ kind: 'canvas' })).toBe('Drop to add a node for each file');
  });

  it('clears the highlight when the drag ends elsewhere', async () => {
    renderEditor();
    await ready();
    fireEvent.dragOver(nodeEl('s1'), { dataTransfer: fileTransfer([testFile('a.png', 'image/png')]) });
    act(() => void window.dispatchEvent(new Event('dragend')));
    expect(nodeEl('s1').querySelector('.hlg-node')).not.toHaveClass('hlg-file-drop');
    expect(screen.queryByTestId('file-drop-hint')).toBeNull();
  });

  it('on a node: attaches the files to it (one call = one undo step) and selects it', async () => {
    renderEditor();
    await ready();
    const files = [testFile('a.png', 'image/png'), testFile('b.wav', 'audio/wav')];
    const dataTransfer = fileTransfer(files);
    fireEvent.dragOver(nodeEl('s1'), { dataTransfer });
    fireEvent.drop(nodeEl('s1').querySelector('.hlg-node__title')!, { dataTransfer, clientX: 50, clientY: 20 });
    expect(screen.getByTestId('canvas-announcer')).toHaveTextContent('Attaching 2 files to s1');
    expect(uiAttachmentsMock().attachFiles).toHaveBeenCalledTimes(1);
    expect(uiAttachmentsMock().attachFiles).toHaveBeenCalledWith('main', 's1', files);
    await waitFor(() => expect(sel()).toMatchObject({ graph: 'main', nodes: ['s1'] }));
    expect(nodeEl('s1').querySelector('.hlg-node')).not.toHaveClass('hlg-file-drop');
  });

  it('a drop the canvas takes is claimed: the app-wide guard shows no "drop files on a node" hint for it', async () => {
    const off = installFileDropGuard(window);
    renderEditor();
    await ready();
    const dataTransfer = fileTransfer([testFile('a.png', 'image/png')]);
    fireEvent.dragOver(nodeEl('s1'), { dataTransfer });
    fireEvent.drop(nodeEl('s1').querySelector('.hlg-node__title')!, { dataTransfer, clientX: 50, clientY: 20 });
    expect(uiAttachmentsMock().attachFiles).toHaveBeenCalledTimes(1);
    expect(useUi.getState().toasts.map((t) => t.message)).not.toContain(DROP_HINT);
    off();
  });

  it('on empty canvas: creates a node per file at the drop point and selects them', async () => {
    uiAttachmentsMock().createNodesForFiles.mockImplementation(async () => {
      useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: [...g.nodes, gnode('audio1', 'media/audio')] }));
      return ['audio1'];
    });
    renderEditor();
    await ready();
    const files = [testFile('loop.ogg', 'audio/ogg')];
    fireEvent.drop(canvas().querySelector('.react-flow__pane')!, { dataTransfer: fileTransfer(files), clientX: 300, clientY: 200 });
    expect(screen.getByTestId('canvas-announcer')).toHaveTextContent('Adding “loop.ogg”');
    expect(uiAttachmentsMock().createNodesForFiles).toHaveBeenCalledWith('main', files, expect.objectContaining({ x: expect.any(Number), y: expect.any(Number) }), {});
    await waitFor(() => expect(sel().nodes).toEqual(['audio1']));
  });

  it('snaps the drop point when snapping is on', async () => {
    act(() => useGraphPrefs.getState().setSnap(true));
    renderEditor();
    await ready();
    fireEvent.drop(canvas().querySelector('.react-flow__pane')!, { dataTransfer: fileTransfer([testFile('a.png', 'image/png')]), clientX: 333, clientY: 211 });
    const at = uiAttachmentsMock().createNodesForFiles.mock.calls[0][2];
    expect(at.x % 20).toBe(0);
    expect(at.y % 20).toBe(0);
  });

  it('over the minimap / zoom controls: no target, but the browser must not open the file either', async () => {
    renderEditor();
    await ready();
    const controls = canvas().querySelector('.react-flow__controls')!;
    const dataTransfer = fileTransfer([testFile('a.png', 'image/png')]);
    expect(fireEvent.dragOver(controls, { dataTransfer })).toBe(false);
    expect(dataTransfer.dropEffect).toBe('none');
    expect(screen.queryByTestId('file-drop-hint')).toBeNull();
    expect(fireEvent.drop(controls, { dataTransfer })).toBe(false);
    expect(uiAttachmentsMock().attachFiles).not.toHaveBeenCalled();
    expect(uiAttachmentsMock().createNodesForFiles).not.toHaveBeenCalled();
  });

  it('library drops keep working (a node type is not a file drag)', async () => {
    renderEditor();
    await ready();
    const dataTransfer = { types: ['application/x-halugraph-node-type'], getData: (t: string) => (t === 'application/x-halugraph-node-type' ? 'ui/button' : ''), dropEffect: 'none' };
    fireEvent.dragOver(canvas(), { dataTransfer });
    expect(screen.getByText('Drop to add it here')).toBeInTheDocument();
    fireEvent.drop(canvas(), { dataTransfer, clientX: 300, clientY: 200 });
    expect(docNow().nodes.some((n) => n.id === 'button1')).toBe(true);
    expect(uiAttachmentsMock().createNodesForFiles).not.toHaveBeenCalled();
  });

  it('a drag of files with no files readable (a folder, a denied drag) does nothing', async () => {
    renderEditor();
    await ready();
    const dataTransfer = { ...fileTransfer([]), types: ['Files'] };
    fireEvent.drop(canvas().querySelector('.react-flow__pane')!, { dataTransfer });
    expect(uiAttachmentsMock().createNodesForFiles).not.toHaveBeenCalled();
  });
});

describe('pasting files (Ctrl+V with a screenshot)', () => {
  it('exactly one node selected → attached to it', async () => {
    await focused();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1'], edges: [] }));
    const shot = testFile('image.png', 'image/png');
    const ev = pasteEvent({ files: [shot] });
    act(() => void document.dispatchEvent(ev));
    expect(ev.defaultPrevented).toBe(true);
    expect(uiAttachmentsMock().attachFiles).toHaveBeenCalledWith('main', 's1', [expect.any(File)]);
    expect(uiAttachmentsMock().createNodesForFiles).not.toHaveBeenCalled();
  });

  it('names a pasted "image.png" like the Inspector does ("screenshot.png"); real file names are kept', async () => {
    await focused();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1'], edges: [] }));
    const kept = testFile('layout v2.png', 'image/png');
    act(() => void document.dispatchEvent(pasteEvent({ files: [testFile('image.png', 'image/png', 'png!'), kept] })));
    const [, , files] = uiAttachmentsMock().attachFiles.mock.calls[0];
    expect(files.map((f: File) => f.name)).toEqual(['screenshot.png', 'layout v2.png']);
    expect(files[0].type).toBe('image/png');
    expect(files[0].size).toBe(4);
    expect(files[1]).toBe(kept);
    // nothing selected → the sticky gets the same name
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: [], edges: [] }));
    act(() => void document.dispatchEvent(pasteEvent({ files: [testFile('image.jpeg', 'image/jpeg')] })));
    expect(uiAttachmentsMock().createNodesForFiles.mock.calls[0][1].map((f: File) => f.name)).toEqual(['screenshot.jpeg']);
  });

  it('nothing selected → a sticky holding it (asReference) near the pointer, offset on repeats', async () => {
    await focused();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: [], edges: [] }));
    fireEvent.pointerMove(canvas(), { clientX: 400, clientY: 300 });
    act(() => void document.dispatchEvent(pasteEvent({ files: [testFile('image.png', 'image/png')] })));
    act(() => void document.dispatchEvent(pasteEvent({ files: [testFile('image.png', 'image/png')] })));
    const calls = uiAttachmentsMock().createNodesForFiles.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][3]).toEqual({ asReference: true });
    expect(calls[1][2].x - calls[0][2].x).toBe(40);
    expect(calls[1][2].y - calls[0][2].y).toBe(40);
  });

  it('a screenshot wins over nodes copied earlier in halugraph (its paste event has no text)', async () => {
    await focused();
    setInternalClipboard({ halugraphClipboard: 1, nodes: [gnode('copied', 'ui/slider')] });
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: [], edges: [] }));
    act(() => void document.dispatchEvent(pasteEvent({ files: [testFile('image.png', 'image/png')] })));
    expect(uiAttachmentsMock().createNodesForFiles).toHaveBeenCalledTimes(1);
    expect(docNow().nodes.map((n) => n.id)).not.toContain('copied1');
  });

  it('halugraph nodes on the clipboard win over files (node paste unchanged)', async () => {
    await focused();
    const text = clipboardToText({ halugraphClipboard: 1, nodes: [gnode('knob', 'ui/slider')] });
    act(() => void document.dispatchEvent(pasteEvent({ text, files: [testFile('image.png', 'image/png')] })));
    expect(docNow().nodes.map((n) => n.id)).toContain('knob1'); // pasted ids are renumbered
    expect(uiAttachmentsMock().attachFiles).not.toHaveBeenCalled();
    expect(uiAttachmentsMock().createNodesForFiles).not.toHaveBeenCalled();
  });

  it('several nodes selected → a hint, never nodes copied before the screenshot (the in-memory clipboard is stale then)', async () => {
    await focused();
    setInternalClipboard({ halugraphClipboard: 1, nodes: [gnode('copied', 'ui/slider')] });
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1', 's2'], edges: [] }));
    act(() => void document.dispatchEvent(pasteEvent({ files: [testFile('image.png', 'image/png')] })));
    expect(docNow().nodes.map((n) => n.id)).not.toContain('copied1');
    expect(uiAttachmentsMock().attachFiles).not.toHaveBeenCalled();
    expect(toasts().at(-1)?.message).toMatch(/Select one node to attach the pasted file/);
  });

  it('the menu Paste with an image and several nodes selected: the same hint, no stale nodes', async () => {
    const png = new Blob(['p'], { type: 'image/png' });
    const clip = { readText: vi.fn(async () => ''), read: vi.fn(async () => [{ types: ['image/png'], getType: async () => png }]), writeText: vi.fn(async () => {}) };
    const { user } = await focused();
    const before = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { value: clip, configurable: true });
    try {
      setInternalClipboard({ halugraphClipboard: 1, nodes: [gnode('copied', 'ui/slider')] });
      act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1', 's2'], edges: [] }));
      act(() => rightClick(canvas().querySelector('.react-flow__pane')!, 500, 400));
      await user.click(await screen.findByRole('menuitem', { name: /Paste/ }));
      await waitFor(() => expect(toasts().at(-1)?.message).toMatch(/Select one node to attach the pasted file/));
      expect(docNow().nodes.map((n) => n.id)).not.toContain('copied1');
    } finally {
      if (before) Object.defineProperty(navigator, 'clipboard', before);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('several nodes selected and nothing to node-paste → a hint how to paste the file', async () => {
    await focused();
    setInternalClipboard(null);
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1', 's2'], edges: [] }));
    act(() => void document.dispatchEvent(pasteEvent({ files: [testFile('image.png', 'image/png')] })));
    expect(toasts().at(-1)?.message).toMatch(/Select one node to attach the pasted file/);
    expect(getInternalClipboard()).toBeNull();
  });

  it('empty text and no files still pastes the in-memory clipboard (unchanged)', async () => {
    await focused();
    setInternalClipboard({ halugraphClipboard: 1, nodes: [gnode('copied', 'ui/slider')] });
    act(() => void document.dispatchEvent(pasteEvent({})));
    expect(docNow().nodes.map((n) => n.id)).toContain('copied1');
  });

  it('the menu Paste reads images through the Clipboard API', async () => {
    const png = new Blob(['p'], { type: 'image/png' });
    const clip = { readText: vi.fn(async () => ''), read: vi.fn(async () => [{ types: ['image/png'], getType: async () => png }]), writeText: vi.fn(async () => {}) };
    // after user-event's setup(), which installs its own clipboard stub
    const { user } = await focused();
    const before = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { value: clip, configurable: true });
    try {
      act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1'], edges: [] }));
      // the canvas menu's Paste
      act(() => rightClick(canvas().querySelector('.react-flow__pane')!, 500, 400));
      await user.click(await screen.findByRole('menuitem', { name: /Paste/ }));
      await waitFor(() => expect(uiAttachmentsMock().attachFiles).toHaveBeenCalled());
      const [, nodeId, files] = uiAttachmentsMock().attachFiles.mock.calls[0];
      expect(nodeId).toBe('s1');
      expect(files[0].name).toBe('screenshot.png');
    } finally {
      if (before) Object.defineProperty(navigator, 'clipboard', before);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
  });
});

describe('toolbar: attachment thumbnails', () => {
  it('toggles the thumbnails of every node and remembers it', async () => {
    const { user } = renderEditor();
    await ready();
    const bar = screen.getByRole('toolbar', { name: 'Graph main' });
    const toggle = within(bar).getByRole('button', { name: 'Show attachment thumbnails' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(within(nodeEl('s2')).getByTestId('node-thumbnail')).toBeInTheDocument();
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(within(nodeEl('s2')).queryByTestId('node-thumbnail')).toBeNull();
    expect(localStorage.getItem('halugraph.graph.thumbnails')).toBe('0');
    await waitFor(() => expect(canvas()).toHaveFocus()); // a canvas tool: the keyboard goes back
  });
});

describe('node menu: attachments', () => {
  async function openNodeMenu(id: string) {
    const r = renderEditor();
    await ready();
    const target = nodeEl(id).querySelector('.hlg-node__title')!;
    act(() => rightClick(target, 60, 20));
    return { ...r, menu: await screen.findByRole('menu', { name: `Node ${id}` }) };
  }

  it('runs a registered attachment command for exactly this node', async () => {
    const run = vi.fn(() => useStore.getState().selection.nodes.slice());
    registerCommand({ id: 'attachments.attachFile', title: 'Attach file…', category: 'Attachments', run });
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s1', 's2'], edges: [] }));
    const { user, menu } = await openNodeMenu('s1');
    await user.click(within(menu).getByRole('menuitem', { name: 'Attach file…' }));
    await waitFor(() => expect(run).toHaveBeenCalled());
    expect(run.mock.results[0].value).toEqual(['s1']);
  });

  it('"Open attachment" emits openAttachment for the picked one', async () => {
    const opened: unknown[] = [];
    const off = onUiEvent('openAttachment', (p) => opened.push(p));
    const { user, menu } = await openNodeMenu('s2');
    await user.click(within(menu).getByRole('menuitem', { name: 'Open attachment' }));
    const sub = await screen.findByRole('menu', { name: 'Open attachment' });
    await user.click(within(sub).getByRole('menuitem', { name: /photo/ }));
    expect(opened).toEqual([{ graph: 'main', nodeId: 's2', name: 'photo' }]);
    off();
  });
});

describe('keyboard on node controls (badge, audio rows)', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = __setAudioFactoryForTests(
      () => ({ play: () => Promise.resolve(), pause: () => {}, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as HTMLAudioElement,
    );
  });
  afterEach(() => restore());

  it('Enter and Space on a focused audio row play / pause it instead of editing the action or opening quick add', async () => {
    const { user } = renderEditor();
    await ready();
    act(() => useStore.getState().setSelection({ graph: 'main', nodes: ['s2'], edges: [] }));
    const row = within(nodeEl('s2')).getByTestId('node-audio');
    act(() => row.focus());
    await user.keyboard('{Enter}');
    expect(useAudioPlayback.getState().playing).toBe(audioKey('main', 's2', 'kick'));
    await user.keyboard(' ');
    expect(useAudioPlayback.getState().playing).toBeNull();
    expect(screen.queryByRole('dialog', { name: /add node/i })).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(row).toHaveFocus();
  });

  it('Enter on a focused paperclip badge opens its menu; the canvas keys still work on the canvas itself', async () => {
    const { user } = renderEditor();
    await ready();
    const badge = within(nodeEl('s2')).getByTestId('node-attachments');
    act(() => badge.focus());
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('menu', { name: 'Attachments of s2' })).toBeInTheDocument();
  });
});

describe('inline audio lifecycle', () => {
  let restore: () => void;
  beforeEach(() => {
    restore = __setAudioFactoryForTests(
      () =>
        // the few members the player uses
        ({ play: () => Promise.resolve(), pause: () => {}, addEventListener: () => {}, removeEventListener: () => {} }) as unknown as HTMLAudioElement,
    );
  });
  afterEach(() => restore());

  it('stops when its attachment is removed, not when another node changes', async () => {
    renderEditor();
    await ready();
    act(() => toggleAudio(audioKey('main', 's2', 'kick'), '/x', 'kick'));
    act(() => useStore.getState().updateGraph('main', (g) => updateNode(g, 's1', { action: 'other change' })));
    expect(useAudioPlayback.getState().playing).toBe(audioKey('main', 's2', 'kick'));
    act(() => useStore.getState().updateGraph('main', (g) => updateNode(g, 's2', { attachments: [photo] })));
    expect(useAudioPlayback.getState().playing).toBeNull();
  });

  it('stops when the editor closes; audio of other graphs plays on', async () => {
    const { unmount } = renderEditor();
    await ready();
    act(() => toggleAudio(audioKey('main', 's2', 'kick'), '/x', 'kick'));
    unmount();
    expect(useAudioPlayback.getState().playing).toBeNull();
    const r = renderEditor();
    await ready();
    act(() => toggleAudio(audioKey('elsewhere', 'n', 'kick'), '/x', 'kick'));
    r.unmount();
    expect(useAudioPlayback.getState().playing).toBe(audioKey('elsewhere', 'n', 'kick'));
  });
});
