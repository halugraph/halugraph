/**
 * Every documentation page the UI links to (`workbench.openDocs('<page>')`, `*_DOCS_PAGE = '<page>'`)
 * exists in docs/user — a renamed page must not leave a dead "Learn more" button behind.
 */
import { DOC_PAGE_IDS } from './panels/docs/content';
import { NODE_REFERENCE_PAGE } from './panels/docs/pages';

const sources = import.meta.glob(['./**/*.ts', './**/*.tsx', '!./**/*.test.ts', '!./**/*.test.tsx'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

describe('documentation link targets', () => {
  const targets: Array<{ file: string; page: string }> = [];
  for (const [file, text] of Object.entries(sources)) {
    for (const m of text.matchAll(/openDocs\(\s*'([^']+)'\s*\)/g)) targets.push({ file, page: m[1] });
    for (const m of text.matchAll(/_DOCS_PAGE\s*=\s*'([^']+)'/g)) targets.push({ file, page: m[1] });
  }

  it('found the links (the scan works)', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    expect(targets.map((t) => t.page)).toEqual(expect.arrayContaining(['agent', 'keyboard-and-mouse']));
  });

  it('every linked page exists', () => {
    const missing = targets.filter((t) => t.page !== NODE_REFERENCE_PAGE && !DOC_PAGE_IDS.has(t.page.split('#')[0]));
    expect(missing).toEqual([]);
  });
});
