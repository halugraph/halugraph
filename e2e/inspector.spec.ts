/**
 * Inspector (spec §7.4) in the real UI against a real server: edit a node's action, id, label and
 * ports, a subgraph's target ("New graph…"), graph properties and a multiple selection — then save and
 * check the YAML files (and the git commit) in the temp project.
 *
 * Nodes are selected through the debug handle (`__halugraph.store.setSelection`) so these tests do not
 * depend on the graph canvas.
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { parseGraphYaml, parseHlgYaml } from '../src/shared';
import { expect, test } from './fixtures';

const SYNTH = `description: A tiny synth
nodes:
  - id: slider1
    type: ui/slider
    action: Cutoff slider
    position: { x: 80, y: 120 }
    inputs: []
    outputs:
      - name: value
        connection: osc1.frequency
  - id: osc1
    type: audio/oscillator
    action: ""
    position: { x: 360, y: 120 }
    inputs:
      - name: frequency
        connection: slider1.value
        type: number
      - name: detune
        connection: ""
    outputs:
      - name: signal
        connection: dac1.left
  - id: dac1
    type: audio/dac
    action: ""
    position: { x: 640, y: 120 }
    inputs:
      - name: left
        connection: osc1.signal
    outputs: []
  - id: voices
    type: subgraph
    action: ""
    position: { x: 360, y: 320 }
    inputs: []
    outputs: []
`;

async function openApp(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

async function select(page: Page, graph: string, nodes: string[]) {
  await page.evaluate(
    ({ graph, nodes }) => {
      const hlg = window.__halugraph!;
      hlg.workbench.openGraph(graph);
      hlg.store.getState().setSelection({ graph, nodes, edges: [] });
    },
    { graph, nodes },
  );
}

async function save(page: Page) {
  await page.locator('[data-tour="save-button"]').click();
  await expect(page.getByText(/^Saved — commit [0-9a-f]{7}$/).first()).toBeVisible();
}

const graphOnDisk = (root: string, name: string) => {
  const parsed = parseGraphYaml(readFileSync(join(root, 'graphs', `${name}.yml`), 'utf8'));
  expect(parsed.diagnostics).toEqual([]);
  return parsed.value;
};

test('edit action, id, label and ports of a node, save → YAML on disk + git commit', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=synth', { text: SYNTH });
  await openApp(page, hlg.url);
  await select(page, 'synth', ['osc1']);

  const insp = page.locator('[data-tour="inspector"]');
  await expect(insp.getByRole('heading', { name: 'osc1' })).toBeVisible();

  await insp.getByLabel('Action', { exact: true }).fill('A warm, slightly detuned saw ✨\n\n- glide 30 ms');
  await expect(insp.getByTestId('action-stats')).toHaveText('45 characters · 10 words');

  const id = insp.getByLabel('Id', { exact: true });
  await id.fill('lead osc');
  await expect(insp.getByText('Ids can’t contain spaces.')).toBeVisible();
  // the one-click fix is offered next to the message (Tab reaches it; tabbing past it reverts)
  await expect(insp.getByRole('button', { name: 'Use “lead_osc”' })).toBeVisible();
  await id.fill('lead');
  await expect(insp.getByRole('button', { name: /^Use “/ })).toHaveCount(0);
  await id.press('Enter');
  await expect(insp.getByRole('heading', { name: 'lead' })).toBeVisible();

  await insp.getByLabel('Label', { exact: true }).fill('Lead oscillator');
  await expect(insp.getByRole('heading', { name: 'Lead oscillator' })).toBeVisible();

  const freq = insp.getByLabel('Input 0 name');
  await freq.fill('pitch');
  await freq.press('Enter');
  await insp.getByRole('button', { name: 'Remove detune' }).click({ force: true });
  await insp.getByRole('button', { name: 'Add output' }).click();
  const added = insp.getByLabel('Output 1 name');
  await expect(added).toBeFocused();
  await page.keyboard.type('fm');
  await page.keyboard.press('Enter');
  await expect(insp.getByTestId('port-input-0').getByText('← slider1.value')).toBeVisible();

  await save(page);

  const doc = graphOnDisk(hlg.root, 'synth');
  const lead = doc.nodes.find((n) => n.id === 'lead')!;
  expect(lead).toMatchObject({
    type: 'audio/oscillator',
    label: 'Lead oscillator',
    action: 'A warm, slightly detuned saw ✨\n\n- glide 30 ms',
    outputs: [
      { name: 'signal', connection: ['dac1.left'] },
      { name: 'fm', connection: [] },
    ],
  });
  // the unknown port key survived the rename; the removed port is gone
  expect(lead.inputs).toEqual([{ name: 'pitch', connection: ['slider1.value'], extra: { type: 'number' } }]);
  expect(doc.nodes.find((n) => n.id === 'slider1')!.outputs[0].connection).toEqual(['lead.pitch']);
  expect(doc.nodes.find((n) => n.id === 'dac1')!.inputs[0].connection).toEqual(['lead.signal']);
  expect(doc.nodes.some((n) => n.id === 'osc1')).toBe(false);

  const history = (await hlg.api.get('/api/history')) as { commits: { message: string }[] };
  expect(history.commits[0].message).toContain('synth');
});

test('subgraph node: "New graph…" creates, links and opens a graph; saved with the parent', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=synth', { text: SYNTH });
  await openApp(page, hlg.url);
  await select(page, 'synth', ['voices']);

  const insp = page.locator('[data-tour="inspector"]');
  await insp.getByRole('combobox', { name: 'Target graph' }).click();
  await page.getByRole('option', { name: 'New graph…' }).click();
  const dialog = page.getByRole('dialog', { name: 'New graph' });
  await dialog.getByRole('textbox').fill('lib/voice');
  await dialog.getByRole('button', { name: 'Create' }).click();

  // the new graph opens (its tab becomes active → the Inspector shows its properties)
  await expect(insp.getByRole('heading', { name: 'lib/voice' })).toBeVisible();
  const iface = insp.getByRole('region', { name: 'Interface' });
  await expect(iface.getByText('in', { exact: true })).toBeVisible();
  await expect(iface.getByText('out', { exact: true })).toBeVisible();

  await save(page);
  const child = graphOnDisk(hlg.root, 'lib/voice');
  expect(child.nodes.map((n) => n.type)).toEqual(['graph-input', 'graph-output']);
  const parent = graphOnDisk(hlg.root, 'synth');
  expect(parent.nodes.find((n) => n.id === 'voices')).toMatchObject({
    graph: 'lib/voice',
    inputs: [{ name: 'in', connection: [] }],
    outputs: [{ name: 'out', connection: [] }],
  });
});

test('graph properties: description and "Set as main graph" are saved', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=synth', { text: SYNTH });
  await openApp(page, hlg.url);
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('synth'));

  const insp = page.locator('[data-tour="inspector"]');
  await expect(insp.getByRole('heading', { name: 'synth' })).toBeVisible();
  await insp.getByLabel('Description', { exact: true }).fill('Tiny synth — now with a lead ✨');
  await insp.getByRole('button', { name: 'Set as main graph' }).click();
  await expect(insp.getByTestId('main-badge')).toBeVisible();
  // no App node in this graph → nothing to compile
  await expect(insp.getByRole('button', { name: 'Compile this graph' })).toBeDisabled();

  await save(page);
  expect(graphOnDisk(hlg.root, 'synth').description).toBe('Tiny synth — now with a lead ✨');
  expect(parseHlgYaml(readFileSync(join(hlg.root, '.hlg'), 'utf8')).value.main).toBe('synth');
});

test('multiple selection: delete; a wired port asks before it is removed', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=synth', { text: SYNTH });
  await openApp(page, hlg.url);

  const insp = page.locator('[data-tour="inspector"]');
  await select(page, 'synth', ['osc1']);
  await insp.getByRole('button', { name: 'Remove signal' }).click({ force: true });
  const dialog = page.getByRole('dialog', { name: 'Remove output “signal”?' });
  await expect(dialog).toContainText('dac1.left');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(insp.getByLabel('Output 0 name')).toHaveValue('signal');

  await select(page, 'synth', ['slider1', 'dac1']);
  await expect(insp.getByRole('heading', { name: '2 nodes selected' })).toBeVisible();
  await insp.getByRole('button', { name: 'Delete 2 nodes' }).click();
  await expect(insp.getByTestId('graph-inspector')).toBeVisible();

  await save(page);
  const doc = graphOnDisk(hlg.root, 'synth');
  expect(doc.nodes.map((n) => n.id)).toEqual(['osc1', 'voices']);
  const osc = doc.nodes[0];
  expect(osc.inputs[0].connection).toEqual([]);
  expect(osc.outputs[0].connection).toEqual([]);
  expect(existsSync(join(hlg.root, 'graphs', 'synth.yml'))).toBe(true);
});

/** Open `graph` in its editor and return the canvas (the `role="application"` element). */
async function openCanvas(page: Page, graph: string) {
  await page.evaluate((g) => window.__halugraph!.workbench.openGraph(g), graph);
  const canvas = page.locator(`[data-tour="graph:${graph}"] [data-testid="graph-canvas"]`);
  await expect(canvas.locator('.react-flow__node').first()).toBeVisible();
  return canvas;
}

