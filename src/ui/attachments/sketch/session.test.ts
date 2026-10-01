import type { Attachment } from '../../../shared/types';
import { makeGraph, makeNode } from '../../test/fixtures';
import { useStore } from '../../state/store';
import { emptySketch, type Sketch } from './model';
import { encodeSketchPng } from './file';
import { SKETCH_KEYWORD, withITxt } from './png';
import { SketchOpenError, findAttachment, openSketch, saveSketch, sketchNameProblem, type SessionDeps } from './session';

vi.mock('../../state/attachments', () => ({
  assetUrl: (file: string) => `/api/assets/${encodeURIComponent(file.replace(/^assets\//, ''))}`,
  attachFiles: vi.fn(),
  replaceAttachmentFile: vi.fn(),
}));
vi.mock('../../../shared/attachments', async (orig) => ({
  ...(await orig<typeof import('../../../shared/attachments')>()),
  suggestAttachmentName: vi.fn((node: { attachments?: { name: string }[] }, base: string) => {
    const names = new Set((node.attachments ?? []).map((a) => a.name.toLowerCase()));
    if (!names.has(base)) return base;
    for (let i = 2; ; i++) if (!names.has(`${base} ${i}`)) return `${base} ${i}`;
  }),
}));
const attachments = await import('../../state/attachments');
const attachFiles = vi.mocked(attachments.attachFiles);
const replaceAttachmentFile = vi.mocked(attachments.replaceAttachmentFile);

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==';
const tinyPng = () => Uint8Array.from(atob(TINY_PNG_B64), (c) => c.charCodeAt(0));

const initial = useStore.getState();
const sketchAtt: Attachment = { file: 'assets/0123456789abcdef-layout.sketch.png', name: 'Layout', role: 'reference', mime: 'image/png' };
const photoAtt: Attachment = { file: 'assets/fedcba9876543210-shot one.jpg', name: 'shot one.jpg', role: 'reference', mime: 'image/jpeg' };
const audioAtt: Attachment = { file: 'assets/aaaaaaaaaaaaaaaa-beat.webm', name: 'beat', role: 'embed', mime: 'audio/webm' };

function seed(attachmentsList: Attachment[] = [sketchAtt, photoAtt, audioAtt]) {
  const node = makeNode('player', 'media/audio', { label: 'Player ✨', attachments: attachmentsList });
  useStore.setState({ graphs: { 'my graph': { name: 'my graph', doc: makeGraph([node]), base: makeGraph([node]), dirty: false, diagnostics: [], conflict: false, onDisk: true, past: [], future: [], lastEdit: null } } });
}

const deps = (over: Partial<SessionDeps> = {}): SessionDeps => ({
  fetchBytes: vi.fn(async () => tinyPng()),
  toBackground: vi.fn(async () => ({ src: 'data:image/jpeg;base64,AA', width: 1600, height: 900 })),
  ...over,
});

beforeEach(() => {
  useStore.setState(initial, true);
  attachFiles.mockReset();
  replaceAttachmentFile.mockReset();
  seed();
});

