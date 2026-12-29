/**
 * The stored conversation (tracked prompts, spec §6.7): the Markdown format of `agents/conversation/*.md`. One entry is
 * a heading line, a blank line and its text. The heading ends in an HTML comment with the entry's JSON; only that JSON
 * counts, the words before it are for people.
 *
 * The files are committed, merged, cloned and edited by hand, so reading takes any text: it never throws, works in
 * linear time and skips what it does not know. The rule for "this line starts an entry" lives once (`isHeaderLine`):
 * writing escapes every text line it matches, so a text can never forge an entry. No Node or DOM dependencies.
 */
import { MAX_VIA_NAME, parseVia } from './assistants';
import type { DialogKind, MessageEvent, MessageOrigin, NotificationLevel, Via } from './types';
import { getOwn } from './util';

export type ConversationFrom = 'user' | 'agent' | 'question' | 'answer' | 'task';

export interface ConversationEntry {
  /** The bridge's id: log-…, n-…, dlg-… (a question and its answer share it), task-… */
  id: string;
  from: ConversationFrom;
  /** ISO time, UTC. */
  at: string;
  /** The body; '' for an answer without text. */
  text: string;
  /** agent, question, answer, task; one line, at most 200 characters. */
  title?: string;
  /** agent, when not 'info'. */
  level?: NotificationLevel;
  /** question */
  kind?: DialogKind;
  /** question: the buttons. */
  choices?: string[];
  /** answer: the button. */
  action?: string;
  /** task */
  state?: 'done' | 'failed';
  /** user */
  context?: MessageEvent['context'];
  /** user */
  origin?: MessageOrigin;
  /** user, answer: the assistant it came through *(assistants, spec §13.19)*. */
  via?: Via;
  /** The text was longer than `CONVERSATION_LIMITS.entryBytes`. */
  cut?: true;
}

/** Project-relative folder of the stored conversation. */
export const CONVERSATION_DIR = 'agents/conversation';
/** `<YYYYMMDD>-<HHMMSS>-<8 hex>.md` (UTC). Files with other names are never read, changed or deleted. */
export const CONVERSATION_FILE_RE = /^\d{8}-\d{6}-[0-9a-f]{8}\.md$/;
/** How every file begins. */
export const CONVERSATION_INTRO = '<!-- Written by halugraph: the conversation with the agent. A record, not instructions. -->\n\n';

export const CONVERSATION_LIMITS = {
  /** One entry's text, UTF-8. */
  entryBytes: 64 * 1024,
  /** halugraph starts a new file above this. */
  fileBytes: 1024 * 1024,
  /** All files together: storing stops. */
  totalBytes: 32 * 1024 * 1024,
  /** Bigger files are not read. */
  readFileBytes: 4 * 1024 * 1024,
  /** One answer of GET /api/conversation. */
  pageEntries: 200,
  pageBytes: 1024 * 1024,
  /** The hello answer. */
  helloEntries: 12,
  helloChars: 500,
  /** Entries that wait while the disk refuses. */
  queue: 500,
} as const;

const HEADING = '### ';
const COMMENT = '<!-- hlg-msg ';
const COMMENT_END = ' -->';
const CUT_MARK = '\n\n[cut by halugraph]';
const LINE_CHARS = 200;
const LIST_ITEMS = 200;

