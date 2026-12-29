#!/usr/bin/env node
/**
 * Visual QA: screenshot the real UI against a real server, in every theme and window size.
 *
 *   node scripts/screenshots.mjs <outDir> [--theme dark|light|both] [--size 1600x1000,1280x800]
 *                                         [--ui-dir <built ui>] [--only <regex>] [--jobs <n>]
 *
 *   node scripts/screenshots.mjs /tmp/hlg-shots                      # everything, 2 themes × 2 sizes
 *   node scripts/screenshots.mjs /tmp/hlg-shots --theme light --size 1280x800 --only 'inspector|menu'
 *   npm run build && node scripts/screenshots.mjs /tmp/hlg-shots --ui-dir dist/ui   # reuse a build
 *
 * Output: `<outDir>/<theme>-<W>x<H>/<nn>-<scene>.png` (plus `<outDir>/index.md`, a list of every file).
 * Open the folders side by side to compare dark / light and the two sizes.
 *
 * How it works (the same world the Playwright e2e tests use — see e2e/README.md):
 *
 * - **UI build.** By default the UI is built fresh with Vite into a temp folder (like
 *   e2e/global-setup.ts) and deleted at the end, so the pictures always show the current sources —
 *   `dist/ui` is NOT used by default because it is only as new as the last `npm run build`. Pass
 *   `--ui-dir <dir>` (e.g. `dist/ui` right after `npm run build`, or a folder from
 *   `npx vite build --outDir <dir>`) to skip the build (a few seconds).
 * - **Server + project.** Every theme × size combination gets its own temp project and real server
 *   (`startProject` from e2e/project.ts: `node --import tsx src/server/cli.ts <tmp> --port 0 --no-open
 *   --ui-dir <build>`, a private HALUGRAPH_HOME and git config), removed afterwards. Combinations run
 *   in parallel (`--jobs`, default: all of them).
 * - **The agent** is the project's own python client (`tools/cmd/halugraph-client`), scripted: it says
 *   hello, reports statuses / problems, asks questions and "compiles" by writing a small HTML build.
 * - *(OpenCode)* **The agent CLIs** the launcher finds are the fakes of e2e/fake-agents (`claude`, `codex`,
 *   `opencode`, copied into a temp folder first on the server's PATH and named by `HALUGRAPH_AGENT_PATH`), never a
 *   real one; the server runs with the OpenCode guards (`OPENCODE_DISABLE_AUTOUPDATE=1`,
 *   `OPENCODE_DISABLE_MODELS_FETCH=1`, `OPENCODE_CONFIG_CONTENT={"disabled_providers":["opencode"]}`), empty
 *   `XDG_*` folders and without `*_API_KEY` / `OPENCODE_AUTH_CONTENT` / `OPENCODE_CONFIG` (removed from this
 *   script's own environment at start), so OpenCode has no model set up until the `launcher` scene writes an
 *   `auth.json` into the temp data folder.
 * - *(M7, zip)* **`cloud-zip`** plays a hosted page on the local server: the page's path and `hosted` info are set in
 *   the store, `/_/api/*` is answered by the scene (`me`, the download check and mint) and the project's `/api/*` is
 *   routed back to the local server (`GET /api/agents/available` gains an `agentFiles` record), so the File menu's
 *   Download project as .zip…, its dialog (ready; the gateway's refusals 409 `busy` and 429; agent files) and the
 *   launcher's agent-files note render as on halugraph.com.
 * - *(halugraph AI, spec §13.17)* **`halugraph-ai`** plays a hosted page the same way: `/_/api/me` has `ai` and the
 *   fake `opencode` gains `halugraphAi` (`GET /api/agents/available` is rewritten): the card's Model for OpenCode group
 *   (halugraph AI and Your own AI, the note), a problem, the restart line, the status bar's Start agent menu, the
 *   "OpenCode stopped" toast and the Agent panel's notice.
 * - *(agent compiles, spec §7.5, §7.6)* **`agent-compile`**: the agent (the python client) gets a typed message, then
 *   `compile request`s: the info toast, the Agent chip and its tooltip, the card queued and built;
 *   **`agent-compile-dirty`** (minimal, separate): unsaved edits in the window → the warning that stays, then the
 *   warning changed in place once the compile was built without them.
 * - *(graphs by default, spec §7.3, §7.5)* **`graph-changes`**: the agent edits graphs with the python client: the cards, a refused
 *   undo, the path of subgraphs and its places, and the cards in the simple view, also 390 px wide.
 * - *(installers, spec §14.2, §14.7, §7.7)* **`welcome-missing`** answers `GET /api/dependencies` with a report of this
 *   OS where Git is missing, Python too old and no agent found (the Missing on this computer card); **`welcome-installed`**
 *   sets `ProjectInfo.install` in the store (an installed copy whose `current` moved on: the footer and the update
 *   toast; then three failed checks); **`stop-halugraph`** — always last, it stops this combination's server — runs
 *   File → Stop halugraph…, its question and the stopped status bar.
 * - **Scenes.** Each scene gets a fresh browser context (clean localStorage → default layout; theme and
 *   "tutorial invitation dismissed" preset), drives the UI through `window.__halugraph` and real mouse /
 *   keyboard input, and writes one or more PNGs. Server state (commits, compiles, problems) builds up
 *   across scenes in the order below, so empty states come first. A scene that fails is reported and
 *   the rest still run; the exit code is 1 when any scene failed.
 *
 * Requirements: `npx playwright install chromium`, python3, git (same as the e2e tests). Emoji in the
 * pictures (the ✨ in the project name) need a colour emoji font on the machine (Linux:
 * `fonts-noto-color-emoji`); without one they render as empty boxes — that is not a UI bug.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api';
import { chromium } from '@playwright/test';

register();
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { startProject, runClient, TUTORIAL_STORAGE_KEY } = await import(join(REPO, 'e2e', 'project.ts'));
// *(installers)* the dependency rows and texts of the desktop scenes
const { DESKTOP_TEXT, dependencyRow } = await import(join(REPO, 'src', 'shared', 'desktop.ts'));

// (OpenCode) nothing of the developer's own model setup reaches the servers this script starts (they inherit
// this process's environment): an API key or OpenCode's own variables would make the launcher see a model.
for (const k of Object.keys(process.env)) {
  if (/_API_KEY$/i.test(k) || ['OPENCODE_AUTH_CONTENT', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_CONFIG_DIR'].includes(k)) delete process.env[k];
}

// ---------------------------------------------------------------------------------------------- args

const USAGE = `usage: node scripts/screenshots.mjs <outDir> [--theme dark|light|both] [--size 1600x1000,1280x800]
                                   [--ui-dir <built ui>] [--only <regex>] [--jobs <n>]`;

function parseArgs(argv) {
  const opts = { outDir: null, themes: ['dark', 'light'], sizes: ['1600x1000', '1280x800'], uiDir: null, only: null, jobs: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) fail(`${a} needs a value`);
      return v;
    };
    if (a === '--help' || a === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else if (a === '--theme') {
      const t = val();
      if (!['dark', 'light', 'both'].includes(t)) fail(`--theme must be dark, light or both (got ${t})`);
      opts.themes = t === 'both' ? ['dark', 'light'] : [t];
    } else if (a === '--size') {
      opts.sizes = val().split(',').map((s) => s.trim()).filter(Boolean);
      for (const s of opts.sizes) if (!/^\d{3,5}x\d{3,5}$/.test(s)) fail(`--size wants WxH[,WxH…] (got ${s})`);
    } else if (a === '--ui-dir') opts.uiDir = resolve(val());
    else if (a === '--only') opts.only = new RegExp(val(), 'i');
    else if (a === '--jobs') opts.jobs = Number(val());
    else if (a.startsWith('--')) fail(`unknown option ${a}`);
    else if (!opts.outDir) opts.outDir = resolve(a);
    else fail(`unexpected argument ${a}`);
  }
  if (!opts.outDir) fail('missing <outDir>');
  return opts;
}

function fail(message) {
  console.error(`screenshots: ${message}\n${USAGE}`);
  process.exit(1);
}

// ------------------------------------------------------------------------------------------- helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The fake agent CLIs (e2e/fake-agents): every one the launcher knows, so no real agent is ever found. */
const FAKE_AGENT_FILES = ['fake-agent.mjs', 'claude', 'claude.cmd', 'codex', 'codex.cmd', 'opencode', 'opencode.cmd'];

/**
 * *(OpenCode)* A temp world for one server: the fake CLIs in `<dir>/bin` (first on its PATH, and
 * `HALUGRAPH_AGENT_PATH`), empty XDG folders (OpenCode's `auth.json` would go to `<dir>/data/opencode/`) and the
 * OpenCode guard variables (spec §11.9). `env` is passed to the server; `extraPath` puts the fakes first.
 */
