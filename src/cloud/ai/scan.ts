/**
 * halugraph AI's request scanner and rewrite (spec §13.17 The scanner, The rewrite, The bound and admission). Pure: no
 * I/O, no clock, no locale; runs on every OS. The broker calls it on every request body a workspace sends
 * (attacker-controlled input, spec §13 invariant 1) before anything reaches Google.
 *
 * `scanAiRequest(raw)` reads the body once, as strict RFC 8259 JSON over bytes (spec §13.17 The scanner):
 *
 *   - whitespace SP / HT / LF / CR only; no BOM, comments, trailing commas or trailing bytes; the top level an object;
 *   - strings are skipped, never decoded: the next `"` (a short JS look-ahead, then `Buffer.indexOf`), escaped when an
 *     odd run of backslashes precedes it. A `\u` escape whose four digits would reach the closing quote is refused, so
 *     the string's end is the same for every JSON parser. Other string contents are Google's to judge;
 *   - limits, checked as they grow (an early refusal): depth ≤ 64, bytes outside strings ≤ 2 MiB, structural tokens
 *     (`{ } [ ] : ,`, every key and every value) ≤ 500 000, members of the top level ≤ 64. Strings cost one search each, so a 50 MiB body of text and
 *     images is cheap, and the non-string work is bounded whatever the body: the worst is the token cap's worth of
 *     short strings and keys (escaped keys included), up to about 40 ms of CPU alone — accepted (spec §13.17): the
 *     broker is its own process, so a stall touches only halugraph AI's traffic, never the gateway;
 *   - the **allow-list** of spec §13.17 The scanner over the **decoded** names of structural keys: a key with a
 *     backslash or a byte outside printable ASCII is decoded by hand exactly as `JSON.parse` would (keys over 256 bytes
 *     are refused first); in structural objects its bytes are looked up, no string made. The top level holds at most 64
 *     members. Both proto JSON spellings are taken (camelCase and snake_case), one per object; a duplicate key or a
 *     second spelling in a structural object is refused. Unknown keys of the top level are dropped (named in
 *     `dropped`); elsewhere they are refused. Free-form positions (`args`, `response`, the schemas) take any key and
 *     any value.
 *
 * The result has the byte ranges of `contents`, `systemInstruction` and `tools` — forwarded as slices of the body,
 * never re-serialised — and the parsed `generationConfig` / `toolConfig` / `safetySettings`, which `buildAiRequest`
 * rebuilds from scratch (spec §13.17 The rewrite): `thinkingBudget` never reaches Google, `thinkingLevel` is the
 * configured one, `maxOutputTokens` is clamped, and the client's `labels`, `cachedContent`, `serviceTier`, `store` …
 * are gone (`store: false` is halugraph's own).
 *
 * Refusals are 400 `request` with one plain sentence that names the path (`halugraph AI does not take
 * "contents[].parts[].fileData".`). A sentence holds only fixed words and known field names — never a name the client
 * made up, never a digit — so OpenCode neither retries it nor takes it for a context overflow (spec §13.17 Errors;
 * `scan.test.ts` checks every sentence against OpenCode 1.18.34's patterns).
 *
 * `inputBound(scan, o)` is the sound upper bound of the input tokens (spec §13.17 The bound and admission), from the
 * counts the scan keeps.
 */
import { isAiModel, type AiThinking } from '../../shared/halugraphAi';

/** The scanner's limits (spec §13.17 The scanner). */
export const AI_SCAN_LIMITS = {
  /** Open objects and arrays at once (the top level is 1). */
  depth: 64,
  /** Bytes outside strings: whitespace, punctuation, numbers, literals (an OpenCode session of 10 000 parts ≈ 200 KiB). */
  nonStringBytes: 2 * 1024 * 1024,
  /** `{ } [ ] : ,`, every key and every value. */
  tokens: 500_000,
  /** A key in a structural position (free-form keys are unlimited, but counted in the limits). */
  structuralKeyBytes: 256,
  /** Members of the top level, known and dropped (OpenCode sends at most 7; every name there is decoded and kept). */
  topFields: 64,
  /** The client's `generationConfig` as written (it is parsed, then rebuilt). */
  generationConfig: 1024 * 1024,
  toolConfig: 64 * 1024,
  safetySettings: 64 * 1024,
} as const;

export type AiScanLimits = { readonly [K in keyof typeof AI_SCAN_LIMITS]: number };

/**
 * The input bound's constants (spec §13.17 The bound and admission).
 * - `imageTokens`: Gemini 3's largest image cost, `media_resolution` ultra_high = 2240 tokens per image (Google's media
 *   resolution page, read 2026-10-11). UNCERTAIN (Google does not say whether an image's count is fixed): the broker's
 *   self-check (spec §13.17 The bound and admission) counts the requests Google billed above the bound.
 * - text: at most 1 token per byte (Gemini's tokenizer falls back to bytes); `perPart` / `perContent` / `base` cover
 *   the per-part and per-turn framing Google adds and the prompt template.
 * - `contextTokens`: the context of today's Gemini models. The bound's cap is never below it: `context_tokens` in cloud.yaml only
 *   tells OpenCode how much to send, so Google can bill a larger prompt than that.
 */
export const AI_BOUND = { imageTokens: 2240, perPart: 16, perContent: 32, base: 1024, contextTokens: 1_048_576 } as const;

export interface ScanResult {
  ok: true;
  /** Byte ranges in the body (`raw.subarray(a, b)` is the member's value as the client wrote it). */
  ranges: { contents: [number, number]; systemInstruction?: [number, number]; tools?: [number, number] };
  generationConfig?: Record<string, unknown>;
  toolConfig?: Record<string, unknown>;
  safetySettings?: unknown[];
  /** Top-level members dropped (≤ 16 names, then `…`; a name that is not a plain field name is `?`): for the journal. */
  dropped: string[];
  /** Body bytes outside inlineData data strings (their quotes included). */
  textBytes: number;
  /** Content objects: the items of `contents`, and `systemInstruction`. */
  contentsCount: number;
  /** Part objects: those of every Content, and those of every functionResponse. */
  partsCount: number;
  /** One per inlineData: its MIME type as written (decoded) and its decoded size (base64 length × 3 / 4 − padding). */
  media: { mime: string; bytes: number }[];
}

