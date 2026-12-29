/**
 * A project in the cloud, in the browser (spec §13.6, §13.7, §13.11 "cloud-project"): a real gateway with the
 * `process` backend (e2e/cloud.ts) — workspaces and project servers are real processes, the UI and the dashboard
 * are the run's real builds.
 *
 *  - create a project from the dashboard → its UI under `/<login>/<slug>/` (every API call and WebSocket under that
 *    base path, the scripts from `/_/ui/<version>/`) with the hosted CSP; edit and save → a commit in the
 *    workspace's project folder;
 *  - layouts are kept apart per project (storage scopes `<key>@<userId>.<projectId>`);
 *  - an attachment upload through the gateway (the thumbnail from `/<login>/<slug>/api/assets/…`);
 *  - a terminal opens in `~/projects/<slug>` of the workspace;
 *  - the launcher starts the fake Claude Code (e2e/fake-agents) in a terminal and it connects;
 *  - a first visit on a phone-size window: the chat with its guide, as hosted;
 *  - a compile over MCP with the fake MCP agent (its relay in the project, as Claude Code starts it) → the build in
 *    the Preview on the project's own preview origin (`<id>.hlgpv.localhost`, another site; it opens only for its
 *    signed-in owner, through the hand-off of spec §13.7 Preview access — cloud-preview.spec.ts tests that in depth),
 *    whose sandboxed frame cannot navigate the halugraph tab, and whose fetches to the API and WebSockets to the main
 *    origin are refused.
 *
 * Every test runs the UI under the gateway's real CSP and fails on any violation: `securitypolicyviolation` events of
 * every page and frame and the console's CSP errors are collected by the `csp` fixture (none allowed).
 */
import { test as base, expect, type BrowserContext, type Page, type Response } from '@playwright/test';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseGraphYaml } from '../../src/shared';
import { BROWSER_ARGS, TUTORIAL_STORAGE_KEY, VIEW_STORAGE_KEY } from '../project';
import { CLOUD_BROWSER_ARGS, cloudFixtures, recordCspViolations, type Cloud, type CloudApiSession, type CloudFixtures, type CspViolation } from '../cloud';
import { startMcpAgent, type McpAgentStep } from '../fake-agents/mcp-agent-driver';
import { recordTexts } from '../transient';

const test = base.extend<CloudFixtures>(cloudFixtures).extend<{ csp: CspViolation[] }>({
  // Every page and frame of the test's context reports CSP violations (`recordCspViolations`); the test fails on any.
  // (The first-visit tutorial invitation is dismissed by the cloud fixtures, per user.)
  csp: [
    async ({ context }, use) => {
      const violations = await recordCspViolations(context);
      await use(violations);
      expect(violations, 'CSP violations (the UI runs under the gateway’s policy, spec §13.6)').toEqual([]);
    },
    { auto: true },
  ],
});
test.use({ launchOptions: { args: [...BROWSER_ARGS, ...CLOUD_BROWSER_ARGS] } });
// (the workspaces see the fake agent CLIs of e2e/fake-agents by default, never the machine's real ones: the launcher
// checks them as soon as a project page loads, and the launcher test starts one)
test.skip(process.platform === 'win32', 'cloud mode is Linux-only (spec §13); cloudPlatformProblem is tested on every OS');

/** A workspace start, `halugraph init` and a project server start from the sources take a while. */
const SLOW = { timeout: 60_000 };
const ALICE_ID = 1001;
/** A valid 2×2 PNG (red / green / blue / white). */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');

/** Wait until the project UI on `page` has loaded its project. */
async function uiReady(page: Page): Promise<void> {
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true, null, SLOW);
}

/** Open `/<login>/<slug>/` (the project server already runs: `alice.openProject`) → the UI page's answer. */
async function openUi(page: Page, cloud: Cloud, slug: string, login = 'alice'): Promise<Response> {
  const res = await page.goto(`${cloud.origin}/${login}/${slug}/`);
  expect(res?.status(), 'the UI page (not the starting page: the project server runs)').toBe(200);
  await uiReady(page);
  return res!;
}

/** Create a project through the gateway API and wait until its project server runs (setup, not under test). */
async function project(alice: CloudApiSession, slug: string): Promise<{ id: string; slug: string; previewBaseUrl: string }> {
  const p = await alice.createProject(slug);
  await alice.openProject(slug);
  return p;
}

async function showPanel(page: Page, id: 'agent' | 'preview' | 'problems' | 'welcome' | 'history') {
  await page.evaluate((panel) => window.__halugraph!.workbench.showPanel(panel), id);
}

