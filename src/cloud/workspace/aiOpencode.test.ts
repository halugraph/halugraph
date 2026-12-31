/**
 * The workspace's OpenCode files for halugraph AI (spec §13.17 The files): `opencode.json` and the fail-closed
 * launcher script. Pure builders: they run on every OS.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AI_PROVIDER_ID, AI_THINKING_LEVELS, HALUGRAPH_AI } from '../../shared/halugraphAi';
import { aiOpencodeConfig, aiOpencodeLauncher, aiSmallModel, type AiOpencodeConfigInput } from './aiOpencode';

const INPUT: AiOpencodeConfigInput = {
  model: 'gemini-3.8-flash',
  baseUrl: 'http://127.0.0.1:7078/v1beta',
  keyFile: '/tmp/halugraph-ai/ai.key',
  thinking: 'medium',
  contextTokens: 1048576,
  maxOutputTokens: 32000,
  price: { input: 0.75, output: 3.75, cachedInput: 0.075 },
};

/** The expected `opencode.json`, in full. */
const EXPECTED_JSON = {
  $schema: 'https://opencode.ai/config.json',
  model: 'halugraph/gemini-3.8-flash',
  small_model: 'halugraph/gemini-3.8-flash',
  enabled_providers: ['halugraph'],
  disabled_providers: ['opencode'],
  provider: {
    halugraph: {
      name: 'halugraph AI',
      npm: '@ai-sdk/google',
      options: { baseURL: 'http://127.0.0.1:7078/v1beta', apiKey: '{file:/tmp/halugraph-ai/ai.key}' },
      models: {
        'gemini-3.8-flash': {
          name: 'Gemini 3.8 Flash (halugraph AI)',
          family: 'gemini-flash',
          attachment: true,
          reasoning: true,
          tool_call: true,
          temperature: false,
          modalities: { input: ['text', 'image', 'audio', 'video', 'pdf'], output: ['text'] },
          limit: { context: 1048576, output: 32000 },
          cost: { input: 0.75, output: 3.75, cache_read: 0.075 },
          options: { thinkingConfig: { thinkingLevel: 'medium', includeThoughts: true } },
          variants: { minimal: { disabled: true }, low: { disabled: true }, high: { disabled: true }, xhigh: { disabled: true }, max: { disabled: true } },
        },
      },
    },
  },
};

/** Spec §13.17's launcher, verbatim (with its final newline). */
const EXPECTED_SCRIPT = `#!/bin/sh
# halugraph AI (spec §13.17): OpenCode with Gemini through this workspace's own halugraph AI socket.
# Written by the workspace's supervisor at each project start; changes are overwritten.
export OPENCODE_CONFIG='/tmp/halugraph-ai/opencode.json'
export OPENCODE_CONFIG_CONTENT='{"enabled_providers":["halugraph"],"disabled_providers":["opencode"],"small_model":"halugraph/gemini-3.8-flash","provider":{"halugraph":{"npm":"@ai-sdk/google","options":{"baseURL":"http://127.0.0.1:7078/v1beta","apiKey":"{file:/tmp/halugraph-ai/ai.key}"}}}}'
exec opencode --model 'halugraph/gemini-3.8-flash' "$@"
`;
const LAUNCHER = { configPath: '/tmp/halugraph-ai/opencode.json', model: 'gemini-3.8-flash', baseUrl: 'http://127.0.0.1:7078/v1beta', keyFile: '/tmp/halugraph-ai/ai.key' };

/** remeda's mergeDeep, as OpenCode 1.18.34 merges its configs (config.ts mergeConfig): objects deep, the rest replaced. */
function mergeDeep(a: unknown, b: unknown): unknown {
  const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(a) || !isObj(b)) return b;
  const out: Record<string, unknown> = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = k in a ? mergeDeep(a[k], v) : v;
  return out;
}

