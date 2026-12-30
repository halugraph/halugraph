/**
 * *(chat first, spec §7.5)* The Agent panel as one plain chat: the simple view, and later a phone. One column: the
 * conversation, what went wrong, the message box and one line about the agent. The agent's open questions, and the
 * launcher when one is to be started, are the last items of the conversation, and after them the card of the guide while it
 * runs (`GuideCard.tsx`); its launcher step takes the place of the launcher. While there is nothing in it, a wide panel
 * has the box in the middle; in a narrow one it is always at the bottom. In the phone form the invitation of a first visit is the
 * last item too.
 *
 * {@link useChatOnScreen} tells the rest of the window that the chat shows questions and notifications itself
 * (`useUi.chatOnScreen`); {@link useUnsentAnswers} keeps what was typed into a question that is gone.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { Box, Button, Typography } from '@mui/material';
import ErrorOutlined from '@mui/icons-material/ErrorOutlined';
import type { AgentMessageRequest } from '../../../shared/api';
import type { DialogEntry, StatusEntry } from '../../../shared/types';
import { AgentLauncher } from '../../launcher/AgentLauncher';
import { AiStoppedNotice } from '../../launcher/AiStoppedNotice';
import { AutoStartNotice, useLaunchDone } from '../../launcher/AutoStartNotice';
import { offerConnect, useConnect } from '../../launcher/connect';
import { useLauncher } from '../../launcher/state';
import { BRAND } from '../../brand';
import { useStore } from '../../state/store';
import { isNoAgentWarning, useUi } from '../../state/ui';
import { useView } from '../../state/view';
import { onLaunchTerminalGone } from '../../terminal/launchTerminal';
import { useTutorial } from '../../tutorial/controller';
import { Invitation } from '../../tutorial/TutorialOverlay';
import { AgentLine } from './AgentLine';
import { OpenQuestions } from './AgentInfo';
import { AgentTimeline, type PendingMessage } from './AgentTimeline';
import { CompileUpdatesAnnouncer } from './CompileUpdatesAnnouncer';
import { Composer, type ComposerHandle } from './Composer';
import { useDialogHistory } from './dialogHistory';
import { GuideCard, useGuide, useGuideInChat } from './GuideCard';
import { LostNotice } from './LostNotice';
import type { TimelineItem } from './timeline';

const VISUALLY_HIDDEN = { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' } as const;

/** From this panel width (px) an empty chat stands in the middle. */
const CENTRED_FROM = 600;

/** Keeps `useUi.chatOnScreen`: true while the element of the returned ref is on screen as the plain chat. */
export function useChatOnScreen(chat: boolean): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!chat) return;
    const set = (on: boolean) => {
      if (useUi.getState().chatOnScreen !== on) useUi.setState({ chatOnScreen: on });
    };
    set(true);
    const el = ref.current;
    // a tab behind another one, or behind a maximized panel, has no size
    const ro = el && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(([e]) => set(e.contentRect.width > 0 && e.contentRect.height > 0)) : null;
    if (el) ro?.observe(el);
    return () => {
      ro?.disconnect();
      set(false);
    };
  }, [chat]);
  return ref;
}

/**
 * A question that closed while its answer was being typed (withdrawn, or answered elsewhere): in the chat the text goes to
 * the message box if that is empty, else its item keeps it. The full editor drops it.
 */
export function useUnsentAnswers(chat: boolean, composer: RefObject<ComposerHandle | null>): void {
  const drafts = useUi((s) => s.dialogDrafts);
  const dialogs = useStore((s) => s.server?.dialogs);
  const closed = useDialogHistory((s) => s.closed);
  const kept = useRef(new Set<string>());
  useEffect(() => {
    if (!dialogs) return;
    for (const [id, draft] of Object.entries(drafts)) {
      if (draft.sending || kept.current.has(id) || dialogs.some((d) => d.id === id && d.state === 'open')) continue;
      const last = closed.find((c) => c.dialog.id === id);
      if (chat && !last) continue; // its final state is still on the way
      const text = draft.text.trim();
      const typed = text !== '' && text !== (last?.dialog.input?.default ?? '').trim();
      if (chat && typed && composer.current && !composer.current.offer(draft.text)) kept.current.add(id);
      else useUi.getState().setDialogDraft(id, null);
    }
  }, [chat, drafts, dialogs, closed, composer]);
}

/** *(chat first)* What made no toast because the chat shows it, and is no message of the agent: said to screen readers. */
function QuietAnnouncer() {
  const text = useUi((s) => {
    const n = s.notifications.find((x) => x.quiet && x.source !== 'agent' && !isNoAgentWarning(x));
    return n ? (n.title ?? n.message) : '';
  });
  return (
    <Box role="status" data-testid="quiet-announcer" sx={VISUALLY_HIDDEN}>
      {text}
    </Box>
  );
}

