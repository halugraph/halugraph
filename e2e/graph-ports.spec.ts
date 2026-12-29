/**
 * Custom per-instance ports (spec §7.3 "Custom ports") with a real mouse: the `+` handles (click → name +
 * description editor, Esc cancels), dropping a new wire / a wire end / a bulk rewire on `+`, one undo step
 * each, a subgraph node's `+` mirrored in the called graph, Save → YAML on disk, and "Add to node type
 * defaults" → the node type file. Also: both drag directions (input → output `+`, a wire's source end),
 * Shift+drag, self-loops, right-click / drag / double-click on `+`, the editor above neighbouring nodes,
 * and the agent's resolved graph (`custom: true`).
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

const GRAPH = `description: custom ports
nodes:
  - id: s1
    type: ui/slider
    position: { x: 40, y: 40 }
    inputs:
      - name: min
        connection: ""
    outputs:
      - name: element
        connection: ""
      - name: value
        connection: osc1.frequency
  - id: osc1
    type: audio/oscillator
    position: { x: 460, y: 40 }
    inputs:
      - name: frequency
        connection: s1.value
    outputs:
      - name: signal
        connection: ""
  - id: g1
    type: audio/gain
    position: { x: 460, y: 330 }
    inputs:
      - name: signal
        connection: ""
    outputs:
      - name: signal
        connection: ""
  - id: v1
    type: subgraph
    graph: ports/voice
    position: { x: 40, y: 330 }
    inputs:
      - name: note
        connection: ""
    outputs:
      - name: audio
        connection: ""
`;

const VOICE = `description: a voice
nodes:
  - id: gi
    type: graph-input
    position: { x: 0, y: 0 }
    inputs: []
    outputs:
      - name: note
        connection: ""
  - id: go
    type: graph-output
    position: { x: 400, y: 0 }
    inputs:
      - name: audio
        connection: ""
    outputs: []
`;

type Doc = { description: string; nodes: { id: string; type: string; inputs: Port[]; outputs: Port[] }[] };
type Port = { name: string; connection: string[]; description?: string };

async function openGraph(page: Page, hlg: HlgProject): Promise<Locator> {
  await hlg.api.put('/api/graph?name=ports%2Fvoice', { text: VOICE });
  await hlg.api.put('/api/graph?name=ports', { text: GRAPH });
  await page.goto(hlg.url);
  if (await page.getByRole('heading', { name: /UI not built/ }).count()) throw new Error(`no UI build:\n${hlg.output().slice(-2000)}`);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('ports'));
  const canvas = page.locator('[data-tour="graph:ports"] [data-testid="graph-canvas"]');
  await expect(canvas.locator('.react-flow__edge').first()).toBeAttached();
  await page.waitForTimeout(150);
  return canvas;
}

function doc(page: Page, name = 'ports'): Promise<Doc> {
  return page.evaluate((n) => window.__halugraph!.store.getState().graphs[n].doc as unknown as Doc, name);
}

async function ports(page: Page, node: string, side: 'inputs' | 'outputs', graph = 'ports'): Promise<Port[]> {
  return (await doc(page, graph)).nodes.find((n) => n.id === node)![side];
}

function past(page: Page, name = 'ports'): Promise<number> {
  return page.evaluate((n) => window.__halugraph!.store.getState().graphs[n].past.length, name);
}

function handle(canvas: Locator, node: string, id: string): Locator {
  return canvas.locator(`.react-flow__node[data-id="${node}"] .react-flow__handle[data-handleid="${id}"]`);
}

async function center(l: Locator): Promise<{ x: number; y: number }> {
  await l.waitFor({ state: 'visible' });
  const b = (await l.boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

async function drag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }, button: 'left' | 'right' = 'left') {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down({ button });
  await page.mouse.move(from.x + 10, from.y + 12, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 14 });
  await page.mouse.up({ button });
}

/** A point on a wire end's reconnect anchor, on the side away from the port. */
async function wireEnd(canvas: Locator, edgeId: string, end: 'source' | 'target'): Promise<{ x: number; y: number }> {
  const anchor = canvas.locator(`.react-flow__edge[data-id="${edgeId}"] .react-flow__edgeupdater-${end}`);
  await anchor.waitFor({ state: 'attached' });
  const b = (await anchor.boundingBox())!;
  return end === 'target' ? { x: b.x + 3, y: b.y + b.height / 2 } : { x: b.x + b.width - 3, y: b.y + b.height / 2 };
}

