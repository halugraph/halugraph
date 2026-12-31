/**
 * The local model's body check and rebuild (spec §13.17 The local model): what is kept, dropped and refused, the
 * picture rules, the per-user marker's place, the limits that hold before `JSON.parse`, hostile JSON, a seeded fuzz,
 * the CPU of the worst bodies, and every refusal sentence against OpenCode's retry and overflow patterns. Pure: runs
 * on every OS.
 */
import { opencodeRetriesOrCompacts } from '../../shared/halugraphAi';
import { cpuMs, makeRng, type Rng } from '../../shared/testHelpers';
import { AI_CHAT_LIMITS, checkChatBody, encodeChatBody, type ChatBodyOptions, type ChatBodyRefusal } from './chatBody';

const MIB = 1024 * 1024;
const MARK = 'hlg-0123456789abcdef01234567';
const LINE = `Reference ${MARK}.\n`;
const OPTS: ChatBodyOptions = { modelId: 'local-fake-1b', servedModel: 'fake-1b', maxOutputTokens: 32_000, marker: MARK };

type Json = Record<string, unknown>;
const USER = { role: 'user', content: 'hi' };
const base = (extra: Json = {}): Json => ({ model: 'local-fake-1b', stream: true, messages: [USER], ...extra });
const asBuf = (v: unknown): Buffer => (Buffer.isBuffer(v) ? v : Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)));

const sentences = new Set<string>();
function ok(v: unknown, o: ChatBodyOptions = OPTS): { out: Json; dropped: string[]; images: number; text: string } {
  const r = checkChatBody(asBuf(v), o);
  if (!r.ok) throw new Error(`refused: ${r.message}`);
  const text = encodeChatBody(r.body).toString('utf8');
  return { out: JSON.parse(text) as Json, dropped: r.dropped, images: r.images, text };
}
function refused(v: unknown, code: ChatBodyRefusal['code'] = 'request'): string {
  const r = checkChatBody(asBuf(v), OPTS);
  if (r.ok) throw new Error(`accepted: ${asBuf(v).toString('utf8').slice(0, 200)}`);
  expect(r.code).toBe(code);
  sentences.add(r.message);
  return r.message;
}
const messagesOf = (v: Json) => v.messages as Json[];
const fn = (name: string, extra: Json = {}): Json => ({ type: 'function', function: { name, ...extra } });

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 7)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([1, 2, 3, 4]), Buffer.from('WEBP'), Buffer.alloc(40, 7)]);
const dataUrl = (type: string, bytes: Buffer) => `data:image/${type};base64,${bytes.toString('base64')}`;
const image = (url: unknown, extra: Json = {}): Json => ({ type: 'image_url', image_url: { url, ...extra } });
const withImage = (url: unknown, role = 'user') =>
  base({ messages: [USER, { role, ...(role === 'tool' ? { tool_call_id: 'c' } : {}), content: [{ type: 'text', text: 't' }, image(url)] }] });

