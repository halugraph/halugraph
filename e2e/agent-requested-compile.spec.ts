/**
 * *(agent compiles)* Compiles the agent requests (spec §5.6 “Compiles the agent requests”, §6.1, §6.2, §7.5, §7.6) in
 * the browser, with the project's python client as the agent (as compile-loop.spec.ts drives it):
 *
 *  - the artist types "make the title pink and compile" in the Agent panel; the agent's `wait` gets the message (its
 *    text offers `compile request`), it edits graphs/main.yml, runs `validate`, then `compile request --reason …`,
 *    `notify`, `status Ready` and `wait` — that wait returns the compile event of the same id, which it builds;
 *    the clean window shows ONE info toast with the reason and `For: “<the message's first line>”`, the Compiles row
 *    and the timeline card carry the **Agent** chip, the server's log line is exact, the Preview shows the build, the
 *    editor shows the agent's edit (clean), and nothing is committed (HEAD unchanged, the edit uncommitted);
 *  - **Cancel compile** in that toast cancels it: its event is withdrawn, the agent's next wait gets `cancel`;
 *  - a window with unsaved edits gets a lasting warning naming them (still there past the 6 s auto-hide, measured on
 *    the page's own clock); **Save and compile again** saves (a commit), cancels the agent's compile and compiles the
 *    graph as the artist (no chip);
 *  - refusals: no message being handled (409, "press Compile (F5)"), working on a compile (409), a message halugraph
 *    generated (Problems › Ask agent to fix, the Inspector's empty review: 409, and the message text says so),
 *    after `hello` while the agent's compile is queued (409 naming it), a graph without an App node (400, not
 *    counted), the 5th request of one message (429) — one toast per graph at any moment, one compile event;
 *  - replacing: two messages that each ask for a compile end as one build (`replaced by compile <id>`, no cancel
 *    event); F5 pressed while the agent edits is replaced by the agent's compile (`… (the agent's, with its
 *    changes)`);
 *  - a question the agent asked during its message, answered later (an `answer` event), reopens the message: the
 *    request is allowed; a question asked outside a message does not;
 *  - an older project's client (CLIENT_VERSION 0.1.0) gets the F5 text, never `compile request`;
 *  - two windows: each shows its own toast (the clean one the info toast, the one with unsaved edits the warning,
 *    which changes to "was built without your unsaved changes" when the compile ends); a reload shows nothing again;
 *    a window that was disconnected while the agent requested shows the warning after it reconnects (the resync), a
 *    clean one nothing.
 *
 * Transient texts (toasts) are recorded in the page (`recordTexts`, e2e/transient.ts), never polled; "nothing shown"
 * is checked behind a barrier (a later notification on the same WebSocket). The MCP path: mcp-requested-compile.spec.ts.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page, WebSocketRoute } from '@playwright/test';
import { expect, test, type ClientResult, type HlgProject } from './fixtures';
import { recordTexts } from './transient';

// Every test here is a journey: a real server, a real UI and 10–25 runs of the python client (each a new python
// process). 4–17 s on an idle machine, but 32–78 s with 4 workers in 1.5 CPUs (a systemd CPUQuota scope): `replacing`,
// `unsaved edits` and `the 5th request` ran past the default 60 s there, as `replacing` did once at a load average of
// ~49 on 32 cores. Triple the timeout for all of them (AGENTS.md: load-robust e2e). A static mark: the callback form
// (`test.slow(() => true, …)`) is a worker-scoped beforeAll modifier that, with fullyParallel, triples the hook's time
// slot and not the test's — the tests still timed out at 60 s with it.
test.slow(true, 'journeys of 10–25 python client runs: 4–17 s idle, up to 78 s under load');

const SLOW = { timeout: 30_000 };
const AGENT = 'Fake agent ✨';
const ASK = 'make the title pink and compile';
const REASON = 'Made the title pink ✨';
/** Every toast (spec §7.6: errors are alerts, the rest status). */
const TOASTS = '[aria-label="Notifications"] [role="status"], [aria-label="Notifications"] [role="alert"]';
/** A graph to edit in the window (setup, not under test). */
const SYNTH = `description: A tiny synth
nodes:
  - id: osc1
    type: audio/oscillator
    action: ""
    position: { x: 360, y: 120 }
    inputs:
      - name: frequency
        connection: ""
    outputs:
      - name: signal
        connection: ""
`;
/** A graph without an App node. */
const NOTES = `description: Notes only
nodes:
  - id: note
    type: comment
    action: Just notes
    position: { x: 40, y: 40 }
    inputs: []
    outputs: []
`;

// ---------------------------------------------------------------------------------------------------------------------
// the page
// ---------------------------------------------------------------------------------------------------------------------