test('keyboard with the real canvas: click → Enter writes the action, Esc returns, F2 renames, Delete + Ctrl+Z', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=synth', { text: SYNTH });
  await openApp(page, hlg.url);
  const canvas = await openCanvas(page, 'synth');
  const insp = page.locator('[data-tour="inspector"]');

  // click a node on the canvas → the Inspector shows it
  const header = canvas.locator('.react-flow__node[data-id="osc1"] .hlg-node__header');
  const b = (await header.boundingBox())!;
  await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await expect(insp.getByRole('heading', { name: 'osc1' })).toBeVisible();

  // Enter on the canvas → the action editor, caret at the end; typing goes into the action
  await page.keyboard.press('Enter');
  const action = insp.getByLabel('Action', { exact: true });
  await expect(action).toBeFocused();
  await page.keyboard.type('Buzzy saw ✨');
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().graphs.synth.doc.nodes[1].action)).toBe('Buzzy saw ✨');

  // Esc → back on the canvas; F2 → the id, all selected
  await page.keyboard.press('Escape');
  await expect(canvas).toBeFocused();
  await page.keyboard.press('F2');
  const id = insp.getByLabel('Id', { exact: true });
  await expect(id).toBeFocused();
  expect(await id.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 4]);
  await page.keyboard.type('lead');
  await page.keyboard.press('Enter');
  await expect(insp.getByRole('heading', { name: 'lead' })).toBeVisible();
  await expect(canvas.locator('.react-flow__node[data-id="lead"]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(canvas).toBeFocused();

  // Delete from the Inspector hands the keyboard to the canvas: Ctrl+Z brings the node back
  await insp.getByRole('button', { name: 'Delete node' }).click();
  await expect(canvas.locator('.react-flow__node[data-id="lead"]')).toHaveCount(0);
  await expect(canvas).toBeFocused();
  await page.keyboard.press('Control+z');
  await expect(canvas.locator('.react-flow__node[data-id="lead"]')).toBeVisible();
  const slider = await page.evaluate(() => window.__halugraph!.store.getState().graphs.synth.doc.nodes.find((n) => n.id === 'slider1')!.outputs[0].connection);
  expect(slider).toEqual(['lead.frequency']);
});