describe('the rebuilt body', () => {
  it('a plain request: exactly these members', () => {
    expect(ok(base()).out).toEqual({
      model: 'fake-1b',
      messages: [{ role: 'system', content: LINE }, USER],
      max_tokens: 32_000,
      chat_template_kwargs: { enable_thinking: false },
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  it('a tool loop as OpenCode sends it keeps its texts, reasoning, calls and ids', () => {
    const params = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] };
    const history = [
      { role: 'system', content: 'You are an agent. é 漢 🙂' },
      { role: 'user', content: 'read it' },
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'let me look',
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' }, extra_content: { google: {} } }],
      },
      { role: 'tool', tool_call_id: 'c1', name: 'read', content: 'text' },
    ];
    const { out, dropped } = ok(base({ messages: history, tools: [fn('read', { description: 'Reads', parameters: params, strict: true }), fn('list')], tool_choice: 'auto' }));
    const call = { id: 'c1', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } };
    expect(out.messages).toEqual([history[0], history[1], { ...history[2], tool_calls: [call] }, history[3]]);
    expect(out.tools).toEqual([fn('read', { description: `${LINE}Reads`, parameters: params }), fn('list')]);
    expect(out.tool_choice).toBe('auto');
    expect(out.chat_template_kwargs).toEqual({ enable_thinking: true });
    expect(dropped).toEqual([]);
  });

  it('unknown members are dropped and named; names that are not plain become "?"; at most sixteen', () => {
    const r = ok(base({ lora: [1], response_format: { type: 'json_object' }, chat_template_kwargs: { x: 1 }, reasoning_effort: 'max', 'a\nb': 1 }));
    expect(r.dropped).toEqual(['lora', 'response_format', 'chat_template_kwargs', 'reasoning_effort', '?']);
    expect(r.text).not.toMatch(/lora|response_format|reasoning_effort/);
    const many = ok(base(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`k${i}`, 1]))));
    expect(many.dropped).toHaveLength(17);
    expect(many.dropped[16]).toBe('…');
  });

  it('unknown members of messages, parts, calls and tools never reach the server', () => {
    const { text } = ok(
      base({
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'a', evil: 1 }, image(dataUrl('png', PNG), { detail: 'evil' })], evil: 1 },
          { role: 'assistant', content: null, evil: 1, tool_calls: [{ id: 'c', type: 'function', evil: 1, function: { name: 'f', arguments: '', evil: 1 } }] },
        ],
        tools: [{ type: 'function', evil: 1, function: { name: 'f', evil: 1 } }],
        tool_choice: { type: 'function', evil: 1, function: { name: 'f', evil: 1 } },
        stream_options: { include_usage: false, evil: 1 },
      }),
    );
    expect(text).not.toContain('evil');
    expect(JSON.parse(text)).toMatchObject({ stream_options: { include_usage: true }, tool_choice: fn('f') });
  });

  it.each([
    [undefined, 32_000],
    [null, 32_000],
    [100, 100],
    [32_000, 32_000],
    [32_001, 32_000],
    [1e308, 32_000],
    [0, 32_000],
    [-5, 32_000],
    [1.5, 32_000],
    ['9', 32_000],
  ])('max_tokens %s becomes %s', (given, want) => {
    expect(ok(base({ max_tokens: given })).out.max_tokens).toBe(want);
    expect(ok(base({ max_completion_tokens: given })).out.max_tokens).toBe(want);
  });
  it('of two output limits the smaller counts', () => {
    expect(ok(base({ max_tokens: 50, max_completion_tokens: 20 })).out.max_tokens).toBe(20);
  });

  it('sampling members are kept in range, else dropped and named', () => {
    const good = { temperature: 0, top_p: 1, seed: 7, stop: ['a', 'b'] };
    expect(ok(base(good)).out).toMatchObject(good);
    expect(ok(base({ stop: 'x' })).out.stop).toBe('x');
    for (const [k, values] of Object.entries({
      temperature: [-1, 2.1, '1', {}],
      top_p: [-0.1, 1.1, []],
      seed: [-1, 1.5, 2 ** 40, 'x'],
      stop: [[], '', ['a', 'b', 'c', 'd', 'e'], ['a', 1], 'x'.repeat(4097), 'é'.repeat(2049), ['']],
    }))
      for (const v of values) {
        const r = ok(base({ [k]: v }));
        expect(k in r.out, `${k} ${JSON.stringify(v).slice(0, 40)}`).toBe(false);
        expect(r.dropped).toEqual([k]);
      }
    expect(ok(base({ temperature: null, stop: null })).dropped).toEqual([]);
  });

  it('empty and null content', () => {
    const { out } = ok(base({ messages: [{ role: 'user', content: [] }, { role: 'assistant', content: null }, { role: 'assistant', tool_calls: [], reasoning_content: null }] }));
    expect(messagesOf(out).slice(1)).toEqual([{ role: 'user', content: '' }, { role: 'assistant', content: '' }, { role: 'assistant', content: '' }]);
  });

  it('tool_choice without tools is dropped; no tools and [] are the same', () => {
    for (const tools of [undefined, null, []]) {
      const r = ok(base({ tools, tool_choice: 'required' }));
      expect('tools' in r.out || 'tool_choice' in r.out).toBe(false);
      expect(r.dropped).toEqual(['tool_choice']);
    }
  });
});

