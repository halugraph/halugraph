/**
 * The HTTP proxy from the gateway to a workspace's supervisor (spec §13.6), hand-rolled on node:http. Answers from a
 * workspace are untrusted: the caller's `judge` applies the response policy (policy.ts) before a single byte reaches
 * the browser.
 *
 *   - streams both ways, never buffers a body (pipe with backpressure);
 *   - limits: connect 5 s; once the workspace starts answering, its headers must be complete within 60 s and be at
 *     most 16 KiB; no answer 95 s after the request body arrived → 504 JSON (Cloudflare cuts at 100 s); an answer body
 *     silent for 120 s is cut; a workspace that breaks a limit gets 502 for that request only;
 *   - per user one keep-alive `http.Agent`: at most 128 upstream connections, idle ones close after 120 s;
 *   - a client that goes away aborts the upstream request;
 *   - `bodyLimitProblem`: the size limit is checked on Content-Length before any byte is forwarded (a body without
 *     one → 411).
 */
import http, { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

export interface ProxyLimits {
  connectTimeoutMs: number;
  /** From the first byte of the answer to its complete headers. */
  headersTimeoutMs: number;
  /** From the end of the request body to the answer's headers. */
  answerTimeoutMs: number;
  /** An answer body that sends nothing for this long is cut. */
  bodyIdleTimeoutMs: number;
  maxResponseHeaderBytes: number;
}

export const DEFAULT_PROXY_LIMITS: ProxyLimits = {
  connectTimeoutMs: 5_000,
  headersTimeoutMs: 60_000,
  answerTimeoutMs: 95_000,
  bodyIdleTimeoutMs: 120_000,
  maxResponseHeaderBytes: 16 * 1024,
};

/** Upstream connections per user (spec §13.6). */
export const MAX_UPSTREAM_SOCKETS = 128;
export const UPSTREAM_IDLE_MS = 120_000;

/** One keep-alive agent per user; `close()` destroys every socket. */
export class UpstreamPool {
  private readonly agents = new Map<number, http.Agent>();
  constructor(private readonly o: { maxSockets?: number; idleMs?: number } = {}) {}

  agentFor(userId: number): http.Agent {
    let a = this.agents.get(userId);
    if (!a) {
      const max = this.o.maxSockets ?? MAX_UPSTREAM_SOCKETS;
      a = new http.Agent({ keepAlive: true, maxSockets: max, maxTotalSockets: max, maxFreeSockets: 16, timeout: this.o.idleMs ?? UPSTREAM_IDLE_MS, scheduling: 'lifo' });
      this.agents.set(userId, a);
    }
    return a;
  }

  /** Sockets in use or idle for `userId` (tests, admin display). */
  socketCount(userId: number): number {
    const a = this.agents.get(userId);
    if (!a) return 0;
    let n = 0;
    for (const list of Object.values(a.sockets)) n += list?.length ?? 0;
    for (const list of Object.values(a.freeSockets)) n += list?.length ?? 0;
    return n;
  }

  /** Forget a user's sockets (workspace stopped). */
  drop(userId: number): void {
    this.agents.get(userId)?.destroy();
    this.agents.delete(userId);
  }

  close(): void {
    for (const a of this.agents.values()) a.destroy();
    this.agents.clear();
  }
}

/** Why a request body may not be forwarded: no Content-Length with a body (411), or over `maxBytes` (413). */
export function bodyLimitProblem(req: Pick<IncomingMessage, 'headers' | 'method'>, maxBytes: number): { status: 411 | 413; error: string; hint?: string } | null {
  const te = req.headers['transfer-encoding'];
  const cl = req.headers['content-length'];
  if (te !== undefined) return { status: 411, error: 'a request body needs a Content-Length' };
  if (cl === undefined) return null;
  const n = Number(cl);
  if (!/^\d+$/.test(cl) || !Number.isSafeInteger(n)) return { status: 411, error: 'invalid Content-Length' };
  if (n > maxBytes) {
    const mb = Math.round((maxBytes / (1024 * 1024)) * 10) / 10;
    return { status: 413, error: `the request body is too large (at most ${mb} MB)` };
  }
  return null;
}

export type Judgement = { ok: true; status: number; headers: OutgoingHttpHeaders } | { ok: false; reason: string };

export interface ProxyHttpOptions {
  req: IncomingMessage;
  res: ServerResponse;
  host: string;
  port: number;
  /** Path + query on the upstream (already checked by `proxyPathProblem`). */
  path: string;
  /** Request headers for the upstream (allowlisted, with the workspace key and Host). */
  headers: Record<string, string>;
  agent: http.Agent;
  limits?: Partial<ProxyLimits>;
  /** Apply the response policy to the upstream's status and headers. */
  judge(upstream: IncomingMessage): Judgement;
  /** Answer the browser with an error (nothing was sent yet). */
  fail(status: number, error: string): void;
  log?: (line: string) => void;
}

export type ProxyOutcome = 'ok' | 'client-gone' | 'connect-failed' | 'timeout' | 'invalid' | 'upstream-error';

/** Forward one request (see the module header). Resolves when the exchange is over. */
export function proxyHttp(o: ProxyHttpOptions): Promise<ProxyOutcome> {
  const limits = { ...DEFAULT_PROXY_LIMITS, ...o.limits };
  return new Promise<ProxyOutcome>((resolve) => {
    let settled = false;
    let answered = false;
    const timers = new Set<NodeJS.Timeout>();
    const timer = (ms: number, fn: () => void) => {
      const t = setTimeout(() => {
        timers.delete(t);
        fn();
      }, ms);
      timers.add(t);
      return t;
    };
    const clearTimers = () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
    };
    const finish = (outcome: ProxyOutcome) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(outcome);
    };
    const failOnce = (status: number, error: string, outcome: ProxyOutcome) => {
      if (answered) {
        o.res.destroy();
      } else {
        answered = true;
        if (!o.res.headersSent && !o.res.destroyed) o.fail(status, error);
      }
      up.destroy();
      finish(outcome);
    };

    const up = http.request({
      host: o.host,
      port: o.port,
      method: o.req.method,
      path: o.path,
      headers: o.headers,
      agent: o.agent,
      maxHeaderSize: limits.maxResponseHeaderBytes,
      setHost: false,
    });

    // the client went away: abort the upstream request
    o.res.on('close', () => {
      if (!o.res.writableFinished) {
        up.destroy();
        finish('client-gone');
      }
    });

    up.on('socket', (socket: Socket) => {
      if (socket.connecting) {
        const t = timer(limits.connectTimeoutMs, () => failOnce(502, 'could not reach your workspace in time', 'connect-failed'));
        socket.once('connect', () => {
          clearTimeout(t);
          timers.delete(t);
        });
      }
      // the first byte of the answer starts the headers clock
      const onData = () => {
        if (!answered) timer(limits.headersTimeoutMs, () => failOnce(502, 'your workspace sent an incomplete answer', 'timeout'));
      };
      socket.once('data', onData);
      up.once('response', () => socket.removeListener('data', onData));
      up.once('close', () => socket.removeListener('data', onData));
    });

    up.on('error', (e: NodeJS.ErrnoException) => {
      if (settled) return;
      const code = e.code ?? '';
      if (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'ETIMEDOUT') {
        failOnce(502, 'could not reach your workspace', 'connect-failed');
      } else if (code.startsWith('HPE_')) {
        failOnce(502, 'the workspace sent an invalid answer', 'invalid');
      } else {
        failOnce(502, 'the connection to your workspace failed', 'upstream-error');
      }
    });

    up.on('response', (upRes) => {
      clearTimers();
      if (settled) {
        upRes.destroy();
        return;
      }
      const verdict = o.judge(upRes);
      if (!verdict.ok) {
        o.log?.(`proxy: refused an answer from the workspace (${verdict.reason})`);
        upRes.destroy();
        failOnce(502, 'the workspace sent an invalid answer', 'invalid');
        return;
      }
      answered = true;
      o.res.writeHead(verdict.status, verdict.headers);
      up.setTimeout(limits.bodyIdleTimeoutMs, () => {
        upRes.destroy();
        o.res.destroy();
        finish('timeout');
      });
      upRes.on('error', () => {
        o.res.destroy();
        finish('upstream-error');
      });
      upRes.on('aborted', () => {
        o.res.destroy();
        finish('upstream-error');
      });
      upRes.pipe(o.res);
      o.res.on('finish', () => finish('ok'));
    });

    // the body: streamed with backpressure; the answer clock starts when it has fully arrived
    const startAnswerClock = () => {
      if (!answered && !settled) timer(limits.answerTimeoutMs, () => failOnce(504, 'your workspace did not answer in time', 'timeout'));
    };
    if (o.req.readableEnded) {
      up.end();
      startAnswerClock();
    } else {
      o.req.on('end', startAnswerClock);
      o.req.pipe(up);
    }
  });
}
