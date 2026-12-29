/**
 * The agent launcher (spec §11 "Agent launcher") against the REAL server: which CLIs it found, Start →
 * a terminal tab running the agent → the agent says hello → connected; an outdated Codex shows the
 * update command; Manual shows the connect card; terminals off → only Manual, with the reason.
 *
 * *(OpenCode, spec §11.6)* With the fake `opencode` (e2e/fake-agents/: it refuses a bare prompt as the real one does,
 * and without `--prompt` waits for a typed line): four options; before any Start the test asks the terminal's own
 * shell where it finds `opencode` (the fake — a test never starts a real agent); no model set up in the test world
 * (the server runs with the OpenCode guards, project.ts `worldEnv`) → plain `opencode`, the card says what to type,
 * the test types it into the agent's tab → connected; with an `auth.json` in the world → `opencode --prompt "…"`;
 * `0.0.55` (the archived Go `opencode`) → *Needs an update*, never started; a project without `opencode.json` → the
 * card's hint names `halugraph init .`.
 */
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Page } from '@playwright/test';
import { VIEW_STORAGE_KEY, expect, opencodeAuthPath, startProject, test } from './fixtures';
import { rememberFullEditor } from './project';

const PROMPT = 'Read AGENTS.md and strictly follow it.';

async function ready(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

async function showPanel(page: Page, id: string) {
  await page.evaluate((panel) => window.__halugraph!.workbench.showPanel(panel as 'agent'), id);
}

test('--no-terminal: only the manual instructions, with the reason; the status bar says "Connect agent"', async ({ page }) => {
  const uiDir = process.env.HALUGRAPH_E2E_UI_DIR!;
  const hlg = await startProject({ uiDir, extraArgs: ['--no-terminal'] });
  try {
    await page.addInitScript(rememberFullEditor, { origin: new URL(hlg.url).origin, key: VIEW_STORAGE_KEY, root: hlg.root }); // a server of its own
    await ready(page, hlg.url);
    const welcome = page.locator('[data-tour="welcome"]');
    const launcher = welcome.getByTestId('agent-launcher');
    await expect(launcher).toHaveAttribute('data-choice', 'manual');
    await expect(launcher.getByTestId('launcher-unavailable')).toContainText('--no-terminal');
    await expect(launcher.getByRole('radiogroup')).toHaveCount(0);
    await expect(launcher.getByTestId('agent-connect-card')).toBeVisible();
    await expect(launcher.getByRole('button', { name: /^Start / })).toHaveCount(0);

    // the Preview's empty state offers the same launcher (here: the manual instructions)
    await showPanel(page, 'preview');
    await expect(page.locator('[data-tour="preview"]').getByTestId('agent-launcher').getByTestId('agent-connect-card')).toBeVisible();

    const item = page.getByTestId('status-start-agent');
    await expect(item).toHaveText(/Connect agent/);
    await item.click();
    const agent = page.locator('[data-tour="agent"]');
    await expect(agent.getByTestId('agent-launcher').getByTestId('agent-connect-card')).toBeVisible();
  } finally {
    await hlg.dispose();
  }
});

test('the launcher shows the CLIs the server found (a real check, whatever is installed)', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  await showPanel(page, 'agent');
  const launcher = page.locator('[data-tour="agent"]').getByTestId('agent-launcher');
  const group = launcher.getByRole('radiogroup', { name: 'Agent' });
  for (const name of [/Claude Code/, /Codex/, /OpenCode/]) {
    // the check settles into one of its final states (never stuck on "Checking…")
    await expect(group.getByRole('radio', { name })).toHaveAttribute('data-status', /^(ready|missing|outdated)$/, { timeout: 20_000 });
  }
  await group.getByRole('radio', { name: /Manual/ }).click();
  await expect(launcher.getByTestId('agent-connect-card')).toBeVisible();
  // remembered for this project: a reload keeps Manual
  await page.reload();
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await expect(page.locator('[data-tour="welcome"]').getByTestId('agent-launcher')).toHaveAttribute('data-choice', 'manual');
});

/** Real PTYs and the fake CLI's python client take a moment (ConPTY on Windows: seconds). */
const SLOW = { timeout: 45_000 };

