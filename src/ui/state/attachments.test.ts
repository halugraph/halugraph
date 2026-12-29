import type { AssetUploadResponse } from '../../shared/api';
import type { GraphDoc, NodeTypeDef } from '../../shared/types';
import { api, ApiRequestError } from '../api/client';
import { resetUploadsForTests, useUploads } from '../attachments/uploads';
import { graphState, nodeTypeState } from '../panels/inspector/testUtils';
import { makeGraph, makeNode, makeNodeType, makeServerState, makeHlg } from '../test/fixtures';
import {
  assetUrl,
  attachFiles,
  createNodesForFiles,
  dragHasFiles,
  filesFromDataTransfer,
  replaceAttachmentFile,
  uploadAsset,
} from './attachments';
import { useStore } from './store';
import { resetUiForTests, useUi } from './ui';

const initial = useStore.getState();

const HASH = '0123456789abcdef';
const sha = (name: string) => `${name.length.toString(16).padStart(2, '0')}${'c'.repeat(62)}`;

function uploaded(name: string, mime: string, size = 3): AssetUploadResponse {
  return { file: `assets/${HASH}-${name.replace(/ /g, '-')}`, size, mime, sha256: sha(name), existed: false };
}

const TYPES: Record<string, NodeTypeDef> = {
  'ui/button': makeNodeType(),
  'media/audio': makeNodeType({ attachments: { accepts: ['audio/*'], role: 'embed', hint: 'The sound to play' } }),
  'media/image': makeNodeType({ attachments: { accepts: ['image/*'], role: 'embed', hint: 'The picture' } }),
  'data/csv': makeNodeType({ attachments: { accepts: ['text/csv'], role: 'embed' } }),
  comment: makeNodeType(),
};

function seed(graphs: Record<string, GraphDoc>) {
  useStore.setState(
    {
      ...initial,
      ready: true,
      server: makeServerState(),
      hlg: makeHlg(),
      hlgBase: makeHlg(),
      graphs: Object.fromEntries(Object.entries(graphs).map(([n, d]) => [n, graphState(n, d)])),
      nodeTypes: Object.fromEntries(Object.entries(TYPES).map(([n, d]) => [n, nodeTypeState(n, d)])),
      assets: {},
    },
    true,
  );
}

const doc = (g = 'main') => useStore.getState().graphs[g].doc;
const nodeOf = (id: string, g = 'main') => doc(g).nodes.find((n) => n.id === id)!;
const toasts = () => useUi.getState().notifications;

/** Mock api.uploadAsset: answers by file name; names in `fail` reject with a 413. */
function mockUpload(opts: { mime?: Record<string, string>; fail?: string[]; size?: number; hold?: Promise<void> } = {}) {
  return vi.spyOn(api, 'uploadAsset').mockImplementation(async (blob: Blob, name: string, o?: { onProgress?: (l: number, t: number) => void }) => {
    o?.onProgress?.(1, blob.size || 1);
    if (opts.hold) await opts.hold;
    if (opts.fail?.includes(name)) throw new ApiRequestError(413, { error: 'file too large', hint: 'start halugraph with --max-attachment-mb 100' });
    return uploaded(name, opts.mime?.[name] ?? (blob.type || 'application/octet-stream'), opts.size ?? blob.size);
  });
}

const file = (name: string, type = 'image/png', content = 'abc') => new File([content], name, { type });

