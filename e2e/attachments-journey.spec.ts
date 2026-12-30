/**
 * THE attachments journey (spec §12), end to end with the REAL mouse and keyboard — an artist explains
 * the app with pictures and ships a sound in it:
 *
 * fresh project → open main from the Explorer → Ctrl+V a screenshot on the empty canvas (a comment
 * sticky shows it) → select the App, "Sketch…" in the Inspector, draw a layout (pen strokes, a rectangle,
 * text) and attach it (paperclip + thumbnail on the node) → drop a WAV on empty canvas (a media/audio node
 * embedding it) → play it inline and in the viewer (only one plays) → give it an `element` output with
 * the `+` handle and wire it into App.content → describe the sketch in the Inspector → an upload attached
 * and removed again → Ctrl+S (the commit holds the graph YAML with the attachments AND the referenced
 * assets/ files; the removed upload stays untracked) → F5: a scripted fake agent (`hlg.client wait`) gets
 * the compile, whose snapshot has both files in input/assets/ and whose resolved graph lists them with
 * role / mime / size / dimensions / duration → the agent ships the WAV under app/public/assets/<node>/
 * and a page with an <audio> using it → the Preview (its own origin) loads the file → "Edit sketch",
 * one more stroke, save → a new file; Ctrl+S; Ctrl+Z brings the old file back; Ctrl+S → "Clean up
 * unused attachments…" removes the orphans in one commit.
 *
 * Plus: the examples/sketch-to-app example opens, its sketch opens in the pad, its chime plays.
 *
 * Playwright cannot start an OS file drag, so the WAV drop is a synthetic DragEvent sequence carrying a
 * DataTransfer with a real File (e2e/README.md). The screenshot goes through the real clipboard and a
 * real Ctrl+V. `window.__halugraph` is used for ASSERTIONS only.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { parseGraphYaml } from '../src/shared/yaml';
import { expect, test, type HlgProject } from './fixtures';

type Pt = { x: number; y: number };

/** A mono 16-bit WAV of `seconds` at 8 kHz: a soft 440 Hz tone (plays in every browser). */
function wav(seconds: number): Buffer {
  const rate = 8000;
  const samples = Math.round(rate * seconds);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(6000 * Math.sin((2 * Math.PI * 440 * i) / rate)), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8);
  h.write('fmt ', 12);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** A valid 2×2 PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP4z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==', 'base64');

const SOUND_SECONDS = 12; // long enough to still be playing when the viewer starts, even on a loaded machine
const SKETCH_DESCRIPTION = 'Big round play button in the middle, the title on top, a dark page ✨';

// ---- helpers ------------------------------------------------------------------------------------

const canvasOf = (page: Page, graph: string) => page.locator(`[data-tour="graph:${graph}"] [data-testid="graph-canvas"]`);
const nodeEl = (canvas: Locator, id: string) => canvas.locator(`.react-flow__node[data-id="${id}"]`);
const handle = (canvas: Locator, node: string, id: string) => nodeEl(canvas, node).locator(`.react-flow__handle[data-handleid="${id}"]`);
const inspector = (page: Page) => page.locator('[data-tour="inspector"]');
const attachmentRow = (page: Page, name: string) => inspector(page).locator(`[data-testid="attachment-row"][data-name="${name}"]`);
const paper = (page: Page) => page.getByTestId('sketch-canvas');
const strokes = (page: Page) => paper(page).getAttribute('data-strokes').then(Number);

