/**
 * The local model's request body: checked, then built anew (spec §13.17 The local model). Pure: no I/O, no clock, no
 * locale; runs on every OS. The broker calls it on every OpenAI chat body a workspace sends to the local model
 * (attacker-controlled input, spec §13 invariant 1).
 *
 * `checkChatBody(raw, o)`:
 *
 *   - **bounds before `JSON.parse`** (`AI_CHAT_LIMITS`): the size, UTF-8, then one pass over the bytes, strings skipped,
 *     that counts depth, bytes outside strings and tokens as `scan.ts` does. The pass only bounds the work;
 *     `JSON.parse` alone decides what is well formed;
 *   - **a new body**: the members in the spec's table are checked and copied into new objects, everything else is left
 *     behind. So a duplicate key, an escaped name or `__proto__` hides nothing: what was checked is what is sent.
 *     Dropped top-level names go to the journal (`dropped`). Only a tool's `parameters` are passed on as given;
 *   - **pictures** only as `data:` URLs (PNG, JPEG, WebP), well-formed base64 whose first bytes are the type's, at most
 *     twenty: the model server would fetch an https URL;
 *   - **the marker**: the model server shares its prompt cache between all users and reports how much of a prompt it
 *     knew. A secret line per user at the start of the prompt keeps one user from probing another's text. The chat
 *     template writes the tools before the system message, each tool's members in the order they arrive: with tools the
 *     line starts the first tool's `description`, and `description` is written before `name`; without tools it starts
 *     the leading system message, made when there is none. With `tool_choice: none` it stands in both, because a
 *     template may leave the tools out. The caller derives it (an HMAC of the user, constant per user);
 *   - output is always limited, `stream` always on, thinking on exactly when there are tools (a title needs none).
 *
 * `encodeChatBody(body)` gives the bytes to send. It is a call of its own so that the broker can let go of the raw body
 * before the second copy is made; the checked body does not refer to it.
 *
 * Refusals are one sentence of fixed words, never the client's and never a digit, so OpenCode neither retries nor
 * compacts on them (spec §13.17 Errors; `chatBody.test.ts` checks each).
 */
import { isUtf8 } from 'node:buffer';

/** The limits of a chat body (spec §13.17 The local model). */
export const AI_CHAT_LIMITS = {
  /** The body as sent. */
  bytes: 8 * 1024 * 1024,
  /** Open objects and arrays at once (the top level is 1). */
  depth: 64,
  /** Whitespace, punctuation, numbers and literals. */
  nonStringBytes: 2 * 1024 * 1024,
  /** `{ } [ ] : ,`, every key and every value. */
  tokens: 500_000,
  /** Members of one object: one with 100 000 is slow to list and to write. */
  members: 1000,
  messages: 20_000,
  /** Pictures in one request, over all messages. */
  images: 20,
  /** `stop`: strings, bytes of each, bytes of all (the model server's own limits). */
  stops: 4,
  stopBytes: 4096,
  stopTotalBytes: 16_384,
} as const;

export interface ChatBodyOptions {
  /** The only id taken in `model`: `local-<served name>`. */
  modelId: string;
  /** The name the model server knows. */
  servedModel: string;
  /** The clamp of `max_tokens`, and its value when the client sends none. */
  maxOutputTokens: number;
  /** The user's secret, constant marker: 16 to 64 of `A-Z a-z 0-9 _ -`. Anything else throws. */
  marker: string;
}

declare const checked: unique symbol;
/** A body `checkChatBody` built; only `encodeChatBody` reads it. */
export interface CheckedChatBody {
  readonly [checked]: true;
}

export interface ChatBodyAccepted {
  ok: true;
  body: CheckedChatBody;
  /** Top-level members left behind (at most 16 names, then `…`; a name that is not a plain field name is `?`). */
  dropped: string[];
  /** Pictures in the request. */
  images: number;
}

export interface ChatBodyRefusal {
  ok: false;
  /** `request` → 400, `model` → 404, `too-big` → 413. */
  code: 'request' | 'model' | 'too-big';
  /** One sentence for the user (OpenCode shows it). */
  message: string;
}

type Json = Record<string, unknown>;

class Refusal extends Error {
  constructor(
    message: string,
    readonly code: ChatBodyRefusal['code'] = 'request',
  ) {
    super(message);
  }
}
const refuse = (message: string, code?: ChatBodyRefusal['code']): never => {
  throw new Refusal(message, code);
};
const malformed = (path: string): never => refuse(`halugraph AI cannot use "${path}" as this request has it.`);

