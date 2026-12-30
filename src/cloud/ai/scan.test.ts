/**
 * halugraph AI's scanner and rewrite (spec §13.17 The scanner, The rewrite, The bound and admission): the allow-list
 * over decoded keys, the strict grammar and its limits, the string skipper, the slices and the fresh parts, the input
 * bound, the CPU a hostile body costs, and every refusal sentence against OpenCode 1.18.34's retry and overflow
 * patterns. Pure: runs on every OS.
 */
import { AI_THINKING_LEVELS, AI_EXTRA_OVERFLOW_PATTERNS, AI_EXTRA_RETRY_PATTERNS, OPENCODE_OVERFLOW_PATTERNS, OPENCODE_RETRY_PATTERNS, type AiThinking } from '../../shared/halugraphAi';
import { cpuMs, makeRng, type Rng } from '../../shared/testHelpers';
import {
  AI_BOUND,
  AI_SCAN_LIMITS,
  aiMaxOutputTokens,
  buildAiRequest,
  buildCountTokensRequest,
  inputBound,
  scanAiRequest,
  type ScanResult,
} from './scan';

const MIB = 1024 * 1024;
const CTX = 1_048_576;
const enc = (v: unknown, indent?: number): Buffer => Buffer.from(JSON.stringify(v, null, indent));
const asBuf = (raw: Buffer | string): Buffer => (typeof raw === 'string' ? Buffer.from(raw) : raw);

