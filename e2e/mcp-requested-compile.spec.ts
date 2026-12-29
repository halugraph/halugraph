/**
 * *(agent compiles)* Compiles the agent requests over **MCP** (spec §5.6 “Compiles the agent requests”, §6.2, §6.5),
 * in the browser: the scripted fake MCP agent (e2e/fake-agents/mcp-agent.mjs, the official MCP client through the
 * project's own relay) with `compileOnMessage` — a `message` → it edits the graph's YAML, `validate`,
 * `compile_request {reason}`, `notify`, Ready, and its next `wait_for_event` gets the compile event, which it builds:
 *
 *  - a typed message: the MCP text offers `compile_request`; the window shows the info toast (reason, message line),
 *    the Compiles row and the timeline card the **Agent** chip; the compile event has the id the request answered;
 *    the Preview shows the build; nothing is committed;
 *  - a project whose AGENTS.md predates compile requests (no `compile request` in it): the MCP text still offers the
 *    tool and adds the one factual sentence; the request works;
 *  - Problems › Ask agent to fix (a generated message): `compile_request` is an `isError` result with status 409 and
 *    the server's sentence; nothing is compiled, the agent tells the artist.
 *
 * The command-line path and the UI's details: agent-requested-compile.spec.ts.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test, type HlgProject } from './fixtures';
import { startMcpAgent, type McpAgent, type McpAgentStep, type StartMcpAgentOptions } from './fake-agents/mcp-agent-driver';
import { recordTexts } from './transient';

const SLOW = { timeout: 30_000 };
const STEP = { timeoutMs: 30_000 };
const AGENT_NAME = 'Fake MCP agent ✨';
const REASON = 'Made the title pink over MCP ✨';
const ASK = 'make the title pink and compile ✨';
const TOASTS = '[aria-label="Notifications"] [role="status"], [aria-label="Notifications"] [role="alert"]';
/** The sentence an MCP text adds when the project's AGENTS.md predates compile requests (spec §6.2). */
const OLD_MANUAL = "This project's AGENTS.md was written before halugraph accepted compile requests: its line about Compile (F5) predates this step.";

// Each test starts a server, a page and the fake MCP agent (a node process and the project's relay): 6–7 s on an idle
// machine, 22–49 s with 4 workers in 1.5 CPUs — too close to the default 60 s. Triple it (AGENTS.md: load-robust e2e;
// agent-requested-compile.spec.ts measured the same way, and says why the mark is static, not a callback).
test.slow(true, 'a server, a page and the fake MCP agent: 6–7 s idle, up to 49 s under load');

const agents: McpAgent[] = [];
test.afterEach(async () => {
  // before the fixture stops the server and removes the world: the agent closes its relay
  await Promise.all(agents.splice(0).map((a) => a.stop()));
});

function startAgent(hlg: HlgProject, compileOnMessage: StartMcpAgentOptions['compileOnMessage'] = { reason: REASON }): McpAgent {
  const agent = startMcpAgent({ root: hlg.root, args: ['--name', AGENT_NAME], compileOnMessage, label: `mcp-requested-compile.spec.ts › ${test.info().title}` });
  agents.push(agent);
  return agent;
}

const isCalled = (tool: string) => (s: McpAgentStep) => s.step === 'called' && s.tool === tool;
const isEvent = (type: string) => (s: McpAgentStep) => s.step === 'event' && (s.event as { type?: string } | undefined)?.type === type;

