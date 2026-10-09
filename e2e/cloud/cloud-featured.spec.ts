/**
 * Featured works in the browser (spec §13.16, §13.11 "e2e"): a real gateway with the `process` backend; the publish
 * domain's apex `http://hlgpub.localhost:<port>/` (`cloud.apexOrigin()`) is the Featured page while works are pinned.
 *
 *  - Nothing pinned: the apex (and `www.`) redirects to halugraph.
 *  - The admin pins bob's work from **Published sites** → the apex's hero runs it (its frame shows the build); bob's
 *    dashboard row and his project page's Publish dialog say **Featured at hlgpub.localhost**.
 *  - bob's second work has no `og:image` → a text card; the first shows its picture from `/_/featured/<32 hex>.png`
 *    (decoded: `naturalWidth > 0`); the admin's Featured works card shows its thumbnail.
 *  - bob republishes the first with another picture → it leaves the apex, his row says **Awaiting review at
 *    hlgpub.localhost**; the admin page, refreshing on its own (no reload), shows the NEW build's picture next to
 *    **Approve** (the thumbnail's address names the build: a browser would keep the old picture for the same address);
 *    **Approve** (sending `{approve: true, build}`) brings it back, audited `approved build …`. bob renames himself →
 *    "Artist profile changed since approved" with **Approve** on the shown pin, which approves the same build again
 *    and clears it (lead decision D1).
 *  - **Make hero**, **Move down**, **Move to…** (each sending only `{at}`) reorder the page; **Unpin** then **Undo**
 *    puts a work back at its place; the last unpin → the apex redirects again.
 *  - carol unpublishes from her project page (the confirmation names the Featured page) → unpinned, audited
 *    `featured-unpin … unpublished`, and publishing again does not bring it back; dave turns on **Don't feature my
 *    works** (confirmed) → unpinned, and the admin's **Pin** for his work is disabled with the refusal as its tooltip.
 *
 * Users alice (admin), bob, carol and dave publish at most 3 times each (the `publish` bucket: 3, then one per 6
 * minutes). Builds are written into the homes (`seedBuild`, no agent). Every page runs under the gateway's real CSP
 * and fails the test on a violation (`preview-steps.ts`'s `csp` fixture).
 */
import { expect, type Locator, type Page } from '@playwright/test';
import type { AdminFeatured, AuditEntry } from '../../src/shared/cloudApi';
import { FEATURED_REFUSAL_TEXT, FEATURED_TEXT, featuredLabel, featuredWaitingLabel } from '../../src/shared/featured';
import { BROWSER_ARGS } from '../project';
import { CLOUD_BROWSER_ARGS, PUBLISH_DOMAIN, type Cloud, type CloudApiSession } from '../cloud';
import { SLOW, openUi, publishVia, seedBuild, shareHtml, solidPng, test, userIdOf } from './preview-steps';

test.use({
  launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] },
  cloudOptions: {
    users: [
      { id: 1001, login: 'alice', name: 'Alice', admin: true },
      { id: 1002, login: 'bob', name: 'Bob' },
      { id: 1003, login: 'carol', name: 'Carol' },
      { id: 1004, login: 'dave', name: 'Dave' },
    ],
  },
});
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

const D = PUBLISH_DOMAIN;
const B1 = '20261009-100000';
const B2 = '20261009-110000';
const PICTURE = solidPng(1200, 630, [30, 80, 160]);
/** The second build's picture: another colour, so the admin's thumbnail shows which build it is. */
const PICTURE2 = solidPng(1200, 630, [200, 60, 40]);