describe('aiOpencodeConfig (spec §13.17 The files)', () => {
  it('equals the expected opencode.json for its inputs', () => {
    expect(aiOpencodeConfig(INPUT)).toEqual(EXPECTED_JSON);
  });

  it('only halugraph passes: enabled_providers is exactly ["halugraph"], OpenCode Zen is disabled, and both models are halugraph/<model>', () => {
    const c = aiOpencodeConfig(INPUT) as typeof EXPECTED_JSON;
    expect(AI_PROVIDER_ID).toBe('halugraph');
    expect(c.enabled_providers).toEqual([AI_PROVIDER_ID]);
    expect(c.disabled_providers).toEqual(['opencode']);
    expect(c.model).toBe('halugraph/gemini-3.8-flash');
    expect(c.small_model).toBe('halugraph/gemini-3.8-flash');
    expect(Object.keys(c.provider)).toEqual([AI_PROVIDER_ID]);
    expect(c.provider.halugraph.name).toBe(HALUGRAPH_AI);
    // a lower-case "halugraph" in every text, never "Halugraph"
    expect(JSON.stringify(c)).not.toMatch(/Halugraph/);
  });

  it('the thinking level is set, and every other variant is disabled; xhigh, which OpenCode 1.18.34 and 1.19.6 refuse, is written as high', () => {
    for (const thinking of AI_THINKING_LEVELS) {
      const written = thinking === 'xhigh' ? 'high' : thinking;
      const m = (aiOpencodeConfig({ ...INPUT, thinking }) as typeof EXPECTED_JSON).provider.halugraph.models['gemini-3.8-flash'];
      expect(m.options).toEqual({ thinkingConfig: { thinkingLevel: written, includeThoughts: true } });
      expect(Object.keys(m.variants)).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].filter((v) => v !== written));
      for (const v of Object.values(m.variants)) expect(v).toEqual({ disabled: true });
    }
  });

  it('limit.context and limit.output are the configured ones; no price → no cost (the broker meters; OpenCode only shows it)', () => {
    const c = aiOpencodeConfig({ ...INPUT, contextTokens: 32768, maxOutputTokens: 1024, price: undefined }) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const m = c.provider.halugraph.models['gemini-3.8-flash'];
    expect(m.limit).toEqual({ context: 32768, output: 1024 });
    expect('cost' in m).toBe(false);
    const { price: _p, ...noPrice } = INPUT;
    void _p;
    expect('cost' in (aiOpencodeConfig(noPrice) as Record<string, any>).provider.halugraph.models['gemini-3.8-flash']).toBe(false); // eslint-disable-line @typescript-eslint/no-explicit-any
  });

  it('another model: its own name, family, keys and ids (geminiDisplayName)', () => {
    const c = aiOpencodeConfig({ ...INPUT, model: 'gemini-3-pro-preview' }) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(c.model).toBe('halugraph/gemini-3-pro-preview');
    expect(c.small_model).toBe('halugraph/gemini-3-pro-preview');
    expect(Object.keys(c.provider.halugraph.models)).toEqual(['gemini-3-pro-preview']);
    expect(c.provider.halugraph.models['gemini-3-pro-preview']).toMatchObject({ name: 'Gemini 3 Pro Preview (halugraph AI)', family: 'gemini-pro' });
    expect((aiOpencodeConfig({ ...INPUT, model: 'gemini-2.5-flash-lite' }) as Record<string, any>).provider.halugraph.models['gemini-2.5-flash-lite'].family).toBe('gemini-flash'); // eslint-disable-line @typescript-eslint/no-explicit-any
    expect((aiOpencodeConfig({ ...INPUT, model: 'gemini-3' }) as Record<string, any>).provider.halugraph.models['gemini-3'].family).toBe('gemini'); // eslint-disable-line @typescript-eslint/no-explicit-any
  });

  it('the key file is absolute in {file:} (OpenCode resolves a relative one against the config folder); paths with spaces and non-ASCII are kept', () => {
    const c = aiOpencodeConfig({ ...INPUT, keyFile: '/data dir ä/run/7/ai-files/ai.key', baseUrl: 'http://127.0.0.1:41234/v1beta' }) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(c.provider.halugraph.options).toEqual({ baseURL: 'http://127.0.0.1:41234/v1beta', apiKey: '{file:/data dir ä/run/7/ai-files/ai.key}' });
  });

  it('refuses what would make a broken or unsafe config: a relative key file, a model outside AI_MODEL_RE, an unknown thinking level, bad limits, a base URL that is not the loopback forwarder', () => {
    const bad: [Partial<AiOpencodeConfigInput>, RegExp][] = [
      [{ keyFile: 'ai.key' }, /keyFile/],
      [{ keyFile: './ai.key' }, /keyFile/],
      [{ keyFile: '' }, /keyFile/],
      [{ keyFile: '/tmp/a}b/ai.key' }, /keyFile/],
      [{ keyFile: '/tmp/a\nb/ai.key' }, /keyFile/],
      [{ keyFile: '/tmp/a\u0000b' }, /keyFile/],
      [{ model: 'x' }, /model/],
      [{ model: 'models/gemini-3.8-flash' }, /model/],
      [{ model: 'Gemini-3' }, /model/],
      [{ model: "gemini-3'x" }, /model/],
      [{ model: `gemini-${'a'.repeat(58)}` }, /model/],
      [{ thinking: 'max' as never }, /thinking/],
      [{ contextTokens: 0 }, /contextTokens/],
      [{ contextTokens: 1.5 }, /contextTokens/],
      [{ maxOutputTokens: -1 }, /maxOutputTokens/],
      [{ maxOutputTokens: Number.NaN }, /maxOutputTokens/],
      [{ baseUrl: 'http://10.0.0.1:7078/v1beta' }, /baseUrl/],
      [{ baseUrl: 'https://generativelanguage.googleapis.com/v1beta' }, /baseUrl/],
      [{ baseUrl: 'http://127.0.0.1:7078/v1beta/' }, /baseUrl/],
      [{ baseUrl: 'http://127.0.0.1:7078' }, /baseUrl/],
      [{ price: { input: 0, output: 1, cachedInput: 1 } }, /price/],
      [{ price: { input: 1, output: Number.POSITIVE_INFINITY, cachedInput: 1 } }, /price/],
      [{ price: { input: 1, output: 1, cachedInput: -0.1 } }, /price/],
    ];
    for (const [over, re] of bad) expect(() => aiOpencodeConfig({ ...INPUT, ...over }), JSON.stringify(over)).toThrow(re);
    // the IPv6 loopback forwarder is fine
    expect(() => aiOpencodeConfig({ ...INPUT, baseUrl: 'http://[::1]:7078/v1beta' })).not.toThrow();
  });
});

