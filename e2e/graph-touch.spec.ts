/**
 * The graph by touch (spec §7.3) with real touch input on a tablet: pan, tap, drag, long press, wiring by two taps, and
 * the sheets. Touches: finger.ts.
 */
import type { Locator, Page } from '@playwright/test';
import { Finger, type Pt } from './finger';
import { expect, test, type HlgProject } from './fixtures';

test.use({ viewport: { width: 1366, height: 1024 }, hasTouch: true, isMobile: true });

const node = (id: string, type: string, x: number, y: number, inputs: string[], outputs: string[]) =>
  [`  - id: ${id}`, `    type: ${type}`, `    action: What ${id} does`, `    position: { x: ${x}, y: ${y} }`, ...ports('inputs', inputs), ...ports('outputs', outputs)].join('\n');
const ports = (side: string, list: string[]) =>
  list.length ? [`    ${side}:`, ...list.flatMap((p) => [`      - name: ${p.split('>')[0]}`, `        connection: "${p.split('>')[1] ?? ''}"`])] : [`    ${side}: []`];

const GRAPH = `description: by touch
nodes:
${node('knob', 'ui/slider', 0, 0, ['min', 'max'], ['value', 'element>app.content'])}
${node('app', 'output', 330, 0, ['content>knob.element', 'title'], [])}
${node('beat', 'ui/button', 0, 230, ['label'], ['element', 'clicked'])}
`;

async function open(page: Page, hlg: HlgProject): Promise<Locator> {
  await hlg.api.put('/api/graph?name=touch', { text: GRAPH });
  await page.goto(hlg.url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('touch'));
  const canvas = page.locator('[data-tour="graph:touch"] [data-testid="graph-canvas"]');
  await expect(canvas.locator('.react-flow__edge')).toHaveCount(1);
  await expect(canvas).not.toHaveAttribute('data-framing');
  await page.waitForTimeout(150);
  return canvas;
}

const nodeOf = (canvas: Locator, id: string) => canvas.locator(`.react-flow__node[data-id="${id}"]`);
const header = async (canvas: Locator, id: string): Promise<Pt> => {
  const b = (await nodeOf(canvas, id).locator('.hlg-node__header').boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};
const position = (page: Page, id: string) => page.evaluate((n) => window.__halugraph!.store.getState().graphs.touch.doc.nodes.find((x) => x.id === n)?.position, id);
const selection = (page: Page) => page.evaluate(() => window.__halugraph!.store.getState().selection);
const steps = (page: Page) => page.evaluate(() => window.__halugraph!.store.getState().graphs.touch.past.length);
const links = (page: Page) => page.evaluate(() => window.__halugraph!.store.getState().graphs.touch.doc.nodes.flatMap((n) => n.outputs.flatMap((p) => p.connection.map((c) => `${n.id}.${p.name}>${c}`))).sort());
const emptySpot = async (canvas: Locator): Promise<Pt> => {
  const b = (await canvas.boundingBox())!;
  return { x: b.x + 100, y: b.y + b.height - 40 }; // beside the zoom buttons and the minimap
};

test('one finger pans, also from a node; a tap selects; only the selected node can be dragged, in one undo step', async ({ page, hlg }) => {
  const canvas = await open(page, hlg);
  const finger = await Finger.of(page);

  const before = await header(canvas, 'knob');
  await finger.drag(before, { x: 60, y: 80 });
  const after = await header(canvas, 'knob');
  expect(after.x - before.x).toBeGreaterThan(30);
  expect(after.y - before.y).toBeGreaterThan(50);
  expect(await position(page, 'knob')).toEqual({ x: 0, y: 0 });
  expect(await steps(page)).toBe(0);

  await page.touchscreen.tap(after.x, after.y);
  expect((await selection(page)).nodes).toEqual(['knob']);
  await finger.drag(after, { x: 50, y: 60 });
  const moved = (await position(page, 'knob'))!;
  expect(moved.x).toBeGreaterThan(30);
  expect(moved.y).toBeGreaterThan(30);
  expect(await steps(page)).toBe(1);

  const spot = await emptySpot(canvas);
  await page.touchscreen.tap(spot.x, spot.y);
  expect((await selection(page)).nodes).toEqual([]);
});

test('two fingers zoom', async ({ page, hlg }) => {
  const canvas = await open(page, hlg);
  const finger = await Finger.of(page);
  const width = async () => (await nodeOf(canvas, 'beat').boundingBox())!.width;
  const before = await width();
  await finger.pinch(await emptySpot(canvas).then((p) => ({ x: p.x + 60, y: p.y - 40 })), 80, 160);
  expect(await width()).toBeGreaterThan(before * 1.3);
});

test('a tap near a wire selects it; a finger that starts on one pans', async ({ page, hlg }) => {
  const canvas = await open(page, hlg);
  const finger = await Finger.of(page);
  const middle = () =>
    canvas.locator('.react-flow__edge-path').evaluate((el) => {
      const path = el as unknown as SVGPathElement;
      const p = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM()!);
      return { x: p.x, y: p.y };
    });
  const at = await middle();
  await finger.drag(at, { x: 0, y: 70 });
  const moved = await middle();
  expect(moved.y - at.y).toBeGreaterThan(40);
  await page.touchscreen.tap(moved.x, moved.y + 10);
  expect((await selection(page)).edges).toHaveLength(1);
  await page.getByRole('button', { name: 'Delete wire' }).tap();
  expect(await links(page)).toEqual([]);
});