/** The admin's view of the pins (node-side, not under test). */
async function featured(alice: CloudApiSession): Promise<AdminFeatured> {
  const r = await alice.get('/_/api/admin/sites');
  expect(r.status, r.text.slice(0, 200)).toBe(200);
  return r.json().featured as AdminFeatured;
}
const pinned = async (alice: CloudApiSession) => (await featured(alice)).pins.map((p) => `${p.login}/${p.slug}`);
const auditLines = async (alice: CloudApiSession): Promise<AuditEntry[]> => (await alice.get('/_/api/admin/audit')).json().entries;
/** What the apex answers `/` (node-side, no cookie): its status and, for a redirect, where to. */
const apexAnswer = async (cloud: Cloud) => {
  const r = await cloud.request({ host: cloud.apexHost(), path: '/' });
  return { status: r.status, location: r.headers.location };
};
/** The works on the open Featured page, in place order: each item's start control's address. */
const worksOn = (page: Page) => page.locator('article').evaluateAll((items) => items.map((a) => a.querySelector('a[href^="http"]')?.getAttribute('href') ?? ''));
/** A thumbnail's colour (its top-left pixel, "r,g,b"), decoded in the page. */
const pixelOf = (img: Locator) =>
  img.evaluate((i) => {
    const c = document.createElement('canvas');
    c.width = 4;
    c.height = 4;
    const x = c.getContext('2d')!;
    x.drawImage(i as HTMLImageElement, 0, 0, 4, 4);
    return [...x.getImageData(0, 0, 1, 1).data].slice(0, 3).join(',');
  });
/** The admin's Featured works card, and one pin in it. */
const featuredCard = (page: Page) => page.getByTestId('admin-featured');
const pinRow = (page: Page, login: string, slug: string): Locator => featuredCard(page).locator(`[data-testid="admin-featured-pin"][data-login="${login}"][data-slug="${slug}"]`);
const siteRow = (page: Page, login: string, slug: string): Locator => page.getByTestId('admin-sites').locator(`[data-testid="admin-site"][data-login="${login}"][data-slug="${slug}"]`);
/** A pin's button: named "<label> <login>/<slug>" (the card names the work for screen readers). */
const pinButton = (row: Locator, label: string) => row.getByRole('button', { name: new RegExp(`^${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}( |$)`) });
/** The admin page's pin buttons send only what the spec names (§13.16 UI): the request's body. */
const pinRequest = (page: Page, userId: number) => page.waitForRequest((r) => r.method() === 'POST' && new RegExp(`^/_/api/admin/users/${userId}/sites/[0-9a-f]{12}/pin$`).test(new URL(r.url()).pathname));

