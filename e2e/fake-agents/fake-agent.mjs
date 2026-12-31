/**
 * A fake agent CLI for tests (spec §11 "Tests"): stands in for `claude` / `codex` / *(OpenCode)* `opencode` on the
 * server's PATH, so the launcher can be tested without a real agent, an account or a model. The wrappers next to
 * this file (`claude`, `codex`, `opencode` — sh; `claude.cmd`, `codex.cmd`, `opencode.cmd` — Windows) run it as
 * `node fake-agent.mjs <agent> …`.
 *
 *  - `--version` prints what the real CLI prints: `$HLG_FAKE_CLAUDE_VERSION` (default "2.1.285 (Claude
 *    Code)") / `$HLG_FAKE_CODEX_VERSION` (default "codex-cli 0.159.2"; "0.1.2504251709" = the obsolete CLI) /
 *    *(OpenCode)* `$HLG_FAKE_OPENCODE_VERSION` (default "1.18.34"; also `-v`), each printed verbatim — "0.0.55" is
 *    the archived Go `opencode`, "opencode-ai's postinstall script was not run" a broken npm install.
 *  - Anything else is a launch: it prints `fake <agent>: started with: <args>` in the terminal, appends
 *    `{agent, args, cwd}` as one JSON line to `$HLG_FAKE_AGENT_LOG` (when set), then acts as a minimal agent
 *    through the project's REAL python client (run from the current folder, the project root):
 *    `hello --name "Fake Claude Code"` (or "Fake Codex", "Fake OpenCode"), then a `wait` loop. A `message` event
 *    is answered with `notify "fake <agent> got: <text>"`; a `shutdown` event or exit code 3 (halugraph stopped)
 *    ends it. The Agent panel therefore shows it connected.
 *  - *(OpenCode)* `opencode` keeps the real argument contract (OpenCode 1.18.34, measured), parsed like its yargs:
 *    `--prompt <text>` (or `--prompt=<text>`) is the first message, other flags may come before it; the first
 *    leftover positional is THE FOLDER TO OPEN — one that is not an existing folder (a prompt passed bare) prints
 *    `Error: Failed to change directory to <cwd>/<arg>`, exits 0 like the real one and is logged with
 *    `refused: true`, so a launch line that passes the prompt bare fails the test that drives it. Without
 *    `--prompt` (the launcher's line while no model is set up) it says it waits, reads one line from its input
 *    (the prompt the artist types; printed as `fake opencode: prompt typed: <line>`), then says hello.
 *  - *(halugraph AI, spec §13.17)* `opencode` started with `OPENCODE_CONFIG` naming a config with the `halugraph`
 *    provider (what the workspace's launcher `/tmp/halugraph-ai/opencode` exports) talks to halugraph AI like OpenCode's
 *    `@ai-sdk/google` does: it reads `provider.halugraph.options.baseURL` and the key behind `apiKey: "{file:<path>}"`
 *    and POSTs `<baseURL>/models/<model>:streamGenerateContent?alt=sse` (`x-goog-api-key`, JSON; the model from
 *    `--model halugraph/<model>`, else the config's) with
 *    `{"contents":[{"role":"user","parts":[…]}],"generationConfig":{"maxOutputTokens":32000,"thinkingConfig":{"thinkingLevel":"high"}}}`
 *    — `high`, so a test sees the broker set `medium`. One request ("step") for the first prompt (with the project's
 *    `AGENTS.md`, as OpenCode reads it), one per `message` event (the message only), and two per `compile` event (after
 *    `compile start`: `AGENTS.md` and `process/compile.md` each time, so a compile step costs more than the smallest
 *    reservation; both answered → `compile done --failed`, the fake builds nothing). It prints
 *    `fake opencode: halugraph AI said: <text>` or `fake opencode: halugraph AI refused: <message>` and appends
 *    `{agent, ai: {step, status, text, reason?}}` to `$HLG_FAKE_AGENT_LOG` (`reason`: the error's ErrorInfo,
 *    `cloud-ai-<code>`). A refusal stops what it was doing, like OpenCode: no `notify`, the compile stays started; a
 *    refused first prompt sends no `hello` and waits for a typed line to send again. Statuses OpenCode retries (408,
 *    429, ≥ 500) are retried up to 4 times. Its launch record carries `opencodeConfig` (the path) — only then.
 *    *(the local model)* With `--model halugraph-local/<model>` the same steps go to that provider's `<baseURL>/chat/completions` in OpenAI's
 *    chat format, with a tool, as a step of OpenCode's has; the lines and the log are the same, with `local: true` in `ai`.
 *
 *  - *(assistants, spec §13.19)* With `HLG_FAKE_TALKS=1` (`npm run dev:cloud -- --fake-agents`, `assistant:try --talk`) it answers a
 *    message like an agent that works: "delete" → a question only the window answers; "build" → a question ("Double jump too?"), a real
 *    `compile request`, the build (one page), a reply longer than an assistant gets at once; else a short reply.
 *
 * Plain JavaScript, no imports from the repo (it runs inside the terminal session's shell).
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const NAMES = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' };
const VERSIONS = { claude: '2.1.285 (Claude Code)', codex: 'codex-cli 0.159.2', opencode: '1.18.34' };
/** *(OpenCode)* The TUI options of `opencode [project]` that take a value (1.18.34 `--help`); the rest are switches. */
const OPENCODE_VALUE_FLAGS = new Set(['--prompt', '--model', '-m', '--session', '-s', '--agent', '--port', '--hostname', '--log-level', '--cors', '--mdns-domain', '--variant']);

