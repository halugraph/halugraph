/**
 * *(featured, spec §13.16)* Featured works on the publish domain — the pure rules and texts shared by the gateway, the
 * host CLI, the dashboard and the project page's Publish dialog. No Node or DOM dependencies.
 *
 * - The limits: `featuredMax` (`publishing.max_featured`), the unpin grace, the card's text and picture limits.
 * - The artist profile: `artistNameProblem` / `normalizeArtistName` (the character policy, look-alike alphabets,
 *   reserved names; `artistNameSkeleton` and `LATIN_LOOKALIKES` are the reserved check's), `homepageProblem` /
 *   `normalizeHomepage` / `homepageLabel`, `artistOf` (lenient reading), `artistByline`; their hints
 *   `ARTIST_NAME_PROBLEM_TEXT`, `HOMEPAGE_PROBLEM_TEXT`.
 * - `cleanDisplayText`: every text from a workspace or a profile shown on the publish domain or the admin page.
 * - The sentences: `featuredLabel`, `featuredWaitingLabel`, `FEATURED_TEXT`, `FEATURED_REFUSAL_TEXT`,
 *   `FEATURED_STATE_TEXT`.
 *
 * `Intl.Segmenter` is used when present (grapheme cuts), with the fallback the spec names; no `Date.now`,
 * `Math.random` or `localeCompare` (src/shared/index.test.ts). Every check is linear in its input.
 */
import type { CloudArtist, FeaturedState } from './cloudApi';

/** `publishing.max_featured` when the key is absent. */
export const FEATURED_MAX_DEFAULT = 50;
/** `publishing.max_featured`'s largest value. */
export const FEATURED_MAX_LIMIT = 200;
/** How long the featured sweep waits on a graced state before it unpins (spec §13.16 What unpins a work). */
export const FEATURED_UNPIN_GRACE_MS = 10 * 60_000;
/** `pinnedBy` / `approvedBy` of the host CLI. */
export const FEATURED_BY_HOST = 'halugraph-cloud (host)';

/** Artist name: code points after NFC and trimming. */
export const ARTIST_NAME_MAX = 60;
/** Homepage: characters of the text as written (code points), and of the stored `href`. */
export const HOMEPAGE_MAX = 200;
/** `homepageLabel`: characters. */
export const HOMEPAGE_LABEL_MAX = 40;
/** A run of combining marks longer than this is refused (names) or cut (`cleanDisplayText`). */
export const MAX_COMBINING_MARKS = 3;

/** Card texts, in code points (spec §13.16 Card data). */
export const CARD_TITLE_MAX = 120;
export const CARD_DESCRIPTION_MAX = 300;
export const CARD_ALT_MAX = 200;
/** Card picture: bytes, and pixels per side as displayed. */
export const CARD_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
export const CARD_IMAGE_MIN_PX = 100;
export const CARD_IMAGE_MAX_PX = 4096;

/** A name made only of these (and `ARTIST_FILLER_WORDS`) is reserved: it reads as halugraph's staff. */
export const ARTIST_STAFF_WORDS: readonly string[] = [
  'admin', 'admins', 'administrator', 'administrators', 'moderator', 'moderators', 'mod', 'mods', 'official', 'staff',
  'support', 'security', 'team', 'help', 'helpdesk', 'service', 'services', 'verify', 'verified', 'verification',
  'account', 'accounts', 'billing', 'login', 'signin', 'system', 'operator', 'operators', 'root', 'owner', 'trust',
  'safety', 'abuse', 'legal', 'noreply',
];
/** Words ignored when deciding whether a name is made only of staff words. */
export const ARTIST_FILLER_WORDS: readonly string[] = ['the', 'of', 'and', 'for', 'at', 'on', 'by'];

/**
 * The look-alikes of each letter a–z, taken from Unicode's confusables.txt (the Cyrillic, Greek, Armenian, Cherokee and
 * Latin-extended letters whose prototype is that Latin letter). The skeleton lower-cases and decomposes (NFKD) before it
 * maps, so each entry is the lower-case form, and it stands for its capital too: Cyrillic en is here because its capital
 * looks like H. Where the two cases imitate different letters, the capital wins (Greek eta: H, mu: M), except Greek nu
 * and upsilon, whose small letters are the closer copies (v, u). The lunate sigma is the final sigma after NFKD.
 */