beforeEach(() => {
  resetUiForTests();
  resetUploadsForTests();
  seed({ main: makeGraph([makeNode('btn', 'ui/button'), makeNode('snd', 'media/audio'), makeNode('note', 'comment')]) });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('assetUrl', () => {
  it('serves assets/<file> under /api/assets with the name URI-encoded', () => {
    expect(assetUrl(`assets/${HASH}-kick.wav`)).toBe(`/api/assets/${HASH}-kick.wav`);
    expect(assetUrl(`assets/${HASH}-mood board ✨.png`)).toBe(`/api/assets/${HASH}-mood%20board%20%E2%9C%A8.png`);
    expect(assetUrl(`assets/${HASH}-a#b?.png`)).toBe(`/api/assets/${HASH}-a%23b%3F.png`);
  });
});

describe('uploadAsset', () => {
  it('uploads with progress, tracks it while running and notes the asset in the store', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const spy = mockUpload({ hold });
    const p = uploadAsset(new Blob(['hello'], { type: 'image/png' }), 'shot.png');
    await Promise.resolve();
    expect(spy).toHaveBeenCalledWith(expect.any(Blob), 'shot.png', expect.objectContaining({ onProgress: expect.any(Function) }));
    expect(useUploads.getState().uploads).toEqual([expect.objectContaining({ name: 'shot.png', loaded: 1, total: 5 })]);
    release();
    const res = await p;
    expect(res.file).toBe(`assets/${HASH}-shot.png`);
    expect(useUploads.getState().uploads).toEqual([]);
    expect(useStore.getState().assets![res.file]).toEqual(res);
  });

  it('rejects on failure, stops tracking and changes nothing', async () => {
    mockUpload({ fail: ['x.bin'] });
    await expect(uploadAsset(new Blob(['x']), 'x.bin')).rejects.toBeInstanceOf(ApiRequestError);
    expect(useUploads.getState().uploads).toEqual([]);
    expect(useStore.getState().assets).toEqual({});
  });
});

describe('attachFiles', () => {
  it('attaches one file as ONE undo step with the default role (reference) and the file name', async () => {
    mockUpload();
    const pastBefore = useStore.getState().graphs.main.past.length;
    const added = await attachFiles('main', 'btn', [file('layout sketch.png')]);
    expect(added).toEqual([{ file: `assets/${HASH}-layout-sketch.png`, name: 'layout sketch.png', role: 'reference', mime: 'image/png' }]);
    expect(nodeOf('btn').attachments).toEqual(added);
    expect(useStore.getState().graphs.main.past.length).toBe(pastBefore + 1);
    expect(useStore.getState().graphs.main.dirty).toBe(true);
    useStore.getState().undo('main');
    expect(nodeOf('btn').attachments).toBeUndefined();
  });

  it('embeds where the node type accepts the sniffed MIME (media/audio + audio/*), else reference', async () => {
    mockUpload({ mime: { 'kick.wav': 'audio/wav', 'notes.txt': 'text/plain' } });
    const added = await attachFiles('main', 'snd', [file('kick.wav', ''), file('notes.txt', '')]);
    expect(added.map((a) => [a.name, a.role, a.mime])).toEqual([
      ['kick.wav', 'embed', 'audio/wav'],
      ['notes.txt', 'reference', 'text/plain'],
    ]);
  });

  it('several files are one undo step, in order, with unique names', async () => {
    mockUpload();
    const pastBefore = useStore.getState().graphs.main.past.length;
    const added = await attachFiles('main', 'btn', [file('a.png'), file('A.png'), file('b.png'), file('a.png')]);
    expect(added.map((a) => a.name)).toEqual(['a.png', 'A 2.png', 'b.png', 'a 3.png']);
    expect(useStore.getState().graphs.main.past.length).toBe(pastBefore + 1);
  });

  it('opts: role, name (single file) and description', async () => {
    mockUpload({ mime: { 'r.webm': 'audio/webm' } });
    const added = await attachFiles('main', 'btn', [file('r.webm', 'audio/webm')], { role: 'embed', name: '  my loop ', description: 'A warm pad' });
    expect(added).toEqual([expect.objectContaining({ name: 'my loop', role: 'embed', description: 'A warm pad' })]);
    const many = await attachFiles('main', 'btn', [file('x.png'), file('y.png')], { name: 'ignored for several' });
    expect(many.map((a) => a.name)).toEqual(['x.png', 'y.png']);
  });

  it('a failed upload notifies (error + hint) and attaches only the others', async () => {
    mockUpload({ fail: ['big.mov'] });
    const added = await attachFiles('main', 'btn', [file('a.png'), file('big.mov', 'video/quicktime'), file('b.png')]);
    expect(added.map((a) => a.name)).toEqual(['a.png', 'b.png']);
    expect(toasts()[0]).toMatchObject({ level: 'error' });
    expect(toasts()[0].message).toMatch(/big\.mov/);
    expect(toasts()[0].message).toMatch(/max-attachment-mb/);
  });

  it('several failures are one toast listing them', async () => {
    mockUpload({ fail: ['a.png', 'b.png'] });
    const pastBefore = useStore.getState().graphs.main.past.length;
    expect(await attachFiles('main', 'btn', [file('a.png'), file('b.png')])).toEqual([]);
    expect(toasts()).toHaveLength(1);
    expect(toasts()[0].message).toMatch(/2 files[\s\S]*a\.png[\s\S]*b\.png/);
    expect(useStore.getState().graphs.main.past.length).toBe(pastBefore);
    expect(nodeOf('btn').attachments).toBeUndefined();
  });

  it('the node vanished while uploading → a warning, nothing attached', async () => {
    let release!: () => void;
    mockUpload({ hold: new Promise<void>((r) => (release = r)) });
    const p = attachFiles('main', 'btn', [file('a.png')]);
    await Promise.resolve();
    useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.filter((n) => n.id !== 'btn') }));
    release();
    expect(await p).toEqual([]);
    expect(toasts()[0]).toMatchObject({ level: 'warning' });
    expect(toasts()[0].message).toMatch(/btn/);
  });

  it('unknown node or graph, or no files → [] without uploading', async () => {
    const spy = mockUpload();
    expect(await attachFiles('main', 'nope', [file('a.png')])).toEqual([]);
    expect(await attachFiles('nope', 'btn', [file('a.png')])).toEqual([]);
    expect(await attachFiles('main', 'btn', [])).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('warns about files over 10 MB (git history)', async () => {
    mockUpload({ size: 12 * 1024 * 1024 });
    await attachFiles('main', 'btn', [file('huge.png')]);
    expect(toasts()[0]).toMatchObject({ level: 'warning', title: 'Big attachment' });
    expect(toasts()[0].message).toMatch(/12 MB[\s\S]*git/);
  });

  it('a file without a name gets "file"', async () => {
    mockUpload();
    const added = await attachFiles('main', 'btn', [new File(['x'], '', { type: 'image/png' })]);
    expect(added[0].name).toBe('file');
  });
});