const NOT_JSON = 'This request is not well-formed JSON.';
const TOO_COMPLEX = 'This request has more fields or deeper nesting than halugraph AI takes.';
const PICTURE_INSIDE = 'halugraph AI takes pictures only inside the request.';
const PICTURE_TYPE = 'halugraph AI takes PNG, JPEG and WebP pictures only.';
const PICTURE_BROKEN = 'A picture in this request is damaged or is not of the type it names.';
const PICTURE_COUNT = 'halugraph AI takes at most twenty pictures in one request; start a new session with /new.';

/** Throws unless the body is within the limits. Whether it is JSON is not decided here. */
function boundWork(raw: Buffer): void {
  const end = raw.length;
  let depth = 0;
  let tokens = 0;
  const members = new Uint32Array(AI_CHAT_LIMITS.depth + 2);
  let outside = 0;
  let inScalar = false;
  let i = 0;
  while (i < end) {
    const c = raw[i++]!;
    if (c === 0x22) {
      for (;;) {
        if (i >= end) return refuse(NOT_JSON);
        const s = raw[i++]!;
        if (s === 0x22) break;
        if (s === 0x5c) i++;
      }
      tokens++;
      inScalar = false;
    } else {
      outside++;
      if (c === 0x7b || c === 0x5b) {
        members[++depth] = 0;
        tokens++;
        inScalar = false;
      } else if (c === 0x7d || c === 0x5d) {
        depth--;
        tokens++;
        inScalar = false;
      } else if (c === 0x2c || c === 0x3a) {
        tokens++;
        inScalar = false;
        if (c === 0x3a && depth > 0 && ++members[depth]! > AI_CHAT_LIMITS.members) refuse(TOO_COMPLEX);
      } else if (c <= 0x20) {
        inScalar = false;
      } else if (!inScalar) {
        tokens++;
        inScalar = true;
      }
      if (depth > AI_CHAT_LIMITS.depth || outside > AI_CHAT_LIMITS.nonStringBytes) refuse(TOO_COMPLEX);
    }
    if (tokens > AI_CHAT_LIMITS.tokens) refuse(TOO_COMPLEX);
  }
}

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A member of the client's object: its own only, null like absent. */
const get = (o: Json, key: string): unknown => (Object.hasOwn(o, key) ? (o[key] ?? undefined) : undefined);

const objectAt = (v: unknown, path: string): Json => (isObject(v) ? v : malformed(path));
const stringAt = (v: unknown, path: string): string => (typeof v === 'string' ? v : malformed(path));
const nonEmptyAt = (v: unknown, path: string): string => stringAt(v, path) || malformed(path);
/** A list; absent is an empty one. */
const listAt = (v: unknown, path: string): unknown[] => (v === undefined ? [] : Array.isArray(v) ? v : malformed(path));

const DATA_URL = /^data:image\/([a-z0-9.+-]{1,32});base64,/;
const PNG_START = '89504e470d0a1a0a';

function pictureUrl(v: unknown): string {
  const url = typeof v === 'string' ? v : refuse(PICTURE_INSIDE);
  const head = DATA_URL.exec(url) ?? refuse(PICTURE_INSIDE);
  const type = head[1]!;
  if (type !== 'png' && type !== 'jpeg' && type !== 'webp') refuse(PICTURE_TYPE);
  const start = head[0].length;
  const length = url.length - start;
  let end = url.length;
  if (url.endsWith('=')) end -= url.endsWith('==') ? 2 : 1;
  // a search for one wrong character: linear, and nothing to backtrack over
  if (length < 16 || length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(url.slice(start, end))) refuse(PICTURE_BROKEN);
  const first = Buffer.from(url.slice(start, start + 16), 'base64');
  const fits =
    type === 'png'
      ? first.toString('hex').startsWith(PNG_START)
      : type === 'jpeg'
        ? first.toString('hex').startsWith('ffd8ff')
        : first.toString('latin1', 0, 4) === 'RIFF' && first.toString('latin1', 8, 12) === 'WEBP';
  if (!fits) refuse(PICTURE_BROKEN);
  return url;
}

interface Pictures {
  count: number;
}

