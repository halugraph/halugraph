/**
 * *(brands, spec §13.18)* What a site is called and what it says: the `Brand` the gateway makes of a brand pack
 * (`src/cloud/brandPack.ts`), the neutral default of every text (`BRAND_TEXTS`), and the sentences that name the site. Pure.
 *
 * - **A gap never shows halugraph.** A text a pack leaves out comes from `BRAND_TEXTS`, written with `{name}`. halugraph's own
 *   words are a brand like any other (`brands/halugraph.ts`), never a default. A new key needs a default here (the type wants it).
 * - **Placeholders** `{name} {site} {host} {version} {agents}` are filled in one pass, so a value is never read as one. The
 *   result is plain text: whoever writes it into HTML escapes it.
 * - **`sayAs`** turns one of our own fixed sentences ("halugraph is busy") into the brand's. It must only ever get a text
 *   from the source, never one with user data in it. For halugraph it returns its argument, so nothing can change there.
 */
import type { BrandColors, BrandMode } from './brandColors';
import type { AgentOffer } from './offeredAgents';

/** One text with an accented middle; each part may be empty, not all. */
export interface RichText {
  lead: string;
  accent: string;
  tail: string;
}

const rich = (lead: string, accent = '', tail = ''): RichText => ({ lead, accent, tail });

/**
 * The texts a pack may replace, with their neutral defaults. A key with a suffix is the same place in another case:
 * `.closed` while nobody can sign up, `.ownAgent` while the site pays for no AI but offers the user's own, `.publish` where the site publishes.
 */
export const BRAND_TEXTS = {
  /** The landing page's `<title>` and its title in link previews. */
  'landing.title': '{name} | Make your own apps',
  'landing.description': 'Say what you want to make. An AI agent builds it with you, and you try it in your browser.',
  'landing.imageAlt': 'The {name} editor: the conversation with the agent, and the parts of the app wired together on a canvas.',
  'landing.headline': rich('Make your own apps with {name}'),
  'landing.sub': rich('Have a CD-Key? Create your account.'),
  'landing.sub.closed': rich('For invited users only.'),
  'landing.lede': 'Say what you want to make. An AI agent builds it with you, piece by piece, and you try it right here in your browser.',
  'landing.lede.ownAgent': 'Say what you want to make and build it piece by piece with your own {agents}. You try it right here in your browser.',
  'landing.signIn': 'Sign in',
  'landing.signUp': 'Sign up',
  'landing.howTitle': 'How it works',
  'landing.step1.term': 'Say it.',
  'landing.step1': 'Tell the agent in plain words what you want.',
  'landing.step1.ownAgent': 'Connect your AI agent once and tell it in plain words what you want.',
  'landing.step2.term': 'Shape it.',
  'landing.step2': 'The app is drawn as boxes and wires. Change the words in a box and the app changes with them.',
  'landing.step3.term': 'Try it.',
  'landing.step3': 'Your agent writes the code and the Preview runs it.',
  'landing.step3.publish': 'Your agent writes the code and the Preview runs it. Publish puts it online for everyone.',
  'landing.workspaceTitle': 'Your own workspace',
  'landing.workspace': 'Every account gets a private workspace in the cloud: your projects, terminals, an AI coding agent, and browsers to test with.',
  'landing.notice':
    "Your projects live in an isolated workspace. The host's operator (root) can technically read every workspace's data, including the agents' credentials. {site} keeps no backups. Push or Download .zip is your backup.",
  /** The sign-in and sign-up pages: the browser's title, and the heading (also their title in link previews). */
  'signIn.title': 'Sign in | {name}',
  'signIn.h1': 'Sign in to {name}',
  'signUp.title': 'Sign up | {name}',
  'signUp.h1': 'Create your {name} account',
} as const satisfies Record<string, string | RichText>;

export type BrandTextKey = keyof typeof BRAND_TEXTS;
export type RichTextKey = { [K in BrandTextKey]: (typeof BRAND_TEXTS)[K] extends string ? never : K }[BrandTextKey];
export type PlainTextKey = Exclude<BrandTextKey, RichTextKey>;

export const isRichKey = (key: BrandTextKey): key is RichTextKey => typeof BRAND_TEXTS[key] !== 'string';

