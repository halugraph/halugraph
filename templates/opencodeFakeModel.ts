/**
 * A scripted fake model for the opt-in OpenCode run of `opencode.test.ts` (spec §6.5 Tests): an OpenAI-compatible
 * chat-completions server on 127.0.0.1 (OpenCode's `@ai-sdk/openai-compatible` provider, injected through
 * `OPENCODE_CONFIG_CONTENT`), so a real `opencode run` drives a whole agent loop without any real model, account or
 * network. Nothing here is a model: each request is answered by the test's `respond` callback with one step — a text
 * or one tool call — streamed as server-sent events (or one JSON answer when the request does not stream).
 *
 * Every request is recorded: its system prompt (all system messages), the tool names it offered, its messages, and
 * the text of its last message (a tool result, or the user's prompt), so the test can check what OpenCode put in
 * front of the model (AGENTS.md, halugraph's `<mcp_instructions>`, the `halugraph_<tool>` names) and what each tool
 * call returned.
 *
 * *(OpenCode denies)* `runOpencode(job)`: a fresh fake model that answers the main loop from `job.steps`, one run of the
 * CLI with every `FAKE_MODEL_URL` in its environment replaced by the model's address, the recorded requests. Run as a
 * script (`node opencodeFakeModel.ts run <job.json>`, Node's type stripping) it does the same inside an empty network
 * namespace, where the model must live next to the CLI, and writes the result to `job.out` (opencode.test.ts runs the
 * deny checks that way). Only erasable TypeScript and `node:` modules.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

/** A message of a chat-completions request (only what the fake reads). */
export interface ChatMessage {
  role: string;
  content?: unknown;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface FakeModelRequest {
  /** 0, 1, … in arrival order. */
  index: number;
  model: string;
  stream: boolean;
  /** Every system message's text, joined by blank lines. */
  system: string;
  /** The function names of `tools` (empty: a request without tools, e.g. OpenCode's title generation). */
  tools: string[];
  messages: ChatMessage[];
  /** Role of the last message. */
  lastRole: string;
  /** Text of the last message (a tool result's output, or the user's words). */
  lastText: string;
}

/** One answer: a text (ends the model's turn) or one tool call. */
export type FakeStep = { text: string } | { tool: string; args: Record<string, unknown> };

/** The text of a message's `content` (a string, or the text parts of an array). */
export function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : '')).join('');
  return '';
}

/** The tool results of a request, oldest first: `{tool, args, output}` for each answered call. */
export function toolResults(req: FakeModelRequest): { tool: string; args: string; output: string }[] {
  const calls = new Map<string, { name: string; arguments: string }>();
  const out: { tool: string; args: string; output: string }[] = [];
  for (const m of req.messages) {
    for (const c of m.tool_calls ?? []) calls.set(c.id, c.function);
    if (m.role === 'tool' && m.tool_call_id) {
      const call = calls.get(m.tool_call_id);
      out.push({ tool: call?.name ?? '?', args: call?.arguments ?? '', output: messageText(m.content) });
    }
  }
  return out;
}

export class FakeModel {
  readonly requests: FakeModelRequest[] = [];
  private server: http.Server | null = null;
  private port = 0;
  private readonly respond: (req: FakeModelRequest) => FakeStep | Promise<FakeStep>;

  constructor(respond: (req: FakeModelRequest) => FakeStep | Promise<FakeStep>) {
    this.respond = respond;
  }