describe('replaceAttachmentFile', () => {
  beforeEach(() => {
    seed({
      main: makeGraph([
        makeNode('btn', 'ui/button', {
          attachments: [{ file: `assets/${HASH}-layout.sketch.png`, name: 'layout', role: 'reference', mime: 'image/png', description: 'Two knobs' }],
        }),
      ]),
    });
  });

  it('swaps the file keeping name, role and description; one undo step', async () => {
    vi.spyOn(api, 'uploadAsset').mockResolvedValue({ ...uploaded('layout.sketch.png', 'image/png'), file: `assets/fedcba9876543210-layout.sketch.png` });
    const pastBefore = useStore.getState().graphs.main.past.length;
    const att = await replaceAttachmentFile('main', 'btn', 'LAYOUT', new Blob(['png']), 'layout.sketch.png');
    expect(att).toEqual({ file: 'assets/fedcba9876543210-layout.sketch.png', name: 'layout', role: 'reference', mime: 'image/png', description: 'Two knobs' });
    expect(nodeOf('btn').attachments).toEqual([att]);
    expect(useStore.getState().graphs.main.past.length).toBe(pastBefore + 1);
  });

  it('the same bytes again change nothing (no undo step)', async () => {
    vi.spyOn(api, 'uploadAsset').mockResolvedValue({ ...uploaded('layout.sketch.png', 'image/png'), existed: true });
    const pastBefore = useStore.getState().graphs.main.past.length;
    await replaceAttachmentFile('main', 'btn', 'layout', new Blob(['png']), 'layout.sketch.png');
    expect(useStore.getState().graphs.main.past.length).toBe(pastBefore);
  });

  it('an unknown attachment rejects and notifies without uploading', async () => {
    const spy = mockUpload();
    await expect(replaceAttachmentFile('main', 'btn', 'nope', new Blob(['x']), 'x.png')).rejects.toThrow(/nope/);
    expect(spy).not.toHaveBeenCalled();
    expect(toasts()[0]).toMatchObject({ level: 'error' });
  });

  it('a failed upload rejects, notifies and changes nothing', async () => {
    mockUpload({ fail: ['layout.sketch.png'] });
    const before = doc();
    await expect(replaceAttachmentFile('main', 'btn', 'layout', new Blob(['x']), 'layout.sketch.png')).rejects.toBeInstanceOf(ApiRequestError);
    expect(doc()).toBe(before);
    expect(toasts()[0].message).toMatch(/too large/);
  });
});

