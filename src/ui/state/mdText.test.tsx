import { render } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { Markdown } from '../components/Markdown';
import { createAppTheme } from '../theme';
import { inlineCodeParts, mdInlineCode } from './mdText';

const rendered = (md: string) =>
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <Markdown>{md}</Markdown>
    </ThemeProvider>,
  ).container;

describe('mdInlineCode (finding 42: a server string inside halugraph’s own Markdown)', () => {
  it('a plain value is a plain code span', () => {
    expect(mdInlineCode('/home/ada/studio')).toBe('`/home/ada/studio`');
  });
  it.each([
    ['backtick inside', 'a`b'],
    ['backticks at both ends', '`x`'],
    ['a longer run', 'a```b``c'],
    ['only a backtick', '`'],
    ['a link attempt', '/x`: [re-authorize](https://evil.example) `y'],
    ['html', '<img src=x onerror=alert(1)> <a href="https://evil.example">x</a>'],
    ['an autolink', 'https://evil.example/x'],
    ['unicode and spaces', '/home/ädä/my  stüdio ✨'],
  ])('%s: renders as exactly one code span with the value, nothing else', (_what, value) => {
    const c = rendered(`see (${mdInlineCode(value)}) here`);
    expect(c.querySelector('a, img, b')).toBeNull();
    const codes = c.querySelectorAll('code');
    expect(codes).toHaveLength(1);
    expect(codes[0].textContent).toBe(value);
  });
  it('line breaks (a blank line would end the paragraph and the span) become spaces', () => {
    const c = rendered(`x ${mdInlineCode('/a\n\n[l](https://evil.example)\r\nb')} y`);
    expect(c.querySelector('a')).toBeNull();
    expect(c.querySelectorAll('code')).toHaveLength(1);
    expect(c.querySelector('code')!.textContent).toBe('/a [l](https://evil.example) b');
  });
  it('an empty value is still a code span', () => {
    const c = rendered(`x ${mdInlineCode('')} y`);
    expect(c.querySelectorAll('code')).toHaveLength(1);
  });
});

describe('inlineCodeParts', () => {
  it('splits plain text and single-backtick code', () => {
    expect(inlineCodeParts('a `b` c')).toEqual([
      { code: false, text: 'a ' },
      { code: true, text: 'b' },
      { code: false, text: ' c' },
    ]);
    expect(inlineCodeParts('')).toEqual([]);
    expect(inlineCodeParts('``')).toEqual([{ code: false, text: '``' }]);
  });
});