test.describe('with fake claude / codex CLIs on the server PATH', () => {
  test.use({ fakeAgents: {} });

  test('Start Claude Code: a terminal tab runs it with the prompt, and the Agent panel turns connected', async ({ page, hlg }) => {
    await ready(page, hlg.url);
    await showPanel(page, 'agent');
    const agent = page.locator('[data-tour="agent"]');
    const launcher = agent.getByTestId('agent-launcher');
    const claude = launcher.getByRole('radio', { name: /Claude Code/ });
    await expect(claude).toHaveAttribute('data-status', 'ready', SLOW);
    await expect(claude).toContainText('Ready · 2.1.285');
    await expect(launcher.getByRole('radio', { name: /Codex/ })).toContainText('Ready · 0.159.2');
    await expect(claude).toHaveAttribute('aria-checked', 'true');
    await expect(launcher.getByTestId('launcher-trust')).toContainText('trust this folder');

    await launcher.getByRole('button', { name: 'Start Claude Code' }).click();
    // a terminal tab of kind "agent" running the fake CLI takes the bottom dock (its first-run questions are
    // answered there); the Welcome page shows the same launch in progress, until the agent says hello
    const progress = page.locator('[data-tour="welcome"]').getByTestId('launcher-progress');
    await expect(progress).toBeVisible();
    await expect
      .poll(() => page.evaluate(() => (window.__halugraph!.store.getState().server?.terminals ?? []).filter((t) => t.kind === 'agent' && t.agent === 'claude').length), SLOW)
      .toBe(1);
    const id = await page.evaluate(() => window.__halugraph!.store.getState().server!.terminals!.find((t) => t.kind === 'agent')!.id);
    await expect(page.locator(`[data-terminal-id="${id}"] .xterm-rows`)).toContainText('fake claude: started with: Read AGENTS.md and strictly follow it.', SLOW);
    await expect.poll(() => hlg.fakeAgents!.launches().map((l) => [l.agent, l.args]), SLOW).toEqual([['claude', ['Read AGENTS.md and strictly follow it.']]]);

    // hello + wait → connected; the progress says so, the status bar has no "Start agent" any more
    await expect(progress).toHaveAttribute('data-phase', 'connected', SLOW);
    await expect(progress).toContainText('Claude Code is connected');
    await showPanel(page, 'agent');
    await expect(agent.getByTestId('agent-presence')).toHaveAttribute('data-presence', 'waiting', SLOW);
    await expect(agent.getByTestId('agent-presence')).toContainText('Fake Claude Code is ready');
    await expect(page.getByTestId('status-start-agent')).toHaveCount(0);
    // the launch fades out; the presence card links to the agent's terminal
    await expect(agent.getByTestId('agent-launcher')).toHaveCount(0, { timeout: 15_000 });
    await agent.getByTestId('agent-presence').getByRole('button', { name: 'Open its terminal' }).click();
    await expect(page.locator(`[data-terminal-id="${id}"]`)).toBeVisible();
    // the choice is remembered for this project
    expect(await page.evaluate(() => localStorage.getItem('halugraph.launcher.v1'))).toContain('"claude"');
  });

  test('the status bar starts the agent too: Start agent → Codex', async ({ page, hlg }) => {
    await ready(page, hlg.url);
    await page.getByTestId('status-start-agent').click();
    const menu = page.getByRole('menu', { name: 'Start agent' });
    const codex = menu.getByRole('menuitem', { name: /Codex/ });
    await expect(codex).toContainText('Ready · 0.159.2', SLOW);
    await codex.click();
    await expect(page.getByTestId('status-start-agent')).toContainText(/Starting Codex…/);
    await expect(page.getByTestId('status-agent')).toContainText('Fake Codex', SLOW);
    await expect(page.getByTestId('status-start-agent')).toHaveCount(0);
    expect(hlg.fakeAgents!.launches().map((l) => l.agent)).toEqual(['codex']);
  });
});

