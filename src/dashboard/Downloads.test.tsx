/**
 * *(installers, spec §13.14 The sign-in page, Downloads)* The gateway's data block of the dashboard pages:
 * `readDownloadsBlock` reads `#hlg-downloads` (untrusted: shape-checked) for the Workspace card's link
 * (`DOWNLOAD_LINK_TEXT`, AccountCards.tsx). The sign-in page shows only the sign-in: there is no downloads card any more
 * (the landing page and `/_/download` carry the downloads).
 */
import { DOWNLOADS_BLOCK_ID, type DownloadsBlock } from '../shared/desktop';
import * as downloadsModule from './Downloads';
import { DOWNLOAD_LINK_TEXT, readDownloadsBlock } from './Downloads';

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

describe('the module', () => {
  it('is the block reader and the account card\'s link text only: no downloads card (the sign-in page shows only the sign-in)', () => {
    expect(Object.keys(downloadsModule).sort()).toEqual(['DOWNLOAD_LINK_TEXT', 'readDownloadsBlock']);
    expect(DOWNLOAD_LINK_TEXT).toBe('Run halugraph on your computer');
  });
});
