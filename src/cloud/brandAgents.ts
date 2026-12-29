/**
 * *(brands, spec §13.18; halugraph AI, §13.17)* What a brand's `agents` list and cloud.yaml's `ai:` say together about the AI
 * the site pays for. Pure. "Not listed" means off for everybody, whatever a budget says; "listed" turns nothing on without
 * `ai:`. Whoever acts on the paid AI asks `siteAi`, never `config.ai`. Budgets, prices and the broker's state stay where they are (`aiAccess.ts`).
 */
import type { AgentOffer } from '../shared/offeredAgents';
import type { AiConfig, CloudConfig } from './contracts';

/** The running site's list (the brand the gateway or the broker read at its start); null without one. */
const brandList = (config: Pick<CloudConfig, 'brand'>): AgentOffer => config.brand?.agents ?? null;

/** `config.ai`, or null when it is absent or the brand's list leaves `site` out. */
export function siteAi(config: Pick<CloudConfig, 'ai' | 'brand'>, listed: AgentOffer = brandList(config)): AiConfig | null {
  return listed === null || listed.includes('site') ? (config.ai ?? null) : null;
}

/** The list as this site can keep it: without `site` where there is no `ai:` (it can be empty then); null stays null. */
export function siteOffer(config: Pick<CloudConfig, 'ai' | 'brand'>, listed: AgentOffer = brandList(config)): AgentOffer {
  return listed === null || siteAi(config, listed) !== null ? listed : listed.filter((a) => a !== 'site');
}
