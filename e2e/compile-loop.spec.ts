/**
 * Spec §9 integration flow, browser side: the artist presses Compile in the real UI, a scripted fake agent
 * (the project's python client) handles the compile event and writes a build, the UI follows every step
 * (button label, `compile` status, success toast) and the preview serves the build.
 *
 * Not covered yet: editing + saving from the UI (the graph editor is still a placeholder) — saves and
 * their git commits are covered at the HTTP / client level (http.test.ts, client.integration.test.ts).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './fixtures';

test('Compile in the UI → fake agent builds → success toast → preview serves the build', async ({ page, vg }) => {
  await page.goto(vg.url);
  const compileButton = page.locator('[data-tour="compile-button"]');
  await expect(compileButton).toHaveText(/Compile/);

  // the agent connects and blocks in wait, as AGENTS.md tells it to
  const hello = await vg.client(['hello', '--name', 'Fake agent ✨']);
  expect(hello.code, hello.stderr).toBe(0);
  const waiting = vg.client(['wait', '--timeout', '60'], { timeoutMs: 90_000 });

  await compileButton.click();
  const got = await waiting;
  expect(got.code, got.stderr).toBe(0);
  expect(got.json).toMatchObject({ type: 'compile', graph: 'main' });
  const id: string = got.json.compileId;
  expect(got.json.instructions).toContain(`compile start ${id}`);

  const start = await vg.client(['compile', 'start', id]);
  expect(start.code, start.stderr).toBe(0);
  await expect(compileButton).toHaveText(/Compiling/);

  const progress = await vg.client(['compile', 'progress', id, 'Generating modules ✨', '--progress', '0.5']);
  expect(progress.code, progress.stderr).toBe(0);
  await expect(page.locator('[data-tour="statusbar"]')).toContainText('Generating modules ✨');

  // "vite build": the agent writes agents/compiles/build/<id>/index.html
  const build = join(vg.root, got.json.paths.build);
  mkdirSync(build, { recursive: true });
  writeFileSync(join(build, 'index.html'), '<!doctype html><title>built</title><h1>Hello from build ✨</h1>');

  const done = await vg.client(['compile', 'done', id, '--summary', 'a tiny test app']);
  expect(done.code, done.stderr).toBe(0);
  expect(done.json.compile).toMatchObject({ state: 'succeeded', previewUrl: `/preview/${id}/` });

  await expect(page.getByText(`Build ${id} ready — a tiny test app`).first()).toBeVisible();
  await expect(compileButton).toHaveText(/^\s*Compile\s*$/);
  await expect(page.locator('[data-tour="statusbar"]')).not.toContainText('Generating modules ✨');

  const preview = await page.context().newPage();
  await preview.goto(`${vg.url}preview/latest/`);
  await expect(preview.locator('h1')).toHaveText('Hello from build ✨');
  await preview.goto(`${vg.url}preview/${id}`); // no trailing slash → redirected (relative asset URLs)
  expect(new URL(preview.url()).pathname).toBe(`/preview/${id}/`);
  await expect(preview.locator('h1')).toHaveText('Hello from build ✨');
});

test('Cancelling from the UI side reaches the waiting agent as a cancel event', async ({ page, vg }) => {
  await page.goto(vg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  const { compile } = await vg.api.post('/api/compile', {});
  await expect(page.locator('[data-tour="compile-button"]')).toHaveText(/Queued/);
  const first = await vg.client(['wait', '--timeout', '5']);
  expect(first.json).toMatchObject({ type: 'compile', compileId: compile.id });
  expect((await vg.client(['compile', 'start', compile.id])).code).toBe(0);
  await vg.api.post('/api/compile/cancel', { id: compile.id });
  const cancel = await vg.client(['wait', '--timeout', '5']);
  expect(cancel.json).toMatchObject({ type: 'cancel', compileId: compile.id });
  await expect(page.locator('[data-tour="compile-button"]')).toHaveText(/^\s*Compile\s*$/);
});
