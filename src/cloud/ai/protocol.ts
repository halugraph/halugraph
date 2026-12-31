/**
 * The control protocol between the gateway and halugraph AI's broker (spec §13.1, §13.17 The broker). Pure: both
 * sides import it, and it runs on every OS.
 *
 * Like wsd's: **one request per connection** on `AI_CONTROL_SOCKET` (`/run/halugraph-ai/control.sock`, 0660
 * halugraph-ai:halugraph-ai, folder 0750; the gateway's user is in group halugraph-ai). The process backend uses an
 * in-process transport with the same lines (`broker.control(line)`), so the serialisation path is the same.
 *
 *   in    one JSON line `{verb, …args}` (≤ 4 MiB)
 *   out   one JSON line `{ok: true, …}` or `{ok: false, error, code}` (≤ 4 MiB); then the broker closes
 *
 *   hello     {}                                         → {protocol, version, state: {on: true} | {on: false, reason}, model, day, models?: [id],
 *                                                           local?: {state: ready | starting | off}}
 *   sync      {workspaces: [{userId, login, seq, aiKey, budgetMicroUsd}] (≤ 10 000), ackEvents?}
 *                                                        → {events: AiEvent[] (≤ 500, seq > ackEvents), listening: [{userId, ok, why?}]}
 *   user      {userId, budgetMicroUsd}                   → {usedMicroUsd, reservedMicroUsd, requests, problem?, lastError?,
 *                                                           blocked?: [{model, by: user | total}],
 *                                                           local?: {state, lastError?}}
 *   overview  {}                                         → {state, model, day, totalBudgetMicroUsd, usedMicroUsd, reservedMicroUsd,
 *                                                           requests, users, chargedAsReserved: {requests, microUsd},
 *                                                           estimateBelowActual, upstreamProblem?: {at, text},
 *                                                           models?: [{model, thinking, microUsd, requests}],
 *                                                           rows: [{userId, usedMicroUsd, requests, listening}]}
 *
 * `hello` and `user` name models offered today (at most 4), `overview` also those only used today (at most 16). An older broker sends
 * none of the three lists; a malformed one makes the answer malformed. `local` (spec §13.17 The local model) likewise.
 *
 * `sync` is the whole desired state (the running workspaces with their derived halugraph AI keys — never a workspace
 * key — and budgets); the broker reconciles its listeners to it. Events are acked with the next sync's `ackEvents`
 * (at least once: a gateway crash between the audit write and the ack may repeat a line). Money is micro-USD.
 *
 * Every field is checked on both sides (`parseControlRequest`, `parseControlAnswer`): ids and numbers are safe
 * integers ≥ 0 (ids > 0), `aiKey` 43 base64url characters, `login` `LOGIN_RE`, texts ≤ 500 characters without control
 * characters, lists bounded. The gateway trusts the broker less than itself: a malformed answer is dropped (and
 * logged by the caller); unknown answer fields are never copied. Requests take no unknown field.
 *
 * Refusal codes: `request` (malformed, unknown verb, too long), `busy` (the broker is stopping), `failed` (anything
 * else). `parseControlAnswer` reports a malformed answer as `malformed`.
 *
 * Bounds: a sync carries every running workspace — `AI_MAX_SYNC_WORKSPACES` = 10 000, the largest
 * `capacity.max_running_workspaces` cloud.yaml takes. One sync entry is at most `AI_SYNC_ENTRY_MAX_BYTES` = 210 bytes
 * with its comma (16-digit ids and budget, a 70-character login, a 6-digit number, the 43-character key — the largest
 * the checks take), so the largest valid sync, 10 000 such entries with a 16-digit `ackEvents`, is 2 100 060 bytes with
 * its newline: half the 4 MiB request line, which therefore never binds before the count. Memory stays bounded: a line
 * is read up to 4 MiB, on at most 64 connections, and only the gateway's user can connect.
 */
import path from 'node:path';
import { LOGIN_RE } from '../../shared/cloudNames';
import { cleanAiText, isAiModel, isAiRefusalCode, isAiText, isAiThinking, isIsoInstant, isUtcDay, type AiRefusalCode, type AiThinking } from '../../shared/halugraphAi';
import type { CloudConfig } from '../contracts';