const [agent, ...args] = process.argv.slice(2);
if (!Object.hasOwn(NAMES, agent ?? '')) {
  console.error(`fake-agent: unknown agent "${agent}"`);
  process.exit(2);
}
if (args[0] === '--version' || (agent === 'opencode' && args[0] === '-v')) {
  console.log(process.env[`HLG_FAKE_${agent.toUpperCase()}_VERSION`] || VERSIONS[agent]);
  process.exit(0);
}

function logLaunch(extra = {}) {
  // (halugraph AI) the config OpenCode was started with, only when there is one (plain launch records stay as they were)
  const config = process.env.OPENCODE_CONFIG ? { opencodeConfig: process.env.OPENCODE_CONFIG } : {};
  if (process.env.HLG_FAKE_AGENT_LOG) appendFileSync(process.env.HLG_FAKE_AGENT_LOG, JSON.stringify({ agent, args, cwd: process.cwd(), ...config, ...extra }) + '\n');
}

/** *(halugraph AI)* One step's outcome, appended to the launch log (`{agent, ai: {step, status, text, reason?}}`). */
function logAi(ai) {
  if (process.env.HLG_FAKE_AGENT_LOG) appendFileSync(process.env.HLG_FAKE_AGENT_LOG, JSON.stringify({ agent, ai }) + '\n');
}

/** *(OpenCode)* `opencode`'s command line, parsed like its yargs: `{ prompt, folder, model }` (undefined when absent). */
function parseOpenCode(argv) {
  let prompt;
  let model;
  const positionals = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (a.startsWith('-') && a !== '-') {
      const value = eq > 0 ? a.slice(eq + 1) : OPENCODE_VALUE_FLAGS.has(flag) ? (argv[++i] ?? '') : undefined;
      if (flag === '--prompt') prompt = value;
      if (flag === '--model' || flag === '-m') model = value;
      continue;
    }
    positionals.push(a);
  }
  return { prompt, folder: positionals[0], model };
}

/** *(OpenCode)* One line the artist types into the tab (or a pipe gives); null: the input ended first. */
function readTypedLine() {
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, terminal: false });
    let got = null;
    rl.once('line', (text) => {
      got = text;
      rl.close();
    });
    rl.once('close', () => {
      process.stdin.pause();
      done(got);
    });
  });
}

// ---------------------------------------------------------------------------------------------------------
// (halugraph AI, spec §13.17) OpenCode with the workspace's halugraph AI provider
// ---------------------------------------------------------------------------------------------------------

/**
 * The halugraph AI provider of `$OPENCODE_CONFIG` → `{url, key, model}` (`url` = `<baseURL>/models/<model>:…`), or
 * `{problem}` when the config names it but it cannot be used (OpenCode's own error then), or null (no such config: the
 * fake is OpenCode with your own AI).
 */
