/**
 * *(brands, spec §13.18)* The brand of a running site, ready to speak: `siteBrand(config)` joins `config.brand` (halugraph's
 * without one) with what only the site knows — its host, its release, the AIs it offers. Every page and refusal of the gateway
 * takes its words from here; for halugraph `say` returns its argument (`shared/brand.ts` `sayAs`).
 */
import { brandRich, brandText, sayAs, type Brand, type BrandVars, type PlainTextKey, type RichText, type RichTextKey } from '../shared/brand';
import { HALUGRAPH } from '../shared/brands/halugraph';
import { offerText, ownAiOffered, type AgentOffer } from '../shared/offeredAgents';
import { siteAi, siteOffer } from './brandAgents';
import type { CloudConfig } from './contracts';
import { modeColors, type SiteNames } from '../shared/siteNames';

export interface SiteBrand {
  brand: Brand;
  /** The site's name in a sentence. */
  site: string;
  /**
   * The texts speak of the user's own agent (`….ownAgent`): the site pays for no AI (no `ai:`, a budget of 0, or a brand's list without
   * `site`) and offers one with the user's own account.
   */
  ownAgent: boolean;
  text(key: PlainTextKey): string;
  rich(key: RichTextKey): RichText;
  /** One of our own fixed sentences in this site's words. Never give it a text with user data in it. */
  say(text: string): string;
  /** What the workspaces and the broker need to speak as this site; null: halugraph. */
  names: SiteNames | null;
  /** The brand's list of AIs (`siteOffer`). */
  offer: AgentOffer;
}

export type SiteBrandConfig = Pick<CloudConfig, 'publicUrl'> & Partial<Pick<CloudConfig, 'brand' | 'ai' | 'version'>>;

export function siteBrand(config: SiteBrandConfig): SiteBrand {
  const brand = config.brand ?? HALUGRAPH;
  const host = new URL(config.publicUrl).host;
  const site = brand.site ?? host;
  const ai = siteAi(config);
  const paysForAi = ai !== null && ai.dailyBudgetMicroUsd > 0;
  const offer = siteOffer(config);
  const agents = offerText(paysForAi ? offer : (offer?.filter((a) => a !== 'site') ?? null), brand.aiName);
  const vars: BrandVars = { name: brand.name, site, host, version: config.version ?? '', agents };
  return {
    brand,
    site,
    ownAgent: !paysForAi && ownAiOffered(offer),
    text: (key) => brandText(brand, key, vars),
    rich: (key) => brandRich(brand, key, vars),
    say: (text) => sayAs(brand, site, text),
    offer,
    names: brand.look === null ? null : { name: brand.name, site, aiName: brand.aiName, ownAi: ownAiOffered(offer), ...modeColors(brand.look.colors) },
  };
}
