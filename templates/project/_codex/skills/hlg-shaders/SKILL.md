---
name: hlg-shaders
description: "GLSL and raw WebGL in a halugraph app: readable errors, precision, long-running time, feedback buffers, float and video textures, context loss and limits. Use for graphics/shader or any WebGL code."
---

# Shaders and WebGL in a halugraph app

The node type's approach says **what** a module does (graphics/shader: uniforms, ports, fallback); this
skill is **how** to make it robust. `process/compile.md` (its §7 and §8) and the node types win where this
skill differs; say so in `plan.md`.

## Always

- Render in `ctx.onFrame` only; skip the draw when nothing changed and nothing animates.
- **Size:** backing store = CSS size × `Math.min(devicePixelRatio, 2)` (× 0.5 with `?hlg-quality=low`),
  set from a ResizeObserver (`ctx.onDispose(() => ro.disconnect())`), never read from layout every frame.
  The CSS size must never follow the backing store: `.hlg-canvas` is `height: auto`, so give the canvas an
  `aspect-ratio` (the node type's default: `canvas.style.aspectRatio = '16 / 9'`), fixed CSS sizes (wired
  `width`/`height`) or `hlg-canvas--full`. Otherwise every resize changes the observed height, Chromium
  reports "ResizeObserver loop completed with undelivered notifications" and the page shows it as an error.
- After each resize: `gl.viewport(0, 0, canvas.width, canvas.height)`; `u_resolution` is that backing-store
  size in pixels, not the CSS size.
- Every GL object you create (programs, shaders, buffers, textures, framebuffers, vertex arrays) is deleted
  in `dispose()`. Release the context there too: `gl.getExtension('WEBGL_lose_context')?.loseContext()`.
- Errors reach the artist: `ctx.error(...)` plus the node type's dark fallback, never a blank canvas.

## Compiling with useful errors

```ts
// `#version 300 es` must be the very first characters of a WebGL2 shader: no blank line before it
const HEADER = '#version 300 es\nprecision highp float;\n';
const HEADER_LINES = 2;
function compile(gl: WebGL2RenderingContext, type: number, body: string): WebGLShader | null {
  const sh = gl.createShader(type);
  if (!sh) return null;
  gl.shaderSource(sh, HEADER + body);
  gl.compileShader(sh);
  if (gl.getShaderParameter(sh, gl.COMPILE_STATUS) || gl.isContextLost()) return sh;
  // "ERROR: 0:12: …" counts the header too: report the line of *your* text
  const log = (gl.getShaderInfoLog(sh) ?? '').replace(/ERROR: 0:(\d+):/g, (_m, n: string) => `ERROR: line ${Number(n) - HEADER_LINES}:`);
  gl.deleteShader(sh);
  ctx.error(`Shader did not compile: ${log}`);
  return null;
}
```

Check `LINK_STATUS` the same way (`getProgramInfoLog`). Look uniform locations up **once** after linking
and keep them; a uniform the compiler removed has a `null` location, and setting it is a harmless no-op.

- **GLSL ES 3.00** (WebGL2) has no `gl_FragColor` and no `texture2D`: declare `out vec4 fragColor;` and use
  `texture()`. A Shadertoy port needs a `main()` that calls `mainImage(fragColor, gl_FragCoord.xy)`, and its
  `iTime` / `iResolution` become the node's `u_time` / `u_resolution`.
- **WebGL1 fallback** (GLSL ES 1.0): no `#version`, `gl_FragColor`, `texture2D`, and
  `#ifdef GL_FRAGMENT_PRECISION_HIGH` → `precision highp float;` `#else` → `mediump` (many phones lack
  `highp` in fragment shaders there). Non-power-of-two textures there need `CLAMP_TO_EDGE` and no mipmaps.
- **Full-screen triangle without buffers** (WebGL2): in the vertex shader
  `vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);`
  then `gl.drawArrays(gl.TRIANGLES, 0, 3)`.
