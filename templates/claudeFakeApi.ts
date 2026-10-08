/**
 * A scripted stand-in for the Anthropic Messages API, so an opt-in test can run the REAL Claude Code (`claude -p`)
 * without any model, account or network (the manual split's D15: `manual-load.test.ts`; the plugins build adds its own
 * cases). Nothing here is a model: it records every request and answers it from a script.
 *
 *  - `startClaudeFakeApi({ steps? })` → `{ url, requests(), stop() }`: an HTTP server on 127.0.0.1 (port 0). A main-loop
 *    request — one that offers tools and whose last message, system messages aside, is the user's (a prompt or a tool
 *    result) — takes the next step of the script: `{ tool, input }` becomes a `tool_use`, `{ text }` a text that ends
 *    the turn. Anything else (a request without tools: titles, summaries; the script used up) gets "ok" with
 *    `end_turn`. Streamed (server-sent events) when the request asks for it, else one JSON message.
 *  - `runClaude(job)`: starts the API, runs the CLI with `ANTHROPIC_BASE_URL` pointing at it, and returns its exit
 *    status, output and the recorded requests. Run as a script (`node claudeFakeApi.ts run <job.json>`, Node's type
 *    stripping) it does the same inside an empty network namespace, where the API must live next to the CLI, and writes
 *    the result to `job.out`.
 *  - *(plugins)* `toolOutcomes(requests)`: each tool call of the main loop with the CLI's result (the deny checks);
 *    `foreignAnswers(stdout)`: assistant messages of a stream-json transcript that the fake API did not write.
 *    `claudeTestEnv.ts` builds the environment and the scratch homes these runs get.
 *
 * Only erasable TypeScript (Node strips the types when it runs this file) and `node:` modules.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

/** One answer of the script: a tool call, or a text that ends the turn. */
export type ClaudeFakeStep = { tool: string; input: Record<string, unknown> } | { text: string };

export interface ClaudeFakeMessage {
  role: string;
  content: unknown;
}

export interface ClaudeFakeRequest {
  /** 0, 1, … in arrival order. */
  index: number;
  method: string;
  /** The request path without its query (`/v1/messages`). */
  path: string;
  /** The parsed JSON body (undefined: none, or not JSON). */
  body: unknown;
  /** The tool names the request offers (empty: none). */
  tools: string[];
  messages: ClaudeFakeMessage[];
  /** Every text the request puts in front of the model — the system prompt and each message — joined by line breaks. */
  text: string;
  /** The script step it took (null: none). */
  step: number | null;
}

export interface ClaudeFakeApi {
  /** `ANTHROPIC_BASE_URL`. */
  url: string;
  requests(): ClaudeFakeRequest[];
  stop(): Promise<void>;
}

/** The text of a message's `content`: a string, or its blocks' texts (tool results and tool inputs included). */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b: unknown) => {
      if (!b || typeof b !== 'object') return '';
      const block = b as { type?: string; text?: unknown; content?: unknown; input?: unknown };
      if (typeof block.text === 'string') return block.text;
      if (block.type === 'tool_result') return contentText(block.content);
      if (block.type === 'tool_use') return JSON.stringify(block.input ?? {});
      return '';
    })
    .join('\n');
}

/** A scripted tool call and what the CLI answered (`result` null: no answer yet). */
export interface ClaudeToolOutcome {
  id: string;
  name: string;
  input: Record<string, unknown>;
  result: string | null;
  isError: boolean;
}

/**
 * *(plugins)* Every tool call of the main loop with its result, in order, read from the last main-loop request (it
 * carries the whole conversation): what the deny checks assert (a refusal is a result with `is_error`).
 */
