/**
 * A scripted fake agent that talks MCP (M6, spec §6.5 "Tests": "e2e: the compile loop driven over MCP by a
 * scripted fake agent"). It stands in for Claude Code / Codex the way they really connect: the OFFICIAL MCP
 * client (`@modelcontextprotocol/client` + `StdioClientTransport`, a devDependency) starts the project's
 * relay as `node tools/cmd/halugraph-mcp.mjs` in the project root — a relative path, like the seeded
 * `.mcp.json` / `.codex/config.toml` — and every message goes through the relay to the halugraph server.
 * The client's schemas check every answer (tool results against their `outputSchema` too).
 *
 *   node e2e/fake-agents/mcp-agent.mjs --root <project> [options]      (stdin must stay open: see "Stops")
 *
 * What it does (like an agent following AGENTS.md):
 *   connect → `tools/list` → `hello {name}` → loop on `wait_for_event`:
 *   - `compile`: `compile_start`, `compile_progress` ("Generating modules ✨", 0.5), `get_graph` (resolved,
 *     from the compile snapshot); with `--attachments` every reference image of the compiled graph through
 *     `get_attachment` (MCP image content); with `--ask` an `ask_user` question; with `--error` a
 *     `report_error` on `--error-node`; then it writes a tiny build (`<paths.build>/index.html`: the
 *     heading `Hello over MCP ✨`, the answer and what it saw in the pictures) and calls `compile_done`.
 *   - `message`: `notify "fake MCP agent got: <text>"`. *(agent compiles)* With `--compile-on-message` it does what
 *     AGENTS.md says for a message that asks for a compile (spec §5.6 “Compiles the agent requests”): `set_status`
 *     busy, edit the named graph's YAML (the message's `context.graph`, else `--compile-graph`, else the main graph
 *     from `project_info`: its top-level `description` becomes `Edited by the fake MCP agent: <the message's first
 *     line>`), `validate` that graph, `compile_request` (`reason` = `--compile-reason`; `graph` only when one was
 *     named), then `notify` — `Requested compile <id>: <reason>`, or for a refusal `Could not request a compile:
 *     <error> — <hint>` (level warning) —, `set_status` Ready, and waits again: the compile event then comes from a
 *     later `wait_for_event` and is handled as above.
 *   - `answer` / `cancel`: noted. `timeout`: wait again.
 *   - `shutdown`: `--on-shutdown resume` (default) waits until the relay announces halugraph is back
 *     (`notifications/tools/list_changed`; the client re-lists the tools), says `hello` again (like an agent
 *     the artist asked to start over) and waits again; `exit` stops.
 *   A call that fails because halugraph is not running (the relay's -32000) is retried the same way.
 *
 * Options (argv; the environment variable in brackets is the fallback):
 *   --root DIR             the project root; the relay runs there [HLG_MCP_AGENT_ROOT; default: cwd]
 *   --name NAME            the `hello` name [HLG_MCP_AGENT_NAME; default "Fake MCP agent ✨"]
 *   --client-name NAME     `clientInfo.name` in `initialize` (the server caps waits by it; "claude-code",
 *                          "codex-mcp-client" emulate those) [default "halugraph-e2e-fake-agent"]
 *   --relay PATH           the relay, relative to the root [default "tools/cmd/halugraph-mcp.mjs"]
 *   --relay-env K=V        extra environment for the relay (repeatable; e.g. CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS=0)
 *   --wait-timeout S       `timeout_s` of every `wait_for_event` [default: the server's default]
 *   --ask QUESTION         ask this during every compile (`ask_user`); `--ask-title T`, `--choice C` (repeatable)
 *   --error MESSAGE        report this problem during every compile (`report_error`); `--error-node ID`
 *                          (default "app"), `--error-severity error|warning|info` (default "error")
 *   --attachments          look at every reference image of the compiled graph (`get_attachment`)
 *   --build-extras         the build also gets a module script (`app.js`: marks the page, `data-module-ran`), a
 *                          picture (`pic.png`, `<img id="pic">`) and a service worker of its own (`sw.js`: leaves
 *                          the cache `hlg-build-sw-ran` and answers every fetch if it ever runs) — cloud-preview
 *   --probe-previews       after `compile_done`: `project_info`, then GET `<hosted.localPreviewBaseUrl>latest/`
 *                          and `<previewBaseUrl>latest/` as curl would (no Fetch Metadata, no cookie; a
 *                          `*.localhost` name on 127.0.0.1) → one `probe` step each (spec §13.7 Preview access)
 *   --late-cancel          *(OpenCode)* ~300 ms after every tool call's answer (a result or an error), send a
 *                          `notifications/cancelled` for that finished call, as OpenCode 1.18.34 does (measured; the
 *                          server must ignore it: nothing re-queued, no answer turned into an event)
 *   --placeholder-prompts  *(OpenCode)* `prompts/list`, then `prompts/get` of every prompt with each argument set to
 *                          its positional placeholder (`{"compile_id": "$1"}`) — before `hello` and again between the
 *                          first two waits, as OpenCode's TUI reads its commands (spec §6.5 placeholder arguments)
 *   --no-hello-name        `hello {}` without a name: the server names the agent from `clientInfo` (OpenCode → "OpenCode")
 *   --compile-on-message   *(agent compiles)* every `message` is handled as one that asks for a compile (see above)
 *   --compile-reason R     the `reason` of those requests [default "Edited the graph as asked ✨"]
 *   --compile-graph G      the graph to edit and request when the message names none [default: the main graph, and
 *                          the request leaves `graph` out — like F5]
 *   --on-shutdown resume|exit   what a `shutdown` event does [default resume]
 *   --max-events N         stop after handling N events (timeouts not counted) [default: never]
 *   --log FILE             also append the JSON lines to FILE [HLG_MCP_AGENT_LOG]
 *
 * Output: one JSON object per line on stdout, `{"t": <seconds since start>, "step": "...", …}` — `started`,
 * `relay` (its pid, as soon as it runs: the driver records it for the e2e leftover guard),
 * `connected` (server info, negotiated version, capabilities, instructions), `tools` (names), `hello`,
 * *(OpenCode)* `prompts` (`when`: `start` / `between waits`, the names) and `prompt` (`when`, `name`, `arguments`,
 * `firstLine`, `text`), `late-cancel` (`tool`, `requestId`, `afterMs`: since its answer),
 * `event`, `called` (every tool call: tool, arguments, `structuredContent`, `isError`, and for images
 * `images: [{mimeType, bytes, sha256}]`), `call-error` (a JSON-RPC error: code, message), `progress`,
 * `list_changed`, *(agent compiles)* `edit` (`graph`, `file`, `description`: the YAML edit of --compile-on-message) and
 * `requested` (`compileId` and `replaced`, or `refused` with `status`, `error`, `hint`),
 * `build` (the file written; `extras` with --build-extras), `probe` (--probe-previews: `which`
 * `local` / `public`, `url`, `status`, `location`, `body` — at most 4000 characters —, or `skipped` / `error`),
 * `stopping` (reason) and `exit` (code). The relay's stderr is
 * passed through to stderr with a `relay: ` prefix. Specs parse the lines (`mcp-agent-driver.ts`).
 *
 * Stops — and closes the relay (its stdin ends, so it exits; the server sees the pipe close) — on: end of
 * its own stdin (the test closed it, or the test runner died: run it with `spawnNodeWatched`, whose
 * parent-watch preload turns that into SIGTERM), SIGTERM, SIGINT, `--on-shutdown exit`, `--max-events`, or a
 * fatal error. Exit codes: 0 stopped, 1 fatal (could not connect, unexpected failure), 2 usage error.
 *
 * Plain JavaScript (Node ≥ 20, ESM); its only import outside Node is the MCP client, resolved from the
 * repository's node_modules — run it from where it is, never copied elsewhere.
 */
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const T0 = performance.now();
const DEFAULT_NAME = 'Fake MCP agent ✨';
const DEFAULT_CLIENT = 'halugraph-e2e-fake-agent';
const DEFAULT_RELAY = 'tools/cmd/halugraph-mcp.mjs';
/** The relay's error for "halugraph is not running for this project" (spec §6.5). */
const NOT_RUNNING = -32000;
/** Longest blocking call we expect (a wait / an ask) + slack; the client's own default is only 60 s. */
const LONG_CALL_MS = 3_700_000;
/** *(OpenCode)* How long after a tool call's answer OpenCode sends its late `notifications/cancelled` (measured ~0.3 s). */
const LATE_CANCEL_MS = 300;
/** *(agent compiles)* The `reason` of `--compile-on-message`'s requests unless `--compile-reason` says otherwise. */
const DEFAULT_COMPILE_REASON = 'Edited the graph as asked ✨';

