/**
 * The gateway's side of halugraph AI's broker (spec §13.17 The gateway's side, Dashboard and admin, Audit and the
 * journal). The broker (`halugraph-ai.service`, src/cloud/ai/) holds Google's key and handles every model request; the
 * gateway never does. It pushes the desired state to the broker and reads usage and events back over the control
 * protocol (src/cloud/ai/protocol.ts: one JSON line in, one out, per connection):
 *
 * * **sync** — the whole desired state: one entry per running workspace `{userId, login, seq, aiKey, budgetMicroUsd}`
 *   with `aiKey = aiKeyOf(workspace key)` (never the workspace key itself) and `budgetMicroUsd = aiBudgetFor(ai,
 *   acl.decide(profile))` (0 = refused). `requestSync()` is debounced (200 ms), never rejects and never runs two syncs
 *   at once (a request during one runs once more after it); it is called on every workspace status change (the
 *   gateway's `onStatus`), on every ACL change (this client subscribes), every 30 s, and at the gateway's start. The
 *   gateway makes its client `paused` until its start re-attached every running workspace (`resume()`): a sync with
 *   only some of them would make the broker close the others' listeners and cut their requests. A
 *   failure (no answer, a refusal, a malformed answer) is logged once per kind and retried after 2 s, 4 s … 30 s;
 *   requests during that wait are left to the retry (each sync carries the whole state). The broker reconciles its
 *   listeners to the state it got (spec §13.17 The broker: Reconcile).
 * * **events** — the broker's outbox in a sync answer, written to the audit log in order with spec §13.17's actor,
 *   target and result (`aiAuditEntryOf`) and acked with the next sync's `ackEvents` — at least once: a gateway that
 *   stops between the write and the ack writes the line once more. A failed audit write goes to the journal (with the
 *   line) and is acked anyway: it never blocks halugraph AI. A full page (500) asks for the next one at once.
 * * **user** — `/me`'s `ai` (`infoFor`): undefined without `ai:` or with a budget of 0 (no call); else the broker's
 *   numbers for today with the user's budget, the next 00:00 UTC, its `problem` and `lastError`; asked with a 1 s
 *   timeout and cached 5 s per user and budget. A broker that does not answer (or refuses, or answers nonsense) gives
 *   `problem: {code: 'off', text: AI_OFF_TEXT}` and zeros. Where cloud.yaml lists `models`: also the ones offered today
 *   (`meModels`), with what the broker says is blocked for this user. With
 *   `ai.local`: also the local model and its last known state (`meLocal`), whatever Gemini's `problem` is.
 * * **overview** — the admin card (`adminOverview`, 2 s, cached 5 s) and the rows (`adminRow`, from the same overview:
 *   one call for the whole users table): `service: 'unreachable'` with the reason when the broker does not answer.
 *
 * The broker is less trusted than the gateway: every answer is checked by `parseControlAnswer`, and a malformed one is
 * dropped and logged (never written to the audit log, never acked). `startOptions()` is the project start options' `ai`
 * whenever cloud.yaml has `ai:` (the capability, the same for every user; `aiStartOptionsFor`).
 *
 * Transports: docker → `socketTransport(AI_CONTROL_SOCKET)` (`/run/halugraph-ai/control.sock`, group halugraph-ai —
 * the gateway's user is a member); the process backend → the in-process broker of `halugraph-cloud dev` and the
 * harness (`broker.control(line)`: the same lines), else none (`transport: null`: off, `AI_NO_BROKER_TEXT`).
 *
 * `close()` stops the timers and the ACL subscription; it does no I/O (an answer still in flight is dropped unread).
 * Timers are unref'd. Library code: the clock is injected (no `Date.now`).
 */
import net from 'node:net';
import type { AdminAiOverview, AdminAiRow, AuditEntry, CloudAiInfo, CloudAiLocal, CloudAiModel } from '../../shared/cloudApi';
import { AI_LOCAL_MAX_OUTPUT_TOKENS, AI_OFF_TEXT, aiLocalModelId, nextUtcMidnight, utcDay, type AiPrice, type AiThinking } from '../../shared/halugraphAi';
import { aiBudgetFor, aiDefaultModel, aiLocalFor, aiOffered } from '../aiAccess';
import { aiKeyOf } from '../aiKey';
import { siteAi } from '../brandAgents';
import {
  AI_CONTROL_MAX_ANSWER_BYTES,
  AI_MAX_EVENTS,
  encodeControlRequest,
  parseControlAnswer,
  type AiEvent,
  type AiSyncEntry,
  type ControlAnswerResult,
  type ControlRequest,
  type ControlVerb,
  type OverviewAnswer,
  type UserAnswer,
} from '../ai/protocol';
import { LOGIN_RE } from '../../shared/cloudNames';
import type { AclDecision, AclSource, AiClient, AiConfig, AiStartOptions, AuditLog, Clock, CloudConfig, UserProfile, UserStore, WorkspaceManager } from '../contracts';
import { siteBrand } from '../siteBrand';
import { siteRefusalText } from '../../shared/siteNames';

