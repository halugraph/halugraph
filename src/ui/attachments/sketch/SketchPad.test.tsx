import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import type { Attachment, GraphNode } from '../../../shared/types';
import { registerBuiltinCommands } from '../../commands/builtin';
import { __resetCommandsForTests } from '../../commands/registry';
import { emitUiEvent } from '../../state/events';
import { useStore } from '../../state/store';
import { resetUiForTests, useUi } from '../../state/ui';
import { makeGraph, makeNode } from '../../test/fixtures';
import { createAppTheme } from '../../theme';
import { encodeSketchPng, decodeSketchFile } from './file';
import { CHALK, INK, PALETTE, emptySketch, type Sketch } from './model';
import { SketchPad, type SketchPadIo } from './SketchPad';
import { SketchPadHost } from './SketchPadHost';

vi.mock('../../state/attachments', async (orig) => ({
  ...(await orig<typeof import('../../state/attachments')>()),
  attachFiles: vi.fn(),
  replaceAttachmentFile: vi.fn(),
}));
const attachments = await import('../../state/attachments');
const attachFiles = vi.mocked(attachments.attachFiles);
const replaceAttachmentFile = vi.mocked(attachments.replaceAttachmentFile);

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
const tinyPng = () => Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));

// ---- a 2D context double for jsdom (records clearRect per canvas to see full vs incremental redraws)
const clears = new WeakMap<HTMLCanvasElement, number>();
const clearRects: number[][] = [];
const originalGetContext = HTMLCanvasElement.prototype.getContext;
beforeAll(() => {
  const noop = () => {};
  const getContext = function (this: HTMLCanvasElement) {
    const canvas = this;
    return {
      canvas,
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      globalAlpha: 1,
      font: '',
      textBaseline: 'top',
      save: noop,
      restore: noop,
      beginPath: noop,
      moveTo: noop,
      lineTo: noop,
      quadraticCurveTo: noop,
      closePath: noop,
      stroke: noop,
      fill: noop,
      arc: noop,
      ellipse: noop,
      rect: noop,
      fillRect: noop,
      clearRect: (...r: number[]) => {
        if (!canvas.hasAttribute('aria-hidden')) return; // the base layer only
        clears.set(canvas, (clears.get(canvas) ?? 0) + 1);
        clearRects.push(r);
      },
      strokeRect: noop,
      fillText: noop,
      drawImage: noop,
      setLineDash: noop,
      clip: noop,
    };
  };
  // jsdom has no canvas; the pad only needs the calls above.
  HTMLCanvasElement.prototype.getContext = getContext as unknown as typeof HTMLCanvasElement.prototype.getContext;
});
afterAll(() => {
  HTMLCanvasElement.prototype.getContext = originalGetContext;
});

const initial = useStore.getState();
const layoutAtt: Attachment = { file: 'assets/0123456789abcdef-layout.sketch.png', name: 'Layout', role: 'reference', mime: 'image/png', description: 'the main screen' };
const shotAtt: Attachment = { file: 'assets/fedcba9876543210-shot.png', name: 'shot.png', role: 'reference', mime: 'image/png' };

function seed(patch: Partial<GraphNode> = {}) {
  const node = makeNode('player', 'media/audio', { label: 'Player ✨', ...patch });
  const doc = makeGraph([node]);
  useStore.setState({ graphs: { 'my graph': { name: 'my graph', doc, base: doc, dirty: false, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null } } });
}

function fakeIo(over: Partial<SketchPadIo> = {}, session: Partial<SketchPadIo['session']> = {}): SketchPadIo {
  return {
    session: {
      fetchBytes: vi.fn(async () => tinyPng()),
      toBackground: vi.fn(async () => ({ src: 'data:image/png;base64,AA', width: 640, height: 400 })),
      ...session,
    },
    exportPng: vi.fn(async (sketch: Sketch) => encodeSketchPng(tinyPng(), sketch)),
    toBackground: vi.fn(async () => ({ src: 'data:image/jpeg;base64,BB', width: 1600, height: 1000 })),
    decodeImage: vi.fn(async () => ({ naturalWidth: 1600, naturalHeight: 1000 }) as unknown as HTMLImageElement), // only the size is read
    ...over,
  };
}

function renderPad(opts: { name?: string; io?: SketchPadIo; mode?: 'dark' | 'light' } = {}) {
  const onClose = vi.fn();
  const io = opts.io ?? fakeIo();
  const utils = render(
    <ThemeProvider theme={createAppTheme(opts.mode ?? 'dark')}>
      <SketchPad target={{ graph: 'my graph', nodeId: 'player', ...(opts.name ? { name: opts.name } : {}) }} onClose={onClose} io={io} />
    </ThemeProvider>,
  );
  return { onClose, io, ...utils };
}

