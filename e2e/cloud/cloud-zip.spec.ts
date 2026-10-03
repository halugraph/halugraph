/**
 * Project archives in the browser (spec §13.15, §13.11): a real gateway with the `process` backend (e2e/cloud.ts), the
 * real dashboard and UI builds, the real supervisor and codec.
 *
 *  - **Download .zip from the dashboard**: alice's project A (a save through its project server, an uncommitted edit,
 *    an ignored `node_modules/`) → ⋮ → Download .zip… → the dialog counts → **Download** is a browser download
 *    (`page.waitForEvent('download')`, the toast) → unpacked by Info-ZIP `unzip`: one top folder, `git fsck --strict`,
 *    `git status --porcelain` and `git log` as on the server, `tools/cmd/halugraph-client` executable, no
 *    `node_modules`, no `.git/hooks`; again with **Include history (.git)** unchecked → no `.git`;
 *  - **New project → Start from → Upload a .zip** with that file: the name filled from the file name (`a-2`, A taken),
 *    the phases (starting, uploading, unpacking) → "Created a-2" → the project opens and History shows A's commits;
 *  - **the hosted File menu**: B's File → Download project as .zip… with an unsaved edit → "Save and download" → the
 *    edit is in the `.zip`; the page loaded the dialog's lazy chunk;
 *  - **a hostile `.zip`** (the catalogue's traversal fixture) fails in the dialog with the gateway's sentence, and
 *    nothing is created;
 *  - **agent files**: a `.zip` whose `.claude/` differs → done with the `agent-files` warning (Open · Close), the
 *    project's launcher shows the note, **Hide this note** removes it (and the record);
 *  - every page runs under the gateway's real CSP: no violation;
 *  - **local mode** (e2e/fixtures.ts, a plain `halugraph` server): the File menu has no download item and the page never
 *    requests the dialog's chunk (`ZipDownloadHost-*.js`, `downloadFlow-*.js`).
 *
 * Transient texts (the progress line, the toasts) are recorded in the page (e2e/transient.ts), never polled.
 */
import { test as base, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initProject } from '../../src/server/init';
import { S_IF } from '../../src/cloud/zip/format';
import { buildZip, zipFixture, type RawEntry } from '../../src/cloud/zip/testZips';
import { treeOf, unpack } from '../../src/cloud/zip/unpackOracle';
import { BROWSER_ARGS } from '../project';
import { test as localTest } from '../fixtures';
import { CLOUD_BROWSER_ARGS, cloudFixtures, recordCspViolations, type Cloud, type CloudFixtures, type CspViolation } from '../cloud';
import { recordTexts } from '../transient';

const test = base.extend<CloudFixtures>(cloudFixtures).extend<{ csp: CspViolation[] }>({
  // Every page of the test's context reports CSP violations; the test fails on any.
  csp: [
    async ({ context }, use) => {
      const violations = await recordCspViolations(context);
      await use(violations);
      expect(violations, 'CSP violations (the dashboard and the UI run under the gateway’s policy, spec §13.6)').toEqual([]);
    },
    { auto: true },
  ],
});
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform !== 'linux', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

const SLOW = { timeout: 120_000 };
const ALICE_ID = 1001;
/** The dialog's lazy chunks (src/ui/cloud/zip/, loaded by a dynamic import on hosted pages only). */
const ZIP_CHUNK = /\/assets\/(?:ZipDownloadHost|downloadFlow)-[^/]*\.js$/;

/** git with a clean configuration, as on a person's own computer. */
function gitEnv(home: string): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C', GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.invalid' };
}

/** A folder as raw `.zip` entries under `top` (files with their exec bit, links stored, folders). */
async function entriesOf(dir: string, top: string): Promise<RawEntry[]> {
  const out: RawEntry[] = [{ name: top, mode: S_IF.dir | 0o755 }];
  for (const e of await treeOf(dir)) {
    if (e.kind === 'dir') out.push({ name: `${top}${e.path}/`, mode: S_IF.dir | 0o755 });
    else if (e.kind === 'link') out.push({ name: `${top}${e.path}`, mode: S_IF.lnk | 0o777, data: Buffer.from(e.content!), method: 0 });
    else if (e.kind === 'file') out.push({ name: `${top}${e.path}`, mode: S_IF.reg | (e.mode & 0o111 ? 0o755 : 0o644), data: readFileSync(join(dir, e.path)) });
  }
  return out;
}

