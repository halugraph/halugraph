/**
 * Graph editor end-to-end (spec §7.3) with a real mouse: open, quick-add, library drop, wiring,
 * re-assigning / deleting wires, context menu, Delete, undo/redo, inline action edit, save → commit.
 */
import type { Locator, Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

// ---- helpers ----------------------------------------------------------------------------------

const GRAPH = `description: e2e graph
nodes:
  - id: s1
    type: ui/slider
    action: First slider
    position: { x: 40, y: 40 }
    inputs:
      - name: min
        connection: ""
      - name: max
        connection: ""
      - name: value
        connection: ""
    outputs:
      - name: value
        connection: ""
      - name: element
        connection: app.content
  - id: s2
    type: ui/slider
    action: Second slider
    position: { x: 40, y: 300 }
    inputs:
      - name: min
        connection: ""
      - name: max
        connection: ""
      - name: value
        connection: ""
    outputs:
      - name: value
        connection: ""
      - name: element
        connection: app.content
  - id: dac
    type: audio/dac
    action: ""
    position: { x: 460, y: 380 }
    inputs:
      - name: left
        connection: ""
      - name: right
        connection: ""
      - name: volume
        connection: ""
    outputs: []
  - id: app
    type: output
    action: Two sliders
    position: { x: 460, y: 40 }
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

async function openGraph(page: Page, hlg: HlgProject, name: string, yaml?: string): Promise<Locator> {
  if (yaml) await hlg.api.put(`/api/graph?name=${encodeURIComponent(name)}`, { text: yaml });
  await page.goto(hlg.url);
  if (await page.getByRole('heading', { name: /UI not built/ }).count()) {
    throw new Error(`the test server found no UI build — server output:\n${hlg.output().slice(-2000)}`);
  }
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate((n) => window.__halugraph!.workbench.openGraph(n), name);
  const canvas = page.locator(`[data-tour="graph:${name}"] [data-testid="graph-canvas"]`);
  await expect(canvas.locator('.react-flow__node').first()).toBeVisible();
  // wait until xyflow measured the nodes: edges render once the handles are known
  if (yaml?.includes('connection: app.')) await expect(canvas.locator('.react-flow__edge').first()).toBeAttached();
  await page.waitForTimeout(150);
  return canvas;
}

function docOf(page: Page, name: string) {
  return page.evaluate((n) => window.__halugraph!.store.getState().graphs[n]?.doc ?? null, name);
}

async function edgeIds(page: Page, name: string): Promise<string[]> {
  const doc = await docOf(page, name);
  const ids: string[] = [];
  for (const node of doc?.nodes ?? []) {
    node.outputs.forEach((p, i) => {
      for (const link of p.connection) {
        const [peer, port] = [link.slice(0, link.indexOf('.')), link.slice(link.indexOf('.') + 1)];
        const target = doc!.nodes.find((n) => n.id === peer);
        const ti = target ? target.inputs.findIndex((q) => q.name === port) : -1;
        ids.push(`${node.id}.${i}->${peer}.${ti}`);
      }
    });
  }
  return ids.sort();
}

function handle(canvas: Locator, node: string, id: string): Locator {
  return canvas.locator(`.react-flow__node[data-id="${node}"] .react-flow__handle[data-handleid="${id}"]`);
}

/** A point on a wire end's reconnect anchor, on the side away from the port. */
async function wireEnd(canvas: Locator, edgeId: string, end: 'source' | 'target'): Promise<{ x: number; y: number }> {
  const anchor = canvas.locator(`.react-flow__edge[data-id="${edgeId}"] .react-flow__edgeupdater-${end}`);
  await anchor.waitFor({ state: 'attached' });
  const b = (await anchor.boundingBox())!;
  return end === 'target' ? { x: b.x + 3, y: b.y + b.height / 2 } : { x: b.x + b.width - 3, y: b.y + b.height / 2 };
}

async function center(l: Locator): Promise<{ x: number; y: number }> {
  await l.waitFor({ state: 'visible' });
  const b = await l.boundingBox();
  if (!b) throw new Error('element not visible');
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

/** A screen point over the empty pane (not over a node / edge / panel). */
async function emptySpot(page: Page, canvas: Locator, prefer: 'right' | 'bottom' | 'any' = 'any'): Promise<{ x: number; y: number }> {
  const b = (await canvas.boundingBox())!;
  const spot = await page.evaluate(
    ({ b, prefer }) => {
      const xs = Array.from({ length: 14 }, (_, i) => b.x + 40 + ((b.width - 80) * i) / 13);
      const ys = Array.from({ length: 10 }, (_, i) => b.y + 40 + ((b.height - 80) * i) / 9);
      if (prefer === 'right') xs.reverse();
      if (prefer === 'bottom') ys.reverse();
      for (const y of ys)
        for (const x of xs) {
          const ok = [
            [0, 0],
            [30, 0],
            [-30, 0],
            [0, 30],
            [0, -30],
          ].every(([dx, dy]) => document.elementFromPoint(x + dx, y + dy)?.classList.contains('react-flow__pane'));
          if (ok) return { x, y };
        }
      return null;
    },
    { b, prefer },
  );
  if (!spot) throw new Error('no empty spot on the canvas');
  return spot;
}

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }, opts: { button?: 'left' | 'right' | 'middle'; steps?: number } = {}) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down({ button: opts.button ?? 'left' });
  await page.mouse.move(from.x + 8, from.y + 8, { steps: 3 });
  await page.mouse.move(to.x, to.y, { steps: opts.steps ?? 12 });
  await page.mouse.up({ button: opts.button ?? 'left' });
}

// ---- tests ------------------------------------------------------------------------------------

test('opens the main graph: nodes, toolbar, dirty dot, compile button', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg, 'main');
  await expect(canvas.locator('.react-flow__node[data-id="app"]')).toContainText('App');
  await expect(canvas.locator('.react-flow__node[data-id="start"]')).toContainText('Start here');
  const toolbar = page.getByRole('toolbar', { name: 'Graph main' });
  await expect(toolbar).toBeVisible();
  await expect(toolbar.getByTestId('graph-dirty')).toHaveAttribute('data-dirty', 'false');
  await expect(toolbar.getByTestId('compile-graph')).toBeEnabled();
  await expect(toolbar.getByRole('button', { name: 'Undo' })).toBeDisabled();
  await expect(canvas).toBeFocused();
});

test('double-click on the empty canvas → quick-add creates the node there, selected', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg, 'e2e', GRAPH);
  const spot = await emptySpot(page, canvas, 'right');
  await page.mouse.dblclick(spot.x, spot.y);
  const quick = page.getByTestId('quick-add');
  await expect(quick).toBeVisible();
  await page.keyboard.type('ui/button');
  await expect(quick.getByRole('option').first()).toHaveAttribute('data-type', 'ui/button');
  await page.keyboard.press('Enter');
  await expect(quick).toBeHidden();
  const node = canvas.locator('.react-flow__node[data-id="button1"]');
  await expect(node).toBeVisible();
  const nb = (await node.boundingBox())!;
  // created at the pointer (the header sits under it)
  expect(Math.abs(nb.x - spot.x)).toBeLessThan(80);
  expect(Math.abs(nb.y - spot.y)).toBeLessThan(80);
  const sel = await page.evaluate(() => window.__halugraph!.store.getState().selection);
  expect(sel).toMatchObject({ graph: 'e2e', nodes: ['button1'] });
  await expect(page.getByRole('toolbar', { name: 'Graph e2e' }).getByTestId('graph-dirty')).toHaveAttribute('data-dirty', 'true');
});

test('a node type dropped from the Library is created at the drop point', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg, 'e2e', GRAPH);
  const spot = await emptySpot(page, canvas, 'bottom');
  await page.evaluate(
    ({ x, y }) => {
      const dt = new DataTransfer();
      dt.setData('application/x-halugraph-node-type', 'ui/label');
      const target = document.elementFromPoint(x, y)!;
      for (const type of ['dragenter', 'dragover']) {
        target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: dt }));
      }
      (window as unknown as { __hlgDrop: () => void }).__hlgDrop = () =>
        target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: dt }));
    },
    spot,
  );
  // while dragging over it, the canvas shows it is a drop target
  await expect(canvas.getByText('Drop to add it here')).toBeVisible();
  await expect(canvas).toHaveAttribute('data-drop-target', 'true');
  await page.evaluate(() => (window as unknown as { __hlgDrop: () => void }).__hlgDrop());
  await expect(canvas.getByText('Drop to add it here')).toBeHidden();
  const node = canvas.locator('.react-flow__node[data-id="label1"]');
  await expect(node).toBeVisible();
  const nb = (await node.boundingBox())!;
  expect(Math.abs(nb.x - spot.x)).toBeLessThan(60);
  expect(Math.abs(nb.y - spot.y)).toBeLessThan(60);
});

test('dragging from an output to an input (and input → output) connects them', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg, 'e2e', GRAPH);
  await drag(page, await center(handle(canvas, 's1', 'out:0')), await center(handle(canvas, 'dac', 'in:0')));
  await expect.poll(() => edgeIds(page, 'e2e')).toContain('s1.0->dac.0');
  // the other direction: from an input to an output
  await drag(page, await center(handle(canvas, 'dac', 'in:1')), await center(handle(canvas, 's2', 'out:0')));
  await expect.poll(() => edgeIds(page, 'e2e')).toContain('s2.0->dac.1');
  await expect(canvas.locator('.react-flow__edge[data-id="s1.0->dac.0"]')).toBeAttached();
  // an invalid drop (output → output) adds nothing
  const before = await edgeIds(page, 'e2e');
  await drag(page, await center(handle(canvas, 's1', 'out:0')), await center(handle(canvas, 's2', 'out:0')));
  expect(await edgeIds(page, 'e2e')).toEqual(before);
});

test('a wire dropped on the empty canvas opens quick-add and auto-wires the new node', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg, 'e2e', GRAPH);
  const spot = await emptySpot(page, canvas, 'right');
  await drag(page, await center(handle(canvas, 's1', 'out:0')), spot);
  const quick = page.getByTestId('quick-add');
  await expect(quick).toBeVisible();
  // the dropped wire stays visible (dashed) from its port to the popup while the artist picks
  const pending = canvas.getByTestId('ghost-wires');
  await expect(pending).toBeVisible();
  await expect(pending.locator('path')).toHaveCount(1);
  const from = await center(handle(canvas, 's1', 'out:0'));
  const d = (await pending.locator('path').getAttribute('d'))!;
  const box = (await canvas.boundingBox())!;
  const [mx, my] = /^M ([-\d.]+) ([-\d.]+)/.exec(d)!.slice(1).map(Number);
  expect(Math.abs(mx + box.x - from.x)).toBeLessThan(3);
  expect(Math.abs(my + box.y - from.y)).toBeLessThan(3);
  await page.keyboard.type('audio/dac');
  await page.keyboard.press('Enter');
  await expect(canvas.locator('.react-flow__node[data-id="dac1"]')).toBeVisible();
  await expect.poll(() => edgeIds(page, 'e2e')).toContain('s1.0->dac1.0');
  await expect(pending).toHaveCount(0);
  // Esc cancels the pending wire too
  await drag(page, await center(handle(canvas, 's2', 'out:0')), await emptySpot(page, canvas, 'bottom'));
  await expect(quick).toBeVisible();
  await expect(pending).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(quick).toBeHidden();
  await expect(pending).toHaveCount(0);
});

test('a wire dragged out of an INPUT opens quick-add to the left of the drop, keeping its port in view; the new output is wired', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg, 'e2e', GRAPH);
  const port = await center(handle(canvas, 'dac', 'in:1'));
  const drop = { x: port.x - 140, y: port.y + 40 };
  await drag(page, port, drop);
  const quick = page.getByTestId('quick-add');
  await expect(quick).toBeVisible();
  const box = (await quick.boundingBox())!;
  expect(box.x + box.width).toBeLessThanOrEqual(drop.x + 2); // opens leftwards…
  expect(box.x + box.width).toBeLessThan(port.x); // …so the port the wire comes from stays visible
  await page.keyboard.type('audio/noise');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await docOf(page, 'e2e'))!.nodes.find((n) => n.id === 'dac')!.inputs[1].connection).toEqual(['noise1.signal']);
  const noise = (await docOf(page, 'e2e'))!.nodes.find((n) => n.id === 'noise1')!;
  expect(noise.position!.x).toBeLessThan(460); // placed left of the dac
});

test('dragging a wire end re-assigns it; dropping it on the empty canvas deletes it', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg, 'e2e', GRAPH);
  // Both wires end on app.content; grabbing the end on its reconnect anchor (just outside the port)
  // takes the topmost one.
  await drag(page, await wireEnd(canvas, 's2.1->app.0', 'target'), await center(handle(canvas, 'app', 'in:1')));
  let ids: string[] = [];
  await expect
    .poll(async () => {
      ids = await edgeIds(page, 'e2e');
      return ids.filter((id) => id.endsWith('->app.1')).length;
    })
    .toBe(1);
  const moved = ids.find((id) => id.endsWith('->app.1'))!;
  const stayed = ids.find((id) => id.endsWith('->app.0'))!;
  expect(moved.split('.')[0]).not.toBe(stayed.split('.')[0]);
  // drop the end of the other wire into nowhere → deleted
  const spot = await emptySpot(page, canvas, 'bottom');
  await drag(page, await wireEnd(canvas, stayed, 'target'), spot);
  await expect.poll(() => edgeIds(page, 'e2e')).toEqual([moved]);
  // the source end of the remaining wire can be moved to another output
  await drag(page, await wireEnd(canvas, moved, 'source'), await center(handle(canvas, 's2', 'out:0')));
  await expect.poll(() => edgeIds(page, 'e2e')).toEqual(['s2.0->app.1']);
});

test('context menu Delete, Delete key, undo and redo', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg, 'e2e', GRAPH);
  const s2 = canvas.locator('.react-flow__node[data-id="s2"]');
  const b = (await s2.boundingBox())!;
  await page.mouse.click(b.x + 60, b.y + 14, { button: 'right' });
  const menu = page.getByRole('menu', { name: 'Node s2' });
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: /^Delete/ }).click();
  await expect(s2).toHaveCount(0);
  await expect(menu).toBeHidden();
  // Delete key on a selected node
  const s1 = canvas.locator('.react-flow__node[data-id="s1"]');
  const b1 = (await s1.locator('.hlg-node__header').boundingBox())!;
  await page.mouse.click(b1.x + b1.width / 2, b1.y + b1.height / 2);
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual(['s1']);
  await page.keyboard.press('Delete');
  await expect(s1).toHaveCount(0);
  const undo = page.getByRole('toolbar', { name: 'Graph e2e' }).getByRole('button', { name: 'Undo' });
  await expect(undo).toBeEnabled();
  await page.keyboard.press('Control+z');
  await expect(s1).toHaveCount(1);
  await page.keyboard.press('Control+z');
  await expect(s2).toHaveCount(1);
  await expect.poll(() => edgeIds(page, 'e2e')).toEqual(['s1.1->app.0', 's2.1->app.0']);
  await page.keyboard.press('Control+Shift+z');
  await expect(s2).toHaveCount(0);
  await page.keyboard.press('Control+y');
  await expect(s1).toHaveCount(0);
});

test('dragging a node moves it as ONE undo step', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg, 'e2e', GRAPH);
  const node = canvas.locator('.react-flow__node[data-id="dac"]');
  const start = await center(node.locator('.hlg-node__header'));
  await drag(page, start, { x: start.x + 150, y: start.y + 60 }, { steps: 20 });
  const moved = (await docOf(page, 'e2e'))!.nodes.find((n) => n.id === 'dac')!.position!;
  expect(moved.x).toBeGreaterThan(460 + 40);
  const past = await page.evaluate(() => window.__halugraph!.store.getState().graphs.e2e.past.length);
  expect(past).toBe(1);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await docOf(page, 'e2e'))!.nodes.find((n) => n.id === 'dac')!.position).toEqual({ x: 460, y: 380 });
});

test('a drag that rests mid-way is still ONE undo step; the next drag is another', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg, 'e2e', GRAPH);
  const node = canvas.locator('.react-flow__node[data-id="dac"]');
  const start = await center(node.locator('.hlg-node__header'));
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(start.x + 60, start.y + 20, { steps: 8 });
  await page.waitForTimeout(900); // the artist holds the node for a moment (longer than the undo coalesce window)
  await page.mouse.move(start.x + 140, start.y + 50, { steps: 8 });
  await page.mouse.up();
  const past = () => page.evaluate(() => window.__halugraph!.store.getState().graphs.e2e.past.length);
  expect(await past()).toBe(1);
  const afterFirst = (await docOf(page, 'e2e'))!.nodes.find((n) => n.id === 'dac')!.position!;
  // a second drag right away is its own step
  const again = await center(node.locator('.hlg-node__header'));
  await drag(page, again, { x: again.x + 40, y: again.y + 40 });
  expect(await past()).toBe(2);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await docOf(page, 'e2e'))!.nodes.find((n) => n.id === 'dac')!.position).toEqual(afterFirst);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await docOf(page, 'e2e'))!.nodes.find((n) => n.id === 'dac')!.position).toEqual({ x: 460, y: 380 });
});

test('resizing a comment is ONE undo step, pauses included', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg, 'e2e', GRAPH);
  await page.evaluate(() =>
    window.__halugraph!.store.getState().updateGraph('e2e', (g) => ({
      ...g,
      nodes: [...g.nodes, { id: 'note', type: 'comment', action: 'A note', position: { x: 760, y: 60 }, size: { width: 220, height: 120 }, inputs: [], outputs: [] }],
    })),
  );
  const note = canvas.locator('.react-flow__node[data-id="note"]');
  await canvas.focus();
  await page.keyboard.press('f'); // fit the view so the note is on screen
  await expect.poll(async () => { const b = await note.boundingBox(); const c = (await canvas.boundingBox())!; return !!b && b.x + b.width + 60 < c.x + c.width; }).toBe(true);
  await page.waitForTimeout(300); // let the fit animation finish
  await note.locator('.hlg-comment').click();
  const corner = note.locator('.hlg-resize-handle.bottom.right');
  const c = await center(corner);
  const past0 = await page.evaluate(() => window.__halugraph!.store.getState().graphs.e2e.past.length);
  await page.mouse.move(c.x, c.y);
  await page.mouse.down();
  await page.mouse.move(c.x + 40, c.y + 20, { steps: 6 });
  await page.waitForTimeout(900);
  await page.mouse.move(c.x + 90, c.y + 60, { steps: 6 });
  await page.mouse.up();
  await expect.poll(async () => (await docOf(page, 'e2e'))!.nodes.find((n) => n.id === 'note')!.size!.width).toBeGreaterThan(280);
  expect(await page.evaluate(() => window.__halugraph!.store.getState().graphs.e2e.past.length)).toBe(past0 + 1);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await docOf(page, 'e2e'))!.nodes.find((n) => n.id === 'note')!.size).toEqual({ width: 220, height: 120 });
});

test('a mouse click on a toolbar tool gives the keyboard back to the canvas', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg, 'e2e', GRAPH);
  const header = canvas.locator('.react-flow__node[data-id="dac"] .hlg-node__header');
  await header.click();
  await page.getByRole('toolbar', { name: 'Graph e2e' }).getByRole('button', { name: 'Fit view', exact: true }).click();
  await expect(canvas).toBeFocused();
  await page.keyboard.press('Delete');
  await expect(canvas.locator('.react-flow__node[data-id="dac"]')).toHaveCount(0);
  await page.getByRole('toolbar', { name: 'Graph e2e' }).getByRole('button', { name: 'Undo' }).click();
  await expect(canvas.locator('.react-flow__node[data-id="dac"]')).toHaveCount(1);
  await expect(canvas).toBeFocused();
});

test('double-click a node body edits its action inline (Ctrl+Enter commits, Esc cancels)', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg, 'e2e', GRAPH);
  const dac = canvas.locator('.react-flow__node[data-id="dac"]');
  await expect(dac).toContainText('Describe what this node should do…');
  await dac.locator('.hlg-node__action').dblclick();
  const editor = dac.getByRole('textbox', { name: 'Action of dac' });
  await expect(editor).toBeFocused();
  await page.keyboard.type('Play the mix on the speakers');
  await page.keyboard.press('Control+Enter');
  await expect(editor).toBeHidden();
  await expect(dac).toContainText('Play the mix on the speakers');
  await expect(canvas).toBeFocused();
  expect(await page.evaluate(() => window.__halugraph!.store.getState().graphs.e2e.past.length)).toBe(1);
  // Esc restores the previous text
  await dac.locator('.hlg-node__action').dblclick();
  await page.keyboard.type(' — changed my mind');
  await page.keyboard.press('Escape');
  await expect(dac).toContainText('Play the mix on the speakers');
  await expect(dac).not.toContainText('changed my mind');
});

test('Ctrl+S saves the edit as a git commit', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg, 'e2e', GRAPH);
  const before = (await hlg.api.get('/api/history')).commits.length;
  await page.keyboard.press('Space');
  await expect(page.getByTestId('quick-add')).toBeVisible();
  await page.keyboard.type('ui/knob');
  await page.keyboard.press('Enter');
  await expect(canvas.locator('.react-flow__node[data-id="knob1"]')).toBeVisible();
  await page.keyboard.press('Control+s');
  await expect(page.getByText(/Saved — commit/)).toBeVisible();
  await expect(page.getByRole('toolbar', { name: 'Graph e2e' }).getByTestId('graph-dirty')).toHaveAttribute('data-dirty', 'false');
  const history = await hlg.api.get('/api/history');
  expect(history.commits.length).toBe(before + 1);
  expect(history.commits[0].message).toMatch(/e2e/);
  const onDisk = await hlg.api.get('/api/graph?name=e2e');
  expect(onDisk.graph.nodes.map((n: { id: string }) => n.id)).toContain('knob1');
});

test('Ctrl+S while typing in the Source view saves the edited YAML (pending text is applied first)', async ({ page, hlg }) => {
  await openGraph(page, hlg, 'e2e', GRAPH);
  await page.getByRole('toolbar', { name: 'Graph e2e' }).getByRole('button', { name: 'Source (YAML)' }).click();
  const source = page.locator('[data-tour="graph:e2e"] [data-testid="graph-source"] .cm-content');
  await expect(source).toContainText('description: e2e graph');
  await source.getByText('description: e2e graph').click();
  await page.keyboard.press('End');
  await page.keyboard.type(' from the source view');
  // not applied yet (no blur, no Ctrl+Enter) — Save must still write what is on screen
  expect((await docOf(page, 'e2e'))?.description).toBe('e2e graph');
  await page.keyboard.press('Control+s');
  await expect(page.getByText(/Saved — commit/)).toBeVisible();
  const onDisk = await hlg.api.get('/api/graph?name=e2e');
  expect(onDisk.graph.description).toBe('e2e graph from the source view');
  await expect(page.getByRole('toolbar', { name: 'Graph e2e' }).getByTestId('graph-dirty')).toHaveAttribute('data-dirty', 'false');
});

test('first open of a wide graph: fitted but never below a readable zoom, showing its beginning', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg, 'examples/synth');
  const vp = await canvas.locator('.react-flow__viewport').evaluate((el) => (el as HTMLElement).style.transform);
  const zoom = Number(/scale\(([\d.]+)\)/.exec(vp)?.[1]);
  expect(zoom).toBeGreaterThanOrEqual(0.6);
  // the leftmost node is in view (the start of the signal flow)
  const box = (await canvas.boundingBox())!;
  const lefts = await canvas.locator('.react-flow__node').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().left));
  const leftmost = Math.min(...lefts);
  expect(leftmost).toBeGreaterThanOrEqual(box.x);
  expect(leftmost).toBeLessThan(box.x + box.width / 3);
  // a small graph is still fitted at up to 1:1 (where the canvas between the side columns has the room)
  await page.setViewportSize({ width: 1920, height: 1000 });
  const main = await openGraph(page, hlg, 'main');
  expect(await main.locator('.react-flow__viewport').evaluate((el) => (el as HTMLElement).style.transform)).toMatch(/scale\(1\)/);
});
