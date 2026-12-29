/**
 * Compiles panel (spec §7.5): every compile record (newest first) with its state, live progress and
 * duration, summary and actions — preview the build, open it in a new tab, cancel, copy its folder,
 * delete it — plus "Delete old compiles…" (keep the newest N successful builds). A compile whose app is
 * being copied from the previous compile shows "Preparing from <id>…" (spec §5.6). The build the Preview
 * follows is marked (`data-previewing`); while the Preview is off only quietly (`data-preview-off`, its id
 * tooltip says the Preview is off). *(agent compiles)* A compile the agent requested shows the **Agent** chip after
 * its graph name (`compiles/AgentChip.tsx`); a replaced one is a cancelled row whose summary says by which compile.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Box,
  Button,
  IconButton,
  LinearProgress,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Tooltip,
  Typography,
} from '@mui/material';
import { alpha } from '@mui/material/styles';
import DeleteOutlined from '@mui/icons-material/DeleteOutlined';
import DeleteSweepOutlined from '@mui/icons-material/DeleteSweepOutlined';
import OpenInNew from '@mui/icons-material/OpenInNew';
import PlayArrow from '@mui/icons-material/PlayArrow';
import RocketLaunchOutlined from '@mui/icons-material/RocketLaunchOutlined';
import StopCircleOutlined from '@mui/icons-material/StopCircleOutlined';
import VisibilityOutlined from '@mui/icons-material/VisibilityOutlined';
import type { CompileRecord } from '../../shared/types';
import { runCommand } from '../commands/registry';
import { CopyButton } from '../components/CopyButton';
import { timeAgo } from '../components/time';
import { useStore } from '../state/store';
import { useView } from '../state/view';
import { notify, showDialog } from '../state/ui';
import { previewBaseOf } from '../state/selectors';
import { fallbackPreviewBase } from '../api/base';
import { monoFont } from '../theme';
import { AgentChip } from './compiles/AgentChip';
import { CompileStateChip, useNow } from './compiles/CompileStateChip';
import {
  COMPILE_FILTERS,
  COMPILE_STATE_META,
  compileDurationMs,
  compileFolder,
  compilePreviewUrl,
  countByFilter,
  deleteBlockReason,
  filterCompiles,
  formatDuration,
  isActiveCompile,
  isPreparingCompile,
  latestBuildStamp,
  oldCompilesToDelete,
  preparingText,
  progressPercent,
  type CompileFilter,
} from './compiles/model';
import { deleteCompileWithConfirm, deleteOldCompilesWithConfirm } from './compiles/deleteCompiles';
import { COMPILE_FOCUS_MS, consumeCompileFocus, useCompileFocus } from './compiles/focus';
import { showBuildInPreview, usePreviewUi } from './preview/previewState';
import { toastAvoidProps } from '../notifications/toastAvoidDom';
import { mdInlineCode } from '../state/mdText';
import { say } from '../brand';

const EMPTY: CompileRecord[] = [];

async function cancelWithConfirm(rec: CompileRecord) {
  const res = await showDialog({
    title: `Cancel compile ${rec.id}?`,
    markdown: `The agent stops working on graph ${mdInlineCode(rec.graph)} and this compile is marked **cancelled**. Nothing that was already built is lost.`,
    actions: ['Keep going', 'Cancel compile'],
  });
  if (res.action !== 'Cancel compile') return;
  // the compile may have finished while the question was open: don't claim it was cancelled
  const now = useStore.getState().server?.compiles.find((c) => c.id === rec.id);
  if (now && !isActiveCompile(now)) {
    notify(`Compile ${rec.id} already finished (${COMPILE_STATE_META[now.state].label.toLowerCase()}) — nothing to cancel.`, 'info');
    return;
  }
  try {
    await useStore.getState().cancelCompile(rec.id);
    notify(`Compile ${rec.id} cancelled`, 'info');
  } catch (e) {
    const err = e as Error & { hint?: unknown };
    notify(`${err.message || String(e)}${typeof err.hint === 'string' ? `\n${err.hint}` : ''}`, 'error', { title: 'Could not cancel the compile' });
  }
}

function ProgressCell({ rec }: { rec: CompileRecord }) {
  if (isPreparingCompile(rec)) {
    const text = preparingText(rec);
    return (
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
        <LinearProgress aria-label={`Preparing ${rec.id}`} color="warning" sx={{ width: 64, flexShrink: 0, height: 4, borderRadius: 2 }} />
        <Tooltip title={say('halugraph copies the previous compile\'s app (with its node_modules) so the agent only changes what changed. The agent gets this compile right after.')}>
          <Typography variant="body2" noWrap sx={{ minWidth: 0, color: 'text.secondary', fontStyle: 'italic' }}>
            {text}
          </Typography>
        </Tooltip>
      </Box>
    );
  }
  if (rec.state === 'queued') {
    return (
      <Typography variant="body2" sx={{ color: 'text.secondary', fontStyle: 'italic' }} noWrap>
        Waiting for the agent…
      </Typography>
    );
  }
  if (rec.state === 'running') {
    const pct = progressPercent(rec);
    const text = rec.progress?.text || 'Compiling…';
    return (
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
        <LinearProgress
          variant={pct === null ? 'indeterminate' : 'determinate'}
          {...(pct === null ? {} : { value: pct })}
          aria-label={`Progress of ${rec.id}`}
          sx={{ width: 64, flexShrink: 0, height: 4, borderRadius: 2 }}
        />
        <Tooltip title={text}>
          <Typography variant="body2" noWrap sx={{ minWidth: 0 }}>
            {text}
          </Typography>
        </Tooltip>
        {pct !== null && (
          <Typography variant="body2" sx={{ color: 'text.secondary', fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>
            {pct}%
          </Typography>
        )}
      </Box>
    );
  }
  if (!rec.summary) return <Typography variant="body2" sx={{ color: 'text.disabled' }}>—</Typography>;
  return (
    <Tooltip title={rec.summary}>
      <Typography variant="body2" noWrap sx={{ color: rec.state === 'failed' ? 'error.main' : 'text.primary' }}>
        {rec.summary}
      </Typography>
    </Tooltip>
  );
}

function CompileRow({
  rec,
  now,
  root,
  platform,
  previewBase,
  previewing,
  previewOff,
  focused,
  deleteBlocked,
}: {
  rec: CompileRecord;
  now: number;
  root: string | undefined;
  platform: string | undefined;
  previewBase: string;
  /** The build the Preview panel follows. */
  previewing: boolean;
  /** The Preview is turned off: it follows this build, but nothing runs there. */
  previewOff: boolean;
  focused: boolean;
  /** Why "Delete compile" is unavailable, or null. */
  deleteBlocked: string | null;
}) {
  const url = compilePreviewUrl(rec, previewBase);
  const ms = compileDurationMs(rec, now);
  const folder = compileFolder(root, rec.id, platform);
  const active = isActiveCompile(rec);
  return (
    <TableRow
      hover
      data-testid={`compile-row-${rec.id}`}
      data-compile-id={rec.id}
      data-previewing={previewing ? 'true' : 'false'}
      data-preview-off={previewing && previewOff ? 'true' : undefined}
      data-focused={focused ? 'true' : 'false'}
      onDoubleClick={() => url && showBuildInPreview(rec.id)}
      sx={(t) => ({
        transition: 'background-color 400ms',
        // the Preview is off: a quiet marker only (the build it would show — nothing is shown there)
        ...(previewing && !previewOff ? { boxShadow: `inset 2px 0 0 ${t.palette.primary.main}`, bgcolor: alpha(t.palette.primary.main, 0.06) } : {}),
        ...(previewing && previewOff ? { boxShadow: `inset 2px 0 0 ${t.palette.text.disabled}` } : {}),
        // asked for from another panel (a problem's compile chip, the Welcome page): flash it
        ...(focused ? { bgcolor: `${alpha(t.palette.warning.main, t.palette.mode === 'dark' ? 0.18 : 0.14)} !important` } : {}),
        '& .row-actions': { opacity: 0.55, transition: 'opacity 120ms' },
        '&:hover .row-actions, &:focus-within .row-actions': { opacity: 1 },
      })}
    >
      <TableCell sx={{ width: 104 }}>
        <CompileStateChip state={rec.state} />
      </TableCell>
      <TableCell sx={{ fontFamily: monoFont, fontSize: 12, whiteSpace: 'nowrap' }}>
        <Tooltip title={previewing ? (previewOff ? "The Preview's build (the Preview is off)" : 'Shown in the Preview panel') : ''}>
          <span>{rec.id}</span>
        </Tooltip>
      </TableCell>
      <TableCell className="col-graph" sx={{ maxWidth: 220 }}>
        {/* (agent compiles) the Agent chip of a compile the agent requested, after the name */}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
          <Typography variant="body2" noWrap sx={{ minWidth: 0 }}>
            {rec.graph}
          </Typography>
          <AgentChip rec={rec} />
        </Box>
      </TableCell>
      <TableCell sx={{ maxWidth: 0, width: '100%' }}>
        <ProgressCell rec={rec} />
      </TableCell>
      <TableCell className="col-started" sx={{ whiteSpace: 'nowrap', color: 'text.secondary' }}>
        <Tooltip title={new Date(rec.requestedAt).toLocaleString()}>
          <span>{timeAgo(rec.requestedAt, now)}</span>
        </Tooltip>
      </TableCell>
      <TableCell sx={{ whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums', color: active ? 'text.primary' : 'text.secondary' }}>
        {ms === null ? '—' : formatDuration(ms)}
      </TableCell>
      <TableCell sx={{ whiteSpace: 'nowrap', textAlign: 'right', pr: '6px !important' }}>
        {/* toasts keep clear of these buttons (a "Compiled" toast lands right when you want Preview) */}
        <Box className="row-actions" {...toastAvoidProps} sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.25 }}>
          <Tooltip title={url ? 'Preview this build' : 'Only succeeded builds can be previewed'}>
            <span>
              <IconButton aria-label={`Preview build ${rec.id}`} disabled={!url} onClick={() => showBuildInPreview(rec.id)}>
                <VisibilityOutlined sx={{ fontSize: 16 }} />
              </IconButton>
            </span>
          </Tooltip>
          {url && (
            <Tooltip title={`Open ${url}`}>
              <IconButton aria-label={`Open build ${rec.id} in a new tab`} onClick={() => window.open(url, '_blank', 'noopener')}>
                <OpenInNew sx={{ fontSize: 16 }} />
              </IconButton>
            </Tooltip>
          )}
          {active && (
            <Tooltip title="Cancel this compile">
              <IconButton aria-label={`Cancel compile ${rec.id}`} onClick={() => void cancelWithConfirm(rec)} sx={{ '&:hover': { color: 'error.main' } }}>
                <StopCircleOutlined sx={{ fontSize: 16 }} />
              </IconButton>
            </Tooltip>
          )}
          <CopyButton text={folder} label={`folder path of ${rec.id}`} tooltip={`Copy folder path: ${folder}`} size={15} />
          {!active && (
            <Tooltip title={deleteBlocked ?? 'Delete compile (its folder and build)'}>
              <span>
                <IconButton aria-label={`Delete compile ${rec.id}`} disabled={deleteBlocked !== null} onClick={() => void deleteCompileWithConfirm(rec)} sx={{ '&:hover': { color: 'error.main' } }}>
                  <DeleteOutlined sx={{ fontSize: 16 }} />
                </IconButton>
              </span>
            </Tooltip>
          )}
        </Box>
      </TableCell>
    </TableRow>
  );
}

