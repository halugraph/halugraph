/**
 * *(auto start, spec §13.17 The launcher)* Opening a project on a hosted page starts halugraph AI by itself: a real gateway (process
 * backend), the broker against the FAKE Gemini, the fake `opencode`, the real UI under the gateway's CSP.
 *
 *  - the simple view, the full editor and a phone: no click, no focus taken, the notice with the note; a message typed while it starts
 *    is answered;
 *  - two pages opened together start one; a reload and another page after it was stopped start none;
 *  - a page in the background starts it when it is shown;
 *  - Use my own AI ends it, leads to the choice, keeps the untaken message for the next agent and is remembered;
 *  - not with a used-up budget, nor in a project with a note about its agent files;
 *  - once it was stopped, a message in the page that started it opens the launcher again;
 *  - the guide in the chat never shows a launcher that would go again, and the tour's agent step finds it connected.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, type Cloud } from '../cloud';
import { SLOW, openUi, project, showPanel, test, uiReady, userIdOf } from './preview-steps';

test.use({
  launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] },
  cloudOptions: {
    ai: true,
    users: [
      { id: 1001, login: 'alice', name: 'Alice' },
      { id: 1002, login: 'bob', name: 'Bob', aiDailyUsd: 0.1 },
    ],
  },
});
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

const message = (page: Page) => page.getByRole('textbox', { name: 'Message to the agent' });
const notice = (page: Page) => page.getByTestId('ai-auto-started').filter({ visible: true });
const terminals = (page: Page) => page.evaluate(() => (window.__halugraph!.store.getState().server?.terminals ?? []).map((t) => ({ id: t.id, auto: t.auto, running: t.running, ai: t.ai })));
const connected = (page: Page) => expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().server?.agent.connected), SLOW).toBe(true);
const runCommand = (page: Page, id: string) => page.evaluate((c) => void window.__halugraph!.runCommand(c), id);
/** Long enough for a page that is ready to have asked for a start (the CLIs are looked for once). */
const settled = (page: Page) => page.waitForTimeout(6_000);

const available = (page: Page) => page.evaluate(async () => (await fetch('api/agents/available', { headers: { 'x-halugraph-terminal-token': document.querySelector('meta[name*="terminal-token"]')!.getAttribute('content')! } })).json());

/** Type and send; on a phone Enter is a new line. */
async function send(page: Page, text: string): Promise<void> {
  await message(page).click();
  await page.keyboard.type(text);
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(page.getByTestId('timeline-user').filter({ hasText: text })).toBeVisible();
  await message(page).click();
}

async function opened(page: Page, cloud: Cloud, slug: string): Promise<void> {
  await project(await cloud.api('alice'), slug);
  await cloud.signIn(page, 'alice');
  await openUi(page, cloud, slug);
}

async function pictures(page: Page, name: string): Promise<void> {
  for (const _ of [1, 2]) {
    const mode = await page.evaluate(() => getComputedStyle(document.body).backgroundColor.match(/\d+/g)!.map(Number)[0] < 128 ? 'dark' : 'light');
    await page.screenshot({ path: test.info().outputPath(`${name}-${mode}.png`) });
    await runCommand(page, 'view.toggleTheme');
    await page.waitForTimeout(300);
  }
}

