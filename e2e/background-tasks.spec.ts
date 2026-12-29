/**
 * *(background tasks)* The lead hands long work to a background worker and stays free to talk (spec §6.6, §7.5, §7.6)
 * against the real server, with the project's python client as both the lead and the worker:
 *
 *  - a compile handed over with `task start --compile`: the Background chip on its card, the worker's `task update` lines
 *    on that card while the lead waits, the artist's message answered meanwhile, a second F5 held back until
 *    `compile done` — then the lead gets the `task` event first and the held compile after it;
 *  - a task without a compile: its card, the status bar and the presence line; a question (`--state blocked`) wakes the
 *    lead; the artist cancels it on the card (asks first): the lead gets the `task` event, the worker's next update 409.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

test.slow(true, 'journeys of 10–20 python client runs (see agent-requested-compile.spec.ts)');

/** Run the client; it must succeed. */
async function client(hlg: HlgProject, ...args: string[]) {
  const r = await hlg.client(args, { timeoutMs: 60_000 });
  expect(r.code, `${args.join(' ')}: ${r.stderr}`).toBe(0);
  return r.json;
}
const next = (hlg: HlgProject, timeout = 20) => client(hlg, 'wait', '--timeout', String(timeout));

async function openAgentPanel(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('agent'));
  return page.locator('[data-tour="agent"]');
}

test('a compile built in the background: the lead answers a message meanwhile, and the next compile waits for the end', async ({ page, hlg }) => {
  const agent = await openAgentPanel(page, hlg.url);
  const timeline = agent.getByRole('log', { name: 'Agent timeline' });
  await client(hlg, 'hello', '--name', 'Lead ✨');
  await page.locator('[data-tour="compile-button"]').click();
  const event = await next(hlg);
  expect(event).toMatchObject({ type: 'compile', graph: 'main' });
  const first: string = event.compileId;

  // the lead hands it over and waits again
  const { task, instructions } = await client(hlg, 'task', 'start', 'Compile main', '--compile', first);
  expect(task).toMatchObject({ state: 'running', title: 'Compile main', compileId: first });
  expect(instructions).toContain(`task show ${task.id}`);
  const lead = next(hlg);
  const presence = agent.getByTestId('agent-presence');
  await expect(presence).toHaveAttribute('data-presence', 'waiting');
  await expect(presence).toContainText('Ready to talk — 1 task running in the background.');

  // the worker reads its brief and reports; the lines are on the compile's card, although the lead waits
  expect((await client(hlg, 'task', 'show', task.id)).instructions).toContain(first);
  await client(hlg, 'task', 'update', task.id, 'Read main; planning next', '--progress', '0.2');
  const card = timeline.locator(`[data-testid="timeline-compile"][data-compile-id="${first}"]`);
  await expect(card).toHaveAttribute('data-state', 'running');
  await card.getByRole('button', { name: /^Show details/ }).click();
  await expect(card.getByTestId('compile-task')).toHaveText('Background');
  await expect(card.getByTestId('compile-update')).toHaveText([/Read main; planning next/]);
  await expect(card.getByText('Read main; planning next')).toHaveCount(1); // not again as the progress text
  await expect(card.getByRole('progressbar', { name: `Progress of ${first}` })).toHaveAttribute('aria-valuenow', '20');
  await expect(timeline.getByTestId('timeline-task')).toHaveCount(0);
  await expect(page.getByTestId('status-tasks')).toHaveCount(0);

  // the artist talks to the lead while the worker builds
  const box = agent.getByRole('textbox', { name: 'Message to the agent' });
  await box.fill('Which colour is the page?');
  await box.press('Enter');
  expect(await lead).toMatchObject({ type: 'message', text: 'Which colour is the page?' });
  await client(hlg, 'log', 'Dark, as the App node says ✨');
  await expect(timeline.getByTestId('timeline-agent').filter({ hasText: 'Dark, as the App node says ✨' })).toBeVisible();
  await expect(card.getByText('Dark, as the App node says ✨')).toHaveCount(0);

  // a second F5: queued, but held while the first compile has an open task
  await page.keyboard.press('F5');
  await expect(timeline.getByTestId('timeline-compile')).toHaveCount(2);
  await expect(timeline.locator('[data-testid="timeline-compile"][data-state="queued"]')).toHaveCount(1);
  expect(await next(hlg, 1)).toMatchObject({ type: 'timeout' });
  const waiting = next(hlg, 40);

  // the worker's compile done ends the task; the lead learns that first, then gets the held compile
  const build = join(hlg.root, event.paths.build);
  mkdirSync(build, { recursive: true });
  writeFileSync(join(build, 'index.html'), '<!doctype html><title>built</title><h1>Hello ✨</h1>');
  await client(hlg, 'compile', 'done', first, '--summary', 'a one-slider synth');
  expect(await waiting).toMatchObject({ type: 'task', taskId: task.id, state: 'done', compileId: first });
  await expect(card).toHaveAttribute('data-state', 'succeeded');
  await expect(card.getByTestId('compile-task')).toHaveCount(0);
  const second = await next(hlg);
  expect(second).toMatchObject({ type: 'compile', graph: 'main' });
  expect(second.compileId).not.toBe(first);
});

