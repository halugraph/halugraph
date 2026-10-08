---
name: hlg-generative-art
description: "Seeded, repeatable generative art in a halugraph app: seeded generators and noise, same picture at any size, theme colours, p5.js 2 from npm. Use for generative or algorithmic art, instead of algorithmic-art."
---

# Generative art in a halugraph app

The node type's approach says **what** a module does (graphics/canvas, particles, shader, math/random…);
this skill is **how** to make an artwork that is the same every time it should be. `process/compile.md`
(its §7 and §8) and the node types win where this skill differs; say so in `plan.md`. The artist's graph is
the brief: no seed sidebar, "regenerate" button, parameter panel or philosophy file unless the graph asks
for it (the controls it wants are its own ui/* nodes).

If you also have an algorithmic-art skill: its viewer template, p5.js 1.x from a CDN, single HTML file and
philosophy file do not apply here; its ideas may shape the artwork, this skill decides how it is built.

## One seed, a generator per part

```ts
import { createNoise2D } from 'simplex-noise';   // ships its own types
// mulberry32, as math/random uses it: a 32-bit seed in, numbers in [0, 1) out
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// a word or a phrase as the seed: FNV-1a
function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}
// one stream per part, so adding or reordering a part never reshuffles the others
const layoutRng = mulberry32(hashSeed(`${seed}:layout`));
const paletteRng = mulberry32(hashSeed(`${seed}:palette`));
const noise2D = createNoise2D(mulberry32(hashSeed(`${seed}:noise`)));   // noise on its own stream too
```

- The seed comes from the graph: the action ("seed 42", "the same every time"), a wired value, or a
  ui/* control. None given and the action wants repeatability: pick one and write it under
  *Assumptions* in `plan.md`. No URL parameter: halugraph defines none for seeds.
- **One seed per artwork**; every part that draws randomly gets its own generator derived from it, as
  above. No other source of randomness anywhere in the artwork: a single unseeded call makes every reload
  differ.
- A new seed (a wired bang, a button the graph has) rebuilds the artwork from scratch with new
  generators; never keep drawing from the old ones.
- Noise from npm (`simplex-noise`) gets its own stream, as above: it takes about 256 numbers from the
  generator it is given, so sharing one would shift everything drawn after it.

## The same picture at every size and frame rate

- Generate the composition **once, in normalised coordinates** (0..1, or units of the shorter side),
  then draw it scaled to the canvas. A resize redraws; it never re-rolls.
- The number of random draws must not depend on the pixel size or the frame rate: no "one random
  number per pixel", no random calls inside the frame loop of a still picture. Position-based noise
  (`noise2D(x, y)`) is safe: it depends on coordinates, not on how many calls came before.
- Animation is a function of time (`timeMs` from `ctx.onFrame`) and the seed, not of the frame count.
- A **simulation** (particles, flocks, growth) steps at a fixed rate, so it is the same at 60 and 120 Hz
  and under load:

```ts
const STEP = 1 / 60;
let acc = 0;
ctx.onFrame((_timeMs, dt) => {
  acc = Math.min(acc + dt, 0.25);          // at most 15 steps after a stall or a hidden tab
  while (acc >= STEP) { stepSimulation(STEP); acc -= STEP; }
  draw();
});
```

  A chaotic simulation repeats only within one browser engine (`Math.sin` / `Math.exp` may differ in the
  last bits between engines); say so in `plan.md` when exact repeats matter.
- Canvas backing store: CSS size × `Math.min(devicePixelRatio, 2)`, from a ResizeObserver. The canvas's
  CSS size must never follow its backing store: give it an `aspect-ratio` (the node type's 16:9:
  `canvas.style.aspectRatio = '16 / 9'`), fixed CSS sizes or `hlg-canvas--full`; that also reserves its
  space while the page loads.

## Colours from the theme

- Read the palette from the page, never hard-code it:
  `getComputedStyle(document.documentElement).getPropertyValue('--hlg-accent').trim()`. A 2D canvas takes
  that string as it is (`g.fillStyle = accent`, `oklch(…)` included); WebGL needs numbers (`cssRgb` in
  `hlg-shaders`, `cssColor` in `hlg-three`).
- Redraw when it changes: `ctx.listen(matchMedia('(prefers-color-scheme: dark)'), 'change', redraw)`, and
  a `MutationObserver` on `document.documentElement`'s `style` attribute (the output node's `style` input
  sets `--hlg-*` there); disconnect it in `ctx.onDispose`.
- A palette the action describes ("rust and teal") goes into `--hlg-*` variables in `src/style.css`, dark
  and light (Step 7 item 5), and the artwork reads them like any other.

## Techniques without garbage

- **Flow fields:** angle = `noise2D(x * f, y * f) * Math.PI * 2`; particles in typed arrays
  (`Float32Array` x, y, age), allocated once with a cap (graphics/particles: 3000, WebGL above 5000).
- **Packing and Poisson-disc sampling:** a grid of cell size `r / Math.SQRT2` for neighbour tests, not
  all-pairs checks; a fixed number of attempts per point (Bridson: 30).
- **Subdivision and L-systems:** bound the depth or the string length up front (record the bound in
  `plan.md`); build the geometry once, draw it many times.
- **Trails:** a translucent background fill each frame, not a growing list of past positions. Its alpha
  is per frame, so scale it by time: `alpha = 1 - (1 - a60) ** (dt * 60)` (a60 = the alpha tuned at
  60 fps). An 8-bit canvas never fades fully with a small alpha (grey ghosts 10–20 levels above the
  background): keep it above about 0.05, or draw long trails in WebGL with a float target (hlg-shaders).
- **A still artwork** has no frame callback: it draws once, and again from the handlers of a resize, a
  theme change or a new seed (call its `draw()` directly).
- `?hlg-quality=low` (§7): fewer elements and half the resolution; the seed and the composition stay.

## p5.js, when the action names it

- From npm (`npm install --prefix agents/compiles p5`, Step 5), in **instance mode**; p5 2.x ships its
  own types (do not add `@types/p5`, which describes 1.x). p5 2.x has no `preload` and its `setup` may be
  `async`. p5 is large: plain Canvas 2D is the default, p5 only when the action asks for it or the work is
  much simpler with it (say which in `plan.md`).
- One loop: p5 must not run its own. Stop it in `setup` and redraw from the runtime's frame:

```ts
import p5 from 'p5';
// factory (synchronous): the host has its own size, so the canvas never resizes it
const host = ctx.app.h('div', { class: 'hlg-container', style: { aspectRatio: '16 / 9', overflow: 'hidden' } });
let timeMs = 0;                       // the runtime's clock: p5's deltaTime does not advance on redraw()
const sketch = new p5((s: p5) => {
  s.setup = () => {
    s.createCanvas(host.clientWidth || 640, host.clientHeight || 360);
    s.pixelDensity(Math.min(devicePixelRatio, 2));
    s.randomSeed(seed);                 // p5's own random() and noise() follow the artwork's seed
    s.noiseSeed(seed);
    s.noLoop();
  };
  s.draw = () => { /* draw from `seed` and `timeMs` */ };
}, host);
ctx.onFrame((t) => {
  timeMs = t;
  void sketch.redraw().catch((e: unknown) => ctx.error(e));   // redraw() is async in p5 2.x
});
ctx.onDispose(() => sketch.remove());
```

- Embedded files: `await s.loadImage(ctx.attachment('<name>'))` inside an `async setup`.
- Resize with `s.resizeCanvas(host.clientWidth, host.clientHeight)` from a ResizeObserver on the host.

## Accessibility

A canvas that carries meaning gets `role="img"` and an `aria-label` saying what it shows (the App node's
rules). An artwork that moves keeps moving under reduced motion (compile.md Step 7 item 5): there it
avoids large, fast zooms and camera moves, and UI transitions get shorter.

## Checking it (Step 11)

Repeatability is checkable without pixels: emit or store the seed and a small summary of the
composition (count of shapes, first few coordinates, e.g. in `ctx.app.state`), load the page twice and
compare the summaries; resize the viewport and compare again. Never assert on pixels.