async function ready(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

async function showPanel(page: Page, id: 'agent' | 'compiles' | 'preview' | 'problems') {
  await page.evaluate((panel) => window.__halugraph!.workbench.showPanel(panel), id);
}

/** The artist types `text` in the Agent panel and sends it (Enter). */
async function sendMessage(page: Page, text: string) {
  await showPanel(page, 'agent');
  const box = page.locator('[data-tour="agent"]').getByRole('textbox', { name: 'Message to the agent' });
  await box.fill(text);
  await box.press('Enter');
  await expect(box).toHaveValue('');
}

const toasts = (page: Page) => page.locator('[aria-label="Notifications"]').locator('[role="status"], [role="alert"]');
const toastWith = (page: Page, text: string) => toasts(page).filter({ hasText: text });

/** The info toast of a clean window, as its text reads (title, message, the action's label). */
function infoToast(id: string, graph: string, reason: string | null, line: string | null, action = true): string {
  const head = reason ? `${reason} — compile ${id}` : `Compile ${id} is queued.`;
  return `The agent requested a compile of "${graph}"${head}${line ? `\nFor: “${line}”` : ''}${action ? 'Cancel compile' : ''}`;
}

/** The warning of a window with unsaved edits (`list` as the toast names them). */
function warningToast(id: string, list: string, ended = false): string {
  const title = ended ? `Compile ${id} was built without your unsaved changes` : `Compile ${id} leaves out your unsaved changes`;
  return `${title}Compile ${id} uses the files on disk — your unsaved changes to ${list} are not in it.${ended ? 'Save and compile' : 'Save and compile again'}Keep it`;
}

/**
 * How the page showed toasts containing `text` from now on: `most` at the same moment, and `total` distinct toast
 * elements (a toast shown again after it closed counts again). A MutationObserver, like recordTexts: nothing the artist
 * could see is missed, however slow the test's polling is.
 */
let toastRecorders = 0;
async function recordToastsWith(page: Page, text: string): Promise<() => Promise<{ most: number; total: number }>> {
  const key = `__hlgToastsWith${++toastRecorders}`;
  await page.evaluate(
    ({ key, selector, text }) => {
      const seen = new WeakSet<Element>();
      const r = { most: 0, total: 0 };
      (window as unknown as Record<string, typeof r>)[key] = r;
      const note = () => {
        const now = Array.from(document.querySelectorAll(selector)).filter((el) => (el.textContent ?? '').includes(text));
        r.most = Math.max(r.most, now.length);
        for (const el of now) {
          if (seen.has(el)) continue;
          seen.add(el);
          r.total++;
        }
      };
      new MutationObserver(note).observe(document.documentElement, { subtree: true, childList: true, characterData: true });
      note();
    },
    { key, selector: TOASTS, text },
  );
  return () => page.evaluate((k) => ({ ...(window as unknown as Record<string, { most: number; total: number }>)[k] }), key);
}

/**
 * Everything this page handled before now: the agent notifies `marker` and the page shows it — the server sends on one
 * WebSocket in order, so any toast an earlier message would cause has been shown by then.
 */
async function barrier(page: Page, hlg: HlgProject, marker: string) {
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().wsConnected), SLOW).toBe(true);
  const shown = await recordTexts(page, TOASTS);
  await ok(hlg, ['notify', marker]);
  await expect.poll(shown, SLOW).toContain(marker);
}

/** Leave a unsaved edit in the window: the action of `synth`'s osc1, typed in the Inspector (applied: the tab is dirty). */
async function editSynthUnsaved(page: Page, text: string) {
  await page.evaluate(() => {
    const hlg = window.__halugraph!;
    hlg.workbench.openGraph('synth');
    hlg.store.getState().setSelection({ graph: 'synth', nodes: ['osc1'], edges: [] });
  });
  const insp = page.locator('[data-tour="inspector"]');
  await expect(insp.getByRole('heading', { name: 'osc1' })).toBeVisible();
  await insp.getByLabel('Action', { exact: true }).fill(text);
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().isDirty()), SLOW).toBe(true);
}

/** Move the pointer off the toasts (hover pauses their auto-hide). */
async function pointerAway(page: Page) {
  await page.mouse.move(5, 300);
}

// ---------------------------------------------------------------------------------------------------------------------
// the agent (the project's python client)
// ---------------------------------------------------------------------------------------------------------------------

async function ok(hlg: HlgProject, args: string[]): Promise<ClientResult> {
  const r = await hlg.client(args);
  expect(r.code, `halugraph-client ${args.join(' ')}\n${r.stderr}`).toBe(0);
  return r;
}

/** A refusal: exit 2 with the server's `{error, hint, status}` on stderr. */
async function refused(hlg: HlgProject, args: string[]): Promise<{ error: string; hint: string; status: number }> {
  const r = await hlg.client(args);
  expect(r.code, `halugraph-client ${args.join(' ')} should be refused\n${r.stdout}${r.stderr}`).toBe(2);
  return r.json;
}

function wait(hlg: HlgProject, seconds = 60): Promise<ClientResult> {
  return hlg.client(['wait', '--timeout', String(seconds)], { timeoutMs: (seconds + 30) * 1000 });
}

/** The agent's next event (blocking until it comes). */
async function next(hlg: HlgProject, seconds = 60) {
  const r = await wait(hlg, seconds);
  expect(r.code, r.stderr).toBe(0);
  return r.json;
}

/** The agent connects (hello) and waits; the artist's typed `text` is the event it gets. */
async function messageToAgent(page: Page, hlg: HlgProject, text: string) {
  const waiting = wait(hlg);
  await sendMessage(page, text);
  const got = await waiting;
  expect(got.code, got.stderr).toBe(0);
  expect(got.json).toMatchObject({ type: 'message', text });
  return got.json;
}

/** The agent's edit for "make the title pink": the App node's action, on disk (the agent edits YAML directly). */
function makeTitlePink(root: string) {
  const file = join(root, 'graphs', 'main.yml');
  const before = readFileSync(file, 'utf8');
  const after = before.replace('Dark, calm, centred.', 'Dark, calm, centred. The title is pink ✨.');
  expect(after).not.toBe(before);
  writeFileSync(file, after);
}

