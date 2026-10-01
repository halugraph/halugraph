/**
 * Byte-stream helpers of the terminal sessions: UTF-8 safe framing, the streaming OSC title parser and the
 * replay ring buffer. Pure — randomized cases use seeded RNGs (makeRng) and name the seed on failure.
 */
import { makeRng } from '../../shared/testHelpers';
import { MAX_TITLE_LENGTH, OscTitleParser, ReplayBuffer, Utf8Splitter, sanitizeTitle, utf8Boundary } from './stream';

const enc = (s: string) => Buffer.from(s, 'utf8');

describe('Utf8Splitter — frames never split a multi-byte character', () => {
  it('passes ASCII through unchanged and keeps nothing back', () => {
    const s = new Utf8Splitter();
    expect(s.push(enc('hello')).toString()).toBe('hello');
    expect(s.pending).toBe(0);
  });

  it('holds back an incomplete trailing sequence and completes it with the next chunk', () => {
    const s = new Utf8Splitter();
    const smile = enc('a😀b'); // 1 + 4 + 1 bytes
    expect(s.push(smile.subarray(0, 3)).toString()).toBe('a');
    expect(s.pending).toBe(2);
    expect(s.push(smile.subarray(3, 5)).toString()).toBe('😀');
    expect(s.push(smile.subarray(5)).toString()).toBe('b');
  });

  it('every split point of a mixed string yields whole characters (2-, 3- and 4-byte sequences)', () => {
    const text = 'ü✓😀漢x🎹é';
    const bytes = enc(text);
    for (let cut = 0; cut <= bytes.length; cut++) {
      const s = new Utf8Splitter();
      const a = s.push(bytes.subarray(0, cut));
      const b = s.push(bytes.subarray(cut));
      expect(a.toString('utf8')).not.toContain('�');
      expect(b.toString('utf8')).not.toContain('�');
      expect(Buffer.concat([a, b]).toString('utf8')).toBe(text);
    }
  });

  it('random chunkings of random unicode reassemble exactly (seeded)', () => {
    const alphabet = ['a', 'Z', ' ', '\n', '\x1b[31m', 'ü', 'ß', '✓', '€', '漢', '😀', '🎹', '👩‍💻', '́'];
    for (const seed of [1, 2, 3, 42, 1234]) {
      const rng = makeRng(seed);
      let text = '';
      for (let i = 0; i < 400; i++) text += rng.pick(alphabet);
      const bytes = enc(text);
      const s = new Utf8Splitter();
      const out: Buffer[] = [];
      for (let i = 0; i < bytes.length; ) {
        const n = 1 + rng.int(9);
        const chunk = s.push(bytes.subarray(i, i + n));
        expect(chunk.toString('utf8'), `seed ${seed}`).not.toContain('�');
        out.push(chunk);
        i += n;
      }
      expect(Buffer.concat(out).toString('utf8'), `seed ${seed}`).toBe(text);
      expect(s.pending, `seed ${seed}`).toBe(0);
    }
  });

  it('invalid bytes are never held back forever (a stray continuation / lead byte is passed on)', () => {
    const s = new Utf8Splitter();
    expect(s.push(Buffer.from([0x80, 0x41])).length).toBe(2); // stray continuation, then 'A'
    const t = new Utf8Splitter();
    // a 4-byte lead followed by ASCII: not a valid sequence — passed on, not kept
    expect(t.push(Buffer.from([0xf0, 0x41])).length).toBe(2);
    expect(t.pending).toBe(0);
    const u = new Utf8Splitter();
    expect(u.push(Buffer.from([0xff])).length).toBe(1);
  });

  it('flush() returns what was held back (the stream ended mid-character)', () => {
    const s = new Utf8Splitter();
    s.push(Buffer.from([0x61, 0xe2, 0x9c]));
    expect([...s.flush()]).toEqual([0xe2, 0x9c]);
    expect(s.pending).toBe(0);
    expect(s.flush().length).toBe(0);
  });

  it('an empty chunk is fine', () => {
    const s = new Utf8Splitter();
    expect(s.push(Buffer.alloc(0)).length).toBe(0);
  });
});