test.describe('with fake CLIs: failures and the Preview', () => {
  test.use({ fakeAgents: {} });

  test('the Preview\'s empty state starts the agent: Start Claude Code → connected → the launcher makes way', async ({ page, hlg }) => {
    await ready(page, hlg.url);
    await showPanel(page, 'preview');
    const preview = page.locator('[data-tour="preview"]');
    await expect(preview.getByText('Nothing to preview yet')).toBeVisible();
    const launcher = preview.getByTestId('agent-launcher');
    await expect(launcher.getByRole('radio', { name: /Claude Code/ })).toHaveAttribute('data-status', 'ready', SLOW);
    await launcher.getByRole('button', { name: 'Start Claude Code' }).click();
    await expect.poll(() => hlg.fakeAgents!.launches().map((l) => l.agent), SLOW).toEqual(['claude']);
    await expect(page.getByTestId('status-agent')).toContainText('Fake Claude Code', SLOW);
    await showPanel(page, 'preview');
    await expect(preview.getByTestId('agent-launcher')).toHaveCount(0, { timeout: 15_000 });
  });

  test('a refused launch (too many terminals) fails at once and says why — no endless "Opening…"', async ({ page, hlg }) => {
    await ready(page, hlg.url);
    // fill the server's cap (8 running sessions) through the real API
    const created = await page.evaluate(async () => {
      const token = document.querySelector<HTMLMetaElement>('meta[name="halugraph-terminal-token"]')?.content ?? '';
      const ids: string[] = [];
      for (let i = 0; i < 12; i++) {
        const r = await fetch('/api/terminals', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-halugraph-terminal-token': token }, body: JSON.stringify({ cols: 80, rows: 24 }) });
        if (r.status === 409) break;
        if (!r.ok) throw new Error(`POST /api/terminals → ${r.status} ${await r.text()}`);
        ids.push(((await r.json()) as { terminal: { id: string } }).terminal.id);
      }
      return ids;
    });
    expect(created.length).toBeGreaterThan(0);
    const launcher = page.locator('[data-tour="welcome"]').getByTestId('agent-launcher');
    await expect(launcher.getByRole('radio', { name: /Claude Code/ })).toHaveAttribute('data-status', 'ready', SLOW);
    await showPanel(page, 'welcome');
    await launcher.getByRole('button', { name: 'Start Claude Code' }).click();
    const progress = launcher.getByTestId('launcher-progress');
    // the request's answer (409) ends it: well before the 20 s "no terminal" timeout
    await expect(progress).toHaveAttribute('data-phase', 'failed', { timeout: 8000 });
    await expect(progress).toContainText('Claude Code did not start');
    await expect(progress).toContainText('The message that just appeared says why');
    await expect(page.getByText(/too many terminals/)).toBeVisible();
    await expect(progress.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(page.getByTestId('status-start-agent')).toContainText('Claude Code did not start');
    expect(hlg.fakeAgents!.launches()).toEqual([]);
  });
});

test.describe('Claude Code installed while halugraph runs', () => {
  test.use({ fakeAgents: { claude: false } });

  test('"Check again" looks again at once (bypasses the server\'s cache) and offers Start', async ({ page, hlg }) => {
    await ready(page, hlg.url);
    const launcher = page.locator('[data-tour="welcome"]').getByTestId('agent-launcher');
    const claude = launcher.getByRole('radio', { name: /Claude Code/ });
    await expect(claude).toHaveAttribute('data-status', 'missing', SLOW);
    await claude.click();
    // "install" it: the fake CLI appears in the folder on the server's PATH
    const src = join(process.cwd(), 'e2e', 'fake-agents');
    for (const f of ['claude', 'claude.cmd']) copyFileSync(join(src, f), join(hlg.fakeAgents!.dir, f));
    const refreshed = page.waitForRequest((r) => r.url().includes('/api/agents/available?refresh=1'));
    await launcher.getByTestId('launcher-install').getByRole('button', { name: 'Check again' }).click();
    await refreshed;
    await expect(claude).toHaveAttribute('data-status', 'ready', SLOW);
    await expect(launcher.getByRole('button', { name: 'Start Claude Code' })).toBeEnabled();
  });
});

test.describe('an outdated Codex', () => {
  test.use({ fakeAgents: { codex: '0.1.2504251709' } });

  test('shows the update hint with the command, and never starts it', async ({ page, hlg, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await ready(page, hlg.url);
    const launcher = page.locator('[data-tour="welcome"]').getByTestId('agent-launcher');
    const codex = launcher.getByRole('radio', { name: /Codex/ });
    await expect(codex).toHaveAttribute('data-status', 'outdated', SLOW);
    await expect(codex).toContainText('Needs an update · 0.1.2504251709');
    // Claude Code is ready, so it stays preselected
    await expect(launcher.getByRole('radio', { name: /Claude Code/ })).toHaveAttribute('aria-checked', 'true');
    await codex.click();
    const help = launcher.getByTestId('launcher-install');
    await expect(help).toContainText('Update Codex');
    await expect(help).toContainText('npm i -g @openai/codex@latest');
    await help.getByRole('button', { name: 'Copy the command' }).click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('npm i -g @openai/codex@latest');
    await expect(launcher.getByRole('button', { name: /^Start / })).toHaveCount(0);
    // the status bar menu says the same and opens the launcher on it
    await page.getByTestId('status-start-agent').click();
    await page.getByRole('menu', { name: 'Start agent' }).getByRole('menuitem', { name: /Codex/ }).click();
    await expect(page.locator('[data-tour="agent"]').getByTestId('launcher-install')).toContainText('Update Codex');
    expect(hlg.fakeAgents!.launches()).toEqual([]);
  });
});

test.describe('no agent CLI installed', () => {
  test.use({ fakeAgents: { claude: false, codex: false, opencode: false } });

  test('install hints, a terminal to type them in, and the manual card', async ({ page, hlg }) => {
    await ready(page, hlg.url);
    const launcher = page.locator('[data-tour="welcome"]').getByTestId('agent-launcher');
    await expect(launcher.getByRole('radio', { name: /Claude Code/ })).toHaveAttribute('data-status', 'missing', SLOW);
    await expect(launcher.getByRole('radio', { name: /Codex/ })).toHaveAttribute('data-status', 'missing');
    await expect(launcher.getByRole('radio', { name: /OpenCode/ })).toHaveAttribute('data-status', 'missing');
    const help = launcher.getByTestId('launcher-install');
    await expect(help).toContainText('Claude Code is not installed yet');
    await expect(help).toContainText('npm install -g @anthropic-ai/claude-code');
    await help.getByRole('button', { name: 'Open a terminal' }).click();
    await expect.poll(() => page.evaluate(() => (window.__halugraph!.store.getState().server?.terminals ?? []).filter((t) => t.kind === 'shell').length), SLOW).toBe(1);

    await showPanelWelcome(page);
    await launcher.getByRole('radio', { name: /Manual instructions/ }).click();
    const card = launcher.getByTestId('agent-connect-card');
    await expect(card).toBeVisible();
    await expect(card.getByTestId('agent-connect-cd')).toContainText(hlg.root.split(/[\\/]/).pop()!);
  });
});

async function showPanelWelcome(page: Page) {
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('welcome'));
}

// ---------------------------------------------------------------------------------------------------------
// (OpenCode)
// ---------------------------------------------------------------------------------------------------------

/** A terminal tab's rendered text (xterm's DOM renderer). */
function screenOf(page: Page, id: string) {
  return page.locator(`[data-terminal-id="${id}"] .xterm-rows`);
}

/**
 * Where the server's terminal shell finds `program`: opens a terminal tab (Ctrl+`), runs `command -v` there (the
 * terminals run a POSIX shell on Linux / macOS and Git Bash on Windows, like terminal.spec.ts) and returns the line.
 * A launch test checks this before Start: the launcher types `opencode` into such a shell, and it must be the fake.
 */
async function shellFinds(page: Page, program: string): Promise<string> {
  await showPanelWelcome(page);
  await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } });
  const before = await page.evaluate(() => (window.__halugraph!.store.getState().server?.terminals ?? []).map((t) => t.id));
  await page.keyboard.press('Control+Shift+Backquote');
  let id = '';
  await expect
    .poll(async () => {
      const now = await page.evaluate(() => (window.__halugraph!.store.getState().server?.terminals ?? []).filter((t) => t.kind === 'shell').map((t) => t.id));
      id = now.find((t) => !before.includes(t)) ?? '';
      return id;
    }, SLOW)
    .not.toBe('');
  await expect(page.locator(`[data-terminal-id="${id}"] textarea`)).toBeFocused(SLOW);
  await page.keyboard.type(`echo "found=[$(command -v ${program})]-$((40+2))"`);
  await page.keyboard.press('Enter');
  // the output line (the typed command line reads `…-$((40+2))`, never `…-42`)
  const line = screenOf(page, id).locator('div').filter({ hasText: /found=\[.*\]-42/ });
  await expect(line).toHaveCount(1, SLOW);
  // xterm renders spaces as no-break spaces
  return /found=\[(.*)\]-42/.exec(((await line.textContent()) ?? '').replace(/\s/g, ' '))![1];
}

