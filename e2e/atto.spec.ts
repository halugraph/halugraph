/**
 * *(atto view, spec §15)* Programs of the project in the open app: a file that somebody else writes, changes, renames and deletes, with native
 * events and with polling; what `x` needs, the types of one use, a call in place and in a tab, an agent's edit and the type it changed, on a
 * desktop and on a phone; programs that hold the checker or the server; the examples.
 * The drawing by itself: atto-view.spec.ts. In the cloud: cloud/cloud-atto.spec.ts.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

const program = (name: string) => fs.readFileSync(path.join(import.meta.dirname, `../src/shared/atto/programs/${name}.atto`), 'utf8');
const at = (hlg: HlgProject, name: string) => path.join(hlg.root, `atto/${name}.atto`);
function write(hlg: HlgProject, name: string, text: string): void {
  fs.mkdirSync(path.dirname(at(hlg, name)), { recursive: true });
  fs.writeFileSync(at(hlg, name), text);
}
async function open(page: Page, hlg: HlgProject): Promise<void> {
  await page.goto(hlg.url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}
const tab = (page: Page, name: string) => page.locator(`[data-tour="atto:${name}"]`);
const openAtto = (page: Page, name: string, fn?: string) => page.evaluate(([n, f]) => window.__halugraph!.workbench.openAtto(n!, f), [name, fn]);
const programs = (page: Page) => page.getByRole('tree', { name: 'Programs' });

const MIX = `atto core 1
unit mix

fn mix(int n, float level)
  var sum = 0
  for i in 0 .. n
    sum += 2
  return sum

fn main()
  do print(mix(3, 0.25))
`;
const MIX_FLOAT = MIX.replace('    sum += 2\n', '    sum += 2\n    sum = sum * level\n');

/** Each function calls the next one twice, with another lambda each time: more than ten seconds of work on today's machines, for 1 KB of text. */
const HUNGRY = (() => {
  const n = 18;
  const fns = Array.from({ length: n }, (_, i) => `fn h${i}(g, x)\n  ${i + 1 < n ? `do print(h${i + 1}(g, x))\n  return h${i + 1}(\${ g($0) }, x)` : 'return g(x)'}\n`);
  return `atto core 1\nunit hungry\n\n${fns.join('\n')}\nfn main()\n  do print(h0(\${ $0 }, 1))\n`;
})();

for (const poll of [false, true])
  test.describe(poll ? 'polling' : 'native events', () => {
    test.use({ serverArgs: [poll ? '--poll' : '--no-poll'] });

    test('a file written, changed, renamed and deleted by another program', async ({ page, hlg }) => {
      await open(page, hlg);
      await page.evaluate(() => window.__halugraph!.workbench.showPanel('explorer'));
      await expect(page.getByRole('tree', { name: 'Graphs' })).toBeVisible();
      await expect(programs(page)).toHaveCount(0);
      write(hlg, 'audio/mix', MIX);
      await programs(page).getByRole('treeitem', { name: /^audio/ }).click();
      await programs(page).getByRole('treeitem', { name: 'mix' }).dblclick();
      await expect(tab(page, 'audio/mix').getByTestId('atto-view')).toBeVisible();
      await expect(page.locator('.hlg-editor-tab', { hasText: 'mix' })).toBeVisible();

      // as an agent's tool writes: a new file, renamed over the old one
      fs.writeFileSync(`${at(hlg, 'audio/mix')}.tmp`, MIX_FLOAT);
      fs.renameSync(`${at(hlg, 'audio/mix')}.tmp`, at(hlg, 'audio/mix'));
      await expect(tab(page, 'audio/mix')).toContainText(/sum in mix was int, now float/);

      fs.renameSync(at(hlg, 'audio/mix'), at(hlg, 'audio/blend'));
      await expect(tab(page, 'audio/blend').getByTestId('atto-view')).toBeVisible();
      await expect(tab(page, 'audio/mix')).toHaveCount(0);
      await expect(tab(page, 'audio/blend')).toContainText(/sum in mix was int, now float/);

      fs.rmSync(at(hlg, 'audio/blend'));
      await expect(tab(page, 'audio/blend').getByRole('heading', { name: 'Program not found' })).toBeVisible();
      await expect(programs(page)).toHaveCount(0);
      write(hlg, 'audio/blend', MIX_FLOAT);
      await expect(tab(page, 'audio/blend').getByTestId('atto-view')).toBeVisible();
      expect(execFileSync('git', ['status', '--porcelain', 'atto'], { cwd: hlg.root, encoding: 'utf8' })).toContain('atto/');
    });
  });

test('files that cannot be read are listed with the reason, and hold nobody', async ({ page, hlg }) => {
  test.skip(process.platform === 'win32', 'no named pipes and links there; src/server/atto.test.ts has the sizes');
  write(hlg, 'mix', MIX);
  execFileSync('mkfifo', [at(hlg, 'pipe')]);
  fs.closeSync(fs.openSync(at(hlg, 'huge'), 'w'));
  fs.truncateSync(at(hlg, 'huge'), 1024 ** 3);
  fs.symlinkSync('/etc/hostname', at(hlg, 'out'));
  await open(page, hlg);
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('explorer'));
  await expect(programs(page).getByRole('treeitem')).toHaveText([/huge/, /mix/, /out/, /pipe/]);
  await openAtto(page, 'out');
  await expect(tab(page, 'out').getByRole('heading', { name: 'This file is not shown' })).toBeVisible();
  await openAtto(page, 'huge');
  await expect(tab(page, 'huge')).toContainText('larger than 256 KB');
  await openAtto(page, 'mix');
  await expect(tab(page, 'mix').getByTestId('atto-view')).toBeVisible();
});

