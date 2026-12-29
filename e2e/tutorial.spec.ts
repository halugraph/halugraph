/**
 * The interactive tutorial (spec §7.8) in the real app: first-visit invitation, the whole 13-step walk
 * in the scratch graph `tutorial` (graph edits go through the UI store with the shared graph ops — the
 * canvas has its own tests — while Save / Compile use the real keyboard), resume after a reload, Esc,
 * Help → Tutorial, "Do it for me" and "Delete it". The user's main graph must stay untouched.
 */
import type { Page } from '@playwright/test';
import { addNode, connect, createNode } from '../src/shared';
import type { GraphDoc, NodeTypeDef } from '../src/shared/types';
import { expect, test } from './fixtures';
import { recordTexts } from './transient';

// a fresh browser context as a first-time visitor sees it: the fixture must not pre-dismiss the invitation
test.use({ tutorialInvitation: true });

const TOTAL = 13;
const LABEL_ACTION = 'Show how many times the button was clicked';

const card = (page: Page) => page.getByTestId('tutorial-card');
const invitation = (page: Page) => page.getByRole('region', { name: 'New to halugraph?' });
/** A node on the tutorial canvas (xyflow's test id). */
const canvasNode = (page: Page, id: string) => page.locator(`[data-tour="graph:tutorial"] [data-testid="rf__node-${id}"]`);

type Box = { x: number; y: number; width: number; height: number };
const overlaps = (a: Box, b: Box) => a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

function clip(a: Box, b: Box): Box | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.width, b.x + b.width) - x;
  const h = Math.min(a.y + a.height, b.y + b.height) - y;
  return w > 0 && h > 0 ? { x, y, width: w, height: h } : null;
}

/** The tutorial card covers none of these canvas nodes (their visible part — the ones the step asks the user to wire). */
async function expectCardClearOf(page: Page, ids: string[]) {
  await expect
    .poll(async () => {
      const c = await card(page).boundingBox();
      const editor = await page.locator('[data-tour="graph:tutorial"]').boundingBox();
      if (!c || !editor) return 'no card / canvas';
      for (const id of ids) {
        const n = await canvasNode(page, id).boundingBox();
        if (!n) return `no node ${id}`;
        const visible = clip(n, editor);
        if (visible && overlaps(c, visible)) return `covers ${id}`;
      }
      return 'clear';
    })
    .toBe('clear');
}

/** The spotlight's cutout `index` is drawn around `el` (the default padding of 6 px). */
async function expectRingAround(page: Page, el: ReturnType<Page['locator']>, index: number) {
  await expect
    .poll(async () => {
      const box = await el.boundingBox();
      const hole = page.getByTestId('tutorial-cutout').nth(index);
      if (!box || (await hole.count()) === 0) return 'missing';
      const [x, y] = [Number(await hole.getAttribute('x')), Number(await hole.getAttribute('y'))];
      return Math.abs(x - Math.max(0, box.x - 6)) < 2 && Math.abs(y - (box.y - 6)) < 2 ? 'ringed' : `hole at ${x},${y}; row at ${box.x},${box.y}`;
    })
    .toBe('ringed');
}

/** Every node of the tutorial canvas lies fully inside the canvas pane. */
async function expectNodesInView(page: Page, ids: string[]) {
  await expect
    .poll(async () => {
      const pane = await page.locator('[data-tour="graph:tutorial"] .react-flow').boundingBox();
      if (!pane) return 'no canvas';
      for (const id of ids) {
        const n = await canvasNode(page, id).boundingBox();
        if (!n) return `no node ${id}`;
        const inside = n.x >= pane.x - 1 && n.y >= pane.y - 1 && n.x + n.width <= pane.x + pane.width + 1 && n.y + n.height <= pane.y + pane.height + 1;
        if (!inside) return `${id} cut off`;
      }
      return 'in view';
    })
    .toBe('in view');
}

async function expectStep(page: Page, id: string, n: number) {
  await expect(card(page)).toHaveAttribute('data-step', id);
  await expect(card(page)).toContainText(`${n} / ${TOTAL}`);
}

