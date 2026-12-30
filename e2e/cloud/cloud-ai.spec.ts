/**
 * halugraph AI in the browser (spec §13.17 The launcher, Dashboard and admin; §13.11 "e2e"): a real gateway with the `process`
 * backend, halugraph AI on (`cloudOptions.ai`: the harness runs the broker in process against the FAKE Gemini — never a
 * real Google call or key), real workspaces with the supervisor's forwarder and files, real project servers, the real UI
 * under the gateway's CSP (the `csp` fixture), and the fake `opencode` (e2e/fake-agents/: started by the workspace's
 * launcher with `OPENCODE_CONFIG`, it sends OpenCode-shaped requests through the forwarder).
 *
 *  1. alice → a project → Agent panel → OpenCode → the "Model for OpenCode" group with **halugraph AI** (preselected:
 *     no model of her own) and **Your own AI**, "today $0.00 of $5.00", the note naming Google.
 *  6. Before any Start: the status bar's Start agent → OpenCode → the blocker toast (`HALUGRAPH_AI_CHOOSE_FIRST`, recorded:
 *     it shows only a while), the Agent panel shown, nothing launched.
 *  2. halugraph AI → Start → a terminal "OpenCode · halugraph AI" (`TerminalInfo.ai`) runs the fake with the config:
 *     "halugraph AI said: <the fake's text>"; the fake Gemini saw the broker's rewrite (`thinkingLevel: "medium"` for the
 *     fake's "high", no `thinkingBudget`, `maxOutputTokens` 32 000, its own key, a pseudonymous `safety_identifier`) —
 *     and none of the workspace's key; the agent connects.
 *  3. The dashboard's halugraph AI card shows the day's cost ("Today: $0.02 of $5.00").
 *  6. The tab closed, the status bar's Start agent → OpenCode starts halugraph AI (the remembered choice).
 *  8. Restart of that terminal (after it exited) → it starts again with halugraph AI (the tab title).
 *  7. The admin (alice) sees the **halugraph AI** card (its title not upper-cased) and the "AI today" column.
 *  4. Mid-compile: the fake Gemini's reply to the compile's first step leaves exactly less than one step's bound of
 *     the budget → the second step is refused `budget-request` (a `lastError`, no `problem`) → within the `/me` poll
 *     (shortened through the UI's test hook) the toast and the Agent panel's notice "OpenCode stopped: …" with
 *     **Open terminal**, **Cancel compile** (cancels it: the fake gets the `cancel` event) and **Use your own AI** (closes
 *     the halugraph AI terminal and starts OpenCode without `OPENCODE_CONFIG`).
 *  5. bob, whose ACL budget (`ai_daily_usd: 0.1`) is below one request's smallest reservation: the card shows the used-up
 *     text and disables Start for halugraph AI only; **Your own AI** starts (no `OPENCODE_CONFIG`).
 *  9. (`aiModels`) Two Gemini models: Carbon chosen in the group "Gemini model" reaches Carbon at the fake; it is remembered, so after a
 *     restart of the workspace it starts by itself with Carbon; the dashboard names both, the admin's card the use of each. bob, whose
 *     budget is too small for Carbon's smallest request: his line says so, Helium starts by itself.
 *
 * *(auto start)* Its projects turned the automatic start off (`noAutoStart`): that is `cloud-ai-autostart.spec.ts`. bob's needs no
 * such thing: with a used-up budget nothing starts.
 *
 * Money: the harness's price is set here (`PRICE`: $0.75 / $3.75 / $0.075 per 1M tokens) and the arithmetic is the
 * shared meter's (`costMicroUsd`, `minReserveMicroUsd`), so the spec says what the broker must charge.
 */
import { expect, type Locator, type Page } from '@playwright/test';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, type Cloud, type CloudApiSession } from '../cloud';
import { recordTexts } from '../transient';
import { SLOW, noAutoStart, openUi, project, showPanel, test } from './preview-steps';
import { DEFAULT_USAGE, FAKE_GEMINI_KEY } from '../../src/cloud/testing/fakeGemini';
import { AI_BUDGET_USER_TEXT, AI_REFUSALS, costMicroUsd, minReserveMicroUsd, usageFromMetadata, type AiPrice } from '../../src/shared/halugraphAi';