const LOOKALIKE_GROUPS: Readonly<Record<string, string>> = {
  a: '\u0430\u03b1\u0251\u1d00\uab7a', // Cyrillic a, Greek alpha, Latin alpha, small capital A, Cherokee GO
  b: '\u0432\u03b2\u0299\u13fc', // Cyrillic ve, Greek beta, small capital B, Cherokee YV
  c: '\u0441\u03c2\u1d04\uabaf', // Cyrillic es, Greek final (and lunate) sigma, small capital C, Cherokee TLI
  d: '\u0501\u1d05\uab70', // Cyrillic komi de, small capital D, Cherokee A
  e: '\u0435\u04bd\u03b5\u1d07\uab7c', // Cyrillic ie, abkhasian che, Greek epsilon, small capital E, Cherokee GV
  f: '\u03dd', // Greek digamma
  g: '\u0261\u050d\u0581\u0262\uab90', // Latin script g, Cyrillic komi sje, Armenian co, small capital G, Cherokee NAH
  h: '\u04bb\u043d\u03b7\u0570\u029c\uab8b', // Cyrillic shha, en, Greek eta, Armenian ho, small capital H, Cherokee MI
  i: '\u0456\u03b9\u0131\u0269\u026a\uab75', // Cyrillic i, Greek iota, dotless i, Latin iota, small capital I, Cherokee V
  j: '\u0458\u03f3\u0237\u1d0a\uab7b', // Cyrillic je, Greek yot, dotless j, small capital J, Cherokee GU
  k: '\u043a\u03ba\u1d0b\uabb6', // Cyrillic ka, Greek kappa, small capital K, Cherokee TSO
  l: '\u04cf\u01c0\u029f\uabae', // Cyrillic palochka, Latin dental click, small capital L, Cherokee TLE
  m: '\u043c\u03bc\u1d0d\uab87', // Cyrillic em, Greek mu, small capital M, Cherokee LU
  n: '\u0578\u0274', // Armenian vo, small capital N
  o: '\u043e\u03bf\u03c3\u0585\u1d0f', // Cyrillic o, Greek omicron, sigma, Armenian oh, small capital O
  p: '\u0440\u03c1\u1d18\uabb2', // Cyrillic er, Greek rho, small capital P, Cherokee TLV
  q: '\u051b\u0566\u0563', // Cyrillic qa, Armenian za, gim
  r: '\u0433\u0280\uab71', // Cyrillic ghe, small capital R, Cherokee E
  s: '\u0455\ua731\uabaa', // Cyrillic dze, small capital S, Cherokee DU
  t: '\u0442\u03c4\u1d1b\uab72', // Cyrillic te, Greek tau, small capital T, Cherokee I
  u: '\u057d\u03c5\u028b\u1d1c', // Armenian seh, Greek upsilon, v with hook, small capital U
  v: '\u03bd\u0475\u1d20\uaba9', // Greek nu, Cyrillic izhitsa, small capital V, Cherokee DO
  w: '\u051d\u0561\u1d21\uab83', // Cyrillic we, Armenian ayb, small capital W, Cherokee LA
  x: '\u0445\u03c7', // Cyrillic ha, Greek chi
  y: '\u0443\u04af\u03b3\u028f', // Cyrillic u, straight u, Greek gamma, small capital Y
  z: '\u03b6\u1d22\uab93', // Greek zeta, small capital Z, Cherokee NO
};

/**
 * Letters that look like a–z, mapped to the letter they imitate — the reserved check's skeleton (`artistNameSkeleton`).
 * From Unicode's confusables.txt, by `LOOKALIKE_GROUPS`: about 100 lower-case Cyrillic, Greek, Armenian, Cherokee and
 * Latin-extended letters.
 */
export const LATIN_LOOKALIKES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(Object.entries(LOOKALIKE_GROUPS).flatMap(([letter, chars]) => [...chars].map((c) => [c, letter]))),
);
const LOOKALIKES = new Map(Object.entries(LATIN_LOOKALIKES));

/** `featuredMax(publish)`: `publishing.max_featured`, else 50 (a value the config would refuse reads as absent). */
export function featuredMax(publish: { maxFeatured?: number } | null | undefined): number {
  const n = publish?.maxFeatured;
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= FEATURED_MAX_LIMIT ? n : FEATURED_MAX_DEFAULT;
}

// ---------------------------------------------------------------------------- the character policy