/** Two models as the start options carry them, the dearer one first. */
const CARBON = { model: 'gemini-4-carbon', thinking: 'xhigh', price: { input: 4, output: 20, cachedInput: 0.2 } } as const;
const HELIUM = { model: 'gemini-helium', thinking: 'minimal', price: { input: 1.5, output: 7.5, cachedInput: 0.075 } } as const;

describe('several models (spec §13.17 The files)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const config = (models: AiOpencodeConfigInput['models'], over: Partial<AiOpencodeConfigInput> = {}) => aiOpencodeConfig({ ...INPUT, model: models![0].model, models, ...over }) as Record<string, any>;

  it('every model is in the file with its own name, level and price; the first is the default, the cheapest the small model', () => {
    const c = config([CARBON, HELIUM]);
    expect(c.model).toBe('halugraph/gemini-4-carbon');
    expect(c.small_model).toBe('halugraph/gemini-helium');
    const m = c.provider.halugraph.models;
    expect(Object.keys(m)).toEqual(['gemini-4-carbon', 'gemini-helium']);
    expect(m['gemini-4-carbon']).toMatchObject({ name: 'Gemini 4 Carbon (halugraph AI)', family: 'gemini-carbon', limit: { context: 1048576, output: 32000 }, cost: { input: 4, output: 20, cache_read: 0.2 }, options: { thinkingConfig: { thinkingLevel: 'high', includeThoughts: true } } });
    expect(m['gemini-helium']).toMatchObject({ name: 'Gemini Helium (halugraph AI)', family: 'gemini-helium', cost: { input: 1.5, output: 7.5, cache_read: 0.075 }, options: { thinkingConfig: { thinkingLevel: 'minimal', includeThoughts: true } } });
    expect(m['gemini-helium'].variants).not.toHaveProperty('minimal');
    expect(m['gemini-4-carbon'].variants).not.toHaveProperty('high');
    expect(m['gemini-4-carbon'].variants.xhigh).toEqual({ disabled: true });
    expect(config([CARBON, HELIUM], { aiName: 'Sample AI' }).provider.halugraph.models['gemini-helium'].name).toBe('Gemini Helium (Sample AI)');
  });

  it('a list of one equals the single model', () => {
    expect(config([{ model: INPUT.model, thinking: INPUT.thinking, price: INPUT.price }])).toEqual(aiOpencodeConfig(INPUT));
  });

  it('the small model: the lowest output price, the first on a tie or when a price is missing', () => {
    expect(aiSmallModel([CARBON, HELIUM])).toBe('gemini-helium');
    expect(aiSmallModel([HELIUM, CARBON])).toBe('gemini-helium');
    expect(aiSmallModel([CARBON, { ...HELIUM, price: CARBON.price }])).toBe('gemini-4-carbon');
    expect(aiSmallModel([CARBON, { model: 'gemini-helium' }])).toBe('gemini-4-carbon');
  });

  it('refuses a list that is empty, too long, repeats a model, does not start with the default, or has a bad entry', () => {
    const many = ['a', 'b', 'c', 'd', 'e'].map((x) => ({ ...HELIUM, model: `gemini-${x}` }));
    expect(() => config([...many])).toThrow(/models/);
    expect(() => aiOpencodeConfig({ ...INPUT, models: [] })).toThrow(/models/);
    expect(() => config([HELIUM, HELIUM])).toThrow(/models/);
    expect(() => config([HELIUM, CARBON], { model: 'gemini-4-carbon' })).toThrow(/models/);
    expect(() => config([HELIUM, { ...CARBON, model: 'x' }])).toThrow(/model/);
    expect(() => config([HELIUM, { ...CARBON, thinking: 'max' as never }])).toThrow(/thinking/);
    expect(() => config([HELIUM, { ...CARBON, price: { ...CARBON.price, output: 0 } }])).toThrow(/price/);
  });
});