const canvas = () => screen.getByTestId('sketch-canvas');
const strokeCount = () => Number(canvas().getAttribute('data-strokes'));
const baseCanvas = () => screen.getByTestId('sketch-paper').querySelector('canvas[aria-hidden]') as HTMLCanvasElement;

let pid = 1;
function drag(points: [number, number][], init: Partial<PointerEventInit> = {}) {
  const pointerId = ++pid;
  const c = canvas();
  const ev = (p: [number, number]) => ({ clientX: p[0], clientY: p[1], pointerId, pointerType: 'mouse', button: 0, buttons: 1, pressure: 0.5, ...init });
  fireEvent.pointerDown(c, ev(points[0]));
  for (const p of points.slice(1)) fireEvent.pointerMove(c, ev(p));
  fireEvent.pointerUp(c, ev(points[points.length - 1]));
}

const key = (k: string, init: Partial<KeyboardEventInit> = {}) => fireEvent.keyDown(canvas(), { key: k, ...init });
const lastSaved = (io: SketchPadIo) => vi.mocked(io.exportPng).mock.calls.at(-1)![0];

beforeEach(() => {
  useStore.setState(initial, true);
  resetUiForTests();
  attachFiles.mockReset();
  replaceAttachmentFile.mockReset();
  seed();
});