test('a task without a compile: its card, a question, and Cancel', async ({ page, hlg }) => {
  const agent = await openAgentPanel(page, hlg.url);
  const timeline = agent.getByRole('log', { name: 'Agent timeline' });
  await client(hlg, 'hello', '--name', 'Lead ✨');
  const { task } = await client(hlg, 'task', 'start', 'Write the reverb node ✨', '--kind', 'workflow');
  const card = timeline.getByTestId('timeline-task');
  await expect(card).toHaveAttribute('data-task-id', task.id);
  await expect(card).toHaveAccessibleName('Write the reverb node ✨, Running');
  await expect(card).toContainText('Started, no update yet');
  const status = page.getByTestId('status-tasks');
  await expect(status).toHaveText('1 task');

  await client(hlg, 'task', 'update', task.id, 'Wrote the impulse response', '--progress', '0.4');
  await expect(card.getByTestId('task-update')).toHaveText([/Wrote the impulse response/]);
  await expect(card.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40');

  // the worker's question wakes the waiting lead
  let lead = next(hlg);
  await expect(agent.getByTestId('agent-presence')).toHaveAttribute('data-presence', 'waiting');
  await client(hlg, 'task', 'update', task.id, 'Hall or plate?', '--state', 'blocked');
  expect(await lead).toMatchObject({ type: 'task', taskId: task.id, state: 'blocked', text: 'Hall or plate?' });
  await expect(card).toHaveAttribute('data-state', 'blocked');
  await expect(card.getByTestId('task-question')).toHaveText('Hall or plate?');
  await expect(card.getByText('Hall or plate?')).toHaveCount(1);

  // the artist cancels it
  lead = next(hlg);
  await card.getByRole('button', { name: 'Cancel' }).click();
  const dialog = page.getByRole('dialog', { name: 'Cancel “Write the reverb node ✨”?' });
  await expect(dialog).toContainText('The agent stops working on it. What it already wrote stays.');
  await dialog.getByRole('button', { name: 'Cancel task' }).click();
  expect(await lead).toMatchObject({ type: 'task', taskId: task.id, state: 'cancelled' });
  await expect(card).toHaveAttribute('data-state', 'cancelled');
  await expect(card.getByRole('button', { name: 'Cancel' })).toHaveCount(0);
  await expect(status).toHaveCount(0);
  const late = await hlg.client(['task', 'update', task.id, 'Going on']);
  expect(late.code).not.toBe(0);
  expect(late.json.error).toBe(`task ${task.id} was cancelled`);

  // kept across a reload, with its updates
  await page.reload();
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('agent'));
  await expect(card).toHaveAttribute('data-state', 'cancelled');
  await card.getByRole('button', { name: /^Show details/ }).click();
  await expect(card.getByTestId('task-update').first()).toContainText('Wrote the impulse response');
});
