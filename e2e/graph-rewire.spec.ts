/**
 * Graph editor mouse gestures (spec §7.3) with a real mouse: bulk rewire (right-drag and
 * Shift+left-drag from a port), pan with middle / right drag, right-click vs right-drag.
 */
import type { Locator, Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

const GRAPH = `description: rewire
nodes:
  - id: s1
    type: ui/slider
    position: { x: 40, y: 40 }
    inputs:
      - name: min
        connection: ""
    outputs:
      - name: value
        connection: ""
      - name: element
        connection: app.content
  - id: s2
    type: ui/slider
    position: { x: 40, y: 260 }
    inputs:
      - name: min
        connection: ""
    outputs:
      - name: value
        connection: ""
      - name: element
        connection: app.content
  - id: panel
    type: ui/panel
    position: { x: 440, y: 330 }
    inputs:
      - name: children
        connection: ""
      - name: title
        connection: ""
    outputs:
      - name: element
        connection: ""
  - id: app
    type: output
    position: { x: 440, y: 40 }
    inputs:
      - name: content
        connection:
          - s1.element
          - s2.element
      - name: title
        connection: ""
      - name: style
        connection: ""
    outputs: []
`;

async function openGraph(page: Page, hlg: HlgProject): Promise<Locator> {
  await hlg.api.put('/api/graph?name=rewire', { text: GRAPH });
  await page.goto(hlg.url);
  if (await page.getByRole('heading', { name: /UI not built/ }).count()) {
    throw new Error(`the test server found no UI build — server output:\n${hlg.output().slice(-2000)}`);
  }
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('rewire'));
  const canvas = page.locator('[data-tour="graph:rewire"] [data-testid="graph-canvas"]');
  await expect(canvas.locator('.react-flow__edge').first()).toBeAttached();
  await page.waitForTimeout(150);
  return canvas;
}

function links(page: Page, node: string, side: 'inputs' | 'outputs', index: number): Promise<string[]> {
  return page.evaluate(
    ({ node, side, index }) => window.__halugraph!.store.getState().graphs.rewire.doc.nodes.find((n) => n.id === node)![side][index].connection,
    { node, side, index },
  );
}

function handle(canvas: Locator, node: string, id: string): Locator {
  return canvas.locator(`.react-flow__node[data-id="${node}"] .react-flow__handle[data-handleid="${id}"]`);
}

async function center(l: Locator): Promise<{ x: number; y: number }> {
  await l.waitFor({ state: 'visible' });
  const b = await l.boundingBox();
  if (!b) throw new Error('not visible');
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

async function emptySpot(page: Page, canvas: Locator): Promise<{ x: number; y: number }> {
  const b = (await canvas.boundingBox())!;
  const spot = await page.evaluate((b) => {
    for (let yi = 9; yi >= 0; yi--)
      for (let xi = 13; xi >= 0; xi--) {
        const x = b.x + 60 + ((b.width - 120) * xi) / 13;
        const y = b.y + 60 + ((b.height - 120) * yi) / 9;
        const clear = [
          [0, 0],
          [40, 0],
          [-40, 0],
          [0, 40],
          [0, -40],
        ].every(([dx, dy]) => document.elementFromPoint(x + dx, y + dy)?.classList.contains('react-flow__pane'));
        if (clear) return { x, y };
      }
    return null;
  }, b);
  if (!spot) throw new Error('no empty spot');
  return spot;
}

function viewportTransform(canvas: Locator): Promise<string> {
  return canvas.locator('.react-flow__viewport').evaluate((el) => (el as HTMLElement).style.transform);
}

async function dragPath(page: Page, from: { x: number; y: number }, to: { x: number; y: number }, button: 'left' | 'right' | 'middle') {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down({ button });
  await page.mouse.move(from.x + 12, from.y + 16, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 12 });
  await page.mouse.up({ button });
}

