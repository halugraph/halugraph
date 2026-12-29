// og-shot.mjs — the editor screenshot of a halugraph release (spec §13.14 "The screenshot script"): the picture
// halugraph.com shows on its landing page and in link previews (og:image, 1200 × 630). Every release takes it from its
// own UI: deploy/ornio/release.sh (step 4b) mounts this file read-only into a container of the candidate workspace
// image and runs `node /og/og-shot.mjs --stdout --scale <1|2>`; the picture comes back on stdout. The same script runs
// on a development machine with the repository's Playwright (e2e/og-shot.spec.ts):
//
//   npm run build && node deploy/workspace/og-shot.mjs --out /tmp/og
//   halugraph-cloud dev --og-dir /tmp/og            (the landing page then shows it)
//
// One plain ES module for Node >= 22: no imports from the repository (in the image there is no src/), no dependency
// but Playwright, which it loads at run time with createRequire (ESM import() does not take a package folder).
//
// Without --url it starts its own halugraph on a fresh sample project in a temp world (`node <halugraph>
// <tmp>/project --port 0 --no-open --no-terminal --name Examples`, stdin a pipe it never writes, NODE_OPTIONS passed
// through), opens examples/sketch-to-app in the dark editor at 1600 × 840 CSS px with the Library, the Inspector and
// History, selects the App node, makes room, fits the view and shoots it at device scale 0.75 (→ 1200 × 630) or 1.5
// (→ 2400 × 1260). Offline everywhere: every request that is not for the server's origin is aborted (and listed in the
// facts), as the release's --network none would. No agent runs: the Agent panel shows a short example conversation
// (SCENE_TALK), put into the page's state only, never sent to the server. It checks what it shot (canvas size, every node on it, the zoom, the
// Inspector, no page error, the PNG's signature and size) and writes nothing when a check fails; the facts also say
// where the fitted graph sits (`bounds`) and which fonts the page actually used. It stops its server
// (POST /api/shutdown, then the process tree), its Chromium and removes its temp world on success, failure, its time
// limit, SIGINT and SIGTERM.
//
// Exit codes: 0 written; 1 failed (`og-shot: <reason>` on stderr); 2 usage.
// Exports for tests: shootEditor({ browser, url, graph, select, scale }) → { png, facts }; DEFAULTS; pngSize;
// browserPid; treeKill (how its server's tree is ended, per platform); main.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const HERE = fileURLToPath(import.meta.url);

export const DEFAULTS = Object.freeze({
  graph: 'examples/sketch-to-app',
  select: 'app',
  timeoutMs: 180_000,
  /** The project the script creates (its title shows in the editor's top bar). */
  name: 'Examples',
  viewport: Object.freeze({ width: 1600, height: 840 }),
  /** The image's global copy (deploy/workspace/Dockerfile), tried after the script's own folder. */
  playwright: '/usr/local/lib/node_modules/@playwright/test',
  /** In the image (the release's own bin/, dist/ and templates/project/). */
  halugraph: '/opt/halugraph/bin/halugraph.js',
});

/** Per scale: the device scale factor, the PNG's exact size and its cap (spec §13.14; release.sh refuses anything else). */
const SCALES = Object.freeze({
  1: Object.freeze({ deviceScaleFactor: 0.75, width: 1200, height: 630, maxBytes: 4 * 1024 * 1024, file: 'editor.png' }),
  2: Object.freeze({ deviceScaleFactor: 1.5, width: 2400, height: 1260, maxBytes: 8 * 1024 * 1024, file: 'editor@2x.png' }),
});

const USAGE = `usage: node deploy/workspace/og-shot.mjs (--out <dir> | --stdout) [--scale 1|2] [--url <running halugraph>]
     [--halugraph <bin/halugraph.js>] [--ui-dir <dir>] [--playwright <@playwright/test folder>]
     [--graph ${DEFAULTS.graph}] [--select ${DEFAULTS.select}] [--timeout-ms ${DEFAULTS.timeoutMs}]
  --out <dir>   write editor.png, editor@2x.png and shot.json into <dir> (both scales from one server unless --scale)
  --stdout      write one PNG of --scale (default 1) to stdout and nothing else; progress and one line
                "og-shot: facts <JSON>" go to stderr (release.sh's mode)`;

