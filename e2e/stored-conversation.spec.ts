/**
 * *(tracked prompts)* The stored conversation (spec §6.7, §7.5, §7.6, §13.8) against the real server, with the project's
 * python client as the agent:
 *
 *  - talk, save, restart, reload: the conversation is back, as old items, and hello gives it to the next agent; deleting
 *    a committed message says that earlier commits still contain it;
 *  - what the user leaves out (a message, an answer) and what the agent notifies about it is in no file;
 *  - a project that was not asked yet stores nothing, asks, and stores what comes after the answer;
 *  - Push asks before the conversation leaves, once per destination.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';

test.slow(true, 'journeys of python client runs and restarts (see background-tasks.spec.ts)');

const gitIn = (hlg: HlgProject, ...args: string[]) =>
  execFileSync('git', args, {
    cwd: hlg.root,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: join(dirname(hlg.root), 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim();

/** Every stored file's text. */
function storedText(hlg: HlgProject): string {
  const dir = join(hlg.root, 'agents', 'conversation');
  return existsSync(dir)
    ? readdirSync(dir)
        .map((f) => readFileSync(join(dir, f), 'utf8'))
        .join('\n')
    : '';
}

async function client(hlg: HlgProject, ...args: string[]) {
  const r = await hlg.client(args, { timeoutMs: 60_000 });
  expect(r.code, `${args.join(' ')}: ${r.stderr}`).toBe(0);
  return r.json;
}

async function openAgentPanel(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true && window.__halugraph.store.getState().server !== null);
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('agent'));
  const agent = page.locator('[data-tour="agent"]');
  return {
    agent,
    timeline: agent.getByRole('log', { name: 'Agent timeline' }),
    storage: agent.getByTestId('conversation-storage'),
    async say(text: string) {
      const box = agent.getByRole('textbox', { name: 'Message to the agent' });
      await box.fill(text);
      await box.press('Enter');
      await expect(box).toHaveValue('');
    },
  };
}
const DELETE = 'Delete from the project…';

test('talk, save, restart, reload: the conversation is back; a deleted message leaves the files, not the history', async ({ page, hlg }) => {
  let ui = await openAgentPanel(page, hlg.url);
  await expect(ui.storage.getByRole('button', { name: 'Stored with the project' })).toBeVisible();
  await client(hlg, 'hello', '--name', 'First ✨');
  await ui.say('Make this one an octave lower ✨');
  expect(await client(hlg, 'wait', '--timeout', '20')).toMatchObject({ type: 'message', text: 'Make this one an octave lower ✨' });
  await client(hlg, 'notify', 'It is an octave lower now', '--level', 'success');
  const { dialog } = await client(hlg, 'dialog', '--no-wait', '--title', 'Which key?', '--markdown', 'The bass and the pad **disagree**.', '--action', 'C', '--action', 'D');
  await page.getByRole('dialog').getByRole('button', { name: 'D', exact: true }).click();
  await client(hlg, 'dialog', '--no-wait', '--title', 'And the tempo?', '--markdown', 'Any wish?', '--action', 'Slow', '--action', 'Fast');
  await page.getByRole('dialog').getByRole('button', { name: 'Later' }).click();
  await expect.poll(() => storedText(hlg)).toContain('And the tempo?');

  await page.evaluate(() => window.__halugraph!.store.getState().save('Talked'));
  expect(gitIn(hlg, 'status', '--porcelain')).toBe('');
  expect(gitIn(hlg, 'show', '--stat', '--name-only', 'HEAD')).toContain('agents/conversation/');

  await hlg.restart();
  ui = await openAgentPanel(page, hlg.url);
  const user = ui.timeline.getByTestId('timeline-user');
  await expect(user).toHaveCount(1);
  await expect(user).toContainText('Make this one an octave lower ✨');
  await expect(user).toHaveAttribute('data-restored', 'true');
  await expect(ui.timeline.getByTestId('timeline-notification')).toContainText('It is an octave lower now');
  const [key, tempo] = [ui.timeline.locator('[data-testid="timeline-dialog"]', { hasText: 'Which key?' }), ui.timeline.locator('[data-testid="timeline-dialog"]', { hasText: 'And the tempo?' })];
  await expect(key).toContainText('You answered D');
  await key.getByRole('button', { name: 'Show message' }).click();
  await expect(key.locator('strong')).toHaveText('disagree');
  await expect(tempo).toContainText('No stored answer');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('[aria-label="Notifications"] [role="status"]')).toHaveCount(0);
  const hello = await client(hlg, 'hello', '--name', 'Second ✨');
  expect(hello.conversation.map((e: { from: string }) => e.from)).toEqual(['user', 'agent', 'question', 'answer', 'question']);

  // reached and used with the keyboard; committed, so the warning about the history stays
  await ui.timeline.focus();
  await page.keyboard.press('Tab');
  await expect(user.getByRole('button', { name: DELETE })).toBeFocused();
  await expect(user.getByRole('button', { name: DELETE })).toHaveCSS('opacity', '1');
  await page.keyboard.press('Enter');
  const ask = page.getByRole('dialog', { name: 'Delete this message from the project?' });
  await expect(ask).toContainText('The agent may already have read it.');
  await ask.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.locator('[aria-label="Notifications"]')).toContainText('Earlier commits still contain it');
  await expect(user).toHaveCount(0);
  await expect(ui.timeline).toBeFocused();
  expect(storedText(hlg)).not.toContain('octave lower ✨');
  expect(storedText(hlg)).toContain('Which key?');

  await page.reload();
  await expect(key).toBeVisible();
  await expect(user).toHaveCount(0);
  expect(dialog.id).toMatch(/^dlg-/);
});

