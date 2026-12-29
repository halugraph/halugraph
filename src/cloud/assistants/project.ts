/**
 * The gateway's own requests to a running project server, for an assistant (spec §13.19 What the gateway sends): the brief, one item of
 * it, a message, an answer. They go the way a page's do, to the supervisor with the workspace key, with `x-halugraph-via` and never
 * `x-halugraph-client`.
 *
 * **Nothing that comes back is trusted**: the workspace is the user's and may run anything. An answer is JSON of at most 64 KiB, comes in
 * time or not at all, and every field is looked at. Texts are cleaned here (`text.ts`), so no caller sees a raw one, except the choices
 * of a question, which an answer must repeat exactly.
 */
import http from 'node:http';
import { BRIEF_API, BRIEF_LIMITS, TERMINAL_TOKEN_HEADER } from '../../shared/api';
import { VIA_HEADER, viaHeaderValue } from '../../shared/assistants';
import { WORKSPACE_KEY_HEADER } from '../../shared/cloudApi';
import type { ProjectTarget } from '../contracts';
import { cleanLine, cleanText } from './text';

export const ANSWER_MAX_BYTES = 64 * 1024;
export const READ_TIMEOUT_MS = 3_000;
export const WRITE_TIMEOUT_MS = 6_000;
const LIST_MAX = 5;

export type ProjectProblemKind =
  /** It runs a halugraph from before assistants. */
  | 'old'
  /** No answer, or none that makes sense; nothing was asked of it. */
  | 'away'
  /** A message or an answer went out and nobody knows whether it arrived. */
  | 'unsure';
export class ProjectProblem extends Error {
  constructor(
    readonly kind: ProjectProblemKind,
    message: string,
  ) {
    super(message);
    this.name = 'ProjectProblem';
  }
}

export type MessageState = 'queued' | 'working' | 'needs-you' | 'done' | 'lost';
export interface Message {
  id: string;
  state: MessageState;
}
export interface Reply {
  id: string;
  to?: string;
  at: number;
  text: string;
  cut: boolean;
  level?: 'warning' | 'error';
  leftOut?: true;
}
export interface Question {
  id: string;
  to?: string;
  text: string;
  cut: boolean;
  /** Cleaned. */
  choices: string[];
  /** Only the window has them. */
  moreChoices: number;
  takesText: boolean;
  pageOnly: boolean;
  leftOut?: true;
}
export interface Build {
  state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  progress?: number;
  note?: string;
  finishedAt?: number;
}
export interface Agent {
  state: 'none' | 'waiting' | 'working' | 'quiet';
  name?: string;
  quietMinutes: number;
}
export interface Brief {
  agent: Agent;
  /** Those an assistant passed on. */
  messages: Message[];
  replies: Reply[];
  moreReplies: number;
  questions: Question[];
  moreQuestions: number;
  build: Build | null;
  problems: number;
  unsaved: boolean;
  pageOpen: boolean;
  cursor: string;
  changed: boolean;
}
export type Item = ({ kind: 'reply' } & Reply) | ({ kind: 'question'; open: boolean; raw: string[] } & Question);

export interface ProjectClient {
  brief(t: ProjectTarget, o?: { since?: string; waitSeconds?: number; signal?: AbortSignal; timeoutMs?: number }): Promise<Brief>;
  /** null: the project server does not have it any more. */
  item(t: ProjectTarget, id: string, signal?: AbortSignal): Promise<Item | null>;
  /** → the message's id, and whether the project marked it as an assistant's; null: it did not take it. */
  send(t: ProjectTarget, via: string, text: string): Promise<{ id: string; marked: boolean } | null>;
  answer(t: ProjectTarget, via: string, id: string, action: string, text?: string): Promise<{ marked: boolean } | 'page-only' | 'closed' | 'refused'>;
  /** Whether an agent runs in one of the project's terminals; false also when nobody can tell. */
  agentTerminal(t: ProjectTarget, signal?: AbortSignal): Promise<boolean>;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const int = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(Math.floor(v), 1_000_000) : 0);
const many = (v: unknown): Obj[] => (Array.isArray(v) ? v.map(obj) : []);
const oneOf = <T extends string>(v: unknown, of: readonly T[]): T | undefined => of.find((x) => x === v);
const time = (v: unknown): number | undefined => {
  const t = Date.parse(str(v));
  return Number.isFinite(t) ? t : undefined;
};
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
export const isItemId = (v: string): boolean => ID_RE.test(v);
const isId = (v: unknown): v is string => typeof v === 'string' && isItemId(v);
const CURSOR_RE = /^[0-9a-f]{8}\.\d{1,15}$/;

