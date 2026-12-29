/**
 * *(chat first, spec §7.5, §7.6, §11.1)* The simple view as one chat, with real sizes, focus and terminals: where the box
 * stands, an agent started from the conversation, its question answered there, and what stays off the message box.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

test.use({ startView: null, phoneLayout: 'never' }); // narrow windows here are the simple view's own; the phone form: phone.spec.ts

/** The project opens in the simple view, as if it had been chosen before. */
const startSimple = (page: Page, hlg: HlgProject) =>
  page.addInitScript(
    ({ root }) => {
      if (window.top === window && localStorage.getItem('halugraph.view.v1') === null) localStorage.setItem('halugraph.view.v1', JSON.stringify({ v: 1, projects: { [root]: { view: 'simple', shown: [], at: 1 } } }));
    },
    { root: hlg.root },
  );
const message = (page: Page) => page.getByRole('textbox', { name: 'Message to the agent' });
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
/** Real PTYs and the fake CLI's python client take a moment. */
const SLOW = { timeout: 45_000 };

test('the box is in the middle of an empty chat and below the first message; in a narrow window always at the bottom', async ({ page, hlg }) => {
  await startSimple(page, hlg);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(hlg.url);
  await expect(page.getByRole('heading', { name: 'What do you want to make?' })).toBeVisible();
  await expect(page.getByTestId('timeline-server')).toHaveCount(0);
  const y = async () => (await message(page).boundingBox())!.y;
  expect(await y()).toBeGreaterThan(300);
  expect(await y()).toBeLessThan(550);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(y).toBeGreaterThan(700);
  expect(await noSideScroll(page)).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await message(page).click();
  await page.keyboard.type('A metronome');
  await page.keyboard.press('Enter');
  const mine = page.getByTestId('timeline-user');
  await expect(mine).toContainText('A metronome');
  await expect.poll(y).toBeGreaterThan(750);
  await expect(message(page)).toBeFocused();
  // the user's own words are on the right
  const [bubble, input] = [(await mine.getByText('A metronome').boundingBox())!, (await message(page).boundingBox())!];
  expect(bubble.x).toBeGreaterThan(input.x + input.width / 2);
});

test('a question is answered in the chat, and a notification does not cover the message box', async ({ page, hlg }) => {
  await startSimple(page, hlg);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(hlg.url);
  await expect(page.getByTestId('chat')).toBeVisible();
  await message(page).click();
  await page.keyboard.type('half a ');
  const asked = hlg.client(['ask', 'How fast should it start?', '--choice', '60', '--choice', '120']);
  const card = page.getByRole('group', { name: 'How fast should it start?' });
  await expect(card).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.keyboard.type('sentence');
  await expect(message(page)).toHaveValue('half a sentence');
  expect(await noSideScroll(page)).toBe(true);
  await card.getByRole('button', { name: '120' }).click();
  expect((await asked).json.action).toBe('120');
  await expect(page.getByTestId('timeline-dialog')).toContainText('You answered 120');
  await expect(card).toHaveCount(0);

  await hlg.client(['notify', 'I start now']);
  await expect(page.getByTestId('timeline-notification')).toContainText('I start now');
  const toasts = page.getByLabel('Notifications', { exact: true });
  await expect(toasts).toHaveCount(0);
  await page.evaluate(() => window.__halugraph!.store.getState().updateGraph('main', (g) => ({ ...g, description: 'x' })));
  await page.keyboard.press('Control+s');
  await expect(toasts).toBeVisible();
  const [toast, input] = [(await toasts.boundingBox())!, (await message(page).boundingBox())!];
  expect(toast.y + toast.height <= input.y || toast.y >= input.y + input.height).toBe(true);
});