describe('createNodesForFiles', () => {
  it('one node per file with the matching type and an embed; a grid from the position; one undo step', async () => {
    mockUpload({ mime: { 'kick.wav': 'audio/wav', 'data.csv': 'text/csv', 'readme.pdf': 'application/pdf' } });
    const pastBefore = useStore.getState().graphs.main.past.length;
    const ids = await createNodesForFiles('main', [file('cat.png'), file('kick.wav', ''), file('data.csv', ''), file('readme.pdf', ''), file('dog.png')], { x: 100, y: 50 });
    expect(ids).toHaveLength(5);
    expect(useStore.getState().graphs.main.past.length).toBe(pastBefore + 1);
    const created = ids.map((id) => nodeOf(id));
    expect(created.map((n) => n.type)).toEqual(['media/image', 'media/audio', 'data/csv', 'comment', 'media/image']);
    expect(created.map((n) => n.attachments?.[0].role)).toEqual(['embed', 'embed', 'embed', 'reference', 'embed']);
    expect(created.map((n) => n.attachments?.[0].name)).toEqual(['cat.png', 'kick.wav', 'data.csv', 'readme.pdf', 'dog.png']);
    expect(created[0].position).toEqual({ x: 100, y: 50 });
    expect(created[1].position).toEqual({ x: 360, y: 50 });
    expect(created[4].position).toEqual({ x: 100, y: 230 });
    expect(new Set(ids).size).toBe(5);
    useStore.getState().undo('main');
    expect(doc().nodes.map((n) => n.id)).toEqual(['btn', 'snd', 'note']);
  });

  it('asReference: always a comment with the file as a reference (a sticky with a screenshot)', async () => {
    mockUpload();
    const [id] = await createNodesForFiles('main', [file('screenshot.png')], { x: 0, y: 0 }, { asReference: true });
    expect(nodeOf(id)).toMatchObject({ type: 'comment', attachments: [{ role: 'reference', name: 'screenshot.png', mime: 'image/png' }] });
  });

  it('(maps) on a map every file is a sticky, never a node of the app', async () => {
    mockUpload();
    useStore.getState().updateGraph('main', (g) => ({ ...g, kind: 'map' }));
    const [id] = await createNodesForFiles('main', [file('cat.png')], { x: 0, y: 0 });
    expect(nodeOf(id)).toMatchObject({ type: 'comment', attachments: [{ role: 'reference' }] });
  });

  it('failed uploads are skipped and reported; all failed → nothing created', async () => {
    mockUpload({ fail: ['b.png'] });
    const ids = await createNodesForFiles('main', [file('a.png'), file('b.png')], { x: 0, y: 0 });
    expect(ids).toHaveLength(1);
    expect(toasts().some((t) => t.level === 'error' && /b\.png/.test(t.message))).toBe(true);
    const before = doc();
    expect(await createNodesForFiles('main', [file('b.png')], { x: 0, y: 0 })).toEqual([]);
    expect(doc()).toBe(before);
  });

  it('unknown graph or no files → []', async () => {
    const spy = mockUpload();
    expect(await createNodesForFiles('nope', [file('a.png')], { x: 0, y: 0 })).toEqual([]);
    expect(await createNodesForFiles('main', [], { x: 0, y: 0 })).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('filesFromDataTransfer / dragHasFiles', () => {
  const dt = (init: { files?: File[]; items?: { kind: string; file?: File | null }[]; types?: string[] }) =>
    ({
      files: init.files ?? [],
      items: (init.items ?? []).map((i) => ({ kind: i.kind, getAsFile: () => i.file ?? null })),
      types: init.types ?? [],
    }) as unknown as DataTransfer;

  it('files first; else clipboard items of kind file; [] for none / null', () => {
    const a = file('a.png');
    const b = file('b.png');
    expect(filesFromDataTransfer(dt({ files: [a], items: [{ kind: 'file', file: b }] }))).toEqual([a]);
    expect(filesFromDataTransfer(dt({ items: [{ kind: 'string' }, { kind: 'file', file: b }, { kind: 'file', file: null }] }))).toEqual([b]);
    expect(filesFromDataTransfer(dt({}))).toEqual([]);
    expect(filesFromDataTransfer(null)).toEqual([]);
    expect(filesFromDataTransfer(undefined)).toEqual([]);
  });

  it('dragHasFiles looks at the types only', () => {
    expect(dragHasFiles(dt({ types: ['Files'] }))).toBe(true);
    expect(dragHasFiles(dt({ types: ['text/plain', 'application/x-halugraph-node-type'] }))).toBe(false);
    expect(dragHasFiles(null)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Review (M3): the upload limit is checked before uploading, uploads can be cancelled, and a
// pasted screenshot's sticky is sized from the image.

describe('upload limit (ProjectInfo.maxAttachmentBytes)', () => {
  const limitTo = (bytes: number | undefined) =>
    useStore.setState({ server: makeServerState({ project: { ...makeServerState().project, ...(bytes === undefined ? {} : { maxAttachmentBytes: bytes }) } }) });

  it('refuses a file over the limit BEFORE uploading it (413-like error with the limit and a hint); smaller files still go', async () => {
    limitTo(10);
    const spy = mockUpload();
    const added = await attachFiles('main', 'btn', [file('big.png', 'image/png', 'x'.repeat(11)), file('ok.png', 'image/png', 'x'.repeat(10))]);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][1]).toBe('ok.png');
    expect(added.map((a) => a.name)).toEqual(['ok.png']);
    const t = toasts().find((n) => n.level === 'error');
    expect(t?.message).toMatch(/big\.png/);
    expect(t?.message).toMatch(/limit of 10 B/);
    expect(t?.message).toMatch(/--max-attachment-mb/);
  });

  it('uploadAsset and replaceAttachmentFile reject without uploading; no limit known → the server decides', async () => {
    limitTo(4);
    const spy = mockUpload();
    const err = await uploadAsset(new Blob(['12345']), 'a.png').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiRequestError);
    expect((err as ApiRequestError).status).toBe(413);
    useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'btn' ? { ...n, attachments: [{ file: `assets/${HASH}-s.png`, name: 's', role: 'reference' as const, mime: 'image/png' }] } : n)) }));
    await expect(replaceAttachmentFile('main', 'btn', 's', new Blob(['12345']), 's.png')).rejects.toBeInstanceOf(ApiRequestError);
    expect(spy).not.toHaveBeenCalled();
    limitTo(undefined);
    await uploadAsset(new Blob(['12345']), 'a.png');
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('cancelling uploads', () => {
  /** An upload that waits for its AbortSignal (like XHR does) and rejects as aborted. */
  function mockAbortableUpload() {
    return vi.spyOn(api, 'uploadAsset').mockImplementation(
      (blob: Blob, name: string, o?: { signal?: AbortSignal }) =>
        new Promise((resolve, reject) => {
          if (name === 'fast.png') {
            resolve(uploaded(name, 'image/png', blob.size));
            return;
          }
          o?.signal?.addEventListener('abort', () => reject(new ApiRequestError(0, { error: 'request aborted' }, true)));
        }),
    );
  }

  it('cancelUpload aborts that upload: it is not attached and no error toast appears; the others are attached', async () => {
    mockAbortableUpload();
    const p = attachFiles('main', 'btn', [file('slow.png'), file('fast.png')]);
    await vi.waitFor(() => expect(useUploads.getState().uploads.some((u) => u.name === 'slow.png')).toBe(true));
    const { cancelUpload } = await import('../attachments/uploads');
    cancelUpload(useUploads.getState().uploads.find((u) => u.name === 'slow.png')!.id);
    const added = await p;
    expect(added.map((a) => a.name)).toEqual(['fast.png']);
    expect(toasts().filter((t) => t.level === 'error')).toEqual([]);
    expect(useUploads.getState().uploads).toEqual([]);
  });

  it('a cancelled replaceAttachmentFile rejects quietly (no error toast)', async () => {
    mockAbortableUpload();
    useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'btn' ? { ...n, attachments: [{ file: `assets/${HASH}-s.png`, name: 's', role: 'reference' as const, mime: 'image/png' }] } : n)) }));
    const p = replaceAttachmentFile('main', 'btn', 's', new Blob(['1']), 's.png');
    await vi.waitFor(() => expect(useUploads.getState().uploads).toHaveLength(1));
    const { cancelUpload } = await import('../attachments/uploads');
    cancelUpload(useUploads.getState().uploads[0].id);
    await expect(p).rejects.toBeInstanceOf(ApiRequestError);
    expect(toasts().filter((t) => t.level === 'error')).toEqual([]);
  });
});