test('a port is a tap target on the selected node only, and two taps make a wire', async ({ page, hlg }) => {
  const canvas = await open(page, hlg);
  // beside the port, on its name
  const name = nodeOf(canvas, 'beat').locator('.hlg-port--out .hlg-port__name', { hasText: 'clicked' });
  await name.tap();
  expect((await selection(page)).nodes).toEqual(['beat']);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const b = (await name.boundingBox())!;
  await page.touchscreen.tap(b.x + b.width - 2, b.y + b.height / 2);
  const sheet = page.getByRole('dialog', { name: 'Connect' });
  await expect(sheet.getByRole('group', { name: 'Outputs' }).getByRole('button', { name: 'clicked' })).toHaveAttribute('aria-pressed', 'true');
  await sheet.getByRole('group', { name: 'knob' }).getByRole('button', { name: 'min' }).tap();
  expect(await links(page)).toEqual(['beat.clicked>knob.min', 'knob.element>app.content']);
  await sheet.getByRole('button', { name: 'Done' }).tap();
  await expect(sheet).toHaveCount(0);
  expect(await steps(page)).toBe(1);
});

test('a wire can also be pulled from a port of the selected node to another node', async ({ page, hlg }) => {
  const canvas = await open(page, hlg);
  const finger = await Finger.of(page);
  await nodeOf(canvas, 'beat').locator('.hlg-node__header').tap();
  const from = (await nodeOf(canvas, 'beat').locator('[data-handleid="out:0"]').boundingBox())!;
  const to = (await nodeOf(canvas, 'app').locator('[data-handleid="in:1"]').boundingBox())!;
  const a = { x: from.x + from.width / 2, y: from.y + from.height / 2 };
  await finger.drag(a, { x: to.x + to.width / 2 - a.x + 8, y: to.y + to.height / 2 - a.y + 3 });
  expect(await links(page)).toContain('beat.element>app.title');
});

test('a long press opens the menu of what is under the finger', async ({ page, hlg }) => {
  const canvas = await open(page, hlg);
  const finger = await Finger.of(page);
  await nodeOf(canvas, 'knob').locator('.hlg-node__header').tap();
  await finger.hold(await header(canvas, 'beat'));
  const menu = page.getByRole('menu', { name: 'Node beat' });
  await expect(menu).toBeVisible();
  for (const item of await menu.getByRole('menuitem').all()) expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(44);
});

test('Add in a sheet: a tap adds the node; Back closes a sheet and stays on the page', async ({ page, hlg }) => {
  const canvas = await open(page, hlg);
  // the simple view has the graph and no Library
  await page.evaluate(() => window.__halugraph!.view.getState().setView('simple'));
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('touch'));
  await expect(canvas).toBeVisible();
  const spot = await emptySpot(canvas);
  await page.touchscreen.tap(spot.x, spot.y);
  const add = page.getByRole('toolbar', { name: 'Graph actions' }).getByRole('button', { name: 'Add node' });
  await add.tap();
  const sheet = page.getByRole('dialog', { name: 'Library' });
  await sheet.locator('input').fill('button');
  const url = page.url();
  await page.goBack();
  await expect(sheet).toHaveCount(0);
  expect(page.url()).toBe(url);
  await add.tap();
  await sheet.locator('[data-type="ui/button"]').first().tap();
  await expect(sheet).toHaveCount(0);
  expect((await selection(page)).nodes).toHaveLength(1);
  expect(await steps(page)).toBe(1);
});
