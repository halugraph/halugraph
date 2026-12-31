/**
 * *(auto start, spec §13.17 The launcher)* "halugraph AI started by itself": the notice of the Agent panel and the chat while a
 * terminal with `TerminalInfo.auto` runs, with the start card's note on where messages go, **Use my own AI** and **Hide**. Hide
 * accepts halugraph AI for the project (as a start from the card does): the note is then left out next time. Where there are several
 * Gemini models it names the one that was started and says which of the others uses the budget faster, also without the note; Hide
 * does not choose it.
 *
 * {@link switchFromAuto} ends it and leads to the launcher. The project server keeps that choice (`POST /api/agents/auto-start`), so it
 * holds on the user's other devices too. What waits for an agent stays in the queue for the next one.
 */
import { useEffect, useRef, useState } from 'react';
import { Box, Button, Typography } from '@mui/material';
import AutoAwesomeOutlined from '@mui/icons-material/AutoAwesomeOutlined';
import TerminalOutlined from '@mui/icons-material/TerminalOutlined';
import { alpha } from '@mui/material/styles';
import { create } from 'zustand';
import { geminiDisplayName } from '../../shared/halugraphAi';
import { ownAiOffered } from '../../shared/offeredAgents';
import { api } from '../api/client';
import { BRAND } from '../brand';
import { useCloudMe } from '../cloud/usage';
import { scopedKey } from '../state/storageScope';
import { useStore } from '../state/store';
import { closeTerminal } from '../terminal/terminals';
import { NoteText } from './AgentLauncher';
import { useAiStoppedNotice } from './AiStoppedNotice';
import { showConnect } from './connect';
import { HALUGRAPH_AI_NOTE, agentTerminals, autoStartModelLines, halugraphAiSite, loadAiChoice, loadAiModel, saveAiChoice } from './model';
import { chooseLauncherOption, offerNow, openAgentTerminal, useAiModels, useLauncher, useOffer } from './state';

export const AUTO_STARTED_TEXT = `${BRAND.aiName} started by itself.`;
/** The same where there are several Gemini models. */
export const autoStartedText = (model: string) => `${BRAND.aiName} started by itself with ${geminiDisplayName(model)}.`;
export const USE_MY_OWN_AI = 'Use my own AI';
/** *(brands)* On a site that offers nothing else. */
export const STOP_IT = 'Stop it';

/** The terminal whose notice was hidden (project scope, so a reload does not bring it back). */
export const AUTO_NOTICE_KEY = 'halugraph.launcher.auto.v1';

function readHidden(): string | null {
  try {
    return localStorage.getItem(scopedKey(AUTO_NOTICE_KEY));
  } catch {
    return null;
  }
}

/** `null`: not hidden in this page (the storage knows of an earlier one). */
const useHidden = create<{ id: string | null }>()(() => ({ id: null }));

/** Hide the notice of this terminal: halugraph AI is what the user wants here. */
function accept(id: string): void {
  try {
    localStorage.setItem(scopedKey(AUTO_NOTICE_KEY), id);
  } catch {
    // storage blocked: hidden in this page only
  }
  saveAiChoice(useStore.getState().server?.project.root, 'halugraph');
  chooseLauncherOption('opencode');
  useHidden.setState({ id });
}

/** Ends the halugraph AI in this terminal, for good in this project, and opens the launcher. */
export async function switchFromAuto(id: string, opts: { choose: boolean }): Promise<void> {
  const root = useStore.getState().server?.project.root;
  if (opts.choose && root !== undefined) {
    saveAiChoice(root, 'own');
    const { offer } = offerNow();
    // the card opens on the first AI with an account of its own: OpenCode without a model is mostly instructions
    const first = (['claude', 'codex'] as const).find((a) => offer === null || offer.includes(a));
    useLauncher.setState((s) => ({ aiPicks: { ...s.aiPicks, [root]: 'own' }, ...(first ? { picks: { ...s.picks, [root]: first } } : {}) }));
  }
  // without an answer this browser still knows
  await api.setAutoStart({ allowed: false }).catch(() => undefined);
  await closeTerminal(id, { force: true });
  if (opts.choose) showConnect();
}

/** The running terminal with halugraph AI, however it was started. */
export function useHalugraphAiTerminal() {
  const terminals = useStore((s) => s.server?.terminals);
  return agentTerminals(terminals, 'opencode').find((t) => t.running && t.ai === 'halugraph');
}

