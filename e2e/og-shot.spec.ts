/**
 * deploy/workspace/og-shot.mjs (spec §13.14 "The screenshot script"): the editor screenshot every release takes for
 * halugraph.com's link previews and landing page. On ornio it runs inside the candidate workspace image (release.sh
 * step 4b); here it runs locally with the repository's Playwright and Chromium against a real server from the sources,
 * which is the same script on the same UI.
 *
 * - `shootEditor` (the module's export) against a `startProject` server named Examples, on a Chromium the test launches
 *   for itself (its request recorder and off-origin probe never touch the worker's shared browser): 1200 × 630 at
 *   scale 1 and 2400 × 1260 at scale 2, each a real PNG within its cap; not blank (decoded in a page: many colours, a
 *   luminance spread, a graph canvas that is not uniform); every node of `examples/sketch-to-app` (read from the
 *   project's file at run time) on a canvas of at least 850 × 550 at zoom ≥ 0.5; nothing left the server's origin
 *   (`facts.blocked`: nothing at scale 1, exactly the probe at scale 2); the fonts actually used are named; the Agent
 *   panel shows the scene's conversation (`facts.agentPanel`), which never reaches the server.
 * - The CLI, as a developer runs it: `--out <dir>` writes editor.png, editor@2x.png and shot.json from one server it
 *   starts itself; `--stdout --scale 1` writes exactly one PNG to stdout (the release's mode) and the facts line to
 *   stderr; an unknown `--graph` fails with exit 1 and no picture. Afterwards its server and Chromium are gone (ESRCH)
 *   and so is its temp world. The CLI runs from the sources (`HALUGRAPH_FROM_SOURCE=1`, never a stale dist/), spawned
 *   with `spawnNodeWatched` and recorded in the leftover ledger; `NODE_OPTIONS` carries the parent-watch preload into
 *   the server it starts, so that server stops even if og-shot itself is killed. *(plugins)* Its environment goes through
 *   the agent guards (`withAgentGuards`: no model sign-in or agent setting of the developer's) with
 *   `HALUGRAPH_NO_UPDATE=1`, like every test server.
 * - Stopping its server: `treeKill` — the process group on POSIX, `taskkill /T` on Windows only while the server runs.
 * - The default graph exists in the template with its `app` node: a rename fails here before any release.
 */
import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, test, type Browser, type TestInfo } from '@playwright/test';
import { parse as parseYaml } from 'yaml';
import { withAgentGuards } from '../src/cloud/testing/claudeGuards';
import { PARENT_WATCH_URL, forceKill, removeTreeSync, spawnNodeWatched } from '../src/server/testSpawn';
import { BROWSER_ARGS, recordProcess, startProject } from './project';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OG_SHOT = join(REPO, 'deploy', 'workspace', 'og-shot.mjs');
const GRAPH = 'examples/sketch-to-app';
const SIZES = { 1: [1200, 630], 2: [2400, 1260] } as const;
const CAPS = { 1: 4 * 1024 * 1024, 2: 8 * 1024 * 1024 } as const;

interface Facts {
  graph: string;
  select: string;
  scale: 1 | 2;
  nodes: number;
  zoom: number;
  canvas: { x: number; y: number; width: number; height: number };
  bounds: { x: number; y: number; width: number; height: number };
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  png: { width: number; height: number; bytes: number };
  fonts: { family: string; glyphs: number }[];
  blocked: string[];
  imagesPending: string[];
  consoleErrors: string[];
  /** What the Agent panel says in the picture. */
  agentPanel: string;
  browser: string;
  ms: number;
  serverPid?: number;
  browserPid?: number;
  playwright?: string;
}

interface OgShotModule {
  shootEditor(o: { browser: Browser; url: string; graph?: string; select?: string; scale?: 1 | 2 }): Promise<{ png: Buffer; facts: Facts }>;
  DEFAULTS: { graph: string; select: string; timeoutMs: number };
  treeKill(platform: NodeJS.Platform, exited: boolean): 'group' | 'taskkill' | null;
}

/** The script as a module (a plain .mjs: imported by URL, typed here). */
const loadOgShot = async (): Promise<OgShotModule> => (await import(pathToFileURL(OG_SHOT).href)) as OgShotModule;

