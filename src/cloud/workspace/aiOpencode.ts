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
 * *(the local model, spec §13.17)* With `local` both files have a second provider, `halugraph-local` (OpenCode's bundled
 * `@ai-sdk/openai-compatible`, the forwarder's `/local/v1`, the same key), with that one model. The script takes its id as
 * `--halugraph-model` too. OpenCode opens a session with the model it used last, whatever `--model` says, so a side is closed by turning its
 * provider off: started with the local model only `halugraph-local` is on (`model` and `small_model` too, else a new session's first message
 * would go to Google for its title), and a Gemini model named to go on with a session (`--continue`, `--session`) has only `halugraph`. Any
 * other start with Gemini has both, and `/models` switches. To go on with a session without naming a model is exit 2. Without `local` nothing
 * of this is in the files.
 *
 * Pure (no I/O, no clock): every input is checked and a bad one throws — paths are absolute POSIX paths (a workspace is
 * Linux; the process backend also macOS) without a quote, a `}` or a control character, the model `AI_MODEL_RE`, the
 * base URL the loopback forwarder's. Runs on every OS.
 */
import { AI_LOCAL_PATH, AI_LOCAL_PROVIDER_ID, AI_MODEL_RE, AI_PROVIDER_ID, HALUGRAPH_AI, geminiDisplayName, isAiLocalNamed, isAiThinking, type AiThinking } from '../../shared/halugraphAi';

/** One offered model. */
export interface AiOpencodeModel {
  /** `AI_MODEL_RE`. */
  model: string;
  /** As configured; the broker sends it. OpenCode's file gets one OpenCode takes. */
  thinking: AiThinking;
  /** USD per 1M tokens, shown by OpenCode as the session's spend; absent → no `cost`. */
  price?: { input: number; output: number; cachedInput: number };
}

/** *(the local model)* As the start options carry it. */
export interface AiOpencodeLocal {
  /** `AI_LOCAL_MODEL_RE`: `local-…`. */
  model: string;
  /** What people see, 1 to 40 characters. */
  name: string;
  contextTokens: number;
  maxOutputTokens: number;
}

/** `model`, `thinking` and `price` are the default model's. */
export interface AiOpencodeConfigInput extends AiOpencodeModel {
  /** Every offered model, the default first (1 to 4, none twice); absent: only the default. */
  models?: readonly AiOpencodeModel[];
  /** The local model; absent: the site has none. */
  local?: AiOpencodeLocal;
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

/** The local provider's: the same forwarder and key, another path and package. */
function localPins(baseUrl: string, keyFile: string): { npm: string; options: { baseURL: string; apiKey: string } } {
  const { origin } = new URL(baseUrl);
  return { npm: '@ai-sdk/openai-compatible', options: { baseURL: `${origin}${AI_LOCAL_PATH.slice(0, -'/chat/completions'.length)}`, apiKey: `{file:${keyFile}}` } };
}

function checkLocal<L extends { model: string; name: string }>(local: L): L {
  if (!isAiLocalNamed(local)) throw new TypeError(`halugraph AI: not a local model's id and name: ${JSON.stringify(local)}`);
  return local;
}

const wholeLimits = (l: { contextTokens: number; maxOutputTokens: number }) => {
  for (const k of ['contextTokens', 'maxOutputTokens'] as const) if (!wholePositive(l[k])) throw new TypeError(`halugraph AI: ${k} must be a whole number above 0: ${String(l[k])}`);
  return { context: l.contextTokens, output: l.maxOutputTokens };
};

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
  wholeLimits(i);
  const aiName = i.aiName ?? HALUGRAPH_AI;
  const local = i.local && checkLocal(i.local);
  return {
    $schema: 'https://opencode.ai/config.json',
    model: `${AI_PROVIDER_ID}/${i.model}`,
    small_model: `${AI_PROVIDER_ID}/${aiSmallModel(models)}`,
    enabled_providers: [AI_PROVIDER_ID, ...(local ? [AI_LOCAL_PROVIDER_ID] : [])],
    disabled_providers: ['opencode'],
    provider: {
      [AI_PROVIDER_ID]: {
        // the heading of its models in OpenCode's /models
        name: local ? `${aiName}, at Google` : aiName,
        ...providerPins(baseUrl, keyFile),
        models: Object.fromEntries(models.map((m) => [m.model, modelEntry(m, i)])),
      },
      ...(local ? { [AI_LOCAL_PROVIDER_ID]: { name: `${aiName}, not at Google`, ...localPins(baseUrl, keyFile), models: { [local.model]: localEntry(local, aiName) } } } : {}),
    },
  };
}

/** The local model of `opencode.json`. No `cost`: it is free. No PDF: this package sends one as a `file` part, which the broker refuses. */
function localEntry(l: AiOpencodeLocal, aiName: string): Record<string, unknown> {
  return {
    name: `${l.name} (${aiName})`,
    attachment: true,
    reasoning: true,
    tool_call: true,
    temperature: false,
    modalities: { input: ['text', 'image'], output: ['text'] },
    limit: wholeLimits(l),
    // the broker decides about thinking, so a choice of effort would do nothing
    variants: Object.fromEntries(VARIANTS.map((v) => [v, { disabled: true }])),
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
export function aiOpencodeLauncher(o: { configPath: string; model: string; models?: readonly Pick<AiOpencodeModel, 'model' | 'price'>[]; local?: Pick<AiOpencodeLocal, 'model' | 'name'>; baseUrl: string; keyFile: string; aiName?: string }): string {
  const configPath = checkPath('configPath', o.configPath);
  const model = checkModel(o.model);
  const models = checkModels(model, o.models ?? [{ model }]);
  const baseUrl = checkBaseUrl(o.baseUrl);
  const keyFile = checkPath('keyFile', o.keyFile);
  const pins = providerPins(baseUrl, keyFile);
  const local = o.local && checkLocal(o.local);
  const smallModel = `${AI_PROVIDER_ID}/${aiSmallModel(models)}`;
  const content = (start: object, enabled = [AI_PROVIDER_ID, ...(local ? [AI_LOCAL_PROVIDER_ID] : [])]) =>
    JSON.stringify({
      enabled_providers: enabled,
      disabled_providers: ['opencode'],
      ...start,
      provider: { [AI_PROVIDER_ID]: pins, ...(local ? { [AI_LOCAL_PROVIDER_ID]: localPins(baseUrl, keyFile) } : {}) },
    });
  return [
    '#!/bin/sh',
    `# halugraph AI (spec §13.17): OpenCode with Gemini${local ? ', or with the local model,' : ''} through this workspace's own halugraph AI socket.`,
    "# Written by the workspace's supervisor at each project start; changes are overwritten.",
    `export OPENCODE_CONFIG='${configPath}'`,
    `export OPENCODE_CONFIG_CONTENT='${content({ small_model: smallModel })}'`,
    ...(local
      ? chooseWithLocal({
          models,
          local: local.model,
          onlyLocal: content({ model: `${AI_LOCAL_PROVIDER_ID}/${local.model}`, small_model: `${AI_LOCAL_PROVIDER_ID}/${local.model}` }, [AI_LOCAL_PROVIDER_ID]),
          onlyGemini: content({ small_model: smallModel }, [AI_PROVIDER_ID]),
          aiName: o.aiName ?? HALUGRAPH_AI,
        })
      : models.length === 1 ? [`exec opencode --model '${AI_PROVIDER_ID}/${model}' "$@"`] : chooseModel(models, o.aiName ?? HALUGRAPH_AI)),
    '',
  ].join('\n');
}

const echo = (text: string) => `echo '${text.replaceAll("'", "'\\''")}' >&2`;
const notOffered = (aiName: string) => `  --halugraph-model=*) ${echo(`${aiName} does not offer this model here. Restart your workspace, or leave --halugraph-model out.`)}; exit 2 ;;`;
const choices = (models: readonly { model: string }[]) => models.map((m) => `--halugraph-model=${m.model}`);

/** Every form in which OpenCode takes `--continue` and `--session` (yargs: `-cs <id>`, `-s<id>`, `--c`), as `case` patterns; what else begins so only costs a message. */
const GOES_ON = ['-c*', '--c', '--c=*', '--continue', '--continue=*', '-s*', '--s', '--s=*', '--session', '--session=*'].join(' | ');

/**
 * The launcher's last lines with a local model beside one or more of Gemini's: a name decides about provider and content together, no name
 * is Gemini's default. `onlyLocal`, `onlyGemini`: contents that turn the other provider off, the one thing that keeps OpenCode from opening a
 * session with the model it used last, whatever `--model` says.
 */
function chooseWithLocal(o: { models: readonly { model: string }[]; local: string; onlyLocal: string; onlyGemini: string; aiName: string }): string[] {
  const all = choices([...o.models, { model: o.local }]).join(' or ');
  return [
    `goes_on() { for a in "$@"; do case "$a" in ${GOES_ON}) return 0 ;; esac; done; return 1; }`,
    `model='${AI_PROVIDER_ID}/${o.models[0].model}'`,
    'case "${1-}" in',
    `  --halugraph-model=${o.local}) model='${AI_LOCAL_PROVIDER_ID}/${o.local}'; OPENCODE_CONFIG_CONTENT='${o.onlyLocal}'; shift ;;`,
    `  ${choices(o.models).join(' | ')}) model="${AI_PROVIDER_ID}/\${1#--halugraph-model=}"; shift; if goes_on "$@"; then OPENCODE_CONFIG_CONTENT='${o.onlyGemini}'; fi ;;`,
    notOffered(o.aiName),
    `  *) if goes_on "$@"; then ${echo(`Which model goes on with the session? Say it first: ${all}`)}; exit 2; fi ;;`,
    'esac',
    'exec opencode --model "$model" "$@"',
  ];
}

/** The launcher's last lines with several models. `AI_MODEL_RE` allows only `.` and `-` beside letters and digits: literal in a `case` pattern. */
function chooseModel(models: readonly { model: string }[], aiName: string): string[] {
  return [
    `model='${models[0].model}'`,
    'case "${1-}" in',
    `  ${choices(models).join(' | ')}) model="\${1#--halugraph-model=}"; shift ;;`,
    notOffered(aiName),
    'esac',
    `exec opencode --model "${AI_PROVIDER_ID}/$model" "$@"`,
  ];
}
