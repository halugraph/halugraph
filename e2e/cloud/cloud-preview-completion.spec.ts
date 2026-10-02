/**
 * Preview access, the completion (spec §13.7 Preview access, "The Preview frame", cross-site setup; §13.11
 * "cloud-preview"): previews on a separate site (`hlgpv.localhost`), GitHub sign-in, in a browser that does not send the
 * `Lax` session cookie on the main-site hop of a cross-site frame's redirect chain — Chromium with
 * `CookieSameSiteConsidersRedirectChain`, as other browsers and later versions may behave (Chromium 153 by default
 * sends it, and the hand-off then completes inside the frame by itself: cloud-preview.spec.ts). The frame rests on
 * the main site's hand-off page (the 401 frame page, same-origin with the UI); the Preview panel reads `id`, `h` and `r`
 * from the frame's URL, posts them to `POST /_/api/preview-handoff` once and sets the frame's `src` to the callback it
 * gets — on the preview origin, bound to the state cookie the frame's first hop left in the frame's own partition —
 * and the build shows. Every `src` the frame ever had is on the preview origin (the `allow` list applies to it), and
 * "Opening the preview…" covers the frame meanwhile (both recorded in the page, e2e/transient.ts).
 *
 * Its own file because a browser flag (`launchOptions`) can only be set per file; the shared steps are in
 * `preview-steps.ts`. (`page.route` cannot hold back that hop's cookie instead: Playwright does not route the hops of a
 * redirect chain.)
 */
import { expect } from '@playwright/test';
import { PREVIEW_CALLBACK_PATH, PREVIEW_HANDOFF_PATH } from '../../src/shared/cloudApi';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, recordRequests } from '../cloud';
import { recordAttributes, recordTexts } from '../transient';
import { FRAME, HEADING, SLOW, compile, completions, connectAgent, expectInOrder, hops, openUi, previewIdOf, project, showPanel, signIns, test } from './preview-steps';

// a browser whose SameSite rules count the redirect chain: no session on the hand-off's hop inside a cross-site frame
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS, '--enable-features=CookieSameSiteConsidersRedirectChain'] } });
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

  test('the Preview panel completes the hand-off (one POST /_/api/preview-handoff) and shows the build; the frame’s src never leaves the preview origin', async ({ page, context, cloud }) => {
    test.setTimeout(300_000);
    const alice = await cloud.api('alice');
    const synth = await project(alice, 'synth');
    const previewOrigin = cloud.previewOrigin(previewIdOf(synth.previewBaseUrl));
    await cloud.signIn(page, 'alice');
    const requests = recordRequests(context);
    await openUi(page, cloud, 'synth');
    const frameSrcs = await recordAttributes(page, FRAME, 'src');
    const panelTexts = await recordTexts(page, '[data-tour="preview"]');
    const agent = await connectAgent(page, cloud, cloud.projectDir(1001, 'synth'), ['--build-extras']);
    try {
      await compile(page, agent);
      await showPanel(page, 'preview');
      const shown = page.frameLocator(FRAME);
      await expect(shown.locator('h1')).toHaveText(HEADING, SLOW);
      await expect(shown.locator('#module')).toHaveText('module ran ✨');
      const plain = `${previewOrigin}/preview/latest/`;

      // the frame went: the plain URL → the hand-off (no session: it rested there) → the completion → the callback
      expect(completions(requests.all(), cloud)).toHaveLength(1);
      expectInOrder(hops(requests.all(), { frame: 'sub' }), [plain, `${cloud.origin}${PREVIEW_HANDOFF_PATH}`, `${previewOrigin}${PREVIEW_CALLBACK_PATH}`, plain]);
      expect(signIns(requests.all(), cloud)).toEqual([]);
      // every src the frame had: the plain URL, then the callback — both on the preview origin, never the main site
      const srcs = await frameSrcs();
      expect(srcs[0]).toBe(plain);
      expect(srcs.map((s) => `${new URL(s).origin}${new URL(s).pathname}`)).toEqual([plain, `${previewOrigin}${PREVIEW_CALLBACK_PATH}`]);
      // meanwhile the panel covered the frame
      expect((await panelTexts()).some((t) => t.includes('Opening the preview…'))).toBe(true);
      // the allow list still reached the build (src stayed on its origin)
      const frame = page.frames().find((f) => f.url() === plain)!;
      expect(await frame.evaluate(() => (document as unknown as { featurePolicy: { allowsFeature(f: string): boolean } }).featurePolicy.allowsFeature('microphone'))).toBe(true);
      // the URL shown is still the plain one
      await expect(page.getByRole('textbox', { name: 'Preview URL' })).toHaveValue(plain);

      // a top-level tab needs no completion: a top-level navigation carries the Lax session cookie
      const [tab] = await Promise.all([context.waitForEvent('page'), page.locator('[data-tour="preview"]').getByRole('button', { name: 'Open in a new tab' }).click()]);
      await expect(tab.locator('h1')).toHaveText(HEADING, SLOW);
      expect(completions(requests.all(), cloud)).toHaveLength(1);
    } finally {
      await agent.stop();
    }
  });