/** The agent's statuses that report an error: the chat has no status list, but an error is never hidden. */
function StatusErrors({ statuses }: { statuses: readonly StatusEntry[] }) {
  const errors = statuses.filter((s) => s.state === 'error');
  if (errors.length === 0) return null;
  return (
    <Box component="ul" aria-label="Errors" sx={{ m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
      {errors.map((s) => (
        <Box component="li" key={s.key} data-testid={`agent-status-${s.key}`} data-state="error" sx={{ listStyle: 'none', display: 'flex', gap: 0.75, fontSize: 13, lineHeight: 1.45, color: 'error.main', overflowWrap: 'anywhere' }}>
          <ErrorOutlined sx={{ fontSize: 16, mt: '1px', flexShrink: 0 }} />
          {s.text}
        </Box>
      ))}
    </Box>
  );
}

export interface ChatLayoutProps {
  rootRef: RefObject<HTMLDivElement | null>;
  composer: RefObject<ComposerHandle | null>;
  items: TimelineItem[];
  pending: PendingMessage[];
  problems: ReadonlyMap<string, number>;
  more: boolean;
  statuses: readonly StatusEntry[];
  /** The server's dialogs. */
  dialogs: readonly DialogEntry[];
  /** The ones postponed with "Later". */
  hidden: DialogEntry[];
  now: number;
  loaded: boolean;
  /** Grows with every message sent while no agent was connected. */
  sentAlone: number;
  /** Sends the user's last message again; null while none is lost. */
  onResend: (() => void) | null;
  onSend(text: string, context: AgentMessageRequest['context'], keep?: false): Promise<void>;
}

export function ChatLayout({ rootRef, composer, items, pending, problems, more, statuses, dialogs, hidden, now, loaded, sentAlone, onResend, onSend }: ChatLayoutProps) {
  const connected = useStore((s) => s.server?.agent.connected ?? false);
  const launching = useLauncher((s) => s.pending !== null);
  const [choosing, setChoosing] = useState(false);
  const launcher = useRef<HTMLDivElement | null>(null);
  const [focusLauncher, setFocusLauncher] = useState(false);

  // connected: what was chosen is done
  useEffect(() => {
    if (connected) setChoosing(false);
  }, [connected]);
  useLaunchDone(() => setChoosing(false));
  // a message waits and nobody is there to get it (an agent that is running may only be quiet)
  useEffect(() => {
    if (sentAlone > 0) offerConnect();
  }, [sentAlone]);
  const request = useConnect((s) => s.request);
  const seen = useRef(request);
  useEffect(() => {
    if (request === seen.current) return;
    seen.current = request;
    if (!request) return;
    setChoosing(true);
    if (request.focus) setFocusLauncher(true);
  }, [request]);
  useEffect(() => {
    if (!focusLauncher) return;
    setFocusLauncher(false);
    const el = launcher.current ?? rootRef.current?.querySelector<HTMLElement>('[data-testid="agent-launcher"]');
    (el?.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]') ?? el)?.focus({ preventScroll: true });
  }, [focusLauncher, rootRef]);
  useEffect(() => onLaunchTerminalGone(() => composer.current?.focus()), [composer]);

  const questions = dialogs.filter((d) => d.state === 'open' && d.source === 'agent').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const running = useGuide();
  const guide = useGuideInChat(running) ? running : null;
  const phone = useView((s) => s.form === 'phone');
  const invited = useTutorial((s) => s.invite) && phone;
  const showLauncher = (choosing || launching) && !guide?.card.launcher;
  const launcherShown = showLauncher || guide?.card.launcher === true;
  const empty = items.length + pending.length + questions.length === 0;
  const first = pending.length === 0 && !items.some((i) => i.kind === 'log' && i.entry.source === 'user');

  return (
    <Box
      ref={rootRef}
      data-tour="agent"
      data-testid="chat"
      data-empty={empty || undefined}
      sx={{
        height: '100%',
        minHeight: 0,
        containerType: 'size',
        '--hlg-chat-text': '14px',
        '& .chat-column': { height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column' },
        '& .chat-title': { m: 'auto 0', px: 1, pb: 2 },
        ...(empty
          ? {
              [`@container (min-width: ${CENTRED_FROM}px)`]: {
                // a little above the middle, where the eye expects it
                '& .chat-column': { justifyContent: 'center', pb: launcherShown ? 0 : '10cqh' },
                '& .agent-timeline': { flex: '0 1 auto' },
                '& .chat-title': { m: 0 },
              },
            }
          : {}),
      }}
    >
      <Box className="chat-column">
        <AgentTimeline
          chat
          items={items}
          pending={pending}
          problems={problems}
          more={more}
          questions={questions}
          onAnswered={() => composer.current?.focus()}
          title={
            !guide && (
              <Typography className="chat-title" component="h2" sx={{ fontSize: 22, fontWeight: 600, lineHeight: 1.3, textAlign: 'center' }}>
                {BRAND.guide.question}
              </Typography>
            )
          }
          pull={launcherShown}
          last={
            (showLauncher || guide || onResend || invited) && (
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
                {onResend && !guide?.card.resend && <LostNotice onResend={onResend} />}
                {guide && <GuideCard guide={guide} composer={composer} onResend={onResend} />}
                {invited && <Invitation inChat />}
                {showLauncher && (
                  <Box ref={launcher} tabIndex={-1} sx={{ outline: 'none', width: '100%', maxWidth: 620, mx: 'auto' }}>
                    <AgentLauncher dense />
                    {!launching && (
                      <Button size="small" onClick={() => { setChoosing(false); composer.current?.focus(); }} sx={{ mt: 0.5, color: 'text.secondary' }}>
                        Hide
                      </Button>
                    )}
                  </Box>
                )}
              </Box>
            )
          }
        />
        <CompileUpdatesAnnouncer items={items} loaded={loaded} />
        <QuietAnnouncer />
        <Box sx={{ flexShrink: 0, maxHeight: '45%', overflowY: 'auto', px: 1, display: 'flex', flexDirection: 'column', gap: 1, '&:empty': { display: 'none' } }}>
          <OpenQuestions dialogs={hidden.filter((d) => d.source !== 'agent')} now={now} />
          <StatusErrors statuses={statuses} />
          <AiStoppedNotice />
          <AutoStartNotice />
        </Box>
        <Composer ref={composer} onSend={onSend} agentConnected={connected} chat={{ first }} />
        <AgentLine
          choosing={launcherShown}
          onChoose={() => {
            setChoosing(true);
            setFocusLauncher(true);
          }}
        />
      </Box>
    </Box>
  );
}