async function ready(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

async function showPanel(page: Page, id: 'agent' | 'compiles' | 'preview' | 'problems') {
  await page.evaluate((panel) => window.__halugraph!.workbench.showPanel(panel), id);
}

/** The agent is connected via MCP and waiting (the Agent panel's presence card). */
async function agentWaiting(page: Page) {
  await showPanel(page, 'agent');
  const presence = page.locator('[data-tour="agent"]').getByTestId('agent-presence');
  await expect(presence).toContainText(AGENT_NAME, SLOW);
  await expect(presence).toHaveAttribute('data-presence', 'waiting', SLOW);
  await expect(presence).toHaveAttribute('data-transport', 'mcp');
}

async function sendMessage(page: Page, text: string) {
  await showPanel(page, 'agent');
  const box = page.locator('[data-tour="agent"]').getByRole('textbox', { name: 'Message to the agent' });
  await box.fill(text);
  await box.press('Enter');
  await expect(box).toHaveValue('');
}

function infoToast(id: string, reason: string, line: string): string {
  return `The agent requested a compile of "main"${reason} — compile ${id}\nFor: “${line}”Cancel compile`;
}

/** git in the test's project (read-only questions; a runner's GIT_DIR / GIT_WORK_TREE must not redirect it). */
const git = (root: string, ...args: string[]) => {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  return execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
};

test('a typed message over MCP: the YAML edit → validate → compile_request → the info toast and the Agent chip → the compile event → the build; nothing committed', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const head = git(hlg.root, 'rev-parse', 'HEAD');
  const agent = startAgent(hlg);
  await agent.waitFor(isCalled('hello'), STEP);
  await agentWaiting(page);
  const seen = await recordTexts(page, TOASTS);

  await sendMessage(page, ASK);
  const message = await agent.waitFor(isEvent('message'), { ...STEP, what: 'the message event' });
  const text = String((message.event as { instructions?: string }).instructions);
  // the MCP dialect of step 4: the tool, never the client; the project's AGENTS.md knows requests (no extra sentence)
  expect(text).toContain('4. halugraph accepts compile requests from you.');
  expect(text).toContain('compile_request {"reason":"<what you changed, in a few words>"}');
  expect(text).not.toContain('halugraph-client');
  expect(text).not.toContain(OLD_MANUAL);
  expect((message.event as { origin?: string }).origin).toBeUndefined();

  // the agent: edit, validate, request (answered at once), notify, Ready
  const edit = await agent.waitFor((s) => s.step === 'edit', STEP);
  expect(edit).toMatchObject({ graph: 'main', description: `Edited by the fake MCP agent: ${ASK}` });
  const validated = await agent.waitFor(isCalled('validate'), STEP);
  expect(validated.arguments).toEqual({ graph: 'main' });
  const request = await agent.waitFor(isCalled('compile_request'), STEP);
  expect(request.isError).toBe(false);
  expect(request.arguments).toEqual({ reason: REASON });
  const answer = request.structuredContent as { compile: { id: string; graph: string; state: string; requestedBy: string; requestReason: string; requestMessage: string; commit: string }; instructions: string };
  const id = answer.compile.id;
  expect(answer.compile).toMatchObject({ graph: 'main', state: 'queued', requestedBy: 'agent', requestReason: REASON, requestMessage: ASK, commit: head });
  // the answer speaks MCP: wait_for_event, set_status
  expect(answer.instructions).toContain(`Compile ${id} of "main" is queued.`);
  expect(answer.instructions).toContain('wait_for_event');
  expect(answer.instructions).not.toContain('halugraph-client');
  await expect.poll(seen, SLOW).toContain(infoToast(id, REASON, ASK));
  await expect.poll(seen, SLOW).toContain(`Requested compile ${id}: ${REASON}`);

  // its next wait gets the compile event of that id — handled as every compile, to the build
  const compile = await agent.waitFor(isEvent('compile'), { ...STEP, what: 'the compile event' });
  expect(compile.event).toMatchObject({ type: 'compile', compileId: id, graph: 'main' });
  expect(agent.steps().indexOf(compile)).toBeGreaterThan(agent.steps().indexOf(request));
  const done = await agent.waitFor(isCalled('compile_done'), STEP);
  expect(done.isError).toBe(false);
  await expect.poll(seen, SLOW).toContain(`Compiled mainBuild ${id} ready — built over MCP`);

  // the chip on the Compiles row and on the timeline card
  await showPanel(page, 'compiles');
  await expect(page.locator('[data-tour="compiles"]').getByTestId(`compile-row-${id}`).getByTestId('compile-by-agent')).toHaveText('Agent');
  await showPanel(page, 'agent');
  const card = page.locator('[data-tour="agent"]').locator(`[data-testid="timeline-compile"][data-compile-id="${id}"]`);
  await expect(card).toHaveAttribute('data-state', 'succeeded', SLOW);
  await card.getByRole('button', { name: /^Show details/ }).click();
  await expect(card.getByTestId('compile-by-agent')).toBeVisible();
  await showPanel(page, 'preview');
  await expect(page.frameLocator('[data-tour="preview"] iframe[title="App preview"]').locator('#compile')).toHaveText(id, SLOW);

  // the edit is on disk and in the snapshot, not committed
  expect(readFileSync(join(hlg.root, 'graphs', 'main.yml'), 'utf8')).toContain(`description: "Edited by the fake MCP agent: ${ASK}"`);
  expect(readFileSync(join(hlg.root, 'agents', 'compiles', id, 'input', 'graphs', 'main.yml'), 'utf8')).toContain('Edited by the fake MCP agent');
  expect(git(hlg.root, 'rev-parse', 'HEAD')).toBe(head);
  expect(git(hlg.root, 'status', '--porcelain', '--', 'graphs')).toBe('M graphs/main.yml');
  expect(agent.steps().filter((s) => s.step === 'call-error')).toEqual([]);
});

