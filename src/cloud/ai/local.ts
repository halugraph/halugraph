/**
 * The local model's route of the broker (spec §13.17 The local model): one model on a computer of the operator's, reached through a unix socket
 * that a tunnel holds open. `broker.ts` hands over a request for exactly `AI_LOCAL_PATH` after the checks both routes share.
 *
 * `handle`: the workspace's key, JSON, who may use it, the state, room (before the body), the body (`chatBody.ts` checks it and builds the one
 * that is sent), a turn, the forward. Room, turns, the byte limiter, the refusal log and the state live here and nowhere else: nothing of
 * Gemini's is read or written, no reservation, no usage, no audit event.
 *
 * **The answer's bytes are passed on without being read.** That is right only for a model without a bill: do not put a paid one behind it. One
 * exception: an answer that only the end of the connection ends must end with `data: [DONE]`, or it counts as cut.
 *
 * **Turns**: at most two requests run at the model server. A free turn goes first to a user who has none running. When one user has both and
 * another has waited `fairMs`, the newer of the two is ended. The model server's own queue could not do that: to it, everybody is one client.
 *
 * **The state**: `GET /ready` every 30 s, and at once after a connection that failed. Only a probe sets it, so neither one broken connection nor a
 * client that goes away turns the model off for everybody; a probe without an answer in time is asked again before it counts. `state()` and `userAnswer` give the last known one and never wait.
 */
import http from 'node:http';
import { AI_LOCAL_MAX_OUTPUT_TOKENS, aiLocalModelId, RETRIED_TAIL } from '../../shared/halugraphAi';
import { aiLocalFor } from '../aiAccess';
import { aiKeyMatches, aiLocalMarker } from '../aiKey';
import { createRateLimiter } from '../auth/rateLimit';
import type { AiConfig, AiLocalConfig, Clock } from '../contracts';
import { AI_CHAT_LIMITS, checkChatBody, encodeChatBody } from './chatBody';
import type { AiLocalState, UserAnswer } from './protocol';
import { AI_BROKER_TEXTS, createRefusalLog, ERROR_BODY_MAX, JSON_TYPE_RE, readBody, readSome, type Answer, type RefusalLog } from './requestParts';

/** The broker's end of the tunnel. Only `runAiBroker` gives it to a broker; tests give their own. */
export const AI_LOCAL_SOCKET = '/run/halugraph-local/llm.sock';
/** Requests of one user, and of all, that have a slot: running, waiting for a turn or sending their body. */
export const AI_LOCAL_SLOTS = Object.freeze({ user: 2, total: 4 });
/** Requests at the model server at once: what it computes at once. */
export const AI_LOCAL_TURNS = 2;

export interface AiLocalTimeouts {
  /** The body's deadline: this + 1 s per 8 MiB (10 s). */
  bodyBaseMs: number;
  /** For a turn, counted from the request's start (4 min: OpenCode gives up on an answer without headers after 5). */
  waitMs: number;
  /** A user without a turn waits this long before another's second request is ended for it (30 s). */
  fairMs: number;
  /** To connect (5 s). */
  connectMs: number;
  /** To send the body, and again from then to the headers (60 s). */
  headersMs: number;
  /** Between two chunks (300 s; the server sends a comment every 15 s while it reads a long prompt). */
  chunkMs: number;
  /** The whole answer, counted from when the body was sent (30 min). */
  totalMs: number;
  /** A client that does not read (30 s). */
  backpressureMs: number;
  /** Between two probes (30 s), and for one to be answered (5 s, twice in a row). */
  readyEveryMs: number;
  readyMs: number;
}
export const AI_LOCAL_TIMEOUTS: Readonly<AiLocalTimeouts> = Object.freeze({
  bodyBaseMs: 10_000,
  waitMs: 240_000,
  fairMs: 30_000,
  connectMs: 5_000,
  headersMs: 60_000,
  chunkMs: 300_000,
  totalMs: 30 * 60_000,
  backpressureMs: 30_000,
  readyEveryMs: 30_000,
  readyMs: 5_000,
});
const MIB = 1024 * 1024;
/** After the first 64 KiB of a body its pieces must have this size on average: each costs time, however small it is. */
const PIECE_BYTES = 64;
const PIECES_FREE_BYTES = 64 * 1024;
/** How an OpenAI stream ends; looked for in the last bytes of an answer. */
const DONE_RE = /data: ?\[DONE\]\s*$/;
const TAIL_BYTES = 32;

