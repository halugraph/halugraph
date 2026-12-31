/**
 * *(auto start, spec §13.17 The launcher)* Opening a project on a hosted page starts halugraph AI by itself. This page only says
 * when it may be asked for ({@link autoStartVerdict}); whether it starts, and that two pages start one, the project server decides
 * (`AgentLaunchRequest.auto`). One try per page load, and neither a refusal nor a failure says anything: the card is there.
 *
 * It opens no tab in front, takes no focus and is no launch of this page (`useLauncher.pending`): every page and every reload sees
 * the same, a terminal with `TerminalInfo.auto` (`AutoStartNotice.tsx`).
 */
import { useEffect } from 'react';
import type { CloudMeResponse } from '../../shared/cloudApi';
import type { AgentCliInfo, ServerState } from '../../shared/types';
import { sessionEnded, useCloudSession } from '../cloud/session';
import { useCloudMe } from '../cloud/usage';
import { useStore } from '../state/store';
import { useView } from '../state/view';
import { launchQuietly } from '../terminal/terminals';
import { useAutoStart } from './autoStartState';
import { LAUNCH_SLOW_HELLO_MS, agentPlace, agentTerminals, autoAiModel, cliStatus, forgetAiModels, halugraphAiOf, loadAiChoice, loadAiModel, loadChoice, terminalsOf, type AiChoice, type LauncherChoice } from './model';
import { aiLocalWantedNow, aiStartOf, halugraphAiOfferedNow, hostedPageNow, offerNow, refreshAgents, useLauncher } from './state';

export interface AutoStartFacts {
  /** Behind the gateway. */
  hosted: boolean;
  /** The cloud session ended. */
  ended: boolean;
  visible: boolean;
  /** The view of the project is decided (what opens where depends on it). */
  viewDecided: boolean;
  server: Pick<ServerState, 'project' | 'agent' | 'terminals'> | null;
  /** The site's list, if it has one, has halugraph AI. */
  listed: boolean;
  /** The user started something in this page. */
  launching: boolean;
  /** What this browser remembers for the project. */
  choice: LauncherChoice | null;
  aiChoice: AiChoice | null;
  me: Pick<CloudMeResponse, 'ai'> | null;
  /** The gateway failed to answer. */
  meFailed: boolean;
  agents: readonly AgentCliInfo[] | null;
  agentsFailed: boolean;
  /** There is a note about imported agent files. */
  agentFiles: boolean;
  /** halugraph AI is offered to this account here (`halugraphAiOffered`). */
  offered: boolean;
  /** The Gemini model it would start with (`autoAiModel`); null: none. */
  aiModel: string | null;
  /** *(the local model)* The user chose it here. It never starts by itself, and Gemini does not in its place. */
  aiLocal: boolean;
  /** `AgentsAvailableResponse.autoStart`. */
  accepted: boolean;
}

/** Start it, do not (for this page load), or `wait`: not known yet. */
export function autoStartVerdict(f: AutoStartFacts): 'start' | 'no' | 'wait' {
  if (!f.server) return f.ended ? 'no' : 'wait';
  if (!f.hosted || f.ended || !f.listed || !terminalsOf(f.server.project).available) return 'no';
  if (f.launching || f.server.agent.connected || f.server.agent.lastSeen !== undefined || agentTerminals(f.server.terminals).some((t) => t.running)) return 'no';
  // the user chose something else for this project; OpenCode without a word about its model is judged below, with its own model known
  if ((f.choice !== null && f.choice !== 'opencode') || f.aiChoice === 'own' || f.aiLocal) return 'no';
  if (f.me ? !f.me.ai || f.me.ai.problem !== undefined : f.meFailed) return 'no';
  if (f.agents === null && f.agentsFailed) return 'no';
  if (!f.visible || !f.viewDecided || !f.me || f.agents === null) return 'wait';
  const opencode = f.agents.find((a) => a.id === 'opencode');
  if (f.choice === 'opencode' && f.aiChoice === null && opencode?.firstPrompt !== false) return 'no';
  return f.offered && f.aiModel !== null && !f.agentFiles && f.accepted && cliStatus(opencode, false) === 'ready' ? 'start' : 'no';
}