function ok(raw: Buffer | string): ScanResult {
  const r = scanAiRequest(asBuf(raw));
  if (!r.ok) throw new Error(`refused: ${r.message}`);
  return r;
}
function refused(raw: Buffer | string): string {
  const r = scanAiRequest(asBuf(raw));
  expect(r.ok, typeof raw === 'string' ? raw.slice(0, 200) : 'a buffer').toBe(false);
  if (r.ok) throw new Error('accepted');
  expect(r.code).toBe('request');
  return r.message;
}
const body = (parts: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> => ({ contents: [{ role: 'user', parts }], ...extra });
const parsed = (bufs: Buffer[]): Record<string, unknown> => JSON.parse(Buffer.concat(bufs).toString('utf8')) as Record<string, unknown>;
const OPTS = { maxOutputTokens: 32_000, thinking: 'medium' as const };
const SAFETY_ID = 'hlg-0123456789abcdef01234567';

// ---------------------------------------------------------------------------------------------------------------
// OpenCode 1.18.34's retry and overflow rules (src/shared/halugraphAi.ts, pinned byte for byte against OpenCode's
// source by src/shared/halugraphAi.test.ts) plus halugraph AI's own phrases: a refusal of the scanner is a 400 that
// OpenCode must neither retry nor take for a context overflow (spec §13.17 Errors: the texts' rules).
// ---------------------------------------------------------------------------------------------------------------
const RETRYABLE_MESSAGE_PATTERNS: readonly RegExp[] = [...OPENCODE_RETRY_PATTERNS, ...AI_EXTRA_RETRY_PATTERNS];
const OVERFLOW_PATTERNS: readonly RegExp[] = [...OPENCODE_OVERFLOW_PATTERNS, ...AI_EXTRA_OVERFLOW_PATTERNS];

// ---------------------------------------------------------------------------------------------------------------
// A reference lexer (regex) for the limits: tokens = { } [ ] : , keys and values; bytes outside strings.
// ---------------------------------------------------------------------------------------------------------------
const TOKEN_RE = /"(?:[^"\\]|\\.)*"|[{}[\]:,]|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g;
function refCounts(json: string): { tokens: number; nonStringBytes: number } {
  let tokens = 0;
  let strBytes = 0;
  for (const m of json.matchAll(TOKEN_RE)) {
    tokens++;
    if (m[0][0] === '"') strBytes += Buffer.byteLength(m[0]);
  }
  return { tokens, nonStringBytes: Buffer.byteLength(json) - strBytes };
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Round trip
// ---------------------------------------------------------------------------------------------------------------

const OPENCODE_REQUEST = {
  contents: [
    {
      role: 'user',
      parts: [{ text: 'Make the graph blink.\n"quoted" \\ back' }, { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk' } }],
    },
    {
      role: 'model',
      parts: [
        { thought: true, text: 'Let me read the file.', thoughtSignature: 'c2lnbmF0dXJlLTE=' },
        { functionCall: { id: 'call_1', name: 'read', args: { filePath: 'graphs/a b/ü.yaml', 'file-path': 1, fileData: { x: [1, 2] } } }, thoughtSignature: 'c2lnLTI=' },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'call_1',
            name: 'read',
            response: { output: 'nodes: []', metadata: { truncated: false } },
            parts: [{ inlineData: { mimeType: 'image/jpeg', data: '/9j/4AAQSkZJRg==' } }],
          },
        },
      ],
    },
  ],
  systemInstruction: { parts: [{ text: 'You are OpenCode.' }, { text: 'Be brief.' }] },
  tools: [
    {
      functionDeclarations: [
        { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { filePath: { type: 'string' } }, required: ['filePath'] } },
        { name: 'bash', description: 'Run', parametersJsonSchema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', additionalProperties: false } },
      ],
    },
  ],
  toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
  safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' }],
  generationConfig: { maxOutputTokens: 32_000, temperature: 1, topP: 0.95, thinkingConfig: { includeThoughts: true, thinkingLevel: 'high' } },
};

describe('the round trip (spec §13.17 The scanner, The rewrite)', () => {
  it('an OpenCode-shaped request: the rebuilt body has the slices, the fresh parts and the safety identifier', () => {
    const raw = enc(OPENCODE_REQUEST, 2);
    const scan = ok(raw);
    const out = buildAiRequest(raw, scan, { ...OPTS, safetyId: SAFETY_ID });
    const got = parsed(out);
    expect(got).toEqual({
      contents: OPENCODE_REQUEST.contents,
      systemInstruction: OPENCODE_REQUEST.systemInstruction,
      tools: OPENCODE_REQUEST.tools,
      toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_NONE' }],
      generationConfig: { maxOutputTokens: 32_000, thinkingConfig: { thinkingLevel: 'medium', includeThoughts: true } },
      labels: { safety_identifier: SAFETY_ID },
    });
    expect(Object.keys(got)).toEqual(['contents', 'systemInstruction', 'tools', 'toolConfig', 'safetySettings', 'generationConfig', 'labels']);
    expect(scan.dropped).toEqual([]);
  });

  it('contents, systemInstruction and tools are byte-identical slices of the same memory', () => {
    const raw = enc(OPENCODE_REQUEST, 2);
    const scan = ok(raw);
    const out = buildAiRequest(raw, scan, OPTS);
    for (const key of ['contents', 'systemInstruction', 'tools'] as const) {
      const [a, b] = scan.ranges[key]!;
      expect(JSON.parse(raw.subarray(a, b).toString('utf8'))).toEqual(OPENCODE_REQUEST[key]);
      const slice = out.find((s) => s.byteOffset === raw.byteOffset + a && s.length === b - a);
      expect(slice, key).toBeDefined();
      expect(slice!.buffer).toBe(raw.buffer);
      // the value exactly as the client wrote it: its own whitespace, from its first byte to its last
      expect(slice!.toString('utf8')).toMatch(/^[[{]\n {4}/);
      expect(slice!.toString('utf8')).toMatch(/\n {2}[\]}]$/);
    }
  });

  it('starts with {"contents": and ends with one closing brace; no Buffer is the whole body', () => {
    const raw = enc(OPENCODE_REQUEST);
    const out = buildAiRequest(raw, ok(raw), OPTS);
    expect(out[0].toString()).toBe('{"contents":');
    expect(out[out.length - 1].toString().endsWith('}')).toBe(true);
    expect(out.every((b) => Buffer.isBuffer(b))).toBe(true);
    expect(out.some((b) => b.length === raw.length && b.buffer === raw.buffer && b.byteOffset === raw.byteOffset)).toBe(false);
  });

  it('counts: Content objects (systemInstruction included), parts (functionResponse parts included), media', () => {
    const scan = ok(enc(OPENCODE_REQUEST));
    expect(scan.contentsCount).toBe(4);
    expect(scan.partsCount).toBe(2 + 2 + 1 + 1 + 2);
    expect(scan.media).toEqual([
      { mime: 'image/png', bytes: 45 },
      { mime: 'image/jpeg', bytes: 10 },
    ]);
    expect(scan.generationConfig).toEqual(OPENCODE_REQUEST.generationConfig);
    expect(scan.toolConfig).toEqual(OPENCODE_REQUEST.toolConfig);
    expect(scan.safetySettings).toEqual(OPENCODE_REQUEST.safetySettings);
  });

  it('a request without systemInstruction, tools and configs: contents and a fresh generationConfig only', () => {
    const raw = enc(body([{ text: 'hi' }]));
    const scan = ok(raw);
    expect(scan.ranges.systemInstruction).toBeUndefined();
    expect(scan.ranges.tools).toBeUndefined();
    expect(parsed(buildAiRequest(raw, scan, OPTS))).toEqual({
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      generationConfig: { maxOutputTokens: 32_000, thinkingConfig: { thinkingLevel: 'medium' } },
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 2. Rewrites of generationConfig
// ---------------------------------------------------------------------------------------------------------------

function rewritten(g: unknown, o: { maxOutputTokens?: number; thinking?: AiThinking } = {}): Record<string, unknown> {
  const raw = enc(body([{ text: 'x' }], g === undefined ? {} : { generationConfig: g }));
  const scan = ok(raw);
  const opts = { maxOutputTokens: o.maxOutputTokens ?? 32_000, thinking: o.thinking ?? 'medium' };
  const out = parsed(buildAiRequest(raw, scan, opts)).generationConfig as Record<string, unknown>;
  expect(aiMaxOutputTokens(scan, opts.maxOutputTokens)).toBe(out.maxOutputTokens);
  return out;
}

describe('generationConfig is rebuilt (spec §13.17 The rewrite)', () => {
  it('thinkingBudget is removed; thinkingLevel is the configured one', () => {
    expect(rewritten({ thinkingConfig: { thinkingBudget: 24_576 } }).thinkingConfig).toEqual({ thinkingLevel: 'medium' });
    expect(rewritten({ thinkingConfig: { thinkingBudget: -1, includeThoughts: true } }).thinkingConfig).toEqual({ thinkingLevel: 'medium', includeThoughts: true });
    expect(rewritten({ thinking_config: { thinking_budget: 5 } }).thinkingConfig).toEqual({ thinkingLevel: 'medium' });
    for (const thinking of AI_THINKING_LEVELS) {
      expect(rewritten({ thinkingConfig: { thinkingLevel: 'minimal' } }, { thinking }).thinkingConfig).toEqual({ thinkingLevel: thinking });
      expect(rewritten(undefined, { thinking }).thinkingConfig).toEqual({ thinkingLevel: thinking });
    }
  });

  it('includeThoughts only when exactly true', () => {
    expect(rewritten({ thinkingConfig: { includeThoughts: true } }).thinkingConfig).toEqual({ thinkingLevel: 'medium', includeThoughts: true });
    for (const v of [false, 'true', 1, null, {}]) expect(rewritten({ thinkingConfig: { includeThoughts: v } }).thinkingConfig).toEqual({ thinkingLevel: 'medium' });
    expect(rewritten({ thinkingConfig: [true] }).thinkingConfig).toEqual({ thinkingLevel: 'medium' });
    expect(rewritten({ thinkingConfig: 'x' }).thinkingConfig).toEqual({ thinkingLevel: 'medium' });
  });

  it('maxOutputTokens: absent → the cap; above → the cap; below → kept; not a whole number > 0 → the cap', () => {
    expect(rewritten({}).maxOutputTokens).toBe(32_000);
    expect(rewritten(undefined).maxOutputTokens).toBe(32_000);
    expect(rewritten({ maxOutputTokens: 40_000 }).maxOutputTokens).toBe(32_000);
    expect(rewritten({ maxOutputTokens: 32_000 }).maxOutputTokens).toBe(32_000);
    expect(rewritten({ maxOutputTokens: 1_000 }).maxOutputTokens).toBe(1_000);
    expect(rewritten({ maxOutputTokens: 1 }).maxOutputTokens).toBe(1);
    for (const v of [-5, 0, 1.5, '9', null, true, 1e300, 2 ** 53, [5], { n: 5 }]) expect(rewritten({ maxOutputTokens: v }).maxOutputTokens, JSON.stringify(v)).toBe(32_000);
    expect(rewritten({ max_output_tokens: 10 }).maxOutputTokens).toBe(32_000);
    expect(rewritten({ maxOutputTokens: 5_000 }, { maxOutputTokens: 4_096 }).maxOutputTokens).toBe(4_096);
  });

  it('drops everything not on the copy list (snake aliases and unknown keys too)', () => {
    const g = rewritten({
      candidateCount: 2,
      responseModalities: ['AUDIO'],
      responseLogprobs: true,
      logprobs: 5,
      speechConfig: { voiceConfig: {} },
      imageConfig: { aspectRatio: '1:1' },
      audioTimestamp: true,
      enableAffectiveDialog: true,
      routingConfig: { autoMode: {} },
      response_mime_type: 'application/json',
      stop_sequences: ['x'],
      unknownThing: 1,
    });
    expect(g).toEqual({ maxOutputTokens: 32_000, thinkingConfig: { thinkingLevel: 'medium' } });
  });

  it('store: false exactly once and last, whatever the client sent; never in countTokens', () => {
    const raw = enc({ ...OPENCODE_REQUEST, store: true });
    const scan = ok(raw);
    const text = Buffer.concat(buildAiRequest(raw, scan, { ...OPTS, safetyId: SAFETY_ID, store: false })).toString('utf8');
    expect(text.match(/"store"/g)).toHaveLength(1);
    expect(text.endsWith(',"store":false}')).toBe(true);
    expect(parsed([Buffer.from(text)]).store).toBe(false);
    expect(parsed(buildAiRequest(raw, scan, OPTS))).not.toHaveProperty('store');
    const counted = Buffer.concat(buildCountTokensRequest(raw, scan, { ...OPTS, store: false, model: 'gemini-helium' })).toString('utf8');
    expect(counted).not.toContain('"store"');
  });

  it('a "__proto__" or "constructor" member is dropped and pollutes nothing', () => {
    const raw = Buffer.from('{"contents":[{"parts":[]}],"generationConfig":{"__proto__":{"temperature":9,"polluted":1},"constructor":{"x":1},"topK":3}}');
    const scan = ok(raw);
    const g = parsed(buildAiRequest(raw, scan, OPTS)).generationConfig as Record<string, unknown>;
    expect(g).toEqual({ maxOutputTokens: 32_000, thinkingConfig: { thinkingLevel: 'medium' } });
    expect(Object.prototype.hasOwnProperty.call(g, 'temperature')).toBe(false);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('copies the allowed keys as given; temperature, topP and topK are dropped (Google ignores them on the current models)', () => {
    const allowed = {
      stopSequences: ['END', '\u0000x'],
      responseMimeType: 'application/json',
      responseSchema: { type: 'OBJECT', properties: { a: { type: 'STRING' } } },
      responseJsonSchema: { type: 'object', 'file-path': true },
      seed: -7,
      presencePenalty: 0.1,
      frequencyPenalty: -0.2,
      mediaResolution: 'MEDIA_RESOLUTION_HIGH',
    };
    expect(rewritten({ ...allowed, temperature: 0.25, topP: 0.5, topK: 40 })).toEqual({ ...allowed, maxOutputTokens: 32_000, thinkingConfig: { thinkingLevel: 'medium' } });
  });

  it('a top-level generation_config (snake) is dropped: the fresh config has the defaults only', () => {
    const raw = enc(body([{ text: 'x' }], { generation_config: { temperature: 2, thinking_config: { thinking_budget: 99 } } }));
    const scan = ok(raw);
    expect(scan.dropped).toEqual(['generation_config']);
    expect(parsed(buildAiRequest(raw, scan, OPTS)).generationConfig).toEqual({ maxOutputTokens: 32_000, thinkingConfig: { thinkingLevel: 'medium' } });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 3. The top level, toolConfig, safetySettings, labels
// ---------------------------------------------------------------------------------------------------------------

describe('the top level (spec §13.17 The scanner, The rewrite)', () => {
  it('drops cachedContent, serviceTier, store, labels, snake aliases and unknown keys, and names them', () => {
    const raw = enc(
      body([{ text: 'x' }], {
        cachedContent: 'cachedContents/abc',
        serviceTier: 'priority',
        store: true,
        labels: { safety_identifier: 'spoofed', team: 'x' },
        system_instruction: { parts: [{ text: 'snake' }] },
        unknownThing: { deep: [1, { fileData: {} }] },
      }),
    );
    const scan = ok(raw);
    expect(scan.dropped).toEqual(['cachedContent', 'serviceTier', 'store', 'labels', 'system_instruction', 'unknownThing']);
    const got = parsed(buildAiRequest(raw, scan, OPTS));
    expect(Object.keys(got)).toEqual(['contents', 'generationConfig']);
    const withId = parsed(buildAiRequest(raw, scan, { ...OPTS, safetyId: SAFETY_ID }));
    expect(withId.labels).toEqual({ safety_identifier: SAFETY_ID });
  });

  it('a dropped name that is not a plain field name is listed as "?"; the list is bounded', () => {
    const many: Record<string, number> = {};
    for (let i = 0; i < 40; i++) many[`extra${i}`] = i;
    const scan = ok(enc(body([{ text: 'x' }], { 'a b': 1, 'é': 2, '': 3, ...many })));
    expect(scan.dropped.slice(0, 3)).toEqual(['?', '?', '?']);
    expect(scan.dropped.length).toBeLessThanOrEqual(17);
    expect(scan.dropped[scan.dropped.length - 1]).toBe('…');
  });

  it('the top level holds at most 64 members (OpenCode sends 7): a 65th is refused before its name is read', () => {
    expect(AI_SCAN_LIMITS.topFields).toBe(64);
    const members = (n: number) => {
      const extra: Record<string, number> = {};
      for (let i = 0; i < n - 1; i++) extra[`extra${i}`] = i;
      return enc(body([{ text: 'x' }], extra));
    };
    expect(ok(members(64)).dropped).toHaveLength(17);
    expect(refused(members(65))).toBe('This request has more fields than halugraph AI takes.');
    // known members count too; the limit is the same whatever the names
    const known = enc(body([{ text: 'x' }], { systemInstruction: { parts: [] }, generationConfig: {}, tools: [] }));
    expect(ok(known).dropped).toEqual([]);
  });

  it('a decoded key is exactly what JSON.parse reads (seeded): equal names are duplicates, a bad escape is malformed', () => {
    const SEED = 0xdec0de;
    const rng = makeRng(SEED);
    const chars = ['a', 'Z', '_', '0', ' ', '"', '\\', '/', '\n', '\t', '\u0001', '\u007f', 'é', 'ÿ', '\u0100', '名', '\u{1F600}', '\uD800', '\uDC00'];
    const encode = (name: string): string => {
      let out = '';
      for (const c of name) {
        for (const u of c.length === 1 ? [c] : [c[0], c[1]]) {
          const code = u.charCodeAt(0);
          const must = code < 0x20 || u === '"' || u === '\\' || (code >= 0xd800 && code <= 0xdfff);
          if (must || rng.int(3) === 0) {
            const simple = { '"': '\\"', '\\': '\\\\', '/': '\\/', '\n': '\\n', '\t': '\\t' }[u];
            const hex = code.toString(16).padStart(4, '0');
            out += simple && rng.int(2) ? simple : `\\u${rng.int(2) ? hex : hex.toUpperCase()}`;
          } else out += u;
        }
      }
      return out;
    };
    const doc = (k1: string, k2: string) => Buffer.from(`{"contents":[{"parts":[{"text":"x"}]}],"${k1}":0,"${k2}":1}`);
    let dup = 0;
    for (let i = 0; i < 1500; i++) {
      const name = Array.from({ length: 1 + rng.int(8) }, () => rng.pick(chars)).join('');
      const other = rng.int(3) === 0 ? name : Array.from({ length: 1 + rng.int(8) }, () => rng.pick(chars)).join('');
      const k1 = encode(name);
      const k2 = encode(other);
      const raw = doc(k1, k2);
      const where = `seed ${SEED} #${i}: ${raw.toString('utf8')}`;
      expect(JSON.parse(`"${k1}"`), where).toBe(name);
      const r = scanAiRequest(raw);
      if (name === other) {
        dup++;
        expect(r.ok ? '' : r.message, where).toBe('halugraph AI takes a field of the request only once.');
      } else expect(r.ok, where).toBe(true);
    }
    expect(dup).toBeGreaterThan(300);
    // escapes JSON.parse refuses are malformed; a known field written with escapes is that field
    for (const bad of ['\\x41', '\\u12G4', '\\u004', '\\U0041', '\\\'', '\\0', 'a\u0001b', 'a\tb']) {
      const raw = Buffer.from(`{"contents":[{"parts":[{"text":"x"}]}],"${bad}":0}`);
      expect(() => JSON.parse(raw.toString('utf8')), bad).toThrow();
      expect(refused(raw), bad).toMatch(/^This request is not well-formed JSON \(/);
    }
    const known = Buffer.from(`{"${'\\u0063'}ontents":[{"${'\\u0070\\u0061rts'}":[{"te\\u0078t":"x"}]}],"generation\\u0043onfig":{"maxOutputTokens":5}}`);
    const k = ok(known);
    expect(k.dropped).toEqual([]);
    expect(k.partsCount).toBe(1);
    expect(k.generationConfig).toEqual({ maxOutputTokens: 5 });
  });

  it('toolConfig keeps functionCallingConfig only; without it there is no toolConfig', () => {
    const one = enc(body([{ text: 'x' }], { toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['read'] }, retrievalConfig: { latLng: {} }, x: 1 } }));
    expect(parsed(buildAiRequest(one, ok(one), OPTS)).toolConfig).toEqual({ functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['read'] } });
    const none = enc(body([{ text: 'x' }], { toolConfig: { retrievalConfig: {} } }));
    expect(parsed(buildAiRequest(none, ok(none), OPTS)).toolConfig).toBeUndefined();
  });

  it('safetySettings keep {category, threshold} strings only', () => {
    const raw = enc(
      body([{ text: 'x' }], {
        safetySettings: [
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH', method: 'SEVERITY' },
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: 3 },
          'x',
          null,
        ],
      }),
    );
    expect(parsed(buildAiRequest(raw, ok(raw), OPTS)).safetySettings).toEqual([{ category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH' }]);
    const none = enc(body([{ text: 'x' }], { safetySettings: [{ method: 'x' }] }));
    expect(parsed(buildAiRequest(none, ok(none), OPTS)).safetySettings).toBeUndefined();
  });

  it('toolConfig, safetySettings and generationConfig must be an object, an array and an object', () => {
    expect(refused(enc(body([{ text: 'x' }], { generationConfig: [] })))).toBe('halugraph AI takes "generationConfig" only as an object.');
    expect(refused(enc(body([{ text: 'x' }], { generationConfig: null })))).toBe('halugraph AI takes "generationConfig" only as an object.');
    expect(refused(enc(body([{ text: 'x' }], { toolConfig: 'x' })))).toBe('halugraph AI takes "toolConfig" only as an object.');
    expect(refused(enc(body([{ text: 'x' }], { safetySettings: {} })))).toBe('halugraph AI takes "safetySettings" only as a list.');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 4. Allow-list refusals
// ---------------------------------------------------------------------------------------------------------------

const PART_REFUSED = ['fileData', 'file_data', 'videoMetadata', 'video_metadata', 'mediaResolution', 'media_resolution', 'partMetadata', 'part_metadata', 'executableCode', 'executable_code', 'codeExecutionResult', 'code_execution_result'];
const TOOL_REFUSED = ['googleSearch', 'google_search', 'googleSearchRetrieval', 'urlContext', 'url_context', 'codeExecution', 'computerUse', 'fileSearch', 'mcpServers', 'googleMaps', 'retrieval', 'enterpriseWebSearch'];

describe('the allow-list (spec §13.17 The scanner)', () => {
  it.each(PART_REFUSED)('a Part with %s is refused with its path', (key) => {
    expect(refused(enc(body([{ [key]: { fileUri: 'gs://bucket/x', mimeType: 'application/pdf' } }])))).toBe(`halugraph AI does not take "contents[].parts[].${key}".`);
  });

  it('fileData anywhere: systemInstruction, a later Content, functionResponse.parts', () => {
    expect(refused(enc(body([{ text: 'x' }], { systemInstruction: { parts: [{ fileData: {} }] } })))).toBe('halugraph AI does not take "systemInstruction.parts[].fileData".');
    expect(refused(enc({ contents: [{ parts: [{ text: 'x' }] }, { role: 'user', parts: [{ text: 'y' }, { file_data: {} }] }] }))).toBe('halugraph AI does not take "contents[].parts[].file_data".');
    expect(refused(enc(body([{ functionResponse: { name: 'f', response: {}, parts: [{ fileData: { fileUri: 'x' } }] } }])))).toBe(
      'halugraph AI does not take "contents[].parts[].functionResponse.parts[].fileData".',
    );
    expect(refused(enc(body([{ functionResponse: { name: 'f', parts: [{ file_data: {} }] } }])))).toBe('halugraph AI does not take "contents[].parts[].functionResponse.parts[].file_data".');
  });

  it('functionResponse willContinue and scheduling; FunctionDeclaration behavior', () => {
    for (const key of ['willContinue', 'will_continue', 'scheduling']) {
      expect(refused(enc(body([{ functionResponse: { name: 'f', response: {}, [key]: 'SILENT' } }])))).toBe(`halugraph AI does not take "contents[].parts[].functionResponse.${key}".`);
    }
    expect(refused(enc(body([{ text: 'x' }], { tools: [{ functionDeclarations: [{ name: 'f', behavior: 'NON_BLOCKING' }] }] })))).toBe(
      'halugraph AI does not take "tools[].functionDeclarations[].behavior".',
    );
  });

  it.each(TOOL_REFUSED)('a %s tool is refused by name', (key) => {
    expect(refused(enc(body([{ text: 'x' }], { tools: [{ [key]: {} }] })))).toBe(`halugraph AI offers your own function tools only, not ${key}.`);
    expect(refused(enc(body([{ text: 'x' }], { tools: [{ functionDeclarations: [] }, { [key]: {} }] })))).toBe(`halugraph AI offers your own function tools only, not ${key}.`);
  });

  it('tools: two keys, two spellings, an empty or unknown tool, not an array, an item that is not an object', () => {
    expect(refused(enc(body([{ text: 'x' }], { tools: [{ functionDeclarations: [], googleSearch: {} }] })))).toBe('halugraph AI offers your own function tools only, not googleSearch.');
    expect(refused('{"contents":[{"parts":[{"text":"x"}]}],"tools":[{"functionDeclarations":[],"function_declarations":[]}]}')).toBe(
      'halugraph AI takes "tools[].functionDeclarations" only once.',
    );
    expect(refused(enc(body([{ text: 'x' }], { tools: [{}] })))).toBe('halugraph AI offers your own function tools only.');
    expect(refused(enc(body([{ text: 'x' }], { tools: [{ newToolKind2027: {} }] })))).toBe('halugraph AI offers your own function tools only.');
    expect(refused(enc(body([{ text: 'x' }], { tools: { functionDeclarations: [] } })))).toBe('halugraph AI takes "tools" only as a list.');
    expect(refused(enc(body([{ text: 'x' }], { tools: ['googleSearch'] })))).toBe('halugraph AI takes "tools[]" only as an object.');
    expect(refused(enc(body([{ text: 'x' }], { tools: [{ functionDeclarations: {} }] })))).toBe('halugraph AI takes "tools[].functionDeclarations" only as a list.');
    expect(refused(enc(body([{ text: 'x' }], { tools: [{ functionDeclarations: [{ name: 'f', parameters: {}, x: 1 }] }] })))).toBe(
      'halugraph AI does not take an unknown field in "tools[].functionDeclarations[]".',
    );
  });

  it('two spellings of one field, or a duplicate key, in a Part or a Content', () => {
    expect(refused('{"contents":[{"parts":[{"inlineData":{"mimeType":"image/png","data":""},"inline_data":{"mime_type":"image/png","data":""}}]}]}')).toBe(
      'halugraph AI takes "contents[].parts[].inlineData" only once.',
    );
    expect(refused('{"contents":[{"parts":[{"text":"a","text":"b"}]}]}')).toBe('halugraph AI takes "contents[].parts[].text" only once.');
    expect(refused('{"contents":[{"role":"user","parts":[],"parts":[{"fileData":{}}]}]}')).toBe('halugraph AI takes "contents[].parts" only once.');
    expect(refused('{"contents":[{"role":"user","role":"model","parts":[]}]}')).toBe('halugraph AI takes "contents[].role" only once.');
    expect(refused('{"contents":[{"parts":[{"inlineData":{"mimeType":"image/png","mime_type":"application/pdf","data":""}}]}]}')).toBe(
      'halugraph AI takes "contents[].parts[].inlineData.mimeType" only once.',
    );
  });

  it('shapes: a contents item that is not an object, a parts item that is a number, scalar types', () => {
    expect(refused(enc({ contents: ['hi'] }))).toBe('halugraph AI takes "contents[]" only as an object.');
    expect(refused(enc({ contents: [[]] }))).toBe('halugraph AI takes "contents[]" only as an object.');
    expect(refused(enc({ contents: [{ parts: [5] }] }))).toBe('halugraph AI takes "contents[].parts[]" only as an object.');
    expect(refused(enc({ contents: [{ parts: {} }] }))).toBe('halugraph AI takes "contents[].parts" only as a list.');
    expect(refused(enc({ contents: [{ role: 5, parts: [] }] }))).toBe('halugraph AI takes "contents[].role" only as a string.');
    expect(refused(enc(body([{ text: { fileData: {} } }])))).toBe('halugraph AI takes "contents[].parts[].text" only as a string.');
    expect(refused(enc(body([{ thought: 'yes' }])))).toBe('halugraph AI takes "contents[].parts[].thought" only as true or false.');
    expect(refused(enc(body([{ thought: null }])))).toBe('halugraph AI takes "contents[].parts[].thought" only as true or false.');
    expect(refused(enc(body([{ thoughtSignature: 7 }])))).toBe('halugraph AI takes "contents[].parts[].thoughtSignature" only as a string.');
    expect(refused(enc(body([{ inlineData: null }])))).toBe('halugraph AI takes "contents[].parts[].inlineData" only as an object.');
    expect(refused(enc(body([{ inlineData: { mimeType: 'image/png', data: 5 } }])))).toBe('halugraph AI takes "contents[].parts[].inlineData.data" only as a string.');
    expect(refused(enc(body([{ functionCall: 'x' }])))).toBe('halugraph AI takes "contents[].parts[].functionCall" only as an object.');
    expect(refused(enc(body([{ functionCall: { name: ['f'] } }])))).toBe('halugraph AI takes "contents[].parts[].functionCall.name" only as a string.');
    expect(refused(enc(body([{ functionResponse: { parts: [{ text: 'x' }] } }])))).toBe(
      'halugraph AI does not take an unknown field in "contents[].parts[].functionResponse.parts[]".',
    );
    expect(refused(enc({ contents: [{ parts: [] }], systemInstruction: 'Be brief.' }))).toBe('halugraph AI takes "systemInstruction" only as an object.');
  });

  it('unknown keys in structural positions are refused without echoing the name', () => {
    expect(refused(enc(body([{ text: 'x', rate_limit_429_timeout: 1 }])))).toBe('halugraph AI does not take an unknown field in "contents[].parts[]".');
    expect(refused(enc({ contents: [{ parts: [], extra: 1 }] }))).toBe('halugraph AI does not take an unknown field in "contents[]".');
    expect(refused(enc(body([{ inlineData: { mimeType: 'image/png', data: '', displayName: 'x' } }])))).toBe(
      'halugraph AI does not take an unknown field in "contents[].parts[].inlineData".',
    );
    expect(refused(enc(body([{ functionCall: { name: 'f', args: {}, partialArgs: [] } }])))).toBe('halugraph AI does not take an unknown field in "contents[].parts[].functionCall".');
    expect(refused(enc(body([{ Text: 'x' }])))).toBe('halugraph AI does not take an unknown field in "contents[].parts[]".');
    expect(refused(enc(body([{ inline_Data: {} }])))).toBe('halugraph AI does not take an unknown field in "contents[].parts[]".');
  });

  it('accepts every allowed key in both spellings', () => {
    ok(
      enc({
        contents: [
          {
            role: 'user',
            parts: [
              { inline_data: { mime_type: 'image/png', data: '' } },
              { function_call: { id: 'a', name: 'f', args: { x: 1 } } },
              { function_response: { id: 'a', name: 'f', response: { y: 2 }, parts: [{ inline_data: { mime_type: 'text/plain', data: 'eA==' } }] } },
              { thought: false, text: '', thought_signature: 'AA==' },
            ],
          },
        ],
        tools: [{ function_declarations: [{ name: 'f', description: 'd', parameters_json_schema: {}, response: {}, response_json_schema: {} }] }],
      }),
    );
    ok(enc({ contents: [{}] }));
    ok(enc({ contents: [{ parts: [{}] }] }));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 5. Decoded keys
// ---------------------------------------------------------------------------------------------------------------

describe('structural keys are compared decoded (spec §13.17 The scanner)', () => {
  it('an escaped "fileData" in a Part is refused; an escaped "text" is text', () => {
    expect(refused('{"contents":[{"parts":[{"\\u0066ileData":{"fileUri":"x"}}]}]}')).toBe('halugraph AI does not take "contents[].parts[].fileData".');
    expect(refused('{"contents":[{"parts":[{"file\\u0044ata":{}}]}]}')).toBe('halugraph AI does not take "contents[].parts[].fileData".');
    expect(refused('{"contents":[{"parts":[{"text":"a","\\u0074ext":"b"}]}]}')).toBe('halugraph AI takes "contents[].parts[].text" only once.');
    const s = ok('{"\\u0063ontents":[{"\\u0070arts":[{"\\u0074ext":"hi"}]}]}');
    expect(s.partsCount).toBe(1);
    expect(s.ranges.contents).toBeDefined();
    expect(refused('{"contents":[{"parts":[{"text":"x"}]}],"tool\\u0073":[{"googl\\u0065Search":{}}]}')).toBe('halugraph AI offers your own function tools only, not googleSearch.');
    expect(refused('{"contents":[{"parts":[{"text":"x"}]}],"\\u0074ools":[{"\\/":{}}]}')).toBe('halugraph AI offers your own function tools only.');
  });

  it('an escaped duplicate of a top-level key is a duplicate', () => {
    expect(refused('{"contents":[{"parts":[]}],"\\u0063ontents":[{"parts":[{"fileData":{}}]}]}')).toBe('halugraph AI takes "contents" only once.');
    expect(refused('{"contents":[{"parts":[]}],"store":1,"\\u0073tore":2}')).toBe('halugraph AI takes a field of the request only once.');
  });

  it('free-form keys are anything: file-path, $ref, non-ASCII, escaped, structural-looking', () => {
    const r = ok(
      '{"contents":[{"parts":[{"functionCall":{"name":"f","args":{"file-path":1,"$ref":"#/x","日本語":[{"fileData":{}}],"\\u0066ileData":{"googleSearch":{}},"":0,"a\\"b":1}}}]}],' +
        '"tools":[{"functionDeclarations":[{"name":"f","parameters":{"properties":{"fileData":{"type":"string"},"\\ud83d\\ude00":{}}}}]}]}',
    );
    expect(r.partsCount).toBe(1);
  });

  it('a structural key longer than 256 bytes is refused; a free-form one is not', () => {
    const long = 'a'.repeat(257);
    expect(refused(`{"contents":[{"parts":[{"${long}":1}]}]}`)).toBe('This request has a field name longer than halugraph AI takes.');
    expect(refused(`{"contents":[{"parts":[]}],"${long}":1}`)).toBe('This request has a field name longer than halugraph AI takes.');
    expect(refused(`{"contents":[{"parts":[{"${'\\u0061'.repeat(52)}":1}]}]}`)).toBe('This request has a field name longer than halugraph AI takes.');
    ok(`{"contents":[{"parts":[{"functionCall":{"name":"f","args":{"${'a'.repeat(100_000)}":1}}}]}]}`);
    // 256 bytes exactly is a name like any other (unknown here)
    expect(refused(`{"contents":[{"parts":[{"${'a'.repeat(256)}":1}]}]}`)).toBe('halugraph AI does not take an unknown field in "contents[].parts[]".');
  });

  it('a structural key with a bad escape or a raw control character is malformed', () => {
    expect(refused('{"contents":[{"parts":[{"te\\xt":"a"}]}]}')).toBe('This request is not well-formed JSON (a bad field name).');
    expect(refused('{"contents":[{"parts":[{"te\u0001xt":"a"}]}]}')).toBe('This request is not well-formed JSON (a bad field name).');
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 6. Grammar and limits
// ---------------------------------------------------------------------------------------------------------------

function nested(depth: number): string {
  // TOP{ contents[ Content{ parts[ Part{ functionCall{ args… : 6 containers before args' own
  const inner = depth - 6;
  return `{"contents":[{"parts":[{"functionCall":{"name":"f","args":${'['.repeat(inner)}${']'.repeat(inner)}}}]}]}`;
}

describe('the grammar and the limits (spec §13.17 The scanner)', () => {
  const MALFORMED: [string, string][] = [
    ['', 'an unexpected end'],
    ['   ', 'an unexpected end'],
    ['﻿{"contents":[{"parts":[]}]}', 'a byte order mark'],
    ['{"contents":[{"parts":[]}]} x', 'bytes after the end'],
    ['{"contents":[{"parts":[]}]}{}', 'bytes after the end'],
    ['{"contents":[{"parts":[]}]}\u0000', 'bytes after the end'],
    ['{"contents":[{"parts":[]}],}', 'a trailing comma'],
    ['{"contents":[{"parts":[{"text":"x"},]}]}', 'a trailing comma'],
    ['{"contents":[{"parts":[{"functionCall":{"args":[1,]}}]}]}', 'a trailing comma'],
    ['{"contents":[{"parts":[{"functionCall":{"args":{"a":1,}}}]}]}', 'a trailing comma'],
    ['{"contents":[{"parts":[]}] // x\n}', 'an unexpected byte'],
    ['{/* c */"contents":[{"parts":[]}]}', 'an unexpected byte'],
    ['{"contents":[{"parts":[{"text":"abc', 'a string without its closing quote'],
    ['{"contents":[{"parts":[{"text":"abc\\"}]}]}', 'a string without its closing quote'],
    ['{"contents":[{"parts":[{"text":"\\u12"}]}]}', 'a bad escape'],
    ['{"contents":[{"parts":[{"text":"\\u123"}]}]}', 'a bad escape'],
    ['{"contents":[{"parts":[{"text":"a\\u123"}]}]}', 'a bad escape'],
    ['{"contents":[{"parts":[{"text":"\\u1"}]}]}', 'a bad escape'],
    ['{"contents":[{"parts":[{"text":"\\u"}]}]}', 'a bad escape'],
    ['{"contents":[{"parts":[{"functionCall":{"args":{"x":01}}}]}]}', 'a bad number'],
    ['{"contents":[{"parts":[{"functionCall":{"args":{"x":1.}}}]}]}', 'a bad number'],
    ['{"contents":[{"parts":[{"functionCall":{"args":{"x":-}}}]}]}', 'a bad number'],
    ['{"contents":[{"parts":[{"functionCall":{"args":{"x":1e}}}]}]}', 'a bad number'],
    ['{"contents":[{"parts":[{"functionCall":{"args":{"x":+1}}}]}]}', 'an unexpected byte'],
    ['{"contents":[{"parts":[{"functionCall":{"args":{"x":.5}}}]}]}', 'an unexpected byte'],
    ['{"contents":[{"parts":[{"functionCall":{"args":{"x":NaN}}}]}]}', 'an unexpected byte'],
    ['{"contents":[{"parts":[{"functionCall":{"args":{"x":tru}}}]}]}', 'an unexpected byte'],
    ['{"contents":[{"parts":[{"functionCall":{"args":{"x":nul}}}]}]}', 'an unexpected byte'],
    ['{"contents":[{"parts":[{"functionCall":{"args":{"x" 1}}}]}]}', 'an unexpected byte'],
    ['{"contents":[{"parts":[{"functionCall":{"args":{1:1}}}]}]}', 'an unexpected byte'],
    ["{'contents':[]}", 'an unexpected byte'],
    ['{"contents":[{"parts":[]}]', 'an unexpected end'],
    ['{"contents":[{"parts":[]}]]', 'an unexpected byte'],
    ['{"contents":[{"parts":[]}}', 'an unexpected byte'],
    ['{"contents" :[]}', 'an unexpected byte'],
    ['{"contents":[{"parts":[{"functionCall":{"args":[1 2]}}]}]}', 'an unexpected byte'],
  ];
  it.each(MALFORMED)('%j → not well-formed (%s)', (text, what) => {
    expect(refused(text)).toBe(`This request is not well-formed JSON (${what}).`);
  });

  it('the top level must be an object', () => {
    for (const t of ['[]', 'null', '5', '"x"', 'true', '[{"contents":[]}]']) expect(refused(t)).toBe('halugraph AI takes a JSON object at the top level.');
  });

  it('a duplicate top-level contents is refused', () => {
    expect(refused('{"contents":[{"parts":[]}],"contents":[{"parts":[{"fileData":{}}]}]}')).toBe('halugraph AI takes "contents" only once.');
    expect(refused('{"contents":[{"parts":[]}],"generationConfig":{},"generation_config":{}}')).toBe('halugraph AI takes "generationConfig" only once.');
    expect(refused('{"contents":[{"parts":[]}],"systemInstruction":{},"system_instruction":{}}')).toBe('halugraph AI takes "systemInstruction" only once.');
  });

  it('contents missing, empty or not an array', () => {
    expect(refused('{}')).toBe('halugraph AI needs "contents" with at least one item.');
    expect(refused('{"generationConfig":{}}')).toBe('halugraph AI needs "contents" with at least one item.');
    expect(refused('{"contents":[]}')).toBe('halugraph AI needs "contents" with at least one item.');
    expect(refused('{"contents":{}}')).toBe('halugraph AI takes "contents" only as a list.');
    expect(refused('{"contents":"x"}')).toBe('halugraph AI takes "contents" only as a list.');
  });

  it('depth 64 is taken, 65 is not', () => {
    expect(AI_SCAN_LIMITS.depth).toBe(64);
    ok(nested(64));
    expect(refused(nested(65))).toBe('This request is nested deeper than halugraph AI takes.');
    expect(refused(nested(10_000))).toBe('This request is nested deeper than halugraph AI takes.');
  });

  it('generationConfig over 1 MiB, toolConfig or safetySettings over 64 KiB are too big', () => {
    expect(AI_SCAN_LIMITS.generationConfig).toBe(MIB);
    expect(AI_SCAN_LIMITS.toolConfig).toBe(64 * 1024);
    expect(AI_SCAN_LIMITS.safetySettings).toBe(64 * 1024);
    const gc = (n: number) => `{"contents":[{"parts":[]}],"generationConfig":{"stopSequences":["${'x'.repeat(n)}"]}}`;
    const overhead = '{"stopSequences":[""]}'.length;
    ok(gc(MIB - overhead));
    expect(refused(gc(MIB - overhead + 1))).toBe('generationConfig is too big for halugraph AI.');
    const tc = (n: number) => `{"contents":[{"parts":[]}],"toolConfig":{"x":"${'x'.repeat(n)}"}}`;
    ok(tc(64 * 1024 - '{"x":""}'.length));
    expect(refused(tc(64 * 1024 - '{"x":""}'.length + 1))).toBe('toolConfig is too big for halugraph AI.');
    const ss = (n: number) => `{"contents":[{"parts":[]}],"safetySettings":["${'x'.repeat(n)}"]}`;
    ok(ss(64 * 1024 - '[""]'.length));
    expect(refused(ss(64 * 1024 - '[""]'.length + 1))).toBe('safetySettings is too big for halugraph AI.');
  });

  it('2 MiB outside strings is taken; 2 MiB + 1 byte is not', () => {
    expect(AI_SCAN_LIMITS.nonStringBytes).toBe(2 * MIB);
    const head = '{"contents":[{"parts":[{"text":"a"}]}]';
    const base = refCounts(head + '}').nonStringBytes;
    const pad = (n: number) => `${head}${' '.repeat(n)}}`;
    expect(refCounts(pad(2 * MIB - base)).nonStringBytes).toBe(2 * MIB);
    ok(pad(2 * MIB - base));
    expect(refused(pad(2 * MIB - base + 1))).toBe('This request has more fields than halugraph AI takes.');
    // whitespace before the first byte and after the last count too
    expect(refused(' '.repeat(2 * MIB) + '{"contents":[{"parts":[]}]}')).toBe('This request has more fields than halugraph AI takes.');
    expect(refused('{"contents":[{"parts":[]}]}' + '\n'.repeat(2 * MIB))).toBe('This request has more fields than halugraph AI takes.');
    // a long number is outside strings as well
    expect(refused(`{"contents":[{"parts":[{"functionCall":{"args":{"n":1${'0'.repeat(2 * MIB)}}}}]}]}`)).toBe('This request has more fields than halugraph AI takes.');
  });

  it('500 000 structural tokens are taken; 500 001 are not', () => {
    expect(AI_SCAN_LIMITS.tokens).toBe(500_000);
    const head = '{"contents":[{"parts":[{"functionCall":{"name":"f","args":{"a":[';
    const tail = ']}}}]}]}';
    const skeleton = refCounts(head + tail).tokens;
    const doc = (total: number): string => {
      // k elements and k − 1 commas; one "[]" (2 tokens) in place of a "0" fixes the parity
      const rest = total - skeleton;
      const k = Math.floor((rest + 1) / 2);
      const parts = new Array<string>(k).fill('0');
      if ((rest + 1) % 2 === 1) parts[0] = '[]';
      return head + parts.join(',') + tail;
    };
    expect(refCounts(doc(500_000)).tokens).toBe(500_000);
    expect(refCounts(doc(500_001)).tokens).toBe(500_001);
    ok(doc(500_000));
    expect(refused(doc(500_001))).toBe('This request has more fields than halugraph AI takes.');
  });

  it('every limit can be set lower (the broker passes AI_SCAN_LIMITS)', () => {
    const r = scanAiRequest(Buffer.from('{"contents":[{"parts":[{"text":"x"}]}]}'), { ...AI_SCAN_LIMITS, tokens: 5 });
    expect(r).toEqual({ ok: false, code: 'request', message: 'This request has more fields than halugraph AI takes.' });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 7. The string skipper and a seeded property test
// ---------------------------------------------------------------------------------------------------------------

describe('the string skipper (spec §13.17 The scanner)', () => {
  const textOf = (raw: string): string => {
    const r = ok(raw);
    const [a, b] = r.ranges.contents;
    return (JSON.parse(Buffer.from(raw).subarray(a, b).toString()) as { parts: { text: string }[] }[])[0].parts[0].text;
  };

  it('\\" does not end a string, \\\\" does, \\\\\\" does not', () => {
    expect(textOf('{"contents":[{"parts":[{"text":"a\\"b"}]}]}')).toBe('a"b');
    expect(textOf('{"contents":[{"parts":[{"text":"a\\\\"}]}]}')).toBe('a\\');
    expect(textOf('{"contents":[{"parts":[{"text":"a\\\\\\"b"}]}]}')).toBe('a\\"b');
    expect(textOf('{"contents":[{"parts":[{"text":"\\\\\\\\"}]}]}')).toBe('\\\\');
    expect(textOf('{"contents":[{"parts":[{"text":"\\""}]}]}')).toBe('"');
    // an odd run inside a key's value must not end it early: "}]}]} is text here
    expect(textOf('{"contents":[{"parts":[{"text":"\\"}]}]}\\"\\\\"}]}]}')).toBe('"}]}]}"\\');
  });

  it('the same past the byte-by-byte look-ahead (Buffer.indexOf finds the quote, the run before it decides)', () => {
    const far = 'x'.repeat(100);
    const json = (s: string) => `{"contents":[{"parts":[{"text":"${far}${s}"}]}]}`;
    expect(textOf(json('a\\"b'))).toBe(`${far}a"b`);
    expect(textOf(json('a\\\\'))).toBe(`${far}a\\`);
    expect(textOf(json('a\\\\\\"b'))).toBe(`${far}a\\"b`);
    expect(textOf(json(`${'\\\\'.repeat(50)}`))).toBe(`${far}${'\\'.repeat(50)}`);
    expect(textOf(json(`${'\\\\'.repeat(50)}\\"`))).toBe(`${far}${'\\'.repeat(50)}"`);
    expect(textOf(json(`a\\"${far}\\"${far}\\\\`))).toBe(`${far}a"${far}"${far}\\`);
    expect(refused(`{"contents":[{"parts":[{"text":"${far}\\"}]}]}`)).toBe('This request is not well-formed JSON (a string without its closing quote).');
    expect(refused(`{"contents":[{"parts":[{"text":"${far}\\u12"}]}]}`)).toBe('This request is not well-formed JSON (a bad escape).');
    for (const tail of ['\\u1', '\\u123']) expect(refused(`{"contents":[{"parts":[{"text":"${far}${tail}"}]}]}`), tail).toBe('This request is not well-formed JSON (a bad escape).');
  });

  it('unicode escapes and multi-byte UTF-8', () => {
    expect(textOf('{"contents":[{"parts":[{"text":"\\u00e9\\ud83d\\ude00\\u0022\\u005c"}]}]}')).toBe('é😀"\\');
    expect(textOf('{"contents":[{"parts":[{"text":"日本語 😀 \\u65e5"}]}]}')).toBe('日本語 😀 日');
    expect(textOf('{"contents":[{"parts":[{"text":"\\\\u12"}]}]}')).toBe('\\u12');
  });

  it('a 40 MiB base64 string', () => {
    const data = Buffer.alloc(30 * MIB, 7).toString('base64');
    expect(data.length).toBe(40 * MIB);
    const raw = enc(body([{ inlineData: { mimeType: 'image/png', data } }]));
    const r = ok(raw);
    expect(r.media).toEqual([{ mime: 'image/png', bytes: 30 * MIB }]);
    expect(r.textBytes).toBe(raw.length - data.length - 2);
  });

  it('a string that ends at the buffer end, or a buffer that ends inside one', () => {
    expect(refused('{"contents":[{"parts":[{"text":"')).toBe('This request is not well-formed JSON (a string without its closing quote).');
    expect(refused('{"contents":[{"parts":[{"text":"\\')).toBe('This request is not well-formed JSON (a string without its closing quote).');
    expect(refused('{"contents":[{"parts":[{"text":"x"')).toBe('This request is not well-formed JSON (an unexpected end).');
    expect(refused('{"')).toBe('This request is not well-formed JSON (a string without its closing quote).');
    expect(refused('{')).toBe('This request is not well-formed JSON (an unexpected end).');
  });

  it('a subarray of a larger buffer (offsets are the subarray’s own)', () => {
    const big = Buffer.from('xxxx{"contents":[{"parts":[{"text":"in"}]}]}yyyy');
    const raw = big.subarray(4, big.length - 4);
    const r = ok(raw);
    const out = buildAiRequest(raw, r, OPTS);
    expect(parsed(out).contents).toEqual([{ parts: [{ text: 'in' }] }]);
  });
});

// The property test's generator: valid requests with random free-form content, random whitespace and random escapes
// (also in structural keys, which must decode to their names).
const FREE_KEY_CHARS = ['a', 'b', 'Z', '_', '-', '$', '0', ' ', 'é', 'ü', '日', '😀', '"', '\\', '/', '\n', '\u0001', ' '];
const STRUCTURAL_LOOKING = ['fileData', 'googleSearch', 'text', 'parts', 'contents', 'inlineData', 'behavior', 'videoMetadata'];
const MIMES = ['image/png', 'image/jpeg', 'text/plain', 'application/pdf', 'audio/mpeg', 'image/gif', 'IMAGE/WEBP', 'text/x-python; charset=utf-8'];

function genString(rng: Rng, max = 12): string {
  let s = '';
  const n = rng.int(max + 1);
  for (let i = 0; i < n; i++) s += rng.pick(FREE_KEY_CHARS);
  return s;
}
function genScalar(rng: Rng): unknown {
  switch (rng.int(8)) {
    case 0:
      return rng.int(1000) - 500;
    case 1:
      return (rng.int(2_000_001) - 1_000_000) / 1000;
    case 2:
      return rng.int(10) * 1e21;
    case 3:
      return true;
    case 4:
      return false;
    case 5:
      return null;
    default:
      return genString(rng);
  }
}
function genFree(rng: Rng, depth: number): unknown {
  if (depth >= 8 || rng.chance(0.35)) return genScalar(rng);
  if (rng.chance(0.5)) return Array.from({ length: rng.int(4) }, () => genFree(rng, depth + 1));
  const o: Record<string, unknown> = {};
  const n = rng.int(5);
  for (let i = 0; i < n; i++) o[rng.chance(0.2) ? rng.pick(STRUCTURAL_LOOKING) : genString(rng, 6)] = genFree(rng, depth + 1);
  return o;
}
const base64 = (rng: Rng): string => Buffer.from(Array.from({ length: rng.int(40) }, () => rng.int(256))).toString('base64');
function genInline(rng: Rng): Record<string, unknown> {
  const inner: [string, unknown][] = [
    [rng.chance(0.5) ? 'mimeType' : 'mime_type', rng.pick(MIMES)],
    ['data', base64(rng)],
  ];
  if (rng.chance(0.5)) inner.reverse();
  return { [rng.chance(0.5) ? 'inlineData' : 'inline_data']: Object.fromEntries(inner) };
}
function genPart(rng: Rng): Record<string, unknown> {
  switch (rng.int(6)) {
    case 0:
      return { text: genString(rng, 30) };
    case 1:
      return genInline(rng);
    case 2:
      return { functionCall: { id: `c${rng.int(99)}`, name: 'tool', args: genFree(rng, 1) }, thoughtSignature: base64(rng) };
    case 3: {
      const fr: Record<string, unknown> = { name: 'tool', response: genFree(rng, 1) };
      if (rng.chance(0.5)) fr.parts = Array.from({ length: rng.int(3) }, () => genInline(rng));
      return { [rng.chance(0.5) ? 'functionResponse' : 'function_response']: fr };
    }
    case 4:
      return { thought: rng.chance(0.5), text: genString(rng), thought_signature: base64(rng) };
    default:
      return {};
  }
}
function genRequest(rng: Rng): Record<string, unknown> {
  const entries: [string, unknown][] = [['contents', Array.from({ length: 1 + rng.int(4) }, () => ({ role: rng.pick(['user', 'model']), parts: Array.from({ length: rng.int(4) }, () => genPart(rng)) }))]];
  if (rng.chance(0.5)) entries.push(['systemInstruction', { parts: [{ text: genString(rng, 40) }] }]);
  if (rng.chance(0.5)) entries.push(['tools', [{ functionDeclarations: Array.from({ length: rng.int(3) }, () => ({ name: 'tool', description: genString(rng), parameters: genFree(rng, 2) })) }]]);
  if (rng.chance(0.5)) entries.push(['generationConfig', { temperature: rng.int(20) / 10, maxOutputTokens: rng.int(50_000), thinkingConfig: { thinkingBudget: rng.int(100) }, x: genFree(rng, 3) }]);
  if (rng.chance(0.3)) entries.push(['toolConfig', { functionCallingConfig: { mode: 'AUTO' } }]);
  if (rng.chance(0.3)) entries.push(['safetySettings', [{ category: 'C', threshold: 'T' }]]);
  if (rng.chance(0.3)) entries.push(['store', genFree(rng, 4)]);
  if (rng.chance(0.3)) entries.push(['labels', { a: 'b' }]);
  for (let i = entries.length - 1; i > 0; i--) {
    const j = rng.int(i + 1);
    [entries[i], entries[j]] = [entries[j], entries[i]];
  }
  return Object.fromEntries(entries);
}
// A serialiser with random whitespace, random escapes and random number spellings.
const WS = ['', '', '', ' ', '\n', '\t', '\r\n', '  '];
function serString(s: string, rng: Rng): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (c < 0x20) out += rng.chance(0.5) ? `\\u${c.toString(16).padStart(4, '0')}` : ch === '\n' ? '\\n' : `\\u${c.toString(16).padStart(4, '0').toUpperCase()}`;
    else if (ch === '/' && rng.chance(0.5)) out += '\\/';
    else if (rng.chance(0.08)) {
      // any character as \uXXXX (astral: a surrogate pair)
      for (let k = 0; k < ch.length; k++) out += `\\u${ch.charCodeAt(k).toString(16).padStart(4, '0')}`;
    } else out += ch;
  }
  return `${out}"`;
}
function serNumber(n: number, rng: Rng): string {
  const plain = JSON.stringify(n);
  if (Number.isInteger(n) && Math.abs(n) < 1e15 && rng.chance(0.3)) return rng.chance(0.5) ? `${plain}e0` : `${plain}.0E+0`;
  return plain;
}
function ser(v: unknown, rng: Rng): string {
  const ws = () => rng.pick(WS);
  if (v === null || typeof v === 'boolean') return String(v);
  if (typeof v === 'number') return serNumber(v, rng);
  if (typeof v === 'string') return serString(v, rng);
  if (Array.isArray(v)) return `[${ws()}${v.map((x) => ser(x, rng)).join(`${ws()},${ws()}`)}${ws()}]`;
  const o = v as Record<string, unknown>;
  return `{${ws()}${Object.keys(o)
    .map((k) => `${serString(k, rng)}${ws()}:${ws()}${ser(o[k], rng)}`)
    .join(`${ws()},${ws()}`)}${ws()}}`;
}

// The allow-list as a reference over JSON.parse's view (what Google would see in the forwarded slices).
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (o: Record<string, unknown>, keys: string[]): boolean => Object.keys(o).every((k) => keys.includes(k));
function refInline(v: unknown): boolean {
  return isObj(v) && only(v, ['mimeType', 'mime_type', 'data']) && Object.values(v).every((x) => typeof x === 'string') && !('mimeType' in v && 'mime_type' in v);
}
function refPart(p: unknown): boolean {
  if (!isObj(p) || !only(p, ['text', 'inlineData', 'inline_data', 'functionCall', 'function_call', 'functionResponse', 'function_response', 'thought', 'thoughtSignature', 'thought_signature'])) return false;
  if ('text' in p && typeof p.text !== 'string') return false;
  if ('thought' in p && typeof p.thought !== 'boolean') return false;
  for (const k of ['inlineData', 'inline_data']) if (k in p && !refInline(p[k])) return false;
  for (const k of ['functionCall', 'function_call']) if (k in p && !(isObj(p[k]) && only(p[k] as Record<string, unknown>, ['id', 'name', 'args']))) return false;
  for (const k of ['functionResponse', 'function_response']) {
    if (!(k in p)) continue;
    const fr = p[k];
    if (!isObj(fr) || !only(fr, ['id', 'name', 'response', 'parts'])) return false;
    if ('parts' in fr && !(Array.isArray(fr.parts) && fr.parts.every((x) => isObj(x) && only(x, ['inlineData', 'inline_data']) && Object.values(x).every(refInline)))) return false;
  }
  return true;
}
function refContent(c: unknown): boolean {
  return isObj(c) && only(c, ['role', 'parts']) && (!('role' in c) || typeof c.role === 'string') && (!('parts' in c) || (Array.isArray(c.parts) && c.parts.every(refPart)));
}
function refAllowed(d: Record<string, unknown>): boolean {
  if (!Array.isArray(d.contents) || d.contents.length === 0 || !d.contents.every(refContent)) return false;
  if ('systemInstruction' in d && !refContent(d.systemInstruction)) return false;
  if ('tools' in d) {
    if (!Array.isArray(d.tools)) return false;
    for (const t of d.tools) {
      if (!isObj(t) || Object.keys(t).length !== 1) return false;
      const fd = t.functionDeclarations ?? t.function_declarations;
      if (!Array.isArray(fd) || !fd.every((f) => isObj(f) && only(f, ['name', 'description', 'parameters', 'parametersJsonSchema', 'parameters_json_schema', 'response', 'responseJsonSchema', 'response_json_schema']))) return false;
    }
  }
  return true;
}
function countParts(d: Record<string, unknown>): { contents: number; parts: number; media: number } {
  let contents = 0;
  let parts = 0;
  let media = 0;
  const content = (c: Record<string, unknown>) => {
    contents++;
    for (const p of (c.parts as Record<string, unknown>[] | undefined) ?? []) {
      parts++;
      if (p.inlineData || p.inline_data) media++;
      const fr = (p.functionResponse ?? p.function_response) as Record<string, unknown> | undefined;
      for (const q of (fr?.parts as Record<string, unknown>[] | undefined) ?? []) {
        parts++;
        if (q.inlineData || q.inline_data) media++;
      }
    }
  };
  for (const c of d.contents as Record<string, unknown>[]) content(c);
  if (d.systemInstruction) content(d.systemInstruction as Record<string, unknown>);
  return { contents, parts, media };
}
// Byte positions outside strings, and the quotes themselves: where a flipped byte changes the structure.
function structuralPositions(json: string): number[] {
  const out: number[] = [];
  const buf = Buffer.from(json);
  const inString = new Uint8Array(buf.length);
  let charPos = 0;
  let bytePos = 0;
  for (const m of json.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
    bytePos += Buffer.byteLength(json.slice(charPos, m.index));
    const len = Buffer.byteLength(m[0]);
    for (let k = 1; k < len - 1; k++) inString[bytePos + k] = 1;
    bytePos += len;
    charPos = m.index! + m[0].length;
  }
  for (let k = 0; k < buf.length; k++) if (!inString[k]) out.push(k);
  return out;
}
const FLIP_BYTES = [...'{}[]:,"\\0189-+.eEtfnu x\n\t'].map((c) => c.charCodeAt(0)).concat([0x00, 0xef, 0xff]);

describe('a seeded property test: the scanner never reads a body looser than JSON.parse', () => {
  const SEED = 0x5ca1ab1e;

  it(`500 random requests (seed ${SEED}): accepted, slices equal JSON.parse's members; flipped bytes never loosen it`, () => {
    const rng = makeRng(SEED);
    let flippedAccepted = 0;
    for (let k = 0; k < 500; k++) {
      const doc = genRequest(rng);
      const text = ser(doc, rng);
      const raw = Buffer.from(text);
      const where = `seed ${SEED}, document ${k}: ${text.slice(0, 300)}`;
      const r = scanAiRequest(raw);
      expect(r.ok, `${where} → ${r.ok ? '' : r.message}`).toBe(true);
      if (!r.ok) continue;
      const whole = JSON.parse(text) as Record<string, unknown>;
      for (const key of ['contents', 'systemInstruction', 'tools'] as const) {
        const range = r.ranges[key];
        expect(range === undefined, where).toBe(!(key in whole));
        if (range) expect(JSON.parse(raw.subarray(range[0], range[1]).toString('utf8')), where).toEqual(whole[key]);
      }
      const counts = countParts(whole);
      expect({ contents: r.contentsCount, parts: r.partsCount, media: r.media.length }, where).toEqual(counts);
      expect(() => parsed(buildAiRequest(raw, r, OPTS)), where).not.toThrow();

      // flip one structural byte, five times per document
      const positions = structuralPositions(text);
      for (let f = 0; f < 5; f++) {
        const p = rng.pick(positions);
        const b = rng.pick(FLIP_BYTES);
        if (raw[p] === b) continue;
        const bad = Buffer.from(raw);
        bad[p] = b;
        const s = scanAiRequest(bad);
        if (!s.ok) continue;
        flippedAccepted++;
        let view: Record<string, unknown>;
        try {
          view = JSON.parse(bad.toString('utf8')) as Record<string, unknown>;
        } catch {
          throw new Error(`${where}: byte ${p} → 0x${b.toString(16)}: the scanner accepted what JSON.parse refuses`);
        }
        expect(isObj(view), where).toBe(true);
        expect(refAllowed(view), `${where}: byte ${p} → 0x${b.toString(16)}: accepted a forbidden shape`).toBe(true);
        for (const key of ['contents', 'systemInstruction', 'tools'] as const) {
          const range = s.ranges[key];
          if (range) expect(JSON.parse(bad.subarray(range[0], range[1]).toString('utf8')), where).toEqual(view[key]);
        }
      }
    }
    // the flips do reach the accepting side (whitespace ↔ whitespace, digit ↔ digit …)
    expect(flippedAccepted).toBeGreaterThan(50);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 8. The bound (spec §13.17 The bound and admission)
// ---------------------------------------------------------------------------------------------------------------

describe('the sound input bound (spec §13.17 The bound and admission)', () => {
  const textTokens = (r: ScanResult) => r.textBytes + AI_BOUND.perPart * r.partsCount + AI_BOUND.perContent * r.contentsCount + AI_BOUND.base;
  const withMedia = (mime: string | undefined, data: string, snake = false) => {
    const inner: Record<string, unknown> = { data };
    if (mime !== undefined) inner[snake ? 'mime_type' : 'mimeType'] = mime;
    return enc(body([{ text: 'look' }, { [snake ? 'inline_data' : 'inlineData']: inner }]));
  };

  it('the constants, with their sources', () => {
    expect(AI_BOUND).toEqual({ imageTokens: 2240, perPart: 16, perContent: 32, base: 1024, contextTokens: 1_048_576 });
  });

  it('text: textBytes + 16 per part + 32 per Content + 1024; textBytes excludes the media data', () => {
    const raw = enc({ contents: [{ parts: [{ text: 'hello' }, { text: 'world' }] }, { parts: [{ text: '!' }] }], systemInstruction: { parts: [{ text: 'sys' }] } });
    const r = ok(raw);
    expect(r.textBytes).toBe(raw.length);
    expect(r.partsCount).toBe(4);
    expect(r.contentsCount).toBe(3);
    expect(inputBound(r, { contextTokens: CTX })).toBe(raw.length + 16 * 4 + 32 * 3 + 1024);
    const data = 'QUFB'.repeat(1000);
    const m = withMedia('image/png', data);
    const mr = ok(m);
    expect(mr.textBytes).toBe(m.length - data.length - 2);
  });

  it.each(['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif', 'IMAGE/PNG', 'image/jpeg; q=1', ' image/webp '])('%j → 2240 tokens', (mime) => {
    const r = ok(withMedia(mime, Buffer.alloc(3 * MIB).toString('base64')));
    expect(inputBound(r, { contextTokens: CTX })).toBe(textTokens(r) + 2240);
  });

  it('text/plain, application/json, application/xml: the decoded bytes', () => {
    const data = Buffer.alloc(4000, 'a').toString('base64');
    for (const mime of ['text/plain', 'text/x-python; charset=utf-8', 'application/json', 'application/xml', 'TEXT/CSV']) {
      const r = ok(withMedia(mime, data));
      expect(r.media[0].bytes, mime).toBe(4000);
      expect(inputBound(r, { contextTokens: CTX }), mime).toBe(textTokens(r) + 4000);
    }
    for (const [len, bytes] of [
      [3999, 3999],
      [4001, 4001],
      [0, 0],
      [1, 1],
    ] as const) {
      const r = ok(withMedia('text/plain', Buffer.alloc(len, 'b').toString('base64')));
      expect(r.media[0].bytes, String(len)).toBe(bytes);
    }
  });

  it.each(['application/pdf', 'audio/mpeg', 'video/mp4', 'image/gif', 'application/x-unknown', '', 'image', 'textplain'])('%j → the whole context', (mime) => {
    const r = ok(withMedia(mime, 'AAAA'));
    expect(inputBound(r, { contextTokens: CTX })).toBe(CTX);
    // context_tokens only tells OpenCode when to compact: Google still takes, and bills, the models' whole context
    expect(inputBound(r, { contextTokens: 32_768 })).toBe(1_048_576);
    expect(inputBound(r, { contextTokens: 2_097_152 })).toBe(2_097_152);
  });

  it('no mimeType → the whole context; snake inline_data / mime_type are counted; the MIME may follow data', () => {
    expect(inputBound(ok(withMedia(undefined, 'AAAA')), { contextTokens: CTX })).toBe(CTX);
    const snake = ok(withMedia('image/png', 'AAAA', true));
    expect(snake.media).toEqual([{ mime: 'image/png', bytes: 3 }]);
    expect(inputBound(snake, { contextTokens: CTX })).toBe(textTokens(snake) + 2240);
    const after = ok('{"contents":[{"parts":[{"inlineData":{"data":"AAAA","mimeType":"image/png"}}]}]}');
    expect(after.media).toEqual([{ mime: 'image/png', bytes: 3 }]);
    const escaped = ok('{"contents":[{"parts":[{"inlineData":{"data":"AAAA","mimeType":"image\\/png"}}]}]}');
    expect(escaped.media).toEqual([{ mime: 'image/png', bytes: 3 }]);
  });

  it('functionResponse parts are media too; the total is capped at the context', () => {
    const r = ok(enc(body([{ functionResponse: { name: 'f', response: {}, parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }, { inlineData: { mimeType: 'text/plain', data: 'AAAA' } }] } }])));
    expect(r.media).toEqual([
      { mime: 'image/png', bytes: 3 },
      { mime: 'text/plain', bytes: 3 },
    ]);
    expect(inputBound(r, { contextTokens: CTX })).toBe(textTokens(r) + 2240 + 3);
    const images = Array.from({ length: 1000 }, () => ({ inlineData: { mimeType: 'image/png', data: 'AA==' } }));
    expect(inputBound(ok(enc(body(images))), { contextTokens: CTX })).toBe(CTX);
    const text = ok(enc(body([{ text: 'x'.repeat(2 * MIB) }])));
    expect(inputBound(text, { contextTokens: CTX })).toBe(CTX);
  });

  it('a mimeType over 255 bytes is refused', () => {
    expect(refused(withMedia('t'.repeat(256), 'AAAA'))).toBe('halugraph AI takes only a short "contents[].parts[].inlineData.mimeType".');
    ok(withMedia('t'.repeat(255), 'AAAA'));
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 9. Performance (load-robust: thread CPU, best of runs)
// ---------------------------------------------------------------------------------------------------------------

describe('what a body costs (cpuMs, thread CPU)', () => {
  it('a 50 MiB string-dominated body with 20 images < 60 ms', () => {
    const image = Buffer.alloc(1536 * 1024, 3).toString('base64'); // 2 MiB of base64
    const parts: unknown[] = [];
    for (let i = 0; i < 20; i++) parts.push({ text: `step ${i}` }, { inlineData: { mimeType: 'image/png', data: image } });
    const chunk = 'const x = 1; // the graph\n'.repeat(4000); // ≈ 100 KiB each
    const contents: unknown[] = [{ role: 'user', parts }];
    for (let i = 0; i < 100; i++) contents.push({ role: i % 2 ? 'user' : 'model', parts: [{ text: chunk }] });
    const raw = enc({ contents, systemInstruction: { parts: [{ text: chunk }] }, generationConfig: { maxOutputTokens: 32_000 } });
    expect(raw.length).toBeGreaterThan(50 * MIB);
    const { ms, result } = cpuMs(() => scanAiRequest(raw), { runs: 5 });
    expect(result.ok).toBe(true);
    expect(ms).toBeLessThan(60);
    // the rewrite forwards slices of the body: never a parse or a copy of them (spec §13.17 The rewrite)
    const build = cpuMs(() => buildAiRequest(raw, result as ScanResult, OPTS), { runs: 5 });
    expect(build.ms).toBeLessThan(10);
  });

  it('a 5 MiB code-heavy body (an escape every 20 bytes) < 40 ms', () => {
    const line = 'if (a) b("q\\\\x");\n\t'; // 20 characters: \n, \t, \" and \\ escapes
    const text = line.repeat(Math.ceil((5 * MIB) / 24));
    const raw = enc(body([{ text }, { functionCall: { name: 'edit', args: { oldString: text.slice(0, 100_000), newString: text.slice(0, 100_000) } } }]));
    expect(raw.length).toBeGreaterThan(5 * MIB);
    const { ms, result } = cpuMs(() => scanAiRequest(raw), { runs: 5 });
    expect(result.ok).toBe(true);
    expect(ms).toBeLessThan(40);
  });

  const head = '{"contents":[{"parts":[{"functionCall":{"name":"f","args":{"a":[';
  const tail = ']}}}]}]}';
  const filled = (unit: string, bytes: number) => head + unit.repeat(Math.floor(bytes / unit.length)) + '0' + tail;
  const SHAPES: [string, string][] = [
    ['[0,0,…]', '0,'],
    ['[[],[],…]', '[],'],
    ['{"a":0},… in args', '{"a":0},'],
    ['"a",… in a free-form array', '"a",'],
  ];
  it.each(SHAPES)('%s at the caps: refused within < 40 ms', (_name, unit) => {
    const raw = Buffer.from(filled(unit, 2 * MIB + 64));
    const { ms, result } = cpuMs(() => scanAiRequest(raw), { runs: 5 });
    expect(result.ok).toBe(false);
    expect(ms).toBeLessThan(40);
  });
  it.each(SHAPES)('%s just under the token cap: accepted within < 40 ms', (_name, unit) => {
    const perUnit = refCounts(unit).tokens;
    const room = AI_SCAN_LIMITS.tokens - refCounts(head + '0' + tail).tokens;
    const raw = Buffer.from(head + unit.repeat(Math.floor(room / perUnit) - 1) + '0' + tail);
    const { ms, result } = cpuMs(() => scanAiRequest(raw), { runs: 5 });
    expect(result.ok).toBe(true);
    expect(ms).toBeLessThan(40);
  });

  // structural positions: every key is decoded and looked up (plain, and written with escapes), every Part checked.
  // Their cost is the token cap's worth of short strings — as for any body of short strings (spec §13.17 The scanner:
  // up to about 40 ms alone) — so the absolute budgets are loose; what an escaped key adds is held to its twin with the
  // same bytes written plain, measured in turns (`bestInTurns`). Measured on the build machine, alone and under a CPU
  // burner (busy loops on the same CPUs): the hand decoder ≈ 1.05–1.2 × its twin, JSON.parse per key (as before) ≈
  // 1.8–2.2 ×; the limit 1.45 sits about 20 % from both.
  const sHead = '{"contents":[{"parts":[';
  const sTail = '{"text":""}]}]}';
  const esc = (name: string) => [...name].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('');
  const capped = (h: string, u: string, t: string) => {
    const perUnit = refCounts(u).tokens;
    const room = AI_SCAN_LIMITS.tokens - refCounts(h + t).tokens;
    return Buffer.from(h + u.repeat(Math.floor(room / perUnit) - 1) + t);
  };
  /** The same unit with its escaped keys written plain and the bytes they saved put into a string value. */
  const plainTwin = (keys: string[], unit: (k: string[], pad: string) => string) => {
    const escaped = unit(keys.map(esc), '');
    const plain = unit(keys, '');
    return [escaped, unit(keys, 'x'.repeat(escaped.length - plain.length))] as const;
  };
  const STRUCTURAL: [string, string, string, string][] = [
    ['{"text":""},… Parts', sHead, '{"text":""},', sTail],
    ['{"role":"user","parts":[]},… contents', '{"contents":[', '{"role":"user","parts":[]},', '{"role":"user","parts":[{"text":""}]}]}'],
  ];
  it.each(STRUCTURAL)('%s just under the token cap: accepted within < 60 ms', (name, h, u, t) => {
    const raw = capped(h, u, t);
    const { ms, result } = cpuMs(() => scanAiRequest(raw), { runs: 5 });
    expect(result.ok, name).toBe(true);
    expect(ms).toBeLessThan(60);
  });
  /**
   * The best thread-CPU time per call of `a` and of `b`, measured in turns (A B, B A, A B, …): both see the same load
   * and clock speed, so their ratio holds on a busy machine, where two separate best-of-N runs do not (one of them can
   * fall into a quieter moment: 1.6 × once failed in a full `npm test` that way). A sample is `per` calls, so a
   * thread clock's 1 ms tick is under 2 % of it.
   */
  function bestInTurns(a: () => unknown, b: () => unknown, rounds = 5, per = 3): [number, number] {
    const batch = (f: () => unknown) => () => {
      for (let i = 0; i < per; i++) f();
    };
    const best = [Infinity, Infinity];
    for (let i = 0; i < rounds; i++) {
      for (const which of i % 2 ? [1, 0] : [0, 1]) best[which] = Math.min(best[which]!, cpuMs(batch(which ? b : a), { runs: 1 }).ms / per);
    }
    return [best[0]!, best[1]!];
  }
  // every key in the list is written with escapes (with only some escaped, the twin's plain keys dilute the ratio: the
  // old "thoughtSignature" row with a plain "text" measured 1.5–1.6 × before the fix too, telling nothing)
  const ESCAPED: [string, string[], (k: string[], pad: string) => string][] = [
    ['"text"', ['text'], (k, pad) => `{"${k[0]}":"${pad}"},`],
    ['"thoughtSignature" and "text"', ['thoughtSignature', 'text'], (k, pad) => `{"${k[0]}":"${pad}","${k[1]}":""},`],
    ['"text" and "thought"', ['text', 'thought'], (k, pad) => `{"${k[0]}":"${pad}","${k[1]}":true},`],
  ];
  it.each(ESCAPED)('Parts whose keys %s are written with escapes, just under the token cap: accepted; at most 1.45 × the same bytes written plain (in turns), and < 100 ms', (_name, keys, unit) => {
    const [escaped, twin] = plainTwin(keys, unit);
    expect(escaped.length).toBe(twin.length);
    for (const k of keys) expect(escaped).not.toContain(`"${k}"`);
    const a = capped(sHead, escaped, sTail);
    const b = capped(sHead, twin, sTail);
    expect(a.length).toBe(b.length);
    expect([scanAiRequest(a).ok, scanAiRequest(b).ok]).toEqual([true, true]);
    const [e, p] = bestInTurns(() => scanAiRequest(a), () => scanAiRequest(b));
    expect(e / p, `${e} ms against ${p} ms`).toBeLessThan(1.45);
    expect(e).toBeLessThan(100);
  });
  // the top level: every unknown key is decoded (its name is dropped, a duplicate refused)
  const TOP_KEYS: [string, (i: number) => string][] = [
    ['plain', (i) => `k${i}`],
    ['written with escapes', (i) => `${esc('thoughtSignature')}${i}`],
    ['UTF-8 and escapes', (i) => `é${esc('thoughtSignature')}${i}`],
  ];
  it.each(TOP_KEYS)('120 000 unknown top-level keys (%s): refused within < 40 ms', (_name, key) => {
    const keys: string[] = [];
    for (let i = 0; i < 120_000; i++) keys.push(`"${key(i)}":0,`);
    const raw = Buffer.from('{' + keys.join('') + '"contents":[{"parts":[{"text":""}]}]}');
    const { ms, result } = cpuMs(() => scanAiRequest(raw), { runs: 5 });
    expect(result.ok).toBe(false);
    expect(ms).toBeLessThan(40);
  });

  it('2 MiB of whitespace, of digits, of one long key: < 40 ms each', () => {
    for (const raw of [
      Buffer.from(`{"contents":[{"parts":[]}]${' '.repeat(2 * MIB)}}`),
      Buffer.from(`{"contents":[{"parts":[{"functionCall":{"args":{"n":1${'0'.repeat(2 * MIB)}}}}]}]}`),
      Buffer.from(`{"contents":[{"parts":[{"${'k'.repeat(40 * MIB)}":1}]}]}`),
      Buffer.from(`{"contents":[{"parts":[{"text":"${'\\\\'.repeat(4 * MIB)}"}]}]}`),
      Buffer.from(`{"contents":[{"parts":[{"text":"${'\\"'.repeat(4 * MIB)}"}]}]}`),
      Buffer.from(`{"contents":[{"parts":[{"functionCall":{"args":${'['.repeat(MIB)}`),
    ]) {
      const { ms } = cpuMs(() => scanAiRequest(raw), { runs: 3 });
      expect(ms).toBeLessThan(40);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 10. countTokens
// ---------------------------------------------------------------------------------------------------------------

describe('the countTokens body (spec §13.17 The rewrite)', () => {
  it('generateContentRequest with the model, the same slices and the fresh generationConfig', () => {
    const raw = enc(OPENCODE_REQUEST);
    const scan = ok(raw);
    const out = buildCountTokensRequest(raw, scan, { ...OPTS, model: 'gemini-3.8-flash', safetyId: SAFETY_ID });
    const got = parsed(out);
    expect(Object.keys(got)).toEqual(['generateContentRequest']);
    const g = got.generateContentRequest as Record<string, unknown>;
    expect(g).toEqual({
      model: 'models/gemini-3.8-flash',
      contents: OPENCODE_REQUEST.contents,
      systemInstruction: OPENCODE_REQUEST.systemInstruction,
      tools: OPENCODE_REQUEST.tools,
      toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      generationConfig: { maxOutputTokens: 32_000, thinkingConfig: { thinkingLevel: 'medium', includeThoughts: true } },
    });
    expect(Object.keys(g)).toEqual(['model', 'contents', 'systemInstruction', 'tools', 'toolConfig', 'generationConfig']);
    for (const key of ['contents', 'systemInstruction', 'tools'] as const) {
      const [a, b] = scan.ranges[key]!;
      expect(out.some((s) => s.buffer === raw.buffer && s.byteOffset === raw.byteOffset + a && s.length === b - a), key).toBe(true);
    }
  });

  it('a minimal request; a model that is not a Gemini model id throws', () => {
    const raw = enc(body([{ text: 'x' }]));
    const scan = ok(raw);
    expect(parsed(buildCountTokensRequest(raw, scan, { ...OPTS, model: 'gemini-3-pro-preview' }))).toEqual({
      generateContentRequest: {
        model: 'models/gemini-3-pro-preview',
        contents: [{ role: 'user', parts: [{ text: 'x' }] }],
        generationConfig: { maxOutputTokens: 32_000, thinkingConfig: { thinkingLevel: 'medium' } },
      },
    });
    expect(() => buildCountTokensRequest(raw, scan, { ...OPTS, model: 'models/x"}' })).toThrow();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The refusal sentences (spec §13.17 Errors: the texts' rules)
// ---------------------------------------------------------------------------------------------------------------

describe('every refusal sentence keeps OpenCode from retrying or compacting (spec §13.17 Errors)', () => {
  const BATTERY: (string | Buffer)[] = [
    '',
    '﻿{}',
    '{} x',
    '{"contents":[],}',
    '{/**/}',
    '{"contents":[{"parts":[{"text":"',
    '{"contents":[{"parts":[{"text":"\\u1"}]}]}',
    '{"contents":[{"parts":[{"functionCall":{"args":{"x":01}}}]}]}',
    '{"contents":[{"parts":[{"te\\xt":"a"}]}]}',
    '[]',
    '{}',
    nested(65),
    `{"contents":[{"parts":[{"${'a'.repeat(300)}":1}]}]}`,
    `{"contents":[{"parts":[]}]${' '.repeat(2 * MIB + 1)}}`,
    ...PART_REFUSED.map((k) => enc(body([{ [k]: {} }]))),
    ...TOOL_REFUSED.map((k) => enc(body([], { tools: [{ [k]: {} }] }))),
    enc(body([], { tools: [{}] })),
    enc(body([{ text: 'x', unknown429: 1 }])),
    '{"contents":[{"parts":[{"text":"a","text":"b"}]}]}',
    '{"contents":[{"parts":[]}],"store":1,"store":2}',
    enc(body([{ text: 5 }])),
    enc(body([{ thought: 'x' }])),
    enc({ contents: {} }),
    enc({ contents: [5] }),
    enc(body([], { generationConfig: { x: 'x'.repeat(MIB) } })),
    enc(body([], { toolConfig: { x: 'x'.repeat(65 * 1024) } })),
    enc(body([], { safetySettings: ['x'.repeat(65 * 1024)] })),
    enc(body([{ inlineData: { mimeType: 'x'.repeat(300), data: '' } }])),
    enc(body([{ functionResponse: { willContinue: true } }])),
    enc(body([], { tools: [{ functionDeclarations: [{ behavior: 'x' }] }] })),
  ];

  it('none matches a retry or an overflow pattern; "halugraph" is lower-case; no amount of money', () => {
    const seen = new Set<string>();
    for (const raw of BATTERY) {
      const r = scanAiRequest(asBuf(raw));
      expect(r.ok).toBe(false);
      if (r.ok) continue;
      seen.add(r.message);
    }
    expect(seen.size).toBeGreaterThan(25);
    for (const m of seen) {
      for (const p of RETRYABLE_MESSAGE_PATTERNS) expect(p.test(m), `${m} ~ ${p}`).toBe(false);
      for (const p of OVERFLOW_PATTERNS) expect(p.test(m), `${m} ~ ${p}`).toBe(false);
      expect(m).not.toMatch(/Halugraph|HALUGRAPH/);
      expect(m).not.toMatch(/\$|USD|dollar/i);
      expect(m).not.toMatch(/\d/);
      expect(m.length).toBeLessThanOrEqual(200);
      expect(m).toMatch(/\.$/);
    }
  });
});