test('a program that takes the checker too long leaves the page and the other programs alone', async ({ page, hlg }) => {
  test.slow();
  write(hlg, 'hungry', HUNGRY);
  write(hlg, 'mix', MIX);
  await open(page, hlg);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Performance.enable');
  const cpu = async () => (await cdp.send('Performance.getMetrics')).metrics.find((m) => m.name === 'ThreadTime')!.value;
  await openAtto(page, 'hungry');
  await expect(tab(page, 'hungry').getByTestId('atto-view')).toBeVisible();
  await expect(tab(page, 'hungry')).toContainText('Finding the types');
  // the page's own thread has nothing to do with it, and the program in front does not wait for it
  const before = await cpu();
  await openAtto(page, 'mix');
  await expect(tab(page, 'mix').getByTestId('atto-view')).toBeVisible();
  await expect(tab(page, 'mix')).toContainText('used in 1 place');
  await expect(tab(page, 'mix')).not.toContainText('Finding the types');
  await openAtto(page, 'hungry');
  await expect(tab(page, 'hungry')).toContainText('Finding the types');
  // stopped, or on a fast machine refused by the checker's own limit
  const end = tab(page, 'hungry').getByRole('button', { name: 'Try again' }).or(tab(page, 'hungry').getByText('1 error', { exact: true }));
  await expect(end.first()).toBeVisible({ timeout: 25_000 });
  expect((await cpu()) - before).toBeLessThan(5);
});

test('a check that never ends is stopped after ten seconds, and the next one runs', async ({ page, hlg }) => {
  test.slow();
  write(hlg, 'endless', MIX.replace('unit mix', 'unit endless'));
  write(hlg, 'mix', MIX);
  // the real worker, which for one text never comes back: no program does that on every machine
  await page.context().route(/checkWorker[^/]*\.js/, async (route) => {
    const res = await route.fetch();
    await route.fulfill({ response: res, body: `${await res.text()}\n;{ const real = self.onmessage; self.onmessage = (e) => { if (e.data.text.includes('unit endless')) for (;;); real(e); }; }` });
  });
  await open(page, hlg);
  const started = Date.now();
  await openAtto(page, 'endless');
  await expect(tab(page, 'endless').getByRole('button', { name: 'Try again' })).toBeVisible({ timeout: 25_000 });
  expect(Date.now() - started).toBeGreaterThan(9_000);
  await expect(tab(page, 'endless')).toContainText('var sum = 0');
  await openAtto(page, 'mix');
  await expect(tab(page, 'mix')).toContainText('used in 1 place');
});

test('what x needs, the types of one use, a call in place and in a tab', async ({ page, hlg }) => {
  write(hlg, 'same', program('same'));
  await open(page, hlg);
  await openAtto(page, 'same');
  const drawing = tab(page, 'same');
  const tree = drawing.getByRole('tree');
  await tree.focus();
  await page.keyboard.press('Home');
  await expect(drawing).toContainText('x == 3 must work');
  // Ctrl+Down: the function in its own tab, and back
  await page.keyboard.press('Control+ArrowDown');
  const own = tab(page, 'same#same');
  await expect(own.getByTestId('atto-view')).toBeVisible();
  await expect(own).toContainText('return x == 3');
  await expect(own).toContainText('any number or option');
  await own.getByText('float', { exact: true }).click();
  await expect(own).not.toContainText('any number or option');
  await own.getByRole('tree').press('Control+ArrowUp');
  await expect(tab(page, 'same')).toBeVisible();
});

test('an example from the documentation, in a project without programs', async ({ page, hlg }) => {
  await open(page, hlg);
  await page.evaluate(() => window.__halugraph!.workbench.openDocs('programs'));
  await page.getByRole('link', { name: 'synth', exact: true }).click();
  await expect(tab(page, 'example:synth').getByTestId('atto-view')).toBeVisible();
  expect(fs.existsSync(path.join(hlg.root, 'atto'))).toBe(false);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, startView: null });

  test('programs under Graph: the drawing, the text, a function and back, an edit', async ({ page, hlg }) => {
    write(hlg, 'mix', MIX);
    await page.goto(hlg.url);
    const nav = page.getByRole('navigation', { name: 'Screens' });
    // still a new project, whether its programs are known before the view is chosen or after
    await expect(nav.locator('[data-screen]')).toHaveText(['Chat', 'Graph', 'More']);
    await nav.locator('[data-screen="graph"]').click();
    const bar = page.getByTestId('phone-bar');
    await expect(bar.getByRole('heading', { name: 'mix' })).toBeVisible();
    await expect(tab(page, 'mix').getByTestId('atto-view')).toBeVisible();
    await tab(page, 'mix').getByRole('button', { name: 'Text' }).click();
    await expect(tab(page, 'mix')).toContainText('var sum = 0');
    write(hlg, 'mix', MIX_FLOAT);
    await expect(tab(page, 'mix')).toContainText(/sum in mix was int, now float/);
    await openAtto(page, 'mix', 'mix');
    await bar.getByRole('button', { name: 'One step up' }).click();
    await expect(tab(page, 'mix')).toBeVisible();
    await page.goBack();
    await expect(bar.getByRole('heading', { name: 'mix' })).toHaveCount(0);
    const wide = await page.evaluate(() => document.scrollingElement!.scrollWidth - innerWidth);
    expect(wide).toBeLessThanOrEqual(0);
  });
});