test('right-drag from a port with 2 wires onto another input moves both', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  const from = await center(handle(canvas, 'app', 'in:0'));
  const to = await center(handle(canvas, 'panel', 'in:0'));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(from.x + 20, from.y + 30, { steps: 5 });
  await page.mouse.move(to.x, to.y, { steps: 12 });
  // ghost wires follow the pointer, one per carried wire
  const ghosts = page.getByTestId('ghost-wires');
  await expect(ghosts).toBeVisible();
  await expect(ghosts.locator('path')).toHaveCount(2);
  await expect(ghosts).toContainText('2 wires');
  await page.mouse.up({ button: 'right' });
  await expect(ghosts).toBeHidden();
  await expect.poll(() => links(page, 'panel', 'inputs', 0)).toEqual(['s1.element', 's2.element']);
  expect(await links(page, 'app', 'inputs', 0)).toEqual([]);
  expect(await links(page, 's1', 'outputs', 1)).toEqual(['panel.children']);
  // no context menu after a right-DRAG
  await expect(page.getByRole('menu')).toHaveCount(0);
  // one undo step
  await page.keyboard.press('Control+z');
  await expect.poll(() => links(page, 'app', 'inputs', 0)).toEqual(['s1.element', 's2.element']);
});

test('Shift+left-drag from a port moves all its wires (outputs too)', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  // input side: app.content → app.title
  await page.keyboard.down('Shift');
  await dragPath(page, await center(handle(canvas, 'app', 'in:0')), await center(handle(canvas, 'app', 'in:1')), 'left');
  await page.keyboard.up('Shift');
  await expect.poll(() => links(page, 'app', 'inputs', 1)).toEqual(['s1.element', 's2.element']);
  expect(await links(page, 'app', 'inputs', 0)).toEqual([]);
  // no new wire was started from the port
  expect(await links(page, 'app', 'inputs', 0)).toEqual([]);
  // output side: s1.element → s1.value
  await page.keyboard.down('Shift');
  await dragPath(page, await center(handle(canvas, 's1', 'out:1')), await center(handle(canvas, 's1', 'out:0')), 'left');
  await page.keyboard.up('Shift');
  await expect.poll(() => links(page, 's1', 'outputs', 0)).toEqual(['app.title']);
  expect(await links(page, 's1', 'outputs', 1)).toEqual([]);
});

test('a bulk drag dropped on the wrong side, on nothing, or cancelled with Esc changes nothing', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  const before = await links(page, 'app', 'inputs', 0);
  // onto an output (wrong side)
  await dragPath(page, await center(handle(canvas, 'app', 'in:0')), await center(handle(canvas, 'panel', 'out:0')), 'right');
  expect(await links(page, 'app', 'inputs', 0)).toEqual(before);
  // onto empty canvas
  await dragPath(page, await center(handle(canvas, 'app', 'in:0')), await emptySpot(page, canvas), 'right');
  expect(await links(page, 'app', 'inputs', 0)).toEqual(before);
  // Esc while dragging
  const from = await center(handle(canvas, 'app', 'in:0'));
  const to = await center(handle(canvas, 'panel', 'in:0'));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down({ button: 'right' });
  await page.mouse.move(to.x, to.y, { steps: 10 });
  await expect(page.getByTestId('ghost-wires')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('ghost-wires')).toBeHidden();
  await page.mouse.up({ button: 'right' });
  expect(await links(page, 'app', 'inputs', 0)).toEqual(before);
  expect(await links(page, 'panel', 'inputs', 0)).toEqual([]);
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test('right-click on a port (no movement) opens the port menu', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  const p = await center(handle(canvas, 'app', 'in:0'));
  await page.mouse.click(p.x, p.y, { button: 'right' });
  const menu = page.getByRole('menu', { name: 'Input port' });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Disconnect 2 wires' })).toBeVisible();
  await menu.getByRole('menuitem', { name: 'Disconnect 2 wires' }).click();
  await expect.poll(() => links(page, 'app', 'inputs', 0)).toEqual([]);
});

