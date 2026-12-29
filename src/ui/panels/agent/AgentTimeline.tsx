/**
 * The Agent panel conversation: user messages (right), agent log lines and notifications (left),
 * server events (centered system lines) and answered questions. Newest at the bottom; follows new
 * entries unless the user scrolled up (then a "N new" button jumps down).
 *
 * *(compile updates, spec §7.5)* A compile's lines are one compile card (`CompileCard`); a live card is the
 * last item (above messages still sending), so its newest update is where the timeline follows new entries.
 * *(background tasks, spec §6.6)* A task without a compile is one task card (`TaskCard`); open ones stand above the live
 * compile cards.
 * *(graphs by default, spec §7.5)* A change of the agent to the graphs is one card (`ChangeCard`), and so is an undo of it.
 * *(tracked prompts, spec §7.5)* Restored items of the stored conversation look the same, silent and with their day; what is
 * stored has a delete button. A dialog's text opens with **Show message**.
 * *(chat first, spec §7.5)* `chat`: the plain chat of the simple view. After everything else come the agent's open questions
 * (`DialogCard`) and `last` (the start of an agent, the guide's card); closed dialogs show the start of their text; what made no toast is
 * read out here.
 * *(assistants, spec §13.19)* What came through the user's own assistant says so: "via Claude".
 * "N new" counts the items and the lines of live cards (`timelineEntryIds`).
 */
import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Box, Button, Typography } from '@mui/material';
import { alpha, type Theme } from '@mui/material/styles';
import ArrowDownward from '@mui/icons-material/ArrowDownward';
import ChatOutlined from '@mui/icons-material/ChatOutlined';
import DnsOutlined from '@mui/icons-material/DnsOutlined';
import HelpOutlined from '@mui/icons-material/HelpOutlined';
import type { DialogEntry, LogEntry, NotificationEntry } from '../../../shared/types';
import { InlineCodeText } from '../../components/InlineCodeText';
import { Markdown } from '../../components/Markdown';
import { LevelIcon } from '../../notifications/LevelIcon';
import { dialogKind } from '../../state/selectors';
import { useUi } from '../../state/ui';
import { ClampedMarkdown } from './ClampedMarkdown';
import { ChangeCard } from './ChangeCard';
import { CompileCard, levelColor, Time } from './CompileCard';
import { DialogCard, hasOwnTitle } from './DialogCard';
import { DeleteStored, deleteStoredSx } from './DeleteStored';
import type { AnsweredQuestion } from './storedConversation';
import { TaskCard } from './TaskCard';
import { countNewEntries, timelineEntryIds, type TimelineItem } from './timeline';

export interface PendingMessage {
  id: string;
  text: string;
  startedAt: number;
}

/** Scrolled closer than this to the bottom counts as "at the bottom". */
const STICK_PX = 24;

/** The size of the conversation's text: larger in the plain chat, which sets the variable. */
const TEXT_SIZE = 'var(--hlg-chat-text, 12.5px)';

export function AgentAvatar() {
  return (
    <Box
      aria-hidden="true"
      sx={(t) => ({
        width: 20,
        height: 20,
        mb: 0.25,
        borderRadius: '50%',
        flexShrink: 0,
        display: 'grid',
        placeItems: 'center',
        fontSize: 9,
        fontWeight: 800,
        letterSpacing: '0.02em',
        color: t.palette.hlg.onArt,
        background: `linear-gradient(135deg, ${t.palette.info.main}, ${t.palette.secondary.main})`,
      })}
    >
      AI
    </Box>
  );
}

export function bubbleSx(t: Theme, mine: boolean) {
  return {
    px: 1.25,
    py: 0.75,
    borderRadius: 1.5,
    fontSize: TEXT_SIZE,
    lineHeight: 1.5,
    whiteSpace: 'pre-wrap' as const,
    overflowWrap: 'anywhere' as const,
    maxWidth: '100%',
    ...(mine
      ? { bgcolor: alpha(t.palette.primary.main, t.palette.mode === 'dark' ? 0.28 : 0.1), borderBottomRightRadius: 4 }
      : { bgcolor: t.palette.mode === 'dark' ? alpha(t.palette.common.white, 0.05) : alpha(t.palette.common.black, 0.04), borderBottomLeftRadius: 4 }),
  };
}

interface RowProps {
  side: 'left' | 'right';
  testId: string;
  level?: string;
  kind?: string;
  quiet?: boolean;
  /** *(tracked prompts)* An older item, read from the stored conversation. */
  restored?: boolean;
  /** *(tracked prompts)* In the stored conversation under this id: it can be deleted there. */
  storedId?: string;
  /** *(tracked prompts)* The stored item is a question the user answered. */
  answered?: AnsweredQuestion;
  children: ReactNode;
  at: number;
}