async function progress(page: Page): Promise<string | null> {
  return page.evaluate(() => localStorage.getItem('halugraph.tutorial.v1'));
}

async function waitForProject(page: Page) {
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

async function tutorialDoc(page: Page): Promise<GraphDoc | null> {
  return page.evaluate(() => window.__halugraph?.store.getState().graphs.tutorial?.doc ?? null);
}

/** Edit the tutorial graph in the page's store with a pure op computed here (shared graph ops). */
async function editTutorial(page: Page, fn: (g: GraphDoc, defs: Record<string, NodeTypeDef | undefined>) => GraphDoc) {
  const { doc, defs } = await page.evaluate(() => {
    const s = window.__halugraph!.store.getState();
    const pick = (name: string) => s.nodeTypes[name]?.doc;
    return { doc: s.graphs.tutorial.doc, defs: { 'ui/button': pick('ui/button'), 'ui/label': pick('ui/label') } };
  });
  const next = fn(doc, defs);
  await page.evaluate((d) => window.__halugraph!.store.getState().updateGraph('tutorial', () => d), next);
}

/** Port address by name. */
function port(g: GraphDoc, node: string, side: 'inputs' | 'outputs', name: string) {
  const n = g.nodes.find((x) => x.id === node);
  const index = n ? n[side].findIndex((p) => p.name === name) : -1;
  if (index < 0) throw new Error(`no ${side} port ${node}.${name}`);
  return { node, index };
}

test('first visit: a non-modal invitation; "Not now" dismisses it for good', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await expect(invitation(page)).toBeVisible();
  // the card leaves the conversation usable
  const box = page.locator('[data-tour="agent"] textarea').first();
  expect(overlaps((await invitation(page).boundingBox())!, (await box.boundingBox())!)).toBe(false);
  await expect(invitation(page)).toContainText('Take the 3-minute tour');
  // non-modal: the app stays usable and nothing was focused
  await expect(invitation(page).getByRole('button', { name: 'Start the tour' })).not.toBeFocused();
  await expect(page.getByTestId('tutorial-card')).toHaveCount(0);
  await invitation(page).getByRole('button', { name: 'Not now' }).click();
  await expect(invitation(page)).toBeHidden();
  expect(await progress(page)).toBe('dismissed');
  await page.reload();
  await waitForProject(page);
  await expect(page.locator('[data-tour="statusbar"]')).toBeVisible();
  await expect(invitation(page)).toBeHidden();
  await expect(card(page)).toHaveCount(0);
});