function EmptyState({ filter, onShowAll }: { filter: CompileFilter; onShowAll: () => void }) {
  const phone = useView((s) => s.form === 'phone');
  if (filter !== 'all') {
    const label = COMPILE_FILTERS.find((f) => f.id === filter)?.label.toLowerCase() ?? filter;
    return (
      <Box sx={{ p: 3, textAlign: 'center', color: 'text.secondary' }}>
        <Typography variant="body2">No {label} compiles</Typography>
        <Button onClick={onShowAll} sx={{ mt: 1 }}>
          Show all
        </Button>
      </Box>
    );
  }
  return (
    <Box data-testid="compiles-empty" sx={{ height: '100%', display: 'grid', placeItems: 'center', p: 2 }}>
      <Box sx={{ textAlign: 'center', maxWidth: 380 }}>
        <RocketLaunchOutlined sx={{ fontSize: 32, color: 'text.disabled', mb: 0.5 }} />
        <Typography variant="subtitle1">No compiles yet</Typography>
        <Typography variant="body2" sx={{ color: 'text.secondary', mt: 0.5, mb: 1.5 }}>
          Press <b>{phone ? 'Compile' : 'F5'}</b> to turn the main graph into an app. Each compile gets its own folder in <code>agents/compiles/</code> and shows up here.
        </Typography>
        <Button variant="contained" startIcon={<PlayArrow />} onClick={() => void runCommand('run.compile')}>
          Compile
        </Button>
      </Box>
    </Box>
  );
}

