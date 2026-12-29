/**
 * Words for an assistant (spec §13.19 Tools). Two jobs, both pure:
 *
 * * **Cleaning** what people and agents wrote (`cleanText`): no control, invisible or direction characters, no Markdown and tags, and
 *   every address becomes "(link)", also one of this site: a link in a reply could lead the user to a real consent page. Links are looked
 *   for last, in the text as it goes out, so nothing that is removed can put one together. The text may be made to take long, and the
 *   gateway serves everybody: only so much of it is read, and every step is linear in it (a test measures 64 KiB).
 * * **Speaking** (`speak`): one paragraph of short sentences that fits, without ids.
 */

/** Unseen by the user but not by a model, or able to turn a text around: format characters (tags, zero width, direction), fillers. */
const INVISIBLE_RE = /[\p{Cf}\u034f\u115f\u1160\u2800\u3164\uffa0\ufe00-\ufe0f]|(?![\t\n])\p{Cc}|\p{Co}/gu;
const TAG_RE = /<\/?[a-z][a-z0-9-]{0,40}(?:[\s/][^<>]{0,500})?>/giu;
/** `<address>`. */
const AUTO_LINK_RE = /<([a-z][a-z0-9+.-]{1,30}:[^<>\s]{0,2000})>/giu;
/** `[text](address)`, `![alt](address)`. */
const MD_LINK_RE = /!?\[([^[\]\n]{0,500})\]\([^()\n]{0,2000}(?:\([^()\n]{0,500}\)[^()\n]{0,500})?\)/gu;
const FENCE_RE = /^[ \t]*(?:`{3,}|~{3,}).*$/gmu;

const isDot = (c: string | undefined): boolean => c !== undefined && '.\u3002\uff0e\uff61'.includes(c);
const isSlash = (c: string | undefined): boolean => c !== undefined && '/\uff0f\\'.includes(c);
/** An address that says what it is: any scheme with slashes, the ones that need none, an IPv6 host in brackets. It goes to the word's end. */
const SCHEME_RE = new RegExp(
  [
    '[a-z][a-z0-9+.-]{1,30}[:\\uff1a][/\\uff0f\\\\]{2}',
    '(?<![\\p{L}\\p{N}])(?:https?|javascript|vbscript|mailto|tel|sms|file)[:\\uff1a](?=\\S)',
    '(?<![\\p{L}\\p{N}])data[:\\uff1a][a-z]+/(?=\\S)',
    '[/\\uff0f\\\\]{0,2}\\[(?=[^\\]:]{0,4}:[^\\]:]{0,4}:)[0-9a-f:.]{2,45}(?:%[^\\]]{1,40})?\\](?:[:\\uff1a]\\d|[/\\uff0f\\\\]|[?#]\\S)',
  ].join('|'),
  'iu',
);
/** What a host is made of, dots included. */
const HOST_RUN_RE = /[\p{L}\p{M}\p{N}_.\u3002\uff0e\uff61-]+/gu;
const HOST_CHAR_RE = /[\p{L}\p{M}\p{N}_.-]/u;
const ENDING_RE = /^(?:[\p{L}\p{M}]{2,}|xn--[a-z0-9-]+)$/iu;
/** Endings that are no file's: with these a host needs nothing behind it. */
const KNOWN_ENDING_RE = /^(?:com|net|org|info|biz|xyz|link|click|site|online|shop|top|page|dev|cloud|xn--[a-z0-9-]+)(?![\p{L}\p{N}])/iu;
/** One of them in the middle: "evil.com--more.of.it". */
const KNOWN_INSIDE_RE = /[\p{L}\p{M}\p{N}_-][.\u3002\uff0e\uff61](?:com|net|org|info|biz|xyz|link|click|site|online|shop|top|page|dev|cloud)[_-]/iu;
const IPV4_RE = /^\d{1,3}(?:[.\u3002\uff0e\uff61]\d{1,3}){3}$/u;
const WWW_RE = /(?<![\p{L}\p{N}])www[.\u3002\uff0e\uff61][\p{L}\p{N}_-]/iu;
const PORT_RE = /[:\uff1a]\d+/uy;
const QUERY_RE = /[?#]\S*?[\p{L}\p{N}]/uy;
export const LINK = '(link)';
const RAW_TIMES = 4;

/** What a link took with it at its end belongs to the sentence. */
function linkWord(found: string): string {
  let mark = '';
  for (let i = found.length - 1; i >= 0 && '.,;:!?)]}"\'»”’'.includes(found[i]); i--) if ('.,;:!?'.includes(found[i])) mark = found[i];
  return LINK + mark;
}

/** Where the address ends whose host is `run`, at `at` in `word`; null: it is none. */
function addressEnd(word: string, at: number, run: string): number | null {
  if (WWW_RE.test(run)) return word.length;
  let length = run.length;
  while (length > 0 && isDot(run[length - 1])) length--;
  const host = run.slice(0, length);
  let dot = length - 1;
  while (dot >= 0 && !isDot(host[dot])) dot--;
  const ending = dot > 0 && !isDot(host[dot - 1]) ? host.slice(dot + 1) : '';
  const known = KNOWN_ENDING_RE.exec(ending);
  const dotted = ENDING_RE.test(ending) || IPV4_RE.test(host);

  let end = at + run.length;
  let port = false;
  let path = false;
  // one dot at the end may belong to the host
  if (run.length - length <= 1) {
    PORT_RE.lastIndex = end;
    port = PORT_RE.test(word);
    if (port) end = PORT_RE.lastIndex;
    QUERY_RE.lastIndex = end;
    path = isSlash(word[end]) || QUERY_RE.test(word);
  }
  let before = at - 1;
  while (isSlash(word[before])) before--;
  const slashes = at - 1 - before;
  // "src/next.js/x" is a path of files; "/evil.example/x", "//evil.example" and "user@evil.example/x" are none
  const begins = slashes !== 1 || before < 0 || !HOST_CHAR_RE.test(word[before]);
  if (begins && (path || port) && (dotted || /localhost$/iu.test(host))) return path ? word.length : end;
  if (slashes >= 2 && (dotted || path)) return path ? word.length : at + length;
  if (known && word[at - 1] !== '@') return path ? word.length : port ? end : at + dot + 1 + known[0].length;
  return KNOWN_INSIDE_RE.test(host) ? at + length : null;
}
/** What stands before a host and belongs to it: slashes, "http//", "user:password@". Not before `from`. */
function addressStart(word: string, at: number, from: number): number {
  let i = at;
  while (i > from && isSlash(word[i - 1])) i--;
  if (at - i === 1 && i > from && HOST_CHAR_RE.test(word[i - 1])) return at;
  if (at - i >= 2) while (i > from && /[\w+.:\uff1a-]/u.test(word[i - 1])) i--;
  else if (i > from && word[i - 1] === '@') while (i > from && !/[([{<"'`,;]/u.test(word[i - 1])) i--;
  return i;
}
/** `word` (no spaces) with "(link)" for each address in it. Every character is looked at a few times at most, however long it is. */
function withoutLinks(word: string): string {
  const scheme = SCHEME_RE.exec(word);
  const head = scheme ? word.slice(0, scheme.index) : word;
  let out = '';
  let from = 0;
  for (const { 0: run, index } of head.matchAll(HOST_RUN_RE)) {
    if (index < from) continue;
    let at = index;
    while (isDot(word[at]) && at < index + run.length) at++;
    const end = addressEnd(head, at, run.slice(at - index));
    if (end === null) continue;
    const start = addressStart(head, at, from);
    out += head.slice(from, start) + linkWord(head.slice(start, end));
    from = end;
  }
  return out + head.slice(from) + (scheme ? linkWord(word.slice(scheme.index)) : '');
}