const MODEL = 'gemini-3.8-flash';
/** The site's price (Google's 2026 figures), in pico-USD per token. */
const PRICE: AiPrice = { model: MODEL, from: '2026-01-01', inputPico: 750_000, outputPico: 3_750_000, cachedInputPico: 75_000, audioInputPico: 750_000 };
const BUDGET = 5_000_000;
const MAX_OUTPUT = 32_000;
const PROMPT = 'Read AGENTS.md and strictly follow it.';
const TOASTS = '[aria-label="Notifications"] [role="status"], [aria-label="Notifications"] [role="alert"]';
/** The launcher's texts (src/ui/launcher/model.ts pins them; the spec states them as the artist reads them). */
const CHOOSE_FIRST = 'Choose halugraph AI or your own AI for OpenCode in the Agent panel first.';
const STOPPED = 'OpenCode stopped';
const COMPILE_AGAIN = 'Compile again once your own AI is connected';
const BUDGET_REQUEST_TEXT = AI_REFUSALS['budget-request'].text;
/** The UI's `/me` poll while a halugraph AI terminal runs is 60 s (`AI_ME_POLL_MS`); the test hook shortens it. */
const POLL_HOOK_MS = 1500;
/** Without the hook the notice still comes: the poll's first ask is 60 s after the terminal started, then every 60 s. */
const NOTICE = { timeout: 130_000 };
/**
 * A command-line agent counts as connected until 90 s after its last request (src/server/bridge.ts
 * `PRESENCE_WINDOW_MS`, re-evaluated every 10 s): after its tab is closed, the status bar offers Start agent again only then.
 */
const PRESENCE_GONE = { timeout: 150_000 };

test.use({
  launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] },
  cloudOptions: {
    ai: { dailyBudgetMicroUsd: BUDGET, totalBudgetMicroUsd: 15_000_000, model: MODEL, thinking: 'medium', maxOutputTokens: MAX_OUTPUT, prices: [PRICE] },
    users: [
      { id: 1001, login: 'alice', name: 'Alice', admin: true },
      // (case 5) a budget below the smallest reservation ($0.123): used up from the start
      { id: 1002, login: 'bob', name: 'Bob', aiDailyUsd: 0.1 },
    ],
  },
});
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

// ---------------------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------------------

interface Term {
  id: string;
  title: string;
  kind: string;
  agent?: string;
  running: boolean;
  ai?: string;
}

/** The project server's terminals as the UI's store has them. */
const terminals = (page: Page): Promise<Term[]> => page.evaluate(() => (window.__halugraph!.store.getState().server?.terminals ?? []) as unknown as Term[]);
const opencodeTerms = async (page: Page, ai: boolean) => (await terminals(page)).filter((t) => t.kind === 'agent' && t.agent === 'opencode' && (t.ai === 'halugraph') === ai);
const screenOf = (page: Page, id: string) => page.locator(`[data-terminal-id="${id}"] .xterm-rows`);
/** A terminal's status strip (state, Restart, Close). */
const stripOf = (page: Page, id: string) => page.locator(`[data-tour="terminal:${id}"]`).getByTestId('terminal-status');
/** Whether a toast holding every one of `texts` was shown since `recordTexts` (its title, its text, its buttons' names). */
const shownWith = (recorded: () => Promise<string[]>, ...texts: string[]) => async () => (await recorded()).some((t) => texts.every((x) => t.includes(x)));
const launcherIn = (page: Page) => page.locator('[data-tour="agent"]').getByTestId('agent-launcher');
const modelGroup = (launcher: Locator) => launcher.getByRole('radiogroup', { name: 'Model for OpenCode' });
const startOpenCode = (launcher: Locator) => launcher.getByRole('button', { name: /^Start (another )?OpenCode/ });

/** The Agent panel with OpenCode chosen and found (the fake). */
async function chooseOpenCode(page: Page): Promise<Locator> {
  await showPanel(page, 'agent');
  const launcher = launcherIn(page);
  const opencode = launcher.getByRole('radiogroup', { name: 'Agent' }).getByRole('radio', { name: /OpenCode/ });
  await expect(opencode).toHaveAttribute('data-status', 'ready', SLOW);
  await opencode.click();
  await expect(opencode).toHaveAttribute('aria-checked', 'true');
  return launcher;
}