export const AI_CONTROL_SOCKET = '/run/halugraph-ai/control.sock';
export const AI_CONTROL_PROTOCOL = 1;
/** The request line: 4 MiB, like the answer's — twice the largest valid sync (`AI_SYNC_ENTRY_MAX_BYTES`). */
export const AI_CONTROL_MAX_REQUEST_BYTES = 4 * 1024 * 1024;
export const AI_CONTROL_MAX_ANSWER_BYTES = 4 * 1024 * 1024;
/**
 * The entries of one sync: the largest `capacity.max_running_workspaces` (so a sync always carries every running
 * workspace); 10 000 × `AI_SYNC_ENTRY_MAX_BYTES` + the envelope is half the request line.
 */
export const AI_MAX_SYNC_WORKSPACES = 10_000;
/**
 * The longest sync entry the checks take, as `encodeControlRequest` writes it, with its comma: `userId` and
 * `budgetMicroUsd` 2^53 − 1 (16 digits), `login` 70 characters (`LOGIN_RE`), `seq` 999 999, `aiKey` 43 characters.
 */
export const AI_SYNC_ENTRY_MAX_BYTES = 210;
/** Events per sync answer; also the broker's outbox (oldest dropped with a counter line). */
export const AI_MAX_EVENTS = 500;
/** Characters of any text (a reason, a problem, a why). */
export const AI_MAX_TEXT = 500;
/** Rows of an overview answer (the 4 MiB line binds first). */
export const AI_MAX_ROWS = 100_000;
/** Models a site offers (cloud.yaml `ai.models`), so also the most a `hello` or a `user` answer names. */
export const AI_MAX_MODELS = 4;
/** Models of an overview answer, and of one day's usage file (a site can change its list during a day). */
export const AI_MAX_MODEL_ROWS = 16;
/** The largest workspace number: wsd's `MAX_SEQ` (src/cloud/wsd/volumes.ts; not imported: this module stays pure). */
export const AI_MAX_SEQ = 999_999;
/**
 * The largest `ackEvents` (2^50, 16 digits), and so the largest event `seq`: the broker's outbox numbers events
 * 1 … 2^50 and never past it (an event that would need a larger number is dropped, usage.ts), so every seq it gives is
 * one a sync can acknowledge.
 */
export const AI_MAX_ACK = 2 ** 50;
/** A workspace's halugraph AI key (`aiKeyOf`): 43 base64url characters. */
export const AI_KEY_RE = /^[A-Za-z0-9_-]{43}$/;
/** The socket's folder (made by wsd, spec §13.17 Host layout) and name inside a workspace's run folder. */
export const AI_SOCKET_DIR = 'ai';
export const AI_SOCKET_NAME = 'gemini.sock';

export const AI_EVENT_TYPES = ['ai-budget-used-up', 'ai-usage', 'ai-refused', 'ai-upstream-failed', 'ai-usage-reset'] as const;
export type AiEventType = (typeof AI_EVENT_TYPES)[number];

/**
 * One event of the broker's outbox; the gateway writes it to the audit log (spec §13.10, §13.17 Audit and the journal).
 */
export interface AiEvent {
  /** Increasing, > 0. */
  seq: number;
  /** ISO time. */
  at: string;
  type: AiEventType;
  /** The user it is about; null for the site (the total, Google). */
  userId: number | null;
  reason: string;
}

/** One running workspace as the gateway wants it served. */
export interface AiSyncEntry {
  userId: number;
  login: string;
  seq: number;
  /** `aiKeyOf(workspace key)`: never the workspace key itself. */
  aiKey: string;
  /** `aiBudgetFor`: 0 = this user's requests are refused (`off` / `not-allowed`). */
  budgetMicroUsd: number;
}

export type ControlVerb = 'hello' | 'sync' | 'user' | 'overview';

export type ControlRequest =
  | { verb: 'hello' }
  | { verb: 'sync'; workspaces: AiSyncEntry[]; ackEvents?: number }
  | { verb: 'user'; userId: number; budgetMicroUsd: number }
  | { verb: 'overview' };

