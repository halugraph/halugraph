/**
 * The compile loop over MCP (M6, spec §6.5 "Tests" → e2e), in the browser, on Linux and real Windows.
 *
 * A scripted fake agent (e2e/fake-agents/mcp-agent.mjs) uses the OFFICIAL MCP client to start the project's
 * seeded relay exactly as Claude Code / Codex do — `node tools/cmd/halugraph-mcp.mjs` in the project root —
 * and talks to the real server only through it (the relay's pipe: the unix socket / named pipe, else TCP):
 *
 *  - the Agent panel, the Welcome page and the status bar show it connected **via MCP**;
 *  - F5 → the compile event reaches it through `wait_for_event` → `compile_start` / `compile_progress`
 *    (the status bar follows) → it looks at the node's reference picture (`get_attachment`: MCP image
 *    content, the uploaded bytes) → it asks the artist (`ask_user`): the dialog is answered in the UI and the
 *    answer returns to the agent → it reports a problem (`report_error`): it shows in Problems → it writes a
 *    build → `compile_done` → the Preview shows the build with the answer in it;
 *  - the server restarts mid-session (stopped and started again on the same project and port): the
 *    agent's blocked wait ends with the `shutdown` event, the relay reconnects and announces halugraph
 *    again (`tools/list_changed`), the agent greets again and waits — the UI shows it via MCP again and a
 *    message typed in the Agent panel reaches it;
 *  - the agent's stdin closes (it closes its relay) → the presence drops at once (its last MCP pipe
 *    closed: the agent quit — no 90 s §6.4 window for it);
 *  - for comparison, an agent on the command-line client shows "via the command-line client".
 */
import { createHash } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';
import { startMcpAgent, type McpAgent, type McpAgentStep } from './fake-agents/mcp-agent-driver';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');
const SLOW = { timeout: 30_000 };
/** How long a step of the fake agent may take (its MCP round trips are milliseconds; the UI is in between). */
const STEP = { timeoutMs: 30_000 };
const AGENT_NAME = 'Fake MCP agent ✨';

const agents: McpAgent[] = [];
test.afterEach(async () => {
  // before the fixture stops the server and removes the world: the agent closes its relay
  await Promise.all(agents.splice(0).map((a) => a.stop()));
});

function startAgent(hlg: HlgProject, args: string[] = []): McpAgent {
  // the label names the test should the agent or its relay outlive it (the leftover guard has their pids)
  const agent = startMcpAgent({ root: hlg.root, args: ['--name', AGENT_NAME, ...args], label: `mcp-compile-loop.spec.ts › ${test.info().title}` });
  agents.push(agent);
  return agent;
}

const isCalled = (tool: string) => (s: McpAgentStep) => s.step === 'called' && s.tool === tool;
const isEvent = (type: string) => (s: McpAgentStep) => s.step === 'event' && (s.event as { type?: string } | undefined)?.type === type;

async function showPanel(page: Page, id: 'agent' | 'preview' | 'problems') {
  await page.evaluate((panel) => window.__halugraph!.workbench.showPanel(panel), id);
}