/** The newest halugraph AI terminal (waits for it). */
async function newestAiTerminal(page: Page, notIn: string[] = []): Promise<Term> {
  let found: Term | undefined;
  await expect
    .poll(async () => {
      found = (await opencodeTerms(page, true)).filter((t) => !notIn.includes(t.id)).at(-1);
      return found?.id ?? null;
    }, SLOW)
    .not.toBeNull();
  return found!;
}

/** `GET /_/api/admin/overview` as an admin (node-side; not under test). */
async function adminOverview(admin: CloudApiSession): Promise<any> {
  const r = await admin.get('/_/api/admin/overview');
  expect(r.status, r.text.slice(0, 300)).toBe(200);
  return r.json();
}
const adminRowAi = async (admin: CloudApiSession, login: string) => (await adminOverview(admin)).users.find((u: { login: string }) => u.login === login)?.ai;

/** A stream reply whose usage costs exactly `microUsd` at `PRICE` (candidates at $3.75 / 1M, the rest as prompt). */
function usageCosting(microUsd: number): Record<string, number> {
  // never without input tokens: the broker charges an answer that reports none at its whole reservation
  const candidates = 4 * (Math.floor(microUsd / 15) - 1); // 4 output tokens = 15 µUSD
  const prompt = 4 * Math.floor((microUsd - (candidates / 4) * 15) / 3); // 4 input tokens = 3 µUSD
  return { promptTokenCount: prompt, candidatesTokenCount: candidates, totalTokenCount: prompt + candidates };
}
const costOf = (usage: Record<string, unknown>) => costMicroUsd(usageFromMetadata(usage)!, PRICE);

/** The UI's test hook: the halugraph AI `/me` poll every `ms` instead of 60 s (`useCloudMe` state `aiPollMs`). */
async function shortenAiPoll(page: Page, ms: number): Promise<void> {
  await page.evaluate((v) => (window.__halugraph!.cloudMe as unknown as { setState(p: Record<string, unknown>): void }).setState({ aiPollMs: v }), ms);
}

/** Start halugraph AI from the card and wait until the fake said hello (connected). */
async function startHalugraphAi(page: Page, cloud: Cloud, launcher: Locator): Promise<Term> {
  const group = modelGroup(launcher);
  await group.getByRole('radio', { name: /^halugraph AI/ }).click();
  await startOpenCode(launcher).click();
  const term = await newestAiTerminal(page);
  await expect(screenOf(page, term.id)).toContainText(`fake opencode: halugraph AI said: ${cloud.ai!.defaultText}`, SLOW);
  await expect(page.getByTestId('status-agent')).toContainText('Fake OpenCode', SLOW);
  return term;
}

// ---------------------------------------------------------------------------------------------------------
// the journey
// ---------------------------------------------------------------------------------------------------------