describe('openSketch', () => {
  it('a new sketch gets a blank landscape paper and a unique name', async () => {
    const d = deps();
    const opened = await openSketch({ graph: 'my graph', nodeId: 'player' }, d);
    expect(opened).toEqual({ sketch: emptySketch(), warnings: [], editing: null, name: 'sketch' });
    expect(d.fetchBytes).not.toHaveBeenCalled();
    seed([{ ...sketchAtt, name: 'Sketch' }]);
    expect((await openSketch({ graph: 'my graph', nodeId: 'player' }, d)).name).toBe('sketch 2');
  });

  it('loads the strokes of an existing sketch (name matched case-insensitively)', async () => {
    const saved: Sketch = { ...emptySketch({ paper: 'dark' }), strokes: [{ id: 's1', kind: 'line', color: '#ffffff', width: 4, from: [0, 0], to: [5, 5] }] };
    const d = deps({ fetchBytes: vi.fn(async () => encodeSketchPng(tinyPng(), saved)) });
    const opened = await openSketch({ graph: 'my graph', nodeId: 'player', name: 'layout' }, d);
    expect(d.fetchBytes).toHaveBeenCalledWith('/api/assets/0123456789abcdef-layout.sketch.png');
    expect(opened).toMatchObject({ sketch: saved, warnings: [], editing: sketchAtt, name: 'Layout' });
  });

  it('"Draw over it…": a plain picture becomes the background (full opacity, paper at its size) of a NEW sketch; the picture stays', async () => {
    const d = deps();
    const opened = await openSketch({ graph: 'my graph', nodeId: 'player', name: 'shot one.jpg' }, d);
    expect(d.fetchBytes).toHaveBeenCalledWith('/api/assets/fedcba9876543210-shot%20one.jpg');
    expect(d.toBackground).toHaveBeenCalledWith(expect.any(Uint8Array), 'image/jpeg');
    expect(opened.sketch).toMatchObject({ width: 1600, height: 900, background: { opacity: 1, x: 0, y: 0, width: 1600, height: 900 } });
    expect(opened.warnings[0]).toMatch(/drawing over “shot one\.jpg”.*new sketch.*stays attached/);
    // a new attachment (saved with attachFiles as <name>.sketch.png), never a replacement of the picture
    expect(opened.editing).toBeNull();
    expect(opened.name).toBe('shot one sketch');
    expect(opened.drawingOver).toBe('shot one.jpg');
    seed([sketchAtt, photoAtt, { ...sketchAtt, file: 'assets/2222222222222222-x.sketch.png', name: 'shot one sketch' }]);
    expect((await openSketch({ graph: 'my graph', nodeId: 'player', name: 'shot one.jpg' }, d)).name).toBe('shot one sketch 2');
  });

  it('"Draw over it…" never parses the picture as a sketch: a PNG with a bad CRC (browsers show it) still opens', async () => {
    const png = tinyPng();
    png[png.length - 5] ^= 0xff; // IEND CRC broken
    seed([{ ...photoAtt, file: 'assets/fedcba9876543210-shot.png', name: 'shot.png', mime: 'image/png' }]);
    const opened = await openSketch({ graph: 'my graph', nodeId: 'player', name: 'shot.png' }, deps({ fetchBytes: vi.fn(async () => png) }));
    expect(opened).toMatchObject({ editing: null, name: 'shot sketch', drawingOver: 'shot.png' });
  });

  it('a sketch PNG that lost its chunk still opens (as a background) with a note', async () => {
    const opened = await openSketch({ graph: 'my graph', nodeId: 'player', name: 'Layout' }, deps());
    expect(opened.warnings[0]).toMatch(/no editable strokes/);
  });

  it('a sketch whose data cannot be read opens its picture to draw over, saying why (M3 review)', async () => {
    const png = withITxt(tinyPng(), SKETCH_KEYWORD, '{"format":"halugraph-sketch","width":"wide"}');
    const opened = await openSketch({ graph: 'my graph', nodeId: 'player', name: 'Layout' }, deps({ fetchBytes: vi.fn(async () => png) }));
    expect(opened.editing?.name).toBe('Layout');
    expect(opened.sketch.background).toMatchObject({ opacity: 1 });
    expect(opened.warnings[0]).toMatch(/“Layout”: Its editable strokes could not be read \(the sketch has no valid size\)/);
  });

  const failures: [string, Parameters<typeof openSketch>[0], Partial<SessionDeps>, RegExp][] = [
    ['a vanished node', { graph: 'my graph', nodeId: 'gone' }, {}, /not in the graph/],
    ['a vanished graph', { graph: 'nope', nodeId: 'player' }, {}, /not in the graph/],
    ['an unknown attachment', { graph: 'my graph', nodeId: 'player', name: 'x' }, {}, /no attachment named/],
    ['a missing file', { graph: 'my graph', nodeId: 'player', name: 'Layout' }, { fetchBytes: vi.fn(async () => Promise.reject(new Error('The sketch file is missing from assets/.'))) }, /missing/],
    ['a broken PNG', { graph: 'my graph', nodeId: 'player', name: 'Layout' }, { fetchBytes: vi.fn(async () => tinyPng().slice(0, 30)) }, /cannot be opened as a sketch/],
    ['audio', { graph: 'my graph', nodeId: 'player', name: 'beat' }, { fetchBytes: vi.fn(async () => new Uint8Array([1, 2])) }, /not a picture/],
    ['an undecodable picture', { graph: 'my graph', nodeId: 'player', name: 'shot one.jpg' }, { toBackground: vi.fn(async () => Promise.reject(new Error('x'))) }, /browser can show/],
  ];
  it.each(failures)('explains %s with a SketchOpenError', async (_label, target, over, message) => {
    const p = openSketch(target, deps(over));
    await expect(p).rejects.toBeInstanceOf(SketchOpenError);
    await expect(openSketch(target, deps(over))).rejects.toThrow(message);
  });
});