/** What AGENTS.md says the agent does with such a message once it edited: validate, request (with a reason). */
async function validateAndRequest(hlg: HlgProject, reason = REASON, extra: string[] = []) {
  const v = await ok(hlg, ['validate', '--graph', 'main']);
  expect((v.json.diagnostics as { severity: string }[]).filter((d) => d.severity === 'error')).toEqual([]);
  return (await ok(hlg, ['compile', 'request', '--reason', reason, ...extra])).json;
}

/** The agent finishes its message: reply, Ready (then it waits). */
async function reply(hlg: HlgProject, text: string) {
  await ok(hlg, ['notify', text]);
  await ok(hlg, ['status', 'agent', 'Ready', '--state', 'idle']);
}

/** The agent builds compile `id` (start, a tiny app and its build, done): the next compile is seeded from this app. */
async function build(hlg: HlgProject, event: { compileId: string; paths: { build: string; app: string } }, heading: string) {
  const id = event.compileId;
  await ok(hlg, ['compile', 'start', id]);
  const app = join(hlg.root, event.paths.app);
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, 'index.html'), `<!doctype html><h1>${heading}</h1>`);
  const dir = join(hlg.root, event.paths.build);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), `<!doctype html><meta charset="utf-8"><title>built</title><h1>${heading}</h1>`);
  await ok(hlg, ['compile', 'done', id, '--summary', 'a pink title']);
}

/** git in the test's project (read-only questions; a runner's GIT_DIR / GIT_WORK_TREE must not redirect it). */
const git = (root: string, ...args: string[]) => {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  return execFileSync('git', args, { cwd: root, env, encoding: 'utf8' }).trim();
};

async function compiles(hlg: HlgProject): Promise<{ id: string; graph: string; state: string; summary?: string; requestedBy?: string; requestReason?: string; requestMessage?: string; commit?: string | null }[]> {
  return ((await hlg.api.get('/api/compiles')) as { compiles: never[] }).compiles;
}

async function serverLog(hlg: HlgProject): Promise<{ source: string; text: string; compileId?: string }[]> {
  return ((await hlg.api.get('/api/state')) as { log: never[] }).log;
}

// ---------------------------------------------------------------------------------------------------------------------
// tests
// ---------------------------------------------------------------------------------------------------------------------

test('typed "…and compile": edit → validate → compile request → one info toast (reason, message line) → the compile event → built; nothing committed', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  const head = git(hlg.root, 'rev-parse', 'HEAD');
  await ok(hlg, ['hello', '--name', AGENT]);
  const seen = await recordTexts(page, TOASTS);
  const shown = await recordToastsWith(page, 'The agent requested a compile');

  // the message: a typed one (no origin), whose text offers the request (this project's client can: since 0.2.0)
  const message = await messageToAgent(page, hlg, ASK);
  expect(message.origin).toBeUndefined();
  expect(message.instructions).toContain('4. halugraph accepts compile requests from you.');
  expect(message.instructions).toContain('tools/cmd/halugraph-client compile request --reason "<what you changed, in a few words>"');

  // the agent does it: busy, edits the YAML, validates, requests — the answer comes at once
  await ok(hlg, ['status', 'agent', 'Making the title pink', '--state', 'busy']);
  makeTitlePink(hlg.root);
  const answer = await validateAndRequest(hlg);
  const id: string = answer.compile.id;
  expect(answer.compile).toMatchObject({ graph: 'main', state: 'queued', requestedBy: 'agent', requestReason: REASON, requestMessage: ASK });
  expect(answer.compile.commit).toBe(head);
  expect(answer.replaced).toBeUndefined();
  expect(answer.instructions).toContain(`Compile ${id} of "main" is queued. Do not work on it yet: finish the user's message first`);

  // the clean window: one info toast with the reason, the id and the message line, and Cancel compile
  await expect.poll(seen, SLOW).toContain(infoToast(id, 'main', REASON, ASK));
  // the server's line, exact, tied to the compile (no "No agent connected" warning: an agent asked)
  expect((await serverLog(hlg)).filter((l) => l.compileId === id).map((l) => l.text)).toEqual([`Compile ${id} of main requested by the agent: ${REASON}`]);

  // the agent replies, sets Ready and waits: the compile event of that id, like any compile's
  await reply(hlg, `Made the title pink — compile ${id} builds it`);
  const event = await next(hlg);
  expect(event).toMatchObject({ type: 'compile', compileId: id, graph: 'main' });
  expect(event.instructions).toContain(`compile start ${id}`);
  // the snapshot has the agent's edit
  expect(readFileSync(join(hlg.root, event.paths.input, 'graphs', 'main.yml'), 'utf8')).toContain('The title is pink ✨.');

  // the Compiles row and the timeline card carry the Agent chip; its tooltip names the reason and the message
  await showPanel(page, 'compiles');
  const row = page.locator('[data-tour="compiles"]').getByTestId(`compile-row-${id}`);
  const chip = row.getByTestId('compile-by-agent');
  await expect(chip).toHaveText('Agent');
  await chip.focus();
  await expect(page.getByRole('tooltip')).toContainText(`Requested by the agent: ${REASON}`);
  await expect(page.getByRole('tooltip')).toContainText(`For: ${ASK}`);
  await showPanel(page, 'agent');
  const card = page.locator('[data-tour="agent"]').locator(`[data-testid="timeline-compile"][data-compile-id="${id}"]`);
  await card.getByRole('button', { name: /^Show details \(\d+\)/ }).click();
  await expect(card.getByTestId('compile-by-agent')).toBeVisible();

  // it builds; the Preview shows it
  await build(hlg, event, 'Pink title ✨');
  await expect(card).toHaveAttribute('data-state', 'succeeded', SLOW);
  await expect(card.getByTestId('compile-system').filter({ hasText: `Compile ${id} of main requested by the agent: ${REASON}` })).toBeVisible();
  await showPanel(page, 'preview');
  await expect(page.frameLocator('[data-tour="preview"] iframe[title="App preview"]').locator('h1')).toHaveText('Pink title ✨', SLOW);

  // the editor shows the agent's edit, clean (it reloaded from disk)
  await page.evaluate(() => {
    window.__halugraph!.workbench.openGraph('main');
    window.__halugraph!.store.getState().setSelection({ graph: 'main', nodes: ['app'], edges: [] });
  });
  await expect(page.locator('[data-tour="inspector"]').getByLabel('Action', { exact: true })).toHaveValue(/The title is pink ✨\.$/);
  expect(await page.evaluate(() => window.__halugraph!.store.getState().graphs.main.dirty)).toBe(false);

  // nothing committed: HEAD unchanged, the agent's edit waits for the artist's save
  expect(git(hlg.root, 'rev-parse', 'HEAD')).toBe(head);
  expect(git(hlg.root, 'status', '--porcelain', '--', 'graphs')).toBe('M graphs/main.yml');
  // the window showed the request once — one toast, with Cancel compile until the compile ended (if it was still up)
  expect(await shown()).toEqual({ most: 1, total: 1 });
  const texts = (await seen()).filter((t) => t.startsWith('The agent requested a compile'));
  expect(texts[0]).toBe(infoToast(id, 'main', REASON, ASK));
  expect(texts.slice(1)).toEqual(texts.length > 1 ? [infoToast(id, 'main', REASON, ASK, false)] : []);
});

