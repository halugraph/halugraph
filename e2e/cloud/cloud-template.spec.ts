/**
 * New project → Start from in the browser (spec §13.8 New project from a template, §13.11): a real gateway with the
 * `process` backend (e2e/cloud.ts) whose harness serves two template repositories over anonymous smart HTTP on
 * loopback — `haluworld` (a halugraph project with a second commit) and `broken` (plain files, no `.hlg`).
 *
 *  - the dialog lists Empty project (checked), haluworld, Broken and *(M7, zip)* Upload a .zip;
 *  - Broken fails in the dialog with the gateway's not-a-project message, and nothing is created (no folder, no
 *    staging folder left in `~/projects`);
 *  - in the same dialog haluworld then succeeds: the progress shows in the dialog, "Created hello" with Open, the
 *    project carries the dialog's title; its folder is a clone with the template's history plus the `.hlg` commit,
 *    without a remote, remote-tracking refs or tags; the project UI opens with the title;
 *  - *(auth: password)* the first Push of a project from a template asks where to send it (no origin).
 *
 * Transient texts (the progress line, the toast) are recorded in the page (e2e/transient.ts), never polled.
 */
import { test as base, expect, type Page } from '@playwright/test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseHlgYaml } from '../../src/shared';
import type { HarnessTemplate } from '../../src/cloud/testing/harness';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, type Cloud, type CloudFixtures } from '../cloud';
import { recordTexts } from '../transient';

const test = base.extend<CloudFixtures>(cloudFixtures);
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

/** A workspace start, a clone and a project server start from the sources take a while. */
const SLOW = { timeout: 120_000 };
const ALICE_ID = 1001;

const HALUWORLD: HarnessTemplate = {
  id: 'haluworld',
  title: 'haluworld',
  description: 'Hello, world: a small halugraph project to start from.',
  content: { kind: 'project', name: 'haluworld', description: 'Hello, world: a small halugraph project to start from.', files: { 'README.md': '# haluworld\n\nSay hello.\n' } },
};
const BROKEN: HarnessTemplate = {
  id: 'broken',
  title: 'Broken',
  description: 'Plain files without a .hlg — not a halugraph project.',
  content: { kind: 'files', files: { 'README.md': 'nothing to see here\n' } },
};

