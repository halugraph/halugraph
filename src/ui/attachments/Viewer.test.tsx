import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AssetInfo, Attachment } from '../../shared';
import { api } from '../api/client';
import { graphState, renderWithTheme, resetAll } from '../panels/inspector/testUtils';
import { emitUiEvent, onUiEvent, type UiEvents } from '../state/events';
import { useStore } from '../state/store';
import { makeGraph, makeNode, makeServerState, makeHlg } from '../test/fixtures';
import { __setAudioFactoryForTests, stopAudio, toggleAudio, useAudioPlayback } from '../editors/graph/audioPlayback';
import { AttachmentViewer } from './Viewer';

const H = '0123456789abcdef';
const img: Attachment = { file: `assets/${H}-layout.png`, name: 'layout.png', role: 'reference', mime: 'image/png', description: 'Two knobs on top' };
const sketch: Attachment = { file: `assets/${H}-idea.sketch.png`, name: 'idea', role: 'reference', mime: 'image/png' };
const kick: Attachment = { file: `assets/${H}-kick.wav`, name: 'kick.wav', role: 'embed', mime: 'audio/wav' };
const csv: Attachment = { file: `assets/${H}-data.csv`, name: 'data.csv', role: 'embed', mime: 'text/csv' };
const json: Attachment = { file: `assets/${H}-cfg.json`, name: 'cfg.json', role: 'reference', mime: 'application/json' };
const pdf: Attachment = { file: `assets/${H}-spec.pdf`, name: 'spec.pdf', role: 'reference', mime: 'application/pdf' };
const bin: Attachment = { file: `assets/${H}-blob.bin`, name: 'blob.bin', role: 'reference', mime: 'application/octet-stream' };
const vid: Attachment = { file: `assets/${H}-clip.mp4`, name: 'clip.mp4', role: 'reference', mime: 'video/mp4' };

const initial = useStore.getState();

function seedNode(attachments: Attachment[], assets: Attachment[] = attachments) {
  const doc = makeGraph([makeNode('btn', 'ui/button', { attachments })]);
  useStore.setState(
    {
      ...initial,
      ready: true,
      server: makeServerState(),
      hlg: makeHlg(),
      hlgBase: makeHlg(),
      graphs: { main: graphState('main', doc) },
      nodeTypes: {},
      assets: Object.fromEntries(assets.map((a): [string, AssetInfo] => [a.file, { file: a.file, size: 1234, mime: a.mime ?? '', sha256: 'ab'.repeat(32) }])),
    },
    true,
  );
}

const open = (name: string) => act(() => emitUiEvent('openAttachment', { graph: 'main', nodeId: 'btn', name }));
const viewer = () => screen.queryByTestId('attachment-viewer');

beforeEach(() => resetAll());
afterEach(() => vi.restoreAllMocks());

