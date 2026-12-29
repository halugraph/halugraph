/**
 * Maps (spec §3.2) in the real UI against a real server: a graph with `kind: map` shows its ideas, takes a new one
 * from quick-add, keeps its fields through a save, opens what an idea became, and never compiles.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseGraphYaml } from '../src/shared';
import { expect, test } from './fixtures';

const MAP = `kind: map
description: What we want
nodes:
  - id: warm-echo
    type: idea
    label: Warm echo
    action: The echo should sound like tape.
    position: { x: 40, y: 40 }
    status: decision
    became:
      - main#app
    inputs:
      - name: from
        connection: ""
    outputs:
      - name: to
        connection: ""
`;
const MAIN = `description: The app
nodes:
  - id: app
    type: output
    action: A page
    position: { x: 40, y: 40 }
    inputs:
      - name: content
        connection: ""
    outputs: []
`;

test('a map: status, a new idea, saved fields, the link to the node, and no compile', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=main', { text: MAIN });
  await hlg.api.put('/api/graph?name=maps/main', { text: MAP });
  await page.goto(hlg.url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate(() => window.__halugraph!.workbench.openGraph('maps/main'));

  const node = page.locator('.react-flow__node[data-id="warm-echo"]');
  await expect(node.locator('.hlg-chip')).toHaveText('decision');
  await expect(page.getByText('MAP', { exact: true })).toBeVisible();
  await expect(page.getByTestId('compile-graph')).toHaveCount(0);

  await page.getByRole('toolbar', { name: 'Graph maps/main' }).getByRole('button', { name: 'Add node' }).click();
  const options = page.getByTestId('quick-add').getByRole('option');
  await expect(options).toHaveCount(5);
  await options.filter({ hasText: 'idea' }).click();
  await expect(page.locator('.react-flow__node[data-id="idea1"]')).toBeVisible();

  const insp = page.locator('[data-tour="inspector"]');
  await insp.getByRole('combobox', { name: 'Status' }).click();
  await page.getByRole('option', { name: 'Question' }).click();
  await page.locator('[data-tour="save-button"]').click();
  await expect(page.getByText(/^Saved — commit [0-9a-f]{7}$/).first()).toBeVisible();
  const saved = parseGraphYaml(readFileSync(join(hlg.root, 'graphs', 'maps', 'main.yml'), 'utf8'));
  expect(saved.diagnostics).toEqual([]);
  expect(saved.value.kind).toBe('map');
  expect(saved.value.nodes.map((n) => [n.id, n.status, n.became])).toEqual([
    ['warm-echo', 'decision', ['main#app']],
    ['idea1', 'question', undefined],
  ]);

  await node.getByRole('button', { name: 'main#app' }).click();
  await expect(page.locator('.react-flow__node[data-id="app"]')).toHaveClass(/selected/);

  const compile = async (graph: string) => {
    const res = await fetch(new URL('/api/compile', hlg.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ graph }) });
    return { status: res.status, body: (await res.json()) as { error?: string; compile?: { id: string } } };
  };
  const refused = await compile('maps/main');
  expect(refused.status).toBe(400);
  expect(refused.body.error).toBe('"maps/main" is a map; maps are never compiled');
  const built = await compile('main');
  expect(built.status).toBe(200);
  const { id } = built.body.compile!;
  const input = join(hlg.root, 'agents', 'compiles', id, 'input', 'graphs');
  expect(existsSync(join(input, 'main.yml'))).toBe(true);
  expect(existsSync(join(input, 'maps'))).toBe(false);
});
