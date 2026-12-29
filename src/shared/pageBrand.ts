/**
 * *(brands, spec §13.18)* The brand as the editor, the dashboard and the signed-out pages get it: one data block the gateway writes
 * into those static pages (`gateway/brandHtml.ts`), read before the first frame (`src/ui/brand.ts`). A page without the block is
 * halugraph's: the local program and a site without a pack. Pure.
 *
 * The block may only grow: a page of an older release (`data_dir/ui` keeps five) reads the block of a newer gateway.
 */
import type { Brand, BrandLook, BrandTone } from './brand';
import { parseOffer, type AgentOffer } from './offeredAgents';
import { BRAND_COLORS, REQUIRED_COLORS, completeColors, type BrandColors, type BrandMode } from './brandColors';

/** The id of the `<script type="application/json">`. */
export const BRAND_BLOCK_ID = 'hlg-brand';
/** Where every site serves its icon, the pack's or the name's first letter. */
export const BRAND_ICON = '/favicon.svg';

/** The texts of a pack that these pages show, with their placeholders filled in. */
export const PAGE_TEXT_KEYS = ['signIn.title', 'signIn.h1', 'signUp.title', 'signUp.h1'] as const;
export type PageTextKey = (typeof PAGE_TEXT_KEYS)[number];

export interface PageBrand {
  name: string;
  /** The site's name in a sentence. */
  site: string;
  aiName: string;
  wordmark: Brand['wordmark'];
  /** The address of the pack's logo, which stands in place of the wordmark. */
  logo: string | null;
  look: BrandLook;
  /** "Runs on halugraph <version>" where the page names its version. */
  attribution: boolean;
  /** The brand's list of AIs (`siteOffer`); null: it has none. */
  agents: AgentOffer;
  texts: Readonly<Partial<Record<PageTextKey, string>>>;
}

/** The mode a page starts in: what this browser chose, else the system's if the page follows it, else the brand's first — of those the brand has. */
export function startMode(modes: readonly BrandMode[], stored: string | null, system: BrandMode | null = null): BrandMode {
  return modes.find((m) => m === stored) ?? modes.find((m) => m === system) ?? modes[0];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' && v.length <= 400 ? v : null);
/** A text of the pack: at most 400 characters before its placeholders were filled in (66 times `{host}`), an emoji counting as two here. */
const pageText = (v: unknown): string | null => (typeof v === 'string' && v !== '' && v.length <= 20_000 ? v : null);
const COLOR_RE = /^#[0-9a-f]{6}$/i;
const FAMILY_RE = /^[A-Za-z0-9 -]{1,40}$/;
const LOGO_RE = /^\/_\/brand\/[0-9a-f]{16}\/logo\.svg$/;

function asColors(v: unknown): BrandColors | null {
  if (!isObj(v)) return null;
  const given = Object.fromEntries(BRAND_COLORS.filter((k) => COLOR_RE.test(String(v[k]))).map((k) => [k, v[k] as string]));
  // a colour newer than the gateway that wrote the block is made as for an older pack
  return REQUIRED_COLORS.every((k) => k in given) ? completeColors(given).colors : null;
}

function asLook(v: unknown): BrandLook | null {
  if (!isObj(v) || !Array.isArray(v.modes) || !isObj(v.colors)) return null;
  const colors: Partial<Record<BrandMode, BrandColors>> = {};
  for (const m of ['dark', 'light'] as const) {
    const c = asColors(v.colors[m]);
    if (c && v.modes.includes(m)) colors[m] = c;
  }
  const modes = [...new Set(v.modes as unknown[])].filter((m): m is BrandMode => (m === 'dark' || m === 'light') && colors[m] !== undefined);
  if (modes.length === 0) return null;
  const shape = isObj(v.shape) ? v.shape : {};
  const px = (n: unknown, or: number) => (typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 999 ? n : or);
  return {
    modes,
    colors,
    shape: { button: px(shape.button, 6), input: px(shape.input, 4), card: px(shape.card, 8) },
    fontFamily: typeof v.fontFamily === 'string' && FAMILY_RE.test(v.fontFamily) ? v.fontFamily : null,
  };
}

/** The block's value, checked again: null when it cannot be used (no name, or no mode with its colours). */
export function asPageBrand(v: unknown): PageBrand | null {
  if (!isObj(v)) return null;
  const name = str(v.name);
  const look = asLook(v.look);
  if (name === null || look === null) return null;
  const parts = (Array.isArray(v.wordmark) ? v.wordmark : []).flatMap((w: unknown) => {
    const text = isObj(w) ? str(w.text) : null;
    return text === null ? [] : [{ text, tone: ((w as Obj).tone === 'a' || (w as Obj).tone === 'b' ? (w as Obj).tone : 'plain') as BrandTone }];
  });
  const texts = isObj(v.texts) ? v.texts : {};
  return {
    name,
    site: str(v.site) ?? name,
    aiName: str(v.aiName) ?? `${name} AI`,
    wordmark: parts.length > 0 ? parts : [{ text: name, tone: 'plain' }],
    logo: typeof v.logo === 'string' && LOGO_RE.test(v.logo) ? v.logo : null,
    look,
    attribution: v.attribution !== false,
    agents: parseOffer(v.agents),
    texts: Object.fromEntries(PAGE_TEXT_KEYS.flatMap((k) => (pageText(texts[k]) === null ? [] : [[k, texts[k] as string]]))),
  };
}
