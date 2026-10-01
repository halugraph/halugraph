/**
 * Push, pull and import in the cloud, in the browser (spec §13.8, §13.11 "cloud-push"): a real gateway with the
 * `process` backend (e2e/cloud.ts), the fake GitHub's App installations and its smart HTTP git (bare repositories in
 * `cloud.gitRoot`), push / pull / import jobs as real `halugraph-cloud job` processes.
 *
 *  - Push in a project without a target opens the dashboard's target picker (`/<login>/?target=<slug>`, a new tab);
 *    the repository is bound there (the user's pushable repositories from the fake App installation);
 *  - Push → the new branch on GitHub; again → up to date; GitHub moves ahead (someone else pushed) and a local
 *    change is saved (`↑1`) → Push is rejected → **Push as a new branch** (`halugraph/<yyyymmdd-hhmm>`), then
 *    **Pull and merge** → Push; never a force push (GitHub's commit stays in the history);
 *  - the dashboard's "New project from GitHub" imports a repository with a `.hlg` (it becomes the project's target);
 *    a repository without `.hlg` is refused and leaves nothing behind;
 *  - a commit from GitHub on top of an existing branch (`cloud.seedRepo` on a branch that exists: its parent is the
 *    branch's tip) → **Pull and merge** from the command palette fast-forwards the project → a change saved on top →
 *    Push moves GitHub's branch forward.
 */
import { test as base, expect, type Page } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, type Cloud, type CloudFixtures } from '../cloud';
import { recordTexts } from '../transient';

const test = base.extend<CloudFixtures>(cloudFixtures);
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ALICE_ID = 1001;
/** Jobs start `halugraph-cloud job` from the sources; workspaces and project servers start from them too. */
const SLOW = { timeout: 60_000 };
const HLG = 'halugraph: 0.1.0\nname: Imported synth\ndescription: pushed from another halugraph\nmain: main\n';
const MAIN_GRAPH = 'description: imported main graph\nnodes: []\n';
/** A main graph with the App node (the built-in `output` type), so the Inspector can edit its action. */
const APP_GRAPH = [
  'description: imported main graph',
  'nodes:',
  '  - id: app',
  '    type: output',
  '    action: A calm title page',
  '    position: { x: 40, y: 40 }',
  '    inputs:',
  '      - name: content',
  '        connection: ""',
  '    outputs: []',
  '',
].join('\n');
/** What a project pushed by halugraph has at its root besides .hlg (the seeded .gitignore keeps the runtime files out). */
const GITIGNORE = readFileSync(join(REPO, 'templates', 'project', '_gitignore'), 'utf8');

test.use({
  cloudOptions: {
    users: [{ id: ALICE_ID, login: 'alice', name: 'Alice' }],
    installations: [
      {
        id: 11,
        account: 'alice',
        repos: [
          { id: 5001, name: 'synth-repo', private: true },
          { id: 5002, name: 'importable' },
          { id: 5003, name: 'plain-repo' },
        ],
        users: [{ id: ALICE_ID, push: true }],
      },
    ],
  },
});

async function uiReady(page: Page): Promise<void> {
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true, null, SLOW);
}

async function openUi(page: Page, cloud: Cloud, slug: string): Promise<void> {
  const res = await page.goto(`${cloud.origin}/alice/${slug}/`);
  expect(res?.status(), 'the UI page (the project server runs)').toBe(200);
  await uiReady(page);
}

/** A ref of a bare repository of the fake GitHub, or null. */
function remoteRef(cloud: Cloud, repo: string, ref: string): string | null {
  try {
    return cloud.git(cloud.gitRoot, ['--git-dir', join(cloud.gitRoot, 'alice', `${repo}.git`), 'rev-parse', '--verify', '-q', ref]);
  } catch {
    return null;
  }
}

/** The texts of every toast shown from now on (success toasts hide after 6 s; recorded in the page). */
async function recordToasts(page: Page) {
  return recordTexts(page, '[aria-label="Notifications"][data-corner] > *');
}

