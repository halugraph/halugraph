/**
 * Preview access in the browser (spec §13.7 Preview access, §13.11 "cloud-preview"): a preview opens only in a browser
 * signed in to halugraph as the project's owner, and a signed-in owner is never asked to sign in again — the gateway
 * hands the session over to the preview host by itself (start on the preview host → the main site's
 * `/_/preview-handoff` → the preview host's callback `/_/preview-auth` → the build).
 *
 * Same-site setup — ornio's: previews on `<id>.hlg.localhost`, password sign-in
 * (`startCloud({ auth: 'password', previewSameSite: true })`):
 *  - the owner sees the build in the Preview panel (its heading, a module script that ran, a picture that loaded)
 *    with no navigation to the sign-in and no completion call: the hand-off runs inside the frame by itself; the
 *    frame's `src` is the plain preview URL and the `allow` list reaches the build; "Open in a new tab" shows it with
 *    no hand-off at all (one site: the frame's cookie partition is the tab's); a build's service worker retires
 *    itself (the gateway answers every worker script with its retiring worker); the agent tests the build at
 *    `hosted.localPreviewBaseUrl` inside the workspace, and the public address answers it 401 naming that field;
 *    signing out on the dashboard ends access (the frame's next subresource 401, the tab's reload → the sign-in);
 *  - another user gets the 404 of an id nobody has; a signed-out browser goes through the sign-in and lands on the
 *    build; Sign out everywhere in another browser ends access;
 *  - Rotate link… on the dashboard: the old address stops working at once (the open tab's cookie no longer passes,
 *    the owner's hand-off answers 404); the Preview panel, once the project server restarted, shows the build on the
 *    new origin.
 *
 * Cross-site setup — the default `hlgpv.localhost`, GitHub sign-in (spike variant A: Chromium keeps the
 * `Secure; SameSite=None; Partitioned` cookies on `http://*.localhost`):
 *  - the Preview panel and a new tab show the build (two cookie partitions, each filled by its own silent hand-off);
 *  - a browser that does not send the `Lax` session cookie on the main-site hop of a cross-site frame's redirect chain
 *    (Chromium with `CookieSameSiteConsidersRedirectChain`, as other browsers and later versions may behave): the frame
 *    rests on the main site's hand-off page and the Preview panel completes the hand-off — one
 *    `POST /_/api/preview-handoff` — and the build shows; every `src` the frame ever had is on the preview origin.
 *
 * Every test runs under the gateway's real CSP and fails on any violation (`recordCspViolations`): a hand-off hop the
 * UI page's `frame-src` refused would only show as a blank Preview. What stands a moment (the frame's `src`, the
 * "Opening the preview…" cover) is recorded in the page; requests are recorded from Playwright's events
 * (`recordRequests`) — nothing is polled that could be missed.
 *
 * The loop guard (spec §13.7): a successful callback leaves a done marker for 30 s, and a navigation without a valid
 * access cookie that brings one gets "This preview could not be opened" instead of a new hand-off. Where a test ends a
 * session within 30 s of a hand-off and then expects the sign-in, it drops the marker first (`dropDoneMarker`), as
 * the browser does after 30 s; the guard itself is tested in src/cloud (previewAccess.test.ts, integration).
 */
import { expect } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PREVIEW_CALLBACK_PATH, PREVIEW_COOKIE_DEV, PREVIEW_HANDOFF_PATH } from '../../src/shared/cloudApi';
import type { ProjectInfo } from '../../src/shared/types';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, recordRequests } from '../cloud';
import { recordAttributes } from '../transient';
import {
  FRAME,
  HEADING,
  NOBODYS_ID,
  NO_SUCH_PREVIEW,
  PNG,
  RETIRING_WORKER_LINE,
  SLOW,
  accessCookie,
  compile,
  completions,
  connectAgent,
  dropDoneMarker,
  expectInOrder,
  expectSignInScreen,
  fetchStatus,
  hops,
  openUi,
  previewIdOf,
  project,
  showPanel,
  signIns,
  signOutOnDashboard,
  test,
  userIdOf,
} from './preview-steps';

test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

// ---------------------------------------------------------------------------------------------------------
// the same-site setup: ornio's (preview_same_site, password sign-in)
// ---------------------------------------------------------------------------------------------------------