/** White space that is a control character or a line / paragraph separator: one space when cleaned, refused in a name. */
const WS_CONTROL_RE = /[\t\n\v\f\r\u0085\u2028\u2029]/g;
/** What cleaning removes (step 2), ZWNJ / ZWJ aside: controls, lone surrogates, private use, unassigned, format, blank letters. */
const REMOVED_RE = /[\p{Cc}\p{Cs}\p{Co}\p{Cn}\u115f\u1160\u3164\uffa0\u2800]|(?![\u200c\u200d])\p{Cf}/gu;
/** A name holds none of these: cleaning would remove them or make them a space. */
const NAME_REFUSED_RE = /[\p{Cc}\p{Cs}\p{Co}\p{Cn}\u2028\u2029\u115f\u1160\u3164\uffa0\u2800]|(?![\u200c\u200d])\p{Cf}/u;
const JOINERS_RE = /[\u200c\u200d]/g;
const ZWJ = '\u200d';
const ZWNJ = '\u200c';
/** What a ZWNJ / ZWJ may stand between: letters, marks (also variation selectors) and emoji (with their skin tones). */
const JOINABLE_RE = /^[\p{L}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}]$/u;
/** More than `MAX_COMBINING_MARKS` marks in a row. */
const MARK_RUN_RE = /\p{M}{4,}/gu;
const MARK_RUN_TEST_RE = /\p{M}{4}/u;
const MARK_RE = /^\p{M}$/u;
const EMOJI_MODIFIER_RE = /^\p{Emoji_Modifier}$/u;
const REGIONAL_INDICATOR_RE = /^\p{Regional_Indicator}$/u;
const WHITE_RE = /\p{White_Space}/u;
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
/** Words of a name are split here (rule 4). */
const WORD_BREAK_RE = /^[\p{White_Space}\p{P}]$/u;
const LATIN_LETTER_RE = /^(?=\p{L})\p{Script=Latin}$/u;
const LOOKALIKE_SCRIPT_LETTER_RE = /^(?=\p{L})[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}]$/u;

/** The code point that ends just before UTF-16 index `i` (a lone surrogate as itself), or undefined at the start. */
function codePointBefore(s: string, i: number): number | undefined {
  if (i <= 0) return undefined;
  const low = s.charCodeAt(i - 1);
  if (low >= 0xdc00 && low <= 0xdfff && i >= 2) {
    const high = s.charCodeAt(i - 2);
    if (high >= 0xd800 && high <= 0xdbff) return (high - 0xd800) * 0x400 + (low - 0xdc00) + 0x10000;
  }
  return low;
}

function joinable(cp: number | undefined): boolean {
  if (cp === undefined) return false;
  if (cp < 0x80) return (cp | 0x20) >= 0x61 && (cp | 0x20) <= 0x7a; // ASCII: the letters
  return cp !== 0x200c && cp !== 0x200d && JOINABLE_RE.test(String.fromCodePoint(cp));
}

/** Whether the joiner at UTF-16 index `i` of `s` stands between two letters, marks or emoji. */
function joinerHolds(s: string, i: number): boolean {
  return joinable(codePointBefore(s, i)) && joinable(s.codePointAt(i + 1));
}

/** Code points of `s`, counting no further than `cap`. */
function countCodePoints(s: string, cap = Infinity): number {
  let n = 0;
  for (let i = 0; i < s.length && n < cap; n++) {
    const c = s.charCodeAt(i);
    i += c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00 ? 2 : 1;
  }
  return n;
}

/** `s` without white space (`\p{White_Space}`, all in the BMP) at either end. */
function trimWhite(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && WHITE_RE.test(s[a])) a++;
  while (b > a && WHITE_RE.test(s[b - 1])) b--;
  return s.slice(a, b);
}

// ---------------------------------------------------------------------------- artist names

/** The hints of `artistNameProblem`, in the order of its rules. They never quote the name. */
export const ARTIST_NAME_PROBLEM_TEXT = {
  length: `use at most ${ARTIST_NAME_MAX} characters`,
  invisible: 'remove invisible or control characters',
  marks: `use at most ${MAX_COMBINING_MARKS} accent marks on one letter`,
  noLetter: 'use at least one letter or digit',
  mixed: "don't mix Latin letters with Cyrillic, Greek, Armenian or Cherokee letters in one word",
  reserved: 'this name is reserved: it looks like halugraph or its staff',
  /** *(brands, spec §13.18)* A name of the site's brand. */
  brand: 'this name is reserved on this site',
} as const;

