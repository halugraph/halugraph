/**
 * *(the local model, spec §13.17)* In the browser, against the harness's fake model server and the fake Gemini: never a real one.
 *
 *  - on a laptop: the picker (last, not selected), a start with it (what the fake `opencode` runs with, what reaches each fake), Restart, a
 *    reload (nothing starts by itself), the computer going off (the notice, no start, and back), with not one request at Google;
 *  - with Google's budget used up it starts all the same;
 *  - pictures of the picker, ready, off, not in this workspace yet and with the budget used up, laptop and phone, dark and light, in each
 *    test's output folder; on a phone nothing is wider than the page.
 */
import { expect, type Locator, type Page } from '@playwright/test';
import { BROWSER_ARGS } from '../project';
import { CLOUD_AI_LOCAL, CLOUD_BROWSER_ARGS, type Cloud } from '../cloud';
import { SLOW, noAutoStart, openUi, project, showPanel, test } from './preview-steps';

const MODEL = `local-${CLOUD_AI_LOCAL.model}`;
const { name: NAME } = CLOUD_AI_LOCAL;

test.use({
  launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] },
  cloudOptions: {
    ai: { local: CLOUD_AI_LOCAL },
    users: [
      { id: 1001, login: 'alice', name: 'Alice' },
      // below one request's smallest reservation: used up from the start
      { id: 1002, login: 'bob', name: 'Bob', aiDailyUsd: 0.1 },
    ],
  },
});
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

/** A command-line agent counts as connected until 90 s after its last request (as in cloud-ai.spec.ts). */
const PRESENCE_GONE = { timeout: 150_000 };

const terminals = (page: Page) => page.evaluate(() => (window.__halugraph!.store.getState().server?.terminals ?? []).map((t) => ({ id: t.id, running: t.running, aiModel: t.aiModel, title: t.title })));
const runCommand = (page: Page, id: string) => page.evaluate((c) => void window.__halugraph!.runCommand(c), id);
const launcher = (page: Page) => page.getByTestId('agent-launcher').filter({ visible: true }).first();
const group = (card: Locator) => card.getByRole('radiogroup', { name: 'Model', exact: true });
const local = (card: Locator) => group(card).getByRole('radio', { name: new RegExp(`^${NAME}`) });
const gemini = (card: Locator) => group(card).getByRole('radio', { name: /^Gemini/ });
const start = (card: Locator) => card.getByRole('button', { name: /^Start (another )?OpenCode/ });
const strip = (page: Page, id: string) => page.locator(`[data-tour="terminal:${id}"]`).getByTestId('terminal-status');
/** What reached Google's fake; `[]` is the promise of every test here. */
const atGoogle = async (cloud: Cloud) => (await cloud.ai!.requests()).map((r) => r.rpc);

/** The card in the Agent panel, or on a phone in the chat, with halugraph AI chosen. */
async function card(page: Page, phone: boolean): Promise<Locator> {
  if (phone) await page.getByRole('button', { name: 'Choose one' }).filter({ visible: true }).first().click();
  else await showPanel(page, 'agent');
  const c = launcher(page);
  await expect(c.getByRole('radio', { name: /^OpenCode/ })).toHaveAttribute('data-status', 'ready', SLOW);
  await c.getByRole('radio', { name: /^OpenCode/ }).click();
  await c.getByRole('radio', { name: /^halugraph AI/ }).click();
  await expect(group(c)).toBeVisible(SLOW);
  return c;
}

async function open(page: Page, cloud: Cloud, slug: string, login = 'alice'): Promise<void> {
  const session = await cloud.api(login);
  await project(session, slug);
  await noAutoStart(session, slug);
  await cloud.signIn(page, login);
  await openUi(page, cloud, slug, login);
}