export function toolOutcomes(requests: ClaudeFakeRequest[]): ClaudeToolOutcome[] {
  const last = requests.filter((q) => q.path === '/v1/messages' && q.tools.length > 0).at(-1);
  if (!last) return [];
  const out: ClaudeToolOutcome[] = [];
  const byId = new Map<string, ClaudeToolOutcome>();
  for (const m of last.messages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content as { type?: string; id?: string; name?: string; input?: Record<string, unknown>; tool_use_id?: string; content?: unknown; is_error?: boolean }[]) {
      if (m.role === 'assistant' && b?.type === 'tool_use' && b.id) {
        const o: ClaudeToolOutcome = { id: b.id, name: b.name ?? '', input: b.input ?? {}, result: null, isError: false };
        out.push(o);
        byId.set(b.id, o);
      } else if (m.role === 'user' && b?.type === 'tool_result' && b.tool_use_id && byId.has(b.tool_use_id)) {
        const o = byId.get(b.tool_use_id)!;
        o.result = contentText(b.content);
        o.isError = b.is_error === true;
      }
    }
  }
  return out;
}

/**
 * *(plugins)* The ids of the assistant messages in a `--output-format stream-json` transcript that did not come from
 * the fake API (its ids start with `msg_fake_`; `(no id)` for one without): empty when the fake API answered every
 * request — the check that no run reached a model.
 */
export function foreignAnswers(streamJson: string): string[] {
  const out: string[] = [];
  for (const line of streamJson.split('\n')) {
    if (!line.startsWith('{')) continue;
    let e: { type?: unknown; message?: { id?: unknown } };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      continue;
    }
    if (e.type !== 'assistant') continue;
    const id = typeof e.message?.id === 'string' ? e.message.id : '(no id)';
    if (!id.startsWith('msg_fake_')) out.push(id);
  }
  return out;
}

/**
 * Does this request take the script's next step? It offers tools and its last message is the user's — system messages
 * aside (Claude Code 2.1.294 ends a request with a `system` message: the environment).
 */
function takesStep(tools: string[], messages: ClaudeFakeMessage[]): boolean {
  const last = messages.filter((m) => m.role !== 'system').at(-1);
  return tools.length > 0 && last?.role === 'user';
}

/** The assistant message for a step, as the Messages API returns it. */
function messageFor(step: ClaudeFakeStep, model: string, n: number): { id: string; type: 'message'; role: 'assistant'; model: string; content: Record<string, unknown>[]; stop_reason: string; stop_sequence: null; usage: Record<string, number> } {
  const content = 'tool' in step ? [{ type: 'tool_use', id: `toolu_fake_${n}`, name: step.tool, input: step.input }] : [{ type: 'text', text: step.text }];
  return { id: `msg_fake_${n}`, type: 'message', role: 'assistant', model, content, stop_reason: 'tool' in step ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } };
}

/** The same message as the server-sent events of a streamed answer. */
function eventsFor(message: ReturnType<typeof messageFor>): string {
  const ev = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  let out = ev('message_start', { message: { ...message, content: [], stop_reason: null, usage: { ...message.usage, output_tokens: 0 } } });
  message.content.forEach((block, index) => {
    if (block.type === 'tool_use') {
      out += ev('content_block_start', { index, content_block: { ...block, input: {} } });
      out += ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    } else {
      out += ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
      out += ev('content_block_delta', { index, delta: { type: 'text_delta', text: block.text } });
    }
    out += ev('content_block_stop', { index });
  });
  out += ev('message_delta', { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 1 } });
  out += ev('message_stop', {});
  return out;
}