export interface ScanRefusal {
  ok: false;
  code: 'request';
  /** One sentence for the user (OpenCode shows it). */
  message: string;
}

export interface AiRewriteOptions {
  /** cloud.yaml `max_output_tokens`: the clamp, and the value when the client sends none. */
  maxOutputTokens: number;
  /** The model's configured level: set on every request. */
  thinking: AiThinking;
  /** `aiSafetyId(salt, userId)` → `labels.safety_identifier` (spec §13.17 The rewrite); absent = no labels. */
  safetyId?: string;
  /** `false`: Google is told not to log the request, whatever the project's own setting; absent = nothing is said. */
  store?: false;
}

// ---------------------------------------------------------------------------------------------------------------
// Refusal sentences (fixed words only: spec §13.17 The scanner)
// ---------------------------------------------------------------------------------------------------------------

class Refusal extends Error {}
const refuse = (message: string): never => {
  throw new Refusal(message);
};
const malformed = (what: string): never => refuse(`This request is not well-formed JSON (${what}).`);
const TOO_MANY_FIELDS = 'This request has more fields than halugraph AI takes.';
const TOO_DEEP = 'This request is nested deeper than halugraph AI takes.';
const KEY_TOO_LONG = 'This request has a field name longer than halugraph AI takes.';
const NOT_AN_OBJECT = 'halugraph AI takes a JSON object at the top level.';
const NEEDS_CONTENTS = 'halugraph AI needs "contents" with at least one item.';
const TOOLS_ONLY = 'halugraph AI offers your own function tools only';

// ---------------------------------------------------------------------------------------------------------------
// Positions (spec §13.17 The scanner): what a structural object or array may hold
// ---------------------------------------------------------------------------------------------------------------

// containers
const P_FREE = 0;
const P_TOP = 1;
const P_CONTENTS = 2;
const P_CONTENT = 3;
const P_PARTS = 4;
const P_PART = 5;
const P_INLINE = 6;
const P_FCALL = 7;
const P_FRESP = 8;
const P_FRPARTS = 9;
const P_FRPART = 10;
const P_TOOLS = 11;
const P_TOOL = 12;
const P_FDECLS = 13;
const P_FDECL = 14;
// scalar slots and special keys
const W_STRING = 20;
const W_BOOL = 21;
const W_MIME = 22;
const W_DATA = 23;
const W_PARSED = 24;
const W_DROP = 25;
const W_REFUSED = 26;
const W_TOOL_REFUSED = 27;

const ARRAY_POS = new Uint8Array(32);
for (const p of [P_CONTENTS, P_PARTS, P_FRPARTS, P_TOOLS, P_FDECLS]) ARRAY_POS[p] = 1;
const OBJECT_POS = new Uint8Array(32);
for (const p of [P_TOP, P_CONTENT, P_PART, P_INLINE, P_FCALL, P_FRESP, P_FRPART, P_TOOL, P_FDECL]) OBJECT_POS[p] = 1;
/** The position of an array's items. */
const ITEM_POS = new Uint8Array(32);
ITEM_POS[P_CONTENTS] = P_CONTENT;
ITEM_POS[P_PARTS] = P_PART;
ITEM_POS[P_FRPARTS] = P_FRPART;
ITEM_POS[P_TOOLS] = P_TOOL;
ITEM_POS[P_FDECLS] = P_FDECL;
ITEM_POS[P_FREE] = P_FREE;

type TopSlot = 'contents' | 'systemInstruction' | 'tools' | 'toolConfig' | 'safetySettings' | 'generationConfig';

interface Field {
  /** The camelCase name (paths and messages use it). */
  readonly name: string;
  /** One bit per field of its object: both spellings share it (duplicates). */
  readonly bit: number;
  readonly want: number;
  readonly slot?: TopSlot;
}

const snake = (camel: string): string => camel.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

function table(
  allowed: readonly (readonly [string, number] | readonly [string, number, TopSlot])[],
  refused: readonly string[] = [],
  o: { snakeAllowed?: boolean; refusedWant?: number } = {},
): Map<string, Field> {
  const m = new Map<string, Field>();
  let bit = 1;
  for (const [name, want, slot] of allowed) {
    const f: Field = { name, bit, want, slot };
    bit <<= 1;
    m.set(name, f);
    const s = snake(name);
    // the top level drops a snake alias (spec §13.17 The rewrite), but it still counts as the field's second spelling
    if (s !== name) m.set(s, o.snakeAllowed === false ? { name, bit: f.bit, want: W_DROP } : f);
  }
  for (const name of refused) {
    for (const spelling of new Set([name, snake(name)])) m.set(spelling, { name: spelling, bit: 0, want: o.refusedWant ?? W_REFUSED });
  }
  return m;
}