  /** The provider's `baseURL`. */
  get url(): string {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        void this.answer(req, res, Buffer.concat(chunks).toString('utf8')).catch((err: unknown) => {
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: String(err) } }));
        });
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => resolve());
    });
    this.port = (this.server.address() as AddressInfo).port;
    return this;
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (!s) return;
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse, body: string): Promise<void> {
    if (req.method !== 'POST' || !/\/chat\/completions$/.test(req.url ?? '')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `not a chat completion: ${req.method} ${req.url}` } }));
      return;
    }
    const j = JSON.parse(body) as { model?: string; stream?: boolean; messages?: ChatMessage[]; tools?: { function?: { name?: string } }[] };
    const messages = j.messages ?? [];
    const last = messages[messages.length - 1];
    const request: FakeModelRequest = {
      index: this.requests.length,
      model: j.model ?? '',
      stream: j.stream === true,
      system: messages
        .filter((m) => m.role === 'system')
        .map((m) => messageText(m.content))
        .join('\n\n'),
      tools: (j.tools ?? []).map((t) => t.function?.name ?? '').filter(Boolean),
      messages,
      lastRole: last?.role ?? '',
      lastText: messageText(last?.content),
    };
    this.requests.push(request);
    const step = await this.respond(request);
    const id = `call_${request.index}`;
    const delta = 'text' in step ? { role: 'assistant', content: step.text } : { role: 'assistant', content: null, tool_calls: [{ index: 0, id, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args) } }] };
    const finish = 'text' in step ? 'stop' : 'tool_calls';
    const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    if (!request.stream) {
      const message = 'text' in step ? { role: 'assistant', content: step.text } : { role: 'assistant', content: '', tool_calls: delta.tool_calls };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: `fake-${request.index}`, object: 'chat.completion', created: 0, model: request.model, choices: [{ index: 0, message, finish_reason: finish }], usage }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const chunk = (o: Record<string, unknown>) => res.write(`data: ${JSON.stringify({ id: `fake-${request.index}`, object: 'chat.completion.chunk', created: 0, model: request.model, ...o })}\n\n`);
    chunk({ choices: [{ index: 0, delta, finish_reason: null }] });
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage });
    res.end('data: [DONE]\n\n');
  }
}

/** Stands in for the fake model's address in a job's environment (`.invalid` never resolves: a run that kept it reaches nothing). */
export const FAKE_MODEL_URL = 'http://fake-model.invalid/v1';

/** One run of the CLI against a fresh fake model. */
export interface OpencodeJob {
  /** The program (an absolute path), and whether it needs a shell (npm's `opencode.cmd` without the native binary). */
  file: string;
  shell?: boolean;
  args: string[];
  cwd: string;
  /** The CLI's whole environment; `FAKE_MODEL_URL` in any value becomes the fake model's address. */
  env: Record<string, string>;
  /** The main loop's answers, by the number of tool results its request carries (then `done`); a request without tools gets a title. */
  steps: FakeStep[];
  timeoutMs?: number;
  /** Script mode only: where the result goes (JSON). */
  out?: string;
}

export interface OpencodeRun {
  /** The exit status (null: killed at the time limit or by a signal). */
  status: number | null;
  stdout: string;
  stderr: string;
  pid: number;
  requests: FakeModelRequest[];
}

/** Run the CLI once against a fresh fake model; the model is stopped before this returns. `kill` ends a run at its time limit (default SIGKILL). */
export async function runOpencode(job: OpencodeJob, opts: { kill?: (child: ChildProcess) => void } = {}): Promise<OpencodeRun> {
  const model = await new FakeModel((req) => (req.tools.length ? (job.steps[req.messages.filter((m) => m.role === 'tool').length] ?? { text: 'done' }) : { text: 'A title' })).start();
  const requests = () => model.requests.slice();
  try {
    const env = Object.fromEntries(Object.entries(job.env).map(([k, v]) => [k, v.split(FAKE_MODEL_URL).join(model.url)]));
    return await new Promise<OpencodeRun>((resolve) => {
      const child = spawn(job.file, job.shell ? job.args.map((a) => `"${a}"`) : job.args, { cwd: job.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], shell: job.shell === true, windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout!.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
      child.stderr!.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
      const timer = setTimeout(() => (opts.kill ?? ((c: ChildProcess) => c.kill('SIGKILL')))(child), job.timeoutMs ?? 240_000);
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
    await model.stop();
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

// Script mode: `node opencodeFakeModel.ts run <job.json>` (inside a network namespace: the model next to the CLI).
if (isScript() && process.argv[2] === 'run') {
  const job = JSON.parse(fs.readFileSync(process.argv[3], 'utf8')) as OpencodeJob;
  runOpencode(job).then(
    (run) => {
      fs.writeFileSync(job.out!, JSON.stringify(run));
      process.exit(0);
    },
    (err: unknown) => {
      process.stderr.write(`opencodeFakeModel: ${String(err)}\n`);
      process.exit(1);
    },
  );
}
