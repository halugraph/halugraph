/**
 * *(halugraph AI, spec §13.17 The files)* The two OpenCode files the supervisor writes into the workspace's halugraph AI
 * folder (`/tmp/halugraph-ai/` in a container) at each project start whose options carry `ai`:
 *
 *   opencode.json  `aiOpencodeConfig`: a custom provider `halugraph` (OpenCode's bundled `@ai-sdk/google`) whose base URL
 *                  is the supervisor's forwarder (`http://127.0.0.1:7078/v1beta`) and whose key is `{file:<ai.key>}`
 *                  (absolute: OpenCode resolves a relative one against the config's folder); `enabled_providers:
 *                  ["halugraph"]`, `disabled_providers: ["opencode"]`; every offered model (`/models` in OpenCode
 *                  switches), its thinking level set and every other variant disabled; `cost` (today's price, display
 *                  only: the broker meters) only when a price is given. `model` is the default, `small_model` (titles,
 *                  summaries) the cheapest (`aiSmallModel`).
 *   opencode       `aiOpencodeLauncher`: a `/bin/sh` script that exports `OPENCODE_CONFIG` and `OPENCODE_CONFIG_CONTENT`
 *                  (merged after any project config, so its `enabled_providers` and the provider's package, base URL
 *                  and key win) and execs `opencode --model
 *                  'halugraph/<model>' "$@"`. With several models its first argument may be `--halugraph-model=<model>`
 *                  (another one: exit 2); a second `--model` for OpenCode would be ambiguous. Fail closed: no script → a shell error; no config → no provider passes
 *                  `enabled_providers` → no model; no key file → OpenCode's "bad file reference". Nothing reaches
 *                  OpenCode Zen in any of them.
 *
 * Pure (no I/O, no clock): every input is checked and a bad one throws — paths are absolute POSIX paths (a workspace is
 * Linux; the process backend also macOS) without a quote, a `}` or a control character, the model `AI_MODEL_RE`, the
 * base URL the loopback forwarder's. Runs on every OS.
 */
import { AI_MODEL_RE, AI_PROVIDER_ID, HALUGRAPH_AI, geminiDisplayName, isAiThinking, type AiThinking } from '../../shared/halugraphAi';

/** One offered model. */
export interface AiOpencodeModel {
  /** `AI_MODEL_RE`. */
  model: string;
  /** As configured; the broker sends it. OpenCode's file gets one OpenCode takes. */
  thinking: AiThinking;
  /** USD per 1M tokens, shown by OpenCode as the session's spend; absent → no `cost`. */
  price?: { input: number; output: number; cachedInput: number };
}

/** `model`, `thinking` and `price` are the default model's. */
export interface AiOpencodeConfigInput extends AiOpencodeModel {
  /** Every offered model, the default first (1 to 4, none twice); absent: only the default. */
  models?: readonly AiOpencodeModel[];
  /** The forwarder: `http://127.0.0.1:<port>/v1beta` (or `http://[::1]:<port>/v1beta`). */
  baseUrl: string;
  /** The absolute path of `ai.key`. */
  keyFile: string;
  /** OpenCode's `limit.context` and `limit.output` for every model. */
  contextTokens: number;
  maxOutputTokens: number;
  /** *(brands, spec §13.18)* What the site calls its AI; absent: `HALUGRAPH_AI`. */
  aiName?: string;
}

/** The names OpenCode may offer as variants of a model; all but the configured level are disabled. */
const VARIANTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
/**
 * The level in OpenCode's file. `@ai-sdk/google` 3.0.73, which OpenCode 1.18.34 and 1.19.6 bundle, refuses a request whose
 * `thinkingLevel` is not `minimal`, `low`, `medium` or `high` before it sends it.
 */
const clientThinking = (t: AiThinking) => (t === 'xhigh' ? 'high' : t);
/** Google's input modalities for the model (OpenCode 1.18.34 sends text, pictures and PDFs; the broker prices the rest at the whole context). */
const MODALITIES = { input: ['text', 'image', 'audio', 'video', 'pdf'], output: ['text'] };

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

