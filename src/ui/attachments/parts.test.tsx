import { act, screen, waitFor } from '@testing-library/react';
import type { Attachment } from '../../shared';
import { renderWithTheme, resetAll } from '../panels/inspector/testUtils';
import { AttachmentsHost } from './AttachmentsHost';
import { AttachmentThumb } from './AttachmentThumb';
import { UPLOAD_PROGRESS_DELAY_MS, UploadProgress } from './UploadProgress';
import { beginUpload, endUpload, overallProgress, progressUpload, resetUploadsForTests, useUploads } from './uploads';
import { clearWaveformCacheForTests, computePeaks, waveformPeaks } from './waveform';

const H = '0123456789abcdef';

beforeEach(() => {
  resetAll();
  resetUploadsForTests();
  clearWaveformCacheForTests();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('uploads store', () => {
  it('tracks begin / progress / end, clamps loaded, ignores unknown ids', () => {
    const id = beginUpload('a.png', 100, { graph: 'main', nodeId: 'n' });
    expect(useUploads.getState().uploads).toEqual([{ id, name: 'a.png', loaded: 0, total: 100, target: { graph: 'main', nodeId: 'n' } }]);
    progressUpload(id, 150, 100);
    expect(useUploads.getState().uploads[0].loaded).toBe(100);
    const before = useUploads.getState();
    progressUpload('nope', 1, 1);
    endUpload('nope');
    expect(useUploads.getState()).toBe(before);
    endUpload(id);
    expect(useUploads.getState().uploads).toEqual([]);
  });

  it('overallProgress weighs by bytes', () => {
    expect(overallProgress([])).toBe(0);
    expect(overallProgress([{ id: 'a', name: 'a', loaded: 50, total: 100 }, { id: 'b', name: 'b', loaded: 0, total: 300 }])).toBe(0.125);
    expect(overallProgress([{ id: 'a', name: 'a', loaded: 0, total: 0 }])).toBe(0);
  });
});

describe('UploadProgress', () => {
  it('appears only for uploads that take a while, shows bytes and percent, and goes away', async () => {
    vi.useFakeTimers();
    renderWithTheme(<UploadProgress />);
    let id = '';
    act(() => {
      id = beginUpload('huge.mov', 4 * 1024 * 1024);
    });
    expect(screen.queryByTestId('upload-progress')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(UPLOAD_PROGRESS_DELAY_MS + 10);
    });
    act(() => progressUpload(id, 1024 * 1024, 4 * 1024 * 1024));
    const card = screen.getByTestId('upload-progress');
    expect(card).toHaveTextContent('Uploading “huge.mov”');
    expect(card).toHaveTextContent('25%');
    expect(card).toHaveTextContent('1.0 MB of 4.0 MB');
    act(() => {
      beginUpload('b.png', 0);
    });
    expect(screen.getByTestId('upload-progress')).toHaveTextContent('Uploading 2 files');
    act(() => resetUploadsForTests());
    expect(screen.queryByTestId('upload-progress')).toBeNull();
  });

  it('Cancel stops every running upload (their AbortControllers); uploads without one show no button', async () => {
    vi.useFakeTimers();
    renderWithTheme(<UploadProgress />);
    const a = new AbortController();
    const b = new AbortController();
    act(() => {
      beginUpload('one.mov', 100, undefined, a);
      beginUpload('two.mov', 100, undefined, b);
    });
    act(() => {
      vi.advanceTimersByTime(UPLOAD_PROGRESS_DELAY_MS + 10);
    });
    screen.getByRole('button', { name: 'Cancel 2 uploads' }).click();
    expect(a.signal.aborted).toBe(true);
    expect(b.signal.aborted).toBe(true);
    act(() => resetUploadsForTests());
    act(() => {
      beginUpload('three.mov', 100);
    });
    act(() => {
      vi.advanceTimersByTime(UPLOAD_PROGRESS_DELAY_MS + 10);
    });
    expect(screen.getByTestId('upload-progress')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Cancel/ })).toBeNull();
  });

  it('a quick upload never shows it', () => {
    vi.useFakeTimers();
    renderWithTheme(<UploadProgress />);
    act(() => {
      const id = beginUpload('small.png', 10);
      vi.advanceTimersByTime(100);
      endUpload(id);
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByTestId('upload-progress')).toBeNull();
  });
});

