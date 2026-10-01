/**
 * MCP stdio framing over the upgraded connection (spec §6.5): one JSON-RPC message per line, UTF-8, `\n`
 * (a `\r` before it tolerated), a byte limit per line with a clean error, and the request id peeked from
 * the start of an oversized line so the client's call fails at once instead of hanging.
 */
import { cpuMs, makeRng } from '../../shared/testHelpers';
import { LineDecoder, MAX_LINE_BYTES, encodeLine, peekRequestId } from './framing';

function collect(maxBytes?: number): { dec: LineDecoder; lines: string[]; oversized: { bytes: number; id: string | number | null }[] } {
  const lines: string[] = [];
  const oversized: { bytes: number; id: string | number | null }[] = [];
  const dec = new LineDecoder({ maxLineBytes: maxBytes, onLine: (l) => lines.push(l), onOversized: (o) => oversized.push(o) });
  return { dec, lines, oversized };
}

describe('LineDecoder', () => {
  it('splits on \\n, drops a trailing \\r and blank lines, keeps a partial line until its end arrives', () => {
    const { dec, lines } = collect();
    dec.push(Buffer.from('{"a":1}\n{"b":'));
    expect(lines).toEqual(['{"a":1}']);
    dec.push(Buffer.from('2}\r\n\n\r\n  \n{"c":3}\n'));
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
    dec.push(Buffer.from('{"d"'));
    expect(lines).toHaveLength(3);
  });

  it('decodes UTF-8 split anywhere — inside a multi-byte character too (no setEncoding on upgraded sockets)', () => {
    const text = '{"t":"ünïcødé ✨ 𝄞 日本"}\n';
    const bytes = Buffer.from(text, 'utf8');
    for (let cut = 1; cut < bytes.length; cut++) {
      const { dec, lines } = collect();
      dec.push(bytes.subarray(0, cut));
      dec.push(bytes.subarray(cut));
      expect(lines, `cut at ${cut}`).toEqual([text.trimEnd()]);
    }
  });

  it('decodes byte by byte and in random chunks to the same lines (seeded)', () => {
    const seed = 6501;
    const rng = makeRng(seed);
    const msgs = Array.from({ length: 50 }, (_, i) => JSON.stringify({ i, s: 'x✨'.repeat(rng.int(40)), n: rng.next() }));
    const bytes = Buffer.from(`${msgs.join('\n')}\n`, 'utf8');
    const { dec, lines } = collect();
    let at = 0;
    while (at < bytes.length) {
      const n = 1 + rng.int(17);
      dec.push(bytes.subarray(at, at + n));
      at += n;
    }
    expect(lines, `seed ${seed}`).toEqual(msgs);
  });

  it('invalid UTF-8 becomes U+FFFD (never throws)', () => {
    const { dec, lines } = collect();
    dec.push(Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a]));
    expect(lines).toEqual(['{��}']);
  });

  it('a line over the byte limit is dropped up to its newline, reported once with its size and peeked id; the next line works', () => {
    const { dec, lines, oversized } = collect(64);
    dec.push(Buffer.from(`{"jsonrpc":"2.0","id":42,"method":"tools/call","params":{"x":"${'y'.repeat(30)}`));
    dec.push(Buffer.from('y'.repeat(200)));
    expect(oversized).toEqual([]); // still unknown where it ends
    dec.push(Buffer.from('"}}\n{"ok":1}\n'));
    expect(oversized).toHaveLength(1);
    expect(oversized[0].id).toBe(42);
    expect(oversized[0].bytes).toBeGreaterThan(64);
    expect(lines).toEqual(['{"ok":1}']);
  });

  it('the limit counts bytes, not characters; a line of exactly the limit passes', () => {
    const exact = `"${'é'.repeat(31)}"`; // 2 + 62 bytes = 64
    expect(Buffer.byteLength(exact)).toBe(64);
    const { dec, lines, oversized } = collect(64);
    dec.push(Buffer.from(`${exact}\n"${'é'.repeat(32)}"\n`));
    expect(lines).toEqual([exact]);
    expect(oversized).toHaveLength(1);
    expect(oversized[0].id).toBeNull();
  });

  it('never buffers more than the limit while discarding a huge line', () => {
    const { dec, oversized } = collect(1024);
    for (let i = 0; i < 200; i++) dec.push(Buffer.alloc(64 * 1024, 0x61));
    expect(dec.bufferedBytes).toBeLessThanOrEqual(1024);
    dec.push(Buffer.from('\n'));
    expect(oversized).toEqual([{ bytes: 200 * 64 * 1024, id: null }]);
  });

  it('the default limit is the JSON body limit of the HTTP API plus room for the envelope', () => {
    expect(MAX_LINE_BYTES).toBeGreaterThanOrEqual(10 * 1024 * 1024);
  });
});

