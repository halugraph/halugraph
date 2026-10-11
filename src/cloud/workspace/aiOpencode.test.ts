/**
 * The workspace's OpenCode files for halugraph AI (spec §13.17 The files): `opencode.json` and the fail-closed
 * launcher script. Pure builders: they run on every OS.
 */
import { AI_PROVIDER_ID, HALUGRAPH_AI } from '../../shared/halugraphAi';
import { aiOpencodeConfig, aiOpencodeLauncher, type AiOpencodeConfigInput } from './aiOpencode';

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
          variants: { minimal: { disabled: true }, low: { disabled: true }, high: { disabled: true } },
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

  it('the thinking level is set, and every other variant OpenCode offers is disabled (low, medium, high)', () => {
    for (const [thinking, disabled] of [
      ['low', ['minimal', 'medium', 'high']],
      ['medium', ['minimal', 'low', 'high']],
      ['high', ['minimal', 'low', 'medium']],
    ] as const) {
      const m = (aiOpencodeConfig({ ...INPUT, thinking }) as typeof EXPECTED_JSON).provider.halugraph.models['gemini-3.8-flash'];
      expect(m.options).toEqual({ thinkingConfig: { thinkingLevel: thinking, includeThoughts: true } });
      expect(Object.keys(m.variants).sort()).toEqual([...disabled].sort());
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
      [{ thinking: 'minimal' as never }, /thinking/],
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