/** The PNG self-check: width and height from the signature and the IHDR chunk, or null (not a PNG). */
export function pngSize(b) {
  if (!b || b.length < 24 || b.toString('hex', 0, 8) !== '89504e470d0a1a0a') return null;
  if (b.readUInt32BE(8) !== 13 || b.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

const log = (line) => void process.stderr.write(`og-shot: ${line}\n`);
const firstLine = (e) => String((e && e.message) || e).split('\n')[0].slice(0, 500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------------- the scene

/** The example conversation of the Agent panel, oldest first; it matches what the graph `sketch-to-app` says. */
const SCENE_TALK = Object.freeze([
  { source: 'user', text: 'The bell should feel softer, with a small glow when I tap it.' },
  { source: 'agent', text: 'Done. The bell now glows softly for a moment on every tap, and the chime still plays from the start.' },
  { source: 'user', text: 'And the page should look like my sketch.' },
  { source: 'agent', text: 'Your sketch is attached to the App, so the next build follows it: the title on top, the bell in the middle, the status line under it.' },
]);

/**
 * Shoot the editor of the halugraph at `url` with `browser` (a Playwright Chromium): `{ png, facts }`, or throws with
 * the reason. Drives the editor the way scripts/screenshots.mjs does (its `open`, `showPanel`, `openGraph` and
 * `select`, makeScene); the sash drag and the fit view come from the design's prototype.
 */
export async function shootEditor({ browser, url, graph = DEFAULTS.graph, select = DEFAULTS.select, scale = 1 }) {
  const started = performance.now();
  const spec = SCALES[scale];
  if (!spec) throw new Error(`no scale ${scale} (1 or 2)`);
  const origin = new URL(url).origin;
  const viewport = { ...DEFAULTS.viewport };
  // a new project opens in the chat: the picture is of the full editor
  const { root } = await (await fetch(new URL('/api/project', url))).json();
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: spec.deviceScaleFactor,
    colorScheme: 'dark',
    reducedMotion: 'reduce',
    locale: 'en-US',
    timezoneId: 'UTC',
  });
  try {
    // offline everywhere: only the server's own origin (the release's container has --network none)
    const blocked = [];
    await context.route('**/*', (route) => {
      const u = route.request().url();
      let o = null;
      try {
        o = new URL(u).origin;
      } catch {
        // not a URL: blocked
      }
      if (o === origin) return route.continue();
      if (blocked.length < 20) blocked.push(u.slice(0, 300));
      return route.abort('blockedbyclient');
    });
    await context.addInitScript(
      ({ origin, items }) => {
        if (location.origin !== origin) return;
        try {
          for (const [k, v] of items) localStorage.setItem(k, v);
        } catch {
          // no storage: the defaults (the theme follows colorScheme: dark)
        }
      },
      {
        origin,
        items: [
          ['halugraph.theme', 'dark'],
          ['halugraph.tutorial.v1', 'dismissed'],
          ['halugraph.view.v1', JSON.stringify({ v: 1, projects: { [root]: { view: 'full', shown: [], at: 1 } } })],
          ['halugraph.graph.minimap', '0'],
          ['halugraph.graph.thumbnails', '1'],
        ],
      },
    );
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    page.on('pageerror', (e) => pageErrors.push(firstLine(e)));
    page.on('console', (m) => {
      if (m.type() === 'error' && consoleErrors.length < 20) consoleErrors.push(m.text().slice(0, 300));
    });

    // open (screenshots.mjs makeScene.open)
    await page.goto(url);
    await page.waitForFunction(() => window.__halugraph?.store.getState().ready === true, null, { timeout: 20_000 });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(400);
    const known = await page.evaluate(([g, n]) => {
      const doc = window.__halugraph.store.getState().graphs[g]?.doc;
      return { graph: !!doc, node: !!doc?.nodes.some((x) => x.id === n) };
    }, [graph, select]);
    if (!known.graph) throw new Error(`no graph ${graph}`);
    if (!known.node) throw new Error(`no node ${select} in ${graph}`);

    // the Agent panel: an agent that is ready and the example conversation, in this page only; a state the server sends
    // later is staged again
    await page.evaluate((talk) => {
      const store = window.__halugraph.store;
      const t0 = Date.now() - talk.length * 60_000;
      const log = talk.map((m, i) => ({ id: `og-${i}`, level: 'info', ...m, createdAt: new Date(t0 + i * 60_000).toISOString() }));
      const stage = (s) => {
        if (s.server && s.server.log !== log) store.setState({ server: { ...s.server, agent: { connected: true, waiting: true, name: 'Agent' }, log } });
      };
      stage(store.getState());
      store.subscribe(stage);
    }, SCENE_TALK);

    // panels and graph (showPanel, openGraph, select)
    for (const id of ['library', 'inspector', 'history']) {
      await page.evaluate((p) => window.__halugraph.workbench.showPanel(p), id);
      await page.locator(`[data-tour="${id}"]`).first().waitFor({ timeout: 10_000 });
    }
    await page.evaluate((g) => window.__halugraph.workbench.openGraph(g), graph);
    const scope = page.locator(`[data-tour="graph:${graph}"]`);
    await scope.locator('[data-testid="graph-canvas"] .react-flow__node').first().waitFor({ timeout: 20_000 });
    await page.evaluate(([g, n]) => window.__halugraph.store.getState().setSelection({ graph: g, nodes: [n], edges: [] }), [graph, select]);
    await page.waitForTimeout(600);

    // make room: every horizontal dockview sash (wider than tall) to 4 px above the bottom — the one under the graph
    // editor and the one between the Inspector and the Preview; dockview keeps each zone's minimum height
    const sashes = await page.evaluate(() =>
      [...document.querySelectorAll('.dv-sash')]
        .map((s) => s.getBoundingClientRect())
        .filter((r) => r.width > r.height && r.width > 0)
        .map((r) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 })),
    );
    for (const s of sashes) {
      await page.mouse.move(s.x, s.y);
      await page.mouse.down();
      await page.mouse.move(s.x, viewport.height - 4, { steps: 8 });
      await page.mouse.up();
      await page.waitForTimeout(300);
    }

    // fit, then the pictures in view (lazy ones off screen never load: not waited for)
    await scope.locator('.react-flow__controls-fitview').click();
    await page.waitForTimeout(700);
    const imagesPending = await page.evaluate(async (ms) => {
      const inView = (img) => {
        const r = img.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
      };
      const imgs = [...document.images].filter(inView);
      const until = performance.now() + ms;
      while (imgs.some((i) => !i.complete) && performance.now() < until) await new Promise((r) => setTimeout(r, 50));
      return imgs.filter((i) => !i.complete).map((i) => (i.currentSrc || i.src).slice(0, 300)).slice(0, 20);
    }, 5000);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

    // checks: any failure → no picture
    const m = await page.evaluate(([g, n]) => {
      const root = document.querySelector(`[data-tour="graph:${g}"] [data-testid="graph-canvas"]`);
      if (!root) return null;
      const box = (el) => {
        const r = el.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width, height: r.height };
      };
      const nodes = [...root.querySelectorAll('.react-flow__node')].map((el) => ({ id: el.getAttribute('data-id'), ...box(el) }));
      const vp = root.querySelector('.react-flow__viewport');
      const zoom = vp ? new DOMMatrixReadOnly(getComputedStyle(vp).transform).a : 0;
      const inspector = [...document.querySelectorAll('[data-tour="inspector"] [data-testid="node-inspector"]')].some((el) => el.getAttribute('data-node') === n);
      const agent = document.querySelector('[data-tour="agent"]');
      const agentReady = agent?.querySelector('[data-testid="agent-presence"]')?.getAttribute('data-presence') === 'waiting';
      const said = agent ? agent.querySelectorAll('[data-testid="timeline-user"], [data-testid="timeline-agent"]').length : 0;
      const agentPanel = (agent?.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 1000);
      return { agentReady, said, agentPanel, canvas: box(root), nodes, zoom, storeNodes: window.__halugraph.store.getState().graphs[g].doc.nodes.length, inspector };
    }, [graph, select]);
    if (!m) throw new Error(`the graph canvas of ${graph} is not on the page`);
    const canvas = { x: Math.round(m.canvas.x), y: Math.round(m.canvas.y), width: Math.round(m.canvas.width), height: Math.round(m.canvas.height) };
    // the nodes' union box (CSS px): how the fitted graph sits on the canvas
    const left = Math.min(...m.nodes.map((b) => b.x));
    const top = Math.min(...m.nodes.map((b) => b.y));
    const bounds = { x: Math.round(left), y: Math.round(top), width: Math.round(Math.max(...m.nodes.map((b) => b.x + b.width)) - left), height: Math.round(Math.max(...m.nodes.map((b) => b.y + b.height)) - top) };
    const zoom = Math.round(m.zoom * 1000) / 1000;
    if (canvas.width < 850 || canvas.height < 550) throw new Error(`the graph canvas is ${canvas.width} × ${canvas.height} CSS px (needs at least 850 × 550)`);
    if (m.nodes.length !== m.storeNodes) throw new Error(`the canvas shows ${m.nodes.length} of the graph's ${m.storeNodes} nodes`);
    const out = m.nodes.find((b) => b.x < m.canvas.x - 1 || b.y < m.canvas.y - 1 || b.x + b.width > m.canvas.x + m.canvas.width + 1 || b.y + b.height > m.canvas.y + m.canvas.height + 1);
    if (out) throw new Error(`node ${out.id} lies outside the graph canvas`);
    if (!(m.zoom >= 0.5)) throw new Error(`the graph fits only at zoom ${zoom} (needs at least 0.5)`);
    if (!m.inspector) throw new Error(`the Inspector does not show ${select}`);
    if (!m.agentReady || m.said < SCENE_TALK.length) throw new Error('the Agent panel does not show the example conversation');
    if (pageErrors.length) throw new Error(`the page threw: ${pageErrors.join(' | ')}`);

    // the fonts actually used: the selected node's title and the Inspector's first paragraph
    const fonts = await usedFonts(context, page, [`.react-flow__node[data-id="${select}"] .hlg-node__title`, '[data-testid="node-inspector"] p']);

    const png = await page.screenshot({ type: 'png', scale: 'device', animations: 'disabled', caret: 'hide' });
    const size = pngSize(png);
    if (!size) throw new Error('the screenshot is not a PNG');
    if (size.width !== spec.width || size.height !== spec.height) throw new Error(`the screenshot is ${size.width}×${size.height}, not ${spec.width}×${spec.height}`);
    if (png.length > spec.maxBytes) throw new Error(`the screenshot has ${png.length} bytes, more than ${spec.maxBytes}`);
    const facts = {
      graph,
      select,
      scale,
      nodes: m.nodes.length,
      zoom,
      canvas,
      bounds,
      viewport,
      deviceScaleFactor: spec.deviceScaleFactor,
      png: { width: size.width, height: size.height, bytes: png.length },
      fonts,
      blocked,
      imagesPending,
      consoleErrors,
      agentPanel: m.agentPanel,
      browser: browser.version(),
      ms: Math.round(performance.now() - started),
      ...((await browserPid(browser)) ? { browserPid: await browserPid(browser) } : {}),
    };
    return { png, facts };
  } finally {
    await context.close().catch(() => undefined);
  }
}