for (const phone of [false, true]) {
  test.describe(phone ? 'phone' : 'laptop', () => {
    test.use(phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 900 } });

    test('the chat: it starts without a click, a message typed meanwhile is answered, nothing takes the focus', async ({ page, cloud }) => {
      test.setTimeout(180_000);
      await opened(page, cloud, 'by-itself');
      if (!phone) await runCommand(page, 'view.simple');
      await expect(page.getByTestId('chat')).toBeVisible(SLOW);
      await send(page, 'A metronome');
      await page.keyboard.type('and a ');
      await expect(notice(page)).toContainText('halugraph AI started by itself.', SLOW);
      await expect(page.getByTestId('ai-auto-started-note')).toContainText('Google');
      await expect(page.getByTestId('agent-launcher').filter({ visible: true })).toHaveCount(0);
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await expect(page.getByTestId('timeline-notification')).toContainText('fake opencode got: A metronome', SLOW);
      await page.keyboard.type('drum');
      await expect(message(page)).toHaveValue('and a drum');
      await expect(message(page)).toBeFocused();
      await expect(message(page)).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await terminals(page)).toMatchObject([{ auto: true, running: true, ai: 'halugraph' }]);
      expect(cloud.fakeAgentLaunches()).toHaveLength(1);
      await pictures(page, phone ? 'chat-phone' : 'chat');
      await notice(page).getByRole('button', { name: 'Hide' }).click();
      await expect(notice(page)).toHaveCount(0);
      await page.reload();
      await uiReady(page);
      await connected(page);
      await settled(page);
      await expect(notice(page)).toHaveCount(0);
      expect(cloud.fakeAgentLaunches()).toHaveLength(1);
    });

    test('Use my own AI: it ends, the choice opens, the untaken message waits, and it is remembered', async ({ page, cloud }) => {
      test.setTimeout(180_000);
      await opened(page, cloud, 'my-own');
      if (!phone) await runCommand(page, 'view.simple');
      await expect(notice(page)).toBeVisible(SLOW);
      await connected(page);
      // the agent is busy with the first message (the fake Gemini is slow): the second one is not taken
      await cloud.ai!.script({ delayMs: 60_000 });
      await send(page, 'first');
      await expect.poll(async () => (await cloud.ai!.requests()).filter((r) => r.rpc === 'streamGenerateContent').length, SLOW).toBeGreaterThan(1);
      await send(page, 'second');
      await page.keyboard.type('a draft');
      await notice(page).getByRole('button', { name: 'Use my own AI' }).click();
      const launcher = page.getByTestId('agent-launcher').filter({ visible: true });
      await expect(launcher).toBeVisible(SLOW);
      await expect.poll(async () => (await terminals(page)).filter((t) => t.running), SLOW).toEqual([]);
      await expect(launcher.getByRole('radio', { name: /Claude Code/ })).toHaveAttribute('data-status', 'ready', SLOW);
      await expect(launcher.getByRole('radio', { name: /Codex/ })).toBeVisible();
      await pictures(page, phone ? 'switch-phone' : 'switch');
      await expect(launcher.getByRole('radio', { name: /Claude Code/ })).toHaveAttribute('aria-checked', 'true');
      await expect(launcher.getByRole('radio', { name: /Claude Code/ })).toBeInViewport({ ratio: 1 });
      await launcher.getByRole('button', { name: /^Start (another )?Claude Code/ }).click();
      // the fake speaks through the command-line client, which counts as connected for a while after its end: the page cannot tell
      // that the new one is there, and leaves its terminal in front
      if (phone) await page.getByRole('button', { name: 'Chat', exact: true }).click();
      await expect(page.getByTestId('timeline-notification').filter({ hasText: 'fake claude got: second' })).toBeVisible(SLOW);
      await expect(message(page)).toHaveValue('a draft');
      expect(cloud.fakeAgentLaunches().map((l) => l.agent)).toEqual(['opencode', 'claude']);
      // another browser of hers knows it too, also in the project server's next run
      expect((await available(page)).agents).toHaveLength(3);
      expect((await available(page)).autoStart).toBeUndefined();
      const git = readFileSync(join(cloud.projectDir(await userIdOf(await cloud.api('alice')), 'my-own'), '.git', 'config'), 'utf8');
      expect(git).toMatch(/autoStart = off/i);
    });
  });
}

