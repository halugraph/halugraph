/**
 * A fake model server for the local model's tests (spec §13.11, §13.17 The local model): one HTTP server on a **unix socket** that
 * answers as the real one was seen to. No test ever reaches a real model server.
 *
 * * `GET /ready` → `ready`: `'ready'` (200 `{status, model}`), `'loading'` (503) or `'hang'` (no answer). `readyRequests` counts them.
 * * `POST /v1/chat/completions` → what `respond` says for this body, else the next `script` reply, else `defaultReply`, else an answer of three chunks:
 *   - an answer `{chunks, toolCalls, heartbeats, delayMs, hold, cutAfter, errorEvent}`: the headers and a role chunk at once, `heartbeats` comment
 *     lines (`: ping`), the chunks, the tool calls, the finish reason, a usage chunk with the server-wide cache counters, `[DONE]`. `hold` stops after the role chunk until
 *     `release()`; `cutAfter: n` breaks the connection after n chunks; `errorEvent` ends with an error event instead of the usage;
 *     `unframed` sends no length and no chunked encoding, so only the end of the connection ends the answer;
 *   - an error `{status, error}` in its JSON (ready-made: `contextError400`, `loading503`, `queueFull429`), `{hang: true}` (no headers),
 *     `{drop: true}` (the connection closed before the headers).
 * * `requests`: each with `headers`, `raw`, `body`, the bytes `sent`, `ended`, `aborted`. `keepBodies: false` keeps no body (memory tests).
 *   `running` and `maxRunning` count the answers in progress.
 * * `power(false)` ends everything and removes the socket: a computer that is off; `power(true)` turns it on again, with its `requests` and
 *   script. `close()` is `power(false)` for good.
 *
 * Test-only: never imported by product code.
 */
import fsp from 'node:fs/promises';
import http, { type ServerResponse } from 'node:http';

export interface FakeLocalAnswer {
  chunks?: string[];
  /** Function calls after the chunks (with calls, `chunks` defaults to none). */
  toolCalls?: { id: string; name: string; args: object }[];
  heartbeats?: number;
  /** Pause before each heartbeat and chunk. */
  delayMs?: number;
  hold?: boolean;
  cutAfter?: number;
  errorEvent?: string;
  unframed?: boolean;
}
export interface FakeLocalError {
  status: number;
  error: { message: string; type: string; code?: string };
  headers?: Record<string, string>;
}
export type FakeLocalReply = FakeLocalAnswer | FakeLocalError | { hang: true } | { drop: true };

export interface FakeLocalRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  raw: Buffer;
  body: Record<string, unknown>;
  bodyBytes: number;
  /** The answer's bytes as written. */
  sent: string;
  ended: boolean;
  /** The connection closed before the answer ended. */
  aborted: boolean;
}

export interface FakeLocalModel {
  socket: string;
  requests: FakeLocalRequest[];
  ready: 'ready' | 'loading' | 'hang';
  readonly readyRequests: number;
  readonly running: number;
  readonly maxRunning: number;
  script(next: FakeLocalReply | FakeLocalReply[]): void;
  /** Decides by the body, before the script is looked at; null: the script. */
  respond: ((body: Record<string, unknown>) => FakeLocalReply | null) | null;
  /** Lets every held answer go on; `n`: only the first n, in the order they came. */
  release(n?: number): void;
  power(on: boolean): Promise<void>;
  close(): Promise<void>;
}

export const contextError400 = (): FakeLocalError => ({
  status: 400,
  error: { message: 'prompt exceeds the 524288-token context; shorten it', type: 'invalid_request_error', code: 'context_length_exceeded' },
});
export const loading503 = (): FakeLocalError => ({ status: 503, error: { message: 'the model is loading', type: 'server_error', code: 'loading' } });
export const queueFull429 = (): FakeLocalError => ({ status: 429, error: { message: 'too many pending requests', type: 'rate_limit_error' } });

/** What it answers unless told otherwise. */
export const FAKE_LOCAL_CHUNKS: readonly string[] = ['Hello from the fake local model.', ' This is not a model:', ' no model was asked.'];

