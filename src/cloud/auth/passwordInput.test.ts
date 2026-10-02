import { PassThrough } from 'node:stream';
import { readHidden, readOneLine, readNewPassword, type SecretInput } from './passwordInput';

/** A terminal stand-in: what was typed arrives as data; raw mode is recorded. */
function fakeTty() {
  const s = new PassThrough() as PassThrough & { isTTY: boolean; setRawMode(on: boolean): void; raw: boolean[] };
  s.isTTY = true;
  s.raw = [];
  s.setRawMode = (on: boolean) => void s.raw.push(on);
  return s;
}
const tick = () => new Promise((r) => setImmediate(r));

describe('readHidden: a password from a terminal, without echo (acl passwd / acl hash, spec §13.3)', () => {
  it('turns echo off (raw mode) while reading, writes only the prompt and a newline, and turns it back on', async () => {
    const tty = fakeTty();
    const written: string[] = [];
    const p = readHidden(tty, (s) => written.push(s), 'Password: ');
    await tick();
    expect(tty.raw).toEqual([true]);
    tty.write('sec');
    tty.write(Buffer.from('ret ü🔑'));
    tty.write('\r');
    expect(await p).toBe('secret ü🔑');
    expect(tty.raw).toEqual([true, false]);
    expect(written.join('')).toBe('Password: \n');
    expect(tty.listenerCount('data')).toBe(0);
  });

  it('backspace deletes a character (a whole emoji); other control characters are ignored', async () => {
    const tty = fakeTty();
    const p = readHidden(tty, () => undefined, '> ');
    await tick();
    tty.write('ab🔑\u007fc\bd\u001b[A\n');
    expect(await p).toBe('abd[A');
  });

  it('a character split across two reads is read whole', async () => {
    const tty = fakeTty();
    const p = readHidden(tty, () => undefined, '> ');
    await tick();
    const bytes = Buffer.from('ä');
    tty.write(bytes.subarray(0, 1));
    tty.write(Buffer.concat([bytes.subarray(1), Buffer.from('\n')]));
    expect(await p).toBe('ä');
  });

  it('Ctrl-C and Ctrl-D (on an empty line) cancel, and echo comes back', async () => {
    for (const key of ['\u0003', '\u0004']) {
      const tty = fakeTty();
      const p = readHidden(tty, () => undefined, '> ');
      await tick();
      tty.write(key === '\u0004' ? key : `abc${key}`);
      await expect(p).rejects.toThrow(/cancelled/);
      expect(tty.raw).toEqual([true, false]);
    }
  });

  it('the end of input cancels too', async () => {
    const tty = fakeTty();
    const p = readHidden(tty, () => undefined, '> ');
    await tick();
    tty.end('abc');
    await expect(p).rejects.toThrow(/end of input/);
  });
});

describe('readOneLine: a password from a pipe (stdin that is not a terminal)', () => {
  it('reads the first line (without \\n or \\r\\n), or everything when there is no newline', async () => {
    for (const [input, want] of [
      ['alice-demo\n', 'alice-demo'],
      ['alice-demo\r\nmore\n', 'alice-demo'],
      ['no newline at all', 'no newline at all'],
      ['  spaces stay  \n', '  spaces stay  '],
      ['ünï 🔑\n', 'ünï 🔑'],
      ['', ''],
    ]) {
      const s = new PassThrough();
      const p = readOneLine(s);
      s.end(input);
      expect(await p, JSON.stringify(input)).toBe(want);
    }
  });

  it('refuses a line that does not end within 8 KiB', async () => {
    const s = new PassThrough();
    const p = readOneLine(s);
    s.write('x'.repeat(9000));
    await expect(p).rejects.toThrow(/too long/);
  });
});

describe('readNewPassword: twice on a terminal, once from a pipe', () => {
  const input = (o: { tty: boolean; answers: string[] }): SecretInput & { prompts: string[] } => {
    const prompts: string[] = [];
    return {
      isTTY: o.tty,
      prompts,
      async hidden(prompt) {
        prompts.push(prompt);
        return o.answers.shift() ?? '';
      },
      async line() {
        prompts.push('(line)');
        return o.answers.shift() ?? '';
      },
    };
  };

  it('a terminal is asked twice; the two must match', async () => {
    const ok = input({ tty: true, answers: ['correct horse', 'correct horse'] });
    expect(await readNewPassword(ok, 'alice')).toBe('correct horse');
    expect(ok.prompts).toEqual(['New password for alice: ', 'Again: ']);
    await expect(readNewPassword(input({ tty: true, answers: ['correct horse', 'correct house'] }), 'alice')).rejects.toThrow(/do not match/);
  });

  it('a pipe is announced first (one line through `notice`: nothing is hidden and it is asked once); a terminal is not', async () => {
    const notes: string[] = [];
    const piped = input({ tty: false, answers: ['correct horse'] });
    expect(await readNewPassword(piped, 'alice', (l) => notes.push(l))).toBe('correct horse');
    expect(notes).toEqual(['reading the password from standard input (not a terminal: it is not hidden, and asked once)']);
    notes.length = 0;
    expect(await readNewPassword(input({ tty: true, answers: ['correct horse', 'correct horse'] }), 'alice', (l) => notes.push(l))).toBe('correct horse');
    expect(notes).toEqual([]);
  });

  it('a pipe gives one line; the rules for a password apply either way', async () => {
    const piped = input({ tty: false, answers: ['correct horse'] });
    expect(await readNewPassword(piped, null)).toBe('correct horse');
    expect(piped.prompts).toEqual(['(line)']);
    await expect(readNewPassword(input({ tty: false, answers: ['short'] }), null)).rejects.toThrow(/at least 8 characters/);
    await expect(readNewPassword(input({ tty: true, answers: ['short', 'short'] }), 'bob')).rejects.toThrow(/at least 8 characters/);
  });
});