/** One control line → the broker's answer line (without its line end). */
export type AiTransport = (line: string) => Promise<string>;

/** `/me`'s and the admin card's reason when there is no broker: the process backend outside dev and tests (spec §13.17 Secrets and environment). */
export const AI_NO_BROKER_TEXT = 'halugraph AI runs only in halugraph-cloud dev and tests with the process backend';
/** The admin card's reason when the broker does not answer (spec §13.17 Who may use it). */
export const AI_UNREACHABLE_REASON = 'the halugraph AI service does not answer';

export interface AiClientTiming {
  /** `requestSync`'s debounce (200 ms). */
  debounceMs: number;
  /** The periodic sync (30 s). */
  periodMs: number;
  /** The first retry after a failed sync (2 s), doubled up to `backoffMaxMs` (30 s). */
  backoffMinMs: number;
  backoffMaxMs: number;
  /** A sync's own timeout (10 s; the socket transport has its own 5 s). */
  syncTimeoutMs: number;
  /** `/me`: the `user` call's timeout (1 s) and its cache per user and budget (5 s). */
  userTimeoutMs: number;
  userCacheMs: number;
  /** The admin page: the `overview` call's timeout (2 s) and its cache (5 s). */
  overviewTimeoutMs: number;
  overviewCacheMs: number;
}

export const AI_CLIENT_TIMING: Readonly<AiClientTiming> = Object.freeze({
  debounceMs: 200,
  periodMs: 30_000,
  backoffMinMs: 2_000,
  backoffMaxMs: 30_000,
  syncTimeoutMs: 10_000,
  userTimeoutMs: 1_000,
  userCacheMs: 5_000,
  overviewTimeoutMs: 2_000,
  overviewCacheMs: 5_000,
});

export interface AiClientOptions {
  config: CloudConfig;
  /** null: no broker (the process backend outside `halugraph-cloud dev` and the harness). */
  transport: AiTransport | null;
  users: Pick<UserStore, 'get'>;
  acl: Pick<AclSource, 'decide' | 'onChange'>;
  /** The running workspaces (`WorkspaceManager.runningEndpoints`; a manager without it has none to sync). */
  workspaces: Pick<WorkspaceManager, 'runningEndpoints'>;
  audit: Pick<AuditLog, 'write'>;
  clock: Clock;
  log: (line: string) => void;
  timing?: Partial<AiClientTiming>;
  /**
   * Made paused: `requestSync` (also the 30 s timer's and an ACL change's) only remembers until `resume()` — the
   * gateway's start, until every running workspace is re-attached (a partial state would make the broker cut the
   * requests of the others).
   */
  paused?: boolean;
}

// ---------------------------------------------------------------------------
// pure parts
// ---------------------------------------------------------------------------

/** pico-USD per token → USD per 1M tokens (exact for ≤ 6 decimals: 750 000 → 0.75). */
const usdPerMillion = (pico: number) => pico / 1e6;

/** What the meter charges for input not read from the cache (`costMicroUsd`'s rate). */
const inputPico = (p: AiPrice) => Math.max(p.inputPico, p.cacheWritePico ?? 0);

/** A price for OpenCode's cost display, in USD per 1M tokens. */
const startPrice = (p: AiPrice): NonNullable<AiStartOptions['price']> => ({ input: usdPerMillion(inputPico(p)), output: usdPerMillion(p.outputPico), cachedInput: usdPerMillion(p.cachedInputPico) });

/** The level in the start options' old field, where a running older supervisor refuses the two outer ones. */
const startThinking = (t: AiThinking): AiStartOptions['thinking'] => (t === 'minimal' ? 'low' : t === 'xhigh' ? 'high' : t);

/**
 * The project start options' `ai` (spec §13.17 Start options): whenever cloud.yaml has `ai:` — the same for every
 * user (the capability; who may use it is `/me`'s and the broker's business). `model`, `thinking` and `price` are those
 * of the default model of the UTC day of `nowMs`; `price` (OpenCode's own cost display; the broker meters) is absent when
 * no model has one. `models` (every offered one) only where cloud.yaml lists `models` and one is offered; `local` only with `ai.local`,
 * whatever Gemini's prices are.
 */