test.describe('an agent started from the conversation', () => {
  test.use({ fakeAgents: {} });

  test('Claude Code: its terminal shows below, goes when it is connected, and still runs', async ({ page, hlg }) => {
    await startSimple(page, hlg);
    await page.goto(hlg.url);
    await page.getByRole('button', { name: 'Choose one' }).click();
    const start = page.getByRole('button', { name: 'Start Claude Code' });
    await expect(page.getByRole('radio', { name: /Claude Code/ })).toHaveAttribute('data-status', 'ready', SLOW);
    await expect(start).toBeInViewport({ ratio: 1 });
    await start.click();
    await expect(page.getByTestId('terminal-launch-note')).toContainText('It closes by itself once Claude Code is connected.', SLOW);
    await expect(page.getByTestId('agent-line')).toHaveAttribute('data-state', 'waiting', SLOW);
    await expect(page.locator('[data-terminal-id]')).toHaveCount(0, { timeout: 15_000 });
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByTestId('agent-launcher')).toHaveCount(0, { timeout: 15_000 });
    const { terminals } = await hlg.api.get('/api/state');
    expect(terminals).toMatchObject([{ agent: 'claude', running: true }]);
    await page.getByRole('button', { name: 'Agent options' }).click();
    await page.getByRole('menuitem', { name: 'Open its terminal' }).click();
    await expect(page.locator(`[data-terminal-id="${terminals[0].id}"]`)).toBeVisible();
    await expect(page.getByTestId('terminal-launch-note')).toHaveCount(0);
  });

  test('it asks something first and the page is loaded again: its terminal is there, and goes after the answer', async ({ page, hlg }) => {
    mkdirSync(join(hlg.root, 'agents', 'tmp'), { recursive: true });
    writeFileSync(join(hlg.root, 'agents', 'tmp', 'fake-asks-first'), '');
    await startSimple(page, hlg);
    await page.goto(hlg.url);
    await page.getByRole('button', { name: 'Choose one' }).click();
    await expect(page.getByRole('radio', { name: /Claude Code/ })).toHaveAttribute('data-status', 'ready', SLOW);
    await page.getByRole('button', { name: 'Start Claude Code' }).click();
    const terminal = page.locator('[data-terminal-id]');
    await expect(terminal).toContainText('do you trust this folder?', SLOW);
    await page.reload();
    const line = page.getByTestId('agent-line');
    await expect(line).toContainText('Claude Code is starting. It may be asking something in its terminal.');
    await expect(page.getByTestId('terminal-launch-note')).toContainText('It closes by itself once Claude Code is connected.');
    await expect(terminal).toContainText('do you trust this folder?', SLOW);
    await page.screenshot({ path: test.info().outputPath('starting.png') });
    await line.getByRole('button', { name: 'Open its terminal' }).click();
    await page.keyboard.press('Enter');
    await expect(line).toHaveAttribute('data-state', 'waiting', SLOW);
    await expect(terminal).toHaveCount(0, { timeout: 15_000 });
    await expect(message(page)).toBeFocused();
  });
});

test('a compile without an agent: the launcher, one message, no shell command', async ({ page, hlg }) => {
  await startSimple(page, hlg);
  await page.goto(hlg.url);
  await expect(message(page)).toBeVisible();
  await page.keyboard.press('F5');
  await expect(page.getByTestId('agent-launcher')).toBeVisible();
  const toasts = page.locator('[aria-label="Notifications"]');
  await expect(toasts).toContainText('The build starts once an AI is connected.');
  await expect(toasts).not.toContainText('No agent connected');
  await expect(page.getByTestId('chat')).not.toContainText('strictly follow it');
  await page.screenshot({ path: test.info().outputPath('compile.png') });
  await page.getByTestId('chat').getByRole('button', { name: 'Hide' }).click();
  await expect(page.getByTestId('agent-launcher')).toHaveCount(0);
  await toasts.getByRole('button', { name: 'How to connect' }).click();
  await expect(page.getByTestId('agent-launcher').locator(':focus')).toHaveCount(1);
});

test('halugraph restarted before an AI answered: the message can be sent again', async ({ page, hlg }) => {
  await startSimple(page, hlg);
  await page.goto(hlg.url);
  await message(page).fill('A metronome');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('agent-launcher')).toBeVisible();
  await expect(page.getByTestId('lost-message')).toHaveCount(0);
  await hlg.restart();
  await page.goto(hlg.url);
  const lost = page.getByTestId('lost-message');
  await expect(lost).toContainText('halugraph was restarted. No AI has answered your last message.');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await noSideScroll(page)).toBe(true);
  await page.screenshot({ path: test.info().outputPath('lost.png') });
  await lost.getByRole('button', { name: 'Send again' }).click();
  await expect(lost).toHaveCount(0);
  await expect(page.getByTestId('timeline-user')).toHaveCount(2);
  expect((await hlg.client(['wait', '--timeout', '10'])).json).toMatchObject({ type: 'message', text: 'A metronome', view: 'chat' });
});