test('the whole tutorial in a scratch graph, with real Ctrl+S and F5; the main graph stays untouched', async ({ page, hlg }) => {
  const mainBefore = await hlg.api.get('/api/graph?name=main');
  await page.goto(hlg.url);
  await invitation(page).getByRole('button', { name: 'Start the tour' }).click();

  // 1 — welcome; the scratch graph exists with an App node and is open
  await expectStep(page, 'welcome', 1);
  await expect(card(page)).toBeFocused();
  const fresh = await tutorialDoc(page);
  expect(fresh?.nodes).toEqual([expect.objectContaining({ id: 'app', type: 'output' })]);
  await expect(page.locator('[data-tour="graph:tutorial"]')).toBeVisible();
  await card(page).getByRole('button', { name: "Let's go" }).click();

  // 2 — explorer (spotlighted)
  await expectStep(page, 'explorer', 2);
  await expect(page.getByTestId('tutorial-cutout')).toHaveCount(1);
  await card(page).getByRole('button', { name: 'Next' }).click();

  // 3 — add a button: Next is blocked until the graph has one
  await expectStep(page, 'add-button', 3);
  await expect(card(page).getByRole('button', { name: 'Next' })).toBeDisabled();
  await expect(card(page).getByTestId('tutorial-hint')).toHaveText('Do it to continue');
  await expect(card(page).getByRole('button', { name: 'Skip this step' })).toBeVisible();
  // the done text stands for 0.9 s before the card moves on: recorded in the page (transient.ts), not polled
  const doneTexts = await recordTexts(page, '[data-testid="tutorial-card"] [data-testid="tutorial-done"]');
  await editTutorial(page, (g, defs) => addNode(g, createNode('ui/button', defs['ui/button'], { id: 'button1', position: { x: 80, y: 80 } })));
  await expect.poll(doneTexts).toContain('Button added!');

  // 4 — add a label (auto-advanced)
  await expectStep(page, 'add-label', 4);
  await editTutorial(page, (g, defs) => addNode(g, createNode('ui/label', defs['ui/label'], { id: 'label1', position: { x: 80, y: 260 } })));

  // 5 — wire button.clicked → label.text: the two nodes are ringed and the card stays off them
  await expectStep(page, 'wire-click', 5);
  await expect(page.getByTestId('tutorial-cutout')).toHaveCount(3);
  await expectCardClearOf(page, ['button1', 'label1']);
  await editTutorial(page, (g) => connect(g, port(g, 'button1', 'outputs', 'clicked'), port(g, 'label1', 'inputs', 'text')));

  // 6 — select the label on the canvas: the spotlight moves to the Inspector's action field
  await expectStep(page, 'label-action', 6);
  await canvasNode(page, 'label1').click();
  const field = page.locator('[data-tour="inspector-action"]');
  await expect(field).toBeVisible();
  await expect
    .poll(async () => {
      const box = await field.boundingBox();
      const hole = page.getByTestId('tutorial-cutout').first();
      const [x, y] = [Number(await hole.getAttribute('x')), Number(await hole.getAttribute('y'))];
      return !!box && Math.abs(x - (box.x - 6)) < 2 && Math.abs(y - (box.y - 6)) < 2;
    })
    .toBe(true);
  // write it for real: no jump to the next step while still typing — it goes on once the user leaves the field
  const textarea = field.getByRole('textbox', { name: 'Action' });
  await textarea.click();
  await page.keyboard.type('Show how many');
  await expect(card(page).getByTestId('tutorial-done')).toContainText('Nicely put');
  await page.keyboard.type(' times the button was clicked', { delay: 120 }); // slower than the advance pause
  await expect(card(page)).toHaveAttribute('data-step', 'label-action');
  await expect(textarea).toBeFocused();
  await card(page).getByRole('heading', { name: 'Say what it should do' }).click(); // leave the field
  expect((await tutorialDoc(page))?.nodes.find((n) => n.id === 'label1')?.action).toBe(LABEL_ACTION);

  // 7 — both elements into the App's content (a checklist)
  await expectStep(page, 'wire-app', 7);
  await expect(page.getByTestId('tutorial-cutout')).toHaveCount(4); // canvas, button, label, App
  await expectCardClearOf(page, ['button1', 'label1', 'app']);
  await editTutorial(page, (g) => connect(g, port(g, 'label1', 'outputs', 'element'), port(g, 'app', 'inputs', 'content')));
  await expect(card(page).getByRole('listitem').filter({ hasText: 'Label element' })).toHaveAttribute('data-done', 'true');
  await expect(card(page).getByRole('listitem').filter({ hasText: 'Button element' })).toHaveAttribute('data-done', 'false');
  await expect(card(page)).toHaveAttribute('data-step', 'wire-app');
  await editTutorial(page, (g) => connect(g, port(g, 'button1', 'outputs', 'element'), port(g, 'app', 'inputs', 'content')));

  // 8 — rewiring tip
  await expectStep(page, 'rewire-tip', 8);
  await expect(card(page)).toContainText('Shift-drag');
  await card(page).getByRole('button', { name: 'Next' }).click();

  // 9 — save with the real keyboard shortcut
  await expectStep(page, 'save', 9);
  await page.keyboard.press('Control+s');
  await expectStep(page, 'agent', 10);
  const saved = await hlg.api.get('/api/graph?name=tutorial');
  expect(saved.graph.nodes.map((n: { id: string }) => n.id).sort()).toEqual(['app', 'button1', 'label1']);

  // 10 — connect the agent: the step goes on by itself
  await expect(card(page)).toContainText('Read AGENTS.md and strictly follow it.');
  const hello = await hlg.client(['hello', '--name', 'Tutorial agent ✨']);
  expect(hello.code, hello.stderr).toBe(0);

  // 11 — compile with F5 (it builds the main graph)
  await expectStep(page, 'compile', 11);
  await page.keyboard.press('F5');

  // 12 — status bar, problems, preview spotlighted together; F5 built main, so the card offers the tutorial graph
  await expectStep(page, 'watch', 12);
  await expect(page.getByTestId('tutorial-cutout')).toHaveCount(3);
  await expect(card(page)).toContainText('main graph');
  await card(page).getByRole('button', { name: 'Compile the tutorial graph' }).click();
  await expect.poll(async () => (await hlg.api.get('/api/compiles')).compiles.map((c: { graph: string }) => c.graph)).toContain('tutorial');
  await expect(card(page).getByRole('button', { name: 'Compile the tutorial graph' })).toHaveCount(0);
  await expect(card(page)).toContainText('Click that button');
  await card(page).getByRole('button', { name: 'Next' }).click();

  // 13 — the end: keep the graph
  await expectStep(page, 'finish', 13);
  await expect(card(page).getByRole('button', { name: 'Documentation' })).toBeVisible();
  await expect(card(page).getByRole('button', { name: 'Keyboard shortcuts' })).toBeVisible();
  await card(page).getByRole('button', { name: 'Keep the tutorial graph' }).click();
  await expect(card(page)).toHaveCount(0);
  expect(await progress(page)).toBe('done');

  // compiles were requested for real: F5 → main, the card's button → the tutorial graph
  const { compiles } = await hlg.api.get('/api/compiles');
  expect(compiles.map((c: { graph: string }) => c.graph).sort()).toEqual(['main', 'tutorial']);
  // the main graph is untouched; the tutorial graph is kept
  const mainAfter = await hlg.api.get('/api/graph?name=main');
  expect(mainAfter.text).toBe(mainBefore.text);
  expect((await hlg.api.get('/api/graph?name=tutorial')).graph.nodes).toHaveLength(3);
  await page.reload();
  await waitForProject(page);
  await expect(invitation(page)).toBeHidden();
  await expect(card(page)).toHaveCount(0);
});

