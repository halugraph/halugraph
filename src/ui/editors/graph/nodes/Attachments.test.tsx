import { Profiler, type ComponentType } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { ReactFlow, ReactFlowProvider, type NodeProps, type NodeTypes } from '@xyflow/react';
import { updateNode, type AssetInfo, type GraphDoc } from '../../../../shared';
import { onUiEvent } from '../../../state/events';
import { useStore } from '../../../state/store';
import { createAppTheme } from '../../../theme';
import { __setAudioFactoryForTests, stopAudio, useAudioPlayback } from '../audioPlayback';
import { createNodeConverter, type HlgFlowNode } from '../convert';
import { GraphEditorContext, createEditorUiStore } from '../editorContext';
import { useGraphPrefs } from '../prefs';
import { att, fakeAssetUrl } from '../test-attachments';
import { gnode, port, seedStore } from '../test-utils';
import { thumbSize } from './Attachments';
import { NODE_TYPES } from './index';

vi.mock('../../../state/attachments', async () => (await import('../test-attachments')).fakeUiAttachments());

/** Per-node render counts (a Profiler around every node component). */
const renderCounts = new Map<string, number>();
const COUNTED: NodeTypes = Object.fromEntries(
  Object.entries(NODE_TYPES).map(([k, C]) => {
    const Inner = C as ComponentType<NodeProps<HlgFlowNode>>;
    const Wrapped = (props: NodeProps<HlgFlowNode>) => (
      <Profiler id={props.id} onRender={() => renderCounts.set(props.id, (renderCounts.get(props.id) ?? 0) + 1)}>
        <Inner {...props} />
      </Profiler>
    );
    return [k, Wrapped];
  }),
);

function renderGraph(doc: GraphDoc, opts: { mode?: 'dark' | 'light'; assets?: Record<string, AssetInfo> } = {}) {
  seedStore({ main: doc });
  if (opts.assets) useStore.setState({ assets: opts.assets });
  const nodes = createNodeConverter()(doc, { graph: 'main', selected: new Set(), measured: new Map(doc.nodes.map((n) => [n.id, { width: 220, height: 160 }])) });
  const ui = createEditorUiStore();
  const utils = render(
    <ThemeProvider theme={createAppTheme(opts.mode ?? 'dark')}>
      <GraphEditorContext.Provider value={{ graph: 'main', ui, focusCanvas: vi.fn() }}>
        <ReactFlowProvider>
          <div style={{ width: 1200, height: 900 }}>
            <ReactFlow nodes={nodes} nodeTypes={COUNTED} />
          </div>
        </ReactFlowProvider>
      </GraphEditorContext.Provider>
    </ThemeProvider>,
  );
  return { ...utils, ui, user: userEvent.setup() };
}

