/**
 * Agent panel (spec §7.5) against the real server and the project's python client: presence, statuses,
 * the timeline, the message composer (→ a `message` event for the waiting agent) and questions
 * postponed with "Later".
 */
import type { Page } from '@playwright/test';
import { WINDOWS_SHELLS, cdCommand, startAgentCommand } from '../src/shared/shellCommands';
import { expect, test } from './fixtures';

async function showPanel(page: Page, id: string) {
  await page.evaluate((panel) => (window as unknown as { __halugraph: { workbench: { showPanel(id: string): void } } }).__halugraph.workbench.showPanel(panel), id);
}

test('a message typed in the Agent panel reaches the waiting agent', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'agent');
  const agent = page.locator('[data-tour="agent"]');
  await expect(agent.getByTestId('agent-presence')).toContainText('No agent connected');
  await expect(agent.getByTestId('agent-launcher')).toBeVisible();

  const box = agent.getByRole('textbox', { name: 'Message to the agent' });
  await box.fill('Make the button glow ✨');
  await box.press('Enter');
  await expect(box).toHaveValue('');

  // the message waits in the queue until an agent asks for work
  await expect(agent.getByTestId('agent-pending')).toContainText('1 request waiting for the agent');
  const got = await hlg.client(['wait', '--timeout', '5']);
  expect(got.code, got.stderr).toBe(0);
  expect(got.json).toMatchObject({ type: 'message', text: 'Make the button glow ✨' });
  await expect(agent.getByRole('log', { name: 'Agent timeline' }).getByTestId('timeline-user')).toContainText('Make the button glow ✨');
  await expect(agent.getByTestId('agent-pending')).toHaveCount(0);
});

test('Shift+Enter makes a new line and quick prompts fill the box', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'agent');
  const agent = page.locator('[data-tour="agent"]');
  const box = agent.getByRole('textbox', { name: 'Message to the agent' });
  await agent.getByRole('button', { name: 'Explain this graph' }).click();
  await expect(box).toHaveValue(/Explain what the graph `main` does/);
  await box.press('End');
  await box.press('Shift+Enter');
  await box.pressSequentially('Keep it short.');
  await expect(box).toHaveValue(/in plain language\.\nKeep it short\.$/);
  await box.press('Enter');
  const got = await hlg.client(['wait', '--timeout', '5']);
  expect(got.json.type).toBe('message');
  expect(got.json.text).toMatch(/\nKeep it short\.$/);
});

test('an unsent draft survives a page reload', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'agent');
  const box = page.locator('[data-tour="agent"]').getByRole('textbox', { name: 'Message to the agent' });
  await box.fill('Half a thought about the glow…');
  await page.reload();
  await showPanel(page, 'agent');
  await expect(page.locator('[data-tour="agent"]').getByRole('textbox', { name: 'Message to the agent' })).toHaveValue('Half a thought about the glow…');
});

test('presence, statuses and notifications from the client show in the panel', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'agent');
  const agent = page.locator('[data-tour="agent"]');

  expect((await hlg.client(['hello', '--name', 'Fake agent'])).code).toBe(0);
  await expect(agent.getByTestId('agent-presence')).toContainText('Fake agent');
  await expect(agent.getByTestId('agent-connect-card')).toHaveCount(0);

  expect((await hlg.client(['status', 'plan', 'Planning the modules', '--progress', '0.25'])).code).toBe(0);
  const status = agent.getByTestId('agent-status-plan');
  await expect(status).toContainText('Planning the modules');
  await expect(status).toContainText('25%');
  expect((await hlg.client(['status', 'plan', 'Plan ready', '--state', 'done'])).code).toBe(0);
  await expect(status).toHaveAttribute('data-state', 'done');
  expect((await hlg.client(['status', 'plan', '--clear'])).code).toBe(0);
  await expect(status).toHaveCount(0);

  expect((await hlg.client(['notify', 'All wired up', '--level', 'success', '--title', 'Done'])).code).toBe(0);
  expect((await hlg.client(['log', 'Reading the graph…'])).code).toBe(0);
  const timeline = agent.getByRole('log', { name: 'Agent timeline' });
  await expect(timeline.getByTestId('timeline-notification').filter({ hasText: 'All wired up' })).toBeVisible();
  await expect(timeline.getByTestId('timeline-agent').filter({ hasText: 'Reading the graph…' })).toBeVisible();

  // blocked in wait → "ready"
  const waiting = hlg.client(['wait', '--timeout', '6'], { timeoutMs: 30_000 });
  await expect(agent.getByTestId('agent-presence')).toHaveAttribute('data-presence', 'waiting');
  await expect(agent.getByTestId('agent-presence')).toContainText('Fake agent is ready');
  await waiting;
});

