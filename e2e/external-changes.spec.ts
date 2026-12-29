/**
 * Graphs and node types changed on disk by someone else — the agent, an editor, git — reach the open UI
 * (spec §5.5, §7.2), with the server watching files by native events (`--no-poll`) and by polling
 * (`--poll`):
 *
 * - every kind of writer reloads an open graph's CANVAS (in place; a temp file renamed over it, as Claude
 *   Code's Write tool saves; delete + create; `git checkout`), keeping viewport and selection, one undo
 *   step each; a graph in a subfolder and a node type with its editor open too;
 * - a graph deleted and written again seconds later keeps its tab ("Graph not found" meanwhile);
 * - a graph the agent renamed keeps its tab too, but is no longer the agent message context, and "Compile
 *   active graph" is off for it;
 * - an outside revert to the version the UI just saved (UI save A, agent B, `git checkout` A) is reloaded;
 * - messaging the agent saves unsaved edits first, so the agent's edit then reloads instead of becoming a
 *   "changed on disk" conflict;
 * - the agent's change is merged into unsaved edits made while it works; the same thing changed on both sides is a
 *   conflict (Keep mine / Reload); a save sent before the page heard of the change never overwrites it.
 *
 * The agent's file writes are done here with `fs` (the agent edits YAML files itself; the client has no
 * write command); the agent's message is read with the project's client (`wait`).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { parseGraphYaml, serializeGraphYaml } from '../src/shared/yaml';
import { expect, test, type HlgProject } from './fixtures';

const file = (hlg: HlgProject, rel: string) => path.join(hlg.root, rel);
const read = (hlg: HlgProject, rel: string) => fs.readFileSync(file(hlg, rel), 'utf8');

/** A comment node to append to a graph file (its `nodes:` list is the file's last key). */
function probeNode(id: string, y = 520): string {
  return `  - id: ${id}\n    type: comment\n    action: probe ${id}\n    position: { x: 40, y: ${y} }\n`;
}

function withProbe(text: string, id: string): string {
  return `${text.endsWith('\n') ? text : `${text}\n`}${probeNode(id)}`;
}

let tmpSeq = 0;