describe('createNodesForFiles asReference: the sticky fits the picture', () => {
  function mockDims(width?: number, height?: number) {
    return vi.spyOn(api, 'uploadAsset').mockImplementation(async (blob: Blob, name: string) => ({
      ...uploaded(name, blob.type || 'image/png', blob.size),
      ...(width !== undefined && height !== undefined ? { width, height } : {}),
    }));
  }

  it('a landscape screenshot: 320 px wide image area, height from the aspect ratio, plus the 6 px padding', async () => {
    mockDims(1600, 1000);
    const [id] = await createNodesForFiles('main', [file('screenshot.png')], { x: 0, y: 0 }, { asReference: true });
    expect(nodeOf(id).size).toEqual({ width: 332, height: 212 });
  });

  it('a portrait one is 320 px tall; a tiny one is never upscaled but keeps the minimum sticky size', async () => {
    mockDims(800, 1600);
    const [tall] = await createNodesForFiles('main', [file('phone.png')], { x: 0, y: 0 }, { asReference: true });
    expect(nodeOf(tall).size).toEqual({ width: 172, height: 332 });
    vi.restoreAllMocks();
    mockDims(2, 2);
    const [tiny] = await createNodesForFiles('main', [file('dot.png')], { x: 0, y: 0 }, { asReference: true });
    expect(nodeOf(tiny).size).toEqual({ width: 120, height: 60 });
  });

  it('no dimensions (not an image / unknown) → the default sticky size (no size key); still one undo step', async () => {
    mockDims();
    const before = useStore.getState().graphs.main.past.length;
    const [id] = await createNodesForFiles('main', [file('notes.pdf', 'application/pdf')], { x: 0, y: 0 }, { asReference: true });
    expect(nodeOf(id).size).toBeUndefined();
    expect(useStore.getState().graphs.main.past.length).toBe(before + 1);
  });

  it('without asReference, created nodes get no size', async () => {
    mockDims(1600, 1000);
    const [id] = await createNodesForFiles('main', [file('cat.png')], { x: 0, y: 0 });
    expect(nodeOf(id).size).toBeUndefined();
  });
});