const FIELDS: (Map<string, Field> | null)[] = [];
FIELDS[P_TOP] = table(
  [
    ['contents', P_CONTENTS, 'contents'],
    ['systemInstruction', P_CONTENT, 'systemInstruction'],
    ['tools', P_TOOLS, 'tools'],
    ['toolConfig', W_PARSED, 'toolConfig'],
    ['safetySettings', W_PARSED, 'safetySettings'],
    ['generationConfig', W_PARSED, 'generationConfig'],
  ],
  [],
  { snakeAllowed: false },
);
FIELDS[P_CONTENT] = table([
  ['role', W_STRING],
  ['parts', P_PARTS],
]);
FIELDS[P_PART] = table(
  [
    ['text', W_STRING],
    ['inlineData', P_INLINE],
    ['functionCall', P_FCALL],
    ['functionResponse', P_FRESP],
    ['thought', W_BOOL],
    ['thoughtSignature', W_STRING],
  ],
  ['fileData', 'videoMetadata', 'mediaResolution', 'partMetadata', 'executableCode', 'codeExecutionResult'],
);
FIELDS[P_INLINE] = table([
  ['mimeType', W_MIME],
  ['data', W_DATA],
]);
FIELDS[P_FCALL] = table([
  ['id', W_STRING],
  ['name', W_STRING],
  ['args', P_FREE],
]);
FIELDS[P_FRESP] = table(
  [
    ['id', W_STRING],
    ['name', W_STRING],
    ['response', P_FREE],
    ['parts', P_FRPARTS],
  ],
  ['willContinue', 'scheduling'],
);
FIELDS[P_FRPART] = table([['inlineData', P_INLINE]], ['fileData']);
FIELDS[P_TOOL] = table(
  [['functionDeclarations', P_FDECLS]],
  ['googleSearch', 'googleSearchRetrieval', 'urlContext', 'codeExecution', 'computerUse', 'fileSearch', 'mcpServers', 'googleMaps', 'retrieval', 'enterpriseWebSearch'],
  { refusedWant: W_TOOL_REFUSED },
);
FIELDS[P_FDECL] = table(
  [
    ['name', W_STRING],
    ['description', W_STRING],
    ['parameters', P_FREE],
    ['parametersJsonSchema', P_FREE],
    ['response', P_FREE],
    ['responseJsonSchema', P_FREE],
  ],
  ['behavior'],
);

/**
 * The same tables by length and bytes (every known name is ASCII): a structural key is looked up without a string
 * being made for it — the token cap's worth of keys stays cheap (the budget of spec §13.17 The scanner).
 */
const FIELD_BY_LEN: ((readonly [Uint8Array, Field])[] | undefined)[][] = FIELDS.map((m) => {
  const t: ((readonly [Uint8Array, Field])[] | undefined)[] = [];
  for (const [name, field] of m ?? []) (t[name.length] ??= []).push([Buffer.from(name, 'latin1'), field] as const);
  return t;
});

/** The known field whose name is the `len` bytes of `buf` at `from`, in the table of a position. */
function fieldOf(table: ((readonly [Uint8Array, Field])[] | undefined)[], buf: Uint8Array, from: number, len: number): Field | undefined {
  const list = table[len];
  if (list === undefined) return undefined;
  next: for (const [bytes, field] of list) {
    for (let j = 0; j < len; j++) if (bytes[j] !== buf[from + j]) continue next;
    return field;
  }
  return undefined;
}

const KIND_OF: Record<number, string> = {
  [W_STRING]: 'a string',
  [W_MIME]: 'a string',
  [W_DATA]: 'a string',
  [W_BOOL]: 'true or false',
};
const kindOf = (want: number): string => KIND_OF[want] ?? (ARRAY_POS[want] ? 'a list' : 'an object');

const PARSED_LIMIT: Record<string, keyof AiScanLimits> = { generationConfig: 'generationConfig', toolConfig: 'toolConfig', safetySettings: 'safetySettings' };

// ---------------------------------------------------------------------------------------------------------------
// Bytes
// ---------------------------------------------------------------------------------------------------------------

const QUOTE = 0x22;
const BSL = 0x5c;
const SMALL_U = 0x75;
const COMMA = 0x2c;
const COLON = 0x3a;
const LBRACE = 0x7b;
const RBRACE = 0x7d;
const LBRACKET = 0x5b;
const RBRACKET = 0x5d;
const MINUS = 0x2d;
const IS_WS = new Uint8Array(256);
IS_WS[0x20] = IS_WS[0x09] = IS_WS[0x0a] = IS_WS[0x0d] = 1;
const IS_DIGIT = new Uint8Array(256);
for (let c = 0x30; c <= 0x39; c++) IS_DIGIT[c] = 1;
/** Bytes a structural key may hold as they are (printable ASCII except `\`). */
const PLAIN_KEY = new Uint8Array(256);
for (let c = 0x20; c < 0x7f; c++) PLAIN_KEY[c] = c === BSL ? 0 : 1;
/** Slots that take any value (free-form, the parsed configs, a dropped member). */
const ANY_VALUE = new Uint8Array(32);
ANY_VALUE[P_FREE] = ANY_VALUE[W_PARSED] = ANY_VALUE[W_DROP] = 1;
/** Slots that take a string. */
const STRING_VALUE = new Uint8Array(32);
STRING_VALUE[P_FREE] = STRING_VALUE[W_PARSED] = STRING_VALUE[W_DROP] = STRING_VALUE[W_STRING] = STRING_VALUE[W_MIME] = STRING_VALUE[W_DATA] = 1;
const PLAIN_NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MAX_DROPPED = 16;

/** How far the scanner walks a string byte by byte before it asks `Buffer.indexOf` (dense escapes stay cheap). */
const LOOK_AHEAD = 32;

/** The index after the closing quote of the string that opens at `start`, or a refusal. */
function stringEnd(raw: Buffer, start: number, n: number): number {
  let k = start + 1;
  let q: number;
  for (;;) {
    // byte by byte for a while, skipping escapes …
    const stop = k + LOOK_AHEAD < n ? k + LOOK_AHEAD : n;
    while (k < stop) {
      const c = raw[k];
      if (c === QUOTE) break;
      k += c === BSL ? 2 : 1;
    }
    if (k < stop) {
      q = k;
      break;
    }
    if (k >= n) return malformed('a string without its closing quote');
    // … then the next quote by Buffer.indexOf: escaped when an odd run of backslashes ends right before it (`k` is
    // never inside an escape, so the run is counted back to `k` at most)
    const j = raw.indexOf(QUOTE, k);
    if (j < 0) return malformed('a string without its closing quote');
    let b = j - 1;
    while (b >= k && raw[b] === BSL) b--;
    if (((j - 1 - b) & 1) === 0) {
      q = j;
      break;
    }
    k = j + 1;
  }
  // a \u escape needs four characters: one whose digits would reach the quote is malformed (not a boundary to guess)
  for (let b = q - 2; b >= q - 5 && b > start; b--) {
    if (raw[b] === BSL && raw[b + 1] === SMALL_U) {
      let x = b;
      while (x > start && raw[x] === BSL) x--;
      if ((b - x) & 1) malformed('a bad escape');
    }
  }
  return q + 1;
}