const pids = new WeakMap();
/** The browser's own process id (CDP SystemInfo.getProcessInfo: Playwright's Browser has no process()), or null. */
export async function browserPid(browser) {
  if (!pids.has(browser)) {
    pids.set(
      browser,
      (async () => {
        const cdp = await browser.newBrowserCDPSession();
        try {
          const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
          return processInfo.find((p) => p.type === 'browser')?.id ?? null;
        } finally {
          await cdp.detach().catch(() => undefined);
        }
      })().catch(() => null),
    );
  }
  return pids.get(browser);
}

/** `CSS.getPlatformFontsForNode` (CDP) on each selector's first match: `[{ family, glyphs }]`, most glyphs first. */
async function usedFonts(context, page, selectors) {
  const glyphs = new Map();
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send('DOM.enable');
    await cdp.send('CSS.enable');
    const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
    for (const selector of selectors) {
      const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
      if (!nodeId) continue;
      const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId });
      for (const f of fonts) glyphs.set(f.familyName, (glyphs.get(f.familyName) ?? 0) + f.glyphCount);
    }
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  return [...glyphs].map(([family, n]) => ({ family, glyphs: n })).sort((a, b) => b.glyphs - a.glyphs);
}

// ---------------------------------------------------------------------------------------------------- the CLI

