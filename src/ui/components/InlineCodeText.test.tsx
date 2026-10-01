import { render } from '@testing-library/react';
import { InlineCodeText } from './InlineCodeText';

describe('InlineCodeText (finding 42: text with `code` only — no links, no markup)', () => {
  it('renders `…` as code and everything else as plain text', () => {
    const { container } = render(<InlineCodeText text="Run `codex login --device-auth` in a tab, then `x`." />);
    const codes = [...container.querySelectorAll('code')].map((c) => c.textContent);
    expect(codes).toEqual(['codex login --device-auth', 'x']);
    expect(container.textContent).toBe('Run codex login --device-auth in a tab, then x.');
  });
  it('links, images, html and autolinks stay text', () => {
    const text = '[a](https://evil.example) ![i](https://evil.example/p.png) <a href="https://evil.example">b</a> https://evil.example **bold**';
    const { container } = render(<InlineCodeText text={text} />);
    expect(container.querySelector('a, img, strong')).toBeNull();
    expect(container.textContent).toBe(text);
  });
  it('an unmatched backtick stays as it is', () => {
    const { container } = render(<InlineCodeText text="it's a ` tick" />);
    expect(container.querySelector('code')).toBeNull();
    expect(container.textContent).toBe("it's a ` tick");
  });
});