/**
 * Load-robust: the budgets are thread CPU time of the decoding work alone (cpuMs, best of N), never wall
 * time; the inputs are built once outside the measured function and kept small (2 MB), so a busy machine
 * (a full parallel `npm test`) neither inflates the measurement nor runs into the wall-clock test timeout.
 */
describe('performance (cpuMs: best of N on the thread CPU clock)', () => {
  /** Generous wall-clock limit: only the CPU budget decides (cpuMs repeats on coarse Windows clocks). */
  const WALL_LIMIT_MS = 120_000;

  it(
    'a 2 MB line in 2 KB chunks decodes in linear time (≈ 3 ms here; a concat per chunk would be ≈ 160 ms)',
    () => {
      const line = Buffer.from(`${JSON.stringify({ d: 'A'.repeat(2 * 1024 * 1024) })}\n`);
      const chunks: Buffer[] = [];
      for (let i = 0; i < line.length; i += 2 * 1024) chunks.push(line.subarray(i, i + 2 * 1024));
      const { ms, result } = cpuMs(() => {
        let n = 0;
        const d = new LineDecoder({ onLine: (l) => (n += l.length) });
        for (const c of chunks) d.push(c);
        return n;
      });
      expect(result).toBe(line.length - 1);
      expect(ms).toBeLessThan(30);
    },
    WALL_LIMIT_MS,
  );

  it(
    'discarding an oversized line stays linear too',
    () => {
      const chunk = Buffer.alloc(16 * 1024, 0x61);
      const { ms } = cpuMs(() => {
        let reported = 0;
        const d = new LineDecoder({ maxLineBytes: 64 * 1024, onLine: () => undefined, onOversized: () => void reported++ });
        for (let i = 0; i < 640; i++) d.push(chunk);
        d.push(Buffer.from('\n'));
        return reported;
      });
      expect(ms).toBeLessThan(40);
    },
    WALL_LIMIT_MS,
  );
});

describe('peekRequestId', () => {
  it.each([
    ['{"jsonrpc":"2.0","id":7,"method":"x"', 7],
    ['{"id":"__hlg_3","jsonrpc":"2.0"', '__hlg_3'],
    ['{ "jsonrpc" : "2.0" , "id" : -12 ,', -12],
    ['{"jsonrpc":"2.0","id":"a\\"b","method"', 'a"b'],
    ['{"jsonrpc":"2.0","method":"x","id":5', null], // the id is not near the start: unknown
    ['{"jsonrpc":"2.0","id":null', null],
    ['not json', null],
    ['', null],
  ])('%s → %s', (prefix, id) => {
    expect(peekRequestId(prefix)).toBe(id);
  });
});

describe('encodeLine', () => {
  it('one message per line: JSON escapes every newline inside strings', () => {
    const line = encodeLine({ jsonrpc: '2.0', id: 1, result: { text: 'a\nb\r\nc ' } });
    expect(line.endsWith('\n')).toBe(true);
    expect(line.slice(0, -1)).not.toMatch(/[\n\r]/);
    expect(JSON.parse(line)).toEqual({ jsonrpc: '2.0', id: 1, result: { text: 'a\nb\r\nc ' } });
  });
});