function Row({ side, testId, level, kind, quiet, restored, storedId, answered, children, at }: RowProps) {
  return (
    <Box
      {...(quiet || restored ? { 'aria-live': 'off' as const } : {})}
      data-restored={restored || undefined}
      data-testid={testId}
      data-level={level}
      data-kind={kind}
      sx={{
        display: 'flex',
        gap: 0.75,
        alignItems: 'flex-end',
        flexDirection: side === 'right' ? 'row-reverse' : 'row',
        pl: side === 'right' ? 4 : 0,
        pr: side === 'left' ? 4 : 0,
        '& > time': { mb: 0.25, opacity: 0.8 },
        position: 'relative',
        ...deleteStoredSx,
      }}
    >
      {side === 'left' && <AgentAvatar />}
      <Box sx={{ minWidth: 0, display: 'flex' }}>{children}</Box>
      <Time at={at} day={restored} />
      {/* in the free space on the other side, so it takes none from the message */}
      {storedId !== undefined && <DeleteStored id={storedId} answered={answered} sx={{ position: 'absolute', bottom: 0, [side === 'left' ? 'right' : 'left']: 4 }} />}
    </Box>
  );
}

/** The id under which an item is stored: every restored one, and a live one the server stored. */
const storedIdOf = (x: { id: string; stored?: boolean }, restored: boolean | undefined) => (restored || x.stored === true ? x.id : undefined);

function LogItem({ entry, at, restored }: { entry: LogEntry; at: number; restored?: boolean }) {
  if (entry.source === 'server') {
    return (
      <Box data-testid="timeline-server" data-level={entry.level} sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 0.75, px: 2, color: entry.level === 'error' ? 'error.main' : 'text.secondary' }}>
        <DnsOutlined sx={{ fontSize: 12, opacity: 0.7 }} />
        <Typography variant="caption" sx={{ textAlign: 'center', overflowWrap: 'anywhere' }}>
          {entry.text}
        </Typography>
        <Time at={at} />
      </Box>
    );
  }
  const mine = entry.source === 'user';
  return (
    <Row side={mine ? 'right' : 'left'} testId={mine ? 'timeline-user' : 'timeline-agent'} level={entry.level} at={at} restored={restored} storedId={storedIdOf(entry, restored)}>
      <Box sx={{ minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: mine ? 'flex-end' : 'flex-start' }}>
        <Box
          sx={(t) => ({
            ...bubbleSx(t, mine),
            color: levelColor(entry.level) ?? 'text.primary',
            fontSize: entry.level === 'debug' ? 11.5 : TEXT_SIZE,
            ...(entry.level === 'error' || entry.level === 'warning' ? { boxShadow: `inset 2px 0 0 ${entry.level === 'error' ? t.palette.error.main : t.palette.warning.main}` } : {}),
          })}
        >
          {entry.text}
        </Box>
        {mine && (entry.via || entry.stored === false) && (
          <Typography variant="caption" sx={{ color: 'text.secondary', fontSize: 10.5, overflowWrap: 'anywhere' }}>
            {[...(entry.via ? [`via ${entry.via.name}`] : []), ...(entry.stored === false ? ['Not stored'] : [])].join(' · ')}
          </Typography>
        )}
      </Box>
    </Row>
  );
}

function NotificationItem({ entry, at, restored }: { entry: NotificationEntry; at: number; restored?: boolean }) {
  // its toast spoke it, unless the chat on screen took the toast's place
  const toasted = useUi((s) => !s.notifications.some((n) => n.id === entry.id && n.quiet));
  return (
    <Row side="left" testId="timeline-notification" level={entry.level} quiet={toasted} at={at} restored={restored} storedId={storedIdOf(entry, restored)}>
      <Box
        sx={(t) => ({
          ...bubbleSx(t, false),
          display: 'flex',
          gap: 1,
          alignItems: 'flex-start',
          border: `1px solid ${alpha(t.palette[entry.level].main, 0.35)}`,
          bgcolor: alpha(t.palette[entry.level].main, t.palette.mode === 'dark' ? 0.08 : 0.05),
        })}
      >
        <LevelIcon level={entry.level} sx={{ fontSize: 16, mt: '1px' }} />
        <Box sx={{ minWidth: 0 }}>
          {entry.title && <Box sx={{ fontWeight: 600 }}>{entry.title}</Box>}
          <Box>{entry.message}</Box>
        </Box>
      </Box>
    </Row>
  );
}

