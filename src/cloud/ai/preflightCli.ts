/**
 * `halugraph-cloud ai preflight --key-file <file>` (spec §13.17 The broker): before users can reach halugraph AI's models, the
 * owner asks Google whether each model of cloud.yaml takes what the broker and OpenCode send. **It calls Google with the real key
 * and costs a little** (at most about $0.20 for Gemini Helium and Gemini 4 Carbon together); halugraph does not meter it.
 *
 * Every request goes through the broker's own parts: the scanner, the rewrite (the model's thinking level, the safety label,
 * `store: false`), `callGemini` with `ai.upstream_ip`, as a stream. Per model, in this order:
 *
 *   (a) a question that forces one call of the declared function `ping`;
 *   (b) the same conversation with the model's turn as it came, signatures included, and the function's response, both without an
 *       `id`, as OpenCode sends them;
 *   (c) only when (b) is a 400: (b) with matching ids.
 *
 * (a) and (b) fine, each with a count of its input tokens → the model passes. (b) a 400 and (c) fine → Google requires the ids, which halugraph does not add. Anything else,
 * or (a) without a call of `ping` → inconclusive, with Google's cleaned message. One line per model; never the key.
 *
 * Exit codes: 0 every model passed; 1 otherwise, or nothing could be asked; 2 a usage error.
 *
 * A test gives a loopback upstream (the fake Gemini); without one the address is Google's, so no test runs it past its argument and
 * file checks without `io.upstream`.
 */
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { cleanAiText, usageFromMetadata } from '../../shared/halugraphAi';
import { aiModelsOf } from '../aiAccess';
import { aiSafetyId } from '../aiKey';
import { DEFAULT_CONFIG_PATH, loadCloudConfig } from '../config';
import type { AiConfig, AiModelConfig } from '../contracts';
import { AI_SEND_SAFETY_ID, AI_SEND_STORE_FALSE } from './broker';
import { buildAiRequest, scanAiRequest } from './scan';
import { readGeminiKeyFile } from './server';
import { callGemini, cleanGoogleMessage, googleError, GOOGLE_GEMINI_ORIGIN, upstreamOriginProblem } from './upstream';

export const AI_PREFLIGHT_HELP = `usage: halugraph-cloud ai preflight --key-file <file> [--config <cloud.yaml>]

Asks Google whether each model of cloud.yaml's ai: works as halugraph AI uses it (spec §13.17): two or three short
requests per model, with a function call and its answer. It uses the real key and costs a little (at most about $0.20
for Gemini Helium and Gemini 4 Carbon together), which halugraph does not meter. The key is never shown.
  --key-file <file>  Google's key, alone in a regular file
  --config <file>    cloud.yaml (default ${DEFAULT_CONFIG_PATH})
Exit 0: every model passed.`;

/** The most output tokens of request (a), and of (b) and (c). */
const CALL_TOKENS = 4096;
const ANSWER_TOKENS = 1024;
/** The longest wait for one answer. */
const REQUEST_MS = 180_000;
const MAX_ANSWER_BYTES = 8 * 1024 * 1024;

export interface AiPreflightIo {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** Tests: the fake Gemini instead of Google; loopback only (else exit 1). */
  upstream?: { origin: string; family: 4 | 6 };
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

/** One answer: the model's parts in order, whether it ended properly and whether its usage counts the input (the meter needs it), or why there is none (`status` 0: no answer at all). */
type Answer = { ok: true; parts: Obj[]; finished: boolean; metered: boolean } | { ok: false; status: number; message: string };

/** The `data:` events of a whole SSE text. */
function eventsOf(text: string): Obj[] {
  return text.split(/\r?\n\r?\n/).flatMap((event) => {
    const data = event.split(/\r?\n/).flatMap((l) => (l.startsWith('data:') ? [l.slice(5)] : []));
    try {
      const v: unknown = JSON.parse(data.join('\n'));
      return isObj(v) ? [v] : [];
    } catch {
      return [];
    }
  });
}

/** Google's message for the operator: the key taken out first, then as every message of Google is cleaned. */
function saidBy(text: string, key: string): string {
  return cleanGoogleMessage((googleError(text)?.message ?? '').replaceAll(key, '[redacted]')) || 'no message';
}

async function readAll(res: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of res) {
    n += (c as Buffer).length;
    if (n > MAX_ANSWER_BYTES) throw new Error('the answer is too large');
    chunks.push(c as Buffer);
  }
  if (!res.complete) throw new Error('the answer was cut');
  return Buffer.concat(chunks).toString('utf8');
}