function git(hlg: HlgProject, args: string[]): string {
  return execFileSync('git', args, { cwd: hlg.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function viewPanel(page: Page, title: string) {
  await page.locator('[data-tour="menubar"]').getByRole('button', { name: 'View' }).click();
  await page.getByRole('menuitem', { name: new RegExp(`^${title}`) }).click();
  await expect(page.getByRole('menu')).toHaveCount(0);
}

async function center(l: Locator): Promise<Pt> {
  await l.waitFor({ state: 'visible' });
  const b = await l.boundingBox();
  if (!b) throw new Error('element not visible');
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
}

async function drag(page: Page, from: Pt, to: Pt) {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x + 10, from.y + 12, { steps: 4 });
  await page.mouse.move(to.x, to.y, { steps: 14 });
  await page.mouse.up();
}

/** The graph in the page's store (assertions only). */
type Att = { file: string; name: string; role: string; mime?: string; description?: string };
type DocNode = { id: string; type: string; attachments?: Att[]; inputs: { name: string; connection: string[] }[]; outputs: { name: string; connection: string[] }[] };
function doc(page: Page, graph: string): Promise<{ nodes: DocNode[] } | null> {
  return page.evaluate((g) => (window.__halugraph!.store.getState().graphs[g]?.doc as unknown as { nodes: DocNode[] }) ?? null, graph);
}
async function nodesOfType(page: Page, graph: string, type: string): Promise<DocNode[]> {
  return ((await doc(page, graph))?.nodes ?? []).filter((n) => n.type === type);
}
async function attachmentsOf(page: Page, graph: string, node: string): Promise<Att[]> {
  return ((await doc(page, graph))?.nodes.find((n) => n.id === node)?.attachments ?? []) as Att[];
}

/**
 * A screen point over the empty pane, nearest to (fx, fy) of the canvas, with a `w`×`h` footprint around
 * it that is empty pane too (no node, wire, minimap or controls).
 */
async function emptySpot(page: Page, canvas: Locator, where: { fx: number; fy: number }, w = 300, h = 220): Promise<Pt> {
  // The taller default bottom panel (spec §7 "The bottom panel") leaves less canvas: like an artist, zoom out a
  // step when there is no room, and look again (the viewport transform changes; no fixed wait).
  for (let zoomOuts = 0; ; zoomOuts++) {
    const b = (await canvas.boundingBox())!;
    const spot = await page.evaluate(
      ({ b, where, w, h }) => {
        const cands: Array<{ x: number; y: number; d: number }> = [];
        for (let yi = 0; yi <= 20; yi++)
          for (let xi = 0; xi <= 24; xi++) {
            const x = b.x + 40 + ((b.width - 80) * xi) / 24;
            const y = b.y + 40 + ((b.height - 80) * yi) / 20;
            cands.push({ x, y, d: Math.hypot(x - (b.x + b.width * where.fx), y - (b.y + b.height * where.fy)) });
          }
        cands.sort((a, c) => a.d - c.d);
        const pane = (x: number, y: number) => document.elementFromPoint(x, y)?.classList.contains('react-flow__pane') ?? false;
        for (const { x, y } of cands) {
          let clear = true;
          for (let dy = -40; dy <= h && clear; dy += 20) for (let dx = -40; dx <= w && clear; dx += 20) clear = pane(x + dx, y + dy);
          if (clear) return { x, y };
        }
        return null;
      },
      { b, where, w, h },
    );
    if (spot) return spot;
    if (zoomOuts >= 3) throw new Error('no empty spot on the canvas (also after zooming out 3 steps)');
    const viewport = canvas.locator('.react-flow__viewport');
    const before = await viewport.evaluate((el) => (el as HTMLElement).style.transform);
    await canvas.locator('.react-flow__controls-zoomout').click();
    await expect.poll(() => viewport.evaluate((el) => (el as HTMLElement).style.transform)).not.toBe(before);
  }
}

/** Put a PNG "screenshot" on the real system clipboard (a real Ctrl+V pastes it afterwards). */
async function copyScreenshot(page: Page): Promise<void> {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
  await page.evaluate(async () => {
    const c = document.createElement('canvas');
    c.width = 360;
    c.height = 220;
    const g = c.getContext('2d')!;
    g.fillStyle = '#1d1b3a';
    g.fillRect(0, 0, 360, 220);
    g.fillStyle = '#ff79c6';
    g.beginPath();
    g.arc(180, 110, 60, 0, Math.PI * 2);
    g.fill();
    const blob = await new Promise<Blob>((r) => c.toBlob((b) => r(b!), 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  });
}

/** Drop files at a screen point as a browser does (dragenter → dragover → drop on the element there). */
async function dropFile(page: Page, at: Pt, file: { name: string; type: string; bytes: Buffer }): Promise<void> {
  await page.evaluate(
    ({ at, file }) => {
      const bytes = Uint8Array.from(atob(file.b64), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bytes], file.name, { type: file.type }));
      const el = document.elementFromPoint(at.x, at.y)!;
      for (const type of ['dragenter', 'dragover', 'drop']) {
        el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX: at.x, clientY: at.y }));
      }
    },
    { at, file: { name: file.name, type: file.type, b64: file.bytes.toString('base64') } },
  );
}

/** Drag on the sketch paper through fractions of its size (0…1). */
async function drawOnPaper(page: Page, points: [number, number][]) {
  const box = (await paper(page).boundingBox())!;
  const at = ([fx, fy]: [number, number]) => [box.x + box.width * fx, box.y + box.height * fy] as const;
  await page.mouse.move(...at(points[0]));
  await page.mouse.down();
  for (const p of points.slice(1)) await page.mouse.move(...at(p), { steps: 8 });
  await page.mouse.up();
}

/** Wait until an element stops moving (after a zoom / fit animation). */
async function settled(l: Locator) {
  let last = '';
  await expect
    .poll(async () => {
      const b = await l.boundingBox();
      const now = JSON.stringify(b && [Math.round(b.x), Math.round(b.y), Math.round(b.width)]);
      const same = now === last;
      last = now;
      return same;
    }, { intervals: [100] })
    .toBe(true);
}