/** Title and text as one text. */
function words(o: Obj, max: number): { text: string; cut: boolean } {
  const title = cleanLine(str(o.title), max > BRIEF_LIMITS.text ? BRIEF_LIMITS.itemText : BRIEF_LIMITS.title);
  const body = cleanText(str(o.text), max);
  const whole = title === '' || body.text.startsWith(title) ? body.text : body.text === '' ? title : `${title}${/[.!?:…]$/u.test(title) ? '' : '.'}\n${body.text}`;
  const all = cleanText(whole, max);
  return { text: all.text, cut: all.cut || body.cut || o.cut === true };
}
const to = (o: Obj) => (isId(o.to) ? { to: o.to } : {});
const leftOut = (o: Obj) => (o.leftOut === true ? { leftOut: true as const } : {});
const via = (o: Obj): boolean => str(obj(o.via).name) !== '';

function replyOf(o: Obj, max: number): Reply | null {
  if (!isId(o.id)) return null;
  const level = oneOf(o.level, ['warning', 'error']);
  return { id: o.id, ...to(o), at: time(o.at) ?? 0, ...words(o, max), ...(level ? { level } : {}), ...leftOut(o) };
}
const rawChoices = (o: Obj): string[] => (Array.isArray(o.choices) ? o.choices.filter((c): c is string => typeof c === 'string').slice(0, BRIEF_LIMITS.choices) : []);
/** What a choice is called to the assistant; the same for two choices, or nothing: only the window can tell them apart. */
export const choiceWord = (raw: string): string => cleanLine(raw, 2 * BRIEF_LIMITS.choice);
function questionOf(o: Obj, max: number): Question | null {
  if (!isId(o.id)) return null;
  const all = rawChoices(o).map(choiceWord);
  const choices = all.filter((c, i) => c !== '' && all.indexOf(c) === i && all.lastIndexOf(c) === i);
  return { id: o.id, ...to(o), ...words(o, max), choices, moreChoices: int(o.moreChoices) + all.length - choices.length, takesText: o.takesText === true, pageOnly: o.pageOnly !== false, ...leftOut(o) };
}
const present = <T>(l: (T | null)[]): T[] => l.filter((x): x is T => x !== null);

export function parseBrief(v: unknown): Brief {
  const o = obj(v);
  const agent = obj(o.agent);
  const build = obj(o.build);
  const state = oneOf(build.state, ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const);
  const name = cleanLine(str(agent.name), 40);
  const note = cleanLine(str(build.note), 200);
  const finishedAt = time(build.finishedAt);
  return {
    agent: { state: oneOf(agent.state, ['none', 'waiting', 'working', 'quiet'] as const) ?? 'none', ...(name === '' ? {} : { name }), quietMinutes: int(agent.quietMinutes) },
    messages: many(o.messages).flatMap((m) => {
      const s = oneOf(m.state, ['queued', 'working', 'needs-you', 'done', 'lost'] as const);
      return s && isId(m.id) && via(m) ? [{ id: m.id, state: s }] : [];
    }).slice(-LIST_MAX),
    replies: present(many(o.replies).map((r) => replyOf(r, BRIEF_LIMITS.text))).slice(-LIST_MAX),
    moreReplies: int(o.moreReplies),
    questions: present(many(o.questions).map((q) => questionOf(q, BRIEF_LIMITS.text))).slice(0, LIST_MAX),
    moreQuestions: int(o.moreQuestions),
    build: state
      ? { state, ...(typeof build.progress === 'number' && build.progress >= 0 && build.progress <= 1 ? { progress: build.progress } : {}), ...(note === '' ? {} : { note }), ...(finishedAt === undefined ? {} : { finishedAt }) }
      : null,
    problems: int(o.problems),
    unsaved: o.unsaved === true,
    pageOpen: o.pageOpen === true,
    cursor: CURSOR_RE.test(str(o.cursor)) ? str(o.cursor) : '',
    changed: o.changed !== false,
  };
}

interface Answer {
  status: number;
  body: Obj;
}

