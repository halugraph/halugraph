/**
 * *(installers, spec §13.14 The sign-in page, Downloads)* The gateway's data block `#hlg-downloads` of the dashboard and
 * admin pages (`readDownloadsBlock`, shape-checked with `parseDownloadsBlock`: the DOM is untrusted). It is there only
 * while the release's desktop packages are installed; the account card's link "Run halugraph on your computer"
 * (`DOWNLOAD_LINK_TEXT`, `AccountCards.tsx`) to `/_/download` shows only then. The sign-in page has no block and shows
 * no downloads (the landing page and `/_/download` do).
 */
import { DOWNLOADS_BLOCK_ID, parseDownloadsBlock, type DownloadsBlock } from '../shared/desktop';

/** The account card's link to `/_/download` (shown only with downloads). */
export const DOWNLOAD_LINK_TEXT = 'Run halugraph on your computer';

/** The gateway's `#hlg-downloads` block of this page, or null (none, not JSON, not a `DownloadsBlock`). */
export function readDownloadsBlock(doc: Document = document): DownloadsBlock | null {
  const el = doc.getElementById(DOWNLOADS_BLOCK_ID);
  if (!el || el.tagName !== 'SCRIPT' || el.getAttribute('type') !== 'application/json') return null;
  try {
    return parseDownloadsBlock(JSON.parse(el.textContent ?? ''));
  } catch {
    return null;
  }
}