// ---------------------------------------------------------------------------------------------------------
// options
// ---------------------------------------------------------------------------------------------------------

function usage(message) {
  process.stderr.write(`mcp-agent: ${message}\n`);
  process.exit(2);
}

/** argv → options (exported shape documented in the header). */
function parseArgs(argv, env) {
  const o = {
    root: env.HLG_MCP_AGENT_ROOT || process.cwd(),
    name: env.HLG_MCP_AGENT_NAME || DEFAULT_NAME,
    clientName: DEFAULT_CLIENT,
    relay: DEFAULT_RELAY,
    relayEnv: {},
    waitTimeout: undefined,
    ask: undefined,
    askTitle: undefined,
    choices: [],
    error: undefined,
    errorNode: 'app',
    errorSeverity: 'error',
    attachments: false,
    buildExtras: false,
    probePreviews: false,
    lateCancel: false,
    placeholderPrompts: false,
    helloName: true,
    compileOnMessage: false,
    compileReason: DEFAULT_COMPILE_REASON,
    compileGraph: undefined,
    onShutdown: 'resume',
    maxEvents: Infinity,
    log: env.HLG_MCP_AGENT_LOG || undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => {
      if (i + 1 >= argv.length) usage(`${flag} needs a value`);
      return argv[++i];
    };
    const number = (min) => {
      const raw = value();
      const n = Number(raw);
      if (raw.trim() === '' || !Number.isFinite(n) || n < min) usage(`${flag} must be a number ≥ ${min}, got "${raw}"`);
      return n;
    };
    switch (flag) {
      case '--root':
        o.root = value();
        break;
      case '--name':
        o.name = value();
        break;
      case '--client-name':
        o.clientName = value();
        break;
      case '--relay':
        o.relay = value();
        break;
      case '--relay-env': {
        const kv = value();
        const at = kv.indexOf('=');
        if (at <= 0) usage(`--relay-env wants K=V, got "${kv}"`);
        o.relayEnv[kv.slice(0, at)] = kv.slice(at + 1);
        break;
      }
      case '--wait-timeout':
        o.waitTimeout = number(0);
        break;
      case '--ask':
        o.ask = value();
        break;
      case '--ask-title':
        o.askTitle = value();
        break;
      case '--choice':
        o.choices.push(value());
        break;
      case '--error':
        o.error = value();
        break;
      case '--error-node':
        o.errorNode = value();
        break;
      case '--error-severity':
        o.errorSeverity = value();
        if (!['error', 'warning', 'info'].includes(o.errorSeverity)) usage(`--error-severity must be error, warning or info, got "${o.errorSeverity}"`);
        break;
      case '--attachments':
        o.attachments = true;
        break;
      case '--build-extras':
        o.buildExtras = true;
        break;
      case '--probe-previews':
        o.probePreviews = true;
        break;
      case '--late-cancel':
        o.lateCancel = true;
        break;
      case '--placeholder-prompts':
        o.placeholderPrompts = true;
        break;
      case '--no-hello-name':
        o.helloName = false;
        break;
      case '--compile-on-message':
        o.compileOnMessage = true;
        break;
      case '--compile-reason':
        o.compileReason = value();
        break;
      case '--compile-graph':
        o.compileGraph = value();
        if (!o.compileGraph.trim()) usage('--compile-graph must not be blank');
        break;
      case '--on-shutdown':
        o.onShutdown = value();
        if (o.onShutdown !== 'resume' && o.onShutdown !== 'exit') usage(`--on-shutdown must be resume or exit, got "${o.onShutdown}"`);
        break;
      case '--max-events':
        o.maxEvents = number(1);
        break;
      case '--log':
        o.log = value();
        break;
      default:
        usage(`unknown option "${flag}"`);
    }
  }
  if (!o.name.trim()) usage('--name must not be blank');
  if (!o.ask && (o.askTitle !== undefined || o.choices.length)) usage('--ask-title / --choice need --ask');
  if (!o.compileOnMessage && (o.compileReason !== DEFAULT_COMPILE_REASON || o.compileGraph !== undefined)) usage('--compile-reason / --compile-graph need --compile-on-message');
  o.root = resolve(o.root);
  return o;
}

