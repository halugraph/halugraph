/**
 * *(brands, spec §13.18)* Which AIs a site offers: the ids a brand's `agents` list may name, and the questions every side asks
 * of such a list (the gateway, the project server, the page). Pure.
 *
 * | id | what runs |
 * |---|---|
 * | `site` | OpenCode with the AI the site pays for (halugraph AI, under the brand's `ai_name`), through the broker |
 * | `claude`, `codex` | Claude Code, Codex, with the user's own account |
 * | `opencode` | OpenCode with a model the user sets up |
 *
 * `AgentOffer` null means "no list": everything is offered, as before brands. A list is in the brand's order and only takes
 * away: `site` in it does not turn a paid AI on. Offered is not the same as possible: a user can still start any program in
 * their own terminal.
 */
import type { AgentCli } from './types';

export const OFFERED_AIS = ['site', 'claude', 'codex', 'opencode'] as const;
export type OfferedAi = (typeof OFFERED_AIS)[number];
export type AgentOffer = readonly OfferedAi[] | null;

/** What each AI is called; `site` has the brand's `ai_name` instead. The makers' names are never changed. */
export const OFFERED_AI_NAMES: Readonly<Record<Exclude<OfferedAi, 'site'>, string>> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' };

export function isOfferedAi(v: unknown): v is OfferedAi {
  return typeof v === 'string' && (OFFERED_AIS as readonly string[]).includes(v);
}

/** A list from another process: its known ids, each once, in its order; null when it is not a list. Never "everything". */
export function parseOffer(v: unknown): OfferedAi[] | null {
  return Array.isArray(v) ? [...new Set((v as unknown[]).filter(isOfferedAi))] : null;
}

/** Whether the site's launcher may start `agent`; OpenCode with `ai: 'halugraph'` (the request's field) is the site's own AI. */
export function mayLaunch(offer: AgentOffer, agent: AgentCli, ai?: 'halugraph'): boolean {
  if (offer === null) return true;
  return offer.includes(agent === 'opencode' && ai === 'halugraph' ? 'site' : agent);
}

/** Whether a text may point the user to an AI of their own. */
export function ownAiOffered(offer: AgentOffer): boolean {
  return offer === null || offer.some((a) => a !== 'site');
}

/**
 * The offered AIs as a text names them, in the list's order: "Claude Code, Codex or OpenCode". Without a list the three that
 * run with the user's own account; "an AI coding agent" when nothing is offered.
 */
export function offerText(offer: AgentOffer, aiName: string): string {
  const names = (offer ?? OFFERED_AIS.filter((a) => a !== 'site')).map((a) => (a === 'site' ? aiName : OFFERED_AI_NAMES[a]));
  if (names.length === 0) return 'an AI coding agent';
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(', ')} or ${names[names.length - 1]}`;
}