test('halugraph AI from the Agent panel: the choice, the blocker, a start, the cost on the dashboard, the status bar, a restart, the admin page', async ({ page, cloud, context }) => {
  test.setTimeout(480_000);
  expect(cloud.ai, 'halugraph AI is on in this cloud').not.toBeNull();
  const ai = cloud.ai!;
  const alice = await cloud.api('alice');
  await project(alice, 'ai-synth');
  await noAutoStart(alice, 'ai-synth');
  await cloud.signIn(page, 'alice');
  await openUi(page, cloud, 'ai-synth');

  // 1. the choice: a separate radiogroup below the agents, halugraph AI preselected (no model of her own), the note
  const launcher = await chooseOpenCode(page);
  const group = modelGroup(launcher);
  await expect(group).toBeVisible(SLOW);
  const halugraph = group.getByRole('radio', { name: /^halugraph AI/ });
  const own = group.getByRole('radio', { name: /^Your own AI/ });
  await expect(halugraph).toBeVisible();
  await expect(own).toBeVisible();
  await expect(halugraph).toHaveAttribute('aria-checked', 'true');
  await expect(group).toContainText('Gemini 3.8 Flash');
  await expect(group).toContainText('today $0.00 of $5.00');
  // not a radio inside the OpenCode row
  await expect(launcher.getByRole('radiogroup', { name: 'Agent' }).getByRole('radiogroup')).toHaveCount(0);
  const note = launcher.getByTestId('launcher-trust');
  await expect(note).toContainText('halugraph AI');
  await expect(note).toContainText('Google');
  await expect(note).toContainText('$5.00 a day');
  expect(await launcher.textContent()).not.toMatch(/Halugraph AI/);

  // 6a. the status bar with nothing remembered: OpenCode → the blocker, the Agent panel; nothing starts
  const toasts = await recordTexts(page, TOASTS);
  await page.getByTestId('status-start-agent').click();
  await page.getByRole('menu', { name: 'Start agent' }).getByRole('menuitem', { name: /OpenCode/ }).click();
  await expect.poll(shownWith(toasts, CHOOSE_FIRST), SLOW).toBe(true);
  await expect(launcherIn(page)).toBeVisible();
  expect(cloud.fakeAgentLaunches()).toEqual([]);

  // 2. halugraph AI → Start: the first reply costs $0.0165 (12 000 in, 2 000 out), within the request's bound
  const firstUsage = { promptTokenCount: 12_000, candidatesTokenCount: 1_500, thoughtsTokenCount: 500, totalTokenCount: 14_000 };
  await ai.script({ usage: firstUsage });
  await group.getByRole('radio', { name: /^halugraph AI/ }).click();
  await startOpenCode(launcher).click();
  const first = await newestAiTerminal(page);
  expect(first.title).toBe('OpenCode · halugraph AI');
  await expect(page.locator('.dv-tab').filter({ hasText: 'OpenCode · halugraph AI' })).toHaveCount(1, SLOW);
  await expect(screenOf(page, first.id)).toContainText(`fake opencode: halugraph AI said: ${ai.defaultText}`, SLOW);
  await expect(page.getByTestId('status-agent')).toContainText('Fake OpenCode', SLOW);
  const launches = cloud.fakeAgentLaunches();
  expect(launches).toHaveLength(1);
  expect(launches[0]).toMatchObject({ agent: 'opencode', args: ['--model', `halugraph/${MODEL}`, '--prompt', PROMPT] });
  expect((launches[0] as unknown as { opencodeConfig?: string }).opencodeConfig).toMatch(/\/opencode\.json$/);
  expect(cloud.fakeAgentAi()).toEqual([{ step: 'start', status: 200, text: ai.defaultText }]);
  // what reached the fake Gemini: the broker's rewrite with the site's key, nothing of the workspace's
  const streams = (await ai.requests()).filter((r) => r.rpc === 'streamGenerateContent');
  expect(streams).toHaveLength(1);
  const sent = streams[0];
  expect(sent.path).toBe(`/v1beta/models/${MODEL}:streamGenerateContent`);
  expect(sent.query).toEqual({ alt: 'sse' });
  expect(sent.headers['x-goog-api-key']).toBe(FAKE_GEMINI_KEY);
  expect(sent.headers).not.toHaveProperty('origin');
  expect(sent.headers).not.toHaveProperty('x-opencode-session-id');
  const body = sent.body as { generationConfig: Record<string, any>; labels?: Record<string, string>; contents: unknown[] };
  expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'medium' });
  expect(body.generationConfig).not.toHaveProperty('thinkingBudget');
  expect(body.generationConfig.maxOutputTokens).toBe(MAX_OUTPUT);
  expect(body.labels?.safety_identifier).toMatch(/^hlg-[0-9a-f]{24}$/);
  expect(JSON.stringify(body)).toContain(PROMPT);

  // 3. the dashboard's card: the day's cost
  const firstCost = costOf(firstUsage);
  expect(firstCost).toBe(16_500);
  await expect.poll(async () => (await alice.me()).ai?.usedMicroUsd, SLOW).toBe(firstCost);
  const dash = await context.newPage();
  await dash.goto(`${cloud.origin}/alice/`);
  const card = dash.getByTestId('halugraph-ai');
  await expect(card).toContainText('Today: $0.02 of $5.00', SLOW);
  await expect(card).toContainText('Gemini 3.8 Flash for OpenCode');
  await dash.close();

  // 6b. the tab closed; the status bar now starts what was remembered: halugraph AI
  await stripOf(page, first.id).getByRole('button', { name: 'Close' }).click();
  await page.getByRole('dialog', { name: 'Close terminal?' }).getByRole('button', { name: 'Close terminal' }).click();
  await expect.poll(async () => (await terminals(page)).map((t) => t.id), SLOW).not.toContain(first.id);
  await expect(page.getByTestId('status-start-agent')).toBeVisible(PRESENCE_GONE);
  await page.getByTestId('status-start-agent').click();
  const item = page.getByRole('menu', { name: 'Start agent' }).getByRole('menuitem', { name: /OpenCode/ });
  await expect(item).toContainText('OpenCode (halugraph AI)');
  await item.click();
  const second = await newestAiTerminal(page, [first.id]);
  await expect(screenOf(page, second.id)).toContainText('fake opencode: halugraph AI said:', SLOW);
  expect(cloud.fakeAgentLaunches()).toHaveLength(2);
  expect((cloud.fakeAgentLaunches()[1] as unknown as { opencodeConfig?: string }).opencodeConfig).toMatch(/\/opencode\.json$/);

  // 8. the agent and its shell exit; Restart starts it again with halugraph AI
  await page.locator(`[data-terminal-id="${second.id}"]`).click();
  await expect(page.locator(`[data-terminal-id="${second.id}"] textarea`)).toBeFocused(SLOW);
  await page.keyboard.press('Control+c');
  await page.keyboard.type('exit');
  await page.keyboard.press('Enter');
  await expect(stripOf(page, second.id).getByTestId('terminal-state')).toHaveText(/Exited/, SLOW);
  await stripOf(page, second.id).getByRole('button', { name: 'Restart' }).click();
  const third = await newestAiTerminal(page, [first.id, second.id]);
  expect(third.title).toBe('OpenCode · halugraph AI');
  await expect(screenOf(page, third.id)).toContainText('fake opencode: halugraph AI said:', SLOW);
  expect(cloud.fakeAgentLaunches()).toHaveLength(3);
  expect((cloud.fakeAgentLaunches()[2] as unknown as { opencodeConfig?: string }).opencodeConfig).toMatch(/\/opencode\.json$/);

  // 7. the admin page: the card (title not upper-cased) and the AI today column
  const used = firstCost + 2 * costOf(DEFAULT_USAGE as Record<string, unknown>);
  await expect.poll(async () => (await adminRowAi(alice, 'alice'))?.usedMicroUsd, SLOW).toBe(used);
  const admin = await context.newPage();
  await admin.goto(`${cloud.origin}/_/admin/`);
  const aiCard = admin.getByTestId('admin-ai');
  const title = aiCard.getByRole('heading', { name: 'halugraph AI' });
  await expect(title).toBeVisible(SLOW);
  expect(await title.evaluate((el) => getComputedStyle(el).textTransform)).toBe('none');
  await expect(aiCard).toContainText('Service running');
  await expect(aiCard).toContainText(`Model: ${MODEL} (Gemini 3.8 Flash)`);
  await expect(aiCard).toContainText('Today (UTC): $0.02 of $15.00 · 3 requests · 1 user');
  await expect(aiCard).toContainText('Input above the bound: 0');
  const users = admin.getByTestId('users');
  await expect(users.getByRole('columnheader', { name: 'AI today' })).toBeVisible();
  const aliceRow = users.locator('[data-testid="admin-user"][data-login="alice"]');
  await expect(aliceRow.getByTestId('admin-user-ai')).toContainText('$0.02 / $5.00');
  await expect(aliceRow.getByTestId('admin-user-ai')).toContainText('3 requests');
  expect(await admin.locator('body').textContent()).not.toMatch(/Halugraph AI|HALUGRAPH AI/);
  await admin.close();
});