const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

test('click + on both sides: name + description editor, Enter confirms, Esc removes; one undo step; saved to YAML', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  const plusIn = handle(canvas, 'osc1', 'in:+');
  // dimmed until the node is hovered: a faint ring on the canvas, then a solid disc in the node colour
  // (through colours, never `opacity` — see graphStyles.test.ts)
  const look = () => plusIn.evaluate((el) => ({ opacity: getComputedStyle(el).opacity, bg: getComputedStyle(el).backgroundColor, color: getComputedStyle(el).color }));
  const idle = await look();
  expect(idle).toMatchObject({ opacity: '1', bg: 'rgba(0, 0, 0, 0)' });
  await canvas.locator('.react-flow__node[data-id="osc1"]').hover();
  await expect.poll(async () => (await look()).bg).not.toBe('rgba(0, 0, 0, 0)');
  expect((await look()).color).not.toBe(idle.color);

  const at = await center(plusIn);
  await page.mouse.click(at.x, at.y);
  const name = page.getByRole('textbox', { name: 'Port name' });
  await expect(name).toBeFocused();
  await expect(name).toHaveValue('in1');
  await page.keyboard.type('wobble');
  await page.getByRole('textbox', { name: 'Port description' }).click();
  await page.keyboard.type('How much the pitch wobbles');
  await page.keyboard.press('Enter');
  await expect(name).toBeHidden();
  await expect.poll(() => ports(page, 'osc1', 'inputs')).toEqual([
    { name: 'frequency', connection: ['s1.value'] },
    { name: 'wobble', connection: [], description: 'How much the pitch wobbles' },
  ]);
  expect(await past(page)).toBe(1);
  await expect(handle(canvas, 'osc1', 'in:1')).toHaveClass(/hlg-handle--custom/);

  // out:+ then Esc: the port goes away again, no undo step
  await canvas.locator('.react-flow__node[data-id="osc1"]').hover();
  const plusOut = await center(handle(canvas, 'osc1', 'out:+'));
  await page.mouse.click(plusOut.x, plusOut.y);
  await expect(name).toHaveValue('out1');
  await expect.poll(async () => (await ports(page, 'osc1', 'outputs')).length).toBe(2);
  await page.keyboard.press('Escape');
  await expect(name).toBeHidden();
  await expect.poll(async () => (await ports(page, 'osc1', 'outputs')).length).toBe(1);
  expect(await past(page)).toBe(1);

  // undo / redo the whole click gesture as ONE step (keyboard focus is back on the canvas)
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await ports(page, 'osc1', 'inputs')).length).toBe(1);
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect.poll(async () => (await ports(page, 'osc1', 'inputs'))[1]?.name).toBe('wobble');

  await page.keyboard.press(`${mod}+s`);
  await expect.poll(async () => readFile(join(hlg.root, 'graphs', 'ports.yml'), 'utf8')).toContain('How much the pitch wobbles');
  const yaml = await readFile(join(hlg.root, 'graphs', 'ports.yml'), 'utf8');
  expect(yaml).toMatch(/- name: wobble\n\s+connection: ""\n\s+description: How much the pitch wobbles/);
});

