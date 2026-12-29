import { webLinkAt, wordAt, type ScreenRow } from './screenText';

const rows = (...texts: string[]): ScreenRow[] => texts.map((text) => ({ text, wrapped: false }));
const URL = 'https://example.com/oauth/authorize?code=true&client_id=9d1c250a&scope=org%3Acreate+user%3Aprofile&state=abcXYZ';
const COLS = 40;

/** A program that breaks its own lines at `width`, `pad` columns in. */
function broken(url: string, width: number, pad: number): string[] {
  return (url.match(new RegExp(`.{1,${width}}`, 'g')) ?? []).map((part) => ' '.repeat(pad) + part);
}

describe('webLinkAt', () => {
  it('a link in a line, without the punctuation after it', () => {
    const line = rows('see https://example.com/a?b=1, please.');
    expect(webLinkAt(line, 0, 10, COLS)).toBe('https://example.com/a?b=1');
    expect(webLinkAt(line, 0, 2, COLS)).toBeNull();
    expect(webLinkAt(line, 0, 33, COLS)).toBeNull();
    expect(webLinkAt(rows('(http://localhost:5173/)'), 0, 4, COLS)).toBe('http://localhost:5173/');
  });

  it('one that the terminal wrapped', () => {
    const soft = broken(URL, COLS, 0).map((text, i) => ({ text, wrapped: i > 0 }));
    expect(soft.length).toBeGreaterThan(2);
    for (let r = 0; r < soft.length; r++) expect(webLinkAt(soft, r, 1, COLS)).toBe(URL);
  });

  it('one that the program broke into lines itself, from any of them', () => {
    const lines = rows('Open this to sign in:', '', ...broken(URL, COLS - 3, 1), '', ' Paste code here if prompted >');
    for (let r = 2; r < lines.length - 2; r++) expect(webLinkAt(lines, r, 2, COLS)).toBe(URL);
    expect(webLinkAt(lines, lines.length - 1, 2, COLS)).toBeNull();
  });

  it('in a frame', () => {
    const lines = rows(...broken(URL, COLS - 4, 0).map((part) => `│ ${part.padEnd(COLS - 4)} │`));
    expect(webLinkAt(lines, 1, 5, COLS)).toBe(URL);
  });

  it('does not take the next line along when it is something else', () => {
    expect(webLinkAt(rows('https://example.com/short', 'done'), 0, 3, COLS)).toBe('https://example.com/short');
    const full = `https://example.com/${'a'.repeat(COLS - 20)}`;
    expect(webLinkAt(rows(full, 'and some words'), 0, 3, COLS)).toBe(full);
    expect(webLinkAt(rows(full, 'https://example.com/other'), 0, 3, COLS)).toBe(full);
  });
});

it('wordAt: the run of characters under the finger', () => {
  expect(wordAt('code ABC-123#x end', 7)).toEqual({ start: 5, length: 9 });
  expect(wordAt('code ABC', 4)).toBeNull();
  expect(wordAt('code', 30)).toBeNull();
});