/** The card, dark and light. */
async function pictures(page: Page, c: Locator, name: string): Promise<void> {
  for (const _ of [1, 2]) {
    const mode = await page.evaluate(() => (getComputedStyle(document.body).backgroundColor.match(/\d+/g)!.map(Number)[0] < 128 ? 'dark' : 'light'));
    // a card higher than its panel is cut in a picture: the group is what is new
    await group(c).scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`${name}-${mode}.png`) });
    await start(c).scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath(`${name}-below-${mode}.png`) });
    await runCommand(page, 'view.toggleTheme');
    await page.waitForTimeout(300);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'nothing is wider than the page').toBeLessThanOrEqual(0);
  expect(await c.evaluate((e) => e.scrollWidth - e.clientWidth), 'nothing is wider than the card').toBeLessThanOrEqual(0);
}

test('chosen, it starts, restarts and stops on its own side: nothing reaches Google', async ({ page, cloud }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await open(page, cloud, 'not-at-google');
  const c = await card(page, false);
  await expect(group(c).getByRole('radio')).toHaveText([/^Gemini.*at Google · the default$/, new RegExp(`^${NAME}not at Google, on a computer of whoever runs .+ · free · slower in long sessions$`)]);
  await expect(gemini(c)).toHaveAttribute('aria-checked', 'true');
  await expect(c.getByTestId('launcher-trust')).toContainText(`to keep a session off Google, start it with ${NAME}.`);
  await local(c).click();
  await expect(c.getByTestId('launcher-trust')).toContainText(`${NAME} runs on a computer of whoever runs`);
  await start(c).click();
  const said = async (n: number) => {
    await expect.poll(async () => (await cloud.ai!.local!.requests()).length, SLOW).toBeGreaterThanOrEqual(n);
    await expect.poll(() => cloud.fakeAgentLaunches().length, SLOW).toBe(n);
    expect(cloud.fakeAgentLaunches().at(-1)!.args).toContain(`halugraph-local/${MODEL}`);
  };
  await said(1);
  await expect(page.getByTestId('status-agent')).toContainText('Agent waiting', SLOW);
  const [first] = await terminals(page);
  expect(first.aiModel).toBe(MODEL);
  await expect(page.locator('.dv-tab').filter({ hasText: `OpenCode · halugraph AI, ${NAME}` })).toHaveCount(1, SLOW);

  // Restart names it again
  await page.locator(`[data-terminal-id="${first.id}"]`).click();
  await expect(page.locator(`[data-terminal-id="${first.id}"] textarea`)).toBeFocused(SLOW);
  await page.keyboard.press('Control+c');
  await page.keyboard.type('exit');
  await page.keyboard.press('Enter');
  await strip(page, first.id).getByRole('button', { name: 'Restart' }).click(SLOW);
  await said(2);
  const second = (await terminals(page)).find((t) => t.running)!;
  expect(second.aiModel).toBe(MODEL);

  // closed and opened again: nothing starts by itself, and it is still the one chosen
  await strip(page, second.id).getByRole('button', { name: 'Close' }).click();
  await page.getByRole('dialog', { name: 'Close terminal?' }).getByRole('button', { name: 'Close terminal' }).click();
  await expect.poll(async () => (await terminals(page)).length, SLOW).toBe(0);
  await cloud.ai!.local!.state('off');
  await expect.poll(async () => (await (await cloud.api('alice')).me()).ai?.local?.state, SLOW).toBe('off');
  await openUi(page, cloud, 'not-at-google');
  await expect(page.getByTestId('status-start-agent')).toBeVisible(PRESENCE_GONE);
  const again = await card(page, false);
  await expect(local(again)).toHaveAttribute('aria-checked', 'true');
  await expect(local(again)).toContainText('not reachable right now');
  await expect(again.getByTestId('launcher-ai-problem')).toContainText(`${NAME} cannot be reached right now`);
  await expect(start(again)).toBeDisabled();
  await page.waitForTimeout(6_000);
  expect(await terminals(page)).toEqual([]);

  // back: the card notices without a reload
  await cloud.ai!.local!.state('ready');
  await expect(start(again)).toBeEnabled(SLOW);
  await expect(again.getByRole('status').filter({ hasText: `${NAME} can be reached again.` })).toBeVisible();
  expect(cloud.fakeAgentLaunches()).toHaveLength(2);
  expect(await atGoogle(cloud)).toEqual([]);
});