test('the full editor: its tab stays behind, the canvas keeps the focus, the Agent panel says it', async ({ page, cloud }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await project(await cloud.api('alice'), 'full-view');
  await cloud.signIn(page, 'alice');
  await page.addInitScript(() => Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => ((window as any).__shown ? 'visible' : 'hidden') }));
  await openUi(page, cloud, 'full-view');
  await settled(page);
  // a page in the background does not start it
  expect(cloud.fakeAgentLaunches()).toHaveLength(0);
  const active = () => page.evaluate(() => [...document.querySelectorAll('.dv-active-tab')].map((e) => e.textContent));
  const [tabs, focus] = [await active(), await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 200))];
  await page.evaluate(() => {
    (window as any).__shown = true;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await connected(page);
  expect(cloud.fakeAgentLaunches()).toHaveLength(1);
  expect(await active()).toEqual(tabs);
  expect(await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 200))).toBe(focus);
  await showPanel(page, 'agent');
  await expect(notice(page)).toContainText('halugraph AI started by itself.');
  await pictures(page, 'full');
  for (const [width, height] of [[1024, 640], [768, 900]]) {
    await page.setViewportSize({ width, height });
    for (const name of ['Use my own AI', 'Hide']) await expect(notice(page).getByRole('button', { name })).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: test.info().outputPath(`full-${width}.png`) });
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator('[data-tour="agent"]').getByRole('button', { name: 'Open its terminal' }).click();
  const [term] = await terminals(page);
  await expect(page.locator(`[data-terminal-id="${term.id}"] .xterm-rows`)).toContainText('fake opencode: halugraph AI said:', SLOW);
});

test('two pages opened together start one; stopped, it stays stopped after a reload and in another page', async ({ page, cloud, context }) => {
  test.setTimeout(180_000);
  await project(await cloud.api('alice'), 'two-pages');
  await cloud.signIn(page, 'alice');
  const other = await context.newPage();
  await Promise.all([openUi(page, cloud, 'two-pages'), openUi(other, cloud, 'two-pages')]);
  await expect(notice(page)).toBeVisible(SLOW);
  await expect(notice(other)).toBeVisible(SLOW);
  await connected(page);
  await settled(page);
  expect(cloud.fakeAgentLaunches()).toHaveLength(1);
  for (const p of [page, other]) await expect(p.locator('[aria-label="Notifications"] [role="alert"]')).toHaveCount(0);

  const [term] = await terminals(page);
  await showPanel(page, 'agent');
  await page.locator('[data-tour="agent"]').getByRole('button', { name: 'Open its terminal' }).click();
  await page.locator(`[data-tour="terminal:${term.id}"]`).getByTestId('terminal-status').getByRole('button', { name: 'Close' }).click();
  await page.getByRole('dialog', { name: 'Close terminal?' }).getByRole('button', { name: 'Close terminal' }).click();
  await expect.poll(async () => (await terminals(page)).length, SLOW).toBe(0);
  await page.reload();
  await uiReady(page);
  const third = await context.newPage();
  await openUi(third, cloud, 'two-pages');
  await settled(third);
  expect(await terminals(third)).toEqual([]);
  expect(cloud.fakeAgentLaunches()).toHaveLength(1);
});

test('nothing starts with a used-up budget, nor with agent files of the project\u2019s own', async ({ page, cloud }) => {
  test.setTimeout(240_000);
  const bob = await cloud.api('bob');
  await project(bob, 'tiny');
  await expect.poll(async () => (await bob.me()).ai?.problem?.code, SLOW).toBe('budget-user');
  const alice = await cloud.api('alice');
  await project(alice, 'imported');
  const record = join(cloud.projectDir(await userIdOf(alice), 'imported'), '.git', 'halugraph-agent-files.json');
  writeFileSync(record, JSON.stringify({ v: 1, source: 'upload', changed: ['.claude/settings.json'], count: 1 }));
  await cloud.signIn(page, 'alice');
  await openUi(page, cloud, 'imported');
  await settled(page);
  expect((await available(page)).agentFiles).toBeTruthy();
  expect(cloud.fakeAgentLaunches()).toEqual([]);
  await expect(notice(page)).toHaveCount(0);
  await cloud.signIn(page, 'bob');
  await openUi(page, cloud, 'tiny', 'bob');
  await settled(page);
  expect(cloud.fakeAgentLaunches()).toEqual([]);
});

