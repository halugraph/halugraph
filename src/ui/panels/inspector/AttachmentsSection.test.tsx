import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssetInfo, Attachment, GraphDoc } from '../../../shared';
import { api } from '../../api/client';
import { useCapture } from '../../attachments/capture/captureState';
import { beginUpload, resetUploadsForTests } from '../../attachments/uploads';
import { __setAudioFactoryForTests, stopAudio } from '../../editors/graph/audioPlayback';
import { onUiEvent, type UiEvents } from '../../state/events';
import { useStore } from '../../state/store';
import { useUi } from '../../state/ui';
import { DROP_HINT, installFileDropGuard } from '../../attachments/fileDropGuard';
import { makeGraph, makeNode, makeNodeType } from '../../test/fixtures';
import { Inspector } from '../Inspector';
import { answerDialog, docOf, freezeClock, openDialogs, renderWithTheme, resetAll, seed } from './testUtils';

const H = '0123456789abcdef';
const img: Attachment = { file: `assets/${H}-layout.png`, name: 'layout.png', role: 'reference', mime: 'image/png', description: 'Two knobs' };
const sketch: Attachment = { file: `assets/${H}-idea.sketch.png`, name: 'idea', role: 'reference', mime: 'image/png' };
const kick: Attachment = { file: `assets/${H}-kick.wav`, name: 'kick.wav', role: 'embed', mime: 'audio/wav' };

const audioType = makeNodeType({ description: 'Plays a sound', attachments: { accepts: ['audio/*'], role: 'embed', hint: 'The sound to play' } });
const buttonType = makeNodeType({ description: 'A button' });

function info(a: Attachment, patch: Partial<AssetInfo> = {}): AssetInfo {
  return { file: a.file, size: 2048, mime: a.mime ?? 'application/octet-stream', sha256: 'ab'.repeat(32), ...patch };
}

function show(nodes = [makeNode('btn', 'ui/button', { attachments: [img, sketch] }), makeNode('snd', 'media/audio', { attachments: [kick] }), makeNode('note', 'comment')], select = 'btn', assets?: AssetInfo[]) {
  const graph: GraphDoc = makeGraph(nodes);
  seed({ graphs: { main: graph }, nodeTypes: { 'media/audio': audioType, 'ui/button': buttonType }, activeGraph: 'main', selection: { graph: 'main', nodes: [select] } });
  const all = assets ?? nodes.flatMap((n) => (n.attachments ?? []).map((a) => info(a, a === img ? { width: 800, height: 600 } : {})));
  useStore.setState({ assets: Object.fromEntries(all.map((a) => [a.file, a])) });
  return renderWithTheme(<Inspector />);
}

const nodeOf = (id: string) => docOf('main').nodes.find((n) => n.id === id)!;
const section = () => screen.getByTestId('attachments-section');
const rows = () => within(section()).queryAllByTestId('attachment-row');
const row = (name: string) => rows().find((r) => r.getAttribute('data-name') === name)!;

function uploadMock(mime?: string) {
  return vi.spyOn(api, 'uploadAsset').mockImplementation(async (blob: Blob, name: string) => ({
    file: `assets/fedcba9876543210-${name.replace(/ /g, '-')}`,
    size: blob.size,
    mime: mime ?? (blob.type || 'application/octet-stream'),
    sha256: 'cd'.repeat(32),
    existed: false,
  }));
}

function events<K extends keyof UiEvents>(type: K): UiEvents[K][] {
  const seen: UiEvents[K][] = [];
  onUiEvent(type, (p) => seen.push(p));
  return seen;
}

beforeEach(() => {
  resetAll();
  resetUploadsForTests();
  useCapture.setState({ request: null });
});
afterEach(() => {
  stopAudio();
  vi.restoreAllMocks();
});

