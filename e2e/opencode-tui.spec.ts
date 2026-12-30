/**
 * *(OpenCode, spec §11.9, §11.10)* The REAL OpenCode in a halugraph terminal, started by the launcher — opt-in:
 *
 *   HALUGRAPH_TEST_OPENCODE=<path to opencode> npx playwright test e2e/opencode-tui.spec.ts --output <dir>
 *
 * (a checked version, `OPENCODE_CHECKED_VERSIONS`; on Windows npm's `opencode.cmd` works too). Without the variable
 * every test is skipped with that reason. Nothing reaches a real model or OpenCode Zen: the server runs with the
 * OpenCode guards (`worldEnv`, e2e/project.ts) and `OPENCODE_CONFIG_CONTENT` naming only a scripted fake model
 * (templates/opencodeFakeModel.ts, an OpenAI-compatible server on 127.0.0.1: `enabled_providers: ["fake"]`,
 * `disabled_providers: ["opencode"]`, `model: "fake/m"`), in a test world whose `HOME` and `XDG_*` folders are empty.
 *
 * The launcher finds it (`HALUGRAPH_AGENT_PATH` = a folder holding only a link to it, also first on the terminals'
 * PATH) and — the config content names a model, so a model counts as set up — types `opencode --prompt "Read
 * AGENTS.md and strictly follow it."`. OpenCode's TUI (OpenTUI: alternate screen, any-event mouse tracking, kitty
 * keyboard query …) runs in xterm.js, submits the prompt, and the fake model makes it call `halugraph_hello` and
 * `halugraph_wait_for_event` over MCP through the project's relay: the Agent panel shows the agent connected via
 * MCP. Screenshots of the window in dark and light are attached to the test and kept in its output folder
 * (`opencode-tui-dark.png`, `-light.png`; OpenCode paints its own colours, read from the terminal when it starts); a Shift-drag selects text in its tab (OpenCode captures the mouse; xterm.js
 * forces a selection with Shift) and `Ctrl+Shift+C` copies it; closing the tab leaves no `opencode`, relay, `node` or
 * `npm` process it started (a mark variable in their environment, or on Windows the server's process tree).
 *
 * Its own server (not the `hlg` fixture: the server needs the fake model's environment), so plain `@playwright/test`.
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { FakeModel, toolResults, type FakeModelRequest, type FakeStep } from '../templates/opencodeFakeModel';
import { TUTORIAL_STORAGE_KEY, VIEW_STORAGE_KEY, dismissTutorialInvitation, rememberFullEditor, startProject } from './project';

const OPENCODE = process.env.HALUGRAPH_TEST_OPENCODE;
const SKIP_REASON = 'set HALUGRAPH_TEST_OPENCODE=<path to opencode> (a checked version) to run the real OpenCode in a terminal tab — against a scripted fake model, never a real one';
const WIN = process.platform === 'win32';
const PROMPT = 'Read AGENTS.md and strictly follow it.';
/** A variable every process the server starts inherits: what OpenCode left behind carries it (Linux / macOS). */
const MARK_VAR = 'HLG_OPENCODE_TUI_MARK';
const SLOW = { timeout: 60_000 };

test.skip(!OPENCODE, SKIP_REASON);
test.describe.configure({ timeout: 240_000 });

/** The fake model's script: hello, then wait (OpenCode's title requests carry no tools: a short text). */
function respond(req: FakeModelRequest): FakeStep {
  if (req.tools.length === 0) return { text: 'halugraph' };
  const done = toolResults(req).map((r) => r.tool);
  if (!done.includes('halugraph_hello')) return { tool: 'halugraph_hello', args: { name: 'OpenCode' } };
  if (!done.includes('halugraph_wait_for_event')) return { tool: 'halugraph_wait_for_event', args: {} };
  return { text: 'Waiting for the next event.' };
}

/** A folder holding only `opencode` (a link to the real one; Windows: an `opencode.cmd` calling it). */
function agentFolder(base: string, real: string): string {
  const dir = join(base, 'real opencode');
  mkdirSync(dir, { recursive: true });
  if (!WIN) symlinkSync(real, join(dir, 'opencode'));
  else if (/\.cmd$/i.test(real)) copyFileSync(real, join(dir, 'opencode.cmd'));
  else writeFileSync(join(dir, 'opencode.cmd'), `@echo off\r\n"${real}" %*\r\nexit /b %ERRORLEVEL%\r\n`);
  return dir;
}