/** Change the App node's action in the Inspector and save → the new commit. */
async function editAndSave(page: Page, cloud: Cloud, dir: string, text: string): Promise<string> {
  await page.evaluate(() => {
    const hlg = window.__halugraph!;
    hlg.workbench.openGraph('main');
    hlg.store.getState().setSelection({ graph: 'main', nodes: ['app'], edges: [] });
  });
  await page.locator('[data-tour="inspector"]').getByLabel('Action', { exact: true }).fill(text);
  const before = cloud.git(dir, ['rev-parse', 'HEAD']);
  await page.locator('[data-tour="save-button"]').click();
  await expect.poll(() => cloud.git(dir, ['rev-parse', 'HEAD']), SLOW).not.toBe(before);
  return cloud.git(dir, ['rev-parse', 'HEAD']);
}

const pushButton = (page: Page) => page.getByTestId('push-button');

/** Someone else pushes a commit to `main` of the fake GitHub's `alice/<repo>` (a clone in the world) → its sha. */
function pushFromElsewhere(cloud: Cloud, repo: string, file: string, content: string): string {
  const work = mkdtempSync(join(cloud.world, 'elsewhere-'));
  cloud.git(work, ['clone', '-q', join(cloud.gitRoot, 'alice', `${repo}.git`), 'c']);
  const c = join(work, 'c');
  writeFileSync(join(c, file), content);
  cloud.git(c, ['add', '-A']);
  cloud.git(c, ['commit', '-q', '-m', 'A commit from elsewhere']);
  cloud.git(c, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
  return cloud.git(c, ['rev-parse', 'HEAD']);
}

test('Push without a target opens the picker; bind → push → up to date → GitHub moved ahead → rejected → push as a new branch; pull and merge → push', async ({ page, context, cloud }) => {
  test.setTimeout(300_000);
  const alice = await cloud.api('alice');
  await alice.createProject('synth');
  await alice.openProject('synth');
  const dir = cloud.projectDir(ALICE_ID, 'synth');
  await cloud.signIn(page, 'alice');
  await openUi(page, cloud, 'synth');
  let toasts = await recordToasts(page);

  // no target yet: Push opens the dashboard's target picker for this project in a new tab
  await expect(pushButton(page)).toBeEnabled(SLOW);
  await pushButton(page).hover();
  await expect(page.getByRole('tooltip').filter({ hasText: 'Push to GitHub — pick a repository first' })).toBeVisible();
  const opened = context.waitForEvent('page');
  await pushButton(page).click();
  const dash = await opened;
  await dash.waitForURL(`${cloud.origin}/alice/?target=synth`);
  await expect.poll(toasts).toContain('PushPick the GitHub repository this project pushes to — the dashboard opened in a new tab.Open the dashboard');
  expect(remoteRef(cloud, 'synth-repo', 'refs/heads/main')).toBeNull();

  // the picker (spec §13.8 "Target"): the steps, the repositories the App is installed on where alice can push
  const picker = dash.getByRole('dialog', { name: 'Push target of synth' });
  await expect(picker).toBeVisible(SLOW);
  await expect(picker.getByText('Create an empty repository on GitHub')).toBeVisible();
  await expect(picker.getByRole('link', { name: 'Create on GitHub' })).toHaveAttribute('href', /\/new\?name=synth&owner=alice&visibility=private$/);
  await expect(picker.getByRole('radio')).toHaveCount(3, SLOW);
  await picker.getByRole('radio', { name: 'alice/synth-repo' }).check();
  await picker.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(picker).toHaveCount(0);
  const row = dash.locator('[data-testid="project-row"][data-slug="synth"]');
  await expect(row.getByRole('link', { name: 'alice/synth-repo' })).toBeVisible();
  expect((await alice.me()).projects.find((p: { slug: string }) => p.slug === 'synth').target).toMatchObject({ owner: 'alice', repo: 'synth-repo' });
  await dash.close();

  // back in the project, without a reload: the page re-reads GitRemoteInfo when it regains focus and before Push
  // decides (spec §13.6), so the target bound in the dashboard tab counts → the branch is created on GitHub.
  await page.bringToFront();
  // headless Chromium sends no focus / visibilitychange on bringToFront: send what a real browser sends when the
  // user comes back to the tab
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  toasts = await recordToasts(page);
  await pushButton(page).hover();
  await expect(page.getByRole('tooltip').filter({ hasText: 'Push your saved commits to alice/synth-repo' })).toBeVisible(SLOW);
  const head = cloud.git(dir, ['rev-parse', 'HEAD']);
  await pushButton(page).click();
  await expect.poll(toasts, SLOW).toContain('PushPushed the new branch main to alice/synth-repo.Open on GitHub');
  expect(remoteRef(cloud, 'synth-repo', 'refs/heads/main')).toBe(head);
  // the History panel marks the pushed commit
  await page.evaluate(() => window.__halugraph!.workbench.showPanel('history'));
  const pushed = page.locator('[data-tour="history"]').getByTestId('history-pushed');
  await expect(pushed).toHaveCount(1, SLOW);
  await expect(pushed.locator('..')).toContainText(head.slice(0, 7));

  // again: nothing new
  await pushButton(page).click();
  await expect.poll(toasts, SLOW).toContain('PushAlready up to date: alice/synth-repo has your saved commits.Open on GitHub');
  expect(remoteRef(cloud, 'synth-repo', 'refs/heads/main')).toBe(head);

  // someone else pushed to GitHub; here a local change is saved: ↑1
  const theirs = pushFromElsewhere(cloud, 'synth-repo', 'README.md', 'from elsewhere ✨\n');
  const mine = await editAndSave(page, cloud, dir, 'A big friendly title ✨');
  await expect(page.getByTestId('status-git')).toHaveText('↑1', SLOW);

  // Push is rejected: GitHub has a commit this project does not have; GitHub is unchanged
  await pushButton(page).click();
  const rejected = page.getByRole('alert').filter({ hasText: 'Push rejected' });
  await expect(rejected).toBeVisible(SLOW);
  await expect(rejected).toContainText('GitHub has commits on main that this project does not have');
  expect(remoteRef(cloud, 'synth-repo', 'refs/heads/main')).toBe(theirs);

  // Push as a new branch: the current branch goes to halugraph/<yyyymmdd-hhmm>; main on GitHub stays theirs
  await rejected.getByRole('button', { name: 'Push as a new branch' }).click();
  await expect.poll(async () => (await toasts()).find((t) => t.startsWith('PushPushed the new branch halugraph/')) ?? null, SLOW).not.toBeNull();
  const branchToast = (await toasts()).find((t) => t.startsWith('PushPushed the new branch halugraph/'))!;
  const branch = /new branch (halugraph\/\d{8}-\d{4}) to alice\/synth-repo\./.exec(branchToast)?.[1];
  expect(branch, branchToast).toBeTruthy();
  expect(remoteRef(cloud, 'synth-repo', `refs/heads/${branch}`)).toBe(mine);
  expect(remoteRef(cloud, 'synth-repo', 'refs/heads/main')).toBe(theirs);

  // Push again is still rejected → Pull and merge: GitHub's commit is merged into the project
  await pushButton(page).click();
  const again = page.getByRole('alert').filter({ hasText: 'Push rejected' });
  await expect(again).toBeVisible(SLOW);
  await again.getByRole('button', { name: 'Pull and merge' }).click();
  await expect.poll(async () => (await toasts()).find((t) => t.startsWith('PullPulled and merged (merge commit ')) ?? null, SLOW).not.toBeNull();
  const merge = cloud.git(dir, ['rev-parse', 'HEAD']);
  expect((await toasts()).find((t) => t.startsWith('PullPulled and merged'))).toBe(`PullPulled and merged (merge commit ${merge.slice(0, 7)}).\nPush again to send it.Push`);
  expect(cloud.git(dir, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').slice(1).sort()).toEqual([mine, theirs].sort());
  expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('from elsewhere ✨\n');
  expect(cloud.git(dir, ['status', '--porcelain'])).toBe('');

  // Push: GitHub's main moves forward to the merge (a fast-forward: never a force push)
  await pushButton(page).click();
  await expect.poll(toasts, SLOW).toContain(`PushPushed main to alice/synth-repo (${theirs.slice(0, 7)} → ${merge.slice(0, 7)}).Open on GitHub`);
  expect(remoteRef(cloud, 'synth-repo', 'refs/heads/main')).toBe(merge);
  cloud.git(cloud.gitRoot, ['--git-dir', join(cloud.gitRoot, 'alice', 'synth-repo.git'), 'merge-base', '--is-ancestor', theirs, 'refs/heads/main']);
  await expect(page.getByTestId('status-git')).toHaveCount(0, SLOW);
  // no GitHub token was ever written into the workspace (only bundles leave it, spec §13.8)
  expect(cloud.git(dir, ['remote'])).toBe('');
  const grep = spawnSync('grep', ['-rlE', 'gh[su]_[A-Za-z0-9]', cloud.homeOf(ALICE_ID)], { encoding: 'utf8' });
  expect({ status: grep.status, hits: grep.stdout.trim() }).toEqual({ status: 1, hits: '' });
});

test('New project from GitHub imports a repository with .hlg (it becomes the target); one without .hlg is refused and leaves nothing behind', async ({ page, cloud }) => {
  test.setTimeout(300_000);
  const sha = cloud.seedRepo('alice/importable', { '.hlg': HLG, '.gitignore': GITIGNORE, 'graphs/main.yml': MAIN_GRAPH, 'README.md': 'An imported synth\n' });
  cloud.seedRepo('alice/plain-repo', { 'README.md': 'just a repository\n' });
  const alice = await cloud.api('alice');
  await cloud.signIn(page, 'alice');
  const projects = page.getByRole('region', { name: 'Projects' });
  await expect(projects.getByText('No projects yet')).toBeVisible();
  // the operation's line on the card and the dashboard's toasts stand only a while: recorded in the page
  const progress = await recordTexts(page, '[data-testid="running-op"]');
  const dashToasts = await recordTexts(page, '[data-testid="toast"]');

  // the import dialog lists the repositories the App is installed on; picking one proposes its name
  await projects.getByRole('button', { name: 'New project from GitHub' }).click();
  const dialog = page.getByRole('dialog', { name: 'New project from GitHub' });
  await expect(dialog.getByRole('radio')).toHaveCount(3, SLOW);
  await dialog.getByRole('radio', { name: 'alice/importable' }).check();
  await expect(dialog.getByRole('textbox', { name: 'Project name' })).toHaveValue('importable');
  await dialog.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const row = projects.locator('[data-testid="project-row"][data-slug="importable"]');
  await expect(row).toBeVisible({ timeout: 180_000 });
  await expect.poll(dashToasts, SLOW).toContain('Imported importableOpen');
  expect((await progress()).some((t) => t.startsWith('Importing importable')), (await progress()).join(' | ')).toBe(true);
  // the repository is the project's push target
  await expect(row.getByRole('link', { name: 'alice/importable' })).toBeVisible();
  const dir = cloud.projectDir(ALICE_ID, 'importable');
  expect(readFileSync(join(dir, 'graphs', 'main.yml'), 'utf8')).toBe(MAIN_GRAPH);
  expect(cloud.git(dir, ['rev-parse', 'HEAD'])).toBe(sha);
  expect(cloud.git(dir, ['remote'])).toBe(''); // the clone's origin is removed; GitHub is tracked as refs/remotes/github
  expect(cloud.git(dir, ['rev-parse', 'refs/remotes/github/main'])).toBe(sha);

  // Open: the imported project's UI; Push has nothing to send (GitHub already has it)
  await row.getByRole('link', { name: 'Open importable' }).click();
  await page.waitForURL(`${cloud.origin}/alice/importable/`);
  await uiReady(page);
  await expect(page.locator('[data-tour="welcome"]').getByRole('heading', { name: 'Imported synth' })).toBeVisible();
  const toasts = await recordToasts(page);
  await expect(pushButton(page)).toBeEnabled(SLOW);
  await pushButton(page).click();
  await expect.poll(toasts, SLOW).toContain('PushAlready up to date: alice/importable has your saved commits.Open on GitHub');

  // a repository without .hlg at its root is not a halugraph project: refused, nothing left behind
  await page.goto(`${cloud.origin}/alice/`);
  const refusals = await recordTexts(page, '[data-testid="toast"]');
  await projects.getByRole('button', { name: 'New project from GitHub' }).click();
  await expect(dialog.getByRole('radio')).toHaveCount(3, SLOW);
  await dialog.getByRole('radio', { name: 'alice/plain-repo' }).check();
  await expect(dialog.getByRole('textbox', { name: 'Project name' })).toHaveValue('plain-repo');
  await dialog.getByRole('button', { name: 'Import', exact: true }).click();
  await expect.poll(refusals, SLOW).toContainEqual(expect.stringContaining('that repository is not a halugraph project (it has no .hlg file at its root)'));
  await expect(projects.locator('[data-testid="project-row"]')).toHaveCount(1);
  await expect(projects.locator('[data-testid="project-row"][data-slug="plain-repo"]')).toHaveCount(0);
  expect(existsSync(cloud.projectDir(ALICE_ID, 'plain-repo'))).toBe(false);
  expect((await alice.me()).projects.map((p: { slug: string }) => p.slug)).toEqual(['importable']);
});

test('a commit from GitHub on top of an existing branch: Pull brings it in (a fast-forward); a change on top pushes', async ({ page, cloud }) => {
  test.setTimeout(300_000);
  const first = cloud.seedRepo('alice/importable', { '.hlg': HLG, '.gitignore': GITIGNORE, 'graphs/main.yml': APP_GRAPH, 'README.md': 'An imported synth\n' });
  const alice = await cloud.api('alice');
  await alice.createProject('importable', { fromRepoId: 5002 });
  const dir = cloud.projectDir(ALICE_ID, 'importable');
  expect(cloud.git(dir, ['rev-parse', 'HEAD'])).toBe(first);

  // someone else pushed to GitHub: a commit on top of main (seedRepo on a branch that exists — never forced)
  const theirs = cloud.seedRepo('alice/importable', { 'README.md': 'changed on GitHub ✨\n', 'notes/from github.md': 'hello from GitHub\n' });
  expect(theirs).not.toBe(first);
  expect(remoteRef(cloud, 'importable', 'refs/heads/main')).toBe(theirs);
  const bare = join(cloud.gitRoot, 'alice', 'importable.git');
  expect(cloud.git(cloud.gitRoot, ['--git-dir', bare, 'rev-list', '--parents', '-n', '1', theirs]).split(' ')).toEqual([theirs, first]);
  expect(cloud.git(cloud.gitRoot, ['--git-dir', bare, 'log', '--format=%s', 'main'])).toBe('A commit from GitHub\nseed');

  // the project in the browser: Pull and merge from the command palette → a fast-forward to GitHub's commit
  await alice.openProject('importable');
  await cloud.signIn(page, 'alice');
  await openUi(page, cloud, 'importable');
  const toasts = await recordToasts(page);
  await page.keyboard.press('Control+Shift+P');
  await page.getByPlaceholder('Type a command…').fill('Pull and merge');
  await page.getByRole('option', { name: /Pull and merge/ }).click();
  await expect.poll(toasts, SLOW).toContain(`PullPulled the new commits (now at ${theirs.slice(0, 7)}).`);
  expect(cloud.git(dir, ['rev-parse', 'HEAD'])).toBe(theirs);
  expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('changed on GitHub ✨\n');
  expect(readFileSync(join(dir, 'notes', 'from github.md'), 'utf8')).toBe('hello from GitHub\n');
  expect(cloud.git(dir, ['status', '--porcelain'])).toBe('');

  // a change saved here, on top of GitHub's commit: ↑1 → Push moves GitHub's main forward (a fast-forward)
  const mine = await editAndSave(page, cloud, dir, 'A louder title ✨');
  expect(cloud.git(dir, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ')).toEqual([mine, theirs]);
  await expect(page.getByTestId('status-git')).toHaveText('↑1', SLOW);
  await pushButton(page).click();
  await expect.poll(toasts, SLOW).toContain(`PushPushed main to alice/importable (${theirs.slice(0, 7)} → ${mine.slice(0, 7)}).Open on GitHub`);
  expect(remoteRef(cloud, 'importable', 'refs/heads/main')).toBe(mine);
  await expect(page.getByTestId('status-git')).toHaveCount(0, SLOW);
});
