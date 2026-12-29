/**
 * Compile updates (spec §6.4, §7.5) against the real server and the project's python client as the agent: the
 * agent's `log` lines during a compile are grouped into one compile card in the Agent panel's timeline — live
 * (the last item, the newest update marked) while the compile runs, collapsed to its outcome in the same place
 * when it ends, still there after a page reload. The server ties the lines to the compile (the `wait` that hands
 * over the compile event, `compile start` / `progress`) until the compile ends (`compile done`, a cancel) or the
 * agent's next `wait`: what the agent writes after the end is an ordinary line below the card. A reload during the
 * compile speaks none of the updates already there (the screen-reader region), only the next one.
 *
 * The MCP path of the same association is covered by `src/server/mcp/integration.test.ts`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { recordTexts } from './transient';

async function showPanel(page: Page, id: string) {
  await page.evaluate((panel) => (window as unknown as { __halugraph: { workbench: { showPanel(id: string): void } } }).__halugraph.workbench.showPanel(panel), id);
}

/** The test ids of the timeline's items, top to bottom. */
async function itemOrder(timeline: Locator): Promise<string[]> {
  return timeline.evaluate((el) => Array.from(el.children).map((c) => (c as HTMLElement).dataset.testid ?? '').filter((id) => id.startsWith('timeline-')));
}

