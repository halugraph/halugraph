---
name: hlg-audio-reactive
description: "Sound-driven visuals in a halugraph app: analyser data, log bands, smoothing, auto-gain, onsets, flashing limits. Use when a module animates from audio/analyser or an action wants audio-reactive visuals."
---

# Audio-reactive visuals in a halugraph app

The node type's approach says **what** a module does; this skill is **how** the picture follows the
sound. `process/compile.md` (its §7 and §8) and the node types win where this skill differs; say so in
`plan.md`. The drawing itself follows the node type (graphics/canvas, shader, particles…) and, for the GPU
parts, `hlg-shaders` or `hlg-three`.

## What the analyser sends (audio/analyser)

- `spectrum`: a `Float32Array` of `fftSize / 2` bins in 0..1. It is `getByteFrequencyData` / 255, so it is
  **already in decibels**, mapped from the analyser's `minDecibels` (−100) to `maxDecibels` (−30). Do not
  take a logarithm again; shape it with a curve (`v ** 1.5`) if it looks too busy.
- Bins are **linear** in frequency: bin `i` is `i * sampleRate / fftSize` Hz. Half the bins lie above
  11–12 kHz, where music has little energy, so raw bars crowd the bass and the mids into a few bars on the
  left and leave most of the width nearly flat.
- `waveform`: `fftSize` samples in −1..1. `level`: RMS in 0..1 (about 0.7 for a full-scale sine), lightly
  smoothed.
- The arrays are **reused every frame**: read them in the handler, copy (`set`) what you keep.
- **Smoothing belongs to the analyser module.** Its `smoothingTimeConstant` (0.8 by default) is applied each
  time it reads the spectrum, once per frame, so it smooths over half the time on a 120 Hz screen, and it
  blunts onsets. When the visual wants punch, plan the analyser at 0–0.3 (its action, Step 4) and do all
  smoothing in the consumer with `follow()` below; say which in `plan.md`.

## Log-spaced bands (computed once)

```ts
// edges of up to `count` bands from 40 Hz (at least 2 bins) to 16 kHz, as bin indexes; bands that would
// share a bin are merged, so a small fftSize gives fewer, wider bands instead of identical bars
function bandEdges(bins: number, sampleRate: number, count: number): Uint16Array {
  const hzPerBin = sampleRate / (bins * 2);
  const lo = Math.max(40, 2 * hzPerBin);
  const hi = Math.min(16000, (bins - 1) * hzPerBin);
  const edges: number[] = [];
  for (let k = 0; k <= count; k += 1) {
    const bin = Math.round((lo * (hi / lo) ** (k / count)) / hzPerBin);
    if (edges.length === 0 || bin > edges[edges.length - 1]) edges.push(bin);
  }
  return Uint16Array.from(edges);       // edges.length - 1 bands; recompute only when `bins` changes
}
// per frame: band k = the mean (or the max, for punch) of spectrum[edges[k] .. edges[k + 1]]
```

`sampleRate` is `ctx.app.audioContext().sampleRate`. Keep the band values in a `Float32Array` you allocate
once. With fftSize 512 a bin is about 94 Hz at 48 kHz: ask for the default 2048 when the bass matters.

## Envelopes that do not depend on the frame rate

Phones run at 60 Hz, some screens at 120 Hz or more, a busy laptop drops frames. Smooth with time
constants, not per-frame factors:

```ts
const ATTACK = 0.03, RELEASE = 0.25;            // seconds
function follow(current: number, target: number, dt: number): number {
  const tau = target > current ? ATTACK : RELEASE;
  return current + (target - current) * (1 - Math.exp(-dt / tau));
}
// ctx.onFrame((_t, dt) => { for (let k = 0; k < count; k += 1) env[k] = follow(env[k], bands[k], dt); })
```

- **Noise floor:** `Math.max(0, v - floor) / (1 - floor)` with a floor around 0.05–0.1, so silence is still.
- **Auto-gain:** track a slow peak (rises at once, falls over 5–10 s) and divide by it, with a minimum, so
  quiet and loud songs both fill the picture. Say in `plan.md` when the action wants raw levels instead.

## Onsets and beats

- **Spectral flux:** the sum over bands of the positive change since the last frame, after the noise
  floor. An onset is a flux above `Math.max(mean + 1.5 * deviation, MIN_FLUX)` over the last 0.7 **seconds**
  — a ring buffer of (time, flux) pairs allocated once, big enough for 240 Hz — with `MIN_FLUX` about 0.02
  per band, so near-silence never fires; and at least 120 ms after the previous onset.
- Kick drums live in the lowest bands (40–150 Hz): a flux over those alone gives "on the beat".
- A tempo estimate from onset intervals needs several seconds; prefer reacting to onsets, and use a
  tempo only when the graph has one (time/metro, MIDI clock).
- **Latency:** the analyser sees the sound before the speakers play it, so visuals lead by the output
  latency (about 10–40 ms wired, 150–300 ms over Bluetooth). Where `audio.outputLatency` is known, delay
  onset-driven events by it.
- Onsets resolve to one frame. Sound that is scheduled (hlg-web-audio) can drive visuals more exactly
  through the graph's own events.

## Flashing (photosensitivity)

Full-screen or large-area changes of brightness or saturated red must stay at **three flashes a second
or fewer** (WCAG 2.3.1): rate-limit what an onset can trigger (at least 333 ms between flashes) and
prefer motion, scale or hue over brightness. When the action explicitly asks for a faster strobe, build
it as asked and report a `warning` diagnostic naming the risk (with subagents: tell the main agent, who
reports it).

## Performance

- Read `spectrum` once per frame; do the band maths in typed arrays you allocate once; no `map`,
  `slice` or new objects per frame.
- Several visuals of one sound share one analyser (fan out its outputs); do not add analysers per visual.
- Draw only what changed; `?hlg-quality=low` (§7) lowers the resolution and the number of bars or
  particles, never the analysis.

## Checking it (Step 11)

You cannot hear or judge the motion. Click the start overlay, then wait for sound to arrive with
`await page.waitForFunction(() => Number(window.__hlg.graph.lastValue('<analyser id>', 'level')) > 0)`
(the default timeout: a cold browser's audio clock can take longer than half a second to start), and
assert that the visual's own state moved (a value it emits, or `__hlg.app.state`). Never assert on pixels
or record a video.