function fakeAgentWorld() {
  const dir = mkdtempSync(join(tmpdir(), 'hlg-shots-agents-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const f of FAKE_AGENT_FILES) copyFileSync(join(REPO, 'e2e', 'fake-agents', f), join(bin, f)); // keeps the sh wrappers' mode
  const xdg = Object.fromEntries(['data', 'config', 'state', 'cache'].map((k) => [`XDG_${k.toUpperCase()}_HOME`, join(dir, k)]));
  for (const d of Object.values(xdg)) mkdirSync(d);
  return {
    dir,
    extraPath: [bin],
    /** Where OpenCode keeps its sign-ins: writing it = "a model is set up" (spec §11.6). */
    authFile: join(xdg.XDG_DATA_HOME, 'opencode', 'auth.json'),
    env: {
      ...xdg,
      HALUGRAPH_AGENT_PATH: bin,
      HLG_FAKE_NODE: process.execPath,
      HLG_FAKE_AGENT_LOG: join(dir, 'launches.jsonl'),
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_CONFIG_CONTENT: '{"disabled_providers":["opencode"]}',
    },
  };
}

/** A small, colourful "built app" for the Preview panel. */
const BUILD_HTML = `<!doctype html><meta charset="utf-8"><title>Neon synth</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(circle at 30% 20%,#3b1d6e,#0d0b1a 70%);color:#f4ecff;font:16px system-ui,sans-serif}
.card{padding:32px 40px;border-radius:18px;background:#ffffff14;backdrop-filter:blur(6px);text-align:center;box-shadow:0 10px 40px #0008}
h1{margin:0 0 8px;font-size:34px;letter-spacing:.02em}button{margin-top:18px;padding:10px 22px;border:0;border-radius:999px;background:#ff5fa2;color:#fff;font-size:15px}
input{width:220px;accent-color:#7ee7ff}</style>
<div class="card"><h1>Neon synth ✨</h1><div>Play the keys, turn the cutoff.</div><p><input type="range" value="60"></p><button>Play</button></div>`;

const IDEAS_GRAPH = `description: Ideas board — sketches for the next app
nodes:
  - id: note
    type: comment
    action: |
      Ideas

      - A glowing button that counts clicks
      - A slider that tints the page
    position: { x: 40, y: 40 }
    size: { width: 320, height: 180 }
    inputs: []
    outputs: []
  - id: button
    type: ui/button
    action: A big round button that glows when pressed.
    position: { x: 420, y: 40 }
    inputs:
      - name: label
        connection: ""
    outputs:
      - name: clicked
        connection: label.text
      - name: element
        connection: app.content
  - id: label
    type: ui/label
    position: { x: 420, y: 260 }
    inputs:
      - name: text
        connection: ""
    outputs:
      - name: element
        connection: app.content
  - id: app
    type: output
    action: Centre everything on a deep purple page.
    position: { x: 760, y: 80 }
    inputs:
      - name: content
        connection: ""
      - name: title
        connection: ""
      - name: style
        connection: ""
    outputs: []
`;

/** A graph with problems the validator finds (unknown type, unknown port). */
const BROKEN_GRAPH = `description: Broken on purpose — shows validation problems
nodes:
  - id: mystery
    type: fx/does-not-exist
    position: { x: 40, y: 40 }
    inputs: []
    outputs:
      - name: out
        connection: app.nowhere
  - id: app
    type: output
    position: { x: 400, y: 40 }
    inputs:
      - name: content
        connection: ""
      - name: title
        connection: ""
      - name: style
        connection: ""
    outputs: []
`;

// ------------------------------------------------------------------------------------------- scenes

/**
 * Every scene: `{ name, fresh?: false, tutorial?: true, chat?: true, run(s) }` (`chat`: in the view the app decides). `s` is the
 * scene context (see `makeScene`); `s.shot(label?)` writes `<nn>-<name>[-<label>].png`.
 */
const SCENES = [
  // ---- empty / first-run states (nothing happened on the server yet)
  {
    name: 'welcome-first-visit',
    tutorial: true,
    async run(s) {
      await s.open();
      await s.page.getByRole('region', { name: 'New to halugraph?' }).waitFor({ timeout: 5000 }).catch(() => {});
      await s.shot();
    },
  },
  {
    name: 'welcome',
    async run(s) {
      await s.open();
      await s.shot();
      await s.panelShot('welcome');
    },
  },
  // ---- (installers, spec §14.2) the Missing on this computer card: Git missing, Python too old, no agent
  {
    name: 'welcome-missing',
    async run(s) {
      const os = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : 'linux';
      const rows = [
        dependencyRow('node', os, { status: 'ok', found: process.versions.node }),
        dependencyRow('git', os, { status: 'missing' }),
        dependencyRow('python', os, { status: 'old', found: '3.7.9' }),
        dependencyRow('agent', os, { status: 'missing' }),
      ];
      const report = { rows, ok: false, os, checkedAt: new Date().toISOString() };
      await s.page.route(/\/api\/dependencies(\?|$)/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(report) }));
      await s.open();
      const welcome = s.panel('welcome');
      const card = welcome.getByTestId('welcome-missing');
      await card.waitFor();
      await card.scrollIntoViewIfNeeded();
      await s.settle(300);
      await s.shot();
      await s.panelShot('welcome');
    },
  },
  // ---- (installers, spec §14.7) an installed copy: the footer and the "update ready" toast, then failed checks
  {
    name: 'welcome-installed',
    async run(s) {
      await s.open();
      const setInstall = (install) =>
        s.hlg((h, inst) => {
          const st = h.store.getState();
          h.store.setState({ server: { ...st.server, project: { ...st.server.project, install: inst } } });
        }, install);
      await setInstall({ release: '0.1.0-1a4dd61', current: '0.1.0-2b5ee72', autoUpdate: true, lastCheck: new Date().toISOString(), lastResult: 'installed', failures: 0 });
      const footer = s.panel('welcome').getByTestId('welcome-install-footer');
      await footer.waitFor();
      await footer.scrollIntoViewIfNeeded();
      await s.page.getByText(DESKTOP_TEXT.updateReady.replace('<R>', '0.1.0-2b5ee72').slice(0, 40)).first().waitFor({ timeout: 5000 }).catch(() => {});
      await s.settle(300);
      await s.shot('update-ready');
      await s.panelShot('welcome', 'footer');
      await setInstall({ release: '0.1.0-1a4dd61', current: '0.1.0-1a4dd61', autoUpdate: true, lastCheck: new Date().toISOString(), lastResult: 'failed', failures: 3, lastError: 'halugraph.com could not be reached' });
      await s.settle(300);
      await footer.scrollIntoViewIfNeeded();
      await s.panelShot('welcome', 'footer-failed');
    },
  },
  {
    name: 'empty-panels',
    async run(s) {
      await s.open();
      for (const id of ['problems', 'compiles', 'history', 'agent', 'preview']) {
        await s.showPanel(id);
        await s.settle(250);
        await s.panelShot(id, id);
      }
      await s.showPanel('inspector');
      await s.panelShot('inspector', 'inspector-nothing');
    },
  },
  // ---- spec §7.1: the main area never collapses — its last tab closed, it keeps its place and shows the placeholder
  // (the faint mark, commands with their keys) without a tab strip; a focused command; compact in a small window
  {
    name: 'main-area-empty',
    async run(s) {
      await s.open();
      await s.page.getByRole('button', { name: 'Close Welcome', exact: true }).click();
      const placeholder = s.page.getByTestId('main-area-placeholder');
      await placeholder.waitFor();
      await s.settle(300);
      await s.shot();
      await placeholder.getByRole('button', { name: 'Go to graph or node type' }).focus();
      await s.page.keyboard.press('Shift+Tab');
      await s.page.keyboard.press('Tab');
      await placeholder.getByRole('button', { name: 'New graph' }).hover();
      await s.settle(200);
      await s.elementShot(placeholder, 'placeholder');
      for (const [w, h] of [[900, 560], [760, 480]]) {
        await s.page.setViewportSize({ width: w, height: h });
        await s.settle(400);
        await s.shot(`${w}x${h}`);
      }
    },
  },
  // ---- (OpenCode, spec §11.6) the launcher with the three fake CLIs: OpenCode without a model (its hints, the
  // model note, the status bar menu, the launch without the first prompt and its 25 s hint), then with one
  {
    name: 'launcher',
    async run(s) {
      await s.open();
      await s.showPanel('agent');
      const launcher = s.panel('agent').getByTestId('agent-launcher');
      const opencode = launcher.getByRole('radio', { name: /OpenCode/ });
      await opencode.filter({ hasText: /Ready/ }).waitFor({ timeout: 20_000 });
      await s.settle(300);
      await s.panelShot('agent', 'claude-ready');
      await opencode.click();
      await s.settle(300);
      await s.shot('opencode-no-model');
      await s.panelShot('agent', 'opencode-no-model');
      // the hints above Start and the model note under it (the info column scrolls in a small window)
      await launcher.getByTestId('launcher-trust').scrollIntoViewIfNeeded();
      await s.settle(200);
      await s.panelShot('agent', 'opencode-no-model-start');
      // the whole card where it has room: Welcome's Agent section (the choice is shared)
      const welcomeLauncher = s.panel('welcome').getByTestId('agent-launcher');
      await welcomeLauncher.getByRole('button', { name: 'Start OpenCode' }).scrollIntoViewIfNeeded();
      await s.settle(300);
      await s.panelShot('welcome', 'launcher-opencode-no-model');
      // Manual: the connect card, with "Using Codex? …" and "Using OpenCode? …"
      await welcomeLauncher.getByRole('radio', { name: /Manual/ }).click();
      await welcomeLauncher.getByTestId('agent-connect-opencode').scrollIntoViewIfNeeded();
      await s.settle(300);
      await s.panelShot('welcome', 'launcher-manual');
      await opencode.click();
      // the status bar's Start agent menu: the three agents and Manual
      await s.page.getByTestId('status-start-agent').click();
      const menu = s.page.getByRole('menu', { name: 'Start agent' });
      await menu.getByRole('menuitem', { name: /OpenCode/ }).filter({ hasText: /Ready/ }).waitFor();
      await s.settle(300);
      await s.shot('statusbar-menu');
      await s.page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
      // Start without a model: plain `opencode`; the progress says what to type
      await launcher.getByRole('button', { name: 'Start OpenCode' }).click();
      // the launch opens and focuses its terminal tab in the bottom group: focus the Agent panel again
      await s.page.getByRole('tab', { name: /OpenCode/ }).first().waitFor({ timeout: 20_000 }).catch(() => {});
      await s.settle(400);
      await s.showPanel('agent');
      const progress = s.panel('agent').getByTestId('launcher-progress');
      await progress.getByTestId('launcher-type-prompt').waitFor({ timeout: 20_000 });
      await s.settle(600);
      await s.shot('opencode-type-prompt');
      await progress.getByTestId('launcher-type-prompt').scrollIntoViewIfNeeded();
      await s.settle(200);
      await s.panelShot('agent', 'opencode-type-prompt');
      // after 25 s without a hello the warning repeats it
      await progress.getByTestId('launcher-slow').waitFor({ timeout: 40_000 });
      await progress.getByTestId('launcher-slow').scrollIntoViewIfNeeded();
      await s.settle(300);
      await s.panelShot('agent', 'opencode-type-prompt-slow');
      await s.endAgentTerminals();
      await progress.getByRole('button', { name: 'Hide' }).click();
      // a model set up (OpenCode's auth.json): Start passes the prompt, no hint
      mkdirSync(dirname(s.world.authFile), { recursive: true });
      writeFileSync(s.world.authFile, '{"fake":{"type":"api","key":"x"}}\n');
      await s.recheckAgents();
      await s.open();
      await s.showPanel('agent');
      await s.panel('agent').getByRole('radio', { name: /OpenCode/ }).filter({ hasText: /Ready/ }).waitFor({ timeout: 20_000 });
      await s.panel('agent').getByRole('radio', { name: /OpenCode/ }).click();
      await s.panel('agent').getByTestId('launcher-trust').scrollIntoViewIfNeeded();
      await s.settle(300);
      await s.panelShot('agent', 'opencode-ready');
      // back to no model for the later scenes
      rmSync(s.world.authFile, { force: true });
      await s.recheckAgents();
    },
  },
  {
    name: 'explorer',
    async run(s) {
      await s.open();
      await s.showPanel('explorer');
      const ex = s.panel('explorer');
      const folder = ex.getByRole('treeitem', { name: /examples/ }).first();
      if (await folder.count()) {
        const expanded = await folder.getAttribute('aria-expanded');
        if (expanded === 'false') await folder.click();
      }
      await s.settle(200);
      await s.shot();
      await s.panelShot('explorer');
      const filter = ex.getByRole('textbox').first();
      if (await filter.count()) {
        await filter.fill('zzz no such thing');
        await s.settle(200);
        await s.panelShot('explorer', 'no-match');
      }
    },
  },
  {
    name: 'library',
    async run(s) {
      await s.open();
      await s.showPanel('library');
      await s.settle(200);
      await s.panelShot('library');
      const search = s.panel('library').getByPlaceholder(/Search node types/);
      await search.fill('osc');
      await s.settle(250);
      await s.panelShot('library', 'search');
      await search.fill('zzz no such node');
      await s.settle(250);
      await s.panelShot('library', 'no-results');
    },
  },
  // ---- graphs
  {
    name: 'graph-main',
    async run(s) {
      await s.open();
      await s.openGraph('main');
      await s.shot();
    },
  },
  {
    name: 'graph-synth',
    async run(s) {
      await s.open();
      await s.openGraph('examples/synth');
      await s.shot();
      await s.select('examples/synth', ['osc']);
      await s.settle(200);
      await s.shot('selected');
      // the fitted view of a wide graph is small: look at the nodes up close too
      const zoomIn = s.page.locator('[data-tour="graph:examples/synth"] .react-flow__controls-zoomin');
      for (let i = 0; i < 4; i++) await zoomIn.click();
      await s.settle(400);
      await s.shot('zoomed');
    },
  },
  {
    name: 'graph-poly-synth',
    async run(s) {
      await s.open();
      await s.openGraph('examples/poly-synth');
      await s.shot();
    },
  },
  {
    name: 'inspector',
    async run(s) {
      await s.open();
      await s.openGraph('examples/synth');
      await s.showPanel('inspector');
      await s.select('examples/synth', []);
      await s.settle(150);
      await s.shot('nothing');
      await s.select('examples/synth', ['filter']);
      await s.settle(200);
      await s.shot('one');
      await s.panelShot('inspector', 'one-panel');
      await s.select('examples/synth', ['osc', 'filter', 'vca']);
      await s.settle(200);
      await s.panelShot('inspector', 'multi');
      await s.openGraph('examples/poly-synth');
      await s.showPanel('inspector');
      await s.select('examples/poly-synth', ['voice1']);
      await s.settle(200);
      await s.panelShot('inspector', 'subgraph');
      await s.openGraph('main');
      await s.showPanel('inspector');
      await s.select('main', ['start']);
      await s.settle(200);
      await s.panelShot('inspector', 'comment');
      await s.select('main', ['app']);
      await s.settle(200);
      await s.panelShot('inspector', 'output');
    },
  },
  {
    name: 'context-menus',
    async run(s) {
      await s.open();
      const canvas = await s.openGraph('examples/synth');
      const menu = s.page.getByRole('menu');
      // canvas
      const spot = await s.emptySpot(canvas);
      await s.page.mouse.click(spot.x, spot.y, { button: 'right' });
      await menu.first().waitFor();
      await s.shot('canvas');
      await s.page.keyboard.press('Escape');
      await menu.first().waitFor({ state: 'hidden' });
      await s.page.locator('.MuiBackdrop-root').waitFor({ state: 'detached' }).catch(() => {});
      // node
      const header = canvas.locator('.react-flow__node[data-id="filter"] .hlg-node__header');
      const hb = await header.boundingBox();
      await s.page.mouse.click(hb.x + hb.width / 2, hb.y + hb.height / 2, { button: 'right' });
      await menu.first().waitFor();
      await s.shot('node');
      await s.page.keyboard.press('Escape');
      await menu.first().waitFor({ state: 'hidden' });
      await s.page.locator('.MuiBackdrop-root').waitFor({ state: 'detached' }).catch(() => {});
      // edge
      const p = await s.edgePoint(canvas, 'env.0->vca.1');
      await s.page.mouse.click(p.x, p.y, { button: 'right' });
      await menu.first().waitFor();
      await s.shot('edge');
      await s.page.keyboard.press('Escape');
      await menu.first().waitFor({ state: 'hidden' });
      await s.page.locator('.MuiBackdrop-root').waitFor({ state: 'detached' }).catch(() => {});
      // port
      const port = await s.center(s.handle(canvas, 'filter', 'in:1'));
      await s.page.mouse.click(port.x, port.y, { button: 'right' });
      await menu.first().waitFor();
      await s.shot('port');
      await s.page.keyboard.press('Escape');
    },
  },
  {
    name: 'quick-add',
    async run(s) {
      await s.open();
      const canvas = await s.openGraph('examples/synth');
      const spot = await s.emptySpot(canvas);
      await s.page.mouse.dblclick(spot.x, spot.y);
      await s.page.getByTestId('quick-add').waitFor();
      await s.settle(150);
      await s.shot();
      await s.page.keyboard.type('osc');
      await s.settle(200);
      await s.shot('typed');
      await s.page.keyboard.type('zzzz');
      await s.settle(200);
      await s.shot('no-match');
    },
  },
  {
    name: 'rewire-ghost',
    async run(s) {
      await s.open();
      const canvas = await s.openGraph('examples/synth');
      const from = await s.center(s.handle(canvas, 'app', 'in:0'));
      const to = await s.emptySpot(canvas);
      await s.page.mouse.move(from.x, from.y);
      await s.page.mouse.down({ button: 'right' });
      await s.page.mouse.move(from.x - 20, from.y + 30, { steps: 5 });
      await s.page.mouse.move(to.x, to.y, { steps: 12 });
      await s.page.getByTestId('ghost-wires').waitFor();
      await s.settle(100);
      await s.shot();
      await s.page.keyboard.press('Escape');
      await s.page.mouse.up({ button: 'right' });
    },
  },
  {
    name: 'source-view',
    async run(s) {
      await s.open();
      await s.openGraph('examples/synth');
      await s.page.getByRole('toolbar', { name: 'Graph examples/synth' }).getByRole('button', { name: 'Source (YAML)' }).click();
      await s.page.locator('[data-testid="graph-source"] .cm-content').waitFor();
      await s.settle(300);
      await s.shot();
    },
  },
  {
    name: 'nodetype-editor',
    async run(s) {
      await s.open();
      await s.hlg((hlg) => hlg.workbench.openNodeType('audio/filter'));
      const editor = s.page.locator('[data-tour="node:audio/filter"]');
      await editor.getByRole('heading', { level: 1 }).waitFor();
      await s.settle(300);
      await s.shot('form');
      await editor.getByRole('tab', { name: 'YAML' }).click();
      await editor.locator('.cm-content').waitFor();
      await s.settle(300);
      await s.shot('yaml');
      await s.hlg((hlg) => hlg.workbench.openNodeType('ui/button'));
      await s.page.locator('[data-tour="node:ui/button"]').getByRole('heading', { level: 1 }).waitFor();
      await s.settle(300);
      await s.shot('button-form');
    },
  },
  {
    name: 'docs',
    async run(s) {
      await s.open();
      await s.hlg((hlg) => hlg.workbench.openDocs());
      await s.page.locator('[data-tour="docs:index"]').getByRole('article').waitFor();
      await s.settle(300);
      await s.shot('index');
      await s.hlg((hlg) => hlg.workbench.openDocs('editor'));
      await s.page.locator('[data-tour="docs:editor"]').getByRole('article').waitFor();
      await s.settle(300);
      await s.shot('editor-page');
      await s.hlg((hlg) => hlg.workbench.openDocs('node-reference'));
      await s.page.locator('[data-tour="docs:node-reference"]').getByRole('article').waitFor();
      await s.settle(400);
      await s.shot('node-reference');
    },
  },
  {
    name: 'overlays',
    async run(s) {
      await s.open();
      await s.openGraph('examples/synth');
      await s.command('edit.commandPalette');
      await s.page.getByRole('dialog').waitFor();
      await s.settle(200);
      await s.shot('command-palette');
      await s.page.keyboard.type('comp');
      await s.settle(200);
      await s.shot('command-palette-typed');
      await s.page.keyboard.press('Escape');
      await s.settle(200);
      await s.command('file.quickOpen');
      await s.page.getByRole('dialog').waitFor();
      await s.settle(200);
      await s.shot('quick-open');
      await s.page.keyboard.type('syn');
      await s.settle(200);
      await s.shot('quick-open-typed');
      await s.page.keyboard.press('Escape');
      await s.settle(200);
      await s.command('help.shortcuts');
      await s.page.getByRole('dialog').waitFor();
      await s.settle(300);
      await s.shot('shortcuts');
    },
  },
  {
    name: 'menus',
    async run(s) {
      await s.open();
      await s.openGraph('main');
      for (const m of ['File', 'Edit', 'View', 'Run', 'Help']) {
        const btn = s.page.getByRole('navigation', { name: 'Main menu' }).getByRole('button', { name: m });
        if (!(await btn.count())) continue;
        await btn.click();
        await s.page.getByRole('menu').first().waitFor();
        await s.settle(150);
        await s.shot(m.toLowerCase());
        await s.page.keyboard.press('Escape');
        await s.page.getByRole('menu').first().waitFor({ state: 'hidden' });
      }
    },
  },
  // ---- server state from here on
  {
    name: 'toasts',
    async run(s) {
      await s.open();
      await s.openGraph('main');
      await s.hlg((hlg) => {
        hlg.notify('Saved — commit 1a2b3c4', 'success');
        hlg.notify('The agent is not connected yet. Start Claude Code in the project folder.', 'warning', { title: 'Compile queued' });
        hlg.notify('vite build failed: see Problems', 'error', { title: 'Build 20260929-101500 failed' });
      });
      await s.settle(400);
      await s.shot();
    },
  },
  {
    name: 'history',
    async run(s) {
      await s.api.put('/api/graph?name=sketches/ideas', { text: IDEAS_GRAPH });
      await s.api.post('/api/save', { message: 'Sketch an ideas board ✨' });
      await s.api.put('/api/graph?name=sketches/broken', { text: BROKEN_GRAPH });
      await s.api.post('/api/save', { message: 'Add a broken graph (on purpose)' });
      await s.open();
      await s.showPanel('history');
      await s.settle(400);
      await s.shot();
      await s.panelShot('history');
    },
  },
  {
    name: 'graph-ideas',
    async run(s) {
      await s.open();
      await s.openGraph('sketches/ideas');
      await s.shot();
    },
  },
  {
    name: 'problems',
    async run(s) {
      await s.client(['error', 'The app needs a title ✨', '--graph', 'main', '--node', 'app', '--code', 'no-title']);
      await s.client(['error', 'Cutoff range is too narrow to hear', '--graph', 'examples/synth', '--node', 'cutoff', '--severity', 'warning']);
      await s.client(['error', 'Consider a reverb after the gain', '--graph', 'examples/synth', '--node', 'vca', '--severity', 'info']);
      await s.client(['error', 'No such port', '--graph', 'main', '--node', 'app', '--port', 'sparkle', '--side', 'input']);
      await s.open();
      await s.showPanel('problems');
      await s.settle(400);
      await s.shot();
      await s.panelShot('problems');
      await s.openGraph('sketches/broken');
      await s.settle(200);
      await s.shot('broken-graph');
    },
  },
  {
    name: 'agent',
    async run(s) {
      await s.open();
      await s.showPanel('agent');
      await s.settle(200);
      await s.panelShot('agent', 'before-hello'); // "No agent connected": client calls before the first hello / wait do not count as presence (spec §6.4)
      await s.client(['hello', '--name', 'Claude Code']);
      await s.client(['log', 'Reading graphs/examples/synth.yml…']);
      await s.client(['status', 'plan', 'Planning the modules', '--progress', '0.4']);
      await s.client(['notify', 'All wired up', '--level', 'success', '--title', 'Done']);
      await s.client(['log', 'Generated 7 node modules']);
      await s.page.getByRole('textbox', { name: 'Message to the agent' }).fill('Make the button glow ✨');
      const waiting = s.client(['wait', '--timeout', '4'], { timeoutMs: 20_000 });
      await s.panel('agent').getByTestId('agent-presence').filter({ hasText: /ready/ }).waitFor({ timeout: 5000 }).catch(() => {});
      await s.settle(300);
      await s.shot('connected');
      await s.panelShot('agent', 'connected-panel');
      await waiting;
      await s.client(['status', 'plan', '--clear']);
    },
  },
  {
    name: 'agent-dialogs',
    async run(s) {
      await s.open();
      await s.openGraph('examples/synth');
      const plan = await s.client([
        'dialog',
        '--title',
        'Plan: neon synth',
        '--markdown',
        '## What I will build\n\n1. A **keyboard** that plays an oscillator\n2. A low-pass **filter** on a slider\n3. A glowing page\n\n```\nkb → mtof → osc → filter → vca → dac\n```\n\nShall I go ahead?',
        '--action',
        'Change the plan',
        '--action',
        'Build it', // the last action is the primary one (spec §7)
        '--no-wait',
      ]);
      await s.page.getByRole('dialog').waitFor();
      await s.settle(300);
      await s.shot('plan');
      await s.page.getByRole('dialog').getByRole('button', { name: /Later/ }).click();
      await s.settle(200);
      const asked = s.client(['ask', 'What should the slider control? The **cutoff**, the **volume**, or something else?', '--title', 'Which slider?', '--choice', 'Cutoff', '--choice', 'Volume', '--input', '--timeout', '3'], { timeoutMs: 20_000 });
      await s.page.getByRole('dialog').filter({ hasText: 'Which slider?' }).waitFor();
      await s.settle(300);
      await s.shot('question');
      const askedRes = await asked;
      await s.page.keyboard.press('Escape').catch(() => {});
      // *(Agent says)* a message to read: one OK, no text field → "Agent says"
      const said = await s.client([
        'dialog',
        '--title',
        'What I changed',
        '--markdown',
        'I wired a **reverb** after the filter and renamed `slider1` to `cutoff`.\n\n- Wet/dry mix on a new slider\n- The glow follows the cutoff\n\nPress **F5** to try it.',
        '--no-wait',
      ]);
      await s.page.getByRole('dialog').filter({ hasText: 'What I changed' }).waitFor();
      await s.settle(300);
      await s.shot('says');
      await s.page.getByRole('dialog').getByRole('button', { name: /Later/ }).click();
      await s.settle(200);
      await s.showPanel('agent');
      // the list sits below the launcher while no agent is connected: bring it into view
      await s.page.locator('[data-tour="agent"]').getByRole('list', { name: /Open questions|Messages to read/ }).scrollIntoViewIfNeeded();
      await s.settle(300);
      await s.shot('waiting'); // the status bar: "2 questions · 1 message"
      await s.panelShot('agent', 'open-questions');
      // withdraw what is still open, so later scenes start without dialogs
      await s.client(['dialog-cancel', plan.json.dialog.id]).catch(() => {});
      await s.client(['dialog-cancel', said.json.dialog.id]).catch(() => {});
      const pending = askedRes.json?.dialogId;
      if (pending) await s.client(['dialog-cancel', pending]).catch(() => {});
    },
  },
  {
    name: 'compiles',
    async run(s) {
      await s.client(['hello', '--name', 'Claude Code']);
      // failed
      const failed = await s.startCompile();
      await s.client(['compile', 'progress', failed, 'Running vite build', '--progress', '0.8']);
      await s.client(['compile', 'done', failed, '--failed', '--summary', 'vite build failed: see Problems']);
      // cancelled
      const cancelled = await s.startCompile();
      await s.api.post('/api/compile/cancel', { id: cancelled });
      await s.client(['wait', '--timeout', '1']).catch(() => {});
      // succeeded, with a build
      const ok = await s.startCompile();
      await s.client(['compile', 'progress', ok, 'Generating modules', '--progress', '0.5']);
      const build = join(s.root, 'agents', 'compiles', 'build', ok);
      mkdirSync(build, { recursive: true });
      writeFileSync(join(build, 'index.html'), BUILD_HTML);
      await s.client(['compile', 'done', ok, '--summary', 'neon synth: keyboard, filter, glow']);
      // running (left running for the pictures, cancelled at the end)
      const running = await s.startCompile();
      await s.client(['compile', 'progress', running, 'Generating node modules (4/7)', '--progress', '0.57']);
      await s.open();
      await s.openGraph('examples/synth');
      await s.showPanel('compiles');
      await s.settle(500);
      await s.shot('running');
      await s.panelShot('compiles');
      await s.api.post('/api/compile/cancel', { id: running });
      await s.client(['wait', '--timeout', '1']).catch(() => {});
      await s.settle(500);
      await s.panelShot('compiles', 'done');
    },
  },
  {
    name: 'preview',
    async run(s) {
      await s.ensureBuild();
      await s.open();
      await s.showPanel('preview');
      await s.page.frameLocator('[data-tour="preview"] iframe').locator('h1').waitFor({ timeout: 8000 }).catch(() => {});
      await s.settle(500);
      await s.shot();
      await s.panelShot('preview');
    },
  },
  {
    // the Preview turned off (no frame: the app does not run there), wide and narrow, and with a compile running
    name: 'preview-off',
    async run(s) {
      await s.ensureBuild();
      await s.open();
      await s.showPanel('preview');
      const preview = s.panel('preview');
      // the toggle's name is stable (aria-pressed = on); its tooltip says what a click does
      const toggle = preview.getByRole('button', { name: 'Run the app in the Preview', exact: true });
      await toggle.click();
      await preview.getByTestId('preview-off').waitFor();
      await s.page.mouse.move(0, 0); // no hover / tooltip on the toggle in the first pictures
      await s.settle(400);
      await s.shot();
      await s.panelShot('preview');
      await toggle.hover();
      await s.page.getByRole('tooltip').waitFor({ timeout: 3000 }).catch(() => {});
      await s.settle(300);
      await s.panelShot('preview', 'toggle-tooltip');
      await s.page.mouse.move(0, 0);
      const id = await s.startCompile();
      await s.client(['compile', 'progress', id, 'Generating node modules (3/7)', '--progress', '0.42']);
      await preview.getByTestId('preview-building').waitFor({ timeout: 8000 }).catch(() => {});
      await s.settle(400);
      await s.panelShot('preview', 'building');
      await s.api.post('/api/compile/cancel', { id });
      await s.client(['wait', '--timeout', '1']).catch(() => {});
      // Compiles while the Preview is off: the build it would show is marked only quietly
      await s.showPanel('compiles');
      await s.settle(400);
      await s.panelShot('compiles', 'preview-off');
      // a narrow window: a narrow Preview panel (toolbar crowding, wrapping)
      const vp = s.page.viewportSize();
      await s.page.setViewportSize({ width: 860, height: vp.height });
      await s.settle(600);
      await s.shot('narrow');
      await s.panelShot('preview', 'narrow');
      await s.page.setViewportSize(vp);
    },
  },
  // ---- (agent compiles, spec §7.5, §7.6) a compile the agent requested while it handled the artist's typed message:
  // the info toast, the Agent chip (Compiles and the card) with its tooltip, the card once built
  {
    name: 'agent-compile',
    async run(s) {
      await s.open();
      await s.openGraph('main');
      await s.agentTurn('Make the title pink and compile ✨', { graph: 'main' });
      const req = await s.client(['compile', 'request', '--reason', 'Made the title pink']);
      const id = req.json.compile.id;
      const toast = s.page.getByRole('status').filter({ hasText: 'The agent requested a compile of "main"' });
      await toast.waitFor({ timeout: 8000 });
      await toast.hover(); // hovering pauses the auto-hide while the pictures are taken
      await s.settle(300);
      await s.shot('toast');
      await s.elementShot(toast, 'toast-only');
      await s.page.mouse.move(0, 0);
      await s.showPanel('compiles');
      await s.panel('compiles').getByTestId('compile-by-agent').first().hover();
      await s.page.getByRole('tooltip').waitFor({ timeout: 3000 }).catch(() => {});
      await s.settle(300);
      await s.panelShot('compiles', 'chip-tooltip');
      await s.page.mouse.move(0, 0);
      await s.showPanel('agent');
      await s.panel('agent').locator(`[data-testid="timeline-compile"][data-compile-id="${id}"]`).waitFor({ timeout: 5000 }).catch(() => {});
      await s.settle(400);
      await s.panelShot('agent', 'card-queued');
      await s.agentBuilds(id, 'pink title, same glow');
      await s.settle(600);
      await s.panelShot('agent', 'card-built');
    },
  },
  {
    // the agent's changes of the graphs: the cards, a refused undo, the path of subgraphs, and the
    // same conversation in the simple view, also in a narrow window
    name: 'graph-changes',
    async run(s) {
      await s.open();
      await s.openGraph('main');
      await s.agentTurn('Add an echo after the synth, and a note about it', { graph: 'main' });
      const edit = (summary, ops) => s.client(['edit', '--ops', JSON.stringify({ summary, ops })]);
      const port = (name) => ({ name });
      await edit('Added an echo', [
        { op: 'create_graph', graph: 'fx/echo', description: 'Repeats the sound, softer each time' },
        { op: 'add_node', graph: 'fx/echo', node: { id: 'in', type: 'graph-input', outputs: [port('sound')] } },
        { op: 'add_node', graph: 'fx/echo', node: { id: 'delay', type: 'freeform', action: 'Repeat every 300 ms, three times, each softer', inputs: [port('sound')], outputs: [port('sound')] } },
        { op: 'add_node', graph: 'fx/echo', node: { id: 'out', type: 'graph-output', inputs: [port('sound')] } },
        { op: 'connect', graph: 'fx/echo', from: 'in.sound', to: 'delay.sound' },
        { op: 'connect', graph: 'fx/echo', from: 'delay.sound', to: 'out.sound' },
        { op: 'add_node', graph: 'main', node: { id: 'echo', type: 'subgraph', graph: 'fx/echo', action: 'Echo of the synth' } },
        { op: 'add_node', graph: 'main', node: { id: 'echo-2', type: 'subgraph', graph: 'fx/echo', action: 'A second, longer echo' } },
      ]);
      await edit('Noted why there are two echoes', [{ op: 'add_node', graph: 'main', node: { id: 'why', type: 'comment', action: 'Two echoes: one short, one long' } }]);
      await s.showPanel('agent');
      const card = (name) => s.page.getByRole('group', { name, exact: true });
      await card('Noted why there are two echoes').waitFor({ timeout: 8000 });
      await card('Added an echo').getByRole('button', { name: 'Show' }).click();
      await s.settle(600);
      await s.shot('cards');
      await s.hlg((hlg) => {
        const st = hlg.store.getState();
        st.updateGraph('main', (g) => ({ ...g, nodes: g.nodes.map((n) => (n.id === 'why' ? { ...n, action: 'My own words' } : n)) }));
        return st.save();
      });
      await card('Noted why there are two echoes').getByRole('button', { name: 'Undo', exact: true }).click();
      await s.settle(400);
      await s.panelShot('agent', 'refused-saved');
      await s.page.locator('[data-tour="graph:main"]').getByTestId('graph-canvas').focus();
      await s.hlg((hlg) => hlg.store.getState().setSelection({ graph: 'main', nodes: ['echo'], edges: [] }));
      await s.page.keyboard.press('Control+ArrowDown');
      await s.settle(500);
      await s.shot('path');
      await s.page.getByRole('button', { name: 'used in 2 places' }).click();
      await s.settle(300);
      await s.shot('places');
      await s.page.keyboard.press('Escape');
      await edit('Made the echo longer', [{ op: 'set_node', graph: 'fx/echo', id: 'delay', set: { action: 'Repeat every 500 ms' } }]);
      await card('Made the echo longer').getByRole('button', { name: 'Undo', exact: true }).click();
      await card('Undid: Made the echo longer').waitFor({ timeout: 5000 });
      await s.settle(400);
      await s.panelShot('agent', 'undone');
      await edit('Made the echo softer', [{ op: 'set_node', graph: 'fx/echo', id: 'delay', set: { action: 'Repeat every 400 ms' } }]);
      await s.page.getByRole('button', { name: 'View', exact: true }).click();
      await s.settle(300);
      await s.shot('view-menu');
      await s.page.getByRole('menuitemcheckbox', { name: /Simple view/ }).click();
      await card('Made the echo softer').waitFor({ timeout: 5000 });
      await s.settle(500);
      await s.shot('simple');
      await s.page.setViewportSize({ width: 390, height: 844 });
      await s.settle(500);
      await s.shot('phone'); // narrower than 768 px: the phone form (spec §7.1)
    },
  },
  {
    // a minimal separate scene: the window has unsaved edits when the agent requests its compile — the warning that
    // stays, then the same warning, changed in place, once the compile was built without those edits
    name: 'agent-compile-dirty',
    async run(s) {
      await s.open();
      await s.openGraph('examples/synth');
      await s.agentTurn('Add a reverb after the filter and compile');
      // the artist goes on editing while the agent works (not saved)
      await s.hlg((hlg) => {
        const st = hlg.store.getState();
        st.updateGraph('examples/synth', (doc) => ({ ...doc, description: `${doc.description} (louder)` }));
        st.setHlg({ description: 'A neon synth, now with reverb' });
      });
      const req = await s.client(['compile', 'request', '--reason', 'Added a reverb after the filter']);
      const id = req.json.compile.id;
      const warning = s.page.getByRole('status').filter({ hasText: `Compile ${id} leaves out your unsaved changes` });
      await warning.waitFor({ timeout: 8000 });
      await s.settle(300);
      await s.shot('warning');
      await s.elementShot(warning, 'warning-only');
      await s.agentBuilds(id, 'reverb after the filter');
      const ended = s.page.getByRole('status').filter({ hasText: `Compile ${id} was built without your unsaved changes` });
      await ended.waitFor({ timeout: 8000 });
      await s.settle(300);
      await s.shot('ended');
      await s.elementShot(ended, 'ended-only');
    },
  },
  {
    name: 'conflict',
    async run(s) {
      await s.open();
      const canvas = await s.openGraph('sketches/ideas');
      await s.hlg((hlg) =>
        hlg.store.getState().updateGraph('sketches/ideas', (doc) => ({ ...doc, description: `${doc.description} (edited here)` })),
      );
      const file = join(s.root, 'graphs', 'sketches', 'ideas.yml');
      writeFileSync(file, readFileSync(file, 'utf8').replace('Ideas board', 'Ideas board (edited on disk)'));
      await s.page.getByText(/changed on disk/i).first().waitFor({ timeout: 8000 }).catch(() => {});
      await s.settle(300);
      void canvas;
      await s.shot();
      await s.showPanel('explorer');
      await s.settle(200);
      await s.panelShot('explorer', 'explorer');
      // a message to the agent meanwhile: Cancel on "Overwrite changes on disk?" opens it again with its text
      await s.hlg((hlg) => {
        void hlg.runCommand('agent.message');
      });
      const msg = s.page.getByRole('dialog', { name: 'Message the agent' });
      await msg.getByRole('textbox').fill('Add a reverb after the filter ✨');
      await msg.getByRole('button', { name: 'Send' }).click();
      await s.page.getByRole('dialog', { name: 'Overwrite changes on disk?' }).getByRole('button', { name: 'Cancel' }).click();
      await msg.getByText('Not sent').waitFor({ timeout: 5000 });
      await s.settle(300);
      await s.shot('message-not-sent');
      await msg.getByRole('button', { name: 'Cancel' }).click();
    },
  },
  {
    name: 'status-busy',
    async run(s) {
      await s.open();
      await s.openGraph('examples/synth');
      const id = await s.startCompile();
      await s.client(['compile', 'progress', id, 'Generating node modules (2/7)', '--progress', '0.3']);
      await s.settle(400);
      await s.shot();
      await s.api.post('/api/compile/cancel', { id });
      await s.client(['wait', '--timeout', '1']).catch(() => {});
    },
  },
  // ---- (chat first) the guide in the chat: every step, on whatever this server has by now
  {
    name: 'chat-guide',
    tutorial: true,
    chat: true,
    async run(s) {
      await s.open();
      await s.command('help.tutorial');
      const card = s.page.getByTestId('guide-card');
      await card.waitFor();
      for (let guard = 0; guard < 9; guard++) {
        await s.settle(700);
        await s.shot(await card.getAttribute('data-step'));
        const next = card.getByRole('button', { name: /^(Next|Show me how it works)$/ });
        if (!(await next.count())) break;
        await next.click();
      }
    },
  },
  // ---- tutorial: every step
  {
    name: 'tutorial',
    tutorial: true,
    async run(s) {
      await s.open();
      const inv = s.page.getByRole('region', { name: 'New to halugraph?' });
      await inv.waitFor();
      await s.settle(300);
      await s.shot('00-invitation');
      await s.command('help.tour');
      const card = s.page.getByTestId('tutorial-card');
      await card.waitFor();
      const titleOf = async () => ((await card.getByRole('heading').first().textContent().catch(() => '')) ?? '').trim();
      // Screenshot every step; perform it ("Do it for me" / the compile button + a scripted agent) and
      // screenshot the done state; then move on. Steps that advance by themselves are not skipped.
      let n = 0;
      for (let guard = 0; guard < 40; guard++) {
        await s.settle(700);
        const title = await titleOf();
        const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30);
        const tag = String(++n).padStart(2, '0');
        await s.shot(`${tag}-${slug}`);
        const finish = card.getByRole('button', { name: /Keep the tutorial graph|^Finish$/ });
        if (await finish.count()) {
          await finish.first().click();
          break;
        }
        const compileBtn = card.getByRole('button', { name: /Compile (this|the tutorial) graph/ });
        if (await compileBtn.count()) {
          const agentRun = s.fakeAgentCompile();
          await compileBtn.first().click();
          await s.settle(1500);
          await s.shot(`${tag}-${slug}-compiling`);
          await agentRun;
          await s.settle(1500);
          if ((await titleOf()) !== title) continue; // advanced by itself
          await s.shot(`${tag}-${slug}-built`);
        }
        const doIt = card.getByRole('button', { name: 'Do it for me' });
        if (await doIt.count()) {
          const agentStep = title === 'Connect the agent';
          await doIt.click();
          await s.settle(400);
          await s.shot(`${tag}-${slug}-done`);
          await s.settle(1200);
          // the fake agent CLI it started (connected by now) would take the compile events of the next steps,
          // which the scripted agent (fakeAgentCompile) answers: end it
          if (agentStep) {
            await s.page.waitForFunction(() => window.__halugraph.store.getState().server?.agent.connected === true, null, { timeout: 20_000 }).catch(() => {});
            await s.endAgentTerminals();
          }
          if ((await titleOf()) !== title) continue; // advanced by itself
        }
        const next = card.getByRole('button', { name: /^(Next|Let's go)$/ });
        if ((await next.count()) && (await next.isEnabled())) await next.click();
        else {
          const skip = card.getByRole('button', { name: 'Skip this step' });
          if (await skip.count()) await skip.click();
          else break;
        }
      }
    },
  },
  // ---- (M7) push, local mode (last: the commits it adds would show as ↑N in every later scene)
  {
    name: 'push',
    async run(s) {
      const remoteDir = mkdtempSync(join(tmpdir(), 'hlg-shots-remote-'));
      const bare = join(remoteDir, 'neon garden ✨.git');
      const git = (args, cwd) =>
        execFileSync('git', ['-c', 'user.name=A Friend', '-c', 'user.email=friend@example.invalid', '-c', 'init.defaultBranch=main', ...args], {
          cwd,
          stdio: 'pipe',
          env: { ...process.env, GIT_CONFIG_GLOBAL: join(remoteDir, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
        });
      writeFileSync(join(remoteDir, 'gitconfig'), '');
      try {
        git(['init', '--bare', '-q', bare], remoteDir);
        await s.open();
        await s.page.waitForFunction(() => window.__halugraph.git.getState().info !== null, null, { timeout: 10_000 });
        const push = s.page.getByTestId('push-button');
        await s.shot('button');
        // no remote yet: Push asks for one
        await push.click();
        const ask = s.page.getByRole('dialog', { name: 'Where should Push send this project?' });
        await ask.waitFor();
        await ask.getByRole('textbox').fill(bare);
        await s.settle(200);
        await s.shot('no-remote');
        await ask.getByRole('button', { name: 'Add and push' }).click();
        await s.page.getByText(/^Pushed /).first().waitFor({ timeout: 30_000 });
        await s.settle(300);
        await s.shot('pushed');
        // a save after the push: ↑1 in the status bar, PUSHED on the pushed commit in History
        await s.api.put('/api/graph?name=sketches/after-push', { text: IDEAS_GRAPH });
        await s.api.post('/api/save', { message: 'More ideas after the push' });
        await s.page.getByTestId('status-git').waitFor({ timeout: 10_000 });
        await s.hlg((h) => h.ui.getState().toasts.forEach((t) => h.ui.getState().dismissToast(t.id)));
        await s.showPanel('history');
        await s.settle(600);
        await s.shot('ahead');
        await s.panelShot('history', 'pushed-mark');
        // someone pushed from another computer meanwhile: the push is rejected (never forced)
        const other = join(remoteDir, 'other');
        git(['clone', '-q', bare, other], remoteDir);
        writeFileSync(join(other, 'FRIEND.md'), 'hello from another computer\n');
        git(['add', 'FRIEND.md'], other);
        git(['commit', '-q', '-m', 'A friend was here'], other);
        git(['push', '-q', 'origin', 'HEAD'], other);
        await push.click();
        await s.page.getByText('Push rejected').waitFor({ timeout: 30_000 });
        await s.settle(300);
        await s.shot('rejected');
        // unsaved edits: save first, or push what is saved
        await s.hlg((h) => h.store.getState().updateGraph('main', (g) => ({ ...g, description: `${g.description} (edited)` })));
        await push.click();
        const unsaved = s.page.getByRole('dialog', { name: 'Push' });
        await unsaved.waitFor();
        await s.settle(200);
        await s.shot('unsaved');
        await unsaved.getByRole('button', { name: 'Cancel' }).click();
      } finally {
        rmSync(remoteDir, { recursive: true, force: true });
      }
    },
  },
  // ---- (M7) the cloud states, staged through the debug handle (no gateway here)
  {
    name: 'cloud-states',
    async run(s) {
      await s.open();
      await s.showPanel('agent');
      await s.hlg((h) => {
        const st = h.store.getState();
        const o = location.origin;
        const hosted = {
          publicUrl: `${o}/skmp/neon-garden/`,
          basePath: '/skmp/neon-garden',
          storageScope: '1.p',
          login: 'skmp',
          project: 'neon-garden',
          dashboardUrl: `${o}/skmp/`,
          signInUrl: `${o}/_/auth/login?return=%2Fskmp%2Fneon-garden%2F`,
          version: '0.7.0',
        };
        h.store.setState({ server: { ...st.server, project: { ...st.server.project, root: '/home/artist/projects/neon-garden', hosted } } });
        const GB = 2 ** 30;
        h.cloudMe.setState({
          me: {
            user: { id: 1, login: 'skmp', role: 'user', limits: { quotaBytes: 50 * GB, cpus: 4, memoryBytes: 6 * GB, pids: 2048, maxProjects: 20, maxRunningProjects: 4, maxAttachmentBytes: 50 * 2 ** 20 } },
            workspace: { status: 'running', since: new Date().toISOString(), version: '0.6.9', outdated: true },
            usage: { usedBytes: 48.2 * GB, quotaBytes: 50 * GB, ratio: 0.964, level: 'critical', measuredAt: new Date().toISOString() },
            projects: [],
            githubAuthorized: true,
            githubInstallUrl: 'https://github.com/apps/halugraph/installations/new',
            notices: [],
          },
          error: null,
        });
      });
      await s.settle(400);
      await s.shot('banners');
      // (OpenCode) the hosted connect card (Manual): `opencode` instead of `claude`, and its sign-in first. Welcome
      // shows the launcher only while no agent is connected, and an earlier scene of a full run (agent, tutorial …)
      // leaves its fake agent connected: stage "no agent" for this shot, then put the presence back
      const agentBefore = await s.hlg((h) => {
        const st = h.store.getState();
        const before = st.server.agent ?? null;
        if (before) h.store.setState({ server: { ...st.server, agent: { ...before, connected: false, waiting: false } } });
        return before;
      });
      const welcomeLauncher = s.panel('welcome').getByTestId('agent-launcher');
      await welcomeLauncher.getByRole('radio', { name: /Manual/ }).click();
      await welcomeLauncher.getByTestId('agent-connect-opencode').scrollIntoViewIfNeeded();
      await s.settle(300);
      await s.panelShot('welcome', 'hosted-manual');
      await welcomeLauncher.getByRole('radio', { name: /Claude Code/ }).click();
      if (agentBefore) await s.hlg((h, before) => h.store.setState({ server: { ...h.store.getState().server, agent: before } }), agentBefore);
      await s.hlg((h) => h.cloudSession.setState({ ended: 'signed-out', dialogHidden: false }));
      await s.settle(400);
      await s.shot('signed-out');
      await s.hlg((h) => h.cloudSession.setState({ ended: 'workspace-stopped', dialogHidden: true }));
      await s.settle(300);
      await s.shot('stopped-statusbar');
    },
  },
  // ---- (Publishing, spec §13.13) the Publish button, dialog and status item, staged: the page sits at the hosted
  // project path (its project API routed back to the local server) and the gateway's /_/api is answered here
  {
    name: 'cloud-publish',
    async run(s) {
      await s.ensureBuild();
      const GB = 2 ** 30;
      const MB = 2 ** 20;
      const now = new Date().toISOString();
      const SITE_URL = 'https://skmp.halugraph.cc/';
      const NEON = 'a1b2c3d4e5f6';
      const HOME = '0f1e2d3c4b5a';
      const proj = (id, slug) => ({ id, slug, createdAt: now, url: `https://halugraph.com/skmp/${slug}/`, previewBaseUrl: 'https://abcdefghijklmnop.halugraph-preview.com/preview/', running: true });
      const homeSite = { projectId: HOME, slug: 'home', url: `${SITE_URL}home/`, compile: '20260920-101500', publishedAt: now, bytes: 3.4 * MB, files: 21, isDefault: true };
      const info = (patch = {}) => ({ domain: 'halugraph.cc', siteUrl: SITE_URL, maxSites: 10, maxSiteBytes: 100 * MB, maxSiteFiles: 5000, usedBytes: 3.4 * MB, sites: [homeSite], defaultProjectId: HOME, defaultTopNames: ['assets', 'index.html', 'neon-garden'], ...patch });
      const me = (publish) => ({
        user: { id: 1, login: 'skmp', role: 'user', limits: { quotaBytes: 50 * GB, cpus: 4, memoryBytes: 6 * GB, pids: 2048, maxProjects: 20, maxRunningProjects: 4, maxAttachmentBytes: 50 * MB } },
        workspace: { status: 'running', since: now, version: '0.7.0' },
        usage: { usedBytes: 5 * GB, quotaBytes: 50 * GB, ratio: 0.1, level: 'ok', measuredAt: now },
        projects: [proj(NEON, 'neon-garden'), proj(HOME, 'home')],
        githubAuthorized: true,
        githubInstallUrl: 'https://github.com/apps/halugraph/installations/new',
        notices: [],
        publish,
      });
      const op = (patch = {}) => ({ id: 'op1', kind: 'publish', state: 'running', startedAt: now, ...patch });
      // the gateway, answered by the page's routes
      const gw = { me: me(info()), op: op({ progress: 'Copying files: 120 of 840 (12 of 45 MB)…' }) };
      await s.page.route('**/_/api/**', async (route) => {
        const { pathname } = new URL(route.request().url());
        const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
        if (pathname === '/_/api/me') return json(200, gw.me);
        if (pathname === '/_/api/projects/neon-garden/publish') return json(202, { operation: op() });
        if (pathname === '/_/api/operations/op1') return json(200, { operation: gw.op });
        return json(404, { error: 'not here' });
      });
      await s.page.route(/\/skmp\/neon-garden\/(api|preview)\//, (route) => route.continue({ url: route.request().url().replace('/skmp/neon-garden/', '/') }));
      await s.open();
      const setMe = async (m) => {
        gw.me = m;
        await s.hlg((h, mm) => h.cloudMe.setState({ me: mm, error: null }), m);
      };
      await s.hlg((h) => {
        history.replaceState(null, '', '/skmp/neon-garden/');
        const st = h.store.getState();
        const o = location.origin;
        const hosted = {
          publicUrl: `${o}/skmp/neon-garden/`,
          basePath: '/skmp/neon-garden',
          storageScope: '1.p',
          login: 'skmp',
          project: 'neon-garden',
          dashboardUrl: `${o}/skmp/`,
          signInUrl: `${o}/_/auth/login?return=%2Fskmp%2Fneon-garden%2F`,
          version: '0.7.0',
        };
        h.store.setState({ server: { ...st.server, project: { ...st.server.project, root: '/home/artist/projects/neon-garden', hosted } } });
      });
      await setMe(me(info()));
      const dialog = s.page.getByTestId('publish-dialog');
      const dismissToasts = () => s.hlg((h) => h.ui.getState().toasts.forEach((t) => h.ui.getState().dismissToast(t.id)));
      // 1. the dialog, not published: another project is the default and has a folder named like this one
      await s.hlg((h) => h.runCommand('cloud.publish'));
      if (!(await dialog.count())) await s.hlg((h) => h.publish.setState({ open: true }));
      await dialog.waitFor();
      await s.settle(300);
      await s.shot('dialog-new');
      // 2. publishing: the operation's progress in the dialog and the toast
      await dialog.getByTestId('publish-submit').click();
      await dialog.getByTestId('publish-progress').getByText('Copying files').waitFor();
      await s.settle(300);
      await s.shot('dialog-publishing');
      // 3. failures with their actions
      gw.op = op({ state: 'failed', error: { code: 'outdated', message: 'your workspace runs an older halugraph', hint: 'Restart the workspace to publish.' } });
      await dialog.getByTestId('publish-failure').waitFor({ timeout: 10_000 });
      await dismissToasts();
      await s.settle(300);
      await s.shot('dialog-outdated');
      gw.op = op({ state: 'failed', error: { code: 'preview-link', message: 'index.html contains your private preview address abcdefghijklmnop.halugraph-preview.com — publishing it would make that address public. Rotate the preview link, or remove the address from the build.' } });
      await dialog.getByTestId('publish-submit').click();
      await dialog.locator('[data-testid="publish-failure"][data-code="preview-link"]').waitFor({ timeout: 10_000 });
      await dismissToasts();
      await s.settle(300);
      await s.shot('dialog-preview-link');
      // 4. done: the toast, and the dialog turns to "published" (an older build is live, so "Republish latest build")
      const neonSite = { projectId: NEON, slug: 'neon-garden', url: `${SITE_URL}neon-garden/`, compile: '20260101-090000', publishedAt: now, bytes: 12.6 * MB, files: 84, skipped: 3, isDefault: false };
      gw.me = me(info({ sites: [homeSite, neonSite] }));
      gw.op = op({ state: 'done', site: neonSite });
      await dialog.getByTestId('publish-submit').click();
      await s.page.getByText(/^Published neon-garden at /).first().waitFor({ timeout: 10_000 });
      await s.page.locator('[data-testid="publish-dialog"][data-state="published"]').waitFor();
      await s.settle(300);
      await s.shot('published-toast');
      await dismissToasts();
      // 5. published as the default, with paths hidden by other published projects
      await setMe(me(info({ defaultProjectId: NEON, defaultTopNames: ['assets', 'home', 'index.html'], sites: [{ ...homeSite, isDefault: false }, { ...neonSite, isDefault: true, shadowed: ['home'] }] })));
      await s.settle(300);
      await s.shot('dialog-published');
      await dialog.getByTestId('publish-unpublish').click();
      await s.page.getByRole('dialog', { name: 'Unpublish neon-garden?' }).waitFor();
      await s.settle(300);
      await s.shot('unpublish-confirm');
      await s.page.getByRole('dialog', { name: 'Unpublish neon-garden?' }).getByRole('button', { name: 'Cancel' }).click();
      await s.page.getByRole('dialog', { name: 'Unpublish neon-garden?' }).waitFor({ state: 'detached' });
      // 5b. (featured, spec §13.16) a featured work: the chip next to the address, the republish sentence, and the
      // unpublish confirmation's sentence; then waiting for approval
      const featuredSite = { ...neonSite, isDefault: true, shadowed: ['home'], featured: { url: 'https://halugraph.cc/', hero: true } };
      await setMe(me(info({ defaultProjectId: NEON, defaultTopNames: ['assets', 'home', 'index.html'], sites: [{ ...homeSite, isDefault: false }, featuredSite] })));
      await dialog.getByTestId('publish-featured').waitFor();
      await s.settle(300);
      await s.shot('dialog-featured');
      await dialog.getByTestId('publish-unpublish').click();
      await s.page.getByRole('dialog', { name: 'Unpublish neon-garden?' }).waitFor();
      await s.settle(300);
      await s.shot('unpublish-featured');
      await s.page.getByRole('dialog', { name: 'Unpublish neon-garden?' }).getByRole('button', { name: 'Cancel' }).click();
      await s.page.getByRole('dialog', { name: 'Unpublish neon-garden?' }).waitFor({ state: 'detached' });
      await setMe(me(info({ defaultProjectId: NEON, defaultTopNames: ['assets', 'home', 'index.html'], sites: [{ ...homeSite, isDefault: false }, { ...featuredSite, featured: { url: 'https://halugraph.cc/', waiting: true } }] })));
      await dialog.getByTestId('publish-featured').getByText('Awaiting review at halugraph.cc').waitFor();
      await s.settle(300);
      await s.shot('dialog-featured-waiting');
      await dialog.getByRole('button', { name: 'Close' }).click();
      await dialog.waitFor({ state: 'detached' });
      // 6. the menu bar's button (published: a green globe) and the status bar's "Published"
      const button = s.page.getByTestId('publish-button');
      await button.waitFor();
      await s.page.getByTestId('status-site').waitFor();
      await button.locator('xpath=..').hover();
      await s.page.getByRole('tooltip').waitFor();
      await s.settle(300);
      await s.shot('button-published');
      const noTooltip = async () => {
        await s.page.mouse.move(5, 300);
        await s.page.waitForFunction(() => !document.querySelector('[role="tooltip"]'));
      };
      await noTooltip();
      await s.page.getByTestId('status-site').hover();
      await s.page.getByRole('tooltip').filter({ hasText: 'Published at' }).waitFor();
      await s.settle(300);
      await s.shot('status-site');
      // 7. the button off, with each reason as its tooltip
      const problems = [
        ['login', { code: 'login', text: "You can't publish: your login “sk_mp” can't be a web address on halugraph.cc — it contains “_”, which a web address cannot hold." }],
        ['not-allowed', { code: 'not-allowed', text: "Publishing isn't turned on for your account — ask the administrator." }],
        ['blocked', { code: 'blocked', text: 'The administrator turned publishing off for your account. Your published sites are offline.' }],
      ];
      for (const [label, problem] of problems) {
        await noTooltip();
        await setMe(me(info({ problem, ...(label === 'login' ? { siteUrl: undefined, sites: [] } : {}) })));
        await s.settle(200);
        await button.locator('xpath=..').hover();
        await s.page.getByRole('tooltip').filter({ hasText: problem.text.slice(0, 20) }).waitFor();
        await s.settle(300);
        await s.shot(`button-${label}`);
      }
    },
  },
  // ---- (M7, zip; spec §13.15, §11.6) a hosted page: File → Download project as .zip…, its dialog (ready, a refusal,
  // agent files with no history), and the hosted launcher's note about imported agent files with Hide this note (the
  // project's /api routed back to the local server, /_/api answered here)
  {
    name: 'cloud-zip',
    async run(s) {
      await s.ensureBuild();
      const GB = 2 ** 30;
      const MB = 2 ** 20;
      const now = new Date().toISOString();
      const me = {
        user: { id: 1, login: 'skmp', role: 'user', limits: { quotaBytes: 50 * GB, cpus: 4, memoryBytes: 6 * GB, pids: 2048, maxProjects: 20, maxRunningProjects: 4, maxAttachmentBytes: 50 * MB, maxZipUploadBytes: 95 * MB } },
        workspace: { status: 'running', since: now, version: '0.7.0' },
        usage: { usedBytes: 5 * GB, quotaBytes: 50 * GB, ratio: 0.1, level: 'ok', measuredAt: now },
        projects: [],
        githubAuthorized: true,
        githubInstallUrl: 'https://github.com/apps/halugraph/installations/new',
        notices: [],
      };
      const base = { file: 'neon-garden-20261003-0712.zip', tree: { entries: 96, bytes: 4_820_000 }, history: { entries: 1_312, bytes: 9_400_000 }, limits: { entries: 200000, bytes: 2_000_000_000 } };
      // the mint's answer: a gateway refusal (a valid download link would start a real browser download)
      const gw = { check: base, mint: { status: 409, body: { error: 'another download is still running — try again when it is done', code: 'busy' } } };
      await s.page.route('**/_/api/**', async (route) => {
        const { pathname } = new URL(route.request().url());
        const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
        if (pathname === '/_/api/me') return json(200, me);
        if (pathname === '/_/api/projects/neon-garden/download/check') return json(200, gw.check);
        if (pathname === '/_/api/projects/neon-garden/download') return json(gw.mint.status, gw.mint.body);
        return json(404, { error: 'not here' });
      });
      await s.page.route(/\/skmp\/neon-garden\/(api|preview)\//, (route) => route.continue({ url: route.request().url().replace('/skmp/neon-garden/', '/') }));
      const FILES = { changed: ['.claude/settings.json', '.claude/hooks/pre-tool.sh', '.mcp.json', 'opencode.json', 'tools/cmd/halugraph-client', 'process/compile.md'], count: 8, source: 'upload' };
      await s.page.route(/\/api\/agents\/available/, async (route) => {
        const res = await route.fetch({ url: route.request().url().replace('/skmp/neon-garden/', '/') });
        const body = await res.json();
        await route.fulfill({ response: res, json: { ...body, agentFiles: FILES } });
      });
      await s.open();
      await s.hlg((h) => {
        history.replaceState(null, '', '/skmp/neon-garden/');
        const st = h.store.getState();
        const o = location.origin;
        const hosted = { publicUrl: `${o}/skmp/neon-garden/`, basePath: '/skmp/neon-garden', storageScope: '1.p', login: 'skmp', project: 'neon-garden', dashboardUrl: `${o}/skmp/`, signInUrl: `${o}/_/auth/login?return=%2Fskmp%2Fneon-garden%2F`, version: '0.7.0' };
        h.store.setState({ server: { ...st.server, agent: { ...st.server.agent, connected: false, waiting: false }, project: { ...st.server.project, root: '/home/artist/projects/neon-garden', hosted } } });
      });
      await s.hlg((h, m) => h.cloudMe.setState({ me: m, error: null }), me);
      // 1. the File menu with Download project as .zip…
      await s.page.getByRole('menuitem', { name: 'File' }).or(s.page.getByRole('button', { name: 'File' })).first().click();
      await s.page.getByRole('menuitem', { name: 'Download project as .zip…' }).waitFor();
      await s.settle(300);
      await s.shot('file-menu');
      await s.page.keyboard.press('Escape');
      // 2. the dialog on the project page
      await s.hlg((h) => h.runCommand('cloud.downloadZip'));
      const dialog = s.page.getByTestId('zip-download-dialog');
      await s.page.locator('[data-testid="zip-download-dialog"][data-state="ready"]').waitFor({ timeout: 15_000 });
      await s.settle(300);
      await s.shot('dialog');
      // 3. the gateway's refusals stay in the dialog: busy (409), then too many downloads (429)
      await dialog.getByTestId('zip-download-button').click();
      await dialog.getByTestId('zip-error').filter({ hasText: 'another download is still running' }).waitFor();
      await s.settle(300);
      await s.shot('dialog-busy');
      gw.mint = { status: 429, body: { error: 'Too many downloads — try again in 12 minutes.', code: 'cloud-rate-limited' } };
      await dialog.getByTestId('zip-download-button').click();
      await dialog.getByTestId('zip-error').filter({ hasText: 'Too many downloads' }).waitFor();
      await s.settle(300);
      await s.shot('dialog-rate-limited');
      await dialog.getByRole('button', { name: 'Cancel' }).click();
      await dialog.waitFor({ state: 'detached' });
      // 4. agent files and a history problem
      gw.check = { ...base, history: null, historyProblem: 'no-git', agentFiles: { changed: FILES.changed, count: 8 }, windowsNames: 1 };
      await s.hlg((h) => h.runCommand('cloud.downloadZip'));
      await s.page.locator('[data-testid="zip-download-dialog"][data-state="ready"]').waitFor({ timeout: 15_000 });
      await s.settle(300);
      await s.shot('dialog-agent-files');
      await s.page.getByTestId('zip-download-dialog').getByRole('button', { name: 'Cancel' }).click();
      await s.page.getByTestId('zip-download-dialog').waitFor({ state: 'detached' });
      // 5. the hosted launcher's note (Claude Code, then OpenCode)
      await s.showPanel('welcome');
      const welcome = s.panel('welcome');
      const note = welcome.getByTestId('launcher-agent-files');
      await note.waitFor({ timeout: 15_000 });
      await welcome.getByTestId('agent-launcher').scrollIntoViewIfNeeded();
      await note.scrollIntoViewIfNeeded();
      await s.settle(400);
      await s.panelShot('welcome', 'hosted-agent-files');
      await welcome.getByRole('radio', { name: /OpenCode/ }).click();
      await welcome.getByTestId('launcher-trust').scrollIntoViewIfNeeded();
      await s.settle(300);
      await s.panelShot('welcome', 'hosted-agent-files-opencode');
    },
  },
  // ---- (halugraph AI, spec §13.17) a hosted page whose /me has `ai` and whose OpenCode has `halugraphAi`: the card
  // offered (halugraph AI, own AI, the note), a problem, the restart line, the status bar entry, the "OpenCode stopped"
  // toast and the Agent panel's notice
  {
    name: 'halugraph-ai',
    async run(s) {
      const GB = 2 ** 30;
      const MB = 2 ** 20;
      const now = new Date().toISOString();
      const ai = { model: 'gemini-3.8-flash', usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, resetsAt: '2026-10-12T00:00:00.000Z' };
      const me = {
        user: { id: 1, login: 'skmp', role: 'user', limits: { quotaBytes: 50 * GB, cpus: 4, memoryBytes: 6 * GB, pids: 2048, maxProjects: 20, maxRunningProjects: 4, maxAttachmentBytes: 50 * MB, maxZipUploadBytes: 95 * MB } },
        workspace: { status: 'running', since: now, version: '0.7.0' },
        usage: { usedBytes: 5 * GB, quotaBytes: 50 * GB, ratio: 0.1, level: 'ok', measuredAt: now },
        projects: [],
        githubAuthorized: true,
        githubInstallUrl: 'https://github.com/apps/halugraph/installations/new',
        notices: [],
        ai,
      };
      const state = { capable: true, me };
      await s.page.route('**/_/api/**', async (route) => {
        const { pathname } = new URL(route.request().url());
        const json = (status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
        if (pathname === '/_/api/me') return json(200, state.me);
        return json(404, { error: 'not here' });
      });
      await s.page.route(/\/skmp\/neon-garden\/(api|preview)\//, (route) => route.continue({ url: route.request().url().replace('/skmp/neon-garden/', '/') }));
      await s.page.route(/\/api\/agents\/available/, async (route) => {
        const res = await route.fetch({ url: route.request().url().replace('/skmp/neon-garden/', '/') });
        const body = await res.json();
        const SIGN_IN = 'Sign in to a model provider first: run `opencode auth login` in a terminal tab and pick yours (GitHub Copilot, and ChatGPT with “ChatGPT Pro/Plus (headless)”, sign in with a code — for ChatGPT, turn on device-code login in ChatGPT’s settings first; others take an API key). A browser sign-in cannot work here: its page calls back to your own computer. Until then halugraph starts OpenCode without the first prompt.';
        const agents = body.agents.map((a) => (a.id === 'opencode' ? { ...a, modelHint: a.modelHint ? SIGN_IN : undefined, ...(state.capable ? { halugraphAi: { model: 'gemini-3.8-flash' } } : {}) } : a));
        await route.fulfill({ response: res, json: { ...body, agents } });
      });
      await s.open();
      const hostIt = async () =>
        s.hlg((h) => {
          history.replaceState(null, '', '/skmp/neon-garden/');
          const st = h.store.getState();
          const o = location.origin;
          const hosted = { publicUrl: `${o}/skmp/neon-garden/`, basePath: '/skmp/neon-garden', storageScope: '1.p', login: 'skmp', project: 'neon-garden', dashboardUrl: `${o}/skmp/`, signInUrl: `${o}/_/auth/login?return=%2Fskmp%2Fneon-garden%2F`, version: '0.7.0' };
          h.store.setState({ server: { ...st.server, agent: { ...st.server.agent, connected: false, waiting: false }, project: { ...st.server.project, root: '/home/artist/projects/neon-garden', hosted } } });
        });
      await hostIt();
      await s.hlg((h, m) => h.cloudMe.setState({ me: m, error: null }), me);
      await s.showPanel('agent');
      const launcher = s.panel('agent').getByTestId('agent-launcher');
      await launcher.getByRole('radiogroup', { name: 'Model for OpenCode' }).waitFor({ timeout: 20_000 });
      await s.settle(400);
      await s.shot('offered');
      await s.panelShot('agent', 'offered');
      await launcher.getByTestId('launcher-trust').scrollIntoViewIfNeeded();
      await s.settle(200);
      await s.panelShot('agent', 'offered-note');
      // your own AI
      await launcher.getByRole('radio', { name: /Your own AI/ }).click();
      await s.settle(300);
      await s.panelShot('agent', 'own-ai');
      await launcher.getByTestId('launcher-sign-in').scrollIntoViewIfNeeded();
      await s.settle(200);
      await s.panelShot('agent', 'own-ai-hints');
      await launcher.getByRole('radio', { name: /halugraph AI/ }).click();
      // a problem
      await s.hlg((h, m) => h.cloudMe.setState({ me: { ...m, ai: { ...m.ai, usedMicroUsd: 4_910_000, problem: { code: 'budget-user', text: 'Your halugraph AI budget for today is used up; it resets at 00:00 UTC. You can still use your own AI.' } } }, error: null }), me);
      await launcher.getByTestId('launcher-ai-problem').waitFor();
      await launcher.getByTestId('launcher-ai-problem').scrollIntoViewIfNeeded();
      await s.settle(300);
      await s.panelShot('agent', 'problem');
      // the Welcome card (more room)
      await s.showPanel('welcome');
      const welcome = s.panel('welcome').getByTestId('agent-launcher');
      await welcome.getByRole('radiogroup', { name: 'Model for OpenCode' }).scrollIntoViewIfNeeded();
      await s.settle(300);
      await s.panelShot('welcome', 'problem-welcome');
      await s.hlg((h, m) => h.cloudMe.setState({ me: m, error: null }), me);
      await welcome.getByTestId('launcher-trust').scrollIntoViewIfNeeded();
      await s.settle(300);
      await s.panelShot('welcome', 'offered-welcome');
      // the restart line: no capability
      state.capable = false;
      await s.hlg((h) => h.runCommand('agent.recheck').catch(() => {}));
      await s.page.reload();
      await s.open();
      await hostIt();
      await s.hlg((h, m) => h.cloudMe.setState({ me: m, error: null }), me);
      await s.showPanel('agent');
      const l2 = s.panel('agent').getByTestId('agent-launcher');
      await l2.getByRole('radio', { name: /OpenCode/ }).filter({ hasText: /Ready/ }).waitFor({ timeout: 20_000 });
      await l2.getByRole('radio', { name: /OpenCode/ }).click();
      await l2.getByTestId('launcher-ai-restart').waitFor({ timeout: 20_000 });
      await l2.getByTestId('launcher-ai-restart').scrollIntoViewIfNeeded();
      await s.settle(300);
      await s.panelShot('agent', 'restart');
      // the status bar with nothing remembered: the blocker toast (the first halugraph AI start is from the card)
      state.capable = true;
      await s.page.evaluate(() => localStorage.removeItem('halugraph.launcher.ai.v1'));
      await s.page.reload();
      await s.open();
      await hostIt();
      await s.hlg((h, m) => h.cloudMe.setState({ me: m, error: null }), me);
      await s.page.getByTestId('status-start-agent').click();
      await s.page.getByRole('menu', { name: 'Start agent' }).getByRole('menuitem', { name: /^OpenCode/ }).click({ timeout: 20_000 });
      await s.page.getByText('Choose halugraph AI or your own AI for OpenCode in the Agent panel first.').first().waitFor({ timeout: 10_000 });
      await s.settle(400);
      await s.shot('statusbar-blocked');
      // the status bar menu with halugraph AI remembered and offered
      await s.page.evaluate(() => localStorage.setItem('halugraph.launcher.ai.v1', JSON.stringify({ projects: [['/home/artist/projects/neon-garden', 'halugraph']] })));
      await s.page.reload();
      await s.open();
      await hostIt();
      await s.hlg((h, m) => h.cloudMe.setState({ me: m, error: null }), me);
      await s.page.getByTestId('status-start-agent').click();
      const menu = s.page.getByRole('menu', { name: 'Start agent' });
      await menu.getByRole('menuitem', { name: /OpenCode \(halugraph AI\)/ }).waitFor({ timeout: 20_000 });
      await s.settle(300);
      await s.shot('statusbar-menu');
      await s.page.keyboard.press('Escape');
      // the stopped toast: a halugraph AI terminal (in the store) and a refusal newer than its start
      await s.hlg((h, m) => {
        const st = h.store.getState();
        const t = { id: 'tz1', title: 'OpenCode · halugraph AI', kind: 'agent', agent: 'opencode', ai: 'halugraph', shell: 'bash', cols: 80, rows: 24, running: true, createdAt: '2026-10-11T10:00:00.000Z' };
        h.store.setState({ server: { ...st.server, terminals: [...(st.server.terminals ?? []), t] } });
        h.cloudMe.setState({ me: { ...m, ai: { ...m.ai, lastError: { code: 'budget-request', text: 'This step needs more of your halugraph AI budget than you have left today. Start a new session (/new) to send less, or use your own AI.', at: new Date().toISOString() } } }, error: null });
      }, me);
      await s.page.getByText('OpenCode stopped').first().waitFor({ timeout: 10_000 });
      await s.settle(500);
      await s.shot('stopped-toast');
      await s.showPanel('agent');
      const notice = s.panel('agent').getByTestId('ai-stopped');
      await notice.waitFor({ timeout: 10_000 });
      await notice.scrollIntoViewIfNeeded();
      await s.settle(300);
      await s.panelShot('agent', 'stopped-notice');
    },
  },
  // ---- (installers, spec §7.7, §14.5) File → Stop halugraph…: the question, then the stopped status bar. LAST: it
  // stops this combination's server (dispose() then finds it gone)
  {
    name: 'stop-halugraph',
    async run(s) {
      await s.open();
      await s.page.getByRole('navigation', { name: 'Main menu' }).getByRole('button', { name: 'File' }).click();
      const item = s.page.getByRole('menuitem', { name: DESKTOP_TEXT.stopMenu });
      await item.waitFor();
      await s.settle(250);
      await s.shot('menu');
      await item.click();
      const dialog = s.page.getByRole('dialog', { name: DESKTOP_TEXT.stopConfirmTitle });
      await dialog.waitFor();
      await s.settle(250);
      await s.shot('confirm');
      await dialog.getByRole('button', { name: DESKTOP_TEXT.stopConfirmButton, exact: true }).click();
      await s.page.getByTestId('status-stopped').waitFor({ timeout: 15_000 });
      await s.settle(1500);
      await s.shot('stopped');
    },
  },
];

// -------------------------------------------------------------------------------------------- runner

function makeScene({ page, hlgp, world, dir, index, name, errors, written }) {
  /** fetch from the page with its terminal token (the terminal and agent routes need it). */
  const tokenFetch = (path, method = 'GET') =>
    page.evaluate(
      async ([p, m]) => {
        const token = document.querySelector('meta[name="halugraph-terminal-token"]')?.content ?? '';
        // mutating requests are JSON only (spec §5.3), as the UI's own client sends them
        const headers = { 'x-halugraph-terminal-token': token, ...(m === 'GET' ? {} : { 'Content-Type': 'application/json' }) };
        const r = await fetch(p, { method: m, headers });
        return r.status;
      },
      [path, method],
    );
  const s = {
    page,
    root: hlgp.root,
    api: hlgp.api,
    world,
    /** *(OpenCode)* Ask the server to look for the agent CLIs again now (its ~10 s cache), e.g. after a sign-in. */
    async recheckAgents() {
      const status = await tokenFetch('/api/agents/available?refresh=1');
      if (status !== 200) throw new Error(`GET /api/agents/available?refresh=1 → HTTP ${status}`);
    },
    /** End every agent terminal (a fake agent CLI started by the launcher), so it takes no events. */
    async endAgentTerminals() {
      const ids = await page.evaluate(() => (window.__halugraph.store.getState().server?.terminals ?? []).filter((t) => t.kind === 'agent').map((t) => t.id));
      for (const id of ids) await tokenFetch(`/api/terminals/${encodeURIComponent(id)}`, 'DELETE');
    },
    async open() {
      await page.goto(hlgp.url);
      await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true, null, { timeout: 20_000 });
      await page.evaluate(() => document.fonts.ready);
      await s.settle(400);
    },
    settle: (ms = 300) => page.waitForTimeout(ms),
    hlg: (fn, arg) => page.evaluate(`(${fn.toString()})(window.__halugraph, ${JSON.stringify(arg ?? null)})`),
    async command(id) {
      await page.evaluate((cid) => void window.__halugraph.runCommand(cid), id);
    },
    async showPanel(id) {
      await page.evaluate((pid) => window.__halugraph.workbench.showPanel(pid), id);
      await page.locator(`[data-tour="${id}"]`).first().waitFor();
    },
    panel: (id) => page.locator(`[data-tour="${id}"]`).first(),
    async openGraph(graph) {
      await page.evaluate((g) => window.__halugraph.workbench.openGraph(g), graph);
      const canvas = page.locator(`[data-tour="graph:${graph}"] [data-testid="graph-canvas"]`);
      await canvas.locator('.react-flow__node').first().waitFor();
      await s.settle(500);
      return canvas;
    },
    async select(graph, nodes) {
      await page.evaluate(([g, n]) => window.__halugraph.store.getState().setSelection({ graph: g, nodes: n, edges: [] }), [graph, nodes]);
    },
    handle: (canvas, node, id) => canvas.locator(`.react-flow__node[data-id="${node}"] .react-flow__handle[data-handleid="${id}"]`),
    async center(l) {
      await l.waitFor({ state: 'visible' });
      const b = await l.boundingBox();
      return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    },
    async edgePoint(canvas, edgeId) {
      const path = canvas.locator(`.react-flow__edge[data-id="${edgeId}"] path`).first();
      await path.waitFor({ state: 'attached' });
      return path.evaluate((el, id) => {
        const p = el.getPointAtLength(el.getTotalLength() / 2);
        const m = el.getScreenCTM();
        const pt = { x: p.x * m.a + p.y * m.c + m.e, y: p.x * m.b + p.y * m.d + m.f };
        const hit = document.elementFromPoint(pt.x, pt.y);
        if (!hit?.closest(`.react-flow__edge[data-id="${id}"]`)) throw new Error(`edge ${id} is covered at ${pt.x},${pt.y} by ${hit?.className?.baseVal ?? hit?.className}`);
        return pt;
      }, edgeId);
    },
    async emptySpot(canvas) {
      const b = await canvas.boundingBox();
      const spot = await page.evaluate((b) => {
        for (let yi = 9; yi >= 0; yi--)
          for (let xi = 13; xi >= 0; xi--) {
            const x = b.x + 60 + ((b.width - 120) * xi) / 13;
            const y = b.y + 60 + ((b.height - 120) * yi) / 9;
            const clear = [[0, 0], [40, 0], [-40, 0], [0, 40], [0, -40]].every(([dx, dy]) =>
              document.elementFromPoint(x + dx, y + dy)?.classList.contains('react-flow__pane'),
            );
            if (clear) return { x, y };
          }
        return null;
      }, b);
      if (!spot) throw new Error('no empty spot on the canvas');
      return spot;
    },
    async client(args, opts) {
      const res = await runClient(hlgp.root, args, opts);
      if (res.code !== 0 && args[0] !== 'wait' && args[0] !== 'ask') throw new Error(`halugraph-client ${args.join(' ')} → ${res.code}: ${res.stderr}`);
      return res;
    },
    /** Queue a compile (POST /api/compile), take it as the agent, mark it started; resolves with its id. */
    async startCompile() {
      const { compile } = await hlgp.api.post('/api/compile', {});
      await s.client(['wait', '--timeout', '2']);
      await s.client(['compile', 'start', compile.id]);
      return compile.id;
    },
    /** Make sure a succeeded build exists (the 'compiles' scene makes one; `--only preview` skips that scene). */
    async ensureBuild() {
      const state = await hlgp.api.get('/api/state');
      if ((state.compiles ?? []).some((c) => c.state === 'succeeded')) return;
      await s.client(['hello', '--name', 'Claude Code']);
      const id = await s.startCompile();
      const build = join(hlgp.root, 'agents', 'compiles', 'build', id);
      mkdirSync(build, { recursive: true });
      writeFileSync(join(build, 'index.html'), BUILD_HTML);
      await s.client(['compile', 'done', id, '--summary', 'neon synth: keyboard, filter, glow']);
    },
    /** The agent side of one compile the UI requests: wait, start, progress, write a build, done. */
    async fakeAgentCompile() {
      await s.client(['hello', '--name', 'Claude Code']);
      const got = await s.client(['wait', '--timeout', '20'], { timeoutMs: 40_000 });
      if (got.json?.type !== 'compile') return;
      const id = got.json.compileId;
      await s.client(['compile', 'start', id]);
      await s.client(['compile', 'progress', id, 'Generating modules', '--progress', '0.5']);
      await sleep(1200);
      const build = join(hlgp.root, got.json.paths.build);
      mkdirSync(build, { recursive: true });
      writeFileSync(join(build, 'index.html'), BUILD_HTML);
      await s.client(['compile', 'done', id, '--summary', 'button + label']);
    },
    /**
     * *(agent compiles)* The artist's typed message reaches the agent, so its turn begins (spec §5.6): `hello`, the
     * message (as the Agent panel sends it), then `wait` until the agent has that message.
     */
    async agentTurn(text, context) {
      await s.client(['hello', '--name', 'Claude Code']);
      await hlgp.api.post('/api/agent/message', context ? { text, context } : { text });
      for (let i = 0; i < 10; i++) {
        const got = await s.client(['wait', '--timeout', '5'], { timeoutMs: 20_000 });
        if (got.json?.type === 'message' && got.json.text === text) return;
      }
      throw new Error(`the agent never got the message "${text}"`);
    },
    /** *(agent compiles)* The agent handles compile `id` once its event comes (a later wait): start, progress, a build, done. */
    async agentBuilds(id, summary) {
      for (let i = 0; i < 10; i++) {
        const got = await s.client(['wait', '--timeout', '10'], { timeoutMs: 30_000 });
        if (got.json?.type !== 'compile' || got.json.compileId !== id) continue;
        await s.client(['compile', 'start', id]);
        await s.client(['compile', 'progress', id, 'Generating modules', '--progress', '0.6']);
        const build = join(hlgp.root, got.json.paths.build);
        mkdirSync(build, { recursive: true });
        writeFileSync(join(build, 'index.html'), BUILD_HTML);
        await s.client(['compile', 'done', id, '--summary', summary]);
        return;
      }
      throw new Error(`the agent never got compile ${id}`);
    },
    /** Whole window. */
    async shot(label) {
      const file = join(dir, `${String(index).padStart(2, '0')}-${name}${label ? `-${label}` : ''}.png`);
      await page.screenshot({ path: file, animations: 'disabled', caret: 'hide' });
      written.push(file);
    },
    /** Just one element (`<nn>-<name>-<label>.png`). */
    async elementShot(locator, label) {
      const file = join(dir, `${String(index).padStart(2, '0')}-${name}-${label}.png`);
      await locator.screenshot({ path: file, animations: 'disabled', caret: 'hide' });
      written.push(file);
    },
    /** Just one panel (its dock group, with the tab strip). */
    async panelShot(id, label) {
      const el = page.locator(`[data-tour="${id}"]`).first();
      const group = el.locator('xpath=ancestor::*[contains(concat(" ", @class, " "), " dv-groupview ")][1]');
      const target = (await group.count()) ? group : el;
      const file = join(dir, `${String(index).padStart(2, '0')}-${name}-panel-${label ?? id}.png`);
      await target.screenshot({ path: file, animations: 'disabled', caret: 'hide' });
      written.push(file);
    },
  };
  void errors;
  return s;
}

async function runCombo({ browser, uiDir, theme, size, outDir, only }) {
  const [width, height] = size.split('x').map(Number);
  const dir = join(outDir, `${theme}-${size}`);
  mkdirSync(dir, { recursive: true });
  const world = fakeAgentWorld();
  const hlgp = await startProject({ uiDir, name: 'Neon Garden ✨', extraPath: world.extraPath, env: world.env }).catch((e) => {
    rmSync(world.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    throw e;
  });
  const failures = [];
  const written = [];
  try {
    for (const [i, scene] of SCENES.entries()) {
      if (only && !only.test(scene.name)) continue;
      const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1 });
      await context.addInitScript(
        ({ theme, key, tutorial, origin, view, root }) => {
          if (location.origin !== origin) return;
          try {
            localStorage.setItem('halugraph.theme', theme);
            if (!tutorial && localStorage.getItem(key) === null) localStorage.setItem(key, 'dismissed');
            // a new project opens in the chat; every other scene is of the full editor
            if (view && localStorage.getItem('halugraph.view.v1') === null) localStorage.setItem('halugraph.view.v1', JSON.stringify({ v: 1, projects: { [root]: { view, shown: [], at: 1 } } }));
          } catch {}
        },
        { theme, key: TUTORIAL_STORAGE_KEY, tutorial: !!scene.tutorial, origin: new URL(hlgp.url).origin, view: scene.chat ? null : 'full', root: hlgp.root },
      );
      const page = await context.newPage();
      page.setDefaultTimeout(10_000);
      const errors = [];
      page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push(`console: ${m.text()}`);
      });
      try {
        await scene.run(makeScene({ page, hlgp, world, dir, index: i + 1, name: scene.name, errors, written }));
      } catch (err) {
        failures.push(`${theme}-${size} ${scene.name}: ${err.message.split('\n')[0]}`);
        await page.screenshot({ path: join(dir, `${String(i + 1).padStart(2, '0')}-${scene.name}-FAILED.png`) }).catch(() => {});
      }
      for (const e of errors) console.log(`  [${theme}-${size} ${scene.name}] ${e}`);
      await context.close();
    }
  } finally {
    await hlgp.dispose();
    rmSync(world.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); // Windows: a file may be let go a moment late
  }
  return { failures, written };
}

async function pool(tasks, jobs) {
  const results = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(jobs, tasks.length)) }, async () => {
      while (next < tasks.length) {
        const i = next++;
        results[i] = await tasks[i]();
      }
    }),
  );
  return results;
}

