/**
 * A user's own assistant that speaks for them (spec §13.19): the header that names it, and the questions only the project
 * window may answer (spec §6.3). No Node or DOM dependencies.
 */
import type { Via } from './types';

/**
 * Names the assistant a message or an answer came through, percent-encoded. In a cloud workspace only the gateway sends
 * it: `FORWARDED_REQUEST_HEADERS` (src/cloud/gateway/policy.ts) does not have it, so a page's own is dropped.
 */
export const VIA_HEADER = 'x-halugraph-via';
/** Characters of a name at most. */
export const MAX_VIA_NAME = 40;
/** It is shown to the user and written into the agent's instructions: words only, nothing that could end a sentence's quote or line. */
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._+&'()-]*$/u;

const isName = (name: string): boolean => NAME_RE.test(name) && !name.endsWith(' ') && [...name].length <= MAX_VIA_NAME;

/** The header's value for an assistant's name; throws for a name the project server would refuse. */
export function viaHeaderValue(name: string): string {
  if (!isName(name)) throw new Error(`not usable as an assistant's name: ${JSON.stringify(name)}`);
  return encodeURIComponent(name);
}

/** The assistant the header names; undefined without a header, null for a value that is no name. */
export function parseVia(value: string | undefined): Via | undefined | null {
  if (value === undefined) return undefined;
  if (value.length > MAX_VIA_NAME * 12) return null; // four bytes of three characters each
  try {
    const name = decodeURIComponent(value);
    return isName(name) ? { name } : null;
  } catch {
    return null;
  }
}

/** The title of a question that has none, as the client and the MCP tools send it. */
const DEFAULT_TITLE = 'Question from the agent';

/** What agents write between the words: any white space, invisible characters, hyphens. */
const GAP = String.raw`[\s\u200b-\u200f\u2060_-]`;
const WORDS = String.raw`${GAP}*in${GAP}+the${GAP}+(?:project${GAP}+)?window`;
/** The marker anywhere. Its end is not asked for: `[in the window: Push?]` counts too. */
const MARKER_RE = new RegExp(String.raw`[[［【]${WORDS}(?![\p{L}\p{N}])`, 'iu');
/** Round brackets are ordinary writing, so they count only where nothing but signs and numbers stands before them. */
const ROUND_RE = new RegExp(String.raw`^[^\p{L}]{0,40}[(（]${WORDS}${GAP}*\\?[)）]`, 'iu');

/** What can stand around the marker: quotes, Markdown emphasis, tags. */
const WRAP = String.raw`(?:["'“”„‟‘’‚«»‹›*_~${'`'}]|<\/?[a-z]{1,10}>)`;
const removal = (open: string, close: string): RegExp =>
  new RegExp(String.raw`(${WRAP}{0,8})\\?[${open}]${WORDS}${GAP}*(?::${GAP}*)?\\?[${close}][ \t]*:?(${WRAP}{0,8})[ \t]*:?\s*`, 'giu');
const REMOVE_RE = removal('[［【', '\\]］】');
const REMOVE_ROUND_RE = removal('(（', ')）');
const WRAP_RE = new RegExp(WRAP, 'giu');

/** Does `close` end what `open` began? */
function isPair(open: string, close: string): boolean {
  if (open.startsWith('<')) return close === `</${open.slice(1)}`;
  if (/["'*_~`]/.test(open)) return open === close;
  return !close.startsWith('<') && !/["'*_~`]/.test(close); // typographic quotes differ between languages
}

/** A line without its markers and what stood only around them. */
function withoutMarker(line: string, round: boolean): string {
  const remove = (_all: string, before: string, after: string): string => {
    const opened: string[] = [...(before.match(WRAP_RE) ?? [])];
    const closing: string[] = [...(after.match(WRAP_RE) ?? [])];
    while (opened.length && closing.length && isPair(opened[opened.length - 1], closing[0])) {
      opened.pop();
      closing.shift();
    }
    return opened.join('') + closing.join('');
  };
  const rest = line.replace(REMOVE_RE, remove);
  return (round ? rest.replace(REMOVE_ROUND_RE, remove) : rest).replace(/^[\s\u200b-\u200f\u2060]+/, '').trimEnd();
}

/**
 * A dialog with `[in the window]` anywhere in its title or text is page-only: a marker that is overlooked would let an
 * assistant answer, one too many only sends the user to the window. The marker goes from the title and from the first line
 * of the text; further down it may be a quotation, and stays.
 */
export function takePageOnly(title: string, markdown: string): { title: string; markdown: string; pageOnly: boolean } {
  const start = /\S/.exec(markdown.replace(/[\u200b-\u200f\u2060]/g, ' '))?.index ?? 0;
  const lineEnd = markdown.slice(start).search(/[\r\n]/);
  const end = lineEnd < 0 ? markdown.length : start + lineEnd;
  const line = markdown.slice(start, end);
  const [roundTitle, roundLine] = [ROUND_RE.test(title), ROUND_RE.test(line)];
  const [inTitle, inText] = [roundTitle || MARKER_RE.test(title), roundLine || MARKER_RE.test(markdown)];
  if (!inTitle && !inText) return { title, markdown, pageOnly: false };
  return {
    title: inTitle ? withoutMarker(title, roundTitle) || DEFAULT_TITLE : title,
    markdown: inText ? (withoutMarker(line, roundLine) + markdown.slice(end)).trim() : markdown,
    pageOnly: true,
  };
}
