/**
 * Status bar (spec §7.1): thin busy bar on top while anything is busy · agent presence · statuses
 * (spinner, text, %) · connection state | saving · pending questions · problem counts · git head ·
 * preview link. Purely informational — never blocks interaction.
 *
 * *(M5, spec §11)* While no agent is connected: **Start agent** — a menu with Claude Code / Codex /
 * *(OpenCode)* OpenCode (their state from `GET /api/agents/available`; once that list loaded, only the CLIs it
 * contains — an older server has no OpenCode; a ready one starts in a terminal tab — or shows its tab when it
 * already runs there —, a missing or outdated one opens the Agent panel's launcher on it) and Manual
 * instructions…; while a launch runs it shows its progress (*Starting OpenCode…*) and a click shows the agent's
 * terminal. Terminals unavailable → "Connect agent" (Agent panel).
 *
 * *(M6, spec §6.5)* The agent item says how the agent is connected (`AgentPresence.transport`): a tiny
 * "MCP" tag for an agent connected via MCP (the command-line client, the classic way, gets none) and, for
 * both, a sentence in its tooltip ("Claude Code is connected via MCP.") — `panels/agent/transport.tsx`.
 *
 * *(M7, spec §13.6, §13.8)* `↑N` next to the git head: saved commits not pushed yet (click = Push), and the push /
 * pull running now. In the cloud: the connection items speak of "your workspace", and once the session ended
 * (signed out, access removed, workspace stopped) one item says so — click shows the dialog again — and Start agent
 * and `↑N` are gone (both would only fail).
 *
 * *(background tasks, spec §6.6)* After the statuses, `status-tasks`: the open tasks without a compile ("2 tasks", their
 * titles in the tooltip; a spinner while one runs); a click opens the Agent panel. A compile's task shows as its `compile` status.
 *
 * *(Publishing, spec §13.13)* After the preview link, `status-site`: "Published" with a globe while this project is
 * published and served — a new-tab link to the site (`safeHttpUrl`), its build in the tooltip. From the gateway's
 * `me.publish` (`cloud/publish.ts`), never from the workspace's `HostedInfo`.
 *
 * *(halugraph AI, spec §13.17 The launcher)* The menu's OpenCode entry goes through the one-click rule
 * (`opencodeOneClick`): it reads "OpenCode (halugraph AI)" when it would start OpenCode with halugraph AI (remembered and
 * offered now); nothing remembered while halugraph AI is offered, or a remembered halugraph AI that is not offered now,
 * starts nothing — the Agent panel opens on OpenCode with a toast that says why.
 *
 * *(installers, spec §7.7, §14.5, §14.7)* After File → Stop halugraph… (`commands/stop.ts`) the item `status-stopped`
 * says `stoppedStatus` with the root quoted for the user's shell, in place of `Reconnecting…` (Start agent and `↑N` go:
 * both would only fail); when the connection comes
 * back after it dropped (the project was started again) the page is live again (`nextStopped`). An installed copy whose
 * `current` moved on (`ProjectInfo.install`) gets the `updateReady` info toast once per page load (`useUpdateNotice`;
 * App mounts it, so it works without this bar too).
 *
 * *(chat first)* {@link ConnectionStatus} — signed out, unreachable, stopped, reconnecting — also stands in the simple
 * view's top bar (`SimpleBar.tsx`), which has no status bar.
 */