function halugraphAi(modelArg) {
  const path = process.env.OPENCODE_CONFIG;
  if (!path) return null;
  let config;
  try {
    config = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null; // OpenCode reads a missing or broken OPENCODE_CONFIG as empty: no halugraph provider
  }
  // (the local model) its own provider, only when the command line names it: nothing else may lead there
  const local = typeof modelArg === 'string' && modelArg.startsWith('halugraph-local/');
  const id = local ? 'halugraph-local' : 'halugraph';
  const provider = config?.provider?.[id];
  if (!provider || typeof provider !== 'object') return null;
  const baseURL = String(provider.options?.baseURL ?? '').replace(/\/+$/, '');
  const ref = /^\{file:(.+)\}$/.exec(String(provider.options?.apiKey ?? ''));
  const fromArg = typeof modelArg === 'string' && modelArg.startsWith(`${id}/`) ? modelArg.slice(id.length + 1) : undefined;
  const fromConfig = typeof config.model === 'string' && config.model.startsWith('halugraph/') ? config.model.slice('halugraph/'.length) : undefined;
  const model = fromArg ?? fromConfig ?? Object.keys(provider.models ?? {})[0];
  if (!baseURL.startsWith('http://') || !model) return { problem: `the halugraph provider in ${path} has no baseURL or model` };
  if (!ref) return { problem: `the halugraph provider in ${path} has no {file:} key` };
  let key;
  try {
    key = readFileSync(ref[1], 'utf8').trim();
  } catch (e) {
    return { problem: `bad file reference: ${ref[1]} (${e.code ?? e.message})` }; // what OpenCode says
  }
  if (local) return { url: `${baseURL}/chat/completions`, key, model, local };
  return { url: `${baseURL}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, key, model };
}

/** A file of the project as OpenCode's read tool gives it to the model ('' when missing). */
function projectFile(name) {
  try {
    return `<file path="${name}">\n${readFileSync(name, 'utf8')}\n</file>`;
  } catch {
    return '';
  }
}

/** One POST → `{status, body, retryAfter}`; `status` 0 when nothing answered (`body` = the error). */
function post({ url, key, local }, body) {
  return new Promise((done) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': data.length, ...(local ? { authorization: `Bearer ${key}` } : { 'x-goog-api-key': key }), 'user-agent': `fake-opencode (ai-sdk/${local ? 'openai-compatible' : 'google'})` }, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => done({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), retryAfter: Number(res.headers['retry-after']) }));
      res.on('error', (e) => done({ status: 0, body: e.message }));
    });
    req.setTimeout(120_000, () => req.destroy(new Error('no answer within 120 s')));
    req.on('error', (e) => done({ status: 0, body: e.message }));
    req.end(data);
  });
}

/** The text of an SSE answer: every `data:` event's candidate parts, thoughts left out; (the local model) its choices' content. */
function sseText(raw) {
  let text = '';
  for (const event of raw.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) continue;
    try {
      const answer = JSON.parse(data);
      text += answer?.choices?.[0]?.delta?.content ?? '';
      for (const part of answer?.candidates?.[0]?.content?.parts ?? []) if (!part.thought && typeof part.text === 'string') text += part.text;
    } catch {
      // not JSON: skipped, as the AI SDK does
    }
  }
  return text.trim();
}

/** Google's error JSON → `{text, reason}` (`reason`: the ErrorInfo's, e.g. `cloud-ai-budget-user`). */
function errorOf(raw) {
  try {
    const e = JSON.parse(raw)?.error;
    const info = (e?.details ?? []).find((d) => typeof d?.reason === 'string');
    return { text: typeof e?.message === 'string' ? e.message : raw.slice(0, 300), ...(info ? { reason: info.reason } : {}) };
  } catch {
    return { text: raw.slice(0, 300) };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One step: the request OpenCode would send for `parts` (texts) → true when answered. Prints what halugraph AI said or
 * why it refused, logs `{ai: {step, status, text, reason?}}`. Retries what OpenCode retries (408, 429, ≥ 500; at most 4).
 */
async function aiStep(ai, step, parts) {
  if (ai.problem) {
    console.log(`fake ${agent}: halugraph AI failed: ${ai.problem}`);
    logAi({ step, status: 0, text: ai.problem });
    return false;
  }
  const texts = parts.filter((t) => t !== '');
  const body = ai.local
    ? {
        model: ai.model,
        max_tokens: 32000,
        messages: [{ role: 'user', content: texts.map((text) => ({ type: 'text', text })) }],
        tools: [{ type: 'function', function: { name: 'read', description: 'Reads a file.', parameters: { type: 'object', properties: { filePath: { type: 'string' } } } } }],
        stream: true,
        stream_options: { include_usage: true },
      }
    : {
        contents: [{ role: 'user', parts: texts.map((text) => ({ text })) }],
        generationConfig: { maxOutputTokens: 32000, thinkingConfig: { thinkingLevel: 'high' } },
      };
  for (let attempt = 0; ; attempt++) {
    const r = await post(ai, body);
    if (r.status >= 200 && r.status < 300) {
      const text = sseText(r.body);
      console.log(`fake ${agent}: halugraph AI said: ${text}`);
      logAi({ step, status: r.status, text, ...(ai.local ? { local: true } : {}) });
      return true;
    }
    const retried = r.status === 0 || r.status === 408 || r.status === 429 || r.status >= 500;
    const { text, reason } = r.status === 0 ? { text: r.body } : errorOf(r.body);
    if (retried && attempt < 4) {
      console.log(`fake ${agent}: halugraph AI answered ${r.status}, retrying: ${text}`);
      await sleep(Math.min(Number.isFinite(r.retryAfter) ? r.retryAfter * 1000 : 1000, 2000));
      continue;
    }
    console.log(`fake ${agent}: halugraph AI refused: ${text}`);
    logAi({ step, status: r.status, text, ...(ai.local ? { local: true } : {}), ...(reason ? { reason } : {}) });
    return false;
  }
}

let typedPrompt = false;
let firstPrompt;
let ai = null;
if (agent === 'opencode') {
  const { prompt, folder, model } = parseOpenCode(args);
  firstPrompt = prompt;
  ai = halugraphAi(model);
  if (folder !== undefined) {
    const dir = resolve(process.cwd(), folder);
    let isDir = false;
    try {
      isDir = statSync(dir).isDirectory();
    } catch {
      // missing
    }
    if (!isDir) {
      // what OpenCode 1.18.34 prints for `opencode "Read AGENTS.md and strictly follow it."` — and it exits 0
      logLaunch({ refused: true });
      // (exit once written: a Windows console stream is asynchronous)
      await new Promise((done) => process.stderr.write(`Error: Failed to change directory to ${dir}\n`, done));
      process.exit(0);
    }
    process.chdir(dir);
  }
  typedPrompt = prompt === undefined;
}

console.log(`fake ${agent}: started with: ${args.join(' ')}`);
logLaunch();

// ---------------------------------------------------------------------------------------------------------
// (mobile first, spec §11.1) the first start: a menu, a sign-in link and a code, the trust question
// ---------------------------------------------------------------------------------------------------------

/** What the sign-in page would show after signing in: the only code the fake takes. */
const SIGN_IN_CODE = 'FAKE-1234#state-5678';
const SIGN_IN_URL = 'https://sign-in.invalid/oauth/authorize?code=true&client_id=00000000-1111-2222-3333-444444444444&response_type=code&redirect_uri=https%3A%2F%2Fsign-in.invalid%2Fcallback&scope=user%3Aprofile+user%3Asessions&code_challenge_method=S256&state=state-5678';

/** The next piece of raw input. */
const readRaw = () => new Promise((done) => process.stdin.once('data', (d) => done(d.toString('utf8'))));

/** A menu drawn like the real CLIs' (moved with the arrow keys, taken with Enter) → the chosen index. */
async function choose(title, options) {
  console.log(`\r\n ${title}\r\n`);
  let at = 0;
  const draw = () => process.stdout.write(options.map((o, i) => `\x1b[2K ${i === at ? '\x1b[36m❯' : ' '} ${i + 1}. ${o}\x1b[0m\r\n`).join(''));
  draw();
  for (;;) {
    const data = await readRaw();
    if (data === '\x03') process.exit(130);
    // eslint-disable-next-line no-control-regex
    for (const [key] of data.matchAll(/\x1b[[O][AB]|\r/g)) {
      if (key === '\r') return at;
      at = Math.max(0, Math.min(options.length - 1, at + (key.endsWith('A') ? -1 : 1)));
    }
    process.stdout.write(`\x1b[${options.length}A`);
    draw();
  }
}

async function firstStart() {
  process.stdin.setRawMode?.(true);
  // application cursor keys, as many programs ask for them: an arrow is then another sequence
  process.stdout.write('\x1b[?1h\x1b[?2004h');
  const method = await choose('Select login method:', ['Account with a subscription', 'API key', 'Another provider']);
  if (method === 0) {
    // the program breaks the address itself, one column in, so for the terminal each piece is a line of its own
    const width = (process.stdout.columns || 80) - 2;
    console.log(`\r\n Open this address to sign in:\r\n\r\n${SIGN_IN_URL.match(new RegExp(`.{1,${width}}`, 'g')).map((part) => ` ${part}`).join('\r\n')}\r\n\r\n Paste the code here and press Enter:\r`);
    let typed = '';
    while (typed !== SIGN_IN_CODE) {
      typed = '';
      while (!typed.includes('\r')) {
        const data = await readRaw();
        if (data === '\x03') process.exit(130);
        // eslint-disable-next-line no-control-regex
        const text = data.replace(/\x1b\[20[01]~/g, '');
        process.stdout.write(text.replace('\r', '\r\n'));
        typed += text;
      }
      typed = typed.slice(0, typed.indexOf('\r')).trim();
      if (typed !== SIGN_IN_CODE) console.log(` Invalid code: ${typed}\r`);
    }
    console.log(` Signed in with a subscription.\r`);
  } else console.log(` Signed in with method ${method + 1}.\r`);
  // as newer versions of Claude Code: the answer that ends it comes first
  const trust = await choose('Do you trust the files in this folder?', ['No, exit', 'Yes, I trust this folder']);
  process.stdout.write('\x1b[?1l\x1b[?2004l');
  process.stdin.setRawMode?.(false);
  process.stdin.pause();
  if (trust === 0) process.exit(0);
}

if (existsSync(join('agents', 'tmp', 'fake-first-start'))) await firstStart();

// like the real CLIs in a folder they have not seen: nothing else happens before the answer
if (existsSync(join('agents', 'tmp', 'fake-asks-first'))) {
  console.log(`fake ${agent}: do you trust this folder? Press Enter`);
  if ((await readTypedLine()) === null) process.exit(1);
}

if (typedPrompt) {
  // *(OpenCode)* started without a first prompt (no model set up): the artist types it into the tab
  console.log(`fake ${agent}: no first prompt — type it and press Enter`);
  const line = await readTypedLine();
  if (line === null) {
    console.log(`fake ${agent}: the input ended before a prompt was typed`);
    process.exit(1);
  }
  console.log(`fake ${agent}: prompt typed: ${line.trim()}`);
  firstPrompt = line.trim();
}

if (ai) {
  // (halugraph AI) the first prompt goes to the model first (it then tells OpenCode to say hello); refused → OpenCode
  // waits for the artist: each typed line is sent again, until one is answered
  let answered = await aiStep(ai, 'start', [projectFile('AGENTS.md'), firstPrompt ?? '']);
  while (!answered) {
    console.log(`fake ${agent}: type a line to send it again`);
    const line = await readTypedLine();
    if (line === null) process.exit(0);
    answered = await aiStep(ai, 'start', [projectFile('AGENTS.md'), line.trim()]);
  }
}

/** Run the project's client; returns {code, json}. */
function client(...argv) {
  const win = process.platform === 'win32';
  const r = win
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${join('tools', 'cmd', 'halugraph-client.cmd')} ${argv.map((a) => `"${a}"`).join(' ')}"`], {
        encoding: 'utf8',
        windowsVerbatimArguments: true,
        windowsHide: true,
      })
    : spawnSync(join('tools', 'cmd', 'halugraph-client'), argv, { encoding: 'utf8' });
  let json = null;
  try {
    json = JSON.parse(r.status === 0 ? r.stdout : r.stderr);
  } catch {
    // not JSON
  }
  // (no client here — a launch outside a project — is a spawn error: no stderr, a message)
  return { code: r.status, json, stderr: r.stderr ?? r.error?.message ?? '' };
}

const hello = client('hello', '--name', `Fake ${NAMES[agent]}`);
if (hello.code !== 0) {
  console.log(`fake ${agent}: hello failed (${hello.code}): ${hello.stderr.trim()}`);
  process.exit(1);
}
console.log(`fake ${agent}: connected to ${hello.json?.project?.hlg?.name ?? 'halugraph'}`);
client('status', 'agent', 'Ready', '--state', 'idle');

const talks = process.env.HLG_FAKE_TALKS === '1';
/** *(assistants)* What the finished build is reported with. */
let report = '';
function talk(text) {
  if (/\bdelete\b/i.test(text)) {
    const r = client('ask', '[in the window] Delete the old levels?', '--choice', 'Delete', '--choice', 'Keep', '--timeout', '300');
    client('notify', r.json?.action === 'Delete' ? 'The old levels are gone.' : 'I kept the old levels.');
    return;
  }
  if (!/\bbuild\b/i.test(text)) {
    client('notify', /\bundo\b/i.test(text) ? 'I took the last change back.' : 'The jump is a third higher now.');
    return;
  }
  const r = client('ask', 'Double jump too?', '--choice', 'Yes', '--choice', 'No', '--timeout', '300');
  const what = r.json?.action === 'Yes' ? 'with a double jump' : 'without a double jump';
  report = `The build worked, ${what}. ` + Array.from({ length: 12 }, (_, i) => `Level ${i + 1}: I checked every platform, and each can be reached with the new jump.`).join(' ');
  const asked = client('compile', 'request', '--reason', 'the user asked for it');
  if (asked.code !== 0) client('notify', `The build was refused: ${asked.stderr.trim().slice(0, 200)}`, '--level', 'error');
}
function build(event) {
  const id = event.compileId;
  client('compile', 'start', id);
  client('compile', 'progress', id, 'Writing the page', '--progress', '0.5');
  const dir = String(event.paths?.build ?? join('agents', 'compiles', 'build', id));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><title>built by the fake agent</title><h1>Jump</h1>');
  client('compile', 'done', id, '--summary', 'one page');
  client('notify', report || 'The build worked.');
}

for (let failures = 0; failures < 20; ) {
  const r = client('wait', '--timeout', '20');
  if (r.code === 3) {
    console.log(`fake ${agent}: halugraph stopped`);
    process.exit(0);
  }
  if (r.code !== 0) {
    failures++;
    continue;
  }
  failures = 0;
  const event = r.json ?? {};
  if (event.type === 'shutdown') {
    console.log(`fake ${agent}: shutdown`);
    process.exit(0);
  }
  if (event.type === 'message') {
    console.log(`fake ${agent}: message: ${event.text}`);
    // (halugraph AI) one step per message; a refusal ends the turn (no notify)
    if (ai && !(await aiStep(ai, 'message', [event.text ?? '']))) continue;
    if (talks) {
      talk(String(event.text ?? ''));
      continue;
    }
    client('notify', `fake ${agent} got: ${event.text}`, '--level', 'success');
  }
  if (talks && !ai && event.type === 'compile' && typeof event.compileId === 'string') build(event);
  if (ai && event.type === 'compile' && typeof event.compileId === 'string') {
    // (halugraph AI) a compile: started, then two steps (each with the manual it follows); both answered → failed (the
    // fake builds nothing); a refusal leaves it started, as OpenCode stopped by halugraph AI does
    const id = event.compileId;
    console.log(`fake ${agent}: compile ${id}`);
    client('compile', 'start', id);
    const manual = [projectFile('AGENTS.md'), projectFile(join('process', 'compile.md'))];
    if (!(await aiStep(ai, 'compile-plan', [...manual, `Compile ${id}: plan.`]))) continue;
    if (!(await aiStep(ai, 'compile-build', [...manual, `Compile ${id}: build.`]))) continue;
    client('compile', 'done', id, '--failed', '--summary', 'fake opencode builds nothing');
  }
  if (ai && event.type === 'cancel') console.log(`fake ${agent}: cancel ${event.compileId ?? ''}`.trim());
}
console.log(`fake ${agent}: giving up after repeated failures`);
process.exit(1);
