/**
 * Agent panel side column: presence (connected / waiting / none, name, last seen, queued requests,
 * *(M6)* how it is connected — via MCP or the command-line client, `transport.tsx`), how to connect, the
 * agent's statuses with progress, and questions postponed with "Later" (*(Agent says)* and messages to read).
 * *(background tasks, spec §6.6)* A ready agent with open tasks reads *Ready to talk — 2 tasks running in the background.*
 */
import { Box, Button, CircularProgress, LinearProgress, Tooltip, Typography } from '@mui/material';
import { alpha } from '@mui/material/styles';
import ChatOutlined from '@mui/icons-material/ChatOutlined';
import CheckCircleOutlined from '@mui/icons-material/CheckCircleOutlined';
import ErrorOutlined from '@mui/icons-material/ErrorOutlined';
import InboxOutlined from '@mui/icons-material/InboxOutlined';
import QuestionAnswerOutlined from '@mui/icons-material/QuestionAnswerOutlined';
import type { AgentPresence, AgentTask, DialogEntry, StatusEntry } from '../../../shared/types';
import { timeAgo } from '../../components/time';
import { AgentTerminalButton } from '../../launcher/AgentLauncher';
import { dialogKind, presenceOf, tasksLine, waitingDialogs } from '../../state/selectors';
import { useUi } from '../../state/ui';
import { monoFont } from '../../theme';
import { switchFromAuto, useAutoNoticeShown, useHalugraphAiTerminal, useOwnAiOffer } from '../../launcher/AutoStartNotice';
import { BRAND } from '../../brand';
import { TransportNote, shownTransport } from './transport';

function SectionTitle({ children, id }: { children: string; id?: string }) {
  return (
    <Typography id={id} variant="overline" component="h3" sx={{ color: 'text.secondary', display: 'block', mb: 0.25 }}>
      {children}
    </Typography>
  );
}

/** Presence header: colored dot + who + what it is doing + last seen + queued requests. */
export function PresenceCard({ agent, pendingEvents, openTasks = [], now, starting = false, onToggleHelp, helpOpen }: { agent: AgentPresence | null | undefined; pendingEvents: number; openTasks?: readonly AgentTask[]; now: number; /** *(auto start)* halugraph AI is on its way. */ starting?: boolean; onToggleHelp?: () => void; helpOpen?: boolean }) {
  const kind = presenceOf(agent);
  const name = agent?.name?.trim() || 'Agent';
  const title = kind === 'none' ? (starting ? `${BRAND.aiName} is starting` : 'No agent connected') : kind === 'waiting' ? `${name} is ready` : `${name} is working`;
  const sub =
    kind === 'none'
      ? starting
        ? 'Messages and compiles wait until it is connected.'
        : 'Start one below to compile and chat.'
      : kind === 'waiting'
        ? openTasks.length > 0
          ? `Ready to talk — ${tasksLine(openTasks, openTasks.some((t) => t.state === 'blocked') ? ' in the background' : ' running in the background')}.`
          : 'Waiting for work — compile or send a message.'
        : 'Busy with a request; new ones wait in the queue.';
  const siteAi = useHalugraphAiTerminal();
  const own = useOwnAiOffer();
  const notice = useAutoNoticeShown();
  const color = kind === 'waiting' ? 'success.main' : kind === 'connected' || starting ? 'info.main' : 'text.disabled';
  const seen = agent?.lastSeen ? timeAgo(agent.lastSeen, now) : '';
  const transport = shownTransport(agent);
  return (
    <Box data-testid="agent-presence" data-presence={kind} data-transport={transport ?? undefined} sx={{ display: 'flex', gap: 1, alignItems: 'flex-start' }}>
      <Box sx={{ position: 'relative', width: 10, height: 10, mt: 0.5, flexShrink: 0 }}>
        <Box sx={{ position: 'absolute', inset: 0, borderRadius: '50%', bgcolor: color }} />
        {kind === 'waiting' && (
          <Box
            aria-hidden="true"
            sx={{
              position: 'absolute',
              inset: -3,
              borderRadius: '50%',
              border: '2px solid',
              borderColor: 'success.main',
              opacity: 0.5,
              animation: 'hlg-agent-pulse 2s ease-out infinite',
              '@keyframes hlg-agent-pulse': { '0%': { transform: 'scale(0.6)', opacity: 0.7 }, '100%': { transform: 'scale(1.6)', opacity: 0 } },
              '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
            }}
          />
        )}
      </Box>
      <Box sx={{ minWidth: 0, flex: 1 }}>
        <Typography variant="subtitle1" sx={{ lineHeight: 1.35 }}>
          {title}
        </Typography>
        <Typography className="presence-sub" variant="body2" sx={{ color: 'text.secondary' }}>
          {sub}
          {seen && kind !== 'none' && ` Last seen ${seen}.`}
        </Typography>
        <TransportNote agent={agent} className="presence-transport" />
        {pendingEvents > 0 && (
          <Tooltip title="Compiles, messages and answers the agent picks up with its next `wait`">
            <Box
              data-testid="agent-pending"
              sx={(t) => ({
                mt: 0.75,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 0.5,
                px: 0.75,
                py: 0.25,
                borderRadius: 1,
                fontSize: 12,
                color: 'warning.main',
                bgcolor: alpha(t.palette.warning.main, t.palette.mode === 'dark' ? 0.12 : 0.08),
              })}
            >
              <InboxOutlined sx={{ fontSize: 14 }} />
              {pendingEvents} {pendingEvents === 1 ? 'request' : 'requests'} waiting for the agent
            </Box>
          </Tooltip>
        )}
        <Box sx={{ display: 'flex', flexWrap: 'wrap', columnGap: 0.5, ml: -0.75, mt: 0.25, '& .MuiButton-root': { minHeight: 22, py: 0 } }}>
          <AgentTerminalButton />
          {onToggleHelp && kind !== 'none' && (
            <Button size="small" onClick={onToggleHelp}>
              {helpOpen ? 'Hide connection help' : 'How to connect'}
            </Button>
          )}
          {siteAi && !notice && kind !== 'none' && (
            <Button size="small" onClick={() => void switchFromAuto(siteAi.id, own)}>
              {own.label}
            </Button>
          )}
        </Box>
      </Box>
    </Box>
  );
}