export const BRAND_PLACEHOLDERS = ['name', 'site', 'host', 'version', 'agents'] as const;
export type BrandVars = Readonly<Record<(typeof BRAND_PLACEHOLDERS)[number], string>>;

export type BrandTone = 'a' | 'b' | 'plain';

/** How a brand looks: a full set of colours for each of its modes. */
export interface BrandLook {
  /** One or two; the first is the start's. */
  modes: readonly BrandMode[];
  colors: Readonly<Partial<Record<BrandMode, BrandColors>>>;
  /** Corner radii in px; 999 is a pill. */
  shape: { button: number; input: number; card: number };
  /** The pack's own font (`font.woff2`); null: the system's. */
  fontFamily: string | null;
}

export interface Brand {
  /** The product's name in a sentence. */
  name: string;
  /** The site's name in a sentence ("halugraph.com is full"); null: the host of `public_url`. */
  site: string | null;
  /** What the AI the site pays for is called. */
  aiName: string;
  /** The AIs the brand offers, the first one preselected; null: all, in halugraph's order (`offeredAgents.ts`). */
  agents: AgentOffer;
  wordmark: readonly { text: string; tone: BrandTone }[];
  /** null: halugraph's own look, which is in the code. */
  look: BrandLook | null;
  badge: { text: string; href: string | null; note: string | null } | null;
  links: { home: { label: string; href: string } | null; privacy: string | null; terms: string | null };
  /** "Runs on halugraph <version>" in the footer. */
  attribution: boolean;
  /** Offer halugraph's desktop packages. */
  downloads: boolean;
  /** Names nobody may take at sign-up or as an artist, beside cloud.yaml's. */
  reserved: readonly string[];
  /** Only the texts the brand has itself; the others are `BRAND_TEXTS`'. */
  texts: Readonly<Partial<Record<BrandTextKey, string | RichText>>>;
}

const PLACEHOLDER_RE = /\{([a-z]+)\}/g;

/** `text` with its placeholders filled in one pass. An unknown one stays as it is (the pack reader refuses it). */
export function fillBrandText(text: string, vars: BrandVars): string {
  return text.replace(PLACEHOLDER_RE, (all, key: string) => ((BRAND_PLACEHOLDERS as readonly string[]).includes(key) ? vars[key as keyof BrandVars] : all));
}

/** A plain text of the brand, or its neutral default. */
export function brandText(brand: Pick<Brand, 'texts'>, key: PlainTextKey, vars: BrandVars): string {
  const own = brand.texts[key];
  return fillBrandText(typeof own === 'string' ? own : BRAND_TEXTS[key], vars);
}

/** A text with an accent. */
export function brandRich(brand: Pick<Brand, 'texts'>, key: RichTextKey, vars: BrandVars): RichText {
  const own = brand.texts[key];
  const t = own !== undefined && typeof own !== 'string' ? own : BRAND_TEXTS[key];
  return { lead: fillBrandText(t.lead, vars), accent: fillBrandText(t.accent, vars), tail: fillBrandText(t.tail, vars) };
}

/** halugraph as a word of its own: not in `halugraph-cloud`, `/opt/halugraph` or `X-Halugraph-…`. */
const NAMES_RE = /(\b(?:[Tt]his|[Aa]n older|[Aa]n?) )?(?<![\w/.-])halugraph(\.com| AI\b)?(?![\w/-])/g;

/**
 * One of our own sentences as this site says it: `halugraph.com` → `site`, `halugraph AI` → the brand's `aiName`,
 * `halugraph` → its name; "a halugraph page" → "an Acme page", "on this halugraph" → "on Acme", "an older halugraph" → "an
 * older version". Commands and paths stay as they are.
 */
export function sayAs(brand: Pick<Brand, 'name' | 'aiName' | 'look'>, site: string, text: string): string {
  if (brand.look === null) return text;
  return text.replace(NAMES_RE, (_all, before: string | undefined, what: string | undefined) => {
    const word = what === undefined ? brand.name : what === '.com' ? site : brand.aiName;
    if (before === undefined) return word;
    if (before.endsWith('older ')) return `${before}version`;
    if (before === 'This ') return 'This site';
    if (before === 'this ') return word;
    return `${before[0]}${/^[aeiou]/i.test(word) ? 'n' : ''} ${word}`;
  });
}
