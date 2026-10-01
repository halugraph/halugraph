import type { AssetInfo, Attachment } from '../../../shared';
import { MAX_INLINE_AUDIO, assetInfoOf, attachmentSummary, audioKey, canvasAttachmentView, fileDropTargetAt, formatDuration, roleLabel } from './attachmentsView';
import { att } from './test-attachments';


describe('canvasAttachmentView', () => {
  it('is empty for no / an empty list (a shared constant)', () => {
    const a = canvasAttachmentView(undefined);
    expect(a).toEqual({ count: 0, visual: null, audios: [], moreAudios: 0 });
    expect(canvasAttachmentView([])).toBe(a);
  });

  it('picks the FIRST image or sketch as the visual, whatever its position', () => {
    const list = [att('notes.txt', 'text/plain'), att('kick', 'audio/wav'), att('layout', 'image/png', { file: 'assets/aaaaaaaaaaaaaaaa-layout.sketch.png' }), att('photo', 'image/jpeg')];
    const v = canvasAttachmentView(list);
    expect(v.count).toBe(4);
    expect(v.visual?.name).toBe('layout');
    expect(v.audios.map((a) => a.name)).toEqual(['kick']);
  });

  it('treats SVG as an image; video / pdf / other are never visuals', () => {
    expect(canvasAttachmentView([att('v', 'video/mp4'), att('d', 'application/pdf'), att('x', 'application/zip')]).visual).toBeNull();
    expect(canvasAttachmentView([att('logo', 'image/svg+xml')]).visual?.name).toBe('logo');
  });

  it(`shows at most ${MAX_INLINE_AUDIO} audio rows and counts the rest`, () => {
    const list = ['a', 'b', 'c', 'd'].map((n) => att(n, 'audio/webm'));
    const v = canvasAttachmentView(list);
    expect(v.audios.map((a) => a.name)).toEqual(['a', 'b'].slice(0, MAX_INLINE_AUDIO));
    expect(v.moreAudios).toBe(4 - MAX_INLINE_AUDIO);
  });

  it('is memoized per list (stable for React: a node re-renders only when its attachments change)', () => {
    const list = [att('p', 'image/png')];
    expect(canvasAttachmentView(list)).toBe(canvasAttachmentView(list));
    expect(canvasAttachmentView([...list])).not.toBe(canvasAttachmentView(list));
  });

  it('survives hand-edited junk (missing mime, odd names)', () => {
    const junk = [{ file: 'assets/x', name: '', role: 'reference' } as Attachment, att('🎵 ünïcode song', 'AUDIO/OGG')];
    const v = canvasAttachmentView(junk);
    expect(v.count).toBe(2);
    expect(v.visual).toBeNull();
    expect(v.audios.map((a) => a.name)).toEqual(['🎵 ünïcode song']);
  });
});

describe('attachmentSummary / roleLabel', () => {
  it('lists names with their roles', () => {
    expect(roleLabel('reference')).toBe('reference for the agent');
    expect(roleLabel('embed')).toBe('embedded in the app');
    expect(attachmentSummary([att('layout', 'image/png'), att('kick', 'audio/wav', { role: 'embed' })])).toBe('2 attachments: layout (reference), kick (embed)');
    expect(attachmentSummary([att('one', 'image/png')])).toBe('1 attachment: one (reference)');
    expect(attachmentSummary([])).toBe('No attachments');
  });

  it('shortens long lists', () => {
    const list = Array.from({ length: 9 }, (_, i) => att(`f${i}`, 'text/plain'));
    expect(attachmentSummary(list)).toBe('9 attachments: f0 (reference), f1 (reference), f2 (reference), f3 (reference), f4 (reference) and 4 more');
  });

  it('names an unnamed attachment by its file', () => {
    expect(attachmentSummary([{ file: 'assets/0123456789abcdef-a.png', name: ' ', role: 'embed' }])).toBe('1 attachment: a.png (embed)');
  });
});

describe('formatDuration', () => {
  it.each([
    [undefined, ''],
    [Number.NaN, ''],
    [-1, ''],
    [Infinity, ''],
    [0, '0:00'],
    [0.8, '0.8 s'],
    [3.4, '0:03'],
    [3.6, '0:04'],
    [59.6, '1:00'],
    [62, '1:02'],
    [3723, '1:02:03'],
  ])('%s → %j', (sec, out) => {
    expect(formatDuration(sec)).toBe(out);
  });
});

describe('assetInfoOf', () => {
  const assets: Record<string, AssetInfo> = {
    'assets/a-kick.wav': { file: 'assets/a-kick.wav', size: 10, mime: 'audio/wav', sha256: 'a', duration: 1.5 },
    'assets/b-photo.png': { file: 'assets/b-photo.png', size: 20, mime: 'image/png', sha256: 'b', width: 640, height: 480 },
  };
  it('finds a file; unknown files, unknown assets and prototype keys are undefined', () => {
    expect(assetInfoOf(assets, 'assets/b-photo.png')?.width).toBe(640);
    expect(assetInfoOf(assets, 'assets/zzz')).toBeUndefined();
    expect(assetInfoOf(null, 'assets/a-kick.wav')).toBeUndefined();
    expect(assetInfoOf(undefined, 'assets/a-kick.wav')).toBeUndefined();
    expect(assetInfoOf(assets, '__proto__')).toBeUndefined();
    expect(assetInfoOf(assets, 'toString')).toBeUndefined();
  });
});

describe('audioKey', () => {
  it('is unique per graph / node / name (separators cannot collide)', () => {
    expect(audioKey('g', 'n', 'a')).not.toBe(audioKey('g', 'n a', ''));
    expect(audioKey('g/x', 'n', 'a')).toBe(audioKey('g/x', 'n', 'a'));
  });
});

describe('fileDropTargetAt', () => {
  function setup() {
    const root = document.createElement('div');
    root.innerHTML = `
      <div class="react-flow__pane"></div>
      <div class="react-flow__node" data-id="knob 1"><div class="hlg-node"><span class="inner">x</span></div></div>
      <div class="react-flow__panel"><button class="btn">+</button></div>`;
    document.body.append(root);
    const outside = document.createElement('div');
    document.body.append(outside);
    return { root, outside };
  }

  it('is the node under the pointer, else the canvas; nothing outside the canvas or on its panels', () => {
    const { root, outside } = setup();
    expect(fileDropTargetAt(root.querySelector('.inner'), root)).toEqual({ kind: 'node', nodeId: 'knob 1' });
    expect(fileDropTargetAt(root.querySelector('.react-flow__pane'), root)).toEqual({ kind: 'canvas' });
    expect(fileDropTargetAt(root, root)).toEqual({ kind: 'canvas' });
    expect(fileDropTargetAt(root.querySelector('.btn'), root)).toBeNull();
    expect(fileDropTargetAt(outside, root)).toBeNull();
    expect(fileDropTargetAt(null, root)).toBeNull();
    root.remove();
    outside.remove();
  });
});