/** The broker's state (`aiState`, src/cloud/aiAccess.ts, without the price). */
export type AiBrokerState = { on: true } | { on: false; reason: string };

export interface AiListening {
  userId: number;
  ok: boolean;
  /** Why the broker does not listen (no `ai/` folder, EACCES, a stale non-socket file …). */
  why?: string;
}

export interface HelloAnswer {
  protocol: number;
  version: string;
  state: AiBrokerState;
  /** The default model of the day (`aiDefaultModel`). */
  model: string;
  /** The models offered today, `model` first; absent when none has a price today, and from an older broker. */
  models?: string[];
  /** The broker's UTC day. */
  day: string;
  /** Only with `ai.local` (spec §13.17 The local model): the last known state; absent from an older broker. */
  local?: { state: AiLocalState };
}

export const AI_LOCAL_STATES = ['ready', 'starting', 'off'] as const;
/** The local model's server: it answers, it is not ready yet (or was not asked yet), it cannot be reached. */
export type AiLocalState = (typeof AI_LOCAL_STATES)[number];

export interface SyncAnswer {
  events: AiEvent[];
  listening: AiListening[];
}

export interface AiUserProblem {
  code: 'budget-user' | 'budget-total' | 'off';
  text: string;
}

export interface AiLastError {
  code: AiRefusalCode;
  text: string;
  at: string;
}

export interface UserAnswer {
  usedMicroUsd: number;
  reservedMicroUsd: number;
  requests: number;
  /** Exactly when the broker would answer `budget-user` / `budget-total` now, or `off`. */
  problem?: AiUserProblem;
  /** The latest refusal that stopped OpenCode (spec §13.17 Mapping Google's answers), kept 24 h. */
  lastError?: AiLastError;
  /**
   * The offered models whose own smallest reservation no longer fits this user's budget today, or else everyone's; absent when
   * every one fits, and from an older broker.
   */
  blocked?: AiBlockedModel[];
  /** The local model, for a user who may use it; its refusals are never in `lastError` above. Absent from an older broker. */
  local?: { state: AiLocalState; lastError?: AiLastError };
}

export interface AiBlockedModel {
  model: string;
  by: 'user' | 'total';
}

/** Today's use of one model. */
export interface OverviewModel {
  model: string;
  thinking: AiThinking;
  microUsd: number;
  requests: number;
}

export interface OverviewRow {
  userId: number;
  usedMicroUsd: number;
  requests: number;
  listening: boolean;
}

export interface OverviewAnswer {
  state: AiBrokerState;
  model: string;
  /** The models offered today, `model` first, then those only used today; absent from an older broker. */
  models?: OverviewModel[];
  day: string;
  /** From the broker's own cloud.yaml copy. */
  totalBudgetMicroUsd: number;
  usedMicroUsd: number;
  reservedMicroUsd: number;
  requests: number;
  users: number;
  chargedAsReserved: { requests: number; microUsd: number };
  estimateBelowActual: number;
  upstreamProblem?: { at: string; text: string };
  rows: OverviewRow[];
}

export interface ControlAnswers {
  hello: HelloAnswer;
  sync: SyncAnswer;
  user: UserAnswer;
  overview: OverviewAnswer;
}

export type AiControlErrorCode = 'request' | 'busy' | 'failed';
const ERROR_CODES: readonly string[] = ['request', 'busy', 'failed'];

/** A refusal on the wire. */
export interface ControlRefusal {
  ok: false;
  error: string;
  code: AiControlErrorCode;
}

export type ControlRequestResult = { ok: true; request: ControlRequest } | { ok: false; error: string };
export type ControlAnswerResult<V extends ControlVerb> =
  | { ok: true; answer: ControlAnswers[V] }
  | { ok: false; error: string; code: AiControlErrorCode | 'malformed' };

// ---------------------------------------------------------------------------
// Encoding (one line each; the transport ends it with "\n")
// ---------------------------------------------------------------------------

export function encodeControlRequest(r: ControlRequest): string {
  return JSON.stringify(r);
}

