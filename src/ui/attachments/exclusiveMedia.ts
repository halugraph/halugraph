/**
 * One sound at a time across the app (spec §12): a component's own `<audio>` / `<video>` (the viewer's
 * players, the recorder's take) stops the shared inline player (`editors/graph/audioPlayback.ts`, used by
 * the canvas and the Inspector) when it starts, and pauses when that player starts something.
 *
 *   const media = useExclusiveMedia();
 *   <audio ref={media.ref} onPlay={media.onPlay} … />
 */
import { useCallback, useEffect, useRef } from 'react';
import { stopAudio, useAudioPlayback } from '../editors/graph/audioPlayback';

/** A ref + onPlay handler for a media element that takes part in "one sound at a time". */
export function useExclusiveMedia<T extends HTMLMediaElement = HTMLMediaElement>() {
  const ref = useRef<T | null>(null);
  useEffect(
    () =>
      useAudioPlayback.subscribe((s, prev) => {
        if (s.playing !== null && s.playing !== prev.playing) ref.current?.pause();
      }),
    [],
  );
  const onPlay = useCallback(() => stopAudio(), []);
  return { ref, onPlay };
}