/** A hex digit's value, or -1. */
const HEX = new Int8Array(256).fill(-1);
for (let c = 0; c < 10; c++) HEX[0x30 + c] = c;
for (let c = 0; c < 6; c++) HEX[0x41 + c] = HEX[0x61 + c] = 10 + c;
/** The code unit a one-character escape (`\"`, `\\`, `\/`, `\b`, `\f`, `\n`, `\r`, `\t`) stands for, by its byte; else -1. */
const SIMPLE_ESCAPE = new Int32Array(256).fill(-1);
for (const [c, v] of [['"', '"'], ['\\', '\\'], ['/', '/'], ['b', '\b'], ['f', '\f'], ['n', '\n'], ['r', '\r'], ['t', '\t']]) SIMPLE_ESCAPE[c.charCodeAt(0)] = v.charCodeAt(0);

/** The bytes of a short string being decoded: every code unit ≤ U+00FF, read back as latin1 (keys are ≤ 256 bytes). */
const UNITS = Buffer.alloc(512);

/**
 * The decoded text of the short string token [a, b) (quotes included; a structural key, a `mimeType`): as it is when
 * plain, else decoded by hand exactly as `JSON.parse(raw.toString('utf8', a, b))` would — bytes as UTF-8, the eight
 * one-character escapes and `\uXXXX` as code units; a control character or another escape is malformed. Never
 * `JSON.parse`, never a string per escape: when every code unit is at most U+00FF the units are written as bytes and
 * read back as latin1, about as cheap as a plain key of the same bytes (`JSON.parse` per key cost a body of escaped keys
 * at the token cap two to three times as much).
 */
function decodeString(raw: Buffer, a: number, b: number, what: string): string {
  const end = b - 1;
  let k = a + 1;
  while (k < end && PLAIN_KEY[raw[k]]) k++;
  if (k === end) return raw.toString('latin1', a + 1, end);
  const n = decodeToUnits(raw, a, b, what);
  return n < 0 ? decodeLong(raw, a, b, what) : UNITS.toString('latin1', 0, n);
}

/**
 * The code units of the string token [a, b) as bytes into `UNITS` (each ≤ U+00FF), and their number; -1 when a code
 * unit is above U+00FF, a byte belongs to a UTF-8 sequence or the string is long (then `decodeLong`). A control
 * character or a bad escape is malformed.
 */
function decodeToUnits(raw: Buffer, a: number, b: number, what: string): number {
  const end = b - 1;
  if (end - a > UNITS.length) return -1;
  let n = 0;
  for (let k = a + 1; k < end; k++) {
    const c = raw[k];
    if (c < 0x20) return malformed(what);
    if (c >= 0x80) return -1;
    if (c !== BSL) {
      UNITS[n++] = c;
      continue;
    }
    // the escape, inline (escapeAt's rules): `\u` and four hex digits before the end, or one of the eight
    const e = k + 1 < end ? raw[k + 1] : -1;
    if (e === SMALL_U) {
      if (k + 5 >= end) return malformed(what);
      const h = (HEX[raw[k + 2]] << 12) | (HEX[raw[k + 3]] << 8) | (HEX[raw[k + 4]] << 4) | HEX[raw[k + 5]];
      // a -1 digit makes the whole value negative
      if (h < 0) return malformed(what);
      if (h > 0xff) return -1;
      UNITS[n++] = h;
      k += 5;
    } else {
      const v = e < 0 ? -1 : SIMPLE_ESCAPE[e];
      if (v < 0) return malformed(what);
      UNITS[n++] = v;
      k += 1;
    }
  }
  return n;
}

/** The code unit of the escape `escapeAt` read last. */
const ESCAPED = { unit: 0 };

/** The escape at `k` (a backslash before `end`): its code unit into `ESCAPED.unit`; the index of its last byte. */
function escapeAt(raw: Buffer, k: number, end: number, what: string): number {
  const e = k + 1 < end ? raw[k + 1] : -1;
  if (e === SMALL_U) {
    if (k + 5 >= end) return malformed(what);
    const h0 = HEX[raw[k + 2]];
    const h1 = HEX[raw[k + 3]];
    const h2 = HEX[raw[k + 4]];
    const h3 = HEX[raw[k + 5]];
    if ((h0 | h1 | h2 | h3) < 0) return malformed(what);
    ESCAPED.unit = (h0 << 12) | (h1 << 8) | (h2 << 4) | h3;
    return k + 5;
  }
  const v = e < 0 ? -1 : SIMPLE_ESCAPE[e];
  if (v < 0) return malformed(what);
  ESCAPED.unit = v;
  return k + 1;
}

/** `decodeString` for a string with UTF-8 bytes (or a long one): runs of bytes as UTF-8, escapes as code units. */
function decodeLong(raw: Buffer, a: number, b: number, what: string): string {
  const end = b - 1;
  let out = '';
  let run = a + 1;
  for (let k = a + 1; k < end; k++) {
    const c = raw[k];
    if (c < 0x20) return malformed(what);
    if (c !== BSL) continue;
    if (k > run) out += raw.toString('utf8', run, k);
    k = escapeAt(raw, k, end, what);
    out += String.fromCharCode(ESCAPED.unit);
    run = k + 1;
  }
  if (end > run) out += raw.toString('utf8', run, end);
  return out;
}