test('middle-drag and right-drag on the empty canvas pan; right-drag does not open the menu, right-click does', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  const spot = await emptySpot(page, canvas);
  const t0 = await viewportTransform(canvas);
  await dragPath(page, spot, { x: spot.x - 120, y: spot.y - 80 }, 'middle');
  await expect.poll(() => viewportTransform(canvas)).not.toBe(t0);
  const t1 = await viewportTransform(canvas);
  const spot2 = await emptySpot(page, canvas);
  await dragPath(page, spot2, { x: spot2.x - 100, y: spot2.y + 60 }, 'right');
  await expect.poll(() => viewportTransform(canvas)).not.toBe(t1);
  await page.waitForTimeout(300);
  await expect(page.getByRole('menu')).toHaveCount(0);
  // a plain right-click opens the canvas menu
  const spot3 = await emptySpot(page, canvas);
  await page.mouse.click(spot3.x, spot3.y, { button: 'right' });
  const menu = page.getByRole('menu', { name: 'Graph rewire' });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Add node…' })).toBeVisible();
  // and "Add node…" opens quick-add at that point
  await menu.getByRole('menuitem', { name: 'Add node…' }).click();
  await expect(page.getByTestId('quick-add')).toBeVisible();
  await page.keyboard.press('Escape');
  // the browser's own context menu never shows up over the canvas (prevented)
  const prevented = await canvas.evaluate((el) => {
    const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 });
    el.querySelector('.react-flow__pane')!.dispatchEvent(ev);
    return ev.defaultPrevented;
  });
  expect(prevented).toBe(true);
});

test('a right-drag that starts ON a node or a wire pans too (no menu, nothing changes), like a middle-drag', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  const before = await page.evaluate(() => window.__halugraph!.store.getState().graphs.rewire.doc.nodes.find((n) => n.id === 'panel')!.position);
  const on = await center(canvas.locator('.react-flow__node[data-id="panel"] .hlg-node__header'));
  const box0 = (await canvas.locator('.react-flow__node[data-id="panel"]').boundingBox())!;
  await dragPath(page, on, { x: on.x - 150, y: on.y - 90 }, 'right');
  const box1 = (await canvas.locator('.react-flow__node[data-id="panel"]').boundingBox())!;
  // the view moved with the pointer: the node is on screen where the pointer left it
  expect(box1.x - box0.x).toBeCloseTo(-150, -1);
  expect(box1.y - box0.y).toBeCloseTo(-90, -1);
  await page.waitForTimeout(300); // a (Windows-order) contextmenu event would arrive by now
  await expect(page.getByRole('menu')).toHaveCount(0);
  expect(await page.evaluate(() => window.__halugraph!.store.getState().graphs.rewire.doc.nodes.find((n) => n.id === 'panel')!.position)).toEqual(before);
  expect(await page.evaluate(() => window.__halugraph!.store.getState().graphs.rewire.past.length)).toBe(0);
  // …and so does one that starts on a wire
  const onWire = await page.evaluate(() => {
    const p = document.querySelector<SVGPathElement>('[data-tour="graph:rewire"] .react-flow__edge path.react-flow__edge-path')!;
    const q = p.getPointAtLength(p.getTotalLength() / 2);
    const m = p.getScreenCTM()!;
    return { x: q.x * m.a + m.e, y: q.y * m.d + m.f };
  });
  const t0 = await viewportTransform(canvas);
  await dragPath(page, onWire, { x: onWire.x + 90, y: onWire.y + 50 }, 'right');
  await expect.poll(() => viewportTransform(canvas)).not.toBe(t0);
  await page.waitForTimeout(300);
  await expect(page.getByRole('menu')).toHaveCount(0);
  expect(await page.evaluate(() => window.__halugraph!.store.getState().graphs.rewire.past.length)).toBe(0);
  // a plain right-click on the node still opens its menu
  const on2 = await center(canvas.locator('.react-flow__node[data-id="panel"] .hlg-node__header'));
  await page.mouse.click(on2.x, on2.y, { button: 'right' });
  await expect(page.getByRole('menu', { name: 'Node panel' })).toBeVisible();
});