/**
 * Why an artist name is refused (the 400 hint and the dashboard's inline help), or null. The rules in order (spec §13.16
 * The artist-name rule): NFC and trimmed, 1…60 code points; nothing `cleanDisplayText` would remove or turn into a space,
 * and no more than 3 combining marks in a row; a letter or digit; no word mixing Latin with Cyrillic, Greek, Armenian or
 * Cherokee letters; not reserved (`artistNameSkeleton`), *(brands)* nor holding one of `reserved` as words.
 */
export function artistNameProblem(name: string, reserved: readonly string[] = []): string | null {
  const T = ARTIST_NAME_PROBLEM_TEXT;
  if (typeof name !== 'string') return T.noLetter;
  const s = trimWhite(name.normalize('NFC'));
  const n = countCodePoints(s, ARTIST_NAME_MAX + 1);
  if (n === 0) return T.noLetter;
  if (n > ARTIST_NAME_MAX) return T.length;
  if (NAME_REFUSED_RE.test(s)) return T.invisible;
  for (const m of s.matchAll(JOINERS_RE)) if (!joinerHolds(s, m.index)) return T.invisible;
  if (MARK_RUN_TEST_RE.test(s)) return T.marks;
  if (!LETTER_OR_DIGIT_RE.test(s)) return T.noLetter;
  if (mixesAlphabets(s)) return T.mixed;
  if (isReserved(s)) return reserved.length > 0 ? T.brand : T.reserved;
  if (reserved.some((w) => holdsWords(s, w))) return T.brand;
  return null;
}

/** The stored form of an artist name (NFC, trimmed), or null when `artistNameProblem` refuses it. */
export function normalizeArtistName(name: string): string | null {
  return typeof name === 'string' && artistNameProblem(name) === null ? trimWhite(name.normalize('NFC')) : null;
}

/** Rule 4: a word (split at white space and punctuation) holding Latin letters and Cyrillic, Greek, Armenian or Cherokee ones. */
function mixesAlphabets(s: string): boolean {
  let latin = false;
  let other = false;
  for (const ch of s) {
    if (WORD_BREAK_RE.test(ch)) {
      latin = other = false;
      continue;
    }
    if (LATIN_LETTER_RE.test(ch)) latin = true;
    else if (LOOKALIKE_SCRIPT_LETTER_RE.test(ch)) other = true;
    if (latin && other) return true;
  }
  return false;
}

/**
 * Letters read alike after the look-alikes are mapped (confusables.txt: I → l, 1 → l, 0 → O): "HaIugraph", "h1g" and
 * "R00T" are reserved. A lower-case i reads as l too, since the skeleton has lost the case by then.
 */
const READ_ALIKE = new Map([['i', 'l'], ['1', 'l'], ['0', 'o']]);
const readAlike = (word: string) => [...word].map((c) => READ_ALIKE.get(c) ?? c).join('');
const STAFF_READ = ARTIST_STAFF_WORDS.map(readAlike);
const FILLER_READ = ARTIST_FILLER_WORDS.map(readAlike);
/** Default-ignorable code points and marks: gone from the skeleton (accents, variation selectors, joiners). */
const SKELETON_DROPPED_RE = /[\p{Default_Ignorable_Code_Point}\p{M}]/gu;

/**
 * The reserved check's skeleton of a name: NFKD (compatibility forms such as full-width letters; accents split off),
 * marks and default-ignorable code points removed, lower case, `LATIN_LOOKALIKES` mapped to a–z, i / 1 read as l and 0 as
 * o, then every character but a–z and 0–9 a space. "" for a non-string.
 */
export function artistNameSkeleton(name: string): string {
  if (typeof name !== 'string') return '';
  const s = name.normalize('NFKD').toLowerCase().normalize('NFKD').replace(SKELETON_DROPPED_RE, '');
  let out = '';
  for (const ch of s) {
    const latin = LOOKALIKES.get(ch) ?? ch;
    const read = READ_ALIKE.get(latin) ?? latin;
    out += (read >= 'a' && read <= 'z') || (read >= '0' && read <= '9') ? read : ' ';
  }
  return out;
}

/**
 * Rule 5: the skeleton holds `halugraph` once its spaces are removed, `hlg` as a word, or only staff words (ignoring
 * the fillers; also written together, as "SecurityTeam").
 */