test('a compile with updates: a live card under the running compile, its outcome in the same place after, kept across a reload', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'agent');
  const agent = page.locator('[data-tour="agent"]');
  const timeline = agent.getByRole('log', { name: 'Agent timeline' });

  // the artist compiles before any agent is connected: the card waits, the server's warning is above it
  await page.locator('[data-tour="compile-button"]').click();
  const card = timeline.getByTestId('timeline-compile');
  await expect(card).toHaveAttribute('data-state', 'queued');
  await expect(card).toContainText('Waiting for the agent…');
  await expect(timeline.getByTestId('timeline-notification').filter({ hasText: 'No agent connected' })).toBeVisible();
  expect((await itemOrder(timeline)).at(-1)).toBe('timeline-compile');

  // the agent connects and takes the compile; a line BEFORE `compile start` already belongs to it (delivery)
  expect((await hlg.client(['hello', '--name', 'Fake agent'])).code).toBe(0);
  const got = await hlg.client(['wait', '--timeout', '10'], { timeoutMs: 40_000 });
  expect(got.code, got.stderr).toBe(0);
  expect(got.json).toMatchObject({ type: 'compile', graph: 'main' });
  const id: string = got.json.compileId;
  await expect(card).toHaveAttribute('data-compile-id', id);
  const first = await hlg.client(['log', 'Read main: 3 nodes; reviewing it next']);
  expect(first.code, first.stderr).toBe(0);
  expect(first.json.entry.compileId).toBe(id);
  expect((await hlg.client(['compile', 'start', id])).code).toBe(0);
  // compile.md's chained blocks: `compile progress … && … log "…"`
  const steps: [string, number, string][] = [
    ['Planning', 0.25, 'Reviewed it: no problems; planning next'],
    ['Generating node modules (2/3)', 0.5, 'Wrote 2 of 3 modules (the slider and the oscillator); the output next'],
    ['Type-checking', 0.7, 'Wrote all 3 modules and the page; checking the types now'],
  ];
  for (const [label, value, update] of steps) {
    const p = await hlg.client(['compile', 'progress', id, label, '--progress', String(value)]);
    expect(p.code, p.stderr).toBe(0);
    const l = await hlg.client(['log', update]);
    expect(l.code, l.stderr).toBe(0);
    expect(l.json.entry.compileId).toBe(id);
  }

  // while it runs: the updates in order, the newest marked, the card is the last item
  await expect(card).toHaveAttribute('data-state', 'running');
  const rows = card.getByTestId('compile-update');
  await expect(rows).toHaveText([/checking the types now/]); // collapsed: the newest one
  await expect(rows.last()).toHaveAttribute('data-latest', 'true');
  await expect(rows.last()).toHaveAttribute('aria-current', 'step');
  const toggle = card.getByRole('button', { name: /^Show (details|fewer)/ });
  expect((await card.boundingBox())!.height).toBeLessThan(120); // title, bar, the newest update, Cancel compile
  await toggle.click();
  await expect(card).toContainText('Type-checking');
  await expect(rows).toHaveText([/Read main: 3 nodes/, /Reviewed it: no problems/, /Wrote 2 of 3 modules/, /checking the types now/]);
  await toggle.click();
  await expect(card).toHaveAttribute('aria-live', 'off');
  expect((await itemOrder(timeline)).at(-1)).toBe('timeline-compile');
  // the status bar shows only the progress label; the panel's status list leaves the compile status out
  const statusbar = page.locator('[data-tour="statusbar"]');
  await expect(statusbar).toContainText('Type-checking');
  await expect(statusbar).not.toContainText('checking the types now');
  await expect(agent.getByTestId('agent-status-compile')).toHaveCount(0);
  // a message the artist sends meanwhile renders above the live card
  const box = agent.getByRole('textbox', { name: 'Message to the agent' });
  await box.fill('Make the slider glow ✨');
  await box.press('Enter');
  await expect(timeline.getByTestId('timeline-user').filter({ hasText: 'Make the slider glow ✨' })).toBeVisible();
  const running = await itemOrder(timeline);
  expect(running.at(-1)).toBe('timeline-compile');
  expect(running.indexOf('timeline-user')).toBeLessThan(running.indexOf('timeline-compile'));

  // a reload while it runs: the screen-reader region speaks none of the updates already there — only the next one
  await page.reload();
  await showPanel(page, 'agent');
  const spoken = await recordTexts(page, '[data-testid="compile-announcer"]');
  await expect(card.getByTestId('compile-update')).toHaveText([/checking the types now/]);
  expect((await hlg.client(['compile', 'progress', id, 'Building', '--progress', '0.8'])).code).toBe(0);
  expect((await hlg.client(['log', 'The types check out; building the app now'])).code).toBe(0);
  await expect.poll(spoken).toEqual(['main compile: The types check out; building the app now']);
  expect(await itemOrder(timeline)).toEqual(running);

  // done: the card collapses to its outcome without moving; the toast still appears, no extra timeline item
  const build = join(hlg.root, got.json.paths.build);
  mkdirSync(build, { recursive: true });
  writeFileSync(join(build, 'index.html'), '<!doctype html><title>built</title><h1>Hello ✨</h1>');
  const done = await hlg.client(['compile', 'done', id, '--summary', 'a one-slider synth']);
  expect(done.code, done.stderr).toBe(0);
  await expect(card).toHaveAttribute('data-state', 'succeeded');
  await expect(card.getByTestId('compile-outcome')).toContainText(/Built in .* — a one-slider synth/);
  await expect(card.getByTestId('compile-update')).toHaveCount(0);
  await expect(page.getByText(`Build ${id} ready — a one-slider synth`).first()).toBeVisible(); // the toast
  await expect(timeline.getByText(`Build ${id} ready — a one-slider synth`)).toHaveCount(0);
  await expect(timeline.getByTestId('timeline-notification').filter({ hasText: `Build ${id} ready` })).toHaveCount(0);
  expect(await itemOrder(timeline)).toEqual(running);

  // Show details: every line of the compile, the server's too
  const details = card.getByRole('button', { name: /^Show details \(\d+\)/ });
  await details.click();
  await expect(card.getByRole('button', { name: 'Show fewer' })).toHaveAttribute('aria-expanded', 'true');
  await expect(card.getByTestId('compile-update')).toHaveCount(5);
  await expect(card.getByTestId('compile-system').filter({ hasText: `Compile ${id} of main requested` })).toBeVisible();

  // a reload keeps the card and its updates (the log lives in the server)
  await page.reload();
  await showPanel(page, 'agent');
  const again = page.locator('[data-tour="agent"]').getByRole('log', { name: 'Agent timeline' }).getByTestId('timeline-compile');
  await expect(again).toHaveAttribute('data-state', 'succeeded');
  await again.getByRole('button', { name: /^Show details/ }).click();
  await expect(again.getByTestId('compile-update')).toHaveText([/Read main: 3 nodes/, /Reviewed it/, /Wrote 2 of 3 modules/, /checking the types now/, /building the app now/]);

  // the compile ended: what the agent writes now is an ordinary agent line below the card, not hidden inside it
  const after = await hlg.client(['log', 'Two assumptions to review in the plan']);
  expect(after.code, after.stderr).toBe(0);
  expect(after.json.entry.compileId).toBeUndefined();
  const reloaded = page.locator('[data-tour="agent"]').getByRole('log', { name: 'Agent timeline' });
  await expect(reloaded.getByTestId('timeline-agent').filter({ hasText: 'Two assumptions to review in the plan' })).toBeVisible();
  await expect(again.getByText('Two assumptions to review in the plan')).toHaveCount(0);
  expect((await itemOrder(reloaded)).slice(-2)).toEqual(['timeline-compile', 'timeline-agent']);
  // … and so is every line after the agent's next wait
  const next = await hlg.client(['wait', '--timeout', '0']);
  expect(next.code, next.stderr).toBe(0);
  const plain = await hlg.client(['log', 'Back to waiting for work']);
  expect(plain.json.entry.compileId).toBeUndefined();
  await expect(reloaded.getByTestId('timeline-agent').filter({ hasText: 'Back to waiting for work' })).toBeVisible();
  await expect(again.getByText('Back to waiting for work')).toHaveCount(0);
});