test('drag a new wire onto +: the port is named after the peer, described from its type, wired — one undo step', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await drag(page, await center(handle(canvas, 's1', 'out:0')), await center(handle(canvas, 'g1', 'in:+')));
  await expect.poll(() => ports(page, 'g1', 'inputs')).toEqual([
    { name: 'signal', connection: [] },
    { name: 'element', connection: ['s1.element'], description: 'The labelled slider DOM element' },
  ]);
  expect((await ports(page, 's1', 'outputs'))[0].connection).toEqual(['g1.element']);
  expect(await past(page)).toBe(1);
  // the new port pulses, its node is selected, and F2 edits it
  await expect(handle(canvas, 'g1', 'in:1').locator('xpath=..')).toHaveClass(/hlg-port--fresh/);
  await page.keyboard.press('F2');
  const name = page.getByRole('textbox', { name: 'Port name' });
  await expect(name).toHaveValue('element');
  await page.keyboard.type('picture');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await ports(page, 's1', 'outputs'))[0].connection).toEqual(['g1.picture']);
  // undo twice: the rename, then the drop (port + wire) in one step
  await page.keyboard.press(`${mod}+z`);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await ports(page, 'g1', 'inputs')).length).toBe(1);
  expect((await ports(page, 's1', 'outputs'))[0].connection).toEqual([]);
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect.poll(async () => (await ports(page, 'g1', 'inputs'))[1]?.connection).toEqual(['s1.element']);
});

test('drag a wire end onto +: the end moves to a new port named after the fixed end — one undo step', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await drag(page, await wireEnd(canvas, 's1.1->osc1.0', 'target'), await center(handle(canvas, 'g1', 'in:+')));
  await expect.poll(async () => (await ports(page, 'g1', 'inputs'))[1]).toEqual({
    name: 'value',
    connection: ['s1.value'],
    description: 'The current number, emitted on every movement',
  });
  expect((await ports(page, 'osc1', 'inputs'))[0].connection).toEqual([]);
  expect((await ports(page, 's1', 'outputs'))[1].connection).toEqual(['g1.value']);
  expect(await past(page)).toBe(1);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await ports(page, 'osc1', 'inputs'))[0].connection).toEqual(['s1.value']);
  expect((await ports(page, 'g1', 'inputs')).length).toBe(1);
});

test('right-drag (bulk rewire) onto +: all wires move to one new port — one undo step', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  // s1.value feeds osc1.frequency; carry that wire onto a new OUTPUT of g1
  await drag(page, await center(handle(canvas, 's1', 'out:1')), await center(handle(canvas, 'g1', 'out:+')), 'right');
  await expect.poll(async () => (await ports(page, 'g1', 'outputs'))[1]).toEqual({
    name: 'value',
    connection: ['osc1.frequency'],
    description: 'The current number, emitted on every movement',
  });
  expect((await ports(page, 's1', 'outputs'))[1].connection).toEqual([]);
  expect(await past(page)).toBe(1);
  await expect(page.getByRole('menu')).toHaveCount(0); // a drag, not a right-click
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await ports(page, 's1', 'outputs'))[1].connection).toEqual(['osc1.frequency']);
  expect((await ports(page, 'g1', 'outputs')).length).toBe(1);
});

test('the + of a subgraph node adds a graph-input to the called graph; undo removes both; save writes both', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await canvas.locator('.react-flow__node[data-id="v1"]').hover();
  const p = await center(handle(canvas, 'v1', 'in:+'));
  await page.mouse.click(p.x, p.y);
  await page.keyboard.type('gate');
  await page.keyboard.press('Tab');
  await page.keyboard.type('Opens the envelope');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await ports(page, 'v1', 'inputs')).map((x) => x.name)).toEqual(['note', 'gate']);
  const voice = await doc(page, 'ports/voice');
  expect(voice.nodes[2]).toMatchObject({ type: 'graph-input', outputs: [{ name: 'gate', description: 'Opens the envelope' }] });
  // still in sync: no mismatch warning on the subgraph node
  await expect(canvas.locator('.react-flow__node[data-id="v1"] .hlg-subgraph__warning')).toHaveCount(0);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await doc(page, 'ports/voice')).nodes.length).toBe(2);
  expect((await ports(page, 'v1', 'inputs')).length).toBe(1);
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect.poll(async () => (await doc(page, 'ports/voice')).nodes.length).toBe(3);
  await page.keyboard.press(`${mod}+s`);
  await expect.poll(async () => readFile(join(hlg.root, 'graphs', 'ports', 'voice.yml'), 'utf8')).toContain('name: gate');
  expect(await readFile(join(hlg.root, 'graphs', 'ports.yml'), 'utf8')).toContain('name: gate');
});