export function aiStartOptionsFor(ai: AiConfig | null | undefined, nowMs: number): AiStartOptions | undefined {
  if (!ai) return undefined;
  const offered = aiOffered(ai, utcDay(nowMs));
  const first = offered[0];
  const { model, thinking } = first?.config ?? ai;
  const out: AiStartOptions = { model, thinking: startThinking(thinking), contextTokens: ai.contextTokens, maxOutputTokens: ai.maxOutputTokens };
  if (ai.local) out.local = { model: aiLocalModelId(ai.local.model), name: ai.local.name, contextTokens: ai.local.contextTokens, maxOutputTokens: AI_LOCAL_MAX_OUTPUT_TOKENS };
  if (!first) return out;
  out.price = startPrice(first.price);
  if (ai.models) out.models = offered.map(({ config: c, price }) => ({ model: c.model, thinking: c.thinking, price: startPrice(price), ...(c.note !== undefined ? { note: c.note } : {}) }));
  return out;
}

/**
 * `/me`'s `ai.models`: the models offered on `day`, the default first; undefined without a list in cloud.yaml or when none
 * is offered. `costFactor`: how much faster than the cheapest one (by output price) it uses the budget, by the larger of
 * its input and output price ratios. `blocked` is the broker's answer; an older broker sends none.
 */
export function meModels(ai: AiConfig, day: string, blocked: UserAnswer['blocked'] = []): CloudAiModel[] | undefined {
  const offered = ai.models ? aiOffered(ai, day) : [];
  if (offered.length === 0) return undefined;
  const cheapest = offered.reduce((a, b) => (b.price.outputPico < a.price.outputPico ? b : a)).price;
  return offered.map(({ config: c, price }) => {
    const by = blocked.find((b) => b.model === c.model)?.by;
    const factor = Math.max(inputPico(price) / inputPico(cheapest), price.outputPico / cheapest.outputPico);
    return { model: c.model, thinking: c.thinking, ...(c.note !== undefined ? { note: c.note } : {}), costFactor: Math.round(factor * 10) / 10, ...(by ? { blocked: by } : {}) };
  });
}

/**
 * `/me`'s `ai.local` for a user with this budget: the configuration's model with the state the broker answered (`off` without an answer, or
 * from a broker that does not know the model yet); undefined without `ai.local`.
 */
export function meLocal(ai: AiConfig, budgetMicroUsd: number, answer?: UserAnswer['local']): CloudAiLocal | undefined {
  const local = aiLocalFor(ai, budgetMicroUsd);
  return local ? { model: aiLocalModelId(local.model), name: local.name, state: answer?.state ?? 'off', ...(answer?.lastError ? { lastError: answer.lastError } : {}) } : undefined;
}

const RESULT_OF: Record<AiEvent['type'], AuditEntry['result']> = {
  'ai-budget-used-up': 'ok',
  'ai-usage': 'ok',
  'ai-usage-reset': 'ok',
  'ai-refused': 'refused',
  'ai-upstream-failed': 'failed',
};
/** The target of a site-wide event (no user): Google's refusals name `google`, the rest `everyone`. */
const SITE_TARGET_OF: Record<AiEvent['type'], string> = {
  'ai-budget-used-up': 'everyone',
  'ai-usage': 'everyone',
  'ai-usage-reset': 'everyone',
  'ai-refused': 'everyone',
  'ai-upstream-failed': 'google',
};

/**
 * One broker event as an audit line (spec §13.17 Audit and the journal): a user's event has the user as actor and
 * `<login>` as target (a user the gateway does not know: `user <id>`); a site-wide one has no actor and `everyone`
 * (`google` for Google's refusals).
 */
export function aiAuditEntryOf(e: AiEvent, login: string | null): Omit<AuditEntry, 'prev' | 'ts'> {
  if (e.userId === null) return { event: e.type, actor: null, target: SITE_TARGET_OF[e.type], result: RESULT_OF[e.type], reason: e.reason };
  const name = login ?? `user ${e.userId}`;
  return { event: e.type, actor: { id: e.userId, login: name }, target: name, result: RESULT_OF[e.type], reason: e.reason };
}

/** A failure of a control call, with the kind the log is deduplicated by. */
class ControlFailure extends Error {
  constructor(
    readonly kind: 'unreachable' | 'malformed' | 'refused' | 'none',
    message: string,
  ) {
    super(message);
  }
}

