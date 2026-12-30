/**
 * The artist's journey, end to end, with the REAL mouse and keyboard (spec §7, §9): a fresh project →
 * open the main graph from the Explorer → drag a Button and a Label from the Library onto the canvas →
 * wire them by dragging handles → write the label's action in the Inspector → bulk-rewire (right-drag,
 * Shift+left-drag) → undo / redo → Ctrl+S (git commit + YAML on disk) → F5 with a scripted fake agent
 * (busy status bar, Compiles, Preview on its own origin) → an agent question answered in the UI → an
 * agent error in Problems that reveals its node → Quick open a node type, edit and save it → History.
 *
 * `window.__halugraph` is used for ASSERTIONS only; every user action goes through the real UI.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { parseGraphYaml, parseNodeTypeYaml } from '../src/shared/yaml';
import { expect, test, type HlgProject } from './fixtures';

type Pt = { x: number; y: number };

const LABEL_ACTION = 'Count the clicks and show the number, big ✨';

// ---- helpers ------------------------------------------------------------------------------------

const explorer = (page: Page) => page.locator('[data-tour="explorer"]');
const library = (page: Page) => page.locator('[data-tour="library"]');
const canvasOf = (page: Page, graph: string) => page.locator(`[data-tour="graph:${graph}"] [data-testid="graph-canvas"]`);
const nodeEl = (canvas: Locator, id: string) => canvas.locator(`.react-flow__node[data-id="${id}"]`);
const handle = (canvas: Locator, node: string, id: string) => canvas.locator(`.react-flow__node[data-id="${node}"] .react-flow__handle[data-handleid="${id}"]`);

/** Open a panel the way an artist does: the View menu. */
async function viewPanel(page: Page, title: string) {
  await page.locator('[data-tour="menubar"]').getByRole('button', { name: 'View' }).click();
  await page.getByRole('menuitem', { name: new RegExp(`^${title}`) }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
}

async function center(l: Locator): Promise<Pt> {
  await l.waitFor({ state: 'visible' });
  const b = await l.boundingBox();
  if (!b) throw new Error('element not visible');
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

async function drag(page: Page, from: Pt, to: Pt, button: 'left' | 'right' = 'left') {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down({ button });
  await page.mouse.move(from.x + 10, from.y + 12, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 14 });
  await page.mouse.up({ button });
}

/** The graph in the page's store (assertions only). */
function doc(page: Page, graph: string) {
  return page.evaluate((g) => window.__halugraph!.store.getState().graphs[g]?.doc ?? null, graph);
}

async function nodeIdsOfType(page: Page, graph: string, type: string): Promise<string[]> {
  return ((await doc(page, graph))?.nodes ?? []).filter((n) => n.type === type).map((n) => n.id);
}

/** Links of one port by name (assertions only). */
async function links(page: Page, graph: string, node: string, side: 'inputs' | 'outputs', port: string): Promise<string[]> {
  const d = await doc(page, graph);
  return d?.nodes.find((n) => n.id === node)?.[side].find((p) => p.name === port)?.connection ?? [];
}

/** Handle id ("in:0" / "out:2") of a port by name, from the node type as the canvas lays it out. */
async function portHandle(page: Page, graph: string, node: string, side: 'inputs' | 'outputs', port: string): Promise<string> {
  const d = await doc(page, graph);
  const n = d?.nodes.find((x) => x.id === node);
  const i = n ? n[side].findIndex((p) => p.name === port) : -1;
  if (i < 0) throw new Error(`no ${side} port ${node}.${port}`);
  return `${side === 'inputs' ? 'in' : 'out'}:${i}`;
}

/**
 * A screen point over the empty pane of the canvas, nearest to (fx, fy) of its box, around which a
 * `w`×`h` footprint (a node dropped there) is empty too — not over a node, a wire, the minimap or the
 * zoom controls.
 */
async function emptySpot(page: Page, canvas: Locator, where: { fx: number; fy: number }, w = 300, h = 180): Promise<Pt> {
  // The taller default bottom panel (spec §7 "The bottom panel") leaves less canvas: like an artist, zoom out a
  // step when there is no room, and look again (the viewport transform changes; no fixed wait).
  for (let zoomOuts = 0; ; zoomOuts++) {
    const b = (await canvas.boundingBox())!;
    const spot = await page.evaluate(
      ({ b, where, w, h }) => {
        const cands: Array<{ x: number; y: number; d: number }> = [];
        for (let yi = 0; yi <= 20; yi++)
          for (let xi = 0; xi <= 24; xi++) {
            const x = b.x + 40 + ((b.width - 80) * xi) / 24;
            const y = b.y + 40 + ((b.height - 80) * yi) / 20;
            cands.push({ x, y, d: Math.hypot(x - (b.x + b.width * where.fx), y - (b.y + b.height * where.fy)) });
          }
        cands.sort((a, c) => a.d - c.d);
        const pane = (x: number, y: number) => document.elementFromPoint(x, y)?.classList.contains('react-flow__pane') ?? false;
        for (const { x, y } of cands) {
          let clear = true;
          for (let dy = -40; dy <= h && clear; dy += 20) for (let dx = -40; dx <= w && clear; dx += 20) clear = pane(x + dx, y + dy);
          if (clear) return { x, y };
        }
        return null;
      },
      { b, where, w, h },
    );
    if (spot) return spot;
    if (zoomOuts >= 3) throw new Error('no empty spot on the canvas (also after zooming out 3 steps)');
    const viewport = canvas.locator('.react-flow__viewport');
    const before = await viewport.evaluate((el) => (el as HTMLElement).style.transform);
    await canvas.locator('.react-flow__controls-zoomout').click();
    await expect.poll(() => viewport.evaluate((el) => (el as HTMLElement).style.transform)).not.toBe(before);
  }
}

function git(hlg: HlgProject, args: string[]): string {
  return execFileSync('git', args, { cwd: hlg.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// ---- the journey ----------------------------------------------------------------------------------

test('the artist journey: patch → save → compile → preview → talk with the agent → edit a node type → history', async ({ page, hlg }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1920, height: 1200 });

  // A fresh project: the UI loads.
  await page.goto(hlg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  await expect(page.locator('[data-tour="statusbar"]')).toBeVisible();
  const commitsAtStart = git(hlg, ['rev-list', '--count', 'HEAD']).trim();

  // Open the main graph from the Explorer (double-click its row).
  await viewPanel(page, 'Explorer');
  const graphsTree = explorer(page).getByRole('tree', { name: 'Graphs' });
  const mainRow = graphsTree.locator('[data-path="main"][data-kind="leaf"]');
  await expect(mainRow).toBeVisible();
  await mainRow.dblclick();
  const canvas = canvasOf(page, 'main');
  await expect(nodeEl(canvas, 'app')).toBeVisible();

  // Drag a Button and a Label from the Library onto the canvas (native HTML5 drag and drop).
  await viewPanel(page, 'Library');
  const search = library(page).getByRole('combobox', { name: 'Search node types' });
  await search.fill('button');
  const buttonRow = library(page).locator('[data-type="ui/button"]').first();
  await expect(buttonRow).toBeVisible();
  const dropButton = await emptySpot(page, canvas, { fx: 0.3, fy: 0.75 });
  const cb = (await canvas.boundingBox())!;
  await buttonRow.dragTo(canvas, { targetPosition: { x: dropButton.x - cb.x, y: dropButton.y - cb.y } });
  await expect.poll(() => nodeIdsOfType(page, 'main', 'ui/button')).toHaveLength(1);
  const [button] = await nodeIdsOfType(page, 'main', 'ui/button');
  await expect(nodeEl(canvas, button)).toBeVisible();
  const near = async (id: string, p: Pt) => {
    const b = (await nodeEl(canvas, id).boundingBox())!;
    return Math.abs(b.x - p.x) < 80 && Math.abs(b.y - p.y) < 80;
  };
  expect(await near(button, dropButton), 'the button lands where it was dropped').toBe(true);

  await search.fill('label');
  const labelRow = library(page).locator('[data-type="ui/label"]').first();
  await expect(labelRow).toBeVisible();
  const dropLabel = await emptySpot(page, canvas, { fx: 0.6, fy: 0.8 });
  await labelRow.dragTo(canvas, { targetPosition: { x: dropLabel.x - cb.x, y: dropLabel.y - cb.y } });
  await expect.poll(() => nodeIdsOfType(page, 'main', 'ui/label')).toHaveLength(1);
  const [label] = await nodeIdsOfType(page, 'main', 'ui/label');
  await expect(nodeEl(canvas, label)).toBeVisible();
  expect(await near(label, dropLabel), 'the label lands where it was dropped').toBe(true);

  // Wire button.clicked → label.text and label.element → App.content by dragging handles.
  await drag(page, await center(handle(canvas, button, await portHandle(page, 'main', button, 'outputs', 'clicked'))), await center(handle(canvas, label, await portHandle(page, 'main', label, 'inputs', 'text'))));
  await expect.poll(() => links(page, 'main', button, 'outputs', 'clicked')).toEqual([`${label}.text`]);
  await drag(page, await center(handle(canvas, label, await portHandle(page, 'main', label, 'outputs', 'element'))), await center(handle(canvas, 'app', 'in:0')));
  await expect.poll(() => links(page, 'main', 'app', 'inputs', 'content')).toEqual([`${label}.element`]);
  await expect(canvas.locator('.react-flow__edge')).toHaveCount(2);

  // Select the label and write its action in the Inspector.
  await nodeEl(canvas, label).locator('.hlg-node__header').click();
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection)).toMatchObject({ graph: 'main', nodes: [label] });
  const inspector = page.locator('[data-tour="inspector"]');
  const action = inspector.locator('[data-tour="inspector-action"]').getByRole('textbox', { name: 'Action' });
  await action.click();
  await page.keyboard.type(LABEL_ACTION);
  await page.keyboard.press('Tab'); // leave the field: the action is applied
  await expect.poll(async () => (await doc(page, 'main'))?.nodes.find((n) => n.id === label)?.action).toBe(LABEL_ACTION);
  await expect(nodeEl(canvas, label)).toContainText('Count the clicks');

  // Bulk rewire: right-drag App.content's wires onto App.title — and Shift+left-drag them back.
  await drag(page, await center(handle(canvas, 'app', 'in:0')), await center(handle(canvas, 'app', 'in:1')), 'right');
  await expect.poll(() => links(page, 'main', 'app', 'inputs', 'title')).toEqual([`${label}.element`]);
  expect(await links(page, 'main', 'app', 'inputs', 'content')).toEqual([]);
  await expect(page.getByRole('menu')).toHaveCount(0); // a right-DRAG opens no menu
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual([label]); // a port gesture leaves the selection alone
  await page.keyboard.down('Shift');
  await drag(page, await center(handle(canvas, 'app', 'in:1')), await center(handle(canvas, 'app', 'in:0')));
  await page.keyboard.up('Shift');
  await expect.poll(() => links(page, 'main', 'app', 'inputs', 'content')).toEqual([`${label}.element`]);
  expect(await links(page, 'main', 'app', 'inputs', 'title')).toEqual([]);
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual([label]); // a port gesture leaves the selection alone

  // Undo / redo with the keyboard: Ctrl+Z puts the wire back on title, Ctrl+Shift+Z on content again.
  await expect(canvas).toBeFocused();
  await page.keyboard.press('Control+z');
  await expect.poll(() => links(page, 'main', 'app', 'inputs', 'title')).toEqual([`${label}.element`]);
  expect(await links(page, 'main', 'app', 'inputs', 'content')).toEqual([]);
  await page.keyboard.press('Control+Shift+z');
  await expect.poll(() => links(page, 'main', 'app', 'inputs', 'content')).toEqual([`${label}.element`]);
  expect(await links(page, 'main', 'app', 'inputs', 'title')).toEqual([]);

  // Ctrl+S → a new git commit, and the YAML on disk has the patch.
  const toolbar = page.getByRole('toolbar', { name: 'Graph main' });
  await expect(toolbar.getByTestId('graph-dirty')).toHaveAttribute('data-dirty', 'true');
  await page.keyboard.press('Control+s');
  await expect(page.getByText(/Saved — commit [0-9a-f]{7}/).first()).toBeVisible();
  await expect(toolbar.getByTestId('graph-dirty')).toHaveAttribute('data-dirty', 'false');
  expect(Number(git(hlg, ['rev-list', '--count', 'HEAD']))).toBe(Number(commitsAtStart) + 1);
  expect(git(hlg, ['log', '-1', '--name-only', '--format=%s'])).toContain('graphs/main.yml');
  expect(git(hlg, ['status', '--porcelain', '--', 'graphs'])).toBe('');
  const onDisk = parseGraphYaml(readFileSync(join(hlg.root, 'graphs', 'main.yml'), 'utf8')).value!;
  const saved = (id: string) => onDisk.nodes.find((n) => n.id === id)!;
  expect(saved(button).type).toBe('ui/button');
  expect(saved(label).action).toBe(LABEL_ACTION);
  expect(saved(button).outputs.find((p) => p.name === 'clicked')!.connection).toEqual([`${label}.text`]);
  expect(saved('app').inputs.find((p) => p.name === 'content')!.connection).toEqual([`${label}.element`]);

  // F5 → the fake agent (the project's python client) runs the compile.
  const hello = await hlg.client(['hello', '--name', 'Journey agent']);
  expect(hello.code, hello.stderr).toBe(0);
  const statusbar = page.locator('[data-tour="statusbar"]');
  await expect(statusbar).toContainText(/Agent (connected|waiting)/);
  await expect(statusbar).not.toContainText('Journey agent'); // the page never names the program
  const waiting = hlg.client(['wait', '--timeout', '60'], { timeoutMs: 90_000 });
  await expect(statusbar).toHaveAttribute('data-busy', 'false');
  await page.keyboard.press('F5');
  const ev = await waiting;
  expect(ev.code, ev.stderr).toBe(0);
  expect(ev.json).toMatchObject({ type: 'compile', graph: 'main' });
  const id: string = ev.json.compileId;
  await expect(statusbar).toHaveAttribute('data-busy', 'true');
  await expect(statusbar.getByTestId('busy-bar')).toBeVisible();
  expect((await hlg.client(['compile', 'start', id])).code).toBe(0);
  expect((await hlg.client(['compile', 'progress', id, 'Writing the counter ✨', '--progress', '0.5'])).code).toBe(0);
  await expect(statusbar).toContainText('Writing the counter ✨');
  const buildDir = join(hlg.root, ev.json.paths.build);
  mkdirSync(buildDir, { recursive: true });
  writeFileSync(join(buildDir, 'index.html'), '<!doctype html><title>Clicker</title><button>Click me</button><h1 id="count">0</h1>');
  const done = await hlg.client(['compile', 'done', id, '--summary', 'a click counter']);
  expect(done.code, done.stderr).toBe(0);
  await expect(page.getByText(`Build ${id} ready — a click counter`).first()).toBeVisible();
  await expect(statusbar).toHaveAttribute('data-busy', 'false');
  await expect(statusbar.getByTestId('busy-bar')).toHaveCount(0);
  await expect(statusbar).not.toContainText('Writing the counter ✨');

  // Compiles shows it succeeded.
  await viewPanel(page, 'Compiles');
  const compileRow = page.locator('[data-tour="compiles"]').getByTestId(`compile-row-${id}`);
  await expect(compileRow).toContainText('Succeeded');
  await expect(compileRow).toContainText('a click counter');

  // The Preview (its own origin) shows the build.
  const iframe = page.locator('[data-tour="preview"] iframe[title="App preview"]');
  await expect(iframe).toBeVisible();
  const src = new URL((await iframe.getAttribute('src'))!, hlg.url);
  expect(src.origin).not.toBe(new URL(hlg.url).origin);
  expect(src.origin).toBe(new URL(hlg.previewBaseUrl).origin);
  await expect(page.frameLocator('[data-tour="preview"] iframe[title="App preview"]').locator('h1#count')).toHaveText('0');

  // The agent asks a question (in the background); the answer given in the UI comes back to it.
  const asking = hlg.client(['ask', 'Which **glow** should the counter have?', '--choice', 'Pink', '--choice', 'Blue', '--title', 'Glow colour', '--timeout', '60'], { timeoutMs: 90_000 });
  const dialog = page.getByRole('dialog', { name: 'Glow colour' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Which glow should the counter have?');
  await dialog.getByRole('button', { name: 'Pink' }).click();
  await expect(dialog).toHaveCount(0);
  const answer = await asking;
  expect(answer.code, answer.stderr).toBe(0);
  expect(answer.json).toMatchObject({ status: 'answered', action: 'Pink' });

  // An agent error on the label shows in Problems; clicking it reveals and selects the node.
  await canvas.click({ position: { x: 5, y: 5 } }); // clear the selection (click the empty pane corner)
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual([]);
  const inView = async (id: string) => {
    const n = await nodeEl(canvas, id).boundingBox();
    const c = (await canvas.boundingBox())!;
    return !!n && n.x >= c.x && n.y >= c.y && n.x + n.width <= c.x + c.width && n.y + n.height <= c.y + c.height;
  };
  const spot = await emptySpot(page, canvas, { fx: 0.05, fy: 0.1 }, 20, 20);
  await drag(page, spot, { x: spot.x + 800, y: spot.y + 600 }, 'right'); // pan the label out of view
  await expect.poll(() => inView(label)).toBe(false);
  const err = await hlg.client(['error', 'The counter never resets ✨', '--graph', 'main', '--node', label]);
  expect(err.code, err.stderr).toBe(0);
  await viewPanel(page, 'Problems');
  const problem = page.locator('[data-tour="problems"]').getByRole('treeitem').filter({ hasText: 'The counter never resets ✨' });
  await expect(problem).toBeVisible();
  await problem.click();
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection)).toMatchObject({ graph: 'main', nodes: [label] });
  await expect.poll(() => inView(label)).toBe(true);
  await expect(nodeEl(canvas, label)).toHaveClass(/selected/);

  // Quick open (Ctrl+P) the label's node type, edit its description, save → YAML on disk.
  await page.keyboard.press('Control+p');
  await page.keyboard.type('ui/label');
  await page.keyboard.press('Enter');
  const typeEditor = page.locator('[data-tour="node:ui/label"]');
  await expect(typeEditor).toBeVisible();
  const description = typeEditor.getByLabel('Description', { exact: true });
  await description.click();
  await page.keyboard.press('Control+a');
  await page.keyboard.type('Shows text, a value or a click count ✨');
  await expect(typeEditor.getByText('Unsaved', { exact: true })).toBeVisible();
  await page.keyboard.press('Control+s');
  await expect(typeEditor.getByText('Unsaved', { exact: true })).toBeHidden();
  await expect.poll(() => parseNodeTypeYaml(readFileSync(join(hlg.root, 'nodes', 'ui', 'label.yaml'), 'utf8'), 'ui/label').value?.description).toBe('Shows text, a value or a click count ✨');
  expect(git(hlg, ['log', '-1', '--name-only', '--format=%s'])).toContain('nodes/ui/label.yaml');

  // History lists the commits: the node type save, the graph save and the initial commit.
  await viewPanel(page, 'History');
  const rows = page.locator('[data-tour="history"]').getByRole('listitem');
  await expect(rows.first()).toContainText('ui/label');
  await expect(rows.first()).toContainText('HEAD');
  await expect(rows.filter({ hasText: /graphs.*main/ })).toHaveCount(1);
  await expect(rows.last()).toContainText('halugraph: initialize project');
  const total = Number(git(hlg, ['rev-list', '--count', 'HEAD']));
  await expect(rows).toHaveCount(total);
});

// ---- details the journey ran into ----------------------------------------------------------------

/** A selected node's wires are raised above the other nodes: here `a.element → c.text` runs straight across `b`'s `text` port. */
const CROSSING = `description: a wire across a port
nodes:
  - id: a
    type: ui/button
    position: { x: 0, y: 100 }
    inputs:
      - name: label
        connection: ""
      - name: enabled
        connection: ""
    outputs:
      - name: element
        connection: c.text
      - name: clicked
        connection: ""
      - name: pressed
        connection: ""
  - id: b
    type: ui/label
    position: { x: 420, y: 100 }
    inputs:
      - name: text
        connection: ""
    outputs:
      - name: element
        connection: ""
  - id: c
    type: ui/label
    position: { x: 840, y: 100 }
    inputs:
      - name: text
        connection: a.element
    outputs:
      - name: element
        connection: ""
`;

test('a port under a raised wire can still be wired (press on the port, not the wire); Shift+drag there carries its wires', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=crossing', { text: CROSSING }); // setup: the graph under test
  await page.goto(hlg.url);
  await viewPanel(page, 'Explorer');
  await explorer(page).getByRole('tree', { name: 'Graphs' }).locator('[data-path="crossing"][data-kind="leaf"]').dblclick();
  const canvas = canvasOf(page, 'crossing');
  await expect(canvas.locator('.react-flow__edge')).toHaveCount(1);
  // select `a`: its wire is raised above `b`
  await nodeEl(canvas, 'a').locator('.hlg-node__header').click();
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual(['a']);
  const port = await center(handle(canvas, 'b', 'in:0'));
  // precondition: the wire really is on top of b's port
  await expect
    .poll(() => page.evaluate((p) => (document.elementFromPoint(p.x, p.y)?.closest('.react-flow__edge') ? 'wire on top' : 'port on top'), port))
    .toBe('wire on top');
  // a drag from the port to a.pressed makes a new wire (the raised wire under the pointer is left alone)
  await drag(page, port, await center(handle(canvas, 'a', 'out:2')));
  await expect.poll(() => links(page, 'crossing', 'a', 'outputs', 'pressed')).toEqual(['b.text']);
  expect(await links(page, 'crossing', 'a', 'outputs', 'element')).toEqual(['c.text']);
  // Shift+drag from that port (still under the raised wire) carries its wire to c.text
  await nodeEl(canvas, 'a').locator('.hlg-node__header').click();
  await page.keyboard.down('Shift');
  await drag(page, port, await center(handle(canvas, 'c', 'in:0')));
  await page.keyboard.up('Shift');
  await expect.poll(() => links(page, 'crossing', 'c', 'inputs', 'text')).toEqual(['a.element', 'a.pressed']);
  expect(await links(page, 'crossing', 'b', 'inputs', 'text')).toEqual([]);
});

