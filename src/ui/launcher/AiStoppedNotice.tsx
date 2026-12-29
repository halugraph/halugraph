/**
 * *(halugraph AI, spec §13.17 The launcher)* "OpenCode stopped": halugraph AI refused a request that OpenCode does
 * not retry (a budget used up, Google's daily limit, …) and OpenCode stopped — while its MCP pipe keeps the agent
 * "connected", so nothing else in the editor would say so.
 *
 * - The watch (`useAiStoppedWatch`, mounted once — App.tsx): while a terminal runs OpenCode with halugraph
 *   AI, `me` is asked every minute (cloud/usage.ts `startAiMePolling`); when `me.ai.problem` appears, or a
 *   `me.ai.lastError` newer than that terminal's start and than the last dismissal (model.ts `aiStoppedOf`), a warning
 *   toast says so once (its id is the notice's key) with **Open terminal**, **Cancel compile** (while a compile is queued
 *   or running) and **Use your own AI**.
 * - The notice (`<AiStoppedNotice />`, the Agent panel): "OpenCode stopped: <text>" with the same actions and **Hide**
 *   (dismissed: that problem and that error stay away; a newer one shows). **Use your own AI** closes the halugraph AI
 *   terminal (no question: the button says it) and starts OpenCode with its own AI (`startAgent('opencode')`, which
 *   remembers `own`); the notice then says "Compile again once your own AI is connected" until hidden. Either of them
 *   in the panel takes the toast away too (its bell entry keeps no actions: they would act on a closed terminal).
 *
 * *(brands, spec §13.18)* **Use your own AI** is only there when the site's list of AIs has `opencode`; with `claude` or `codex` but
 * not `opencode` the button is **Choose another AI** (it opens the launcher), and with the site's own AI alone there is none.
 *
 * Hosted pages only: a local page has no `me`, and no terminal runs with halugraph AI there.
 */
import { useEffect } from 'react';
import { Box, Button, Typography } from '@mui/material';
import WarningAmberOutlined from '@mui/icons-material/WarningAmberOutlined';
import TerminalOutlined from '@mui/icons-material/TerminalOutlined';
import { alpha } from '@mui/material/styles';
import { create } from 'zustand';
import type { CloudAiInfo } from '../../shared/cloudApi';
import { ownAiOffered, type AgentOffer } from '../../shared/offeredAgents';
import { useCloudMe } from '../cloud/usage';
import { runCommand } from '../commands/registry';
import { activeCompiles } from '../state/selectors';
import { useStore } from '../state/store';
import { notify, updateToast, useUi, type ToastAction } from '../state/ui';
import { closeTerminal } from '../terminal/terminals';
import { AI_STOPPED_TITLE, AI_SWITCHED_TEXT, aiStoppedOf, saveAiChoice, type AiStopped, type AiStoppedDismissed } from './model';
import { showConnect } from './connect';
import { offerNow, openAgentTerminal, startAgent, useOffer } from './state';

interface AiStoppedState {
  dismissed: AiStoppedDismissed;
  /** After **Use your own AI**: what had stopped OpenCode (the notice then says to compile again). */
  switched: AiStopped | null;
}

const INITIAL: AiStoppedState = { dismissed: { errorAt: null, problem: null }, switched: null };

export const useAiStopped = create<AiStoppedState>()(() => ({ ...INITIAL, dismissed: { ...INITIAL.dismissed } }));

export function resetAiStoppedForTests(): void {
  useAiStopped.setState({ ...INITIAL, dismissed: { ...INITIAL.dismissed } }, true);
}

const OPEN_TERMINAL = 'Open terminal';
const CANCEL_COMPILE = 'Cancel compile';
const USE_OWN_AI = 'Use your own AI';
/** *(brands)* **Use your own AI** starts OpenCode with the user's own model: only where the site offers that. */
const ownListed = (shown: AgentOffer) => shown === null || shown.includes('opencode');
const CHOOSE_OTHER = 'Choose another AI';
const otherListed = (shown: AgentOffer) => !ownListed(shown) && ownAiOffered(shown);

/** The notice to show now (null: none), from the gateway's `me.ai`, the server's terminals and what was dismissed. */
export function useAiStoppedNotice(): AiStopped | null {
  const ai = useCloudMe((s) => s.me?.ai);
  const terminals = useStore((s) => s.server?.terminals);
  const dismissed = useAiStopped((s) => s.dismissed);
  return aiStoppedOf(ai, terminals, dismissed);
}

/** The toast's id for a notice (once per notice). */
const toastId = (stopped: AiStopped) => `ai-stopped:${stopped.key}`;

/** The toast of a notice that was handled in the panel goes, and its bell entry keeps no actions (its terminal is gone). */
function retireToast(stopped: AiStopped | null): void {
  if (!stopped) return;
  updateToast(toastId(stopped), { actions: [] });
  useUi.getState().dismissToast(toastId(stopped));
}

/** Hide a notice: its problem and the error of that moment stay away (a newer error shows again); its toast goes too. */
function dismiss(stopped: AiStopped | null, ai: CloudAiInfo | undefined): void {
  retireToast(stopped);
  useAiStopped.setState((s) => {
    const at = ai?.lastError?.at ?? null;
    const errorAt = at !== null && (s.dismissed.errorAt === null || Date.parse(at) > Date.parse(s.dismissed.errorAt)) ? at : s.dismissed.errorAt;
    return { dismissed: { errorAt, problem: ai?.problem?.code ?? (stopped?.key.startsWith('problem:') ? stopped.code : s.dismissed.problem) }, switched: null };
  });
}

