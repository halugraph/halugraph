/**
 * Documentation panel, end to end: Help → Documentation opens the bundled user docs; links, anchors,
 * back / forward and search navigate inside the panel; the generated node reference opens node types.
 */
import type { Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

interface HlgWindow {
  __halugraph: { store: { getState(): { ready: boolean } } };
}

async function openApp(page: Page, hlg: HlgProject) {
  await page.goto(hlg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  await page.waitForFunction(() => (window as unknown as Partial<HlgWindow>).__halugraph?.store.getState().ready === true);
}

async function openDocsFromHelp(page: Page) {
  await page.getByRole('navigation', { name: 'Main menu' }).getByRole('button', { name: 'Help' }).click();
  await page.getByRole('menuitem', { name: 'Documentation' }).click();
  const docs = page.locator('[data-tour="docs:index"]');
  await expect(docs).toBeVisible();
  return docs;
}

test('Help → Documentation opens the guide; links, anchors and back / forward stay in the panel', async ({ page, hlg }) => {
  await openApp(page, hlg);
  const docs = await openDocsFromHelp(page);
  const article = docs.getByRole('article');
  const title = article.getByRole('heading', { level: 1 });
  await expect(title).toHaveText('Welcome to halugraph');

  // A plain page link.
  await article.getByRole('link', { name: 'Getting started' }).first().click();
  await expect(title).toHaveText('Getting started');
  await expect(docs.getByRole('list', { name: 'Pages' }).getByRole('button', { name: 'Getting started' })).toHaveAttribute('aria-current', 'page');

  // A link with an anchor: Getting started → Git and history.
  await article.getByRole('link', { name: 'Git and history' }).first().click();
  await expect(title).toHaveText('Git and history');

  // Back and forward.
  await docs.getByRole('button', { name: 'Back' }).click();
  await expect(title).toHaveText('Getting started');
  await docs.getByRole('button', { name: 'Back' }).click();
  await expect(title).toHaveText('Welcome to halugraph');
  await docs.getByRole('button', { name: 'Forward' }).click();
  await expect(title).toHaveText('Getting started');

  // Anchored cross-page link scrolls to its section.
  await docs.getByRole('list', { name: 'Pages' }).getByRole('button', { name: 'Compiling and preview' }).click();
  await expect(title).toHaveText('Compiling and preview');
  await article.getByRole('link', { name: 'Troubleshooting' }).first().click();
  await expect(title).toHaveText('Troubleshooting');
  await expect(article.locator('[id="a-compile-seems-stuck"]')).toBeInViewport();

  // The editor tab's title follows the page (hlg-tab-title is halugraph's own tab markup).
  await expect(page.locator('.hlg-tab-title', { hasText: /^Troubleshooting$/ })).toBeVisible();
});

test('searching the docs jumps to the matching section', async ({ page, hlg }) => {
  await openApp(page, hlg);
  const docs = await openDocsFromHelp(page);
  const search = docs.getByLabel('Search documentation');
  await search.fill('bulk rewire');
  const results = docs.getByRole('list', { name: 'Search results' });
  await expect(results.getByRole('button').first()).toBeVisible();
  await results.getByRole('button').first().click();
  const article = docs.getByRole('article');
  await expect(article.getByRole('heading', { level: 1 })).toHaveText('Keyboard and mouse');
  await expect(article.locator('[id="wiring"]')).toBeInViewport();

  await search.fill('');
  await expect(docs.getByRole('list', { name: 'Pages' })).toBeVisible();
});

test('the node reference lists the project node types and opens the node type editor', async ({ page, hlg }) => {
  await openApp(page, hlg);
  const docs = await openDocsFromHelp(page);
  await docs.getByRole('list', { name: 'Pages' }).getByRole('button', { name: 'Node reference' }).click();
  const article = docs.getByRole('article');
  await expect(article.getByRole('heading', { level: 1 })).toHaveText('Node reference');
  await expect(article).toContainText('75 types in 12 categories');
  await expect(article.locator('[data-node-type="graphics/shader"]')).toContainText('fragment shader');
  await article.getByRole('button', { name: 'Open node type audio/dac' }).click();
  await expect(page.locator('[data-tour="node:audio/dac"]')).toBeVisible();
});

test('the docs work from the keyboard: Ctrl+F searches, Enter opens the best match, Alt+← goes back', async ({ page, hlg }) => {
  await openApp(page, hlg);
  const docs = await openDocsFromHelp(page);
  const article = docs.getByRole('article');
  const title = article.getByRole('heading', { level: 1 });
  await expect(title).toHaveText('Welcome to halugraph');
  // Click into the text (not a link): the page keeps the keyboard.
  await article.getByText(/Patch your app as a graph/).click();
  await page.keyboard.press('Control+f');
  const search = docs.getByLabel('Search documentation');
  await expect(search).toBeFocused();
  await page.keyboard.type('nearest node');
  await expect(docs.getByRole('list', { name: 'Search results' }).getByRole('button').first()).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(title).toHaveText('Keyboard and mouse');
  await page.keyboard.press('Escape');
  await expect(search).toHaveValue('');

  await article.getByText(/Everything you can do with the keyboard/).click();
  await page.keyboard.press('Alt+ArrowLeft');
  await expect(title).toHaveText('Welcome to halugraph');
  await page.keyboard.press('Alt+ArrowRight');
  await expect(title).toHaveText('Keyboard and mouse');
  // "/" also opens the search.
  await page.keyboard.press('/');
  await expect(search).toBeFocused();
});
