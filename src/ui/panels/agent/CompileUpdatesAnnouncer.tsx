/**
 * The Agent panel's one screen-reader voice for compile updates (spec §7.5): a visually hidden polite
 * `role="status"` that says "<graph> compile: <update>" at most once per 30 s (`compileAnnouncer.ts`). Updates
 * already there when the panel mounted are never spoken — nor, when it mounted before the first server state
 * (`loaded` false: a page that is still loading, e.g. a reload during a compile), the ones that state brings.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Box } from '@mui/material';
import { announceCandidates, createCompileAnnouncer, type CompileAnnouncer as Announcer } from './compileAnnouncer';
import type { TimelineItem } from './timeline';

// px strings: in `sx` a width / height of 1 means 100 %
const visuallyHidden = { border: 0, clip: 'rect(0 0 0 0)', height: '1px', width: '1px', margin: '-1px', padding: 0, overflow: 'hidden', position: 'absolute', whiteSpace: 'nowrap' } as const;

const realClock = {
  now: () => Date.now(),
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export function CompileUpdatesAnnouncer({ items, loaded }: { items: TimelineItem[]; /** The server state has arrived. */ loaded: boolean }) {
  const [text, setText] = useState('');
  const candidates = useMemo(() => announceCandidates(items), [items]);
  const ref = useRef<{ announcer: Announcer; primed: boolean } | null>(null);
  if (ref.current === null) ref.current = { announcer: createCompileAnnouncer(setText, realClock), primed: false };

  useEffect(() => {
    const a = ref.current!;
    if (!loaded) return; // nothing to go by yet: the first state primes
    if (!a.primed) {
      a.announcer.prime(candidates);
      a.primed = true;
      return;
    }
    a.announcer.update(candidates);
  }, [candidates, loaded]);

  useEffect(() => () => ref.current?.announcer.dispose(), []);

  return (
    <Box role="status" aria-live="polite" aria-atomic="true" data-testid="compile-announcer" sx={visuallyHidden}>
      {text}
    </Box>
  );
}