function DialogItem({ dialog, at, restored, chat }: { dialog: DialogEntry; at: number; restored?: boolean; chat: boolean }) {
  const unsent = useUi((s) => (chat ? s.dialogDrafts[dialog.id]?.text : undefined));
  const [shown, setShown] = useState(false);
  const bodyId = useId();
  const answered = dialog.state === 'answered' && dialog.answer;
  // *(Agent says)* a message acknowledged with its only button (and no text) was read, not answered
  const kind = dialogKind(dialog);
  const read = kind === 'say' && answered && dialog.actions.length <= 1 && !dialog.answer!.text;
  const via = answered && dialog.answer!.via ? ` via ${dialog.answer!.via.name}` : null;
  const Icon = kind === 'say' ? ChatOutlined : HelpOutlined;
  return (
    <Row side="left" testId="timeline-dialog" kind={kind} at={at} restored={restored} storedId={storedIdOf(dialog, restored)} answered={answered ? (restored ? 'stored' : 'maybe') : undefined}>
      <Box sx={(t) => ({ ...bubbleSx(t, false), border: `1px solid ${t.palette.hlg.border}`, bgcolor: 'transparent' })}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, fontWeight: 600 }}>
          <Icon sx={{ fontSize: 14, color: 'secondary.main' }} />
          {chat && !hasOwnTitle(dialog) ? (kind === 'say' ? 'Agent said' : 'Agent asked') : dialog.title}
        </Box>
        {chat && dialog.markdown.trim() !== '' && <ClampedMarkdown>{dialog.markdown}</ClampedMarkdown>}
        {read ? (
          <Box sx={{ mt: 0.5, color: 'text.secondary' }}>You read it{via}</Box>
        ) : answered ? (
          <Box sx={{ mt: 0.5, color: 'text.secondary' }}>
            You answered{' '}
            <Box component="b" sx={{ color: 'text.primary' }}>
              {dialog.answer!.action}
            </Box>
            {via}
            {dialog.answer!.text ? (
              <>
                {' — '}
                <Box component="span" sx={{ color: 'text.primary', fontStyle: 'italic' }}>
                  “{dialog.answer!.text}”
                </Box>
              </>
            ) : null}
          </Box>
        ) : dialog.state !== 'open' ? (
          <Box sx={{ mt: 0.5, color: 'text.secondary', fontStyle: 'italic' }}>Withdrawn by the agent (cancelled)</Box>
        ) : kind === 'ask' ? (
          // restored: never answered, or the answer was left out or given while nothing was stored
          <Box sx={{ mt: 0.5, color: 'text.secondary', fontStyle: 'italic' }}>{restored ? 'No stored answer' : 'No answer known'}</Box>
        ) : null}
        {unsent && (
          <Box sx={{ mt: 0.5, color: 'text.secondary' }}>
            Not sent:{' '}
            <Box component="span" sx={{ color: 'text.primary', userSelect: 'text' }}>
              {unsent}
            </Box>
          </Box>
        )}
        {!chat && dialog.markdown.trim() !== '' && (
          <>
            <Button size="small" aria-expanded={shown} aria-controls={bodyId} onClick={() => setShown(!shown)} sx={{ mt: 0.25, ml: -0.5, px: 0.5, minWidth: 0, minHeight: 22, py: 0, fontSize: 12, color: 'text.secondary' }}>
              {shown ? 'Hide message' : 'Show message'}
            </Button>
            <Box id={bodyId} hidden={!shown} aria-live="off" sx={{ whiteSpace: 'normal', overflowX: 'auto' }}>
              {shown && <Markdown>{dialog.markdown}</Markdown>}
            </Box>
          </>
        )}
      </Box>
    </Row>
  );
}

function PendingItem({ msg }: { msg: PendingMessage }) {
  return (
    <Box data-testid="timeline-pending" sx={{ display: 'flex', justifyContent: 'flex-end', pl: 4 }}>
      <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 0.25, opacity: 0.65 }}>
        <Box sx={(t) => bubbleSx(t, true)}>{msg.text}</Box>
        <Typography variant="caption" sx={{ color: 'text.disabled', fontSize: 10.5 }}>
          sending…
        </Typography>
      </Box>
    </Box>
  );
}

const NO_PROBLEMS: ReadonlyMap<string, number> = new Map();

const NO_DIALOGS: readonly DialogEntry[] = [];

export interface AgentTimelineProps {
  items: TimelineItem[];
  pending: PendingMessage[];
  problems?: ReadonlyMap<string, number>;
  more?: boolean;
  /** *(chat first)* The plain chat. */
  chat?: boolean;
  /** *(chat first)* The agent's open dialogs, oldest first. */
  questions?: readonly DialogEntry[];
  /** A question was answered with the keyboard in its card, which is gone now. */
  onAnswered?(): void;
  /** *(chat first)* Shown while there is nothing else. */
  title?: ReactNode;
  /** *(chat first)* Always the last item. */
  last?: ReactNode;
  /** `last` holds something the user asked for or that belongs to what was just sent: it comes into view. */
  pull?: boolean;
}

/**
 * `problems`: the current diagnostics per `compileId` (a failed compile card says how many are still listed).
 * `more`: the stored conversation is longer than what was read.
 */