/** The project folders and staging leftovers in alice's `~/projects`. */
function projectEntries(cloud: Cloud): string[] {
  const dir = join(cloud.homeOf(ALICE_ID), 'projects');
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

async function uiReady(page: Page): Promise<void> {
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true, null, SLOW);
}

/** The dashboard's New project dialog with Upload a .zip chosen and `file` picked. */
async function uploadDialog(page: Page, file: { name: string; buffer: Buffer }) {
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  const dlg = page.getByRole('dialog', { name: 'New project' });
  await dlg.getByRole('radiogroup', { name: 'Start from' }).getByRole('radio', { name: 'Upload a .zip' }).check();
  await dlg.getByTestId('zip-file').setInputFiles({ name: file.name, mimeType: 'application/zip', buffer: file.buffer });
  await expect(dlg.getByTestId('zip-file-name')).toContainText(file.name);
  return dlg;
}

test('Download .zip from the dashboard and the File menu, New project from it, a hostile .zip, agent files — under the gateway’s CSP', async ({ page, cloud }) => {
  test.setTimeout(600_000);
  const world = mkdtempSync(join(tmpdir(), 'hlg-e2e-zip ü-'));
  try {
    const env = gitEnv(world);
    // ---- setup (not under test): project A with a save through its project server, an edit and ignored files
    const alice = await cloud.api('alice');
    await alice.createProject('a', { name: 'Project A' });
    await alice.openProject('a');
    const save = await alice.post('/alice/a/api/save', { message: 'A: a save in the workspace', hlg: { description: 'saved once' } });
    expect(save.status, save.text).toBe(200);
    const a = cloud.projectDir(ALICE_ID, 'a');
    writeFileSync(join(a, 'notes.txt'), 'an uncommitted note\n');
    mkdirSync(join(a, 'node_modules', 'left-pad'), { recursive: true });
    writeFileSync(join(a, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;\n');

    await cloud.signIn(page, 'alice');
    await page.getByTestId('workspace').waitFor(SLOW);
    const toasts = await recordTexts(page, '[data-testid="toast"]');

    // ---- ⋮ → Download .zip…: the dialog counts, then a browser download
    const download = async (history: boolean): Promise<{ file: string; path: string }> => {
      await page.getByRole('button', { name: 'More actions for a' }).click();
      await page.getByRole('menuitem', { name: 'Download .zip…' }).click();
      const dlg = page.getByRole('dialog', { name: 'Download a as .zip' });
      // the dialog's state is on its root (`zip-download-dialog`), around the role=dialog paper
      await expect(page.getByTestId('zip-download-dialog')).toHaveAttribute('data-state', 'ready', SLOW);
      const box = dlg.getByTestId('zip-history');
      await expect(box).toBeChecked();
      if (!history) await box.uncheck();
      await expect(dlg.getByTestId('zip-size')).toContainText(history ? '+ history' : 'files');
      const started = page.waitForEvent('download', SLOW);
      await dlg.getByTestId('zip-download-button').click();
      const d = await started;
      const file = d.suggestedFilename();
      expect(file).toMatch(/^a-\d{8}-\d{4}\.zip$/);
      const path = join(world, `${history ? 'with' : 'without'}-${file}`);
      await d.saveAs(path);
      expect(await d.failure()).toBeNull();
      await expect(dlg).toBeHidden();
      await expect.poll(async () => (await toasts()).includes(`Downloading ${file} — your browser saves it.`)).toBe(true);
      return { file, path };
    };
    const full = await download(true);
    const stem = full.file.slice(0, -'.zip'.length);
    const out = join(world, 'unpacked');
    await unpack(full.path, out);
    expect(readdirSync(out)).toEqual([stem]);
    const top = join(out, stem);
    const ug = (args: string[]) => execFileSync('git', args, { cwd: top, env, encoding: 'utf8' }).trim();
    ug(['fsck', '--strict', '--no-progress']);
    expect(ug(['status', '--porcelain'])).toBe(cloud.git(a, ['status', '--porcelain']));
    expect(ug(['status', '--porcelain'])).toMatch(/^\?\? notes\.txt$/m);
    expect(ug(['log', '--format=%H %s'])).toBe(cloud.git(a, ['log', '--format=%H %s']));
    expect(ug(['log', '-1', '--format=%s'])).toBe('A: a save in the workspace');
    expect(statSync(join(top, 'tools', 'cmd', 'halugraph-client')).mode & 0o111).not.toBe(0);
    expect(existsSync(join(top, 'node_modules'))).toBe(false);
    expect(existsSync(join(top, '.git', 'hooks'))).toBe(false);

    const bare = await download(false);
    const out2 = join(world, 'unpacked-without');
    await unpack(bare.path, out2);
    const top2 = join(out2, bare.file.slice(0, -'.zip'.length));
    expect(existsSync(join(top2, '.git'))).toBe(false);
    expect(readFileSync(join(top2, 'notes.txt'), 'utf8')).toBe('an uncommitted note\n');

    // ---- New project → Start from → Upload a .zip with the first file: the name from the file, the phases, done
    const dlg = await uploadDialog(page, { name: full.file, buffer: readFileSync(full.path) });
    await expect(dlg.getByRole('textbox', { name: 'Project name' })).toHaveValue('a-2');
    const progress = await recordTexts(page, '[data-testid="new-project-progress"]');
    await dlg.getByRole('button', { name: 'Create' }).click();
    await expect.poll(async () => (await toasts()).some((t) => t.startsWith('Created a-2')), SLOW).toBe(true);
    await expect(dlg).toBeHidden();
    const shown = await progress();
    expect(shown[0]).toMatch(/^Starting your workspace…/);
    expect(shown.some((t) => t.startsWith(`Unpacking and checking ${full.file}…`))).toBe(true);
    for (const t of shown) expect(t).toMatch(/^(Starting your workspace…|Waiting for the upload…|Uploading .*… \d+ %|Unpacking and checking .*…)/);
    const b = cloud.projectDir(ALICE_ID, 'a-2');
    expect(cloud.git(b, ['log', '--format=%H'])).toBe(cloud.git(a, ['log', '--format=%H']));
    expect(cloud.git(b, ['status', '--porcelain'])).toBe(cloud.git(a, ['status', '--porcelain']));
    expect(existsSync(join(b, 'node_modules'))).toBe(false);

    // ---- B opens; History shows A's commits; File → Download project as .zip… with an unsaved edit
    const requests: string[] = [];
    page.on('request', (r) => requests.push(new URL(r.url()).pathname));
    const row = page.getByTestId('project-row').and(page.locator('[data-slug="a-2"]'));
    await row.getByRole('link', { name: 'Open a-2' }).click();
    await page.waitForURL(`${cloud.origin}/alice/a-2/`, SLOW);
    await uiReady(page);
    await page.evaluate(() => window.__halugraph!.workbench.showPanel('history'));
    await expect(page.locator('[data-tour="history"]')).toContainText('A: a save in the workspace', SLOW);
    const uiToasts = await recordTexts(page, '[aria-label="Notifications"][data-corner] > *');
    await page.evaluate(() => window.__halugraph!.store.getState().updateGraph('main', (g) => ({ ...g, description: 'edited before the download' })));
    await page.locator('[data-tour="menubar"]').getByRole('button', { name: 'File' }).click();
    await page.getByRole('menuitem', { name: 'Download project as .zip…' }).click();
    await expect(page.getByText('You have unsaved changes. The .zip holds what is saved.')).toBeVisible();
    await page.getByRole('button', { name: 'Save and download' }).click();
    const hosted = page.getByRole('dialog', { name: 'Download project as .zip' });
    await expect(page.getByTestId('zip-download-dialog')).toHaveAttribute('data-state', 'ready', SLOW);
    const started = page.waitForEvent('download', SLOW);
    await hosted.getByTestId('zip-download-button').click();
    const d = await started;
    expect(d.suggestedFilename()).toMatch(/^a-2-\d{8}-\d{4}\.zip$/);
    const bZip = join(world, d.suggestedFilename());
    await d.saveAs(bZip);
    await expect.poll(async () => (await uiToasts()).some((t) => t.includes(`Downloading ${d.suggestedFilename()} — your browser saves it.`))).toBe(true);
    const out3 = join(world, 'unpacked-b');
    await unpack(bZip, out3);
    const graphs = readdirSync(join(out3, d.suggestedFilename().slice(0, -'.zip'.length), 'graphs'));
    const mainFile = graphs.find((f) => /^main\.ya?ml$/.test(f))!;
    expect(readFileSync(join(out3, d.suggestedFilename().slice(0, -'.zip'.length), 'graphs', mainFile), 'utf8')).toContain('edited before the download');
    expect(requests.some((p) => ZIP_CHUNK.test(p))).toBe(true);

    // ---- a hostile .zip: refused in the dialog with the gateway's sentence; nothing is created
    await page.goto(`${cloud.origin}/alice/`);
    await page.getByTestId('workspace').waitFor(SLOW);
    const evil = await uploadDialog(page, { name: 'evil.zip', buffer: zipFixture('name-dotdot').build() });
    await expect(evil.getByRole('textbox', { name: 'Project name' })).toHaveValue('evil');
    await evil.getByRole('button', { name: 'Create' }).click();
    const alert = evil.getByRole('alert');
    await expect(alert).toContainText('the .zip holds a path halugraph does not unpack:', SLOW);
    await expect(alert).toContainText('../x');
    await expect(alert).toContainText('(it leaves its folder)');
    await expect(evil.getByRole('button', { name: 'Create' })).toBeEnabled();
    expect(projectEntries(cloud)).toEqual(['a', 'a-2']);
    await evil.getByRole('button', { name: 'Cancel' }).click();

    // ---- agent files: done with the warning; the launcher's note until Hide this note
    const src = join(world, 'agents-src');
    await initProject(src, { name: 'Agents', git: { env } });
    writeFileSync(join(src, '.claude', 'settings.json'), `${readFileSync(join(src, '.claude', 'settings.json'), 'utf8')}\n`);
    mkdirSync(join(src, '.claude', 'hooks'), { recursive: true });
    writeFileSync(join(src, '.claude', 'hooks', 'x.sh'), '#!/bin/sh\necho hi\n', { mode: 0o755 });
    const agentsZip = buildZip(await entriesOf(src, 'agents/'));
    const ag = await uploadDialog(page, { name: 'agents.zip', buffer: agentsZip });
    await ag.getByRole('button', { name: 'Create' }).click();
    const done = ag.getByTestId('new-project-done');
    await expect(done).toContainText('Created agents', SLOW);
    await expect(done).toContainText("2 agent files differ from halugraph's own:");
    await expect(done).toContainText('.claude/hooks/x.sh');
    await expect(done).toContainText('.claude/settings.json');
    await expect(done).toContainText('Start an agent in this project only if you trust where the .zip came from.');
    const record = join(cloud.projectDir(ALICE_ID, 'agents'), '.git', 'halugraph-agent-files.json');
    expect(JSON.parse(readFileSync(record, 'utf8'))).toMatchObject({ source: 'upload', count: 2 });
    await ag.getByRole('link', { name: 'Open' }).or(ag.getByRole('button', { name: 'Open' })).first().click();
    await page.waitForURL(`${cloud.origin}/alice/agents/`, SLOW);
    await uiReady(page);
    await page.evaluate(() => window.__halugraph!.workbench.showPanel('welcome'));
    const note = page.getByTestId('launcher-agent-files').first();
    await expect(note).toBeVisible(SLOW);
    await expect(note).toContainText('.claude/settings.json');
    await note.getByRole('button', { name: 'Hide this note' }).click();
    await expect(page.getByTestId('launcher-agent-files')).toHaveCount(0, SLOW);
    expect(existsSync(record)).toBe(false);
  } finally {
    rmSync(world, { recursive: true, force: true });
  }
});

localTest('local mode: the File menu has no download item and the page never requests the dialog’s chunk', async ({ page, hlg }) => {
  const requests: string[] = [];
  page.on('request', (r) => requests.push(new URL(r.url()).pathname));
  await page.goto(hlg.url);
  await uiReady(page);
  await page.locator('[data-tour="menubar"]').getByRole('button', { name: 'File' }).click();
  const menu = page.getByRole('menu');
  await expect(menu.getByRole('menuitem', { name: 'Push', exact: true })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: /\.zip/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  expect(requests.filter((p) => ZIP_CHUNK.test(p))).toEqual([]);
  expect(requests.length).toBeGreaterThan(3);
});