/** `host`: the site's public host, which the project server expects. */
export function createProjectClient(o: { host: string }): ProjectClient {
  function ask(t: ProjectTarget, method: 'GET' | 'POST', path: string, x: { headers?: Record<string, string>; body?: unknown; timeoutMs: number; signal?: AbortSignal }): Promise<Answer> {
    const body = x.body === undefined ? undefined : Buffer.from(JSON.stringify(x.body));
    return new Promise((resolve, reject) => {
      const lost = (why: string) => reject(new ProjectProblem(method === 'POST' ? 'unsure' : 'away', why));
      const signal = x.signal ? AbortSignal.any([x.signal, AbortSignal.timeout(x.timeoutMs)]) : AbortSignal.timeout(x.timeoutMs);
      const req = http.request(
        {
          host: t.host,
          port: t.port,
          method,
          path: `${t.pathPrefix}/api${path}`,
          agent: false,
          signal,
          headers: { host: o.host, accept: 'application/json', [WORKSPACE_KEY_HEADER]: t.key, ...x.headers, ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > ANSWER_MAX_BYTES) req.destroy(new Error('the answer is too long'));
            else chunks.push(c);
          });
          res.on('error', (e) => lost(e.message));
          res.on('end', () => {
            let parsed: unknown;
            try {
              parsed = /^application\/json\b/i.test(res.headers['content-type'] ?? '') ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
            } catch {
              // no JSON: an empty body below
            }
            resolve({ status: res.statusCode ?? 0, body: obj(parsed) });
          });
        },
      );
      // a connection that was never made carried nothing
      req.on('error', (e: NodeJS.ErrnoException) => (e.code === 'ECONNREFUSED' ? reject(new ProjectProblem('away', e.message)) : lost(e.message)));
      req.end(body);
    });
  }
  const read = (t: ProjectTarget, path: string, timeoutMs: number, signal: AbortSignal | undefined, headers?: Record<string, string>) => ask(t, 'GET', path, { timeoutMs, ...(signal ? { signal } : {}), ...(headers ? { headers } : {}) });
  /** A 5xx may come from in front of the project server or from behind the deed. */
  const wrote = (r: Answer): Answer => {
    if (r.status >= 500) throw new ProjectProblem('unsure', `the project server answered ${r.status}`);
    return r;
  };

  return {
    async brief(t, x = {}) {
      const query = new URLSearchParams();
      if (x.since !== undefined && CURSOR_RE.test(x.since)) query.set('since', x.since);
      if (x.waitSeconds) query.set('wait', String(x.waitSeconds));
      const q = query.size > 0 ? `?${query}` : '';
      const r = await read(t, `/brief${q}`, (x.timeoutMs ?? READ_TIMEOUT_MS) + (x.waitSeconds ?? 0) * 1000, x.signal);
      if (r.status === 404 || (r.status === 200 && !(typeof r.body.api === 'number' && r.body.api >= BRIEF_API))) throw new ProjectProblem('old', 'the project server has no brief');
      if (r.status !== 200) throw new ProjectProblem('away', `the project server answered ${r.status}`);
      return parseBrief(r.body);
    },
    async item(t, id, signal) {
      const r = await read(t, `/brief/item?id=${encodeURIComponent(id)}`, READ_TIMEOUT_MS, signal);
      if (r.status === 404) return null;
      if (r.status !== 200) throw new ProjectProblem('away', `the project server answered ${r.status}`);
      const i = obj(r.body.item);
      if (i.kind === 'reply') {
        const reply = replyOf(i, BRIEF_LIMITS.itemText);
        return reply && { kind: 'reply', ...reply };
      }
      const question = i.kind === 'question' ? questionOf(i, BRIEF_LIMITS.itemText) : null;
      return question && { kind: 'question', open: i.state === 'open', raw: rawChoices(i), ...question };
    },
    async send(t, name, text) {
      const r = wrote(await ask(t, 'POST', '/agent/message', { timeoutMs: WRITE_TIMEOUT_MS, headers: { [VIA_HEADER]: viaHeaderValue(name) }, body: { text, view: 'chat' } }));
      const event = obj(r.body.event);
      if (r.status >= 400) return null;
      if (!isId(event.id)) throw new ProjectProblem('unsure', 'the project server named no message');
      return { id: event.id, marked: obj(event.via).name === name };
    },
    async answer(t, name, id, action, text) {
      const r = wrote(await ask(t, 'POST', `/dialogs/${encodeURIComponent(id)}/answer`, { timeoutMs: WRITE_TIMEOUT_MS, headers: { [VIA_HEADER]: viaHeaderValue(name) }, body: { action, ...(text === undefined ? {} : { text }) } }));
      if (r.status === 403 && r.body.code === 'page-only') return 'page-only';
      if (r.status === 409 || r.status === 404) return 'closed';
      if (r.status !== 200) return 'refused';
      return { marked: obj(obj(obj(r.body.dialog).answer).via).name === name };
    },
    async agentTerminal(t, signal) {
      try {
        const r = await read(t, '/terminals', READ_TIMEOUT_MS, signal, { [TERMINAL_TOKEN_HEADER]: t.terminalToken });
        return many(r.body.terminals).some((x) => x.kind === 'agent' && x.running === true);
      } catch {
        return false;
      }
    },
  };
}