test('Cancel compile in the info toast cancels it: its event is withdrawn, the agent gets cancel', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  await ok(hlg, ['hello', '--name', AGENT]);
  await messageToAgent(page, hlg, ASK);
  const seen = await recordTexts(page, TOASTS);
  makeTitlePink(hlg.root);
  const id: string = (await validateAndRequest(hlg)).compile.id;

  // (the click hovers the toast first, which pauses its auto-hide)
  const info = toastWith(page, `The agent requested a compile of "main"`);
  await info.getByRole('button', { name: 'Cancel compile' }).click();
  expect(await seen()).toContain(infoToast(id, 'main', REASON, ASK));
  await expect.poll(seen, SLOW).toContain(`Compile ${id} cancelled`);
  await expect(info).toHaveCount(0);
  await expect.poll(async () => (await compiles(hlg)).find((c) => c.id === id)?.state, SLOW).toBe('cancelled');
  expect((await serverLog(hlg)).map((l) => l.text)).toContain(`Compile ${id} cancelled by the user`);

  // the agent finishes its message and waits: the cancel, never the compile (withdrawn before it was handed over)
  await reply(hlg, `Compile ${id} is queued`);
  expect(await next(hlg)).toMatchObject({ type: 'cancel', compileId: id });
  expect(await next(hlg, 1)).toMatchObject({ type: 'timeout' });
});

test('unsaved edits: a lasting warning names them; Save and compile again saves, cancels the agent compile and compiles as the artist', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=synth', { text: SYNTH });
  await ready(page, hlg.url);
  await ok(hlg, ['hello', '--name', AGENT]);
  await messageToAgent(page, hlg, ASK);
  const headBefore = git(hlg.root, 'rev-parse', 'HEAD');

  // the artist edits another graph while the agent works, and leaves it unsaved
  await editSynthUnsaved(page, 'A warm saw ✨');
  const seen = await recordTexts(page, TOASTS);
  makeTitlePink(hlg.root);
  const id: string = (await validateAndRequest(hlg)).compile.id;

  // the warning, not the info toast; it names what the compile leaves out
  const warning = toastWith(page, `Compile ${id} leaves out your unsaved changes`);
  await expect(warning).toHaveCount(1, SLOW);
  await expect.poll(seen).toContain(warningToast(id, 'graph "synth"'));
  expect((await seen()).some((t) => t.startsWith('The agent requested a compile'))).toBe(false);
  // it stays past the 6 s auto-hide (the page's own clock; the pointer and the focus are elsewhere)
  await pointerAway(page);
  const shownAt = await page.evaluate(() => performance.now());
  await page.waitForFunction((t0) => performance.now() - t0 > 7_000, shownAt, { timeout: 60_000 });
  await expect(warning).toHaveCount(1);

  // Save and compile again: one commit (the unsaved graph), the agent's compile cancelled, the artist's compile of main
  await warning.getByRole('button', { name: 'Save and compile again' }).click();
  await expect.poll(() => git(hlg.root, 'rev-parse', 'HEAD'), SLOW).not.toBe(headBefore);
  // the artist's save commits what is on disk: the unsaved graph and the agent's uncommitted edit
  // (the compile folders are tracked too: agents/compiles/<id>/ — compile.json and the snapshot)
  expect(git(hlg.root, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter((f) => f.startsWith('graphs/')).sort()).toEqual(['graphs/main.yml', 'graphs/synth.yml']);
  expect(git(hlg.root, 'show', 'HEAD:graphs/synth.yml')).toContain('A warm saw ✨');
  expect(git(hlg.root, 'show', 'HEAD:graphs/main.yml')).toContain('The title is pink ✨.');
  await expect.poll(async () => (await compiles(hlg)).find((c) => c.id === id)?.state, SLOW).toBe('cancelled');
  await expect.poll(async () => (await compiles(hlg)).filter((c) => c.id !== id && c.graph === 'main').length, SLOW).toBe(1);
  const artist = (await compiles(hlg)).find((c) => c.id !== id && c.graph === 'main')!;
  expect(artist.state).toBe('queued');
  expect(artist.requestedBy).toBeUndefined();
  expect(artist.commit).toBe(git(hlg.root, 'rev-parse', 'HEAD'));
  expect(await page.evaluate(() => window.__halugraph!.store.getState().isDirty())).toBe(false);

  // the agent: the cancel of its compile (never handed over), then the artist's compile
  await reply(hlg, `Compile ${id} is queued`);
  expect(await next(hlg)).toMatchObject({ type: 'cancel', compileId: id });
  expect(await next(hlg)).toMatchObject({ type: 'compile', compileId: artist.id, graph: 'main' });
  // the Compiles panel: the chip on the agent's compile only
  await showPanel(page, 'compiles');
  const panel = page.locator('[data-tour="compiles"]');
  await expect(panel.getByTestId(`compile-row-${id}`).getByTestId('compile-by-agent')).toBeVisible();
  await expect(panel.getByTestId(`compile-row-${artist.id}`)).toBeVisible();
  await expect(panel.getByTestId(`compile-row-${artist.id}`).getByTestId('compile-by-agent')).toHaveCount(0);
});

