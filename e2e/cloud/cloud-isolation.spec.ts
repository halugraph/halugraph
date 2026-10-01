/**
 * Two users, two browser contexts (spec §13.2 "Access", §13.11 "cloud-isolation"): alice and bob each work in their
 * own project at the same time; bob — signed in, in his own browser — gets the same 404 for alice's dashboard,
 * project page, deep links, API (read and write) and WebSockets as for a path that does not exist, and so does
 * alice (an admin) for bob's. The decision is made before any workspace is contacted: with alice's workspace
 * stopped, bob's attempts never start it. A real gateway with the `process` backend (e2e/cloud.ts).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, type CloudFixtures } from '../cloud';

const test = base.extend<CloudFixtures<BrowserContext>>(cloudFixtures);
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

const MENUBAR = '[data-tour="menubar"]';

/** A same-origin fetch from the page (the browser sends its own session cookie, Origin and Fetch Metadata). */
function pageFetch(page: Page, path: string, init: { method?: string; body?: string } = {}): Promise<{ status: number; text: string }> {
  return page.evaluate(
    async ({ path, init }) => {
      const r = await fetch(path, { method: init.method ?? 'GET', headers: init.body !== undefined ? { 'content-type': 'application/json' } : {}, body: init.body, credentials: 'same-origin' });
      return { status: r.status, text: await r.text() };
    },
    { path, init },
  );
}

/** Open a WebSocket from the page → 'open', or how it closed (a refused handshake closes with 1006). */
function pageWebSocket(page: Page, path: string): Promise<string> {
  return page.evaluate(
    (path) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(new URL(path, location.href).href.replace(/^http/, 'ws'));
        ws.onopen = () => {
          resolve('open');
          ws.close();
        };
        ws.onclose = (e) => resolve(`closed ${e.code}`);
      }),
    path,
  );
}

test('two users at once: each sees only their own dashboard, project, API and WebSockets', async ({ newContext, page, cloud }) => {
  test.setTimeout(300_000);
  const alice = await cloud.api('alice');
  const bob = await cloud.api('bob');
  await alice.createProject('secret-synth', { name: 'Secret synth' });
  await bob.createProject('bobs-app', { name: 'Bob’s app' });

  // alice in this context, bob in another one — both working at the same time
  await cloud.signIn(page, 'alice', { returnPath: '/alice/secret-synth/' });
  await expect(page.locator(MENUBAR)).toContainText('Secret synth', { timeout: 120_000 });
  const bobContext = await newContext();
  try {
    const bobPage = await bobContext.newPage();
    await cloud.signIn(bobPage, 'bob', { returnPath: '/bob/bobs-app/' });
    await expect(bobPage.locator(MENUBAR)).toContainText('Bob’s app', { timeout: 120_000 });

    // each user's own API and live socket work …
    expect((await pageFetch(bobPage, '/bob/bobs-app/api/project')).status).toBe(200);
    expect(await pageWebSocket(bobPage, '/bob/bobs-app/ws')).toBe('open');
    expect((await pageFetch(page, '/alice/secret-synth/api/project')).status).toBe(200);
    expect(await pageWebSocket(page, '/alice/secret-synth/ws')).toBe('open');
    const bobsMe = JSON.parse((await pageFetch(bobPage, '/_/api/me')).text);
    expect(bobsMe.user.login).toBe('bob');
    expect(bobsMe.projects.map((p: { slug: string }) => p.slug)).toEqual(['bobs-app']);

    // … another user's pages are the same 404 as a path that does not exist (names do not leak)
    const missing = await bobPage.goto(`${cloud.origin}/alice/no-such-project/`);
    expect(missing?.status()).toBe(404);
    const notFound = await missing!.text();
    for (const p of ['/alice/', '/alice/secret-synth/', '/alice/secret-synth/graph/main', '/alice/secret-synth/preview/latest/', '/nobody-here/']) {
      const res = await bobPage.goto(`${cloud.origin}${p}`);
      expect(res?.status(), p).toBe(404);
      expect(await res!.text(), p).toBe(notFound);
    }
    await expect(bobPage.getByRole('heading', { name: 'Not found' })).toBeVisible();

    // the API: reads and writes are 404 too, and nothing changes on alice's side
    await bobPage.goto(`${cloud.origin}/bob/`);
    const mainYaml = join(cloud.projectDir(1001, 'secret-synth'), 'graphs', 'main.yml');
    const before = readFileSync(mainYaml, 'utf8');
    const reads = ['/alice/secret-synth/api/project', '/alice/secret-synth/api/graph?name=main', '/alice/secret-synth/api/git/remote', '/alice/no-such-project/api/project'];
    for (const p of reads) {
      const r = await pageFetch(bobPage, p);
      expect(r.status, p).toBe(404);
      expect(r.text, p).toBe(notFound);
    }
    for (const [method, p, body] of [
      ['PUT', '/alice/secret-synth/api/graph?name=main', JSON.stringify({ text: 'version: 1\nnodes: []\n' })],
      ['POST', '/alice/secret-synth/api/save', JSON.stringify({ message: 'not yours' })],
      ['POST', '/alice/secret-synth/api/compile', '{}'],
      ['POST', '/alice/secret-synth/api/git/push', '{}'],
    ] as const) {
      const r = await pageFetch(bobPage, p, { method, body });
      expect(r.status, `${method} ${p}`).toBe(404);
    }
    expect(readFileSync(mainYaml, 'utf8')).toBe(before);
    // the dashboard API never names another user's things
    expect((await pageFetch(bobPage, '/_/api/projects/secret-synth/stop', { method: 'POST', body: '{}' })).status).toBe(404);

    // WebSockets: the UI socket and terminals of alice's project are refused for bob
    for (const p of ['/alice/secret-synth/ws', '/alice/secret-synth/ws/terminal/t1', '/alice/no-such-project/ws']) {
      expect(await pageWebSocket(bobPage, p), p).toBe('closed 1006');
      const raw = await cloud.request({
        path: p,
        cookie: bob.cookie,
        headers: { origin: cloud.origin, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
      });
      expect(raw.status, p).toBe(404);
    }

    // admins included: alice (admin) cannot open bob's project either
    for (const p of ['/bob/', '/bob/bobs-app/']) {
      const res = await page.goto(`${cloud.origin}${p}`);
      expect(res?.status(), p).toBe(404);
      expect(await res!.text(), p).toBe(notFound);
    }
    await page.goto(`${cloud.origin}/alice/`);
    expect((await pageFetch(page, '/bob/bobs-app/api/project')).status).toBe(404);
    expect(await pageWebSocket(page, '/bob/bobs-app/ws')).toBe('closed 1006');

    // decided before any workspace is contacted: with alice's workspace stopped, bob's attempts never start it
    await page.goto('about:blank');
    expect((await alice.post('/_/api/workspace/stop', {})).status).toBeLessThan(300);
    await expect.poll(async () => (await alice.me()).workspace.status, { timeout: 60_000 }).toBe('stopped');
    for (const p of ['/alice/secret-synth/', '/alice/secret-synth/api/project']) {
      expect((await cloud.request({ path: p, cookie: bob.cookie, headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } })).status, p).toBe(404);
    }
    expect(await pageWebSocket(bobPage, '/alice/secret-synth/ws')).toBe('closed 1006');
    expect((await alice.me()).workspace.status).toBe('stopped');
    // bob's own workspace kept running through all of it
    expect((await pageFetch(bobPage, '/bob/bobs-app/api/project')).status).toBe(200);
  } finally {
    await bobContext.close();
  }
});
