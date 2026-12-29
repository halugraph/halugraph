import { formatKeyInput } from './cdKeyInput';

const KEY = 'BCDFG-HJKMN-PQRTV-WXY34-79BCV';

describe('formatKeyInput', () => {
  it('puts the dashes while the key is typed, one character at a time', () => {
    let value = '';
    for (const ch of KEY.replace(/-/g, '').toLowerCase()) {
      const next = formatKeyInput(value + ch);
      expect(next.caret).toBe(next.value.length);
      value = next.value;
    }
    expect(value).toBe(KEY);
  });

  it.each([
    ['', ''],
    ['bcdfg', 'BCDFG'],
    ['bcdfg-', 'BCDFG'],
    ['bcdfgh', 'BCDFG-H'],
    [' bcdfg hjkmn\npqrtv\u2013wxy34\u201479bcv ', KEY],
    [KEY.replace(/-/g, ''), KEY],
    ['O0', 'O0'],
    [`${KEY}X`, `${KEY}-X`],
  ])('%j → %j', (raw, value) => expect(formatKeyInput(raw).value).toBe(value));

  it('a pasted line of a key list is its key', () => {
    expect(formatKeyInput(`017  ${KEY}`)).toEqual({ value: KEY, caret: KEY.length });
    expect(formatKeyInput(`${KEY.toLowerCase()} for you`).value).toBe(KEY);
  });

  it('keeps the caret when a character is typed or deleted in the middle', () => {
    // X typed after "BC"
    expect(formatKeyInput('BCXDFG-HJ', 3)).toEqual({ value: 'BCXDF-GHJ', caret: 3 });
    // typed at the end of the first group: after the new character, past the dash
    expect(formatKeyInput('BCDFGX-HJ', 6)).toEqual({ value: 'BCDFG-XHJ', caret: 7 });
    // Backspace over the dash removes no character: the caret goes before the dash, the next one removes G
    expect(formatKeyInput('BCDFGHJ', 5)).toEqual({ value: 'BCDFG-HJ', caret: 5 });
    expect(formatKeyInput('BCDF-HJ', 4)).toEqual({ value: 'BCDFH-J', caret: 4 });
  });

  it('is never longer than what the gateway reads', () => {
    expect(formatKeyInput('B'.repeat(500)).value).toHaveLength(100);
  });
});
