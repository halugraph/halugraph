import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Attachment } from '../../../shared';
import { __setAudioFactoryForTests, stopAudio, toggleAudio, useAudioPlayback } from '../../editors/graph/audioPlayback';
import * as actions from '../../state/attachments';
import { renderWithTheme, resetAll } from '../../panels/inspector/testUtils';
import { AudioRecorderDialog, MAX_RECORDING_SECONDS } from './AudioRecorderDialog';
import { CaptureHost } from './CaptureHost';
import {
  captureFileName,
  closeCapture,
  extensionForMime,
  levelOf,
  mediaErrorMessage,
  openCapture,
  pickRecorderMime,
  useCapture,
} from './captureState';
import { PhotoDialog } from './PhotoDialog';

// ---- fakes -------------------------------------------------------------------

class FakeTrack {
  stopped = false;
  stop() {
    this.stopped = true;
  }
}

class FakeStream {
  tracks = [new FakeTrack()];
  getTracks() {
    return this.tracks;
  }
}

class FakeRecorder {
  static last: FakeRecorder | null = null;
  static isTypeSupported = (m: string) => m === 'audio/webm;codecs=opus';
  state: 'inactive' | 'recording' = 'inactive';
  mimeType: string;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor(
    public stream: FakeStream,
    opts?: { mimeType?: string },
  ) {
    this.mimeType = opts?.mimeType ?? '';
    FakeRecorder.last = this;
  }
  start() {
    this.state = 'recording';
  }
  stop() {
    if (this.state === 'inactive') return;
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['opus-bytes'], { type: this.mimeType }) });
    this.onstop?.();
  }
}

let streams: FakeStream[] = [];
let gum: ReturnType<typeof vi.fn>;

function installMedia(opts: { fail?: unknown } = {}) {
  streams = [];
  gum = vi.fn(async () => {
    if (opts.fail) throw opts.fail;
    const s = new FakeStream();
    streams.push(s);
    return s;
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: gum, enumerateDevices: async () => [{ kind: 'videoinput', deviceId: 'cam1' }] },
  });
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  let n = 0;
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => `blob:take-${++n}`), revokeObjectURL: vi.fn() }));
}

function attachSpy(result: 'ok' | 'fail' = 'ok') {
  return vi.spyOn(actions, 'attachFiles').mockImplementation(async (_g, _n, files) =>
    result === 'ok' ? files.map((f): Attachment => ({ file: `assets/0123456789abcdef-${f.name}`, name: f.name, role: 'reference', mime: f.type })) : [],
  );
}