/** A message's text or parts; `pictures` null = this role takes none. */
function contentOf(v: unknown, pictures: Pictures | null): string | Json[] {
  if (typeof v === 'string') return v;
  if (!Array.isArray(v)) return malformed('messages[].content');
  if (v.length === 0) return '';
  return v.map((item) => {
    const part = objectAt(item, 'messages[].content[]');
    const type = get(part, 'type');
    if (type === 'text') return { type, text: stringAt(get(part, 'text'), 'messages[].content[].text') };
    if (type !== 'image_url') return refuse('halugraph AI takes text and pictures in messages only.');
    if (!pictures) return refuse('halugraph AI takes pictures in user and tool messages only.');
    if (++pictures.count > AI_CHAT_LIMITS.images) refuse(PICTURE_COUNT);
    return { type, image_url: { url: pictureUrl(get(objectAt(get(part, 'image_url'), 'messages[].content[].image_url'), 'url')) } };
  });
}

function toolCallOf(v: unknown): Json {
  const call = objectAt(v, 'messages[].tool_calls[]');
  if (get(call, 'type') !== 'function') malformed('messages[].tool_calls[].type');
  const f = objectAt(get(call, 'function'), 'messages[].tool_calls[].function');
  return {
    id: nonEmptyAt(get(call, 'id'), 'messages[].tool_calls[].id'),
    type: 'function',
    function: {
      name: nonEmptyAt(get(f, 'name'), 'messages[].tool_calls[].function.name'),
      arguments: stringAt(get(f, 'arguments'), 'messages[].tool_calls[].function.arguments'),
    },
  };
}

function messageOf(v: unknown, pictures: Pictures): Json {
  const m = objectAt(v, 'messages[]');
  const role = get(m, 'role');
  const content = get(m, 'content');
  const out: Json = { role };
  if (role === 'system') out.content = contentOf(content, null);
  else if (role === 'user') out.content = contentOf(content, pictures);
  else if (role === 'tool') {
    out.tool_call_id = nonEmptyAt(get(m, 'tool_call_id'), 'messages[].tool_call_id');
    out.content = contentOf(content, pictures);
  } else if (role === 'assistant') {
    const calls = listAt(get(m, 'tool_calls'), 'messages[].tool_calls').map(toolCallOf);
    out.content = content === undefined ? (calls.length ? null : '') : contentOf(content, null);
    const reasoning = get(m, 'reasoning_content');
    if (reasoning !== undefined) out.reasoning_content = stringAt(reasoning, 'messages[].reasoning_content');
    if (calls.length) out.tool_calls = calls;
  } else malformed('messages[].role');
  const name = get(m, 'name');
  if (name !== undefined) out.name = stringAt(name, 'messages[].name');
  return out;
}