test('a reload resumes the tutorial (rewinding when the unsaved scratch graph was lost)', async ({ page, hlg }) => {
  page.on('dialog', (d) => void d.accept()); // "leave with unsaved changes?"
  await page.goto(hlg.url);
  await invitation(page).getByRole('button', { name: 'Start the tour' }).click();
  await card(page).getByRole('button', { name: "Let's go" }).click();
  await expectStep(page, 'explorer', 2);
  expect(await progress(page)).toBe('explorer');

  await page.reload();
  await expectStep(page, 'explorer', 2);
  await expect(invitation(page)).toBeHidden();
  expect((await tutorialDoc(page))?.nodes.map((n) => n.id)).toEqual(['app']);

  await card(page).getByRole('button', { name: 'Next' }).click();
  await expectStep(page, 'add-button', 3);
  await editTutorial(page, (g, defs) => addNode(g, createNode('ui/button', defs['ui/button'], { id: 'button1' })));
  await expectStep(page, 'add-label', 4);

  // the button was never saved: after the reload the tutorial goes back to "Add a Button"
  await page.reload();
  await expectStep(page, 'add-button', 3);
  expect((await tutorialDoc(page))?.nodes.map((n) => n.id)).toEqual(['app']);
});

test('Esc dismisses without asking; Help → Tutorial starts it again', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await invitation(page).getByRole('button', { name: 'Start the tour' }).click();
  await card(page).getByRole('button', { name: "Let's go" }).click();
  await expectStep(page, 'explorer', 2);
  await page.keyboard.press('Escape');
  await expect(card(page)).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0); // nothing asked
  expect(await progress(page)).toBe('dismissed');

  await page.reload();
  await waitForProject(page);
  await expect(page.locator('[data-tour="statusbar"]')).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await expect(invitation(page)).toBeHidden();

  await page.locator('[data-tour="menubar"]').getByRole('button', { name: 'Help' }).click();
  await page.getByRole('menuitem', { name: 'Tutorial' }).click();
  await expectStep(page, 'welcome', 1);
  expect(await progress(page)).toBe('welcome');
});

