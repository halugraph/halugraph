/** *(chat first, spec §7.5)* A text the agent wrote, cut to its first six lines with **Show all**: a long answer stays readable in the chat. */
import { useId, useLayoutEffect, useRef, useState } from 'react';
import { Box, Button } from '@mui/material';
import { Markdown } from '../../components/Markdown';

/** Six lines of the text (13 px, 1.6). */
const CLAMPED_PX = 125;

export function ClampedMarkdown({ children }: { children: string }) {
  const [all, setAll] = useState(false);
  const [long, setLong] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  const id = useId();
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setLong(el.scrollHeight > CLAMPED_PX + 4);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [children]);
  const cut = long && !all;
  return (
    <Box sx={{ mt: 0.5, whiteSpace: 'normal' }}>
      <Box ref={ref} id={id} sx={{ overflowX: 'auto', ...(all ? {} : { maxHeight: CLAMPED_PX, overflowY: 'hidden' }), ...(cut ? { maskImage: 'linear-gradient(to bottom, #000 70%, transparent)' } : {}) }}>
        <Markdown>{children}</Markdown>
      </Box>
      {long && (
        <Button size="small" aria-expanded={all} aria-controls={id} onClick={() => setAll(!all)} sx={{ ml: -0.5, px: 0.5, minWidth: 0, minHeight: 22, py: 0, fontSize: 12, color: 'text.secondary' }}>
          {all ? 'Show less' : 'Show all'}
        </Button>
      )}
    </Box>
  );
}