/** Select nodes of a graph in the editor (setup; the Inspector then shows them). */
async function select(page: Page, graph: string, nodes: string[]) {
  await page.evaluate(
    ({ graph, nodes }) => {
      const hlg = window.__halugraph!;
      hlg.workbench.openGraph(graph);
      hlg.store.getState().setSelection({ graph, nodes, edges: [] });
    },
    { graph, nodes },
  );
}

/** Save with the toolbar button and wait for the new commit in the workspace's project folder. */
async function save(page: Page, cloud: Cloud, dir: string): Promise<string> {
  const before = cloud.git(dir, ['rev-parse', 'HEAD']);
  await page.locator('[data-tour="save-button"]').click();
  await expect.poll(() => cloud.git(dir, ['rev-parse', 'HEAD']), SLOW).not.toBe(before);
  const head = cloud.git(dir, ['rev-parse', 'HEAD']);
  await expect(page.getByText(`Saved — commit ${head.slice(0, 7)}`).first()).toBeVisible();
  return head;
}

/** Terminal helpers (spec §11): the session ids the server lists, the rendered text of one. */
async function terminalIds(page: Page): Promise<string[]> {
  return page.evaluate(() => (window.__halugraph!.store.getState().server?.terminals ?? []).map((t) => t.id));
}
const screenOf = (page: Page, id: string) => page.locator(`[data-terminal-id="${id}"] .xterm-rows`);

/** Ctrl+` → a new terminal whose shell answers (a computed marker the echoed command line cannot match). */
async function openTerminal(page: Page): Promise<string> {
  const before = await terminalIds(page);
  await showPanel(page, 'welcome');
  await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('Control+Backquote');
  await expect.poll(async () => (await terminalIds(page)).filter((id) => !before.includes(id)).length, SLOW).toBe(1);
  const id = (await terminalIds(page)).find((t) => !before.includes(t))!;
  await expect(page.locator(`[data-terminal-id="${id}"] textarea`)).toBeFocused(SLOW);
  await run(page, id, 'echo ready-$((40+2))', 'ready-42');
  return id;
}

async function run(page: Page, id: string, command: string, marker: string) {
  await page.keyboard.type(command);
  await page.keyboard.press('Enter');
  await expect(screenOf(page, id)).toContainText(marker, SLOW);
}

/** Every request and WebSocket the pages of `context` made to the main origin (paths). */
function recordTraffic(context: BrowserContext, cloud: Cloud): { requests: string[]; sockets: string[] } {
  const out = { requests: [] as string[], sockets: [] as string[] };
  context.on('request', (r) => {
    const u = new URL(r.url());
    if (u.origin === cloud.origin) out.requests.push(`${r.resourceType()} ${u.pathname}`);
  });
  context.on('page', (p) => p.on('websocket', (ws) => out.sockets.push(ws.url())));
  for (const p of context.pages()) p.on('websocket', (ws) => out.sockets.push(ws.url()));
  return out;
}

