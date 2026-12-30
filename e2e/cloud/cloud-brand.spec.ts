/**
 * The AIs a brand offers (spec §13.18) in a real browser: a gateway with the sample pack and `agents: [site, claude]`, halugraph AI
 * on (the fake Gemini) and the fake CLIs in every workspace.
 *
 *  - alice's launcher and the status bar's menu name only what is offered, in the brand's order; the site's AI is preselected and
 *    starts; the server refuses Codex, yet `codex` typed in a terminal of hers runs (with her own account: the list is about what
 *    the site offers, not about what a user may do);
 *  - bob has no budget: Claude Code only;
 *  - `agents: [site]`: bob has nothing to start, and one line says whom to ask.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Page } from '@playwright/test';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, type StartCloudOptions } from '../cloud';
import { openUi, project, showPanel, SLOW, test as base, noAutoStart } from './preview-steps';

const SAMPLE = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'cloud', 'testing', 'samplePack');
const USERS: StartCloudOptions['users'] = [
  { id: 1, login: 'alice', admin: true },
  { id: 2, login: 'bob', aiDailyUsd: 0 },
];

/** A cloud with the sample pack and this list of AIs. */
const branded = (agents: string) =>
  base.extend({
    cloudOptions: async ({}, use: (o: StartCloudOptions) => Promise<void>) => {
      const dir = mkdtempSync(join(tmpdir(), 'hlg-e2e-brand-'));
      writeFileSync(join(dir, 'brand.yaml'), `${readFileSync(join(SAMPLE, 'brand.yaml'), 'utf8')}\nagents: ${agents}\n`);
      try {
        await use({ auth: 'password', users: USERS, ai: true, config: { brandDir: dir } });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  });
const two = branded('[site, claude]');
const siteOnly = branded('[site]');
for (const t of [two, siteOnly]) {
  t.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
  t.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');
}

const launcherIn = (page: Page) => page.locator('[data-tour="agent"]').getByTestId('agent-launcher');
const rowsOf = (page: Page) => launcherIn(page).getByRole('radiogroup', { name: 'Agent' }).getByRole('radio');
const choices = (page: Page) => rowsOf(page).evaluateAll((els) => els.map((e) => e.getAttribute('data-choice')));

two('alice: only the offered AIs, the site\'s first; the server refuses another; a typed codex is her own business', async ({ page, cloud }, info) => {
  two.setTimeout(240_000);
  const alice = await cloud.api('alice');
  await project(alice, 'tones');
  await noAutoStart(alice, 'tones');
  await cloud.signIn(page, 'alice');
  await openUi(page, cloud, 'tones');
  await showPanel(page, 'agent');
  await expect(rowsOf(page).first()).toHaveAttribute('data-status', 'ready', SLOW);
  expect(await choices(page)).toEqual(['opencode', 'claude', 'manual']);
  await expect(launcherIn(page)).toHaveAttribute('data-choice', 'opencode');
  // OpenCode is not on the list: its row is the site's AI, with nothing to choose below it
  await expect(rowsOf(page).first()).toContainText('Sample AI');
  await expect(launcherIn(page).getByRole('radiogroup', { name: 'Model for OpenCode' })).toHaveCount(0);
  await expect(launcherIn(page).getByTestId('launcher-ai-today')).toContainText('runs in OpenCode');
  await expect(launcherIn(page)).not.toContainText(/Codex|Your own AI/);
  // pictures in both themes (the editor's own switch, not the system's)
  for (const theme of ['dark', 'light'] as const) {
    await page.screenshot({ path: info.outputPath(`launcher-${theme}.png`) });
    await page.evaluate(() => window.__halugraph!.runCommand('view.toggleTheme'));
  }

  await page.getByTestId('status-start-agent').click();
  await expect(page.getByRole('menu', { name: 'Start agent' }).getByRole('menuitem')).toHaveText([/^Sample AI/, /^Claude Code/, 'Manual instructions…']);
  await page.keyboard.press('Escape');

  // the server says no, whatever a page asks
  const { terminalToken } = await alice.openProject('tones');
  const refused = await alice.post('/alice/tones/api/agents/launch', { agent: 'codex', cols: 80, rows: 24 }, { 'x-halugraph-terminal-token': terminalToken });
  expect([refused.status, refused.json().error]).toEqual([409, 'Codex is not offered on this site']);
  expect(cloud.fakeAgentLaunches()).toEqual([]);

  // the first of the list starts with the site's AI
  await launcherIn(page).getByRole('button', { name: 'Start Sample AI' }).click();
  await expect.poll(() => cloud.fakeAgentAi().map((s) => s.status), SLOW).toContain(200);

  // her own terminal is hers
  const shells = () => page.evaluate(() => (window.__halugraph!.store.getState().server?.terminals ?? []).filter((t) => t.kind !== 'agent').map((t) => t.id));
  await page.evaluate(() => window.__halugraph!.runCommand('terminal.new'));
  await expect.poll(async () => (await shells()).length, SLOW).toBe(1);
  await expect(page.locator(`[data-terminal-id="${(await shells())[0]}"] textarea`)).toBeFocused(SLOW);
  await page.keyboard.type('codex hello\n');
  await expect.poll(() => cloud.fakeAgentLaunches().map((l) => l.agent), SLOW).toContain('codex');
});

two('bob, without a budget: Claude Code only, preselected', async ({ page, cloud }) => {
  await project(await cloud.api('bob'), 'tones');
  await cloud.signIn(page, 'bob');
  await openUi(page, cloud, 'tones', 'bob');
  await showPanel(page, 'agent');
  await expect(rowsOf(page).first()).toHaveAttribute('data-status', 'ready', SLOW);
  await expect.poll(() => choices(page)).toEqual(['claude', 'manual']);
  await expect(launcherIn(page)).toHaveAttribute('data-choice', 'claude');
});

siteOnly('only the site\'s AI: it starts by itself, in the brand\'s words, and can only be stopped', async ({ page, cloud }, info) => {
  await project(await cloud.api('alice'), 'tones');
  await cloud.signIn(page, 'alice');
  await openUi(page, cloud, 'tones');
  await showPanel(page, 'agent');
  const notice = page.getByTestId('ai-auto-started').filter({ visible: true });
  await expect(notice).toContainText('Sample AI started by itself.', SLOW);
  await expect(notice).not.toContainText(/halugraph/i);
  await page.screenshot({ path: info.outputPath('auto-started.png') });
  // the notice comes with the terminal, before the program in it ran: stop it only then
  await expect.poll(() => cloud.fakeAgentLaunches().length, SLOW).toBe(1);
  await notice.getByRole('button', { name: 'Stop it' }).click();
  await expect(notice).toHaveCount(0, SLOW);
  expect(cloud.fakeAgentLaunches()).toHaveLength(1);
});

siteOnly('only the site\'s AI and no budget: one line says whom to ask', async ({ page, cloud }, info) => {
  await project(await cloud.api('bob'), 'tones');
  await cloud.signIn(page, 'bob');
  await openUi(page, cloud, 'tones', 'bob');
  await showPanel(page, 'agent');
  await expect(launcherIn(page).getByTestId('launcher-nothing-offered')).toHaveText('Sample AI is not available to your account. Ask whoever runs studio.example.org.', SLOW);
  await expect(launcherIn(page).getByRole('radio')).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('launcher-nothing.png') });
});
