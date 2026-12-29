/**
 * *(chat first, spec §7.8)* The first visit: a new project opens in the chat, whose guide leads from the first message over
 * the AI (the fake CLIs), its question and the first build to the graph, the Preview's builds and the full editor. And who
 * does not get it: a returning user, a project that has something, one that this browser had in the full editor.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { TUTORIAL_STORAGE_KEY, VIEW_STORAGE_KEY, expect, test, type HlgProject } from './fixtures';

test.use({ startView: null, tutorialInvitation: true, phoneLayout: 'never' }); // the guide in the phone form: phone.spec.ts

const card = (page: Page) => page.getByTestId('guide-card');
const message = (page: Page) => page.getByRole('textbox', { name: 'Message to the agent' });
const onStep = (page: Page, id: string) => expect(card(page)).toHaveAttribute('data-step', id);
const next = (page: Page, name = 'Next') => card(page).getByRole('button', { name, exact: true }).click();
const progress = (page: Page) => page.evaluate((k) => localStorage.getItem(k), TUTORIAL_STORAGE_KEY);
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const invitation = (page: Page) => page.getByTestId('tutorial-invitation');
/** Real PTYs and the fake CLI's python client take a moment. */
const SLOW = { timeout: 45_000 };

/** One compile of the main graph by the python client. */
async function build(hlg: HlgProject): Promise<void> {
  const { compile } = await hlg.api.post('/api/compile', {});
  const ev = await hlg.client(['wait', '--timeout', '10']);
  expect((await hlg.client(['compile', 'start', compile.id])).code).toBe(0);
  const dir = join(hlg.root, ev.json.paths.build);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>app</title><h1>START</h1>');
  expect((await hlg.client(['compile', 'done', compile.id, '--summary', 'built'])).code).toBe(0);
}

/** The agent draws a button into the main graph. */
async function draw(hlg: HlgProject): Promise<void> {
  const ops = [
    { op: 'add_node', graph: 'main', node: { id: 'play', type: 'ui/button', action: 'A big round start button.' } },
    { op: 'connect', graph: 'main', from: 'play.element', to: 'app.content' },
  ];
  const r = await hlg.client(['edit', '--ops', JSON.stringify(ops)]);
  expect(r.code, r.stderr + r.stdout).toBe(0);
}

test('from the first message to the full editor, with an agent that asks and builds', async ({ page, hlg }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(hlg.url);
  await onStep(page, 'chat-say');
  await expect(card(page)).toContainText('fixed text by halugraph, not the AI');
  await expect(page.locator('[data-tour="menubar"], [data-tour="statusbar"], [data-tour="welcome"]')).toHaveCount(0);
  await expect(invitation(page)).toHaveCount(0);

  await card(page).getByRole('button', { name: 'A metronome with a big start button' }).click();
  await expect(message(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await onStep(page, 'chat-connect');
  await expect(card(page)).toContainText('Your message is waiting');
  await expect(page.getByTestId('agent-launcher')).toHaveCount(1);
  await page.reload();
  await onStep(page, 'chat-connect');

  // the agent gets the words of the user, and that they see no graph; nothing of the guide
  expect((await hlg.client(['hello', '--name', 'Claude Code'])).code).toBe(0);
  await onStep(page, 'chat-talk');
  const ev = (await hlg.client(['wait', '--timeout', '10'])).json;
  expect(ev).toMatchObject({ type: 'message', text: 'A metronome with a big start button', view: 'chat' });
  expect(ev.context).toBeUndefined();
  const asked = hlg.client(['ask', 'How fast should it start?', '--choice', '60', '--choice', '120']);
  await page.getByRole('group', { name: 'How fast should it start?' }).getByRole('button', { name: '120' }).click();
  expect((await asked).json.action).toBe('120');

  await draw(hlg);
  await expect(page.locator('[data-tour="graph:main"]')).toHaveCount(0); // it does not open by itself
  await message(page).click();
  await page.keyboard.type('and make ');
  await build(hlg);
  await onStep(page, 'chat-result');
  await expect(page.frameLocator('iframe[title="App preview"]').locator('h1')).toHaveText('START');
  await expect(message(page)).toBeFocused();
  await expect(message(page)).toHaveValue('and make ');

  await next(page, 'Show me how it works');
  await onStep(page, 'chat-graph');
  await expect(page.locator('[data-tour="graph:main"] [data-testid="rf__node-play"]')).toBeVisible();
  await expect(card(page).getByRole('button', { name: 'Next' })).toBeFocused();
  await page.keyboard.press('Enter');
  await onStep(page, 'chat-nodes');
  await page.locator('[data-testid="rf__node-play"]').click({ position: { x: 30, y: 12 } });
  await expect(card(page).getByRole('button', { name: 'What does this node do?' })).toBeVisible();
  const action = page.locator('[data-tour="inspector-action"]').getByRole('textbox', { name: 'Action' });
  await action.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' It glows.', { delay: 120 });
  await onStep(page, 'chat-nodes'); // not while the user is writing
  await card(page).getByRole('heading').click();
  await onStep(page, 'chat-compile');
  await page.getByTestId('simple-bar').getByRole('button', { name: /compile the main graph/ }).click();
  await onStep(page, 'chat-preview');
  await next(page);
  await onStep(page, 'chat-panels');
  await card(page).getByRole('button', { name: 'Open the full editor' }).click();
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  expect(await progress(page)).toBe('done');
  await page.getByRole('button', { name: 'Start the tour' }).click();
  await expect(page.getByTestId('tutorial-card')).toHaveAttribute('data-step', 'welcome');
});

test.describe('with the agents of this computer', () => {
  test.use({ fakeAgents: {} });
  test('the AI is chosen and started in the card, and gets the message that waited', async ({ page, hlg }) => {
    await page.goto(hlg.url);
    await message(page).fill('A drawing pad');
    await page.keyboard.press('Enter');
    await expect(card(page).getByRole('radio', { name: /Claude Code/ })).toHaveAttribute('data-status', 'ready', SLOW);
    await card(page).getByRole('button', { name: 'Start Claude Code' }).click();
    await onStep(page, 'chat-talk');
    await expect(page.getByTestId('agent-launcher')).toHaveCount(0, { timeout: 15_000 });
  });
});

test('reload before the first build: still the chat, also when the agent has drawn; skipping leaves the view', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await onStep(page, 'chat-say');
  await draw(hlg);
  await page.reload();
  await onStep(page, 'chat-say');
  await card(page).getByRole('button', { name: 'Skip the guide' }).click();
  await expect(card(page)).toHaveCount(0);
  await expect(message(page)).toBeFocused();
  await page.reload();
  await expect(page.getByTestId('simple-bar')).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  await expect(invitation(page)).toHaveCount(0);
  expect(await progress(page)).toBe('dismissed');
});