describe('AttachmentsHost', () => {
  it('mounts without showing anything', () => {
    const { container } = renderWithTheme(<AttachmentsHost />);
    expect(container.textContent).toBe('');
  });
});

describe('waveform', () => {
  it('computePeaks: equal slices, max of channels, normalized; silence and empty → zeros', () => {
    const ch = new Float32Array([0, 0.5, 0, 0.25, 0, -1, 0, 0.1]);
    const peaks = computePeaks([ch], 4);
    [0.5, 0.25, 1, 0.1].forEach((v, i) => expect(peaks[i]).toBeCloseTo(v, 6));
    const quiet = new Float32Array([0.1, 0, 0.2, 0]);
    expect(computePeaks([quiet, new Float32Array([0, 0.4, 0, 0])], 2)).toEqual([1, 0.5]);
    expect(computePeaks([new Float32Array(10)], 3)).toEqual([0, 0, 0]);
    expect(computePeaks([], 3)).toEqual([0, 0, 0]);
    expect(computePeaks([new Float32Array([1])], 4)).toHaveLength(4);
  });

  it('waveformPeaks decodes once per file and resolves null without Web Audio', async () => {
    vi.stubGlobal('AudioContext', undefined);
    await expect(waveformPeaks(`assets/${H}-a.wav`, '/x')).resolves.toBeNull();
    clearWaveformCacheForTests();
    const decode = vi.fn(async () => ({ numberOfChannels: 1, getChannelData: () => new Float32Array([0, 1, 0, 0.5]) }));
    class Ctx {
      decodeAudioData = decode;
      close = async () => {};
    }
    vi.stubGlobal('AudioContext', Ctx);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])));
    const p1 = waveformPeaks(`assets/${H}-b.wav`, '/api/assets/b');
    const p2 = waveformPeaks(`assets/${H}-b.wav`, '/api/assets/b');
    expect(p1).toBe(p2);
    const peaks = await p1;
    expect(peaks).toHaveLength(32);
    expect(Math.max(...peaks!)).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(decode).toHaveBeenCalledTimes(1);
  });

  it('a failing fetch or decode resolves null', async () => {
    class Ctx {
      decodeAudioData = async () => {
        throw new Error('bad data');
      };
      close = async () => {};
    }
    vi.stubGlobal('AudioContext', Ctx);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('x'));
    await expect(waveformPeaks(`assets/${H}-c.wav`, '/c')).resolves.toBeNull();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('', { status: 404 }));
    await expect(waveformPeaks(`assets/${H}-d.wav`, '/d')).resolves.toBeNull();
  });
});

describe('AttachmentThumb', () => {
  const att = (name: string, mime: string): Attachment => ({ file: `assets/${H}-${name}`, name, role: 'reference', mime });

  it.each([
    ['a.png', 'image/png', 'image'],
    ['a.sketch.png', 'image/png', 'sketch'],
    ['a.wav', 'audio/wav', 'audio'],
    ['a.mp4', 'video/mp4', 'video'],
    ['a.pdf', 'application/pdf', 'pdf'],
    ['a.csv', 'text/csv', 'text'],
    ['a.bin', 'application/octet-stream', 'other'],
  ])('%s (%s) → %s', (name, mime, kind) => {
    renderWithTheme(<AttachmentThumb attachment={att(name, mime)} />);
    expect(screen.getByTestId('attachment-thumb')).toHaveAttribute('data-kind', kind);
  });

  it('images load from the asset URL; a load error shows the broken icon', async () => {
    const { container } = renderWithTheme(<AttachmentThumb attachment={att('a b.png', 'image/png')} />);
    const img = container.querySelector('img')!;
    expect(img).toHaveAttribute('src', `/api/assets/${H}-a%20b.png`);
    act(() => {
      img.dispatchEvent(new Event('error'));
    });
    await waitFor(() => expect(screen.getByTestId('attachment-thumb')).toHaveAttribute('data-missing', 'true'));
  });

  it('missing → broken icon, no request', () => {
    const { container } = renderWithTheme(<AttachmentThumb attachment={att('a.png', 'image/png')} missing />, 'light');
    expect(container.querySelector('img')).toBeNull();
    expect(screen.getByTestId('attachment-thumb')).toHaveAttribute('data-missing', 'true');
  });
});