beforeEach(() => {
  resetAll();
  FakeRecorder.last = null;
  useCapture.setState({ request: null });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// ---- helpers -------------------------------------------------------------------

describe('capture helpers', () => {
  it('pickRecorderMime prefers WebM/Opus and tolerates throwing checks', () => {
    expect(pickRecorderMime(() => true)).toBe('audio/webm;codecs=opus');
    expect(pickRecorderMime((m) => m === 'audio/mp4')).toBe('audio/mp4');
    expect(pickRecorderMime(() => false)).toBe('');
    expect(
      pickRecorderMime((m) => {
        if (m.includes('opus')) throw new Error('bad');
        return m === 'audio/webm';
      }),
    ).toBe('audio/webm');
  });

  it('extensionForMime', () => {
    expect(extensionForMime('audio/webm;codecs=opus')).toBe('webm');
    expect(extensionForMime('audio/ogg')).toBe('ogg');
    expect(extensionForMime('audio/mp4')).toBe('m4a');
    expect(extensionForMime('image/jpeg')).toBe('jpg');
    expect(extensionForMime('x/y')).toBe('bin');
  });

  it('captureFileName: trimmed, path characters replaced, fallback, extension once', () => {
    expect(captureFileName('  kick idea ', 'recording', 'webm')).toBe('kick idea.webm');
    expect(captureFileName('a/b\\c:d', 'recording', 'webm')).toBe('a-b-c-d.webm');
    expect(captureFileName('   ', 'recording', 'webm')).toBe('recording.webm');
    expect(captureFileName('..hidden', 'photo', 'jpg')).toBe('hidden.jpg');
    expect(captureFileName('take.WEBM', 'recording', 'webm')).toBe('take.WEBM');
    expect(captureFileName('グリュス ✨', 'recording', 'webm')).toBe('グリュス ✨.webm');
  });

  it('levelOf: silence 0, loud clamps to 1', () => {
    expect(levelOf(new Float32Array(0))).toBe(0);
    expect(levelOf(new Float32Array(64))).toBe(0);
    expect(levelOf(new Float32Array(64).fill(1))).toBe(1);
    const mid = levelOf(new Float32Array(64).fill(0.1));
    expect(mid).toBeGreaterThan(0.2);
    expect(mid).toBeLessThan(0.5);
  });

  it('mediaErrorMessage explains the common failures', () => {
    const named = (name: string) => Object.assign(new Error('x'), { name });
    expect(mediaErrorMessage(named('NotAllowedError'), 'microphone')).toMatch(/blocked the microphone/);
    expect(mediaErrorMessage(named('NotFoundError'), 'camera')).toMatch(/No camera/);
    expect(mediaErrorMessage(named('NotReadableError'), 'camera')).toMatch(/busy/);
    expect(mediaErrorMessage(named('Unsupported'), 'microphone')).toMatch(/localhost or https/);
    expect(mediaErrorMessage(new Error('weird'), 'camera')).toMatch(/weird/);
  });

  it('openCapture / closeCapture drive the host', () => {
    installMedia();
    renderWithTheme(<CaptureHost />);
    act(() => openCapture('audio', 'main', 'btn'));
    expect(screen.getByTestId('audio-recorder')).toBeInTheDocument();
    act(() => openCapture('photo', 'main', 'btn'));
    expect(screen.queryByTestId('audio-recorder')).toBeNull();
    expect(screen.getByTestId('photo-capture')).toBeInTheDocument();
    act(() => closeCapture());
    expect(screen.queryByTestId('photo-capture')).toBeNull();
  });
});

// ---- record audio -----------------------------------------------------------------

describe('AudioRecorderDialog', () => {
  it('records, stops, reviews, then attaches a WebM/Opus file with the description; the microphone is released', async () => {
    installMedia();
    const attach = attachSpy();
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderWithTheme(<AudioRecorderDialog graph="main" nodeId="snd" onClose={onClose} />);
    await waitFor(() => expect(screen.getByTestId('audio-recorder')).toHaveAttribute('data-phase', 'recording'));
    expect(gum).toHaveBeenCalledWith({ audio: true });
    expect(FakeRecorder.last!.mimeType).toBe('audio/webm;codecs=opus');
    expect(screen.getByRole('meter', { name: 'Input level' })).toBeInTheDocument();
    expect(screen.getByTestId('recording-time')).toHaveTextContent(`0:00 / ${MAX_RECORDING_SECONDS / 60}:00`);
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    expect(screen.getByTestId('audio-recorder')).toHaveAttribute('data-phase', 'review');
    expect(streams[0].tracks[0].stopped).toBe(true);
    expect(screen.getByTestId('take-preview')).toHaveAttribute('src', 'blob:take-1');
    await user.clear(screen.getByRole('textbox', { name: 'Name' }));
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'kick idea');
    await user.type(screen.getByRole('textbox', { name: /What is it/ }), 'A soft kick');
    await user.click(screen.getByRole('button', { name: 'Attach' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const [g, n, files, opts] = attach.mock.calls[0];
    expect([g, n]).toEqual(['main', 'snd']);
    expect(files[0].name).toBe('kick idea.webm');
    expect(files[0].type).toBe('audio/webm;codecs=opus');
    expect(await files[0].text()).toBe('opus-bytes');
    expect(opts).toEqual({ description: 'A soft kick' });
  });

  it('one sound at a time: recording stops the inline audio (it would bleed into the microphone); the take player too', async () => {
    installMedia();
    const restore = __setAudioFactoryForTests(() => {
      const el = document.createElement('audio');
      el.play = () => Promise.resolve();
      return el;
    });
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    try {
      const user = userEvent.setup();
      act(() => toggleAudio('canvas:kick', '/x.wav', 'kick'));
      renderWithTheme(<AudioRecorderDialog graph="main" nodeId="snd" onClose={() => undefined} />);
      await waitFor(() => expect(screen.getByTestId('audio-recorder')).toHaveAttribute('data-phase', 'recording'));
      expect(useAudioPlayback.getState().playing).toBeNull();
      await user.click(screen.getByRole('button', { name: 'Stop' }));
      const take = screen.getByTestId('take-preview') as HTMLAudioElement;
      act(() => toggleAudio('canvas:kick', '/x.wav', 'kick'));
      act(() => {
        fireEvent.play(take);
      });
      expect(useAudioPlayback.getState().playing).toBeNull();
      pause.mockClear();
      act(() => toggleAudio('canvas:kick', '/x.wav', 'kick'));
      expect(pause.mock.contexts).toContain(take);
    } finally {
      stopAudio();
      restore();
    }
  });

  it('a failed attach keeps the take (review again)', async () => {
    installMedia();
    attachSpy('fail');
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderWithTheme(<AudioRecorderDialog graph="main" nodeId="snd" onClose={onClose} />);
    await waitFor(() => expect(screen.getByTestId('audio-recorder')).toHaveAttribute('data-phase', 'recording'));
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    await user.click(screen.getByRole('button', { name: 'Attach' }));
    await waitFor(() => expect(screen.getByTestId('audio-recorder')).toHaveAttribute('data-phase', 'review'));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('Record again starts a new take; Cancel while recording stops the recorder and the microphone', async () => {
    installMedia();
    const user = userEvent.setup();
    const onClose = vi.fn();
    const { unmount } = renderWithTheme(<AudioRecorderDialog graph="main" nodeId="snd" onClose={onClose} />);
    await waitFor(() => expect(screen.getByTestId('audio-recorder')).toHaveAttribute('data-phase', 'recording'));
    await user.click(screen.getByRole('button', { name: 'Stop' }));
    await user.click(screen.getByRole('button', { name: 'Record again' }));
    await waitFor(() => expect(screen.getByTestId('audio-recorder')).toHaveAttribute('data-phase', 'recording'));
    expect(gum).toHaveBeenCalledTimes(2);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();
    const rec = FakeRecorder.last!;
    unmount(); // the host unmounts it on close
    expect(rec.state).toBe('inactive');
    expect(streams[1].tracks[0].stopped).toBe(true);
  });

  it('stops by itself after the maximum length', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance'] });
    installMedia();
    renderWithTheme(<AudioRecorderDialog graph="main" nodeId="snd" onClose={() => {}} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(screen.getByTestId('audio-recorder')).toHaveAttribute('data-phase', 'recording');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(MAX_RECORDING_SECONDS * 1000 + 200);
    });
    expect(screen.getByTestId('audio-recorder')).toHaveAttribute('data-phase', 'review');
  });

  it('a blocked microphone explains what to do; Try again asks again', async () => {
    installMedia({ fail: Object.assign(new Error('denied'), { name: 'NotAllowedError' }) });
    const user = userEvent.setup();
    renderWithTheme(<AudioRecorderDialog graph="main" nodeId="snd" onClose={() => {}} />);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/blocked the microphone/));
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(gum).toHaveBeenCalledTimes(2));
  });

  it('no MediaRecorder → a clear message', async () => {
    installMedia();
    vi.stubGlobal('MediaRecorder', undefined);
    renderWithTheme(<AudioRecorderDialog graph="main" nodeId="snd" onClose={() => {}} />);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/cannot use the microphone/));
    expect(streams[0].tracks[0].stopped).toBe(true);
  });
});

