/**
 * A **compile card** of the Agent timeline (spec §7.5 "compile updates"): one compile's lines grouped under a
 * header. **Collapsed** (the default) it is compact: the graph, the state chip and the duration on one line; live, the
 * bar and the newest agent update on one line (`data-latest`, `aria-current="step"`) — queued: *Waiting for the
 * agent…*, or *Preparing — copying the app of <prev>…* with a bar while halugraph still prepares it —; ended, its
 * outcome (`compile-outcome`), and the problems of a failed one. The title with its arrow is the button that expands it:
 * the id, *(agent compiles)* the **Agent** chip, the start time, **Show in Compiles**, the progress text and every
 * line of the compile. The card root is a named `role="group"` with `aria-live="off"`, so nothing inside it is
 * read out by the polite timeline (`CompileUpdatesAnnouncer` speaks updates, throttled); the ticking duration is
 * hidden from screen readers. The view model is `compileGroup.ts`.
 *
 * *(background tasks, spec §6.6)* While an open task builds the compile, a chip says **Background** (expanded), or **Needs
 * an answer** while the task is blocked (`compile-task`): then the header has it and the question is not cut to one line.
 *
 * *(chat first)* Collapsed and expanded, a card has **Cancel compile** while its compile is queued or running (at once, as
 * in the toast), and **Open the app** once it succeeded.
 *
 * Also home of `Time`, the timeline's HH:MM `<time>` (shared with `AgentTimeline`), and of `UpdateRow` (shared with `TaskCard`).
 */
import { useId } from 'react';
import { Box, Button, ButtonBase, IconButton, LinearProgress, Tooltip, Typography } from '@mui/material';
import { alpha, type Theme } from '@mui/material/styles';
import BlockOutlined from '@mui/icons-material/BlockOutlined';
import ChevronRight from '@mui/icons-material/ChevronRight';
import CheckCircleOutlined from '@mui/icons-material/CheckCircleOutlined';
import DeleteOutlined from '@mui/icons-material/DeleteOutlined';
import DnsOutlined from '@mui/icons-material/DnsOutlined';
import ErrorOutlined from '@mui/icons-material/ErrorOutlined';
import HelpOutlined from '@mui/icons-material/HelpOutlined';
import MoveDownOutlined from '@mui/icons-material/MoveDownOutlined';
import PlayCircleOutlined from '@mui/icons-material/PlayCircleOutlined';
import ReadMoreOutlined from '@mui/icons-material/ReadMoreOutlined';
import ReportProblemOutlined from '@mui/icons-material/ReportProblemOutlined';
import type { AgentTask, LogLevel } from '../../../shared/types';
import { cancelAgentCompile } from '../../commands/agentCompiles';
import { workbench } from '../../state/workbench';
import { monoFont } from '../../theme';
import { AgentChip } from '../compiles/AgentChip';
import { CompileStateChip, useNow } from '../compiles/CompileStateChip';
import { showCompile } from '../compiles/focus';
import { COMPILE_STATE_META, formatDuration } from '../compiles/model';
import { showBuildInPreview } from '../preview/previewState';
import { compileGroupView, problemsLabel, WAITING_TEXT, type CompileOutcome, type CompileRow } from './compileGroup';
import { setCompileGroupExpanded, useCompileGroups } from './compileGroupState';
import type { CompileItem } from './timeline';

