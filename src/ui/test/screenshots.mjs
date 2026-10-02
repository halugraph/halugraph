#!/usr/bin/env node
/**
 * Screenshot a UI build against the mock server in several scenarios (dark/light, menus, palette,
 * busy status bar, agent dialog, the Agent panel's compile cards — `compile-updates-<theme>-<W>x<H>*.png`).
 * For eyeballing visual changes — see src/ui/PROCESS.md.
 *
 *   npx vite build --outDir /tmp/hlg-ui-xyz
 *   node src/ui/test/screenshots.mjs /tmp/hlg-ui-xyz /tmp/hlg-shots
 */
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const [uiDir, outDir] = process.argv.slice(2);
if (!uiDir || !outDir) {
  console.error('usage: screenshots.mjs <uiDir> <outDir>');
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
const serverScript = fileURLToPath(new URL('./mock-server.mjs', import.meta.url));

async function withServer(scenario, fn) {
  const proc = spawn(process.execPath, [serverScript, uiDir, scenario], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((resolve, reject) => {
    proc.on('exit', (code) => reject(new Error(`mock server exited (${code})`)));
    proc.stdout.on('data', (d) => {
      const m = /PORT (\d+)/.exec(String(d));
      if (m) resolve(m[1]);
    });
  });
  try {
    await fn(`http://127.0.0.1:${port}/`);
  } finally {
    proc.kill();
  }
}

const browser = await chromium.launch();
const newPage = async () => {
  const page = await browser.newPage({ viewport: { width: 1440, height: 860 } });
  page.on('pageerror', (e) => console.log('pageerror:', e.message));
  return page;
};

await withServer('basic', async (url) => {
  const page = await newPage();
  await page.goto(url);
  await page.waitForSelector('[data-tour="welcome"]');
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${outDir}/dark.png` });
  await page.click('nav button:has-text("File")');
  await page.waitForTimeout(150);
  await page.screenshot({ path: `${outDir}/menu-file.png` });
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+Shift+P');
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${outDir}/palette.png` });
  await page.keyboard.press('Escape');
  await page.evaluate(() => {
    const hlg = window.__halugraph;
    hlg.workbench.openGraph('main');
    hlg.store.getState().createGraph('draft');
    hlg.workbench.openGraph('draft');
    hlg.notify('Build 20260928-120000 ready', 'success', { title: 'Compile' });
  });
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${outDir}/editors.png` });
  await page.evaluate(() => window.__halugraph.ui.getState().toggleTheme());
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${outDir}/light.png` });
  await page.close();
});

for (const scenario of ['busy', 'dialog', 'empty']) {
  await withServer(scenario, async (url) => {
    const page = await newPage();
    await page.goto(url);
    await page.waitForSelector('[data-tour="statusbar"]');
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${outDir}/${scenario}.png` });
    await page.close();
  });
}

// the Agent panel's compile cards (spec §7.5), dark and light, two columns and stacked
for (const theme of ['dark', 'light']) {
  for (const [width, height] of [
    [1600, 1000],
    [480, 800],
  ]) {
    await withServer('compile-updates', async (url) => {
      const page = await browser.newPage({ viewport: { width, height } });
      page.on('pageerror', (e) => console.log('pageerror:', e.message));
      await page.addInitScript((t) => {
        try {
          localStorage.setItem('halugraph.theme', t);
          localStorage.setItem('halugraph.tutorial.v1', 'dismissed');
        } catch {}
      }, theme);
      await page.goto(url);
      await page.waitForSelector('[data-tour="statusbar"]');
      await page.evaluate(() => window.__halugraph.workbench.showPanel('agent'));
      const panel = page.locator('[data-tour="agent"]');
      await panel.getByTestId('timeline-compile').first().waitFor();
      await page.waitForTimeout(400);
      const tag = `compile-updates-${theme}-${width}x${height}`;
      const group = panel.locator('xpath=ancestor::*[contains(concat(" ", @class, " "), " dv-groupview ")][1]');
      await page.screenshot({ path: `${outDir}/${tag}.png`, animations: 'disabled' });
      // the panel maximized (its tab's context menu), so every card is in the picture
      await page.locator('.dv-tab', { hasText: /^\s*Agent\s*$/i }).first().click({ button: 'right' });
      const maximize = page.getByRole('menuitem', { name: /maximi/i });
      if (await maximize.count()) await maximize.first().click();
      else await page.keyboard.press('Escape');
      await page.waitForTimeout(300);
      await group.screenshot({ path: `${outDir}/${tag}-panel.png`, animations: 'disabled' });
      // the running card, expanded
      const running = panel.locator('[data-testid="timeline-compile"][data-state="running"]');
      await running.getByRole('button', { name: /^Show details/ }).click();
      await page.waitForTimeout(200);
      await running.scrollIntoViewIfNeeded();
      await group.screenshot({ path: `${outDir}/${tag}-panel-expanded.png`, animations: 'disabled' });
      await page.close();
    });
  }
}

await browser.close();
console.log(`screenshots written to ${outDir}`);
