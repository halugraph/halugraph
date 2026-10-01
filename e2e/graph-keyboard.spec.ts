/**
 * Graph editor keyboard + clipboard + extract + source view (spec §7.3), end to end.
 */
import type { Locator, Page } from '@playwright/test';
import { COALESCE_WINDOW_MS } from '../src/ui/state/history';
import { expect, test, type HlgProject } from './fixtures';

const GRAPH = `description: keys
nodes:
  - id: s1
    type: ui/slider
    action: Volume
    position: { x: 40, y: 40 }
    inputs:
      - name: min
        connection: ""
    outputs:
      - name: value
        connection: g1.a
      - name: element
        connection: app.content
  - id: g1
    type: audio/gain
    action: Make it louder
    position: { x: 360, y: 60 }
    inputs:
      - name: signal
        connection: ""
      - name: a
        connection: s1.value
    outputs:
      - name: signal
        connection: ""
  - id: app
    type: output
    action: Tiny app
    position: { x: 360, y: 300 }
    inputs:
      - name: content
        connection: s1.element
      - name: title
        connection: ""
    outputs: []
`;

test.use({ permissions: ['clipboard-read', 'clipboard-write'] });

async function openGraph(page: Page, hlg: HlgProject): Promise<Locator> {
  await hlg.api.put('/api/graph?name=keys', { text: GRAPH });
  await page.goto(hlg.url);
  if (await page.getByRole('heading', { name: /UI not built/ }).count()) {
    throw new Error(`the test server found no UI build — server output:\n${hlg.output().slice(-2000)}`);
  }
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('keys'));
  const canvas = page.locator('[data-tour="graph:keys"] [data-testid="graph-canvas"]');
  await expect(canvas.locator('.react-flow__node').first()).toBeVisible();
  await expect(canvas.locator('.react-flow__edge').first()).toBeAttached();
  await page.waitForTimeout(150);
  return canvas;
}

function nodes(page: Page, graph = 'keys') {
  return page.evaluate((g) => window.__halugraph!.store.getState().graphs[g]?.doc.nodes ?? [], graph);
}

async function clickNode(page: Page, canvas: Locator, id: string, modifiers: Array<'Shift'> = []) {
  const header = canvas.locator(`.react-flow__node[data-id="${id}"] .hlg-node__header`);
  await header.waitFor({ state: 'visible' });
  const b = (await header.boundingBox())!;
  for (const m of modifiers) await page.keyboard.down(m);
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  for (const m of modifiers) await page.keyboard.up(m);
}

test('copy / paste at the pointer, the system clipboard holds YAML, paste again offsets', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await clickNode(page, canvas, 's1');
  await clickNode(page, canvas, 'g1', ['Shift']);
  await expect.poll(async () => [...(await page.evaluate(() => window.__halugraph!.store.getState().selection.nodes))].sort()).toEqual(['g1', 's1']);
  await page.keyboard.press('Control+c');
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('halugraphClipboard: 1');
  const text = await page.evaluate(() => navigator.clipboard.readText());
  expect(text).toContain('id: s1');
  expect(text).toContain('id: g1');
  // paste at the pointer
  const b = (await canvas.boundingBox())!;
  await page.mouse.move(b.x + b.width - 300, b.y + b.height - 220);
  await page.keyboard.press('Control+v');
  await expect.poll(async () => (await nodes(page)).map((n) => n.id)).toEqual(['s1', 'g1', 'app', 's2', 'g2']);
  const pasted = (await nodes(page)).filter((n) => n.id === 's2' || n.id === 'g2');
  // the internal wire s1.value → g1.a came along; the external one to app did not
  expect(pasted.find((n) => n.id === 's2')!.outputs[0].connection).toEqual(['g2.a']);
  expect(pasted.find((n) => n.id === 's2')!.outputs[1].connection).toEqual([]);
  expect(await page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual(['s2', 'g2']);
  // paste again without moving: offset, not stacked
  await page.keyboard.press('Control+v');
  await expect.poll(async () => (await nodes(page)).length).toBe(7);
  const all = await nodes(page);
  const p2 = all.find((n) => n.id === 's2')!.position!;
  const p3 = all.find((n) => n.id === 's3')!.position!;
  expect(p3.x - p2.x).toBe(40);
  expect(p3.y - p2.y).toBe(40);
});