export function AgentTimeline({ items, pending, problems = NO_PROBLEMS, more = false, chat = false, questions = NO_DIALOGS, onAnswered, title, last, pull = false }: AgentTimelineProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const stick = useRef(true);
  const lastRef = useRef<HTMLDivElement | null>(null);
  const hasLast = Boolean(last);
  const [unseen, setUnseen] = useState(0);
  const count = items.length + pending.length + questions.length;
  // identity of the list's content: changes whenever an entry arrives, even when the length stays the same
  // (and when a live compile card gets a new line)
  const ids = useMemo(() => [...timelineEntryIds(items), ...pending.map((p) => p.id), ...questions.map((q) => `question:${q.id}`)], [items, pending, questions]);
  const lastIds = useRef<string[]>(ids);

  useLayoutEffect(() => {
    const el = ref.current;
    const added = countNewEntries(lastIds.current, ids);
    lastIds.current = ids;
    if (!el || added === 0) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
    else setUnseen((n) => n + added);
  }, [ids]);

  // restored items are not new, but the newest entry stays in view when they arrive above it
  const restored = items.filter((i) => 'restored' in i && i.restored).length;
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && restored > 0 && stick.current) el.scrollTop = el.scrollHeight;
  }, [restored]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !pull) return;
    stick.current = true;
    el.scrollTop = el.scrollHeight;
  }, [pull]);
  // who reads the end of the conversation keeps seeing it while the last item appears and changes its size
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !hasLast) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
    if (!lastRef.current || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(lastRef.current);
    return () => ro.disconnect();
  }, [hasLast]);

  // re-stick after size changes (panel shown again after being hidden, resized, composer grew)
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_PX;
    stick.current = atBottom;
    if (atBottom) setUnseen(0);
  };

  const jump = () => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
    stick.current = true;
    setUnseen(0);
  };

  return (
    <Box className="agent-timeline" sx={{ position: 'relative', flex: 1, minHeight: 0, display: 'flex' }}>
      <Box
        ref={ref}
        role="log"
        aria-label="Agent timeline"
        aria-live="polite"
        tabIndex={0}
        onScroll={onScroll}
        sx={(t) => ({
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          px: 1.25,
          py: 1,
          display: 'flex',
          flexDirection: 'column',
          gap: chat ? 1.5 : 1,
          outline: 'none',
          '&:focus-visible': { boxShadow: `inset 0 0 0 1px ${t.palette.primary.main}` },
        })}
      >
        {count === 0 && title}
        {count === 0 && !chat && !last && (
          <Box sx={{ m: 'auto', textAlign: 'center', color: 'text.secondary', maxWidth: 320, py: 2 }}>
            <Typography variant="body2">Messages, progress and questions between you and the agent appear here.</Typography>
          </Box>
        )}
        {more && (
          <Typography data-testid="timeline-older" aria-live="off" variant="caption" sx={{ color: 'text.secondary', textAlign: 'center' }}>
            <InlineCodeText text="Older messages are in `agents/conversation/`." />
          </Typography>
        )}
        {items.map((item) =>
          item.kind === 'log' ? (
            <LogItem key={item.id} entry={item.entry} at={item.at} restored={item.restored} />
          ) : item.kind === 'notification' ? (
            <NotificationItem key={item.id} entry={item.entry} at={item.at} restored={item.restored} />
          ) : item.kind === 'compile' ? (
            <CompileCard key={item.id} item={item} problems={problems.get(item.compileId) ?? 0} />
          ) : item.kind === 'change' ? (
            <ChangeCard key={item.id} change={item.change} at={item.at} chat={chat} />
          ) : item.kind === 'task' ? (
            <TaskCard key={item.id} item={item} />
          ) : (
            <DialogItem key={item.id} dialog={item.dialog} at={item.at} restored={item.restored} chat={chat} />
          ),
        )}
        {pending.map((p) => (
          <PendingItem key={p.id} msg={p} />
        ))}
        {questions.map((q) => (
          <DialogCard key={q.id} dialog={q} onAnswered={onAnswered} />
        ))}
        {last && (
          <Box ref={lastRef} data-testid="timeline-last" aria-live="off" sx={{ flexShrink: 0 }}>
            {last}
          </Box>
        )}
      </Box>
      {unseen > 0 && (
        <Button
          variant="contained"
          size="small"
          onClick={jump}
          startIcon={<ArrowDownward sx={{ fontSize: '14px !important' }} />}
          sx={{ position: 'absolute', bottom: 8, left: '50%', transform: 'translateX(-50%)', borderRadius: 3, minHeight: 22, py: 0, fontSize: 12, boxShadow: '0 4px 14px rgba(0,0,0,0.35)' }}
        >
          {unseen} new
        </Button>
      )}
    </Box>
  );
}
