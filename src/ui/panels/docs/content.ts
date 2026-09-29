/**
 * The bundled user documentation: every docs/user/*.md file, inlined at build time by Vite
 * (`import.meta.glob` with `?raw`), turned into ordered pages and a search index once.
 */
import { buildPages, type DocPage } from './pages';
import { indexPage, type SearchDoc } from './search';

const RAW = import.meta.glob('../../../../docs/user/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

/** All documentation pages, index first. */
export const DOC_PAGES: readonly DocPage[] = buildPages(RAW);

/** Ids of the documentation pages. */
export const DOC_PAGE_IDS: ReadonlySet<string> = new Set(DOC_PAGES.map((p) => p.id));

/** Search index of the documentation pages (the node reference is indexed on demand). */
export const DOCS_SEARCH_INDEX: readonly SearchDoc[] = DOC_PAGES.map(indexPage);
