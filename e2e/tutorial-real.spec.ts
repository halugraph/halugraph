/**
 * The whole tutorial (spec §7.8) the way a first-time artist does it — with the REAL Library, canvas,
 * Inspector and keyboard, never the store: search the Library + Enter, drag a node type onto the canvas,
 * drag wires between handles, type the label's action, Ctrl+S, attach a scripted agent (the project's
 * python client blocking in `wait`), F5, and let the fake agent build both the main graph and the
 * tutorial graph so the Preview shows the result.
 *
 * `window.__halugraph` is used for ASSERTIONS only.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';
import { recordTexts } from './transient';

test.use({ tutorialInvitation: true });

const TOTAL = 13;
const LABEL_ACTION = 'Show how many times the button was clicked';

type Pt = { x: number; y: number };

const card = (page: Page) => page.getByTestId('tutorial-card');
/** The card's "done" text (a step whose requirement is met, until the card moves on). */
const DONE = '[data-testid="tutorial-card"] [data-testid="tutorial-done"]';
const canvas = (page: Page) => page.locator('[data-tour="graph:tutorial"] [data-testid="graph-canvas"]');
const nodeEl = (page: Page, id: string) => canvas(page).locator(`.react-flow__node[data-id="${id}"]`);
const library = (page: Page) => page.locator('[data-tour="library"]');

async function expectStep(page: Page, id: string, n: number) {
  await expect(card(page)).toHaveAttribute('data-step', id);
  await expect(card(page)).toContainText(`${n} / ${TOTAL}`);
}

/** The tutorial graph in the page's store (assertions only). */
function tutorialDoc(page: Page) {
  return page.evaluate(() => window.__halugraph!.store.getState().graphs.tutorial?.doc ?? null);
}

async function idOfType(page: Page, type: string): Promise<string | undefined> {
  return (await tutorialDoc(page))?.nodes.find((n) => n.type === type)?.id;
}

async function links(page: Page, node: string, side: 'inputs' | 'outputs', port: string): Promise<string[]> {
  return (await tutorialDoc(page))?.nodes.find((n) => n.id === node)?.[side].find((p) => p.name === port)?.connection ?? [];
}

/** The canvas handle of a port, by name (the handle id is the port's index on its side). */
async function handle(page: Page, node: string, side: 'inputs' | 'outputs', port: string): Promise<Locator> {
  const n = (await tutorialDoc(page))?.nodes.find((x) => x.id === node);
  const i = n ? n[side].findIndex((p) => p.name === port) : -1;
  if (i < 0) throw new Error(`no ${side} port ${node}.${port}`);
  return nodeEl(page, node).locator(`.react-flow__handle[data-handleid="${side === 'inputs' ? 'in' : 'out'}:${i}"]`);
}

async function center(l: Locator): Promise<Pt> {
  await l.waitFor({ state: 'visible' });
  const b = await l.boundingBox();
  if (!b) throw new Error('element not visible');
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

/** Wait until the canvas stopped moving (the tutorial pans / fits the view with a short animation). */
async function settled(page: Page) {
  let last = '';
  await expect
    .poll(
      async () => {
        const now = await canvas(page).locator('.react-flow__viewport').evaluate((el) => (el as HTMLElement).style.transform);
        const same = now === last;
        last = now;
        return same;
      },
      { intervals: [150] },
    )
    .toBe(true);
}

/** Drag a wire from one handle to another with the real mouse. */
async function wire(page: Page, from: Locator, to: Locator) {
  await settled(page);
  const a = await center(from);
  const b = await center(to);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(a.x + 10, a.y + 10, { steps: 4 });
  await page.mouse.move(b.x, b.y, { steps: 14 });
  await page.mouse.up();
}

/** An empty spot on the tutorial canvas with room for a node, not under the tutorial card or the minimap. */
async function dropSpot(page: Page): Promise<Pt> {
  const b = (await canvas(page).boundingBox())!;
  const spot = await page.evaluate((b) => {
    // the spotlight's dimming lets the pointer through: elementFromPoint sees the canvas below it
    const isPane = (x: number, y: number) => document.elementFromPoint(x, y)?.classList.contains('react-flow__pane') ?? false;
    for (let yi = 2; yi <= 16; yi++)
      for (let xi = 1; xi <= 16; xi++) {
        const x = b.x + (b.width * xi) / 18;
        const y = b.y + (b.height * yi) / 18;
        let clear = true;
        for (let dy = -10; dy <= 130 && clear; dy += 20) for (let dx = -10; dx <= 190 && clear; dx += 20) clear = isPane(x + dx, y + dy);
        if (clear) return { x, y };
      }
    return null;
  }, b);
  if (!spot) throw new Error('no free spot on the tutorial canvas');
  return spot;
}

/** Run one compile as the fake agent: the event from `waiting`, start, progress, a build, done. */
async function buildAsAgent(hlg: HlgProject, ev: { compileId: string; paths: { build: string } }, html: string, summary: string) {
  const id = ev.compileId;
  expect((await hlg.client(['compile', 'start', id])).code).toBe(0);
  expect((await hlg.client(['compile', 'progress', id, 'Programming the counter', '--progress', '0.6'])).code).toBe(0);
  const dir = join(hlg.root, ev.paths.build);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), html);
  const done = await hlg.client(['compile', 'done', id, '--summary', summary]);
  expect(done.code, done.stderr).toBe(0);
}