test('"Do it for me" builds the patch; "Delete it" removes the saved scratch graph with a commit', async ({ page, hlg }) => {
  const mainBefore = await hlg.api.get('/api/graph?name=main');
  await page.goto(hlg.url);
  await invitation(page).getByRole('button', { name: 'Start the tour' }).click();
  await card(page).getByRole('button', { name: "Let's go" }).click();
  await card(page).getByRole('button', { name: 'Next' }).click();
  const steps: Array<[string, number]> = [
    ['add-button', 3],
    ['add-label', 4],
    ['wire-click', 5],
    ['label-action', 6],
    ['wire-app', 7],
  ];
  for (const [id, n] of steps) {
    await expectStep(page, id, n);
    await card(page).getByRole('button', { name: 'Do it for me' }).click();
  }
  await expectStep(page, 'rewire-tip', 8);
  const doc = (await tutorialDoc(page))!;
  expect(doc.nodes.map((n) => n.type).sort()).toEqual(['output', 'ui/button', 'ui/label']);
  expect(doc.nodes.find((n) => n.type === 'ui/label')?.action).toBe(LABEL_ACTION);
  expect(doc.nodes.find((n) => n.id === 'app')?.inputs[0].connection).toEqual(['button1.element', 'label1.element']);

  await card(page).getByRole('button', { name: 'Next' }).click();
  await expectStep(page, 'save', 9);
  await page.keyboard.press('Control+s');
  await expectStep(page, 'agent', 10);
  await card(page).getByRole('button', { name: 'Next' }).click();
  await expectStep(page, 'compile', 11);
  await card(page).getByRole('button', { name: 'Compile this graph' }).click();
  await expectStep(page, 'watch', 12);
  expect((await hlg.api.get('/api/compiles')).compiles.map((c: { graph: string }) => c.graph)).toEqual(['tutorial']);
  await expect(card(page).getByRole('button', { name: 'Compile the tutorial graph' })).toHaveCount(0);
  await card(page).getByRole('button', { name: 'Next' }).click();
  await expectStep(page, 'finish', 13);
  await card(page).getByRole('button', { name: 'Delete it' }).click();
  await expect(card(page)).toHaveCount(0);

  await expect.poll(async () => (await hlg.api.get('/api/graphs')).graphs.map((g: { name: string }) => g.name)).not.toContain('tutorial');
  // the graph leaves the server's list when its file is removed, a moment before the commit lands
  // (git is slower on Windows): poll the history too
  await expect.poll(async () => (await hlg.api.get('/api/history')).commits[0]?.message ?? '').toContain('Remove the tutorial graph');
  expect((await hlg.api.get('/api/graph?name=main')).text).toBe(mainBefore.text);
  expect(await progress(page)).toBe('done');
});