const opts = parseArgs(process.argv.slice(2), process.env);

// ---------------------------------------------------------------------------------------------------------
// output
// ---------------------------------------------------------------------------------------------------------

/** One JSON line on stdout (and in --log). */
function out(step, fields = {}) {
  const line = `${JSON.stringify({ t: Math.round(performance.now() - T0) / 1000, step, ...fields })}\n`;
  try {
    process.stdout.write(line);
  } catch {
    // nobody reads our stdout any more (the test is gone)
  }
  if (opts.log) {
    try {
      appendFileSync(opts.log, line);
    } catch {
      // best effort
    }
  }
}
process.stdout.on('error', () => {}); // EPIPE once the reader is gone: keep stopping gracefully

// ---------------------------------------------------------------------------------------------------------
// stopping
// ---------------------------------------------------------------------------------------------------------

let stopping = null;
/** Aborts every call in flight (the client then sends notifications/cancelled). */
const abort = new AbortController();
let client = null;
let listChangedWaiters = [];
/** *(OpenCode)* `--late-cancel` timers not fired yet (a stopping agent sends no more). */
const lateCancels = new Set();

/** Stop once: abort the calls in flight, close the client (ends the relay's stdin), exit with `code`. */
function stop(reason, code = 0) {
  if (stopping) return stopping;
  out('stopping', { reason });
  for (const t of lateCancels) clearTimeout(t);
  lateCancels.clear();
  abort.abort(new Error(`stopping: ${reason}`));
  for (const w of listChangedWaiters) w(false);
  listChangedWaiters = [];
  stopping = (async () => {
    try {
      await client?.close();
    } catch (err) {
      out('close-error', { message: String(err?.message ?? err) });
    }
    out('exit', { code });
    process.exitCode = code;
    // the relay is closed; nothing else may keep us alive (a stuck timer would look like a leak)
    setTimeout(() => process.exit(code), 200).unref();
  })();
  return stopping;
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGBREAK', 'SIGHUP']) {
  try {
    process.on(signal, () => void stop(signal));
  } catch {
    // not supported on this platform
  }
}
process.stdin.on('end', () => void stop('stdin ended'));
process.stdin.on('close', () => void stop('stdin closed'));
process.stdin.on('error', () => void stop('stdin failed'));
process.stdin.resume();

