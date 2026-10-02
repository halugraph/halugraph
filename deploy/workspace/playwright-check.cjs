// The workspace image's browser check (spec §13.4): each preinstalled Playwright browser opens a page, offline.
// deploy/ornio/release.sh runs it in the smoke container (no network, read-only, every capability dropped) and
// releases no image whose browsers do not start. Prints "playwright <browser>: ok" per browser; exit 1 at the first
// failure. In a workspace: node /usr/local/share/halugraph/playwright-check.cjs
'use strict';

const { chromium, firefox, webkit } = require('/usr/local/lib/node_modules/@playwright/test');

(async () => {
  for (const [name, type] of [
    ['chromium', chromium],
    ['firefox', firefox],
    ['webkit', webkit],
  ]) {
    const browser = await type.launch();
    try {
      const page = await browser.newPage();
      await page.setContent('<title>ok</title><p>halugraph</p>');
      const title = await page.title();
      if (title !== 'ok') throw new Error(`${name} rendered the title ${JSON.stringify(title)}`);
      console.log(`playwright ${name}: ok`);
    } finally {
      await browser.close();
    }
  }
})().catch((e) => {
  console.error(`playwright: ${(e && e.stack) || e}`);
  process.exit(1);
});