/** The only agent terminal of `agent`, once the server lists it. */
async function agentTerminal(page: Page, agent: string): Promise<string> {
  await expect
    .poll(() => page.evaluate((a) => (window.__halugraph!.store.getState().server?.terminals ?? []).filter((t) => t.kind === 'agent' && t.agent === a).length, agent), SLOW)
    .toBe(1);
  return page.evaluate((a) => window.__halugraph!.store.getState().server!.terminals!.find((t) => t.kind === 'agent' && t.agent === a)!.id, agent);
}

test.describe('(OpenCode) with the fake opencode on the server PATH, no model set up', () => {
  test.use({ fakeAgents: {} });

  test('Start OpenCode: plain `opencode` (no first prompt goes to a model), the card says what to type; typed into its tab → connected', async ({ page, hlg }) => {
    await ready(page, hlg.url);
    await showPanel(page, 'agent');
    const agentPanel = page.locator('[data-tour="agent"]');
    const launcher = agentPanel.getByTestId('agent-launcher');
    // four options, in the launcher's order
    await expect(launcher.getByRole('radio')).toHaveText([/^Claude Code/, /^Codex/, /^OpenCode/, /^Manual instructions/]);
    const opencode = launcher.getByRole('radio', { name: /OpenCode/ });
    await expect(opencode).toHaveAttribute('data-status', 'ready', SLOW);
    await expect(opencode).toContainText('Ready · 1.18.34');
    // Claude Code is ready too, so it stays preselected
    await expect(launcher.getByRole('radio', { name: /Claude Code/ })).toHaveAttribute('aria-checked', 'true');

    // the session's shell finds the fake (never a real OpenCode, which would talk to a model)
    expect(await shellFinds(page, 'opencode')).toMatch(/fake agents\/opencode$/);

    await showPanel(page, 'agent');
    await opencode.click();
    await expect(opencode).toHaveAttribute('aria-checked', 'true');
    // the model note in the trust-note slot, and the no-model hint (no auth.json, no key in the test world)
    const note = launcher.getByTestId('launcher-trust');
    await expect(note).toContainText('Before the first start:');
    await expect(note).toContainText('/connect');
    await expect(note).toContainText('free trial model');
    const hint = launcher.getByTestId('launcher-sign-in');
    await expect(hint).toContainText('No model is set up for OpenCode yet');
    await expect(hint).toContainText('opencode auth login');

    await launcher.getByRole('button', { name: 'Start OpenCode' }).click();
    // the launch line had no prompt: the fake logged no arguments (and refused nothing)
    await expect.poll(() => hlg.fakeAgents!.launches(), SLOW).toEqual([{ agent: 'opencode', args: [], cwd: hlg.root }]);
    const id = await agentTerminal(page, 'opencode');
    await expect(screenOf(page, id)).toContainText('fake opencode: no first prompt — type it and press Enter', SLOW);
    // the progress says what to type, with the prompt (the Welcome page shows the same launch)
    const progress = page.locator('[data-tour="welcome"]').getByTestId('launcher-progress');
    const typePrompt = progress.getByTestId('launcher-type-prompt');
    await expect(typePrompt).toContainText('OpenCode started without the first prompt. Set up a model in it (type /connect), then type:');
    await expect(typePrompt).toContainText(PROMPT);
    await expect(progress).not.toHaveAttribute('data-phase', 'connected');

    // the artist types the prompt into OpenCode's tab
    await page.locator(`[data-terminal-id="${id}"] .xterm-screen`).click();
    await expect(page.locator(`[data-terminal-id="${id}"] textarea`)).toBeFocused(SLOW);
    await page.keyboard.type(PROMPT);
    await page.keyboard.press('Enter');
    await expect(screenOf(page, id)).toContainText(`fake opencode: prompt typed: ${PROMPT}`, SLOW);
    await expect(progress).toHaveAttribute('data-phase', 'connected', SLOW);
    await expect(progress).toContainText('OpenCode is connected');
    await showPanel(page, 'agent');
    await expect(agentPanel.getByTestId('agent-presence')).toContainText('Fake OpenCode is ready', SLOW);
    await expect(page.getByTestId('status-start-agent')).toHaveCount(0);
    expect(hlg.fakeAgents!.launches()).toHaveLength(1);
  });

  test('a project without opencode.json (made before OpenCode support): the card says so and names `halugraph init .`; Start stays possible', async ({ page, hlg }) => {
    rmSync(join(hlg.root, 'opencode.json'));
    await ready(page, hlg.url);
    await showPanel(page, 'agent');
    const launcher = page.locator('[data-tour="agent"]').getByTestId('agent-launcher');
    const opencode = launcher.getByRole('radio', { name: /OpenCode/ });
    await expect(opencode).toHaveAttribute('data-status', 'ready', SLOW);
    await opencode.click();
    const hint = launcher.getByTestId('launcher-sign-in');
    await expect(hint).toContainText('This project has no opencode.json yet');
    await expect(hint).toContainText('halugraph init .');
    await expect(hint).toContainText('No model is set up for OpenCode yet');
    await expect(launcher.getByRole('button', { name: 'Start OpenCode' })).toBeEnabled();
    expect(hlg.fakeAgents!.launches()).toEqual([]);
  });
});