// ---------------------------------------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------------------------------------

/** Resolves true on the next `notifications/tools/list_changed` (false when stopping). */
function nextListChanged() {
  return new Promise((r) => listChangedWaiters.push(r));
}

function errorInfo(err) {
  return { code: typeof err?.code === 'number' ? err.code : undefined, message: String(err?.message ?? err) };
}

function imagesOf(result) {
  return (result?.content ?? [])
    .filter((c) => c?.type === 'image')
    .map((c) => {
      const bytes = Buffer.from(String(c.data ?? ''), 'base64');
      return { mimeType: c.mimeType, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    });
}

/**
 * Call a tool and log it. Returns the result (with `structuredContent`); a JSON-RPC error is logged as
 * `call-error` and rethrown — except when halugraph is not running (the relay's -32000): then it waits for
 * the relay's list_changed (halugraph is back) and calls again.
 */
async function call(name, args = {}) {
  for (;;) {
    if (stopping) throw new Error('stopping');
    try {
      const result = await client.callTool(
        { name, arguments: args },
        {
          signal: abort.signal,
          timeout: LONG_CALL_MS,
          resetTimeoutOnProgress: true,
          onprogress: (p) => out('progress', { tool: name, progress: p.progress, ...(p.total !== undefined ? { total: p.total } : {}), ...(p.message ? { message: p.message } : {}) }),
        },
      );
      const images = imagesOf(result);
      out('called', { tool: name, arguments: args, isError: !!result.isError, structuredContent: result.structuredContent ?? null, ...(images.length ? { images } : {}) });
      return result;
    } catch (err) {
      if (stopping) throw err;
      const info = errorInfo(err);
      out('call-error', { tool: name, ...info });
      if (info.code !== NOT_RUNNING) throw err;
      if (!(await nextListChanged())) throw err;
    }
  }
}

/**
 * *(OpenCode)* `--late-cancel` at the transport: remember the id of every outgoing `tools/call`; ~300 ms after its
 * answer arrives, send `notifications/cancelled` for it — what OpenCode 1.18.34 does after every call. Called once
 * the client is connected (the client sets the transport's `onmessage` in `connect`).
 */
function lateCancelAfterEveryCall(transport) {
  const pending = new Map(); // request id → tool name
  const send = transport.send.bind(transport);
  transport.send = (message, ...rest) => {
    if (message?.method === 'tools/call' && message.id !== undefined) pending.set(message.id, String(message.params?.name ?? ''));
    return send(message, ...rest);
  };
  const receive = transport.onmessage;
  transport.onmessage = (message, ...rest) => {
    if (message && message.id !== undefined && pending.has(message.id) && ('result' in message || 'error' in message)) {
      const tool = pending.get(message.id);
      pending.delete(message.id);
      const answeredAt = performance.now();
      const timer = setTimeout(() => {
        lateCancels.delete(timer);
        if (stopping) return;
        send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: message.id, reason: 'late cancel after the result (OpenCode)' } }).then(
          () => out('late-cancel', { tool, requestId: message.id, afterMs: Math.round(performance.now() - answeredAt) }),
          (err) => out('late-cancel-error', { tool, requestId: message.id, ...errorInfo(err) }),
        );
      }, LATE_CANCEL_MS);
      lateCancels.add(timer);
    }
    return receive?.(message, ...rest);
  };
}