test('pasting YAML text from outside (e.g. a graph file) creates its nodes', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await page.evaluate(() => navigator.clipboard.writeText('nodes:\n  - id: knobby\n    type: ui/knob\n    action: From a text editor\n'));
  await canvas.focus();
  await page.keyboard.press('Control+v');
  // pasted nodes get fresh ids (knobby → knobby1)
  await expect(canvas.locator('.react-flow__node[data-id="knobby1"]')).toBeVisible();
  expect((await nodes(page)).find((n) => n.id === 'knobby1')).toMatchObject({ type: 'ui/knob', action: 'From a text editor' });
  // plain text is refused politely
  await page.evaluate(() => navigator.clipboard.writeText('just some words'));
  await page.keyboard.press('Control+v');
  await expect(page.getByText('The clipboard does not contain halugraph nodes.')).toBeVisible();
});

test('Ctrl+X cuts, Ctrl+D duplicates, Ctrl+A selects all, Escape clears', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await clickNode(page, canvas, 'g1');
  await page.keyboard.press('Control+d');
  await expect(canvas.locator('.react-flow__node[data-id="g2"]')).toBeVisible();
  expect(await page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual(['g2']);
  await page.keyboard.press('Control+x');
  await expect(canvas.locator('.react-flow__node[data-id="g2"]')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('id: g2');
  await page.keyboard.press('Control+a');
  await expect.poll(async () => (await page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).length).toBe(3);
  expect((await page.evaluate(() => window.__halugraph!.store.getState().selection.edges)).length).toBe(2);
  await page.keyboard.press('Escape');
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual([]);
});

test('arrows nudge the selection (Shift = 50 px), one undo step per burst', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await clickNode(page, canvas, 'app');
  // A burst = nudges at most COALESCE_WINDOW_MS (500 ms) apart. The three presses come much faster on an
  // idle machine; with every core busy they were once further apart and made two steps — so the steps
  // are checked against the times the store itself gave the edits (recorded in the page, assertions only).
  await page.evaluate(() => {
    const w = window as unknown as { __hlgEdits: (number | null)[] };
    w.__hlgEdits = [];
    window.__halugraph!.store.subscribe((s, prev) => {
      // every change of the graph: the time the store gave it (null = an edit that never merges)
      if (s.graphs.keys?.doc !== prev.graphs.keys?.doc) w.__hlgEdits.push(s.graphs.keys?.lastEdit?.at ?? null);
    });
  });
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Shift+ArrowDown');
  await expect.poll(async () => (await nodes(page)).find((n) => n.id === 'app')!.position).toEqual({ x: 380, y: 350 });
  const recorded = await page.evaluate(() => (window as unknown as { __hlgEdits: (number | null)[] }).__hlgEdits);
  expect(recorded, 'three edits, each one a nudge that can merge with the next').toEqual([expect.any(Number), expect.any(Number), expect.any(Number)]);
  const edits = recorded as number[];
  const pauses = edits.slice(1).filter((at, i) => at - edits[i] > COALESCE_WINDOW_MS).length;
  test.info().annotations.push({ type: 'nudges', description: `edits ${edits.slice(1).map((at, i) => at - edits[i]).join(' / ')} ms apart` });
  expect(await page.evaluate(() => window.__halugraph!.store.getState().graphs.keys.past.length)).toBe(1 + pauses);
});

test('Space opens quick-add at the pointer; F fits the view', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await canvas.focus();
  await page.keyboard.press('Space');
  await expect(page.getByTestId('quick-add')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('quick-add')).toBeHidden();
  await expect(canvas).toBeFocused();
  const t0 = await canvas.locator('.react-flow__viewport').evaluate((el) => (el as HTMLElement).style.transform);
  const b = (await canvas.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.wheel(0, 600);
  await expect.poll(() => canvas.locator('.react-flow__viewport').evaluate((el) => (el as HTMLElement).style.transform)).not.toBe(t0);
  const zoomedOut = await canvas.locator('.react-flow__viewport').evaluate((el) => (el as HTMLElement).style.transform);
  await page.keyboard.press('f');
  await expect.poll(() => canvas.locator('.react-flow__viewport').evaluate((el) => (el as HTMLElement).style.transform)).not.toBe(zoomedOut);
});

test('Ctrl+G extracts the selection into a new subgraph (named in a dialog) and opens it', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await clickNode(page, canvas, 's1');
  await clickNode(page, canvas, 'g1', ['Shift']);
  await page.keyboard.press('Control+g');
  const dialog = page.getByRole('dialog', { name: 'Extract to subgraph' });
  await expect(dialog).toBeVisible();
  const input = dialog.getByRole('textbox');
  await input.fill('parts/volume');
  await dialog.getByRole('button', { name: 'Extract' }).click();
  // the child opens in its own tab
  await expect(page.locator('[data-tour="graph:parts/volume"] [data-testid="graph-canvas"]')).toBeVisible();
  const child = await nodes(page, 'parts/volume');
  expect(child.map((n) => n.type).sort()).toEqual(['audio/gain', 'graph-output', 'ui/slider']);
  const parent = await nodes(page, 'keys');
  const sub = parent.find((n) => n.type === 'subgraph')!;
  expect(sub.graph).toBe('parts/volume');
  expect(parent.map((n) => n.id).sort()).toEqual(['app', sub.id].sort());
  // the parent keeps its wire into the app, now from the subgraph node
  expect(parent.find((n) => n.id === 'app')!.inputs[0].connection).toEqual([`${sub.id}.element`]);
});