describe('the per-user marker', () => {
  const tools = [fn('read', { description: 'Reads', parameters: {} }), fn('list', { description: 'Lists' })];

  it('with tools: it starts the first description, which is written before the name; no message changes', () => {
    const { text, out } = ok(base({ tools }));
    expect(text).toContain(`"tools":[{"type":"function","function":{"description":${JSON.stringify(LINE + 'Reads')},"name":"read","parameters":{}}}`);
    expect(text.split(MARK)).toHaveLength(2);
    expect(out.messages).toEqual([USER]);
  });
  it('a first tool without a description gets one; the client cannot put its name first', () => {
    for (const description of [undefined, null, '']) {
      expect(ok(`{"tools":[{"function":{"name":"zzz"${description === undefined ? '' : `,"description":${JSON.stringify(description)}`}},"type":"function"}],${JSON.stringify(base()).slice(1)}`).text).toContain(
        `[{"type":"function","function":{"description":${JSON.stringify(LINE)},"name":"zzz"}}]`,
      );
    }
  });
  it('tool_choice none: a template may leave the tools out, so the system message has it too', () => {
    const { out, text } = ok(base({ tools, tool_choice: 'none' }));
    expect(messagesOf(out)[0]).toEqual({ role: 'system', content: LINE });
    expect(text.split(MARK)).toHaveLength(3);
  });
  it('without tools: it starts the leading system message, as text or as parts', () => {
    expect(messagesOf(ok(base({ messages: [{ role: 'system', content: 'S' }, USER] })).out)).toEqual([{ role: 'system', content: `${LINE}S` }, USER]);
    const parts = [{ type: 'text', text: 'S' }, { type: 'text', text: 'T' }];
    expect(messagesOf(ok(base({ messages: [{ role: 'system', content: parts }, USER] })).out)[0].content).toEqual([{ type: 'text', text: `${LINE}S` }, parts[1]]);
  });
  it('a system message further down does not count: one is put before everything', () => {
    const later = { role: 'system', content: 'late' };
    expect(messagesOf(ok(base({ messages: [USER, later] })).out)).toEqual([{ role: 'system', content: LINE }, USER, later]);
  });
  it('two users: different bytes before any text of the client; one user: the same bytes', () => {
    const other = { ...OPTS, marker: 'hlg-ffffffffffffffffffffffff' };
    for (const v of [base({ tools }), base()]) {
      expect(ok(v).text).toBe(ok(v).text);
      expect(ok(v, other).text).toBe(ok(v).text.replaceAll(MARK, other.marker));
    }
  });
  it('a marker that is empty, long or not plain is a programming error, never a request without one', () => {
    for (const marker of ['', 'short', 'x'.repeat(65), 'has space in it 1234', 'line\nline-line-line'])
      expect(() => checkChatBody(asBuf(base()), { ...OPTS, marker })).toThrow(/marker/);
  });
});

describe('pictures', () => {
  it('PNG, JPEG and WebP data URLs, for the user and in tool results', () => {
    for (const url of [dataUrl('png', PNG), dataUrl('jpeg', JPEG), dataUrl('webp', WEBP)])
      for (const role of ['user', 'tool']) {
        const r = ok(withImage(url, role));
        expect(r.images).toBe(1);
        expect(messagesOf(r.out)[2].content).toEqual([{ type: 'text', text: 't' }, image(url)]);
      }
  });
  it.each([
    'http://127.0.0.1/x.png',
    'https://example.com/x.png',
    'file:///etc/passwd',
    '//example.com/x.png',
    'DATA:image/png;base64,AAAA',
    ' data:image/png;base64,AAAA',
    'data:image/png,AAAA',
    'data:image/png;charset=x;base64,AAAA',
    'data:text/html;base64,AAAA',
    '',
    7,
    null,
    { url: 'x' },
  ])('refused, for the user and in a tool result: %j', (url) => {
    for (const role of ['user', 'tool']) expect(refused(withImage(url, role))).toContain('pictures');
  });
  it.each(['gif', 'svg+xml', 'jpg', 'avif'])('another type is refused: %s', (t) => {
    expect(refused(withImage(dataUrl(t, PNG)))).toContain('PNG');
  });
  it('first bytes that are not the type’s, and bytes that are too few', () => {
    for (const url of [dataUrl('png', JPEG), dataUrl('jpeg', PNG), dataUrl('webp', PNG), dataUrl('png', PNG.subarray(0, 7)), dataUrl('webp', Buffer.from('RIFF1234WEB'))])
      refused(withImage(url));
  });
  it('base64 that is not well formed', () => {
    const good = dataUrl('png', PNG);
    const cut = PNG.subarray(0, 46).toString('base64'); // ends in "=="
    expect(cut.endsWith('==')).toBe(true);
    ok(withImage(`data:image/png;base64,${cut}`));
    for (const url of [good + 'A', good + 'A===', good + '====', good.slice(0, 60) + '\n' + good.slice(61), good.slice(0, 60) + '-' + good.slice(61), good.slice(0, 60) + '=' + good.slice(61), good + 'https://e.example', 'data:image/png;base64,'])
      refused(withImage(url));
  });
  it('twenty pictures at most, over all messages', () => {
    const msgs = (n: number) => base({ messages: Array.from({ length: n }, () => ({ role: 'user', content: [image(dataUrl('png', PNG))] })) });
    expect(ok(msgs(20)).images).toBe(20);
    expect(refused(msgs(21))).toContain('twenty');
  });
  it('none in system or assistant messages', () => {
    for (const role of ['system', 'assistant']) refused(withImage(dataUrl('png', PNG), role));
  });
});