/** The label of {@link switchFromAuto}'s button and whether there is anything else to choose. */
export function useOwnAiOffer(): { label: string; choose: boolean } {
  const { offer } = useOffer();
  const choose = offer === null || ownAiOffered(offer);
  return { label: choose ? USE_MY_OWN_AI : STOP_IT, choose };
}

/** Whether the notice stands (its buttons are then shown nowhere else). */
export function useAutoNoticeShown(): boolean {
  const terminal = useHalugraphAiTerminal();
  const stopped = useAiStoppedNotice();
  const hidden = useHidden((s) => s.id) ?? readHidden();
  return !!terminal?.auto && terminal.id !== hidden && !stopped;
}

/**
 * Calls back once an agent started from the launcher has said hello and its progress went. A launcher opened while the agent
 * before it still counts as connected (a command-line one does for a while after its end) learns of the new one only here.
 */
export function useLaunchDone(done: () => void): void {
  const latest = useRef(done);
  latest.current = done;
  useEffect(
    () =>
      useLauncher.subscribe((now, before) => {
        if (before.pending?.terminalId && !before.pending.failure && !now.pending && useStore.getState().server?.agent.connected) latest.current();
      }),
    [],
  );
}

/** `terminalButton={false}`: the way to its terminal is right above. `inPanel`: where it is may be low and scroll, so the buttons come before the note. */
export function AutoStartNotice({ terminalButton = true, inPanel = false }: { terminalButton?: boolean; inPanel?: boolean } = {}) {
  const terminal = useHalugraphAiTerminal();
  const ai = useCloudMe((s) => s.me?.ai);
  const shown = useAutoNoticeShown();
  const root = useStore((s) => s.server?.project.root);
  const own = useOwnAiOffer();
  const models = useAiModels();
  const [busy, setBusy] = useState(false);
  // what stopped it is more important, and has the same way out
  if (!terminal || !shown) return null;
  const known = loadAiChoice(root) === 'halugraph';
  const several = models !== null && models.models.length > 1 ? terminal.aiModel : undefined;
  // without a name of its own it is the workspace's only one
  const model = terminal.aiModel ?? (models?.listed ? models.models[0]?.model : undefined) ?? ai?.model;
  const note = ai && model !== undefined && !known && (
    <Typography variant="caption" component="p" data-testid="ai-auto-started-note" sx={{ color: 'text.secondary', m: 0, lineHeight: 1.45 }}>
      <NoteText text={HALUGRAPH_AI_NOTE(halugraphAiSite(), model, ai.budgetMicroUsd, several === undefined ? undefined : several === ai.model ? 'default' : 'yours', ai.local?.name)} />
    </Typography>
  );
  const lines = several === undefined ? [] : autoStartModelLines(models!.models, several, loadAiModel(root));
  const buttons = (
    <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }}>
      <Button size="small" variant="outlined" disabled={busy} onClick={() => { setBusy(true); void switchFromAuto(terminal.id, own).finally(() => setBusy(false)); }}>
        {own.label}
      </Button>
      {terminalButton && (
        <Button size="small" startIcon={<TerminalOutlined />} onClick={() => openAgentTerminal(terminal.id)}>
          Open its terminal
        </Button>
      )}
      <Button size="small" onClick={() => accept(terminal.id)} sx={{ color: 'text.secondary', ml: 'auto' }}>
        Hide
      </Button>
    </Box>
  );
  return (
    <Box
      data-testid="ai-auto-started"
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
        border: `1px solid ${alpha(t.palette.info.main, 0.35)}`,
        bgcolor: alpha(t.palette.info.main, t.palette.mode === 'dark' ? 0.08 : 0.06),
        '& > svg': { fontSize: 17, mt: '1px', color: 'info.main', flexShrink: 0 },
      })}
    >
      <AutoAwesomeOutlined />
      <Box sx={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
        <Typography variant="body2" component="div" sx={{ fontWeight: 600 }}>
          {several === undefined ? AUTO_STARTED_TEXT : autoStartedText(several)}
        </Typography>
        {lines.length > 0 && (
          <Typography variant="caption" component="p" data-testid="ai-auto-started-models" sx={{ m: 0, lineHeight: 1.45 }}>
            <NoteText text={lines.join(' ')} />
          </Typography>
        )}
        {!inPanel && note}
        {buttons}
        {inPanel && note}
      </Box>
    </Box>
  );
}

/** Test helper. */
export function resetAutoNoticeForTests(): void {
  useHidden.setState({ id: null });
}
