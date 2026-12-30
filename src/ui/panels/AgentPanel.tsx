/**
 * Agent panel (spec §7.5): who the compiler agent is and what it is doing (presence, queued requests,
 * statuses with progress), how to connect one, questions postponed with "Later", and the conversation —
 * a timeline of log entries, notifications and answered questions with a message composer.
 *
 * *(M5, spec §11)* Without an agent the info column shows the agent launcher (`src/ui/launcher/`: start
 * Claude Code / Codex / *(OpenCode)* OpenCode in a terminal tab, or the manual instructions); a launch stays visible until a moment
 * after its agent said hello. The presence card links to the agent's terminal tab when there is one.
 * *(M6)* It also says, subtly, how the agent is connected — "via MCP" or "via the command-line client"
 * (`AgentPresence.transport`, `agent/transport.tsx`), with a plain-words tooltip.
 * *(halugraph AI, spec §13.17)* Always below the presence card: "OpenCode stopped" (`launcher/AiStoppedNotice.tsx`) when
 * halugraph AI refused a request OpenCode does not retry — also while the agent stays connected through its MCP pipe.
 *
 * *(compile updates, spec §7.5)* A compile's log lines (the agent's updates and the server's lines about it)
 * are one compile card in the timeline; while a card is live the status list leaves out the server's
 * `compile` status (the card shows the same progress; the status bar keeps it). One hidden status region
 * (`CompileUpdatesAnnouncer`) speaks new updates, throttled — never the ones already there when the server state
 * first arrived.
 *
 * *(background tasks, spec §6.6)* The server's tasks: a card in the timeline each (a compile's task is a chip on the
 * compile card), and the presence line counts the open ones.
 *
 * *(tracked prompts, spec §7.5)* Entries of the stored conversation that are no longer live stand in the timeline as
 * restored items (`agent/storedConversation.ts`).
 *
 * Wide: conversation on the left, info column on the right. Narrow: info on top, conversation below.
 *
 * *(chat first, spec §7.5)* In the simple view (`chatOnly`) the panel is one plain chat (`agent/ChatLayout.tsx`): no info
 * column, the agent on one line below the message box, its questions and its start as items of the conversation. The guide's
 * card (`agent/GuideCard.tsx`, spec §7.8) is the last item of the conversation in both.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box } from '@mui/material';
import type { AgentMessageRequest } from '../../shared/api';
import type { AgentTask, CompileRecord, Diagnostic, DialogEntry, GraphChange, LogEntry, NotificationEntry, StatusEntry } from '../../shared/types';
import { AgentLauncher } from '../launcher/AgentLauncher';
import { AiStoppedNotice } from '../launcher/AiStoppedNotice';
import { useAutoStarting } from '../launcher/autoStart';
import { AutoStartNotice, useAutoNoticeShown, useLaunchDone } from '../launcher/AutoStartNotice';
import { useConnect } from '../launcher/connect';
import { useLauncher } from '../launcher/state';
import { sendToAgent } from '../commands/builtin';
import { openTasks } from '../state/selectors';
import { useStore } from '../state/store';
import { notify, useUi } from '../state/ui';
import { chatOnly, graphInView, useView } from '../state/view';
import { ensureLaunchTerminal } from '../terminal/launchTerminal';
import { OpenQuestions, PresenceCard, StatusList } from './agent/AgentInfo';
import { AgentTimeline, type PendingMessage } from './agent/AgentTimeline';
import { CompileUpdatesAnnouncer } from './agent/CompileUpdatesAnnouncer';
import { ChatLayout, useChatOnScreen, useUnsentAnswers } from './agent/ChatLayout';
import { Composer, type ComposerHandle } from './agent/Composer';
import { ensureDialogTracking, useDialogHistory } from './agent/dialogHistory';
import { ensureStoredConversation, useStoredConversation } from './agent/storedConversation';
import { GuideCard, useGuide } from './agent/GuideCard';
import { LostNotice } from './agent/LostNotice';
import { useLostMessage } from './agent/lostMessage';
import { buildTimeline, chatItems } from './agent/timeline';
import { useNow } from './compiles/CompileStateChip';

const NO_LOG: LogEntry[] = [];
const NO_NOTES: NotificationEntry[] = [];
const NO_STATUSES: StatusEntry[] = [];
const NO_DIALOGS: DialogEntry[] = [];
const NO_COMPILES: CompileRecord[] = [];
const NO_TASKS: AgentTask[] = [];
const NO_CHANGES: GraphChange[] = [];
const NO_DIAGNOSTICS: Diagnostic[] = [];
/** The server's status for the compile in progress (`COMPILE_STATUS_KEY` of src/server/http.ts). */
const COMPILE_STATUS = 'compile';
/** A pending message still unmatched by a log entry after this long is dropped. */
const PENDING_TTL_MS = 15_000;
/** A user log entry this much older than the send still counts as its echo (clock skew). */
const ECHO_SKEW_MS = 5000;