test('left out: the message, the answer and what the agent says about them are in no file; the next message is stored', async ({ page, hlg }) => {
  const ui = await openAgentPanel(page, hlg.url);
  await client(hlg, 'hello', '--name', 'Agent ✨');
  await ui.storage.getByRole('button', { name: 'Stored with the project' }).click();
  await page.getByRole('menuitem', { name: 'Leave out the next message' }).click();
  await expect(ui.storage).toContainText('The next message is not stored. The agent still reads it.');
  await expect(ui.agent.getByRole('textbox', { name: 'Message to the agent' })).toBeFocused();
  await ui.say('zebra-secret-1 is my secret');
  await expect(ui.storage).toContainText('Stored with the project');
  await expect(ui.timeline.getByTestId('timeline-user')).toContainText('Not stored');
  expect(await client(hlg, 'wait', '--timeout', '20')).toMatchObject({ type: 'message', text: 'zebra-secret-1 is my secret', keep: false });
  await client(hlg, 'notify', 'I noted zebra-secret-1');
  await expect(ui.timeline.getByTestId('timeline-notification')).toContainText('I noted zebra-secret-1');

  await ui.say('This one is fine');
  await client(hlg, 'wait', '--timeout', '20');
  await client(hlg, 'dialog', '--no-wait', '--title', 'Your name?', '--markdown', 'For the credits', '--input', '--action', 'Send');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Your answer' }).fill('zebra-secret-2');
  await dialog.getByRole('checkbox', { name: "Don't store my answer" }).check();
  await dialog.getByRole('button', { name: 'Send' }).click();
  await expect(dialog).toHaveCount(0);
  await expect.poll(() => storedText(hlg)).toContain('Your name?');
  await page.evaluate(() => window.__halugraph!.store.getState().save('Talked'));
  expect(storedText(hlg)).toContain('This one is fine');
  expect(gitIn(hlg, 'grep', '-l', 'This one is fine', 'HEAD')).toContain('agents/conversation/');
  expect(storedText(hlg)).not.toContain('zebra-secret');
  expect(gitIn(hlg, 'log', '--all', '--format=%H', '-S', 'zebra-secret')).toBe('');
});