function isReserved(name: string): boolean {
  const skeleton = artistNameSkeleton(name);
  const compact = skeleton.replace(/ /g, '');
  if (compact.includes('halugraph')) return true;
  if (skeleton.split(' ').includes('hlg')) return true;
  return onlyStaffWords(compact);
}

/** *(brands)* Whether the skeleton of `name` holds the words of `reserved` one after another, or is them written together. */
function holdsWords(name: string, reserved: string): boolean {
  const words = (s: string) => artistNameSkeleton(s).split(' ').filter(Boolean);
  const [own, want] = [words(name), words(reserved)];
  return want.length > 0 && (` ${own.join(' ')} `.includes(` ${want.join(' ')} `) || own.join('') === want.join(''));
}

/**
 * Whether `compact` is a run of staff and filler words with at least one staff word (a linear word-break table). It must be
 * a skeleton without spaces (`artistNameSkeleton`). *(spec §13.3)* Also a sign-up login's rule (`signupLogin.ts`).
 */
export function onlyStaffWords(compact: string): boolean {
  if (compact === '') return false;
  // reach[i]: bit 1 = the first i characters are filler words, bit 2 = staff and filler words, at least one staff word
  const reach = new Uint8Array(compact.length + 1);
  reach[0] = 1;
  for (let i = 0; i < compact.length; i++) {
    if (reach[i] === 0) continue;
    for (const w of STAFF_READ) if (compact.startsWith(w, i)) reach[i + w.length] |= 2;
    for (const w of FILLER_READ) if (compact.startsWith(w, i)) reach[i + w.length] |= reach[i];
  }
  return (reach[compact.length] & 2) !== 0;
}

// ---------------------------------------------------------------------------- homepages

/** The hints of `homepageProblem`, in the order of its rules. They never quote the address. */
export const HOMEPAGE_PROBLEM_TEXT = {
  length: `use at most ${HOMEPAGE_MAX} characters`,
  url: 'enter a full web address, like https://example.com/',
  https: 'use an https:// address',
  credentials: 'remove the user name and password',
  ip: 'use a domain name, not an IP address',
  host: 'use a domain name with a dot, like example.com',
} as const;

/** The URL parser writes every IPv4 form (hex, octal, a single number, short forms) as a dotted quad. */
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** The hint, or the stored `href`. */
function checkHomepage(url: string): { problem: string } | { href: string } {
  const H = HOMEPAGE_PROBLEM_TEXT;
  if (typeof url !== 'string') return { problem: H.url };
  if (countCodePoints(url, HOMEPAGE_MAX + 1) > HOMEPAGE_MAX) return { problem: H.length };
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return { problem: H.url };
  }
  if (u.protocol !== 'https:') return { problem: H.https };
  if (u.username !== '' || u.password !== '') return { problem: H.credentials };
  const host = u.hostname;
  if (host.startsWith('[') || IPV4_RE.test(host)) return { problem: H.ip };
  const labels = host.split('.');
  if (host.length > 253 || labels.length < 2 || !labels.every((l) => DNS_LABEL_RE.test(l))) return { problem: H.host };
  // the stored form is what the audit line and the pages carry: percent-encoding can make it longer than written
  if (u.href.length > HOMEPAGE_MAX) return { problem: H.length };
  return { href: u.href };
}

/**
 * Why a homepage is refused, or null: ≤ 200 characters (as written and as stored), a WHATWG URL, `https:`, no
 * credentials, a DNS host with a dot (LDH labels; not an IP literal).
 */
export function homepageProblem(url: string): string | null {
  const r = checkHomepage(url);
  return 'problem' in r ? r.problem : null;
}

/** The stored form of a homepage (the URL's `href`: host lower-cased, punycode), or null when `homepageProblem` refuses it. */
export function normalizeHomepage(url: string): string | null {
  const r = checkHomepage(url);
  return 'href' in r ? r.href : null;
}

/**
 * The homepage's link text: the host (punycode) plus the path when not `/`, at most 40 characters. The host is never
 * cut from the right: a long host shows as "…" plus its last labels (as many whole labels as fit, at least two; else
 * its last 39 characters) and no path; otherwise the path is cut with "…", or left out when not even "/…" fits.
 * "" when `href` is not a URL with a host.
 */