test('port menu: Add to node type defaults writes the node type file on save', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await drag(page, await center(handle(canvas, 's1', 'out:0')), await center(handle(canvas, 'osc1', 'in:+')));
  await expect.poll(async () => (await ports(page, 'osc1', 'inputs'))[1]?.name).toBe('element');
  const h = await center(handle(canvas, 'osc1', 'in:1'));
  await page.mouse.click(h.x, h.y, { button: 'right' });
  const menu = page.getByRole('menu', { name: 'Input port' });
  await expect(menu.getByRole('menuitem')).toHaveText(['Disconnect', 'Edit name & description…', 'Add input', 'Add to node type defaults', 'Remove port']);
  await menu.getByRole('menuitem', { name: 'Add to node type defaults' }).click();
  await expect(page.getByText('Added to node type defaults')).toBeVisible();
  // now a defined port: no dashed ring
  await expect(handle(canvas, 'osc1', 'in:1')).not.toHaveClass(/hlg-handle--custom/);
  await canvas.click({ position: { x: 5, y: 5 } });
  await page.keyboard.press(`${mod}+s`);
  await expect
    .poll(async () => readFile(join(hlg.root, 'nodes', 'audio', 'oscillator.yaml'), 'utf8'))
    .toMatch(/- name: element\n\s+description: The labelled slider DOM element/);
});

test('keyboard: the node menu (Menu key) adds an input with the same editor', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await canvas.locator('.react-flow__node[data-id="g1"] .hlg-node__header').click();
  await page.keyboard.press('Shift+F10');
  const menu = page.getByRole('menu', { name: 'Node g1' });
  await menu.getByRole('menuitem', { name: 'Add input' }).click();
  const name = page.getByRole('textbox', { name: 'Port name' });
  await expect(name).toBeFocused();
  await page.keyboard.type('mix');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await ports(page, 'g1', 'inputs')).map((p) => p.name)).toEqual(['signal', 'mix']);
  expect(await past(page)).toBe(1);
  // the port menu edits a custom port: name + description, Esc keeps it as it was
  const h = await center(handle(canvas, 'g1', 'in:1'));
  await page.mouse.click(h.x, h.y, { button: 'right' });
  await page.getByRole('menu', { name: 'Input port' }).getByRole('menuitem', { name: 'Edit name & description…' }).click();
  await expect(name).toBeFocused();
  await expect(name).toHaveValue('mix');
  await page.keyboard.press('Escape');
  await expect(name).toBeHidden();
  expect((await ports(page, 'g1', 'inputs')).map((p) => p.name)).toEqual(['signal', 'mix']);
  // …and Enter applies an edit as its own undo step
  await page.mouse.click(h.x, h.y, { button: 'right' });
  await page.getByRole('menu', { name: 'Input port' }).getByRole('menuitem', { name: 'Edit name & description…' }).click();
  await page.getByRole('textbox', { name: 'Port description' }).fill('Wet / dry mix, 0..1');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await ports(page, 'g1', 'inputs'))[1].description).toBe('Wet / dry mix, 0..1');
  expect(await past(page)).toBe(2);
});

// ---- review: both drag directions, every drop kind, gestures that must not add ports, the agent's view ----

test('drag from an INPUT onto an output +, and a wire SOURCE end onto an output + — one undo step each', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  // input → output +: g1.signal (input) pulls a new output of s1, named after the input
  await drag(page, await center(handle(canvas, 'g1', 'in:0')), await center(handle(canvas, 's1', 'out:+')));
  await expect.poll(async () => (await ports(page, 's1', 'outputs'))[2]).toMatchObject({ name: 'signal', connection: ['g1.signal'] });
  expect((await ports(page, 'g1', 'inputs'))[0].connection).toEqual(['s1.signal']);
  expect(await past(page)).toBe(1);
  // the source end of s1.value → osc1.frequency moves onto a new output of g1 (named after the fixed end)
  await drag(page, await wireEnd(canvas, 's1.1->osc1.0', 'source'), await center(handle(canvas, 'g1', 'out:+')));
  await expect.poll(async () => (await ports(page, 'g1', 'outputs'))[1]).toMatchObject({ name: 'frequency', connection: ['osc1.frequency'] });
  expect((await ports(page, 's1', 'outputs'))[1].connection).toEqual([]);
  expect(await past(page)).toBe(2);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await ports(page, 's1', 'outputs'))[1].connection).toEqual(['osc1.frequency']);
  expect((await ports(page, 'g1', 'outputs')).length).toBe(1);
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await ports(page, 's1', 'outputs')).length).toBe(2);
  expect((await ports(page, 'g1', 'inputs'))[0].connection).toEqual([]);
});

