import { render } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from '../../theme';
import { makeNodeType } from '../../test/fixtures';
import { nodeTypeState } from '../explorer/testing';
import { HighlightedRanges, InlineCode, TypeCard } from './LibraryRows';
import { libraryEntries } from './model';

const marked = (c: HTMLElement) => Array.from(c.querySelectorAll('span')).map((s) => s.textContent);

describe('HighlightedRanges', () => {
  const r = (text: string, ranges: Array<[number, number]>) =>
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <div data-testid="x">
          <HighlightedRanges text={text} ranges={ranges} />
        </div>
      </ThemeProvider>,
    ).getByTestId('x');

  it('renders plain text without ranges', () => {
    const el = r('hello', []);
    expect(el.textContent).toBe('hello');
    expect(marked(el)).toEqual([]);
  });

  it('highlights ranges and keeps the text intact', () => {
    const el = r('Microphone input', [[0, 5], [11, 16]]);
    expect(el.textContent).toBe('Microphone input');
    expect(marked(el)).toEqual(['Micro', 'input']);
  });

  it('merges overlapping and unsorted ranges', () => {
    const el = r('abcdefgh', [[4, 6], [1, 3], [2, 5]]);
    expect(marked(el)).toEqual(['bcdef']);
    expect(el.textContent).toBe('abcdefgh');
  });
});

describe('InlineCode', () => {
  const r = (text: string) =>
    render(
      <ThemeProvider theme={createAppTheme('light')}>
        <InlineCode text={text} />
      </ThemeProvider>,
    ).container;

  it('renders `code` spans as code, without the backticks', () => {
    const el = r('Sends `clicked` and `pressed` events.');
    expect(Array.from(el.querySelectorAll('code')).map((c) => c.textContent)).toEqual(['clicked', 'pressed']);
    expect(el.textContent).toBe('Sends clicked and pressed events.');
  });

  it('keeps unmatched or empty backticks as text', () => {
    expect(r('a ` b').textContent).toBe('a ` b');
    expect(r('a `` b').textContent).toBe('a `` b');
    expect(r('a ` b').querySelector('code')).toBeNull();
  });

  it('does not treat code across lines as one span', () => {
    const el = r('one `x\ny` two');
    expect(el.querySelector('code')).toBeNull();
    expect(el.textContent).toBe('one `x\ny` two');
  });
});

describe('TypeCard', () => {
  it('shows the function text with inline code and the ports', () => {
    const entry = libraryEntries(
      { 'ui/button': nodeTypeState('ui/button', makeNodeType({ category: 'UI', description: 'A button', function: 'Emits `clicked` on press.', inputs: [{ name: 'label' }], outputs: [{ name: '' }] })) },
      [],
    )[0];
    const { container } = render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <TypeCard entry={entry} />
      </ThemeProvider>,
    );
    expect(container.querySelector('code')?.textContent).toBe('clicked');
    expect(container.textContent).toContain('Emits clicked on press.');
    expect(container.textContent).toContain('label');
    expect(container.textContent).toContain('·');
  });
});