describe('utf8Boundary — the first character start at or after an offset', () => {
  it('skips continuation bytes', () => {
    const b = enc('😀x');
    expect(utf8Boundary(b, 0)).toBe(0);
    expect(utf8Boundary(b, 1)).toBe(4);
    expect(utf8Boundary(b, 3)).toBe(4);
    expect(utf8Boundary(b, 4)).toBe(4);
    expect(utf8Boundary(b, 99)).toBe(b.length);
  });
  it('gives up after 3 continuation bytes (invalid input never loops far)', () => {
    const b = Buffer.from([0x80, 0x80, 0x80, 0x80, 0x80, 0x41]);
    expect(utf8Boundary(b, 0)).toBe(3);
    expect(utf8Boundary(b, 1)).toBe(4);
    expect(utf8Boundary(b, 5)).toBe(5);
  });
});

describe('OscTitleParser — window titles from OSC 0 / 2 (streamed)', () => {
  const titles = (chunks: (string | Buffer)[]) => {
    const p = new OscTitleParser();
    const out: string[] = [];
    for (const c of chunks) out.push(...p.push(typeof c === 'string' ? enc(c) : c));
    return out;
  };

  it('OSC 0 and OSC 2, BEL and ST terminators', () => {
    expect(titles(['\x1b]0;one\x07'])).toEqual(['one']);
    expect(titles(['\x1b]2;two\x1b\\'])).toEqual(['two']);
    expect(titles(['x\x1b]0;a\x07y\x1b]2;b\x07z'])).toEqual(['a', 'b']);
  });

  it('ignores other OSC codes (1 = icon name, 7 = cwd, 8 = hyperlink, 52 = clipboard, 133 = prompt marks)', () => {
    expect(titles(['\x1b]1;icon\x07\x1b]7;file:///tmp\x07\x1b]8;;http://x\x07link\x1b]8;;\x07\x1b]52;c;aGk=\x07\x1b]133;A\x07'])).toEqual([]);
  });

  it('a sequence split across chunks at every position', () => {
    const seq = enc('ab\x1b]0;héllo 😀\x1b\\cd');
    for (let cut = 0; cut <= seq.length; cut++) {
      expect(titles([seq.subarray(0, cut), seq.subarray(cut)]), `cut ${cut}`).toEqual(['héllo 😀']);
    }
  });

  it('one byte at a time', () => {
    const seq = enc('\x1b]2;byte by byte\x07');
    expect(titles([...seq].map((b) => Buffer.from([b])))).toEqual(['byte by byte']);
  });

  it('an unterminated, overlong title is dropped and the parser recovers', () => {
    const long = '\x1b]0;' + 'x'.repeat(10_000);
    expect(titles([long, '\x07', '\x1b]0;ok\x07'])).toEqual(['ok']);
  });

  it('CAN / SUB abort a sequence; ESC followed by something else is not a terminator', () => {
    expect(titles(['\x1b]0;abc\x18\x1b]0;fine\x07'])).toEqual(['fine']);
    expect(titles(['\x1b]0;abc\x1a\x1b]0;fine\x07'])).toEqual(['fine']);
    // ESC [ inside an OSC aborts it (a new sequence starts) — xterm does the same
    expect(titles(['\x1b]0;abc\x1b[0m\x1b]0;next\x07'])).toEqual(['next']);
  });

  it('an empty title is reported (the shell reset it)', () => {
    expect(titles(['\x1b]0;\x07'])).toEqual(['']);
  });

  it('8-bit C1 OSC (0x9d) is NOT treated as OSC — in UTF-8 it is a continuation byte', () => {
    expect(titles([Buffer.from([0x9d, 0x30, 0x3b, 0x61, 0x07])])).toEqual([]);
  });
});