import { useEffect, useId, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import { Box, ButtonBase, CircularProgress, Divider, LinearProgress, ListItemIcon, ListItemText, ListSubheader, Menu, MenuItem, Tooltip } from '@mui/material';
import { alpha } from '@mui/material/styles';
import CheckCircleOutlined from '@mui/icons-material/CheckCircleOutlined';
import CloudOff from '@mui/icons-material/CloudOff';
import CloudUploadOutlined from '@mui/icons-material/CloudUploadOutlined';
import LockOutlined from '@mui/icons-material/LockOutlined';
import CommitOutlined from '@mui/icons-material/CommitOutlined';
import ErrorOutlined from '@mui/icons-material/ErrorOutlined';
import HelpOutlined from '@mui/icons-material/HelpOutlined';
import OpenInNew from '@mui/icons-material/OpenInNew';
import PublicOutlined from '@mui/icons-material/PublicOutlined';
import AutoAwesomeOutlined from '@mui/icons-material/AutoAwesomeOutlined';
import CodeOutlined from '@mui/icons-material/CodeOutlined';
import HubOutlined from '@mui/icons-material/HubOutlined';
import MenuBookOutlined from '@mui/icons-material/MenuBookOutlined';
import PlayArrowRounded from '@mui/icons-material/PlayArrowRounded';
import PowerSettingsNew from '@mui/icons-material/PowerSettingsNew';
import MarkChatUnreadOutlined from '@mui/icons-material/MarkChatUnreadOutlined';
import QuestionAnswerOutlined from '@mui/icons-material/QuestionAnswerOutlined';
import WarningAmberOutlined from '@mui/icons-material/WarningAmberOutlined';
import type { AgentCli, AgentPresence, StatusEntry } from '../../shared/types';
import { AGENT_LABEL, HALUGRAPH_AI_STATUS_LABEL, agentTerminals, cliStatus, isAgentCli, launchPhase, terminalsOf } from '../launcher/model';
import { chooseLauncherOption, opencodeOneClick, openAgentTerminal, startAgent, startOpenCodeOneClick, useAgentsAvailable, useLauncher, useLauncherChoice, useOffer, useOfferedChoices } from '../launcher/state';
import { useNow } from '../panels/compiles/CompileStateChip';
import { useHosted } from '../cloud/hosted';
import { useCloudMe } from '../cloud/usage';
import { PUBLISH_TEXT, usePublishView } from '../cloud/publish';
import { SESSION_END_TEXT, setSessionDialogHidden, useCloudSession } from '../cloud/session';
import { runCommand } from '../commands/registry';
import { nextStopped, stoppedText, useStopped } from '../commands/stop';
import { updateReadyText } from '../panels/welcome/model';
import { useTerminalShell } from '../state/terminalShell';
import { aheadItem } from '../git/model';
import { useGit } from '../git/state';
import { shownTransport, transportSentence } from '../panels/agent/transport';
import { allProblems, isBusy, latestPreviewUrl, openTasks, presenceLabel, presenceOf, problemCounts, splitDialogs, tasksLabel, tasksLine, visibleStatuses, waitingDialogs } from '../state/selectors';
import { safeHttpUrl } from '../state/safeUrl';
import { useStore } from '../state/store';
import { notify, useUi } from '../state/ui';
import { workbench } from '../state/workbench';
import { say } from '../brand';

/** *(installers)* The update-ready toast was shown on this page (spec §14.7: once per page load). */
let updateNoticeShown = false;

/** Tests: the page is fresh again. */
export function resetUpdateNoticeForTests(): void {
  updateNoticeShown = false;
}

/** *(installers, spec §14.7)* `updateReady` once per page load when the installed copy's `current` moved on. */
export function useUpdateNotice(): void {
  const text = useStore((s) => updateReadyText(s.server?.project.install));
  useEffect(() => {
    if (!text || updateNoticeShown) return;
    updateNoticeShown = true;
    notify(text, 'info');
  }, [text]);
}

/** *(installers, spec §14.5)* The stopped line (after File → Stop halugraph…), or null; follows the connection. */
export function useStoppedLine(wsConnected: boolean): string | null {
  const stopped = useStopped((s) => s.stopped);
  const { shell } = useTerminalShell();
  useEffect(() => {
    const next = nextStopped(useStopped.getState().stopped, wsConnected);
    if (next !== useStopped.getState().stopped) useStopped.setState({ stopped: next });
  }, [wsConnected, stopped]);
  return stopped ? stoppedText(stopped.root, shell) : null;
}

/**
 * Hover overlay for clickable status bar items: light on the dark bar and on the accent (busy)
 * bar, dark on the near-white light-theme bar (a white overlay would be invisible there).
 */
export function statusHoverColor(mode: 'dark' | 'light', busy: boolean): string {
  return busy || mode === 'dark' ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.07)';
}

