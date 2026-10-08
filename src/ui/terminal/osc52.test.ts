import { OSC52_MAX_BASE64, parseOsc52 } from './osc52';

const b64 = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};

describe('parseOsc52', () => {
  it('a write to the clipboard gives its text (UTF-8)', () => {
    expect(parseOsc52(`c;${b64('alpha-beta-42')}`)).toEqual({ kind: 'write', text: 'alpha-beta-42' });
    expect(parseOsc52(`c;${b64('unicode ✨ ünï — 漢字\nline 2\r\n')}`)).toEqual({ kind: 'write', text: 'unicode ✨ ünï — 漢字\nline 2\r\n' });
  });

  it('every target means the one clipboard of the browser (empty = "s0", as xterm reads it)', () => {
    for (const targets of ['', 'p', 's', 'q', '0', '7', 'cp', 'pc01234567']) {
      expect(parseOsc52(`${targets};${b64('x')}`)).toEqual({ kind: 'write', text: 'x' });
    }
  });

  it('unpadded base64 and base64 wrapped over lines are taken', () => {
    expect(parseOsc52('c;YWI')).toEqual({ kind: 'write', text: 'ab' });
    const long = 'a'.repeat(200);
    const wrapped = b64(long).replace(/(.{76})/g, '$1\n');
    expect(parseOsc52(`c;${wrapped}`)).toEqual({ kind: 'write', text: long });
  });

  it('a query is never answered: no request', () => {
    expect(parseOsc52('c;?')).toBeNull();
    expect(parseOsc52(';?')).toBeNull();
  });

  // 'cccc': no `;` (else it would write garbage); 'c;77u/': a lone byte-order mark decodes to no text
  it('a clear (empty data) or malformed data never empties the clipboard', () => {
    for (const payload of ['c;', 'c', '', 'c;!!!!', 'c;YW=I', 'c;Y', 'c;YWJj ZA=x', 'x;YWI=', 'c d;YWI=', 'c;' + b64(''), 'cccc', 'c;77u/']) {
      expect(parseOsc52(payload), JSON.stringify(payload)).toBeNull();
    }
  });

  it('a payload over the cap is ignored; one at the cap is taken', () => {
    const atCap = 'A'.repeat(OSC52_MAX_BASE64);
    expect(parseOsc52(`c;${atCap}`)?.text.length).toBe((OSC52_MAX_BASE64 / 4) * 3);
    expect(parseOsc52(`c;${atCap}AAAA`)).toBeNull();
  });

  it('invalid UTF-8 is decoded with replacement characters (never throws)', () => {
    expect(parseOsc52(`c;${btoa('\xff\xfeok')}`)).toEqual({ kind: 'write', text: '��ok' });
  });
});