test.describe('same-site previews with password sign-in (ornio’s setup)', () => {
  test.use({ cloudOptions: { auth: 'password', previewSameSite: true } });

  test('the owner sees the build in the Preview panel and a new tab without signing in again; a build’s service worker retires itself; the agent tests at the local address; signing out ends access', async ({ page, context, cloud }) => {
    test.setTimeout(300_000);
    const alice = await cloud.api('alice');
    const synth = await project(alice, 'synth');
    const dir = cloud.projectDir(await userIdOf(alice), 'synth');
    const previewId = previewIdOf(synth.previewBaseUrl);
    const previewOrigin = cloud.previewOrigin(previewId);
    // the same site as the UI: <id>.hlg.localhost
    expect(new URL(synth.previewBaseUrl).origin).toBe(previewOrigin);
    expect(new URL(previewOrigin).hostname).toBe(`${previewId}.hlg.localhost`);
    await cloud.signIn(page, 'alice');
    // from here on alice is signed in, once: record everything the browser does
    const requests = recordRequests(context);
    await openUi(page, cloud, 'synth');
    const frameSrcs = await recordAttributes(page, FRAME, 'src');

    const agent = await connectAgent(page, cloud, dir, ['--build-extras', '--probe-previews']);
    try {
      const id = await compile(page, agent);
      await showPanel(page, 'preview');
      const shown = page.frameLocator(FRAME);
      await expect(shown.locator('h1')).toHaveText(HEADING, SLOW);
      // a module script of the build ran, and its picture loaded (subresources with the access cookie)
      await expect(shown.locator('#module')).toHaveText('module ran ✨');
      await expect.poll(() => shown.locator('#pic').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(2);

      // no second password: no navigation to the sign-in, no completion — the hand-off ran inside the frame by itself
      expect(signIns(requests.all(), cloud)).toEqual([]);
      expect(completions(requests.all(), cloud)).toEqual([]);
      const plain = `${previewOrigin}/preview/latest/`;
      expectInOrder(hops(requests.all(), { frame: 'sub' }), [plain, `${cloud.origin}${PREVIEW_HANDOFF_PATH}`, `${previewOrigin}${PREVIEW_CALLBACK_PATH}`, plain]);
      // the frame's src is the plain URL on the preview origin, and never was anything else
      expect(await frameSrcs()).toEqual([plain]);
      const iframe = page.locator(FRAME);
      expect(await iframe.getAttribute('src')).toBe(plain);
      await expect(page.getByRole('textbox', { name: 'Preview URL' })).toHaveValue(plain);
      // the build ended on its own origin, and the allow list (microphone …) reached it: it applies to src's origin
      const frame = page.frames().find((f) => f.url() === plain);
      expect(frame, `the preview frame at ${plain} (frames: ${page.frames().map((f) => f.url()).join(', ')})`).toBeTruthy();
      expect(await frame!.evaluate(() => (document as unknown as { featurePolicy: { allowsFeature(f: string): boolean } }).featurePolicy.allowsFeature('microphone'))).toBe(true);

      // "Open in a new tab": the plain URL, and no hand-off at all (one site: the frame's partition is the tab's)
      const before = requests.all().length;
      const [tab] = await Promise.all([context.waitForEvent('page'), page.locator('[data-tour="preview"]').getByRole('button', { name: 'Open in a new tab' }).click()]);
      await expect(tab.locator('h1')).toHaveText(HEADING, SLOW);
      expect(tab.url()).toBe(plain);
      // (only the new tab navigates meanwhile; Playwright knows no page for a new tab's first navigation)
      expect(hops(requests.all().slice(before), { frame: 'main' })).toEqual([plain]);
      expect(signIns(requests.all(), cloud)).toEqual([]);

      // a build's service worker: the gateway answers its script with the retiring worker, which removes itself
      const registered = await tab.evaluate(async () => {
        const reg = await navigator.serviceWorker.register('./sw.js');
        const worker = reg.installing ?? reg.waiting ?? reg.active;
        await new Promise<void>((done) => {
          if (!worker || worker.state === 'activated' || worker.state === 'redundant') return done();
          worker.addEventListener('statechange', () => {
            if (worker.state === 'activated' || worker.state === 'redundant') done();
          });
        });
        return worker?.scriptURL ?? null;
      });
      expect(registered).toBe(`${plain}sw.js`);
      await expect.poll(() => tab.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length)).toBe(0);
      // the build's own sw.js never ran: no cache of its, nothing controls the page, its fetches reach the gateway
      expect(await tab.evaluate(() => caches.keys())).not.toContain('hlg-build-sw-ran');
      expect(await tab.evaluate(() => navigator.serviceWorker.controller)).toBeNull();
      expect(await tab.evaluate(async () => (await fetch('./', { cache: 'no-store' })).text())).toContain(`<h1>${HEADING}</h1>`);
      // what the gateway answers a worker script request, with alice's cookie and without: never the build's file
      const cookie = await accessCookie(context, previewOrigin);
      for (const c of [cookie, undefined]) {
        const script = await cloud.request({ host: cloud.previewHost(previewId), path: '/preview/latest/sw.js', ...(c ? { cookie: c } : {}), headers: { 'service-worker': 'script', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'same-origin', 'sec-fetch-dest': 'serviceworker' } });
        expect(script.status).toBe(200);
        expect(script.text).toContain(RETIRING_WORKER_LINE);
        expect(script.text).not.toContain('hlg-build-sw-ran');
      }

      // the agent, inside the workspace: project_info names the local preview address; the build is there (200);
      // the public address answers it 401, naming the field hosted.localPreviewBaseUrl (it holds no halugraph session)
      const pub = await agent.waitFor((s) => s.step === 'probe' && s.which === 'public', { timeoutMs: 30_000, what: 'the public probe' });
      const info = agent.called('project_info')[0].structuredContent as ProjectInfo;
      const local = info.hosted?.localPreviewBaseUrl;
      expect(local).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/preview\/$/);
      expect(info.previewBaseUrl).toBe(synth.previewBaseUrl);
      expect(agent.steps().find((s) => s.step === 'probe' && s.which === 'local')).toMatchObject({ url: `${local}latest/`, status: 200, body: expect.stringContaining(`<h1>${HEADING}</h1>`) });
      expect(pub).toMatchObject({ url: `${synth.previewBaseUrl}latest/`, status: 401, body: expect.stringContaining('localPreviewBaseUrl') });
      // … as the compile event told it (spec §13.7 Agent texts: the build inside this workspace at <local><id>/)
      const event = agent.steps().find((s) => s.step === 'event' && (s.event as { type?: string }).type === 'compile')!.event as { instructions: string };
      expect(event.instructions).toContain(`${local}${id}/`);
      expect(event.instructions).toContain(`${synth.previewBaseUrl}${id}/`);

      // signing out on the dashboard ends access: the build's next subresource in the Preview frame → 401 …
      await signOutOnDashboard(context, cloud);
      expect(await fetchStatus(frame!, './pic.png')).toBe(401);
      expect(await fetchStatus(tab, './pic.png')).toBe(401);
      // … and the tab's reload goes to the sign-in, never to the build
      await dropDoneMarker(context);
      await tab.reload();
      await expectSignInScreen(tab, cloud);
    } finally {
      await agent.stop();
    }
  });

  test('another user gets the 404 of an id nobody has; a signed-out browser signs in and lands on the build; Sign out everywhere ends access', async ({ page, context, newContext, cloud }) => {
    test.setTimeout(300_000);
    const alice = await cloud.api('alice');
    const synth = await project(alice, 'synth');
    // a build at /preview/latest/ (setup, not under test: the latest folder serves while no compile succeeded)
    const build = join(cloud.projectDir(await userIdOf(alice), 'synth'), 'agents', 'compiles', 'build', 'latest');
    mkdirSync(build, { recursive: true });
    writeFileSync(join(build, 'index.html'), '<!doctype html><meta charset="utf-8"><title>seeded</title><h1>A seeded build ✨</h1><img id="pic" src="pic.png" alt="">');
    writeFileSync(join(build, 'pic.png'), PNG);
    const url = `${synth.previewBaseUrl}latest/`;

    // bob, signed in in his own browser: alice's preview is the 404 of an id nobody has — no sign-in, no callback
    const bobContext = await newContext();
    const bob = await bobContext.newPage();
    await cloud.signIn(bob, 'bob');
    const bobRequests = recordRequests(bobContext);
    const hers = await bob.goto(url);
    expect(hers?.status()).toBe(404);
    await expect(bob.getByText(NO_SUCH_PREVIEW)).toBeVisible();
    const hersText = await bob.locator('body').innerText();
    const nobodys = await bob.goto(`${cloud.previewOrigin(NOBODYS_ID)}/preview/latest/`);
    expect(nobodys?.status()).toBe(404);
    expect(await bob.locator('body').innerText()).toBe(hersText);
    expect(signIns(bobRequests.all(), cloud)).toEqual([]);
    expect(bobRequests.all().filter((r) => new URL(r.url).pathname === PREVIEW_CALLBACK_PATH)).toEqual([]);

    // a browser that is signed out: the preview → the sign-in screen (its return is the hand-off) → alice signs in →
    // back through the hand-off → the build
    const requests = recordRequests(context);
    await page.goto(url);
    await expectSignInScreen(page, cloud);
    expect(new URL(page.url()).searchParams.get('return')).toMatch(/^\/_\/preview-handoff\?/);
    await cloud.completeSignIn(page, 'alice');
    await expect(page.locator('h1')).toHaveText('A seeded build ✨', SLOW);
    expect(page.url()).toBe(url);
    expectInOrder(hops(requests.all(), { frame: 'main', page }), [
      url,
      `${cloud.origin}${PREVIEW_HANDOFF_PATH}`,
      `${cloud.origin}/_/signin`,
      `${cloud.origin}${PREVIEW_HANDOFF_PATH}`,
      `${new URL(url).origin}${PREVIEW_CALLBACK_PATH}`,
      url,
    ]);
    expect(await fetchStatus(page, './pic.png')).toBe(200);

    // Sign out everywhere in another browser: this browser's preview stops at its next request
    const other = await newContext();
    const dash = await other.newPage();
    await cloud.signIn(dash, 'alice');
    const sessions = dash.getByRole('region', { name: 'Sessions' });
    await sessions.getByRole('button', { name: 'Sign out everywhere' }).click();
    await dash.getByRole('dialog', { name: 'Sign out everywhere?' }).getByRole('button', { name: 'Sign out everywhere' }).click();
    await dash.waitForURL((u) => !u.pathname.startsWith('/alice/'));
    expect(await fetchStatus(page, './pic.png')).toBe(401);
    await dropDoneMarker(context);
    await page.reload();
    await expectSignInScreen(page, cloud);
  });

  test('Rotate link…: the old address stops working at once, the Preview panel shows the build on the new one', async ({ page, context, newContext, cloud }) => {
    test.setTimeout(300_000);
    const alice = await cloud.api('alice');
    const synth = await project(alice, 'synth');
    const dir = cloud.projectDir(await userIdOf(alice), 'synth');
    const oldId = previewIdOf(synth.previewBaseUrl);
    const oldOrigin = cloud.previewOrigin(oldId);
    await cloud.signIn(page, 'alice');
    await openUi(page, cloud, 'synth');
    const agent = await connectAgent(page, cloud, dir);
    try {
      await compile(page, agent);
      await showPanel(page, 'preview');
      await expect(page.frameLocator(FRAME).locator('h1')).toHaveText(HEADING, SLOW);
      const oldCookie = await accessCookie(context, oldOrigin);

      // the dashboard (another tab): Preview link of synth → Rotate link… → Rotate
      const dash = await context.newPage();
      await dash.goto(`${cloud.origin}/alice/`);
      await dash.getByRole('button', { name: 'Preview link of synth' }).click();
      const dialog = dash.getByRole('dialog', { name: 'Preview link of synth' });
      await expect(dialog.getByRole('textbox', { name: 'Preview link' })).toHaveValue(synth.previewBaseUrl);
      await dialog.getByRole('button', { name: 'Rotate link…' }).click();
      await dash.getByRole('dialog', { name: 'Rotate the preview link?' }).getByRole('button', { name: 'Rotate' }).click();
      await expect(dialog.getByRole('textbox', { name: 'Preview link' })).not.toHaveValue(synth.previewBaseUrl);
      const rotated = ((await alice.me()).projects as { slug: string; previewBaseUrl: string }[]).find((p) => p.slug === 'synth')!.previewBaseUrl;
      const newOrigin = cloud.previewOrigin(previewIdOf(rotated));
      expect(newOrigin).not.toBe(oldOrigin);

      // the old address, open tabs included: the frame's cookie no longer passes (401, and it is cleared) …
      const old = await cloud.request({ host: cloud.previewHost(oldId), path: '/preview/latest/pic.png', cookie: oldCookie, headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'image' } });
      expect(old.status).toBe(401);
      const cleared = (old.headers['set-cookie'] ?? []).filter((c) => c.startsWith(`${PREVIEW_COOKIE_DEV}=`));
      expect(cleared, JSON.stringify(old.headers['set-cookie'])).toEqual([expect.stringMatching(/;\s*Max-Age=0(;|$)/i)]);
      // … and alice herself, signed in in another browser, gets the 404 at the hand-off
      const elsewhere = await newContext();
      const tab = await elsewhere.newPage();
      await cloud.signIn(tab, 'alice');
      const res = await tab.goto(`${synth.previewBaseUrl}latest/`);
      expect(res?.status()).toBe(404);
      await expect(tab.getByText(NO_SUCH_PREVIEW)).toBeVisible();

      // the project server restarted with the new address: the Preview panel shows the build there
      await expect.poll(async () => new URL((await page.locator(FRAME).getAttribute('src')) ?? 'about:blank').origin, SLOW).toBe(newOrigin);
      await expect(page.frameLocator(FRAME).locator('h1')).toHaveText(HEADING, SLOW);
      // and the new address opens in a new tab of this browser without a sign-in
      const [fresh] = await Promise.all([context.waitForEvent('page'), page.locator('[data-tour="preview"]').getByRole('button', { name: 'Open in a new tab' }).click()]);
      await expect(fresh.locator('h1')).toHaveText(HEADING, SLOW);
      expect(new URL(fresh.url()).origin).toBe(newOrigin);
    } finally {
      await agent.stop();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// the cross-site setup: a separate preview domain (hlgpv.localhost), GitHub sign-in
// ---------------------------------------------------------------------------------------------------------

test.describe('previews on a separate site (GitHub sign-in)', () => {
  test('the Preview panel and a new tab show the build, each through a silent hand-off of its own', async ({ page, context, cloud }) => {
    test.setTimeout(300_000);
    const alice = await cloud.api('alice');
    const synth = await project(alice, 'synth');
    const previewOrigin = cloud.previewOrigin(previewIdOf(synth.previewBaseUrl));
    expect(new URL(previewOrigin).hostname.endsWith('.hlgpv.localhost')).toBe(true);
    await cloud.signIn(page, 'alice');
    const requests = recordRequests(context);
    await openUi(page, cloud, 'synth');
    const frameSrcs = await recordAttributes(page, FRAME, 'src');
    const agent = await connectAgent(page, cloud, cloud.projectDir(1001, 'synth'), ['--build-extras']);
    try {
      await compile(page, agent);
      await showPanel(page, 'preview');
      const shown = page.frameLocator(FRAME);
      await expect(shown.locator('h1')).toHaveText(HEADING, SLOW);
      await expect(shown.locator('#module')).toHaveText('module ran ✨');
      await expect.poll(() => shown.locator('#pic').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(2);
      const plain = `${previewOrigin}/preview/latest/`;
      expect((await frameSrcs()).every((s) => new URL(s).origin === previewOrigin), JSON.stringify(await frameSrcs())).toBe(true);
      expect(signIns(requests.all(), cloud)).toEqual([]);

      // a new tab is another site's partition: it hands off once more, silently
      const before = requests.all().length;
      const [tab] = await Promise.all([context.waitForEvent('page'), page.locator('[data-tour="preview"]').getByRole('button', { name: 'Open in a new tab' }).click()]);
      await expect(tab.locator('h1')).toHaveText(HEADING, SLOW);
      expect(tab.url()).toBe(plain);
      // (only the new tab navigates meanwhile; Playwright knows no page for a new tab's first navigation)
      expect(hops(requests.all().slice(before), { frame: 'main' })).toEqual([plain, `${cloud.origin}${PREVIEW_HANDOFF_PATH}`, `${previewOrigin}${PREVIEW_CALLBACK_PATH}`, plain]);
      expect(signIns(requests.all(), cloud)).toEqual([]);
    } finally {
      await agent.stop();
    }
  });
});
