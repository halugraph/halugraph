/**
 * *(background tasks, spec §6.6 / §7.5)* A **task card** of the Agent timeline: work the agent handed to a background
 * agent or workflow, without a compile (a compile's task is a chip on its `CompileCard`). Open: title, kind, state,
 * start time, the bar when there is a progress, the latest three updates and **Cancel** (asks first); blocked: the
 * question in the warning colour. Ended: its result only. **Show details (N)** lists every update. Like the compile
 * card, the root is a named `role="group"` with `aria-live="off"`; which cards are expanded is kept in
 * `compileGroupState.ts`, under the item's id (`task:<id>`). *(Tracked prompts)* An ended task whose result is stored can be
 * deleted from the project.
 */
import { useId, useState } from 'react';
import { Box, Button, CircularProgress, LinearProgress, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import BlockOutlined from '@mui/icons-material/BlockOutlined';
import CheckCircleOutlined from '@mui/icons-material/CheckCircleOutlined';
import ErrorOutlined from '@mui/icons-material/ErrorOutlined';
import HelpOutlined from '@mui/icons-material/HelpOutlined';
import MoveDownOutlined from '@mui/icons-material/MoveDownOutlined';
import type { AgentTask, TaskState } from '../../../shared/types';
import { useStore } from '../../state/store';
import { notify, showDialog } from '../../state/ui';
import { Time, UpdateRow } from './CompileCard';
import { LATEST_UPDATES, type CompileRow } from './compileGroup';
import { setCompileGroupExpanded, useCompileGroups } from './compileGroupState';
import { DeleteStored, deleteStoredSx } from './DeleteStored';
import type { TaskItem } from './timeline';

const STATE_META: Record<TaskState, { label: string; color: 'info' | 'warning' | 'success' | 'error' | null; Icon?: typeof BlockOutlined }> = {
  running: { label: 'Running', color: 'info' },
  blocked: { label: 'Needs an answer', color: 'warning', Icon: HelpOutlined },
  done: { label: 'Done', color: 'success', Icon: CheckCircleOutlined },
  failed: { label: 'Failed', color: 'error', Icon: ErrorOutlined },
  cancelled: { label: 'Cancelled', color: null, Icon: BlockOutlined },
};

/** The updates of a card, oldest first. An open task whose lines fell out of the log keeps the server's newest text. */
function updatesOf({ task, live, entries }: TaskItem): CompileRow[] {
  const rows: CompileRow[] = entries.map((e) => ({ id: e.id, kind: 'update', text: e.text, level: e.level, at: Date.parse(e.createdAt) }));
  if (live && rows.length === 0 && task.text) rows.push({ id: task.id, kind: 'update', text: task.text, level: 'info', at: Date.parse(task.updatedAt) });
  // the question stands on its own
  if (task.state === 'blocked' && task.text && rows.at(-1)?.text === task.text) rows.pop();
  return rows;
}

async function cancelWithConfirm(task: AgentTask, setCalling: (calling: boolean) => void): Promise<void> {
  const res = await showDialog({
    title: `Cancel “${task.title}”?`,
    markdown: 'The agent stops working on it. What it already wrote stays.',
    actions: ['Keep going', 'Cancel task'],
  });
  if (res.action !== 'Cancel task') return;
  setCalling(true);
  try {
    if (!(await useStore.getState().cancelTask(task.id))) notify(`“${task.title}” already ended — nothing to cancel.`, 'info');
  } catch (e) {
    const err = e as Error & { hint?: unknown };
    notify(`${err.message || String(e)}${typeof err.hint === 'string' && err.hint ? `\n${err.hint}` : ''}`, 'error', { title: 'Could not cancel the task' });
  } finally {
    setCalling(false);
  }
}

export function TaskCard({ item }: { item: TaskItem }) {
  const { task, live } = item;
  const connected = useStore((s) => s.server?.agent.connected === true);
  const expanded = useCompileGroups((s) => s.expanded[item.id] === true);
  const [calling, setCalling] = useState(false);
  const rowsId = `${useId()}-rows`;
  const { label, color, Icon } = STATE_META[task.state];
  const updates = updatesOf(item);
  const collapsed = live ? updates.slice(-LATEST_UPDATES) : [];
  const showToggle = updates.length > collapsed.length;
  const open = expanded && showToggle;
  const shown = open ? updates : collapsed;
  const latestId = task.state === 'running' ? updates.at(-1)?.id : undefined;
  const progress = live && typeof task.progress === 'number' && Number.isFinite(task.progress) ? Math.round(Math.min(1, Math.max(0, task.progress)) * 100) : null;

  return (
    <Box
      data-testid="timeline-task"
      data-task-id={task.id}
      data-state={task.state}
      role="group"
      aria-label={`${task.title}, ${label}`}
      aria-live="off"
      sx={(t) => {
        const accent = color ? t.palette[color].main : t.palette.text.disabled;
        const dark = t.palette.mode === 'dark';
        return {
          flexShrink: 0,
          borderRadius: 1.5,
          border: `1px solid ${live ? alpha(accent, dark ? 0.45 : 0.4) : t.palette.hlg.border}`,
          boxShadow: `inset 3px 0 0 ${live ? accent : alpha(accent, 0.7)}`,
          bgcolor: live ? alpha(accent, dark ? 0.06 : 0.04) : dark ? alpha(t.palette.common.white, 0.025) : alpha(t.palette.common.black, 0.015),
          pl: 1.5,
          pr: 1,
          py: 0.75,
          display: 'flex',
          flexDirection: 'column',
          gap: 0.625,
          minWidth: 0,
          ...deleteStoredSx,
        };
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 0.75, rowGap: 0.25, minWidth: 0 }}>
        <Typography component="span" sx={{ fontSize: 12.5, fontWeight: 600, minWidth: 0, overflowWrap: 'anywhere' }}>
          <MoveDownOutlined aria-hidden="true" sx={{ fontSize: 14, color: 'text.secondary', mr: 0.75, verticalAlign: '-2px' }} />
          {task.title}
        </Typography>
        <Box
          component="span"
          data-testid="task-kind"
          sx={(t) => ({ height: 18, px: 0.75, display: 'inline-flex', alignItems: 'center', borderRadius: 9, fontSize: 11, fontWeight: 600, lineHeight: 1, color: 'text.secondary', border: `1px solid ${t.palette.hlg.border}` })}
        >
          {task.kind === 'workflow' ? 'Workflow' : 'Worker'}
        </Box>
        <Box sx={{ flex: 1 }} />
        <Box sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
          <Box
            component="span"
            sx={(t) => {
              const main = color ? t.palette[color].main : t.palette.text.secondary;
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
                color: color ? (dark ? main : t.palette[color].dark) : 'text.secondary',
                bgcolor: alpha(main, dark ? 0.16 : 0.12),
                border: `1px solid ${alpha(main, dark ? 0.3 : 0.25)}`,
              };
            }}
          >
            {Icon ? <Icon sx={{ fontSize: 13 }} /> : <CircularProgress aria-hidden="true" size={10} thickness={6} color="inherit" sx={{ mx: '1.5px' }} />}
            {label}
          </Box>
          <Time at={Date.parse(task.startedAt)} testId="task-started" />
          {!live && task.stored === true && <DeleteStored id={task.id} />}
        </Box>
      </Box>

      {progress !== null && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <LinearProgress variant="determinate" value={progress} aria-label={`Progress of ${task.title}`} sx={{ flex: 1, height: 3, borderRadius: 2 }} />
          <Typography variant="caption" sx={{ color: 'text.secondary', fontVariantNumeric: 'tabular-nums', fontSize: 10.5 }}>
            {progress}%
          </Typography>
        </Box>
      )}
      {!live && task.text && (
        <Box data-testid="task-outcome" sx={{ fontSize: 12.5, lineHeight: 1.45, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: task.state === 'failed' ? 'error.main' : 'text.primary' }}>
          {task.text}
        </Box>
      )}

      <Box component="ul" id={rowsId} aria-label="Task updates" sx={{ m: 0, p: 0, display: shown.length ? 'flex' : 'none', flexDirection: 'column', gap: 0.25 }}>
        {shown.map((r) => (
          <UpdateRow key={r.id} r={r} latest={r.id === latestId} clamp={!open} testId="task-update" />
        ))}
      </Box>
      {task.state === 'running' && updates.length === 0 && (
        <Typography variant="body2" sx={{ fontSize: 12, color: 'text.secondary', fontStyle: 'italic' }}>
          Started, no update yet
        </Typography>
      )}
      {task.state === 'blocked' && task.text && (
        <Box data-testid="task-question" sx={(t) => ({ fontSize: 12.5, lineHeight: 1.45, fontWeight: 500, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', color: t.palette.mode === 'dark' ? 'warning.main' : 'warning.dark' })}>
          {task.text}
        </Box>
      )}
      {live && !connected && (
        <Typography variant="body2" sx={{ fontSize: 12, color: 'text.secondary' }}>
          The agent is not connected, so this may have stopped.
        </Typography>
      )}

      {(live || showToggle) && (
        <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.5, ml: -0.75, '& .MuiButton-root': { minHeight: 22, minWidth: 0, py: 0, fontSize: 12 } }}>
          {showToggle && (
            <Button size="small" aria-expanded={open} aria-controls={rowsId} onClick={() => setCompileGroupExpanded(item.id, !open)} sx={{ color: 'text.secondary' }}>
              {open ? 'Show fewer' : `Show details (${updates.length})`}
            </Button>
          )}
          {live && (
            <Button size="small" disabled={calling} onClick={() => void cancelWithConfirm(task, setCalling)} sx={{ color: 'text.secondary', '&:hover': { color: 'error.main' } }}>
              Cancel
            </Button>
          )}
        </Box>
      )}
    </Box>
  );
}
