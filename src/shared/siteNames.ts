/**
 * *(brands, spec §13.18)* The names a site with a brand goes by, for every process and page that speaks to its users: the gateway hands
 * them to the workspace's supervisor (`SITE_NAMES_HEADER`), which hands them to the project server; the broker takes them from the pack
 * and the page from its brand block. `null` everywhere means halugraph: nothing is changed then. Pure.
 *
 * `sayer(names)` gives the `say` of a place. It turns one of **our own fixed sentences** into the site's words; a user's words, paths
 * and names go in as the values of a tag, which are left alone: say`halugraph does not read ${file}`.
 */
import { AI_REFUSALS, cleanAiText, opencodeRetriesOrCompacts, type AiRefusalCode } from './halugraphAi';

export interface SiteNames {
  /** The product's name in a sentence. */
  name: string;
  /** The site's name in a sentence: a host. */
  site: string;
  /** What the AI the site pays for is called. */
  aiName: string;
  /** A text may point the user to an AI of their own (`ownAiOffered`). */
  ownAi: boolean;
  /** The brand's colours for the few pages a project server draws itself (`server/html.ts`), for each mode it has. */
  colors?: Partial<Record<'dark' | 'light', PageColors>>;
}

const PAGE_COLORS = ['page', 'fg', 'strong', 'muted', 'code', 'line', 'link'] as const;
/** The colours of a brand (`brandColors.ts`) that such a page needs. */
export type PageColors = Record<(typeof PAGE_COLORS)[number], string>;

/** The page's colours out of a brand's; null when one is missing or is no `#rrggbb`. */
export function pageColors(v: unknown): PageColors | null {
  if (typeof v !== 'object' || v === null) return null;
  const all = v as Record<string, unknown>;
  return PAGE_COLORS.every((k) => /^#[0-9a-f]{6}$/i.test(String(all[k]))) ? (Object.fromEntries(PAGE_COLORS.map((k) => [k, all[k]])) as PageColors) : null;
}

/** `colors` of each mode that has them all; nothing when none has. */
export function modeColors(v: unknown): Pick<SiteNames, 'colors'> {
  const given = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  const colors = Object.fromEntries((['dark', 'light'] as const).flatMap((m) => { const c = pageColors(given[m]); return c === null ? [] : [[m, c]]; }));
  return Object.keys(colors).length === 0 ? {} : { colors };
}

/** The gateway's request header to a supervisor: `SiteNames` as JSON (its characters are ASCII); absent on a site without a brand. */
export const SITE_NAMES_HEADER = 'x-halugraph-site-names';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 .&'-]{0,39}$/;
const SITE_RE = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?$/;

/** Names from another process, checked again; null when they are not whole. */
export function asSiteNames(v: unknown): SiteNames | null {
  if (typeof v !== 'object' || v === null) return null;
  const { name, site, aiName, ownAi, colors } = v as Record<string, unknown>;
  const ok = (s: unknown, re: RegExp): s is string => typeof s === 'string' && re.test(s);
  return ok(name, NAME_RE) && ok(site, SITE_RE) && ok(aiName, NAME_RE) && typeof ownAi === 'boolean' ? { name, site, aiName, ownAi, ...modeColors(colors) } : null;
}

/** The header's value; null when absent or broken. */
export function parseSiteNames(header: unknown): SiteNames | null {
  if (typeof header !== 'string' || header.length > 1000) return null;
  try {
    return asSiteNames(JSON.parse(header));
  } catch {
    return null;
  }
}

/**
 * halugraph as a word of its own: not in `halugraph-cloud`, `/opt/halugraph` or `X-Halugraph-…`, and not the command
 * (`halugraph init`, `halugraph <folder>`, anything right after a backtick; "a halugraph update" is none).
 */
const NAMES_RE = /(\b(?:[Tt]his|[Aa]n older|[Aa]n?) )?(?<![\w/.`-])halugraph(\.com| AI\b)?(?![\w/-]|\.cc\b)(?! (?:--|<|\.))(?:(?<=\b(?:this|an?) halugraph)|(?! (?:init|stop|update|uninstall|check)\b))/g;

/**
 * One of our own sentences as the site says it: `halugraph.com` → `site`, `halugraph AI` → `aiName`, `halugraph` → `name`; "a
 * halugraph page" → "an Acme page", "on this halugraph" → "on Acme", "an older halugraph" → "an older version".
 */
export function sayNames(names: Pick<SiteNames, 'name' | 'site' | 'aiName'>, text: string): string {
  return text.replace(NAMES_RE, (_all, before: string | undefined, what: string | undefined) => {
    const word = what === undefined ? names.name : what === '.com' ? names.site : names.aiName;
    if (before === undefined) return word;
    if (before.endsWith('older ')) return `${before}version`;
    if (before === 'This ') return what === undefined ? 'This site' : `This ${word}`;
    if (before === 'this ') return what === undefined ? word : `this ${word}`;
    return `${before[0]}${/^[aeiou]/i.test(word) ? 'n' : ''} ${word}`;
  });
}

export interface Say {
  (text: string): string;
  (parts: TemplateStringsArray, ...values: unknown[]): string;
}

/** `say` for these names; null: every text as it is. */
export function sayer(names: Pick<SiteNames, 'name' | 'site' | 'aiName'> | null): Say {
  const one = (text: string) => (names === null ? text : sayNames(names, text));
  return (text: string | TemplateStringsArray, ...values: unknown[]) =>
    typeof text === 'string' ? one(text) : text.map((part, i) => one(part) + (i < values.length ? String(values[i]) : '')).join('');
}

const OWN_AI_RE = / You can still use your own AI\.|,? or use your own AI(?=\.)/g;
/** Without the own AI at its end, the list "choose …, start …, or use …" (`aiBudgetRequestText`) has two parts. */
const withoutOwnAi = (text: string) => text.replace(OWN_AI_RE, '').replace('(/models), start a new session', '(/models) or start a new session');

/**
 * A refusal of the AI the site pays for (spec §13.17 Errors) in the site's words: the table's text, or `message`, a sentence of ours. The
 * advice to use an AI of your own goes where the site offers none. A name must not turn a refusal into one OpenCode repeats or answers with
 * a shorter history ("Studio 500"): such a text says "This AI" instead.
 */
export function siteRefusalText(names: SiteNames | null, code: AiRefusalCode, message?: string): string {
  const text = (message !== undefined && cleanAiText(message)) || AI_REFUSALS[code].text;
  if (names === null) return text;
  const plain = names.ownAi ? text : withoutOwnAi(text);
  const own = sayNames(names, plain);
  const risky = (s: string) => opencodeRetriesOrCompacts(s, JSON.stringify(s));
  if (!risky(own) || risky(plain)) return own;
  return plain.replace(/^halugraph AI\b/, 'This AI').replace(/\bhalugraph AI\b/g, 'AI');
}

const OUR_COMMIT_RE = /^halugraph(?=: (?:initialize project|save|new project \S+ from (?:the template \S+|an uploaded \.zip))$)/;

/** The subject of a commit halugraph made by itself, as the site shows it; in git it stays as it is. */
export function commitSubject(names: Pick<SiteNames, 'name'> | null, subject: string): string {
  return names === null ? subject : subject.replace(OUR_COMMIT_RE, () => names.name);
}

const OWN_TAIL_RE = /attach the file again through halugraph$|\[cut by halugraph\]$/;

/** A message with a user's words in it whose end is ours: the validator's about an attachment, a stored message that was cut. */
export function sayTail(say: Say, text: string): string {
  return text.replace(OWN_TAIL_RE, (tail) => say(tail));
}
