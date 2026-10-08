---
name: hlg-three
description: "three.js in a halugraph app: renderer on ctx.onFrame, resize, colour management, physical lights, disposal, instancing, models without downloads. Use when a module imports three (scene-3d, mesh)."
---

# three.js in a halugraph app

The node types say **what** to build (graphics/scene-3d owns the renderer, camera and lights;
graphics/mesh builds one object and emits it); this skill is **how**. `process/compile.md` (its §7 and §8)
and the node types win where this skill differs; say so in `plan.md`. Custom GLSL inside three.js
materials: the GLSL parts of `hlg-shaders` apply.

## Install and import

- `npm install --prefix agents/compiles three @types/three` (Step 5). `@types/three` follows `three`
  minor for minor, and a newer one describes APIs an older `three` lacks: in a project that has `three`
  already, check its version first (`npm ls --prefix agents/compiles three`) and install
  `@types/three@0.<that minor>`; list both in `app/package.json`.
- `import * as THREE from 'three'`. Add-ons from one path per app, the one the node type names
  (`three/examples/jsm/controls/OrbitControls.js`); `three/addons/…` is the same code under another name.
- WebGLRenderer, as the node type says. Not WebGPURenderer: it changes the import paths and the material
  system.

## The renderer

```ts
const LOW = new URLSearchParams(location.search).get('hlg-quality') === 'low';
const renderer = new THREE.WebGLRenderer({ antialias: !LOW, alpha: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2) * (LOW ? 0.5 : 1));   // or quality(), see below
const canvas = renderer.domElement;
canvas.className = 'hlg-canvas';
canvas.style.aspectRatio = '16 / 9';   // the node type's default; see "Size" below
const ro = new ResizeObserver(([entry]) => {
  const { width, height } = entry.contentRect;
  if (width === 0 || height === 0) return;
  renderer.setSize(width, height, false);          // false: the backing store only, never the CSS size
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
});
ro.observe(canvas);
ctx.onDispose(() => ro.disconnect());
ctx.onFrame(() => { controls?.update(); renderer.render(scene, camera); });   // never setAnimationLoop
```

- **Size.** The canvas's CSS size must never follow its backing store. `.hlg-canvas` is `height: auto`, so
  without an `aspect-ratio` (or fixed CSS sizes from wired `width`/`height`, or `hlg-canvas--full`) each
  `setSize` changes the height the observer watches: Chromium then reports "ResizeObserver loop completed
  with undelivered notifications", the page shows it as an error, and the scene keeps the canvas's
  default 2:1 shape.
- With `hlg-render-performance`'s `quality()` helper in the app, use it as the only scale
  (`Math.min(devicePixelRatio, 2) * quality()`): it is 0.5 in test mode already.
- One renderer per scene node. Several 3D scenes in one app count against the browser's WebGL context
  limit (see `hlg-shaders`); share one renderer when the graph has many.
- Render when something moves; a still scene renders on input changes and resizes only.
- `antialias` cannot change after creation, hence the `LOW` check at construction.

## Colour and light

- Colour management is on by default: `new THREE.Color('#ff3d7f')` and hex strings are sRGB in, and
  `renderer.outputColorSpace` is sRGB out. Washed-out or too dark colours come from a texture without
  `texture.colorSpace = THREE.SRGBColorSpace` (colour maps only; normal, roughness and other data maps
  stay linear). GLTFLoader sets this itself. `encoding`, `sRGBEncoding` and `outputEncoding` are gone
  (TS2339): use `colorSpace` and `outputColorSpace`.
- Theme colours: `getComputedStyle(document.documentElement).getPropertyValue('--hlg-accent').trim()`
  can be `oklch(…)` or `color-mix(…)`, which the browser keeps as written and `THREE.Color` cannot parse
  (it warns and gives white). Resolve any CSS colour through a 1×1 canvas:

