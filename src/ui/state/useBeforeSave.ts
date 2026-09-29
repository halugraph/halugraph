/**
 * `useBeforeSave(flush, active)`: while `active`, run `flush` synchronously before every Save /
 * Compile (store.onBeforeSave). For editors that keep typed text in a local buffer until blur / Enter
 * / apply — Ctrl+S (which works while typing) then saves what is on screen, not the last applied value.
 * `flush` may change between renders; the latest one runs.
 */
import { useEffect, useRef } from 'react';
import { useStore } from './store';

export function useBeforeSave(flush: () => void, active = true): void {
  const latest = useRef(flush);
  latest.current = flush;
  useEffect(() => {
    if (!active) return;
    return useStore.getState().onBeforeSave(() => latest.current());
  }, [active]);
}