const PING = { name: 'ping', description: 'Answers with the text it was given.', parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } };
const QUESTION = { role: 'user', parts: [{ text: 'Call the function ping once with the text "hello". Then say in one short sentence what it answered.' }] };
const FORCED = { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [PING.name] } };

/** The parts of a model's turn as OpenCode sends them back: text and calls with their signatures, no call with an id. */
function turnOf(parts: readonly Obj[]): Obj[] {
  return parts.map((p) => {
    const out: Obj = {};
    for (const k of ['text', 'thought', 'thoughtSignature']) if (p[k] !== undefined) out[k] = p[k];
    if (isObj(p.functionCall)) out.functionCall = { name: p.functionCall.name, args: p.functionCall.args ?? {} };
    return out;
  });
}

/** The conversation after the call: the model's turn and one response per call, with matching ids or without any. */
function answered(turn: readonly Obj[], ids: boolean): Obj[] {
  const responses: Obj[] = [];
  const model = turn.map((p) => {
    if (!isObj(p.functionCall)) return p;
    const id = ids ? { id: `hlg-${responses.length + 1}` } : {};
    const { name } = p.functionCall;
    responses.push({ functionResponse: { ...id, name, response: { name, content: 'hello' } } });
    return { ...p, functionCall: { ...id, ...p.functionCall } };
  });
  return [QUESTION, { role: 'model', parts: model }, { role: 'user', parts: responses }];
}