test('an admin pins, approves and reorders; the owner sees Featured at <d>; a text card; Unpin and Undo; the last unpin → the 302', async ({ page, context, newContext, cloud }) => {
  test.setTimeout(420_000);
  const A = cloud.apexOrigin();
  expect(A).toBe(`http://${D}:${cloud.port}`);
  const alice = await cloud.api('alice');
  const bob = await cloud.api('bob');
  const bobId = await userIdOf(bob);

  // 1. nothing pinned: the apex and www. redirect to halugraph
  expect(await apexAnswer(cloud)).toEqual({ status: 302, location: cloud.url });
  expect((await cloud.request({ host: `www.${D}:${cloud.port}`, path: '/' })).headers.location).toBe(cloud.url);
  await page.goto(`${A}/`);
  expect(page.url()).toBe(cloud.url);

  // 2. bob publishes a work with a picture; alice pins it from Published sites → the hero runs it
  await bob.createProject('synth');
  await seedBuild(cloud, bob, 'synth', B1, shareHtml({ heading: 'Neon synth ✨', title: 'Neon synth', description: 'A synth you play with the mouse.', image: 'assets/og-image.png' }), { 'assets/og-image.png': PICTURE });
  await publishVia(bob, 'synth', B1); // bob: 1
  await cloud.signIn(page, 'alice', { returnPath: '/_/admin/' });
  await page.waitForURL(`${cloud.origin}/_/admin/`);
  await expect(siteRow(page, 'bob', 'synth')).toBeVisible(SLOW);
  const sent = pinRequest(page, bobId);
  await siteRow(page, 'bob', 'synth').getByTestId('admin-site-pin').click();
  // a new pin takes the live build; the page may name the build it shows (spec §13.16: checked when given)
  expect([{}, { build: B1 }]).toContainEqual((await sent).postDataJSON());
  await expect(pinRow(page, 'bob', 'synth')).toBeVisible(SLOW);
  await expect.poll(async () => (await apexAnswer(cloud)).status).toBe(200);
  const apex = await context.newPage();
  await apex.goto(`${A}/`);
  await expect(apex.locator('h1').first()).toHaveText('Featured works');
  await expect(apex.locator('article').first().frameLocator('iframe').locator('h1')).toHaveText('Neon synth ✨', SLOW);
  expect(await worksOn(apex)).toEqual([`${cloud.siteOrigin('bob')}/synth/`]);

  // the owner's side, in bob's own browser: the dashboard row and the project page's Publish dialog
  const bobContext = await newContext();
  const bobPage = await bobContext.newPage();
  await cloud.signIn(bobPage, 'bob');
  const row = bobPage.getByRole('region', { name: 'Projects' }).locator('[data-testid="project-row"][data-slug="synth"]');
  const chip = row.getByTestId('project-site-featured');
  await expect(chip).toContainText(featuredLabel(D), SLOW);
  await expect(chip.getByRole('link').or(chip.locator('xpath=self::a'))).toHaveAttribute('href', `${A}/`);
  await openUi(bobPage, cloud, 'synth', 'bob');
  await bobPage.getByTestId('publish-button').click();
  const dialog = bobPage.getByTestId('publish-dialog');
  await expect(dialog).toHaveAttribute('data-state', 'published', SLOW);
  await expect(dialog).toContainText(featuredLabel(D));
  await expect(dialog).toContainText(FEATURED_TEXT.republish(D));
  await bobPage.keyboard.press('Escape');

  // 3. bob's second work has no og:image: a text card; the first shows its picture (reduced motion: posters only)
  await bob.createProject('drums');
  await seedBuild(cloud, bob, 'drums', B1, shareHtml({ heading: 'Drums', title: 'Drum machine', description: 'Sixteen steps and a swing control.' }));
  await publishVia(bob, 'drums', B1); // bob: 2
  await page.reload();
  await siteRow(page, 'bob', 'drums').getByTestId('admin-site-pin').click();
  await expect(pinRow(page, 'bob', 'drums')).toBeVisible(SLOW);
  await apex.emulateMedia({ reducedMotion: 'reduce' });
  await apex.goto(`${A}/`);
  const [first, second] = [apex.locator('article').nth(0), apex.locator('article').nth(1)];
  const poster = first.locator('img');
  await expect(poster).toHaveAttribute('src', /^(?:\/|http:\/\/[^/]+\/)_\/featured\/[0-9a-f]{32}\.png$/);
  await expect.poll(() => poster.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect(second.locator('img')).toHaveCount(0);
  await expect(second).toContainText('Sixteen steps and a swing control.');
  await expect(second).toContainText('Drum machine');
  expect(await first.locator('iframe').count()).toBe(0); // reduced motion: the hero waits for a click
  // the admin's thumbnail of the first: the card-picture route
  const thumb = pinRow(page, 'bob', 'synth').locator('img');
  await expect(thumb).toHaveAttribute('src', new RegExp(`/card-picture\\?build=${B1}$`));
  await expect.poll(() => thumb.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  expect(await pixelOf(thumb)).toBe('30,80,160');
  await expect(pinRow(page, 'bob', 'drums')).toContainText('text card');

  // 4. bob republishes the first with another picture: off the apex, "Awaiting review"; Approve sends the build it shows
  //    and brings it back
  await seedBuild(cloud, bob, 'synth', B2, shareHtml({ heading: 'Neon synth II ✨', title: 'Neon synth II', image: 'assets/og-image.png' }), { 'assets/og-image.png': PICTURE2 });
  await publishVia(bob, 'synth', B2); // bob: 3
  await expect.poll(async () => (await pinned(alice)).length).toBe(2);
  expect((await featured(alice)).pins.find((p) => p.slug === 'synth')?.state).toBe('changed');
  await apex.goto(`${A}/`);
  expect(await worksOn(apex)).toEqual([`${cloud.siteOrigin('bob')}/drums/`]);
  await bobPage.goto(`${cloud.origin}/bob/`);
  await expect(bobPage.getByRole('region', { name: 'Projects' }).locator('[data-testid="project-row"][data-slug="synth"]').getByTestId('project-site-featured')).toContainText(featuredWaitingLabel(D), SLOW);
  // no reload: the admin page refreshes on its own (15 s) and shows the NEW build's picture next to Approve — the
  // thumbnail's address names the build, else the browser would keep the old picture it has (R4-1)
  await page.bringToFront();
  const approve = pinButton(pinRow(page, 'bob', 'synth'), 'Approve');
  await expect(approve).toBeVisible({ timeout: 45_000 });
  await expect(thumb).toHaveAttribute('src', new RegExp(`/card-picture\\?build=${B2}$`));
  await expect.poll(() => pixelOf(thumb), SLOW).toBe('200,60,40');
  const approval = pinRequest(page, bobId);
  await approve.click();
  expect((await approval).postDataJSON()).toEqual({ approve: true, build: B2 });
  await expect.poll(async () => (await featured(alice)).pins.find((p) => p.slug === 'synth')?.state).toBe('shown');
  await apex.goto(`${A}/`);
  expect(await worksOn(apex)).toEqual([`${cloud.siteOrigin('bob')}/synth/`, `${cloud.siteOrigin('bob')}/drums/`]);
  expect((await auditLines(alice)).find((e) => e.event === 'featured-pin' && e.target === 'bob/synth')).toMatchObject({ actor: { login: 'alice' }, result: 'ok', reason: `approved build ${B2}` });

  // 4b. (lead decision D1) bob renames himself: "Artist profile changed since approved" with Approve on the shown pin;
  //     Approve sends the same build, renews the approval (the same audit line) and clears the note
  expect((await bob.post('/_/api/artist', { artistName: 'Bob Moog' })).status).toBe(200);
  await page.reload();
  await expect(pinRow(page, 'bob', 'synth')).toContainText('Artist profile changed since approved', SLOW);
  const again = pinRequest(page, bobId);
  await pinButton(pinRow(page, 'bob', 'synth'), 'Approve').click();
  expect((await again).postDataJSON()).toEqual({ approve: true, build: B2 });
  await expect(pinRow(page, 'bob', 'synth')).not.toContainText('Artist profile changed since approved', SLOW);
  await expect(pinButton(pinRow(page, 'bob', 'synth'), 'Approve')).toHaveCount(0);
  expect((await featured(alice)).pins.find((p) => p.slug === 'synth')).toMatchObject({ state: 'shown', approvedCompile: B2 });
  expect((await auditLines(alice)).filter((e) => e.event === 'featured-pin' && e.target === 'bob/synth' && e.reason === `approved build ${B2}`)).toHaveLength(2);

  // 5. reorder with a third work (alice's own): Make hero, Move down, Move to… — each sends only {at}, never approves
  await alice.createProject('lead');
  await seedBuild(cloud, alice, 'lead', B1, shareHtml({ heading: 'Lead', title: 'Lead line' }));
  await publishVia(alice, 'lead', B1); // alice: 1
  await page.reload();
  await siteRow(page, 'alice', 'lead').getByTestId('admin-site-pin').click();
  await expect.poll(() => pinned(alice)).toEqual(['bob/synth', 'bob/drums', 'alice/lead']);
  const order = () => featuredCard(page).locator('[data-testid="admin-featured-pin"]').evaluateAll((pins) => pins.map((p) => `${p.getAttribute('data-login')}/${p.getAttribute('data-slug')}`));
  await expect.poll(order).toEqual(['bob/synth', 'bob/drums', 'alice/lead']);
  const aliceId = await userIdOf(alice);
  let move = pinRequest(page, aliceId);
  await pinButton(pinRow(page, 'alice', 'lead'), 'Make hero').click();
  expect((await move).postDataJSON()).toEqual({ at: 1 });
  await expect.poll(order).toEqual(['alice/lead', 'bob/synth', 'bob/drums']);
  move = pinRequest(page, aliceId);
  await pinButton(pinRow(page, 'alice', 'lead'), 'Move down').click();
  expect((await move).postDataJSON()).toEqual({ at: 2 });
  await expect.poll(order).toEqual(['bob/synth', 'alice/lead', 'bob/drums']);
  move = pinRequest(page, bobId);
  await pinButton(pinRow(page, 'bob', 'drums'), 'Move to…').click();
  const moveTo = page.getByRole('dialog');
  await moveTo.getByRole('spinbutton').fill('1');
  await moveTo.getByRole('button', { name: 'Move', exact: true }).click();
  expect((await move).postDataJSON()).toEqual({ at: 1 });
  await expect.poll(order).toEqual(['bob/drums', 'bob/synth', 'alice/lead']);
  await expect(pinRow(page, 'bob', 'drums').getByText('Hero', { exact: true })).toBeVisible();
  await apex.goto(`${A}/`);
  expect(await worksOn(apex)).toEqual([`${cloud.siteOrigin('bob')}/drums/`, `${cloud.siteOrigin('bob')}/synth/`, `${cloud.siteOrigin('alice')}/lead/`]);

  // 8. Unpin asks nothing; the toast's Undo puts it back at its place with the build it had approved
  const unpinned = page.waitForRequest((r) => r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/unpin'));
  await pinButton(pinRow(page, 'bob', 'synth'), 'Unpin').click();
  expect((await unpinned).postDataJSON()).toEqual({});
  await expect.poll(() => pinned(alice)).toEqual(['bob/drums', 'alice/lead']);
  const undo = pinRequest(page, bobId);
  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  expect((await undo).postDataJSON()).toEqual({ at: 2, build: B2 });
  await expect.poll(() => pinned(alice)).toEqual(['bob/drums', 'bob/synth', 'alice/lead']);
  await expect.poll(order).toEqual(['bob/drums', 'bob/synth', 'alice/lead']);

  // 9. the last unpin → the apex redirects again
  for (const [login, slug] of [['bob', 'drums'], ['bob', 'synth'], ['alice', 'lead']] as const) {
    await pinButton(pinRow(page, login, slug), 'Unpin').click();
    await expect(pinRow(page, login, slug)).toHaveCount(0, SLOW);
  }
  await expect.poll(() => pinned(alice)).toEqual([]);
  await expect.poll(() => apexAnswer(cloud)).toEqual({ status: 302, location: cloud.url });
  await apex.goto(`${A}/`);
  expect(new URL(apex.url()).origin).toBe(cloud.origin); // (signed in, halugraph's / then shows alice's dashboard)
});

test('an owner\'s unpublish and Don\'t feature my works unpin; publishing again brings nothing back; Pin is disabled with the refusal', async ({ page, newContext, cloud }) => {
  test.setTimeout(360_000);
  const alice = await cloud.api('alice');
  const carol = await cloud.api('carol');
  const dave = await cloud.api('dave');
  const [carolId, daveId] = [await userIdOf(carol), await userIdOf(dave)];

  // 6. carol's work pinned; she unpublishes it from her project page — the confirmation names the Featured page
  await carol.createProject('bass');
  await seedBuild(cloud, carol, 'bass', B1, shareHtml({ heading: 'Bass', title: 'Bass line', image: 'og.png' }), { 'og.png': PICTURE });
  await publishVia(carol, 'bass', B1); // carol: 1
  const bassId = (await carol.me()).projects.find((p: { slug: string }) => p.slug === 'bass').id as string;
  expect((await alice.post(`/_/api/admin/users/${carolId}/sites/${bassId}/pin`, {})).status).toBe(200);
  await expect.poll(async () => (await apexAnswer(cloud)).status).toBe(200);
  await cloud.signIn(page, 'carol');
  await openUi(page, cloud, 'bass', 'carol');
  await page.getByTestId('publish-button').click();
  const dialog = page.getByTestId('publish-dialog');
  await expect(dialog).toHaveAttribute('data-state', 'published', SLOW);
  await expect(dialog).toContainText(featuredLabel(D));
  await dialog.getByTestId('publish-unpublish').click();
  const confirm = page.getByRole('dialog', { name: 'Unpublish bass?' });
  await expect(confirm).toContainText(FEATURED_TEXT.unpublish(D));
  await confirm.getByRole('button', { name: 'Unpublish', exact: true }).click();
  await expect(dialog).toHaveAttribute('data-state', 'not-published', SLOW);
  await expect.poll(() => pinned(alice)).toEqual([]);
  await expect.poll(() => apexAnswer(cloud)).toEqual({ status: 302, location: cloud.url });
  expect((await auditLines(alice)).find((e) => e.event === 'featured-unpin' && e.target === 'carol/bass')).toMatchObject({ actor: { login: 'carol' }, result: 'ok', reason: 'unpublished' });
  // publishing again does not bring it back
  await publishVia(carol, 'bass', B1); // carol: 2
  expect(await pinned(alice)).toEqual([]);
  expect((await carol.me()).publish.sites.find((s: { slug: string }) => s.slug === 'bass').featured).toBeUndefined();

  // 7. dave's work pinned; he turns on "Don't feature my works" (confirmed) → unpinned; alice's Pin is disabled
  await dave.createProject('keys');
  await seedBuild(cloud, dave, 'keys', B1, shareHtml({ heading: 'Keys', title: 'Keys' }));
  await publishVia(dave, 'keys', B1); // dave: 1
  const keysId = (await dave.me()).projects.find((p: { slug: string }) => p.slug === 'keys').id as string;
  expect((await alice.post(`/_/api/admin/users/${daveId}/sites/${keysId}/pin`, {})).status).toBe(200);
  expect(await pinned(alice)).toEqual(['dave/keys']);
  const daveContext = await newContext();
  const davePage = await daveContext.newPage();
  await cloud.signIn(davePage, 'dave');
  const artist = davePage.getByRole('region', { name: 'Artist profile' });
  const optOut = artist.getByRole('switch', { name: "Don't feature my works" });
  await expect(optOut).not.toBeChecked(SLOW);
  await optOut.click();
  const ask = davePage.getByRole('dialog');
  await expect(ask).toContainText(FEATURED_TEXT.optOutConfirm(1, D));
  await ask.getByRole('button').last().click(); // the dialog's confirming action (last, after Cancel)
  await expect(optOut).toBeChecked(SLOW);
  await expect.poll(() => pinned(alice)).toEqual([]);
  expect((await auditLines(alice)).find((e) => e.event === 'featured-unpin' && e.target === 'dave/keys')).toMatchObject({ actor: { login: 'dave' }, reason: 'opted-out' });
  expect((await dave.me()).publish.artist).toMatchObject({ noFeature: true });

  const adminContext = await newContext();
  const admin = await adminContext.newPage();
  await cloud.signIn(admin, 'alice', { returnPath: '/_/admin/' });
  await admin.waitForURL(`${cloud.origin}/_/admin/`);
  const toggle = siteRow(admin, 'dave', 'keys').getByTestId('admin-site-pin');
  await expect(toggle).toBeDisabled(SLOW);
  await toggle.hover({ force: true });
  await expect(admin.getByRole('tooltip')).toHaveText(FEATURED_REFUSAL_TEXT.optedOut('dave'));
  // the API agrees
  const refused = await alice.post(`/_/api/admin/users/${daveId}/sites/${keysId}/pin`, {});
  expect([refused.status, refused.json().code]).toEqual([409, 'feature-opt-out']);
});
