/**
 * *(chat first, spec §7.5)* What the one line below the plain chat's message box says about the agent (pure; the component
 * is `AgentLine.tsx`). *Quiet* goes before *No AI connected yet*: an agent counts as gone 90 s after its last request, also
 * while a question of its own waits in its terminal, which the simple view does not show. One that was started by hand may
 * go on in a terminal halugraph does not know. The line never claims that the agent is asking something, or is gone.
 */
import type { AgentPresence, AgentTask, StatusEntry } from '../../../shared/types';
import type { AgentPlace, LaunchPhase } from '../../launcher/model';
import { presenceOf, tasksLine } from '../../state/selectors';
import { say } from '../../brand';

/** No request of the agent for this long: it may be stuck in its terminal (ms). */
export const QUIET_AFTER_MS = 60_000;

export interface AgentLineView {
  state: 'lost' | 'launching' | 'failed' | 'quiet' | 'none' | 'waiting' | 'working';
  text: string;
  /** What the agent says it is doing. */
  detail?: string;
  /** The button beside the text. */
  action?: 'choose' | 'again' | 'terminal';
}

export interface AgentLineInput {
  /** The connection to halugraph is lost: what the page knows of the agent may be old. */
  lost: boolean;
  agent: AgentPresence | null | undefined;
  /** The launch in progress and the name of its agent. */
  launch: { phase: LaunchPhase['phase']; name: string };
  /** An agent's terminal is running: the name of the agent in it. */
  terminalName: string | null;
  place: AgentPlace;
  /** *(auto start)* halugraph AI is being started by itself, or was a moment ago: its name. */
  autoStarting?: string;
  openQuestion: boolean;
  openTasks: readonly AgentTask[];
  statuses: readonly StatusEntry[];
  now: number;
}

export function agentLine(s: AgentLineInput): AgentLineView {
  if (s.lost) return { state: 'lost', text: say('Not connected to halugraph') };
  const { phase, name: launched } = s.launch;
  if (phase === 'opening' || phase === 'starting' || phase === 'started') return { state: 'launching', text: `Starting ${launched}…`, ...(phase === 'opening' ? {} : { action: 'terminal' as const }) };
  if (phase === 'failed') return { state: 'failed', text: `${launched} did not start` };
  if (phase === 'exited') return { state: 'failed', text: `${launched} stopped before it connected`, action: 'terminal' };
  const kind = presenceOf(s.agent);
  if (s.autoStarting && kind === 'none') return { state: 'launching', text: `Starting ${s.autoStarting}…`, ...(s.place === 'starting' ? { action: 'terminal' as const } : {}) };
  const name = s.agent?.name?.trim() || s.terminalName || 'The agent';
  const seen = Date.parse(s.agent?.lastSeen ?? '');
  if (s.place === 'starting' && kind === 'none') {
    return { state: 'launching', text: `${s.terminalName ?? 'The agent'} is starting. It may be asking something in its terminal.`, action: 'terminal' };
  }
  const quiet = s.now - seen >= QUIET_AFTER_MS;
  if (s.place === 'terminal' && kind !== 'waiting' && !s.openQuestion && quiet) {
    return { state: 'quiet', text: `${name} has been quiet for a while. It may be asking something in its terminal.`, action: 'terminal' };
  }
  if (s.place === 'own' && kind === 'none' && quiet) {
    return { state: 'quiet', text: `Nothing heard from ${name} for a while. If it still runs in your own terminal, look there; otherwise start it again.`, action: 'again' };
  }
  if (kind === 'none') return { state: 'none', text: 'No AI connected yet', action: 'choose' };
  if (kind === 'waiting') {
    const blocked = s.openTasks.some((t) => t.state === 'blocked');
    return { state: 'waiting', text: s.openTasks.length > 0 ? `Ready to talk — ${tasksLine(s.openTasks, blocked ? ' in the background' : ' running in the background')}.` : `${name} is ready` };
  }
  const busy = s.statuses.filter((x) => x.state === 'busy').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  return { state: 'working', text: `${name} is working`, ...(busy ? { detail: busy.text } : {}) };
}