test('Shift+left-drag onto +: the wires move to one new port, and the release adds no second port', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  const from = await center(handle(canvas, 'osc1', 'in:0'));
  const to = await center(handle(canvas, 'g1', 'in:+'));
  await page.keyboard.down('Shift');
  await drag(page, from, to);
  await page.keyboard.up('Shift');
  await expect.poll(async () => (await ports(page, 'g1', 'inputs'))[1]).toMatchObject({ name: 'frequency', connection: ['s1.value'] });
  expect((await ports(page, 'osc1', 'inputs'))[0].connection).toEqual([]);
  await expect(page.getByRole('textbox', { name: 'Port name' })).toHaveCount(0);
  expect((await ports(page, 'g1', 'inputs')).length).toBe(2);
  expect(await past(page)).toBe(1);
});

test('a node’s own output onto its own input + makes a feedback wire (self-loop), uniquely named', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await drag(page, await center(handle(canvas, 'g1', 'out:0')), await center(handle(canvas, 'g1', 'in:+')));
  await expect.poll(async () => (await ports(page, 'g1', 'inputs'))[1]).toMatchObject({ name: 'signal_2', connection: ['g1.signal'] });
  expect((await ports(page, 'g1', 'outputs'))[0].connection).toEqual(['g1.signal_2']);
});

test('right-click on + opens the node menu (Add input / Add output) and adds nothing; a drag from + draws no wire', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await canvas.locator('.react-flow__node[data-id="g1"]').hover();
  const p = await center(handle(canvas, 'g1', 'in:+'));
  await page.mouse.click(p.x, p.y, { button: 'right' });
  const menu = page.getByRole('menu', { name: 'Node g1' });
  await expect(menu.getByRole('menuitem', { name: 'Add input' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Add output' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  expect((await ports(page, 'g1', 'inputs')).length).toBe(1);
  // + never starts a wire
  await canvas.locator('.react-flow__node[data-id="g1"]').hover();
  const q = await center(handle(canvas, 'g1', 'out:+'));
  await page.mouse.move(q.x, q.y);
  await page.mouse.down();
  await page.mouse.move(q.x + 120, q.y + 60, { steps: 8 });
  await expect(canvas.locator('.react-flow__connectionline')).toHaveCount(0);
  await page.mouse.up();
  expect(await past(page)).toBe(0);
});

test('a double-click on + adds ONE port and keeps its editor open', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await canvas.locator('.react-flow__node[data-id="g1"]').hover();
  const p = await center(handle(canvas, 'g1', 'in:+'));
  await page.mouse.dblclick(p.x, p.y);
  const name = page.getByRole('textbox', { name: 'Port name' });
  await expect(name).toBeFocused();
  await expect(name).toHaveValue('in1');
  expect((await ports(page, 'g1', 'inputs')).map((x) => x.name)).toEqual(['signal', 'in1']);
  await page.keyboard.type('drive');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await ports(page, 'g1', 'inputs')).map((x) => x.name)).toEqual(['signal', 'drive']);
  expect(await past(page)).toBe(1);
});