export function encodeControlAnswer(a: ControlAnswers[ControlVerb]): string {
  return JSON.stringify({ ok: true, ...a });
}

/** A refusal line; the text is cleaned and cut so the other side always reads it. */
export function encodeControlRefusal(error: string, code: AiControlErrorCode): string {
  const text = cleanAiText(error).slice(0, AI_MAX_TEXT) || 'refused';
  return JSON.stringify({ ok: false, error: text, code } satisfies ControlRefusal);
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

/** Thrown inside the checks; caught by the two parse functions. */
class Bad extends Error {}
const fail = (message: string): never => {
  throw new Bad(message);
};

const isWhole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isId = (v: unknown): v is number => isWhole(v) && v > 0;
const isSeq = (v: unknown): v is number => isId(v) && v <= AI_MAX_SEQ;

function obj(v: unknown, at: string): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(`${at} is not an object`);
  return v as Record<string, unknown>;
}
function list(v: unknown, at: string, max: number): unknown[] {
  if (!Array.isArray(v)) fail(`${at} is not a list`);
  const a = v as unknown[];
  if (a.length > max) fail(`${at}: more than ${max}`);
  return a;
}
function whole(o: Record<string, unknown>, k: string, at: string): number {
  const v = o[k];
  if (!isWhole(v)) fail(`${at}${k} is not a whole number ≥ 0`);
  return v as number;
}
function id(o: Record<string, unknown>, k: string, at: string): number {
  const v = o[k];
  if (!isId(v)) fail(`${at}${k} is not an id`);
  return v as number;
}
function text(o: Record<string, unknown>, k: string, at: string): string {
  const v = o[k];
  if (!isAiText(v, AI_MAX_TEXT)) fail(`${at}${k} is not a text (at most ${AI_MAX_TEXT} characters, no control characters)`);
  return v as string;
}
function bool(o: Record<string, unknown>, k: string, at: string): boolean {
  const v = o[k];
  if (typeof v !== 'boolean') fail(`${at}${k} is not true or false`);
  return v as boolean;
}
function instant(o: Record<string, unknown>, k: string, at: string): string {
  const v = o[k];
  if (!isIsoInstant(v)) fail(`${at}${k} is not an ISO time`);
  return v as string;
}
function keysExactly(o: Record<string, unknown>, at: string, required: string[], optional: string[] = []): void {
  for (const k of Object.keys(o)) if (!required.includes(k) && !optional.includes(k)) fail(`${at}unknown field ${JSON.stringify(k)}`);
  for (const k of required) if (!(k in o)) fail(`${at}missing field ${JSON.stringify(k)}`);
}

/** Over `max` UTF-8 bytes (a UTF-16 unit is 1–3 bytes: count exactly only when it matters). */
function tooLong(line: string, max: number): boolean {
  if (line.length > max) return true;
  if (line.length * 3 <= max) return false;
  return Buffer.byteLength(line, 'utf8') > max;
}

function syncEntry(v: unknown, at: string): AiSyncEntry {
  const o = obj(v, at);
  const p = `${at}.`;
  keysExactly(o, p, ['userId', 'login', 'seq', 'aiKey', 'budgetMicroUsd']);
  const userId = id(o, 'userId', p);
  if (typeof o.login !== 'string' || !LOGIN_RE.test(o.login)) fail(`${p}login is not a login`);
  if (!isSeq(o.seq)) fail(`${p}seq is not a workspace number`);
  if (typeof o.aiKey !== 'string' || !AI_KEY_RE.test(o.aiKey)) fail(`${p}aiKey is not a halugraph AI key (43 base64url characters)`);
  const budgetMicroUsd = whole(o, 'budgetMicroUsd', p);
  return { userId, login: o.login as string, seq: o.seq as number, aiKey: o.aiKey as string, budgetMicroUsd };
}