// ---- finish (M3): a fresh upload is pending, not "unused", until its attach lands
describe('files uploaded by a running gesture are pending, never unused-asset', () => {
  const unusedFiles = () => useStore.getState().validation.filter((d) => d.code === 'unused-asset').map((d) => d.file);
  const settle = () => new Promise((r) => setTimeout(r, 180)); // > the validation debounce

  it('the first of several files is uploaded long before the attach: no unused-asset in between', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    vi.spyOn(api, 'uploadAsset').mockImplementation(async (blob: Blob, name: string) => {
      if (name === 'slow.png') await hold;
      const res = uploaded(name, 'image/png');
      return res;
    });
    const p = attachFiles('main', 'btn', [file('fast.png'), file('slow.png')]);
    await vi.waitFor(() => expect(useStore.getState().assets).toHaveProperty(`assets/${HASH}-fast.png`));
    await settle();
    expect(unusedFiles()).toEqual([]);
    release();
    await p;
    await settle();
    expect(unusedFiles()).toEqual([]);
    expect(nodeOf('btn').attachments?.map((a) => a.name)).toEqual(['fast.png', 'slow.png']);
  });

  it('the server announces the file (WS state) before the upload response: still pending', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    vi.spyOn(api, 'uploadAsset').mockImplementation(async (_blob: Blob, name: string) => {
      await hold;
      return uploaded(name, 'image/png');
    });
    const p = attachFiles('main', 'btn', [file('shot.png')]);
    useStore.getState().noteAssets([{ file: `assets/${HASH}-shot.png`, size: 3, mime: 'image/png', sha256: 'x' }]);
    await settle();
    expect(unusedFiles()).toEqual([]);
    release();
    await p;
    await settle();
    expect(unusedFiles()).toEqual([]);
  });

  it('files that were unused BEFORE the gesture stay listed; a gesture that attaches nothing leaves its file unused afterwards', async () => {
    useStore.getState().noteAssets([{ file: `assets/${HASH}-old.png`, size: 3, mime: 'image/png', sha256: 'o' }]);
    await settle();
    expect(unusedFiles()).toEqual([`assets/${HASH}-old.png`]);
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    vi.spyOn(api, 'uploadAsset').mockImplementation(async (_blob: Blob, name: string) => {
      await hold;
      return uploaded(name, 'image/png');
    });
    const p = attachFiles('main', 'btn', [file('late.png')]);
    useStore.getState().noteAssets([{ file: `assets/${HASH}-late.png`, size: 3, mime: 'image/png', sha256: 'l' }]);
    await settle();
    expect(unusedFiles()).toEqual([`assets/${HASH}-old.png`]);
    // the node goes away while uploading: nothing is attached, the file really is unused now
    useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.filter((n) => n.id !== 'btn') }));
    release();
    await p;
    await settle();
    expect(unusedFiles()).toEqual([`assets/${HASH}-late.png`, `assets/${HASH}-old.png`]);
  });

  it('createNodesForFiles and replaceAttachmentFile are gestures too', async () => {
    let release!: () => void;
    let hold = new Promise<void>((r) => (release = r));
    vi.spyOn(api, 'uploadAsset').mockImplementation(async (_blob: Blob, name: string) => {
      await hold;
      return uploaded(name, 'image/png');
    });
    const p = createNodesForFiles('main', [file('drop.png')], { x: 0, y: 0 });
    useStore.getState().noteAssets([{ file: `assets/${HASH}-drop.png`, size: 3, mime: 'image/png', sha256: 'd' }]);
    await settle();
    expect(unusedFiles()).toEqual([]);
    release();
    await p;
    hold = new Promise<void>((r) => (release = r));
    const q = replaceAttachmentFile('main', doc().nodes.at(-1)!.id, 'drop.png', new Blob(['x'], { type: 'image/png' }), 'new.png');
    useStore.getState().noteAssets([{ file: `assets/${HASH}-new.png`, size: 3, mime: 'image/png', sha256: 'n' }]);
    await settle();
    expect(unusedFiles()).toEqual([]);
    release();
    await q;
    await settle();
    // the replaced file really is unused now; the new one is attached
    expect(unusedFiles()).toEqual([`assets/${HASH}-drop.png`]);
  });
});