/**
 * Assertion-only instrument (installed before the app loads): remember every media element the app
 * plays through `play()` — the inline players are `new Audio()` elements outside the DOM — and whether
 * each one really reached `playing`.
 */
async function recordMedia(page: Page) {
  await page.addInitScript(() => {
    const w = window as unknown as { __media: HTMLMediaElement[]; __played: WeakSet<HTMLMediaElement> };
    w.__media = [];
    w.__played = new WeakSet();
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
      if (!w.__media.includes(this)) {
        w.__media.push(this);
        this.addEventListener('playing', () => w.__played.add(this));
      }
      return play.call(this);
    };
  });
}

/** The media the page played so far: src (decoded path), whether it really played, whether it plays now. */
function media(page: Page): Promise<{ src: string; played: boolean; playing: boolean }[]> {
  return page.evaluate(() => {
    const w = window as unknown as { __media: HTMLMediaElement[]; __played: WeakSet<HTMLMediaElement> };
    const all = [...new Set([...w.__media, ...document.querySelectorAll('audio, video')])] as HTMLMediaElement[];
    return all.map((m) => ({ src: decodeURIComponent(new URL(m.currentSrc || m.src, location.href).pathname), played: w.__played.has(m) || (!m.paused && m.currentTime > 0), playing: !m.paused && !m.ended }));
  });
}

/**
 * Assertion-only: record every validation result from now on — which file the node's first attachment
 * points to, whether the graph is dirty, and the files reported `unused-asset` — so "never reported
 * while…" can be checked without racing the validation debounce.
 */
type Snapshot = { file?: string; dirty: boolean; unused: string[] };
async function recordValidation(page: Page, graph: string, node: string) {
  await page.evaluate(
    ({ graph, node }) => {
      const w = window as unknown as { __snapshots: Snapshot[]; __stopSnapshots?: () => void };
      w.__stopSnapshots?.();
      w.__snapshots = [];
      const st = window.__halugraph!.store;
      w.__stopSnapshots = st.subscribe((s, prev) => {
        if (s.validation === prev.validation) return;
        const g = s.graphs[graph];
        w.__snapshots.push({ file: g?.doc.nodes.find((n) => n.id === node)?.attachments?.[0]?.file, dirty: !!g?.dirty, unused: s.validation.filter((d) => d.code === 'unused-asset').map((d) => d.file!) });
      });
    },
    { graph, node },
  );
}
const snapshots = (page: Page) => page.evaluate(() => (window as unknown as { __snapshots: Snapshot[] }).__snapshots);
const unusedRow = (page: Page, file: string) => page.locator('[data-tour="problems"] [role="treeitem"]').filter({ hasText: `${file} is not attached to any node` });

/** Select a node the way an artist does: click its title on the canvas. */
async function clickNode(page: Page, canvas: Locator, id: string) {
  await nodeEl(canvas, id).locator('.hlg-node__title').first().click();
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual([id]);
}

/** Wait for a new commit after a save gesture; returns its sha. */
async function nextCommit(hlg: HlgProject, before: string): Promise<string> {
  let sha = before;
  await expect.poll(() => (sha = git(hlg, ['rev-parse', 'HEAD']).trim()), { timeout: 15_000 }).not.toBe(before);
  return sha;
}

/** Click the play button of a native <audio controls> element (it sits at the left end of the bar). */
async function clickNativePlay(page: Page, audio: Locator) {
  const b = (await audio.boundingBox())!;
  await page.mouse.click(b.x + Math.min(24, b.width / 8), b.y + b.height / 2);
}

// ---- the journey ----------------------------------------------------------------------------------

