/**
 * The control protocol between the gateway and halugraph AI's broker (spec §13.1, §13.17 The broker): every
 * verb's request and answer, the validators both sides use, and the socket paths.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AI_BUDGET_USER_TEXT, AI_OFF_TEXT } from '../../shared/halugraphAi';
import { parseCloudConfig } from '../config';
import { MAX_SEQ } from '../wsd/volumes';
import {
  AI_CONTROL_MAX_ANSWER_BYTES,
  AI_CONTROL_MAX_REQUEST_BYTES,
  AI_CONTROL_PROTOCOL,
  AI_CONTROL_SOCKET,
  AI_EVENT_TYPES,
  AI_KEY_RE,
  AI_MAX_EVENTS,
  AI_MAX_ACK,
  AI_MAX_SEQ,
  AI_MAX_SYNC_WORKSPACES,
  AI_MAX_TEXT,
  AI_SYNC_ENTRY_MAX_BYTES,
  aiSocketPath,
  controlRequestOf,
  encodeControlAnswer,
  encodeControlRefusal,
  encodeControlRequest,
  parseControlAnswer,
  parseControlRequest,
  type AiEvent,
  type ControlAnswers,
  type ControlRequest,
  type ControlVerb,
} from './protocol';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const KEY_A = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_abcde';
const KEY_B = 'x'.repeat(43);
const AT = '2026-10-11T10:00:00.000Z';

const REQUESTS: Record<ControlVerb, ControlRequest> = {
  hello: { verb: 'hello' },
  sync: {
    verb: 'sync',
    workspaces: [
      { userId: 101, login: 'alice', seq: 7, aiKey: KEY_A, budgetMicroUsd: 5_000_000 },
      { userId: 2 ** 50 + 3, login: 'bob_demo', seq: 8, aiKey: KEY_B, budgetMicroUsd: 0 },
    ],
    ackEvents: 12,
  },
  user: { verb: 'user', userId: 101, budgetMicroUsd: 5_000_000 },
  overview: { verb: 'overview' },
};

const EVENTS: AiEvent[] = [
  { seq: 13, at: AT, type: 'ai-refused', userId: 101, reason: 'aggregated: 4 refusal(s) in the minute from 10:00 (key×4)' },
  { seq: 14, at: AT, type: 'ai-budget-used-up', userId: null, reason: 'total: $15.00 on 2026-10-11' },
  { seq: 15, at: AT, type: 'ai-usage', userId: 101, reason: '2026-10-10: 132 requests, $3.41 (in 4.1M tokens, cached 2.0M, out 230k; charged as reserved 2)' },
  { seq: 16, at: AT, type: 'ai-upstream-failed', userId: null, reason: '429 RESOURCE_EXHAUSTED' },
  { seq: 17, at: AT, type: 'ai-usage-reset', userId: null, reason: 'usage of 2026-10-11 restarted at $0.00 after a damaged file (operator)' },
];

const ANSWERS: { [V in ControlVerb]: ControlAnswers[V][] } = {
  hello: [
    { protocol: 1, version: '0.12.0', state: { on: true }, model: 'gemini-3.8-flash', day: '2026-10-11' },
    { protocol: 1, version: '0.13.0', state: { on: true }, model: 'gemini-helium', models: ['gemini-helium', 'gemini-4-carbon'], day: '2026-12-30' },
    { protocol: 1, version: '0.14.0', state: { on: true }, model: 'gemini-3.8-flash', day: '2026-12-31', local: { state: 'starting' } },
    { protocol: 1, version: '0.12.0-dev', state: { on: false, reason: 'no price for gemini-3.8-flash on 2026-10-11' }, model: 'gemini-3.8-flash', day: '2026-10-11' },
  ],
  sync: [
    { events: EVENTS, listening: [{ userId: 101, ok: true }, { userId: 2 ** 50 + 3, ok: false, why: 'no ai/ folder (a workspace started by an older wsd, or before user halugraph-ai existed: restart it)' }] },
    { events: [], listening: [] },
  ],
  user: [
    { usedMicroUsd: 420_000, reservedMicroUsd: 123_072, requests: 12 },
    { usedMicroUsd: 4_950_000, reservedMicroUsd: 0, requests: 80, problem: { code: 'budget-user', text: AI_BUDGET_USER_TEXT }, lastError: { code: 'budget-request', text: 'This step needs more …', at: AT } },
    { usedMicroUsd: 4_600_000, reservedMicroUsd: 0, requests: 80, blocked: [{ model: 'gemini-4-carbon', by: 'user' }] },
    { usedMicroUsd: 0, reservedMicroUsd: 0, requests: 0, local: { state: 'ready' } },
    { usedMicroUsd: 0, reservedMicroUsd: 0, requests: 0, local: { state: 'off', lastError: { code: 'off', text: 'Test 35B cannot be reached', at: AT } } },
    { usedMicroUsd: 0, reservedMicroUsd: 0, requests: 0, problem: { code: 'off', text: AI_OFF_TEXT } },
  ],
  overview: [
    {
      state: { on: true },
      model: 'gemini-3.8-flash',
      models: [{ model: 'gemini-3.8-flash', thinking: 'medium', microUsd: 3_000_000, requests: 210 }, { model: 'gemini-4-carbon', thinking: 'high', microUsd: 100_000, requests: 2 }],
      day: '2026-10-11',
      totalBudgetMicroUsd: 15_000_000,
      usedMicroUsd: 3_100_000,
      reservedMicroUsd: 246_144,
      requests: 212,
      users: 4,
      chargedAsReserved: { requests: 3, microUsd: 390_000 },
      estimateBelowActual: 0,
      upstreamProblem: { at: AT, text: 'Google answered with a redirect' },
      rows: [{ userId: 101, usedMicroUsd: 3_000_000, requests: 200, listening: true }, { userId: 102, usedMicroUsd: 100_000, requests: 12, listening: false }],
    },
    {
      state: { on: false, reason: 'the gemini-api-key credential is malformed' },
      model: 'gemini-3.8-flash',
      day: '2026-10-11',
      totalBudgetMicroUsd: 8_000_000,
      usedMicroUsd: 0,
      reservedMicroUsd: 0,
      requests: 0,
      users: 0,
      chargedAsReserved: { requests: 0, microUsd: 0 },
      estimateBelowActual: 0,
      rows: [],
    },
  ],
};
const VERBS = Object.keys(REQUESTS) as ControlVerb[];

const reqLine = (o: unknown) => JSON.stringify(o);
const refusedRequest = (o: unknown) => {
  const r = parseControlRequest(typeof o === 'string' ? o : reqLine(o));
  return r.ok ? null : r.error;
};
const ansLine = (o: object) => JSON.stringify({ ok: true, ...o });

describe('control protocol constants (spec §13.1)', () => {
  it('the socket, the protocol number, the bounds', () => {
    expect(AI_CONTROL_SOCKET).toBe('/run/halugraph-ai/control.sock');
    expect(AI_CONTROL_PROTOCOL).toBe(1);
    // 4 MiB each way: a full sync of the largest entries fills half the request line (below)
    expect(AI_CONTROL_MAX_REQUEST_BYTES).toBe(4 * 1024 * 1024);
    expect(AI_CONTROL_MAX_ANSWER_BYTES).toBe(4 * 1024 * 1024);
    expect(AI_MAX_SYNC_WORKSPACES).toBe(10_000);
    expect(AI_MAX_EVENTS).toBe(500);
    expect(AI_MAX_TEXT).toBe(500);
    expect(AI_MAX_SEQ).toBe(MAX_SEQ);
    expect([...AI_EVENT_TYPES]).toEqual(['ai-budget-used-up', 'ai-usage', 'ai-refused', 'ai-upstream-failed', 'ai-usage-reset']);
    expect(AI_KEY_RE.test(KEY_A)).toBe(true);
  });
});

describe('requests (spec §13.1)', () => {
  it.each(VERBS)('%s: round-trips through encodeControlRequest / parseControlRequest', (verb) => {
    const line = encodeControlRequest(REQUESTS[verb]);
    expect(line).not.toContain('\n');
    expect(parseControlRequest(line)).toEqual({ ok: true, request: REQUESTS[verb] });
    // a trailing newline (the transport's) is fine
    expect(parseControlRequest(line + '\n')).toEqual({ ok: true, request: REQUESTS[verb] });
  });

  it('sync without ackEvents, and with ackEvents 0', () => {
    expect(parseControlRequest(reqLine({ verb: 'sync', workspaces: [] }))).toEqual({ ok: true, request: { verb: 'sync', workspaces: [] } });
    expect(parseControlRequest(reqLine({ verb: 'sync', workspaces: [], ackEvents: 0 }))).toEqual({ ok: true, request: { verb: 'sync', workspaces: [], ackEvents: 0 } });
  });

  it('refuses: not JSON, not an object, an unknown verb, unknown or missing fields', () => {
    expect(refusedRequest('{')).toMatch(/JSON/);
    for (const v of [null, [], 'hello', 3]) expect(refusedRequest(reqLine(v))).toBeTruthy();
    expect(refusedRequest({ verb: 'shutdown' })).toMatch(/verb/);
    expect(refusedRequest({})).toMatch(/verb/);
    expect(refusedRequest({ verb: 'hello', extra: 1 })).toMatch(/extra/);
    expect(refusedRequest({ verb: 'user', userId: 1 })).toMatch(/budgetMicroUsd/);
    expect(refusedRequest({ verb: 'sync' })).toMatch(/workspaces/);
    expect(refusedRequest({ verb: 'sync', workspaces: [{ ...(REQUESTS.sync as { workspaces: object[] }).workspaces[0], key: 'x' }] })).toMatch(/key/);
  });

  it('refuses a bad sync entry: aiKey of 42 / 44 characters or with "+", a login outside LOGIN_RE, bad numbers', () => {
    const entry = { userId: 101, login: 'alice', seq: 7, aiKey: KEY_A, budgetMicroUsd: 5_000_000 };
    const sync = (e: object) => ({ verb: 'sync', workspaces: [{ ...entry, ...e }] });
    expect(refusedRequest(sync({}))).toBeNull();
    for (const aiKey of [KEY_A.slice(1), KEY_A + 'x', KEY_A.slice(1) + '+', KEY_A.slice(1) + '/', KEY_A.slice(1) + '=', 42, null]) expect(refusedRequest(sync({ aiKey })), String(aiKey)).toMatch(/aiKey/);
    for (const login of ['Alice', '-alice', 'a'.repeat(40), 'al ice', 'alice\n', '', 7]) expect(refusedRequest(sync({ login })), String(login)).toMatch(/login/);
    for (const userId of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '101', null]) expect(refusedRequest(sync({ userId })), String(userId)).toMatch(/userId/);
    for (const seq of [0, -7, 7.5, MAX_SEQ + 1, '7']) expect(refusedRequest(sync({ seq })), String(seq)).toMatch(/seq/);
    for (const budgetMicroUsd of [-1, 0.5, 2 ** 53, '5']) expect(refusedRequest(sync({ budgetMicroUsd })), String(budgetMicroUsd)).toMatch(/budgetMicroUsd/);
    for (const ackEvents of [-1, 1.5, 2 ** 53, '3']) expect(refusedRequest({ verb: 'sync', workspaces: [], ackEvents }), String(ackEvents)).toMatch(/ackEvents/);
    expect(refusedRequest({ verb: 'sync', workspaces: {} })).toMatch(/workspaces/);
    expect(refusedRequest({ verb: 'sync', workspaces: [null] })).toMatch(/workspaces/);
  });

  it('refuses two entries for one user or one workspace number (one listener per path)', () => {
    const a = { userId: 101, login: 'alice', seq: 7, aiKey: KEY_A, budgetMicroUsd: 1 };
    expect(refusedRequest({ verb: 'sync', workspaces: [a, { ...a, seq: 8 }] })).toMatch(/userId/);
    expect(refusedRequest({ verb: 'sync', workspaces: [a, { ...a, userId: 102, login: 'bob' }] })).toMatch(/seq/);
  });

  it('refuses 10 001 workspaces by their count (the line is not what binds)', () => {
    const many = (n: number) => ({ verb: 'sync', workspaces: Array.from({ length: n }, (_, i) => ({ userId: i + 1, login: 'a', seq: i + 1, aiKey: KEY_A, budgetMicroUsd: 0 })) });
    expect(controlRequestOf(many(10_000)).ok).toBe(true);
    expect(refusedRequest(reqLine(many(10_000)))).toBeNull();
    const over = controlRequestOf(many(10_001));
    expect(over.ok === false && over.error).toMatch(/10000 workspaces/);
    expect(refusedRequest(reqLine(many(10_001)))).toMatch(/10000 workspaces/);
  });

  it('the cap is the most running workspaces cloud.yaml allows (capacity.max_running_workspaces): a sync always carries them all', () => {
    const yaml = fs.readFileSync(path.join(REPO, 'deploy', 'ornio', 'cloud.yaml'), 'utf8').replace('Iv23…', 'Iv23liAbCdEf0123456789');
    const withMax = (n: number) => yaml.replace(/max_running_workspaces: \d+/, `max_running_workspaces: ${n}`);
    expect(withMax(1)).not.toBe(yaml);
    expect(parseCloudConfig(withMax(AI_MAX_SYNC_WORKSPACES), { version: '0.1.0' }).capacity.maxRunningWorkspaces).toBe(AI_MAX_SYNC_WORKSPACES);
    expect(() => parseCloudConfig(withMax(AI_MAX_SYNC_WORKSPACES + 1), { version: '0.1.0' })).toThrow(/max_running_workspaces/);
  });

  it('the largest valid sync — the cap of entries, each as large as the checks allow — fits the request line with room, and parses back', () => {
    // the largest value each check takes; one more is refused (so these are the largest)
    const login = 'a' + '-'.repeat(38) + '_' + 'z'.repeat(30); // LOGIN_RE's longest: 70 ASCII characters, nothing to escape
    const big = { userId: Number.MAX_SAFE_INTEGER, login, seq: AI_MAX_SEQ, aiKey: 'A'.repeat(43), budgetMicroUsd: Number.MAX_SAFE_INTEGER };
    const sync = (e: object) => ({ verb: 'sync', workspaces: [{ ...big, ...e }] });
    expect(refusedRequest(sync({}))).toBeNull();
    expect(refusedRequest(sync({ login: login + 'z' }))).toMatch(/login/);
    expect(refusedRequest(sync({ login: 'a'.repeat(40) }))).toMatch(/login/);
    expect(refusedRequest(sync({ userId: Number.MAX_SAFE_INTEGER + 1 }))).toMatch(/userId/);
    expect(refusedRequest(sync({ seq: AI_MAX_SEQ + 1 }))).toMatch(/seq/);
    expect(refusedRequest(sync({ aiKey: 'A'.repeat(44) }))).toMatch(/aiKey/);
    expect(refusedRequest(sync({ budgetMicroUsd: Number.MAX_SAFE_INTEGER + 1 }))).toMatch(/budgetMicroUsd/);
    expect(refusedRequest({ verb: 'sync', workspaces: [], ackEvents: Number.MAX_SAFE_INTEGER + 1 })).toMatch(/ackEvents/);
    // ackEvents at most 2^50 (16 digits): the outbox never numbers an event past it (usage.test.ts "at the bound")
    expect(AI_MAX_ACK).toBe(2 ** 50);
    expect(refusedRequest({ verb: 'sync', workspaces: [], ackEvents: AI_MAX_ACK })).toBeNull();
    expect(refusedRequest({ verb: 'sync', workspaces: [], ackEvents: AI_MAX_ACK + 1 })).toMatch(/ackEvents/);
    expect(refusedRequest({ verb: 'sync', workspaces: [], ackEvents: Number.MAX_SAFE_INTEGER })).toMatch(/ackEvents/);
    // one entry at its largest, as the gateway writes it (encodeControlRequest), with its comma
    expect(Buffer.byteLength(JSON.stringify(big)) + 1).toBe(AI_SYNC_ENTRY_MAX_BYTES);
    // the cap of such entries (users and numbers distinct, every number as long as the largest)
    const workspaces = Array.from({ length: AI_MAX_SYNC_WORKSPACES }, (_, i) => ({ ...big, userId: Number.MAX_SAFE_INTEGER - i, seq: AI_MAX_SEQ - i }));
    for (const w of [workspaces[0], workspaces.at(-1)!]) expect(Buffer.byteLength(JSON.stringify(w)) + 1).toBe(AI_SYNC_ENTRY_MAX_BYTES);
    const request: ControlRequest = { verb: 'sync', workspaces, ackEvents: AI_MAX_ACK };
    const line = encodeControlRequest(request);
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(AI_MAX_SYNC_WORKSPACES * AI_SYNC_ENTRY_MAX_BYTES + 64);
    // with room: about half the line (2 100 060 bytes with the newline)
    expect(Buffer.byteLength(line + '\n')).toBe(2_100_060);
    expect(Buffer.byteLength(line + '\n')).toBeLessThanOrEqual(0.55 * AI_CONTROL_MAX_REQUEST_BYTES);
    expect(parseControlRequest(line + '\n')).toEqual({ ok: true, request });
  });

  it('refuses a line over 4 MiB, whatever it holds; exactly 4 MiB is read', () => {
    const base = reqLine({ verb: 'hello' });
    expect(refusedRequest(base + ' '.repeat(AI_CONTROL_MAX_REQUEST_BYTES - base.length))).toBeNull();
    expect(refusedRequest(base + ' '.repeat(AI_CONTROL_MAX_REQUEST_BYTES - base.length + 1))).toMatch(/4 MiB/);
    // counted in UTF-8 bytes, not characters
    const wide = reqLine({ verb: 'user', userId: 1, budgetMicroUsd: 1 }) + ' '.repeat(10);
    expect(refusedRequest('é'.repeat(AI_CONTROL_MAX_REQUEST_BYTES / 2 + 1) + wide)).toMatch(/4 MiB/);
    // three bytes per character: fewer than 4 MiB characters, more than 4 MiB bytes; and the edge
    const third = Math.floor(AI_CONTROL_MAX_REQUEST_BYTES / 3);
    expect(refusedRequest('日'.repeat(third + 1) + wide)).toMatch(/4 MiB/);
    const fits = '日'.repeat(Math.floor((AI_CONTROL_MAX_REQUEST_BYTES - Buffer.byteLength(wide)) / 3));
    expect(refusedRequest(fits + wide)).not.toMatch(/4 MiB/);
    // four bytes per surrogate pair (two UTF-16 units): the bound is never under-counted
    expect(refusedRequest('\u{1F600}'.repeat(AI_CONTROL_MAX_REQUEST_BYTES / 4 + 1) + wide)).toMatch(/4 MiB/);
  });

  it('refuses a negative or unsafe number for user', () => {
    for (const userId of [-1, 0, 2 ** 53, Number.NaN]) expect(refusedRequest({ verb: 'user', userId, budgetMicroUsd: 1 })).toMatch(/userId/);
    for (const budgetMicroUsd of [-1, 2 ** 53, 1.25]) expect(refusedRequest({ verb: 'user', userId: 1, budgetMicroUsd })).toMatch(/budgetMicroUsd/);
  });
});

describe('answers (spec §13.1)', () => {
  it.each(VERBS)('%s: every example round-trips through encodeControlAnswer / parseControlAnswer', (verb) => {
    for (const a of ANSWERS[verb]) {
      const line = encodeControlAnswer(a);
      expect(line).not.toContain('\n');
      expect(JSON.parse(line)).toMatchObject({ ok: true });
      expect(parseControlAnswer(verb, line)).toEqual({ ok: true, answer: a });
    }
  });

  it('a refusal: {ok: false, error, code}', () => {
    const line = encodeControlRefusal('the request is not JSON', 'request');
    expect(JSON.parse(line)).toEqual({ ok: false, error: 'the request is not JSON', code: 'request' });
    expect(parseControlAnswer('hello', line)).toEqual({ ok: false, error: 'the request is not JSON', code: 'request' });
    expect(parseControlAnswer('sync', encodeControlRefusal('halugraph AI is stopping', 'busy'))).toEqual({ ok: false, error: 'halugraph AI is stopping', code: 'busy' });
    // a malformed refusal is malformed
    for (const r of [{ ok: false }, { ok: false, error: 'x', code: 'whatever' }, { ok: false, error: 'a\u0007b', code: 'failed' }]) {
      expect(parseControlAnswer('hello', JSON.stringify(r))).toMatchObject({ ok: false, code: 'malformed' });
    }
  });

  it('unknown fields are dropped, never copied', () => {
    const r = parseControlAnswer('user', ansLine({ usedMicroUsd: 1, reservedMicroUsd: 2, requests: 3, secret: 'x', problem: { code: 'off', text: 'x', extra: 1 } }));
    expect(r).toEqual({ ok: true, answer: { usedMicroUsd: 1, reservedMicroUsd: 2, requests: 3, problem: { code: 'off', text: 'x' } } });
  });

  const malformed = (verb: ControlVerb, o: object) => {
    const r = parseControlAnswer(verb, ansLine(o));
    expect(r.ok, JSON.stringify(o).slice(0, 200)).toBe(false);
    return r.ok ? '' : `${r.code}: ${r.error}`;
  };

  it('refuses a malformed sync answer: an unknown event type, > 500 events, a long or control text, bad numbers', () => {
    const ok = ANSWERS.sync[0];
    expect(malformed('sync', { ...ok, events: [{ ...EVENTS[0], type: 'ai-unknown' }] })).toMatch(/^malformed: .*type/);
    expect(malformed('sync', { ...ok, events: Array.from({ length: 501 }, (_, i) => ({ ...EVENTS[0], seq: i + 1 })) })).toMatch(/events/);
    expect(parseControlAnswer('sync', ansLine({ ...ok, events: Array.from({ length: 500 }, (_, i) => ({ ...EVENTS[0], seq: i + 1 })) })).ok).toBe(true);
    expect(malformed('sync', { ...ok, events: [{ ...EVENTS[0], reason: 'x'.repeat(501) }] })).toMatch(/reason/);
    expect(parseControlAnswer('sync', ansLine({ ...ok, events: [{ ...EVENTS[0], reason: 'x'.repeat(500) }] })).ok).toBe(true);
    for (const bad of ['a\nb', 'a\u0000b', 'a\u001bb', 'a\u007fb', 'a\u0085b']) expect(malformed('sync', { ...ok, events: [{ ...EVENTS[0], reason: bad }] })).toMatch(/reason/);
    for (const seq of [-1, 0, 1.5, 2 ** 53]) expect(malformed('sync', { ...ok, events: [{ ...EVENTS[0], seq }] })).toMatch(/seq/);
    for (const userId of [-1, 0, '7', 2 ** 53]) expect(malformed('sync', { ...ok, events: [{ ...EVENTS[0], userId }] })).toMatch(/userId/);
    for (const at of ['yesterday', '2026-10-11', 12]) expect(malformed('sync', { ...ok, events: [{ ...EVENTS[0], at }] })).toMatch(/at/);
    expect(malformed('sync', { ...ok, listening: [{ userId: 1, ok: 'yes' }] })).toMatch(/listening/);
    expect(malformed('sync', { ...ok, listening: [{ userId: 1, ok: false, why: 'x'.repeat(501) }] })).toMatch(/why/);
    expect(malformed('sync', { events: [] })).toMatch(/listening/);
  });

  it('refuses a malformed hello, user or overview answer', () => {
    const [hello] = ANSWERS.hello;
    expect(malformed('hello', { ...hello, protocol: 0 })).toMatch(/protocol/);
    expect(malformed('hello', { ...hello, model: 'models/x' })).toMatch(/model/);
    expect(malformed('hello', { ...hello, day: '2026-13-01' })).toMatch(/day/);
    expect(malformed('hello', { ...hello, state: { on: false } })).toMatch(/state/);
    expect(malformed('hello', { ...hello, state: { on: false, reason: 'a\u0000' } })).toMatch(/state/);
    expect(malformed('hello', { ...hello, state: 'on' })).toMatch(/state/);
    expect(malformed('hello', { ...hello, version: 'x'.repeat(65) })).toMatch(/version/);
    for (const models of [[], 'gemini-3.8-flash', ['models/x'], [hello.model, hello.model], ['gemini-helium', hello.model], [hello.model, ...[1, 2, 3, 4].map((n) => `gemini-${n}`)]]) {
      expect(malformed('hello', { ...hello, models })).toMatch(/models/);
    }
    for (const local of ['ready', null, [], {}, { state: 'on' }, { state: true }]) expect(malformed('hello', { ...hello, local })).toMatch(/local/);
    const [user] = ANSWERS.user;
    for (const local of ['off', { state: 'used-up' }, { state: 'ready', lastError: { code: 'nope', text: 'x', at: AT } }, { state: 'ready', lastError: { code: 'busy', text: 'a\u0000', at: AT } }, { state: 'ready', lastError: { code: 'busy', text: 'x', at: 'now' } }]) {
      expect(malformed('user', { ...user, local })).toMatch(/local/);
    }
    expect(parseControlAnswer('user', ansLine({ ...user, local: { state: 'ready', secret: 1 } }))).toEqual({ ok: true, answer: { ...user, local: { state: 'ready' } } });
    const b = { model: 'gemini-helium', by: 'user' };
    for (const blocked of ['x', [b, b], [{ ...b, by: 'site' }], [{ ...b, model: 'x' }]]) expect(malformed('user', { ...user, blocked })).toMatch(/blocked/);
    for (const k of ['usedMicroUsd', 'reservedMicroUsd', 'requests']) {
      for (const v of [-1, 1.5, 2 ** 53, '1', undefined]) expect(malformed('user', { ...user, [k]: v })).toMatch(new RegExp(k));
    }
    expect(malformed('user', { ...user, problem: { code: 'key', text: 'x' } })).toMatch(/problem/);
    expect(malformed('user', { ...user, problem: { code: 'off', text: 'x'.repeat(501) } })).toMatch(/problem/);
    expect(malformed('user', { ...user, lastError: { code: 'nope', text: 'x', at: AT } })).toMatch(/lastError/);
    expect(malformed('user', { ...user, lastError: { code: 'busy', text: 'x', at: 'now' } })).toMatch(/lastError/);
    const [overview] = ANSWERS.overview;
    const row = overview.models![0];
    for (const models of ['x', [row, row], [{ ...row, thinking: 'max' }], [{ ...row, microUsd: -1 }], [{ ...row, requests: 1.5 }], Array.from({ length: 17 }, (_, i) => ({ ...row, model: `gemini-${i}` }))]) {
      expect(malformed('overview', { ...overview, models })).toMatch(/models/);
    }
    expect(malformed('overview', { ...overview, chargedAsReserved: { requests: 1 } })).toMatch(/chargedAsReserved/);
    expect(malformed('overview', { ...overview, estimateBelowActual: -1 })).toMatch(/estimateBelowActual/);
    expect(malformed('overview', { ...overview, upstreamProblem: { at: AT, text: 'a\u0000' } })).toMatch(/upstreamProblem/);
    expect(malformed('overview', { ...overview, rows: [{ userId: 1, usedMicroUsd: 1, requests: 1 }] })).toMatch(/rows/);
    expect(malformed('overview', { ...overview, rows: {} })).toMatch(/rows/);
  });

  it('refuses an answer that is not JSON, not an object, or over 4 MiB', () => {
    expect(parseControlAnswer('hello', '{')).toMatchObject({ ok: false, code: 'malformed' });
    expect(parseControlAnswer('hello', '[]')).toMatchObject({ ok: false, code: 'malformed' });
    expect(parseControlAnswer('hello', '{"ok":"yes"}')).toMatchObject({ ok: false, code: 'malformed' });
    // an answer that is otherwise whole: without ok, or with ok not exactly true, it is no success
    for (const ok of [undefined, 'yes', 1, null, 'true']) {
      const line = JSON.stringify({ ...(ok === undefined ? {} : { ok }), events: [], listening: [] });
      expect(parseControlAnswer('sync', line), line).toEqual({ ok: false, error: 'sync answer: ok is not true or false', code: 'malformed' });
    }
    expect(parseControlAnswer('sync', JSON.stringify({ ok: true, events: [], listening: [] }))).toEqual({ ok: true, answer: { events: [], listening: [] } });
    const line = encodeControlAnswer(ANSWERS.hello[0]);
    expect(parseControlAnswer('hello', line + ' '.repeat(AI_CONTROL_MAX_ANSWER_BYTES - line.length)).ok).toBe(true);
    const r = parseControlAnswer('hello', line + ' '.repeat(AI_CONTROL_MAX_ANSWER_BYTES - line.length + 1));
    expect(r).toMatchObject({ ok: false, code: 'malformed' });
    expect(r.ok === false && r.error).toMatch(/4 MiB/);
  });
});

describe('aiSocketPath (spec §13.17 The broker)', () => {
  const docker = { backend: 'docker' as const, dataDir: '/var/lib/halugraph', docker: { wsdSocket: '/run/halugraph-wsd/wsd.sock' } };

  it('docker: in the workspace run folder next to wsd.sock, by workspace number', () => {
    expect(aiSocketPath(docker, { userId: 101, seq: 7 })).toBe('/run/halugraph-wsd/ws/7/ai/gemini.sock');
    expect(aiSocketPath({ ...docker, docker: { wsdSocket: '/srv/hlg wsd/sock/wsd.sock' } }, { userId: 101, seq: 7 })).toBe('/srv/hlg wsd/sock/ws/7/ai/gemini.sock');
  });

  it('process: in the data folder, by user id', () => {
    const proc = { ...docker, backend: 'process' as const, dataDir: '/tmp/hlg data' };
    expect(aiSocketPath(proc, { userId: 101, seq: 7 })).toBe('/tmp/hlg data/run/101/ai/gemini.sock');
    expect(aiSocketPath(proc, { userId: 2 ** 50 + 3, seq: 7 })).toBe(`/tmp/hlg data/run/${2 ** 50 + 3}/ai/gemini.sock`);
  });

  it('throws for an id or number that is not one (the broker never builds a path from bad input)', () => {
    expect(() => aiSocketPath(docker, { userId: 101, seq: 0 })).toThrow();
    expect(() => aiSocketPath(docker, { userId: 101, seq: 1.5 })).toThrow();
    expect(() => aiSocketPath({ ...docker, backend: 'process' }, { userId: -1, seq: 7 })).toThrow();
  });
});
