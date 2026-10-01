/**
 * Push in local mode (spec §13.8 "UI" and "Local mode", §13.11 "local-push") against a bare repository in the
 * test's world (a path with a space and unicode): no remote → Push asks for one → pushed (a new branch on the
 * remote) → Push again → already up to date → a save shows ↑1 and History marks the pushed commit → the remote moves
 * ahead (another clone pushes) → the push is rejected, never forced → **Pull and merge** → **Push** sends the merge;
 * and **Push as a new branch** (`halugraph/<yyyymmdd-hhmm>`) leaves the remote's branch alone. The user's own git
 * runs in the real server; the "other computer" is plain git in the test.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';
import { recordTexts } from './transient';

/** git for the test's own clones (the world's empty global config, an identity for commits). */
function gitFor(hlg: HlgProject) {
  const base = dirname(hlg.root);
  return (cwd: string, args: string[]) =>
    execFileSync('git', ['-c', 'user.name=A Friend', '-c', 'user.email=friend@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_GLOBAL: join(base, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    }).trim();
}

/** An empty bare repository in the test's world, as its absolute path (a space and unicode in it). */
function bareRemote(hlg: HlgProject): string {
  const base = dirname(hlg.root);
  const bare = join(base, 'remote ✨', 'neon garden.git');
  gitFor(hlg)(base, ['init', '--bare', '-q', bare]);
  return bare;
}

/** Another computer pushes a commit to the remote's `main` → its sha. */
function friendPushes(hlg: HlgProject, bare: string, file: string): string {
  const git = gitFor(hlg);
  const base = dirname(hlg.root);
  const clone = join(base, `friend-${file.replace(/\W/g, '')}`);
  git(base, ['clone', '-q', bare, clone]);
  git(clone, ['commit', '-q', '--allow-empty', '-m', `A friend was here (${file})`]);
  writeFileSync(join(clone, file), 'hello from another computer\n');
  git(clone, ['add', file]);
  git(clone, ['commit', '-q', '-m', `Add ${file}`]);
  git(clone, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
  return git(clone, ['rev-parse', 'HEAD']);
}

async function openProject(page: Page, hlg: HlgProject): Promise<void> {
  await page.goto(hlg.url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  await page.waitForFunction(() => window.__halugraph!.git.getState().info !== null);
}

/** A save through the API (setup: another tab saved) → the UI hears it and refreshes the push state. */
async function saveElsewhere(hlg: HlgProject, name: string, message: string): Promise<void> {
  await hlg.api.post('/api/save', { graphs: { [name]: { description: message, nodes: [] } }, message });
}

/** Add the remote and push once through the API (setup for the later steps; the first test does it in the UI). */
async function pushedOnce(hlg: HlgProject, bare: string): Promise<void> {
  await hlg.api.post('/api/git/remote', { url: bare });
  const op = await hlg.api.post('/api/git/push', {});
  await expect.poll(async () => (await hlg.api.get(`/api/git/operations/${op.id}`)).state, { timeout: 60_000 }).toBe('done');
}

/** The toast stack (src/ui/notifications/Toasts.tsx): `status` toasts hide after 6 s, `alert` (error) toasts stay. */
const TOASTS = '[aria-label="Notifications"] [role="status"], [aria-label="Notifications"] [role="alert"]';
const toastWith = (page: Page, role: 'status' | 'alert', text: string | RegExp) => page.locator(`[aria-label="Notifications"] [role="${role}"]`).filter({ hasText: text });

/** Every toast text from now on, recorded in the page (a result toast stands 6 s: never missed by polling, e2e/transient.ts). */
async function recordToasts(page: Page): Promise<(re: RegExp) => Promise<boolean>> {
  const seen = await recordTexts(page, TOASTS);
  return async (re) => (await seen()).some((t) => re.test(t));
}

test('no remote → Push asks for one and pushes; again → already up to date; a save shows ↑1 and History marks the pushed commit', async ({ page, hlg }) => {
  const bare = bareRemote(hlg);
  const git = gitFor(hlg);
  await openProject(page, hlg);
  const shown = await recordToasts(page);
  const push = page.getByTestId('push-button');
  await expect(push).toBeEnabled();
  await expect(page.getByTestId('status-git')).toHaveCount(0);

  await push.click();
  const ask = page.getByRole('dialog', { name: 'Where should Push send this project?' });
  await expect(ask).toBeVisible();
  await ask.getByRole('textbox').fill(bare);
  await ask.getByRole('button', { name: 'Add and push' }).click();
  await expect.poll(() => shown(/Pushed the new branch main to origin\./), { timeout: 30_000 }).toBe(true);
  const head = git(hlg.root, ['rev-parse', 'HEAD']);
  expect(git(bare, ['rev-parse', 'refs/heads/main'])).toBe(head);
  expect(git(hlg.root, ['remote', 'get-url', 'origin'])).toBe(bare);
  expect(git(hlg.root, ['rev-parse', '--abbrev-ref', 'main@{upstream}'])).toBe('origin/main');

  // nothing new: up to date, nothing sent
  await push.click();
  await expect.poll(() => shown(/Already up to date: origin\/main has your saved commits\./), { timeout: 30_000 }).toBe(true);
  expect(git(bare, ['rev-parse', 'refs/heads/main'])).toBe(head);

  // a save after the push: ↑1 in the status bar; History marks the commit that was pushed
  await saveElsewhere(hlg, 'after-push', 'More ideas after the push');
  const ahead = page.getByTestId('status-git');
  await expect(ahead).toHaveText('↑1');
  await expect(ahead).toHaveAttribute('aria-label', '1 saved commit is not pushed to origin/main yet — click to push');
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('history'));
  const rows = page.locator('[data-tour="history"]').getByRole('listitem');
  await expect(rows.first()).toContainText('More ideas after the push');
  await expect(rows.first().getByTestId('history-pushed')).toHaveCount(0);
  await expect(page.locator(`[data-sha="${head}"]`).getByTestId('history-pushed')).toBeVisible();

  // the ↑1 item pushes
  await ahead.click();
  await expect.poll(() => shown(/Pushed main to origin \([0-9a-f]{7} → [0-9a-f]{7}\)\./), { timeout: 30_000 }).toBe(true);
  await expect(page.getByTestId('status-git')).toHaveCount(0);
  const newHead = git(hlg.root, ['rev-parse', 'HEAD']);
  expect(git(bare, ['rev-parse', 'refs/heads/main'])).toBe(newHead);
  await expect(rows.first().getByTestId('history-pushed')).toBeVisible();
});

test('the remote moved ahead: the push is rejected and never forced; Pull and merge, then Push sends the merge', async ({ page, hlg }) => {
  const bare = bareRemote(hlg);
  const git = gitFor(hlg);
  await pushedOnce(hlg, bare);
  await saveElsewhere(hlg, 'my-idea', 'My idea');
  const friend = friendPushes(hlg, bare, 'FRIEND.md');
  await openProject(page, hlg);
  const shown = await recordToasts(page);
  await expect(page.getByTestId('status-git')).toHaveText('↑1');

  await page.getByTestId('push-button').click();
  const rejected = toastWith(page, 'alert', 'Push rejected');
  await expect(rejected).toBeVisible({ timeout: 30_000 });
  await expect(rejected).toContainText('origin has commits this project does not have yet');
  await expect(rejected).toContainText('Pull and merge first, or push as a new branch.');
  expect(git(bare, ['rev-parse', 'refs/heads/main'])).toBe(friend); // never forced

  await rejected.getByRole('button', { name: 'Pull and merge' }).click();
  const pulled = toastWith(page, 'status', /Pulled and merged \(merge commit [0-9a-f]{7}\)\./);
  await expect(pulled).toBeVisible({ timeout: 30_000 });
  await expect(pulled).toContainText('Push again to send it.');
  expect(readFileSync(join(hlg.root, 'FRIEND.md'), 'utf8')).toBe('hello from another computer\n');
  const merge = git(hlg.root, ['rev-parse', 'HEAD']);
  expect(git(hlg.root, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ')).toHaveLength(3);
  expect(git(hlg.root, ['merge-base', '--is-ancestor', friend, 'HEAD'])).toBe('');
  await expect(page.getByTestId('status-git')).toHaveText('↑2'); // my idea + the merge

  await pulled.getByRole('button', { name: 'Push', exact: true }).click();
  await expect.poll(() => shown(/Pushed main to origin \([0-9a-f]{7} → [0-9a-f]{7}\)\./), { timeout: 30_000 }).toBe(true);
  expect(git(bare, ['rev-parse', 'refs/heads/main'])).toBe(merge);
  await expect(page.getByTestId('status-git')).toHaveCount(0);
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('history'));
  await expect(page.locator(`[data-sha="${merge}"]`).getByTestId('history-pushed')).toBeVisible();
});

test('a rejected push → Push as a new branch: halugraph/<date-time> on the remote, its main untouched', async ({ page, hlg }) => {
  const bare = bareRemote(hlg);
  const git = gitFor(hlg);
  await pushedOnce(hlg, bare);
  await saveElsewhere(hlg, 'my-idea', 'My idea');
  const friend = friendPushes(hlg, bare, 'FRIEND.md');
  await openProject(page, hlg);
  const seen = await recordTexts(page, TOASTS);

  await page.getByTestId('push-button').click();
  const rejected = toastWith(page, 'alert', 'Push rejected');
  await expect(rejected).toBeVisible({ timeout: 30_000 });
  await rejected.getByRole('button', { name: 'Push as a new branch' }).click();
  const NEW_BRANCH = /Pushed the new branch (halugraph\/\d{8}-\d{4}) to origin\./;
  await expect.poll(async () => (await seen()).some((t) => NEW_BRANCH.test(t)), { timeout: 30_000 }).toBe(true);
  const branch = NEW_BRANCH.exec((await seen()).find((t) => NEW_BRANCH.test(t))!)![1];
  const head = git(hlg.root, ['rev-parse', 'HEAD']);
  expect(git(bare, ['rev-parse', `refs/heads/${branch}`])).toBe(head);
  expect(git(bare, ['rev-parse', 'refs/heads/main'])).toBe(friend);
  // the project stays on its own branch (no switch, no upstream change) and has none of the friend's files
  expect(git(hlg.root, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main');
  expect(git(hlg.root, ['rev-parse', '--abbrev-ref', 'main@{upstream}'])).toBe('origin/main');
  expect(existsSync(join(hlg.root, 'FRIEND.md'))).toBe(false);
});
