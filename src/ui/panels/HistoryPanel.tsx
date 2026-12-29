/**
 * History panel (spec §7.5): the project's git log (every Save is a commit). Refreshes on mount,
 * after every save (`saved` event), when the server's HEAD moves to a commit it does not list, and on
 * demand. Commits are grouped by day (a heading + a list per day) on a timeline: subject (full message
 * on hover), short sha (click = copy the full id), author, relative time. *(M7, spec §13.8)* The commit of the
 * last push carries a PUSHED mark (`GitRemoteInfo.lastPush`, `git/state.ts`).
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Box, CircularProgress, IconButton, Tooltip, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import CommitRounded from '@mui/icons-material/CommitRounded';
import FlagRounded from '@mui/icons-material/FlagRounded';
import RefreshRounded from '@mui/icons-material/RefreshRounded';
import SaveRounded from '@mui/icons-material/SaveRounded';
import type { CommitInfo } from '../../shared/types';
import { timeAgo } from '../components/time';
import { onUiEvent } from '../state/events';
import { useStore } from '../state/store';
import { notify } from '../state/ui';
import { monoFont } from '../theme';
import { copyToClipboard } from './explorer/clipboard';
import { commitSubject } from '../../shared/siteNames';
import { BRAND } from '../brand';
import { authorHue, commitKind, dayLabel, groupByDay, initials, splitMessage } from './history/format';
import { useGit } from '../git/state';
import { pushTarget } from '../git/model';

/** Relative times are re-rendered this often. */
const TICK_MS = 30_000;
const HISTORY_LIMIT = 50;
/** Height of the sticky day headings (8px top padding + 18px line + 2px bottom padding). */
const DAY_HEADING_HEIGHT = 28;

const KIND_ICON = { save: SaveRounded, init: FlagRounded, other: CommitRounded };

function isHead(c: CommitInfo, head: string | null): boolean {
  return !!head && (c.sha === head || c.short === head || c.sha.startsWith(head));
}

/** *(M7)* The PUSHED mark's accessible name: where and when. */
function pushedLabel(where: string, at: string, now: number): string {
  const t = Date.parse(at);
  return `Last pushed to ${where}${Number.isNaN(t) ? '' : `, ${timeAgo(at, now)}`}`;
}

