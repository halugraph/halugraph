/**
 * The steps and checks the preview-access specs share (`cloud-preview.spec.ts`, `cloud-preview-completion.spec.ts`;
 * spec §13.7 Preview access): `test` (the cloud fixtures plus a `csp` fixture that fails the test on any CSP violation
 * of any page or frame, `recordCspViolations`), the project and compile steps through the fake MCP agent
 * (`--build-extras`: a module script, a picture and a service worker of the build's own), and the readers of what
 * `recordRequests` recorded (sign-in navigations, completions, the hops of a hand-off). Two spec files because a
 * browser flag (`launchOptions`) can only be set per file.
 *
 * Published sites (`cloud-publish.spec.ts`, *(featured)* `cloud-featured.spec.ts`; spec §13.13, §13.16) share the
 * setup steps without an agent: `seedBuild` (a succeeded compile written into the user's home: its `index.html` and any
 * other files, e.g. a link-preview picture), `shareHtml` (an `index.html` with the share tags the App node writes:
 * `og:title`, `og:description`, `og:image`), `solidPng` (a picture that decodes, of any size) and `publishVia` (publish
 * through the API and wait).
 */
import { test as base, expect, type BrowserContext, type Frame, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import zlib from 'node:zlib';
import { PREVIEW_COOKIE_DEV, PREVIEW_STATE_COOKIE_DEV } from '../../src/shared/cloudApi';
import { cloudFixtures, recordCspViolations, type Cloud, type CloudApiSession, type CloudFixtures, type CspViolation, type RecordedRequest } from '../cloud';
import { startMcpAgent, type McpAgent, type McpAgentStep } from '../fake-agents/mcp-agent-driver';

export const test = base.extend<CloudFixtures<BrowserContext>>(cloudFixtures).extend<{ csp: CspViolation[] }>({
  csp: [
    async ({ context }, use) => {
      const violations = await recordCspViolations(context);
      await use(violations);
      expect(violations, 'CSP violations (the UI runs under the gateway’s policy, spec §13.6)').toEqual([]);
    },
    { auto: true },
  ],
});

/** A workspace start, `halugraph init` and a project server start from the sources take a while. */
export const SLOW = { timeout: 60_000 };
export const AGENT_NAME = 'Fake MCP agent ✨';
export const HEADING = 'Hello over MCP ✨';
export const FRAME = '[data-tour="preview"] iframe[title="App preview"]';
export const NO_SUCH_PREVIEW = 'There is no such preview.';
/** A well-formed preview id (`PREVIEW_ID_RE`) that no project has. */
export const NOBODYS_ID = 'abcdefghijklmnop';
/** A valid 2×2 PNG (red / green / blue / white). */
export const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
/** What the gateway answers every service-worker script request on a preview host (spec §13.7 step 5). */
export const RETIRING_WORKER_LINE = 'self.registration.unregister()';

export const isCalled = (tool: string) => (s: McpAgentStep) => s.step === 'called' && s.tool === tool;
/** "<origin><path>" of a URL: where a request went, without its query. */
export const at = (url: string) => {
  const u = new URL(url);
  return `${u.origin}${u.pathname}`;
};

/** Create a project through the gateway API and wait until its project server runs (setup, not under test). */
export async function project(alice: CloudApiSession, slug: string): Promise<{ id: string; slug: string; previewBaseUrl: string }> {
  const p = await alice.createProject(slug);
  await alice.openProject(slug);
  return p;
}

/** *(auto start, spec §13.17)* The project's owner chose something else before: halugraph AI does not start by itself there. */
export async function noAutoStart(s: CloudApiSession, slug: string): Promise<void> {
  const { terminalToken } = await s.openProject(slug);
  const r = await s.post(`/${s.login}/${slug}/api/agents/auto-start`, { allowed: false }, { 'x-halugraph-terminal-token': terminalToken });
  expect([r.status, r.json()], r.text).toEqual([200, { allowed: false }]);
}

/** The preview id of a preview base URL (`http://<id>.<domain>:<port>/preview/`). */
export const previewIdOf = (previewBaseUrl: string) => new URL(previewBaseUrl).hostname.split('.')[0];

export async function uiReady(page: Page): Promise<void> {
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true, null, SLOW);
}