export function homepageLabel(href: string): string {
  if (typeof href !== 'string') return '';
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return '';
  }
  const host = u.host;
  if (host === '') return '';
  const max = HOMEPAGE_LABEL_MAX;
  const path = u.pathname === '/' ? '' : u.pathname;
  if (host.length + path.length <= max) return host + path;
  if (host.length <= max) {
    const room = max - host.length - 1;
    return room > 0 ? `${host}${path.slice(0, room)}…` : host;
  }
  const labels = host.split('.');
  let shown = labels[labels.length - 1];
  let count = 1;
  for (let i = labels.length - 2; i >= 0 && 1 + labels[i].length + 1 + shown.length <= max; i--) {
    shown = `${labels[i]}.${shown}`;
    count++;
  }
  return count >= 2 ? `…${shown}` : `…${host.slice(host.length - (max - 1))}`;
}

// ---------------------------------------------------------------------------- the artist

/** The profile fields `artistOf` reads (`UserProfile`'s, structurally). */
export interface ArtistProfileFields {
  login: string;
  /** The GitHub name. */
  name?: string;
  artistName?: string;
  homepage?: string;
  noFeature?: boolean;
}

/**
 * The artist as the publish domain shows them: `artistName` when it passes the rule, else the GitHub `name` when it
 * passes the rule, else the login; a homepage that fails its rule is left out. Never throws.
 */
export function artistOf(profile: ArtistProfileFields): CloudArtist {
  const read = (key: keyof ArtistProfileFields): unknown => {
    try {
      return profile !== null && typeof profile === 'object' ? profile[key] : undefined;
    } catch {
      return undefined;
    }
  };
  const text = (key: keyof ArtistProfileFields): string => {
    const v = read(key);
    return typeof v === 'string' ? v : '';
  };
  const artistName = normalizeArtistName(text('artistName'));
  const homepage = normalizeHomepage(text('homepage'));
  const artist: CloudArtist = {
    shownName: artistName ?? normalizeArtistName(text('name')) ?? text('login'),
    noFeature: read('noFeature') === true,
  };
  if (artistName !== null) artist.artistName = artistName;
  if (homepage !== null) artist.homepage = homepage;
  return artist;
}

/** "by <shown name> (<login>)", or "by <login>" when they are equal ignoring case. */
export function artistByline(shownName: string, login: string): string {
  const name = typeof shownName === 'string' ? shownName : '';
  const who = typeof login === 'string' ? login : '';
  return name === '' || name.toLowerCase() === who.toLowerCase() ? `by ${who}` : `by ${name} (${who})`;
}

// ---------------------------------------------------------------------------- cleaning

/**
 * A workspace or profile text made fit to show (spec §13.16 Cleaning): NFC; controls, lone surrogates, private use,
 * unassigned, U+2028/2029, format characters (except ZWNJ / ZWJ between letters, marks or emoji) and blank-looking
 * letters removed; mark runs cut to 3; white space collapsed and trimmed; cut on a grapheme boundary to `max` code
 * points plus "…". undefined when nothing is left. Never throws.
 *
 * Line breaks, tabs and U+2028/2029 become a space rather than nothing, so the words they separate stay apart. A ZWNJ /
 * ZWJ is judged once the other removals are done and the text is composed again (a removal can bring a base and a mark
 * together: "=" + U+0338 is "≠", a symbol). A `max` below 1 counts as 1.
 */
export function cleanDisplayText(text: string, max: number): string | undefined {
  if (typeof text !== 'string') return undefined;
  const limit = max >= 1 ? Math.floor(max) : 1;
  let s = text.normalize('NFC').replace(WS_CONTROL_RE, ' ').replace(REMOVED_RE, '');
  s = s.replace(MARK_RUN_RE, (run) => run.slice(0, codeUnitsOf(run, MAX_COMBINING_MARKS)));
  s = settleJoiners(s);
  s = s.replace(/\s+/g, ' ').trim();
  if (s === '') return undefined;
  return cutText(s, limit);
}

/** UTF-16 length of the first `n` code points of `s`. */
function codeUnitsOf(s: string, n: number): number {
  let i = 0;
  for (let k = 0; k < n && i < s.length; k++) i += s.codePointAt(i)! > 0xffff ? 2 : 1;
  return i;
}

/**
 * NFC, then only the joiners that stand between letters, marks or emoji. A kept joiner's neighbours are not joiners, so
 * they stay; only composing can change them, and it can only happen where a dropped joiner stood before a mark (or a
 * Hangul vowel or final): then compose and judge again.
 */