/** The repository's own esbuild service: the server runs from the sources (tsx) and keeps it while it lives. */
const REPO_ESBUILD = /[\\/]esbuild(\.exe)?"? --service=/;

/** Processes OpenCode left behind: everything `marked` finds but the server's own esbuild. */
function survivors(mark: string, rootPid: number): string[] {
  return marked(mark, rootPid).filter((p) => !REPO_ESBUILD.test(p));
}

/** Processes still running that carry the mark (Linux: /proc; macOS: ps -E) or, on Windows, descend from `rootPid`. */
function marked(mark: string, rootPid: number): string[] {
  const wanted = /opencode|halugraph-mcp|node|npm|bun/i;
  if (process.platform === 'linux') {
    const out: string[] = [];
    for (const pid of readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
      try {
        if (!readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').includes(`${MARK_VAR}=${mark}`)) continue;
        if (/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'latin1'))) continue; // a zombie is gone
        const cmd = readFileSync(`/proc/${pid}/cmdline`, 'latin1').split('\0').join(' ');
        if (Number(pid) !== rootPid && wanted.test(cmd)) out.push(`${pid}: ${cmd}`);
      } catch {
        // gone meanwhile, or not ours
      }
    }
    return out;
  }
  if (WIN) {
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'], { encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });
    const all = JSON.parse(r.stdout) as { ProcessId: number; ParentProcessId: number; CommandLine: string | null }[];
    const tree = new Set([rootPid]);
    const found: string[] = [];
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of all) {
        if (tree.has(p.ParentProcessId) && !tree.has(p.ProcessId)) {
          tree.add(p.ProcessId);
          grew = true;
          if (wanted.test(p.CommandLine ?? '')) found.push(`${p.ProcessId}: ${p.CommandLine}`);
        }
      }
    }
    return found;
  }
  return spawnSync('ps', ['-E', '-ww', '-A', '-o', 'pid=,command='], { encoding: 'utf8' })
    .stdout.split('\n')
    .filter((l) => l.includes(`${MARK_VAR}=${mark}`) && !l.trim().startsWith(`${rootPid} `));
}

async function ready(page: Page, url: string) {
  await page.goto(url);
  await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true);
}

async function showPanel(page: Page, id: 'agent' | 'welcome') {
  await page.evaluate((panel) => window.__halugraph!.workbench.showPanel(panel), id);
}