test('client commands before hello do not show an agent; hello → working, wait → ready (§6.4)', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  const welcome = page.locator('[data-tour="welcome"]');
  await expect(welcome.getByTestId('agent-launcher')).toBeVisible();

  // the artist tries the client in a terminal: ping, graphs, a log line — none of that is an agent
  for (const args of [['ping'], ['graphs'], ['log', 'just trying the client']]) {
    const res = await hlg.client(args);
    expect(res.code, `${args.join(' ')}: ${res.stderr}`).toBe(0);
  }
  await showPanel(page, 'agent');
  const agent = page.locator('[data-tour="agent"]');
  // the log line arrived through a state broadcast, so the presence shown is the server's current one
  await expect(agent.getByRole('log', { name: 'Agent timeline' })).toContainText('just trying the client');
  await expect(agent.getByTestId('agent-presence')).toHaveAttribute('data-presence', 'none');
  await expect(agent.getByTestId('agent-presence')).toContainText('No agent connected');
  await expect(agent.getByTestId('agent-presence')).not.toContainText('working');
  await showPanel(page, 'welcome');
  await expect(welcome.getByTestId('agent-launcher')).toBeVisible();
  await expect(welcome.getByTestId('welcome-agent')).toHaveCount(0);

  // a real agent says hello → working; its requests queue
  expect((await hlg.client(['hello', '--name', 'Claude'])).code).toBe(0);
  await expect(welcome.getByTestId('welcome-agent')).toContainText('Claude is working');
  await expect(welcome.getByTestId('welcome-agent')).toContainText('Your requests wait in its queue.');
  await expect(welcome.getByTestId('agent-launcher')).toHaveCount(0);

  // blocked in wait → ready
  const waiting = hlg.client(['wait', '--timeout', '6'], { timeoutMs: 30_000 });
  await expect(welcome.getByTestId('welcome-agent')).toContainText('Claude is ready');
  await showPanel(page, 'agent');
  await expect(agent.getByTestId('agent-presence')).toHaveAttribute('data-presence', 'waiting');
  await waiting;
});

test('a question postponed with Later is listed and can be answered from the Agent panel', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'agent');
  const agent = page.locator('[data-tour="agent"]');
  const res = await hlg.client(['dialog', '--title', 'Which glow color?', '--markdown', 'Pick one', '--action', 'Blue', '--action', 'Pink', '--no-wait']);
  expect(res.code, res.stderr).toBe(0);
  const dialogId: string = res.json.dialog.id;

  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Which glow color?');
  await expect(dialog.getByTestId('dialog-chip')).toHaveText('Agent asks');
  await dialog.getByRole('button', { name: /Later/ }).click();
  await expect(dialog).toHaveCount(0);

  const questions = agent.getByRole('list', { name: 'Open questions' });
  await questions.getByRole('button', { name: 'Answer: Which glow color?' }).click();
  await expect(page.getByRole('dialog')).toContainText('Which glow color?');
  await page.getByRole('dialog').getByRole('button', { name: 'Pink' }).click();
  await expect(questions).toHaveCount(0);

  await expect(agent.getByRole('log', { name: 'Agent timeline' }).getByTestId('timeline-dialog')).toContainText('You answered Pink');
  const answered = await hlg.client(['dialog-wait', dialogId, '--timeout', '1']);
  expect(answered.json.dialog).toMatchObject({ state: 'answered', answer: { action: 'Pink' } });
});