function settleJoiners(text: string): string {
  let s = text.normalize('NFC');
  for (let round = 0; round < 4; round++) {
    if (!s.includes(ZWJ) && !s.includes(ZWNJ)) return s;
    let kept = '';
    let from = 0;
    let mayCompose = false;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if ((c !== 0x200c && c !== 0x200d) || joinerHolds(s, i)) continue;
      kept += s.slice(from, i);
      from = i + 1;
      const next = s.codePointAt(i + 1);
      if (next !== undefined && next >= 0x300 && ((next >= 0x1161 && next <= 0x11c2) || MARK_RE.test(String.fromCodePoint(next)))) mayCompose = true;
    }
    if (from === 0) return s;
    kept += s.slice(from);
    if (!mayCompose) return kept;
    s = kept.normalize('NFC');
  }
  // a cascade this long is hostile: no joiner is worth it
  return s.replace(JOINERS_RE, '').normalize('NFC');
}

/** `s` (clean, non-empty) cut to `limit` code points on a grapheme boundary, plus "…" — or whole when it fits. */
function cutText(s: string, limit: number): string {
  if (s.length <= limit) return s; // UTF-16 units never fewer than code points
  const head: string[] = [];
  for (const ch of s) {
    head.push(ch);
    if (head.length > limit) break;
  }
  if (head.length <= limit) return s;
  let keep = graphemeCut(head, limit);
  // no joiner without its second neighbour, no space before the "…"
  while (keep > 0 && (head[keep - 1] === ' ' || head[keep - 1] === ZWJ || head[keep - 1] === ZWNJ)) keep--;
  return `${head.slice(0, keep).join('')}…`;
}

interface GraphemeSegmenter {
  segment(text: string): Iterable<{ segment: string }>;
}
type GraphemeSegmenterCtor = new (locale: string, options: { granularity: 'grapheme' }) => GraphemeSegmenter;
let segmenterCache: { ctor: GraphemeSegmenterCtor; segmenter: GraphemeSegmenter } | undefined;

/** `Intl.Segmenter` for graphemes, looked up at each call (a runtime may lack it). */
function graphemeSegmenter(): GraphemeSegmenter | undefined {
  const ctor = typeof Intl === 'object' && Intl !== null ? (Intl as unknown as { Segmenter?: unknown }).Segmenter : undefined;
  if (typeof ctor !== 'function') return undefined;
  if (segmenterCache?.ctor !== ctor) {
    const Ctor = ctor as GraphemeSegmenterCtor;
    segmenterCache = { ctor: Ctor, segmenter: new Ctor('en', { granularity: 'grapheme' }) };
  }
  return segmenterCache.segmenter;
}

/**
 * How many of `head`'s code points (it holds `limit` + 1) to keep: the last grapheme boundary within `limit`. A boundary
 * of the prefix is one of the whole text: a grapheme break depends on what precedes it and on the next character only.
 */
function graphemeCut(head: string[], limit: number): number {
  let segmenter: GraphemeSegmenter | undefined;
  try {
    segmenter = graphemeSegmenter();
  } catch {
    segmenter = undefined;
  }
  if (segmenter) {
    let at = 0;
    let best = 0;
    for (const { segment } of segmenter.segment(head.join(''))) {
      at += countCodePoints(segment);
      if (at > limit) break;
      best = at;
    }
    if (best > 0) return best;
  }
  return fallbackCut(head, limit);
}

/**
 * Without `Intl.Segmenter` (or when one grapheme is longer than the limit): the last place within `limit` that is not
 * inside a surrogate pair (`head` holds code points), before a mark or a skin tone, around a ZWJ or inside a flag's pair
 * of regional indicators; the limit itself when there is none.
 */
function fallbackCut(head: string[], limit: number): number {
  // ri[k]: regional indicators in a row just before index k
  const ri = new Uint32Array(limit + 1);
  for (let k = 1; k <= limit; k++) ri[k] = REGIONAL_INDICATOR_RE.test(head[k - 1]) ? ri[k - 1] + 1 : 0;
  for (let k = limit; k >= 1; k--) {
    const next = head[k];
    if (head[k - 1] === ZWJ || next === ZWJ) continue;
    if (MARK_RE.test(next) || EMOJI_MODIFIER_RE.test(next)) continue;
    if (REGIONAL_INDICATOR_RE.test(next) && ri[k] % 2 === 1) continue;
    return k;
  }
  return limit;
}