/** Width and height from a PNG's IHDR, or null. */
function pngSize(b: Buffer): { width: number; height: number } | null {
  if (b.length < 24 || b.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || b.subarray(12, 16).toString('latin1') !== 'IHDR') return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

const graphNodes = (file: string): { id: string }[] => (parseYaml(readFileSync(file, 'utf8')) as { nodes: { id: string }[] }).nodes;

/**
 * Decode `png` in a page (`createImageBitmap`) and sample it: the distinct colours and the luminance range on an 80 × 42
 * grid over the whole picture (a blank one has 1–3; the editor 150–500, fewer at 2× and with Windows' fonts: 40 × 21
 * gave 58 there), and the distinct colours on a 20 × 12 grid inside `region` (CSS px × `dsf`).
 */
async function sample(browser: Browser, png: Buffer, region: Facts['canvas'], dsf: number) {
  const page = await browser.newPage();
  try {
    return await page.evaluate(
      async ({ b64, region, dsf }) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const c = new OffscreenCanvas(bmp.width, bmp.height);
        const g = c.getContext('2d')!;
        g.drawImage(bmp, 0, 0);
        const px = g.getImageData(0, 0, bmp.width, bmp.height).data;
        const at = (x: number, y: number) => {
          const i = (Math.min(bmp.height - 1, Math.floor(y)) * bmp.width + Math.min(bmp.width - 1, Math.floor(x))) * 4;
          return [px[i], px[i + 1], px[i + 2]];
        };
        const grid = (x0: number, y0: number, w: number, h: number, nx: number, ny: number) => {
          const out: number[][] = [];
          for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) out.push(at(x0 + ((i + 0.5) * w) / nx, y0 + ((j + 0.5) * h) / ny));
          return out;
        };
        const whole = grid(0, 0, bmp.width, bmp.height, 80, 42);
        const lum = whole.map(([r, gg, b]) => 0.2126 * r + 0.7152 * gg + 0.0722 * b);
        const inCanvas = grid(region.x * dsf, region.y * dsf, region.width * dsf, region.height * dsf, 20, 12);
        const distinct = (cs: number[][]) => new Set(cs.map((x) => x.join(','))).size;
        return { width: bmp.width, height: bmp.height, colours: distinct(whole), spread: Math.max(...lum) - Math.min(...lum), canvasColours: distinct(inCanvas) };
      },
      { b64: png.toString('base64'), region, dsf },
    );
  } finally {
    await page.close();
  }
}

/** A gone process: `kill(pid, 0)` throws ESRCH (polled briefly: its parent may still be reaping it). */
async function expectGone(pid: number | undefined, what: string): Promise<void> {
  expect(pid, what).toBeGreaterThan(0);
  await expect
    .poll(
      () => {
        try {
          process.kill(pid!, 0);
          return 'alive';
        } catch (e) {
          return (e as NodeJS.ErrnoException).code;
        }
      },
      { message: `${what} (pid ${pid}) is still running`, timeout: 15_000 },
    )
    .toBe('ESRCH');
}

interface CliRun {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  /** The run's own temp folder (TMPDIR / TEMP / TMP of og-shot: its temp world goes in there). */
  tmp: string;
}

/**
 * `node deploy/workspace/og-shot.mjs <args>` from the sources, watched (it never outlives this worker) and in the
 * leftover ledger; its temp world lands in a private TMPDIR so the test can see that it is gone afterwards.
 */