function clock(at: number): string {
  if (!Number.isFinite(at)) return '';
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** HH:MM as a `<time>` with the full date and time as its tooltip (nothing for an unknown time). `day`: the day above it, unless today. */
export function Time({ at, testId, day }: { at: number; testId?: string; day?: boolean }) {
  const text = clock(at);
  if (!text) return null;
  const date = new Date(at);
  const shownDay = day && date.toDateString() !== new Date().toDateString() ? date.toLocaleDateString([], { day: 'numeric', month: 'short' }) : null;
  return (
    <Box
      component="time"
      data-testid={testId}
      dateTime={new Date(at).toISOString()}
      title={new Date(at).toLocaleString()}
      sx={{ fontSize: 10.5, color: 'text.disabled', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}
    >
      {shownDay && (
        <Box component="span" sx={{ display: 'block' }}>
          {shownDay}{' '}
        </Box>
      )}
      {text}
    </Box>
  );
}

/** The timeline's text colour of a log level (undefined: the normal text colour). */
export function levelColor(level: LogLevel): string | undefined {
  if (level === 'error') return 'error.main';
  if (level === 'warning') return 'warning.main';
  if (level === 'debug') return 'text.secondary';
  return undefined;
}

/** The accent of a card: its state's colour (Compiles panel), muted for cancelled / deleted. */
function accentOf(t: Theme, state: string): string {
  const color = state in COMPILE_STATE_META ? COMPILE_STATE_META[state as keyof typeof COMPILE_STATE_META].color : 'default';
  return color === 'default' ? t.palette.text.disabled : t.palette[color].main;
}

/** *(background tasks)* The chip of a compile a background task builds; focusable, so the keyboard reaches its tooltip. */
function TaskChip({ task }: { task: AgentTask }) {
  const blocked = task.state === 'blocked';
  const Icon = blocked ? HelpOutlined : MoveDownOutlined;
  return (
    <Tooltip describeChild title={`${task.title} · ${task.kind}`}>
      <Box
        component="span"
        data-testid="compile-task"
        data-state={task.state}
        tabIndex={0}
        sx={(t) => {
          const c = blocked ? t.palette.warning : t.palette.info;
          const dark = t.palette.mode === 'dark';
          return {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 0.375,
            flexShrink: 0,
            height: 18,
            pl: 0.5,
            pr: 0.75,
            borderRadius: 9,
            fontSize: 11,
            fontWeight: 600,
            lineHeight: 1,
            whiteSpace: 'nowrap',
            color: dark ? c.main : c.dark,
            bgcolor: alpha(c.main, dark ? 0.14 : 0.1),
            border: `1px solid ${alpha(c.main, dark ? 0.35 : 0.3)}`,
            cursor: 'default',
            '&:focus-visible': { outline: `2px solid ${c.main}`, outlineOffset: 1 },
          };
        }}
      >
        <Icon aria-hidden="true" sx={{ fontSize: 12 }} />
        {blocked ? 'Needs an answer' : 'Background'}
      </Box>
    </Tooltip>
  );
}

/** One agent update: its time, then the text (clamped to `lines` lines while the card is collapsed). */
export function UpdateRow({ r, latest, clamp, lines = 4, testId = 'compile-update' }: { r: CompileRow; latest: boolean; clamp: boolean; lines?: number; testId?: string }) {
  const warn = r.level === 'error' || r.level === 'warning';
  return (
    <Box
      component="li"
      data-testid={testId}
      data-level={r.level}
      data-latest={latest ? 'true' : undefined}
      aria-current={latest ? 'step' : undefined}
      sx={(t) => ({
        listStyle: 'none',
        position: 'relative',
        display: 'flex',
        alignItems: 'baseline',
        gap: 0.75,
        pl: 1.25,
        py: 0.25,
        borderLeft: `2px solid ${latest ? t.palette.primary.main : warn ? t.palette[r.level === 'error' ? 'error' : 'warning'].main : t.palette.hlg.border}`,
        ...(latest ? { bgcolor: alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.1 : 0.06), borderTopRightRadius: 4, borderBottomRightRadius: 4 } : {}),
      })}
    >
      {latest && (
        <Box
          aria-hidden="true"
          sx={{
            position: 'absolute',
            left: -5,
            top: 9,
            width: 8,
            height: 8,
            borderRadius: '50%',
            bgcolor: 'primary.main',
            boxShadow: (t) => `0 0 0 2px ${t.palette.hlg.sidebar}`,
            animation: 'hlg-update-pulse 1.8s ease-in-out infinite',
            '@keyframes hlg-update-pulse': { '0%, 100%': { opacity: 1 }, '50%': { opacity: 0.35 } },
            '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
          }}
        />
      )}
      <Time at={r.at} />
      <Box
        data-clamped={clamp ? 'true' : 'false'}
        title={clamp && r.text.length > 60 * lines ? r.text : undefined}
        sx={{
          minWidth: 0,
          flex: 1,
          fontSize: r.level === 'debug' ? 11.5 : 12.5,
          lineHeight: 1.45,
          whiteSpace: 'pre-wrap',
          overflowWrap: 'anywhere',
          color: levelColor(r.level) ?? (latest ? 'text.primary' : 'text.secondary'),
          fontWeight: latest ? 500 : 400,
          ...(clamp ? { display: '-webkit-box', WebkitLineClamp: lines, WebkitBoxOrient: 'vertical', overflow: 'hidden' } : {}),
        }}
      >
        {r.text}
      </Box>
    </Box>
  );
}

/** A server line of the compile (expanded only): muted, centred on the card's text column. */
function SystemRow({ r }: { r: CompileRow }) {
  return (
    <Box
      component="li"
      data-testid="compile-system"
      data-level={r.level}
      sx={{ listStyle: 'none', display: 'flex', alignItems: 'baseline', gap: 0.75, pl: 1.25, py: 0.125, borderLeft: '2px solid transparent', color: r.level === 'error' ? 'error.main' : r.level === 'warning' ? 'warning.main' : 'text.secondary' }}
    >
      <Time at={r.at} />
      <DnsOutlined sx={{ fontSize: 11, opacity: 0.7, alignSelf: 'center' }} />
      <Typography variant="caption" sx={{ minWidth: 0, flex: 1, overflowWrap: 'anywhere', fontSize: 11.5 }}>
        {r.text}
      </Typography>
    </Box>
  );
}

const OUTCOME_ICON = { succeeded: CheckCircleOutlined, failed: ErrorOutlined, cancelled: BlockOutlined, deleted: DeleteOutlined } as const;
const OUTCOME_COLOR = { succeeded: 'success.main', failed: 'error.main', cancelled: 'text.secondary', deleted: 'text.secondary' } as const;

/** `cancelledSummary`: *(agent compiles)* a cancelled record's summary — a replaced compile says by which one (§5.6). */
function Outcome({ outcome, cancelledSummary, clamp }: { outcome: CompileOutcome; cancelledSummary?: string; clamp: boolean }) {
  const Icon = OUTCOME_ICON[outcome.kind];
  const summary = 'summary' in outcome ? outcome.summary : outcome.kind === 'cancelled' ? cancelledSummary : undefined;
  return (
    <Box data-testid="compile-outcome" data-kind={outcome.kind} sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.75, color: OUTCOME_COLOR[outcome.kind], fontSize: 12.5, lineHeight: 1.45 }}>
      <Icon sx={{ fontSize: 15, mt: '1px', flexShrink: 0 }} />
      <Box sx={{ minWidth: 0, overflowWrap: 'anywhere', ...(clamp ? { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' } : {}) }}>
        <Box component="span" sx={{ fontWeight: 600 }}>
          {outcome.head}
        </Box>
        {summary ? ` — ${summary}` : null}
      </Box>
    </Box>
  );
}

export function CompileCard({ item, problems }: { item: CompileItem; problems: number }) {
  const now = useNow(item.record?.state === 'running', 1000);
  const v = compileGroupView(item, { now, problems });
  const open = useCompileGroups((s) => s.expanded[item.compileId] === true);
  const rowsId = `${useId()}-rows`;
  const problemsText = problemsLabel(v.problems);
  const blocked = item.task?.state === 'blocked';
  const built = item.record?.state === 'succeeded';
  // collapsed: one line — the newest update; of a failed compile only when its summary does not say why
  const shown: CompileRow[] = open ? v.rows : v.live ? v.latest.slice(-1) : v.lastUpdate && !item.record?.summary ? [v.lastUpdate] : [];
  const progressText = open || shown.length === 0 ? v.progress?.text : undefined;

  return (
    <Box
      data-testid="timeline-compile"
      data-compile-id={v.compileId}
      data-state={v.state}
      data-live={v.live ? 'true' : undefined}
      role="group"
      aria-label={v.ariaLabel}
      aria-live="off"
      sx={(t) => {
        const accent = accentOf(t, v.state);
        const dark = t.palette.mode === 'dark';
        return {
          flexShrink: 0,
          borderRadius: 1.5,
          border: `1px solid ${v.live ? alpha(accent, dark ? 0.7 : 0.6) : t.palette.hlg.border}`,
          boxShadow: `inset 4px 0 0 ${v.live ? accent : alpha(accent, 0.7)}`,
          bgcolor: v.live ? alpha(accent, dark ? 0.16 : 0.1) : dark ? alpha(t.palette.common.white, 0.025) : alpha(t.palette.common.black, 0.015),
          pl: 1.5,
          pr: 1,
          py: 0.75,
          display: 'flex',
          flexDirection: 'column',
          gap: 0.625,
          minWidth: 0,
        };
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
        <ButtonBase
          aria-expanded={open}
          aria-controls={rowsId}
          aria-label={`${open ? 'Show fewer' : `Show details (${v.detailsCount})`} — ${v.title}`}
          title={v.title}
          onClick={() => setCompileGroupExpanded(item.compileId, !open)}
          sx={{ flex: 1, minWidth: 0, justifyContent: 'flex-start', gap: 0.5, ml: -0.75, py: 0.25, borderRadius: 1, textAlign: 'left', '&:hover': { bgcolor: 'action.hover' }, '&.Mui-focusVisible': { outline: (t) => `2px solid ${t.palette.primary.main}` } }}
        >
          <ChevronRight aria-hidden="true" sx={{ fontSize: 18, flexShrink: 0, transform: open ? 'rotate(90deg)' : 'none', transition: 'transform 120ms', '@media (prefers-reduced-motion: reduce)': { transition: 'none' } }} />
          <Typography component="span" noWrap sx={{ fontSize: 13, fontWeight: 700, color: 'text.primary', minWidth: 0 }}>
            {v.title}
          </Typography>
        </ButtonBase>
        {item.task && blocked ? (
          <TaskChip task={item.task} />
        ) : v.state === 'deleted' ? (
          <Box component="span" sx={(t) => ({ height: 20, px: 1, display: 'inline-flex', alignItems: 'center', borderRadius: 10, fontSize: 11.5, fontWeight: 600, color: 'text.secondary', border: `1px solid ${t.palette.hlg.border}` })}>
            Deleted
          </Box>
        ) : (
          <CompileStateChip state={v.state} />
        )}
        {v.durationMs !== null && (
          <Box component="span" data-testid="compile-duration" aria-hidden="true" sx={{ fontSize: 11, color: 'text.secondary', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
            {formatDuration(v.durationMs)}
          </Box>
        )}
      </Box>

      {open && (
        <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 0.75, rowGap: 0.25, minWidth: 0 }}>
          <Tooltip title={`Compile id — its folder is agents/compiles/${v.compileId}`}>
            <Box component="code" data-testid="compile-id" sx={{ fontFamily: monoFont, fontSize: 10.5, color: 'text.secondary' }}>
              {v.compileId}
            </Box>
          </Tooltip>
          {item.record && <AgentChip rec={item.record} />}
          {item.task && !blocked && <TaskChip task={item.task} />}
          <Time at={v.startedAt} testId="compile-started" />
          {v.state !== 'deleted' && (
            <Tooltip title="Show in Compiles">
              <IconButton size="small" aria-label="Show in Compiles" onClick={() => showCompile(v.compileId)} sx={{ p: 0.25, my: -0.25 }}>
                <ReadMoreOutlined sx={{ fontSize: 15 }} />
              </IconButton>
            </Tooltip>
          )}
        </Box>
      )}

      {v.waiting && (
        <Typography variant="body2" sx={{ fontSize: 12, color: 'text.secondary', fontStyle: 'italic' }}>
          {WAITING_TEXT}
        </Typography>
      )}
      {v.preparing && (
        <Box data-testid="compile-preparing" sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
          <Typography variant="body2" noWrap title={v.preparing} sx={{ fontSize: 12, color: 'text.secondary', fontStyle: 'italic', minWidth: 0, flexShrink: 1 }}>
            {v.preparing}
          </Typography>
          <LinearProgress aria-label={`Preparing ${v.compileId}`} color="warning" sx={{ flex: 1, minWidth: 48, height: 3, borderRadius: 2 }} />
        </Box>
      )}
      {v.progress && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
          {progressText !== undefined && (
            <Typography variant="body2" noWrap title={progressText} sx={{ fontSize: 12, color: 'text.secondary', minWidth: 0, flexShrink: 1 }}>
              {progressText}
            </Typography>
          )}
          <LinearProgress
            variant={v.progress.value === null ? 'indeterminate' : 'determinate'}
            {...(v.progress.value === null ? {} : { value: v.progress.value })}
            aria-label={`Progress of ${v.compileId}`}
            sx={{ flex: 1, minWidth: 48, height: 5, borderRadius: 3 }}
          />
          {v.progress.value !== null && (
            <Typography variant="caption" sx={{ color: 'text.secondary', fontVariantNumeric: 'tabular-nums', fontSize: 11, fontWeight: 600 }}>
              {v.progress.value}%
            </Typography>
          )}
        </Box>
      )}
      {v.outcome && <Outcome clamp={!open} outcome={v.outcome} {...(item.record?.summary ? { cancelledSummary: item.record.summary } : {})} />}

      <Box component="ul" id={rowsId} aria-label="Compile updates" sx={{ m: 0, p: 0, display: shown.length ? 'flex' : 'none', flexDirection: 'column', gap: 0.25 }}>
        {shown.map((r) =>
          r.kind === 'update' ? <UpdateRow key={r.id} r={r} latest={v.live && r.id === v.latestId} clamp={!open} lines={blocked ? 12 : 1} /> : <SystemRow key={r.id} r={r} />,
        )}
      </Box>

      {(v.live || built) && (
        <Box sx={{ display: 'flex' }}>
          {v.live ? (
            <Button size="small" onClick={() => void cancelAgentCompile(item.compileId)} sx={{ minHeight: 24, py: 0, ml: -0.5, fontSize: 12, color: 'text.secondary' }}>
              Cancel compile
            </Button>
          ) : (
            <Button size="small" variant="outlined" startIcon={<PlayCircleOutlined sx={{ fontSize: '15px !important' }} />} onClick={() => showBuildInPreview(item.compileId)} sx={{ minHeight: 24, py: 0, fontSize: 12 }}>
              Open the app
            </Button>
          )}
        </Box>
      )}
      {problemsText && (
        <Box sx={{ display: 'flex', ml: -0.75, '& .MuiButton-root': { minHeight: 22, py: 0, fontSize: 12 } }}>
          <Button size="small" color="error" startIcon={<ReportProblemOutlined sx={{ fontSize: '14px !important' }} />} onClick={() => workbench.showPanel('problems')}>
            {problemsText}
          </Button>
        </Box>
      )}
    </Box>
  );
}