// ---------------------------------------------------------------------------- the sentences

/** The owner's chip and the site dialog's fact: "Featured at <domain>". */
export function featuredLabel(domain: string): string {
  return `Featured at ${domain}`;
}

/** While the pinned work's live build waits for approval: "Awaiting review at <domain>". */
export function featuredWaitingLabel(domain: string): string {
  return `Awaiting review at ${domain}`;
}

/** The sentences of the dashboard and the project page (spec §13.16 UI); `d` is the publish domain. */
export const FEATURED_TEXT = {
  siteFeatured: (d: string) => `${featuredLabel(d)}: an administrator pinned it to that page.`,
  siteHero: 'It is first on the page.',
  siteTextCard: 'It is shown as a text card: its build has no usable link-preview picture (PNG, JPEG or WebP, still, at most 4 MiB, 100–4096 px).',
  siteRepublish: (d: string) => `Republishing takes it off ${d} until an administrator approves the new build. Unpublishing takes it off for good: publishing again doesn't bring it back.`,
  siteWaiting: (d: string) => `Your new build waits for an administrator before ${d} shows it again.`,
  /** Appended to the unpublish confirmation and the trash dialog. */
  unpublish: (d: string) => `It is also taken off ${d}, and publishing again doesn't bring it back.`,
  /** Next to the project page's Republish. */
  republish: (d: string) => `Republishing takes it off ${d} until an administrator approves the new build.`,
  artistNameHelp: (d: string) => `Shown with your works on ${d}, with your login.`,
  homepageHelp: (login: string, d: string) => `Linked from your name on ${d} and on https://${login}.${d}/.`,
  noFeatureHelp: (d: string) => `Administrators can't pin your works to ${d}. Works featured now are taken off.`,
  optOutConfirm: (n: number, d: string) => `Take your ${n === 1 ? 'featured work' : `${n} featured works`} off ${d}? Administrators can't pin ${n === 1 ? 'it' : 'them'} again until you turn this off.`,
  /** The admin page's Unpublish / Block confirmations. */
  adminPinned: (place: number, d: string) => `Pinned at place ${place} on ${d} — this unpins it; only pinning again brings it back.`,
  /** Next to the admin page's Pin. */
  adminPinHelp: (d: string) => `Works that use the camera, microphone, MIDI or motion sensors, offer downloads, or navigate away don't work inside ${d} — check the work at its own address first.`,
} as const;

/** The refusal sentences of the pin routes and the CLI (the 409 hints; the Pin button's tooltip). */
export const FEATURED_REFUSAL_TEXT = {
  optedOut: (login: string) => `${login} asked not to feature their works`,
  tooMany: (n: number, max: number) => `${n} works are pinned — the most is ${max}; unpin one first`,
  turnedOff: 'featuring is turned off on this site (publishing.max_featured: 0)',
  buildChanged: (login: string, slug: string) => `${login}/${slug} was republished since this page loaded — look at the new build first`,
  /** 409 `pins-changed`: the request was made for a pin that is gone (Move, Approve) or there now (Pin, Undo). */
  pinsChanged: (login: string, slug: string) => `${login}/${slug} was pinned or unpinned since this page loaded — reload the page`,
  notServed: (state: FeaturedState) => `it can't be shown: ${FEATURED_STATE_TEXT[state]}`,
} as const;

/**
 * The host CLI's warning when a takedown (`sites unpublish`, `sites block`, `users retire`) could not write its pin
 * removal to featured.json: the gateway's featured sweep removes the pin (spec §13.16 What unpins a work).
 */
export const FEATURED_WRITE_WARNING = 'the pin could not be removed from featured.json; the gateway removes it within 10 minutes';

/** Why a pin is not shown, as the admin page and the CLI say it. */
export const FEATURED_STATE_TEXT: Readonly<Record<FeaturedState, string>> = {
  'project-gone': 'its project is gone (renamed away, trashed or deleted)',
  access: 'the owner is no longer allowed on this site',
  login: "the owner's login can't be a web address on the publish domain",
  blocked: "the owner's publishing is blocked",
  'not-allowed': 'the owner may no longer publish',
  'not-published': 'the work is not published',
  'opted-out': 'the owner asked not to feature their works',
  changed: 'a new build waits for approval',
  'over-limit': 'it is past publishing.max_featured',
  unknown: "halugraph can't tell now (the site storage, the ACL or the owner's profile)",
};
