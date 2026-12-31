/**
 * *(atto view, spec §15.5 to §15.7)* The drawing of a program with real input: reading it with the keyboard alone, opening in place by
 * mouse and by zooming, wires and words where they belong, the boxes in the page of a large program, both themes, and a phone with
 * real fingers. The file, its changes and the tabs: atto.spec.ts.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { Finger } from './finger';
import { expect, test, type HlgProject } from './fixtures';

const program = (name: string) => fs.readFileSync(path.join(import.meta.dirname, `../src/shared/atto/programs/${name}.atto`), 'utf8');

async function open(page: Page, hlg: HlgProject, name: string, text: string): Promise<Locator> {
  fs.mkdirSync(path.join(hlg.root, 'atto'), { recursive: true });
  fs.writeFileSync(path.join(hlg.root, `atto/${name}.atto`), text);
  await page.goto(hlg.url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate((n) => window.__halugraph!.workbench.openAtto(n), name);
  const view = page.locator(`[data-tour="atto:${name}"]`).getByTestId('atto-view');
  await expect(view.getByTestId('atto-canvas')).toBeVisible();
  await expect(view.locator('.atto-fn').first()).toBeVisible();
  return view;
}
const row = (view: Locator, name: RegExp) => view.getByRole('treeitem', { name });
const line = (view: Locator, text: string) => view.locator('[data-kind="line"], [data-kind="frame"]').filter({ hasText: text }).first();
const card = (view: Locator, name: string) => view.locator('.atto-fn').filter({ has: view.page().locator('.atto-title', { hasText: name }) }).first();
const mounted = async (view: Locator) => Number(await view.getByTestId('atto-canvas').getAttribute('data-mounted'));
const middle = async (l: Locator) => {
  const b = (await l.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};

test('a program read with the keyboard alone: rows, a call, the tree of an expression, an error', async ({ page, hlg }) => {
  const view = await open(page, hlg, 'tour', program('tour'));
  const tree = view.getByRole('tree');
  await tree.focus();
  await page.keyboard.press('End');
  await expect(row(view, /^function main/)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(row(view, /^function main/)).toHaveAttribute('aria-expanded', 'true');
  for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowDown');
  await expect(row(view, /^line 31, do print\(both/)).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(view.locator('.atto-call')).toContainText('both');
  await page.keyboard.press('Space');
  await expect(line(view, 'both(twice')).toContainText('print');
  await expect(view.locator('[aria-live="polite"]').last()).toHaveText('Call opened');
  // the selected line and what it opened are in sight
  await expect(line(view, 'both(twice')).toBeInViewport();
  // typing is not an edit
  await page.keyboard.press('Delete');
  await expect(view.locator('[aria-live="polite"]').last()).toContainText('You can look at this program here, not change it');
});

test('by mouse: a card, a call, a tree, a need, and the text beside it', async ({ page, hlg }) => {
  const view = await open(page, hlg, 'tour', program('tour'));
  await card(view, 'average').dblclick({ position: { x: 200, y: 12 } });
  const need = view.locator('.atto-need', { hasText: 'n must be a number, it becomes' });
  await need.click();
  await expect(view.locator('.atto-w-asks').first()).toBeVisible();
  // every wire ends at the word that reads it, in the colour of its name
  const ends = await view.evaluate((root) =>
    [...root.querySelectorAll<SVGPathElement>('.atto-wires path.atto-wire')].map((p) => {
      const end = p.getPointAtLength(p.getTotalLength()).matrixTransform(p.getScreenCTM()!);
      return document.elementsFromPoint(end.x, end.y + 12).some((e) => e.closest('[data-kind="line"], [data-kind="frame"], [data-kind="port"]') !== null);
    }),
  );
  expect(ends.length).toBeGreaterThan(1);
  expect(ends).not.toContain(false);

  await line(view, 'return sum / to').dblclick({ position: { x: 6, y: 6 } });
  await expect(line(view, 'return sum / to').locator('.atto-branch')).toHaveCount(4);
  await page.keyboard.press('t');
  // the caret in the text selects in the drawing, and opens what is closed
  await view.locator('.cm-line', { hasText: 'return n div 2' }).click();
  await expect(line(view, 'return n div 2')).toBeInViewport();
  await expect(view.getByTestId('atto-details')).toContainText('n');
});

test('an error comes in sight with the lines that caused it, and the details never lie on it', async ({ page, hlg }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const lines = Array.from({ length: 9 }, (_, i) => `  do print(${i})\n`).join('');
  const view = await open(page, hlg, 'meet', `atto core 1\nunit meet\n\nfn area(w, h)\n  return w * h\n\nfn main()\n${lines}  let int wide = 3\n  let float high = 2.5\n  do print(area(wide, high))\n${lines}`);
  await view.getByRole('tree').focus();
  await page.keyboard.press('e');
  const wrong = line(view, 'area(wide, high)');
  await expect(wrong).toContainText('area wants one type for w and h');
  const details = view.getByTestId('atto-details');
  await expect(details).toContainText('for example with to<float>(wide)');
  // where the drawing comes to rest counts, not what is passed on the way
  const place = () => view.locator('.react-flow__viewport').getAttribute('style');
  await expect.poll(async () => { const was = await place(); await page.waitForTimeout(300); return was === (await place()); }).toBe(true);
  for (const text of ['let int wide', 'let float high', 'area(wide, high)']) await expect(line(view, text)).toBeInViewport({ ratio: 0.9 });
  const apart = async (l: Locator) => {
    const [a, b] = [(await l.boundingBox())!, (await details.boundingBox())!];
    return a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;
  };
  await expect.poll(() => apart(wrong)).toBe(true);
  // a click on a line under the place of the details moves it out from there
  await page.keyboard.press('Escape');
  const canvas = (await view.getByTestId('atto-canvas').boundingBox())!;
  const low = await view.locator('[data-kind="line"]').evaluateAll((all, bottom) => all.findLast((e) => e.getBoundingClientRect().bottom < bottom - 20)?.textContent ?? '', canvas.y + canvas.height);
  await line(view, low).click({ position: { x: 6, y: 6 } });
  await expect.poll(() => apart(line(view, low))).toBe(true);
});

test('Ctrl+P finds a function of an open program and shows it there', async ({ page, hlg }) => {
  const view = await open(page, hlg, 'tour', program('tour'));
  await page.keyboard.press('Control+p');
  await page.getByRole('combobox').fill('fact');
  await page.keyboard.press('Enter');
  await expect(row(view, /^function fact/)).toHaveAttribute('aria-selected', 'true');
  await expect(card(view, 'fact')).toBeInViewport();
});

test('zooming in on a function opens it where it is, zooming out closes it, and a click keeps it open', async ({ page, hlg }) => {
  const view = await open(page, hlg, 'tour', program('tour'));
  const at = await middle(card(view, 'total').locator('.atto-title').first());
  await page.mouse.move(at.x, at.y);
  const isOpen = () => row(view, /^function total/).getAttribute('aria-expanded');
  await expect.poll(async () => (await page.mouse.wheel(0, -120), isOpen())).toBe('true');
  await expect(line(view, 'var sum = 0')).toBeVisible();
  // what was under the pointer is still there
  const under = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('.atto-fn')?.textContent ?? '', at);
  expect(under).toContain('total');
  await expect.poll(async () => (await page.mouse.wheel(0, 120), isOpen())).toBe('false');
  await expect.poll(async () => (await page.mouse.wheel(0, -120), isOpen())).toBe('true');
  await line(view, 'var sum = 0').click({ position: { x: 6, y: 6 } });
  await page.mouse.move(at.x, at.y);
  const scale = () => card(view, 'total').evaluate((e) => e.getBoundingClientRect().width / (e as HTMLElement).offsetWidth);
  await expect.poll(async () => (await page.mouse.wheel(0, 120), scale())).toBeLessThan(1);
  expect(await isOpen()).toBe('true');
});

test('a wheel and a drag move the drawing, F shows it whole, and nothing in the file changes', async ({ page, hlg }) => {
  const text = program('mandelbrot');
  const view = await open(page, hlg, 'mandelbrot', text);
  await card(view, 'rounds').dblclick({ position: { x: 200, y: 12 } });
  const wires = view.locator('.atto-wires path.atto-wire');
  await expect(wires.first()).toBeAttached();
  const before = await middle(card(view, 'rounds'));
  const canvas = (await view.getByTestId('atto-canvas').boundingBox())!;
  const from = { x: canvas.x + 200, y: canvas.y + canvas.height - 60 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down({ button: 'middle' });
  await page.mouse.move(from.x - 60, from.y - 90, { steps: 5 });
  await page.mouse.up({ button: 'middle' });
  const after = await middle(card(view, 'rounds'));
  expect(after.y).toBeLessThan(before.y - 60);
  await view.getByRole('tree').focus();
  await page.keyboard.press('f');
  await expect.poll(async () => Math.round((await card(view, 'rounds').boundingBox())!.y)).toBeGreaterThan(canvas.y);
  expect(fs.readFileSync(path.join(hlg.root, 'atto/mandelbrot.atto'), 'utf8')).toBe(text);
});

for (const colorScheme of ['dark', 'light'] as const)
  test(`the names have one colour in the drawing and in the text, ${colorScheme}`, async ({ page, hlg }) => {
    const view = await open(page, hlg, 'tour', program('tour'));
    await page.evaluate((mode) => window.__halugraph!.ui.setState({ themeMode: mode }), colorScheme);
    await card(view, 'total').dblclick({ position: { x: 200, y: 12 } });
    await page.keyboard.press('t');
    const color = (l: Locator) => l.evaluate((e) => getComputedStyle(e).color);
    const drawn = await color(line(view, 'var sum = 0').locator('.atto-w-name', { hasText: 'sum' }).first());
    const written = await color(view.locator('.cm-line', { hasText: 'var sum = 0' }).locator('span', { hasText: /^sum$/ }).first());
    expect(drawn).toBe(written);
  });

test('300 functions: never more than 150 boxes in the page, and panning stays quick', async ({ page, hlg }) => {
  const fns = Array.from({ length: 300 }, (_, i) => `fn g${i}(a, b)\n  var s = a\n  for i in 0 .. b\n    if s < a\n      s += a\n    s += b\n  return ${i ? `g${i - 1}(s, b)` : 's'}\n`);
  const view = await open(page, hlg, 'big', `atto core 1\nunit big\n\n${fns.join('\n')}`);
  // f32 and f64 are types, and no names for functions
  await expect(view.getByRole('button', { name: /^\d+ errors?$/ })).toHaveCount(0);
  const tree = view.getByRole('tree');
  await tree.focus();
  await page.keyboard.press('Home');
  let most = 0;
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Enter');
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Home');
    for (let k = 0; k <= i; k++) await page.keyboard.press('ArrowDown');
    most = Math.max(most, await mounted(view));
  }
  const at = await middle(view.getByTestId('atto-canvas'));
  await page.mouse.move(at.x, at.y);
  for (let i = 0; i < 14; i++) {
    await page.mouse.wheel(0, 200);
    await page.waitForTimeout(20);
    most = Math.max(most, await mounted(view));
  }
  expect(most).toBeGreaterThan(20);
  expect(most).toBeLessThanOrEqual(150);
  expect(await view.locator('.atto-layer .atto-at').count()).toBeLessThanOrEqual(150);
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('fingers: a tap tells, a double tap opens, one pans, two zoom; nobody pans sideways to read', async ({ page, hlg }) => {
    const view = await open(page, hlg, 'errors', program('errors'));
    const finger = await Finger.of(page);
    const main = card(view, 'main');
    const at = await middle(main.locator('.atto-title').first());
    await page.touchscreen.tap(at.x - 60, at.y);
    await expect(page.getByRole('dialog', { name: 'Selected' })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole('dialog', { name: 'Selected' })).toHaveCount(0);
    await page.touchscreen.tap(at.x - 60, at.y);
    await page.touchscreen.tap(at.x - 60, at.y);
    await expect(row(view, /^function main/)).toHaveAttribute('aria-expanded', 'true');
    await expect(line(view, 'let b = n * f')).toBeAttached();
    const canvas = (await view.getByTestId('atto-canvas').boundingBox())!;
    for (const b of await view.locator('.atto-fn, .atto-at[data-kind]').all()) {
      const r = await b.boundingBox();
      if (r) expect(r.x >= canvas.x - 1 && r.x + r.width <= canvas.x + canvas.width + 1).toBe(true);
    }
    const before = (await main.boundingBox())!;
    await finger.drag({ x: 200, y: 500 }, { x: 0, y: -120 });
    expect((await main.boundingBox())!.y).toBeLessThan(before.y - 60);
    await finger.pinch({ x: 200, y: 400 }, 80, 200);
    await expect.poll(async () => (await main.boundingBox())!.width).toBeGreaterThan(before.width * 1.3);
  });
});