test('create a project from the dashboard; its UI under /alice/<slug>/ with the hosted CSP; edit and save', async ({ page, context, cloud }) => {
  test.setTimeout(240_000);
  const traffic = recordTraffic(context, cloud);
  await cloud.signIn(page, 'alice');
  const projects = page.getByRole('region', { name: 'Projects' });
  await expect(projects.getByText('No projects yet')).toBeVisible();
  // the operation's line on the card and the toast stand only a while: recorded in the page
  const progress = await recordTexts(page, '[data-testid="running-op"]');
  const toasts = await recordTexts(page, '[data-testid="toast"]');

  // New project → the operation runs (its progress shows on the card) → a toast with Open → the row
  await projects.getByRole('button', { name: 'New project', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New project' });
  const name = dialog.getByRole('textbox', { name: 'Project name' });
  await name.fill('My Synth');
  // not a slug: marked, and Create stays off
  await expect(name).toHaveAttribute('aria-invalid', 'true');
  await expect(dialog.getByRole('button', { name: 'Create', exact: true })).toBeDisabled();
  await name.fill('synth');
  await expect(name).toHaveAttribute('aria-invalid', 'false');
  await expect(dialog.getByText(`hlg.localhost:${cloud.port}/alice/synth/`)).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Title (optional)' }).fill('My synth ✨');
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const row = projects.locator('[data-testid="project-row"][data-slug="synth"]');
  await expect(row).toBeVisible({ timeout: 180_000 });
  await expect(row.getByText('My synth ✨')).toBeVisible();
  await expect.poll(toasts, SLOW).toContain('Created synthOpen');
  expect((await progress()).some((t) => t.startsWith('Creating synth')), (await progress()).join(' | ')).toBe(true);
  const dir = cloud.projectDir(ALICE_ID, 'synth');
  expect(existsSync(join(dir, '.hlg'))).toBe(true);
  const created = (await (await cloud.api('alice')).me()).projects.find((p: { slug: string }) => p.slug === 'synth');
  expect(created).toMatchObject({ slug: 'synth', url: `${cloud.origin}/alice/synth/` });

  // Open → the project's UI on the main origin, under its base path
  const documents: Response[] = [];
  page.on('response', (r) => {
    if (r.request().isNavigationRequest() && r.frame() === page.mainFrame() && new URL(r.url()).pathname === '/alice/synth/') documents.push(r);
  });
  await row.getByRole('link', { name: 'Open synth' }).click();
  await page.waitForURL(`${cloud.origin}/alice/synth/`);
  await uiReady(page);
  await expect(page.locator('[data-tour="menubar"]')).toBeVisible();
  const ui = documents.filter((r) => r.status() === 200).at(-1);
  expect(ui, 'the UI page answer').toBeTruthy();

  // the hosted CSP (spec §13.6): scripts only from the gateway's own UI files (+ hashes), connections to the main
  // origin, frames only from the preview domain, no framing by other sites
  const headers = await ui!.allHeaders();
  const csp = headers['content-security-policy'];
  expect(csp).toContain("default-src 'none'");
  expect(csp).toMatch(new RegExp(`script-src ${cloud.origin}/_/ui/( 'sha256-[A-Za-z0-9+/=]+')*;`));
  expect(csp).toContain(`connect-src 'self' ws://${cloud.host}`);
  expect(csp).toContain(`frame-src http://*.hlgpv.localhost:${cloud.port}`);
  expect(csp).toContain("frame-ancestors 'self'");
  expect(csp).toContain("object-src 'none'");
  expect(csp).toContain("base-uri 'none'");
  expect(headers).toMatchObject({ 'x-content-type-options': 'nosniff', 'cross-origin-opener-policy': 'same-origin', 'x-frame-options': 'SAMEORIGIN', 'cache-control': 'no-store' });
  // the page's metas: the terminal token and the storage scope <userId>.<projectId>
  expect(await page.locator('meta[name="halugraph-storage-scope"]').getAttribute('content')).toBe(`${ALICE_ID}.${created.id}`);
  await expect(page.locator('meta[name="halugraph-terminal-token"]')).toHaveAttribute('content', /^[A-Za-z0-9_-]{43}$/);
  // its scripts come from /_/ui/<version>/, never from the workspace
  const scripts = await page.evaluate(() => [...document.querySelectorAll('script[src]')].map((s) => new URL((s as HTMLScriptElement).src).pathname));
  expect(scripts.length).toBeGreaterThan(0);
  for (const s of scripts) expect(s).toMatch(/^\/_\/ui\/[^/]+\/assets\//);
  // the hosted project: ProjectInfo.hosted, the preview base on the project's own preview host
  const info = await page.evaluate(() => {
    const p = window.__halugraph!.store.getState().server!.project;
    return { hosted: (p as { hosted?: unknown }).hosted, previewBaseUrl: p.previewBaseUrl, root: p.root };
  });
  expect(info.hosted).toBeTruthy();
  expect(info.previewBaseUrl).toBe(created.previewBaseUrl);
  expect(info.previewBaseUrl).toMatch(new RegExp(`^http://[a-z2-7]{16}\\.hlgpv\\.localhost:${cloud.port}/preview/$`));
  // the Welcome page names the project
  await expect(page.locator('[data-tour="welcome"]').getByRole('heading', { name: 'My synth ✨' })).toBeVisible();
  // no first-visit tutorial invitation: the cloud fixtures dismiss it for the page's user only (`<key>@<userId>`)
  await expect(page.getByRole('region', { name: 'New to halugraph?' })).toHaveCount(0);
  expect(await page.evaluate((k) => Object.keys(localStorage).filter((key) => key.startsWith(k)), TUTORIAL_STORAGE_KEY)).toEqual([`${TUTORIAL_STORAGE_KEY}@${ALICE_ID}`]);

  // edit (the Inspector) and save → a commit in the workspace's project folder
  await select(page, 'main', ['app']);
  const action = page.locator('[data-tour="inspector"]').getByLabel('Action', { exact: true });
  await expect(action).toBeVisible();
  await action.fill('A big title that says hello from the cloud ✨');
  await save(page, cloud, dir);
  const graph = parseGraphYaml(readFileSync(join(dir, 'graphs', 'main.yml'), 'utf8'));
  expect(graph.diagnostics).toEqual([]);
  expect(graph.value!.nodes.find((n) => n.id === 'app')!.action).toBe('A big title that says hello from the cloud ✨');
  expect(cloud.git(dir, ['status', '--porcelain', '--', 'graphs'])).toBe('');
  // a reload shows the saved state (the project server has it, not only the page)
  await page.reload();
  await uiReady(page);
  await select(page, 'main', ['app']);
  await expect(page.locator('[data-tour="inspector"]').getByLabel('Action', { exact: true })).toHaveValue('A big title that says hello from the cloud ✨');

  // every API call and WebSocket of the UI went under its base path (spec §13.6 item 1), none to the origin's root
  const api = traffic.requests.filter((r) => /\/api\//.test(r));
  expect(api.length).toBeGreaterThan(0);
  expect(api.filter((r) => !/ \/alice\/synth\/api\/|^\S+ \/_\/api\//.test(r))).toEqual([]);
  expect(traffic.sockets.length).toBeGreaterThan(0);
  for (const s of traffic.sockets) expect(s).toMatch(new RegExp(`^ws://${cloud.host.replace('.', '\\.')}/alice/synth/ws(/terminal/[^/]+)?$`));
});

test('layouts are kept apart per project (storage scopes)', async ({ page, cloud }) => {
  test.setTimeout(240_000);
  const alice = await cloud.api('alice');
  const synth = await project(alice, 'synth');
  const drums = await project(alice, 'drums');
  const layoutKey = (p: { id: string }) => `halugraph.layout.v1@${ALICE_ID}.${p.id}`;
  const stored = (key: string) => page.evaluate((k) => localStorage.getItem(k), key);
  const docs = page.locator('[data-tour="docs:index"]');
  await cloud.signIn(page, 'alice');

  // synth: open the documentation (the real menu) → the layout of synth remembers it
  await openUi(page, cloud, 'synth');
  await expect(docs).toHaveCount(0);
  await page.getByRole('navigation', { name: 'Main menu' }).getByRole('button', { name: 'Help' }).click();
  await page.getByRole('menuitem', { name: 'Documentation' }).click();
  await expect(docs).toBeVisible();
  await expect.poll(() => stored(layoutKey(synth))).toContain('docs:index');
  await page.reload();
  await uiReady(page);
  await expect(docs).toBeVisible();

  // drums: the default layout, not synth's; its own key
  await openUi(page, cloud, 'drums');
  await expect(page.locator('[data-tour="welcome"]')).toBeVisible();
  await expect(docs).toHaveCount(0);
  // (a default layout is stored once it changes: bring the History panel to the front in drums)
  expect(await stored(layoutKey(drums))).toBeNull();
  await showPanel(page, 'history');
  await expect.poll(() => stored(layoutKey(drums))).toContain('history');
  expect(await stored(layoutKey(drums))).not.toContain('docs:index');
  expect(await stored(layoutKey(synth))).toContain('docs:index');

  // back in synth, its layout is still its own; and drums still its own
  await openUi(page, cloud, 'synth');
  await expect(docs).toBeVisible();
  await openUi(page, cloud, 'drums');
  await expect(page.locator('[data-tour="welcome"]')).toBeVisible();
  await expect(docs).toHaveCount(0);
  // nothing was stored under the unscoped keys (local mode's names)
  const keys = await page.evaluate(() => Object.keys(localStorage).sort());
  expect(keys).toEqual(expect.arrayContaining([layoutKey(synth), layoutKey(drums), `${TUTORIAL_STORAGE_KEY}@${ALICE_ID}`, 'halugraph.scopes.v1']));
  expect(keys).not.toContain('halugraph.layout.v1');
  expect(keys).not.toContain(TUTORIAL_STORAGE_KEY);
  const scopes = JSON.parse((await stored('halugraph.scopes.v1'))!) as unknown;
  expect(JSON.stringify(scopes)).toContain(`${ALICE_ID}.${synth.id}`);
  expect(JSON.stringify(scopes)).toContain(`${ALICE_ID}.${drums.id}`);
});

test('an attachment upload through the gateway: the picker → the thumbnail from the project’s API → saved into the project', async ({ page, cloud }) => {
  test.setTimeout(240_000);
  const alice = await cloud.api('alice');
  await project(alice, 'synth');
  const dir = cloud.projectDir(ALICE_ID, 'synth');
  await cloud.signIn(page, 'alice');
  await openUi(page, cloud, 'synth');
  await select(page, 'main', ['app']);
  const section = page.locator('[data-tour="inspector"]').getByTestId('attachments-section');
  await section.getByTestId('attachment-input').setInputFiles({ name: 'layout sketch.png', mimeType: 'image/png', buffer: PNG });
  const row = section.locator('[data-testid="attachment-row"][data-name="layout sketch.png"]');
  await expect(row).toBeVisible(SLOW);
  // the thumbnail is served by the project server through the gateway, under the page's base path
  const img = row.getByTestId('attachment-thumb').locator('img');
  await expect(img).toHaveAttribute('src', /^\/alice\/synth\/api\/assets\/[0-9a-f]{16}-layout-sketch\.png/);
  await expect.poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth), SLOW).toBe(2);
  const src = await img.getAttribute('src');
  // the gateway's asset policy: a raster image stays an image, with a CSP that runs nothing
  const asset = await page.evaluate(async (u) => {
    const r = await fetch(u!);
    return { status: r.status, type: r.headers.get('content-type'), csp: r.headers.get('content-security-policy'), bytes: (await r.arrayBuffer()).byteLength };
  }, src);
  expect(asset).toMatchObject({ status: 200, type: 'image/png', bytes: PNG.length });
  expect(asset.csp).toContain("default-src 'none'");

  await save(page, cloud, dir);
  const app = parseGraphYaml(readFileSync(join(dir, 'graphs', 'main.yml'), 'utf8')).value!.nodes.find((n) => n.id === 'app')!;
  expect(app.attachments).toEqual([{ file: expect.stringMatching(/^assets\/[0-9a-f]{16}-layout-sketch\.png$/), name: 'layout sketch.png', role: 'reference', mime: 'image/png' }]);
  const file = app.attachments![0].file;
  expect(readFileSync(join(dir, file))).toEqual(PNG);
  expect(cloud.git(dir, ['ls-files', 'assets']).split('\n')).toContain(file);
});

test('a terminal opens in ~/projects/<slug> of the workspace', async ({ page, cloud }) => {
  test.setTimeout(240_000);
  const alice = await cloud.api('alice');
  await project(alice, 'synth');
  await cloud.signIn(page, 'alice');
  await openUi(page, cloud, 'synth');
  const id = await openTerminal(page);
  // pwd prints …/projects/synth: the project's folder in the workspace's home
  await run(page, id, `pwd | sed 's|.*/projects/|where=projects/|'`, 'where=projects/synth');
  await run(page, id, 'echo "pwd=[$PWD]"', `pwd=[${cloud.projectDir(ALICE_ID, 'synth')}]`);
  await run(page, id, 'echo "home=[$HOME]"', `home=[${cloud.homeOf(ALICE_ID)}]`);
  // inside the workspace, the agent tools reach the project server directly (never the gateway)
  await run(page, id, 'echo "url=[$HALUGRAPH_URL]"', 'url=[http://127.0.0.1:');
  await expect(page.getByTestId('terminal-state')).toHaveText('Running');
});

test.describe('the first-visit tutorial invitation', () => {
  test.use({ tutorialInvitation: true });
  test('is per user: alice’s “Not now” is kept for her, bob at the same browser is invited', async ({ page, cloud }) => {
    test.setTimeout(240_000);
    const invitation = page.getByRole('region', { name: 'New to halugraph?' });
    const tutorialKeys = () => page.evaluate((k) => Object.fromEntries(Object.entries(localStorage).filter(([key]) => key.startsWith(k))), TUTORIAL_STORAGE_KEY);
    await project(await cloud.api('alice'), 'synth');
    await project(await cloud.api('bob'), 'drums');

    await cloud.signIn(page, 'alice');
    await openUi(page, cloud, 'synth');
    await expect(invitation).toBeVisible(SLOW);
    await invitation.getByRole('button', { name: 'Not now' }).click();
    await expect(invitation).toBeHidden();
    expect(Object.keys(await tutorialKeys())).toEqual([`${TUTORIAL_STORAGE_KEY}@${ALICE_ID}`]);
    await page.reload();
    await uiReady(page);
    await expect(page.locator('[data-tour="welcome"]')).toBeVisible();
    await expect(invitation).toHaveCount(0);

    // bob signs in at the same browser (alice's session ends): his first visit, his own key
    await cloud.signIn(page, 'bob');
    await openUi(page, cloud, 'drums', 'bob');
    await expect(invitation).toBeVisible(SLOW);
    expect(Object.keys(await tutorialKeys())).toEqual([`${TUTORIAL_STORAGE_KEY}@${ALICE_ID}`]);
  });
});

test.describe('the first visit of a new project (spec §7.8, the guide in the chat)', () => {
  test.use({ tutorialInvitation: true, startView: null });
  test('alice, on a phone-size window: the chat with its guide, the launcher in it, her message to the agent she starts; the view is hers', async ({ page, cloud }) => {
    test.setTimeout(240_000);
    await page.setViewportSize({ width: 390, height: 844 });
    await project(await cloud.api('alice'), 'synth');
    await cloud.signIn(page, 'alice');
    await openUi(page, cloud, 'synth');
    const card = page.getByTestId('guide-card');
    await expect(card).toHaveAttribute('data-step', 'chat-say', SLOW);
    await expect(page.locator('[data-tour="menubar"]')).toHaveCount(0);
    await page.getByRole('textbox', { name: 'Message to the agent' }).fill('A drum machine');
    await page.keyboard.press('Enter');
    await expect(card).toHaveAttribute('data-step', 'chat-connect');
    await expect(card.getByRole('radio', { name: /Claude Code/ })).toHaveAttribute('data-status', 'ready', SLOW);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await card.getByRole('button', { name: 'Start Claude Code' }).click();
    await expect(card).toHaveAttribute('data-step', 'chat-talk', SLOW);
    const keys = await page.evaluate((k) => Object.keys(localStorage).filter((key) => key.startsWith(k)), VIEW_STORAGE_KEY);
    expect(keys).toEqual([`${VIEW_STORAGE_KEY}@${ALICE_ID}`]);
    await page.reload();
    await expect(card).toHaveAttribute('data-step', 'chat-talk', SLOW);
  });
});

test.describe('the agent launcher', () => {
  test('the launcher starts Claude Code in a terminal tab and the Agent panel turns connected', async ({ page, cloud }) => {
    test.setTimeout(240_000);
    const alice = await cloud.api('alice');
    await project(alice, 'synth');
    const dir = cloud.projectDir(ALICE_ID, 'synth');
    await cloud.signIn(page, 'alice');
    await openUi(page, cloud, 'synth');

    // never a real agent: the workspace's shell finds the fake first (AGENTS.md "Terminals are code execution")
    const check = await openTerminal(page);
    await run(page, check, 'echo "found=[$(command -v claude)]"', `found=[${join(cloud.world, 'fake agents', 'claude')}]`);

    await showPanel(page, 'agent');
    const launcher = page.locator('[data-tour="agent"]').getByTestId('agent-launcher');
    const claude = launcher.getByRole('radio', { name: /Claude Code/ });
    await expect(claude).toHaveAttribute('data-status', 'ready', SLOW);
    await expect(claude).toContainText('Ready · 2.1.285');
    await launcher.getByRole('button', { name: 'Start Claude Code' }).click();
    // a terminal of kind "agent" runs it in the project folder; the fake says hello through the real client
    await expect
      .poll(() => page.evaluate(() => (window.__halugraph!.store.getState().server?.terminals ?? []).filter((t) => t.kind === 'agent' && t.agent === 'claude').length), SLOW)
      .toBe(1);
    const agentTerminal = await page.evaluate(() => window.__halugraph!.store.getState().server!.terminals!.find((t) => t.kind === 'agent')!.id);
    await expect(screenOf(page, agentTerminal)).toContainText('fake claude: started with: Read AGENTS.md and strictly follow it.', SLOW);
    await expect.poll(() => cloud.fakeAgentLaunches(), SLOW).toEqual([{ agent: 'claude', args: ['Read AGENTS.md and strictly follow it.'], cwd: dir }]);
    await expect(page.getByTestId('status-agent')).toContainText('Fake Claude Code', SLOW);
    await showPanel(page, 'agent');
    await expect(page.locator('[data-tour="agent"]').getByTestId('agent-presence')).toContainText('Fake Claude Code is ready', SLOW);
    await expect(page.getByTestId('status-start-agent')).toHaveCount(0);
  });

  test.describe('with no fake CLI', () => {
    test.use({ cloudOptions: { fakeAgents: { claude: false, codex: false, opencode: false } } });
    test('the workspace never sees the machine’s own claude / codex / opencode: all three are missing', async ({ page, cloud }) => {
      test.setTimeout(240_000);
      await project(await cloud.api('alice'), 'synth');
      await cloud.signIn(page, 'alice');
      await openUi(page, cloud, 'synth');
      await showPanel(page, 'agent');
      // the project server looks for agent CLIs only in the fakes' folder (HALUGRAPH_AGENT_PATH, passed on by the
      // process backend), never along the machine's PATH — where this machine may well have real ones
      const launcher = page.locator('[data-tour="agent"]').getByTestId('agent-launcher');
      await expect(launcher.getByRole('radio', { name: /Claude Code/ })).toHaveAttribute('data-status', 'missing', SLOW);
      await expect(launcher.getByRole('radio', { name: /Codex/ })).toHaveAttribute('data-status', 'missing');
      // (OpenCode) a real `opencode` without a sign-in would talk to OpenCode Zen: it must never be found here
      await expect(launcher.getByRole('radio', { name: /OpenCode/ })).toHaveAttribute('data-status', 'missing');
      const available = await page.evaluate(async () => {
        const token = document.querySelector('meta[name="halugraph-terminal-token"]')!.getAttribute('content')!;
        const r = await fetch('api/agents/available?refresh=1', { headers: { 'x-halugraph-terminal-token': token } });
        return { status: r.status, agents: ((await r.json()) as { agents: { id: string; found: boolean; path?: string }[] }).agents };
      });
      expect(available.status).toBe(200);
      expect(available.agents.map((a) => ({ id: a.id, found: a.found, path: a.path }))).toEqual([
        { id: 'claude', found: false, path: undefined },
        { id: 'codex', found: false, path: undefined },
        { id: 'opencode', found: false, path: undefined },
      ]);
      expect(cloud.fakeAgentLaunches()).toEqual([]);
    });
  });
});

const AGENT_NAME = 'Fake MCP agent ✨';
const isCalled = (tool: string) => (s: McpAgentStep) => s.step === 'called' && s.tool === tool;

test('a compile over MCP; the build in the Preview on the project’s own origin, which cannot navigate the tab nor reach the API', async ({ page, context, cloud }) => {
  test.setTimeout(240_000);
  const alice = await cloud.api('alice');
  const synth = await project(alice, 'synth');
  const dir = cloud.projectDir(ALICE_ID, 'synth');
  const previewOrigin = new URL(synth.previewBaseUrl).origin;
  const previewId = new URL(synth.previewBaseUrl).hostname.split('.')[0];
  expect(previewOrigin).toBe(cloud.previewOrigin(previewId));
  await cloud.signIn(page, 'alice');
  await openUi(page, cloud, 'synth');

  // the fake agent starts the project's relay (`node tools/cmd/halugraph-mcp.mjs`, as Claude Code does) in the
  // workspace's project folder; it talks to the project server inside the workspace, never through the gateway
  const agent = startMcpAgent({ root: dir, world: cloud.world, args: ['--name', AGENT_NAME], label: `cloud-project.spec.ts › ${test.info().title}` });
  try {
    await agent.waitFor(isCalled('hello'), { timeoutMs: 30_000 });
    await showPanel(page, 'agent');
    const presence = page.locator('[data-tour="agent"]').getByTestId('agent-presence');
    await expect(presence).toContainText(AGENT_NAME, SLOW);
    await expect(presence).toHaveAttribute('data-transport', 'mcp');

    // F5 → the compile event reaches the agent → it builds → compile_done → the Preview shows the build
    await showPanel(page, 'welcome');
    await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } });
    await page.keyboard.press('F5');
    const done = await agent.waitFor(isCalled('compile_done'), { timeoutMs: 60_000, what: 'compile_done' });
    expect(done.isError).toBe(false);
    const id = (done.arguments as { id: string }).id;
    await expect(page.getByText(`Build ${id} ready — built over MCP`).first()).toBeVisible(SLOW);
    await showPanel(page, 'preview');
    const iframe = page.locator('[data-tour="preview"] iframe[title="App preview"]');
    await expect(page.frameLocator('[data-tour="preview"] iframe[title="App preview"]').locator('h1')).toHaveText('Hello over MCP ✨', SLOW);
    // the preview's own origin: <id>.hlgpv.localhost — another site than the UI's; the frame's src is the plain URL
    // (the hand-off that opened it for alice ran inside the frame: spec §13.7 Preview access)
    const src = new URL((await iframe.getAttribute('src'))!, page.url());
    expect(src.origin).toBe(previewOrigin);
    expect(src.pathname).toMatch(/^\/preview\//);
    expect(src.search).toBe('');
    const frame = page.frames().find((f) => f.url().startsWith(`${previewOrigin}/preview/`));
    expect(frame, 'the preview frame').toBeTruthy();
    expect(await frame!.evaluate(() => location.origin)).toBe(previewOrigin);
    // the hosted sandbox (spec §13.6 item 4): scripts, same origin, forms, popups … but no top navigation
    const sandbox = (await iframe.getAttribute('sandbox')) ?? '';
    expect(sandbox.split(/\s+/)).toEqual(expect.arrayContaining(['allow-scripts', 'allow-same-origin', 'allow-forms', 'allow-popups']));
    expect(sandbox).not.toMatch(/allow-top-navigation/);

    // the generated app tries to take over the halugraph tab and to reach the API and the WebSocket: all refused
    const tries = await frame!.evaluate(async (main) => {
      const out: Record<string, string> = {};
      try {
        (window.top as Window).location.href = `${main}/alice/?pwned=1`;
        out.top = 'navigated';
      } catch (e) {
        out.top = `blocked: ${(e as Error).name}`;
      }
      try {
        const r = await fetch(`${main}/alice/synth/api/project?from=preview`, { credentials: 'include' });
        out.read = `read ${r.status}`;
      } catch {
        out.read = 'blocked';
      }
      try {
        const r = await fetch(`${main}/alice/synth/api/agent/notify?from=preview`, { method: 'POST', mode: 'no-cors', credentials: 'include', body: JSON.stringify({ message: 'pwned (no-cors)' }) });
        out.write = r.type;
      } catch {
        out.write = 'blocked';
      }
      out.ws = await new Promise<string>((resolve) => {
        const ws = new WebSocket(`${main.replace(/^http/, 'ws')}/alice/synth/ws`);
        ws.onopen = () => resolve('open');
        ws.onerror = () => resolve('error');
        ws.onclose = () => resolve('closed');
        setTimeout(() => resolve('timeout'), 10_000);
      });
      return out;
    }, cloud.origin);
    expect(tries.top).toBe('blocked: SecurityError');
    expect(tries.read).toBe('blocked');
    expect(tries.ws).not.toBe('open');
    expect(page.url()).toBe(`${cloud.origin}/alice/synth/`);
    await expect(page.locator('[data-tour="menubar"]')).toBeVisible();

    // what the gateway itself answered to the preview origin (the browser hides refused answers from the frame):
    // the same build opened on its own, with the DevTools protocol reading the status lines (a top-level tab of another
    // site is a cookie partition of its own: it hands off once more, silently — alice is signed in)
    const direct = await context.newPage();
    const cdp = await context.newCDPSession(direct);
    await cdp.send('Network.enable');
    const sent = new Map<string, string>();
    const statuses = new Map<string, number>();
    cdp.on('Network.requestWillBeSent', (e) => {
      if (e.request.url.includes('from=preview')) sent.set(e.requestId, `${e.request.method} ${new URL(e.request.url).pathname}`);
    });
    cdp.on('Network.responseReceivedExtraInfo', (e) => statuses.set(e.requestId, e.statusCode));
    const wsErrors: string[] = [];
    direct.on('console', (m) => {
      if (/WebSocket/.test(m.text())) wsErrors.push(m.text());
    });
    await direct.goto(`${synth.previewBaseUrl}${id}/`);
    await expect(direct.locator('h1')).toHaveText('Hello over MCP ✨');
    const again = await direct.evaluate(async (main) => {
      const out: Record<string, string> = {};
      try {
        out.read = `read ${(await fetch(`${main}/alice/synth/api/project?from=preview`, { credentials: 'include' })).status}`;
      } catch {
        out.read = 'blocked';
      }
      try {
        out.write = (await fetch(`${main}/alice/synth/api/agent/notify?from=preview`, { method: 'POST', mode: 'no-cors', credentials: 'include', body: '{"message":"pwned"}' })).type;
      } catch {
        out.write = 'blocked';
      }
      out.ws = await new Promise<string>((resolve) => {
        const ws = new WebSocket(`${main.replace(/^http/, 'ws')}/alice/synth/ws?from=preview`);
        ws.onopen = () => resolve('open');
        ws.onerror = () => resolve('error');
        setTimeout(() => resolve('timeout'), 10_000);
      });
      return out;
    }, cloud.origin);
    expect(again).toMatchObject({ read: 'blocked', ws: 'error' });
    const answered = () => [...sent].filter(([rid]) => statuses.has(rid)).map(([rid, what]) => `${what} ${statuses.get(rid)}`).sort();
    await expect.poll(answered).toEqual([
      expect.stringMatching(/^GET \/alice\/synth\/api\/project 40[13]$/),
      expect.stringMatching(/^POST \/alice\/synth\/api\/agent\/notify 40[13]$/),
    ]);
    await expect.poll(() => wsErrors.join('\n')).toMatch(/Unexpected response code: 40[13]/);
    await direct.close();
    // even with the session cookie (a same-site preview domain would send it), the gateway refuses the preview origin
    const replay = await cloud.request({ path: '/alice/synth/api/project', cookie: alice.cookie, headers: { origin: previewOrigin, 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' } });
    expect(replay.status).toBe(403);
    expect(replay.headers['access-control-allow-origin']).toBeUndefined();
    // nothing happened: no notification from the preview
    const state = (await alice.get('/alice/synth/api/state')).json() as { notifications: { message: string }[] };
    expect(state.notifications.map((n) => n.message).filter((m) => m.includes('pwned'))).toEqual([]);
  } finally {
    await agent.stop();
  }
});