test('a project that was not asked stores nothing, asks above the message box, and stores what comes after', async ({ page, hlg }) => {
  await hlg.stop();
  gitIn(hlg, 'config', '--local', '--unset', 'halugraph.conversation');
  await hlg.restart();
  let ui = await openAgentPanel(page, hlg.url);
  await expect(ui.storage).toContainText('Store this conversation with the project?');
  await ui.say('Before the choice');
  await expect(ui.timeline.getByTestId('timeline-user')).toContainText('Before the choice');
  await page.evaluate(() => window.__halugraph!.store.getState().save('Nothing stored'));
  expect(existsSync(join(hlg.root, 'agents', 'conversation'))).toBe(false);

  await ui.storage.getByRole('button', { name: 'Store from now on' }).click();
  await expect(ui.storage.getByRole('button', { name: 'Stored with the project' })).toBeFocused();
  await ui.say('After the choice');
  await expect.poll(() => storedText(hlg)).toContain('After the choice');
  expect(storedText(hlg)).not.toContain('Before the choice');
  expect(gitIn(hlg, 'config', '--local', 'halugraph.conversation')).toBe('on');

  // stop: what is there stays, the choice survives a restart, and everything can still be deleted
  await ui.storage.getByRole('button').click();
  await page.getByRole('menuitem', { name: 'Stop storing…' }).click();
  await page.getByRole('dialog', { name: 'Stop storing?' }).getByRole('button', { name: 'Stop storing' }).click();
  await expect(ui.storage.getByRole('button', { name: 'Not stored' })).toBeVisible();
  await ui.say('After stopping');
  await expect(ui.timeline.getByTestId('timeline-user').filter({ hasText: 'After stopping' })).toBeVisible();
  await hlg.restart();
  ui = await openAgentPanel(page, hlg.url);
  await expect(ui.storage.getByRole('button', { name: 'Not stored' })).toBeVisible();
  await expect(ui.timeline.getByTestId('timeline-user')).toHaveCount(0);
  expect(storedText(hlg)).not.toContain('After stopping');
  await ui.storage.getByRole('button').click();
  await page.getByRole('menuitem', { name: 'Delete all stored messages…' }).click();
  const all = page.getByRole('dialog', { name: 'Delete all stored messages?' });
  await expect(all).toContainText('Storing stays off.');
  await all.getByRole('button', { name: 'Delete all' }).click();
  await expect(page.locator('[aria-label="Notifications"]')).toContainText('Deleted. No commit in this copy holds any of them.');
  expect(existsSync(join(hlg.root, 'agents', 'conversation'))).toBe(false);
});

test('Push asks before the conversation leaves, once per destination; What is stored? opens the docs there', async ({ page, hlg }) => {
  const bare = join(dirname(hlg.root), 'remote.git');
  gitIn(hlg, 'init', '--bare', '-q', bare);
  await hlg.api.post('/api/git/remote', { url: bare });
  const ui = await openAgentPanel(page, hlg.url);
  await ui.say('Hello');
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().server?.conversation?.files)).toBe(1);
  await page.evaluate(() => window.__halugraph!.store.getState().save('Talked'));

  const push = page.locator('[data-tour="push-button"]').getByRole('button').or(page.locator('button[data-tour="push-button"]')).first();
  const ask = page.getByRole('dialog', { name: 'Push the conversation too?' });
  await push.click();
  await expect(ask).toContainText('Everyone who can read origin/main can read it.');
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toHaveCount(0);
  expect(gitIn(hlg, 'ls-remote', bare)).toBe('');
  await push.click();
  await ask.getByRole('button', { name: 'Push', exact: true }).click();
  await expect.poll(() => gitIn(hlg, 'ls-remote', bare)).toContain('refs/heads/main');
  await expect.poll(() => page.evaluate(() => window.__halugraph!.git.getState().running)).toBeNull();
  await push.click();
  await expect(page.locator('[aria-label="Notifications"]')).toContainText(/already/i);
  await expect(ask).toHaveCount(0);

  // deleted from the files, but not from the commits: Push says so and asks again
  await ui.storage.getByRole('button').click();
  await page.getByRole('menuitem', { name: 'Delete all stored messages…' }).click();
  await page.getByRole('dialog', { name: 'Delete all stored messages?' }).getByRole('button', { name: 'Delete all' }).click();
  await expect(page.locator('[aria-label="Notifications"]')).toContainText('Earlier commits still contain it');
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().server?.conversation)).toMatchObject({ files: 0, committed: true });
  await push.click();
  await expect(ask).toContainText('Earlier commits of this branch hold your conversation with the agent');
  await ask.getByRole('button', { name: 'Cancel' }).click();
  await expect(ask).toHaveCount(0);

  await ui.storage.getByRole('button').click();
  await page.getByRole('menuitem', { name: 'What is stored?' }).click();
  await expect(page.getByRole('heading', { name: 'What is stored' })).toBeInViewport();
});