interface ItemProps {
  children: ReactNode;
  tooltip?: string;
  onClick?: (e: MouseEvent<HTMLElement>) => void;
  href?: string;
  testId?: string;
  ariaLabel?: string;
  color?: string;
  /** A menu button: its aria-haspopup / aria-expanded / aria-controls. */
  menu?: { open: boolean; id: string };
  fontWeight?: number;
  /** Extra `data-*` attributes (undefined values are left out). */
  data?: Record<`data-${string}`, string | undefined>;
}

function Item({ children, tooltip, onClick, href, testId, ariaLabel, color, menu, fontWeight, data }: ItemProps) {
  const sx = {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    height: '100%',
    px: 0.875,
    fontSize: 12,
    fontFamily: 'inherit',
    lineHeight: 1,
    whiteSpace: 'nowrap' as const,
    color: color ?? 'inherit',
    fontWeight,
    textDecoration: 'none',
    '& svg': { fontSize: 14 },
    '&:hover': onClick || href ? { bgcolor: 'var(--hlg-status-hover)' } : undefined,
    '&.Mui-focusVisible': { outline: '1px solid currentColor', outlineOffset: -2 },
  };
  const content =
    onClick || href ? (
      <ButtonBase
        component={href ? 'a' : 'button'}
        {...(href ? { href, target: '_blank', rel: 'noopener noreferrer' } : { onClick })}
        data-testid={testId}
        aria-label={ariaLabel}
        {...data}
        {...(menu ? { 'aria-haspopup': 'menu' as const, 'aria-expanded': menu.open, 'aria-controls': menu.open ? menu.id : undefined } : {})}
        sx={sx}
      >
        {children}
      </ButtonBase>
    ) : (
      <Box component="span" data-testid={testId} aria-label={ariaLabel} {...data} sx={sx}>
        {children}
      </Box>
    );
  return tooltip ? <Tooltip title={tooltip}>{content}</Tooltip> : content;
}