const SCREENS = [
  { name: 'desktop', width: 1600, height: 1000 },
  { name: 'laptop', width: 1280, height: 760 },
];

for (const screen of SCREENS) test(`the whole tutorial with the real Library, canvas, Inspector, keyboard and a scripted agent (${screen.name} ${screen.width}×${screen.height})`, async ({ page, hlg }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: screen.width, height: screen.height });
  const mainBefore = (await hlg.api.get('/api/graph?name=main')).text;
  await page.goto(hlg.url);
  await page.locator('[data-tour="menubar"]').getByRole('button', { name: 'Help' }).click();
  await page.getByRole('menuitem', { name: 'Hands-on tour' }).click();

  // 1 welcome → 2 explorer
  await expectStep(page, 'welcome', 1);
  await card(page).getByRole('button', { name: "Let's go" }).click();
  await expectStep(page, 'explorer', 2);
  await expect(page.locator('[data-tour="explorer"]').locator('[data-path="tutorial"][data-kind="leaf"]')).toBeVisible();
  await card(page).getByRole('button', { name: 'Next' }).click();

  // 3 — the Button: search the Library and press Enter (adds the best match to the open graph)
  await expectStep(page, 'add-button', 3);
  const search = library(page).getByRole('combobox', { name: 'Search node types' });
  await search.click();
  await page.keyboard.type('button');
  await expect(library(page).locator('[data-type="ui/button"]').first()).toBeVisible();
  // the done text stands for 0.9 s before the card moves on: recorded in the page (transient.ts), not polled
  const doneTexts = await recordTexts(page, DONE);
  await page.keyboard.press('Enter');
  await expect.poll(doneTexts).toContain('Button added!');

  // 4 — the Label: drag it from the Library onto the canvas (native HTML5 drag and drop)
  await expectStep(page, 'add-label', 4);
  await search.fill('label');
  const labelRow = library(page).locator('[data-type="ui/label"]').first();
  await expect(labelRow).toBeVisible();
  const spot = await dropSpot(page);
  const cb = (await canvas(page).boundingBox())!;
  await labelRow.dragTo(canvas(page), { targetPosition: { x: spot.x - cb.x, y: spot.y - cb.y } });

  // 5 — wire button.clicked → label.text by dragging between the handles
  await expectStep(page, 'wire-click', 5);
  const button = (await idOfType(page, 'ui/button'))!;
  const label = (await idOfType(page, 'ui/label'))!;
  expect(button).toBeTruthy();
  expect(label).toBeTruthy();
  await wire(page, await handle(page, button, 'outputs', 'clicked'), await handle(page, label, 'inputs', 'text'));
  await expect.poll(() => links(page, button, 'outputs', 'clicked')).toEqual([`${label}.text`]);

  // 6 — select the label on the canvas and type its action in the Inspector
  await expectStep(page, 'label-action', 6);
  await nodeEl(page, label).locator('.hlg-node__header').click();
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual([label]);
  const action = page.locator('[data-tour="inspector-action"]').getByRole('textbox', { name: 'Action' });
  await action.click();
  await page.keyboard.type(LABEL_ACTION);
  await expect(card(page).getByTestId('tutorial-done')).toContainText('Nicely put');
  await page.keyboard.press('Tab'); // done writing: leave the field
  await expectStep(page, 'wire-app', 7);
  expect((await tutorialDoc(page))?.nodes.find((n) => n.id === label)?.action).toBe(LABEL_ACTION);

  // 7 — both elements into App.content (a checklist)
  await wire(page, await handle(page, label, 'outputs', 'element'), await handle(page, 'app', 'inputs', 'content'));
  await expect(card(page).getByRole('listitem').filter({ hasText: 'Label element' })).toHaveAttribute('data-done', 'true');
  await expect(card(page)).toHaveAttribute('data-step', 'wire-app');
  await wire(page, await handle(page, button, 'outputs', 'element'), await handle(page, 'app', 'inputs', 'content'));
  await expect.poll(() => links(page, 'app', 'inputs', 'content')).toEqual([`${label}.element`, `${button}.element`]);

  // 8 — the rewiring tip
  await expectStep(page, 'rewire-tip', 8);
  await card(page).getByRole('button', { name: 'Next' }).click();

  // 9 — Ctrl+S
  await expectStep(page, 'save', 9);
  await page.keyboard.press('Control+s');
  await expectStep(page, 'agent', 10);
  const saved = await hlg.api.get('/api/graph?name=tutorial');
  expect(saved.graph.nodes.map((n: { id: string }) => n.id).sort()).toEqual(['app', button, label].sort());

  // 10 — the agent attaches: it blocks in `wait`, as AGENTS.md tells it to; the step goes on by itself
  const firstWait = hlg.client(['wait', '--timeout', '60'], { timeoutMs: 90_000 });
  await expectStep(page, 'compile', 11);
  await expect(card(page).getByTestId('tutorial-done')).toHaveCount(0);

  // 11 — F5 compiles the main graph
  await page.keyboard.press('F5');
  const mainEvent = await firstWait;
  expect(mainEvent.code, mainEvent.stderr).toBe(0);
  expect(mainEvent.json).toMatchObject({ type: 'compile', graph: 'main' });

  // 12 — watch it build: the status bar is busy while the agent works; the card offers the tutorial graph
  await expectStep(page, 'watch', 12);
  const statusbar = page.locator('[data-tour="statusbar"]');
  await expect(statusbar).toHaveAttribute('data-busy', 'true');
  await buildAsAgent(hlg, mainEvent.json, '<!doctype html><h1 id="what">The main app</h1>', 'the main graph');
  await expect(statusbar).toHaveAttribute('data-busy', 'false');
  await expect(card(page)).toContainText('main graph');
  const secondWait = hlg.client(['wait', '--timeout', '60'], { timeoutMs: 90_000 });
  await card(page).getByRole('button', { name: 'Compile the tutorial graph' }).click();
  const tutEvent = await secondWait;
  expect(tutEvent.json).toMatchObject({ type: 'compile', graph: 'tutorial' });
  await buildAsAgent(hlg, tutEvent.json, '<!doctype html><button>Click me</button><h1 id="what">Clicks: 0</h1>', 'the click counter');
  await expect(card(page).getByRole('button', { name: 'Compile the tutorial graph' })).toHaveCount(0);
  await expect(card(page)).toContainText('Click that button');
  await expect(page.frameLocator('[data-tour="preview"] iframe[title="App preview"]').locator('#what')).toHaveText('Clicks: 0');
  await card(page).getByRole('button', { name: 'Next' }).click();

  // 13 — keep the graph
  await expectStep(page, 'finish', 13);
  await card(page).getByRole('button', { name: 'Keep the tutorial graph' }).click();
  await expect(card(page)).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('halugraph.tutorial.v1'))).toBe('done');

  // The main graph is untouched; the tutorial graph on disk is the patch built above.
  expect((await hlg.api.get('/api/graph?name=main')).text).toBe(mainBefore);
  const final = (await hlg.api.get('/api/graph?name=tutorial')).graph as { nodes: Array<{ id: string; action?: string; inputs: Array<{ name: string; connection: string[] }> }> };
  expect(final.nodes.find((n) => n.id === label)?.action).toBe(LABEL_ACTION);
  expect(final.nodes.find((n) => n.id === 'app')?.inputs.find((p) => p.name === 'content')?.connection).toEqual([`${label}.element`, `${button}.element`]);
  const { compiles } = await hlg.api.get('/api/compiles');
  expect(compiles.map((c: { graph: string; state: string }) => `${c.graph}:${c.state}`).sort()).toEqual(['main:succeeded', 'tutorial:succeeded']);
});