test('refused: no message being handled, working on a compile, after hello (names the queued compile), a graph without an App node', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=notes', { text: NOTES });
  await ready(page, hlg.url);
  await ok(hlg, ['hello', '--name', AGENT]);
  const seen = await recordTexts(page, TOASTS);

  // nothing since hello
  expect(await refused(hlg, ['compile', 'request', '--reason', REASON])).toEqual({
    status: 409,
    error: "you can request a compile only while you handle the artist's message that asks for one",
    hint: 'Tell the artist to press Compile (F5).',
  });

  // while it handles a compile the artist started (F5): a compile cannot start a compile
  const waiting = wait(hlg);
  await page.locator('[data-tour="compile-button"]').click();
  const f5 = (await waiting).json;
  expect(f5).toMatchObject({ type: 'compile', graph: 'main' });
  const working = { status: 409, error: `you are working on compile ${f5.compileId}; a compile cannot start another compile`, hint: 'Finish this compile. If the artist wants another one, tell them to press Compile (F5).' };
  expect(await refused(hlg, ['compile', 'request'])).toEqual(working);
  await ok(hlg, ['compile', 'start', f5.compileId]);
  expect(await refused(hlg, ['compile', 'request'])).toEqual(working);
  await build(hlg, f5, 'F5 ✨');
  // done does not end it: its last event is still that compile
  expect(await refused(hlg, ['compile', 'request'])).toEqual(working);

  // a message: a graph without an App node is a 400 that does not count; then a request; after hello the turn is
  // over and the hint names the compile it requested
  await messageToAgent(page, hlg, 'compile the notes ✨');
  const noApp = await refused(hlg, ['compile', 'request', '--graph', 'notes']);
  expect(noApp).toMatchObject({ status: 400, error: 'graph "notes" has no App node, so it cannot be compiled' });
  expect(noApp.hint).toMatch(/^Graphs with an App node: .*\bmain\b.*\. Leave out the graph to compile the main graph\.$/);
  const id: string = (await validateAndRequest(hlg)).compile.id;
  await ok(hlg, ['hello', '--name', AGENT]);
  expect(await refused(hlg, ['compile', 'request', '--reason', REASON])).toEqual({
    status: 409,
    error: "you can request a compile only while you handle the artist's message that asks for one",
    hint: `Compile ${id} the agent requested is on its way — tell the artist it is coming.`,
  });
  // the refusals asked nothing of the window: one agent compile, one toast
  await expect.poll(seen, SLOW).toContain(infoToast(id, 'main', REASON, 'compile the notes ✨'));
  expect((await seen()).filter((t) => t.startsWith('The agent requested a compile')).every((t) => t.includes(`compile ${id}`))).toBe(true);
  expect((await compiles(hlg)).filter((c) => c.requestedBy === 'agent').map((c) => c.id)).toEqual([id]);
});