test('on a laptop screen with the real Library: the card never hides the nodes to wire, rings stay in their panel, focus stays in the card', async ({
  page,
  hlg,
}) => {
  await page.setViewportSize({ width: 1280, height: 760 });
  await page.goto(hlg.url);
  await invitation(page).getByRole('button', { name: 'Start the tour' }).click();
  await card(page).getByRole('button', { name: "Let's go" }).click();
  await expectStep(page, 'explorer', 2);
  await card(page).getByRole('button', { name: 'Next' }).click();
  await expectStep(page, 'add-button', 3);
  // Next is disabled on this step: keyboard focus falls back to the card instead of getting lost
  await expect(card(page).getByRole('button', { name: 'Next' })).toBeDisabled();
  await expect(card(page)).toBeFocused();
  await page.keyboard.press('Escape'); // …so Esc still reaches the tutorial
  await expect(card(page)).toHaveCount(0);

  await page.locator('[data-tour="menubar"]').getByRole('button', { name: 'Help' }).click();
  await page.getByRole('menuitem', { name: 'Tutorial' }).click();
  await card(page).getByRole('button', { name: "Let's go" }).click();
  await card(page).getByRole('button', { name: 'Next' }).click();
  await expectStep(page, 'add-button', 3);
  const library = page.locator('[data-tour="library"]');
  // Library, canvas and the Library's "button" row are ringed
  await expect(page.getByTestId('tutorial-cutout')).toHaveCount(3);
  const buttonRow = library.locator('[data-item$=":ui/button"]').first();
  await expectRingAround(page, buttonRow, 2);
  await buttonRow.dblclick();
  await expectStep(page, 'add-label', 4);
  const labelRow = library.locator('[data-item$=":ui/label"]').first();
  await expectRingAround(page, labelRow, 2);
  await labelRow.dblclick();

  await expectStep(page, 'wire-click', 5);
  // a node cut off by the edge of the small canvas is brought into view
  await expectNodesInView(page, ['app', 'button1', 'label1']);
  await expectCardClearOf(page, ['button1', 'label1']);
  await card(page).getByRole('button', { name: 'Do it for me' }).click();

  await expectStep(page, 'label-action', 6);
  // every node is in view (the tutorial fitted the canvas): click the label for real
  await expectNodesInView(page, ['app', 'button1', 'label1']);
  await canvasNode(page, 'label1').click({ position: { x: 30, y: 12 } });
  // the action field is ringed inside the Inspector (clipped to it), never over the Preview below
  const inspector = (await page.locator('[data-tour="inspector"]').boundingBox())!;
  await expect
    .poll(async () => {
      const hole = page.getByTestId('tutorial-cutout').first();
      const y = Number(await hole.getAttribute('y'));
      const h = Number(await hole.getAttribute('height'));
      return y >= inspector.y - 7 && y + h <= inspector.y + inspector.height + 7 && h > 40;
    })
    .toBe(true);
  await card(page).getByRole('button', { name: 'Do it for me' }).click();

  await expectStep(page, 'wire-app', 7);
  await expectCardClearOf(page, ['button1', 'label1', 'app']);
  await card(page).getByRole('button', { name: 'Do it for me' }).click();
  await expectStep(page, 'rewire-tip', 8);
  const doc = (await tutorialDoc(page))!;
  expect(doc.nodes.map((n) => n.id).sort()).toEqual(['app', 'button1', 'label1']);
  expect(doc.nodes.find((n) => n.id === 'app')?.inputs[0].connection).toHaveLength(2);
});

test('a graph of the user called "tutorial" is left alone: the tour patches in "tutorial-2"', async ({ page, hlg }) => {
  const mine = { description: 'My workshop notes', nodes: [{ id: 'note', type: 'comment', action: 'Hello class', inputs: [], outputs: [] }] };
  await hlg.api.put('/api/graph?name=tutorial', { graph: mine });
  const before = (await hlg.api.get('/api/graph?name=tutorial')).text;
  await page.goto(hlg.url);
  await invitation(page).getByRole('button', { name: 'Start the tour' }).click();
  await expectStep(page, 'welcome', 1);
  await expect(page.locator('[data-tour="graph:tutorial-2"]')).toBeVisible();
  await card(page).getByRole('button', { name: "Let's go" }).click();
  await card(page).getByRole('button', { name: 'Next' }).click();
  await expectStep(page, 'add-button', 3);
  await card(page).getByRole('button', { name: 'Do it for me' }).click();
  await expectStep(page, 'add-label', 4);
  const scratch = await page.evaluate(() => window.__halugraph!.store.getState().graphs['tutorial-2']?.doc.nodes.map((n) => n.type).sort());
  expect(scratch).toEqual(['output', 'ui/button']);
  const own = await page.evaluate(() => window.__halugraph!.store.getState().graphs.tutorial);
  expect(own.dirty).toBe(false);
  expect(own.doc.nodes.map((n) => n.id)).toEqual(['note']);
  await page.keyboard.press('Control+s');
  await expect.poll(async () => (await hlg.api.get('/api/graphs')).graphs.map((g: { name: string }) => g.name)).toContain('tutorial-2');
  expect((await hlg.api.get('/api/graph?name=tutorial')).text).toBe(before);
});
