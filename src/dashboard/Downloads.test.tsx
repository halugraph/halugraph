/**
 * *(installers, spec §13.14 The sign-in page, Downloads)* The downloads card of the password sign-in page and the data
 * block it is built from: `readDownloadsBlock` reads `#hlg-downloads` (untrusted: shape-checked), `DownloadsCard` shows
 * the landing page's words — Windows, macOS, Linux in this fixed order, none highlighted, the macOS preview tag, the
 * needs line with each dependency linked to its official page, the link to all downloads.
 */
import { render as rtlRender, screen, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { DESKTOP_DEPENDENCIES, DOWNLOADS_BLOCK_ID, DOWNLOADS_TEXT, type DownloadsBlock } from '../shared/desktop';
import { DownloadsCard, readDownloadsBlock } from './Downloads';
import { ThemeModeProvider } from './themeMode';

const render = (ui: ReactElement) => rtlRender(<ThemeModeProvider initial="dark">{ui}</ThemeModeProvider>);

const BLOCK: DownloadsBlock = {
  windows: { href: '/_/dl/0123456789abcdef/halugraph-0.7.0-abc1234-windows-setup.exe', size: 3_412_345 },
  installSh: 'https://halugraph.com/install.sh',
  all: '/_/download',
  macosPreview: true,
};

/** Put a data block into the document as the gateway writes it (jsdom never runs a JSON script). */
function addBlock(text: string, attrs = `type="application/json" id="${DOWNLOADS_BLOCK_ID}"`, tag = 'script'): void {
  document.head.insertAdjacentHTML('beforeend', `<${tag} ${attrs}>${text}</${tag}>`);
}

afterEach(() => {
  document.getElementById(DOWNLOADS_BLOCK_ID)?.remove();
});

describe('readDownloadsBlock', () => {
  it('reads the gateway\'s block', () => {
    addBlock(JSON.stringify(BLOCK));
    expect(readDownloadsBlock()).toEqual(BLOCK);
  });

  it('none, not JSON, the wrong shape, another element or type → null (the page shows no downloads)', () => {
    expect(readDownloadsBlock()).toBeNull();
    for (const [text, attrs, tag] of [
      ['not json', undefined, undefined],
      [JSON.stringify({ ...BLOCK, windows: { href: 'https://evil.example/x.exe', size: 1 } }), undefined, undefined],
      [JSON.stringify({ ...BLOCK, all: 'https://evil.example/' }), undefined, undefined],
      [JSON.stringify(BLOCK), `type="text/plain" id="${DOWNLOADS_BLOCK_ID}"`, undefined],
      [JSON.stringify(BLOCK), `id="${DOWNLOADS_BLOCK_ID}"`, 'template'],
    ] as const) {
      addBlock(text, attrs, tag);
      expect(readDownloadsBlock(), text).toBeNull();
      document.getElementById(DOWNLOADS_BLOCK_ID)?.remove();
    }
  });
});

describe('DownloadsCard', () => {
  it('the heading, then Windows, macOS, Linux in this order; nothing highlighted', () => {
    render(<DownloadsCard block={BLOCK} />);
    const card = screen.getByTestId('downloads');
    expect(within(card).getByRole('heading', { level: 2, name: DOWNLOADS_TEXT.heading })).toBeInTheDocument();
    const items = within(card).getAllByRole('listitem');
    expect(items.map((li) => li.getAttribute('data-os'))).toEqual(['windows', 'macos', 'linux']);
    for (const li of items) expect(li).not.toHaveAttribute('aria-current');
  });

  it('Windows: the button downloads the installer (its hashed path), then its note with the size', () => {
    render(<DownloadsCard block={BLOCK} />);
    const win = screen.getByRole('link', { name: DOWNLOADS_TEXT.windowsButton });
    expect(win).toHaveAttribute('href', BLOCK.windows.href);
    expect(win).toHaveAttribute('download');
    expect(screen.getByText('Windows 10 / 11 · 3.4 MB · installs for your user, no admin rights')).toBeInTheDocument();
    // C-F2: the installer is not code-signed — said where the button is
    const li = win.closest('li')!;
    expect(within(li).getByText(DOWNLOADS_TEXT.windowsUnsigned)).toBeInTheDocument();
  });

  it('macOS and Linux: the one-liner on <P>, selectable as a whole, and their notes; macOS carries the preview tag', () => {
    render(<DownloadsCard block={BLOCK} />);
    const cmds = screen.getAllByText('curl -fsSL https://halugraph.com/install.sh | sh');
    expect(cmds).toHaveLength(2);
    for (const c of cmds) {
      expect(c.tagName).toBe('CODE');
      expect(getComputedStyle(c).userSelect).toBe('all');
      // a line breaks only after the scheme and before the script's name (oneLinerPieces), never inside install.sh
      expect(c.innerHTML).toBe('curl -fsSL https://<wbr>halugraph.com<wbr>/install.sh | sh');
    }
    const [, mac, linux] = screen.getAllByRole('listitem');
    expect(mac).toHaveTextContent('macOS');
    expect(within(mac).getByText(DOWNLOADS_TEXT.macosPreview)).toBeInTheDocument();
    expect(within(mac).getByText(DOWNLOADS_TEXT.macosNote)).toBeInTheDocument();
    expect(linux).toHaveTextContent('Linux');
    expect(within(linux).getByText(DOWNLOADS_TEXT.linuxNote)).toBeInTheDocument();
    expect(within(linux).queryByText(DOWNLOADS_TEXT.macosPreview)).toBeNull();
  });

  it('without the preview flag: no tag', () => {
    render(<DownloadsCard block={{ ...BLOCK, macosPreview: false }} />);
    expect(screen.queryByText(DOWNLOADS_TEXT.macosPreview)).toBeNull();
  });

  it('the needs line: the spec\'s sentence, each dependency linked to its official page; then all downloads', () => {
    render(<DownloadsCard block={BLOCK} />);
    const needs = screen.getByTestId('downloads-needs');
    expect(needs).toHaveTextContent(DOWNLOADS_TEXT.needs);
    expect(within(needs).getAllByRole('link').map((a) => [a.textContent, a.getAttribute('href')])).toEqual(DESKTOP_DEPENDENCIES.map((d) => [d.name, d.url]));
    expect(screen.getByRole('link', { name: DOWNLOADS_TEXT.allDownloads })).toHaveAttribute('href', '/_/download');
  });

  it('nothing in it is named "Sign in"', () => {
    render(<DownloadsCard block={BLOCK} />);
    expect(screen.queryAllByRole('link', { name: /sign in/i })).toEqual([]);
    expect(screen.queryAllByRole('button', { name: /sign in/i })).toEqual([]);
  });
});