test('attachments journey: screenshot → sketch → embedded sound → save → compile (snapshot, resolved, build) → preview → edit sketch + undo → clean up', async ({ page, hlg }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1920, height: 1200 });
  const wavBytes = wav(SOUND_SECONDS);
  await recordMedia(page);

  // A fresh project; open the main graph from the Explorer.
  await page.goto(hlg.url);
  await expect(page.locator('[data-tour="statusbar"]')).toBeVisible();
  await viewPanel(page, 'Explorer');
  const mainRow = page.locator('[data-tour="explorer"]').getByRole('tree', { name: 'Graphs' }).locator('[data-path="main"][data-kind="leaf"]');
  await mainRow.dblclick();
  const canvas = canvasOf(page, 'main');
  await expect(nodeEl(canvas, 'app')).toBeVisible();
  // make room for the new nodes: zoom out once with the canvas' zoom control
  await canvas.getByRole('button', { name: /zoom out/i }).click();
  await settled(nodeEl(canvas, 'app'));

  // ── 1. Ctrl+V a screenshot on the empty canvas → a comment sticky showing it ──
  await copyScreenshot(page);
  const pasteAt = await emptySpot(page, canvas, { fx: 0.3, fy: 0.8 }, 260, 180);
  await page.mouse.click(pasteAt.x, pasteAt.y); // focus the canvas, nothing selected
  await expect.poll(() => page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual([]);
  await page.keyboard.press('Control+v');
  await expect.poll(async () => (await nodesOfType(page, 'main', 'comment')).length).toBe(2); // the "Start here" note + the sticky
  const sticky = (await nodesOfType(page, 'main', 'comment')).find((n) => n.id !== 'start')!;
  expect(sticky.attachments).toEqual([expect.objectContaining({ name: 'screenshot.png', role: 'reference', mime: 'image/png' })]);
  const stickyImg = nodeEl(canvas, sticky.id).getByTestId('sticky-image').locator('img');
  await expect(stickyImg).toBeVisible();
  await expect.poll(() => stickyImg.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(360);
  const screenshotFile = sticky.attachments![0].file;

  // ── 2. Select the App, "Sketch…" in the Inspector, draw a layout, attach it ──
  await clickNode(page, canvas, 'app');
  await inspector(page).getByRole('button', { name: 'Sketch…' }).click();
  const pad = page.getByRole('dialog', { name: 'New sketch' });
  await expect(pad).toBeVisible();
  await drawOnPaper(page, [[0.1, 0.1], [0.5, 0.08], [0.9, 0.1]]); // pen: the title bar
  await expect.poll(() => strokes(page)).toBe(1);
  await drawOnPaper(page, [[0.1, 0.9], [0.5, 0.92], [0.9, 0.9]]); // pen: a footer line
  await expect.poll(() => strokes(page)).toBe(2);
  await page.keyboard.press('r'); // rectangle: the big button
  await expect(pad.getByRole('button', { name: 'Rectangle' })).toHaveAttribute('aria-pressed', 'true');
  await drawOnPaper(page, [[0.35, 0.35], [0.65, 0.65]]);
  await expect.poll(() => strokes(page)).toBe(3);
  await page.keyboard.press('t'); // text: a note
  await paper(page).click({ position: { x: 40, y: 60 } });
  await expect(pad.getByTestId('sketch-text')).toBeFocused();
  await page.keyboard.type('Play ▶ here');
  await page.keyboard.press('Enter');
  await expect.poll(() => strokes(page)).toBe(4);
  await pad.getByRole('button', { name: 'Attach sketch' }).click();
  await expect(pad).toHaveCount(0);
  await expect(canvas).toBeFocused(); // the keyboard is back on the canvas (Ctrl+Z would undo the attach)

  // the node shows a paperclip with a count and the sketch as a thumbnail
  const app = nodeEl(canvas, 'app');
  await expect(app.getByTestId('node-attachments')).toHaveText('1');
  const thumb = app.getByTestId('node-thumbnail').locator('img');
  await expect(thumb).toBeVisible();
  await expect.poll(() => thumb.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBeGreaterThan(0);
  const [sketch] = await attachmentsOf(page, 'main', 'app');
  expect(sketch).toMatchObject({ name: 'sketch', role: 'reference', mime: 'image/png', file: expect.stringMatching(/^assets\/[0-9a-f]{16}-sketch\.sketch\.png$/) });
  const showing = (file: string) => new RegExp(`/api/assets/${file.slice('assets/'.length).replace(/\./g, '\\.')}$`);
  await expect(thumb).toHaveAttribute('src', showing(sketch.file));

  // ── 3. Drop a WAV on empty canvas → a media/audio node embedding it ──
  const dropAt = await emptySpot(page, canvas, { fx: 0.6, fy: 0.75 }, 260, 260);
  await dropFile(page, dropAt, { name: 'kick loop.wav', type: 'audio/wav', bytes: wavBytes });
  await expect.poll(async () => (await nodesOfType(page, 'main', 'media/audio')).length).toBe(1);
  const [audioNode] = await nodesOfType(page, 'main', 'media/audio');
  const snd = audioNode.id;
  expect(audioNode.attachments).toEqual([expect.objectContaining({ name: 'kick loop.wav', role: 'embed', mime: expect.stringMatching(/^audio\/(wav|x-wav|wave)$/) })]);
  const wavFile = audioNode.attachments![0].file;
  expect(wavFile).toMatch(/^assets\/[0-9a-f]{16}-kick-loop\.wav$/);
  expect(await page.evaluate(() => window.__halugraph!.store.getState().selection.nodes)).toEqual([snd]);

  // ── 4. Play it inline, then in the viewer: only one plays ──
  const inline = nodeEl(canvas, snd).getByTestId('node-audio');
  await expect(inline).toHaveAccessibleName('Play kick loop.wav');
  await expect(inline).toContainText('0:12'); // the duration the server measured
  await inline.click();
  await expect(inline).toHaveAttribute('aria-pressed', 'true');
  const assetPath = `/api/assets/${wavFile.slice('assets/'.length)}`;
  await expect.poll(() => media(page)).toEqual([{ src: assetPath, played: true, playing: true }]);
  const sndRow = attachmentRow(page, 'kick loop.wav');
  await expect(sndRow).toBeVisible(); // the Inspector follows the selection (the new node)
  await sndRow.getByRole('button', { name: 'View kick loop.wav' }).click();
  const viewer = page.getByTestId('attachment-viewer');
  await expect(viewer).toHaveAttribute('data-name', 'kick loop.wav');
  const player = viewer.getByTestId('viewer-audio');
  await expect.poll(() => player.evaluate((a: HTMLAudioElement) => a.readyState)).toBeGreaterThanOrEqual(1);
  await expect(inline).toHaveAttribute('aria-pressed', 'true'); // opening the viewer alone stops nothing
  await clickNativePlay(page, player);
  await expect.poll(() => player.evaluate((a: HTMLAudioElement) => !a.paused)).toBe(true);
  // only one plays: the viewer's player; the inline one was paused (not just relabelled)
  await expect.poll(async () => (await media(page)).filter((m) => m.playing)).toEqual([{ src: assetPath, played: true, playing: true }]);
  expect((await media(page)).map((m) => m.played)).toEqual([true, true]);
  expect(await player.evaluate((a: HTMLAudioElement) => !a.paused)).toBe(true);
  // the canvas is aria-hidden behind the viewer: match the attribute, not the role
  await expect(inline).toHaveAttribute('aria-pressed', 'false');
  // (headless Chromium routes no key events to the page while its native media controls have focus —
  // also on a bare page — so the viewer is closed with its Close button, not Esc)
  await viewer.getByRole('button', { name: 'Close' }).click();
  await expect(viewer).toHaveCount(0);
  await expect(page.getByText(/could not be played/)).toHaveCount(0);

  // ── 5. Wire it: a custom `element` output (the + handle) → App.content ──
  await nodeEl(canvas, snd).hover();
  const plusOut = await center(handle(canvas, snd, 'out:+'));
  await page.mouse.click(plusOut.x, plusOut.y);
  const portName = page.getByRole('textbox', { name: 'Port name' });
  await expect(portName).toBeFocused();
  await page.keyboard.type('element');
  await page.keyboard.press('Enter');
  await expect(portName).toBeHidden();
  const outs = () => doc(page, 'main').then((d) => d!.nodes.find((n) => n.id === snd)!.outputs);
  await expect.poll(async () => (await outs()).map((p) => p.name)).toContain('element');
  const elIndex = (await outs()).findIndex((p) => p.name === 'element');
  await drag(page, await center(handle(canvas, snd, `out:${elIndex}`)), await center(handle(canvas, 'app', 'in:0')));
  await expect.poll(async () => (await doc(page, 'main'))!.nodes.find((n) => n.id === 'app')!.inputs[0].connection).toEqual([`${snd}.element`]);

  // ── 6. Describe the sketch in the Inspector ──
  await clickNode(page, canvas, 'app');
  const description = attachmentRow(page, 'sketch').getByRole('textbox', { name: 'Description of sketch' });
  await description.click();
  await page.keyboard.type(SKETCH_DESCRIPTION);
  await page.keyboard.press('Tab');
  await expect.poll(async () => (await attachmentsOf(page, 'main', 'app'))[0].description).toBe(SKETCH_DESCRIPTION);

  // ── 7. An upload attached and removed again (stays in assets/, never committed) ──
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), inspector(page).getByRole('button', { name: 'Add files…' }).click()]);
  await chooser.setFiles([{ name: 'mood board.png', mimeType: 'image/png', buffer: PNG }]);
  const moodRow = attachmentRow(page, 'mood board.png');
  await expect(moodRow).toBeVisible();
  const moodFile = (await attachmentsOf(page, 'main', 'app')).find((a) => a.name === 'mood board.png')!.file;
  await moodRow.getByRole('button', { name: 'More actions for mood board.png' }).click();
  await page.getByRole('menuitem', { name: 'Remove' }).click(); // a reference: removed at once (only embeds ask first)
  await expect(moodRow).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect((await attachmentsOf(page, 'main', 'app')).map((a) => a.name)).toEqual(['sketch']);
  expect(existsSync(join(hlg.root, moodFile))).toBe(true);

  // ── 8. Ctrl+S → one commit: the graph YAML with the attachments AND the referenced assets ──
  await clickNode(page, canvas, 'app'); // keyboard back on the canvas
  const beforeSave = git(hlg, ['rev-parse', 'HEAD']).trim();
  await page.keyboard.press('Control+s');
  const saved = await nextCommit(hlg, beforeSave);
  await expect(page.getByRole('toolbar', { name: 'Graph main' }).getByTestId('graph-dirty')).toHaveAttribute('data-dirty', 'false');
  const committed = git(hlg, ['show', '--name-only', '--format=', saved]).trim().split('\n');
  expect(committed).toEqual(expect.arrayContaining(['graphs/main.yml', sketch.file, wavFile, screenshotFile]));
  expect(committed).not.toContain(moodFile);
  expect(git(hlg, ['ls-files', '--', moodFile]).trim()).toBe('');
  expect(git(hlg, ['status', '--porcelain', '--', moodFile]).trim()).toBe(`?? ${moodFile}`);
  const onDisk = parseGraphYaml(readFileSync(join(hlg.root, 'graphs', 'main.yml'), 'utf8')).value!;
  expect(onDisk.nodes.find((n) => n.id === 'app')!.attachments).toEqual([
    { file: sketch.file, name: 'sketch', role: 'reference', mime: 'image/png', description: SKETCH_DESCRIPTION },
  ]);
  expect(onDisk.nodes.find((n) => n.id === snd)!.attachments).toEqual([expect.objectContaining({ file: wavFile, name: 'kick loop.wav', role: 'embed' })]);
  expect(readFileSync(join(hlg.root, wavFile))).toEqual(wavBytes);

  // ── 9. F5 → the fake agent gets the compile ──
  const hello = await hlg.client(['hello', '--name', 'Attachments agent']);
  expect(hello.code, hello.stderr).toBe(0);
  const statusbar = page.locator('[data-tour="statusbar"]');
  await expect(statusbar).toContainText(/Agent (connected|waiting)/);
  await expect(statusbar).not.toContainText('Attachments agent'); // the page never names the program
  const waiting = hlg.client(['wait', '--timeout', '60'], { timeoutMs: 90_000 });
  await expect(statusbar).toHaveAttribute('data-busy', 'false');
  await page.keyboard.press('F5');
  const ev = await waiting;
  expect(ev.code, ev.stderr).toBe(0);
  expect(ev.json).toMatchObject({ type: 'compile', graph: 'main' });
  const id: string = ev.json.compileId;
  const paths = ev.json.paths as { input: string; app: string; build: string };

  // the snapshot has both files (and not the removed upload)
  const snapAssets = readdirSync(join(hlg.root, paths.input, 'assets'));
  expect(snapAssets).toEqual(expect.arrayContaining([sketch.file.slice('assets/'.length), wavFile.slice('assets/'.length)]));
  expect(snapAssets).not.toContain(moodFile.slice('assets/'.length));
  expect(readFileSync(join(hlg.root, paths.input, wavFile))).toEqual(wavBytes);

  // the resolved graph lists both attachments with their facts
  const resolved = await hlg.client(['graph', 'main', '--resolved', '--compile', id]);
  expect(resolved.code, resolved.stderr).toBe(0);
  const rNodes = resolved.json.nodes as { id: string; attachments?: Record<string, unknown>[] }[];
  const rSketch = rNodes.find((n) => n.id === 'app')!.attachments!;
  expect(rSketch).toEqual([
    expect.objectContaining({ file: sketch.file, name: 'sketch', role: 'reference', mime: 'image/png', description: SKETCH_DESCRIPTION, width: 1280, height: 800, size: expect.any(Number) }),
  ]);
  expect(rSketch[0].size).toBe(readFileSync(join(hlg.root, sketch.file)).length);
  const rSound = rNodes.find((n) => n.id === snd)!.attachments!;
  expect(rSound).toEqual([expect.objectContaining({ file: wavFile, name: 'kick loop.wav', role: 'embed', mime: expect.stringMatching(/^audio\//), size: wavBytes.length })]);
  expect(rSound[0].duration as number).toBeCloseTo(SOUND_SECONDS, 1);

  // ── 10. The agent ships the embed under app/public/assets/<node>/ and a page playing it ──
  expect((await hlg.client(['compile', 'start', id])).code).toBe(0);
  const publicDir = join(hlg.root, paths.app, 'public', 'assets', snd);
  mkdirSync(publicDir, { recursive: true });
  copyFileSync(join(hlg.root, paths.input, wavFile), join(publicDir, 'kick loop.wav'));
  const buildDir = join(hlg.root, paths.build);
  mkdirSync(join(buildDir, 'assets', snd), { recursive: true });
  copyFileSync(join(publicDir, 'kick loop.wav'), join(buildDir, 'assets', snd, 'kick loop.wav')); // what `vite build` copies from public/
  const assetUrl = `assets/${snd}/kick%20loop.wav`;
  writeFileSync(join(buildDir, 'index.html'), `<!doctype html><title>Kick</title><h1>Tap the kick</h1><audio id="kick" controls preload="auto" src="${assetUrl}"></audio>`);
  const done = await hlg.client(['compile', 'done', id, '--summary', 'a kick player']);
  expect(done.code, done.stderr).toBe(0);
  await expect(page.getByText(`Build ${id} ready — a kick player`).first()).toBeVisible();

  // ── 11. The Preview (its own origin) shows the page, and its <audio> loads the shipped file ──
  await viewPanel(page, 'Preview');
  const iframe = page.locator('[data-tour="preview"] iframe[title="App preview"]');
  await expect(iframe).toBeVisible();
  const src = new URL((await iframe.getAttribute('src'))!, hlg.url);
  expect(src.origin).toBe(new URL(hlg.previewBaseUrl).origin);
  expect(src.origin).not.toBe(new URL(hlg.url).origin);
  const frame = page.frameLocator('[data-tour="preview"] iframe[title="App preview"]');
  const audio = frame.locator('audio#kick');
  await expect(audio).toHaveAttribute('src', assetUrl);
  await expect.poll(() => audio.evaluate((a: HTMLAudioElement) => (a.readyState >= 1 ? Math.round(a.duration) : -1)), { timeout: 15_000 }).toBe(SOUND_SECONDS);
  expect(await audio.evaluate((a: HTMLAudioElement) => a.currentSrc.startsWith(location.origin) && location.origin)).toBe(new URL(hlg.previewBaseUrl).origin);

  // ── 12. "Edit sketch" from the Inspector, one more stroke, save → a new file; Undo restores the old ──
  await clickNode(page, canvas, 'app');
  await recordValidation(page, 'main', 'app');
  await attachmentRow(page, 'sketch').getByRole('button', { name: 'More actions for sketch' }).click();
  await page.getByRole('menuitem', { name: 'Edit sketch' }).click();
  const edit = page.getByRole('dialog', { name: 'Edit sketch' });
  await expect(edit).toBeVisible();
  await expect.poll(() => strokes(page)).toBe(4);
  await page.keyboard.press('p'); // back to the pen
  await drawOnPaper(page, [[0.7, 0.2], [0.8, 0.3], [0.9, 0.2]]);
  await expect.poll(() => strokes(page)).toBe(5);
  await edit.getByRole('button', { name: 'Save changes' }).click();
  await expect(edit).toHaveCount(0);
  await expect.poll(async () => (await attachmentsOf(page, 'main', 'app'))[0].file).not.toBe(sketch.file);
  const [edited] = await attachmentsOf(page, 'main', 'app');
  expect(edited).toMatchObject({ name: 'sketch', role: 'reference', description: SKETCH_DESCRIPTION, file: expect.stringMatching(/^assets\/[0-9a-f]{16}-sketch\.sketch\.png$/) });
  await expect(thumb).toHaveAttribute('src', showing(edited.file)); // the canvas shows the new drawing
  // unsaved: graphs/main.yml still uses the old file, so Problems never calls it unused (Clean up keeps it)
  await expect.poll(async () => (await snapshots(page)).filter((v) => v.file === edited.file && v.dirty).length).toBeGreaterThan(0);
  expect((await snapshots(page)).filter((v) => v.file === edited.file && v.dirty).flatMap((v) => v.unused)).not.toContain(sketch.file);
  await expect(unusedRow(page, sketch.file)).toHaveCount(0);

  // save the edit (the new file is committed), then undo it and save again: the new file is an orphan.
  // Straight from the pad, no click: "Edit sketch" was a menu item (gone), yet the keyboard is on the canvas.
  await expect(canvas).toBeFocused();
  const beforeEditSave = git(hlg, ['rev-parse', 'HEAD']).trim();
  await page.keyboard.press('Control+s');
  await nextCommit(hlg, beforeEditSave);
  expect(git(hlg, ['ls-files', '--', edited.file]).trim()).toBe(edited.file);
  await expect(unusedRow(page, sketch.file)).toBeVisible(); // saved without it: now it is unused
  await recordValidation(page, 'main', 'app');
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await attachmentsOf(page, 'main', 'app'))[0]?.file).toBe(sketch.file);
  await expect(unusedRow(page, sketch.file)).toHaveCount(0);
  await expect.poll(async () => (await snapshots(page)).filter((v) => v.file === sketch.file && v.dirty).length).toBeGreaterThan(0);
  expect((await snapshots(page)).filter((v) => v.file === sketch.file && v.dirty).flatMap((v) => v.unused)).not.toContain(edited.file);
  await expect(thumb).toHaveAttribute('src', showing(sketch.file)); // and the old one again
  await expect.poll(() => thumb.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBeGreaterThan(0);
  const beforeUndoSave = git(hlg, ['rev-parse', 'HEAD']).trim();
  await page.keyboard.press('Control+s');
  await nextCommit(hlg, beforeUndoSave);
  await expect(unusedRow(page, edited.file)).toBeVisible();
  expect(parseGraphYaml(readFileSync(join(hlg.root, 'graphs', 'main.yml'), 'utf8')).value!.nodes.find((n) => n.id === 'app')!.attachments![0].file).toBe(sketch.file);

  // ── 13. "Clean up unused attachments…" removes the orphans in one commit ──
  const beforeCleanup = git(hlg, ['rev-parse', 'HEAD']).trim();
  await page.locator('[data-tour="menubar"]').getByRole('button', { name: 'File' }).click();
  await page.getByRole('menuitem', { name: /Clean up unused attachments/ }).click();
  const cleanup = page.getByRole('dialog', { name: 'Clean up unused attachments' });
  await expect(cleanup).toContainText(edited.file.slice('assets/'.length));
  await expect(cleanup).toContainText(moodFile.slice('assets/'.length));
  await expect(cleanup).not.toContainText(sketch.file.slice('assets/'.length));
  await expect(cleanup).not.toContainText(wavFile.slice('assets/'.length));
  await cleanup.getByRole('button', { name: 'Remove 2 files' }).click();
  await expect(page.getByText(/^Removed 2 unused files .* — commit [0-9a-f]{7}/)).toBeVisible();
  const cleaned = await nextCommit(hlg, beforeCleanup);
  expect(git(hlg, ['show', '--name-status', '--format=%s', cleaned]).trim().split('\n')).toEqual([
    expect.stringMatching(/^Clean up unused attachments: /),
    '',
    `D\t${edited.file}`,
  ]);
  expect(existsSync(join(hlg.root, edited.file))).toBe(false);
  expect(existsSync(join(hlg.root, moodFile))).toBe(false);
  for (const f of [sketch.file, wavFile, screenshotFile]) expect(existsSync(join(hlg.root, f)), f).toBe(true);
  expect(git(hlg, ['status', '--porcelain']).trim()).toBe('');
});

test('examples/sketch-to-app: opens, its sketch opens in the pad, its chime plays in the Inspector', async ({ page, hlg }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await recordMedia(page);
  await page.goto(hlg.url);
  const card = page.locator('[data-tour="welcome"]').getByRole('region', { name: 'Examples' }).locator('[data-graph="examples/sketch-to-app"]');
  await expect(card).toBeVisible();
  await card.click();
  const canvas = canvasOf(page, 'examples/sketch-to-app');
  const app = nodeEl(canvas, 'app');
  await expect(app).toBeVisible();
  await expect(app.getByTestId('node-attachments')).toHaveText('1');
  const thumb = app.getByTestId('node-thumbnail').locator('img');
  await expect.poll(() => thumb.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBeGreaterThan(0);

  // the sketch opens in the pad with its strokes, unchanged (Save disabled); Esc closes it
  await clickNode(page, canvas, 'app');
  await attachmentRow(page, 'layout sketch').getByRole('button', { name: 'More actions for layout sketch' }).click();
  await page.getByRole('menuitem', { name: 'Edit sketch' }).click();
  const pad = page.getByRole('dialog', { name: 'Edit sketch' });
  await expect(pad).toBeVisible();
  await expect.poll(() => strokes(page)).toBeGreaterThan(3);
  await expect(pad).toContainText('layout sketch');
  await expect(pad.getByRole('button', { name: 'Save changes' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(pad).toHaveCount(0);

  // the chime plays in the Inspector (and on the canvas the same sound shows as playing)
  await clickNode(page, canvas, 'chime');
  const row = attachmentRow(page, 'chime');
  await expect(row).toContainText('0.8 s');
  await row.getByRole('button', { name: 'Play chime' }).click();
  // the seeded file really plays (decoded, reached `playing`) — the button label alone flips optimistically
  await expect.poll(() => media(page)).toEqual([expect.objectContaining({ src: '/api/assets/4c6c216fde7979a9-chime.wav', played: true })]);
  await expect(page.getByText(/could not be played/)).toHaveCount(0);
  // it ends by itself (0.8 s): the Inspector and the canvas show Play again
  await expect(row.getByRole('button', { name: 'Play chime' })).toBeVisible({ timeout: 10_000 });
  await expect(nodeEl(canvas, 'chime').getByTestId('node-audio')).toHaveAttribute('aria-pressed', 'false');
  expect((await media(page)).filter((m) => m.playing)).toEqual([]);
});