/**
 * The end of the number at `i` (RFC 8259's grammar). `lim` is where the non-string budget runs out: a number that
 * reaches it ends there (the caller refuses the body for its size, not its grammar).
 */
function numberEnd(raw: Buffer, i: number, lim: number): number {
  let k = i;
  if (raw[k] === MINUS) k++;
  if (k >= lim) return lim;
  if (!IS_DIGIT[raw[k]]) return malformed('a bad number');
  if (raw[k] === 0x30) {
    k++;
    if (k < lim && IS_DIGIT[raw[k]]) return malformed('a bad number');
  } else {
    while (k < lim && IS_DIGIT[raw[k]]) k++;
  }
  if (k < lim && raw[k] === 0x2e) {
    k++;
    if (k >= lim) return lim;
    if (!IS_DIGIT[raw[k]]) return malformed('a bad number');
    while (k < lim && IS_DIGIT[raw[k]]) k++;
  }
  if (k < lim && (raw[k] === 0x65 || raw[k] === 0x45)) {
    k++;
    if (k < lim && (raw[k] === 0x2b || raw[k] === MINUS)) k++;
    if (k >= lim) return lim;
    if (!IS_DIGIT[raw[k]]) return malformed('a bad number');
    while (k < lim && IS_DIGIT[raw[k]]) k++;
  }
  return k;
}

/** The end of `true`, `false` or `null` at `i`. */
function literalEnd(raw: Buffer, i: number, n: number): number {
  const c = raw[i];
  const word = c === 0x74 ? 'true' : c === 0x66 ? 'false' : 'null';
  for (let k = 1; k < word.length; k++) {
    if (i + k >= n) return malformed('an unexpected end');
    if (raw[i + k] !== word.charCodeAt(k)) return malformed('an unexpected byte');
  }
  return i + word.length;
}

// ---------------------------------------------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------------------------------------------

// parser states
const S_VALUE = 0;
const S_AFTER = 1;
const S_KEY_FIRST = 2;
const S_KEY = 3;
const S_COLON = 4;
const S_ITEM_FIRST = 5;
const S_DONE = 6;

/** The frame stack: one entry per open object or array (typed arrays; `depth` ≤ the limit). */
interface Frames {
  pos: Uint8Array;
  isArray: Uint8Array;
  /** The fields seen in a structural object (duplicates, two spellings). */
  mask: Int32Array;
  /** Items of an array. */
  count: Int32Array;
  /** The path segment: a field name, or `[]` for an array item. */
  seg: string[];
}

/** The top level's members, recorded as they end. */
interface Top {
  ranges: Partial<Record<TopSlot, [number, number]>>;
  parsed: Partial<Record<TopSlot, unknown>>;
  dropped: string[];
  droppedMore: boolean;
  /** Names of dropped members (their duplicates are refused too). */
  names: Set<string>;
  /** Members of the top level read so far, and the most it may hold (`AiScanLimits.topFields`). */
  count: number;
  maxCount: number;
  /** The member being read (null: dropped). */
  field: Field | null;
  start: number;
}

/** `contents[].parts[].inlineData` …, from the frames below `depth`, plus `extra`. */
function pathOf(f: Frames, depth: number, extra?: string): string {
  let p = '';
  for (let d = 1; d < depth; d++) p += f.seg[d] === '[]' ? '[]' : p ? `.${f.seg[d]}` : f.seg[d];
  if (extra !== undefined) p += p ? `.${extra}` : extra;
  return p;
}

function wrongKind(f: Frames, depth: number, field: Field | null, want: number): never {
  if (depth === 0) return refuse(NOT_AN_OBJECT);
  return refuse(`halugraph AI takes "${f.isArray[depth - 1] ? `${pathOf(f, depth)}[]` : pathOf(f, depth, field!.name)}" only as ${kindOf(want)}.`);
}

/** A field that is dropped (an unknown top-level member). */
const DROPPED: Field = { name: '', bit: 0, want: W_DROP };

/**
 * The key [a, b) of a structural object at `depth`: its field (refusals: spec §13.17 The scanner), or DROPPED at the
 * top level.
 */
function structuralKey(raw: Buffer, a: number, b: number, f: Frames, depth: number, top: Top, maxKeyBytes: number): Field {
  if (b - a - 2 > maxKeyBytes) refuse(KEY_TOO_LONG);
  const t = depth - 1;
  const pos = f.pos[t];
  if (pos === P_TOP) {
    // the top level's members are counted before a name is read: at most `topFields` names are ever decoded and kept
    if (++top.count > top.maxCount) refuse(TOO_MANY_FIELDS);
    const name = decodeString(raw, a, b, 'a bad field name');
    const field = FIELDS[P_TOP]!.get(name);
    if (field === undefined) {
      if (top.names.has(name)) refuse('halugraph AI takes a field of the request only once.');
      top.names.add(name);
    } else {
      if (f.mask[t] & field.bit) refuse(`halugraph AI takes "${field.name}" only once.`);
      f.mask[t] |= field.bit;
    }
    if (field === undefined || field.want === W_DROP) {
      if (top.dropped.length < MAX_DROPPED) top.dropped.push(PLAIN_NAME_RE.test(name) ? name : '?');
      else top.droppedMore = true;
      top.field = null;
      return field ?? DROPPED;
    }
    top.field = field;
    return field;
  }
  // elsewhere a key is looked up by its bytes (plain, or decoded into UNITS); no known name has a code unit above U+007F
  const end = b - 1;
  let k = a + 1;
  while (k < end && PLAIN_KEY[raw[k]]) k++;
  let field: Field | undefined;
  if (k === end) field = fieldOf(FIELD_BY_LEN[pos], raw, a + 1, end - a - 1);
  else {
    const n = decodeToUnits(raw, a, b, 'a bad field name');
    if (n >= 0) field = fieldOf(FIELD_BY_LEN[pos], UNITS, 0, n);
    else decodeLong(raw, a, b, 'a bad field name'); // malformed is refused as such; else the name is unknown
  }
  if (field === undefined) return refuse(pos === P_TOOL ? `${TOOLS_ONLY}.` : `halugraph AI does not take an unknown field in "${pathOf(f, depth)}".`);
  if (field.want === W_REFUSED) refuse(`halugraph AI does not take "${pathOf(f, depth, field.name)}".`);
  if (field.want === W_TOOL_REFUSED) refuse(`${TOOLS_ONLY}, not ${field.name}.`);
  if (f.mask[t] & field.bit) refuse(`halugraph AI takes "${pathOf(f, depth, field.name)}" only once.`);
  f.mask[t] |= field.bit;
  return field;
}