// ---------------------------------------------------------------------------------------------- main

const opts = parseArgs(process.argv.slice(2));
mkdirSync(opts.outDir, { recursive: true });
let uiDir = opts.uiDir;
let builtDir = null;
if (uiDir) {
  if (!existsSync(join(uiDir, 'index.html'))) fail(`--ui-dir ${uiDir} has no index.html (build it first: npm run build)`);
} else {
  builtDir = mkdtempSync(join(tmpdir(), 'hlg-shots-ui-'));
  console.log(`building the UI into ${builtDir} …`);
  execFileSync(process.execPath, [join(REPO, 'node_modules', 'vite', 'bin', 'vite.js'), 'build', '--outDir', builtDir, '--emptyOutDir', '--logLevel', 'warn'], {
    cwd: REPO,
    stdio: 'inherit',
  });
  uiDir = builtDir;
}

const browser = await chromium.launch();
const started = Date.now();
let results;
try {
  const combos = opts.themes.flatMap((theme) => opts.sizes.map((size) => ({ theme, size })));
  results = await pool(
    combos.map((c) => async () => {
      console.log(`${c.theme} ${c.size} …`);
      const r = await runCombo({ browser, uiDir, outDir: opts.outDir, only: opts.only, ...c });
      console.log(`${c.theme} ${c.size}: ${r.written.length} screenshots${r.failures.length ? `, ${r.failures.length} failed scenes` : ''}`);
      return r;
    }),
    opts.jobs > 0 ? opts.jobs : combos.length,
  );
} finally {
  await browser.close();
  if (builtDir) rmSync(builtDir, { recursive: true, force: true });
}

const written = results.flatMap((r) => r.written).sort();
const failures = results.flatMap((r) => r.failures);
writeFileSync(
  join(opts.outDir, 'index.md'),
  `# halugraph screenshots\n\n${new Date().toISOString()} · ${written.length} files\n\n${written.map((f) => `- ${relative(opts.outDir, f)}`).join('\n')}\n` +
    (failures.length ? `\n## Failed scenes\n\n${failures.map((f) => `- ${f}`).join('\n')}\n` : ''),
);
console.log(`\n${written.length} screenshots in ${opts.outDir} (${Math.round((Date.now() - started) / 1000)} s)`);
if (failures.length) {
  console.log(`\n${failures.length} scene(s) failed:\n${failures.map((f) => `  ${f}`).join('\n')}`);
  process.exitCode = 1;
}