function CommitRow({ commit, head, now, last, pushed }: { commit: CommitInfo; head: boolean; now: number; last: boolean; pushed: string | null }) {
  const [written, body] = splitMessage(commit.message);
  // *(brands)* a commit of ours, and the author it has when the user gave none, under the site's name
  const subject = commitSubject(BRAND.names, written);
  const author = commit.author === 'halugraph' ? BRAND.name : commit.author;
  const Icon = KIND_ICON[commitKind(commit.message)];
  const date = Date.parse(commit.date);
  const copy = async () => {
    const ok = await copyToClipboard(commit.sha);
    notify(ok ? `Copied commit ${commit.short}` : 'Could not copy to the clipboard', ok ? 'info' : 'warning');
  };
  return (
    <Box
      role="listitem"
      data-sha={commit.sha}
      aria-label={`${subject}, ${commit.short}, ${author}, ${timeAgo(commit.date, now)}`}
      sx={{ display: 'flex', gap: 1, px: 1.25, '&:hover': { bgcolor: 'hlg.hover' } }}
    >
      {/* timeline */}
      <Box aria-hidden sx={{ position: 'relative', width: 18, flexShrink: 0, display: 'flex', justifyContent: 'center' }}>
        {!last && (
          <Box data-timeline-line sx={(t) => ({ position: 'absolute', top: 14, bottom: -14, left: '50%', width: '2px', ml: '-1px', bgcolor: alpha(t.palette.text.secondary, 0.25) })} />
        )}
        <Box
          sx={(t) => ({
            position: 'relative',
            mt: '5px',
            width: 18,
            height: 18,
            borderRadius: '50%',
            display: 'grid',
            placeItems: 'center',
            bgcolor: head ? t.palette.primary.main : t.palette.hlg.sidebar,
            color: head ? t.palette.primary.contrastText : t.palette.text.secondary,
            border: `2px solid ${head ? t.palette.primary.main : alpha(t.palette.text.secondary, 0.45)}`,
          })}
        >
          <Icon sx={{ fontSize: 11 }} />
        </Box>
      </Box>
      <Box sx={{ minWidth: 0, flex: 1, py: 0.625 }}>
        <Tooltip title={body ? <Box sx={{ whiteSpace: 'pre-wrap' }}>{`${subject}\n\n${body}`}</Box> : ''} placement="bottom-start" enterDelay={500}>
          <Typography sx={{ fontSize: 13, lineHeight: 1.4, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {subject}
            {body && (
              <Box component="span" sx={{ ml: 0.75, color: 'text.secondary' }}>
                …
              </Box>
            )}
          </Typography>
        </Tooltip>
        <Box sx={{ mt: 0.25, display: 'flex', alignItems: 'center', gap: 0.75, fontSize: 11.5, color: 'text.secondary', minWidth: 0 }}>
          <Tooltip title="Copy the full commit id">
            <Box
              component="button"
              onClick={() => void copy()}
              aria-label={`Copy commit id ${commit.short}`}
              sx={(t) => ({
                fontFamily: monoFont,
                fontSize: 11,
                lineHeight: '16px',
                px: 0.625,
                borderRadius: 0.75,
                border: `1px solid ${t.palette.hlg.widgetBorder}`,
                bgcolor: 'transparent',
                color: t.palette.text.primary,
                cursor: 'pointer',
                flexShrink: 0,
                '&:hover': { borderColor: t.palette.primary.main, color: t.palette.primary.main },
                '&:focus-visible': { outline: `1px solid ${t.palette.primary.main}` },
              })}
            >
              {commit.short}
            </Box>
          </Tooltip>
          {head && (
            <Box component="span" sx={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.05em', color: 'primary.main', flexShrink: 0 }}>
              HEAD
            </Box>
          )}
          {pushed && (
            <Tooltip title={pushed}>
              <Box
                component="span"
                data-testid="history-pushed"
                aria-label={pushed}
                sx={{ fontSize: 10, fontWeight: 700, letterSpacing: '0.05em', color: 'success.main', flexShrink: 0 }}
              >
                PUSHED
              </Box>
            </Tooltip>
          )}
          <Box
            component="span"
            aria-hidden
            sx={{
              width: 16,
              height: 16,
              flexShrink: 0,
              borderRadius: '50%',
              display: 'grid',
              placeItems: 'center',
              fontSize: 8.5,
              fontWeight: 700,
              color: '#fff',
              bgcolor: `hsl(${authorHue(author)} 45% 45%)`,
            }}
          >
            {initials(author)}
          </Box>
          <Box component="span" sx={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
            {author}
          </Box>
          <Box component="span" sx={{ flexShrink: 0 }}>
            ·
          </Box>
          <Tooltip title={Number.isNaN(date) ? '' : new Date(date).toLocaleString()}>
            <Box component="time" dateTime={commit.date} sx={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
              {timeAgo(commit.date, now)}
            </Box>
          </Tooltip>
        </Box>
      </Box>
    </Box>
  );
}

export function HistoryPanel() {
  const history = useStore((s) => s.history);
  const head = useStore((s) => s.server?.head ?? null);
  const [refreshing, setRefreshing] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [now, setNow] = useState(() => Date.now());

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await useStore.getState().refreshHistory();
    } finally {
      setRefreshing(false);
      setLoadedOnce(true);
      setNow(Date.now());
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(() => onUiEvent('saved', () => void refresh()), [refresh]);
  // The server reports HEAD (it moves on saves, and on commits / checkouts made in a terminal once the
  // watcher sees them): when it moves to a commit the list does not start with, reload the list.
  const lastHead = useRef(head);
  useEffect(() => {
    if (lastHead.current === head) return;
    lastHead.current = head;
    const top = useStore.getState().history[0];
    if (head && !(top && isHead(top, head))) void refresh();
  }, [head, refresh]);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(t);
  }, []);

  const days = useMemo(() => groupByDay(history), [history]);
  const gitInfo = useGit((s) => s.info);
  const lastPush = gitInfo?.lastPush;
  const baseId = useId();

  return (
    <Box data-tour="history" sx={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0, bgcolor: 'hlg.sidebar' }}>
      <Box sx={(t) => ({ display: 'flex', alignItems: 'center', gap: 1, px: 1.25, height: 30, flexShrink: 0, borderBottom: `1px solid ${t.palette.hlg.border}` })}>
        <Typography sx={{ fontSize: 12, color: 'text.secondary', flex: 1 }} aria-live="polite">
          {history.length ? `${history.length}${history.length >= HISTORY_LIMIT ? '+' : ''} commit${history.length === 1 ? '' : 's'} · every save is a commit` : 'Git history'}
        </Typography>
        <Tooltip title="Refresh">
          <span>
            <IconButton aria-label="Refresh history" onClick={() => void refresh()} disabled={refreshing} sx={{ p: 0.375 }}>
              <RefreshRounded
                sx={{
                  fontSize: 17,
                  animation: refreshing ? 'hlg-history-spin 0.8s linear infinite' : 'none',
                  '@keyframes hlg-history-spin': { from: { transform: 'rotate(0deg)' }, to: { transform: 'rotate(360deg)' } },
                }}
              />
            </IconButton>
          </span>
        </Tooltip>
      </Box>
      {/* Day headings are sticky: keep rows scrolled to (Tab onto a commit id) below them. */}
      <Box sx={{ flex: 1, minHeight: 0, overflowY: 'auto', pb: 1, scrollPaddingTop: `${DAY_HEADING_HEIGHT}px` }}>
        {history.length === 0 ? (
          !loadedOnce && refreshing ? (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, p: 2, color: 'text.secondary' }}>
              <CircularProgress size={14} />
              <Typography variant="body2">Loading history…</Typography>
            </Box>
          ) : (
            <Box sx={{ p: 2.5, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, textAlign: 'center', color: 'text.secondary' }}>
              <CommitRounded sx={{ fontSize: 28, color: 'text.disabled' }} />
              <Typography variant="body2">No commits yet.</Typography>
              <Typography variant="body2" sx={{ maxWidth: 320 }}>
                Every save (Ctrl+S) is a git commit — they show up here, so you can always see what changed and when.
              </Typography>
            </Box>
          )
        ) : (
          // A day can come back later in the log (author dates after a rebase): the index keeps ids unique.
          days.map((day, gi) => {
            const headingId = `${baseId}-day${gi}`;
            return (
              <Box component="section" key={`${gi}:${day.key}`} aria-labelledby={headingId}>
                <Typography
                  id={headingId}
                  component="h3"
                  sx={{
                    position: 'sticky',
                    top: 0,
                    zIndex: 1,
                    m: 0,
                    px: 1.25,
                    pt: 1,
                    pb: 0.25,
                    height: DAY_HEADING_HEIGHT,
                    boxSizing: 'border-box',
                    lineHeight: '18px',
                    fontSize: 11,
                    fontWeight: 700,
                    letterSpacing: '0.05em',
                    textTransform: 'uppercase',
                    color: 'text.secondary',
                    bgcolor: 'hlg.sidebar',
                  }}
                >
                  {dayLabel(day.commits[0].date, now)}
                </Typography>
                <Box role="list" aria-labelledby={headingId}>
                  {day.commits.map((c, i) => (
                    <CommitRow
                      key={c.sha}
                      commit={c}
                      head={isHead(c, head)}
                      now={now}
                      last={i === day.commits.length - 1}
                      pushed={lastPush && lastPush.to === c.sha ? pushedLabel(gitInfo?.github ? `${pushTarget(gitInfo) ?? 'GitHub'} (${lastPush.branch})` : `${lastPush.remote}/${lastPush.branch}`, lastPush.at, now) : null}
                    />
                  ))}
                </Box>
              </Box>
            );
          })
        )}
      </Box>
    </Box>
  );
}