test('refused for a message halugraph generated: Problems › Ask agent to fix and the Inspector\'s empty review', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  await ok(hlg, ['hello', '--name', AGENT]);
  await ok(hlg, ['error', 'Colors clash on the app ✨', '--graph', 'main', '--node', 'app']);

  // Problems › Ask agent to fix
  await showPanel(page, 'problems');
  const problems = page.locator('[data-tour="problems"]');
  await expect(problems.getByRole('treeitem').filter({ hasText: 'Colors clash on the app ✨' })).toBeVisible();
  let waiting = wait(hlg);
  await problems.getByRole('button', { name: 'Ask agent to fix' }).click();
  const fix = (await waiting).json;
  expect(fix).toMatchObject({ type: 'message', origin: 'problems' });
  expect(fix.instructions).toContain('4. halugraph generated this message (Problems › Ask agent to fix); the user did not type it, so do not request a compile — when you are done, they can press Compile (F5).');
  expect(fix.instructions).not.toContain('halugraph-client compile request');
  expect(await refused(hlg, ['compile', 'request', '--reason', REASON])).toEqual({
    status: 409,
    error: 'this message was generated by halugraph (Problems › Ask agent to fix), not typed by the artist',
    hint: 'When you are done, tell the artist they can press Compile (F5).',
  });

  // the Inspector's Ask the agent with an empty box: a review
  await page.evaluate(() => {
    window.__halugraph!.workbench.openGraph('main');
    window.__halugraph!.store.getState().setSelection({ graph: 'main', nodes: ['app'], edges: [] });
  });
  const insp = page.locator('[data-tour="inspector"]');
  await expect(insp.getByLabel('Question for the agent')).toHaveValue('');
  waiting = wait(hlg);
  await insp.getByRole('button', { name: 'Ask the agent about this node' }).click();
  const review = (await waiting).json;
  expect(review).toMatchObject({ type: 'message', origin: 'review', context: { graph: 'main', nodes: ['app'] } });
  expect(review.instructions).toContain('4. halugraph generated this message (Inspector › Ask the agent (a review)); the user did not type it');
  expect(await refused(hlg, ['compile', 'request'])).toEqual({
    status: 409,
    error: 'this message was generated by halugraph (Inspector › Ask the agent (a review)), not typed by the artist',
    hint: 'When you are done, tell the artist they can press Compile (F5).',
  });

  // a question typed in the same box is the artist's: allowed
  await insp.getByLabel('Question for the agent').fill('make the title pink and compile it ✨');
  waiting = wait(hlg);
  await insp.getByLabel('Question for the agent').press('Enter');
  const typed = (await waiting).json;
  expect(typed.origin).toBeUndefined();
  const answer = (await ok(hlg, ['compile', 'request', '--reason', REASON])).json;
  expect(answer.compile).toMatchObject({ requestedBy: 'agent', requestMessage: 'make the title pink and compile it ✨' });
  expect((await compiles(hlg)).filter((c) => c.requestedBy === 'agent')).toHaveLength(1);
});

test('the 5th request of one message → 429; each newer request replaced the older: one toast at a time, one compile event', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  await ok(hlg, ['hello', '--name', AGENT]);
  const shown = await recordToastsWith(page, 'The agent requested a compile');
  const seen = await recordTexts(page, TOASTS);
  await messageToAgent(page, hlg, ASK);
  makeTitlePink(hlg.root);

  const ids: string[] = [];
  for (let i = 1; i <= 4; i++) {
    const answer = await validateAndRequest(hlg, `Try ${i} ✨`);
    if (ids.length) expect(answer.replaced).toEqual([ids.at(-1)]);
    else expect(answer.replaced).toBeUndefined();
    ids.push(answer.compile.id);
  }
  expect(await refused(hlg, ['compile', 'request', '--reason', 'Try 5'])).toEqual({
    status: 429,
    error: 'you already requested 4 compiles for this message',
    hint: `Compile ${ids[3]} is queued: reply to the artist, set your status Ready and wait for it.`,
  });
  const records = await compiles(hlg);
  for (let i = 0; i < 3; i++) expect(records.find((c) => c.id === ids[i])).toMatchObject({ state: 'cancelled', summary: `replaced by compile ${ids[i + 1]}` });
  const log = (await serverLog(hlg)).map((l) => l.text);
  for (let i = 0; i < 3; i++) expect(log).toContain(`Compile ${ids[i]} replaced by ${ids[i + 1]}`);

  // the window: the last request's toast, never two at once
  await expect.poll(seen, SLOW).toContain(infoToast(ids[3], 'main', 'Try 4 ✨', ASK));
  expect((await shown()).most).toBe(1);
  // the agent gets one compile event (the 4th), no cancel for the replaced ones
  await reply(hlg, `Compile ${ids[3]} is queued`);
  expect(await next(hlg)).toMatchObject({ type: 'compile', compileId: ids[3] });
  expect(await next(hlg, 1)).toMatchObject({ type: 'timeout' });
  // the Compiles panel says by which compile each was replaced
  await showPanel(page, 'compiles');
  await expect(page.locator('[data-tour="compiles"]').getByTestId(`compile-row-${ids[0]}`)).toContainText(`replaced by compile ${ids[1]}`);
});