```ts
// a colour the browser cannot parse (a misspelt variable gives '') is reported and comes back magenta
function cssColor(css: string, out: THREE.Color): THREE.Color {
  if (!CSS.supports('color', css.trim())) { ctx.error(`Not a CSS colour: "${css}"`); return out.setRGB(1, 0, 1); }
  const g = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
  if (!g) return out.setRGB(1, 0, 1);
  g.fillStyle = css.trim();
  g.fillRect(0, 0, 1, 1);
  const [r, gr, b] = g.getImageData(0, 0, 1, 1).data;
  return out.setRGB(r / 255, gr / 255, b / 255, THREE.SRGBColorSpace);
}
```

- **Light is physical** (three r155 on; the old mode is gone since r165). Old tutorials' `PointLight` /
  `SpotLight` intensity 1 with `decay` 2 falls off with the square of the distance: dim one unit away and
  nearly black a few units away. Use candela-scale values (about 20–100 for a lamp a few units away) or
  `decay: 0`; `DirectionalLight`, `HemisphereLight` and `AmbientLight` about 1–3.
- Tone mapping (`ACESFilmicToneMapping`, `AgXToneMapping`) when the action wants filmic light; set
  `toneMappingExposure` from it.

## Disposing (recompiles and long runs leak otherwise)

`renderer.dispose()` frees the renderer, **not** the scene. In `dispose()`, walk what you created:

```ts
function disposeObject(root: THREE.Object3D): void {
  root.traverse((o) => {
    if (o instanceof THREE.Mesh || o instanceof THREE.Points || o instanceof THREE.Line) {
      o.geometry.dispose();
      const materials: THREE.Material[] = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of materials) {
        for (const value of Object.values(m)) if (value instanceof THREE.Texture) value.dispose();
        m.dispose();
      }
    }
  });
}
```

- Also render targets, `PMREMGenerator`, controls (`controls.dispose()`), then `renderer.dispose()`.
- A mesh node disposes its own geometry and material (it created them); the scene node only removes
  objects it received (`scene.remove`), on replacement (`info.slot`) and on dispose.
- `renderer.info.memory` (geometries, textures) should stay flat while the app runs.

## Many objects

- More than about 100 copies of one shape: one `InstancedMesh`, not 100 meshes. After moving instances
  (`setMatrixAt`): `mesh.instanceMatrix.needsUpdate = true` and `mesh.computeBoundingSphere()` — three.js
  keeps the bounds it computed first, so moved instances vanish at the screen edges or the whole mesh is
  culled; or `mesh.frustumCulled = false` for a swarm that fills the view. After `setColorAt`:
  `if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true`.
- Reuse `Vector3`, `Matrix4` and `Quaternion` objects in `ctx.onFrame`; never `new` there.
- Shadows cost a render per light: one shadow-casting light at most, `shadow.mapSize` 1024, none with
  `?hlg-quality=low` (also half the pixel ratio and about a tenth of the instances).

## Light and models without downloads

- Reflections and soft light without an HDR file:
  `scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture`
  (`RoomEnvironment` from `three/examples/jsm/environments/RoomEnvironment.js`; dispose the generator).
- Models are `embed` attachments: `await new GLTFLoader().loadAsync(ctx.attachment('<name>'))` in
  `start()`.
- Compressed models: the three.js docs point the DRACO and KTX2 decoders at a CDN. Copy the decoder files
  from `agents/compiles/node_modules/three/examples/jsm/libs/draco/` (or `basis/`) into the app's
  `public/` folder and point the loader there with a relative URL
  (`dracoLoader.setDecoderPath(new URL('draco/', document.baseURI).href)`). Meshopt needs no files:
  `import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js'`.
- Text in 3D: a `CanvasTexture` drawn with the page's fonts, not a downloaded font file.

## Checking it (Step 11)

With `?hlg-quality=low`: the page has no `.hlg-error` element, every mesh node emitted its object
(`window.__hlg.graph.lastValue('<mesh id>', 'object')` is set) and the canvas has a size. Never compare
pixels: workspaces render WebGL in software.