/** The refusals that name the model. The others are the broker's and `chatBody.ts`'s own. */
export function aiLocalTexts(name: string) {
  return {
    off: `${name} cannot be reached right now: the computer it runs on may be off. Wait until it is back, or start a Gemini model in the Agent panel.`,
    notAllowed: `${name} is not available to your account.`,
    busy: `${name} is busy. ${RETRIED_TAIL}.`,
    upstreamBusy: `${name} is not answering right now. ${RETRIED_TAIL}.`,
    invalid: `${name} did not accept this request.`,
    tooLong: `This session is longer than ${name} takes.`,
    tooBig: `This request is bigger than the ${AI_CHAT_LIMITS.bytes / MIB} MiB ${name} takes.`,
  };
}

/** What this route needs of the broker's request. */
export interface LocalRequest {
  userId: number;
  login: string;
  seq: number;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  t0: number;
  /** Ends the request now; replaced while it is forwarded. */
  kill(why: string): void;
}

export interface AiLocal {
  handle(ctx: LocalRequest, who: { aiKey: string; budgetMicroUsd: number }, expectContinue: boolean, refuse: (a: Answer) => void): Promise<void>;
  /** The last known state; `starting` before the first probe has answered. */
  state(): AiLocalState;
  userAnswer(userId: number): NonNullable<UserAnswer['local']>;
  refusals: RefusalLog;
  close(): void;
}

interface Waiter {
  userId: number;
  end(r: 'turn' | 'timeout' | 'gone'): void;
}
/** The body to send; let go once it is written. */
interface Job {
  bytes: Buffer | null;
  received: number;
  dropped: string[];
}