async function runOgShot(args: string[], testInfo: TestInfo): Promise<CliRun> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hlg-e2e-og-')));
  const tmp = join(base, 'tmp');
  mkdirSync(tmp);
  // the server it starts is a test server: the agent guards (no model sign-in of the developer's) and no update check
  const env: NodeJS.ProcessEnv = withAgentGuards({
    ...process.env,
    HALUGRAPH_NO_UPDATE: '1',
    HALUGRAPH_FROM_SOURCE: '1',
    NODE_OPTIONS: `--import=${PARENT_WATCH_URL}`,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
  });
  let child: ChildProcess | null = null;
  try {
    child = spawnNodeWatched([OG_SHOT, ...args], { cwd: REPO, env });
    recordProcess(process.env.HALUGRAPH_E2E_LEDGER, { pid: child.pid!, base, label: `og-shot.spec.ts › ${testInfo.title}`, command: 'og-shot.mjs' });
    const out: Buffer[] = [];
    let err = '';
    child.stdout!.on('data', (d: Buffer) => out.push(d));
    child.stderr!.setEncoding('utf8').on('data', (d: string) => (err += d));
    const proc = child;
    const code = await new Promise<number | null>((done) => {
      const timer = setTimeout(() => forceKill(proc), 150_000);
      proc.on('close', (c) => {
        clearTimeout(timer);
        done(c);
      });
    });
    return { code, stdout: Buffer.concat(out), stderr: err, tmp };
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) forceKill(child);
    worlds.push(base); // removed after the test: the assertions look into it first
  }
}

const worlds: string[] = [];
test.afterEach(() => {
  for (const w of worlds.splice(0)) removeTreeSync(w);
});

/** The facts line og-shot prints to stderr: `og-shot: facts <JSON>`. */
function factsLines(stderr: string): Facts[] {
  return stderr
    .split('\n')
    .filter((l) => l.startsWith('og-shot: facts '))
    .map((l) => JSON.parse(l.slice('og-shot: facts '.length)) as Facts);
}

/** og-shot's own progress lines name its server's and its browser's pids (also when it fails). */
function pidsFrom(stderr: string): { server?: number; browser?: number } {
  const server = /^og-shot: halugraph \(pid (\d+)\) listening on /m.exec(stderr);
  const browser = /^og-shot: .* \(pid (\d+)\) started$/m.exec(stderr);
  return { ...(server ? { server: Number(server[1]) } : {}), ...(browser ? { browser: Number(browser[1]) } : {}) };
}

/** og-shot stopped its own server and Chromium (its log says so before it ends — not only the parent-watch safety net). */
function expectStoppedItself(stderr: string, pids: { server?: number; browser?: number }): void {
  const lines = stderr.split('\n');
  const done = lines.findIndex((l) => l.startsWith('og-shot: done in '));
  expect(done, stderr).toBeGreaterThan(0);
  expect(lines.indexOf(`og-shot: halugraph (pid ${pids.server}) stopped`), stderr).toBeGreaterThan(-1);
  expect(lines.indexOf(`og-shot: halugraph (pid ${pids.server}) stopped`)).toBeLessThan(done);
  expect(lines.indexOf(`og-shot: Chromium (pid ${pids.browser}) closed`), stderr).toBeGreaterThan(-1);
  expect(lines.indexOf(`og-shot: Chromium (pid ${pids.browser}) closed`)).toBeLessThan(done);
}

/** og-shot's temp worlds (`hlg-og-*`) left in its TMPDIR. */
const worldsLeft = (tmp: string) => readdirSync(tmp).filter((n) => n.startsWith('hlg-og-'));