test.describe('(OpenCode) with the fake opencode and a model set up', () => {
  test.use({ fakeAgents: {} });

  test('an auth.json in the world: the status bar starts `opencode --prompt "…"` → connected as Fake OpenCode', async ({ page, hlg }) => {
    // what `opencode auth login` leaves (the world's XDG data folder; the launcher's model check reads it)
    const auth = opencodeAuthPath(dirname(hlg.root));
    mkdirSync(dirname(auth), { recursive: true });
    writeFileSync(auth, '{"github-copilot":{"type":"oauth","refresh":"x"}}');
    await ready(page, hlg.url);
    await showPanel(page, 'agent');
    const launcher = page.locator('[data-tour="agent"]').getByTestId('agent-launcher');
    const opencode = launcher.getByRole('radio', { name: /OpenCode/ });
    await expect(opencode).toHaveAttribute('data-status', 'ready', SLOW);
    await opencode.click();
    // a model is set up: no hint, the model note stays
    await expect(launcher.getByTestId('launcher-trust')).toContainText('Before the first start:');
    await expect(launcher.getByTestId('launcher-sign-in')).toHaveCount(0);

    expect(await shellFinds(page, 'opencode')).toContain('fake agents');
    await page.getByTestId('status-start-agent').click();
    const menu = page.getByRole('menu', { name: 'Start agent' });
    await expect(menu.getByRole('menuitem')).toHaveText([/^Claude Code/, /^Codex/, /^OpenCode/, /^Manual instructions/]);
    const item = menu.getByRole('menuitem', { name: /OpenCode/ });
    await expect(item).toContainText('Ready · 1.18.34', SLOW);
    await item.click();
    await expect(page.getByTestId('status-start-agent')).toContainText(/Starting OpenCode…/);
    await expect(page.getByTestId('status-agent')).toContainText('Fake OpenCode', SLOW);
    // `--prompt` and the prompt as two arguments: the fake would refuse a bare prompt (refused: true)
    expect(hlg.fakeAgents!.launches()).toEqual([{ agent: 'opencode', args: ['--prompt', PROMPT], cwd: hlg.root }]);
    const id = await agentTerminal(page, 'opencode');
    await expect(screenOf(page, id)).toContainText(`fake opencode: started with: --prompt ${PROMPT}`, SLOW);
    await expect(page.getByTestId('status-start-agent')).toHaveCount(0);
  });
});

test.describe('(OpenCode) the archived Go opencode (0.0.55)', () => {
  test.use({ fakeAgents: { opencode: '0.0.55' } });

  test('Needs an update · 0.0.55: the outdated sentence and the install command, never started', async ({ page, hlg }) => {
    await ready(page, hlg.url);
    const launcher = page.locator('[data-tour="welcome"]').getByTestId('agent-launcher');
    const opencode = launcher.getByRole('radio', { name: /OpenCode/ });
    await expect(opencode).toHaveAttribute('data-status', 'outdated', SLOW);
    await expect(opencode).toContainText('Needs an update · 0.0.55');
    await expect(launcher.getByRole('radio', { name: /Claude Code/ })).toHaveAttribute('aria-checked', 'true');
    await opencode.click();
    const help = launcher.getByTestId('launcher-install');
    await expect(help).toContainText('is an old or different program, or its installation did not finish: halugraph cannot use it.');
    await expect(help).toContainText('npm i -g opencode-ai@latest');
    await expect(launcher.getByRole('button', { name: /^Start / })).toHaveCount(0);
    expect(hlg.fakeAgents!.launches()).toEqual([]);
  });
});