describe('Inspector → Attachments section', () => {
  it('lists the attachments with thumbnail, name, meta line and role', () => {
    show();
    expect(within(section()).getByText('Attachments')).toBeInTheDocument();
    expect(rows().map((r) => r.getAttribute('data-name'))).toEqual(['layout.png', 'idea']);
    const r = row('layout.png');
    expect(within(r).getByRole('textbox', { name: 'Attachment name layout.png' })).toHaveValue('layout.png');
    expect(within(r).getByTestId('attachment-meta')).toHaveTextContent('PNG · 800×600 · 2.0 KB');
    expect(within(r).getByTestId('attachment-thumb')).toHaveAttribute('data-kind', 'image');
    expect(within(row('idea')).getByTestId('attachment-thumb')).toHaveAttribute('data-kind', 'sketch');
    expect(within(row('idea')).getByTestId('attachment-meta')).toHaveTextContent(/^Sketch/);
    expect(within(r).getByRole('button', { name: 'layout.png: reference for the agent' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(r).getByRole('textbox', { name: 'Description of layout.png' })).toHaveValue('Two knobs');
  });

  it('shows the node type hint as helper text (and a generic one otherwise, a sticky one for comments)', () => {
    const { unmount } = show(undefined, 'snd');
    expect(screen.getByTestId('attachments-hint')).toHaveTextContent('The sound to play. Embeds audio/*.');
    unmount();
    show(undefined, 'btn');
    expect(screen.getByTestId('attachments-hint')).toHaveTextContent(/show the agent what you mean/);
  });

  it('comment nodes have the section too', () => {
    show(undefined, 'note');
    expect(screen.getByTestId('attachments-hint')).toHaveTextContent(/Pin screenshots/);
    expect(screen.getByTestId('attachments-dropzone')).toHaveTextContent(/Drop files here/);
  });

  it('embed is disabled (with a reason) when the node type does not use that MIME type; allowed where accepted', async () => {
    const user = userEvent.setup();
    show();
    const embed = within(row('layout.png')).getByRole('button', { name: 'layout.png: embed in the app' });
    expect(embed).toBeDisabled();
    // switching on an accepting node
    useStore.getState().setSelection({ nodes: ['snd'] });
    await waitFor(() => expect(row('kick.wav')).toBeDefined());
    const ref = within(row('kick.wav')).getByRole('button', { name: 'kick.wav: reference for the agent' });
    const past = useStore.getState().graphs.main.past.length;
    await user.click(ref);
    expect(nodeOf('snd').attachments![0].role).toBe('reference');
    expect(useStore.getState().graphs.main.past.length).toBe(past + 1);
    await user.click(within(row('kick.wav')).getByRole('button', { name: 'kick.wav: embed in the app' }));
    expect(nodeOf('snd').attachments![0].role).toBe('embed');
  });

  it('an embed the type does not accept can still be switched back (the toggle stays enabled)', () => {
    show([makeNode('btn', 'ui/button', { attachments: [{ ...img, role: 'embed' }] })]);
    expect(within(row('layout.png')).getByRole('button', { name: 'layout.png: embed in the app' })).toBeEnabled();
  });

  it('the description is live and one typing burst is one undo step', async () => {
    freezeClock();
    const user = userEvent.setup();
    show();
    const field = within(row('idea')).getByRole('textbox', { name: 'Description of idea' });
    const past = useStore.getState().graphs.main.past.length;
    await user.type(field, 'Big knob');
    expect(nodeOf('btn').attachments![1].description).toBe('Big knob');
    expect(useStore.getState().graphs.main.past.length).toBe(past + 1);
    await user.clear(field);
    expect(nodeOf('btn').attachments![1].description ?? '').toBe('');
  });

  it('renames inline; a clash (any letter case) is refused with a message', async () => {
    const user = userEvent.setup();
    show();
    const name = within(row('idea')).getByRole('textbox', { name: 'Attachment name idea' });
    await user.clear(name);
    await user.type(name, 'LAYOUT.PNG');
    expect(screen.getByText(/Another attachment of this node is called “LAYOUT.PNG”/)).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(nodeOf('btn').attachments![1].name).toBe('idea');
    await user.clear(name);
    await user.type(name, 'main layout{Enter}');
    expect(nodeOf('btn').attachments!.map((a) => a.name)).toEqual(['layout.png', 'main layout']);
  });

  it('adds files from the picker: uploads, then one undo step with the default role', async () => {
    uploadMock('audio/wav');
    show(undefined, 'snd');
    const past = useStore.getState().graphs.main.past.length;
    const input = screen.getByTestId('attachment-input') as HTMLInputElement;
    await act(async () => {
      fireEvent.change(input, { target: { files: [new File(['a'], 'snare.wav', { type: 'audio/wav' }), new File(['b'], 'hat.wav', { type: 'audio/wav' })] } });
    });
    await waitFor(() => expect(nodeOf('snd').attachments).toHaveLength(3));
    expect(nodeOf('snd').attachments!.slice(1).map((a) => [a.name, a.role])).toEqual([
      ['snare.wav', 'embed'],
      ['hat.wav', 'embed'],
    ]);
    expect(useStore.getState().graphs.main.past.length).toBe(past + 1);
  });

  it('the Add files header button and the drop zone open the picker', async () => {
    const user = userEvent.setup();
    show();
    const input = screen.getByTestId('attachment-input') as HTMLInputElement;
    const click = vi.spyOn(input, 'click').mockImplementation(() => {});
    await user.click(screen.getByRole('button', { name: 'Add files…' }));
    await user.click(screen.getByTestId('attachments-dropzone'));
    expect(click).toHaveBeenCalledTimes(2);
  });

  it('dropping files on the section attaches them; dragging OS files highlights it', async () => {
    uploadMock();
    const offGuard = installFileDropGuard(window); // the app-wide guard: no "drop on a node" hint for a taken drop
    show();
    const f = new File(['x'], 'mood.jpg', { type: 'image/jpeg' });
    const dt = { types: ['Files'], files: [f], items: [], dropEffect: 'none' };
    fireEvent.dragOver(section(), { dataTransfer: dt });
    expect(section()).toHaveAttribute('data-drop-target', 'true');
    expect(screen.getByTestId('attachments-dropzone')).toHaveTextContent('Drop to attach');
    await act(async () => {
      fireEvent.drop(section(), { dataTransfer: dt });
    });
    await waitFor(() => expect(nodeOf('btn').attachments!.map((a) => a.name)).toContain('mood.jpg'));
    expect(section()).not.toHaveAttribute('data-drop-target');
    expect(useUi.getState().notifications.map((t) => t.message)).not.toContain(DROP_HINT);
    offGuard();
  });

  it('drags without files (a node type from the Library) are not taken', () => {
    show();
    const ev = fireEvent.dragOver(section(), { dataTransfer: { types: ['application/x-vibegraph-node-type'], files: [], items: [] } });
    expect(ev).toBe(true); // not prevented
    expect(section()).not.toHaveAttribute('data-drop-target');
  });

  it('Ctrl+V of an image anywhere in the node Inspector attaches it as "screenshot.png"', async () => {
    uploadMock();
    show();
    const image = new File(['png'], 'image.png', { type: 'image/png' });
    const target = screen.getByRole('textbox', { name: 'Label' });
    await act(async () => {
      fireEvent.paste(target, { clipboardData: { files: [image], items: [], types: ['Files'], getData: () => '' } });
    });
    await waitFor(() => expect(nodeOf('btn').attachments!.map((a) => a.name)).toContain('screenshot.png'));
  });

  it('pasting text (even with a file on the clipboard) into a field is a normal text paste', async () => {
    const spy = uploadMock();
    show();
    const target = screen.getByRole('textbox', { name: 'Label' });
    fireEvent.paste(target, { clipboardData: { files: [new File(['x'], 'notes.txt')], items: [], types: ['Files', 'text/plain'], getData: (t: string) => (t === 'text/plain' ? 'notes.txt' : '') } });
    fireEvent.paste(target, { clipboardData: { files: [], items: [], types: ['text/plain'], getData: () => 'hello' } });
    await act(async () => {});
    expect(spy).not.toHaveBeenCalled();
  });

  it('removing a reference is immediate (undoable); an embed asks first', async () => {
    const user = userEvent.setup();
    show(undefined, 'snd');
    await user.click(within(row('kick.wav')).getByRole('button', { name: 'More actions for kick.wav' }));
    await user.click(screen.getByRole('menuitem', { name: 'Remove' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    expect(answerDialog('Cancel').title).toBe('Remove “kick.wav”?');
    expect(nodeOf('snd').attachments).toHaveLength(1);
    await user.click(within(row('kick.wav')).getByRole('button', { name: 'More actions for kick.wav' }));
    await user.click(screen.getByRole('menuitem', { name: 'Remove' }));
    await waitFor(() => expect(openDialogs()).toHaveLength(1));
    const { markdown } = answerDialog('Remove');
    expect(markdown).toMatch(/ctx\.attachment\("kick\.wav"\)/);
    await waitFor(() => expect(nodeOf('snd').attachments).toBeUndefined());

    useStore.getState().setSelection({ nodes: ['btn'] });
    await waitFor(() => expect(row('layout.png')).toBeDefined());
    const thumb = within(row('layout.png')).getByRole('button', { name: 'Open layout.png' });
    thumb.focus();
    await user.keyboard('{Delete}');
    expect(nodeOf('btn').attachments!.map((a) => a.name)).toEqual(['idea']);
    expect(openDialogs()).toHaveLength(0);
    useStore.getState().undo('main');
    expect(nodeOf('btn').attachments!.map((a) => a.name)).toEqual(['layout.png', 'idea']);
  });

  it('reorders with Move up / down (menu) and Alt+↑ / Alt+↓', async () => {
    const user = userEvent.setup();
    show();
    await user.click(within(row('layout.png')).getByRole('button', { name: 'More actions for layout.png' }));
    expect(screen.getByRole('menuitem', { name: 'Move up' })).toHaveAttribute('aria-disabled', 'true');
    await user.click(screen.getByRole('menuitem', { name: 'Move down' }));
    expect(nodeOf('btn').attachments!.map((a) => a.name)).toEqual(['idea', 'layout.png']);
    within(row('layout.png')).getByRole('button', { name: 'Open layout.png' }).focus();
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(nodeOf('btn').attachments!.map((a) => a.name)).toEqual(['layout.png', 'idea']);
  });

  it('Open (thumbnail, menu, view button) emits openAttachment; Edit sketch emits openSketch with the name', async () => {
    const user = userEvent.setup();
    const opened = events('openAttachment');
    const sketches = events('openSketch');
    show();
    await user.click(within(row('layout.png')).getByRole('button', { name: 'Open layout.png' }));
    await user.click(within(row('idea')).getByRole('button', { name: 'View idea' }));
    expect(opened).toEqual([
      { graph: 'main', nodeId: 'btn', name: 'layout.png' },
      { graph: 'main', nodeId: 'btn', name: 'idea' },
    ]);
    await user.click(within(row('layout.png')).getByRole('button', { name: 'More actions for layout.png' }));
    expect(screen.queryByRole('menuitem', { name: 'Edit sketch' })).toBeNull();
    await user.keyboard('{Escape}');
    await user.click(within(row('idea')).getByRole('button', { name: 'More actions for idea' }));
    expect(screen.queryByRole('menuitem', { name: 'Draw over it…' })).toBeNull(); // a sketch is edited, not drawn over
    await user.click(screen.getByRole('menuitem', { name: 'Edit sketch' }));
    expect(sketches).toEqual([{ graph: 'main', nodeId: 'btn', name: 'idea' }]);
  });

  it('“Draw over it…” on a picture opens the sketch pad with that picture (a new sketch; the picture stays)', async () => {
    const user = userEvent.setup();
    const sketches = events('openSketch');
    show();
    await user.click(within(row('layout.png')).getByRole('button', { name: 'More actions for layout.png' }));
    await user.click(screen.getByRole('menuitem', { name: 'Draw over it…' }));
    expect(sketches).toEqual([{ graph: 'main', nodeId: 'btn', name: 'layout.png' }]);
  });

  it('Replace file… picks one file (same kind) and swaps it keeping name, role and description', async () => {
    const user = userEvent.setup();
    uploadMock();
    show();
    const f = new File(['new'], 'layout-v2.png', { type: 'image/png' });
    let accept = '';
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      if (this.getAttribute('data-testid') !== 'attach-file-picker') return;
      accept = this.accept;
      expect(this.multiple).toBe(false);
      Object.defineProperty(this, 'files', { value: [f] });
      this.dispatchEvent(new Event('change'));
    });
    const past = useStore.getState().graphs.main.past.length;
    await user.click(within(row('layout.png')).getByRole('button', { name: 'More actions for layout.png' }));
    await user.click(screen.getByRole('menuitem', { name: 'Replace file…' }));
    await waitFor(() => expect(nodeOf('btn').attachments![0].file).toBe('assets/fedcba9876543210-layout-v2.png'));
    expect(nodeOf('btn').attachments![0]).toMatchObject({ name: 'layout.png', role: 'reference', description: 'Two knobs' });
    expect(accept).toBe('image/*,image/png');
    expect(useStore.getState().graphs.main.past.length).toBe(past + 1);
  });

  it('audio thumbnails play / pause inline (one player for the whole app)', async () => {
    const user = userEvent.setup();
    const made: { src: string; paused: boolean }[] = [];
    const restore = __setAudioFactoryForTests((src: string) => {
      const a = { src, paused: true, play: () => ((a.paused = false), Promise.resolve()), pause: () => (a.paused = true), addEventListener() {}, removeEventListener() {}, removeAttribute() {}, load() {} };
      made.push(a);
      return a as unknown as HTMLAudioElement;
    });
    show(undefined, 'snd');
    await user.click(within(row('kick.wav')).getByRole('button', { name: 'Play kick.wav' }));
    expect(made).toHaveLength(1);
    expect(made[0].src).toBe(`/api/assets/${H}-kick.wav`);
    expect(made[0].paused).toBe(false);
    await user.click(within(row('kick.wav')).getByRole('button', { name: 'Pause kick.wav' }));
    expect(made[0].paused).toBe(true);
    restore();
  });

  it('header buttons: Record audio / Take photo open the capture dialogs; Sketch… opens the sketch pad', async () => {
    const user = userEvent.setup();
    const sketches = events('openSketch');
    show();
    await user.click(screen.getByRole('button', { name: 'Record audio…' }));
    expect(useCapture.getState().request).toMatchObject({ kind: 'audio', graph: 'main', nodeId: 'btn' });
    await user.click(screen.getByRole('button', { name: 'Take photo…' }));
    expect(useCapture.getState().request).toMatchObject({ kind: 'photo', graph: 'main', nodeId: 'btn' });
    await user.click(screen.getByRole('button', { name: 'Sketch…' }));
    expect(sketches).toEqual([{ graph: 'main', nodeId: 'btn' }]);
  });

  it('a missing file shows "Missing file" and a broken thumbnail', () => {
    show(undefined, 'btn', [info(sketch)]);
    expect(within(row('layout.png')).getByTestId('attachment-missing')).toHaveTextContent('Missing file');
    expect(within(row('layout.png')).getByTestId('attachment-thumb')).toHaveAttribute('data-missing', 'true');
    expect(within(row('idea')).queryByTestId('attachment-missing')).toBeNull();
  });

  it('unknown assets (older server) are not reported missing', () => {
    show();
    act(() => useStore.setState({ assets: null }));
    expect(within(row('layout.png')).queryByTestId('attachment-missing')).toBeNull();
  });

  it('big files (> 10 MB) get a warning', () => {
    show(undefined, 'btn', [info(img, { size: 12 * 1024 * 1024 }), info(sketch)]);
    expect(within(row('layout.png')).getByLabelText('Big file')).toBeInTheDocument();
    expect(within(row('idea')).queryByLabelText('Big file')).toBeNull();
  });

  it('uploads to this node show inline progress rows', () => {
    show();
    act(() => {
      beginUpload('huge.mov', 1000, { graph: 'main', nodeId: 'btn' });
      beginUpload('other.png', 10, { graph: 'main', nodeId: 'snd' });
    });
    const up = within(section()).getAllByTestId('attachment-uploading');
    expect(up).toHaveLength(1);
    expect(up[0]).toHaveTextContent('huge.mov');
  });

  // ---- review (M3)
  it('Alt+↑ / Alt+↓ keep the keyboard focus on the moved attachment (so the next Alt+↑ / Ctrl+Z works)', async () => {
    const user = userEvent.setup();
    show();
    within(row('idea')).getByRole('button', { name: 'Open idea' }).focus();
    await user.keyboard('{Alt>}{ArrowUp}{/Alt}');
    expect(nodeOf('btn').attachments!.map((a) => a.name)).toEqual(['idea', 'layout.png']);
    await waitFor(() => expect(document.activeElement).toBe(within(row('idea')).getByRole('button', { name: 'Open idea' })));
    await user.keyboard('{Alt>}{ArrowDown}{/Alt}');
    expect(nodeOf('btn').attachments!.map((a) => a.name)).toEqual(['layout.png', 'idea']);
    await waitFor(() => expect(document.activeElement).toBe(within(row('idea')).getByRole('button', { name: 'Open idea' })));
  });

  it('a missing file offers "Replace file…" right in the row', async () => {
    const user = userEvent.setup();
    uploadMock();
    show(undefined, 'btn', [info(sketch)]);
    const f = new File(['new'], 'again.png', { type: 'image/png' });
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      if (this.getAttribute('data-testid') !== 'attach-file-picker') return;
      Object.defineProperty(this, 'files', { value: [f] });
      this.dispatchEvent(new Event('change'));
    });
    await user.click(within(row('layout.png')).getByRole('button', { name: 'Replace the missing file of layout.png' }));
    await waitFor(() => expect(nodeOf('btn').attachments![0].file).toBe('assets/fedcba9876543210-again.png'));
    expect(nodeOf('btn').attachments![0]).toMatchObject({ name: 'layout.png', description: 'Two knobs' });
  });

  it('the meta line shows its full text on hover (it is cut off in a narrow Inspector)', () => {
    show();
    expect(within(row('layout.png')).getByTestId('attachment-meta')).toHaveAttribute('title', 'PNG · 800×600 · 2.0 KB');
  });

  it('an inline upload row can be cancelled', async () => {
    const user = userEvent.setup();
    show();
    const abort = new AbortController();
    act(() => {
      beginUpload('huge.mov', 1000, { graph: 'main', nodeId: 'btn' }, abort);
    });
    await user.click(within(section()).getByRole('button', { name: 'Cancel uploading huge.mov' }));
    expect(abort.signal.aborted).toBe(true);
  });

  it('works in the light theme too (renders)', () => {
    const graph = makeGraph([makeNode('btn', 'ui/button', { attachments: [img] })]);
    seed({ graphs: { main: graph }, activeGraph: 'main', selection: { graph: 'main', nodes: ['btn'] } });
    renderWithTheme(<Inspector />, 'light');
    expect(rows()).toHaveLength(1);
  });
});