function parseCli(argv) {
  const { values } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: false,
    options: {
      out: { type: 'string' },
      stdout: { type: 'boolean' },
      scale: { type: 'string' },
      url: { type: 'string' },
      halugraph: { type: 'string' },
      'ui-dir': { type: 'string' },
      playwright: { type: 'string' },
      graph: { type: 'string' },
      select: { type: 'string' },
      'timeout-ms': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return { help: true };
  if ((values.out === undefined) === !values.stdout) throw new Error('give exactly one of --out <dir> and --stdout');
  if (values.out === '') throw new Error('--out needs a folder');
  if (values.scale !== undefined && values.scale !== '1' && values.scale !== '2') throw new Error(`--scale is 1 or 2, not ${JSON.stringify(values.scale)}`);
  const timeoutMs = values['timeout-ms'] === undefined ? DEFAULTS.timeoutMs : Number(values['timeout-ms']);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000) throw new Error('--timeout-ms is a whole number of milliseconds, at least 1000');
  if (values.url !== undefined && !/^https?:\/\//.test(values.url)) throw new Error('--url is the http(s) address of a running halugraph');
  const scales = values.scale !== undefined ? [Number(values.scale)] : values.stdout ? [1] : [1, 2];
  return {
    out: values.out,
    stdout: !!values.stdout,
    scales,
    url: values.url,
    halugraph: values.halugraph,
    uiDir: values['ui-dir'],
    playwright: values.playwright,
    graph: values.graph ?? DEFAULTS.graph,
    select: values.select ?? DEFAULTS.select,
    timeoutMs,
  };
}

/** `@playwright/test` from `folder`, else the script's own folder (the repository's copy), else the image's global copy. */
function loadPlaywright(folder) {
  const froms = folder ? [path.join(path.resolve(folder), 'package.json')] : [HERE, path.join(DEFAULTS.playwright, 'package.json')];
  let last = null;
  for (const from of froms) {
    try {
      const req = createRequire(from);
      const mod = req('@playwright/test');
      return { chromium: mod.chromium, version: req('@playwright/test/package.json').version };
    } catch (e) {
      last = e;
    }
  }
  throw new Error(`cannot load @playwright/test (${folder ? path.resolve(folder) : `next to ${HERE}, or ${DEFAULTS.playwright}`}): ${firstLine(last)}`);
}

function defaultHalugraph() {
  const own = path.join(path.dirname(HERE), '..', '..', 'bin', 'halugraph.js');
  return fs.existsSync(own) ? own : DEFAULTS.halugraph;
}

/**
 * Start halugraph on a fresh project in a temp world; resolves once it prints "listening on <url>" (60 s at most).
 * `onStarted` gets the server record before anything is spawned, so a stop that comes meanwhile finds it; nothing is
 * spawned once `stopped()` says the run is over.
 */
async function startServer({ halugraph, uiDir, onStarted, stopped }) {
  const world = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-og-'));
  const server = { child: null, url: null, world, output: '' };
  onStarted(server);
  const gitconfig = path.join(world, 'gitconfig');
  await fsp.writeFile(gitconfig, '');
  const env = {
    ...process.env, // NODE_OPTIONS passes through: a test's preload reaches the server
    HOME: world,
    HALUGRAPH_HOME: path.join(world, 'home'),
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: '1',
    HALUGRAPH_NO_TERMINAL: '1',
  };
  for (const k of ['HALUGRAPH_PORT', 'HALUGRAPH_PREVIEW_PORT', 'HALUGRAPH_UI_DIR', 'HALUGRAPH_HOST', 'GIT_DIR', 'GIT_WORK_TREE', 'BROWSER']) delete env[k];
  const args = [halugraph, path.join(world, 'project'), '--port', '0', '--no-open', '--no-terminal', '--name', DEFAULTS.name, ...(uiDir ? ['--ui-dir', uiDir] : [])];
  if (stopped()) throw new Error('stopped');
  log(`starting halugraph (${halugraph})`);
  // POSIX: its own process group, so the whole tree can be ended; Windows: taskkill /T (no groups to signal)
  const child = spawn(process.execPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
  server.child = child;
  const keep = (d) => {
    server.output = (server.output + d.toString('utf8')).slice(-65536);
  };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  child.stdin.on('error', () => undefined);
  server.url = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`halugraph did not start within 60 s:\n${server.output.slice(-2000)}`)), 60_000);
    const look = () => {
      const m = /listening on (http:\/\/\S+)/.exec(server.output);
      if (!m) return;
      clearTimeout(timer);
      child.stdout.off('data', look);
      child.stderr.off('data', look);
      resolve(m[1].endsWith('/') ? m[1] : `${m[1]}/`);
    };
    child.stdout.on('data', look);
    child.stderr.on('data', look);
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`halugraph could not be started: ${e.message}`));
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`halugraph exited (${code}) before it listened:\n${server.output.slice(-2000)}`));
    });
  });
  log(`halugraph (pid ${child.pid}) listening on ${server.url}`);
  return server;
}