export async function openUi(page: Page, cloud: Cloud, slug: string, login = 'alice'): Promise<void> {
  const res = await page.goto(`${cloud.origin}/${login}/${slug}/`);
  expect(res?.status(), 'the UI page (not the starting page: the project server runs)').toBe(200);
  await uiReady(page);
}

export async function showPanel(page: Page, id: 'agent' | 'preview' | 'welcome') {
  await page.evaluate((panel) => window.__halugraph!.workbench.showPanel(panel), id);
}

/** The fake MCP agent through the project's relay (as Claude Code starts it), connected and shown in the UI. */
export async function connectAgent(page: Page, cloud: Cloud, dir: string, args: string[] = []): Promise<McpAgent> {
  const info = test.info();
  const agent = startMcpAgent({ root: dir, world: cloud.world, args: ['--name', AGENT_NAME, ...args], label: `${info.file.split(/[\\/]/).pop()} › ${info.title}` });
  try {
    await agent.waitFor(isCalled('hello'), { timeoutMs: 30_000 });
    await showPanel(page, 'agent');
    await expect(page.locator('[data-tour="agent"]').getByTestId('agent-presence')).toContainText(AGENT_NAME, SLOW);
  } catch (e) {
    await agent.stop();
    throw e;
  }
  return agent;
}

/** F5 → the agent builds → compile_done → the success toast → the compile id. */
export async function compile(page: Page, agent: McpAgent): Promise<string> {
  await showPanel(page, 'welcome');
  await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('F5');
  const done = await agent.waitFor(isCalled('compile_done'), { timeoutMs: 60_000, what: 'compile_done' });
  expect(done.isError).toBe(false);
  const id = (done.arguments as { id: string }).id;
  await expect(page.getByText(`Build ${id} ready — built over MCP`).first()).toBeVisible(SLOW);
  return id;
}

/** Navigations to the sign-in (`/_/signin`, `/_/auth/…` of the main site) among `recorded`. */
export const signIns = (recorded: RecordedRequest[], cloud: Cloud) =>
  recorded.filter((r) => r.navigation && new URL(r.url).origin === cloud.origin && (new URL(r.url).pathname === '/_/signin' || new URL(r.url).pathname.startsWith('/_/auth/'))).map((r) => r.url);

/** The Preview panel's completions of a hand-off (`POST /_/api/preview-handoff`) among `recorded`. */
export const completions = (recorded: RecordedRequest[], cloud: Cloud) => recorded.filter((r) => r.method === 'POST' && at(r.url) === `${cloud.origin}/_/api/preview-handoff`).map((r) => r.url);

/** Where the navigations of one frame kind (`main` of `page`, or every `sub` frame) went, in order ("<origin><path>"). */
export const hops = (recorded: RecordedRequest[], o: { frame: 'main' | 'sub'; page?: Page }) =>
  recorded.filter((r) => r.navigation && r.frame === o.frame && (o.page === undefined || r.page === o.page)).map((r) => at(r.url));

/** `expected` appears in `list` in this order (other entries may lie between). */
export function expectInOrder(list: string[], expected: string[]) {
  let i = 0;
  for (const item of list) if (item === expected[i]) i++;
  expect(i, `${JSON.stringify(expected)} in order within ${JSON.stringify(list, null, 1)}`).toBe(expected.length);
}

/** "name=value" of the preview access cookie `context` holds for `origin` (any partition). */
export async function accessCookie(context: BrowserContext, origin: string): Promise<string> {
  const c = (await context.cookies(origin)).find((k) => k.name === PREVIEW_COOKIE_DEV);
  if (!c) throw new Error(`no ${PREVIEW_COOKIE_DEV} cookie for ${origin}: ${JSON.stringify(await context.cookies())}`);
  return `${c.name}=${c.value}`;
}

/**
 * Drop the done marker of the last hand-off (the loop guard's, 30 s; see the header): the browser does so 30 s after
 * the callback; a test that ends a session sooner and expects the sign-in drops it now instead of waiting.
 */
export async function dropDoneMarker(context: BrowserContext): Promise<void> {
  await context.clearCookies({ name: PREVIEW_STATE_COOKIE_DEV });
}

/** The sign-in screen of the password setup is on screen in `page` (a navigation was sent there). */
export async function expectSignInScreen(page: Page, cloud: Cloud): Promise<void> {
  await page.waitForURL((u) => u.origin === cloud.origin && u.pathname === '/_/signin', SLOW);
  await expect(page.getByLabel('Login', { exact: true })).toBeVisible();
}