describe('SketchPad — new sketch', () => {
  it('opens blank with a unique default name and the pen', async () => {
    seed({ attachments: [{ ...layoutAtt, name: 'sketch' }] });
    renderPad();
    const dialog = await screen.findByRole('dialog', { name: 'New sketch' });
    expect(within(dialog).getByText('on Player ✨')).toBeInTheDocument();
    expect(within(dialog).getByRole('textbox', { name: 'Name' })).toHaveValue('sketch 2');
    expect(within(dialog).getByRole('button', { name: 'Pen' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(dialog).getByText('Draw anything ✏️')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Attach sketch' })).toBeDisabled();
  });

  it('is a modal key scope, so Ctrl+S / F5 never save or compile the project behind the pad', async () => {
    renderPad();
    const dialog = await screen.findByRole('dialog', { name: 'New sketch' });
    expect(dialog.closest('[data-keyscope="modal"]')).not.toBeNull();
  });

  it('draws a pen stroke and attaches it as <name>.sketch.png (reference) — the PNG carries the strokes', async () => {
    attachFiles.mockResolvedValue([{ file: 'assets/1111111111111111-sketch.sketch.png', name: 'sketch', role: 'reference', mime: 'image/png' }]);
    const { onClose, io } = renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    drag([[100, 100], [140, 120], [180, 160], [220, 170]]);
    expect(strokeCount()).toBe(1);
    expect(screen.queryByText('Draw anything ✏️')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Attach sketch' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const [graph, node, files, opts] = attachFiles.mock.calls[0];
    expect([graph, node, opts]).toEqual(['my graph', 'player', { name: 'sketch', role: 'reference' }]);
    expect(files[0].name).toBe('sketch.sketch.png');
    const decoded = decodeSketchFile(new Uint8Array(await files[0].arrayBuffer()));
    expect(decoded.kind).toBe('sketch');
    if (decoded.kind === 'sketch') {
      expect(decoded.sketch.strokes).toHaveLength(1);
      expect(decoded.sketch.strokes[0]).toMatchObject({ kind: 'pen', color: INK, width: 4 });
    }
    expect(lastSaved(io).strokes).toHaveLength(1);
    expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'success', message: 'Attached the sketch “sketch” on Player ✨.' });
  });

  it('adds only the new stroke to the cached layer; undo repaints just its region', async () => {
    renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    const before = clears.get(baseCanvas()) ?? 0;
    drag([[10, 10], [60, 60]]);
    drag([[10, 60], [60, 10]]);
    expect(clears.get(baseCanvas()) ?? 0).toBe(before);
    key('z', { ctrlKey: true });
    expect(strokeCount()).toBe(1);
    expect(clears.get(baseCanvas())).toBe(before + 1);
    const [x, y, w, h] = clearRects.at(-1)!;
    expect(x).toBeGreaterThan(0);
    expect(y).toBeGreaterThan(0);
    expect(w * h).toBeLessThan(80 * 80); // the stroke's area, not the paper
    await userEvent.click(screen.getByRole('button', { name: 'Dark paper' }));
    expect(clearRects.at(-1)).toEqual([0, 0, 1280, 800]);
  });

  it('a stroke may start beside the paper (the margin is part of the stage); text is only placed on the paper (M3 review)', async () => {
    renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    const stage = screen.getByTestId('sketch-stage');
    const ev = (x: number, y: number) => ({ clientX: x, clientY: y, pointerId: 77, pointerType: 'mouse', button: 0, buttons: 1, pressure: 0.5 });
    fireEvent.pointerDown(stage, ev(-40, 100));
    fireEvent.pointerMove(stage, ev(60, 120));
    fireEvent.pointerUp(stage, ev(160, 140));
    expect(strokeCount()).toBe(1);
    key('t');
    fireEvent.pointerDown(stage, { ...ev(-40, -40), pointerId: 78 });
    expect(screen.queryByTestId('sketch-text')).toBeNull();
    fireEvent.pointerDown(stage, { ...ev(100, 100), pointerId: 79 });
    expect(screen.getByTestId('sketch-text')).toBeInTheDocument();
  });

  it('tool keys, shapes, undo / redo from the keyboard', async () => {
    renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    key('r');
    expect(screen.getByRole('button', { name: 'Rectangle' })).toHaveAttribute('aria-pressed', 'true');
    drag([[100, 100], [300, 200]]);
    drag([[10, 10], [11, 11]]); // a click, not a shape
    expect(strokeCount()).toBe(1);
    key('a');
    drag([[50, 50], [250, 60]]);
    key('o');
    drag([[400, 400], [500, 450]], { shiftKey: true });
    expect(strokeCount()).toBe(3);
    key('z', { ctrlKey: true });
    key('z', { ctrlKey: true });
    expect(strokeCount()).toBe(1);
    key('z', { ctrlKey: true, shiftKey: true });
    key('y', { ctrlKey: true });
    expect(strokeCount()).toBe(3);
    for (const [k, name] of [['v', 'Select'], ['p', 'Pen'], ['m', 'Marker'], ['e', 'Eraser'], ['l', 'Line'], ['t', 'Text']] as const) {
      key(k);
      expect(screen.getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');
    }
  });

  it('pad keys wait while a stroke is being drawn; a lost pointer capture still finishes the stroke', async () => {
    renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    drag([[10, 10], [60, 60]]);
    const c = canvas();
    fireEvent.pointerDown(c, { clientX: 100, clientY: 100, pointerId: 77, pointerType: 'mouse', button: 0 });
    fireEvent.pointerMove(c, { clientX: 150, clientY: 120, pointerId: 77, pointerType: 'mouse' });
    key('z', { ctrlKey: true });
    key('r');
    expect(strokeCount()).toBe(1);
    expect(screen.getByRole('button', { name: 'Pen' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent(c, new PointerEvent('lostpointercapture', { pointerId: 77, bubbles: true }));
    expect(strokeCount()).toBe(2);
    key('z', { ctrlKey: true });
    expect(strokeCount()).toBe(1);
  });

  it('Esc while a stroke is being drawn neither closes nor asks (M3 review)', async () => {
    const { onClose } = renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    const c = canvas();
    fireEvent.pointerDown(c, { clientX: 100, clientY: 100, pointerId: 91, pointerType: 'mouse', button: 0 });
    fireEvent.pointerMove(c, { clientX: 150, clientY: 120, pointerId: 91, pointerType: 'mouse' });
    key('Escape');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog', { name: 'Keep this sketch?' })).toBeNull();
    fireEvent.pointerUp(c, { clientX: 150, clientY: 120, pointerId: 91, pointerType: 'mouse' });
    expect(strokeCount()).toBe(1);
  });

  it('pad keys work on non-Latin layouts and AZERTY digits (the physical key) (M3 review)', async () => {
    renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    key('к', { code: 'KeyR' }); // Russian layout, the R key
    expect(screen.getByRole('button', { name: 'Rectangle' })).toHaveAttribute('aria-pressed', 'true');
    key('е', { code: 'KeyT' });
    expect(screen.getByRole('button', { name: 'Text' })).toHaveAttribute('aria-pressed', 'true');
    key('м', { code: 'KeyV' });
    expect(screen.getByRole('button', { name: 'Select' })).toHaveAttribute('aria-pressed', 'true');
    key('з', { code: 'KeyP' });
    key('(', { code: 'Digit5' }); // AZERTY: the 5 key without Shift
    expect(screen.getByRole('button', { name: PALETTE[4].name })).toHaveAttribute('aria-pressed', 'true');
    key('ü', { code: 'BracketLeft' }); // German: the [ key → thinner
    expect(screen.getByRole('button', { name: 'Fine line' })).toHaveAttribute('aria-pressed', 'true');
    key('z'); // a Latin letter is taken as typed (QWERTZ z is not the Y key)
    expect(screen.getByRole('button', { name: 'Pen' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('touch is ignored for drawing once a pen was used (palm rejection)', async () => {
    renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    drag([[10, 10], [60, 60]], { pointerType: 'pen', pressure: 0.8 });
    drag([[100, 100], [160, 160]], { pointerType: 'touch' });
    expect(strokeCount()).toBe(1);
    drag([[100, 100], [160, 160]], { pointerType: 'mouse' });
    expect(strokeCount()).toBe(2);
  });

  it('palette keys 1–8 and [ ] widths; the dark paper swaps ink for chalk', async () => {
    const { io } = renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    key('2');
    expect(screen.getByRole('button', { name: PALETTE[1].name })).toHaveAttribute('aria-pressed', 'true');
    key('1');
    await userEvent.click(screen.getByRole('button', { name: 'Dark paper' }));
    expect(screen.getByRole('button', { name: 'Chalk' })).toHaveAttribute('aria-pressed', 'true');
    key(']');
    key(']');
    drag([[10, 10], [80, 80]]);
    await userEvent.click(screen.getByRole('button', { name: 'Attach sketch' }));
    await waitFor(() => expect(io.exportPng).toHaveBeenCalled());
    expect(lastSaved(io)).toMatchObject({ paper: 'dark', strokes: [{ color: CHALK, width: 16 }] });
  });

  it('text: click, type, Enter → a text stroke; clicking it again edits it', async () => {
    const { io } = renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    key('t');
    drag([[200, 200], [200, 200]]);
    const box = screen.getByTestId('sketch-text');
    expect(box).toHaveFocus();
    await userEvent.type(box, 'Big play button ▶{Shift>}{Enter}{/Shift}here{Enter}');
    expect(screen.queryByTestId('sketch-text')).toBeNull();
    expect(strokeCount()).toBe(1);
    drag([[205, 190], [205, 190]]);
    const again = screen.getByTestId('sketch-text');
    expect(again).toHaveValue('Big play button ▶\nhere');
    await userEvent.clear(again);
    await userEvent.type(again, 'Play{Escape}');
    expect(strokeCount()).toBe(1);
    await userEvent.click(screen.getByRole('button', { name: 'Attach sketch' }));
    await waitFor(() => expect(io.exportPng).toHaveBeenCalled());
    expect(lastSaved(io).strokes[0]).toMatchObject({ kind: 'text', text: 'Play' });
  });

  it('typing keys into the name field or text box does not switch tools', async () => {
    renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    const name = screen.getByRole('textbox', { name: 'Name' });
    await userEvent.clear(name);
    await userEvent.type(name, 'Layout for the mixer');
    expect(screen.getByRole('button', { name: 'Pen' })).toHaveAttribute('aria-pressed', 'true');
    expect(name).toHaveValue('Layout for the mixer');
  });

  it('refuses an empty or taken name', async () => {
    seed({ attachments: [layoutAtt] });
    renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    drag([[10, 10], [50, 50]]);
    const name = screen.getByRole('textbox', { name: 'Name' });
    await userEvent.clear(name);
    expect(screen.getByText('Give the sketch a name.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Attach sketch' })).toBeDisabled();
    await userEvent.type(name, 'LAYOUT');
    expect(screen.getByText(/already has an attachment named “LAYOUT”/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Attach sketch' })).toBeDisabled();
  });

  it('select: click a stroke, Delete removes it; Ctrl+A selects everything; Esc deselects first', async () => {
    renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    drag([[100, 100], [200, 100]]);
    drag([[100, 300], [200, 300]]);
    key('v');
    drag([[150, 101], [150, 101]]);
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    key('Delete');
    expect(strokeCount()).toBe(1);
    key('a', { ctrlKey: true });
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    fireEvent.keyDown(canvas(), { key: 'Escape' });
    expect(screen.queryByText('1 selected')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'New sketch' })).toBeInTheDocument();
  });

  it('select: drag moves the selection as one undo step; a box selects', async () => {
    const { io } = renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    drag([[100, 100], [200, 100]]);
    key('v');
    drag([[150, 100], [170, 130], [190, 150]]);
    drag([[0, 0], [400, 400]]);
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Attach sketch' }));
    await waitFor(() => expect(io.exportPng).toHaveBeenCalled());
    const pen = lastSaved(io).strokes[0];
    expect(pen.kind === 'pen' && pen.points[0][1]).toBeCloseTo(150, 0);
  });

  it('eraser: whole strokes, and rubbing out part of a stroke', async () => {
    const { io } = renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    drag([[100, 100], [300, 100]]);
    drag([[100, 300], [300, 300]]);
    key('e');
    drag([[200, 80], [200, 120]]);
    expect(strokeCount()).toBe(1);
    await userEvent.click(screen.getByRole('button', { name: 'Rub out' }));
    drag([[200, 280], [200, 320]]);
    expect(strokeCount()).toBe(2);
    key('z', { ctrlKey: true });
    expect(strokeCount()).toBe(1);
    key('z', { ctrlKey: true, shiftKey: true });
    await userEvent.click(screen.getByRole('button', { name: 'Attach sketch' }));
    await waitFor(() => expect(io.exportPng).toHaveBeenCalled());
    expect(lastSaved(io).strokes.map((s) => s.kind)).toEqual(['pen', 'pen']);
  });

  it('clear asks first, then removes every stroke (undoable)', async () => {
    renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    drag([[10, 10], [50, 50]]);
    await userEvent.click(screen.getByRole('button', { name: 'Clear' }));
    const confirm = await screen.findByRole('dialog', { name: 'Clear the sketch?' });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Clear' }));
    expect(strokeCount()).toBe(0);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Clear the sketch?' })).toBeNull());
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(strokeCount()).toBe(1);
  });

  it('closing with a drawing asks; Keep drawing / Discard; an untouched pad closes at once', async () => {
    const { onClose } = renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    await userEvent.click(screen.getByRole('button', { name: 'Close the sketch pad' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    onClose.mockClear();
    drag([[10, 10], [50, 50]]);
    fireEvent.keyDown(canvas(), { key: 'Escape' });
    let confirm = await screen.findByRole('dialog', { name: 'Keep this sketch?' });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Keep drawing' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Keep this sketch?' })).toBeNull());
    expect(onClose).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    confirm = await screen.findByRole('dialog', { name: 'Keep this sketch?' });
    await userEvent.click(within(confirm).getByRole('button', { name: 'Discard' }));
    expect(onClose).toHaveBeenCalled();
    expect(attachFiles).not.toHaveBeenCalled();
  });

  it('a failed save keeps the pad open with the error', async () => {
    attachFiles.mockRejectedValue(new Error('The file is larger than 50 MB.'));
    const { onClose } = renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    drag([[10, 10], [50, 50]]);
    await userEvent.click(screen.getByRole('button', { name: 'Attach sketch' }));
    expect(await screen.findByText('The file is larger than 50 MB.')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Attach sketch' })).toBeEnabled();
  });

  it('a node removed while drawing: saving is refused', async () => {
    renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    drag([[10, 10], [50, 50]]);
    act(() => useStore.setState({ graphs: {} }));
    expect(screen.getByText(/node was removed/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Attach sketch' })).toBeDisabled();
  });

  it('pasting a screenshot sets the background (paper takes its size); opacity slider; remove', async () => {
    const io = fakeIo();
    renderPad({ io });
    await screen.findByRole('dialog', { name: 'New sketch' });
    const file = new File([tinyPng()], 'shot.png', { type: 'image/png' });
    fireEvent.paste(canvas(), { clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }], files: [file] } });
    await waitFor(() => expect(io.toBackground).toHaveBeenCalledWith(file));
    expect(await screen.findByRole('slider', { name: 'Background opacity' })).toHaveValue('50');
    expect(screen.getByRole('img', { name: /Sketch paper, 1600 × 1000/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Background' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Remove the background' }));
    expect(screen.queryByRole('slider', { name: 'Background opacity' })).toBeNull();
  });

  it('pasting without a picture explains; a node image can be traced from the menu', async () => {
    seed({ attachments: [shotAtt] });
    const io = fakeIo();
    renderPad({ io });
    await screen.findByRole('dialog', { name: 'New sketch' });
    fireEvent.paste(canvas(), { clipboardData: { items: [], files: [] } });
    expect(useUi.getState().toasts.at(-1)?.message).toMatch(/no picture/);
    await userEvent.click(screen.getByRole('button', { name: 'Background' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'shot.png' }));
    await waitFor(() => expect(io.toBackground).toHaveBeenCalled());
    expect(io.session.fetchBytes).toHaveBeenCalledWith('/api/assets/fedcba9876543210-shot.png');
  });

  it('dropping a picture on the paper or choosing a file sets the background; fit the paper to it', async () => {
    const io = fakeIo({ toBackground: vi.fn(async () => ({ src: 'data:image/jpeg;base64,BB', width: 400, height: 1000 })) });
    renderPad({ io });
    await screen.findByRole('dialog', { name: 'New sketch' });
    drag([[10, 10], [60, 60]]); // with a stroke, the paper keeps its size and the picture fits into it
    const file = new File([tinyPng()], 'ref.png', { type: 'image/png' });
    const stage = screen.getByTestId('sketch-stage');
    const dataTransfer = { types: ['Files'], files: [file, new File(['x'], 'notes.txt', { type: 'text/plain' })], dropEffect: 'none' };
    fireEvent.dragOver(stage, { dataTransfer });
    fireEvent.drop(stage, { dataTransfer });
    await waitFor(() => expect(io.toBackground).toHaveBeenCalledWith(file));
    expect(await screen.findByRole('slider', { name: 'Background opacity' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: /Sketch paper, 1280 × 800/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Background' }));
    await userEvent.click(await screen.findByRole('menuitem', { name: 'Fit the paper to the picture' }));
    await waitFor(() => expect(screen.getByRole('img', { name: /Sketch paper, 1600 × 1000/ })).toBeInTheDocument()); // the decoded picture's natural size
    await userEvent.upload(screen.getByTestId('sketch-background-file'), new File([tinyPng()], 'other.png', { type: 'image/png' }));
    await waitFor(() => expect(io.toBackground).toHaveBeenCalledTimes(2));
  });

  it('a picture that cannot be read explains itself', async () => {
    const io = fakeIo({ toBackground: vi.fn(async () => Promise.reject(new Error('decode'))) });
    renderPad({ io });
    await screen.findByRole('dialog', { name: 'New sketch' });
    const file = new File([new Uint8Array([1, 2, 3])], 'broken.png', { type: 'image/png' });
    fireEvent.paste(canvas(), { clipboardData: { items: [{ kind: 'file', type: 'image/png', getAsFile: () => file }], files: [file] } });
    await waitFor(() => expect(useUi.getState().toasts.at(-1)).toMatchObject({ level: 'error', message: 'That picture could not be read.' }));
    expect(screen.queryByRole('slider', { name: 'Background opacity' })).toBeNull();
  });

  it('a custom colour is remembered as an extra swatch', async () => {
    const { io } = renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    const picker = document.querySelector('input[type="color"]') as HTMLInputElement;
    fireEvent.change(picker, { target: { value: '#12ab34' } });
    expect(screen.getByRole('button', { name: 'Custom colour #12ab34' })).toHaveAttribute('aria-pressed', 'true');
    drag([[10, 10], [60, 60]]);
    await userEvent.click(screen.getByRole('button', { name: 'Tomato' }));
    expect(screen.getByRole('button', { name: 'Custom colour #12ab34' })).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(screen.getByRole('button', { name: 'Attach sketch' }));
    await waitFor(() => expect(io.exportPng).toHaveBeenCalled());
    expect(lastSaved(io).strokes[0].color).toBe('#12ab34');
  });

  it('size presets resize the paper', async () => {
    renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    await userEvent.click(screen.getByRole('combobox', { name: 'Paper size' }));
    await userEvent.click(await screen.findByRole('option', { name: /Portrait/ }));
    expect(screen.getByRole('img', { name: /Sketch paper, 800 × 1280/ })).toBeInTheDocument();
  });

  it('renders in the light theme too', async () => {
    renderPad({ mode: 'light' });
    expect(await screen.findByRole('dialog', { name: 'New sketch' })).toBeInTheDocument();
  });
});

describe('SketchPad — editing', () => {
  const saved: Sketch = { ...emptySketch({ width: 800, height: 1280 }), strokes: [{ id: 's1', kind: 'rect', color: '#0090ff', width: 4, from: [10, 10], to: [200, 100] }] };

  it('loads the strokes, saves changes by replacing the file', async () => {
    seed({ attachments: [layoutAtt] });
    replaceAttachmentFile.mockResolvedValue(layoutAtt);
    const io = fakeIo({}, { fetchBytes: vi.fn(async () => encodeSketchPng(tinyPng(), saved)) });
    const { onClose } = renderPad({ name: 'layout', io });
    const dialog = await screen.findByRole('dialog', { name: 'Edit sketch' });
    expect(io.session.fetchBytes).toHaveBeenCalledWith('/api/assets/0123456789abcdef-layout.sketch.png');
    expect(within(dialog).getByText('Layout')).toBeInTheDocument();
    expect(strokeCount()).toBe(1);
    expect(screen.getByRole('img', { name: /800 × 1280/ })).toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save changes' });
    expect(save).toBeDisabled();
    drag([[300, 300], [400, 400]]);
    expect(save).toBeEnabled();
    await userEvent.click(save);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const [graph, node, name, blob, fileName] = replaceAttachmentFile.mock.calls[0];
    expect([graph, node, name, fileName]).toEqual(['my graph', 'player', 'Layout', 'Layout.sketch.png']);
    const decoded = decodeSketchFile(new Uint8Array(await blob.arrayBuffer()));
    expect(decoded.kind === 'sketch' && decoded.sketch.strokes.map((s) => s.kind)).toEqual(['rect', 'pen']);
    expect(attachFiles).not.toHaveBeenCalled();
    expect(useUi.getState().toasts.at(-1)?.message).toBe('Updated the sketch “Layout” on Player ✨.');
  });

  it('undoing back to the loaded sketch makes it clean again', async () => {
    seed({ attachments: [layoutAtt] });
    const io = fakeIo({}, { fetchBytes: vi.fn(async () => encodeSketchPng(tinyPng(), saved)) });
    const { onClose } = renderPad({ name: 'Layout', io });
    await screen.findByRole('dialog', { name: 'Edit sketch' });
    drag([[300, 300], [400, 400]]);
    key('z', { ctrlKey: true });
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    fireEvent.keyDown(canvas(), { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('shows why a sketch cannot open', async () => {
    seed({ attachments: [layoutAtt] });
    const io = fakeIo({}, { fetchBytes: vi.fn(async () => tinyPng().slice(0, 20)) });
    const { onClose } = renderPad({ name: 'Layout', io });
    expect(await screen.findByText(/cannot be opened as a sketch/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('repairs are reported above the buttons', async () => {
    seed({ attachments: [layoutAtt] });
    const io = fakeIo({}, { fetchBytes: vi.fn(async () => tinyPng()) });
    renderPad({ name: 'Layout', io });
    expect(await screen.findByText(/no editable strokes any more/)).toBeInTheDocument();
  });
});

describe('SketchPad — key scope (M3 review)', () => {
  const inScope = (el: Element | null) => !!el?.closest('[data-keyscope="modal"]');

  it('the whole dialog (margin and backdrop included) and its popups are modal key scopes', async () => {
    renderPad();
    const dialog = await screen.findByRole('dialog', { name: 'New sketch' });
    // a click beside the paper focuses the dialog container, outside the paper
    expect(inScope(dialog.parentElement)).toBe(true);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Background' }));
    expect(inScope(await screen.findByRole('menu'))).toBe(true);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    fireEvent.mouseDown(within(dialog).getByRole('combobox', { name: 'Paper size' }));
    expect(inScope(await screen.findByRole('listbox'))).toBe(true);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    drag([[10, 10], [50, 50]]);
    fireEvent.keyDown(canvas(), { key: 'Escape' });
    expect(inScope(await screen.findByRole('dialog', { name: 'Keep this sketch?' }))).toBe(true);
  });

  it('pad keys work from the dialog margin (focus after a click beside the paper)', async () => {
    renderPad();
    const dialog = await screen.findByRole('dialog', { name: 'New sketch' });
    drag([[10, 10], [50, 50]]);
    const margin = dialog.parentElement!;
    fireEvent.keyDown(margin, { key: 'r' });
    expect(screen.getByRole('button', { name: 'Rectangle' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(margin, { key: 'z', ctrlKey: true });
    expect(strokeCount()).toBe(0);
  });

  it('keys typed in a popup of the pad do not switch tools', async () => {
    renderPad();
    const dialog = await screen.findByRole('dialog', { name: 'New sketch' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Background' }));
    fireEvent.keyDown(await screen.findByRole('menu'), { key: 'r' });
    expect(screen.getByRole('button', { name: 'Pen', hidden: true })).toHaveAttribute('aria-pressed', 'true');
  });

  it('Ctrl+S saves the sketch (not the project); F5 / Ctrl+P never reach the browser', async () => {
    attachFiles.mockResolvedValue([{ file: 'assets/1111111111111111-sketch.sketch.png', name: 'sketch', role: 'reference', mime: 'image/png' }]);
    __resetCommandsForTests();
    registerBuiltinCommands();
    const { onClose } = renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    // nothing to save yet: still swallowed (no "Save page as…")
    expect(fireEvent.keyDown(canvas(), { key: 's', ctrlKey: true })).toBe(false);
    expect(attachFiles).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(canvas(), { key: 'F5' })).toBe(false); // a reload would lose the drawing
    expect(fireEvent.keyDown(canvas(), { key: 'p', ctrlKey: true })).toBe(false);
    drag([[10, 10], [50, 50]]);
    // from the name field too
    expect(fireEvent.keyDown(screen.getByRole('textbox', { name: 'Name' }), { key: 's', ctrlKey: true })).toBe(false);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(attachFiles).toHaveBeenCalledTimes(1);
    __resetCommandsForTests();
  });

  it('loading → editor is ONE dialog: the focus never falls back behind the pad', async () => {
    seed({ attachments: [layoutAtt] });
    let release!: (b: Uint8Array) => void;
    const bytes = new Promise<Uint8Array>((r) => (release = r));
    const io = fakeIo({}, { fetchBytes: vi.fn(() => bytes) });
    renderPad({ name: 'Layout', io });
    const loading = await screen.findByRole('dialog');
    await act(async () => release(encodeSketchPng(tinyPng(), { ...emptySketch(), strokes: [] })));
    const editor = await screen.findByRole('dialog', { name: 'Edit sketch' });
    expect(editor).toBe(loading);
  });

  it('an unsaved drawing asks before the page unloads', async () => {
    renderPad();
    await screen.findByRole('dialog', { name: 'New sketch' });
    const clean = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);
    drag([[10, 10], [50, 50]]);
    const dirty = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);
  });
});

describe('SketchPadHost', () => {
  it('opens on openSketch, one at a time, and closes', async () => {
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <SketchPadHost />
      </ThemeProvider>,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => emitUiEvent('openSketch', { graph: 'my graph', nodeId: 'player' }));
    await screen.findByRole('dialog', { name: 'New sketch' }, { timeout: 5000 });
    act(() => emitUiEvent('openSketch', { graph: 'my graph', nodeId: 'player' }));
    expect(useUi.getState().toasts).toHaveLength(0);
    act(() => emitUiEvent('openSketch', { graph: 'my graph', nodeId: 'other' }));
    expect(useUi.getState().toasts.at(-1)?.message).toMatch(/close the sketch that is open first/);
    await userEvent.click(screen.getByRole('button', { name: 'Close the sketch pad' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New sketch' })).toBeNull());
  });

  // M3 journey: "Edit sketch" (a menu item) → Save changes left the focus on <body>, so Ctrl+Z (a
  // canvas key) did nothing. The keyboard goes to the graph's canvas after the pad changed the graph,
  // and whenever the focus would otherwise fall to the page.
  describe('the keyboard after the pad closes', () => {
    function renderHost(opts: { canvas?: boolean } = {}) {
      render(
        <ThemeProvider theme={createAppTheme('dark')}>
          {opts.canvas !== false && (
            <div data-tour="graph:my graph">
              <button type="button">Toolbar button</button>
              <div role="application" tabIndex={0} aria-label="Graph canvas" />
            </div>
          )}
          <button type="button">Sketch…</button>
          <SketchPadHost io={fakeIo()} />
        </ThemeProvider>,
      );
    }
    const graphCanvas = () => screen.getByRole('application', { name: 'Graph canvas' });
    async function open(name = 'New sketch') {
      act(() => emitUiEvent('openSketch', { graph: 'my graph', nodeId: 'player' }));
      return screen.findByRole('dialog', { name }, { timeout: 5000 });
    }
    /** Let the host's next-tick hand-over run, then report where the focus is. */
    const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));

    it('after Attach sketch the canvas has the keyboard (Ctrl+Z undoes the attach at once)', async () => {
      attachFiles.mockResolvedValue([{ file: 'assets/1111111111111111-sketch.sketch.png', name: 'sketch', role: 'reference', mime: 'image/png' }]);
      renderHost();
      const opener = screen.getByRole('button', { name: 'Sketch…' });
      opener.focus();
      await open();
      drag([[100, 100], [160, 140]]);
      await userEvent.click(screen.getByRole('button', { name: 'Attach sketch' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New sketch' })).toBeNull());
      await settle();
      expect(document.activeElement).toBe(graphCanvas());
    });

    it('when the opener is gone (a menu item), closing without changes puts the keyboard on the canvas, not <body>', async () => {
      renderHost();
      const item = document.createElement('button');
      item.textContent = 'Edit sketch';
      document.body.appendChild(item);
      item.focus();
      await open();
      item.remove(); // the menu closed behind the pad
      await userEvent.click(screen.getByRole('button', { name: 'Close the sketch pad' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await settle();
      expect(document.activeElement).toBe(graphCanvas());
    });

    it('closing without changes gives the keyboard back to an opener that is still there', async () => {
      renderHost();
      const opener = screen.getByRole('button', { name: 'Sketch…' });
      opener.focus();
      await open();
      await userEvent.click(screen.getByRole('button', { name: 'Close the sketch pad' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await settle();
      expect(document.activeElement).toBe(opener);
    });

    it('no editor open for the graph: the focus is left where MUI put it', async () => {
      attachFiles.mockResolvedValue([{ file: 'assets/1111111111111111-sketch.sketch.png', name: 'sketch', role: 'reference', mime: 'image/png' }]);
      renderHost({ canvas: false });
      const opener = screen.getByRole('button', { name: 'Sketch…' });
      opener.focus();
      await open();
      drag([[100, 100], [160, 140]]);
      await userEvent.click(screen.getByRole('button', { name: 'Attach sketch' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New sketch' })).toBeNull());
      await settle();
      expect(document.activeElement).toBe(opener);
    });

    it('never takes the keyboard out of a dialog that opened meanwhile', async () => {
      attachFiles.mockResolvedValue([{ file: 'assets/1111111111111111-sketch.sketch.png', name: 'sketch', role: 'reference', mime: 'image/png' }]);
      renderHost();
      screen.getByRole('button', { name: 'Sketch…' }).focus();
      await open();
      drag([[100, 100], [160, 140]]);
      await userEvent.click(screen.getByRole('button', { name: 'Attach sketch' }));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New sketch' })).toBeNull());
      // something else opened a dialog right away (before the hand-over's tick)
      const other = document.createElement('div');
      other.setAttribute('role', 'dialog');
      const field = document.createElement('input');
      other.appendChild(field);
      document.body.appendChild(other);
      field.focus();
      await settle();
      expect(document.activeElement).toBe(field);
      other.remove();
    });
  });
});