test('the real OpenCode, started by the launcher: its TUI in the tab, connected via MCP as "OpenCode"; Shift-drag selects; closing the tab ends it all', async ({ page, context }, testInfo) => {
  const model = await new FakeModel(respond).start();
  const mark = `${process.pid}-${Date.now()}`;
  const uiDir = process.env.HALUGRAPH_E2E_UI_DIR!;
  let hlg: Awaited<ReturnType<typeof startProject>> | undefined;
  try {
    const base = join(testInfo.outputDir, 'agents');
    const dir = agentFolder(base, OPENCODE!);
    hlg = await startProject({
      uiDir,
      label: `opencode-tui.spec.ts › ${testInfo.title}`,
      extraPath: [dir],
      env: {
        HALUGRAPH_AGENT_PATH: dir,
        [MARK_VAR]: mark,
        // only the fake model (the guards of worldEnv stay: no update check, no models download)
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          enabled_providers: ['fake'],
          disabled_providers: ['opencode'],
          model: 'fake/m',
          small_model: 'fake/m',
          provider: { fake: { npm: '@ai-sdk/openai-compatible', name: 'Fake', options: { baseURL: model.url, apiKey: 'x' }, models: { m: { name: 'm', tool_call: true } } } },
        }),
      },
    });
    const serverPid = Number((await hlg.api.get('/api/project')).pid);
    await context.addInitScript(dismissTutorialInvitation, { origin: new URL(hlg.url).origin, key: TUTORIAL_STORAGE_KEY });
    await context.addInitScript(rememberFullEditor, { origin: new URL(hlg.url).origin, key: VIEW_STORAGE_KEY, root: hlg.root });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(hlg.url).origin });
    await ready(page, hlg.url);
    await showPanel(page, 'agent');
    const launcher = page.locator('[data-tour="agent"]').getByTestId('agent-launcher');
    const radio = launcher.getByRole('radio', { name: /OpenCode/ });
    await expect(radio).toHaveAttribute('data-status', 'ready', SLOW);
    await radio.click();
    // the config content names a model: no hint, and the launch carries the prompt
    await expect(launcher.getByTestId('launcher-sign-in')).toHaveCount(0);
    await launcher.getByRole('button', { name: 'Start OpenCode' }).click();

    await expect.poll(() => page.evaluate(() => (window.__halugraph!.store.getState().server?.terminals ?? []).filter((t) => t.kind === 'agent' && t.agent === 'opencode').length), SLOW).toBe(1);
    const id = await page.evaluate(() => window.__halugraph!.store.getState().server!.terminals!.find((t) => t.kind === 'agent')!.id);
    const tab = page.locator(`[data-terminal-id="${id}"]`);
    // the TUI submitted the first prompt (it shows the message), the fake model made it greet and wait over MCP
    await expect(tab.locator('.xterm-rows')).toContainText('Read AGENTS.md', SLOW);
    await expect(page.getByTestId('status-agent')).toContainText('Agent waiting', SLOW);
    expect((await hlg.api.get('/api/state')).agent.name).toBe('OpenCode');
    await expect(page.getByTestId('status-agent')).toHaveAttribute('data-transport', 'mcp', SLOW);
    await expect.poll(() => model.requests.some((r) => r.tools.includes('halugraph_wait_for_event') && toolResults(r).some((t) => t.tool === 'halugraph_hello')), SLOW).toBe(true);
    // the first request with tools had the halugraph tools, AGENTS.md and halugraph's server instructions
    const first = model.requests.find((r) => r.tools.length > 0)!;
    expect(first.tools).toEqual(expect.arrayContaining(['halugraph_hello', 'halugraph_wait_for_event']));
    expect(first.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n')).toContain(PROMPT);

    // screenshots of the window, dark and light (attached to the test)
    for (const theme of ['dark', 'light'] as const) {
      await page.evaluate((t) => window.__halugraph!.ui.getState().setThemeMode(t), theme);
      await page.waitForTimeout(300); // one repaint after the theme change (a picture, not a check)
      const file = testInfo.outputPath(`opencode-tui-${theme}.png`); // kept in the run's output folder too
      await page.screenshot({ path: file });
      await testInfo.attach(`opencode-tui-${theme}.png`, { path: file, contentType: 'image/png' });
    }

    // OpenCode captures the mouse; a Shift-drag still selects text (xterm.js), and Ctrl+Shift+C copies it — all with
    // Shift held: OpenCode asks for every key event (kitty keyboard protocol), and the input it gets clears a selection
    await page.evaluate(() => navigator.clipboard.writeText(''));
    const row = tab.locator('.xterm-rows > div').filter({ hasText: 'Read AGENTS.md' }).first();
    const box = (await row.boundingBox())!;
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    await page.keyboard.down('Shift');
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2, { steps: 8 });
    await page.mouse.up();
    await page.keyboard.press('Control+KeyC');
    await page.keyboard.up('Shift');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), SLOW).toContain('Read AGENTS');

    // closing the tab ends OpenCode, its relay and everything it started
    await tab.locator('.xterm-screen').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Close terminal' }).click();
    const dialog = page.getByRole('dialog', { name: 'Close terminal?' });
    await expect(dialog).toContainText('OpenCode is still running');
    await dialog.getByRole('button', { name: 'Close terminal' }).click();
    await expect.poll(() => page.evaluate(() => (window.__halugraph!.store.getState().server?.terminals ?? []).length), SLOW).toBe(0);
    await expect(page.getByTestId('status-agent')).toHaveText(/No agent/, SLOW);
    await expect.poll(() => survivors(mark, serverPid), { timeout: 20_000, message: 'processes OpenCode left behind (opencode, the relay, node, npm)' }).toEqual([]);
  } finally {
    await hlg?.dispose();
    await model.stop();
  }
});