/** A fetch of `path` by the page or frame itself (a same-origin subresource of the build) → its status. */
export const fetchStatus = (target: Page | Frame, path: string) =>
  target.evaluate(async (p) => (await fetch(p, { cache: 'no-store' })).status, path);

/**
 * Sign out on the dashboard (`/alice/`) in a new tab of `context`; resolves once the gateway answered and the tab is on
 * the landing page (`Clear-Site-Data` applied). The tab stays open: closing it while the dashboard still navigates
 * away under `Clear-Site-Data` hung the browser on a loaded machine (the fixture closes it with the context).
 */
export async function signOutOnDashboard(context: BrowserContext, cloud: Cloud): Promise<void> {
  const dash = await context.newPage();
  await dash.goto(`${cloud.origin}/alice/`);
  const logout = dash.waitForResponse((r) => new URL(r.url()).pathname === '/_/api/logout');
  await dash.getByRole('button', { name: 'Sign out', exact: true }).click();
  expect((await logout).status()).toBeLessThan(300);
  await dash.waitForURL(cloud.url, SLOW);
}

/** The user id of a node-side session (with `auth: 'password'` an id of the password range). */
export const userIdOf = async (s: CloudApiSession): Promise<number> => (await s.me()).user.id as number;

// ---------------------------------------------------------------------------------------------------------
// published sites (spec §13.13, §13.16): builds without an agent
// ---------------------------------------------------------------------------------------------------------

/**
 * A succeeded compile `id` of `slug` written into the user's home (setup, not under test: no agent needed): its record,
 * its `index.html` (`html`) and `files` (paths inside the build, e.g. `{'assets/og-image.png': solidPng(1200, 630)}`).
 */
export async function seedBuild(cloud: Cloud, s: CloudApiSession, slug: string, id: string, html: string, files: Record<string, string | Uint8Array> = {}): Promise<void> {
  const dir = cloud.projectDir(await userIdOf(s), slug);
  mkdirSync(join(dir, 'agents', 'compiles', id), { recursive: true });
  writeFileSync(join(dir, 'agents', 'compiles', id, 'compile.json'), JSON.stringify({ id, graph: 'main', requestedAt: '2026-10-02T10:00:00.000Z', state: 'succeeded', finishedAt: '2026-10-02T10:00:01.000Z' }));
  const build = join(dir, 'agents', 'compiles', 'build', id);
  for (const [name, body] of Object.entries({ 'index.html': html, ...files })) {
    mkdirSync(dirname(join(build, name)), { recursive: true });
    writeFileSync(join(build, name), body);
  }
}

/** Publish through the API (setup) and wait for it → the site's URL. */
export async function publishVia(s: CloudApiSession, slug: string, compile = 'latest'): Promise<string> {
  const r = await s.post(`/_/api/projects/${slug}/publish`, { compile });
  expect(r.status, r.text).toBe(202);
  const op = await s.finished(`/_/api/operations/${r.json().operation.id}`);
  expect(op.state, JSON.stringify(op.error)).toBe('done');
  return op.site.url as string;
}

/**
 * A build's `index.html` with the share tags the App node writes (spec §13.16 Card data): `<title>` and `og:title`,
 * `og:description`, `og:image` (relative to the page, as the node writes it without an address); `heading` is the `<h1>`
 * the work shows.
 */
export function shareHtml(o: { heading: string; title?: string; description?: string; image?: string }): string {
  const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    ...(o.title !== undefined ? [`<title>${esc(o.title)}</title>`, `<meta property="og:title" content="${esc(o.title)}">`] : []),
    ...(o.description !== undefined ? [`<meta property="og:description" content="${esc(o.description)}">`] : []),
    ...(o.image !== undefined ? [`<meta property="og:image" content="${esc(o.image)}">`] : []),
    `</head><body><h1>${esc(o.heading)}</h1></body></html>`,
    '',
  ].join('\n');
}

/** A PNG of `width` × `height` in one colour that every browser decodes (a link-preview picture is ≥ 100 px a side). */
export function solidPng(width: number, height: number, rgb: [number, number, number] = [40, 90, 160]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set(rgb, 1 + x * 3);
  const idat = zlib.deflateSync(Buffer.concat(Array.from({ length: height }, () => row)));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}