/** The first line of a message, at most 300 characters (a broker's or a socket's text in the journal). */
function short(s: string): string {
  const line = s.split('\n')[0] ?? '';
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

// ---------------------------------------------------------------------------
// the client
// ---------------------------------------------------------------------------

export function createAiClient(o: AiClientOptions): AiClient {
  const { config, users, acl, workspaces, audit, clock, log } = o;
  const ai = siteAi(config);
  const { names, say } = siteBrand(config);
  const t: AiClientTiming = { ...AI_CLIENT_TIMING, ...o.timing };
  let closed = false;

  // ---- one control call: the transport with a timeout, the answer checked
  async function call<V extends ControlVerb>(verb: V, request: ControlRequest, timeoutMs: number): Promise<Extract<ControlAnswerResult<V>, { ok: true }>['answer']> {
    if (!o.transport) throw new ControlFailure('none', AI_NO_BROKER_TEXT);
    let line: string;
    try {
      line = await withTimeout(o.transport(encodeControlRequest(request)), timeoutMs, `the halugraph AI service did not answer ${verb} within ${timeoutMs} ms`);
    } catch (e) {
      throw new ControlFailure('unreachable', short((e as Error)?.message ?? String(e)));
    }
    const parsed = parseControlAnswer(verb, line);
    if (parsed.ok) return parsed.answer;
    if (parsed.code === 'malformed') throw new ControlFailure('malformed', short(parsed.error));
    throw new ControlFailure('refused', `${parsed.code}: ${short(parsed.error)}`);
  }

  // ---- sync
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = 0;
  let syncing = false;
  let again = false;
  /** The highest event seq written (or journaled): the next sync's `ackEvents`. */
  let acked = 0;
  /** The failure kind logged last (null after a success): each kind is logged once until the broker answers again. */
  let failing: string | null = null;
  /** The broker's `listening` per user, from the last sync. */
  let listening = new Map<number, boolean>();

  let paused = o.paused === true;

  function requestSync(): void {
    if (closed || paused || debounce || retry) return;
    debounce = setTimeout(() => {
      debounce = null;
      void runSync();
    }, t.debounceMs);
    debounce.unref?.();
  }

  const period = setInterval(() => requestSync(), t.periodMs);
  period.unref?.();
  const unsubscribeAcl = acl.onChange(() => requestSync());

  async function desiredState(): Promise<AiSyncEntry[]> {
    const listed = typeof workspaces.runningEndpoints === 'function' ? workspaces.runningEndpoints() : [];
    const out: AiSyncEntry[] = [];
    const seenUsers = new Set<number>();
    const seenSeqs = new Set<number>();
    for (const e of listed) {
      if (seenUsers.has(e.userId) || seenSeqs.has(e.seq)) continue;
      let p: UserProfile | null;
      try {
        p = await users.get(e.userId);
      } catch (err) {
        log(`ai: the profile of user ${e.userId} could not be read for the halugraph AI sync: ${short((err as Error).message)}`);
        continue;
      }
      if (!p || !LOGIN_RE.test(p.login)) {
        log(`ai: no profile for user ${e.userId} (workspace #${e.seq}): left out of the halugraph AI sync`);
        continue;
      }
      seenUsers.add(e.userId);
      seenSeqs.add(e.seq);
      const decision = acl.decide({ id: p.id, login: p.login, name: p.name, avatarUrl: p.avatarUrl });
      out.push({ userId: e.userId, login: p.login, seq: e.seq, aiKey: aiKeyOf(e.key), budgetMicroUsd: aiBudgetFor(ai, decision) });
    }
    return out;
  }

  async function loginOf(userId: number): Promise<string | null> {
    try {
      return (await users.get(userId))?.login ?? null;
    } catch {
      return null;
    }
  }

  async function writeEvents(events: AiEvent[]): Promise<void> {
    for (const e of events) {
      if (closed) return;
      if (e.seq <= acked) continue;
      const entry = aiAuditEntryOf(e, e.userId === null ? null : await loginOf(e.userId));
      try {
        await audit.write(entry);
      } catch (err) {
        // best effort (spec §13.17 Audit and the journal): the line goes to the journal, and halugraph AI goes on
        log(`ai: the audit log could not be written (${short((err as Error).message)}): ${JSON.stringify(entry)}`);
      }
      if (closed) return;
      acked = Math.max(acked, e.seq);
    }
  }

  async function runSync(): Promise<void> {
    if (closed) return;
    if (syncing) {
      again = true;
      return;
    }
    syncing = true;
    let more = false;
    try {
      const entries = await desiredState();
      const request: ControlRequest = { verb: 'sync', workspaces: entries, ...(acked > 0 ? { ackEvents: acked } : {}) };
      const answer = await call('sync', request, t.syncTimeoutMs);
      if (closed) return;
      listening = new Map(answer.listening.map((l) => [l.userId, l.ok]));
      await writeEvents(answer.events);
      more = answer.events.length >= AI_MAX_EVENTS;
      backoffMs = 0;
      if (failing !== null) log('ai: the halugraph AI service answers again');
      failing = null;
    } catch (e) {
      if (closed) return;
      const f = e instanceof ControlFailure ? e : new ControlFailure('unreachable', short((e as Error)?.message ?? String(e)));
      if (failing !== f.kind) {
        failing = f.kind;
        log(
          f.kind === 'malformed'
            ? `ai: dropped a malformed answer of the halugraph AI service to sync: ${f.message}`
            : f.kind === 'refused'
              ? `ai: the halugraph AI service refused sync (${f.message})`
              : f.kind === 'none'
                ? `ai: ${AI_NO_BROKER_TEXT}`
                : `ai: the halugraph AI service does not answer (${f.message}); retrying`,
        );
      }
      backoffMs = backoffMs === 0 ? t.backoffMinMs : Math.min(t.backoffMaxMs, backoffMs * 2);
      if (!retry) {
        retry = setTimeout(() => {
          retry = null;
          void runSync();
        }, backoffMs);
        retry.unref?.();
      }
    } finally {
      syncing = false;
      if (!closed && (again || more) && !retry) {
        again = false;
        requestSync();
      }
      again = false;
    }
  }

  // ---- /me
  const userCache = new Map<string, { at: number; info: Promise<CloudAiInfo> }>();

  async function infoFor(user: UserProfile, decision: AclDecision): Promise<CloudAiInfo | undefined> {
    if (!ai) return undefined;
    const budget = aiBudgetFor(ai, decision);
    if (budget === 0) return undefined;
    const now = clock.now();
    const key = `${user.id}:${budget}`;
    const hit = userCache.get(key);
    if (hit && now - hit.at < t.userCacheMs) return hit.info;
    for (const [k, v] of userCache) if (now - v.at >= t.userCacheMs) userCache.delete(k);
    const day = utcDay(now);
    const models = (blocked?: UserAnswer['blocked']) => {
      const list = meModels(ai, day, blocked);
      return list ? { models: list } : {};
    };
    const local = (answer?: UserAnswer['local']) => {
      const l = meLocal(ai, budget, answer);
      return l ? { local: l } : {};
    };
    const base = { model: aiDefaultModel(ai, day), budgetMicroUsd: budget, resetsAt: new Date(nextUtcMidnight(now)).toISOString() };
    const info = call('user', { verb: 'user', userId: user.id, budgetMicroUsd: budget }, t.userTimeoutMs).then(
      (a): CloudAiInfo => ({ ...base, ...models(a.blocked), usedMicroUsd: a.usedMicroUsd, ...(a.problem ? { problem: a.problem } : {}), ...(a.lastError ? { lastError: a.lastError } : {}), ...local(a.local) }),
      (): CloudAiInfo => ({ ...base, ...models(), usedMicroUsd: 0, problem: { code: 'off', text: siteRefusalText(names, 'off', AI_OFF_TEXT) }, ...local() }),
    );
    userCache.set(key, { at: now, info });
    return info;
  }

  // ---- the admin page
  type Overview = { answer: OverviewAnswer; rows: Map<number, OverviewAnswer['rows'][number]> } | ControlFailure;
  let overviewCache: { at: number; answer: Promise<Overview> } | null = null;

  /** The broker's overview (cached `overviewCacheMs`, shared by the card and every row), with its rows by user. */
  function overview(): Promise<Overview> {
    const now = clock.now();
    if (overviewCache && now - overviewCache.at < t.overviewCacheMs) return overviewCache.answer;
    const answer = call('overview', { verb: 'overview' }, t.overviewTimeoutMs).then(
      (a): Overview => ({ answer: a, rows: new Map(a.rows.map((r) => [r.userId, r])) }),
      (e: unknown) => (e instanceof ControlFailure ? e : new ControlFailure('unreachable', String(e))),
    );
    overviewCache = { at: now, answer };
    return answer;
  }

  async function adminOverview(): Promise<AdminAiOverview | undefined> {
    if (!ai) return undefined;
    const o = await overview();
    if (o instanceof ControlFailure) {
      return {
        service: 'unreachable',
        on: false,
        reason: say(o.kind === 'none' ? AI_NO_BROKER_TEXT : AI_UNREACHABLE_REASON),
        model: aiDefaultModel(ai, utcDay(clock.now())),
        day: utcDay(clock.now()),
        usedMicroUsd: 0,
        budgetMicroUsd: ai.totalBudgetMicroUsd,
        requests: 0,
        users: 0,
        chargedAsReserved: { requests: 0, microUsd: 0 },
        estimateBelowActual: 0,
      };
    }
    const a = o.answer;
    return {
      service: 'running',
      on: a.state.on,
      ...(a.state.on ? {} : { reason: a.state.reason }),
      model: a.model,
      ...(a.models ? { models: a.models.map((m) => ({ model: m.model, thinking: m.thinking, usedMicroUsd: m.microUsd, requests: m.requests })) } : {}),
      day: a.day,
      usedMicroUsd: a.usedMicroUsd,
      budgetMicroUsd: a.totalBudgetMicroUsd,
      requests: a.requests,
      users: a.users,
      chargedAsReserved: { ...a.chargedAsReserved },
      estimateBelowActual: a.estimateBelowActual,
      ...(a.upstreamProblem ? { upstreamProblem: { ...a.upstreamProblem } } : {}),
    };
  }

  async function adminRow(userId: number, decision: AclDecision): Promise<AdminAiRow | undefined> {
    if (!ai) return undefined;
    const budget = aiBudgetFor(ai, decision);
    const o = await overview();
    const row = o instanceof ControlFailure ? undefined : o.rows.get(userId);
    const used = row?.usedMicroUsd ?? 0;
    const requests = row?.requests ?? 0;
    if (budget === 0 && used === 0 && requests === 0) return undefined;
    const out: AdminAiRow = { usedMicroUsd: used, budgetMicroUsd: budget, requests };
    const runs = typeof workspaces.runningEndpoints === 'function' && workspaces.runningEndpoints().some((e) => e.userId === userId);
    if (runs) out.listening = row?.listening ?? listening.get(userId) ?? false;
    return out;
  }

  return {
    requestSync,
    infoFor,
    adminOverview,
    adminRow,
    startOptions: () => aiStartOptionsFor(ai, clock.now()),
    resume() {
      if (!paused) return;
      paused = false;
      requestSync();
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(period);
      if (debounce) clearTimeout(debounce);
      if (retry) clearTimeout(retry);
      debounce = null;
      retry = null;
      unsubscribeAcl();
      userCache.clear();
      overviewCache = null;
    },
  };
}

/** `p`, or a rejection with `message` after `ms` (an unref'd timer). */
function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref?.();
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/**
 * The control socket as a transport: one connection per call — the line and its line end out, one answer line back
 * (≤ 4 MiB, else rejected), then the connection is closed. Rejects when there is no socket, nothing answers within
 * `timeoutMs` (default 5 s), or the broker ends without a whole line.
 */
export function socketTransport(socketPath: string, timeoutMs = 5_000): AiTransport {
  return (line) =>
    new Promise<string>((resolve, reject) => {
      const sock = net.createConnection({ path: socketPath });
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      const finish = (err: Error | null, answer?: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        sock.destroy();
        if (err) reject(err);
        else resolve(answer!);
      };
      const timer = setTimeout(() => finish(new Error(`the halugraph AI service did not answer on ${socketPath} within ${timeoutMs} ms`)), timeoutMs);
      timer.unref?.();
      sock.on('connect', () => sock.write(`${line}\n`));
      sock.on('data', (c: Buffer) => {
        const nl = c.indexOf(0x0a);
        const part = nl >= 0 ? c.subarray(0, nl) : c;
        size += part.length;
        if (size > AI_CONTROL_MAX_ANSWER_BYTES) return finish(new Error('the halugraph AI service answered more than 4 MiB'));
        chunks.push(part);
        if (nl >= 0) finish(null, Buffer.concat(chunks).toString('utf8'));
      });
      sock.on('end', () => finish(new Error('the halugraph AI service ended the connection without a whole answer line')));
      sock.on('close', () => finish(new Error('the halugraph AI service closed the connection without a whole answer line')));
      sock.on('error', (e) => finish(new Error(`the halugraph AI service is not reachable on ${socketPath}: ${e.message}`)));
    });
}