test('(case 4) halugraph AI stops OpenCode mid-compile: the toast and the notice, Cancel compile, Use your own AI', async ({ page, cloud }) => {
  test.setTimeout(300_000);
  const ai = cloud.ai!;
  const alice = await cloud.api('alice');
  await project(alice, 'ai-compile');
  await noAutoStart(alice, 'ai-compile');
  await cloud.signIn(page, 'alice');
  await openUi(page, cloud, 'ai-compile');
  await shortenAiPoll(page, POLL_HOOK_MS);

  const launcher = await chooseOpenCode(page);
  const term = await startHalugraphAi(page, cloud, launcher);
  // the start step settled at the fake's default usage
  const start = costOf(DEFAULT_USAGE as Record<string, unknown>);
  await expect.poll(async () => (await adminRowAi(alice, 'alice'))?.usedMicroUsd, SLOW).toBe(start);

  // the compile's first step leaves the user 1.5 ¢ below the smallest reservation: not used up (no `problem`), but the
  // second step (the same ~80 KB, more than one smallest reservation) does not fit → 403 budget-request (a lastError)
  const minReserve = minReserveMicroUsd(PRICE, MAX_OUTPUT);
  const target = BUDGET - minReserve - 1_500;
  const usage = usageCosting(target - start);
  const settled = start + costOf(usage);
  expect(settled).toBeLessThanOrEqual(target);
  expect(settled).toBeGreaterThan(target - 3);
  await ai.script({ usage });

  const toasts = await recordTexts(page, TOASTS);
  await showPanel(page, 'welcome');
  await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('F5');
  await expect(screenOf(page, term.id)).toContainText('fake opencode: halugraph AI refused:', SLOW);
  await expect.poll(() => cloud.fakeAgentAi().map((s) => [s.step, s.status, s.reason ?? null]), SLOW).toEqual([
    ['start', 200, null],
    ['compile-plan', 200, null],
    ['compile-build', 403, 'cloud-ai-budget-request'],
  ]);
  expect(cloud.fakeAgentAi().at(-1)!.text).toBe(BUDGET_REQUEST_TEXT);
  const compileId = /fake opencode: compile (\d{8}-\d{6})/.exec((await screenOf(page, term.id).textContent()) ?? '')?.[1];
  expect(compileId, 'the compile the fake started').toBeTruthy();
  // still not "used up": the problem is absent, the last error is the refusal (what the notice must follow)
  const me = (await alice.me()).ai;
  expect(me.problem).toBeUndefined();
  await expect.poll(async () => (await alice.me()).ai?.lastError?.code, SLOW).toBe('budget-request');

  // within the poll: the toast and the Agent panel's notice
  await expect.poll(shownWith(toasts, STOPPED, BUDGET_REQUEST_TEXT), NOTICE).toBe(true);
  await showPanel(page, 'agent');
  const notice = page.locator('[data-tour="agent"]').getByTestId('ai-stopped');
  await expect(notice).toContainText(`${STOPPED}: ${BUDGET_REQUEST_TEXT}`, NOTICE);
  await expect(notice.getByRole('button', { name: 'Open terminal' })).toBeVisible();
  const cancel = notice.getByRole('button', { name: 'Cancel compile' });
  await expect(cancel).toBeVisible();
  await expect(notice.getByRole('button', { name: 'Use your own AI' })).toBeVisible();

  // Cancel compile: the compile is cancelled (the fake, still in its loop, gets the cancel event); the button goes
  await cancel.click();
  await expect(screenOf(page, term.id)).toContainText(`fake opencode: cancel ${compileId}`, SLOW);
  await expect(cancel).toHaveCount(0, SLOW);

  // Use your own AI: the halugraph AI terminal closes, OpenCode starts without OPENCODE_CONFIG
  await notice.getByRole('button', { name: 'Use your own AI' }).click();
  await expect.poll(async () => (await opencodeTerms(page, true)).filter((t) => t.running).length, SLOW).toBe(0);
  await expect.poll(async () => (await opencodeTerms(page, false)).length, SLOW).toBe(1);
  await expect.poll(() => cloud.fakeAgentLaunches().length, SLOW).toBe(2);
  const ownLaunch = cloud.fakeAgentLaunches()[1] as unknown as Record<string, unknown>;
  expect(ownLaunch.agent).toBe('opencode');
  expect(ownLaunch).not.toHaveProperty('opencodeConfig');
  expect(ownLaunch.args).not.toContain(`halugraph/${MODEL}`);
  // the toast went with the notice's action (its buttons would act on the closed terminal)
  await expect(page.locator(TOASTS).filter({ hasText: STOPPED })).toHaveCount(0, SLOW);
  // the new terminal's tab took the focus in the bottom group: back to the Agent panel, the notice says what is next
  await showPanel(page, 'agent');
  await expect(notice).toContainText(COMPILE_AGAIN, SLOW);
  // nothing more reached halugraph AI
  expect(cloud.fakeAgentAi()).toHaveLength(3);
});