test('Source view: edit the YAML, apply with Ctrl+Enter; broken YAML is reported and not applied', async ({ page, hlg }) => {
  await openGraph(page, hlg);
  const toolbar = page.getByRole('toolbar', { name: 'Graph keys' });
  await toolbar.getByRole('button', { name: 'Source (YAML)' }).click();
  const source = page.getByTestId('graph-source');
  await expect(source).toBeVisible();
  const editor = source.locator('.cm-content');
  await expect(editor).toContainText('description: keys');
  // change the description on line 1
  await editor.click();
  await page.keyboard.press('Control+Home');
  await page.keyboard.press('End');
  await page.keyboard.type(' and more');
  await page.keyboard.press('Control+Enter');
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().graphs.keys.doc.description)).toBe('keys and more');
  // one undo step, and the canvas is back after toggling
  expect(await page.evaluate(() => window.__halugraph!.store.getState().graphs.keys.past.length)).toBe(1);
  // break it: a tab indentation is a YAML error
  await page.keyboard.press('Control+End');
  await page.keyboard.type('\nnodes: [');
  await page.keyboard.press('Control+Enter');
  await expect(source.getByRole('alert', { name: 'YAML problems' })).toBeVisible();
  await expect(source).toContainText('Not applied');
  expect(await page.evaluate(() => window.__halugraph!.store.getState().graphs.keys.doc.nodes.length)).toBe(3);
  await source.getByRole('button', { name: 'Discard edits' }).click();
  await expect(source.getByRole('alert')).toHaveCount(0);
  await toolbar.getByRole('button', { name: 'Source (YAML)' }).click();
  await expect(page.locator('[data-tour="graph:keys"] [data-testid="graph-canvas"]')).toBeVisible();
});

test('revealNode centers and selects a node', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await page.evaluate(() => window.__halugraph!.workbench.revealNode('keys', 'g1'));
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual(['g1']);
  await expect(canvas.locator('.react-flow__node[data-id="g1"] .hlg-pulse')).toBeAttached();
  const node = (await canvas.locator('.react-flow__node[data-id="g1"]').boundingBox())!;
  const box = (await canvas.boundingBox())!;
  await expect
    .poll(async () => {
      const n = (await canvas.locator('.react-flow__node[data-id="g1"]').boundingBox())!;
      return Math.abs(n.x + n.width / 2 - (box.x + box.width / 2));
    })
    .toBeLessThan(40);
  expect(node).toBeTruthy();
});

test('undo / redo of a rename (F2 in the Inspector) keep the node selected on the canvas and in the Inspector', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  const insp = page.locator('[data-tour="inspector"]');
  await clickNode(page, canvas, 'g1');
  await expect(insp.getByRole('heading', { name: 'g1' })).toBeVisible();
  await page.keyboard.press('F2');
  const id = insp.getByLabel('Id', { exact: true });
  await expect(id).toBeFocused();
  await page.keyboard.type('booster');
  await page.keyboard.press('Enter');
  await expect(canvas.locator('.react-flow__node[data-id="booster"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(canvas).toBeFocused();
  const selection = () => page.evaluate(() => window.__halugraph!.store.getState().selection.nodes);

  await page.keyboard.press('Control+z');
  await expect(canvas.locator('.react-flow__node[data-id="g1"]')).toBeVisible();
  await expect.poll(selection).toEqual(['g1']);
  await expect(canvas.locator('.react-flow__node[data-id="g1"]')).toHaveClass(/selected/);
  await expect(insp.getByRole('heading', { name: 'g1' })).toBeVisible();

  await page.keyboard.press('Control+Shift+z');
  await expect.poll(selection).toEqual(['booster']);
  await expect(insp.getByRole('heading', { name: 'booster' })).toBeVisible();
  // wires follow the rename both ways
  const wires = await page.evaluate(() => window.__halugraph!.store.getState().graphs.keys.doc.nodes.find((n) => n.id === 's1')!.outputs[0].connection);
  expect(wires).toEqual(['booster.a']);
});
