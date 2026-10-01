/**
 * Spec §9 integration flow, browser side: the artist presses Compile in the real UI, a scripted fake agent
 * (the project's python client) handles the compile event and writes a build, the UI follows every step
 * (button label, `compile` status, success toast) and the preview serves the build.
 *
 * The second compile starts from the first one's app (spec §5.6 "Seeded compile folders"): the server
 * copies it (with node_modules, without dist/) before the agent receives the event, which says
 * `seededFrom`.
 *
 * Editing and saving from the UI are covered by the editor and panel specs (graph-editor, inspector,
 * explorer, nodetype …).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './fixtures';

test('Compile in the UI → fake agent builds → success toast → preview serves the build', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  const compileButton = page.locator('[data-tour="compile-button"]');
  await expect(compileButton).toHaveText(/Compile/);

  // the agent connects and blocks in wait, as AGENTS.md tells it to
  const hello = await hlg.client(['hello', '--name', 'Fake agent ✨']);
  expect(hello.code, hello.stderr).toBe(0);
  const waiting = hlg.client(['wait', '--timeout', '60'], { timeoutMs: 90_000 });

  await compileButton.click();
  const got = await waiting;
  expect(got.code, got.stderr).toBe(0);
  expect(got.json).toMatchObject({ type: 'compile', graph: 'main' });
  const id: string = got.json.compileId;
  expect(got.json.instructions).toContain(`compile start ${id}`);

  const start = await hlg.client(['compile', 'start', id]);
  expect(start.code, start.stderr).toBe(0);
  await expect(compileButton).toHaveText(/Compiling/);

  const progress = await hlg.client(['compile', 'progress', id, 'Generating modules ✨', '--progress', '0.5']);
  expect(progress.code, progress.stderr).toBe(0);
  await expect(page.locator('[data-tour="statusbar"]')).toContainText('Generating modules ✨');

  // "vite build": the agent writes agents/compiles/build/<id>/index.html
  const build = join(hlg.root, got.json.paths.build);
  mkdirSync(build, { recursive: true });
  writeFileSync(join(build, 'index.html'), '<!doctype html><title>built</title><h1>Hello from build ✨</h1>');

  const done = await hlg.client(['compile', 'done', id, '--summary', 'a tiny test app']);
  expect(done.code, done.stderr).toBe(0);
  expect(done.json.compile).toMatchObject({ state: 'succeeded', previewUrl: `/preview/${id}/` });

  await expect(page.getByText(`Build ${id} ready — a tiny test app`).first()).toBeVisible();
  await expect(compileButton).toHaveText(/^\s*Compile\s*$/);
  await expect(page.locator('[data-tour="statusbar"]')).not.toContainText('Generating modules ✨');

  const preview = await page.context().newPage();
  await preview.goto(`${hlg.url}preview/latest/`);
  await expect(preview.locator('h1')).toHaveText('Hello from build ✨');
  await preview.goto(`${hlg.url}preview/${id}`); // no trailing slash → redirected (relative asset URLs)
  expect(new URL(preview.url()).pathname).toBe(`/preview/${id}/`);
  await expect(preview.locator('h1')).toHaveText('Hello from build ✨');
});

test('a late answer to Compile never takes a running compile back to "Queued…" (the live update came first)', async ({ page, hlg }) => {
  // The answer to POST /api/compile and the live updates travel on different connections. Under load the
  // agent's `compile start` reached the page first and the answer — the record as created, queued — then
  // took the button back to "Queued…" while the agent worked (seen: the test above, every core busy).
  // Here the real server's answer is held until the live update is shown (a slow network, no mock).
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  await page.route('**/api/compile', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    const response = await route.fetch(); // the server queues the compile now
    await held;
    await route.fulfill({ response });
  });
  // when the page has handled the answer: a task queued once the app read its body runs after the app's
  // own continuation (microtasks) — the store has merged it by then
  await page.addInitScript(() => {
    const w = window as unknown as { __hlgCompileAnswers: number };
    w.__hlgCompileAnswers = 0;
    const fetch0 = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await fetch0(input, init);
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.pathname === '/api/compile' && (init?.method ?? 'GET') === 'POST') {
        const text = res.text.bind(res);
        res.text = () => {
          const body = text();
          void body.then(() => setTimeout(() => w.__hlgCompileAnswers++, 0));
          return body;
        };
      }
      return res;
    };
  });
  await page.goto(hlg.url);
  const compileButton = page.locator('[data-tour="compile-button"]');
  expect((await hlg.client(['hello', '--name', 'Fake agent ✨'])).code).toBe(0);
  const waiting = hlg.client(['wait', '--timeout', '60'], { timeoutMs: 90_000 });
  await compileButton.click();
  const got = await waiting;
  expect(got.json).toMatchObject({ type: 'compile', graph: 'main' });
  expect((await hlg.client(['compile', 'start', got.json.compileId])).code).toBe(0);
  await expect(compileButton).toHaveText(/Compiling/);

  release();
  await page.waitForFunction(() => (window as unknown as { __hlgCompileAnswers: number }).__hlgCompileAnswers === 1);
  await expect(compileButton).toHaveText(/Compiling/);
  const { compiles } = (await page.evaluate(() => window.__halugraph!.store.getState().server)) as { compiles: { id: string; state: string }[] };
  expect(compiles.find((c) => c.id === got.json.compileId)?.state).toBe('running');
});