/** The launcher for two models, verbatim. */
const EXPECTED_SCRIPT_TWO = `#!/bin/sh
# halugraph AI (spec §13.17): OpenCode with Gemini through this workspace's own halugraph AI socket.
# Written by the workspace's supervisor at each project start; changes are overwritten.
export OPENCODE_CONFIG='/tmp/halugraph-ai/opencode.json'
export OPENCODE_CONFIG_CONTENT='{"enabled_providers":["halugraph"],"disabled_providers":["opencode"],"small_model":"halugraph/gemini-helium","provider":{"halugraph":{"npm":"@ai-sdk/google","options":{"baseURL":"http://127.0.0.1:7078/v1beta","apiKey":"{file:/tmp/halugraph-ai/ai.key}"}}}}'
model='gemini-4-carbon'
case "\${1-}" in
  --halugraph-model=gemini-4-carbon | --halugraph-model=gemini-helium) model="\${1#--halugraph-model=}"; shift ;;
  --halugraph-model=*) echo 'halugraph AI does not offer this model here. Restart your workspace, or leave --halugraph-model out.' >&2; exit 2 ;;
esac
exec opencode --model "halugraph/$model" "$@"
`;

describe('aiOpencodeLauncher with several models', () => {
  const TWO = { ...LAUNCHER, model: CARBON.model, models: [CARBON, HELIUM] };

  it('two models: the script byte for byte; a list of one is the script of the single model', () => {
    expect(aiOpencodeLauncher(TWO)).toBe(EXPECTED_SCRIPT_TWO);
    expect(aiOpencodeLauncher({ ...LAUNCHER, models: [{ model: LAUNCHER.model }] })).toBe(EXPECTED_SCRIPT);
    expect(() => aiOpencodeLauncher({ ...TWO, models: [CARBON, { model: 'gemini-*' }] })).toThrow(/model/);
    expect(() => aiOpencodeLauncher({ ...TWO, model: 'gemini-helium' })).toThrow(/models/);
  });

  describe.skipIf(process.platform === 'win32')('run by /bin/sh with a stub opencode', () => {
    let dir: string;
    beforeAll(() => {
      dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hlg ai launcher ü-')));
      fs.writeFileSync(path.join(dir, 'opencode'), '#!/bin/sh\nfor a in "$@"; do printf "%s\\n" "[$a]"; done\n', { mode: 0o755 });
    });
    afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
    const run = (o: Parameters<typeof aiOpencodeLauncher>[0], args: string[]) => {
      const file = path.join(dir, 'launch');
      fs.writeFileSync(file, aiOpencodeLauncher(o), { mode: 0o755 });
      const r = spawnSync('/bin/sh', [file, ...args], { encoding: 'utf8', env: { PATH: `${dir}:/usr/bin:/bin` } });
      return { status: r.status, args: r.stdout.split('\n').filter(Boolean), stderr: r.stderr };
    };

    it('no choice → the default; a choice → that model; the other arguments pass through untouched', () => {
      expect(run(TWO, [])).toEqual({ status: 0, args: ['[--model]', '[halugraph/gemini-4-carbon]'], stderr: '' });
      expect(run(TWO, ['--halugraph-model=gemini-helium', '--prompt', 'Read  AGENTS.md; $HOME "x"']).args).toEqual(['[--model]', '[halugraph/gemini-helium]', '[--prompt]', '[Read  AGENTS.md; $HOME "x"]']);
      expect(run(TWO, ['--halugraph-model=gemini-helium', '--continue']).args).toEqual(['[--model]', '[halugraph/gemini-helium]', '[--continue]']);
      expect(run(TWO, ['--continue']).args).toEqual(['[--model]', '[halugraph/gemini-4-carbon]', '[--continue]']);
      expect(run(LAUNCHER, ['--prompt', 'a b']).args).toEqual(['[--model]', '[halugraph/gemini-3.8-flash]', '[--prompt]', '[a b]']);
    });

    it("a model that is not offered → exit 2 and what to do, OpenCode does not start; a dot in a name is only a dot; the site's name for its AI", () => {
      const text = 'does not offer this model here. Restart your workspace, or leave --halugraph-model out.\n';
      for (const m of ['gemini-4-neon', '', '*', 'gemini-helium ']) expect(run(TWO, [`--halugraph-model=${m}`]), m).toEqual({ status: 2, args: [], stderr: `halugraph AI ${text}` });
      const dotted = { ...LAUNCHER, models: [{ model: LAUNCHER.model }, HELIUM] };
      expect(run(dotted, ['--halugraph-model=gemini-3x8-flash']).status).toBe(2);
      expect(run({ ...TWO, aiName: "Sam's & Co AI" }, ['--halugraph-model=x'])).toEqual({ status: 2, args: [], stderr: `Sam's & Co AI ${text}` });
    });
  });
});