test("Google's budget used up: Gemini cannot start, the local model can and goes on", async ({ page, cloud, context }) => {
  test.setTimeout(180_000);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await open(page, cloud, 'used-up', 'bob');
  const c = await card(page, false);
  await expect(c.getByTestId('launcher-ai-problem')).toContainText(`${NAME} still works.`);
  await expect(start(c)).toBeDisabled();
  await local(c).click();
  await start(c).click();
  await expect(page.getByTestId('status-agent')).toContainText('Agent waiting', SLOW);
  await page.evaluate(() => (window.__halugraph!.cloudMe as unknown as { setState(p: Record<string, unknown>): void }).setState({ aiPollMs: 500 }));
  await page.waitForTimeout(3_000);
  await expect(page.getByTestId('ai-stopped')).toHaveCount(0);
  expect(await atGoogle(cloud)).toEqual([]);
  const dash = await context.newPage();
  await dash.goto(`${cloud.origin}/bob/`);
  await expect(dash.getByTestId('halugraph-ai-local')).toContainText(`${NAME}: ready · free, on a computer of whoever runs`, SLOW);
  for (const colorScheme of ['dark', 'light'] as const) {
    await dash.evaluate((mode) => localStorage.setItem('halugraph.theme', mode), colorScheme);
    await dash.reload();
    await expect(dash.getByTestId('halugraph-ai-local')).toBeVisible(SLOW);
    await dash.getByTestId('halugraph-ai').screenshot({ path: test.info().outputPath(`dashboard-${colorScheme}.png`) });
  }
  await dash.close();
});

for (const phone of [false, true]) {
  test.describe(phone ? 'pictures, phone' : 'pictures, laptop', () => {
    test.use(phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 1000 } });
    const size = phone ? 'phone' : 'laptop';

    test('ready, off, not in this workspace yet', async ({ page, cloud }) => {
      test.setTimeout(240_000);
      await open(page, cloud, 'pictures');
      // one sign-in for all the asking: they are limited
      const alice = await cloud.api('alice');
      let c = await card(page, phone);
      await pictures(page, c, `gemini-${size}`);
      await local(c).click();
      await pictures(page, c, `ready-${size}`);

      await cloud.ai!.local!.state('off');
      await expect.poll(async () => (await alice.me()).ai?.local?.state, SLOW).toBe('off');
      await openUi(page, cloud, 'pictures');
      c = await card(page, phone);
      await expect(start(c)).toBeEnabled();
      await local(c).click();
      await expect(start(c)).toBeDisabled();
      await pictures(page, c, `off-${size}`);

      // a workspace from before the site had it: its server does not name it
      await cloud.ai!.local!.state('ready');
      // the restart is offered only while the model is ready
      await expect.poll(async () => (await alice.me()).ai?.local?.state, SLOW).toBe('ready');
      await page.route('**/api/agents/available*', async (route) => {
        const answer = await route.fetch();
        const body = await answer.json();
        for (const a of body.agents) delete a.halugraphAi?.local;
        await route.fulfill({ response: answer, json: body });
      });
      await openUi(page, cloud, 'pictures');
      c = await card(page, phone);
      await local(c).click();
      await expect(c.getByTestId('launcher-ai-problem').getByRole('button', { name: 'Restart workspace' })).toBeVisible();
      await expect(start(c)).toBeDisabled();
      await pictures(page, c, `restart-${size}`);
    });

    test('budget used up', async ({ page, cloud }) => {
      test.setTimeout(180_000);
      await open(page, cloud, 'pictures', 'bob');
      const c = await card(page, phone);
      await expect(c.getByTestId('launcher-ai-problem')).toBeVisible(SLOW);
      await pictures(page, c, `used-up-${size}`);
    });
  });
}