const exited = (child) => child.exitCode !== null || child.signalCode !== null;

function waitExit(child, ms) {
  if (exited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * How the server's process tree is ended on `platform` once it has (`exited`) or has not exited: POSIX signals its
 * process group (spawned detached) either way — after a clean exit that reaches the members it left behind; Windows
 * runs `taskkill /T /F` only while it still runs: after its exit Node has closed its handle, the pid may already be
 * another process's, and taskkill /T would end that one's tree (it never finds a dead pid's orphans). null = nothing.
 */
export function treeKill(platform, exited) {
  if (platform === 'win32') return exited ? null : 'taskkill';
  return 'group';
}

/** End the process tree of `child` (`treeKill`). */
function killTree(child) {
  const how = treeKill(process.platform, exited(child));
  if (how === 'taskkill') spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true });
  else if (how === 'group') {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // the group is gone
    }
  }
}

/** POST /api/shutdown, up to 10 s for the exit, then the tree; then the temp world. */
async function stopServer(server) {
  const { child } = server;
  if (child && child.pid) {
    if (!exited(child) && server.url) {
      await fetch(new URL('api/shutdown', server.url), { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000) })
        .then((r) => r.body?.cancel())
        .catch(() => undefined);
    }
    if (!(await waitExit(child, server.url ? 10_000 : 0))) log(`halugraph (pid ${child.pid}) did not stop: ending its process tree`);
    // also when the leader exited: anything it left in its group (POSIX; on Windows only while it still runs)
    killTree(child);
    if (await waitExit(child, 5000)) log(`halugraph (pid ${child.pid}) stopped`);
  }
  await fsp.rm(server.world, { recursive: true, force: true, maxRetries: 10 }).catch((e) => log(`could not remove ${server.world}: ${firstLine(e)}`));
}