test('Help → Tutorial after a restart, with a build and without an agent: the app, at a phone width too', async ({ page, hlg }) => {
  test.setTimeout(90_000);
  await build(hlg);
  await hlg.restart();
  await page.goto(hlg.url);
  // it has something: the full editor and the invitation, as before
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  await expect(invitation(page)).toBeVisible();
  await page.locator('[data-tour="menubar"]').getByRole('button', { name: 'Help' }).click();
  await page.getByRole('menuitem', { name: 'Tutorial', exact: true }).click();
  await onStep(page, 'chat-result');
  await expect(card(page)).toBeFocused();
  await expect(invitation(page)).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  for (const id of ['chat-result', 'chat-graph', 'chat-nodes', 'chat-compile', 'chat-preview']) {
    await onStep(page, id);
    const go = card(page).getByRole('button', { name: id === 'chat-result' ? 'Show me how it works' : 'Next' });
    await expect(go).toBeInViewport({ ratio: 1 });
    await expect(message(page)).toBeInViewport({ ratio: 1 });
    expect(await noSideScroll(page), id).toBe(true);
    await go.click();
  }
  await onStep(page, 'chat-panels');
  await expect(card(page).getByRole('button', { name: 'Open the full editor' })).toHaveCount(0); // no room for it
  await card(page).getByRole('button', { name: 'Done' }).click();
  await expect(page.getByTestId('simple-bar')).toBeVisible();
});

test('Help → Tutorial from the full editor and skipped: the full editor again, also after a reload', async ({ page, hlg }) => {
  await build(hlg);
  await page.goto(hlg.url);
  const menubar = page.locator('[data-tour="menubar"]');
  await menubar.getByRole('button', { name: 'Help' }).click();
  await page.getByRole('menuitem', { name: 'Tutorial', exact: true }).click();
  await onStep(page, 'chat-result');
  await expect(menubar).toHaveCount(0);
  await card(page).getByRole('button', { name: 'Skip the guide' }).click();
  await expect(menubar).toBeVisible();
  await page.reload();
  await expect(menubar).toBeVisible();
  await expect(card(page)).toHaveCount(0);
});

test('a returning user gets the chat of a new project without the guide', async ({ page, hlg }) => {
  await page.addInitScript((k) => localStorage.setItem(k, 'done'), TUTORIAL_STORAGE_KEY);
  await page.goto(hlg.url);
  await expect(page.getByRole('heading', { name: 'What do you want to make?' })).toBeVisible();
  await expect(card(page)).toHaveCount(0);
});

test('the guide of one project does not open in another that has its editor', async ({ page, hlg }) => {
  await build(hlg);
  await page.addInitScript((k) => localStorage.setItem(k, 'chat-nodes'), TUTORIAL_STORAGE_KEY);
  await page.goto(hlg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  await expect(card(page)).toHaveCount(0);
  expect(await page.evaluate((k) => localStorage.getItem(k), VIEW_STORAGE_KEY)).toBeNull();
});