/** Start the fake API on 127.0.0.1, an ephemeral port. */
export async function startClaudeFakeApi(opts: { steps?: ClaudeFakeStep[] } = {}): Promise<ClaudeFakeApi> {
  const steps = opts.steps ?? [];
  const recorded: ClaudeFakeRequest[] = [];
  let next = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown;
      try {
        body = raw ? JSON.parse(raw) : undefined;
      } catch {
        body = undefined;
      }
      const b = (body && typeof body === 'object' ? body : {}) as { model?: unknown; system?: unknown; tools?: unknown; messages?: unknown; stream?: unknown };
      const tools = Array.isArray(b.tools) ? b.tools.map((t: unknown) => String((t as { name?: unknown }).name ?? '')) : [];
      const messages = Array.isArray(b.messages) ? (b.messages as ClaudeFakeMessage[]) : [];
      const pathname = (req.url ?? '/').split('?')[0];
      const isMessages = req.method === 'POST' && pathname === '/v1/messages';
      const step = isMessages && takesStep(tools, messages) && next < steps.length ? next++ : null;
      recorded.push({ index: recorded.length, method: req.method ?? '', path: pathname, body, tools, messages, text: [contentText(b.system), ...messages.map((m) => contentText(m.content))].filter((t) => t !== '').join('\n'), step });
      const json = (status: number, value: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(value));
      };
      if (pathname === '/v1/messages/count_tokens') return json(200, { input_tokens: 1 });
      if (pathname === '/v1/models' || pathname.startsWith('/v1/models/')) return json(200, { data: [], has_more: false, first_id: null, last_id: null });
      if (!isMessages) return json(404, { type: 'error', error: { type: 'not_found_error', message: `the fake API has no ${req.method} ${pathname}` } });
      const message = messageFor(step === null ? { text: 'ok' } : steps[step], typeof b.model === 'string' ? b.model : 'fake', recorded.length);
      if (b.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.end(eventsFor(message));
      } else json(200, message);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests: () => recorded.slice(),
    stop: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** One run of the CLI against a fresh fake API. */
export interface ClaudeJob {
  /** The CLI (an absolute path, or a name on `env.PATH`). */
  claude: string;
  args: string[];
  cwd: string;
  /** The CLI's whole environment (`ANTHROPIC_BASE_URL` is added). */
  env: Record<string, string>;
  steps?: ClaudeFakeStep[];
  timeoutMs?: number;
  /** Script mode only: where the result goes (JSON). */
  out?: string;
  /**
   * *(plugins)* Run without a fake API: `env.ANTHROPIC_BASE_URL` stays as given (a closed loopback port), so a command
   * that only estimates falls back to its own numbers — `claude plugin details` asks `count_tokens` when it can.
   */
  noApi?: boolean;
}

export interface ClaudeRun {
  /** The exit status (null: killed at the time limit or by a signal). */
  status: number | null;
  stdout: string;
  stderr: string;
  pid: number;
  requests: ClaudeFakeRequest[];
}

/** Run the CLI once against a fresh fake API (none with `noApi`); the API is stopped before this returns. */
export async function runClaude(job: ClaudeJob): Promise<ClaudeRun> {
  const api = job.noApi ? null : await startClaudeFakeApi({ steps: job.steps });
  const requests = () => api?.requests() ?? [];
  try {
    return await new Promise<ClaudeRun>((resolve) => {
      const shell = process.platform === 'win32' && !/\.exe$/i.test(job.claude);
      const env = api ? { ...job.env, ANTHROPIC_BASE_URL: api.url } : job.env;
      const child = spawn(job.claude, job.args, { cwd: job.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], shell, windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
      child.stderr!.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
      const timer = setTimeout(() => child.kill('SIGKILL'), job.timeoutMs ?? 120_000);
      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ status: null, stdout, stderr: `${stderr}${String(err)}`, pid: child.pid ?? -1, requests: requests() });
      });
      child.on('close', (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr, pid: child.pid ?? -1, requests: requests() });
      });
    });
  } finally {
    await api?.stop();
  }
}

/** Is this file the script node runs (not a module a test imports)? */
function isScript(): boolean {
  try {
    return !!process.argv[1] && fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

// Script mode: `node claudeFakeApi.ts run <job.json>` (inside a network namespace: the API next to the CLI).
if (isScript() && process.argv[2] === 'run') {
  const job = JSON.parse(fs.readFileSync(process.argv[3], 'utf8')) as ClaudeJob;
  runClaude(job).then(
    (run) => {
      fs.writeFileSync(job.out!, JSON.stringify(run));
      process.exit(0);
    },
    (err: unknown) => {
      process.stderr.write(`claudeFakeApi: ${String(err)}\n`);
      process.exit(1);
    },
  );
}