export async function runAiPreflight(argv: readonly string[], io: AiPreflightIo = {}): Promise<number> {
  const out = io.stdout ?? ((l: string) => console.log(l));
  const err = io.stderr ?? ((l: string) => console.error(l));
  const say = (l: string) => err(`halugraph-cloud ai preflight: ${l}`);
  let keyFile: string | null = null;
  let configPath = DEFAULT_CONFIG_PATH;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      out(AI_PREFLIGHT_HELP);
      return 0;
    }
    if (a !== '--key-file' && a !== '--config') {
      // not repeated: it could hold the key
      say('unknown option: only --key-file and --config are taken');
      err(AI_PREFLIGHT_HELP);
      return 2;
    }
    const v = argv[++i];
    if (v === undefined || v === '' || v.startsWith('--')) {
      say(`${a} wants a file`);
      return 2;
    }
    if (a === '--config') configPath = v;
    else keyFile = v;
  }
  if (keyFile === null) {
    say('--key-file is missing');
    err(AI_PREFLIGHT_HELP);
    return 2;
  }

  let ai: AiConfig | null;
  try {
    ai = (await loadCloudConfig(configPath)).ai ?? null;
  } catch (e) {
    say(`${configPath}: ${(e as Error).message}`);
    return 1;
  }
  if (!ai) {
    say(`no ai: in ${configPath}`);
    return 1;
  }
  const key = await readGeminiKeyFile(keyFile);
  if (key === null || key === 'malformed') {
    say(key === null ? 'the key file does not exist (--key-file wants its path, not the key)' : 'the key file cannot be used: it must be a regular file (no link) that holds only the key, and you must be able to read it (sudo)');
    return 1;
  }
  const upstream = io.upstream ?? { origin: GOOGLE_GEMINI_ORIGIN, family: ai.upstreamIp === 'ipv4' ? (4 as const) : (6 as const) };
  const problem = upstreamOriginProblem(upstream.origin, io.upstream === undefined);
  if (problem) {
    say(problem);
    return 1;
  }

  const agent: http.Agent = upstream.origin.startsWith('https:') ? new https.Agent({ keepAlive: true }) : new http.Agent({ keepAlive: true });
  const safetyId = aiSafetyId(randomBytes(32), 1);
  const ask = async (m: AiModelConfig, contents: Obj[], maxOutputTokens: number, forced: boolean): Promise<Answer> => {
    const raw = Buffer.from(JSON.stringify({ contents, tools: [{ functionDeclarations: [PING] }], ...(forced ? { toolConfig: FORCED } : {}), generationConfig: { thinkingConfig: { includeThoughts: true } } }));
    const scan = scanAiRequest(raw);
    if (!scan.ok) return { ok: false, status: 0, message: `halugraph AI itself refuses the request: ${scan.message}` };
    const body = buildAiRequest(raw, scan, {
      maxOutputTokens: Math.min(maxOutputTokens, ai.maxOutputTokens),
      thinking: m.thinking,
      ...(AI_SEND_SAFETY_ID ? { safetyId } : {}),
      ...(AI_SEND_STORE_FALSE ? { store: false } : {}),
    });
    const signal = AbortSignal.timeout(REQUEST_MS);
    try {
      const res = await callGemini({ ...upstream, key, model: m.model, method: 'streamGenerateContent', body, signal, headersMs: REQUEST_MS, agent, version: 'preflight' });
      const status = res.statusCode ?? 0;
      const text = await readAll(res);
      if (status < 200 || status > 299) return { ok: false, status, message: saidBy(text, key) };
      const events = eventsOf(text);
      const candidates = events.flatMap((e) => (Array.isArray(e.candidates) ? e.candidates.slice(0, 1).filter(isObj) : []));
      const parts = candidates.flatMap((c) => (isObj(c.content) && Array.isArray(c.content.parts) ? c.content.parts.filter(isObj) : []));
      return { ok: true, parts, finished: candidates.some((c) => typeof c.finishReason === 'string' && c.finishReason !== ''), metered: events.some((e) => (usageFromMetadata(e.usageMetadata)?.prompt ?? 0) > 0) };
    } catch (e) {
      return { ok: false, status: 0, message: signal.aborted ? 'no answer in time' : cleanAiText((e as Error).message.replaceAll(key, '[redacted]')).slice(0, 300) };
    }
  };

  const refused = (a: Extract<Answer, { ok: false }>) => (a.status ? `Google answered ${a.status}: ${a.message}` : a.message);
  /** The verdict on one model; `pass` only for (a) and (b) both answered. */
  const check = async (m: AiModelConfig): Promise<{ pass: boolean; text: string }> => {
    const no = (text: string) => ({ pass: false, text: `${text}. Do not go on` });
    const a = await ask(m, [QUESTION], CALL_TOKENS, true);
    if (!a.ok) return no(`inconclusive, the first request failed. ${refused(a)}`);
    const calls = a.parts.flatMap((p) => (isObj(p.functionCall) ? [p.functionCall] : []));
    if (!a.finished || calls.length === 0 || calls.some((c) => c.name !== PING.name)) return no('inconclusive, the model did not call the function it had to call');
    const uncounted = "inconclusive, Google's answer has no count of the input tokens: halugraph AI would charge every request its whole reservation";
    if (!a.metered) return no(uncounted);
    const turn = turnOf(a.parts);
    const b = await ask(m, answered(turn, false), ANSWER_TOKENS, false);
    if (b.ok && b.finished && !b.metered) return no(uncounted);
    if (b.ok) return b.finished ? { pass: true, text: 'streaming, store: false and tool steps without ids work' } : no('inconclusive, the answer to the function response did not end properly');
    if (b.status !== 400) return no(`inconclusive, the request with the function response failed. ${refused(b)}`);
    const c = await ask(m, answered(turn, true), ANSWER_TOKENS, false);
    if (c.ok && c.finished) return no('Google requires ids on function calls and responses, which OpenCode does not send and halugraph AI does not add: tool steps would fail');
    return no(`inconclusive, the request with the function response failed with and without ids. ${refused(b)}`);
  };

  let passed = true;
  try {
    for (const m of aiModelsOf(ai)) {
      const r = await check(m);
      passed &&= r.pass;
      out(`${m.model} (thinking ${m.thinking}): ${r.pass ? 'pass' : 'FAIL'}: ${r.text}.`);
    }
  } finally {
    agent.destroy();
  }
  return passed ? 0 : 1;
}
