import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from '../../theme';
import { ClampedMarkdown } from './ClampedMarkdown';

const show = (height: number) => {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(height);
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <ClampedMarkdown>a long plan</ClampedMarkdown>
    </ThemeProvider>,
  );
};
afterEach(() => vi.restoreAllMocks());

it('a long text is cut, with a way to see all of it and back', async () => {
  show(900);
  const more = screen.getByRole('button', { name: 'Show all' });
  expect(more).toHaveAttribute('aria-expanded', 'false');
  await userEvent.click(more);
  await userEvent.click(screen.getByRole('button', { name: 'Show less' }));
  expect(screen.getByRole('button', { name: 'Show all' })).toBeInTheDocument();
});

it('a short one is just shown', () => {
  show(40);
  expect(screen.getByText('a long plan')).toBeInTheDocument();
  expect(screen.queryByRole('button')).toBeNull();
});