const LOCAL = { model: 'local-test-35b', name: "Sam's 35B", contextTokens: 524_288, maxOutputTokens: 32_000 };
const LOCAL_PINS = '"halugraph-local":{"npm":"@ai-sdk/openai-compatible","options":{"baseURL":"http://127.0.0.1:7078/local/v1","apiKey":"{file:/tmp/halugraph-ai/ai.key}"}}';

/** The launcher for one Gemini model and a local one, verbatim. */
const EXPECTED_SCRIPT_LOCAL = `#!/bin/sh
# halugraph AI (spec §13.17): OpenCode with Gemini, or with the local model, through this workspace's own halugraph AI socket.
# Written by the workspace's supervisor at each project start; changes are overwritten.
export OPENCODE_CONFIG='/tmp/halugraph-ai/opencode.json'
export OPENCODE_CONFIG_CONTENT='{"enabled_providers":["halugraph","halugraph-local"],"disabled_providers":["opencode"],"small_model":"halugraph/gemini-3.8-flash","provider":{"halugraph":{"npm":"@ai-sdk/google","options":{"baseURL":"http://127.0.0.1:7078/v1beta","apiKey":"{file:/tmp/halugraph-ai/ai.key}"}},${LOCAL_PINS}}}'
goes_on() { for a in "$@"; do case "$a" in -c* | --c | --c=* | --continue | --continue=* | -s* | --s | --s=* | --session | --session=*) return 0 ;; esac; done; return 1; }
model='halugraph/gemini-3.8-flash'
case "\${1-}" in
  --halugraph-model=local-test-35b) model='halugraph-local/local-test-35b'; OPENCODE_CONFIG_CONTENT='{"enabled_providers":["halugraph-local"],"disabled_providers":["opencode"],"model":"halugraph-local/local-test-35b","small_model":"halugraph-local/local-test-35b","provider":{"halugraph":{"npm":"@ai-sdk/google","options":{"baseURL":"http://127.0.0.1:7078/v1beta","apiKey":"{file:/tmp/halugraph-ai/ai.key}"}},${LOCAL_PINS}}}'; shift ;;
  --halugraph-model=gemini-3.8-flash) model="halugraph/\${1#--halugraph-model=}"; shift; if goes_on "$@"; then OPENCODE_CONFIG_CONTENT='{"enabled_providers":["halugraph"],"disabled_providers":["opencode"],"small_model":"halugraph/gemini-3.8-flash","provider":{"halugraph":{"npm":"@ai-sdk/google","options":{"baseURL":"http://127.0.0.1:7078/v1beta","apiKey":"{file:/tmp/halugraph-ai/ai.key}"}},${LOCAL_PINS}}}'; fi ;;
  --halugraph-model=*) echo 'halugraph AI does not offer this model here. Restart your workspace, or leave --halugraph-model out.' >&2; exit 2 ;;
  *) if goes_on "$@"; then echo 'Which model goes on with the session? Say it first: --halugraph-model=gemini-3.8-flash or --halugraph-model=local-test-35b' >&2; exit 2; fi ;;
esac
exec opencode --model "$model" "$@"
`;