const nodeEl = (id: string) => document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`)!;

function listen() {
  const opened: { graph: string; nodeId: string; name: string }[] = [];
  const off = onUiEvent('openAttachment', (p) => opened.push(p));
  return { opened, off };
}

class FakeAudio {
  static made: FakeAudio[] = [];
  paused = true;
  constructor(public src: string) {
    FakeAudio.made.push(this);
  }
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  addEventListener() {}
  removeEventListener() {}
}

const sketch = att('layout', 'image/png', { file: 'assets/aaaaaaaaaaaaaaaa-layout.sketch.png', description: 'Two knobs on top' });
const photo = att('mood photo', 'image/jpeg');
const kick = att('kick', 'audio/wav', { role: 'embed' });
const snare = att('snare', 'audio/webm');

describe('the paperclip badge', () => {
  it('shows the count with a summary label; nodes without attachments have none', () => {
    renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { attachments: [sketch, kick] }), gnode('b')] });
    const badge = within(nodeEl('a')).getByTestId('node-attachments');
    expect(badge).toHaveTextContent('2');
    expect(badge).toHaveAccessibleName('2 attachments: layout (reference), kick (embed)');
    expect(within(nodeEl('b')).queryByTestId('node-attachments')).toBeNull();
    // it sits in the header, before the problem badge
    expect(nodeEl('a').querySelector('.hlg-node__header [data-testid="node-attachments"]')).not.toBeNull();
  });

  it('a click opens the only attachment', async () => {
    const { user } = renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { attachments: [sketch] })] });
    const { opened, off } = listen();
    await user.click(within(nodeEl('a')).getByTestId('node-attachments'));
    expect(opened).toEqual([{ graph: 'main', nodeId: 'a', name: 'layout' }]);
    off();
  });

  it('with several, a click opens a menu to pick one (names + roles)', async () => {
    const { user } = renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { attachments: [sketch, kick, photo] })] });
    const { opened, off } = listen();
    const badge = within(nodeEl('a')).getByTestId('node-attachments');
    expect(badge).toHaveAttribute('aria-haspopup', 'menu');
    await user.click(badge);
    const menu = await screen.findByRole('menu', { name: 'Attachments of a' });
    const items = within(menu).getAllByRole('menuitem');
    expect(items.map((i) => i.textContent)).toEqual(['layoutreference', 'kickembed', 'mood photoreference']);
    expect(opened).toEqual([]);
    await user.click(items[1]);
    expect(opened).toEqual([{ graph: 'main', nodeId: 'a', name: 'kick' }]);
    expect(screen.queryByRole('menu')).toBeNull();
    off();
  });

  it('shows the tooltip with names and roles on hover', async () => {
    const { user } = renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { attachments: [sketch, kick] })] });
    await user.hover(within(nodeEl('a')).getByTestId('node-attachments'));
    const tip = await screen.findByRole('tooltip', {}, { timeout: 2000 });
    expect(tip).toHaveTextContent('layout');
    expect(tip).toHaveTextContent('embed');
    expect(tip).toHaveTextContent('Click to choose one to open');
  });

  it('is on comments and graph-input / graph-output pills too', () => {
    renderGraph({
      description: '',
      nodes: [gnode('c', 'comment', { inputs: [], outputs: [], attachments: [kick] }), gnode('i', 'graph-input', { inputs: [], outputs: [port('x')], attachments: [sketch] })],
    });
    expect(within(nodeEl('c')).getByTestId('node-attachments')).toHaveTextContent('1');
    expect(within(nodeEl('i')).getByTestId('node-attachments')).toHaveTextContent('1');
  });

  it('a double-click on the badge does not start editing the action', async () => {
    const { user, ui } = renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { attachments: [sketch] })] });
    await user.dblClick(within(nodeEl('a')).getByTestId('node-attachments'));
    expect(ui.getState().editing).toBeNull();
  });
});

describe('thumbnails', () => {
  it('shows the FIRST image or sketch under the action, lazy and async, from the asset URL', () => {
    renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { action: 'Knobs', attachments: [kick, sketch, photo] })] });
    const thumb = within(nodeEl('a')).getByTestId('node-thumbnail');
    const img = thumb.querySelector('img')!;
    expect(img).toHaveAttribute('src', fakeAssetUrl(sketch.file));
    expect(img).toHaveAttribute('loading', 'lazy');
    expect(img).toHaveAttribute('decoding', 'async');
    expect(img).toHaveAttribute('alt', 'Sketch: layout');
    expect(img).toHaveAttribute('draggable', 'false');
    // after the action
    const action = nodeEl('a').querySelector('.hlg-node__action')!;
    expect(action.compareDocumentPosition(thumb) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('carries the image size (scaled to 320 px wide) when known, so loading never resizes the node', () => {
    renderGraph(
      { description: '', nodes: [gnode('a', 'ui/slider', { attachments: [photo] })] },
      { assets: { [photo.file]: { file: photo.file, size: 1, mime: 'image/jpeg', sha256: 'x', width: 800, height: 400 } } },
    );
    const img = within(nodeEl('a')).getByTestId('node-thumbnail').querySelector('img')!;
    expect(img).toHaveAttribute('width', '320');
    expect(img).toHaveAttribute('height', '160');
  });

  it('thumbSize scales down, keeps small images, and survives unknown / broken sizes', () => {
    expect(thumbSize(undefined, undefined)).toEqual({ width: 320, height: 180 });
    expect(thumbSize(100, 0)).toEqual({ width: 320, height: 180 });
    expect(thumbSize(-5, 10)).toEqual({ width: 320, height: 180 });
    expect(thumbSize(Number.NaN, 10)).toEqual({ width: 320, height: 180 });
    expect(thumbSize(1280, 800)).toEqual({ width: 320, height: 200 });
    expect(thumbSize(64, 48)).toEqual({ width: 64, height: 48 });
    expect(thumbSize(10000, 1)).toEqual({ width: 320, height: 1 });
  });

  it('follows the "Show attachment thumbnails" preference (audio rows stay)', () => {
    renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { attachments: [sketch, kick] })] });
    expect(within(nodeEl('a')).queryByTestId('node-thumbnail')).not.toBeNull();
    act(() => useGraphPrefs.getState().setThumbnails(false));
    expect(within(nodeEl('a')).queryByTestId('node-thumbnail')).toBeNull();
    expect(within(nodeEl('a')).getByTestId('node-audio')).toBeInTheDocument();
    act(() => useGraphPrefs.getState().setThumbnails(true));
    expect(within(nodeEl('a')).queryByTestId('node-thumbnail')).not.toBeNull();
  });

  it('no strip at all for nodes without images or audio', () => {
    renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { attachments: [att('spec', 'application/pdf')] })] });
    expect(nodeEl('a').querySelector('.hlg-node__attachments')).toBeNull();
    expect(within(nodeEl('a')).getByTestId('node-attachments')).toHaveTextContent('1');
  });

  it('hover shows a larger preview with name, role, size and description', async () => {
    const { user } = renderGraph(
      { description: '', nodes: [gnode('a', 'ui/slider', { attachments: [sketch] })] },
      { assets: { [sketch.file]: { file: sketch.file, size: 1, mime: 'image/png', sha256: 'x', width: 1024, height: 768 } } },
    );
    await user.hover(within(nodeEl('a')).getByTestId('node-thumbnail'));
    const preview = await screen.findByTestId('thumbnail-preview', {}, { timeout: 2000 });
    expect(preview.querySelector('img')).toHaveAttribute('src', fakeAssetUrl(sketch.file));
    expect(preview).toHaveTextContent('layout');
    expect(preview).toHaveTextContent('reference · 1024×768');
    expect(preview).toHaveTextContent('Two knobs on top');
    expect(preview).toHaveTextContent('Double-click to open');
  });

  it('a double-click opens the viewer (not the inline action editor)', async () => {
    const { ui } = renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { attachments: [photo] })] });
    const { opened, off } = listen();
    // (fireEvent: user-event's mousedown has no `view`, which xyflow's d3-drag needs for draggable parts)
    fireEvent.doubleClick(within(nodeEl('a')).getByTestId('node-thumbnail'));
    expect(opened).toEqual([{ graph: 'main', nodeId: 'a', name: 'mood photo' }]);
    expect(ui.getState().editing).toBeNull();
    off();
  });

  it('a missing file shows a calm placeholder instead of a broken image', () => {
    renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { attachments: [photo] })] });
    fireEvent.error(within(nodeEl('a')).getByTestId('node-thumbnail').querySelector('img')!);
    const thumb = within(nodeEl('a')).getByTestId('node-thumbnail');
    expect(thumb.querySelector('img')).toBeNull();
    expect(thumb).toHaveTextContent('mood photo is missing');
    expect(thumb).toHaveClass('hlg-thumb--broken');
  });

  it('a new file for the same attachment (an edited sketch) loads again after a broken one', () => {
    renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { attachments: [photo] })] });
    fireEvent.error(within(nodeEl('a')).getByTestId('node-thumbnail').querySelector('img')!);
    act(() => useStore.getState().updateGraph('main', (g) => updateNode(g, 'a', { attachments: [{ ...photo, file: 'assets/1111111111111111-mood.jpg' }] })));
    expect(within(nodeEl('a')).getByTestId('node-thumbnail').querySelector('img')).toHaveAttribute('src', fakeAssetUrl('assets/1111111111111111-mood.jpg'));
  });
});

describe('inline audio', () => {
  let restore: () => void;
  beforeEach(() => {
    FakeAudio.made = [];
    restore = __setAudioFactoryForTests((url) => new FakeAudio(url) as unknown as HTMLAudioElement);
  });
  afterEach(() => {
    act(() => stopAudio());
    restore();
  });

  it('audio attachments get a play button; one plays at a time across nodes', async () => {
    const { user } = renderGraph(
      { description: '', nodes: [gnode('a', 'ui/slider', { attachments: [kick, snare] }), gnode('b', 'ui/slider', { attachments: [snare] })] },
      { assets: { [kick.file]: { file: kick.file, size: 1, mime: 'audio/wav', sha256: 'x', duration: 2.4 }, [snare.file]: { file: snare.file, size: 1, mime: 'audio/webm', sha256: 'y' } } },
    );
    const [kickRow, snareRow] = within(nodeEl('a')).getAllByTestId('node-audio');
    expect(kickRow).toHaveAccessibleName('Play kick');
    expect(kickRow).toHaveTextContent('0:02');
    expect(kickRow).toHaveAttribute('aria-pressed', 'false');
    await user.click(kickRow);
    expect(kickRow).toHaveAccessibleName('Pause kick');
    expect(kickRow).toHaveAttribute('aria-pressed', 'true');
    expect(FakeAudio.made.at(-1)?.src).toBe(fakeAssetUrl(kick.file));
    const otherSnare = within(nodeEl('b')).getByTestId('node-audio');
    await user.click(otherSnare);
    expect(kickRow).toHaveAccessibleName('Play kick');
    expect(otherSnare).toHaveAccessibleName('Pause snare');
    expect(snareRow).toHaveAccessibleName('Play snare'); // same file, other node: its own player
    expect(FakeAudio.made[0].paused).toBe(true);
    await user.click(otherSnare);
    expect(useAudioPlayback.getState().playing).toBeNull();
  });

  it(`shows at most two audio rows and counts the rest`, () => {
    const list = ['a1', 'a2', 'a3', 'a4'].map((n) => att(n, 'audio/ogg'));
    renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { attachments: list })] });
    expect(within(nodeEl('a')).getAllByTestId('node-audio')).toHaveLength(2);
    expect(nodeEl('a')).toHaveTextContent('+2 more audio');
  });

  it('starting audio re-renders only the node that plays (per-key selectors)', async () => {
    const nodes = Array.from({ length: 40 }, (_, i) => gnode(`n${i}`, 'ui/slider', { attachments: [att(`s${i}`, 'audio/wav'), att(`p${i}`, 'image/png')] }));
    renderGraph({ description: '', nodes });
    await act(() => new Promise((r) => setTimeout(r, 160))); // validation settles
    renderCounts.clear();
    act(() => within(nodeEl('n7')).getByTestId('node-audio').click());
    expect([...renderCounts.keys()]).toEqual(['n7']);
    renderCounts.clear();
    act(() => within(nodeEl('n9')).getByTestId('node-audio').click());
    expect([...renderCounts.keys()].sort()).toEqual(['n7', 'n9']);
  });

  // ---- finish (M3): consistent with the Inspector, which never offers to play a missing file
  it('a missing audio file gets no play button: a "missing" row that opens the viewer (Replace file…)', async () => {
    const { user } = renderGraph(
      { description: '', nodes: [gnode('a', 'ui/slider', { attachments: [kick, snare] })] },
      { assets: { [snare.file]: { file: snare.file, size: 1, mime: 'audio/wav', sha256: 'x', duration: 0.8 } } },
    );
    const { opened, off } = listen();
    const rows = within(nodeEl('a')).getAllByTestId('node-audio');
    expect(rows).toHaveLength(2);
    const [kickRow, snareRow] = rows;
    expect(kickRow).toHaveAccessibleName('kick is missing — open it to replace the file');
    expect(kickRow).toHaveAttribute('data-missing', 'true');
    expect(kickRow).not.toHaveAttribute('aria-pressed');
    expect(kickRow).toHaveTextContent(/missing/);
    await user.click(kickRow);
    expect(FakeAudio.made).toHaveLength(0);
    expect(useAudioPlayback.getState().playing).toBeNull();
    expect(opened).toEqual([{ graph: 'main', nodeId: 'a', name: 'kick' }]);
    // the present file plays as before, with the shared duration text
    expect(snareRow).toHaveAccessibleName('Play snare');
    expect(snareRow).toHaveTextContent('0.8 s');
    off();
  });

  it('assets not known yet (older server): the row stays playable', () => {
    renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { attachments: [kick] })] });
    act(() => useStore.setState({ assets: null }));
    expect(within(nodeEl('a')).getByTestId('node-audio')).toHaveAccessibleName('Play kick');
  });

  it('a click on the play button does not select-drag or edit the node', async () => {
    const { user, ui } = renderGraph({ description: '', nodes: [gnode('a', 'ui/slider', { attachments: [kick] })] });
    const row = within(nodeEl('a')).getByTestId('node-audio');
    expect(row).toHaveClass('nodrag');
    await user.dblClick(row);
    expect(ui.getState().editing).toBeNull();
  });
});

describe('comment stickies with an image (spec §12: "a sticky with a screenshot")', () => {
  it('shows the image as the main content, the text as its caption', () => {
    renderGraph({ description: '', nodes: [gnode('c', 'comment', { inputs: [], outputs: [], action: 'like **this**', size: { width: 320, height: 240 }, attachments: [photo] })] });
    const note = nodeEl('c').querySelector('.hlg-comment')!;
    expect(note).toHaveClass('hlg-comment--image');
    const img = within(nodeEl('c')).getByTestId('sticky-image').querySelector('img')!;
    expect(img).toHaveAttribute('src', fakeAssetUrl(photo.file));
    expect(img).toHaveAttribute('loading', 'lazy');
    expect(nodeEl('c').querySelector('.hlg-comment__caption')).toHaveTextContent('like this');
  });

  it('with an image and no text, no placeholder text is shown', () => {
    renderGraph({ description: '', nodes: [gnode('c', 'comment', { inputs: [], outputs: [], attachments: [photo] })] });
    expect(nodeEl('c')).not.toHaveTextContent('Double-click to write a note');
  });

  it('shows the image regardless of the thumbnails preference (it is the note)', () => {
    renderGraph({ description: '', nodes: [gnode('c', 'comment', { inputs: [], outputs: [], attachments: [photo] })] });
    act(() => useGraphPrefs.getState().setThumbnails(false));
    expect(within(nodeEl('c')).getByTestId('sticky-image')).toBeInTheDocument();
  });

  it('double-click on the image opens the viewer; elsewhere edits the note', async () => {
    const { ui } = renderGraph({ description: '', nodes: [gnode('c', 'comment', { inputs: [], outputs: [], action: 'caption', attachments: [photo] })] });
    const { opened, off } = listen();
    fireEvent.doubleClick(within(nodeEl('c')).getByTestId('sticky-image'));
    expect(opened).toEqual([{ graph: 'main', nodeId: 'c', name: 'mood photo' }]);
    expect(ui.getState().editing).toBeNull();
    fireEvent.doubleClick(nodeEl('c').querySelector('.hlg-comment__caption')!);
    expect(ui.getState().editing).toBe('c');
    off();
  });

  it('a comment without an image keeps the plain note look; audio gets play rows', () => {
    renderGraph({ description: '', nodes: [gnode('c', 'comment', { inputs: [], outputs: [], action: 'hear this', attachments: [kick] })] });
    expect(nodeEl('c').querySelector('.hlg-comment')).not.toHaveClass('hlg-comment--image');
    expect(within(nodeEl('c')).getByTestId('node-audio')).toHaveAccessibleName('Play kick');
  });
});

describe('file drop highlight', () => {
  it('marks the node under a drag of OS files', () => {
    const { ui } = renderGraph({ description: '', nodes: [gnode('a'), gnode('c', 'comment', { inputs: [], outputs: [] }), gnode('i', 'graph-input', { inputs: [], outputs: [port('x')] })] });
    act(() => ui.setState({ fileDrop: 'a' }));
    expect(nodeEl('a').querySelector('.hlg-node')).toHaveClass('hlg-file-drop');
    act(() => ui.setState({ fileDrop: 'c' }));
    expect(nodeEl('a').querySelector('.hlg-node')).not.toHaveClass('hlg-file-drop');
    expect(nodeEl('c').querySelector('.hlg-comment')).toHaveClass('hlg-file-drop');
    act(() => ui.setState({ fileDrop: 'i' }));
    expect(nodeEl('i').querySelector('.hlg-io')).toHaveClass('hlg-file-drop');
  });
});

describe('performance', () => {
  it('200 nodes with attachments render quickly; a move re-renders no node body', async () => {
    const nodes = Array.from({ length: 200 }, (_, i) => gnode(`n${i}`, 'ui/slider', { position: { x: (i % 20) * 240, y: Math.floor(i / 20) * 220 }, attachments: [att(`p${i}`, 'image/png'), att(`s${i}`, 'audio/wav')] }));
    const t0 = performance.now();
    renderGraph({ description: '', nodes });
    expect(performance.now() - t0).toBeLessThan(15000); // jsdom on a loaded machine; the real check is below
    await act(() => new Promise((r) => setTimeout(r, 160)));
    renderCounts.clear();
    act(() => useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n, i) => (i < 50 ? { ...n, position: { x: n.position!.x + 5, y: n.position!.y } } : n)) })));
    expect(renderCounts.size).toBe(0);
    // editing one node's attachments re-renders that node only
    act(() => useStore.getState().updateGraph('main', (g) => updateNode(g, 'n3', { attachments: [] })));
    expect([...renderCounts.keys()]).toEqual(['n3']);
  }, 90_000); // 200 xyflow nodes in jsdom take ~30 s on a loaded Windows machine (full parallel run); the checks are the render counts
});