describe('refusals', () => {
  it('another model, and no model', () => {
    for (const model of ['fake-1b', 'local-other', 'gemini-3.8-flash', '', null, 5, undefined]) refused(base({ model }), 'model');
  });
  it('a body over the cap is too-big before anything reads it', () => {
    const full = Buffer.alloc(AI_CHAT_LIMITS.bytes + 1, 0x20);
    refused(full, 'too-big');
    refused(full.subarray(1), 'request');
  });
  it.each<[string, unknown]>([
    ['no stream', base({ stream: false })],
    ['stream missing', base({ stream: undefined })],
    ['no messages', base({ messages: [] })],
    ['messages not a list', base({ messages: { 0: USER } })],
    ['a message that is no object', base({ messages: ['hi'] })],
    ['a message that is a list', base({ messages: [[USER]] })],
    ['an unknown role', base({ messages: [{ role: 'developer', content: 'x' }] })],
    ['a role from Object.prototype', base({ messages: [{ role: 'constructor', content: 'x' }] })],
    ['no content', base({ messages: [{ role: 'user' }] })],
    ['null content for a user', base({ messages: [{ role: 'user', content: null }] })],
    ['content of another type', base({ messages: [{ role: 'user', content: { type: 'text', text: 'x' } }] })],
    ['a part of another type', base({ messages: [{ role: 'user', content: [{ type: 'file', file: { file_data: 'x' } }] }] })],
    ['a text part without text', base({ messages: [{ role: 'user', content: [{ type: 'text' }] }] })],
    ['a part that is null', base({ messages: [{ role: 'user', content: [null] }] })],
    ['a picture without an object', base({ messages: [{ role: 'user', content: [{ type: 'image_url', image_url: dataUrl('png', PNG) }] }] })],
    ['reasoning that is no string', base({ messages: [{ role: 'assistant', content: '', reasoning_content: {} }] })],
    ['a name that is no string', base({ messages: [{ role: 'user', content: '', name: 1 }] })],
    ['a tool result without an id', base({ messages: [{ role: 'tool', content: '' }] })],
    ['tool_calls that are no list', base({ messages: [{ role: 'assistant', content: '', tool_calls: {} }] })],
    ['a call without an id', base({ messages: [{ role: 'assistant', content: '', tool_calls: [{ type: 'function', function: { name: 'f', arguments: '' } }] }] })],
    ['a call with object arguments', base({ messages: [{ role: 'assistant', content: '', tool_calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: {} } }] }] })],
    ['tools that are no list', base({ tools: {} })],
    ['a tool of another type', base({ tools: [{ type: 'web_search' }] })],
    ['a tool without a name', base({ tools: [fn('')] })],
    ['a tool with a space in its name', base({ tools: [fn('a b')] })],
    ['a tool with a long name', base({ tools: [fn('a'.repeat(65))] })],
    ['a description that is no string', base({ tools: [fn('f', { description: {} })] })],
    ['parameters that are no object', base({ tools: [fn('f', { parameters: [] })] })],
    ['an unknown tool_choice', base({ tools: [fn('f')], tool_choice: 'any' })],
    ['a tool_choice without a name', base({ tools: [fn('f')], tool_choice: { type: 'function' } })],
    ['a list at the top', '[]'],
    ['null', 'null'],
    ['a string', '"x"'],
    ['nothing', ''],
    ['cut JSON', JSON.stringify(base()).slice(0, -1)],
    ['trailing text', JSON.stringify(base()) + 'x'],
    ['an open string', '{"model":"'],
    ['an escape at the end', '{"model":"\\'],
    ['a byte order mark', '\ufeff' + JSON.stringify(base())],
    ['bytes that are not UTF-8', Buffer.concat([Buffer.from('{"x":"'), Buffer.from([0xff]), Buffer.from('",' + JSON.stringify(base()).slice(1))])],
  ])('%s', (_name, v) => void refused(v));

  it('too many messages', () => {
    const many = (n: number) => base({ messages: Array.from({ length: n }, () => USER) });
    ok(many(AI_CHAT_LIMITS.messages));
    refused(many(AI_CHAT_LIMITS.messages + 1));
  });

  it('depth, bytes outside strings and tokens are bounded before JSON.parse', () => {
    const nest = (n: number) => `{"x":${'['.repeat(n - 1)}${']'.repeat(n - 1)},${JSON.stringify(base()).slice(1)}`;
    ok(nest(AI_CHAT_LIMITS.depth));
    const parse = vi.spyOn(JSON, 'parse');
    try {
      refused(nest(AI_CHAT_LIMITS.depth + 1));
      refused('['.repeat(4 * MIB));
      refused(`{"x":1${' '.repeat(AI_CHAT_LIMITS.nonStringBytes)}}`);
      refused(`{"x":1${'0'.repeat(AI_CHAT_LIMITS.nonStringBytes)}}`);
      refused(`{"x":[${'1,'.repeat(AI_CHAT_LIMITS.tokens / 2)}1]}`);
      refused(`{"x":[${'"",'.repeat(AI_CHAT_LIMITS.tokens / 2)}""]}`);
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });
  it('brackets, quotes and backslashes inside strings do not count', () => {
    const content = '[{"\\'.repeat(200_000);
    expect(messagesOf(ok(base({ messages: [{ role: 'user', content }] })).out)[1].content).toBe(content);
  });

  it('every sentence: fixed words, no digit, and OpenCode neither retries nor compacts on it', () => {
    expect(sentences.size).toBeGreaterThan(12);
    for (const s of sentences) {
      expect(s).toMatch(/^[A-Z"h][^\d\n]*\.$/);
      expect(opencodeRetriesOrCompacts(s, JSON.stringify({ error: { message: s } })), s).toBe(false);
    }
  });
});

describe('odd spellings hide nothing', () => {
  it('duplicate keys: what is checked is what is sent', () => {
    const { text } = ok(`{"model":"evil","model":"local-fake-1b","stream":true,"messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"https://evil.example"}}],"content":"b"}]}`);
    expect(text).not.toContain('evil');
    refused(`{"model":"local-fake-1b","stream":true,"messages":[{"role":"user","content":"b","\\u0063ontent":[{"type":"image_url","image_url":{"url":"https://evil.example"}}]}]}`);
  });
  it('__proto__, constructor and toJSON', () => {
    const inherit = `"__proto__":{"model":"local-fake-1b","stream":true,"messages":[{"role":"user","content":"x"}]}`;
    refused(`{${inherit}}`, 'model');
    refused(`{"model":"local-fake-1b","stream":true,"messages":[{"__proto__":{"role":"user","content":"x"}}]}`);
    const schema = '{"__proto__":{"a":1},"toJSON":"x","constructor":{"prototype":{}}}';
    const { text } = ok(`{"tools":[{"type":"function","function":{"name":"f","parameters":${schema}}}],${JSON.stringify(base()).slice(1)}`);
    expect(text).toContain(`"parameters":${schema}`);
    expect(({} as Json).a).toBeUndefined();
  });
  it('lone surrogates stay valid UTF-8', () => {
    const { out } = ok(`{"model":"local-fake-1b","stream":true,"messages":[{"role":"user","content":"\\ud800x"}]}`);
    expect(messagesOf(out)[1].content).toBe('\ud800x');
  });
});

describe('a seeded fuzz: a rebuilt body or a refusal, never a throw', () => {
  const SEED = 0x10ca1;
  const KEYS = ['model', 'stream', 'messages', 'role', 'content', 'type', 'text', 'image_url', 'url', 'tools', 'function', 'name', 'arguments', 'tool_calls', 'id', 'tool_choice', '__proto__', 'max_tokens', 'stop', 'lora'];
  const scalar = (rng: Rng): unknown => rng.pick<unknown>([null, true, false, 0, -1, 1e300, '', 'user', 'function', 'text', 'image_url', 'http://e.example/x', dataUrl('png', PNG), '\ud800']);
  const junk = (rng: Rng, depth: number): unknown => {
    if (depth <= 0 || rng.chance(0.4)) return scalar(rng);
    if (rng.chance(0.4)) return Array.from({ length: rng.int(4) }, () => junk(rng, depth - 1));
    return Object.fromEntries(Array.from({ length: rng.int(5) }, () => [rng.pick(KEYS), junk(rng, depth - 1)]));
  };
  const VALID = base({
    messages: [
      { role: 'system', content: 'S' },
      { role: 'user', content: [{ type: 'text', text: 'a' }, image(dataUrl('png', PNG))] },
      { role: 'assistant', content: null, reasoning_content: 'r', tool_calls: [{ id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c', content: 'x' },
    ],
    tools: [fn('f', { description: 'd', parameters: { type: 'object' } })],
    tool_choice: 'auto',
    temperature: 1,
    stop: ['x'],
  });
  /** Replaces, removes or adds one member somewhere in the tree. */
  const mutate = (rng: Rng, root: Json): void => {
    let at: Json = root;
    for (;;) {
      const inner = Object.values(at).filter((v): v is Json => typeof v === 'object' && v !== null);
      if (!inner.length || rng.chance(0.25)) break;
      at = rng.pick(inner);
    }
    const keys = Object.keys(at);
    const key = keys.length && rng.chance(0.8) ? rng.pick(keys) : Array.isArray(at) ? String(at.length) : rng.pick(KEYS);
    if (rng.chance(0.2)) Reflect.deleteProperty(at, key);
    else Object.defineProperty(at, key, { value: junk(rng, 3), enumerable: true, configurable: true, writable: true });
  };
  const TOP = new Set(['model', 'messages', 'tools', 'tool_choice', 'max_tokens', 'temperature', 'top_p', 'seed', 'stop', 'chat_template_kwargs', 'stream', 'stream_options']);

  it(`6000 changed requests, by member and by byte (seed ${SEED})`, () => {
    const rng = makeRng(SEED);
    let accepted = 0;
    let refusals = 0;
    for (let i = 0; i < 6000; i++) {
      const v = JSON.parse(JSON.stringify(VALID)) as Json;
      for (let n = rng.int(3); n >= 0; n--) mutate(rng, v);
      let raw = asBuf(v);
      if (rng.chance(0.3)) {
        raw = Buffer.from(raw);
        for (let n = rng.int(4); n >= 0; n--) raw[rng.int(raw.length)] = rng.pick([0x22, 0x5c, 0x7b, 0x5d, 0x2c, 0x00, 0xff, 0x31]);
      }
      const where = `seed ${SEED} #${i}: ${raw.toString('utf8').slice(0, 600)}`;
      let r: ReturnType<typeof checkChatBody>;
      try {
        r = checkChatBody(raw, OPTS);
      } catch (e) {
        throw new Error(`threw ${String(e)}; ${where}`);
      }
      if (!r.ok) {
        refusals++;
        continue;
      }
      accepted++;
      const text = encodeChatBody(r.body).toString('utf8');
      const out = JSON.parse(text) as Json;
      expect(Object.keys(out).filter((k) => !TOP.has(k)), where).toEqual([]);
      expect(out, where).toMatchObject({ model: 'fake-1b', stream: true });
      expect(text.includes(LINE.trimEnd()), where).toBe(true);
      for (const m of messagesOf(out))
        for (const p of Array.isArray(m.content) ? (m.content as Json[]) : [])
          if (p.type === 'image_url') expect((p.image_url as Json).url, where).toMatch(/^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+=*$/);
    }
    expect(accepted).toBeGreaterThan(300);
    expect(refusals).toBeGreaterThan(300);
  });
});

describe('what a body costs (cpuMs, thread CPU)', () => {
  const cost = (raw: Buffer, accepted: boolean): number => {
    const { ms } = cpuMs(
      () => {
        const r = checkChatBody(raw, OPTS);
        expect(r.ok, r.ok ? '' : r.message).toBe(accepted);
        return r.ok ? encodeChatBody(r.body).length : 0;
      },
      { runs: 3 },
    );
    return ms;
  };
  const fill = (head: string, unit: string, tail: string, bytes: number = AI_CHAT_LIMITS.bytes) => Buffer.from(head + unit.repeat(Math.floor((bytes - head.length - tail.length) / Buffer.byteLength(unit))) + tail);
  const HEAD = '{"model":"local-fake-1b","stream":true,"messages":[{"role":"user","content":"';
  const TAIL = '"}]}';

  it.each([
    ['plain text', 'const x = a; '],
    ['escapes only', '\\n\\"'],
    ['text beyond Latin', '漢字 '],
  ])('8 MiB of %s: checked and written within 100 ms', (_name, unit) => {
    expect(cost(fill(HEAD, unit, TAIL), true)).toBeLessThan(100);
  });
  it('8 MiB in twenty pictures within 100 ms', () => {
    const big = dataUrl('png', Buffer.concat([PNG, Buffer.alloc(300_000, 9)]));
    expect(cost(asBuf(base({ messages: [{ role: 'user', content: Array.from({ length: 20 }, () => image(big)) }] })), true)).toBeLessThan(100);
  });
  it.each([
    ['numbers in a schema', '1,', 2],
    ['empty lists', '[],', 3],
    ['objects', '{"a":1},', 6],
    ['numbers that grow when written', '1e20,', 2],
  ])('%s at the token cap: accepted within 100 ms, the output bounded', (_name, unit, tokens) => {
    const head = '{"model":"local-fake-1b","stream":true,"messages":[{"role":"user","content":""}],"tools":[{"type":"function","function":{"name":"f","parameters":{"x":[';
    const raw = Buffer.from(head + unit.repeat(Math.floor(Math.min((AI_CHAT_LIMITS.tokens - 100) / tokens, (AI_CHAT_LIMITS.nonStringBytes - 500) / unit.length))) + '0]}}}]}');
    expect(cost(raw, true)).toBeLessThan(100);
    const r = checkChatBody(raw, OPTS);
    expect(r.ok && encodeChatBody(r.body).length).toBeLessThan(raw.length + 8 * MIB);
  });
  it('120 000 members: in objects of 1000 within 100 ms; in one object refused, as is too much of everything', () => {
    const keys = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `"k${from + i}":0`).join(',');
    const text = JSON.stringify(base({ tools: [fn('f', { parameters: { type: 'object' } })] }));
    const schema = (inside: string) => Buffer.from(text.replace('"type":"object"', () => inside));
    expect(cost(schema(Array.from({ length: 120 }, (_, i) => `"o${i}":{${keys(1000, i * 1000)}}`).join(',')), true)).toBeLessThan(100);
    expect(cost(schema(keys(120_000)), false)).toBeLessThan(60);
    expect(cost(Buffer.from(`{${keys(120_000)},${JSON.stringify(base()).slice(1)}`), false)).toBeLessThan(60);
    const extra = (n: number) => checkChatBody(asBuf(base(Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, 0])))), OPTS).ok;
    const own = Object.keys(base()).length;
    expect([extra(AI_CHAT_LIMITS.members - own), extra(AI_CHAT_LIMITS.members - own + 1)]).toEqual([true, false]);
    for (const raw of [fill('', '[', ''), fill('{"a":"', '\\\\', ''), fill('[', '"",', ''), fill('', ' ', '')]) expect(cost(raw, false)).toBeLessThan(60);
  });
});
