import { useUi } from '../../state/ui';
import { __setAudioFactoryForTests, currentAudio, stopAudio, stopAudioWhere, toggleAudio, useAudioPlayback } from './audioPlayback';

class FakeAudio {
  static made: FakeAudio[] = [];
  paused = true;
  src: string;
  listeners = new Map<string, Array<() => void>>();
  playResult: Promise<void> = Promise.resolve();
  constructor(src: string) {
    this.src = src;
    FakeAudio.made.push(this);
  }
  play() {
    this.paused = false;
    return this.playResult;
  }
  pause() {
    this.paused = true;
  }
  addEventListener(type: string, fn: () => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeEventListener(type: string, fn: () => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }
  fire(type: string) {
    for (const f of this.listeners.get(type) ?? []) f();
  }
  removeAttribute() {}
  load() {}
}

function toasts() {
  return useUi.getState().notifications;
}

describe('audioPlayback (one audio at a time across the app)', () => {
  let restore: () => void;
  beforeEach(() => {
    FakeAudio.made = [];
    stopAudio();
    // the fake implements the few members the player uses
    restore = __setAudioFactoryForTests((url) => new FakeAudio(url) as unknown as HTMLAudioElement);
  });
  afterEach(() => {
    stopAudio();
    restore();
  });

  it('plays, then pauses on a second toggle', () => {
    toggleAudio('a', '/api/assets/a.wav', 'kick');
    expect(useAudioPlayback.getState().playing).toBe('a');
    expect(FakeAudio.made[0].src).toBe('/api/assets/a.wav');
    expect(FakeAudio.made[0].paused).toBe(false);
    toggleAudio('a', '/api/assets/a.wav', 'kick');
    expect(useAudioPlayback.getState().playing).toBeNull();
    expect(FakeAudio.made[0].paused).toBe(true);
  });

  it('starting another audio stops the first', () => {
    toggleAudio('a', '/a', 'a');
    toggleAudio('b', '/b', 'b');
    expect(FakeAudio.made[0].paused).toBe(true);
    expect(FakeAudio.made[1].paused).toBe(false);
    expect(useAudioPlayback.getState().playing).toBe('b');
    expect(currentAudio()).toBe(FakeAudio.made[1]);
  });

  it('ends by itself', () => {
    toggleAudio('a', '/a', 'a');
    FakeAudio.made[0].fire('ended');
    expect(useAudioPlayback.getState().playing).toBeNull();
    expect(currentAudio()).toBeNull();
  });

  it('a stale element ending does not stop the current one', () => {
    toggleAudio('a', '/a', 'a');
    toggleAudio('b', '/b', 'b');
    FakeAudio.made[0].fire('ended');
    expect(useAudioPlayback.getState().playing).toBe('b');
  });

  it('reports a file that cannot be played (and resets)', async () => {
    toggleAudio('a', '/a', 'broken.wav');
    FakeAudio.made[0].fire('error');
    expect(useAudioPlayback.getState().playing).toBeNull();
    expect(toasts().at(-1)?.message).toMatch(/broken\.wav/);
  });

  it('a rejected play() (autoplay policy, unsupported codec) resets and notifies once', async () => {
    const before = toasts().length;
    __setAudioFactoryForTests((url) => {
      const a = new FakeAudio(url);
      a.playResult = Promise.reject(new DOMException('nope', 'NotSupportedError'));
      return a as unknown as HTMLAudioElement;
    });
    toggleAudio('a', '/a', 'song.ogg');
    await new Promise((r) => setTimeout(r, 0));
    expect(useAudioPlayback.getState().playing).toBeNull();
    expect(toasts().length).toBe(before + 1);
  });

  it('an AbortError from play() (paused before it started) is not an error', async () => {
    const before = toasts().length;
    __setAudioFactoryForTests((url) => {
      const a = new FakeAudio(url);
      a.playResult = Promise.reject(new DOMException('interrupted', 'AbortError'));
      return a as unknown as HTMLAudioElement;
    });
    toggleAudio('a', '/a', 'x');
    toggleAudio('a', '/a', 'x');
    await new Promise((r) => setTimeout(r, 0));
    expect(toasts().length).toBe(before);
  });

  it('stopAudioWhere stops only a matching key', () => {
    toggleAudio('graph-a:1', '/a', 'a');
    stopAudioWhere((k) => k.startsWith('graph-b'));
    expect(useAudioPlayback.getState().playing).toBe('graph-a:1');
    stopAudioWhere((k) => k.startsWith('graph-a'));
    expect(useAudioPlayback.getState().playing).toBeNull();
    expect(FakeAudio.made[0].paused).toBe(true);
  });

  it('stopAudio with nothing playing is a no-op', () => {
    expect(() => stopAudio()).not.toThrow();
    expect(useAudioPlayback.getState().playing).toBeNull();
  });
});