let pendingSeq = 0;

function errorText(e: unknown): string {
  const err = e as Error & { hint?: unknown };
  const msg = err?.message || String(e);
  return typeof err?.hint === 'string' && err.hint ? `${msg}\n${err.hint}` : msg;
}

export function AgentPanel() {
  const loaded = useStore((s) => s.server !== null);
  const agent = useStore((s) => s.server?.agent);
  const pendingEvents = useStore((s) => s.server?.pendingEvents ?? 0);
  const statuses = useStore((s) => s.server?.statuses ?? NO_STATUSES);
  const log = useStore((s) => s.server?.log ?? NO_LOG);
  const notifications = useStore((s) => s.server?.notifications ?? NO_NOTES);
  const dialogs = useStore((s) => s.server?.dialogs ?? NO_DIALOGS);
  const compiles = useStore((s) => s.server?.compiles ?? NO_COMPILES);
  const tasks = useStore((s) => s.server?.tasks ?? NO_TASKS);
  const changes = useStore((s) => s.server?.graphChanges ?? NO_CHANGES);
  const diagnostics = useStore((s) => s.server?.diagnostics ?? NO_DIAGNOSTICS);
  const hiddenIds = useUi((s) => s.hiddenDialogs);
  const closed = useDialogHistory((s) => s.closed);
  const closing = useDialogHistory((s) => s.closing);
  const stored = useStoredConversation((s) => s.entries);
  const more = useStoredConversation((s) => s.more);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const [helpOpen, setHelpOpen] = useState(false);
  const now = useNow(true, 30_000);
  // the launcher was asked for: it shows, also while the agent that just ended still counts as connected
  useEffect(() => useConnect.subscribe(({ request }) => void (request?.focus && useStore.getState().server?.agent.connected && setHelpOpen(true))), []);
  useLaunchDone(() => setHelpOpen(false));
  const connected = !!agent?.connected;
  const launching = useLauncher((s) => s.pending !== null);
  const chat = useView(chatOnly);
  const composer = useRef<ComposerHandle | null>(null);
  const guide = useGuide();
  // counts the messages sent while no agent was there: the chat then offers to start one
  const [sentAlone, setSentAlone] = useState(0);

  useEffect(() => ensureDialogTracking(), []);
  useEffect(() => ensureStoredConversation(), []);
  useEffect(() => ensureLaunchTerminal(), []);
  const root = useChatOnScreen(chat);
  useUnsentAnswers(chat, composer);

  const allItems = useMemo(
    () => buildTimeline(log, notifications, closed, compiles, tasks, { entries: stored, dialogs: [...closing, ...dialogs.filter((d) => d.state === 'open').map((d) => d.id)] }, changes),
    [log, notifications, closed, compiles, tasks, stored, closing, dialogs, changes],
  );
  const items = useMemo(() => (chat ? chatItems(allItems) : allItems), [chat, allItems]);
  // problems still listed per compile (a failed compile card says how many)
  const problems = useMemo(() => {
    const m = new Map<string, number>();
    for (const d of diagnostics) if (d.compileId) m.set(d.compileId, (m.get(d.compileId) ?? 0) + 1);
    return m;
  }, [diagnostics]);
  // a live compile card shows the compile's progress: the status list leaves out the same status (D8)
  const hasLiveCard = items.some((i) => i.kind === 'compile' && i.live);
  const shownStatuses = useMemo(() => (hasLiveCard ? statuses.filter((s) => s.key !== COMPILE_STATUS) : statuses), [hasLiveCard, statuses]);
  // open questions the user postponed with "Later", oldest first
  const hidden = useMemo(() => {
    const ids = new Set(hiddenIds);
    return dialogs.filter((d) => d.state === 'open' && ids.has(d.id)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }, [dialogs, hiddenIds]);

  // a pending message disappears once the server logged it (source user)
  const visiblePending = useMemo(
    () =>
      pending.filter(
        (p) => !log.some((l) => l.source === 'user' && l.text === p.text && Date.parse(l.createdAt) >= p.startedAt - ECHO_SKEW_MS),
      ),
    [pending, log],
  );
  useEffect(() => {
    if (pending.length === 0) return;
    if (visiblePending.length !== pending.length) {
      setPending(visiblePending);
      return;
    }
    // due when the oldest one expires (not a fresh TTL after every re-render: a chatty agent re-renders often)
    const oldest = Math.min(...pending.map((p) => p.startedAt));
    const due = Math.max(0, oldest + PENDING_TTL_MS - Date.now());
    const t = setTimeout(() => setPending((ps) => ps.filter((p) => Date.now() - p.startedAt < PENDING_TTL_MS)), due);
    return () => clearTimeout(t);
  }, [pending, visiblePending]);

  const send = useCallback(async (text: string, context: AgentMessageRequest['context'], keep?: false) => {
    const startedAt = Date.now();
    let sent: boolean;
    // the agent then speaks in plain words and builds what is asked for
    const view = context === undefined && !graphInView(useView.getState()) ? ('chat' as const) : undefined;
    try {
      // saves unsaved edits first: the agent reads the files
      sent = keep === false ? await sendToAgent(text, context, undefined, keep, view) : view ? await sendToAgent(text, context, undefined, undefined, view) : await sendToAgent(text, context);
    } catch (e) {
      notify(errorText(e), 'error', { title: 'Could not send the message' });
      throw e;
    }
    // the user cancelled overwriting changes on disk: nothing was sent — the composer keeps the text
    if (!sent) throw new Error('not sent');
    setPending((ps) => [...ps, { id: `pending-${++pendingSeq}`, text, startedAt }]);
    if (!useStore.getState().server?.agent.connected) setSentAlone((n) => n + 1);
  }, []);

  const autoStarting = useAutoStarting(now);
  const autoNotice = useAutoNoticeShown();
  const lost = useLostMessage();
  // a text that was cut is for the user to complete; a failed send says why itself
  const resend = !lost || pending.length > 0 ? null : () => (lost.cut ? composer.current?.suggest(lost.text) : void send(lost.text, lost.context).catch(() => {}));

  if (chat) {
    return (
      <ChatLayout
        rootRef={root}
        composer={composer}
        items={items}
        pending={visiblePending}
        problems={problems}
        more={more && stored.length > 0}
        statuses={statuses}
        dialogs={dialogs}
        hidden={hidden}
        now={now}
        loaded={loaded}
        sentAlone={sentAlone}
        onResend={resend}
        onSend={send}
      />
    );
  }

  const showCard = (!connected && !autoStarting) || helpOpen || launching;

  return (
    <Box
      data-tour="agent"
      sx={{
        height: '100%',
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        // a size container: the layout adapts to the panel's width AND height (the bottom dock is short)
        containerType: 'size',
        '& .agent-layout': { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
        // narrow: info on top; it may take more room while the connection help is showing
        '& .agent-info': { maxHeight: showCard ? '65%' : autoNotice ? '55%' : '45%', borderBottom: 1, borderColor: 'divider' },
        // narrow and short (e.g. a small window): keep the conversation visible — info shrinks to its essentials
        '@container (max-width: 599.98px) and (max-height: 360px)': {
          '& .agent-info': { maxHeight: showCard ? '50%' : '34%', py: 0.75 },
          '& .presence-sub, & .presence-transport': { display: 'none' },
        },
        '@container (min-width: 600px)': {
          '& .agent-layout': { flexDirection: 'row-reverse' },
          // the connection help needs room to read (and there is little conversation without an agent)
          '& .agent-info': { maxHeight: 'none', width: showCard ? 'min(400px, 50%)' : 272, flexShrink: 0, borderBottom: 0, borderLeft: 1, borderColor: 'divider' },
        },
        '@container (min-width: 960px)': { '& .agent-info': { width: showCard ? 400 : 320 } },
      }}
    >
      <Box className="agent-layout">
        <Box className="agent-info" sx={{ overflowY: 'auto', p: 1.25, display: 'flex', flexDirection: 'column', gap: 1.5, flexShrink: 0 }}>
          <PresenceCard agent={agent} pendingEvents={pendingEvents} openTasks={openTasks({ tasks })} now={now} starting={autoStarting} onToggleHelp={() => setHelpOpen((v) => !v)} helpOpen={helpOpen} />
          <AiStoppedNotice />
          <AutoStartNotice terminalButton={!connected} inPanel />
          {showCard && <AgentLauncher dense />}
          <OpenQuestions dialogs={hidden} now={now} />
          <StatusList statuses={shownStatuses} now={now} />
        </Box>
        <Box sx={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          <AgentTimeline items={items} pending={visiblePending} problems={problems} more={more && stored.length > 0} last={
              (guide || resend) && (
                <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
                  {resend && !guide?.card.resend && <LostNotice onResend={resend} />}
                  {guide && <GuideCard guide={guide} composer={composer} onResend={resend} />}
                </Box>
              )
            } />
          <CompileUpdatesAnnouncer items={items} loaded={loaded} />
          <Composer ref={composer} onSend={send} agentConnected={connected} />
        </Box>
      </Box>
    </Box>
  );
}