function requestOf(v: unknown): ControlRequest {
  const o = obj(v, 'the request');
  switch (o.verb) {
    case 'hello':
    case 'overview':
      keysExactly(o, '', ['verb']);
      return { verb: o.verb };
    case 'user': {
      keysExactly(o, '', ['verb', 'userId', 'budgetMicroUsd']);
      return { verb: 'user', userId: id(o, 'userId', ''), budgetMicroUsd: whole(o, 'budgetMicroUsd', '') };
    }
    case 'sync': {
      keysExactly(o, '', ['verb', 'workspaces'], ['ackEvents']);
      const raw = list(o.workspaces, 'workspaces', AI_MAX_SYNC_WORKSPACES);
      const users = new Set<number>();
      const seqs = new Set<number>();
      const workspaces = raw.map((e, i) => {
        const w = syncEntry(e, `workspaces[${i}]`);
        if (users.has(w.userId)) fail(`workspaces[${i}].userId ${w.userId} is listed twice`);
        if (seqs.has(w.seq)) fail(`workspaces[${i}].seq ${w.seq} is listed twice`);
        users.add(w.userId);
        seqs.add(w.seq);
        return w;
      });
      if (o.ackEvents === undefined) return { verb: 'sync', workspaces };
      const ackEvents = whole(o, 'ackEvents', '');
      if (ackEvents > AI_MAX_ACK) fail(`ackEvents is more than ${AI_MAX_ACK}`);
      return { verb: 'sync', workspaces, ackEvents };
    }
    default:
      return fail(o.verb === undefined ? 'missing verb' : `unknown verb ${JSON.stringify(o.verb)}`);
  }
}

/** Check a request already parsed from JSON (the line's size is `parseControlRequest`'s). */
export function controlRequestOf(v: unknown): ControlRequestResult {
  try {
    if (v && typeof v === 'object' && (v as { verb?: unknown }).verb === 'sync') {
      const w = (v as { workspaces?: unknown }).workspaces;
      if (Array.isArray(w) && w.length > AI_MAX_SYNC_WORKSPACES) return { ok: false, error: `sync: more than ${AI_MAX_SYNC_WORKSPACES} workspaces` };
    }
    return { ok: true, request: requestOf(v) };
  } catch (e) {
    if (e instanceof Bad) return { ok: false, error: e.message };
    throw e;
  }
}

/** Parse and check one request line (≤ 4 MiB). */
export function parseControlRequest(line: string): ControlRequestResult {
  if (tooLong(line, AI_CONTROL_MAX_REQUEST_BYTES)) return { ok: false, error: 'the request is larger than 4 MiB' };
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return { ok: false, error: 'the request is not JSON' };
  }
  return controlRequestOf(v);
}

function state(v: unknown, at: string): AiBrokerState {
  const o = obj(v, at);
  if (o.on === true) return { on: true };
  if (o.on === false && isAiText(o.reason, AI_MAX_TEXT)) return { on: false, reason: o.reason as string };
  return fail(`${at} is not {on: true} or {on: false, reason}`);
}
function model(o: Record<string, unknown>): string {
  if (!isAiModel(o.model)) fail('model is not a Gemini model id');
  return o.model as string;
}
/** The optional `models` / `blocked` lists: each entry's model a Gemini id, none twice. */
function perModel<T>(v: unknown, at: string, max: number, one: (o: Record<string, unknown>, at: string, model: string) => T): T[] {
  const seen = new Set<string>();
  return list(v, at, max).map((e, i) => {
    const where = `${at}[${i}]`;
    const o = obj(e, where);
    if (!isAiModel(o.model)) fail(`${where}.model is not a Gemini model id`);
    const id = o.model as string;
    if (seen.has(id)) fail(`${where}.model is listed twice`);
    seen.add(id);
    return one(o, `${where}.`, id);
  });
}
function day(o: Record<string, unknown>): string {
  if (!isUtcDay(o.day)) fail('day is not a day (YYYY-MM-DD)');
  return o.day as string;
}

function event(v: unknown, at: string): AiEvent {
  const o = obj(v, at);
  const p = `${at}.`;
  const seq = id(o, 'seq', p);
  const time = instant(o, 'at', p);
  if (!(AI_EVENT_TYPES as readonly unknown[]).includes(o.type)) fail(`${p}type is not an event type`);
  if (o.userId !== null && !isId(o.userId)) fail(`${p}userId is not an id or null`);
  const reason = text(o, 'reason', p);
  return { seq, at: time, type: o.type as AiEventType, userId: o.userId as number | null, reason };
}