export function CompilesPanel() {
  const compiles = useStore((s) => s.server?.compiles ?? EMPTY);
  const root = useStore((s) => s.server?.project.root);
  const platform = useStore((s) => s.server?.project.platform);
  const previewBase = useStore((s) => previewBaseOf(s.server) ?? fallbackPreviewBase());
  const previewBuild = usePreviewUi((s) => s.build);
  const previewOff = usePreviewUi((s) => !s.enabled);
  const [filter, setFilter] = useState<CompileFilter>('all');
  const rootRef = useRef<HTMLDivElement | null>(null);

  // another panel asked to see a compile: make sure the filter shows it, scroll to it, flash it
  const focusRequest = useCompileFocus((s) => (s.pending ? s.id : null));
  const focusSeq = useCompileFocus((s) => s.seq);
  const [flash, setFlash] = useState<{ id: string; seq: number } | null>(null);
  useEffect(() => {
    if (!focusRequest) return;
    consumeCompileFocus();
    setFilter((f) => (filterCompiles(compiles.filter((c) => c.id === focusRequest), f).length > 0 ? f : 'all'));
    setFlash({ id: focusRequest, seq: focusSeq });
  }, [focusRequest, focusSeq, compiles]);
  useEffect(() => {
    if (!flash) return;
    const row = Array.from(rootRef.current?.querySelectorAll<HTMLElement>('[data-compile-id]') ?? []).find((el) => el.dataset.compileId === flash.id);
    row?.scrollIntoView?.({ block: 'nearest' });
    const t = setTimeout(() => setFlash(null), COMPILE_FOCUS_MS);
    return () => clearTimeout(t);
  }, [flash]);
  const anyActive = compiles.some(isActiveCompile);
  const now = useNow(true, anyActive ? 1000 : 30_000);
  const counts = useMemo(() => countByFilter(compiles), [compiles]);
  // the build the Preview panel shows: a pinned one, or the one currently served as "latest"
  const latestId = useMemo(() => latestBuildStamp(compiles).split('@')[0], [compiles]);
  const shownId = previewBuild === 'latest' ? latestId : previewBuild;
  const shown = useMemo(() => filterCompiles(compiles, filter), [compiles, filter]);
  const deletableOld = useMemo(() => oldCompilesToDelete(compiles).length, [compiles]);

  return (
    <Box
      ref={rootRef}
      data-tour="compiles"
      sx={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        containerType: 'inline-size',
        '@container (max-width: 720px)': { '& .col-started': { display: 'none' } },
        '@container (max-width: 560px)': { '& .col-graph, & .label-long': { display: 'none' } },
      }}
    >
      <Box
        sx={(t) => ({
          display: 'flex',
          alignItems: 'center',
          gap: 0.5,
          px: 1,
          minHeight: 32,
          borderBottom: `1px solid ${t.palette.hlg.border}`,
          flexShrink: 0,
          overflowX: 'auto',
        })}
      >
        <Box role="group" aria-label="Filter compiles by state" sx={{ display: 'flex', gap: 0.5 }}>
          {COMPILE_FILTERS.map((f) => {
            const on = filter === f.id;
            return (
              <Button
                key={f.id}
                aria-pressed={on}
                onClick={() => setFilter(f.id)}
                sx={(t) => ({
                  minHeight: 22,
                  py: 0,
                  px: 1,
                  fontSize: 12,
                  color: on ? 'text.primary' : 'text.secondary',
                  bgcolor: on ? alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.25 : 0.12) : 'transparent',
                  '&:hover': { bgcolor: on ? alpha(t.palette.primary.main, 0.3) : t.palette.hlg.hover },
                })}
              >
                {f.label}{' '}
                <Box component="span" sx={{ ml: 0.5, opacity: 0.7, fontVariantNumeric: 'tabular-nums' }}>
                  {counts[f.id]}
                </Box>
              </Button>
            );
          })}
        </Box>
        <Box sx={{ flex: 1 }} />
        {compiles.length > 0 && (
          <Tooltip title={deletableOld > 0 ? `Delete old compiles — keeps the newest successful builds (${deletableOld} would go with the default of 5)` : 'Nothing to delete: only recent successful builds and active compiles are left'}>
            <span>
              <Button
                size="small"
                aria-label="Delete old compiles…"
                startIcon={<DeleteSweepOutlined sx={{ fontSize: '16px !important' }} />}
                disabled={deletableOld === 0}
                onClick={() => void deleteOldCompilesWithConfirm()}
                sx={{ flexShrink: 0, color: 'text.secondary' }}
              >
                {/* one flex item: separate items would swallow the space ("Delete oldcompiles…") */}
                <span>
                  Delete old
                  <Box component="span" className="label-long">
                    {' compiles'}
                  </Box>
                  …
                </span>
              </Button>
            </span>
          </Tooltip>
        )}
        <Tooltip title="Save and compile the main graph (F5)">
          <Button size="small" startIcon={<PlayArrow sx={{ fontSize: '16px !important' }} />} onClick={() => void runCommand('run.compile')} sx={{ flexShrink: 0 }}>
            Compile
          </Button>
        </Tooltip>
      </Box>

      <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        {compiles.length === 0 ? (
          <EmptyState filter="all" onShowAll={() => setFilter('all')} />
        ) : shown.length === 0 ? (
          <EmptyState filter={filter} onShowAll={() => setFilter('all')} />
        ) : (
          <TableContainer>
            <Table
              size="small"
              stickyHeader
              aria-label="Compiles"
              sx={(t) => ({
                '& th, & td': { borderColor: t.palette.hlg.border, py: 0.25, px: 1, fontSize: 12, height: 30 },
                '& th': { bgcolor: t.palette.hlg.sidebar, color: 'text.secondary', fontWeight: 600, fontSize: 11, textTransform: 'uppercase', letterSpacing: '0.04em', height: 26 },
              })}
            >
              <TableHead>
                <TableRow>
                  <TableCell>State</TableCell>
                  <TableCell>Build</TableCell>
                  <TableCell className="col-graph">Graph</TableCell>
                  <TableCell>Progress · summary</TableCell>
                  <TableCell className="col-started">Started</TableCell>
                  <TableCell>Duration</TableCell>
                  <TableCell sx={{ textAlign: 'right' }}>
                    <Box component="span" sx={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}>
                      Actions
                    </Box>
                  </TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {shown.map((rec) => (
                  <CompileRow
                    key={rec.id}
                    rec={rec}
                    now={now}
                    root={root}
                    platform={platform}
                    previewBase={previewBase}
                    previewing={shownId !== '' && shownId === rec.id}
                    previewOff={previewOff}
                    focused={flash?.id === rec.id}
                    deleteBlocked={deleteBlockReason(rec, compiles)}
                  />
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        )}
      </Box>
    </Box>
  );
}