describe('sanitizeTitle', () => {
  it('strips control characters, trims and caps the length', () => {
    expect(sanitizeTitle('  a\x00b\x1bc\u009bd‮e  ')).toBe('abcde');
    expect(sanitizeTitle('x'.repeat(1000))).toHaveLength(MAX_TITLE_LENGTH);
    expect(sanitizeTitle('😀'.repeat(MAX_TITLE_LENGTH))).toBe('😀'.repeat(MAX_TITLE_LENGTH / 2)); // never half a surrogate pair
    expect(sanitizeTitle('user@host: ~/my project ✨')).toBe('user@host: ~/my project ✨');
  });
});

describe('ReplayBuffer — the last N bytes of output', () => {
  it('keeps everything below the limit, in order', () => {
    const r = new ReplayBuffer(100);
    r.push(enc('abc'));
    r.push(enc('def'));
    expect(Buffer.concat(r.chunks()).toString()).toBe('abcdef');
    expect(r.size).toBe(6);
  });

  it('drops the oldest bytes beyond the limit and never starts mid-character', () => {
    const r = new ReplayBuffer(10);
    r.push(enc('0123456789'));
    r.push(enc('😀ab')); // 6 bytes → 16 total → drop 6: starts at "6789😀ab"
    const all = Buffer.concat(r.chunks()).toString('utf8');
    expect(all).toBe('6789😀ab');
    r.push(enc('cd')); // 12 → drop 2 → would start inside nothing, "89😀abcd"
    expect(Buffer.concat(r.chunks()).toString('utf8')).toBe('89😀abcd');
    r.push(enc('ef')); // drop 2 more: "😀abcdef" (10)
    expect(Buffer.concat(r.chunks()).toString('utf8')).toBe('😀abcdef');
    r.push(enc('g')); // 11 → drop 1 → mid-emoji → skip to "abcdefg"
    expect(Buffer.concat(r.chunks()).toString('utf8')).toBe('abcdefg');
  });

  it('a single chunk larger than the limit keeps its tail', () => {
    const r = new ReplayBuffer(8);
    r.push(enc('x'.repeat(100) + '12345678'));
    expect(Buffer.concat(r.chunks()).toString()).toBe('12345678');
    expect(r.size).toBe(8);
  });

  it('random pushes: size never exceeds the limit, content equals the tail of the stream (seeded)', () => {
    for (const seed of [7, 8, 9]) {
      const rng = makeRng(seed);
      const limit = 1 + rng.int(200);
      const r = new ReplayBuffer(limit);
      let all = Buffer.alloc(0);
      for (let i = 0; i < 300; i++) {
        const chunk = Buffer.alloc(rng.int(50), 0x41 + rng.int(26));
        r.push(chunk);
        all = Buffer.concat([all, chunk]);
        expect(r.size, `seed ${seed}`).toBeLessThanOrEqual(limit);
        expect(Buffer.concat(r.chunks()).equals(all.subarray(all.length - r.size)), `seed ${seed}`).toBe(true);
      }
    }
  });

  it('chunks(max) splits into frames of at most max bytes', () => {
    const r = new ReplayBuffer(1000);
    r.push(Buffer.alloc(300, 0x61));
    r.push(Buffer.alloc(10, 0x62));
    const frames = r.chunks(128);
    expect(frames.every((f) => f.length <= 128)).toBe(true);
    expect(Buffer.concat(frames).length).toBe(310);
  });

  it('chunks(max) never splits a character across frames', () => {
    const r = new ReplayBuffer(1000);
    r.push(enc('😀'.repeat(50)));
    for (const f of r.chunks(7)) expect(f.toString('utf8')).not.toContain('�');
  });

  it('clear()', () => {
    const r = new ReplayBuffer(10);
    r.push(enc('abc'));
    r.clear();
    expect(r.size).toBe(0);
    expect(r.chunks()).toEqual([]);
  });
});