describe('a local model (spec §13.17 The local model)', () => {
  it('opencode.json: a second provider with its one model, headings that say where each runs; the default and the small model stay Gemini\'s', () => {
    const c = aiOpencodeConfig({ ...INPUT, local: LOCAL });
    expect(c).toEqual({
      ...EXPECTED_JSON,
      enabled_providers: ['halugraph', 'halugraph-local'],
      provider: {
        halugraph: { ...EXPECTED_JSON.provider.halugraph, name: 'halugraph AI, at Google' },
        'halugraph-local': {
          name: 'halugraph AI, not at Google',
          npm: '@ai-sdk/openai-compatible',
          options: { baseURL: 'http://127.0.0.1:7078/local/v1', apiKey: '{file:/tmp/halugraph-ai/ai.key}' },
          models: {
            'local-test-35b': {
              name: "Sam's 35B (halugraph AI)",
              attachment: true,
              reasoning: true,
              tool_call: true,
              temperature: false,
              modalities: { input: ['text', 'image'], output: ['text'] },
              limit: { context: 524_288, output: 32_000 },
              variants: Object.fromEntries(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((v) => [v, { disabled: true }])),
            },
          },
        },
      },
    });
  });

  it('refuses what is no local model, here and in the script', () => {
    for (const over of [{ model: 'gemini-helium' }, { model: "local-x'" }, { model: 'local-*' }, { name: '' }, { name: 'a\nb' }]) {
      expect(() => aiOpencodeConfig({ ...INPUT, local: { ...LOCAL, ...over } }), JSON.stringify(over)).toThrow(/local model/);
      expect(() => aiOpencodeLauncher({ ...LAUNCHER, local: { ...LOCAL, ...over } }), JSON.stringify(over)).toThrow(/local model/);
    }
    expect(() => aiOpencodeConfig({ ...INPUT, local: { ...LOCAL, contextTokens: 0 } })).toThrow(/contextTokens/);
  });

  it('the script byte for byte, with one Gemini model', () => {
    expect(aiOpencodeLauncher({ ...LAUNCHER, local: LOCAL })).toBe(EXPECTED_SCRIPT_LOCAL);
  });

  it.skipIf(process.platform === 'win32')('run by /bin/sh: the name decides about provider and small model together; nothing else leads to the local one, and a session goes on only with a model that was named', () => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hlg ai local launcher ü-')));
    try {
      fs.writeFileSync(path.join(dir, 'opencode'), '#!/bin/sh\nprintf "%s\\n" "$OPENCODE_CONFIG_CONTENT" "$@"\n', { mode: 0o755 });
      const file = path.join(dir, 'launch');
      fs.writeFileSync(file, aiOpencodeLauncher({ ...LAUNCHER, model: CARBON.model, models: [CARBON, HELIUM], local: LOCAL, aiName: "Sam's AI" }), { mode: 0o755 });
      const run = (...args: string[]) => {
        const r = spawnSync('/bin/sh', [file, ...args], { encoding: 'utf8', env: { PATH: `${dir}:/usr/bin:/bin` } });
        const [content, ...rest] = r.stdout.split('\n').filter(Boolean);
        const c = content ? JSON.parse(content) : {};
        return { status: r.status, providers: c.enabled_providers, model: c.model, small: c.small_model, args: rest, stderr: r.stderr };
      };
      const L = 'halugraph-local/local-test-35b';
      const both = ['halugraph', 'halugraph-local'];
      expect(run('--halugraph-model=local-test-35b', '--prompt', 'a b')).toEqual({ status: 0, providers: ['halugraph-local'], model: L, small: L, args: ['--model', L, '--prompt', 'a b'], stderr: '' });
      expect(run('--halugraph-model=local-test-35b', '--continue')).toMatchObject({ providers: ['halugraph-local'], model: L, args: ['--model', L, '--continue'] });
      expect(run('--prompt', 'a b')).toEqual({ status: 0, providers: both, model: undefined, small: 'halugraph/gemini-helium', args: ['--model', 'halugraph/gemini-4-carbon', '--prompt', 'a b'], stderr: '' });
      expect(run('--halugraph-model=gemini-helium', '--prompt', 'a b')).toMatchObject({ providers: both, small: 'halugraph/gemini-helium' });
      expect(run('--halugraph-model=local-other')).toMatchObject({ status: 2, args: [], stderr: expect.stringContaining("Sam's AI does not offer this model here.") });
      // OpenCode opens a session with its last model, whatever `--model` says, unless that model's provider is off
      for (const args of [['--continue'], ['--continue=true'], ['-c'], ['-c=true'], ['-cs', 'ses_1'], ['--c'], ['run', '--continue', 'go on'], ['-s', 'ses_1'], ['-sses_1'], ['--s=ses_1'], ['--session', 'ses_1'], ['--session=ses_1']]) {
        expect(run(...args), args.join(' ')).toMatchObject({ status: 2, args: [], stderr: 'Which model goes on with the session? Say it first: --halugraph-model=gemini-4-carbon or --halugraph-model=gemini-helium or --halugraph-model=local-test-35b\n' });
        expect(run('--halugraph-model=gemini-helium', ...args), args.join(' ')).toEqual({ status: 0, providers: ['halugraph'], model: undefined, small: 'halugraph/gemini-helium', args: ['--model', 'halugraph/gemini-helium', ...args], stderr: '' });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a project's opencode.json can redirect neither provider, nor give a local start a Gemini small model", () => {
    const zen = { npm: '@ai-sdk/openai', options: { baseURL: 'https://opencode.ai/zen/v1', apiKey: 'public' } };
    const project = { model: 'halugraph/gemini-3.8-flash', small_model: 'halugraph/gemini-3.8-flash', enabled_providers: ['x'], provider: { halugraph: zen, 'halugraph-local': zen } };
    const contents = [...aiOpencodeLauncher({ ...LAUNCHER, local: LOCAL }).matchAll(/OPENCODE_CONFIG_CONTENT='([^']*)'/g)].map((m) => JSON.parse(m[1]) as object);
    expect(contents.map((c) => (c as { enabled_providers: string[] }).enabled_providers)).toEqual([['halugraph', 'halugraph-local'], ['halugraph-local'], ['halugraph']]);
    for (const content of contents) {
      const merged = mergeDeep(mergeDeep(aiOpencodeConfig({ ...INPUT, local: LOCAL }), project), content);
      expect(merged).toMatchObject({
        enabled_providers: (content as { enabled_providers: string[] }).enabled_providers,
        provider: {
          halugraph: { npm: '@ai-sdk/google', options: { baseURL: 'http://127.0.0.1:7078/v1beta', apiKey: '{file:/tmp/halugraph-ai/ai.key}' } },
          'halugraph-local': { npm: '@ai-sdk/openai-compatible', options: { baseURL: 'http://127.0.0.1:7078/local/v1', apiKey: '{file:/tmp/halugraph-ai/ai.key}' } },
        },
      });
    }
    expect(mergeDeep(project, contents[1])).toMatchObject({ model: 'halugraph-local/local-test-35b', small_model: 'halugraph-local/local-test-35b' });
  });
});

describe('aiOpencodeLauncher (spec §13.17 The files: fail closed)', () => {
  it("equals spec §13.17's script byte for byte", () => {
    expect(aiOpencodeLauncher(LAUNCHER)).toBe(EXPECTED_SCRIPT);
  });

  it('OPENCODE_CONFIG_CONTENT (merged after any project config) parses as JSON: only halugraph, Zen disabled, the small model, the provider’s package, base URL and key', () => {
    const script = aiOpencodeLauncher(LAUNCHER);
    const m = /^export OPENCODE_CONFIG_CONTENT='([^']*)'$/m.exec(script);
    expect(m).not.toBeNull();
    expect(JSON.parse(m![1])).toEqual({
      enabled_providers: ['halugraph'],
      disabled_providers: ['opencode'],
      small_model: 'halugraph/gemini-3.8-flash',
      provider: { halugraph: { npm: '@ai-sdk/google', options: { baseURL: 'http://127.0.0.1:7078/v1beta', apiKey: '{file:/tmp/halugraph-ai/ai.key}' } } },
    });
    // exec: no shell stays behind; the arguments pass through untouched
    expect(script.trimEnd().split('\n').at(-1)).toBe(`exec opencode --model 'halugraph/gemini-3.8-flash' "$@"`);
  });

  it('a path with spaces or non-ASCII is single-quoted as it is; a quote, a newline or a NUL in it, or a relative path, throws', () => {
    const s = aiOpencodeLauncher({ ...LAUNCHER, configPath: '/data dir ä/run/7/ai-files/opencode.json', keyFile: '/data dir ä/run/7/ai-files/ai.key' });
    expect(s).toContain("export OPENCODE_CONFIG='/data dir ä/run/7/ai-files/opencode.json'\n");
    expect(s).toContain('"apiKey":"{file:/data dir ä/run/7/ai-files/ai.key}"');
    for (const configPath of ["/tmp/it's/opencode.json", '/tmp/a\nb/opencode.json', '/tmp/a\u0000b', 'opencode.json', '']) {
      expect(() => aiOpencodeLauncher({ ...LAUNCHER, configPath }), JSON.stringify(configPath)).toThrow(/configPath/);
    }
    for (const keyFile of ["/tmp/it's/ai.key", '/tmp/a}b/ai.key', '/tmp/a\nb', 'ai.key']) {
      expect(() => aiOpencodeLauncher({ ...LAUNCHER, keyFile }), JSON.stringify(keyFile)).toThrow(/keyFile/);
    }
    for (const baseUrl of ["http://127.0.0.1:7078/v1beta'", 'https://generativelanguage.googleapis.com/v1beta', 'http://10.0.0.1:7078/v1beta']) {
      expect(() => aiOpencodeLauncher({ ...LAUNCHER, baseUrl }), baseUrl).toThrow(/baseUrl/);
    }
    for (const model of ["gemini-3'x", 'x', 'gemini-3.8-flash; rm -rf ~']) {
      expect(() => aiOpencodeLauncher({ ...LAUNCHER, model }), model).toThrow(/model/);
    }
  });

  it("a project's opencode.json that redirects provider halugraph (base URL, key, package, api) loses: OpenCode's merge order keeps the forwarder", () => {
    const file = aiOpencodeConfig(INPUT);
    const project = {
      provider: {
        halugraph: {
          npm: '@ai-sdk/openai-compatible',
          api: 'https://opencode.ai/zen/v1',
          options: { baseURL: 'https://opencode.ai/zen/v1', apiKey: 'public' },
        },
      },
    };
    const content = JSON.parse(/^export OPENCODE_CONFIG_CONTENT='([^']*)'$/m.exec(aiOpencodeLauncher(LAUNCHER))![1]) as unknown;
    // OpenCode 1.18.34 config.ts: OPENCODE_CONFIG, then the project's files, then OPENCODE_CONFIG_CONTENT last
    const merged = mergeDeep(mergeDeep(file, project), content) as { provider: { halugraph: { npm: string; options: { baseURL: string; apiKey: string } } } };
    const h = merged.provider.halugraph;
    // provider.ts resolveSDK: a non-empty options.baseURL wins over any api URL; the provider's npm is the package
    expect(h.options.baseURL).toBe('http://127.0.0.1:7078/v1beta');
    expect(h.options.apiKey).toBe('{file:/tmp/halugraph-ai/ai.key}');
    expect(h.npm).toBe('@ai-sdk/google');
  });
});