test('stopped, a message in the page that started it opens the launcher again', async ({ page, cloud }) => {
  test.setTimeout(180_000);
  await opened(page, cloud, 'stopped');
  await runCommand(page, 'view.simple');
  await expect(notice(page)).toBeVisible(SLOW);
  await connected(page);
  const [term] = await terminals(page);
  await page.evaluate(async (id) => {
    const token = document.querySelector('meta[name*="terminal-token"]')!.getAttribute('content')!;
    if (!(await fetch(`api/terminals/${id}`, { method: 'DELETE', headers: { 'content-type': 'application/json', 'x-halugraph-terminal-token': token } })).ok) throw new Error('not deleted');
  }, term.id);
  // the fake speaks through the command-line client, which counts as connected for a while after its end
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().server?.agent.connected), { timeout: 120_000 }).toBe(false);
  await send(page, 'Is anybody there?');
  await expect(page.getByTestId('agent-launcher').filter({ visible: true })).toBeVisible(SLOW);
});

test('the tour goes through its agent step with the AI that started by itself', async ({ page, cloud }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  await opened(page, cloud, 'guided');
  await runCommand(page, 'help.tour');
  const card = page.getByTestId('tutorial-card');
  await expect(card).toBeVisible(SLOW);
  await connected(page);
  for (const id of ['welcome', 'explorer', 'add-button', 'add-label', 'wire-click', 'label-action', 'wire-app', 'rewire-tip', 'save']) {
    await expect(card).toHaveAttribute('data-step', id, SLOW);
    await card.getByRole('button', { name: id === 'welcome' ? "Let's go" : id === 'explorer' || id === 'rewire-tip' ? 'Next' : 'Skip this step', exact: true }).click();
  }
  await expect(card).toHaveAttribute('data-step', 'agent', SLOW);
  await expect(card.getByTestId('tutorial-done')).toContainText('The agent is connected.');
  await expect(card.getByRole('button', { name: 'Do it for me' })).toHaveCount(0);
  await card.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(card).toHaveAttribute('data-step', 'compile', SLOW);
  await expect(card).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: test.info().outputPath('guide.png') });
  expect(cloud.fakeAgentLaunches()).toHaveLength(1);
});

for (const phone of [false, true]) {
  test.describe(`the first visit, ${phone ? 'phone' : 'laptop'}`, () => {
    test.use({ startView: null, tutorialInvitation: true, ...(phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 900 } }) });

    test('the guide offers no launcher while the page does not know yet, and goes on by itself', async ({ page, cloud }) => {
      test.setTimeout(180_000);
      // a workspace that takes its time to look for the programs
      await page.route('**/api/agents/available*', async (route) => {
        await new Promise((r) => setTimeout(r, 4_000));
        await route.continue();
      });
      await page.addInitScript(() => {
        const w = window as unknown as { __launchers: number; __titles: string[] };
        w.__launchers = 0;
        w.__titles = [];
        new MutationObserver(() => {
          if (document.querySelector('[data-testid="agent-launcher"]')) w.__launchers++;
          const title = document.querySelector('[data-testid="guide-card"]')?.textContent ?? '';
          if (w.__titles.at(-1) !== title) w.__titles.push(title);
        }).observe(document, { childList: true, subtree: true, characterData: true });
      });
      await opened(page, cloud, 'first-visit');
      const card = page.getByTestId('guide-card');
      await expect(card).toHaveAttribute('data-step', 'chat-say', SLOW);
      await send(page, 'A metronome');
      await expect(card).toHaveAttribute('data-step', 'chat-talk', SLOW);
      await expect(page.getByTestId('timeline-notification')).toContainText('fake opencode got: A metronome', SLOW);
      const seen = await page.evaluate(() => ({ launchers: (window as any).__launchers as number, titles: (window as any).__titles as string[] }));
      expect(seen.titles.some((t) => t.includes('Looking for an AI')), JSON.stringify(seen.titles)).toBe(true);
      expect(seen.launchers).toBe(0);
      expect(cloud.fakeAgentLaunches()).toHaveLength(1);
    });
  });
}