/** browser.close(), at most 10 s; then its process is killed (`pid` from browserPid). */
async function closeBrowser(browser, pid) {
  const closed = await Promise.race([browser.close().then(() => true, () => true), sleep(10_000).then(() => false)]);
  if (closed) log(`Chromium (pid ${pid}) closed`);
  if (closed || !pid) return;
  log(`Chromium (pid ${pid}) did not close: killing it`);
  if (process.platform === 'win32') spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
  else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
}

async function writeAtomic(file, bytes) {
  await fsp.writeFile(`${file}.tmp`, bytes);
  await fsp.rename(`${file}.tmp`, file);
}

function writeStdout(bytes) {
  return new Promise((resolve, reject) => process.stdout.write(bytes, (e) => (e ? reject(e) : resolve())));
}

/** The CLI; resolves with the exit code. */
export async function main(argv) {
  let o;
  try {
    o = parseCli(argv);
  } catch (e) {
    process.stderr.write(`og-shot: ${firstLine(e)}\n${USAGE}\n`);
    return 2;
  }
  if (o.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const t0 = performance.now();
  // a reader that goes away (release.sh's capped capture) is a write error, never an uncaught one
  process.stdout.on('error', () => undefined);
  // what is running, for the stop: filled in as it starts; `stopped` keeps the work from starting anything more
  const run = { server: null, browser: null, browserPid: null, stopped: false };
  // the time limit and SIGINT / SIGTERM end the run the same way: the work is abandoned, everything is stopped
  let abort;
  const aborted = new Promise((_, reject) => (abort = reject));
  aborted.catch(() => undefined);
  const timer = setTimeout(() => abort(new Error(`timed out after ${o.timeoutMs} ms`)), o.timeoutMs);
  let signals = 0;
  const onSignal = (sig) => {
    if (++signals > 1) process.exit(1); // a second signal: no more waiting
    abort(new Error(`stopped by ${sig}`));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  let code = 1;
  const work = (async () => {
    const pw = loadPlaywright(o.playwright);
    let url = o.url;
    if (!url) {
      const server = await startServer({ halugraph: o.halugraph ?? defaultHalugraph(), uiDir: o.uiDir, onStarted: (s) => (run.server = s), stopped: () => run.stopped });
      url = server.url;
    }
    if (run.stopped) throw new Error('stopped');
    const browser = await pw.chromium.launch({ headless: true });
    run.browser = browser;
    if (run.stopped) throw new Error('stopped');
    run.browserPid = await browserPid(browser);
    log(`Chromium ${browser.version()} (pid ${run.browserPid}) started`);
    const shots = [];
    for (const scale of o.scales) {
      log(`shooting ${o.graph} at scale ${scale}`);
      const { png, facts } = await shootEditor({ browser, url, graph: o.graph, select: o.select, scale });
      if (run.stopped) throw new Error('stopped');
      Object.assign(facts, { playwright: pw.version, ...(run.server ? { serverPid: run.server.child.pid } : {}) });
      shots.push({ png, facts });
      log(`wrote ${SCALES[scale].file} (${facts.png.width}×${facts.png.height}, ${facts.png.bytes} bytes, ${facts.nodes} nodes, zoom ${facts.zoom.toFixed(2)})`);
      if (o.stdout) {
        await writeStdout(png);
        process.stderr.write(`og-shot: facts ${JSON.stringify(facts)}\n`);
      }
    }
    if (o.out) {
      await fsp.mkdir(o.out, { recursive: true });
      for (const { png, facts } of shots) await writeAtomic(path.join(o.out, SCALES[facts.scale].file), png);
      const [first, second] = shots.map((s) => s.facts);
      await writeAtomic(path.join(o.out, 'shot.json'), `${JSON.stringify(second ? { ...first, x2: second } : first, null, 2)}\n`);
    }
  })();
  work.catch(() => undefined);
  try {
    await Promise.race([work, aborted]);
    code = 0;
  } catch (e) {
    log(firstLine(e));
  } finally {
    clearTimeout(timer);
    run.stopped = true;
    // closing the browser ends whatever the work still waits for; then the work settles (bounded), and only then is
    // the server stopped, so a server or a browser the work started meanwhile is stopped too
    const closing = run.browser;
    if (closing) await closeBrowser(closing, run.browserPid);
    await Promise.race([work.catch(() => undefined), sleep(15_000)]);
    if (run.browser && run.browser !== closing) await closeBrowser(run.browser, run.browserPid);
    if (run.server) await stopServer(run.server);
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    log(`done in ${Math.round(performance.now() - t0)} ms`);
  }
  return code;
}

const invokedDirectly = (() => {
  try {
    return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(HERE);
  } catch {
    return false;
  }
})();
if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
    // nothing should keep the process alive now; if something does, end it anyway
    setTimeout(() => process.exit(code), 5000).unref();
  });
}