test('Cancelling from the UI side reaches the waiting agent as a cancel event', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  const { compile } = await hlg.api.post('/api/compile', {});
  await expect(page.locator('[data-tour="compile-button"]')).toHaveText(/Queued/);
  const first = await hlg.client(['wait', '--timeout', '5']);
  expect(first.json).toMatchObject({ type: 'compile', compileId: compile.id });
  expect((await hlg.client(['compile', 'start', compile.id])).code).toBe(0);
  await hlg.api.post('/api/compile/cancel', { id: compile.id });
  const cancel = await hlg.client(['wait', '--timeout', '5']);
  expect(cancel.json).toMatchObject({ type: 'cancel', compileId: compile.id });
  await expect(page.locator('[data-tour="compile-button"]')).toHaveText(/^\s*Compile\s*$/);
});

test('the next compile is seeded: its app/ holds the previous app (node_modules too, no dist/) before the agent gets the event', async ({ page, hlg }) => {
  await page.goto(hlg.url);
  const compileButton = page.locator('[data-tour="compile-button"]');
  expect((await hlg.client(['hello', '--name', 'Fake agent ✨'])).code).toBe(0);

  // compile A: nothing to seed from — the agent copies the template and builds
  const waitA = hlg.client(['wait', '--timeout', '60'], { timeoutMs: 90_000 });
  await compileButton.click();
  const a = await waitA;
  expect(a.code, a.stderr).toBe(0);
  expect(a.json).toMatchObject({ type: 'compile', graph: 'main' });
  expect(a.json.seededFrom).toBeUndefined();
  const idA: string = a.json.compileId;
  expect(existsSync(join(hlg.root, a.json.paths.app))).toBe(false);
  expect((await hlg.client(['compile', 'start', idA])).code).toBe(0);
  const appA = join(hlg.root, a.json.paths.app);
  const files: Record<string, string> = {
    'index.html': '<!doctype html><title>A ✨</title>',
    'src/main.ts': "import entry from './graphs/main.ts';",
    'src/nodes/main/app.ts': 'export default function node_app(): void {}',
    'node_modules/x/index.js': 'module.exports = "installed once";',
    'dist/index.html': 'a stale local vite build',
    'npm-debug.log': 'noise',
  };
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(appA, rel, '..'), { recursive: true });
    writeFileSync(join(appA, rel), content);
  }
  mkdirSync(join(hlg.root, a.json.paths.build), { recursive: true });
  writeFileSync(join(hlg.root, a.json.paths.build, 'index.html'), '<!doctype html><h1>A</h1>');
  expect((await hlg.client(['compile', 'done', idA, '--summary', 'first build'])).code).toBe(0);
  await expect(page.getByText(`Build ${idA} ready — first build`).first()).toBeVisible();

  // compile B: the agent's event arrives only once A's app was copied into B's app/
  const waitB = hlg.client(['wait', '--timeout', '60'], { timeoutMs: 90_000 });
  await compileButton.click();
  const b = await waitB;
  expect(b.code, b.stderr).toBe(0);
  const idB: string = b.json.compileId;
  expect(idB).not.toBe(idA);
  expect(b.json).toMatchObject({ type: 'compile', previous: idA, seededFrom: idA });
  expect(b.json.instructions).toContain('pre-seeded');
  expect(b.json.instructions).toContain(`copied the app of compile ${idA}`);
  const appB = join(hlg.root, b.json.paths.app);
  expect(readFileSync(join(appB, 'node_modules/x/index.js'), 'utf8')).toBe('module.exports = "installed once";');
  expect(readFileSync(join(appB, 'src/nodes/main/app.ts'), 'utf8')).toBe(files['src/nodes/main/app.ts']);
  expect(readFileSync(join(appB, 'index.html'), 'utf8')).toBe(files['index.html']);
  expect(existsSync(join(appB, 'dist'))).toBe(false);
  expect(existsSync(join(appB, 'npm-debug.log'))).toBe(false);
  // the record says where it came from; A is untouched
  const listed = await hlg.client(['compile', 'list']);
  expect(listed.json.compiles.find((c: { id: string }) => c.id === idB)).toMatchObject({ seededFrom: idA, state: 'queued' });
  expect(existsSync(join(appA, 'dist/index.html'))).toBe(true);
  expect((await hlg.client(['compile', 'start', idB])).code).toBe(0);
  await expect(compileButton).toHaveText(/Compiling/);
});