test('(case 5) a budget used up: the card says so and disables Start for halugraph AI only; Your own AI starts', async ({ page, cloud }) => {
  test.setTimeout(240_000);
  const bob = await cloud.api('bob');
  await project(bob, 'tiny-budget');
  // (ACL ai_daily_usd: 0.1 < the smallest reservation) used up from the start, as the broker's rule says
  await expect.poll(async () => (await bob.me()).ai?.problem?.code, SLOW).toBe('budget-user');
  await cloud.signIn(page, 'bob');
  // the dashboard's card says it too
  const card = page.getByTestId('halugraph-ai');
  await expect(card).toContainText('Today: $0.00 of $0.10', SLOW);
  await expect(card.getByRole('alert')).toHaveText(AI_BUDGET_USER_TEXT);
  await openUi(page, cloud, 'tiny-budget', 'bob');

  const launcher = await chooseOpenCode(page);
  const group = modelGroup(launcher);
  await group.getByRole('radio', { name: /^halugraph AI/ }).click();
  await expect(launcher).toContainText(AI_BUDGET_USER_TEXT, SLOW);
  await expect(startOpenCode(launcher)).toBeDisabled();
  await group.getByRole('radio', { name: /^Your own AI/ }).click();
  await expect(startOpenCode(launcher)).toBeEnabled();
  await startOpenCode(launcher).click();
  await expect.poll(() => cloud.fakeAgentLaunches().length, SLOW).toBe(1);
  const launch = cloud.fakeAgentLaunches()[0] as unknown as Record<string, unknown>;
  expect(launch).not.toHaveProperty('opencodeConfig');
  expect(await opencodeTerms(page, true)).toEqual([]);
  expect(await cloud.ai!.requests()).toEqual([]);
});