export async function startFakeLocalModel(o: { socket: string; model?: string; defaultReply?: FakeLocalReply; keepBodies?: boolean }): Promise<FakeLocalModel> {
  const model = o.model ?? 'test-35b';
  const requests: FakeLocalRequest[] = [];
  const queue: FakeLocalReply[] = [];
  const held: (() => void)[] = [];
  const timers = new Set<NodeJS.Timeout>();
  let running = 0;
  let maxRunning = 0;
  let readyRequests = 0;

  const json = (res: ServerResponse, status: number, body: object, headers: Record<string, string> = {}) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), 'x-fake-local': '1', ...headers });
    res.end(text);
  };
  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, ms);
      timers.add(timer);
    });

  async function answer(rec: FakeLocalRequest, res: ServerResponse, r: FakeLocalAnswer): Promise<void> {
    const put = async (text: string) => {
      if (res.destroyed) return;
      rec.sent += text;
      if (!res.write(text)) await new Promise<void>((resolve) => { res.once('drain', resolve); res.once('close', resolve); });
    };
    const event = (delta: object, finish: string | null = null) => put(`data: ${JSON.stringify({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (r.unframed) res.removeHeader('transfer-encoding');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-fake-local': '1', 'set-cookie': 'a=b' });
    await event({ role: 'assistant' });
    if (r.hold) await new Promise<void>((resolve) => { held.push(resolve); res.once('close', resolve); });
    for (let i = 0; i < (r.heartbeats ?? 0) && !res.destroyed; i++) {
      if (r.delayMs) await pause(r.delayMs);
      await put(': ping\n\n');
    }
    const chunks = r.chunks ?? (r.toolCalls ? [] : FAKE_LOCAL_CHUNKS);
    for (let i = 0; i <= chunks.length && !res.destroyed; i++) {
      if (i === r.cutAfter) {
        await new Promise((resolve) => setImmediate(resolve));
        res.destroy();
        return;
      }
      if (i === chunks.length) break;
      if (r.delayMs) await pause(r.delayMs);
      await event({ content: chunks[i] });
    }
    if (r.errorEvent !== undefined) await put(`data: ${JSON.stringify({ error: { message: r.errorEvent, type: 'server_error' } })}\n\n`);
    else {
      for (const [index, c] of (r.toolCalls ?? []).entries()) await event({ tool_calls: [{ index, id: c.id, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }] });
      await event({}, r.toolCalls ? 'tool_calls' : 'stop');
      await put(`data: ${JSON.stringify({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', model, choices: [], usage: { prompt_tokens: 1200, completion_tokens: 30, total_tokens: 1230 }, timings: { cache_n: 900 } })}\n\ndata: [DONE]\n\n`);
    }
    if (!res.destroyed) res.end();
  }

  const fake = { ready: 'ready' as FakeLocalModel['ready'], respond: null as FakeLocalModel['respond'] };
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (c: Buffer) => parts.push(c));
    req.on('error', () => undefined);
    req.on('end', () => {
      if (req.url === '/ready') {
        readyRequests++;
        if (fake.ready === 'hang') return;
        return fake.ready === 'ready' ? json(res, 200, { status: 'ready', model }) : json(res, 503, { status: 'loading' });
      }
      const raw = Buffer.concat(parts);
      const keep = o.keepBodies !== false;
      const rec: FakeLocalRequest = {
        method: req.method ?? '',
        path: req.url ?? '',
        headers: req.headers,
        raw: keep ? raw : Buffer.alloc(0),
        body: keep ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {},
        bodyBytes: raw.length,
        sent: '',
        ended: false,
        aborted: false,
      };
      parts.length = 0;
      requests.push(rec);
      maxRunning = Math.max(maxRunning, ++running);
      res.on('finish', () => (rec.ended = true));
      res.on('close', () => {
        running--;
        if (!res.writableFinished) rec.aborted = true;
      });
      if (rec.method !== 'POST' || rec.path !== '/v1/chat/completions') return json(res, 404, { error: { message: 'not found', type: 'invalid_request_error' } });
      const r = (keep ? fake.respond?.(rec.body) : null) ?? queue.shift() ?? o.defaultReply ?? {};
      if ('hang' in r) return;
      if ('drop' in r) return void req.socket.destroy();
      if ('error' in r) return json(res, r.status, { error: r.error }, r.headers);
      void answer(rec, res, r);
    });
  });
  const power = async (on: boolean) => {
    if (on === server.listening) return;
    if (on) {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(o.socket, () => {
          server.off('error', reject);
          resolve();
        });
      });
      return;
    }
    for (const timer of timers) clearTimeout(timer);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await fsp.rm(o.socket, { force: true });
  };
  await power(true);
  return Object.defineProperties(fake, {
    readyRequests: { get: () => readyRequests },
    running: { get: () => running },
    maxRunning: { get: () => maxRunning },
    socket: { value: o.socket },
    requests: { value: requests },
    script: { value: (next: FakeLocalReply | FakeLocalReply[]) => void queue.push(...(Array.isArray(next) ? next : [next])) },
    release: { value: (n = held.length) => held.splice(0, n).forEach((go) => go()) },
    power: { value: power },
    close: { value: () => power(false) },
  }) as FakeLocalModel;
}
