/**
 * *(graphs by default, spec §7.3, §7.5)* What the agent changes in the graphs, as the user sees it: a card in the
 * conversation, the nodes on the canvas, the path of subgraphs, Undo, and the line about it in the next message.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

const main = (hlg: HlgProject) => fs.readFileSync(path.join(hlg.root, 'graphs/main.yml'), 'utf8');
const message = (page: Page) => page.getByRole('textbox', { name: 'Message to the agent' });
const cards = (page: Page) => page.getByTestId('timeline-change');
const card = (page: Page, summary: string) => page.getByRole('group', { name: summary, exact: true });
const node = (page: Page, graph: string, id: string) => page.locator(`[data-tour="graph:${graph}"] .react-flow__node[data-id="${id}"]`);

const edit = async (hlg: HlgProject, summary: string, ops: object[]) => {
  const res = await hlg.client(['edit', '--file', '-'], { stdin: JSON.stringify({ summary, ops }) });
  expect(res.code, res.stderr).toBe(0);
};
const ECHO = [
  { op: 'create_graph', graph: 'fx/echo', description: 'An echo' },
  { op: 'add_node', graph: 'fx/echo', node: { id: 'in', type: 'graph-input', outputs: [{ name: 'sound' }] } },
  { op: 'add_node', graph: 'main', node: { id: 'echo', type: 'subgraph', graph: 'fx/echo' } },
];

test('message, change, card, Show, into the subgraph and up again, Undo: the file is as before, and the next message says so', async ({ page, hlg }) => {
  const before = main(hlg);
  await page.goto(hlg.url);
  await hlg.client(['hello']);
  await message(page).fill('Add an echo');
  await message(page).press('Enter');
  expect((await hlg.client(['wait'])).json.text).toBe('Add an echo');
  await edit(hlg, 'Added an echo', ECHO);

  await expect(card(page, 'Added an echo')).toContainText('main +1');
  await expect(card(page, 'Added an echo')).toContainText('fx/echo new, 1 node');
  await expect(card(page, 'Added an echo')).toContainText('Not saved yet');
  await expect(page.getByTestId('save-dot')).toHaveAccessibleName('changes not committed yet');
  await card(page, 'Added an echo').getByRole('button', { name: 'Show' }).click();
  await expect(node(page, 'main', 'echo')).toHaveClass(/selected/);
  await expect(node(page, 'main', 'echo')).toBeInViewport();

  await page.locator('[data-tour="graph:main"]').getByTestId('graph-canvas').focus();
  await page.keyboard.press('Control+ArrowDown');
  const crumbs = page.locator('[data-tour="graph:fx/echo"]').getByTestId('graph-path');
  await expect(crumbs).toHaveText('main›echo');
  await expect(page.locator('[data-tour="graph:fx/echo"]').getByTestId('graph-canvas')).toBeFocused();
  await page.keyboard.press('Control+ArrowUp');
  await expect(node(page, 'main', 'echo')).toBeVisible();
  await expect(node(page, 'main', 'echo')).toHaveClass(/selected/);

  await card(page, 'Added an echo').getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(card(page, 'Added an echo')).toContainText('Undone');
  await expect(card(page, 'Undid: Added an echo')).toBeVisible();
  expect(main(hlg)).toBe(before);
  expect(fs.existsSync(path.join(hlg.root, 'graphs/fx'))).toBe(false);
  await expect(node(page, 'main', 'echo')).toHaveCount(0);

  await message(page).fill('Now a reverb');
  await message(page).press('Enter');
  expect((await hlg.client(['wait'])).json.instructions).toContain('The user undid your change "Added an echo" (main, fx/echo) since their last message');

  // and back again, then saved
  await card(page, 'Undid: Added an echo').getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(card(page, 'Brought back: Added an echo')).toBeVisible();
  await expect(node(page, 'main', 'echo')).toBeVisible();
  await card(page, 'Brought back: Added an echo').getByRole('button', { name: 'Save' }).click();
  await expect(card(page, 'Added an echo')).toContainText(/Saved in [0-9a-f]{7}/);
  await expect(page.getByTestId('save-dot')).toHaveCount(0);
  expect((await hlg.api.get('/api/history')).commits[0].message).toContain('Added an echo');
});

test('what the user did after a change stays: a moved node that is not saved yet, and one the undo would take away', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await hlg.client(['hello']);
  await message(page).fill('Two notes, please');
  await message(page).press('Enter');
  await hlg.client(['wait']);
  const note = (id: string) => ({ op: 'add_node', graph: 'main', node: { id, type: 'comment', action: id } });
  await edit(hlg, 'Added one', [note('one')]);
  await edit(hlg, 'Added two', [note('two')]);
  await expect(cards(page)).toHaveCount(2);
  await expect(card(page, 'Added two').getByRole('button', { name: 'Undo all 2' })).toBeVisible();

  const place = (id: string, x: number) =>
    page.evaluate(([id, x]) => window.__halugraph!.store.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === id ? { ...n, position: { x: x as number, y: 0 } } : n)) })), [id, x] as const);
  const position = (id: string) => page.evaluate((id) => window.__halugraph!.store.getState().graphs.main.doc.nodes.find((n) => n.id === id)?.position?.x, id);
  await place('one', 777);
  await card(page, 'Added two').getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(card(page, 'Added two')).toContainText('Undone');
  await expect.poll(() => position('two')).toBeUndefined();
  expect(await position('one')).toBe(777);

  await page.keyboard.press('Control+s');
  await expect(card(page, 'Added one')).toContainText('Saved in');
  const saved = main(hlg);
  await card(page, 'Added one').getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(card(page, 'Added one').getByRole('alert')).toHaveText('Not undone: main was changed after this');
  expect(main(hlg)).toBe(saved);
});

test('the front graph follows the agent, the keyboard stays; turned off, it stays too', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await hlg.client(['hello']);
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('main'));
  await expect(page.locator('[data-tour="graph:main"]')).toBeVisible();
  await message(page).click();
  await page.keyboard.type('half a ');
  await edit(hlg, 'A new graph', ECHO.slice(0, 2));
  await expect(page.locator('[data-tour="graph:fx/echo"]')).toBeVisible();
  await page.keyboard.type('sentence');
  await expect(message(page)).toHaveValue('half a sentence');

  await page.getByRole('button', { name: 'View', exact: true }).click();
  await page.getByRole('menuitemcheckbox', { name: /Follow the agent/ }).click();
  await edit(hlg, 'Another', [{ op: 'create_graph', graph: 'fx/two' }, { op: 'add_node', graph: 'fx/two', node: { id: 'n', type: 'comment', action: 'x' } }]);
  await expect(card(page, 'Another')).toBeVisible();
  await expect(page.locator('[data-tour="graph:fx/echo"]')).toBeVisible();
  await expect(page.locator('[data-tour="graph:fx/two"]')).toHaveCount(0);
});

test('in the simple view a card names no graph and opens none by itself; Show does', async ({ page, hlg }) => {
  await page.addInitScript(({ root }) => localStorage.setItem('halugraph.view.v1', JSON.stringify({ v: 1, projects: { [root]: { view: 'simple', shown: [], at: 1 } } })), { root: hlg.root });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(hlg.url);
  await hlg.client(['hello']);
  await edit(hlg, 'Added an echo', ECHO);
  await expect(card(page, 'Added an echo')).toBeVisible();
  await expect(card(page, 'Added an echo')).not.toContainText('main');
  await expect(page.getByTestId('graph-canvas')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Save' }).first()).toBeVisible();
  await card(page, 'Added an echo').getByRole('button', { name: 'Show' }).click();
  await expect(node(page, 'main', 'echo')).toBeInViewport();
  await expect(page.getByTestId('part-graph')).toHaveAttribute('aria-pressed', 'true');
});

test('the first wish of a new project: the agent follows the text of the message, and the user sees the graph, the subgraph and the map', async ({ page, hlg }) => {
  const client = async (args: string[]) => {
    const res = await hlg.client(args);
    expect(res.code, res.stderr).toBe(0);
    return res.json;
  };
  await page.goto(hlg.url);
  await hlg.client(['hello']);
  await message(page).fill('A metronome with a big start button. No accounts.');
  await message(page).press('Enter');
  const { instructions } = (await hlg.client(['wait'])).json as { instructions: string };
  const step = instructions.split('\n').find((l) => l.startsWith('2. '))!;
  expect(step).toContain('without being told to and without asking first');
  // a project halugraph made with its own repository stores the conversation, so the map is the agent's to draw
  expect(step).toContain('the map graph "maps/main"');
  // the command as the text writes it, and the file that text and AGENTS.md point to
  const [, file] = /tools\/cmd\/halugraph-client edit --file (agents\/tmp\/edit\.json)/.exec(step)!;
  expect(fs.readFileSync(path.join(hlg.root, 'process/graphs.md'), 'utf8')).toContain(`edit --file ${file}`);
  const node_ = (graph: string, n: object) => ({ op: 'add_node', graph, node: n });
  const draw = async (summary: string, ops: object[]) => {
    fs.writeFileSync(path.join(hlg.root, file), JSON.stringify({ summary, ops }));
    return client(['edit', '--file', file]);
  };
  await draw('Drew the metronome', [
    { op: 'create_graph', graph: 'beat', description: 'The beat and its tempo' },
    node_('beat', { id: 'run', type: 'graph-input', action: 'On while it plays', outputs: [{ name: 'run' }] }),
    node_('beat', { id: 'tempo', type: 'ui/slider', action: 'Tempo, 40 to 208 beats per minute' }),
    node_('beat', { id: 'tick', type: 'freeform', function: 'Plays a click on every beat', inputs: [{ name: 'run' }, { name: 'bpm' }] }),
    node_('beat', { id: 'panel', type: 'graph-output', action: 'The slider', inputs: [{ name: 'element' }] }),
    { op: 'connect', graph: 'beat', from: 'run.run', to: 'tick.run' },
    { op: 'connect', graph: 'beat', from: 'tempo.value', to: 'tick.bpm' },
    { op: 'connect', graph: 'beat', from: 'tempo.element', to: 'panel.element' },
    { op: 'set_node', graph: 'main', id: 'app', set: { action: 'A metronome: one big start button, the tempo below' } },
    { op: 'remove_node', graph: 'main', id: 'start' },
    node_('main', { id: 'start-button', type: 'ui/toggle', action: 'A big start and stop button' }),
    node_('main', { id: 'beat', type: 'subgraph', graph: 'beat' }),
    { op: 'connect', graph: 'main', from: 'start-button.value', to: 'beat.run' },
    { op: 'connect', graph: 'main', from: 'start-button.element', to: 'app.content' },
    { op: 'connect', graph: 'main', from: 'beat.element', to: 'app.content' },
  ]);
  await draw('Noted a decision', [
    { op: 'create_graph', graph: 'maps/main', kind: 'map', description: 'What we want and what we decided' },
    node_('maps/main', { id: 'no-accounts', type: 'idea', label: 'No accounts', action: 'Nobody signs in, because it runs offline.', status: 'decision' }),
  ]);

  const errors = ((await client(['validate'])) as { diagnostics: { severity: string }[] }).diagnostics.filter((d) => d.severity === 'error');
  expect(errors).toEqual([]);
  await card(page, 'Drew the metronome').getByRole('button', { name: 'Show' }).click();
  await expect(node(page, 'main', 'beat')).toBeInViewport();
  await expect(node(page, 'main', 'start')).toHaveCount(0);
  await expect(card(page, 'Drew the metronome')).toContainText('beat new, 4 nodes');
  await card(page, 'Noted a decision').getByRole('button', { name: 'Show' }).click();
  await expect(node(page, 'maps/main', 'no-accounts')).toBeInViewport();
});