/**
 * **Use your own AI**: close the halugraph AI terminal (it ends OpenCode and its MCP pipe), then start OpenCode with its
 * own AI. Remembered as the sub-choice, so one-click starts start it from now on.
 */
export async function switchToOwnAi(stopped: AiStopped): Promise<void> {
  const ai = useCloudMe.getState().me?.ai;
  dismiss(stopped, ai);
  useAiStopped.setState({ switched: stopped });
  await closeTerminal(stopped.terminalId, { force: true });
  saveAiChoice(useStore.getState().server?.project.root, 'own');
  await startAgent('opencode');
}

/** The existing Run › Cancel compile (it cancels the running compile, else the newest queued one). */
function cancelCompile(): void {
  void runCommand('run.cancelCompile');
}

/** Toast actions for a notice (Cancel compile only while a compile is queued or running). */
function toastActions(stopped: AiStopped): ToastAction[] {
  const compiling = activeCompiles(useStore.getState().server).length > 0;
  return [
    { label: OPEN_TERMINAL, run: () => openAgentTerminal(stopped.terminalId) },
    ...(compiling ? [{ label: CANCEL_COMPILE, run: cancelCompile }] : []),
    ...(ownListed(offerNow().shown) ? [{ label: USE_OWN_AI, run: () => void switchToOwnAi(stopped) }] : []),
    ...(otherListed(offerNow().shown) ? [{ label: CHOOSE_OTHER, run: showConnect }] : []),
  ];
}

/**
 * The toast, once per notice (mounted once: layout/StatusBar.tsx). Also forgets a dismissed problem once it is gone,
 * so the next one shows.
 */
export function useAiStoppedWatch(): void {
  const stopped = useAiStoppedNotice();
  const problem = useCloudMe((s) => s.me?.ai?.problem?.code);
  useEffect(() => {
    if (!problem && useAiStopped.getState().dismissed.problem !== null) useAiStopped.setState((s) => ({ dismissed: { ...s.dismissed, problem: null } }));
  }, [problem]);
  const key = stopped?.key;
  useEffect(() => {
    if (!stopped) return;
    // the id makes it once per notice (a second notify with it is ignored)
    notify(stopped.text, 'warning', { id: toastId(stopped), title: AI_STOPPED_TITLE, actions: toastActions(stopped), persist: true });
    // once per notice (its key), not per poll
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
}

/** The Agent panel's notice (null while there is nothing to say). */
export function AiStoppedNotice() {
  const stopped = useAiStoppedNotice();
  const switched = useAiStopped((s) => s.switched);
  const ai = useCloudMe((s) => s.me?.ai);
  const compiling = useStore((s) => activeCompiles(s.server ?? null).length > 0);
  const offered = useOffer().shown;
  const own = ownListed(offered);
  const shown = stopped ?? switched;
  if (!shown) return null;
  const after = !stopped && switched !== null;
  return (
    <Box
      data-testid="ai-stopped"
      role="status"
      sx={(t) => ({
        display: 'flex',
        gap: 1,
        alignItems: 'flex-start',
        px: 1.25,
        py: 1,
        borderRadius: 1.25,
        fontSize: 12.5,
        lineHeight: 1.45,
        border: `1px solid ${alpha(t.palette.warning.main, 0.35)}`,
        bgcolor: alpha(t.palette.warning.main, t.palette.mode === 'dark' ? 0.08 : 0.06),
        '& > svg': { fontSize: 17, mt: '1px', color: 'warning.main', flexShrink: 0 },
      })}
    >
      <WarningAmberOutlined />
      <Box sx={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
        <Typography variant="body2" component="div" sx={{ overflowWrap: 'anywhere' }}>
          <b>{AI_STOPPED_TITLE}:</b> {shown.text}
        </Typography>
        {after && (
          <Typography variant="body2" component="div">
            {AI_SWITCHED_TEXT}
          </Typography>
        )}
        <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
          {!after && (
            <Button size="small" variant="outlined" startIcon={<TerminalOutlined />} onClick={() => openAgentTerminal(shown.terminalId)}>
              {OPEN_TERMINAL}
            </Button>
          )}
          {compiling && (
            <Button size="small" variant="outlined" onClick={cancelCompile}>
              {CANCEL_COMPILE}
            </Button>
          )}
          {!after && own && (
            <Button size="small" variant="contained" onClick={() => void switchToOwnAi(shown)}>
              {USE_OWN_AI}
            </Button>
          )}
          {!after && otherListed(offered) && (
            <Button size="small" variant="contained" onClick={showConnect}>
              {CHOOSE_OTHER}
            </Button>
          )}
          {/* right-aligned, also when it wraps onto its own line in a narrow panel */}
          <Button size="small" onClick={() => dismiss(stopped, ai)} sx={{ color: 'text.secondary', ml: 'auto' }}>
            Hide
          </Button>
        </Box>
      </Box>
    </Box>
  );
}