test('a right-click elsewhere while a menu is open moves the menu there', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  const on = await center(canvas.locator('.react-flow__node[data-id="panel"] .hlg-node__header'));
  await page.mouse.click(on.x, on.y, { button: 'right' });
  await expect(page.getByRole('menu', { name: 'Node panel' })).toBeVisible();
  const spot = await page.evaluate(() => {
    // the menu's (invisible) backdrop covers the canvas now: look underneath it for empty pane
    const pane = document.querySelector('[data-tour="graph:rewire"] .react-flow__pane')!.getBoundingClientRect();
    const menu = document.querySelector('[role="menu"]')!.getBoundingClientRect();
    for (let y = pane.bottom - 40; y > pane.top + 40; y -= 20)
      for (let x = pane.left + 40; x < pane.right - 40; x += 20) {
        if (x > menu.left - 20 && x < menu.right + 20 && y > menu.top - 20 && y < menu.bottom + 20) continue;
        if (document.elementsFromPoint(x, y).find((el) => !el.closest('.MuiModal-root'))?.classList.contains('react-flow__pane')) return { x, y };
      }
    return null;
  });
  expect(spot).not.toBeNull();
  await page.mouse.click(spot!.x, spot!.y, { button: 'right' });
  await expect(page.getByRole('menu', { name: 'Graph rewire' })).toBeVisible();
  await expect(page.getByRole('menu', { name: 'Node panel' })).toHaveCount(0);
  // Esc still closes it and the keyboard is back on the canvas
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(canvas).toBeFocused();
});

test('wheel zooms the canvas', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  const spot = await emptySpot(page, canvas);
  const t0 = await viewportTransform(canvas);
  await page.mouse.move(spot.x, spot.y);
  await page.mouse.wheel(0, -400);
  await expect.poll(() => viewportTransform(canvas)).not.toBe(t0);
  const scale = (t: string) => Number(/scale\(([\d.]+)\)/.exec(t)?.[1]);
  expect(scale(await viewportTransform(canvas))).toBeGreaterThan(scale(t0));
});

/**
 * Zoom out (at most 4 steps) until every node lies `margin` px inside the canvas: a box selection that comes
 * within 40 px of the canvas edge auto-pans the view (xyflow's autoPanOnSelection), and a small canvas (the
 * taller bottom panel) frames the graph that close to the edge.
 */
async function insetNodes(page: Page, canvas: Locator, ids: string[], margin: number): Promise<void> {
  for (let step = 0; ; step++) {
    const c = (await canvas.boundingBox())!;
    const boxes = await Promise.all(ids.map(async (id) => (await canvas.locator(`.react-flow__node[data-id="${id}"]`).boundingBox())!));
    const inside = boxes.every((b) => b.x - c.x >= margin && b.y - c.y >= margin && c.x + c.width - (b.x + b.width) >= margin && c.y + c.height - (b.y + b.height) >= margin);
    if (inside) return;
    if (step === 4) throw new Error(`nodes ${ids.join(', ')} stay within ${margin} px of the canvas edge`);
    const t0 = await viewportTransform(canvas);
    await canvas.locator('.react-flow__controls-zoomout').click();
    await expect.poll(() => viewportTransform(canvas)).not.toBe(t0);
    await page.waitForTimeout(100);
  }
}

test('box select on an empty drag; Shift adds to the selection', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  // the drags below start and end up to 20 px outside a node: keep them clear of the auto-pan edge
  await insetNodes(page, canvas, ['s1', 's2', 'app'], 70);
  const s1 = (await canvas.locator('.react-flow__node[data-id="s1"]').boundingBox())!;
  const s2 = (await canvas.locator('.react-flow__node[data-id="s2"]').boundingBox())!;
  const app = (await canvas.locator('.react-flow__node[data-id="app"]').boundingBox())!;
  // box around s1 only (start left/above of it on the empty pane)
  await dragPath(page, { x: s1.x - 20, y: s1.y - 20 }, { x: s1.x + s1.width + 10, y: s1.y + s1.height + 10 }, 'left');
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual(['s1']);
  // Shift + box around s2 adds it
  await page.keyboard.down('Shift');
  await dragPath(page, { x: s2.x - 20, y: s2.y + s2.height + 20 }, { x: s2.x + s2.width + 10, y: s2.y - 10 }, 'left');
  await page.keyboard.up('Shift');
  await expect.poll(async () => [...(await page.evaluate(() => window.__halugraph!.store.getState().selection.nodes))].sort()).toEqual(['s1', 's2']);
  // a plain box replaces it
  await dragPath(page, { x: app.x + app.width + 20, y: app.y - 20 }, { x: app.x - 10, y: app.y + app.height + 10 }, 'left');
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual(['app']);
});