/**
 * *(OpenCode)* `--placeholder-prompts`: what OpenCode's TUI does when it reads its commands — `prompts/list`, then
 * `prompts/get` of each prompt with every argument set to its positional placeholder (`$1`, `$2`, …), never what the
 * user typed (OpenCode substitutes that later).
 */
async function fetchPlaceholderPrompts(when) {
  const { prompts } = await client.listPrompts(undefined, { signal: abort.signal, cacheMode: 'bypass' });
  out('prompts', { when, names: prompts.map((p) => p.name) });
  for (const p of prompts) {
    const args = Object.fromEntries((p.arguments ?? []).map((a, i) => [a.name, `$${i + 1}`]));
    const r = await client.getPrompt({ name: p.name, arguments: args }, { signal: abort.signal });
    const text = (r.messages ?? []).map((m) => (m?.content?.type === 'text' ? m.content.text : '')).join('\n');
    out('prompt', { when, name: p.name, arguments: args, firstLine: text.split('\n')[0], text });
  }
}

/** structuredContent of a tool result, or {} (the server always sends one; be lenient in a fake). */
function sc(result) {
  const s = result?.structuredContent;
  return s && typeof s === 'object' ? s : {};
}

/** Reference images of a resolved graph (and its subgraphs), first seen first. */
function referenceImages(graph) {
  const seen = new Set();
  const found = [];
  const visit = (g) => {
    for (const n of g?.nodes ?? []) {
      for (const a of n?.attachments ?? []) {
        if (a?.role !== 'reference' || typeof a.file !== 'string' || !/^image\//.test(String(a.mime ?? ''))) continue;
        if (seen.has(a.file)) continue;
        seen.add(a.file);
        found.push({ node: n.id, ...a });
      }
    }
    for (const sub of Object.values(g?.subgraphs ?? {})) visit(sub);
  };
  visit(graph);
  return found;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

async function handleCompile(event) {
  const id = event.compileId;
  await call('compile_start', { id });
  await call('compile_progress', { id, text: 'Generating modules ✨', progress: 0.5 });
  const graph = sc(await call('get_graph', { name: event.graph, resolved: true, compile_id: id }));
  const resolvedGraph = graph.nodes ? graph : (graph.graph ?? {});

  const seen = [];
  if (opts.attachments) {
    for (const a of referenceImages(resolvedGraph)) {
      const r = await call('get_attachment', { file: a.file, compile_id: id });
      for (const img of imagesOf(r)) seen.push(`${a.name}: ${img.mimeType}, ${img.bytes} bytes`);
    }
  }

  let answer = null;
  if (opts.ask) {
    const r = sc(await call('ask_user', { question: opts.ask, ...(opts.askTitle ? { title: opts.askTitle } : {}), ...(opts.choices.length ? { choices: opts.choices } : {}) }));
    answer = r.status === 'answered' ? (r.action ?? r.text ?? '') : `(${r.status ?? 'no answer'})`;
  }

  if (opts.error) {
    await call('report_error', { message: opts.error, severity: opts.errorSeverity, graph: event.graph, node: opts.errorNode, compile_id: id });
  }

  const build = join(opts.root, String(event.paths?.build ?? `agents/compiles/build/${id}`));
  mkdirSync(build, { recursive: true });
  const html = [
    '<!doctype html><meta charset="utf-8"><title>built over MCP</title>',
    '<h1>Hello over MCP ✨</h1>',
    `<p id="compile">${escapeHtml(id)}</p>`,
    answer !== null ? `<p id="answer">${escapeHtml(answer)}</p>` : '',
    seen.length ? `<ul id="references">${seen.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul>` : '',
  ].join('');
  writeFileSync(join(build, 'index.html'), opts.buildExtras ? `${html}${EXTRAS_HTML}` : html);
  if (opts.buildExtras) for (const [file, content] of Object.entries(EXTRAS)) writeFileSync(join(build, file), content);
  out('build', { compileId: id, file: join(build, 'index.html'), ...(opts.buildExtras ? { extras: Object.keys(EXTRAS) } : {}) });

  await call('compile_done', { id, summary: answer !== null ? `built over MCP — ${answer}` : 'built over MCP' });
  if (opts.probePreviews) await probePreviews();
}

/** The first non-blank line of a message, trimmed (what the YAML edit quotes). */
function firstLine(text) {
  return (
    String(text ?? '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l) ?? ''
  );
}

/**
 * *(agent compiles)* `--compile-on-message`: the edit of a message that asks for a compile — the graph's top-level
 * `description` line becomes `Edited by the fake MCP agent: <first line>` (inserted first when the file has none). A
 * double-quoted JSON string is a valid YAML scalar, so the file stays valid.
 */
function editGraphYaml(graph, text) {
  const file = join(opts.root, 'graphs', ...`${graph}.yml`.split('/'));
  const description = `Edited by the fake MCP agent: ${firstLine(text)}`;
  const line = `description: ${JSON.stringify(description)}`;
  const before = readFileSync(file, 'utf8');
  const after = /^description:.*$/m.test(before) ? before.replace(/^description:.*$/m, line) : `${line}\n${before}`;
  writeFileSync(file, after);
  out('edit', { graph, file, description });
}

/**
 * *(agent compiles)* A message that asks for a compile, as AGENTS.md says it (spec §5.6): busy → edit the named graph
 * → `validate` → `compile_request` (its compile event comes from a later wait) → `notify` → Ready.
 */
async function handleMessageWithCompile(event) {
  const named = typeof event.context?.graph === 'string' && event.context.graph ? event.context.graph : opts.compileGraph;
  let graph = named;
  if (graph === undefined) {
    const info = sc(await call('project_info'));
    graph = typeof info.hlg?.main === 'string' && info.hlg.main ? info.hlg.main : 'main';
  }
  await call('set_status', { key: 'agent', text: `Editing ${graph} ✨`, state: 'busy' });
  editGraphYaml(graph, event.text);
  await call('validate', { graph });
  const result = await call('compile_request', { reason: opts.compileReason, ...(named !== undefined ? { graph: named } : {}) });
  const answer = sc(result);
  if (result.isError) {
    out('requested', { refused: true, status: answer.status ?? null, error: answer.error ?? null, hint: answer.hint ?? null });
    await call('notify', { message: `Could not request a compile: ${answer.error ?? 'refused'}${answer.hint ? ` — ${answer.hint}` : ''}`, level: 'warning' });
  } else {
    const id = answer.compile?.id;
    out('requested', { compileId: id ?? null, replaced: answer.replaced ?? [] });
    await call('notify', { message: `Requested compile ${id}: ${opts.compileReason}`, level: 'info' });
  }
  await call('set_status', { key: 'agent', text: 'Ready', state: 'idle' });
}

// ---------------------------------------------------------------------------------------------------------
// --build-extras: what a real build has besides its page (cloud-preview.spec.ts)
// ---------------------------------------------------------------------------------------------------------

/** References relative to the page, so the build works under any base (`/preview/<id>/`, `/preview/latest/`). */
const EXTRAS_HTML = '<script type="module" src="app.js"></script><img id="pic" src="pic.png" alt="a picture of the build">';
const EXTRAS = {
  // a module script (CORS-mode, same-origin request) that marks the page when it ran
  'app.js': [
    "document.documentElement.dataset.moduleRan = 'yes';",
    "const p = document.createElement('p');",
    "p.id = 'module';",
    "p.textContent = 'module ran ✨';",
    'document.body.append(p);',
    '',
  ].join('\n'),
  // a valid 2×2 PNG (red / green / blue / white)
  'pic.png': Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64'),
  // the build's own service worker: it must never run (the gateway retires workers, spec §13.7). If it did, it
  // would leave the cache "hlg-build-sw-ran" and answer every fetch of the pages it controls itself.
  'sw.js': [
    "self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(caches.open('hlg-build-sw-ran')); });",
    "self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));",
    "self.addEventListener('fetch', (e) => e.respondWith(new Response('<h1>served by the build’s own service worker</h1>', { headers: { 'content-type': 'text/html' } })));",
    '',
  ].join('\n'),
};

// ---------------------------------------------------------------------------------------------------------
// --probe-previews: test the build as the hosted instructions say, like curl (spec §13.7 Preview access)
// ---------------------------------------------------------------------------------------------------------

/** One GET as curl sends it: no Fetch Metadata, no cookie; a `*.localhost` name goes to 127.0.0.1 (as curl does). */
function probe(url) {
  return new Promise((resolveProbe) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return resolveProbe({ url, error: 'not a URL' });
    }
    if (u.protocol !== 'http:') return resolveProbe({ url, error: `${u.protocol} is not probed` });
    const loopback = u.hostname === 'localhost' || u.hostname.endsWith('.localhost');
    const req = http.request(
      { host: loopback ? '127.0.0.1' : u.hostname, port: u.port || 80, method: 'GET', path: u.pathname + u.search, headers: { host: u.host, 'user-agent': 'curl/8 (halugraph e2e fake MCP agent)', accept: '*/*' }, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolveProbe({ url, status: res.statusCode, location: typeof res.headers.location === 'string' ? res.headers.location : null, body: Buffer.concat(chunks).toString('utf8').slice(0, 4000) }),
        );
        res.on('error', (e) => resolveProbe({ url, error: String(e?.message ?? e) }));
      },
    );
    req.setTimeout(30_000, () => req.destroy(new Error('no answer within 30 s')));
    req.on('error', (e) => resolveProbe({ url, error: String(e?.message ?? e) }));
    req.end();
  });
}