/** The project folders and staging leftovers in alice's `~/projects`. */
function projectEntries(cloud: Cloud): string[] {
  const dir = join(cloud.homeOf(ALICE_ID), 'projects');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

/** git output, or '' when git exits non-zero (e.g. `config --get-regexp` without a match). */
function gitOrEmpty(cloud: Cloud, cwd: string, args: string[]): string {
  try {
    return cloud.git(cwd, args);
  } catch {
    return '';
  }
}

/** Open New project on the dashboard → the dialog and its Start from group. */
async function openNewProject(page: Page) {
  await page.getByTestId('workspace').waitFor(SLOW);
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  const dlg = page.getByRole('dialog', { name: 'New project' });
  return { dlg, group: dlg.getByRole('radiogroup', { name: 'Start from' }) };
}

test.describe('auth: github', () => {
  test.use({ cloudOptions: { templates: [HALUWORLD, BROKEN] } });

  test('Broken fails in the dialog and leaves nothing; haluworld then becomes a clone without a remote that opens', async ({ page, cloud }) => {
    test.setTimeout(300_000);
    expect(cloud.templateGitUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    const alice = await cloud.api('alice');
    expect((await alice.me()).projectTemplates).toEqual([
      { id: 'haluworld', title: 'haluworld', description: HALUWORLD.description },
      { id: 'broken', title: 'Broken', description: BROKEN.description },
    ]);
    await cloud.signIn(page, 'alice');
    const { dlg, group } = await openNewProject(page);

    // the choice: Empty project first and checked, then the configured templates in order, each with its description,
    // and (M7, zip; spec §13.15) Upload a .zip last
    const radios = group.getByRole('radio');
    await expect(radios).toHaveCount(4);
    await expect(group.getByRole('radio', { name: 'Empty project' })).toBeChecked();
    const names = await radios.evaluateAll((els) => els.map((e) => document.getElementById(e.getAttribute('aria-labelledby') ?? '')?.textContent ?? ''));
    expect(names).toEqual(['Empty project', 'haluworld', 'Broken', 'Upload a .zip']);
    await expect(group.getByRole('radio', { name: 'haluworld' })).toHaveAccessibleDescription(HALUWORLD.description);

    // Broken: the gateway's not-a-project words in the dialog; nothing created
    await dlg.getByRole('textbox', { name: 'Project name' }).fill('broken-one');
    await group.getByRole('radio', { name: 'Broken' }).check();
    await expect(dlg.getByText("Your copy keeps the template's history and has no remote: the first Push asks where to send it.")).toBeVisible();
    const progress = await recordTexts(page, '[data-testid="new-project-progress"]');
    await dlg.getByRole('button', { name: 'Create' }).click();
    const alert = dlg.getByRole('alert');
    await expect(alert).toContainText('the template “Broken” is not a halugraph project (it has no usable .hlg file at its root)', SLOW);
    await expect(alert).toContainText('Nothing was created. Tell the administrator.');
    expect((await progress())[0]).toBe('Starting your workspace…');
    await expect(dlg.getByRole('button', { name: 'Create' })).toBeEnabled();
    await expect(dlg.getByRole('textbox', { name: 'Project name' })).toHaveValue('broken-one');
    expect((await alice.me()).projects.map((p: { slug: string }) => p.slug)).not.toContain('broken-one');
    expect(projectEntries(cloud)).toEqual([]);

    // haluworld, in the same dialog: the progress, then "Created hello" with Open
    await dlg.getByRole('textbox', { name: 'Project name' }).fill('hello');
    await group.getByRole('radio', { name: 'haluworld' }).check();
    await dlg.getByRole('textbox', { name: 'Title (optional)' }).fill('Hello, world');
    const progress2 = await recordTexts(page, '[data-testid="new-project-progress"]');
    const toasts = await recordTexts(page, '[data-testid="toast"]');
    await dlg.getByRole('button', { name: 'Create' }).click();
    await expect.poll(async () => (await toasts()).some((t) => t.startsWith('Created hello')), SLOW).toBe(true);
    await expect(dlg).toBeHidden();
    const shown = await progress2();
    expect(shown.length).toBeGreaterThan(0);
    for (const t of shown) expect(['Starting your workspace…', 'Downloading the template “haluworld”…']).toContain(t);
    expect(await toasts()).not.toContainEqual(expect.stringMatching(/could not|failed/i));
    const row = page.getByTestId('project-row').and(page.locator('[data-slug="hello"]'));
    await expect(row).toContainText('Hello, world', SLOW);

    // the folder: the template's history + one .hlg commit; no remote, no remote-tracking refs, no tags, nothing staged
    const dir = cloud.projectDir(ALICE_ID, 'hello');
    const templateHead = cloud.git(cloud.world, ['ls-remote', `${cloud.templateGitUrl}/templates/haluworld.git`, 'HEAD']).split(/\s+/)[0];
    expect(templateHead).toMatch(/^[0-9a-f]{40}$/);
    expect(cloud.git(dir, ['rev-parse', 'HEAD~1'])).toBe(templateHead);
    const subjects = cloud.git(dir, ['log', '--format=%s']).split('\n');
    expect(subjects[0]).toBe('halugraph: new project hello from the template haluworld');
    expect(subjects.length).toBeGreaterThanOrEqual(3);
    expect(cloud.git(dir, ['show', '--name-only', '--format=', 'HEAD'])).toBe('.hlg');
    expect(cloud.git(dir, ['status', '--porcelain'])).toBe('');
    expect(gitOrEmpty(cloud, dir, ['remote'])).toBe('');
    expect(gitOrEmpty(cloud, dir, ['for-each-ref', 'refs/remotes', 'refs/tags'])).toBe('');
    expect(gitOrEmpty(cloud, dir, ['config', '--get-regexp', '^(remote|branch)\\.'])).toBe('');
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toContain('Say hello.');
    const hlg = parseHlgYaml(readFileSync(join(dir, '.hlg'), 'utf8')).value;
    expect(hlg?.name).toBe('Hello, world');
    expect(hlg?.description).toBe(HALUWORLD.description);
    expect(projectEntries(cloud)).toEqual(['hello']);

    // it opens: the UI with the title; the project has no remote and no push target yet
    await row.getByRole('link', { name: 'Open hello' }).click();
    await page.waitForURL(`${cloud.origin}/alice/hello/`, SLOW);
    await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true, null, SLOW);
    await expect(page).toHaveTitle('Hello, world — halugraph');
    const remote = await alice.get('/alice/hello/api/git/remote');
    expect(remote.status, remote.text).toBe(200);
    expect(remote.json()).toMatchObject({ branch: 'main', upstream: null, github: { target: null } });
  });
});

test.describe('auth: password', () => {
  test.use({ cloudOptions: { auth: 'password', templates: [HALUWORLD] } });

  test('the first Push of a project from a template asks where to send it (the clone has no origin)', async ({ page, cloud }) => {
    test.setTimeout(300_000);
    await cloud.signIn(page, 'alice');
    const { dlg, group } = await openNewProject(page);
    await dlg.getByRole('textbox', { name: 'Project name' }).fill('hello');
    await group.getByRole('radio', { name: 'haluworld' }).check();
    const toasts = await recordTexts(page, '[data-testid="toast"]');
    await dlg.getByRole('button', { name: 'Create' }).click();
    await expect.poll(async () => (await toasts()).some((t) => t.startsWith('Created hello')), SLOW).toBe(true);
    const dir = cloud.projectDir((await (await cloud.api('alice')).me()).user.id, 'hello');
    expect(gitOrEmpty(cloud, dir, ['remote'])).toBe('');
    // no title given: the name is the slug, as for an empty project; the template's description stays
    const hlg = parseHlgYaml(readFileSync(join(dir, '.hlg'), 'utf8')).value;
    expect(hlg?.name).toBe('hello');
    expect(hlg?.description).toBe(HALUWORLD.description);

    await page.getByTestId('project-row').and(page.locator('[data-slug="hello"]')).getByRole('link', { name: 'Open hello' }).click();
    await page.waitForURL(`${cloud.origin}/alice/hello/`, SLOW);
    await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true, null, SLOW);
    const push = page.getByTestId('push-button');
    await expect(push).toBeEnabled(SLOW);
    await push.click();
    const ask = page.getByRole('dialog', { name: 'Where should Push send this project?' });
    await expect(ask).toBeVisible();
    await expect(ask).toContainText('Push runs in your workspace with your own git sign-in.');
  });
});