/** A member of the top level ended at `end`: a slice's range, or a parsed config (size and kind checked). */
function topValue(raw: Buffer, top: Top, end: number, L: AiScanLimits): void {
  const field = top.field;
  if (field === null || field.slot === undefined) return;
  const slot = field.slot;
  if (field.want !== W_PARSED) {
    top.ranges[slot] = [top.start, end];
    return;
  }
  if (end - top.start > L[PARSED_LIMIT[slot]]) refuse(`${slot} is too big for halugraph AI.`);
  let v: unknown;
  try {
    v = JSON.parse(raw.toString('utf8', top.start, end));
  } catch {
    malformed('a bad string');
  }
  const list = slot === 'safetySettings';
  if (list ? !Array.isArray(v) : !v || typeof v !== 'object' || Array.isArray(v)) refuse(`halugraph AI takes "${slot}" only as ${list ? 'a list' : 'an object'}.`);
  top.parsed[slot] = v;
}

export function scanAiRequest(raw: Buffer, limits: AiScanLimits = AI_SCAN_LIMITS): ScanResult | ScanRefusal {
  try {
    return scan(raw, limits);
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, code: 'request', message: e.message };
    throw e;
  }
}

/**
 * One pass over the body. No closure captures the loop's variables (they stay in registers); the helpers above take
 * what they need. A value's slot (`want`) is a position for a container, or a scalar kind.
 */