async function ready(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

/** The Agent panel's presence card, the status bar item and the Welcome box agree: connected via MCP. */
async function expectViaMcp(page: Page) {
  await showPanel(page, 'agent');
  const presence = page.locator('[data-tour="agent"]').getByTestId('agent-presence');
  await expect(presence).toContainText(AGENT_NAME, SLOW);
  await expect(presence).toHaveAttribute('data-presence', 'waiting', SLOW);
  await expect(presence.getByTestId('agent-transport')).toHaveText(/connected via MCP/i);
  await expect(presence).toHaveAttribute('data-transport', 'mcp');
  const item = page.getByTestId('status-agent');
  await expect(item).toHaveAttribute('data-transport', 'mcp');
  await expect(item.getByTestId('status-agent-transport')).toHaveText('MCP');
  // the menu bar's agent chip: same label as before, the transport in its tooltip
  const chip = page.getByTestId('agent-chip');
  await expect(chip).toHaveAttribute('data-transport', 'mcp');
  await expect(chip).toHaveText(`${AGENT_NAME} waiting`);
}

/**
 * After the agent closed its relay, the presence drops at once: its last MCP pipe closed, so the agent
 * quit (spec §6.5) — not after §6.4's 90 s window. "At once" = the relay's socket end, the server's
 * broadcast and the page's render: well under a second; 15 s leaves room for a loaded machine without
 * ever passing on the 90 s fallback. The time it took is recorded as an annotation.
 */
async function expectPresenceDrops(page: Page, closedAt: number) {
  await showPanel(page, 'agent');
  const presence = page.locator('[data-tour="agent"]').getByTestId('agent-presence');
  await expect(presence).toHaveAttribute('data-presence', 'none', { timeout: 15_000 });
  test.info().annotations.push({ type: 'presence drop', description: `${((performance.now() - closedAt) / 1000).toFixed(1)} s after the agent closed its relay` });
  await expect(presence).toContainText('No agent connected');
  await expect(presence.getByTestId('agent-transport')).toHaveCount(0);
  await expect(page.getByTestId('status-agent')).toHaveText(/No agent/);
  await expect(page.getByTestId('status-agent')).not.toHaveAttribute('data-transport');
  await expect(page.getByTestId('agent-chip')).not.toHaveAttribute('data-transport');
}

/** Upload a reference picture and attach it to the main graph's App node (setup, not under test). */
async function attachReference(hlg: HlgProject): Promise<string> {
  const res = await fetch(new URL('api/assets?name=layout%20sketch.png', hlg.url), { method: 'PUT', headers: { 'content-type': 'image/png' }, body: PNG });
  expect(res.status, await res.clone().text()).toBeLessThan(300);
  const { file } = (await res.json()) as { file: string };
  const { graph } = (await hlg.api.get('/api/graph?name=main')) as { graph: { nodes: { id: string; attachments?: unknown[] }[] } };
  const nodes = graph.nodes.map((n) => (n.id === 'app' ? { ...n, attachments: [{ file, name: 'layout sketch', role: 'reference', mime: 'image/png', description: 'Two big knobs on top ✨' }] } : n));
  await hlg.api.put('/api/graph?name=main', { graph: { ...graph, nodes } });
  return file;
}

test('F5 → the compile runs over MCP: reference picture, a question answered in the UI, a problem in Problems, the build in the Preview; closing the agent drops its presence', async ({ page, hlg }) => {
  const file = await attachReference(hlg);
  await ready(page, hlg.url);

  // the agent connects through the project's relay and waits for work
  const agent = startAgent(hlg, [
    '--attachments',
    '--ask', 'Which colour should the title be?', '--ask-title', 'Title colour ✨', '--choice', 'Red', '--choice', 'Blue ✨',
    '--error', 'The knob has no label (reported over MCP ✨)', '--error-node', 'app',
  ]);
  const connected = await agent.waitFor((s) => s.step === 'connected', { ...STEP, what: 'the MCP handshake' });
  expect(connected.protocolVersion).toBe('2025-11-25');
  expect(String(connected.instructions ?? '')).not.toBe('');
  const tools = (await agent.waitFor((s) => s.step === 'tools')).names as string[];
  expect(tools).toEqual(expect.arrayContaining(['hello', 'wait_for_event', 'ask_user', 'report_error', 'compile_start', 'compile_progress', 'compile_done', 'get_graph', 'get_attachment']));
  await agent.waitFor(isCalled('hello'), STEP);
  await expectViaMcp(page);
  await expect(page.getByTestId('welcome-agent').getByTestId('agent-transport')).toHaveText(/connected via MCP/i);

  // F5 compiles the main graph; the event reaches the agent through wait_for_event
  await page.locator('[data-tour="welcome"]').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('F5');
  const compile = await agent.waitFor(isEvent('compile'), { ...STEP, what: 'the compile event' });
  const event = compile.event as { compileId: string; graph: string; instructions: string };
  expect(event.graph).toBe('main');
  expect(event.instructions).toContain(event.compileId);
  const id = event.compileId;

  // the reference picture reached the agent as MCP image content: the very bytes that were uploaded
  const seen = await agent.waitFor(isCalled('get_attachment'), STEP);
  expect(seen.arguments).toEqual({ file, compile_id: id });
  expect(seen.images).toEqual([{ mimeType: 'image/png', bytes: PNG.length, sha256: createHash('sha256').update(PNG).digest('hex') }]);

  // the question shows in the UI while the compile runs; the answer goes back to the agent
  await expect(page.locator('[data-tour="compile-button"]')).toHaveText(/Compiling/);
  await expect(page.locator('[data-tour="statusbar"]')).toContainText('Generating modules ✨');
  const dialog = page.getByRole('dialog', { name: 'Title colour ✨' });
  await expect(dialog).toBeVisible(SLOW);
  await expect(dialog).toContainText('Which colour should the title be?');
  await dialog.getByRole('button', { name: 'Blue ✨' }).click();
  await expect(dialog).toHaveCount(0);
  const asked = await agent.waitFor(isCalled('ask_user'), STEP);
  expect(asked.structuredContent).toMatchObject({ status: 'answered', action: 'Blue ✨' });

  // the problem it reported is in Problems
  const reported = await agent.waitFor(isCalled('report_error'), STEP);
  expect(reported.isError).toBe(false);
  await page.getByTestId('status-problems').click();
  await expect(page.locator('[data-tour="problems"]').getByRole('treeitem').filter({ hasText: 'The knob has no label (reported over MCP ✨)' })).toBeVisible(SLOW);

  // compile_done → success toast → the Preview shows the build, with the answer in it
  const done = await agent.waitFor(isCalled('compile_done'), STEP);
  expect(done.isError).toBe(false);
  await expect(page.getByText(`Build ${id} ready — built over MCP — Blue ✨`).first()).toBeVisible(SLOW);
  await expect(page.locator('[data-tour="compile-button"]')).toHaveText(/^\s*Compile\s*$/);
  await showPanel(page, 'preview');
  const frame = page.frameLocator('[data-tour="preview"] iframe[title="App preview"]');
  await expect(frame.locator('h1')).toHaveText('Hello over MCP ✨', SLOW);
  await expect(frame.locator('#answer')).toHaveText('Blue ✨');
  await expect(frame.locator('#references')).toContainText(`layout sketch: image/png, ${PNG.length} bytes`);
  // and the server's record agrees
  const { compiles } = (await hlg.api.get('/api/compiles')) as { compiles: { id: string; state: string; summary?: string }[] };
  expect(compiles.find((c) => c.id === id)).toMatchObject({ state: 'succeeded', summary: 'built over MCP — Blue ✨' });

  // the agent goes back to waiting; then it stops: its stdin closes, it closes the relay, the pipe closes
  await expect(page.getByTestId('status-agent')).toContainText(`${AGENT_NAME} waiting`, SLOW);
  const closedAt = performance.now();
  agent.closeStdin();
  expect(await agent.exited()).toBe(0);
  expect(agent.steps().at(-1)).toMatchObject({ step: 'exit', code: 0 });
  await expectPresenceDrops(page, closedAt);
});

test('the server restarts mid-session: the wait ends with shutdown, the relay reconnects (list_changed), the next wait works', async ({ page, hlg }) => {
  test.setTimeout(120_000); // two server starts
  await ready(page, hlg.url);
  const agent = startAgent(hlg);
  await agent.waitFor(isCalled('hello'), STEP);
  await expectViaMcp(page);
  const pidBefore = await page.evaluate(() => window.__halugraph!.store.getState().server!.project.pid);

  // stop the server while the agent is blocked in wait_for_event: the wait answers `shutdown`
  const from = agent.steps().length;
  await hlg.stop();
  const shutdown = await agent.waitFor(isEvent('shutdown'), { ...STEP, from, what: 'the shutdown event' });
  expect(String((shutdown.event as { instructions?: string }).instructions ?? '')).not.toBe('');

  // a new server on the same project, world, environment and port (the fixture stops it at the end)
  const restarted = await hlg.restart();
  if (!restarted.samePort) {
    // another program took the port meanwhile: the relay does not care (agent socket / pipe), the page does
    test.info().annotations.push({ type: 'restart', description: `the old port was taken; the page reloads at ${restarted.url}` });
    await ready(page, hlg.url);
  }

  // the relay found the new server, replayed the handshake and said so: the client re-listed the tools
  const changed = await agent.waitFor((s) => s.step === 'list_changed', { ...STEP, from, what: 'tools/list_changed after the restart' });
  expect(changed.tools).toEqual(expect.arrayContaining(['wait_for_event', 'hello']));
  // the page reconnected to the new server, which sees the agent waiting again — via MCP
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().server?.project.pid), SLOW).not.toBe(pidBefore);
  await expectViaMcp(page);

  // the next wait works: a message typed in the Agent panel reaches the agent, its notify comes back
  const box = page.locator('[data-tour="agent"]').getByRole('textbox', { name: 'Message to the agent' });
  await box.fill('Still there after the restart? ✨');
  await box.press('Enter');
  const message = await agent.waitFor(isEvent('message'), { ...STEP, from, what: 'the message event after the restart' });
  expect((message.event as { text: string }).text).toBe('Still there after the restart? ✨');
  await expect(page.getByText('fake MCP agent got: Still there after the restart? ✨').first()).toBeVisible(SLOW);
  // nothing failed on the way except, at most, calls made while halugraph was down
  expect(agent.steps().filter((s) => s.step === 'call-error' && s.code !== -32000)).toEqual([]);

  const closedAt = performance.now();
  agent.closeStdin();
  expect(await agent.exited()).toBe(0);
  await expectPresenceDrops(page, closedAt);
});