const STATE_COLORS: Record<StatusEntry['state'], 'info' | 'success' | 'error' | null> = { busy: 'info', done: 'success', error: 'error', idle: null };

function StateChip({ state }: { state: StatusEntry['state'] }) {
  const color = STATE_COLORS[state];
  return (
    <Box
      component="span"
      sx={(t) => {
        const main = color ? t.palette[color].main : t.palette.text.secondary;
        return {
          px: 0.625,
          height: 15,
          lineHeight: '15px',
          borderRadius: 0.75,
          fontSize: 10,
          fontWeight: 600,
          letterSpacing: '0.02em',
          flexShrink: 0,
          color: main,
          bgcolor: alpha(main, t.palette.mode === 'dark' ? 0.16 : 0.1),
        };
      }}
    >
      {state}
    </Box>
  );
}

function StatusRow({ s, now }: { s: StatusEntry; now: number }) {
  const pct = typeof s.progress === 'number' && Number.isFinite(s.progress) ? Math.round(Math.min(1, Math.max(0, s.progress)) * 100) : null;
  const icon =
    s.state === 'busy' ? (
      <CircularProgress size={12} thickness={5} aria-hidden="true" />
    ) : s.state === 'error' ? (
      <ErrorOutlined sx={{ fontSize: 14, color: 'error.main' }} />
    ) : s.state === 'done' ? (
      <CheckCircleOutlined sx={{ fontSize: 14, color: 'success.main' }} />
    ) : (
      <Box sx={{ width: 6, height: 6, m: '4px', borderRadius: '50%', bgcolor: 'text.disabled' }} />
    );
  return (
    <Box component="li" data-testid={`agent-status-${s.key}`} data-state={s.state} sx={{ listStyle: 'none', py: 0.5, opacity: s.state === 'idle' ? 0.7 : 1 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
        <Box sx={{ width: 14, display: 'grid', placeItems: 'center', flexShrink: 0 }}>{icon}</Box>
        <Typography variant="body2" sx={{ flex: 1, minWidth: 0, color: s.state === 'error' ? 'error.main' : 'text.primary' }} noWrap title={s.text}>
          {s.text}
        </Typography>
        {pct !== null && (
          <Typography variant="caption" sx={{ color: 'text.secondary', fontVariantNumeric: 'tabular-nums' }}>
            {pct}%
          </Typography>
        )}
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, pl: 2.75, mt: 0.25 }}>
        <Box component="code" sx={{ fontFamily: monoFont, fontSize: 10.5, color: 'text.disabled' }}>
          {s.key}
        </Box>
        {(s.state === 'busy' || pct !== null) && (
          <LinearProgress
            variant={pct === null ? 'indeterminate' : 'determinate'}
            {...(pct === null ? {} : { value: pct })}
            aria-label={`${s.text} progress`}
            color={s.state === 'error' ? 'error' : 'primary'}
            sx={{ flex: 1, height: 3, borderRadius: 2 }}
          />
        )}
        <Box sx={{ flex: pct === null && s.state !== 'busy' ? 1 : 0 }} />
        <StateChip state={s.state} />
        <Typography variant="caption" sx={{ color: 'text.disabled', fontSize: 10.5, whiteSpace: 'nowrap' }}>
          {timeAgo(s.updatedAt, now)}
        </Typography>
      </Box>
    </Box>
  );
}