function lastErrorOf(v: unknown, at: string): AiLastError {
  const e = obj(v, at);
  if (!isAiRefusalCode(e.code)) fail(`${at}.code is not a halugraph AI refusal code`);
  return { code: e.code as AiRefusalCode, text: text(e, 'text', `${at}.`), at: instant(e, 'at', `${at}.`) };
}
function localState(o: Record<string, unknown>): AiLocalState {
  if (!(AI_LOCAL_STATES as readonly unknown[]).includes(o.state)) fail('local.state is not ready, starting or off');
  return o.state as AiLocalState;
}

function answerOf<V extends ControlVerb>(verb: V, o: Record<string, unknown>): ControlAnswers[V] {
  switch (verb) {
    case 'hello': {
      if (!isId(o.protocol)) fail('protocol is not a number ≥ 1');
      if (!isAiText(o.version, 64) || o.version === '') fail('version is not a version');
      const a: HelloAnswer = { protocol: o.protocol as number, version: o.version as string, state: state(o.state, 'state'), model: model(o), day: day(o) };
      if (o.models !== undefined) {
        const names = list(o.models, 'models', AI_MAX_MODELS).map((m) => ({ model: m }));
        a.models = perModel(names, 'models', AI_MAX_MODELS, (_o, _at, id) => id);
        if (a.models[0] !== a.model) fail('models does not start with model');
      }
      if (o.local !== undefined) a.local = { state: localState(obj(o.local, 'local')) };
      return a as ControlAnswers[V];
    }
    case 'sync': {
      const events = list(o.events, 'events', AI_MAX_EVENTS).map((e, i) => event(e, `events[${i}]`));
      const listening = list(o.listening, 'listening', AI_MAX_SYNC_WORKSPACES).map((e, i): AiListening => {
        const at = `listening[${i}]`;
        const l = obj(e, at);
        const out: AiListening = { userId: id(l, 'userId', `${at}.`), ok: bool(l, 'ok', `${at}.`) };
        if (l.why !== undefined) out.why = text(l, 'why', `${at}.`);
        return out;
      });
      const a: SyncAnswer = { events, listening };
      return a as ControlAnswers[V];
    }
    case 'user': {
      const a: UserAnswer = { usedMicroUsd: whole(o, 'usedMicroUsd', ''), reservedMicroUsd: whole(o, 'reservedMicroUsd', ''), requests: whole(o, 'requests', '') };
      if (o.problem !== undefined) {
        const p = obj(o.problem, 'problem');
        if (p.code !== 'budget-user' && p.code !== 'budget-total' && p.code !== 'off') fail('problem.code is not budget-user, budget-total or off');
        a.problem = { code: p.code as AiUserProblem['code'], text: text(p, 'text', 'problem.') };
      }
      if (o.lastError !== undefined) a.lastError = lastErrorOf(o.lastError, 'lastError');
      if (o.blocked !== undefined) {
        a.blocked = perModel(o.blocked, 'blocked', AI_MAX_MODELS, (b, at, id): AiBlockedModel => {
          if (b.by !== 'user' && b.by !== 'total') fail(`${at}by is not user or total`);
          return { model: id, by: b.by as AiBlockedModel['by'] };
        });
      }
      if (o.local !== undefined) {
        const l = obj(o.local, 'local');
        a.local = { state: localState(l), ...(l.lastError !== undefined ? { lastError: lastErrorOf(l.lastError, 'local.lastError') } : {}) };
      }
      return a as ControlAnswers[V];
    }
    case 'overview': {
      const c = obj(o.chargedAsReserved, 'chargedAsReserved');
      const a: OverviewAnswer = {
        state: state(o.state, 'state'),
        model: model(o),
        day: day(o),
        totalBudgetMicroUsd: whole(o, 'totalBudgetMicroUsd', ''),
        usedMicroUsd: whole(o, 'usedMicroUsd', ''),
        reservedMicroUsd: whole(o, 'reservedMicroUsd', ''),
        requests: whole(o, 'requests', ''),
        users: whole(o, 'users', ''),
        chargedAsReserved: { requests: whole(c, 'requests', 'chargedAsReserved.'), microUsd: whole(c, 'microUsd', 'chargedAsReserved.') },
        estimateBelowActual: whole(o, 'estimateBelowActual', ''),
        rows: [],
      };
      if (o.upstreamProblem !== undefined) {
        const u = obj(o.upstreamProblem, 'upstreamProblem');
        a.upstreamProblem = { at: instant(u, 'at', 'upstreamProblem.'), text: text(u, 'text', 'upstreamProblem.') };
      }
      if (o.models !== undefined) {
        a.models = perModel(o.models, 'models', AI_MAX_MODEL_ROWS, (m, at, id): OverviewModel => {
          if (!isAiThinking(m.thinking)) fail(`${at}thinking is not a thinking level`);
          return { model: id, thinking: m.thinking as AiThinking, microUsd: whole(m, 'microUsd', at), requests: whole(m, 'requests', at) };
        });
      }
      a.rows = list(o.rows, 'rows', AI_MAX_ROWS).map((e, i) => {
        const at = `rows[${i}]`;
        const r = obj(e, at);
        return { userId: id(r, 'userId', `${at}.`), usedMicroUsd: whole(r, 'usedMicroUsd', `${at}.`), requests: whole(r, 'requests', `${at}.`), listening: bool(r, 'listening', `${at}.`) };
      });
      return a as ControlAnswers[V];
    }
    default:
      return fail(`unknown verb ${JSON.stringify(verb)}`);
  }
}