test('an agent on the command-line client shows "via the command-line client" (no MCP tag)', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  expect((await hlg.client(['hello', '--name', 'Fake CLI agent ✨'])).code).toBe(0);
  const waiting = hlg.client(['wait', '--timeout', '30'], { timeoutMs: 60_000 });
  try {
    await showPanel(page, 'agent');
    const presence = page.locator('[data-tour="agent"]').getByTestId('agent-presence');
    await expect(presence).toHaveAttribute('data-presence', 'waiting', SLOW);
    await expect(presence.getByTestId('agent-transport')).toHaveText('Connected via the command-line client');
    await expect(page.getByTestId('status-agent')).toHaveAttribute('data-transport', 'cli');
    await expect(page.getByTestId('status-agent-transport')).toHaveCount(0);
    await expect(page.getByTestId('agent-chip')).toHaveAttribute('data-transport', 'cli');
    // the menu bar's chip says it in its tooltip (its label stays the presence)
    await page.getByTestId('agent-chip').hover();
    const chipTip = page.getByRole('tooltip').filter({ hasText: 'Fake CLI agent ✨ is connected via the command-line client. It is waiting for work.' });
    await expect(chipTip).toBeVisible();
    // gone before the next hover (its leave transition outlived the move on real Windows: two tooltips)
    await page.mouse.move(5, 500);
    await expect(chipTip).toHaveCount(0);
    // the tooltip explains it in plain words
    await presence.getByTestId('agent-transport').hover();
    await expect(page.getByRole('tooltip').filter({ hasText: 'tools/cmd/halugraph-client' })).toBeVisible();
  } finally {
    // end the wait: a message is the next event
    await hlg.api.post('/api/agent/message', { text: 'done' }).catch(() => undefined);
    await waiting;
  }
});