function scan(raw: Buffer, L: AiScanLimits): ScanResult {
  const n = raw.length;
  if (n >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) malformed('a byte order mark');
  const maxDepth = L.depth;
  const maxNonString = L.nonStringBytes;
  const maxTokens = L.tokens;
  const maxKeyBytes = L.structuralKeyBytes;
  const f: Frames = {
    pos: new Uint8Array(maxDepth + 1),
    isArray: new Uint8Array(maxDepth + 1),
    mask: new Int32Array(maxDepth + 1),
    count: new Int32Array(maxDepth + 1),
    seg: new Array<string>(maxDepth + 1),
  };
  const fPos = f.pos;
  const fIsArray = f.isArray;
  const fCount = f.count;
  const top: Top = { ranges: {}, parsed: {}, dropped: [], droppedMore: false, names: new Set(), count: 0, maxCount: L.topFields, field: null, start: 0 };
  const media: { mime: string; bytes: number }[] = [];

  let depth = 0;
  let i = 0;
  let tokens = 0;
  let stringBytes = 0;
  /** No whitespace run may pass this: min(n, bytes in strings + the non-string budget + 1). */
  let wsLimit = Math.min(n, maxNonString + 1);
  let dataBytes = 0;
  let contentsCount = 0;
  let partsCount = 0;
  let inlineMime = '';
  let inlineBytes = 0;
  let want = P_TOP;
  let wantField: Field | null = null;
  let state = S_VALUE;

  for (;;) {
    while (i < wsLimit && IS_WS[raw[i]] === 1) i++;
    if (i - stringBytes > maxNonString) refuse(TOO_MANY_FIELDS);
    if (i >= n) {
      if (state === S_DONE) break;
      malformed('an unexpected end');
    }
    if (state === S_DONE) malformed('bytes after the end');
    const c = raw[i];
    let closing = false;

    if (state === S_VALUE) {
      if (c === LBRACE || c === LBRACKET) {
        const isArray = c === LBRACKET ? 1 : 0;
        let pos = P_FREE;
        if (isArray === 1 ? ARRAY_POS[want] === 1 : OBJECT_POS[want] === 1) pos = want;
        else if (ANY_VALUE[want] !== 1) wrongKind(f, depth, wantField, want);
        if (depth >= maxDepth) refuse(TOO_DEEP);
        if (++tokens > maxTokens) refuse(TOO_MANY_FIELDS);
        if (depth === 1) top.start = i;
        fPos[depth] = pos;
        fIsArray[depth] = isArray;
        f.mask[depth] = 0;
        fCount[depth] = 0;
        if (pos !== P_FREE) f.seg[depth] = depth === 0 ? '' : fIsArray[depth - 1] === 1 ? '[]' : wantField!.name;
        depth++;
        i++;
        if (pos === P_CONTENT) contentsCount++;
        else if (pos === P_PART || pos === P_FRPART) partsCount++;
        else if (pos === P_INLINE) {
          inlineMime = '';
          inlineBytes = 0;
        }
        state = isArray === 1 ? S_ITEM_FIRST : S_KEY_FIRST;
        continue;
      }
      if (depth === 0) refuse(NOT_AN_OBJECT);
      const start = i;
      if (c === QUOTE) {
        if (STRING_VALUE[want] !== 1) wrongKind(f, depth, wantField, want);
        const end = stringEnd(raw, i, n);
        stringBytes += end - i;
        wsLimit = Math.min(n, stringBytes + maxNonString + 1);
        if (want === W_DATA) {
          const len = end - i - 2;
          const pad = len >= 1 && raw[end - 2] === 0x3d ? (len >= 2 && raw[end - 3] === 0x3d ? 2 : 1) : 0;
          inlineBytes = Math.max(0, Math.floor((len * 3) / 4) - pad);
          dataBytes += end - i;
        } else if (want === W_MIME) {
          if (end - i - 2 > 255) refuse(`halugraph AI takes only a short "${pathOf(f, depth, wantField!.name)}".`);
          inlineMime = decodeString(raw, i, end, 'a bad string');
        }
        i = end;
      } else if (c === 0x74 || c === 0x66 || c === 0x6e) {
        i = literalEnd(raw, i, n);
        if (want === W_BOOL ? c === 0x6e : ANY_VALUE[want] !== 1) wrongKind(f, depth, wantField, want);
      } else if (c === MINUS || IS_DIGIT[c] === 1) {
        if (ANY_VALUE[want] !== 1) wrongKind(f, depth, wantField, want);
        i = numberEnd(raw, i, wsLimit);
        if (i - stringBytes > maxNonString) refuse(TOO_MANY_FIELDS);
      } else if (c === RBRACKET && fIsArray[depth - 1] === 1) {
        malformed('a trailing comma');
      } else {
        malformed('an unexpected byte');
      }
      if (++tokens > maxTokens) refuse(TOO_MANY_FIELDS);
      if (depth === 1) {
        top.start = start;
        topValue(raw, top, i, L);
      }
      state = S_AFTER;
      continue;
    }

    switch (state) {
      case S_AFTER:
        if (c === COMMA) {
          if (++tokens > maxTokens) refuse(TOO_MANY_FIELDS);
          i++;
          const t = depth - 1;
          if (fIsArray[t] === 1) {
            fCount[t]++;
            want = ITEM_POS[fPos[t]];
            wantField = null;
            state = S_VALUE;
          } else state = S_KEY;
        } else if (c === (fIsArray[depth - 1] === 1 ? RBRACKET : RBRACE)) closing = true;
        else malformed('an unexpected byte');
        break;
      case S_KEY_FIRST:
      case S_KEY: {
        if (c !== QUOTE) {
          if (c !== RBRACE) malformed('an unexpected byte');
          if (state === S_KEY) malformed('a trailing comma');
          closing = true;
          break;
        }
        const end = stringEnd(raw, i, n);
        if (++tokens > maxTokens) refuse(TOO_MANY_FIELDS);
        stringBytes += end - i;
        wsLimit = Math.min(n, stringBytes + maxNonString + 1);
        if (fPos[depth - 1] === P_FREE) {
          want = P_FREE;
          wantField = null;
        } else {
          wantField = structuralKey(raw, i, end, f, depth, top, maxKeyBytes);
          want = wantField.want;
        }
        i = end;
        state = S_COLON;
        break;
      }
      case S_COLON:
        if (c !== COLON) malformed('an unexpected byte');
        if (++tokens > maxTokens) refuse(TOO_MANY_FIELDS);
        i++;
        state = S_VALUE;
        break;
      case S_ITEM_FIRST: {
        const t = depth - 1;
        if (c === RBRACKET) closing = true;
        else {
          fCount[t]++;
          want = ITEM_POS[fPos[t]];
          wantField = null;
          state = S_VALUE;
        }
        break;
      }
    }

    if (closing) {
      if (++tokens > maxTokens) refuse(TOO_MANY_FIELDS);
      const t = depth - 1;
      const pos = fPos[t];
      if (pos === P_INLINE) media.push({ mime: inlineMime, bytes: inlineBytes });
      else if (pos === P_TOOL && f.mask[t] === 0) refuse(`${TOOLS_ONLY}.`);
      else if (pos === P_CONTENTS && fCount[t] === 0) refuse(NEEDS_CONTENTS);
      depth = t;
      i++;
      if (depth === 0) state = S_DONE;
      else {
        state = S_AFTER;
        if (depth === 1) topValue(raw, top, i, L);
      }
    }
  }

  if (n - stringBytes > maxNonString) refuse(TOO_MANY_FIELDS);
  const contents = top.ranges.contents;
  if (!contents) return refuse(NEEDS_CONTENTS);
  if (top.droppedMore) top.dropped.push('…');
  const result: ScanResult = { ok: true, ranges: { contents }, dropped: top.dropped, textBytes: n - dataBytes, contentsCount, partsCount, media };
  if (top.ranges.systemInstruction) result.ranges.systemInstruction = top.ranges.systemInstruction;
  if (top.ranges.tools) result.ranges.tools = top.ranges.tools;
  if (top.parsed.generationConfig !== undefined) result.generationConfig = top.parsed.generationConfig as Record<string, unknown>;
  if (top.parsed.toolConfig !== undefined) result.toolConfig = top.parsed.toolConfig as Record<string, unknown>;
  if (top.parsed.safetySettings !== undefined) result.safetySettings = top.parsed.safetySettings as unknown[];
  return result;
}

// ---------------------------------------------------------------------------------------------------------------
// The rewrite (spec §13.17)
// ---------------------------------------------------------------------------------------------------------------

/**
 * The members of `generationConfig` that reach Google as the client wrote them (camelCase only). Left out:
 * `temperature`, `topP` and `topK`, which Google ignores from Gemini 3.6 Flash on (its API reference, read 2026-12-30); an older model
 * would still honour them, so a site that lists one loses these settings.
 */
const GENERATION_COPY = [
  'stopSequences',
  'responseMimeType',
  'responseSchema',
  'responseJsonSchema',
  'seed',
  'presencePenalty',
  'frequencyPenalty',
  'mediaResolution',
] as const;

const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The request's `maxOutputTokens` after the clamp: the client's when it is a whole number in 1…cap, else the cap. */
export function aiMaxOutputTokens(scan: ScanResult, cap: number): number {
  const g = scan.generationConfig;
  const v = g && own(g, 'maxOutputTokens') ? g.maxOutputTokens : undefined;
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v < cap ? v : cap;
}