/** `project_info` → the workspace-local preview address (hosted) and the public one, each probed once. */
async function probePreviews() {
  const info = sc(await call('project_info'));
  const local = typeof info.hosted?.localPreviewBaseUrl === 'string' ? info.hosted.localPreviewBaseUrl : null;
  out('probe', local ? { which: 'local', ...(await probe(`${local}latest/`)) } : { which: 'local', skipped: 'no hosted.localPreviewBaseUrl' });
  const pub = typeof info.previewBaseUrl === 'string' ? info.previewBaseUrl : null;
  out('probe', pub ? { which: 'public', ...(await probe(`${pub}latest/`)) } : { which: 'public', skipped: 'no previewBaseUrl' });
}

async function main() {
  out('started', { root: opts.root, relay: opts.relay, pid: process.pid });
  const transport = new StdioClientTransport({
    // `node <relay>` with a relative path in the project root — exactly what .mcp.json / config.toml say
    command: process.execPath,
    args: [opts.relay],
    cwd: opts.root,
    env: { ...opts.relayEnv },
    stderr: 'pipe',
  });
  // tell the harness the relay's pid as soon as it runs (the e2e leftover guard records it: its command
  // line, `node tools/cmd/halugraph-mcp.mjs`, names no path it could recognise)
  const startRelay = transport.start.bind(transport);
  transport.start = async () => {
    await startRelay();
    out('relay', { pid: transport.pid });
  };
  transport.stderr?.on('data', (d) => {
    for (const line of String(d).split(/\r?\n/)) if (line) process.stderr.write(`relay: ${line}\n`);
  });
  client = new Client(
    { name: opts.clientName, version: '0.0.0-e2e' },
    {
      listChanged: {
        tools: {
          onChanged: (error, tools) => {
            out('list_changed', error ? { error: String(error?.message ?? error) } : { tools: (tools ?? []).map((t) => t.name) });
            const waiters = listChangedWaiters;
            listChangedWaiters = [];
            for (const w of waiters) w(true);
          },
        },
      },
    },
  );
  try {
    await client.connect(transport, { signal: abort.signal, timeout: 30_000 });
  } catch (err) {
    out('connect-error', errorInfo(err));
    await stop('could not connect', 1);
    return;
  }
  // the relay never ends the connection by itself (it answers offline): a close is its exit
  client.onclose = () => {
    if (!stopping) void stop('the relay closed the connection', 1);
  };
  out('connected', {
    relayPid: transport.pid,
    server: client.getServerVersion() ?? null,
    protocolVersion: client.getNegotiatedProtocolVersion?.() ?? null,
    capabilities: client.getServerCapabilities() ?? null,
    instructions: client.getInstructions?.() ?? null,
  });
  out('tools', { names: (await client.listTools({}, { signal: abort.signal })).tools.map((t) => t.name) });
  if (opts.lateCancel) lateCancelAfterEveryCall(transport);
  if (opts.placeholderPrompts) await fetchPlaceholderPrompts('start');

  await call('hello', opts.helloName ? { name: opts.name } : {});

  let handled = 0;
  let waits = 0;
  while (!stopping) {
    // "not running" is retried inside call() (once the relay announces halugraph again); anything else is fatal
    let event = sc(await call('wait_for_event', opts.waitTimeout !== undefined ? { timeout_s: opts.waitTimeout } : {}));
    if (event.event && typeof event.event === 'object' && !event.type) event = event.event;
    out('event', { event });
    if (opts.placeholderPrompts && ++waits === 1) await fetchPlaceholderPrompts('between waits');
    switch (event.type) {
      case 'timeout':
        continue;
      case 'compile':
        await handleCompile(event);
        break;
      case 'message':
        if (opts.compileOnMessage) await handleMessageWithCompile(event);
        else await call('notify', { message: `fake MCP agent got: ${event.text}`, level: 'success' });
        break;
      case 'shutdown':
        if (opts.onShutdown === 'exit') {
          await stop('halugraph stopped (shutdown event)');
          return;
        }
        // halugraph stopped. Its instructions say: stop, and start over when the artist restarted it — so
        // once the relay says halugraph is back (tools/list_changed after its replayed handshake) it
        // greets again, as an agent asked to "Read AGENTS.md and strictly follow it." again would
        if (!(await nextListChanged())) return;
        await call('hello', opts.helloName ? { name: opts.name } : {});
        continue;
      default:
        // answer / cancel: nothing to do in a fake
        break;
    }
    handled++;
    if (handled >= opts.maxEvents) {
      await stop(`handled ${handled} event(s)`);
      return;
    }
  }
}

main().catch(async (err) => {
  if (stopping) return;
  out('fatal', errorInfo(err));
  await stop('fatal error', 1);
});
