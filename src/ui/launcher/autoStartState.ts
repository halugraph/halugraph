/**
 * *(auto start, spec §13.17)* How far this page is with starting halugraph AI by itself (`autoStart.ts`); apart from it, because
 * the launcher (`state.ts`) and "How to connect" (`connect.ts`) ask too.
 */
import { create } from 'zustand';

export interface AutoStartState {
  /** `off`: nobody watches (yet); `waiting`: something is still unknown, or the page is in the background; `asking`: the server is asked. */
  phase: 'off' | 'waiting' | 'asking' | 'done';
  /** The terminal this page started, until the server's state has it; from then on the state says whether it runs. */
  coming: string | null;
}

export const useAutoStart = create<AutoStartState>()(() => ({ phase: 'off', coming: null }));

const settled = (s: AutoStartState) => s.phase === 'off' || s.phase === 'done';

/** Runs `fn` when halugraph AI does not start by itself: at once when that is known, never when it starts. Once its terminal is in the state, that is for `fn` to look at. */
export function unlessAutoStarted(fn: () => void): void {
  const now = useAutoStart.getState();
  if (settled(now)) {
    if (now.coming === null) fn();
    return;
  }
  const stop = useAutoStart.subscribe((s) => {
    if (!settled(s)) return;
    stop();
    if (s.coming === null) fn();
  });
}