/** The names the model server takes: printable ASCII without space, `"`, `<`, `>` and `\`. */
const TOOL_NAME = /^[!#-;=?-[\]-~]{1,64}$/;
const toolNameAt = (v: unknown, path: string): string => (typeof v === 'string' && TOOL_NAME.test(v) ? v : malformed(path));

/** `first`: text put before the description. The order of the members is the order in the prompt: `description` first. */
function toolOf(v: unknown, first: string): Json {
  const tool = objectAt(v, 'tools[]');
  if (get(tool, 'type') !== 'function') refuse('halugraph AI offers your own function tools only.');
  const f = objectAt(get(tool, 'function'), 'tools[].function');
  const description = get(f, 'description');
  const parameters = get(f, 'parameters');
  const out: Json = {};
  if (description !== undefined || first) out.description = first + (description === undefined ? '' : stringAt(description, 'tools[].function.description'));
  out.name = toolNameAt(get(f, 'name'), 'tools[].function.name');
  if (parameters !== undefined) out.parameters = objectAt(parameters, 'tools[].function.parameters');
  return { type: 'function', function: out };
}

function toolChoiceOf(v: unknown): string | Json {
  if (v === 'auto' || v === 'none' || v === 'required') return v;
  const choice = objectAt(v, 'tool_choice');
  if (get(choice, 'type') !== 'function') malformed('tool_choice');
  return { type: 'function', function: { name: toolNameAt(get(objectAt(get(choice, 'function'), 'tool_choice'), 'name'), 'tool_choice') } };
}

/** Puts the marker's line at the start of the leading system message; without one, a new one holds it. */
function markSystem(messages: Json[], line: string): void {
  const lead = messages[0]!;
  if (lead.role !== 'system') messages.unshift({ role: 'system', content: line });
  else if (typeof lead.content === 'string') lead.content = line + lead.content;
  else {
    const part = (lead.content as Json[])[0]!; // a system message holds text parts only, at least one
    part.text = line + (part.text as string);
  }
}

const within = (min: number, max: number) => (v: unknown) => typeof v === 'number' && v >= min && v <= max;
function isStop(v: unknown): boolean {
  const all = Array.isArray(v) ? v : [v];
  if (all.length === 0 || all.length > AI_CHAT_LIMITS.stops) return false;
  let total = 0;
  for (const s of all) {
    const bytes = typeof s === 'string' ? Buffer.byteLength(s) : 0;
    if (bytes === 0 || bytes > AI_CHAT_LIMITS.stopBytes) return false;
    total += bytes;
  }
  return total <= AI_CHAT_LIMITS.stopTotalBytes;
}
/** Kept in the model server's range, else dropped: a preference, no reason to stop a session. */
const SAMPLING: readonly (readonly [string, (v: unknown) => boolean])[] = [
  ['temperature', within(0, 2)],
  ['top_p', within(0, 1)],
  ['seed', (v) => Number.isInteger(v) && within(0, 0xffff_ffff)(v)],
  ['stop', isStop],
];
const KNOWN: ReadonlySet<string> = new Set(['model', 'stream', 'stream_options', 'messages', 'tools', 'tool_choice', 'max_tokens', 'max_completion_tokens', ...SAMPLING.map(([k]) => k)]);

const outputLimit = (v: unknown, max: number): number => (Number.isInteger(v) && (v as number) >= 1 ? Math.min(v as number, max) : max);

function rebuild(raw: Buffer, o: ChatBodyOptions, line: string): ChatBodyAccepted {
  if (raw.length > AI_CHAT_LIMITS.bytes) refuse('This request holds more than halugraph AI takes.', 'too-big');
  if (!isUtf8(raw)) refuse(NOT_JSON);
  boundWork(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    refuse(NOT_JSON);
  }
  const top = isObject(parsed) ? parsed : refuse('halugraph AI takes a JSON object at the top level.');
  if (get(top, 'model') !== o.modelId) refuse('This model is not offered here. Restart your workspace, or start a Gemini model in the Agent panel.', 'model');
  if (get(top, 'stream') !== true) refuse('halugraph AI only streams its answers; "stream" must be true.');

  const dropped: string[] = [];
  const drop = (name: string) => {
    if (dropped.length < 16) dropped.push(/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : '?');
    else if (dropped.length === 16) dropped.push('…');
  };
  for (const key of Object.keys(top)) if (!KNOWN.has(key)) drop(key);

  const list = listAt(get(top, 'messages'), 'messages');
  if (list.length === 0) refuse('halugraph AI needs "messages" with at least one item.');
  if (list.length > AI_CHAT_LIMITS.messages) refuse('This request has more messages than halugraph AI takes.');
  const pictures: Pictures = { count: 0 };
  const messages = list.map((m) => messageOf(m, pictures));

  const tools = listAt(get(top, 'tools'), 'tools').map((t, i) => toolOf(t, i === 0 ? line : ''));
  const choice = get(top, 'tool_choice');
  const toolChoice = tools.length && choice !== undefined ? toolChoiceOf(choice) : undefined;
  if (!tools.length && choice !== undefined) drop('tool_choice');
  if (!tools.length || toolChoice === 'none') markSystem(messages, line);

  const body: Json = { model: o.servedModel, messages };
  if (tools.length) body.tools = tools;
  if (toolChoice !== undefined) body.tool_choice = toolChoice;
  body.max_tokens = Math.min(outputLimit(get(top, 'max_tokens'), o.maxOutputTokens), outputLimit(get(top, 'max_completion_tokens'), o.maxOutputTokens));
  for (const [key, fits] of SAMPLING) {
    const v = get(top, key);
    if (v === undefined) continue;
    if (fits(v)) body[key] = v;
    else drop(key);
  }
  body.chat_template_kwargs = { enable_thinking: tools.length > 0 };
  body.stream = true;
  body.stream_options = { include_usage: true };
  return { ok: true, body: body as unknown as CheckedChatBody, dropped, images: pictures.count };
}

/** Checks a chat body and builds the one to send. Throws only for a marker that is not one (a programming error). */
export function checkChatBody(raw: Buffer, o: ChatBodyOptions): ChatBodyAccepted | ChatBodyRefusal {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(o.marker)) throw new Error('checkChatBody: the marker must be 16 to 64 of A-Z a-z 0-9 _ -');
  try {
    return rebuild(raw, o, `Reference ${o.marker}.\n`);
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, code: e.code, message: e.message };
    throw e;
  }
}

/** The bytes to send. Let go of the raw body first. */
export function encodeChatBody(body: CheckedChatBody): Buffer {
  return Buffer.from(JSON.stringify(body), 'utf8');
}