function factsNow(): AutoStartFacts {
  const { server } = useStore.getState();
  const launcher = useLauncher.getState();
  const cloud = useCloudMe.getState();
  const { offer } = offerNow();
  const root = server?.project.root;
  return {
    hosted: hostedPageNow(),
    ended: sessionEnded(),
    visible: document.visibilityState === 'visible',
    viewDecided: useView.getState().view !== null,
    server,
    listed: offer === null || offer.includes('site'),
    launching: launcher.pending !== null,
    choice: (root !== undefined && Object.hasOwn(launcher.picks, root) ? launcher.picks[root] : undefined) ?? loadChoice(root),
    aiChoice: loadAiChoice(root),
    me: cloud.me,
    meFailed: cloud.error !== null,
    agents: launcher.agents,
    agentsFailed: launcher.error !== null,
    agentFiles: launcher.agentFiles !== null,
    offered: halugraphAiOfferedNow(),
    aiModel: cloud.me?.ai ? autoAiModel(cloud.me.ai, halugraphAiOf(launcher.agents), loadAiModel(root)) : null,
    aiLocal: aiLocalWantedNow(),
    accepted: launcher.autoStart,
  };
}

const inState = (id: string) => useStore.getState().server?.terminals?.some((t) => t.id === id) ?? false;

function check(): void {
  const { coming } = useAutoStart.getState();
  if (coming !== null && inState(coming)) useAutoStart.setState({ coming: null });
  if (useAutoStart.getState().phase !== 'waiting') return;
  const facts = factsNow();
  const verdict = autoStartVerdict(facts);
  if (verdict === 'wait') {
    // the CLIs are asked for once everything else says that it could start
    if (facts.server && facts.agents === null && facts.visible && facts.me && !useLauncher.getState().loading) void refreshAgents();
    return;
  }
  if (verdict === 'no') {
    useAutoStart.setState({ phase: 'done' });
    return;
  }
  useAutoStart.setState({ phase: 'asking' });
  void launchQuietly(aiStartOf(facts.aiModel ?? undefined)).then((terminal) => useAutoStart.setState({ phase: 'done', coming: terminal && !inState(terminal.id) ? terminal.id : null }));
}

/** Mounted once (App.tsx). */
export function useAutoStartWatch(): void {
  // back to one model: a choice from before does not start by itself once there are several again
  const single = useCloudMe((s) => !!s.me?.ai && (s.me.ai.models?.length ?? 0) < 2);
  useEffect(() => {
    if (single) forgetAiModels();
  }, [single]);
  useEffect(() => {
    if (useAutoStart.getState().phase === 'off') useAutoStart.setState({ phase: 'waiting' });
    const stops = [useStore.subscribe(check), useLauncher.subscribe(check), useCloudMe.subscribe(check), useCloudSession.subscribe(check), useView.subscribe(check)];
    document.addEventListener('visibilitychange', check);
    check();
    return () => {
      for (const stop of stops) stop();
      document.removeEventListener('visibilitychange', check);
    };
  }, []);
}

/**
 * halugraph AI is being started by itself, or was a moment ago and has not said hello. After {@link LAUNCH_SLOW_HELLO_MS} it is an
 * agent like any other that may be stuck in its terminal.
 */
export function useAutoStarting(now: number): boolean {
  const asking = useAutoStart((s) => s.phase === 'asking' || s.coming !== null);
  const server = useStore((s) => s.server);
  if (asking) return true;
  const terminal = agentTerminals(server?.terminals).find((t) => t.running);
  return !!terminal?.auto && agentPlace(server?.agent, server?.terminals) === 'starting' && now - Date.parse(terminal.createdAt) < LAUNCH_SLOW_HELLO_MS;
}

/** Test helper. */
export function resetAutoStartForTests(): void {
  useAutoStart.setState({ phase: 'off', coming: null });
}