test('"Ask the agent about this node" reaches the waiting agent with the node as context', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=synth', { text: SYNTH });
  await openApp(page, hlg.url);
  await select(page, 'synth', ['osc1']);
  const insp = page.locator('[data-tour="inspector"]');
  const box = insp.getByLabel('Question for the agent');
  await box.fill('Why is it so quiet? 🔈');
  await box.press('Enter');
  await expect(box).toHaveValue('');
  await expect(page.getByText('Message about osc1 queued — it is delivered when an agent connects')).toBeVisible();

  const got = await hlg.client(['wait', '--timeout', '5']);
  expect(got.code, got.stderr).toBe(0);
  expect(got.json).toMatchObject({ type: 'message', text: 'Why is it so quiet? 🔈', context: { graph: 'synth', nodes: ['osc1'] } });
});

test('one-click fixes: "Use …" for a taken id and × for a dangling link, saved to disk', async ({ page, hlg }) => {
  const dangling = SYNTH.replace('      - name: detune\n        connection: ""', '      - name: detune\n        connection: ghost.x');
  await hlg.api.put('/api/graph?name=synth', { text: dangling });
  await openApp(page, hlg.url);
  await select(page, 'synth', ['osc1']);
  const insp = page.locator('[data-tour="inspector"]');

  const id = insp.getByLabel('Id', { exact: true });
  await id.fill('dac1');
  await expect(insp.getByText('Another node already uses “dac1”.')).toBeVisible();
  await insp.getByRole('button', { name: 'Use “dac2”' }).click();
  await expect(insp.getByRole('heading', { name: 'dac2' })).toBeVisible();
  await expect(id).toBeFocused();

  const detune = insp.getByTestId('port-input-1');
  const chip = detune.getByRole('button', { name: 'Dangling link ghost.x' });
  await expect(chip).toBeVisible();
  await detune.getByLabel('Remove dangling link ghost.x').click();
  await expect(chip).toHaveCount(0);

  await save(page);
  const doc = graphOnDisk(hlg.root, 'synth');
  const osc = doc.nodes.find((n) => n.id === 'dac2')!;
  expect(osc.type).toBe('audio/oscillator');
  expect(osc.inputs[1]).toEqual({ name: 'detune', connection: [] });
  expect(doc.nodes.find((n) => n.id === 'dac1')!.inputs[0].connection).toEqual(['dac2.signal']);
});
