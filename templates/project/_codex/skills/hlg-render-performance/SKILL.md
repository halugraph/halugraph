---
name: hlg-render-performance
description: "Smooth halugraph apps on phones and in long installations: frame budget, adaptive resolution, no per-frame garbage, worker rendering, wake lock. Use for heavy visual graphs or dropped frames."
---

# Rendering performance in a halugraph app

`process/compile.md` §7 already asks for one animation loop, no work when nothing changes, a pixel ratio
of at most 2, reused arrays, disposed GPU and audio resources and the cheap test mode. This skill is
**how** to get there when a graph is heavy. `process/compile.md` (its §7 and §8) and the node types win
where this skill differs; say so in `plan.md`.

## You cannot measure the artist's machine

Workspaces render WebGL in software and Step 11 runs at 640 × 360 in the cheap test mode, so a timing
there says nothing about the artist's GPU. Build the app to **adapt** at run time, and check in Step 11
only that the adaptation runs (below).

## The frame budget and adaptive resolution

```ts
// src/lib/quality.ts — one per app (write it before subagents start, Step 4); THE scale of every heavy canvas
const LOW = new URLSearchParams(location.search).get('hlg-quality') === 'low';
let scale = LOW ? 0.5 : 1;
let avg = 0;                        // smoothed frame time, seconds
let slowFor = 0, fastFor = 0;
let lastDown = 0;                   // the frame time when we last stepped down
let held = false;                   // stepping down did not help: the display, not the GPU, sets the pace
let upAfter = 4;                    // fast seconds before a step up; doubles when a step up was too much
let sinceUp = Infinity;             // seconds since the last step up
export function quality(): number { return scale; }
export function trackFrame(dt: number): void {
  if (LOW || dt <= 0 || dt > 0.25) return;        // the test mode is fixed; ignore pauses
  avg = avg === 0 ? dt : avg + (dt - avg) * 0.05;
  sinceUp += dt;
  slowFor = avg > 1 / 50 ? slowFor + dt : 0;      // slower than 50 fps for a second: step down
  fastFor = avg < 1 / 58 ? fastFor + dt : 0;      // comfortably fast for `upAfter` s: step back up
  if (!held && slowFor > 1 && scale > 0.5) {
    slowFor = 0;
    // a capped display (Safari: 30 fps in a frame until it is clicked; Low Power Mode) stays as slow when
    // the canvas gets smaller: undo the step and stop stepping down
    if (lastDown > 0 && avg > lastDown * 0.9) { scale = Math.min(1, scale / 0.8); held = true; return; }
    // slow again right after a step up: retry that size later and later, so the resolution never pumps
    if (sinceUp < 3) upAfter = Math.min(upAfter * 2, 300);
    lastDown = avg;
    scale = Math.max(0.5, scale * 0.8);
  }
  if (fastFor > upAfter && scale < 1) { scale = Math.min(1, scale / 0.8); fastFor = 0; lastDown = 0; sinceUp = 0; }
}
```

- One module (the heaviest, or the output) calls `trackFrame(dt)` from its `ctx.onFrame`; every heavy
  canvas reads `quality()` when it sizes its backing store, and resizes only when the value changed.
- `quality()` is the **only** resolution scale: it is 0.5 in test mode already, so a module that uses it
  does not also halve its backing store for `?hlg-quality=low` (it may still use fewer particles or
  iterations there).
- Lower the internal resolution before you lower what the artwork shows (particle counts, iterations);
  never change the composition of a seeded artwork (hlg-generative-art).
- Display refresh rates differ (30 when capped, 60, 90, 120, 144 Hz): animate by time (`dt`, `timeMs`),
  never per frame.

## Work per frame

- **No allocation in `ctx.onFrame`:** no `new`, array or object literals, closures, `map`/`filter`/`slice`,
  template strings for colours. Preallocate typed arrays and reuse them.
- **No layout reads:** `getBoundingClientRect`, `offsetWidth`, `clientWidth` after a DOM write force a
  layout. Sizes come from a ResizeObserver; positions from pointer events.
- **DOM:** change `transform` and `opacity` (no layout), not `top`/`width`; update text only when it
  changed.
- **Canvas 2D:** batch one path per colour, avoid `shadowBlur` and per-shape `filter`, pre-render repeated
  sprites to an offscreen canvas and `drawImage` them, and use `getImageData` only with
  `getContext('2d', { willReadFrequently: true })`.
- **Many moving things:** past a few thousand, move them to the GPU (graphics/particles switches to WebGL
  points above about 5000; hlg-shaders, hlg-three instancing).

## A worker for heavy drawing

`canvas.transferControlToOffscreen()` moves drawing off the main thread (Chromium 69+, Firefox 105+,
Safari 16.4+; WebGL in a worker: Safari 17+). It keeps the **one frame loop**: the worker draws when the
module's `ctx.onFrame` posts it a message, never on its own timer.

```ts
const worker = new Worker(new URL('../../lib/render.worker.ts', import.meta.url), { type: 'module' });
const offscreen = canvas.transferControlToOffscreen();
worker.postMessage({ type: 'init', canvas: offscreen }, [offscreen]);
let busy = false;
const frame = { type: 'frame', timeMs: 0, dt: 0, scale: 1 };   // one object, reused every frame
ctx.listen(worker, 'message', () => { busy = false; });         // the worker answers after each frame
ctx.listen(worker, 'error', (e) => { busy = false; ctx.error(e.message); });   // never freeze on an error
ctx.onFrame((timeMs, dt) => {
  if (busy) return;                                             // never queue frames behind a slow worker
  busy = true;
  frame.timeMs = timeMs;
  frame.dt = dt;
  frame.scale = quality();
  worker.postMessage(frame);
});
ctx.onDispose(() => worker.terminate());
```

- After the transfer, the main thread cannot size the canvas: send sizes in messages (from the
  ResizeObserver) and set `canvas.width` / `height` in the worker.
- Messages carry numbers and transferable buffers, never DOM objects. A worker's errors reach the page only
  through `ctx.error`.
- Feature-detect `transferControlToOffscreen` and keep a main-thread path.

## Hidden pages and long runs

- A hidden tab gets no frames (`ctx.onFrame` pauses by itself); timers keep running throttled. Pause other
  heavy work on `visibilitychange` (`document.hidden`); audio keeps playing (hlg-web-audio).
- Installations run for days: wrap times that go to the GPU (hlg-shaders), keep every history in a ring
  buffer of fixed size, reuse textures and buffers instead of creating new ones, and dispose what you
  replace (hlg-three: `renderer.info.memory` stays flat).
- **Full screen** on request: `element.requestFullscreen()` from a click (the preview allows it).
- **Wake lock** (a screen that must not sleep): `navigator.wakeLock.request('screen')` after a gesture,
  again on every `visibilitychange` back to visible (the browser releases it when hidden). The preview's
  frame does not allow it: feature-detect and ignore the refusal; it works on the published page. Only
  when the action asks for an installation or kiosk.

## Checking it (Step 11)

Assert that frames advance and that the adaptation is wired: with `?hlg-quality=low`, `quality()` is 0.5
(expose it through `ctx.app.state` only if the plan says so). Never fail a check on a frame rate measured
in the workspace.
