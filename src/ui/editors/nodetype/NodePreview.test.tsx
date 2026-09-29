import { render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from '../../theme';
import { makeNodeType } from '../../test/fixtures';
import { readableTextColor } from '../graph/colors';
import { NodePreview } from './NodePreview';

describe('NodePreview', () => {
  // The preview is a miniature canvas node: its header text must follow the canvas rule exactly.
  it.each(['#ff7043', '#42a5f5', '#fff176', '#000000', 'tomato', 'gold', 'navy'])('header text on %s matches the canvas node header', (color) => {
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <NodePreview name="ui/thing" def={makeNodeType({ description: 'A thing' })} color={color} />
      </ThemeProvider>,
    );
    const title = screen.getByText('thing');
    const header = title.parentElement as HTMLElement;
    const expected = readableTextColor(color) === '#ffffff' ? 'rgb(255, 255, 255)' : 'rgb(31, 31, 31)';
    expect(getComputedStyle(header).color).toBe(expected);
  });

  // The port dots sit half outside the card edge (like canvas handles): nothing on their way may clip them.
  it('does not clip the port dots at the card edge', () => {
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <NodePreview name="audio/filter" def={makeNodeType({ inputs: [{ name: 'signal' }], outputs: [{ name: 'a-very-long-output-port-name-that-overflows' }] })} color="#7e57c2" />
      </ThemeProvider>,
    );
    for (const label of ['signal', 'a-very-long-output-port-name-that-overflows']) {
      const text = screen.getByText(label);
      expect(getComputedStyle(text).textOverflow).toBe('ellipsis'); // long names still get an ellipsis
      for (let el = text.parentElement; el && el.getAttribute('data-testid') !== 'node-preview'; el = el.parentElement) {
        expect(getComputedStyle(el).overflow, `ancestor of "${label}" clips the dot`).not.toBe('hidden');
      }
    }
  });
});