/** How Claude Code's Write tool (and many editors) save: a temp file next to it, renamed over the file. */
function writeByRename(target: string, text: string): void {
  const tmp = `${target}.tmp.${process.pid}.${(0x5eed00 + ++tmpSeq).toString(16)}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, target);
}

function git(hlg: HlgProject, args: string[]): string {
  return execFileSync('git', args, { cwd: hlg.root, encoding: 'utf8' });
}

async function openGraph(page: Page, hlg: HlgProject, name: string): Promise<Locator> {
  await page.goto(hlg.url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate((n) => window.__halugraph!.workbench.openGraph(n), name);
  const canvas = page.locator(`[data-tour="graph:${name}"] [data-testid="graph-canvas"]`);
  await expect(canvas.locator('.react-flow__node').first()).toBeVisible();
  return canvas;
}

const nodeOn = (canvas: Locator, id: string) => canvas.locator(`.react-flow__node[data-id="${id}"]`);

function graphState(page: Page, name: string) {
  return page.evaluate((n) => {
    const g = window.__halugraph!.store.getState().graphs[n];
    return g ? { dirty: g.dirty, conflict: g.conflict, ids: g.doc.nodes.map((x) => x.id), undo: g.past.length } : null;
  }, name);
}

const viewport = (page: Page, name: string) => page.locator(`[data-tour="graph:${name}"] .react-flow__viewport`).getAttribute('style');

/** Drag node `id` by (dx, dy) screen pixels with the real mouse: an unsaved edit. */
async function dragNode(page: Page, canvas: Locator, id: string, dx: number, dy: number): Promise<void> {
  const box = (await nodeOn(canvas, id).boundingBox())!;
  const from = { x: box.x + box.width / 2, y: box.y + 14 };
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + dx / 2, from.y + dy / 2, { steps: 4 });
  await page.mouse.move(from.x + dx, from.y + dy, { steps: 4 });
  await page.mouse.up();
}

const CHANGED_BANNER = 'This graph changed on disk while you have unsaved edits.';

const position = (page: Page, id: string) => page.evaluate((n) => window.__halugraph!.store.getState().graphs.main.doc.nodes.find((x) => x.id === n)!.position, id);

/** An unsaved edit of the App node's action in `main`. */
async function editAppAction(page: Page, action: string): Promise<void> {
  await page.evaluate((text) => {
    window.__halugraph!.store.getState().updateGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'app' ? { ...n, action: text } : n)) }));
  }, action);
}

/** The graph file with another action of the App node (as the agent writes it). */
function withAppAction(text: string, action: string): string {
  const graph = parseGraphYaml(text, 'main').value;
  return serializeGraphYaml({ ...graph, nodes: graph.nodes.map((n) => (n.id === 'app' ? { ...n, action } : n)) });
}

for (const mode of ['native', 'poll'] as const) {
  test.describe(`watching by ${mode === 'poll' ? 'polling' : 'native events'}`, () => {
    test.use({ serverArgs: [mode === 'poll' ? '--poll' : '--no-poll'] });

    test('an open graph follows every outside writer — canvas updated, viewport and selection kept, one undo step each', async ({ page, hlg }) => {
      const canvas = await openGraph(page, hlg, 'main');
      await nodeOn(canvas, 'app').click();
      await expect(nodeOn(canvas, 'app')).toHaveClass(/selected/);
      const view = await viewport(page, 'main');
      const committed = read(hlg, 'graphs/main.yml');
      const target = file(hlg, 'graphs/main.yml');

      // in place
      fs.writeFileSync(target, withProbe(committed, 'inplace'));
      await expect(nodeOn(canvas, 'inplace')).toBeVisible();
      // a temp file renamed over it
      writeByRename(target, withProbe(read(hlg, 'graphs/main.yml'), 'renamed'));
      await expect(nodeOn(canvas, 'renamed')).toBeVisible();
      // delete + create
      const next = withProbe(read(hlg, 'graphs/main.yml'), 'recreated');
      fs.unlinkSync(target);
      fs.writeFileSync(target, next);
      await expect(nodeOn(canvas, 'recreated')).toBeVisible();
      // git checkout of the file: back to the committed version
      git(hlg, ['checkout', '--', 'graphs/main.yml']);
      await expect(nodeOn(canvas, 'inplace')).toHaveCount(0);
      await expect(nodeOn(canvas, 'recreated')).toHaveCount(0);

      expect(await graphState(page, 'main')).toEqual({ dirty: false, conflict: false, ids: ['start', 'app'], undo: 4 });
      expect(await viewport(page, 'main')).toBe(view);
      await expect(nodeOn(canvas, 'app')).toHaveClass(/selected/);
      // each reload is an undo step: Ctrl+Z brings the agent's last version back
      await nodeOn(canvas, 'app').click();
      await page.keyboard.press('Control+z');
      await expect(nodeOn(canvas, 'recreated')).toBeVisible();
    });

    // the delete grace (UNLINK_GRACE_MS, 1.5 s): a file deleted and written back a moment later (an agent's `rm` then
    // write, `git stash` / `pop`) is one reload — no tab closed, no "Graph not found" flash, one undo step. The
    // 400 ms gap is longer than the watcher's own coalescing of a delete + create, and well inside the grace.
    test('a graph deleted and written back within the grace reloads as one undo step, with no "Graph not found" flash', async ({ page, hlg }) => {
      const canvas = await openGraph(page, hlg, 'main');
      await page.evaluate(() => {
        const w = window as unknown as { __notFoundSeen: number };
        w.__notFoundSeen = 0;
        new MutationObserver(() => {
          if (document.body.textContent?.includes('Graph not found')) w.__notFoundSeen++;
        }).observe(document.body, { childList: true, subtree: true, characterData: true });
      });
      const before = (await graphState(page, 'main'))!.undo;
      const target = file(hlg, 'graphs/main.yml');
      const next = withProbe(read(hlg, 'graphs/main.yml'), 'graceback');
      fs.unlinkSync(target);
      await page.waitForTimeout(400);
      fs.writeFileSync(target, next);
      await expect(nodeOn(canvas, 'graceback')).toBeVisible();
      expect(await graphState(page, 'main')).toMatchObject({ dirty: false, conflict: false, undo: before + 1 });
      expect(await page.evaluate(() => (window as unknown as { __notFoundSeen: number }).__notFoundSeen)).toBe(0);
    });

    test('a graph in a subfolder and a node type with its editor open follow outside writes', async ({ page, hlg }) => {
      const canvas = await openGraph(page, hlg, 'examples/hello-button');
      const rel = 'graphs/examples/hello-button.yml';
      fs.writeFileSync(file(hlg, rel), withProbe(read(hlg, rel), 'subprobe'));
      await expect(nodeOn(canvas, 'subprobe')).toBeVisible();
      expect(await graphState(page, 'examples/hello-button')).toMatchObject({ dirty: false, conflict: false });

      await page.evaluate(() => window.__halugraph!.workbench.openNodeType('ui/button'));
      const editor = page.locator('[data-tour="node:ui/button"]');
      await expect(editor.getByText('A clickable button that sends a bang when clicked').first()).toBeVisible();
      const typeFile = file(hlg, 'nodes/ui/button.yaml');
      writeByRename(typeFile, read(hlg, 'nodes/ui/button.yaml').replace('A clickable button that sends a bang when clicked', 'A button the agent rewrote'));
      await expect(editor.getByText('A button the agent rewrote').first()).toBeVisible();
      expect(await page.evaluate(() => window.__halugraph!.store.getState().nodeTypes['ui/button'].dirty)).toBe(false);
    });

    test('a graph deleted on disk and written again seconds later keeps its tab — "Graph not found" meanwhile, then the canvas', async ({ page, hlg }) => {
      const canvas = await openGraph(page, hlg, 'main');
      const tab = page.locator('[data-tour="graph:main"]');
      const text = withProbe(read(hlg, 'graphs/main.yml'), 'back');
      fs.unlinkSync(file(hlg, 'graphs/main.yml'));
      // (an agent's `rm` then a separate write, `git stash` / `pop`)
      await expect(tab.getByText('Graph not found')).toBeVisible();
      await expect(tab.getByText(/If its file comes back, it shows here again/)).toBeVisible();
      fs.writeFileSync(file(hlg, 'graphs/main.yml'), text);
      await expect(nodeOn(canvas, 'back')).toBeVisible();
      await expect(tab.getByText('Graph not found')).toHaveCount(0);
      expect(await graphState(page, 'main')).toMatchObject({ dirty: false, conflict: false, ids: ['start', 'app', 'back'] });
    });

    test('the agent renames the open graph: its tab stays, but the next message has no context for it and "Compile active graph" is off', async ({ page, hlg }) => {
      await openGraph(page, hlg, 'examples/hello-button');
      const tab = page.locator('[data-tour="graph:examples/hello-button"]');
      // what an agent does for "rename this graph"
      fs.renameSync(file(hlg, 'graphs/examples/hello-button.yml'), file(hlg, 'graphs/examples/greeter.yml'));
      await expect(tab.getByText('Graph not found')).toBeVisible();
      await expect.poll(() => page.evaluate(() => Object.hasOwn(window.__halugraph!.store.getState().graphs, 'examples/greeter'))).toBe(true);
      // the dead tab is still the focused editor…
      expect(await page.evaluate(() => window.__halugraph!.store.getState().activeGraph)).toBe('examples/hello-button');

      // …but not a graph to talk about: no context chip, and the message reaches the agent without it
      await page.evaluate(() => window.__halugraph!.workbench.showPanel('agent'));
      const agent = page.locator('[data-tour="agent"]');
      const box = agent.getByRole('textbox', { name: 'Message to the agent' });
      await expect(box).toBeVisible();
      await expect(agent.getByRole('button', { name: /^Context:/ })).toHaveCount(0);
      await box.fill('Rename it back');
      await box.press('Enter');
      await expect(box).toHaveValue('');
      const got = await hlg.client(['wait', '--timeout', '10']);
      expect(got.code, got.stderr).toBe(0);
      expect(got.json).toMatchObject({ type: 'message', text: 'Rename it back' });
      expect((got.json as { context?: unknown }).context ?? null).toBeNull();

      // nor one to compile: the command is off (no "unknown graph" error)
      const compiled = await page.evaluate(async () => {
        const h = window.__halugraph!;
        const ran = await h.runCommand('run.compileActive');
        return { ran, errors: h.ui.getState().toasts.filter((t) => t.level === 'error').map((t) => t.message) };
      });
      expect(compiled).toEqual({ ran: false, errors: [] });
      expect(await page.evaluate(() => window.__halugraph!.store.getState().server?.compiles.length ?? 0)).toBe(0);
    });

    test('an outside revert to the version the UI just saved is reloaded (UI save A, agent B, git checkout A)', async ({ page, hlg }) => {
      const canvas = await openGraph(page, hlg, 'main');
      await dragNode(page, canvas, 'app', 90, 40);
      await expect.poll(async () => (await graphState(page, 'main'))?.dirty).toBe(true);
      const before = read(hlg, 'graphs/main.yml');
      await page.keyboard.press('Control+s');
      await expect.poll(() => read(hlg, 'graphs/main.yml')).not.toBe(before);
      await expect.poll(async () => (await graphState(page, 'main'))?.dirty).toBe(false);
      const saved = read(hlg, 'graphs/main.yml');
      // the agent writes B, then puts the saved version back — all within the server's 2 s echo window
      fs.writeFileSync(file(hlg, 'graphs/main.yml'), withProbe(saved, 'agentb'));
      await expect(nodeOn(canvas, 'agentb')).toBeVisible();
      git(hlg, ['checkout', '--', 'graphs/main.yml']);
      expect(read(hlg, 'graphs/main.yml')).toBe(saved);
      await expect(nodeOn(canvas, 'agentb')).toHaveCount(0);
      expect(await graphState(page, 'main')).toMatchObject({ dirty: false, conflict: false, ids: ['start', 'app'] });
    });

    test("messaging the agent saves unsaved edits first, so the agent's edit reloads the canvas (no conflict)", async ({ page, hlg }) => {
      const canvas = await openGraph(page, hlg, 'main');
      await dragNode(page, canvas, 'app', 90, 40);
      await expect.poll(async () => (await graphState(page, 'main'))?.dirty).toBe(true);
      const before = read(hlg, 'graphs/main.yml');

      await page.evaluate(() => window.__halugraph!.workbench.showPanel('agent'));
      const box = page.locator('[data-tour="agent"]').getByRole('textbox', { name: 'Message to the agent' });
      await box.fill('Add a note under the app');
      await box.press('Enter');
      await expect(box).toHaveValue('');
      // the edit is on disk (and committed) before the agent hears about it
      const got = await hlg.client(['wait', '--timeout', '10']);
      expect(got.code, got.stderr).toBe(0);
      expect(got.json).toMatchObject({ type: 'message', text: 'Add a note under the app' });
      const saved = read(hlg, 'graphs/main.yml');
      expect(saved).not.toBe(before);
      expect(git(hlg, ['status', '--porcelain', '--', 'graphs/main.yml'])).toBe('');
      expect(await graphState(page, 'main')).toMatchObject({ dirty: false, conflict: false });

      // the agent edits the file it read: the canvas follows
      writeByRename(file(hlg, 'graphs/main.yml'), withProbe(saved, 'agentnote'));
      await expect(nodeOn(canvas, 'agentnote')).toBeVisible();
      await expect(page.getByText('This graph changed on disk while you have unsaved edits.')).toHaveCount(0);
      expect(await graphState(page, 'main')).toMatchObject({ dirty: false, conflict: false, ids: ['start', 'app', 'agentnote'] });
    });

    test('unsaved edits made while the agent works: its change is merged into them as one undo step, and a save writes both', async ({ page, hlg }) => {
      const canvas = await openGraph(page, hlg, 'main');
      await dragNode(page, canvas, 'app', 90, 40);
      await expect.poll(async () => (await graphState(page, 'main'))?.dirty).toBe(true);
      const mine = await position(page, 'app');
      const { undo } = (await graphState(page, 'main'))!;

      fs.writeFileSync(file(hlg, 'graphs/main.yml'), withProbe(read(hlg, 'graphs/main.yml'), 'theirs1'));
      await expect(nodeOn(canvas, 'theirs1')).toBeVisible();
      await expect(page.getByText("Merged the agent's change into your edits")).toBeVisible();
      await expect(page.getByText(CHANGED_BANNER)).toHaveCount(0);
      expect(await graphState(page, 'main')).toEqual({ dirty: true, conflict: false, ids: ['start', 'app', 'theirs1'], undo: undo + 1 });
      expect(await position(page, 'app')).toEqual(mine);

      await page.keyboard.press('Control+s');
      await expect.poll(async () => (await graphState(page, 'main'))?.dirty).toBe(false);
      const saved = read(hlg, 'graphs/main.yml');
      expect(saved).toContain('theirs1');
      expect(saved).toContain(`x: ${Math.round(mine!.x)}`);
      expect(git(hlg, ['status', '--porcelain', '--', 'graphs/main.yml'])).toBe('');
    });

    test('text typed in the Source view and not applied yet does not undo the agent’s change', async ({ page, hlg }) => {
      const canvas = await openGraph(page, hlg, 'main');
      await page.locator('[data-tour="graph:main"]').getByRole('button', { name: /source/i }).click();
      const source = page.getByTestId('graph-source').locator('.cm-content');
      await source.click();
      await page.keyboard.press('Control+Home');
      await page.keyboard.press('End');
      await page.keyboard.type(' typed');
      fs.writeFileSync(file(hlg, 'graphs/main.yml'), withProbe(read(hlg, 'graphs/main.yml'), 'agent-node'));
      await expect(page.getByText('The graph changed meanwhile.')).toBeVisible();
      await page.keyboard.press('Control+s');
      await expect.poll(() => parseGraphYaml(read(hlg, 'graphs/main.yml')).value.description).toContain('typed');
      expect(read(hlg, 'graphs/main.yml')).toContain('agent-node');
      await expect(nodeOn(canvas, 'agent-node')).toHaveCount(1);
    });

    test('the same thing changed on both sides is a conflict: Keep mine keeps the edits, Reload takes the agent’s version', async ({ page, hlg }) => {
      const canvas = await openGraph(page, hlg, 'main');
      const tab = page.locator('[data-tour="graph:main"]');
      const banner = tab.getByText(CHANGED_BANNER);
      const theirs = (id: string) => withProbe(withAppAction(read(hlg, 'graphs/main.yml'), id), id);
      await editAppAction(page, 'mine');

      fs.writeFileSync(file(hlg, 'graphs/main.yml'), theirs('theirs1'));
      await expect(banner).toBeVisible();
      await expect(nodeOn(canvas, 'theirs1')).toHaveCount(0);
      await tab.getByRole('button', { name: 'Keep mine' }).click();
      await expect(banner).toHaveCount(0);
      expect(await graphState(page, 'main')).toMatchObject({ dirty: true, conflict: false, ids: ['start', 'app'] });

      fs.writeFileSync(file(hlg, 'graphs/main.yml'), theirs('theirs2'));
      await expect(banner).toBeVisible();
      await tab.getByRole('button', { name: 'Reload' }).click();
      await expect(nodeOn(canvas, 'theirs2')).toBeVisible();
      await expect(banner).toHaveCount(0);
      expect(await graphState(page, 'main')).toMatchObject({ dirty: false, conflict: false, ids: ['start', 'app', 'theirs1', 'theirs2'] });
    });
  });
}

test.describe('a save before the page heard of the change (its `files` messages are held back)', () => {
  test.beforeEach(async ({ page }) => {
    await page.routeWebSocket(/\/ws$/, (ws) => {
      const server = ws.connectToServer();
      server.onMessage((message) => {
        if (!String(message).startsWith('{"type":"files"')) ws.send(message);
      });
    });
  });

  test('both changes are on disk afterwards, in one commit', async ({ page, hlg }) => {
    const canvas = await openGraph(page, hlg, 'main');
    await editAppAction(page, 'mine');
    fs.writeFileSync(file(hlg, 'graphs/main.yml'), withProbe(read(hlg, 'graphs/main.yml'), 'theirs'));
    const refused = page.waitForResponse((r) => r.url().endsWith('/api/save') && r.status() === 409);
    await page.keyboard.press('Control+s');
    expect(await (await refused).json()).toMatchObject({ code: 'stale', stale: { graphs: ['main'] } });
    await expect.poll(async () => (await graphState(page, 'main'))?.dirty).toBe(false);
    await expect(nodeOn(canvas, 'theirs')).toBeVisible();
    const saved = read(hlg, 'graphs/main.yml');
    expect(saved).toContain('theirs');
    expect(saved).toContain('action: mine');
    expect(git(hlg, ['status', '--porcelain', '--', 'graphs/main.yml'])).toBe('');
  });

  test('the same thing changed: nothing is written until the user chose', async ({ page, hlg }) => {
    await openGraph(page, hlg, 'main');
    await editAppAction(page, 'mine');
    const theirs = withAppAction(read(hlg, 'graphs/main.yml'), 'theirs');
    fs.writeFileSync(file(hlg, 'graphs/main.yml'), theirs);
    const head = git(hlg, ['rev-parse', 'HEAD']);
    await page.keyboard.press('Control+s');
    await expect(page.getByText(CHANGED_BANNER)).toBeVisible();
    expect(read(hlg, 'graphs/main.yml')).toBe(theirs);
    expect(git(hlg, ['rev-parse', 'HEAD'])).toBe(head);
    await page.keyboard.press('Control+s');
    await page.getByRole('dialog').getByRole('button', { name: 'Overwrite' }).click();
    await expect.poll(() => read(hlg, 'graphs/main.yml')).toContain('action: mine');
  });
});