/** Without `<!-- … -->`; one that never ends stays. */
function withoutComments(s: string): string {
  let out = '';
  let from = 0;
  for (;;) {
    const start = s.indexOf('<!--', from);
    const end = start < 0 ? -1 : s.indexOf('-->', start + 4);
    if (end < 0) return out + s.slice(from);
    out += s.slice(from, start);
    from = end + 3;
  }
}

function plainOnce(s: string): string {
  return (
    withoutComments(s)
      .replace(MD_LINK_RE, (_all, words: string) => (words.trim() === '' ? LINK : `${words.trim()} ${LINK}`))
      .replace(AUTO_LINK_RE, '$1')
      .replace(TAG_RE, '')
      .replace(FENCE_RE, '')
      // table rules and the bars of a row
      .replace(/^[ \t|:-]+$/gmu, (rule) => (rule.includes('|') && rule.includes('-') ? '' : rule))
      .replace(/^[ \t]*\|(.*)\|[ \t]*$/gmu, (_all, row: string) => row.split('|').map((c) => c.trim()).join(', '))
      .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gmu, '')
      .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+(?:\[[ xX]\][ \t]+)?)/gmu, '')
      .replace(/`+/gu, '')
      .replace(/(\*{1,3}|~~)(?=\S)([^*~\n]*?\S)\1/gu, '$2')
      .replace(/(?<![\p{L}\p{N}_])(_{1,3})(?=[^\s_])([^\n]{0,200}?\S)\1(?![\p{L}\p{N}_])/gu, '$2')
  );
}

/** At most `max` characters, counted as people do; a longer text ends in `…`, at a word where one is near. */
export function cutAt(s: string, max: number): { text: string; cut: boolean } {
  const chars = Array.from(s);
  if (chars.length <= max) return { text: s, cut: false };
  const head = chars.slice(0, Math.max(0, max - 1)).join('');
  const word = head.search(/\s\S*$/u);
  return { text: `${(word > head.length * 0.6 ? head.slice(0, word) : head).trimEnd()}…`, cut: true };
}

/**
 * Project text as an assistant may have it (see the module header); lines stay. `max` is what the project server promises too, so four
 * times as many UTF-16 units are read at most: what a hostile one sends beyond that costs nothing.
 */
export function cleanText(raw: string, max: number): { text: string; cut: boolean } {
  const read = raw.slice(0, RAW_TIMES * max);
  let s = read
    .replace(/\r\n?|[\u2028\u2029\u0085]/gu, '\n')
    .replace(INVISIBLE_RE, '')
    .replace(/\p{Cs}/gu, '');
  // what is inside of something removed may be removed too; the few texts that go deeper keep the rest of it
  for (let i = 0; i < 8; i++) {
    const next = plainOnce(s);
    if (next === s) break;
    s = next;
  }
  s = s
    .replace(/\S+/gu, withoutLinks)
    .replace(/[^\S\n]+/gu, ' ')
    .replace(/ ?\n ?/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
  const { text, cut } = cutAt(s, max);
  return { text, cut: cut || read.length < raw.length };
}

/** The same as one line: a name, a choice. */
export const cleanLine = (raw: string, max: number): string => cleanText(raw, max).text.replace(/\s+/gu, ' ');

/** Ids of ours, commit ids and the like: nobody wants to hear them. */
const ID_RE = /(?<![\p{L}\p{N}_-])(?:(?:ev|n|dlg|log|task)-[0-9a-z]{6,}-[0-9a-f]{8}|\d{8}-\d{6}(?:-\d+)?|(?=[0-9a-f-]*\d)(?=[0-9a-f-]*[a-f])[0-9a-f][0-9a-f-]{6,}[0-9a-f])(?![\p{L}\p{N}_-])/gu;

/** Cleaned text inside a spoken sentence: one line, each line of it ended like a sentence. */
export function spoken(clean: string, max: number): string {
  const line = clean
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .map((l, i, all) => (i < all.length - 1 && !/[.!?:;,…。！？]$/u.test(l) ? `${l}.` : l))
    .join(' ')
    .replace(ID_RE, '')
    .replaceAll(LINK, 'a link')
    .replace(/\(\s*\)/gu, '')
    .replace(/\s+([.,;:!?])/gu, '$1')
    .replace(/\s{2,}/gu, ' ')
    .trim();
  return cutAt(line, max).text;
}

/** A quotation that ends like a sentence. */
export const ended = (s: string): string => (/[.!?…。！？]$/u.test(s) ? s : `${s}.`);

/** A sentence with something quoted in it, which is shortened when there is no room for all of it. */
export interface Sentence {
  say: string;
  /** Ends like a sentence. */
  quote?: string;
  /** What must be heard with it. */
  after?: string;
  /** What the user waits for or has to do: it gets its room before all others. */
  first?: boolean;
}
export type Said = string | Sentence | false | null | undefined;
/** The least of a quotation that is worth saying. */
const QUOTE_MIN = 60;
const lengthOf = (s: string): number => Array.from(s).length;

/** The sentences that fit into `max` characters, in this order. One that does not fit is left out, the next ones may still. */
export function speak(sentences: readonly Said[], max: number): string {
  const all = sentences.flatMap((s) => (s ? [typeof s === 'string' ? { say: s } : s] : []));
  const make = (s: Sentence, quote: number): string => `${s.say}${s.quote === undefined ? '' : cutAt(s.quote, quote).text}${s.after ?? ''}`;
  const out = new Map<Sentence, string>();
  let left = max + 1;
  for (const turn of [all.filter((s) => s.first), all.filter((s) => !s.first)]) {
    for (const s of turn) {
      const short = make(s, QUOTE_MIN);
      if (lengthOf(short) + 1 > left) continue;
      out.set(s, short);
      left -= lengthOf(short) + 1;
    }
    // what is left goes to the quotations
    for (const s of turn) {
      const short = out.get(s);
      if (s.quote === undefined || short === undefined) continue;
      const long = make(s, lengthOf(short) - lengthOf(s.say) - lengthOf(s.after ?? '') + left);
      out.set(s, long);
      left -= lengthOf(long) - lengthOf(short);
    }
  }
  return all.flatMap((s) => out.get(s) ?? []).join(' ');
}

/** "a, b and c"; `left` more are counted. */
export function list(names: readonly string[], left = 0, word: 'and' | 'or' = 'and'): string {
  const parts = left > 0 ? [...names, `${left} more`] : names;
  return parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} ${word} ${parts.at(-1)}`;
}

export const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** How long ago; nobody here knows the user's clock. */
export function ago(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 2) return 'a moment ago';
  if (min < 60) return `${min} minutes ago`;
  const h = Math.round(min / 60);
  if (h < 2) return 'an hour ago';
  if (h < 24) return `${h} hours ago`;
  const d = Math.round(h / 24);
  return d < 2 ? 'a day ago' : `${d} days ago`;
}
