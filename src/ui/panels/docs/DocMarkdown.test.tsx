import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from '../../theme';
import { DocMarkdown, docUrlTransform, isKeyCombo, splitKeys } from './DocMarkdown';
import { buildPages } from './pages';

describe('isKeyCombo / splitKeys', () => {
  it.each(['Ctrl+S', 'Ctrl+Shift+P', 'F5', 'F12', 'Esc', 'Enter', 'Ctrl+`', 'Ctrl+/', 'Ctrl+0', 'Alt+↑', 'Shift+Tab', '↑', 'F', 'Delete', 'Ctrl + Z'])('%s is a key combo', (k) => {
    expect(isKeyCombo(k)).toBe(true);
  });

  // Lone punctuation in prose ("letters, digits, `_`, `-` and `.`", "`/` separates folders") is code, not a key.
  it.each(['app', 'ui/slider', 'content', '4747', 'Ctrl+', 'npm run build', 'a.b', '#7e57c2', '', '-', '.', '/', ',', '=', '[', ';', '\\'])('%s is not a key combo', (k) => {
    expect(isKeyCombo(k)).toBe(false);
  });

  it('splits keys, keeping a trailing plus key', () => {
    expect(splitKeys('Ctrl+Shift+P')).toEqual(['Ctrl', 'Shift', 'P']);
    expect(splitKeys('Ctrl++')).toEqual(['Ctrl', '+']);
    expect(splitKeys('F5')).toEqual(['F5']);
  });
});

describe('docUrlTransform', () => {
  it('keeps in-app schemes and safe URLs, strips dangerous ones', () => {
    expect(docUrlTransform('docs:concepts')).toBe('docs:concepts');
    expect(docUrlTransform('node:audio/dac')).toBe('node:audio/dac');
    expect(docUrlTransform('graph:main')).toBe('graph:main');
    expect(docUrlTransform('https://example.com')).toBe('https://example.com');
    expect(docUrlTransform('concepts.md#x')).toBe('concepts.md#x');
    expect(docUrlTransform('javascript:alert(1)')).toBe('');
  });
});

describe('DocMarkdown', () => {
  it('renders tables in a scroll wrapper, code blocks verbatim and keycaps only for key combos', () => {
    const [page] = buildPages({
      '/d/x.md': '# X\n\n| a | b |\n|---|---|\n| `Ctrl+S` | `ui/slider` |\n\n```\n[a] ──▶ [b]\nCtrl+S\n```\n',
    });
    const { container } = render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <DocMarkdown page={page} pageIds={new Set(['x'])} onLink={() => {}} />
      </ThemeProvider>,
    );
    expect(container.querySelector('.hlg-table table')).not.toBeNull();
    expect(container.querySelectorAll('kbd')).toHaveLength(2);
    expect(screen.getByText('ui/slider').tagName).toBe('CODE');
    expect(container.querySelector('pre code')?.textContent).toBe('[a] ──▶ [b]\nCtrl+S\n');
  });

  it('does not render raw HTML', () => {
    const [page] = buildPages({ '/d/x.md': '# X\n\n<script>alert(1)</script><b>bold</b>' });
    const { container } = render(
      <ThemeProvider theme={createAppTheme('light')}>
        <DocMarkdown page={page} pageIds={new Set(['x'])} onLink={() => {}} />
      </ThemeProvider>,
    );
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('b')).toBeNull();
  });

  it('code blocks have a copy button that copies the code', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const [page] = buildPages({ '/d/x.md': '# X\n\n```bash\nnpm install\nnpm run build\n```\n' });
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <DocMarkdown page={page} pageIds={new Set(['x'])} onLink={() => {}} />
      </ThemeProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Copy code' }));
    expect(writeText).toHaveBeenCalledWith('npm install\nnpm run build');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument());
  });
});