test('(Agent says) a message to read: "Agent says", put aside as "1 message", Read from the Agent panel, "You read it"; ask --say blocks until read', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await showPanel(page, 'agent');
  const agent = page.locator('[data-tour="agent"]');

  // a plain `dialog` with one button — the very request an older project's client sends — is a message
  const res = await hlg.client(['dialog', '--title', 'What I changed', '--markdown', '- the **glow** is pink now ✨', '--no-wait']);
  expect(res.code, res.stderr).toBe(0);
  expect(res.json.dialog).toMatchObject({ kind: 'say', actions: ['OK'] });
  const dialogId: string = res.json.dialog.id;
  const dialog = page.getByRole('dialog', { name: /What I changed/ });
  await expect(dialog.getByTestId('dialog-chip')).toHaveText('Agent says');
  await expect(dialog.getByTestId('dialog-chip')).toHaveAttribute('data-kind', 'say');
  await expect(dialog).toContainText('the glow is pink now ✨');
  await dialog.getByRole('button', { name: 'Later' }).click();
  await expect(dialog).toHaveCount(0);

  await expect(page.getByTestId('status-questions')).toHaveText('1 message');
  const list = agent.getByRole('list', { name: 'Messages to read' });
  await expect(list).toContainText('What I changed');
  await list.getByRole('button', { name: 'Read: What I changed' }).click();
  await page.getByRole('dialog', { name: /What I changed/ }).getByRole('button', { name: 'OK' }).click();
  await expect(page.getByTestId('status-questions')).toHaveCount(0);
  await expect(list).toHaveCount(0);
  await expect(agent.getByRole('log', { name: 'Agent timeline' }).getByTestId('timeline-dialog').filter({ hasText: 'What I changed' })).toContainText('You read it');
  // nobody waited: the click reaches the agent as an answer event of kind "say"
  const event = await hlg.client(['wait', '--timeout', '5']);
  expect(event.json).toMatchObject({ type: 'answer', dialogId, kind: 'say', action: 'OK' });
  expect(event.json.instructions).toContain('read your message "What I changed"');

  // ask --say blocks until the artist has read it
  const reading = hlg.client(['ask', 'The webcam is blocked: allow it in the address bar, then press OK.', '--say', '--timeout', '60'], { timeoutMs: 90_000 });
  const said = page.getByRole('dialog', { name: /Message from the agent/ });
  await expect(said.getByTestId('dialog-chip')).toHaveText('Agent says');
  await expect(said.getByRole('textbox')).toHaveCount(0);
  await said.getByRole('button', { name: 'OK' }).click();
  const read = await reading;
  expect(read.code, read.stderr).toBe(0);
  expect(read.json).toMatchObject({ status: 'answered', action: 'OK' });

  // a message and a question put aside together
  const q = await hlg.client(['ask', 'Mono or poly?', '--choice', 'Mono', '--choice', 'Poly', '--timeout', '0']);
  const m = await hlg.client(['dialog', '--title', 'Heads up', '--markdown', 'Webcam needed', '--no-wait']);
  for (const title of [/Question from the agent/, /Heads up/]) {
    await page.getByRole('dialog', { name: title }).getByRole('button', { name: 'Later' }).click();
  }
  await expect(page.getByTestId('status-questions')).toHaveText('1 question · 1 message');
  await expect(agent.getByRole('list', { name: 'Open questions and messages' }).getByRole('listitem')).toHaveCount(2);
  for (const id of [q.json.dialogId, m.json.dialog.id]) expect((await hlg.client(['dialog-cancel', id])).code).toBe(0);
  await expect(page.getByTestId('status-questions')).toHaveCount(0);
});

test('the connect card writes the commands for the shell of the server (M4: PowerShell / cmd / Git Bash on Windows)', async ({ page, hlg, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(hlg.url);
  await showPanel(page, 'agent');
  // *(M5)* the launcher's "Manual instructions" option is the connect card
  await page.locator('[data-tour="agent"]').getByRole('radio', { name: /Manual instructions/ }).click();
  const card = page.locator('[data-tour="agent"]').getByTestId('agent-connect-card');
  const cd = card.getByTestId('agent-connect-cd');
  const shells = card.getByRole('group', { name: 'Terminal shell' });
  const copyBoth = async () => {
    await card.getByRole('button', { name: 'Copy both terminal commands' }).click();
    return page.evaluate(() => navigator.clipboard.readText());
  };
  // the server's own "Start your agent:" line (spec §5.1) is written by the same helpers as the card
  const startLine = hlg.output().split(/\r?\n/).find((l) => /^Start your agent( \([^)]*\))?:/.test(l)); // Windows names the shell: "Start your agent (PowerShell):"
  expect(startLine, hlg.output()).toBeDefined();
  if (process.platform === 'win32') {
    // one of the card's Windows shells, command for command (the server cannot know which one the user opens)
    const offered = WINDOWS_SHELLS.map((s) => cdCommand(s, hlg.root));
    expect(
      offered.some((cd) => startLine!.includes(cd)),
      `the server's start line must use src/shared/shellCommands.ts (one of ${JSON.stringify(offered)}), got: ${startLine}`,
    ).toBe(true);
  } else {
    expect(startLine).toContain(startAgentCommand('posix', hlg.root));
  }
  if (process.platform === 'win32') {
    // the server runs on Windows: three shells, PowerShell first; the choice survives a reload
    await expect(shells.getByRole('button', { name: 'PowerShell' })).toHaveAttribute('aria-pressed', 'true');
    await expect(cd).toContainText(cdCommand('powershell', hlg.root));
    await shells.getByRole('button', { name: 'Command Prompt' }).click();
    await expect(cd).toContainText(cdCommand('cmd', hlg.root));
    await shells.getByRole('button', { name: 'Git Bash' }).click();
    await expect(cd).toContainText(cdCommand('gitbash', hlg.root));
    expect(await copyBoth()).toBe(startAgentCommand('gitbash', hlg.root));
    await page.reload();
    await showPanel(page, 'agent');
    await expect(shells.getByRole('button', { name: 'Git Bash' })).toHaveAttribute('aria-pressed', 'true');
  } else {
    // Linux / macOS: one POSIX shell, no chooser
    await expect(card).toBeVisible();
    await expect(shells).toHaveCount(0);
    await expect(cd).toContainText(cdCommand('posix', hlg.root));
    expect(await copyBoth()).toBe(startAgentCommand('posix', hlg.root));
  }
});