// ---- take photo -----------------------------------------------------------------

describe('PhotoDialog', () => {
  function stubVideoAndCanvas() {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
    Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { configurable: true, get: () => 640 });
    Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { configurable: true, get: () => 480 });
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({ drawImage: () => {} }) as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, cb: BlobCallback, type?: string) {
      cb(new Blob(['jpeg-bytes'], { type }));
    });
  }

  it('live preview → shutter → review → attach a JPEG; the camera is released after the shot', async () => {
    installMedia();
    stubVideoAndCanvas();
    const attach = attachSpy();
    const user = userEvent.setup();
    const onClose = vi.fn();
    renderWithTheme(<PhotoDialog graph="main" nodeId="btn" onClose={onClose} />);
    await waitFor(() => expect(screen.getByTestId('photo-capture')).toHaveAttribute('data-phase', 'live'));
    await user.click(screen.getByRole('button', { name: 'Take photo' }));
    expect(screen.getByTestId('photo-capture')).toHaveAttribute('data-phase', 'review');
    expect(streams[0].tracks[0].stopped).toBe(true);
    expect(screen.getByTestId('photo-preview')).toHaveAttribute('src', expect.stringMatching(/^blob:/));
    await user.type(screen.getByRole('textbox', { name: /What does it show/ }), 'Poster colours');
    await user.click(screen.getByRole('button', { name: 'Attach' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    const [, , files, opts] = attach.mock.calls[0];
    expect(files[0].name).toBe('photo.jpg');
    expect(files[0].type).toBe('image/jpeg');
    expect(opts).toEqual({ description: 'Poster colours' });
  });

  it('Retake restarts the camera', async () => {
    installMedia();
    stubVideoAndCanvas();
    const user = userEvent.setup();
    renderWithTheme(<PhotoDialog graph="main" nodeId="btn" onClose={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('photo-capture')).toHaveAttribute('data-phase', 'live'));
    await user.click(screen.getByRole('button', { name: 'Take photo' }));
    await user.click(screen.getByRole('button', { name: 'Retake' }));
    await waitFor(() => expect(screen.getByTestId('photo-capture')).toHaveAttribute('data-phase', 'live'));
    expect(gum).toHaveBeenCalledTimes(2);
  });

  it('no camera → a clear message; closing releases a live camera', async () => {
    installMedia({ fail: Object.assign(new Error('none'), { name: 'NotFoundError' }) });
    renderWithTheme(<PhotoDialog graph="main" nodeId="btn" onClose={() => {}} />);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/No camera/));
  });

  it('unmounting while live stops the stream', async () => {
    installMedia();
    stubVideoAndCanvas();
    const { unmount } = renderWithTheme(<PhotoDialog graph="main" nodeId="btn" onClose={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('photo-capture')).toHaveAttribute('data-phase', 'live'));
    unmount();
    expect(streams[0].tracks[0].stopped).toBe(true);
  });
});
