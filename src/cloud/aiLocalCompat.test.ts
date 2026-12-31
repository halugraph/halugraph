/**
 * The local model with the releases before it (spec §13.17 Upgrades and rollbacks). `old*` are copies of what release 9ef8df6 did, the
 * last one without any of the local model: a running workspace's supervisor, a page's check of `/me` and a gateway's reading of the
 * broker still do that. Do not bring them up to date.
 */
import { AI_OFF_TEXT, isAiModel, isAiRefusalCode, isAiText, isAiThinking, isIsoInstant } from '../shared/halugraphAi';
import type { AiConfig } from './contracts';
import { encodeControlAnswer, parseControlAnswer } from './ai/protocol';
import { aiStartOptionsFor, meLocal } from './gateway/aiClient';
import { HARNESS_AI_LOCAL, harnessAiConfig, harnessAiModels } from './testing/harness';

const isObj = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `asAiStartOptions` (src/cloud/workspace/protocol.ts): a string refuses the project's start. */
function oldAsAiStartOptions(v: unknown): object | string {
  const usd = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0 && x <= 1000;
  const price = (p: unknown) => (isObj(p) && usd(p.input) && usd(p.output) && usd(p.cachedInput) ? { input: p.input, output: p.output, cachedInput: p.cachedInput } : null);
  const within = (x: unknown, lo: number, hi: number) => typeof x === 'number' && Number.isSafeInteger(x) && x >= lo && x <= hi;
  if (!isObj(v)) return 'ai';
  if (!isAiModel(v.model)) return 'ai.model';
  if (!['low', 'medium', 'high'].includes(v.thinking)) return 'ai.thinking';
  if (!within(v.contextTokens, 32_768, 2_097_152)) return 'ai.contextTokens';
  if (!within(v.maxOutputTokens, 1024, 65_536)) return 'ai.maxOutputTokens';
  const out: Record<string, unknown> = { model: v.model, thinking: v.thinking, contextTokens: v.contextTokens, maxOutputTokens: v.maxOutputTokens };
  if (v.price !== undefined) {
    if (!price(v.price)) return 'ai.price';
    out.price = price(v.price);
  }
  if (v.models !== undefined) {
    if (!Array.isArray(v.models) || v.models.length < 1 || v.models.length > 4) return 'ai.models';
    const models: Record<string, unknown>[] = [];
    for (const [i, m] of v.models.entries()) {
      const at = `ai.models[${i}]`;
      if (!isObj(m)) return at;
      if (!isAiModel(m.model) || (i === 0 && m.model !== v.model) || models.some((o) => o.model === m.model)) return `${at}.model`;
      if (!isAiThinking(m.thinking)) return `${at}.thinking`;
      if (m.price !== undefined && !price(m.price)) return `${at}.price`;
      if (m.note !== undefined && (m.note === '' || !isAiText(m.note, 80))) return `${at}.note`;
      models.push({ model: m.model, thinking: m.thinking, ...(m.price !== undefined ? { price: price(m.price) } : {}), ...(m.note !== undefined ? { note: m.note } : {}) });
    }
    out.models = models;
  }
  return out;
}

/** `isCloudAiInfo` (src/shared/halugraphAi.ts): false drops all of `/me`'s `ai`. */
function oldIsCloudAiInfo(v: unknown): boolean {
  const micro = (x: unknown) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
  if (!isObj(v)) return false;
  if (!isAiModel(v.model) || !micro(v.usedMicroUsd) || !micro(v.budgetMicroUsd) || !isIsoInstant(v.resetsAt)) return false;
  if (v.problem !== undefined && !(isObj(v.problem) && ['budget-user', 'budget-total', 'off'].includes(v.problem.code) && isAiText(v.problem.text))) return false;
  if (v.lastError !== undefined && !(isObj(v.lastError) && isAiRefusalCode(v.lastError.code) && isAiText(v.lastError.text) && isIsoInstant(v.lastError.at))) return false;
  return true;
}

/** `answerOf('user')` (src/cloud/ai/protocol.ts): it copies what it knows. */
function oldUserAnswer(line: string): object {
  const o = JSON.parse(line) as Record<string, any>;
  if (o.ok !== true) throw new Error('refused');
  for (const k of ['usedMicroUsd', 'reservedMicroUsd', 'requests']) if (!Number.isSafeInteger(o[k]) || o[k] < 0) throw new Error(k);
  return Object.fromEntries(['usedMicroUsd', 'reservedMicroUsd', 'requests', 'problem', 'lastError', 'blocked'].filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
}

const NOW = Date.parse('2026-12-31T10:00:00.000Z');
const BUDGET = 5_000_000;

describe('the local model and the releases before it', () => {
  it.each<[string, (over?: Partial<AiConfig>) => AiConfig]>([
    ['one Gemini model', harnessAiConfig],
    ['two', harnessAiModels],
  ])('a running older supervisor starts the project as without it (%s)', (_name, config) => {
    const without = aiStartOptionsFor(config({}), NOW);
    const sent = aiStartOptionsFor(config({ local: HARNESS_AI_LOCAL }), NOW);
    expect(sent).toHaveProperty('local');
    expect(oldAsAiStartOptions(JSON.parse(JSON.stringify(sent)))).toEqual(without);
    // why it is a field of its own: in the list it would refuse the start
    expect(oldAsAiStartOptions({ ...without, models: [{ model: without!.model, thinking: 'medium' }, { model: sent!.local!.model, thinking: 'medium' }] })).toBe('ai.models[1].model');
  });

  it('an older page keeps the rest of ai', () => {
    const me = { model: 'gemini-helium', usedMicroUsd: 1, budgetMicroUsd: BUDGET, resetsAt: '2027-01-01T00:00:00.000Z', problem: { code: 'off', text: AI_OFF_TEXT } };
    const local = meLocal(harnessAiConfig({ local: HARNESS_AI_LOCAL }), BUDGET, { state: 'ready', lastError: { code: 'busy', text: 'x', at: '2026-12-31T09:00:00.000Z' } });
    expect(oldIsCloudAiInfo({ ...me, local })).toBe(true);
  });

  it('an older gateway reads a new broker, and a new gateway an older broker, for which the model is off', () => {
    const answer = { usedMicroUsd: 1, reservedMicroUsd: 0, requests: 2 };
    expect(oldUserAnswer(encodeControlAnswer({ ...answer, local: { state: 'ready' } }))).toEqual(answer);
    const parsed = parseControlAnswer('user', encodeControlAnswer(answer));
    expect(parsed.ok && meLocal(harnessAiConfig({ local: HARNESS_AI_LOCAL }), BUDGET, parsed.answer.local)).toEqual({ model: 'local-test-35b', name: 'Test 35B', state: 'off' });
  });
});
