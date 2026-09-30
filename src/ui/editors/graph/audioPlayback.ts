/**
 * Inline audio playback for attachments (M3, spec §12 Canvas): ONE audio plays at a time across the
 * whole app — starting another one stops the first. Components subscribe per key
 * (`useAudioPlayback((s) => s.playing === key)`), so only the rows that change re-render.
 *
 * Other surfaces (Inspector, viewer) can use the same player: `toggleAudio(key, url, label)` with their
 * own unique key, `stopAudio()`.
 */
import { create } from 'zustand';
import { notify } from '../../state/ui';

export interface AudioPlaybackState {
  /** Key of the audio that is playing (or starting), null when silent. */
  playing: string | null;
}

export const useAudioPlayback = create<AudioPlaybackState>()(() => ({ playing: null }));

type AudioFactory = (url: string) => HTMLAudioElement;

let factory: AudioFactory = (url) => new Audio(url);
let current: { key: string; el: HTMLAudioElement; cleanup: () => void } | null = null;

/** The element that is playing (tests, diagnostics). */
export function currentAudio(): HTMLAudioElement | null {
  return current?.el ?? null;
}

/** Stop whatever plays. */
export function stopAudio(): void {
  const c = current;
  if (!c) return;
  current = null;
  c.cleanup();
  c.el.pause();
  useAudioPlayback.setState({ playing: null });
}

/** Stop the playing audio when its key matches (a node that lost the attachment, a closed graph). */
export function stopAudioWhere(match: (key: string) => boolean): void {
  if (current && match(current.key)) stopAudio();
}

/** Play `url` under `key`, or pause it when it is the one playing. `label` names it in error messages. */
export function toggleAudio(key: string, url: string, label: string): void {
  if (current?.key === key) {
    stopAudio();
    return;
  }
  stopAudio();
  const el = factory(url);
  const mine = () => current !== null && current.el === el;
  const fail = () => {
    if (!mine()) return;
    stopAudio();
    notify(`“${label}” could not be played — the browser may not support this audio format.`, 'warning', { title: 'Audio' });
  };
  const onEnded = () => {
    if (mine()) stopAudio();
  };
  el.addEventListener('ended', onEnded);
  el.addEventListener('error', fail);
  current = {
    key,
    el,
    cleanup: () => {
      el.removeEventListener('ended', onEnded);
      el.removeEventListener('error', fail);
    },
  };
  useAudioPlayback.setState({ playing: key });
  let started: Promise<void> | undefined;
  try {
    started = el.play();
  } catch {
    fail();
    return;
  }
  started?.catch((e: unknown) => {
    // paused (or replaced) before it started: not an error
    if (e instanceof DOMException && e.name === 'AbortError') return;
    fail();
  });
}

/** Test helper: replace how audio elements are made; returns a function restoring the default. */
export function __setAudioFactoryForTests(f: AudioFactory): () => void {
  const prev = factory;
  factory = f;
  return () => {
    factory = prev;
  };
}