/**
 * Parse and check the broker's answer to a `verb` request (≤ 4 MiB): the answer with only its known fields, the
 * broker's refusal, or `malformed`.
 */
export function parseControlAnswer<V extends ControlVerb>(verb: V, line: string): ControlAnswerResult<V> {
  if (tooLong(line, AI_CONTROL_MAX_ANSWER_BYTES)) return { ok: false, error: 'the answer is larger than 4 MiB', code: 'malformed' };
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return { ok: false, error: 'the answer is not JSON', code: 'malformed' };
  }
  try {
    const o = obj(v, 'the answer');
    if (o.ok === false) {
      if (!isAiText(o.error, AI_MAX_TEXT) || !ERROR_CODES.includes(o.code as string)) fail('a refusal without a text and a code');
      return { ok: false, error: o.error as string, code: o.code as AiControlErrorCode };
    }
    if (o.ok !== true) fail('ok is not true or false');
    return { ok: true, answer: answerOf(verb, o) };
  } catch (e) {
    if (e instanceof Bad) return { ok: false, error: `${verb} answer: ${e.message}`, code: 'malformed' };
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Socket paths (spec §13.17 The broker): derived by the broker — never a path from the gateway
// ---------------------------------------------------------------------------

/**
 * The broker's socket for one running workspace. Docker: `<dirname(docker.wsd_socket)>/ws/<seq>/ai/gemini.sock`
 * (wsd's run folder, which the container mounts read-only at `/run/halugraph`); process backend:
 * `<data_dir>/run/<userId>/ai/gemini.sock`. POSIX paths on every OS (cloud mode runs on Linux; the process backend
 * also on macOS). Throws for an id or number that is not one.
 */
export function aiSocketPath(config: Pick<CloudConfig, 'backend' | 'dataDir'> & { docker: Pick<CloudConfig['docker'], 'wsdSocket'> }, w: { userId: number; seq: number }): string {
  if (!isId(w.userId)) throw new RangeError(`not a user id: ${String(w.userId)}`);
  if (!isSeq(w.seq)) throw new RangeError(`not a workspace number: ${String(w.seq)}`);
  if (config.backend === 'process') return path.posix.join(config.dataDir, 'run', String(w.userId), AI_SOCKET_DIR, AI_SOCKET_NAME);
  return path.posix.join(path.posix.dirname(config.docker.wsdSocket), 'ws', String(w.seq), AI_SOCKET_DIR, AI_SOCKET_NAME);
}