function StatusItem({ status }: { status: StatusEntry }) {
  const pct = typeof status.progress === 'number' && Number.isFinite(status.progress) ? Math.round(Math.min(1, Math.max(0, status.progress)) * 100) : null;
  return (
    <Item tooltip={`${status.key}: ${status.text}`} testId={`status-${status.key}`}>
      {status.state === 'busy' && <CircularProgress size={11} thickness={5} color="inherit" />}
      {status.state === 'error' && <ErrorOutlined />}
      {status.state === 'done' && <CheckCircleOutlined />}
      <Box component="span" sx={{ maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis' }}>
        {status.text}
      </Box>
      {pct !== null && (
        <>
          <LinearProgress
            variant="determinate"
            value={pct}
            color="inherit"
            aria-label={`${status.text} progress`}
            sx={{ width: 44, height: 3, borderRadius: 2, opacity: 0.85 }}
          />
          <span>{pct}%</span>
        </>
      )}
    </Item>
  );
}

/**
 * The agent item's tooltip: how the agent is connected (M6) and what is queued for it; "Agent panel"
 * when there is nothing to say.
 */
export function agentItemTooltip(agent: AgentPresence | null | undefined, pending: number): string {
  const transport = shownTransport(agent);
  const queued = pending > 0 ? `${pending} event${pending === 1 ? '' : 's'} queued for the agent` : '';
  if (!transport) return queued || 'Agent panel';
  return `${transportSentence(transport, agent?.name)}${queued ? ` ${queued}.` : ''} Click for the Agent panel.`;
}

/** The tiny "MCP" tag after the presence label: the bar's own text colour (also on the busy accent bar). */
function TransportTag() {
  return (
    <Box
      component="span"
      data-testid="status-agent-transport"
      sx={{
        ml: 0.25,
        px: 0.375,
        height: 13,
        display: 'inline-flex',
        alignItems: 'center',
        fontSize: 9.5,
        fontWeight: 600,
        letterSpacing: '0.04em',
        lineHeight: 1,
        borderRadius: 0.5,
        border: '1px solid currentColor',
        opacity: 0.72,
      }}
    >
      MCP
    </Box>
  );
}

const MENU_ICON: Record<AgentCli, typeof AutoAwesomeOutlined> = { claude: AutoAwesomeOutlined, codex: CodeOutlined, opencode: HubOutlined };

/** "Start agent" (no agent connected): a menu of the launcher's options, or the launch in progress. */
function StartAgentItem({ busy }: { busy: boolean }) {
  const project = useStore((s) => s.server?.project);
  const terminals = useStore((s) => s.server?.terminals);
  const presence = useStore((s) => s.server?.agent);
  const pending = useLauncher((s) => s.pending);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const menuId = useId();
  const available = terminalsOf(project).available;
  const { agents, loading, error } = useAgentsAvailable(available && !!anchor);
  const { remembered } = useLauncherChoice();
  // *(brands)* only what the site offers
  const { offer, restart, nothing } = useOffer();
  const choices = useOfferedChoices();
  const manual = choices.includes('manual');
  // *(halugraph AI)* re-render when the gateway's answer changes: the OpenCode entry says what one click starts
  useCloudMe((s) => s.me?.ai);
  const now = useNow(!!pending, 1000);
  const color = busy ? undefined : 'primary.main';

  if (pending) {
    const p = launchPhase(pending, terminals, presence, now);
    const name = AGENT_LABEL[pending.agent];
    if (p.phase === 'exited' || p.phase === 'failed') {
      return (
        <Item testId="status-start-agent" color={busy ? undefined : 'error.main'} tooltip="Show the Agent panel" onClick={() => workbench.showPanel('agent')}>
          <ErrorOutlined />
          {name} did not start
        </Item>
      );
    }
    if (p.phase !== 'connected') {
      const terminal = 'terminal' in p ? p.terminal : undefined;
      return (
        <Item
          testId="status-start-agent"
          tooltip={terminal ? `Show ${name}'s terminal — answer its questions there` : 'Opening a terminal…'}
          onClick={() => (terminal ? openAgentTerminal(terminal.id) : workbench.showPanel('agent'))}
        >
          <CircularProgress size={11} thickness={5} color="inherit" />
          Starting {name}…
        </Item>
      );
    }
    return null;
  }

  if (!available) {
    return (
      <Item testId="status-start-agent" color={color} fontWeight={600} tooltip="How to connect the compiler agent" onClick={() => workbench.showPanel('agent')}>
        <PlayArrowRounded />
        Connect agent
      </Item>
    );
  }

  const close = () => setAnchor(null);
  const runningOf = (id: AgentCli) => agentTerminals(terminals, id).find((t) => t.running);
  const pick = (id: AgentCli) => {
    close();
    const status = cliStatus(agents?.find((a) => a.id === id), loading || (!agents && !error));
    const running = runningOf(id);
    // already running in a tab (at its first-run question?): show it rather than start a second one
    if (running) openAgentTerminal(running.id);
    // *(halugraph AI)* OpenCode: halugraph AI only when remembered and offered now, else the panel says why
    else if (id === 'opencode' && (status === 'ready' || status === 'unknown')) startOpenCodeOneClick();
    else if (status === 'ready' || status === 'unknown') void startAgent(id);
    else {
      chooseLauncherOption(id);
      workbench.showPanel('agent');
    }
  };
  return (
    <>
      <Item
        testId="status-start-agent"
        color={color}
        fontWeight={600}
        tooltip="Start the compiler agent in a terminal tab"
        menu={{ open: !!anchor, id: menuId }}
        onClick={(e) => setAnchor(e.currentTarget)}
      >
        <PlayArrowRounded />
        Start agent
      </Item>
      <Menu
        id={menuId}
        anchorEl={anchor}
        open={!!anchor}
        onClose={close}
        anchorOrigin={{ vertical: 'top', horizontal: 'left' }}
        transformOrigin={{ vertical: 'bottom', horizontal: 'left' }}
        slotProps={{ list: { 'aria-label': 'Start agent', dense: true, sx: { minWidth: 240 } } }}
      >
        <ListSubheader sx={{ lineHeight: '28px', fontSize: 11.5, bgcolor: 'transparent' }}>Start the compiler agent</ListSubheader>
        {offer !== null && choices.length === 0 && !restart && (
          <MenuItem disabled sx={{ whiteSpace: 'normal' }}>
            {nothing}
          </MenuItem>
        )}
        {restart && (
          // the Agent panel has the button
          <MenuItem
            sx={{ whiteSpace: 'normal' }}
            onClick={() => {
              close();
              workbench.showPanel('agent');
            }}
          >
            {restart}
          </MenuItem>
        )}
        {choices.filter(isAgentCli).map((id) => {
          const info = agents?.find((a) => a.id === id);
          const status = cliStatus(info, loading || (!agents && !error));
          const Icon = MENU_ICON[id];
          // *(halugraph AI)* what one click would start
          const oneClick = id === 'opencode' ? opencodeOneClick() : null;
          const label = oneClick && 'start' in oneClick && oneClick.start === 'halugraph' ? HALUGRAPH_AI_STATUS_LABEL : AGENT_LABEL[id];
          const secondary = runningOf(id)
            ? 'Running in a terminal tab — show it'
            : status === 'checking'
              ? 'Checking…'
              : status === 'ready'
                ? `Ready${info?.version ? ` · ${info.version}` : ''}`
                : status === 'missing'
                  ? 'Not installed — how to install'
                  : status === 'outdated'
                    ? 'Needs an update — how to update'
                    : 'Unknown — could not check';
          return (
            <MenuItem key={id} onClick={() => pick(id)} disabled={status === 'checking'} selected={remembered === id}>
              <ListItemIcon>
                <Icon fontSize="small" />
              </ListItemIcon>
              <ListItemText primary={label} secondary={secondary} slotProps={{ secondary: { sx: { fontSize: 11.5, color: status === 'outdated' ? 'warning.main' : undefined } } }} />
            </MenuItem>
          );
        })}
        {manual && <Divider />}
        {manual && (
          <MenuItem
            selected={remembered === 'manual'}
            onClick={() => {
              close();
              chooseLauncherOption('manual');
              workbench.showPanel('agent');
            }}
          >
            <ListItemIcon>
              <MenuBookOutlined fontSize="small" />
            </ListItemIcon>
            <ListItemText primary="Manual instructions…" />
          </MenuItem>
        )}
      </Menu>
    </>
  );
}

/** *(M7)* `↑N` (click = Push) or the push / pull running now. */
function GitItem({ busy }: { busy: boolean }) {
  const info = useGit((s) => s.info);
  const running = useGit((s) => s.running);
  if (running) {
    const word = running.kind === 'pull' ? 'Pulling…' : running.kind === 'import' ? 'Importing…' : 'Pushing…';
    return (
      <Item testId="status-git" tooltip={running.progress ?? word} data={{ 'data-state': 'running' }}>
        <CircularProgress size={11} thickness={5} color="inherit" />
        {word}
      </Item>
    );
  }
  const ahead = aheadItem(info);
  if (!ahead) return null;
  return (
    <Item testId="status-git" tooltip={ahead.tooltip} ariaLabel={ahead.tooltip} onClick={() => void runCommand('git.push')} color={busy ? undefined : 'info.main'} data={{ 'data-state': 'ahead' }}>
      <CloudUploadOutlined />
      {ahead.text}
    </Item>
  );
}

/** Whether {@link ConnectionStatus} has something to say. */
export function useConnectionTrouble(stoppedLine: string | null): boolean {
  const lost = useStore((s) => s.loadError !== null || (s.ready && !s.wsConnected));
  const ended = useCloudSession((s) => s.ended !== null);
  return lost || ended || stoppedLine !== null;
}

/**
 * What is wrong with the connection, or nothing: the session ended (a click shows its dialog again), the server cannot
 * be reached, halugraph was stopped from this page, or live updates are paused.
 */
export function ConnectionStatus({ busy = false, stoppedLine }: { busy?: boolean; stoppedLine: string | null }) {
  const ready = useStore((s) => s.ready);
  const loadError = useStore((s) => s.loadError);
  const wsConnected = useStore((s) => s.wsConnected);
  const hosted = useHosted();
  const ended = useCloudSession((s) => s.ended);
  return (
    <>
      {ended && (
        <Item testId="status-session" color={busy ? undefined : 'error.main'} tooltip={SESSION_END_TEXT[ended].title} onClick={() => setSessionDialogHidden(false)} data={{ 'data-ended': ended }}>
          <LockOutlined />
          {SESSION_END_TEXT[ended].short}
        </Item>
      )}
      {loadError && !ended && (
        <Item color={busy ? undefined : 'error.main'} tooltip={loadError}>
          <CloudOff />
          {hosted ? 'Cannot reach your workspace' : say('Cannot reach the halugraph server')}
        </Item>
      )}
      {stoppedLine && !ended && (
        <Item testId="status-stopped" tooltip={stoppedLine} color={busy ? undefined : 'text.secondary'}>
          <PowerSettingsNew />
          <Box component="span" sx={{ maxWidth: 'min(720px, 60vw)', overflow: 'hidden', textOverflow: 'ellipsis' }}>
            {stoppedLine}
          </Box>
        </Item>
      )}
      {ready && !wsConnected && !loadError && !ended && !stoppedLine && (
        <Item tooltip={hosted ? 'Lost the connection to your workspace — live updates are paused until it is back' : 'Live updates are paused until the connection is back'}>
          <CloudOff />
          Reconnecting…
        </Item>
      )}
    </>
  );
}

export function StatusBar() {
  const server = useStore((s) => s.server);
  const validation = useStore((s) => s.validation);
  const ready = useStore((s) => s.ready);
  const loadError = useStore((s) => s.loadError);
  const wsConnected = useStore((s) => s.wsConnected);
  const saving = useStore((s) => s.saving);
  const hiddenIds = useUi((s) => s.hiddenDialogs);
  const unhide = useUi((s) => s.unhideDialogs);

  const busy = isBusy(server);
  const counts = useMemo(() => problemCounts(allProblems(validation, server)), [validation, server]);
  // *(Agent says)* postponed questions and messages to read, counted apart ("1 question · 1 message")
  const waiting = waitingDialogs(splitDialogs(server, hiddenIds).hidden);
  const statuses = visibleStatuses(server);
  const tasks = openTasks(server).filter((t) => !t.compileId);
  const presence = presenceOf(server?.agent);
  const transport = shownTransport(server?.agent);
  const preview = latestPreviewUrl(server);
  const pending = server?.pendingEvents ?? 0;
  const launching = useLauncher((s) => s.pending !== null);
  const hosted = useHosted();
  const ended = useCloudSession((st) => st.ended);
  // (Publishing) this project's site, from the gateway's me.publish (never HostedInfo)
  const site = usePublishView()?.site ?? null;
  const siteHref = site?.url ? safeHttpUrl(site.url) : null;
  // *(installers)* stopped from this page
  const stoppedLine = useStoppedLine(wsConnected);

  return (
    <Box
      component="footer"
      data-tour="statusbar"
      data-busy={busy ? 'true' : 'false'}
      sx={(t) => ({
        '--hlg-status-hover': statusHoverColor(t.palette.mode, busy),
        position: 'relative',
        flexShrink: 0,
        height: 24,
        display: 'flex',
        alignItems: 'stretch',
        px: 0.5,
        bgcolor: busy ? t.palette.hlg.statusBarBusy : t.palette.hlg.statusBar,
        color: busy ? '#ffffff' : t.palette.hlg.statusBarText,
        borderTop: `1px solid ${busy ? t.palette.hlg.statusBarBusy : t.palette.hlg.border}`,
        transition: 'background-color 200ms ease, color 200ms ease',
        userSelect: 'none',
        overflow: 'hidden',
      })}
    >
      {busy && (
        <LinearProgress
          data-testid="busy-bar"
          aria-label="Working"
          sx={(t) => ({
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: 2,
            bgcolor: 'transparent',
            '& .MuiLinearProgress-bar': { bgcolor: alpha(t.palette.common.white, 0.85) },
          })}
        />
      )}

      <Item
        testId="status-agent"
        onClick={() => workbench.showPanel('agent')}
        tooltip={agentItemTooltip(server?.agent, pending)}
        data={{ 'data-transport': transport ?? undefined }}
      >
        <Box
          component="span"
          aria-hidden="true"
          sx={{ fontSize: 11, color: busy ? 'inherit' : presence === 'waiting' ? 'success.main' : presence === 'connected' ? 'info.main' : 'text.disabled' }}
        >
          {presence === 'none' ? '○' : '●'}
        </Box>
        {presenceLabel(server?.agent)}
        {transport === 'mcp' && <TransportTag />}
      </Item>
      {server && !ended && !stoppedLine && (presence === 'none' || launching) && <StartAgentItem busy={busy} />}

      <ConnectionStatus busy={busy} stoppedLine={stoppedLine} />

      {statuses.map((s) => (
        <StatusItem key={s.key} status={s} />
      ))}
      {tasks.length > 0 && (
        <Item testId="status-tasks" onClick={() => workbench.showPanel('agent')} tooltip={tasks.map((t) => (t.state === 'blocked' ? `${t.title} (needs an answer)` : t.title)).join(', ')} ariaLabel={tasksLine(tasks)}>
          {tasks.some((t) => t.state === 'running') ? <CircularProgress size={11} thickness={5} color="inherit" /> : <HelpOutlined />}
          {tasksLabel(tasks.length)}
        </Item>
      )}

      <Box sx={{ flex: 1 }} />

      {saving && (
        <Item>
          <CircularProgress size={11} thickness={5} color="inherit" />
          Saving…
        </Item>
      )}

      {waiting.label && (
        <Item
          testId="status-questions"
          onClick={unhide}
          tooltip={waiting.questions ? 'The agent is waiting for your answer — click to show' : 'The agent has a message for you — click to show'}
        >
          {waiting.questions ? <QuestionAnswerOutlined /> : <MarkChatUnreadOutlined />}
          {waiting.label}
        </Item>
      )}

      <Item
        testId="status-problems"
        onClick={() => workbench.showPanel('problems')}
        ariaLabel={`Problems: ${counts.errors} error${counts.errors === 1 ? '' : 's'}, ${counts.warnings} warning${counts.warnings === 1 ? '' : 's'}`}
        tooltip="Problems"
      >
        <ErrorOutlined sx={{ color: !busy && counts.errors ? 'error.main' : 'inherit' }} />
        <span data-testid="count-errors">{counts.errors}</span>
        <WarningAmberOutlined sx={{ ml: 0.5, color: !busy && counts.warnings ? 'warning.main' : 'inherit' }} />
        <span data-testid="count-warnings">{counts.warnings}</span>
      </Item>

      {server?.head && (
        <Item tooltip="Git HEAD (every save is a commit)" testId="status-head">
          <CommitOutlined />
          {server.head}
        </Item>
      )}
      {!ended && !stoppedLine && <GitItem busy={busy} />}

      {preview && (
        <Item href={preview} tooltip={`Open the latest build: ${preview}`} ariaLabel="Open preview in a new tab" testId="status-preview">
          <OpenInNew />
          preview/latest
        </Item>
      )}
      {site?.url && siteHref && (
        <Item href={siteHref} tooltip={PUBLISH_TEXT.statusTooltip(site.url, site.compile)} ariaLabel="Open the published site in a new tab" testId="status-site">
          <PublicOutlined />
          {PUBLISH_TEXT.statusLabel}
        </Item>
      )}
    </Box>
  );
}