test('a node added from the Library on a small canvas lands fully in view, clear of the minimap; so does Fit view', async ({ page, hlg }) => {
  const corner = (id: string, x: number, y: number) => ({ id, type: 'ui/slider', position: { x, y }, inputs: [], outputs: [] });
  await hlg.api.put('/api/graph?name=corners', { graph: { description: 'four corners', nodes: [corner('nw', 0, 0), corner('ne', 1400, 0), corner('sw', 0, 900), corner('se', 1400, 900)] } }); // setup
  await page.setViewportSize({ width: 1280, height: 760 });
  await page.goto(hlg.url);
  await viewPanel(page, 'Explorer');
  await explorer(page).getByRole('tree', { name: 'Graphs' }).locator('[data-path="main"][data-kind="leaf"]').dblclick();
  const canvas = canvasOf(page, 'main');
  await expect(nodeEl(canvas, 'app')).toBeVisible();
  await viewPanel(page, 'Library');
  const search = library(page).getByRole('combobox', { name: 'Search node types' });
  const box = async (l: Locator) => (await l.boundingBox())!;
  for (const [query, type] of [
    ['button', 'ui/button'],
    ['label', 'ui/label'],
    ['slider', 'ui/slider'],
  ] as const) {
    await search.fill(query);
    await expect(library(page).locator(`[data-type="${type}"]`).first()).toBeVisible();
    await search.press('Enter');
    await expect.poll(() => nodeIdsOfType(page, 'main', type)).toHaveLength(1);
    const [id] = await nodeIdsOfType(page, 'main', type);
    await expect
      .poll(async () => {
        const n = await box(nodeEl(canvas, id));
        const c = await box(canvas);
        const m = await box(canvas.locator('.react-flow__minimap'));
        const inView = n.x >= c.x && n.y >= c.y && n.x + n.width <= c.x + c.width && n.y + n.height <= c.y + c.height;
        const underMinimap = n.x < m.x + m.width && n.x + n.width > m.x && n.y < m.y + m.height && n.y + n.height > m.y;
        return inView && !underMinimap ? 'visible' : `${id} ${inView ? 'under the minimap' : 'out of view'}`;
      })
      .toBe('visible');
  }
  // Fit view (F) keeps every node clear of the minimap too — nodes in all four corners of a graph
  await viewPanel(page, 'Explorer');
  await explorer(page).getByRole('tree', { name: 'Graphs' }).locator('[data-path="corners"][data-kind="leaf"]').dblclick();
  const corners = canvasOf(page, 'corners');
  await expect(corners.locator('.react-flow__node')).toHaveCount(4);
  await corners.click({ position: { x: 5, y: 5 } }); // the keyboard goes to the canvas (empty pane corner)
  await page.keyboard.press('f');
  const minimapClear = async () => {
    const m = await box(corners.locator('.react-flow__minimap'));
    const c = await box(corners);
    for (const n of await corners.locator('.react-flow__node').all()) {
      const b = await box(n);
      if (b.x < c.x || b.y < c.y || b.x + b.width > c.x + c.width || b.y + b.height > c.y + c.height) return 'a node out of view';
      if (b.x < m.x + m.width && b.x + b.width > m.x && b.y < m.y + m.height && b.y + b.height > m.y) return 'a node under the minimap';
    }
    return 'clear';
  };
  await expect.poll(minimapClear).toBe('clear');
});