// ---------------------------------------------------------------------------------------------------------
// several Gemini models
// ---------------------------------------------------------------------------------------------------------

test.describe('(case 9) two Gemini models', () => {
  const [HELIUM, CARBON] = ['gemini-helium', 'gemini-4-carbon'];
  test.use({
    cloudOptions: {
      aiModels: true,
      ai: { maxOutputTokens: MAX_OUTPUT },
      users: [
        { id: 1001, login: 'alice', name: 'Alice', admin: true },
        // enough for a request to Helium ($0.24 of output), not for one to Carbon ($0.64)
        { id: 1002, login: 'bob', name: 'Bob', aiDailyUsd: 0.5 },
      ],
    },
  });
  const geminiGroup = (launcher: Locator) => launcher.getByRole('radiogroup', { name: 'Gemini model' });
  const streamPaths = async (cloud: Cloud) => (await cloud.ai!.requests()).filter((r) => r.rpc === 'streamGenerateContent').map((r) => r.path);

  test('Carbon chosen reaches Carbon, is remembered for the automatic start, and is in the figures', async ({ page, cloud, context }) => {
    test.setTimeout(300_000);
    const alice = await cloud.api('alice');
    await project(alice, 'two-models');
    await noAutoStart(alice, 'two-models');
    await cloud.signIn(page, 'alice');
    await openUi(page, cloud, 'two-models');
    const launcher = await chooseOpenCode(page);
    await modelGroup(launcher).getByRole('radio', { name: /^halugraph AI/ }).click();
    const group = geminiGroup(launcher);
    await expect(group.getByRole('radio', { name: /^Gemini Helium/ })).toHaveAttribute('aria-checked', 'true', SLOW);
    const carbon = group.getByRole('radio', { name: /^Gemini 4 Carbon/ });
    await expect(carbon).toContainText('strongest reasoning · uses your budget about 2.7× as fast');
    await expect(launcher).toContainText('You can switch any time inside OpenCode with /models.');
    await carbon.click();
    await expect(launcher.getByTestId('launcher-trust')).toContainText('Gemini 4 Carbon (your choice; /models switches)');
    await startOpenCode(launcher).click();
    const term = await newestAiTerminal(page);
    await expect(screenOf(page, term.id)).toContainText('fake opencode: halugraph AI said:', SLOW);
    expect(cloud.fakeAgentLaunches()[0]).toMatchObject({ agent: 'opencode', args: ['--model', `halugraph/${CARBON}`, '--prompt', PROMPT] });
    expect(await streamPaths(cloud)).toEqual([`/v1beta/models/${CARBON}:streamGenerateContent`]);

    // the workspace starts again: by itself, with the model chosen
    await expect(async () => {
      const r = await alice.post('/_/api/workspace/restart', {}); // one start per user per 10 s: too early, the operation fails
      expect(r.status, r.text).toBe(202);
      const { operation } = r.json() as { operation: { id: string } };
      const state = async () => ((await alice.get(`/_/api/operations/${operation.id}`)).json() as { operation: { state: string } }).operation.state;
      await expect.poll(state, { timeout: 30_000 }).toMatch(/^(done|failed)$/);
      expect(await state()).toBe('done');
    }).toPass({ timeout: 90_000, intervals: [3_000] });
    await alice.openProject('two-models');
    await openUi(page, cloud, 'two-models');
    await showPanel(page, 'agent');
    await expect(page.getByTestId('ai-auto-started').filter({ visible: true })).toContainText('halugraph AI started by itself with Gemini 4 Carbon.', SLOW);
    await expect.poll(() => cloud.fakeAgentLaunches().length, SLOW).toBe(2);
    expect(cloud.fakeAgentLaunches()[1].args).toContain(`halugraph/${CARBON}`);
    await expect.poll(async () => (await streamPaths(cloud)).filter((p) => p.includes(CARBON)).length, SLOW).toBe(2);

    const dash = await context.newPage();
    await dash.goto(`${cloud.origin}/alice/`);
    await expect(dash.getByTestId('halugraph-ai')).toContainText('Gemini Helium or Gemini 4 Carbon for OpenCode', SLOW);
    await dash.goto(`${cloud.origin}/_/admin/`);
    const lines = dash.getByTestId('admin-ai-models').getByRole('listitem');
    await expect(lines).toHaveText([/^Gemini Helium · thinking medium · \$0\.00 · 0 requests$/, /^Gemini 4 Carbon · thinking medium · .+ · 2 requests$/], SLOW);
    await dash.close();
  });

  test('a budget too small for Carbon: its line says so and it cannot start; Helium starts by itself', async ({ page, cloud }) => {
    test.setTimeout(240_000);
    const bob = await cloud.api('bob');
    await project(bob, 'small-budget');
    await cloud.signIn(page, 'bob');
    await openUi(page, cloud, 'small-budget', 'bob');
    await showPanel(page, 'agent');
    await expect(page.getByTestId('ai-auto-started').filter({ visible: true })).toContainText('halugraph AI started by itself with Gemini Helium.', SLOW);
    await expect(page.getByTestId('ai-auto-started-models').filter({ visible: true })).toHaveText('Switching to Gemini 4 Carbon (/models in its terminal) uses your budget about 2.7× as fast.');
    await expect.poll(() => streamPaths(cloud), SLOW).toEqual([`/v1beta/models/${HELIUM}:streamGenerateContent`]);
    const other = 'small-budget-2';
    await project(bob, other);
    await noAutoStart(bob, other);
    await openUi(page, cloud, other, 'bob');
    const launcher = await chooseOpenCode(page);
    await modelGroup(launcher).getByRole('radio', { name: /^halugraph AI/ }).click();
    const carbon = geminiGroup(launcher).getByRole('radio', { name: /^Gemini 4 Carbon/ });
    await expect(carbon).toContainText('needs more budget than you have left today', SLOW);
    await carbon.click();
    await expect(startOpenCode(launcher)).toBeDisabled();
    await geminiGroup(launcher).getByRole('radio', { name: /^Gemini Helium/ }).click();
    await expect(startOpenCode(launcher)).toBeEnabled();
  });
});