/** A fresh generationConfig: the copy list, the clamp, the configured thinking level — never `thinkingBudget`. */
function freshGenerationConfig(scan: ScanResult, o: AiRewriteOptions): Record<string, unknown> {
  const g = scan.generationConfig;
  const out: Record<string, unknown> = {};
  if (g) for (const k of GENERATION_COPY) if (own(g, k)) out[k] = g[k];
  out.maxOutputTokens = aiMaxOutputTokens(scan, o.maxOutputTokens);
  const t = g && own(g, 'thinkingConfig') ? g.thinkingConfig : undefined;
  out.thinkingConfig = isPlainObject(t) && own(t, 'includeThoughts') && t.includeThoughts === true ? { thinkingLevel: o.thinking, includeThoughts: true } : { thinkingLevel: o.thinking };
  return out;
}

/** `{functionCallingConfig}` only; null when the client sent none. */
function freshToolConfig(scan: ScanResult): Record<string, unknown> | null {
  const t = scan.toolConfig;
  return t && own(t, 'functionCallingConfig') ? { functionCallingConfig: t.functionCallingConfig } : null;
}

/** Items `{category, threshold}` with both strings; null when none is left. */
function freshSafetySettings(scan: ScanResult): { category: string; threshold: string }[] | null {
  const out: { category: string; threshold: string }[] = [];
  for (const s of scan.safetySettings ?? []) {
    if (isPlainObject(s) && own(s, 'category') && own(s, 'threshold') && typeof s.category === 'string' && typeof s.threshold === 'string') out.push({ category: s.category, threshold: s.threshold });
  }
  return out.length > 0 ? out : null;
}

/** The slices of contents [, systemInstruction][, tools] with their member names (no copy of the body). */
function slices(raw: Buffer, scan: ScanResult, out: Buffer[], first: string): void {
  const [a, b] = scan.ranges.contents;
  out.push(Buffer.from(`${first}"contents":`), raw.subarray(a, b));
  const si = scan.ranges.systemInstruction;
  if (si) out.push(Buffer.from(',"systemInstruction":'), raw.subarray(si[0], si[1]));
  const tools = scan.ranges.tools;
  if (tools) out.push(Buffer.from(',"tools":'), raw.subarray(tools[0], tools[1]));
}

/**
 * The body sent to Google (spec §13.17 The rewrite), as buffers to write in order (never one concatenated copy):
 * `{"contents":<slice>[,"systemInstruction":<slice>][,"tools":<slice>][,"toolConfig":<fresh>][,"safetySettings":<fresh>],"generationConfig":<fresh>[,"labels":{"safety_identifier":"<id>"}][,"store":false]}`.
 * Everything else the client sent at the top level is gone (`scan.dropped`).
 */
export function buildAiRequest(raw: Buffer, scan: ScanResult, o: AiRewriteOptions): Buffer[] {
  const out: Buffer[] = [];
  slices(raw, scan, out, '{');
  let tail = '';
  const tc = freshToolConfig(scan);
  if (tc) tail += `,"toolConfig":${JSON.stringify(tc)}`;
  const ss = freshSafetySettings(scan);
  if (ss) tail += `,"safetySettings":${JSON.stringify(ss)}`;
  tail += `,"generationConfig":${JSON.stringify(freshGenerationConfig(scan, o))}`;
  if (o.safetyId !== undefined) tail += `,"labels":${JSON.stringify({ safety_identifier: o.safetyId })}`;
  if (o.store === false) tail += ',"store":false';
  out.push(Buffer.from(`${tail}}`));
  return out;
}

/**
 * The broker's own `:countTokens` body (spec §13.17 The rewrite), with the same slices:
 * `{"generateContentRequest":{"model":"models/<model>","contents":…[,"systemInstruction":…][,"tools":…][,"toolConfig":…],"generationConfig":…}}`.
 * Throws for a model that is not a Gemini model id (cloud.yaml's model always is).
 */
export function buildCountTokensRequest(raw: Buffer, scan: ScanResult, o: AiRewriteOptions & { model: string }): Buffer[] {
  if (!isAiModel(o.model)) throw new RangeError(`not a Gemini model id: ${JSON.stringify(o.model)}`);
  const out: Buffer[] = [];
  slices(raw, scan, out, `{"generateContentRequest":{"model":${JSON.stringify(`models/${o.model}`)},`);
  let tail = '';
  const tc = freshToolConfig(scan);
  if (tc) tail += `,"toolConfig":${JSON.stringify(tc)}`;
  tail += `,"generationConfig":${JSON.stringify(freshGenerationConfig(scan, o))}`;
  out.push(Buffer.from(`${tail}}}`));
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// The input bound (spec §13.17 The bound and admission)
// ---------------------------------------------------------------------------------------------------------------

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif']);
const TEXT_TYPES = new Set(['application/json', 'application/xml']);

/** The media type without parameters, trimmed, lower case (ASCII). */
function mediaType(mime: string): string {
  const semi = mime.indexOf(';');
  return (semi < 0 ? mime : mime.slice(0, semi)).trim().toLowerCase();
}

/**
 * The most input tokens Google can bill for this request (spec §13.17 The bound and admission):
 * `min(max(contextTokens, 1 048 576), textBytes + 16 × parts + 32 × Contents + 1024 + Σ media)`, a media part counting 2240 for a
 * PNG / JPEG / WebP / HEIC / HEIF image, its decoded bytes for text (`text/*`, JSON, XML), and the whole context for
 * anything else (PDF, audio, video, GIF, unknown).
 */
export function inputBound(scan: ScanResult, o: { contextTokens: number }): number {
  const context = Math.max(o.contextTokens, AI_BOUND.contextTokens);
  let total = scan.textBytes + AI_BOUND.perPart * scan.partsCount + AI_BOUND.perContent * scan.contentsCount + AI_BOUND.base;
  for (const m of scan.media) {
    if (total >= context) break;
    const t = mediaType(m.mime);
    if (IMAGE_TYPES.has(t)) total += AI_BOUND.imageTokens;
    else if (t.startsWith('text/') || TEXT_TYPES.has(t)) total += m.bytes;
    else return context;
  }
  return Math.min(context, total);
}