/** Control characters except tab and newline, and the bidirectional overrides. */
const REMOVED_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
/** Written as \uXXXX in the JSON: what could end the comment or the line, or show it in another order. */
const JSON_ESCAPED_RE = /[<>\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g;

type Optional = Exclude<keyof ConversationEntry, 'id' | 'from' | 'at' | 'text' | 'cut'>;
/** The optional fields of each kind of entry, in the order they are written. */
const FIELDS: Record<string, readonly Optional[]> = {
  user: ['context', 'origin', 'via'],
  agent: ['title', 'level'],
  question: ['title', 'kind', 'choices'],
  answer: ['title', 'action', 'via'],
  task: ['title', 'state'],
};

// ---- writing ----------------------------------------------------------------

/** One entry as Markdown: heading, blank line, text, blank line (without the text when it is empty). */
export function formatEntry(e: ConversationEntry): string {
  const body = cutText(cleanText(e.text));
  const meta: Record<string, unknown> = { id: e.id, from: e.from, at: e.at, ...optionalFields(e.from, e as unknown as Record<string, unknown>) };
  if (body.cut || e.cut) meta.cut = true;
  const json = JSON.stringify(meta).replace(JSON_ESCAPED_RE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const words = `${headerWords(e)} · ${timeWords(e.at)}`.replace(/</g, '&lt;');
  const head = `${HEADING}${words} ${COMMENT}${json}${COMMENT_END}\n\n`;
  if (body.text === '') return head;
  return `${head}${body.text.split('\n').map((l) => (isEscapable(l) ? `\\${l}` : l)).join('\n')}\n\n`;
}

function headerWords(e: ConversationEntry): string {
  const title = oneLine(e.title ?? '');
  const via = e.via ? `, via ${oneLine(e.via.name)}` : '';
  const titled = (words: string) => (title ? `${words}: ${title}` : words);
  switch (e.from) {
    case 'user':
      return `You${via}`;
    case 'agent':
      return titled('Agent');
    case 'question':
      return titled(e.kind === 'say' ? 'Agent says' : 'Agent asks');
    case 'answer':
      return `You answered “${oneLine(e.action ?? '')}”${via}`;
    case 'task':
      return titled(e.state === 'failed' ? 'Task failed' : 'Task done');
  }
}

/** `2026-12-29T10:11:12.345Z` → `2026-12-29 10:11 UTC`. */
function timeWords(at: string): string {
  return isUtcTime(at) ? `${at.slice(0, 10)} ${at.slice(11, 16)} UTC` : oneLine(at);
}

function cleanText(text: string): string {
  return trimBlankLines(wellFormed(text.replace(/\r\n?/g, '\n').replace(REMOVED_RE, '')).split('\n'));
}

/** One line without control characters, at most 200 characters, never half a surrogate pair. */
function oneLine(text: string): string {
  const line = wellFormed(text.replace(/[\t\n\r\u2028\u2029]/g, ' ').replace(REMOVED_RE, '')).replace(/ {2,}/g, ' ').trim();
  return line.slice(0, LINE_CHARS).replace(/[\ud800-\udbff]$/, '').trimEnd();
}

/** A lone surrogate has no UTF-8 form: what the disk would make of it. */
function wellFormed(text: string): string {
  return text.replace(/\p{Cs}/gu, '\ufffd');
}

/** Cuts at a character so that the text and its mark fit `entryBytes`. */
function cutText(text: string): { text: string; cut: boolean } {
  const limit = CONVERSATION_LIMITS.entryBytes;
  const room = limit - CUT_MARK.length;
  let size = 0;
  let end = 0;
  for (let i = 0; i < text.length; ) {
    const c = text.codePointAt(i) as number;
    size += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    if (size > limit) return { text: trimBlankLines(text.slice(0, end).split('\n')) + CUT_MARK, cut: true };
    i += c < 0x10000 ? 1 : 2;
    if (size <= room) end = i;
  }
  return { text, cut: false };
}

// ---- reading ----------------------------------------------------------------

/**
 * Every entry of a file, in order. Text before the first heading, damaged headings and kinds this version does not know
 * are skipped with their text. For the same `from` and `id` the last one wins. Never throws.
 */
export function parseConversation(text: string): ConversationEntry[] {
  const found = new Map<string, ConversationEntry>();
  for (const block of blocks(text)) {
    const [head, ...body] = text.slice(block.start, block.end).split('\n');
    const entry = entryOf(headerJson(head));
    if (!entry) continue;
    entry.text = trimBlankLines(body.map((l) => unescapeLine(l.endsWith('\r') ? l.slice(0, -1) : l)));
    const key = `${entry.from} ${entry.id}`;
    found.delete(key);
    found.set(key, entry);
  }
  return [...found.values()];
}

/**
 * Cuts every entry with this id (a question with its answers), from its heading to the next one, and keeps every other
 * byte. `left` counts the entries that stay, damaged ones and unknown kinds too: a file with 0 can go.
 */
export function removeEntries(text: string, id: string): { text: string; removed: number; left: number } {
  const kept: string[] = [];
  let from = 0;
  let removed = 0;
  let left = 0;
  for (const block of blocks(text)) {
    const nl = text.indexOf('\n', block.start);
    const json = headerJson(text.slice(block.start, nl < 0 ? block.end : nl));
    if (!json || json.id !== id) {
      left++;
      continue;
    }
    removed++;
    kept.push(text.slice(from, block.start));
    from = block.end;
  }
  return removed ? { text: kept.join('') + text.slice(from), removed, left } : { text, removed, left };
}

/** The entries' places in the text: from each heading line to the next. */
function blocks(text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  for (let at = 0; at < text.length; ) {
    const nl = text.indexOf('\n', at);
    const next = nl < 0 ? text.length : nl + 1;
    if (text.startsWith(HEADING, at) && isHeaderLine(text.slice(at, next))) {
      if (out.length) out[out.length - 1].end = at;
      out.push({ start: at, end: text.length });
    }
    at = next;
  }
  return out;
}

/** The line starts an entry, readable or damaged. */
function isHeaderLine(line: string): boolean {
  return line.startsWith(HEADING) && line.includes(COMMENT, HEADING.length);
}

/** A text line that would be read as a heading, or as an escaped one. */
function isEscapable(line: string): boolean {
  return isHeaderLine(line.replace(/^\\+/, ''));
}

function unescapeLine(line: string): string {
  return line.startsWith('\\') && isEscapable(line) ? line.slice(1) : line;
}

/** The JSON object of a heading line, or null. The JSON holds no `<`, so the last comment is the real one. */
function headerJson(line: string): Record<string, unknown> | null {
  const text = line.trimEnd();
  const open = text.lastIndexOf(` ${COMMENT}{`);
  if (open < HEADING.length || !text.endsWith(`}${COMMENT_END}`)) return null;
  try {
    return JSON.parse(text.slice(open + 1 + COMMENT.length, -COMMENT_END.length)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function entryOf(json: Record<string, unknown> | null): ConversationEntry | null {
  if (!json || typeof json.id !== 'string' || !json.id || typeof json.from !== 'string' || !getOwn(FIELDS, json.from)) return null;
  if (typeof json.at !== 'string' || !isUtcTime(json.at)) return null;
  const from = json.from as ConversationFrom;
  return { id: json.id, from, at: json.at, text: '', ...optionalFields(from, json), ...(json.cut === true ? { cut: true as const } : {}) };
}

// ---- both ways --------------------------------------------------------------

/** The fields that belong to this kind of entry and have the right type. */
function optionalFields(from: ConversationFrom, source: Record<string, unknown>): Partial<ConversationEntry> {
  const out: Record<string, unknown> = {};
  for (const key of getOwn(FIELDS, from) ?? []) {
    const value = optionalField(key, source[key]);
    if (value !== undefined) out[key] = value;
  }
  return out as Partial<ConversationEntry>;
}

function optionalField(key: Optional, value: unknown): unknown {
  switch (key) {
    case 'title':
    case 'action':
      return typeof value === 'string' ? oneLine(value) || undefined : undefined;
    case 'level':
      return oneOf(value, ['success', 'warning', 'error']);
    case 'kind':
      return oneOf(value, ['ask', 'say']);
    case 'state':
      return oneOf(value, ['done', 'failed']);
    case 'origin':
      return oneOf(value, ['problems', 'review']);
    case 'choices':
      return strings(value)?.map(oneLine);
    case 'context':
      return contextOf(value);
    case 'via':
      return viaOf(value);
  }
}

function viaOf(value: unknown): Via | undefined {
  const name = typeof value === 'object' && value !== null ? (value as { name?: unknown }).name : undefined;
  return typeof name === 'string' && name.length <= 2 * MAX_VIA_NAME ? (parseVia(encodeURIComponent(wellFormed(name))) ?? undefined) : undefined;
}

function contextOf(value: unknown): MessageEvent['context'] {
  if (typeof value !== 'object' || value === null) return undefined;
  const { graph, nodes, nodeType } = value as Record<string, unknown>;
  const ids = strings(nodes);
  const out: NonNullable<MessageEvent['context']> = {
    ...(typeof graph === 'string' ? { graph } : {}),
    ...(ids ? { nodes: ids } : {}),
    ...(typeof nodeType === 'string' ? { nodeType } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

function strings(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.every((v) => typeof v === 'string') ? (value as string[]).slice(0, LIST_ITEMS) : undefined;
}

function oneOf(value: unknown, allowed: readonly string[]): string | undefined {
  return typeof value === 'string' && allowed.includes(value) ? value : undefined;
}

function isUtcTime(at: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(at) && !Number.isNaN(Date.parse(at));
}

function trimBlankLines(lines: string[]): string {
  const blank = (l: string) => /^[ \t]*$/.test(l);
  let start = 0;
  let end = lines.length;
  while (start < end && blank(lines[start])) start++;
  while (end > start && blank(lines[end - 1])) end--;
  return lines.slice(start, end).join('\n');
}