test.describe('og-shot.mjs: the editor screenshot (spec §13.14)', () => {
  test.setTimeout(240_000);

  test('the default graph exists in the template, with the App node it selects', async () => {
    const { DEFAULTS } = await loadOgShot();
    expect(DEFAULTS.graph).toBe(GRAPH);
    expect(DEFAULTS.select).toBe('app');
    const file = join(REPO, 'templates', 'project', 'graphs', `${DEFAULTS.graph}.yml`);
    expect(existsSync(file), `${file}: renamed? og-shot.mjs DEFAULTS.graph and the spec name it`).toBe(true);
    expect(graphNodes(file).map((n) => n.id)).toContain(DEFAULTS.select);
  });

  test('shootEditor: 1200 × 630 and 2400 × 1260, not blank, every node on the canvas, nothing left the origin', async ({ browser, playwright }, testInfo) => {
    const uiDir = process.env.HALUGRAPH_E2E_UI_DIR;
    if (!uiDir) throw new Error('HALUGRAPH_E2E_UI_DIR is not set (e2e/global-setup.ts)');
    // the worker's shared browser runs later tests of this worker: the request recorder and the probe below go on a
    // browser of this test's own, so nothing stays attached to the shared one (a probe there would reach other tests'
    // pages and break their CSP and request checks)
    const sharedListeners = () => (browser as unknown as { listenerCount(event: string): number }).listenerCount('context');
    const listenersBefore = sharedListeners();
    const own = await playwright.chromium.launch({ args: [...BROWSER_ARGS] });
    const hlg = await startProject({ uiDir, name: 'Examples', label: `og-shot.spec.ts › ${testInfo.title}` }).catch(async (e: unknown) => {
      await own.close();
      throw e;
    });
    try {
      const { shootEditor } = await loadOgShot();
      const expected = graphNodes(join(hlg.root, 'graphs', `${GRAPH}.yml`)).length;
      // every request of og-shot's pages (its contexts are this browser's): the ones off the server's origin must be
      // exactly the ones it blocked — so a missing route cannot hide behind an empty list
      const origin = new URL(hlg.url).origin;
      const offOrigin: string[] = [];
      // at scale 2 the page also asks for a picture elsewhere (an init script added from here): og-shot must block it
      const PROBE = 'http://og-shot-probe.invalid/probe.png';
      let probe = false;
      own.on('context', (ctx) => {
        ctx.on('request', (req) => {
          const u = req.url();
          if (!/^(data|blob):/.test(u) && !u.startsWith(`${origin}/`)) offOrigin.push(u);
        });
        if (probe) void ctx.addInitScript((u) => void fetch(u, { mode: 'no-cors' }).catch(() => undefined), PROBE).catch(() => undefined);
      });
      expect(expected).toBeGreaterThanOrEqual(5);
      for (const scale of [1, 2] as const) {
        probe = scale === 2;
        const { png, facts } = await shootEditor({ browser: own, url: hlg.url, graph: GRAPH, select: 'app', scale });
        writeFileSync(testInfo.outputPath(`editor-scale-${scale}.png`), png); // to look at (kept with a failure)
        const [w, h] = SIZES[scale];
        expect(pngSize(png), `scale ${scale}`).toEqual({ width: w, height: h });
        expect(png.length, `scale ${scale}`).toBeGreaterThanOrEqual(50_000);
        expect(png.length, `scale ${scale}`).toBeLessThanOrEqual(CAPS[scale]);
        expect(facts).toMatchObject({ graph: GRAPH, select: 'app', scale, png: { width: w, height: h, bytes: png.length }, deviceScaleFactor: scale === 1 ? 0.75 : 1.5, viewport: { width: 1600, height: 840 } });
        // the canvas shows every node of the graph, large enough to read
        expect(facts.nodes, `scale ${scale}`).toBe(expected);
        expect(facts.zoom, `scale ${scale}`).toBeGreaterThanOrEqual(0.5);
        expect(facts.canvas.width, `scale ${scale}`).toBeGreaterThanOrEqual(850);
        expect(facts.canvas.height, `scale ${scale}`).toBeGreaterThanOrEqual(550);
        // fitted: the graph is centred on the canvas and fills it in one direction
        const centre = (b: Facts['canvas']) => [b.x + b.width / 2, b.y + b.height / 2];
        const [bx, by] = centre(facts.bounds);
        const [cx, cy] = centre(facts.canvas);
        expect(Math.abs(bx - cx), `scale ${scale}: horizontal centre`).toBeLessThanOrEqual(facts.canvas.width * 0.02);
        expect(Math.abs(by - cy), `scale ${scale}: vertical centre`).toBeLessThanOrEqual(facts.canvas.height * 0.02);
        expect(Math.max(facts.bounds.width / facts.canvas.width, facts.bounds.height / facts.canvas.height), `scale ${scale}: fills the canvas`).toBeGreaterThanOrEqual(0.6);
        // offline everywhere: nothing left the server's origin (the release runs with --network none); every request off
        // the origin is one og-shot blocked — the probe at scale 2
        expect([...new Set(facts.blocked)], `scale ${scale}`).toEqual(scale === 2 ? [PROBE] : []); // (once per frame)
        expect(offOrigin.splice(0), `scale ${scale}: requests off the origin`).toEqual(facts.blocked);
        // the Agent panel shows a conversation, not how to start an agent or that this server has no terminal
        expect(facts.agentPanel, `scale ${scale}`).toContain('Agent is ready');
        expect(facts.agentPanel, `scale ${scale}`).toContain('look like my sketch');
        expect(facts.agentPanel, `scale ${scale}`).not.toMatch(/cannot|No agent connected|Start one below|not stored/i);
        // only in the page: the server's project has no agent and no message
        const state = (await hlg.api.get('/api/state')) as { agent: { connected: boolean }; log: { source: string }[] };
        expect(state.agent.connected).toBe(false);
        expect(state.log.filter((l) => l.source !== 'server')).toEqual([]);
        expect(facts.fonts.length, `scale ${scale}`).toBeGreaterThan(0);
        expect(facts.fonts.every((f) => typeof f.family === 'string' && f.family !== '' && f.glyphs > 0)).toBe(true);
        // not blank: decoded, many colours, a real luminance spread, a canvas with something on it
        const s = await sample(own, png, facts.canvas, facts.deviceScaleFactor);
        expect(s, `scale ${scale}`).toMatchObject({ width: w, height: h });
        expect(s.colours, `scale ${scale}: distinct colours on an 80 × 42 grid`).toBeGreaterThanOrEqual(64);
        expect(s.spread, `scale ${scale}: luminance spread`).toBeGreaterThanOrEqual(40);
        expect(s.canvasColours, `scale ${scale}: distinct colours inside the graph canvas`).toBeGreaterThan(8);
        await testInfo.attach(`editor scale ${scale}.png`, { body: png, contentType: 'image/png' });
      }
    } finally {
      await hlg.dispose();
      await own.close();
    }
    expect(sharedListeners(), "a 'context' listener left on the worker's shared browser").toBe(listenersBefore);
  });

  test('the CLI with --out: editor.png, editor@2x.png and shot.json from one server; its server, Chromium and temp world are gone', async ({}, testInfo) => {
    const uiDir = process.env.HALUGRAPH_E2E_UI_DIR!;
    const out = join(realpathSync(mkdtempSync(join(tmpdir(), 'hlg-e2e-og-out-'))), 'og out ✨');
    worlds.push(dirname(out));
    const r = await runOgShot(['--out', out, '--halugraph', join(REPO, 'bin', 'halugraph.js'), '--ui-dir', uiDir], testInfo);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.length, 'nothing on stdout with --out').toBe(0);
    expect(readdirSync(out).sort()).toEqual(['editor.png', 'editor@2x.png', 'shot.json']);
    expect(pngSize(readFileSync(join(out, 'editor.png')))).toEqual({ width: 1200, height: 630 });
    expect(pngSize(readFileSync(join(out, 'editor@2x.png')))).toEqual({ width: 2400, height: 1260 });
    const shot = JSON.parse(readFileSync(join(out, 'shot.json'), 'utf8')) as Facts & { x2: Facts };
    expect(shot).toMatchObject({ graph: GRAPH, scale: 1, png: { width: 1200, height: 630, bytes: readFileSync(join(out, 'editor.png')).length } });
    expect(shot.x2).toMatchObject({ scale: 2, png: { width: 2400, height: 1260, bytes: readFileSync(join(out, 'editor@2x.png')).length } });
    expect(shot.playwright).toMatch(/^\d+\.\d+\.\d+/);
    expect(shot.blocked).toEqual([]);
    // one server for both scales
    expect(shot.serverPid).toBeGreaterThan(0);
    expect(shot.x2.serverPid).toBe(shot.serverPid);
    expect(r.stderr).toMatch(/^og-shot: wrote editor\.png \(1200×630, \d+ bytes, \d+ nodes, zoom \d\.\d+\)$/m);
    expect(r.stderr).toMatch(/^og-shot: wrote editor@2x\.png \(2400×1260, \d+ bytes, \d+ nodes, zoom \d\.\d+\)$/m);
    expect(pidsFrom(r.stderr)).toEqual({ server: shot.serverPid, browser: shot.browserPid });
    expectStoppedItself(r.stderr, pidsFrom(r.stderr));
    await expectGone(shot.serverPid, 'its halugraph server');
    await expectGone(shot.browserPid, 'its Chromium');
    expect(worldsLeft(r.tmp)).toEqual([]);
  });

  test('the CLI with --stdout --scale 1: exactly one PNG on stdout, the facts line on stderr (what release.sh captures)', async ({}, testInfo) => {
    const r = await runOgShot(['--stdout', '--scale', '1', '--halugraph', join(REPO, 'bin', 'halugraph.js'), '--ui-dir', process.env.HALUGRAPH_E2E_UI_DIR!], testInfo);
    expect(r.code, r.stderr).toBe(0);
    const facts = factsLines(r.stderr);
    expect(facts).toHaveLength(1);
    // nothing before or after the picture: its own length, from the signature to the end of IEND
    expect(r.stdout.length).toBe(facts[0].png.bytes);
    expect(pngSize(r.stdout)).toEqual({ width: 1200, height: 630 });
    expect(r.stdout.subarray(-12).toString('hex')).toBe('0000000049454e44ae426082');
    expect(r.stdout.indexOf(Buffer.from('IEND'))).toBe(r.stdout.length - 8);
    expect(facts[0]).toMatchObject({ scale: 1, graph: GRAPH, select: 'app' });
    expect(facts[0].blocked).toEqual([]);
    // one line: the release keeps it as og/shot.json
    expect(r.stderr.split('\n').filter((l) => l.includes('"png"'))).toHaveLength(1);
    expectStoppedItself(r.stderr, { server: facts[0].serverPid, browser: facts[0].browserPid });
    await expectGone(facts[0].serverPid, 'its halugraph server');
    await expectGone(facts[0].browserPid, 'its Chromium');
    expect(worldsLeft(r.tmp)).toEqual([]);
  });

  test('an unknown --graph: exit 1, the reason, no picture; its server and Chromium are stopped and its world removed', async ({}, testInfo) => {
    const out = join(realpathSync(mkdtempSync(join(tmpdir(), 'hlg-e2e-og-out-'))), 'out');
    worlds.push(dirname(out));
    const r = await runOgShot(['--out', out, '--graph', 'examples/nope', '--halugraph', join(REPO, 'bin', 'halugraph.js'), '--ui-dir', process.env.HALUGRAPH_E2E_UI_DIR!], testInfo);
    expect(r.code, r.stderr).toBe(1);
    expect(r.stderr).toMatch(/^og-shot: no graph examples\/nope$/m);
    expect(existsSync(out) ? readdirSync(out) : []).toEqual([]);
    expect(factsLines(r.stderr)).toEqual([]);
    const pids = pidsFrom(r.stderr);
    expectStoppedItself(r.stderr, pids);
    await expectGone(pids.server, 'its halugraph server');
    await expectGone(pids.browser, 'its Chromium');
    expect(worldsLeft(r.tmp)).toEqual([]);
  });

  test('stopping its server: the tree kill after a clean exit is POSIX only — on Windows the pid may already be another process\'s', async () => {
    const { treeKill } = await loadOgShot();
    // POSIX: the process group (spawned detached), also after the leader exited: members it left behind are reached
    for (const platform of ['linux', 'darwin'] as const) {
      expect(treeKill(platform, false), platform).toBe('group');
      expect(treeKill(platform, true), platform).toBe('group');
    }
    // Windows: taskkill /T only while the server still runs; after its exit Node has closed its handle, the pid may
    // belong to another process, and taskkill /T /F would end that one's tree (it never finds a dead pid's orphans)
    expect(treeKill('win32', false)).toBe('taskkill');
    expect(treeKill('win32', true)).toBeNull();
  });

  test('usage: no mode, both modes, or a bad scale exit 2 before anything starts', async ({}, testInfo) => {
    for (const args of [[], ['--out', '/nonexistent', '--stdout'], ['--stdout', '--scale', '3'], ['--stdout', '--bogus']]) {
      const r = await runOgShot(args, testInfo);
      expect(r.code, `${args.join(' ')}: ${r.stderr}`).toBe(2);
      expect(r.stderr, args.join(' ')).toMatch(/^usage: node deploy\/workspace\/og-shot\.mjs /m);
      expect(r.stdout.length).toBe(0);
      expect(pidsFrom(r.stderr)).toEqual({});
      expect(readdirSync(r.tmp)).toEqual([]);
    }
  });
});