- Long GLSL can live in `src/lib/<name>.frag` imported with `?raw` (Vite's client types declare it).

## Time that stays exact

`u_time` is a 32-bit float: after a day its steps are milliseconds wide and `sin(u_time * 40.0)` stutters.
Installations run for days. Compute phases **in JavaScript** (64-bit) and upload them wrapped to 0..1 — e.g.
`gl.uniform1f(uPhase, (t * 0.7) % 1)` used as `sin(6.2831853 * u_phase)` — one per speed the shader needs.
Wrapping `u_time` itself only works at a period every motion repeats on; any other speed jumps at each wrap.

## Theme colours as uniforms

`getComputedStyle(document.documentElement).getPropertyValue('--hlg-accent')` can be `oklch(…)` or
`color-mix(…)`, kept as written. Resolve any CSS colour to numbers through a 1×1 canvas:

```ts
// sRGB, 0..1, for a vec3 uniform. A colour the browser cannot parse (a misspelt variable gives '') would
// draw black: it is reported and comes back magenta instead
function cssRgb(css: string): [number, number, number] {
  if (!CSS.supports('color', css.trim())) { ctx.error(`Not a CSS colour: "${css}"`); return [1, 0, 1]; }
  const g = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
  if (!g) return [1, 0, 1];
  g.fillStyle = css.trim();
  g.fillRect(0, 0, 1, 1);
  const [r, gr, b] = g.getImageData(0, 0, 1, 1).data;
  return [r / 255, gr / 255, b / 255];
}
```

## Feedback (trails, reaction-diffusion, fluid)

- Two framebuffers, **ping-pong**: read texture A while drawing into B, then swap. Sampling the texture
  you are drawing into is "a feedback loop" error and draws nothing.
- **Decay per second, not per frame:** pass `k = 1 - (1 - k60) ** (dt * 60)` (k60 = the mix tuned at
  60 fps) as a uniform; a fixed per-frame `mix(prev, next, k)` makes trails half as long at 120 Hz. In an
  8-bit target a slow fade stalls 10–20 levels above the background (rounding) and leaves grey ghosts: long
  trails need a float target or a small constant subtracted each step.
- A simulation steps at a **fixed rate** with an accumulator — `acc = Math.min(acc + dt, 0.25); while (acc
  >= STEP) { step(); acc -= STEP; }` — so it runs the same at 60 and 120 Hz and catches up at most 0.25 s.
- **Float targets:** try `RGBA32F`, then `RGBA16F`, then `RGBA8`, and keep the first for which
  `gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE`. Rendering into floats needs
  `EXT_color_buffer_float` — many phones offer only `EXT_color_buffer_half_float`, which allows `RGBA16F` —
  and linear filtering of 32-bit floats needs `OES_texture_float_linear`. Say the fallback in `plan.md`.
- Simulation state lives at a fixed internal size (it is not tied to the screen); only the final pass is
  drawn at the canvas size. `?hlg-quality=low` halves that internal size.

## Images, canvases and video as textures

- Upload an image once (after `decode()`); a canvas when its producer changed; a **video only when it has
  a frame** (`readyState >= 2`) and only for a new frame (`requestVideoFrameCallback` where it exists,
  else every frame).
- `gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)` for images, canvases and videos (or flip `v` in the
  shader; pick one), and `UNPACK_PREMULTIPLY_ALPHA_WEBGL` when the image has transparency you blend. Both
  are **ignored for an `ImageBitmap`**: create it flipped instead,
  `createImageBitmap(blob, { imageOrientation: 'flipY', premultiplyAlpha: 'premultiply' })`.
- A remote image or video without CORS cannot be uploaded at all: `texImage2D` throws a `SecurityError`.
  It needs `crossOrigin = 'anonymous'` and the server's permission; embedded attachments are same-origin.

## Context loss and the context limit

- `ctx.listen(canvas, 'webglcontextlost', (e) => e.preventDefault())` (so the browser may restore it), and
  on `webglcontextrestored` rebuild **every** GL object; stop drawing while it is lost.
- Browsers keep only a handful of WebGL contexts per page (Chromium: about 16, fewer on phones); past
  that, the oldest is lost without warning. A graph with many shader and 3D nodes shares contexts: one
  renderer module that draws the nodes' passes, or one canvas with scissor regions. Count the WebGL nodes
  in Step 4 and write the choice in `plan.md`.
- `preserveDrawingBuffer: true` only when the node's **output** `texture` is wired (another node reads this
  canvas, graphics/shader) or a still is taken outside the frame (hlg-capture); it costs speed.

## Speed

- About 100 loop iterations per pixel on a laptop (the node type). Branches on uniforms are cheap,
  branches on per-pixel noise are not.
- `?hlg-quality=low` (§7): half the internal resolution, fewer iterations (a `#define` or a uniform),
  and at most 30 frames a second. Never in the shipped app. With `hlg-render-performance`'s `quality()`
  helper in the app it is the only resolution scale (0.5 in test mode already): never halve twice.
- Heavy or many-pass effects that still drop frames: `hlg-render-performance`.

## Checking it (Step 11)

Open the build with `?hlg-quality=low`: a compile error shows in the runtime's error banner, so assert
that the page has no `.hlg-error` element and that frames advance (a value the node emits, or its `time`
input moving). Never compare pixels: workspaces render WebGL in software.
