/**
 * Colored state pill for a compile record (queued / running / succeeded / failed / cancelled) and a
 * `useNow` hook that ticks while something is live (durations, "2 min ago").
 */
import { useEffect, useState } from 'react';
import { Box, CircularProgress, Tooltip } from '@mui/material';
import { alpha } from '@mui/material/styles';
import BlockOutlined from '@mui/icons-material/BlockOutlined';
import CheckCircleOutlined from '@mui/icons-material/CheckCircleOutlined';
import ErrorOutlined from '@mui/icons-material/ErrorOutlined';
import ScheduleOutlined from '@mui/icons-material/ScheduleOutlined';
import type { CompileState } from '../../../shared/types';
import { COMPILE_STATE_META } from './model';

function StateIcon({ state }: { state: CompileState }) {
  const sx = { fontSize: 13 };
  switch (state) {
    case 'queued':
      return <ScheduleOutlined sx={sx} />;
    case 'running':
      return <CircularProgress aria-hidden="true" size={10} thickness={6} color="inherit" sx={{ mx: '1.5px' }} />;
    case 'succeeded':
      return <CheckCircleOutlined sx={sx} />;
    case 'failed':
      return <ErrorOutlined sx={sx} />;
    case 'cancelled':
      return <BlockOutlined sx={sx} />;
  }
}

/** Compact tonal pill with icon + label; the tooltip explains the state. */
export function CompileStateChip({ state }: { state: CompileState }) {
  const meta = COMPILE_STATE_META[state];
  return (
    <Tooltip describeChild title={meta.description}>
      <Box
        component="span"
        data-state={state}
        sx={(t) => {
          const main = meta.color === 'default' ? t.palette.text.secondary : t.palette[meta.color].main;
          const dark = t.palette.mode === 'dark';
          return {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 0.5,
            height: 20,
            pl: 0.75,
            pr: 1,
            borderRadius: 10,
            fontSize: 11.5,
            fontWeight: 600,
            whiteSpace: 'nowrap',
            color: meta.color === 'default' ? 'text.secondary' : dark ? main : t.palette[meta.color].dark,
            bgcolor: alpha(main, dark ? 0.16 : 0.12),
            border: `1px solid ${alpha(main, dark ? 0.3 : 0.25)}`,
          };
        }}
      >
        <StateIcon state={state} />
        {meta.label}
      </Box>
    </Tooltip>
  );
}

/** Date.now(), refreshed every `intervalMs` while `active` (and once when it becomes active). */
export function useNow(active: boolean, intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(t);
  }, [active, intervalMs]);
  return now;
}
