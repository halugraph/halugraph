import { render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from '../theme';
import { Markdown } from './Markdown';

const renderMd = (md: string) =>
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <Markdown>{md}</Markdown>
    </ThemeProvider>,
  );

describe('Markdown', () => {
  it('renders basic markdown', () => {
    renderMd('# Title\n\nSome **bold** and `code`.');
    expect(screen.getByRole('heading', { name: 'Title' })).toBeInTheDocument();
    expect(screen.getByText('bold').tagName).toBe('STRONG');
    expect(screen.getByText('code').tagName).toBe('CODE');
  });

  it('renders GFM tables and task lists', () => {
    renderMd('| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] done\n- [ ] todo');
    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
  });

  it('opens links in a new tab safely', () => {
    renderMd('[docs](https://example.com/docs)');
    const a = screen.getByRole('link', { name: 'docs' });
    expect(a).toHaveAttribute('target', '_blank');
    expect(a).toHaveAttribute('rel', 'noopener noreferrer');
    expect(a).toHaveAttribute('href', 'https://example.com/docs');
  });

  it('renders code blocks', () => {
    const { container } = renderMd('```js\nconst x = 1;\n```');
    expect(container.querySelector('pre code')?.textContent).toContain('const x = 1;');
  });

  it('does not render raw HTML', () => {
    const { container } = renderMd('<script>alert(1)</script><b>raw</b>');
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
  });

  it('neutralizes javascript: links', () => {
    renderMd('[x](javascript:alert(1))');
    const a = screen.getByText('x').closest('a');
    expect(a?.getAttribute('href') ?? '').not.toMatch(/javascript:/);
  });

  it('handles empty and unicode input', () => {
    renderMd('');
    renderMd('Grüße ✨ — 日本語');
    expect(screen.getByText('Grüße ✨ — 日本語')).toBeInTheDocument();
  });
});