export function StatusList({ statuses, now }: { statuses: StatusEntry[]; now: number }) {
  if (statuses.length === 0) return null;
  return (
    <Box>
      <SectionTitle id="agent-statuses-title">Status</SectionTitle>
      <Box component="ul" aria-label="Agent statuses" sx={{ m: 0, p: 0 }}>
        {statuses.map((s) => (
          <StatusRow key={s.key} s={s} now={now} />
        ))}
      </Box>
    </Box>
  );
}

/**
 * Questions the user postponed with "Later"; Answer shows the dialog again. *(Agent says)* Messages to read are
 * listed too ("sent … ago", Read); the title says what is waiting.
 */
export function OpenQuestions({ dialogs, now }: { dialogs: DialogEntry[]; now: number }) {
  if (dialogs.length === 0) return null;
  const answer = (id: string) => useUi.getState().unhideDialog(id);
  const { questions, messages } = waitingDialogs(dialogs);
  const title = !messages ? 'Open questions' : !questions ? 'Messages to read' : 'Open questions and messages';
  return (
    <Box>
      <SectionTitle>{title}</SectionTitle>
      <Box component="ul" aria-label={title} sx={{ m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
        {dialogs.map((d) => {
          const says = dialogKind(d) === 'say';
          const Icon = says ? ChatOutlined : QuestionAnswerOutlined;
          const verb = says ? 'Read' : 'Answer';
          return (
            <Box
              component="li"
              key={d.id}
              sx={(t) => ({
                listStyle: 'none',
                display: 'flex',
                alignItems: 'center',
                gap: 1,
                px: 1,
                py: 0.75,
                borderRadius: 1,
                border: `1px solid ${alpha(t.palette.secondary.main, 0.4)}`,
                bgcolor: alpha(t.palette.secondary.main, t.palette.mode === 'dark' ? 0.08 : 0.05),
              })}
            >
              <Icon sx={{ fontSize: 16, color: 'secondary.main', flexShrink: 0 }} />
              <Box sx={{ minWidth: 0, flex: 1 }}>
                <Typography variant="body2" noWrap sx={{ fontWeight: 600 }} title={d.title}>
                  {d.title}
                </Typography>
                <Typography variant="caption" sx={{ color: 'text.secondary' }}>
                  {says ? 'sent' : 'asked'} {timeAgo(d.createdAt, now)}
                </Typography>
              </Box>
              <Button size="small" variant="outlined" color="secondary" aria-label={`${verb}: ${d.title}`} onClick={() => answer(d.id)} sx={{ minHeight: 22, py: 0, flexShrink: 0 }}>
                {verb}
              </Button>
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}