test('replacing: two messages that each ask for a compile end as one build; F5 while the agent edits is replaced by its compile', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  await ok(hlg, ['hello', '--name', AGENT]);
  const seen = await recordTexts(page, TOASTS);

  // two messages, both queued before the agent handles the first
  await sendMessage(page, ASK);
  await sendMessage(page, 'and make it bold, then build it ✨');
  const first = await next(hlg);
  expect(first).toMatchObject({ type: 'message', text: ASK });
  makeTitlePink(hlg.root);
  const x: string = (await validateAndRequest(hlg)).compile.id;
  await reply(hlg, `compile ${x} builds it`);
  // the second message was queued before x's compile event
  expect(await next(hlg)).toMatchObject({ type: 'message', text: 'and make it bold, then build it ✨' });
  const second = await validateAndRequest(hlg, 'Made it bold ✨');
  const y: string = second.compile.id;
  expect(second.replaced).toEqual([x]);
  expect(second.instructions).toContain(`It replaces compile ${x}, which had not started.`);
  expect((await compiles(hlg)).find((c) => c.id === x)).toMatchObject({ state: 'cancelled', summary: `replaced by compile ${y}` });
  await reply(hlg, `compile ${y} builds both`);
  const yEvent = await next(hlg);
  expect(yEvent).toMatchObject({ type: 'compile', compileId: y });
  expect(await next(hlg, 1)).toMatchObject({ type: 'timeout' });
  await expect.poll(seen, SLOW).toContain(infoToast(y, 'main', 'Made it bold ✨', 'and make it bold, then build it ✨'));
  // the replaced compile's card says by which compile
  await showPanel(page, 'agent');
  await expect(page.locator('[data-tour="agent"]').locator(`[data-testid="timeline-compile"][data-compile-id="${x}"]`).getByTestId('compile-outcome')).toContainText(`replaced by compile ${y}`, SLOW);
  await build(hlg, yEvent, 'One build ✨');

  // F5 while the agent edits: the artist's compile (requested during the message) is replaced by the agent's
  await messageToAgent(page, hlg, 'make the title pinker and compile ✨');
  await page.locator('[data-tour="compile-button"]').click();
  await expect.poll(async () => (await compiles(hlg)).filter((c) => c.state === 'queued').length, SLOW).toBe(1);
  const f5 = (await compiles(hlg)).find((c) => c.state === 'queued')!;
  expect(f5.requestedBy).toBeUndefined();
  const agent = await validateAndRequest(hlg, 'Pinker ✨');
  expect(agent.replaced).toEqual([f5.id]);
  expect((await compiles(hlg)).find((c) => c.id === f5.id)).toMatchObject({ state: 'cancelled', summary: `replaced by compile ${agent.compile.id} (the agent's, with its changes)` });
  // y left an app: the agent's compile is prepared from it, and its line says so
  expect(agent.compile.preparingFrom ?? agent.compile.seededFrom).toBe(y);
  const lines = (await serverLog(hlg)).map((l) => l.text);
  expect(lines).toContain(`Compile ${agent.compile.id} of main requested by the agent (preparing it from ${y}): Pinker ✨`);
  expect(lines).toContain(`Compile ${f5.id} replaced by ${agent.compile.id}`);
  await expect.poll(seen, SLOW).toContain(infoToast(agent.compile.id, 'main', 'Pinker ✨', 'make the title pinker and compile ✨'));
  await reply(hlg, `compile ${agent.compile.id} builds it`);
  expect(await next(hlg)).toMatchObject({ type: 'compile', compileId: agent.compile.id, seededFrom: y });
  expect(await next(hlg, 1)).toMatchObject({ type: 'timeout' });
});

test('a question asked during the message, answered later, reopens it (the request is allowed); one asked outside a message does not', async ({ page, hlg }) => {
  await ready(page, hlg.url);
  await ok(hlg, ['hello', '--name', AGENT]);

  // outside a message: the answer opens nothing
  const outside = (await ok(hlg, ['ask', 'Shall I start? ✨', '--choice', 'Yes', '--choice', 'No', '--timeout', '0'])).json;
  expect(outside.status).toBe('pending');
  let waiting = wait(hlg);
  await page.getByRole('dialog').getByRole('button', { name: 'Yes' }).click();
  expect((await waiting).json).toMatchObject({ type: 'answer', dialogId: outside.dialogId, action: 'Yes' });
  expect((await refused(hlg, ['compile', 'request'])).status).toBe(409);

  // during a message: the agent asks, waits (its message is over), the artist answers — the answer reopens it
  await messageToAgent(page, hlg, 'make the title pink or magenta and compile');
  const asked = (await ok(hlg, ['ask', 'Pink or magenta? ✨', '--choice', 'Pink', '--choice', 'Magenta', '--timeout', '0'])).json;
  expect(asked.status).toBe('pending');
  waiting = wait(hlg);
  // while it waits it is in no message
  await expect.poll(async () => ((await hlg.api.get('/api/state')) as { agent: { waiting: boolean } }).agent.waiting, SLOW).toBe(true);
  expect(await refused(hlg, ['compile', 'request'])).toMatchObject({ status: 409, error: "you can request a compile only while you handle the artist's message that asks for one" });
  await page.getByRole('dialog').getByRole('button', { name: 'Pink' }).click();
  expect((await waiting).json).toMatchObject({ type: 'answer', dialogId: asked.dialogId, action: 'Pink' });
  makeTitlePink(hlg.root);
  const answer = await validateAndRequest(hlg);
  expect(answer.compile).toMatchObject({ requestedBy: 'agent', requestMessage: 'make the title pink or magenta and compile' });
});

test('an older project\'s client (CLIENT_VERSION 0.1.0, no compile request): the message text says press Compile (F5)', async ({ page, hlg }) => {
  const file = join(hlg.root, 'tools', 'cmd', 'halugraph-client');
  const client = readFileSync(file, 'utf8');
  expect(client).toMatch(/^CLIENT_VERSION = '\d+\.\d+\.\d+'/m);
  writeFileSync(file, client.replace(/^CLIENT_VERSION = '\d+\.\d+\.\d+'/m, "CLIENT_VERSION = '0.1.0'"));
  await ready(page, hlg.url);
  await ok(hlg, ['hello', '--name', AGENT]);
  const message = await messageToAgent(page, hlg, ASK);
  expect(message.instructions).toContain("4. If the message asks for a compile or a build: this project's halugraph-client cannot request one (it predates compile requests) — when you have done the rest, tell the user to press Compile (F5).");
  // never told to use a command its client lacks
  expect(message.instructions).not.toContain('halugraph-client edit');
  expect(message.instructions).toContain('then edit graphs/<name>.yml directly');
  expect(message.instructions).not.toContain('halugraph-client compile request');
  expect(message.instructions).not.toContain('halugraph accepts compile requests');
  expect(message.instructions).not.toContain('If you requested a compile');
});