export function createAiLocal(o: { ai: AiConfig; local: AiLocalConfig; socket: string; salt: Uint8Array; clock: Clock; log: (line: string) => void; version: string; timeouts?: Partial<AiLocalTimeouts> }): AiLocal {
  const { local, log } = o;
  const t: AiLocalTimeouts = { ...AI_LOCAL_TIMEOUTS, ...o.timeouts };
  const texts = aiLocalTexts(local.name);
  const refusals = createRefusalLog({ clock: o.clock, log, route: 'local' });
  const limiter = createRateLimiter(o.clock);
  const busy = (retryAfter: number, close = false): Answer => ({ status: 503, code: 'busy', message: texts.busy, retryAfter, close });

  // ---- the state ----

  let known: AiLocalState | null = null;
  let probing = false;
  let probeAgain = false;
  let closed = false;
  let probe: http.ClientRequest | null = null;

  const askReady = () =>
    new Promise<AiLocalState | 'silent'>((resolve) => {
      const timer = setTimeout(() => {
        resolve('silent');
        probe?.destroy();
      }, t.readyMs);
      timer.unref?.();
      const done = (s: AiLocalState) => {
        clearTimeout(timer);
        resolve(s);
      };
      probe = http.request({ socketPath: o.socket, path: '/ready', agent: false, headers: { connection: 'close' } }, (res) => {
        res.on('error', () => undefined);
        void readSome(res, 4096, t.readyMs).then((text) => done(res.statusCode === 200 && isReady(text) ? 'ready' : 'starting'));
      });
      probe.on('error', () => done('off'));
      probe.end();
    });
  /** Asks now; a call during a probe makes it ask once more, because that answer may be older than what the caller saw. */
  async function check(): Promise<void> {
    if (probing) {
      probeAgain = true;
      return;
    }
    probing = true;
    do {
      probeAgain = false;
      let s = await askReady();
      // one slow answer (the tunnel may be full of an upload) must not turn it off for everybody
      if (s === 'silent' && !closed) s = await askReady();
      if (s === 'silent') s = 'off';
      if (!closed && s !== known) {
        known = s;
        log(`ai: local model ${local.model}: ${s}`);
      }
    } while (probeAgain && !closed);
    probing = false;
  }
  const timer = setInterval(() => void check(), t.readyEveryMs);
  timer.unref?.();
  void check();

  const stateRefusal = (close: boolean): Answer | null => (known === 'off' ? { status: 403, code: 'off', message: texts.off, close } : known === 'starting' ? busy(15, close) : null);

  // ---- room and turns ----

  const slots = new Map<number, number>();
  const turns = new Map<number, number>();
  /** The requests that have a turn, the oldest first. */
  const running: LocalRequest[] = [];
  const waiting: Waiter[] = [];
  const add = (m: Map<number, number>, userId: number, n: 1 | -1) => {
    const v = (m.get(userId) ?? 0) + n;
    if (v > 0) m.set(userId, v);
    else m.delete(userId);
  };
  const total = (m: Map<number, number>) => [...m.values()].reduce((a, b) => a + b, 0);

  function giveTurns(): void {
    while (waiting.length > 0 && total(turns) < AI_LOCAL_TURNS) {
      const [w] = waiting.splice(Math.max(0, waiting.findIndex((x) => !turns.has(x.userId))), 1);
      add(turns, w.userId, 1);
      w.end('turn');
    }
  }
  /** Ends the newer request of a user who has more than one turn. */
  function makeWay(): void {
    running.findLast((x) => (turns.get(x.userId) ?? 0) > 1)?.kill('gave-way');
  }
  function takeTurn(ctx: LocalRequest): Promise<'turn' | 'timeout' | 'gone'> {
    return new Promise((resolve) => {
      const leave = (r: 'timeout' | 'gone') => {
        const i = waiting.indexOf(w);
        if (i < 0) return;
        waiting.splice(i, 1);
        w.end(r);
      };
      const gone = () => leave('gone');
      const late = setTimeout(() => leave('timeout'), t.waitMs - (performance.now() - ctx.t0));
      late.unref?.();
      // once is enough: from now on no second turn goes to anybody while this user has none
      const fair = setTimeout(() => {
        if (!turns.has(ctx.userId)) makeWay();
      }, t.fairMs);
      fair.unref?.();
      const w: Waiter = {
        userId: ctx.userId,
        end(r) {
          clearTimeout(late);
          clearTimeout(fair);
          stopWatching();
          resolve(r);
        },
      };
      const stopWatching = onGone(ctx, gone);
      waiting.push(w);
      giveTurns();
    });
  }

  // ---- one request ----

  /** The client went away. A response that waits behind another on its connection does not tell; the connection does. */
  const isGone = (ctx: LocalRequest) => ctx.res.destroyed || ctx.req.socket.destroyed;
  function onGone(ctx: LocalRequest, gone: () => void): () => void {
    const { socket } = ctx.req;
    ctx.res.on('close', gone);
    socket.on('close', gone);
    return () => {
      ctx.res.off('close', gone);
      socket.off('close', gone);
    };
  }

  async function handle(ctx: LocalRequest, who: { aiKey: string; budgetMicroUsd: number }, expectContinue: boolean, refuse: (a: Answer) => void): Promise<void> {
    const { req, userId } = ctx;
    const key = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? '')?.[1];
    if (!aiKeyMatches(who.aiKey, key)) return refuse({ status: 403, code: 'key', close: true });
    if (!JSON_TYPE_RE.test(req.headers['content-type'] ?? '')) return refuse({ status: 400, code: 'request', message: AI_BROKER_TEXTS.contentType, close: true });
    if (!aiLocalFor(o.ai, who.budgetMicroUsd)) return refuse({ status: 403, code: 'not-allowed', message: texts.notAllowed, close: true });
    const no = stateRefusal(true);
    if (no) return refuse(no);
    const length = req.headers['content-length'] === undefined ? null : Number(req.headers['content-length']);
    if (length !== null && !(length <= AI_CHAT_LIMITS.bytes)) return refuse({ status: 413, code: 'too-big', message: texts.tooBig, close: true });
    if ((slots.get(userId) ?? 0) >= AI_LOCAL_SLOTS.user || total(slots) >= AI_LOCAL_SLOTS.total) return refuse(busy(10, true));
    const expected = length ?? AI_CHAT_LIMITS.bytes;
    const rate = limiter.take('ai-bytes', String(userId), expected / MIB);
    if (!rate.ok) return refuse(busy(Math.min(30, rate.retryAfterSec), true));
    add(slots, userId, 1);
    try {
      if (expectContinue) ctx.res.writeContinue();
      const job = await receive(ctx, length, expected, refuse);
      if (!job || isGone(ctx)) return;
      const turn = await takeTurn(ctx);
      if (turn === 'timeout') return refuse(busy(15));
      if (turn === 'gone') return;
      running.push(ctx);
      try {
        if (isGone(ctx)) return;
        const now = stateRefusal(false);
        if (now) return refuse(now);
        await forward(ctx, job, refuse);
      } finally {
        running.splice(running.indexOf(ctx), 1);
        add(turns, userId, -1);
        giveTurns();
      }
    } finally {
      add(slots, userId, -1);
    }
  }

  /** The body read, checked and built anew; null when it was refused or the client went away. */
  async function receive(ctx: LocalRequest, length: number | null, expected: number, refuse: (a: Answer) => void): Promise<Job | null> {
    const deadline = t.bodyBaseMs + (expected * 1000) / (8 * MIB) - (performance.now() - ctx.t0);
    let pieces = 0;
    let bytes = 0;
    const inPieces = (n: number) => {
      pieces++;
      bytes += n;
      return bytes <= PIECES_FREE_BYTES || bytes >= pieces * PIECE_BYTES;
    };
    const got = await readBody(ctx.req, length, AI_CHAT_LIMITS.bytes, deadline, inPieces);
    if (!got.ok) {
      if (got.why === 'too-big') refuse({ status: 413, code: 'too-big', message: texts.tooBig, close: true });
      else if (got.why === 'slow') refuse({ status: 408, code: 'busy', message: texts.busy, close: true });
      else if (got.why === 'busy') refuse({ status: 400, code: 'request', message: AI_BROKER_TEXTS.pieces, close: true });
      return null;
    }
    const received = got.raw.length;
    const checked = checkChatBody(got.raw, { modelId: aiLocalModelId(local.model), servedModel: local.model, maxOutputTokens: AI_LOCAL_MAX_OUTPUT_TOKENS, marker: aiLocalMarker(o.salt, ctx.userId) });
    // the raw body goes before the second copy is made
    (got as { raw: Buffer | null }).raw = null;
    if (!checked.ok) {
      refuse({ status: { request: 400, model: 404, 'too-big': 413 }[checked.code], code: checked.code, message: checked.message });
      return null;
    }
    return { bytes: encodeChatBody(checked.body), received, dropped: checked.dropped };
  }

  async function forward(ctx: LocalRequest, job: Job, refuse: (a: Answer) => void): Promise<void> {
    const { res } = ctx;
    let why: string | null = null;
    let upstream: http.ClientRequest | null = null;
    let sentAt: number | null = null;
    let connected = false;
    let phase: NodeJS.Timeout | undefined;
    let whole: NodeJS.Timeout | undefined;
    let answered: Answer | null = null;
    let status = 0;
    let server = 0;
    let bytesOut = 0;
    const end = (w: string) => {
      why ??= w;
      upstream?.destroy();
    };
    const within = (ms: number) => {
      clearTimeout(phase);
      phase = setTimeout(() => end('timeout'), ms);
      phase.unref?.();
    };
    const answer = (a: Answer) => {
      answered = a;
      status = a.status;
      refuse(a);
    };
    const onClientClose = () => {
      if (!res.writableFinished) end('client-closed');
    };
    /** The body is sent, or the answer has begun before that. */
    const begun = () => {
      if (sentAt !== null) return;
      sentAt = performance.now();
      whole = setTimeout(() => end('timeout'), t.totalMs);
      whole.unref?.();
    };
    ctx.kill = end;
    const stopWatching = onGone(ctx, onClientClose);
    try {
      const up = await new Promise<http.IncomingMessage | null>((resolve) => {
        const q = http.request({
          socketPath: o.socket,
          method: 'POST',
          path: '/v1/chat/completions',
          agent: false,
          headers: { 'content-type': 'application/json', 'content-length': job.bytes!.length, 'user-agent': `halugraph-ai/${o.version}`, connection: 'close' },
        });
        upstream = q;
        within(t.connectMs);
        q.on('socket', (s) => {
          const onConnect = () => {
            connected = true;
            within(t.headersMs);
          };
          if (s.connecting) s.once('connect', onConnect);
          else onConnect();
        });
        let headers = false;
        q.on('finish', () => {
          job.bytes = null;
          begun();
          if (!headers) within(t.headersMs);
        });
        q.on('response', (r) => {
          headers = true;
          clearTimeout(phase);
          begun();
          resolve(r);
        });
        q.on('error', () => resolve(null));
        q.on('close', () => resolve(null));
        q.end(job.bytes);
      });
      if (!up) {
        if (why === 'gave-way') return answer(busy(15));
        if (why === null || (why === 'timeout' && !connected)) {
          void check();
          return answer(busy(15));
        }
        if (why === 'timeout') return answer({ status: 503, code: 'upstream-busy', message: texts.upstreamBusy });
        res.destroy();
        return;
      }
      up.on('error', () => undefined);
      server = up.statusCode ?? 0;
      if (server < 200 || server > 299) {
        const text = await readSome(up, ERROR_BODY_MAX, t.headersMs);
        if (why === null || why === 'timeout' || why === 'gave-way') return answer(refusalOf(server, text));
        res.destroy();
        return;
      }
      status = 200;
      const cut = await relay(res, up, end, (n) => (bytesOut += n));
      if (cut) {
        why ??= 'cut';
        // the client must not take a cut answer for a whole one
        res.destroy();
      } else refusals.succeeded(ctx.userId);
    } finally {
      clearTimeout(phase);
      clearTimeout(whole);
      stopWatching();
      // an answer may end before its request was read
      (upstream as http.ClientRequest | null)?.destroy();
      const code = (answered as Answer | null)?.code;
      const s = sentAt === null ? 0 : (performance.now() - sentAt) / 1000;
      log(
        `ai: ${ctx.login} #${ctx.seq} local → ${status || '-'}${code ? ` ${code}` : ''}${code && server ? ` (server ${server})` : ''} ${job.received} ${bytesOut} ${s.toFixed(1)} s${why ? ` ${why}` : ''}${job.dropped.length ? ` dropped: ${job.dropped.join(',')}` : ''}`,
      );
    }
  }

  /** The bytes as they come, under our own headers; true when the answer broke off. */
  function relay(res: http.ServerResponse, up: http.IncomingMessage, end: (why: string) => void, count: (n: number) => void): Promise<boolean> {
    return new Promise((resolve) => {
      let silent: NodeJS.Timeout | undefined;
      let unread: NodeJS.Timeout | undefined;
      const arm = () => {
        clearTimeout(silent);
        silent = setTimeout(() => end('timeout'), t.chunkMs);
        silent.unref?.();
      };
      // without a length or chunks, HTTP cannot tell a cut answer from a whole one
      const framed = up.headers['content-length'] !== undefined || up.headers['transfer-encoding'] !== undefined;
      let tail = Buffer.alloc(0);
      const done = (cut: boolean) => {
        clearTimeout(silent);
        clearTimeout(unread);
        resolve(cut);
      };
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.flushHeaders();
      arm();
      up.on('data', (c: Buffer) => {
        arm();
        if (!framed) tail = Buffer.concat([tail, c.subarray(-TAIL_BYTES)]).subarray(-TAIL_BYTES);
        if (res.destroyed) return;
        count(c.length);
        if (res.write(c)) return;
        up.pause();
        unread ??= setTimeout(() => end('backpressure'), t.backpressureMs);
        unread.unref?.();
      });
      res.on('drain', () => {
        clearTimeout(unread);
        unread = undefined;
        up.resume();
      });
      up.on('end', () => {
        if (!framed && !DONE_RE.test(tail.toString('latin1'))) return done(true);
        res.end();
        done(false);
      });
      // only a close without an end is left for this
      up.on('close', () => done(true));
    });
  }

  function refusalOf(status: number, text: string): Answer {
    if (status === 413 || status === 507 || (status === 400 && errorCode(text) === 'context_length_exceeded')) return { status: 413, code: 'too-big', message: texts.tooLong };
    if (status === 429 || status === 503) return busy(15);
    if (status >= 500) return { status: 503, code: 'upstream-busy', message: texts.upstreamBusy };
    return { status: 400, code: 'upstream-invalid', message: texts.invalid };
  }

  return {
    handle,
    state: () => known ?? 'starting',
    userAnswer(userId) {
      const lastError = refusals.lastErrorOf(userId);
      return { state: known ?? 'starting', ...(lastError ? { lastError } : {}) };
    },
    refusals,
    close() {
      closed = true;
      clearInterval(timer);
      probe?.destroy();
    },
  };
}

function parsed(text: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
const isReady = (text: string) => parsed(text).status === 'ready';
const errorCode = (text: string) => (parsed(text).error as { code?: unknown } | null | undefined)?.code;