test('a project whose AGENTS.md predates compile requests: the MCP text still offers compile_request, with the factual sentence; the request works', async ({ page, hlg }) => {
  const manual = join(hlg.root, 'AGENTS.md');
  const before = readFileSync(manual, 'utf8');
  expect(before).toContain('compile request');
  // an AGENTS.md written before halugraph accepted compile requests: none of its lines name them
  writeFileSync(manual, before.replace(/compile request/g, 'compile list'));
  await ready(page, hlg.url);
  const agent = startAgent(hlg);
  await agent.waitFor(isCalled('hello'), STEP);
  await agentWaiting(page);
  const seen = await recordTexts(page, TOASTS);

  await sendMessage(page, ASK);
  const message = await agent.waitFor(isEvent('message'), { ...STEP, what: 'the message event' });
  const text = String((message.event as { instructions?: string }).instructions);
  const step4 = text.split('\n').find((l) => l.startsWith('4. '));
  expect(step4).toContain('4. halugraph accepts compile requests from you.');
  expect(step4?.endsWith(` ${OLD_MANUAL}`)).toBe(true);

  const request = await agent.waitFor(isCalled('compile_request'), STEP);
  expect(request.isError).toBe(false);
  const id = (request.structuredContent as { compile: { id: string } }).compile.id;
  await expect.poll(seen, SLOW).toContain(infoToast(id, REASON, ASK));
  expect((await agent.waitFor(isEvent('compile'), { ...STEP, what: 'the compile event' })).event).toMatchObject({ compileId: id });
  await agent.waitFor(isCalled('compile_done'), STEP);
});

test('Problems › Ask agent to fix over MCP: compile_request is refused (isError, 409, the generated-message sentence); nothing compiles', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const agent = startAgent(hlg);
  await agent.waitFor(isCalled('hello'), STEP);
  await agentWaiting(page);
  await hlg.api.post('/api/diagnostics', { diagnostics: [{ severity: 'error', message: 'Colors clash on the app ✨', graph: 'main', node: 'app' }] });
  const seen = await recordTexts(page, TOASTS);

  await showPanel(page, 'problems');
  const problems = page.locator('[data-tour="problems"]');
  await expect(problems.getByRole('treeitem').filter({ hasText: 'Colors clash on the app ✨' })).toBeVisible(SLOW);
  await problems.getByRole('button', { name: 'Ask agent to fix' }).click();
  const message = await agent.waitFor(isEvent('message'), { ...STEP, what: 'the message event' });
  expect(message.event).toMatchObject({ type: 'message', origin: 'problems' });
  expect(String((message.event as { instructions?: string }).instructions)).toContain('4. halugraph generated this message (Problems › Ask agent to fix); the user did not type it, so do not request a compile');

  const request = await agent.waitFor(isCalled('compile_request'), STEP);
  expect(request.isError).toBe(true);
  expect(request.structuredContent).toEqual({
    status: 409,
    error: 'this message was generated by halugraph (Problems › Ask agent to fix), not typed by the artist',
    hint: 'When you are done, tell the artist they can press Compile (F5).',
  });
  // the agent tells the artist; no compile was requested, so the window shows no request toast
  await expect.poll(seen, SLOW).toContain('Could not request a compile: this message was generated by halugraph (Problems › Ask agent to fix), not typed by the artist — When you are done, tell the artist they can press Compile (F5).');
  expect((await seen()).some((t) => t.startsWith('The agent requested a compile'))).toBe(false);
  expect(((await hlg.api.get('/api/compiles')) as { compiles: unknown[] }).compiles).toEqual([]);
  // the agent waits again and is still fine
  await agent.waitFor((s) => s.step === 'called' && s.tool === 'set_status' && (s.arguments as { text?: string }).text === 'Ready', STEP);
  expect(agent.steps().filter((s) => s.step === 'call-error')).toEqual([]);
});