test('a drop on a subgraph node’s +: mirrored into the called graph; F2 renames both; the agent sees custom ports', async ({ page, hlg }) => {
  const canvas = await openGraph(page, hlg);
  await drag(page, await center(handle(canvas, 's1', 'out:1')), await center(handle(canvas, 'v1', 'in:+')));
  await expect.poll(async () => (await ports(page, 'v1', 'inputs')).map((p) => p.name)).toEqual(['note', 'value']);
  expect((await doc(page, 'ports/voice')).nodes.map((n) => n.type)).toEqual(['graph-input', 'graph-output', 'graph-input']);
  await page.keyboard.press('F2');
  const name = page.getByRole('textbox', { name: 'Port name' });
  await expect(name).toHaveValue('value');
  await page.keyboard.type('pitch');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await doc(page, 'ports/voice')).nodes[2].outputs[0].name).toBe('pitch');
  expect((await ports(page, 's1', 'outputs'))[1].connection).toEqual(['osc1.frequency', 'v1.pitch']);
  // undo: the rename (both graphs), then the drop (both graphs)
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await doc(page, 'ports/voice')).nodes[2].outputs[0].name).toBe('value');
  await page.keyboard.press(`${mod}+z`);
  await expect.poll(async () => (await doc(page, 'ports/voice')).nodes.length).toBe(2);
  expect((await ports(page, 'v1', 'inputs')).length).toBe(1);
  await page.keyboard.press(`${mod}+Shift+z`);
  await expect.poll(async () => (await doc(page, 'ports/voice')).nodes.length).toBe(3);

  // a custom port on an ordinary node, saved: the agent's resolved graph marks it and carries its description
  await drag(page, await center(handle(canvas, 's1', 'out:0')), await center(handle(canvas, 'g1', 'in:+')));
  await expect.poll(async () => (await ports(page, 'g1', 'inputs')).length).toBe(2);
  await page.keyboard.press(`${mod}+s`);
  await expect.poll(async () => readFile(join(hlg.root, 'graphs', 'ports.yml'), 'utf8')).toContain('name: element');
  const res = await hlg.client(['graph', 'ports', '--resolved']);
  expect(res.code, res.stderr).toBe(0);
  const resolved = res.json as { nodes: { id: string; inputs: { name: string; custom?: boolean; description?: string }[] }[] };
  const g1 = resolved.nodes.find((n) => n.id === 'g1')!;
  expect(g1.inputs[0]).not.toHaveProperty('custom');
  expect(g1.inputs[1]).toMatchObject({ name: 'element', custom: true, description: 'The labelled slider DOM element' });
  // the subgraph's mirrored port is part of the called graph's interface: defined, not custom
  const v1 = resolved.nodes.find((n) => n.id === 'v1')!;
  expect(v1.inputs.map((p) => [p.name, p.custom])).toEqual([['note', undefined], ['value', undefined]]);
});

test('the port editor opened from the port menu of an unselected node: on top of the nodes below, and its first click works', async ({ page, hlg }) => {
  const overlap = `description: overlap
nodes:
  - id: a
    type: audio/gain
    position: { x: 40, y: 40 }
    inputs:
      - name: signal
        connection: ""
      - name: wobble
        connection: ""
    outputs:
      - name: signal
        connection: ""
  - id: b
    type: audio/gain
    position: { x: 40, y: 150 }
    inputs:
      - name: signal
        connection: ""
    outputs:
      - name: signal
        connection: ""
`;
  await hlg.api.put('/api/graph?name=overlap', { text: overlap });
  await page.goto(hlg.url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('overlap'));
  const canvas = page.locator('[data-tour="graph:overlap"] [data-testid="graph-canvas"]');
  const h = await center(handle(canvas, 'a', 'in:1'));
  await page.mouse.click(h.x, h.y, { button: 'right' });
  await page.getByRole('menu', { name: 'Input port' }).getByRole('menuitem', { name: 'Edit name & description…' }).click();
  const card = page.locator('.hlg-port-editor');
  await expect(card).toBeVisible();
  const cb = (await card.boundingBox())!;
  // node b lies under the lower part of the card: the card must be what is hit there
  const onTop = (x: number, y: number) => page.evaluate(([px, py]) => !!document.elementFromPoint(px, py)?.closest('.hlg-port-editor'), [x, y]);
  // (polled: the closing port menu's invisible backdrop covers the page for a moment longer)
  await expect.poll(() => onTop(cb.x + cb.width / 2, cb.y + cb.height - 8)).toBe(true);
  // the first click into the card works (it used to be swallowed after a port menu)
  await page.getByRole('textbox', { name: 'Port description' }).click();
  await expect(page.getByRole('textbox', { name: 'Port description' })).toBeFocused();
  await page.keyboard.type('Depth of the wobble');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await ports(page, 'a', 'inputs', 'overlap'))[1].description).toBe('Depth of the wobble');
});