// ---- M3 journey: an unsaved edit that drops a file does not make it "unused" while the saved graph
// file still uses it. Problems said "…is not attached to any node — Clean up removes it", while Clean up
// (and the server) rightly kept it: the graph file on disk references it, and Undo brings it back.
describe('unused-asset follows the graph files: a file the saved version of a graph uses is not unused yet', () => {
  const unusedFiles = () => useStore.getState().validation.filter((d) => d.code === 'unused-asset').map((d) => d.file);
  const settle = () => new Promise((r) => setTimeout(r, 180)); // > the validation debounce
  const OLD = `assets/${HASH}-layout.sketch.png`;
  const NEW = `assets/${HASH}-layout-2.sketch.png`;
  const att = (f: string) => ({ file: f, name: 'layout', role: 'reference' as const, mime: 'image/png' });

  beforeEach(() => {
    seed({ main: makeGraph([makeNode('app', 'ui/button', { attachments: [att(OLD)] })]) });
    useStore.getState().noteAssets([
      { file: OLD, size: 3, mime: 'image/png', sha256: 'o' },
      { file: NEW, size: 3, mime: 'image/png', sha256: 'n' },
    ]);
  });
  const edit = (file: string) =>
    useStore.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'app' ? { ...n, attachments: [att(file)] } : n)) }));

  it('an edited sketch (unsaved): the old file is still used by graphs/main.yml, so neither file is unused', async () => {
    await settle();
    expect(unusedFiles()).toEqual([NEW]);
    edit(NEW);
    expect(useStore.getState().graphs.main.dirty).toBe(true);
    await settle();
    expect(unusedFiles()).toEqual([]);
  });

  it('once the graph is saved without it (base = doc), the old file is unused', async () => {
    edit(NEW);
    const saved = useStore.getState().graphs.main.doc;
    useStore.setState((s) => ({ graphs: { ...s.graphs, main: { ...s.graphs.main, base: saved, dirty: false } } }));
    useStore.getState().noteAssets([]); // any change re-runs the validation
    edit(NEW);
    await settle();
    expect(unusedFiles()).toEqual([OLD]);
  });

  it('a graph that was never saved (not on disk) keeps nothing alive through its first version', async () => {
    useStore.setState((s) => ({ graphs: { ...s.graphs, main: { ...s.graphs.main, onDisk: false, dirty: true } } }));
    edit(NEW);
    await settle();
    expect(unusedFiles()).toEqual([OLD]);
  });

  it('matches like Clean up does (another Unicode form / case of the name counts as used)', async () => {
    const NFD = `assets/${HASH}-Café.png`;
    const NFC = `assets/${HASH}-Café.png`;
    seed({ main: makeGraph([makeNode('app', 'ui/button', { attachments: [att(NFD)] })]) });
    useStore.getState().noteAssets([{ file: NFC, size: 3, mime: 'image/png', sha256: 'c' }]);
    edit(NEW);
    await settle();
    expect(unusedFiles()).not.toContain(NFC);
  });
});