describe('AttachmentViewer', () => {
  it('renders nothing until openAttachment; an unknown name opens nothing', () => {
    seedNode([img]);
    renderWithTheme(<AttachmentViewer />);
    expect(viewer()).toBeNull();
    open('nope');
    expect(viewer()).toBeNull();
  });

  it('images: a zoomable lightbox with name, facts, role, description; zoom buttons and keys', async () => {
    const user = userEvent.setup();
    seedNode([img, sketch]);
    renderWithTheme(<AttachmentViewer />);
    open('LAYOUT.PNG'); // names are case-insensitive
    const v = viewer()!;
    expect(v).toHaveAttribute('data-kind', 'image');
    expect(within(v).getByRole('heading', { name: 'layout.png' })).toBeInTheDocument();
    expect(within(v).getByText(/PNG · 1\.2 KB/)).toBeInTheDocument();
    expect(within(v).getByText('Reference')).toBeInTheDocument();
    expect(within(v).getByTestId('viewer-description')).toHaveTextContent('Two knobs on top');
    const stage = within(v).getByTestId('image-stage');
    const image = stage.querySelector('img')!;
    expect(image).toHaveAttribute('src', `/api/assets/${H}-layout.png`);
    expect(image).toHaveAttribute('alt', 'Two knobs on top');
    expect(stage).toHaveAttribute('data-zoom', '100');
    await user.click(within(v).getByRole('button', { name: 'Zoom in' }));
    expect(stage).toHaveAttribute('data-zoom', '150');
    fireEvent.keyDown(stage, { key: '-' });
    expect(stage).toHaveAttribute('data-zoom', '100');
    fireEvent.keyDown(stage, { key: '-' });
    expect(stage).toHaveAttribute('data-zoom', '75');
    fireEvent.keyDown(stage, { key: '1' });
    expect(stage).toHaveAttribute('data-zoom', '100');
    expect(within(v).getByRole('link', { name: 'Download' })).toHaveAttribute('download', 'layout.png');
  });

  it('←/→ and the side buttons walk the node’s attachments (wrapping); the counter follows', async () => {
    const user = userEvent.setup();
    seedNode([img, sketch, kick]);
    renderWithTheme(<AttachmentViewer />);
    open('layout.png');
    expect(within(viewer()!).getByLabelText('Attachment 1 of 3')).toBeInTheDocument();
    fireEvent.keyDown(within(viewer()!).getByTestId('image-stage'), { key: 'ArrowRight' });
    expect(viewer()).toHaveAttribute('data-name', 'idea');
    await user.click(within(viewer()!).getByRole('button', { name: 'Next attachment' }));
    expect(viewer()).toHaveAttribute('data-name', 'kick.wav');
    await user.click(within(viewer()!).getByRole('button', { name: 'Next attachment' }));
    expect(viewer()).toHaveAttribute('data-name', 'layout.png');
    await user.click(within(viewer()!).getByRole('button', { name: 'Previous attachment' }));
    expect(viewer()).toHaveAttribute('data-name', 'kick.wav');
  });

  it('Esc and the close button close it', async () => {
    const user = userEvent.setup();
    seedNode([img]);
    renderWithTheme(<AttachmentViewer />);
    open('layout.png');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(viewer()).toBeNull());
    open('layout.png');
    await user.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(viewer()).toBeNull());
  });

  it('follows a rename while open and closes when the attachment is removed', async () => {
    seedNode([img, sketch]);
    renderWithTheme(<AttachmentViewer />);
    open('idea');
    act(() =>
      useStore.getState().updateGraph('main', (g) => ({
        ...g,
        nodes: g.nodes.map((n) => ({ ...n, attachments: n.attachments!.map((a) => (a.name === 'idea' ? { ...a, name: 'big idea' } : a)) })),
      })),
    );
    await waitFor(() => expect(viewer()).toHaveAttribute('data-name', 'big idea'));
    act(() => useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n) => ({ ...n, attachments: [img] })) })));
    await waitFor(() => expect(viewer()).toBeNull());
  });

  it('sketches: shown on paper with “Edit sketch”, which opens the sketch pad and closes the viewer', async () => {
    const user = userEvent.setup();
    const seen: UiEvents['openSketch'][] = [];
    const off = onUiEvent('openSketch', (p) => seen.push(p));
    seedNode([sketch]);
    renderWithTheme(<AttachmentViewer />);
    open('idea');
    expect(viewer()).toHaveAttribute('data-kind', 'sketch');
    await user.click(screen.getByRole('button', { name: 'Edit sketch' }));
    expect(seen).toEqual([{ graph: 'main', nodeId: 'btn', name: 'idea' }]);
    await waitFor(() => expect(viewer()).toBeNull());
    off();
  });

  it('pictures (not sketches) offer “Draw over it…”: the sketch pad opens with that picture, the viewer closes', async () => {
    const user = userEvent.setup();
    const seen: UiEvents['openSketch'][] = [];
    const off = onUiEvent('openSketch', (p) => seen.push(p));
    seedNode([img, sketch]);
    renderWithTheme(<AttachmentViewer />);
    open(img.name);
    expect(screen.queryByRole('button', { name: 'Edit sketch' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Draw over it…' }));
    expect(seen).toEqual([{ graph: 'main', nodeId: 'btn', name: img.name }]);
    await waitFor(() => expect(viewer()).toBeNull());
    open('idea');
    expect(screen.queryByRole('button', { name: 'Draw over it…' })).toBeNull();
    off();
  });

  it('audio and video get players; PDFs a frame; unknown files their facts and a download', () => {
    seedNode([kick, vid, pdf, bin]);
    renderWithTheme(<AttachmentViewer />);
    open('kick.wav');
    expect(screen.getByTestId('viewer-audio')).toHaveAttribute('src', `/api/assets/${H}-kick.wav`);
    expect(within(viewer()!).getByText('Embed')).toBeInTheDocument();
    open('clip.mp4');
    expect(screen.getByTestId('viewer-video')).toHaveAttribute('src', `/api/assets/${H}-clip.mp4`);
    open('spec.pdf');
    expect(screen.getByTestId('viewer-pdf')).toHaveAttribute('src', `/api/assets/${H}-spec.pdf`);
    open('blob.bin');
    expect(screen.getByText('There is no preview for this kind of file.')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /Download/ }).length).toBeGreaterThan(0);
  });

  // ---- review (M3)
  it('one sound at a time: the viewer player stops the canvas / Inspector audio, and is paused when those start', () => {
    const restore = __setAudioFactoryForTests(() => {
      const el = document.createElement('audio');
      el.play = () => Promise.resolve();
      return el;
    });
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    try {
      seedNode([kick, vid]);
      renderWithTheme(<AttachmentViewer />);
      act(() => toggleAudio('canvas:kick', '/x.wav', 'kick'));
      expect(useAudioPlayback.getState().playing).toBe('canvas:kick');
      open('kick.wav');
      const player = screen.getByTestId('viewer-audio') as HTMLAudioElement;
      act(() => {
        fireEvent.play(player);
      });
      expect(useAudioPlayback.getState().playing).toBeNull();
      pause.mockClear();
      act(() => toggleAudio('canvas:kick', '/x.wav', 'kick'));
      expect(pause.mock.contexts).toContain(player);
      // video too
      open('clip.mp4');
      const video = screen.getByTestId('viewer-video') as HTMLVideoElement;
      act(() => {
        fireEvent.play(video);
      });
      expect(useAudioPlayback.getState().playing).toBeNull();
      pause.mockClear();
      act(() => toggleAudio('canvas:kick', '/x.wav', 'kick'));
      expect(pause.mock.contexts).toContain(video);
    } finally {
      stopAudio();
      restore();
    }
  });

  it('PDFs: besides the frame (blank where the browser will not show a sandboxed PDF), “Open in new tab” and “Download” are right there', () => {
    seedNode([pdf]);
    renderWithTheme(<AttachmentViewer />);
    open('spec.pdf');
    const bar = screen.getByTestId('viewer-pdf-actions');
    expect(within(bar).getByRole('link', { name: /Open in new tab/ })).toHaveAttribute('href', `/api/assets/${H}-spec.pdf`);
    expect(within(bar).getByRole('link', { name: /Open in new tab/ })).toHaveAttribute('target', '_blank');
    expect(within(bar).getByRole('link', { name: /Download/ })).toHaveAttribute('download', 'spec.pdf');
    expect(bar).toHaveTextContent(/blank/i);
  });

  it('CSV as a table, JSON pretty-printed (fetched from the asset URL)', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      String(url).endsWith('data.csv') ? new Response('name,bpm\n"Smith, J",120\nx,90\n') : new Response('{"a":[1,2]}'),
    );
    seedNode([csv, json]);
    renderWithTheme(<AttachmentViewer />);
    open('data.csv');
    const table = await screen.findByTestId('csv-table');
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual(['', 'name', 'bpm']);
    expect(within(table).getAllByRole('row')).toHaveLength(3);
    expect(within(table).getByText('Smith, J')).toBeInTheDocument();
    expect(screen.getByText(/2 rows × 2 columns/)).toBeInTheDocument();
    open('cfg.json');
    await screen.findByTestId('text-preview');
    expect(screen.getByTestId('text-preview').textContent).toBe('{\n  "a": [\n    1,\n    2\n  ]\n}');
    expect(fetchMock).toHaveBeenCalledWith(`/api/assets/${H}-cfg.json`, expect.anything());
  });

  it('a missing file says so', () => {
    seedNode([img], []);
    renderWithTheme(<AttachmentViewer />);
    open('layout.png');
    expect(screen.getByText(/is missing from the project/)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Download' })).toBeNull();
  });

  it('a missing file can be replaced right from the viewer (keeps name, role, description)', async () => {
    const user = userEvent.setup();
    seedNode([img], []);
    vi.spyOn(api, 'uploadAsset').mockImplementation(async (blob: Blob, name: string) => ({ file: `assets/fedcba9876543210-${name}`, size: blob.size, mime: 'image/png', sha256: 'cd'.repeat(32), existed: false }));
    const f = new File(['new'], 'again.png', { type: 'image/png' });
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      if (this.getAttribute('data-testid') !== 'attach-file-picker') return;
      Object.defineProperty(this, 'files', { value: [f] });
      this.dispatchEvent(new Event('change'));
    });
    renderWithTheme(<AttachmentViewer />);
    open('layout.png');
    await user.click(screen.getByRole('button', { name: 'Replace file…' }));
    await waitFor(() => expect(useStore.getState().graphs.main.doc.nodes[0].attachments![0].file).toBe('assets/fedcba9876543210-again.png'));
    expect(useStore.getState().graphs.main.doc.nodes[0].attachments![0]).toMatchObject({ name: 'layout.png', description: 'Two knobs on top' });
    // the viewer now shows the picture
    await waitFor(() => expect(screen.queryByText(/is missing from the project/)).toBeNull());
  });

  it('renders in the light theme', () => {
    seedNode([img]);
    renderWithTheme(<AttachmentViewer />, 'light');
    open('layout.png');
    expect(viewer()).not.toBeNull();
  });
});
