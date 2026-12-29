/**
 * *(graphs by default, spec §7.5)* A **change card** of the Agent timeline: one batch in which the agent changed the graphs,
 * or the user's undo of some, with what changed, **Show**, **Undo** and, until a commit has it, **Save**.
 *
 * Several batches for one message have a card each; the last also takes them back together (**Undo all 3**), and so does an
 * older one whose own undo was refused. The server decides whether an undo is possible and changes nothing where it would
 * cost later work: the card then says so. In the plain chat it names no graph and no number.
 */
import { useMemo, useRef, useState } from 'react';
import { Box, Button, ButtonBase, Tooltip, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import AccountTreeOutlined from '@mui/icons-material/AccountTreeOutlined';
import UndoOutlined from '@mui/icons-material/UndoOutlined';
import type { GraphChange, GraphEditChange } from '../../../shared/types';
import { ApiRequestError, api } from '../../api/client';
import { runCommand } from '../../commands/registry';
import { useStore } from '../../state/store';
import { workbench } from '../../state/workbench';
import { monoFont } from '../../theme';
import { Time } from './CompileCard';

const NO_CHANGES: readonly GraphChange[] = [];

/** What happened to one graph, in a few characters: `+2 −1`, `new, 5 nodes`, `deleted`. */
export function changeText({ event, added, changed, removed }: GraphEditChange): string {
  if (event === 'unlink') return 'deleted';
  if (event === 'add') return added.length ? `new, ${added.length} node${added.length === 1 ? '' : 's'}` : 'new';
  const counts = [added.length && `+${added.length}`, removed.length && `−${removed.length}`, changed.length && `${changed.length} changed`].filter(Boolean);
  return counts.join(' ') || 'changed';
}

/** The changes of the agent for the same message that still count and can be undone, oldest first. */
export function undoableTogether(change: GraphChange, changes: readonly GraphChange[]): GraphChange[] {
  if (change.messageId === undefined) return [];
  return changes.filter((c) => c.messageId === change.messageId && !c.undoes && c.undoneBy === undefined && !c.final);
}

/** Open the graph with the nodes that changed and still exist selected. */
function show({ graph, added, changed }: GraphEditChange): void {
  const ids = new Set(useStore.getState().graphs[graph]?.doc.nodes.map((n) => n.id));
  workbench.revealNodes(graph, [...added, ...changed].filter((id) => ids.has(id)));
}

function GraphLink({ change }: { change: GraphEditChange }) {
  const exists = useStore((s) => Object.hasOwn(s.graphs, change.graph));
  const name = { fontFamily: monoFont, fontSize: 11.5, overflowWrap: 'anywhere' } as const;
  return (
    <Box component="li" sx={{ listStyle: 'none', minWidth: 0 }}>
      {exists ? (
        <ButtonBase onClick={() => show(change)} sx={{ ...name, color: 'primary.main', borderRadius: 0.5, textAlign: 'left', verticalAlign: 'baseline', '&:hover, &:focus-visible': { textDecoration: 'underline' } }}>
          {change.graph}
        </ButtonBase>
      ) : (
        <Box component="span" sx={name}>
          {change.graph}
        </Box>
      )}{' '}
      {changeText(change)}
    </Box>
  );
}

function stateText(change: GraphChange, uncommitted: boolean): string | null {
  if (change.undoneBy !== undefined) return 'Undone';
  if (change.commit) return `Saved in ${change.commit}`;
  return change.commit === undefined && uncommitted ? 'Not saved yet' : null;
}

export function ChangeCard({ change, at, chat }: { change: GraphChange; at: number; chat: boolean }) {
  const changes = useStore((s) => s.server?.graphChanges ?? NO_CHANGES);
  const uncommitted = useStore((s) => s.server?.uncommitted ?? false);
  const saving = useStore((s) => s.saving);
  const toShow = useStore((s) => {
    const there = change.changes.filter((c) => Object.hasOwn(s.graphs, c.graph));
    return there.find((c) => c.added.length + c.changed.length > 0) ?? there[0];
  });
  const root = useRef<HTMLDivElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ text: string; conflict: boolean } | null>(null);
  const together = useMemo(() => undoableTogether(change, changes), [change, changes]);

  const undone = change.undoneBy !== undefined;
  const state = stateText(change, uncommitted);
  const canUndo = !undone && !change.final;
  const all = canUndo && together.length > 1 && (together.at(-1)?.id === change.id || problem?.conflict) ? together.map((c) => c.id) : null;

  const undo = async (ids: string[]) => {
    setBusy(true);
    setProblem(null);
    try {
      // what is still being typed counts as work done since
      useStore.getState().flushPendingEdits();
      await api.undoGraphChanges(ids);
      root.current?.focus({ preventScroll: true }); // the button is about to go
    } catch (e) {
      const conflict = e instanceof ApiRequestError && e.code === 'undo-conflict';
      const why = e instanceof Error ? e.message : String(e);
      setProblem({ conflict, text: conflict && chat ? 'Not undone: something was changed after this' : `Not undone: ${why}` });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Box
      data-testid="timeline-change"
      data-change-id={change.id}
      data-undone={undone || undefined}
      ref={root}
      tabIndex={-1}
      role="group"
      aria-label={change.summary}
      sx={(t) => ({
        flexShrink: 0,
        outline: 'none',
        borderRadius: 1.5,
        border: `1px solid ${t.palette.hlg.border}`,
        boxShadow: `inset 4px 0 0 ${undone ? t.palette.text.disabled : alpha(t.palette.primary.main, 0.75)}`,
        pl: 1.5,
        pr: 1,
        py: 0.75,
        display: 'flex',
        flexDirection: 'column',
        gap: 0.5,
        fontSize: 12,
        color: 'text.secondary',
      })}
    >
      <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.75 }}>
        <Box component="span" aria-hidden sx={{ display: 'flex', pt: '2px', '& svg': { fontSize: 15 } }}>
          {change.undoes ? <UndoOutlined /> : <AccountTreeOutlined />}
        </Box>
        <Typography sx={{ flex: 1, minWidth: 0, fontSize: 'var(--hlg-chat-text, 12.5px)', lineHeight: 1.45, fontWeight: 600, overflowWrap: 'anywhere', color: undone ? 'text.secondary' : 'text.primary' }}>{change.summary}</Typography>
        <Time at={at} />
      </Box>
      {!chat && (
        <Box component="ul" aria-label="Changed graphs" sx={{ m: 0, p: 0, display: 'flex', flexWrap: 'wrap', columnGap: 1.5, rowGap: 0.25 }}>
          {change.changes.map((c) => (
            <GraphLink key={c.graph} change={c} />
          ))}
        </Box>
      )}
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 0.5, rowGap: 0.25, '& .MuiButton-root': { minHeight: 24, minWidth: 0, py: 0, px: 0.75, fontSize: 12 } }}>
        {!undone && toShow && (
          <Button size="small" onClick={() => show(toShow)} sx={{ ml: -0.75 }}>
            Show
          </Button>
        )}
        {canUndo && (
          <Tooltip title={change.undoes ? 'Take this undo back' : 'Take this change back; what was done since stays'} describeChild>
            <Button size="small" aria-disabled={busy || undefined} onClick={() => !busy && void undo([change.id])}>
              Undo
            </Button>
          </Tooltip>
        )}
        {all && (
          <Button size="small" aria-disabled={busy || undefined} onClick={() => !busy && void undo(all)}>
            Undo all {all.length}
          </Button>
        )}
        {state === 'Not saved yet' && (
          <Button size="small" aria-disabled={saving || undefined} onClick={() => !saving && void runCommand('file.save')}>
            Save
          </Button>
        )}
        {state && (
          <Box component="span" data-testid="change-state" sx={{ ml: 'auto', fontSize: 11.5, fontStyle: change.commit && !undone ? 'normal' : 'italic' }}>
            {state}
          </Box>
        )}
      </Box>
      {problem && (
        <Box role="alert" sx={{ color: 'warning.main', fontSize: 12, lineHeight: 1.45 }}>
          {problem.text}
        </Box>
      )}
    </Box>
  );
}