test('a failed compile: the error outcome stays visible with its problems, the last update one click away', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'agent');
  const agent = page.locator('[data-tour="agent"]');
  const timeline = agent.getByRole('log', { name: 'Agent timeline' });
  expect((await hlg.client(['hello', '--name', 'Fake agent'])).code).toBe(0);
  const waiting = hlg.client(['wait', '--timeout', '30'], { timeoutMs: 60_000 });
  await expect(agent.getByTestId('agent-presence')).toHaveAttribute('data-presence', 'waiting');
  await page.locator('[data-tour="compile-button"]').click();
  const got = await waiting;
  expect(got.json).toMatchObject({ type: 'compile' });
  const id: string = got.json.compileId;
  expect((await hlg.client(['compile', 'start', id])).code).toBe(0);
  expect((await hlg.client(['compile', 'progress', id, 'Building', '--progress', '0.8'])).code).toBe(0);
  expect((await hlg.client(['log', 'The types check out; building the app now'])).code).toBe(0);
  for (const msg of ['The page style has a syntax error', 'The output node has no title']) {
    expect((await hlg.client(['error', msg, '--compile', id])).code).toBe(0);
  }
  expect((await hlg.client(['log', 'The build failed on a CSS error in the page style; fixing it (attempt 2 of 5)', '--level', 'warning'])).code).toBe(0);
  const done = await hlg.client(['compile', 'done', id, '--failed', '--summary', 'the page style does not build']);
  expect(done.code, done.stderr).toBe(0);

  const card = timeline.getByTestId('timeline-compile');
  await expect(card).toHaveAttribute('data-state', 'failed');
  const outcome = card.getByTestId('compile-outcome');
  await expect(outcome).toContainText(/Failed after .* — the page style does not build/);
  await expect(outcome).toHaveAttribute('data-kind', 'failed');
  await expect(card.getByTestId('compile-update')).toHaveCount(0); // the summary says why
  await card.getByRole('button', { name: /^Show details/ }).click();
  const last = card.getByTestId('compile-update').last();
  await expect(last).toContainText('fixing it (attempt 2 of 5)');
  await expect(last).toHaveAttribute('data-level', 'warning');
  // the failure toast still appears; the timeline has no separate notification for it
  await expect(page.getByText(`Build ${id} failed: the page style does not build`).first()).toBeVisible();
  await expect(timeline.getByText(`Build ${id} failed: the page style does not build`)).toHaveCount(0);
  await expect(timeline.getByTestId('timeline-notification').filter({ hasText: `Build ${id} failed` })).toHaveCount(0);
  await card.getByRole('button', { name: '2 problems in the Problems panel' }).click();
  await expect(page.locator('[data-tour="problems"]')).toBeVisible();
});