describe('saveSketch', () => {
  it('attaches a new sketch as <name>.sketch.png, role reference', async () => {
    const att: Attachment = { file: 'assets/1111111111111111-sketch.sketch.png', name: 'sketch', role: 'reference', mime: 'image/png' };
    attachFiles.mockResolvedValue([att]);
    const out = await saveSketch({ graph: 'my graph', nodeId: 'player' }, '  sketch  ', tinyPng(), false);
    expect(out).toBe(att);
    const [graph, node, files, opts] = attachFiles.mock.calls[0];
    expect([graph, node, opts]).toEqual(['my graph', 'player', { name: 'sketch', role: 'reference' }]);
    expect(files[0].name).toBe('sketch.sketch.png');
    expect(files[0].type).toBe('image/png');
    expect(new Uint8Array(await files[0].arrayBuffer())).toEqual(tinyPng());
  });

  it('replaces the file of an edited sketch, keeping its name', async () => {
    replaceAttachmentFile.mockResolvedValue(sketchAtt);
    await saveSketch({ graph: 'my graph', nodeId: 'player', name: 'Layout' }, 'Layout', tinyPng(), true);
    const [graph, node, name, blob, fileName] = replaceAttachmentFile.mock.calls[0];
    expect([graph, node, name, fileName]).toEqual(['my graph', 'player', 'Layout', 'Layout.sketch.png']);
    expect(blob.type).toBe('image/png');
    expect(attachFiles).not.toHaveBeenCalled();
  });

  it('refuses when the node is gone; passes upload errors through', async () => {
    await expect(saveSketch({ graph: 'my graph', nodeId: 'gone' }, 'x', tinyPng(), false)).rejects.toThrow(/not in the graph/);
    attachFiles.mockRejectedValue(new Error('upload failed (413)'));
    await expect(saveSketch({ graph: 'my graph', nodeId: 'player' }, 'x', tinyPng(), false)).rejects.toThrow(/413/);
    attachFiles.mockResolvedValue([]);
    await expect(saveSketch({ graph: 'my graph', nodeId: 'player' }, 'x', tinyPng(), false)).rejects.toThrow(/could not be attached/);
  });
});

describe('names', () => {
  it('findAttachment is case-insensitive and trims', () => {
    const node = makeNode('n', 'x', { attachments: [sketchAtt] });
    expect(findAttachment(node, ' LAYOUT ')).toBe(sketchAtt);
    expect(findAttachment(makeNode('n'), 'x')).toBeNull();
  });

  it('sketchNameProblem', () => {
    const node = makeNode('n', 'x', { attachments: [sketchAtt] });
    expect(sketchNameProblem(node, '')).toMatch(/Give the sketch a name/);
    expect(sketchNameProblem(node, 'layout')).toMatch(/already has an attachment named “layout”/);
    expect(sketchNameProblem(node, 'x'.repeat(121))).toMatch(/too long/);
    expect(sketchNameProblem(node, 'Bühne 🎨')).toBeNull();
    expect(sketchNameProblem(null, 'a')).toBeNull();
  });
});