function checkModel(model: unknown): string {
  if (typeof model !== 'string' || !AI_MODEL_RE.test(model)) throw new TypeError(`halugraph AI: not a Gemini model id: model ${JSON.stringify(model)}`);
  return model;
}

/** An absolute POSIX path that is safe in `'…'` and in `{file:…}`. */
function checkPath(name: string, p: unknown): string {
  if (typeof p !== 'string' || !p.startsWith('/') || p.length > 4096 || CONTROL_RE.test(p) || /['}]/.test(p)) {
    throw new TypeError(`halugraph AI: ${name} must be an absolute path without a quote, a } or a control character: ${JSON.stringify(p)}`);
  }
  return p;
}

const wholePositive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const pricePositive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** The loopback forwarder's base URL (`http://127.0.0.1:<port>/v1beta`, or `[::1]`). */
function checkBaseUrl(u: unknown): string {
  if (typeof u !== 'string' || !/^http:\/\/(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[::1\]):\d{1,5}\/v1beta$/.test(u)) {
    throw new TypeError(`halugraph AI: baseUrl must be the loopback forwarder's http://127.0.0.1:<port>/v1beta: ${JSON.stringify(u)}`);
  }
  return u;
}

/** The provider fields that decide where requests go and with which key (also pinned by the launcher). */
function providerPins(baseUrl: string, keyFile: string): { npm: string; options: { baseURL: string; apiKey: string } } {
  return { npm: '@ai-sdk/google', options: { baseURL: baseUrl, apiKey: `{file:${keyFile}}` } };
}

/** The offered models, checked: 1 to 4, none twice, the default first. */
function checkModels<M extends { model: string }>(model: string, models: readonly M[]): readonly M[] {
  for (const m of models) checkModel(m.model);
  if (models.length < 1 || models.length > 4 || models[0].model !== model || new Set(models.map((m) => m.model)).size !== models.length) {
    throw new TypeError(`halugraph AI: models must be 1 to 4 different models, the default first: ${JSON.stringify(models.map((m) => m.model))}`);
  }
  return models;
}

/** The model for titles and summaries: the lowest output price; the first one on a tie or when a price is missing. */
export function aiSmallModel(models: readonly Pick<AiOpencodeModel, 'model' | 'price'>[]): string {
  if (models.some((m) => m.price === undefined)) return models[0].model;
  return models.reduce((best, m) => (m.price!.output < best.price!.output ? m : best)).model;
}

/** The workspace's `opencode.json` (an object; the supervisor writes it as JSON). */
export function aiOpencodeConfig(i: AiOpencodeConfigInput): Record<string, unknown> {
  const models = checkModels(checkModel(i.model), i.models ?? [i]);
  const keyFile = checkPath('keyFile', i.keyFile);
  const baseUrl = checkBaseUrl(i.baseUrl);
  if (!wholePositive(i.contextTokens)) throw new TypeError(`halugraph AI: contextTokens must be a whole number above 0: ${String(i.contextTokens)}`);
  if (!wholePositive(i.maxOutputTokens)) throw new TypeError(`halugraph AI: maxOutputTokens must be a whole number above 0: ${String(i.maxOutputTokens)}`);
  return {
    $schema: 'https://opencode.ai/config.json',
    model: `${AI_PROVIDER_ID}/${i.model}`,
    small_model: `${AI_PROVIDER_ID}/${aiSmallModel(models)}`,
    enabled_providers: [AI_PROVIDER_ID],
    disabled_providers: ['opencode'],
    provider: {
      [AI_PROVIDER_ID]: {
        name: i.aiName ?? HALUGRAPH_AI,
        ...providerPins(baseUrl, keyFile),
        models: Object.fromEntries(models.map((m) => [m.model, modelEntry(m, i)])),
      },
    },
  };
}

/** One model of `opencode.json`. */
function modelEntry(m: AiOpencodeModel, i: AiOpencodeConfigInput): Record<string, unknown> {
  if (!isAiThinking(m.thinking)) throw new TypeError(`halugraph AI: thinking must be one of Gemini's levels: ${JSON.stringify(m.thinking)}`);
  const p = m.price;
  if (p !== undefined && !(pricePositive(p.input) && pricePositive(p.output) && pricePositive(p.cachedInput))) {
    throw new TypeError('halugraph AI: price must be three finite amounts above 0 (input, output, cachedInput)');
  }
  const level = clientThinking(m.thinking);
  const variants: Record<string, { disabled: true }> = {};
  for (const v of VARIANTS) if (v !== level) variants[v] = { disabled: true };
  return {
    name: `${geminiDisplayName(m.model)} (${i.aiName ?? HALUGRAPH_AI})`,
    family: geminiFamily(m.model),
    attachment: true,
    reasoning: true,
    tool_call: true,
    temperature: false,
    modalities: { input: [...MODALITIES.input], output: [...MODALITIES.output] },
    limit: { context: i.contextTokens, output: i.maxOutputTokens },
    ...(p !== undefined ? { cost: { input: p.input, output: p.output, cache_read: p.cachedInput } } : {}),
    options: { thinkingConfig: { thinkingLevel: level, includeThoughts: true } },
    variants,
  };
}

/** OpenCode's model family: `gemini-` + the first word that is not a version (`gemini-3.8-flash` → `gemini-flash`). */
function geminiFamily(model: string): string {
  const word = model
    .slice('gemini-'.length)
    .split('-')
    .find((w) => /^[a-z]/.test(w));
  return word ? `gemini-${word}` : 'gemini';
}

/**
 * The launcher script `opencode`, spec §13.17's byte for byte. Its `OPENCODE_CONFIG_CONTENT` also pins the provider's
 * package, base URL and key (the same as `opencode.json`'s): it is merged last, so a project's `opencode.json` that sets
 * `provider.halugraph` cannot send halugraph AI's requests anywhere but the forwarder (OpenCode takes a non-empty
 * `options.baseURL` over any `api` URL). `models` as in `aiOpencodeConfig`; with one model there is nothing to choose and
 * the script is the one of a site with a single `model`.
 */
export function aiOpencodeLauncher(o: { configPath: string; model: string; models?: readonly Pick<AiOpencodeModel, 'model' | 'price'>[]; baseUrl: string; keyFile: string; aiName?: string }): string {
  const configPath = checkPath('configPath', o.configPath);
  const model = checkModel(o.model);
  const models = checkModels(model, o.models ?? [{ model }]);
  const pins = providerPins(checkBaseUrl(o.baseUrl), checkPath('keyFile', o.keyFile));
  const content = JSON.stringify({ enabled_providers: [AI_PROVIDER_ID], disabled_providers: ['opencode'], small_model: `${AI_PROVIDER_ID}/${aiSmallModel(models)}`, provider: { [AI_PROVIDER_ID]: pins } });
  return [
    '#!/bin/sh',
    "# halugraph AI (spec §13.17): OpenCode with Gemini through this workspace's own halugraph AI socket.",
    "# Written by the workspace's supervisor at each project start; changes are overwritten.",
    `export OPENCODE_CONFIG='${configPath}'`,
    `export OPENCODE_CONFIG_CONTENT='${content}'`,
    ...(models.length === 1 ? [`exec opencode --model '${AI_PROVIDER_ID}/${model}' "$@"`] : chooseModel(models, o.aiName ?? HALUGRAPH_AI)),
    '',
  ].join('\n');
}

/** The launcher's last lines with several models. `AI_MODEL_RE` allows only `.` and `-` beside letters and digits: literal in a `case` pattern. */
function chooseModel(models: readonly { model: string }[], aiName: string): string[] {
  const refusal = `${aiName} does not offer this model here. Restart your workspace, or leave --halugraph-model out.`;
  return [
    `model='${models[0].model}'`,
    'case "${1-}" in',
    `  ${models.map((m) => `--halugraph-model=${m.model}`).join(' | ')}) model="\${1#--halugraph-model=}"; shift ;;`,
    `  --halugraph-model=*) echo '${refusal.replaceAll("'", "'\\''")}' >&2; exit 2 ;;`,
    'esac',
    `exec opencode --model "${AI_PROVIDER_ID}/$model" "$@"`,
  ];
}
