/**
 * The names the UI's own sentences use for the product and its built-in AI, and the words of the guide in the chat (spec
 * §7.8) that belong to a product. *(brands, spec §13.18)* On a site with a brand the gateway has put it into the page; it is read
 * here once, before the first frame. The editor and the dashboard use the same.
 *
 * New visible text that names halugraph goes through {@link say}: `say('Is halugraph still running?')`, and with a user's words in it
 * as a tag, which leaves them alone: say`“${name}” is built into halugraph`.
 */
import type { BrandLook } from '../shared/brand';
import { OFFERED_AI_NAMES, offerText, type AgentOffer, type OfferedAi } from '../shared/offeredAgents';
import { asPageBrand, BRAND_BLOCK_ID, BRAND_ICON, type PageBrand, type PageTextKey } from '../shared/pageBrand';
import { sayer, type Say } from '../shared/siteNames';
import type { AgentCli } from '../shared/types';

/** The brand of a page; null: halugraph's own look (the local program, a site without a brand). */
export function readPageBrand(doc: Pick<Document, 'getElementById'> | undefined = globalThis.document): PageBrand | null {
  const text = doc?.getElementById(BRAND_BLOCK_ID)?.textContent;
  if (text === undefined || text === null) return null;
  let brand: PageBrand | null = null;
  try {
    brand = asPageBrand(JSON.parse(text));
  } catch {
    // no JSON: the same as a block that is not one of ours
  }
  if (brand === null) console.warn('halugraph: the brand of this page cannot be read');
  return brand;
}

const page = readPageBrand();
/** What our names are replaced with; null: nothing is. */
const names = page && { name: page.name, aiName: page.aiName, site: page.site };

/** One of our sentences in the site's words. */
export const say: Say = sayer(names);

const TEXTS: Record<PageTextKey, string> = {
  'signIn.title': 'Sign in — halugraph',
  'signIn.h1': 'Sign in to halugraph',
  'signUp.title': 'Sign up — halugraph',
  'signUp.h1': 'Create your halugraph account',
};

export const BRAND = {
  names,
  /** The AIs the site offers (`offeredAgents.ts`); null: no list, a text names all three. */
  agents: (page?.agents ?? null) as AgentOffer,
  name: page?.name ?? 'halugraph',
  aiName: page?.aiName ?? 'halugraph AI',
  /** The site's name; null: the page's host names it. */
  site: page?.site ?? null,
  /** Colours, corners and font; null: halugraph's (`theme.ts`). */
  look: (page?.look ?? null) as BrandLook | null,
  /** The pack's logo, in place of icon and wordmark; null: it has none. */
  logo: page?.logo ?? null,
  wordmark: page?.wordmark ?? null,
  /** The icon as a picture; null: halugraph's drawing (`components/Logo.tsx`). */
  icon: page === null ? null : BRAND_ICON,
  text: (key: PageTextKey): string => page?.texts[key] ?? say(TEXTS[key]),
  /** The program and its version, where a page names them; a brand may leave the line out. */
  version: (v: string): string | null => (page === null ? `halugraph ${v}` : page.attribution ? `Runs on halugraph ${v}` : null),
  /** A light and a dark look to choose from. */
  twoModes: page === null || page.look.modes.length === 2,
  guide: {
    question: 'What do you want to make?',
    /** On every card: these words are not the AI's. */
    note: say('fixed text by halugraph, not the AI'),
    /** Each fills the message box; the user sends it. */
    ideas: ['A metronome with a big start button', 'A drawing pad with three brushes', 'A photo with a brightness slider'],
  },
} as const;

/** Whether a text may tell the user to use this AI: every one without a list. */
export const mayName = (ai: OfferedAi): boolean => BRAND.agents === null || BRAND.agents.includes(ai);
/** "Claude Code, Codex or OpenCode": the AIs of this site. */
export const agentsText = (): string => offerText(BRAND.agents, BRAND.aiName);
/** The AIs a user can also start by hand, in the site's order. */
export const BY_HAND: readonly AgentCli[] = (BRAND.agents ?? (['claude', 'codex', 'opencode'] as const)).filter((a): a is AgentCli => a !== 'site');
/** What the launcher starts is called; OpenCode has the name of the site's AI where the site offers it for that only. */
export const AGENT_LABEL: Record<AgentCli, string> = { ...OFFERED_AI_NAMES, ...(mayName('opencode') || !mayName('site') ? {} : { opencode: BRAND.aiName }) };