test('two windows: the clean one shows the info toast, the one with unsaved edits the warning (relabelled when it is built); after a reload the compile\'s updates show no request toast again', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=synth', { text: SYNTH });
  const other = await page.context().newPage();
  await ready(page, hlg.url);
  await ready(other, hlg.url);
  await ok(hlg, ['hello', '--name', AGENT]);
  const seenClean = await recordTexts(page, TOASTS);
  await messageToAgent(page, hlg, ASK);
  await editSynthUnsaved(other, 'A warm saw ✨');
  const seenDirty = await recordTexts(other, TOASTS);
  const shownDirty = await recordToastsWith(other, 'unsaved changes');

  makeTitlePink(hlg.root);
  const id: string = (await validateAndRequest(hlg)).compile.id;
  await expect.poll(seenClean, SLOW).toContain(infoToast(id, 'main', REASON, ASK));
  expect((await seenClean()).some((t) => t.includes('unsaved changes'))).toBe(false);
  await expect.poll(seenDirty, SLOW).toContain(warningToast(id, 'graph "synth"'));
  expect((await seenDirty()).some((t) => t.startsWith('The agent requested a compile'))).toBe(false);

  // the clean window reloads while the compile is still queued: what its first state brings is old news
  await page.reload();
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
  const afterReload = await recordTexts(page, TOASTS);
  const requestToasts = await recordToastsWith(page, 'The agent requested a compile');

  // the agent builds it — its updates (start, done) reach both windows
  await reply(hlg, `compile ${id} builds it`);
  const event = await next(hlg);
  expect(event).toMatchObject({ type: 'compile', compileId: id });
  await build(hlg, event, 'Pink ✨');
  // the warning (still open) says the build is without the unsaved changes, with Save and compile
  const warning = toastWith(other, `Compile ${id} was built without your unsaved changes`);
  await expect(warning).toHaveCount(1, SLOW);
  await expect.poll(seenDirty).toContain(warningToast(id, 'graph "synth"', true));
  await expect(warning.getByRole('button', { name: 'Save and compile again' })).toHaveCount(0);
  expect(await shownDirty()).toEqual({ most: 1, total: 1 });
  // the reloaded window: the build's toast, never the request's again
  await expect.poll(afterReload, SLOW).toContain(`Compiled mainBuild ${id} ready — a pink title`);
  await barrier(page, hlg, 'barrier after the build ✨');
  expect(await requestToasts()).toEqual({ most: 0, total: 0 });
  expect((await afterReload()).filter((t) => t.includes('unsaved changes') || t.startsWith('The agent requested'))).toEqual([]);
  await other.close();
});

/**
 * Cut a page's live connection (`/ws`) and keep it down until `restore()`: every attempt meanwhile is closed at once,
 * so the page reconnects (its first `state` then is a resync, spec §7.6) only after `restore()`.
 */
async function cuttableSocket(page: Page): Promise<{ cut(): void; restore(): void }> {
  let down = false;
  const live = new Set<WebSocketRoute>();
  await page.routeWebSocket(/\/ws$/, (ws) => {
    if (down) {
      ws.close({ code: 1011, reason: 'down for the test' });
      return;
    }
    live.add(ws);
    ws.connectToServer();
  });
  return {
    cut() {
      down = true;
      for (const ws of live) void ws.close({ code: 1011, reason: 'cut by the test' });
      live.clear();
    },
    restore() {
      down = false;
    },
  };
}

test('a window that was disconnected while the agent requested: with unsaved edits it warns after reconnecting (resync), a clean one shows nothing', async ({ page, hlg }) => {
  await hlg.api.put('/api/graph?name=synth', { text: SYNTH });
  const other = await page.context().newPage();
  const dirtySocket = await cuttableSocket(page);
  const cleanSocket = await cuttableSocket(other);
  await ready(page, hlg.url);
  await ready(other, hlg.url);
  await ok(hlg, ['hello', '--name', AGENT]);
  await messageToAgent(other, hlg, ASK);
  await editSynthUnsaved(page, 'A warm saw ✨');
  const seenDirty = await recordTexts(page, TOASTS);
  const seenClean = await recordTexts(other, TOASTS);

  // both windows lose their connection; the agent requests meanwhile
  dirtySocket.cut();
  cleanSocket.cut();
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().wsConnected), SLOW).toBe(false);
  await expect.poll(() => other.evaluate(() => window.__halugraph!.store.getState().wsConnected), SLOW).toBe(false);
  makeTitlePink(hlg.root);
  const id: string = (await validateAndRequest(hlg)).compile.id;
  expect((await seenDirty()).concat(await seenClean()).filter((t) => t.includes(id))).toEqual([]);

  // back: the window with unsaved edits warns (once), the clean one shows nothing for it
  dirtySocket.restore();
  cleanSocket.restore();
  await expect.poll(seenDirty, SLOW).toContain(warningToast(id, 'graph "synth"'));
  await expect(toastWith(page, `Compile ${id} leaves out your unsaved changes`)).toHaveCount(1);
  await barrier(other, hlg, 'barrier after the reconnect ✨');
  expect((await seenClean()).filter((t) => t.includes(id))).toEqual([]);
  // the dirty window had not shown it twice either
  await barrier(page, hlg, 'second barrier ✨');
  expect((await seenDirty()).filter((t) => t.includes(id))).toEqual([warningToast(id, 'graph "synth"')]);
  await other.close();
});
