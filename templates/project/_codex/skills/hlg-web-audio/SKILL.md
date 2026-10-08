---
name: hlg-web-audio
description: "Web Audio in a halugraph app: shared context, gesture start, click-free changes, audio-clock scheduling, voices, samples, worklets, Tone.js. Use when a module makes or schedules sound."
---

# Web Audio in a halugraph app

The node type's approach says **what** a module does; this skill is **how** to make it sound right.
`process/compile.md` (its §7 and §8) and the node types win where this skill differs; say so in `plan.md`.

## Always

- **One context:** `ctx.app.audioContext()`. Never create your own: nodes of two contexts cannot be
  connected (`InvalidAccessError`), and the runtime's "click to start" overlay resumes only the shared one.
  Never `close()` it either; the runtime does on dispose.
- **Sound after a gesture:** `await ctx.app.requireUserGesture({ text: 'Click to start the sound' })` in
  `start()` (audio/dac does it). Nothing plays on load.
- **Synchronous factory:** build the audio graph in the factory, `await` only in `start()` or a handler,
  stop sources and disconnect in `dispose()`.
- **Libraries from npm** into the shared toolchain (`compile.md` Step 5). Samples are `embed` attachments
  (`ctx.attachment('<name>')`) or files under `src/assets/`.
- **Visible errors:** `ctx.error(err)`; feature-detect (`'audioWorklet' in audio`) and explain what is
  missing in a `hlg-message`.

## Click-free changes

| symptom | cause | fix |
|---|---|---|
| zipper noise, clicks on slider moves | `param.value = x` while it sounds | `param.setTargetAtTime(x, audio.currentTime, 0.01)` |
| `RangeError` on a release | `exponentialRampToValueAtTime(0, t)`: the target must not be 0 | ramp to `0.0001`, then `setValueAtTime(0, end)`; or `setTargetAtTime(0, t, release / 4)` |
| click at the end of a note | `source.stop()` at full level | ramp the voice gain to 0 over about 10 ms, then `source.stop(t + 0.012)` |
| jump when retriggered mid-ramp | `cancelScheduledValues` falls back to the last set value | `cancelAndHoldAtTime(t)`; Firefox has none: `const v = p.value; p.cancelScheduledValues(t); p.setValueAtTime(v, t);` |

## Timing: the audio clock, not timers

`setTimeout` and `ctx.onFrame` jitter by milliseconds to tens of milliseconds under load, and
`ctx.onFrame` stops in a hidden tab. Musical events are **scheduled ahead on the audio clock**:

```ts
// inside one module: a 25 ms timer schedules every step due in the next 100 ms. All times in SECONDS
// on the audio clock (time/metro's `interval` is in milliseconds: divide by 1000).
const LOOKAHEAD = 0.1;
let stepLength = 0.125;
let anchorTime = 0;
let anchorStep = 0;
let step = 0;
let timer = 0;
const timeOf = (n: number): number => anchorTime + (n - anchorStep) * stepLength;   // drift-free
function setStepLength(seconds: number): void {   // a tempo change applies from the next unscheduled step
  anchorTime = timeOf(step);
  anchorStep = step;
  stepLength = seconds;
}
function schedule(): void {
  const now = audio.currentTime;
  // after a stall (a long task, garbage collection, a throttled timer): skip what was missed, never a burst
  if (timeOf(step) < now) step += Math.ceil((now - timeOf(step)) / stepLength);
  for (let t = timeOf(step); t < now + LOOKAHEAD; t = timeOf(step)) {
    playStep(step, t);   // osc.start(t), voice.gain.setValueAtTime(level, t), …
    step += 1;
  }
}
// start(): anchorTime = audio.currentTime + 0.05; anchorStep = step = 0; timer = window.setInterval(schedule, 25);
// dispose(): window.clearInterval(timer);
```

Wires carry values, not timestamps: metro → sequencer → envelope happens "now". When the action cares
about tight timing (tempo, grooves, drums):
- keep the scheduling inside one module (the sequencer schedules its own voices), or
- couple the modules through one documented protocol: the scheduler writes the event's audio time with
  `ctx.app.state.set('audio:eventTime', t)` just before **every** emit — the note on and the note off (the
  off's time is the on's time plus the gate length on the audio clock, even when the off is emitted
  later on a timer, as audio/sequencer does). The receiver plays at `Math.max(t, audio.currentTime)`,
  falls back to `audio.currentTime` without a value, and deletes the key after use. Write the protocol in
  `plan.md`; with subagents those modules stay together (Step 4). Visuals that show the step wait for it.

Modulation that must keep running in a hidden tab is an `OscillatorNode` or `ConstantSourceNode` wired
into the `AudioParam`, never a per-frame `setValueAtTime`.

## Voices and samples

- An `OscillatorNode` or `AudioBufferSourceNode` plays **once** (`start()` twice throws
  `InvalidStateError`): a new source per note, freed after it ends with `src.onended = () => src.disconnect();`.
  Not `ctx.listen` here: its remover is kept until the module is disposed, so a sequencer running for days
  would keep every source it ever played.
- Polyphony: a voice pool with a cap (8–16); steal the oldest released voice (release ramp, then stop).
- `createMediaElementSource(el)` once per element; a second call throws.
- Decode an embedded sample once, in `start()`, then play a cheap `AudioBufferSourceNode` per hit:
  `const buffer = await audio.decodeAudioData(await (await fetch(ctx.attachment('kick'))).arrayBuffer());`
- Web Audio calls that take arrays want arrays they own: pass `new Float32Array(v)` (compile.md
  Step 10, TS2345).

## Levels

Several full-scale voices clip. `1 / voices` per voice never clips; `1 / Math.sqrt(voices)` assumes the
voices are unrelated and clips on unison and chord attacks (8 voices can peak near 3): use it only with
headroom after it, and say which in `plan.md`. The dac's compressor softens peaks; it is not a limiter and
not a mixer. Noise, square and saw waves are loud: start around gain 0.25. After a waveshaper or a feedback
path, a 20 Hz highpass removes DC. Delay feedback stays at or below 0.95 with a lowpass in the loop
(audio/delay).

## AudioWorklet (custom DSP)

Only when no built-in node does it (granular, bit-crushing, custom oscillators). The processor lives in
`src/lib/` (a helper, not a node module) and Vite bundles it:

```ts
import processorUrl from '../../lib/grain.worklet.ts?worker&url';   // the relative path from your module
// start():
await audio.audioWorklet.addModule(processorUrl);
const node = new AudioWorkletNode(audio, 'grain', { outputChannelCount: [2] });
```

```ts
// src/lib/grain.worklet.ts — the audio thread's names, declared HERE: the template's tsconfig makes every
// .ts file a module, so they stay out of main-thread code (a .d.ts would make them global)
declare const sampleRate: number;
declare class AudioWorkletProcessor { readonly port: MessagePort; }
declare function registerProcessor(name: string, ctor: new () => AudioWorkletProcessor): void;
class Grain extends AudioWorkletProcessor {
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const input = inputs[0]?.[0];     // undefined when nothing is connected
    if (input) for (const channel of outputs[0] ?? []) channel.set(input);   // your DSP here
    return true;                      // keep running; allocate nothing in here
  }
}
registerProcessor('grain', Grain);
```

Use `sampleRate` only inside the worklet. Hand a worklet an embedded file as
`new URL(ctx.attachment('<name>'), document.baseURI).href`.

## Tone.js

Only when the action or a library choice calls for it. Tone keeps **one** global context: put
`if (Tone.getContext().rawContext !== audio) Tone.setContext(audio);` in one helper, `src/lib/tone.ts`, that
every Tone module imports — each `setContext` makes a new Tone context with its own Transport, so calls in
several modules give Transports that drift apart. Never `Tone.getContext().dispose()` or
`setContext(x, true)`: both close the shared AudioContext and silence the app. Tone nodes are not
AudioNodes: on an `audio` output emit a native `GainNode` the Tone node connects into
(`toneNode.connect(gain)`). Schedule with the `time` argument Tone passes to callbacks
(`synth.triggerAttackRelease('C4', '8n', time)`), never `Tone.now()` inside them. Dispose every Tone node
in `dispose()`. Tone ships its own types.

## Phones and hidden tabs

- iOS mutes Web Audio with the ring/silent switch unless `navigator.audioSession.type = 'playback'`
  (Safari 16.4+; feature-detect, declare the type in `src/lib/` when TypeScript lacks it). Set it before
  the first sound in instruments and music apps.
- A context interrupted by a call resumes on the next gesture (the runtime handles it).
- Chromium throttles the timers of hidden pages that play no sound; a playing page keeps its scheduler.

## Checking it (Step 11)

You cannot hear the build. After a click on the overlay, wait for what the page knows with
`page.waitForFunction` (the default timeout; the audio clock can take a moment to start in a cold
browser): `window.__hlg.app.audioRunning` is true, and the graph's last values are what the action implies
(`__hlg.graph.lastValue('seq', 'note')`). Audio ignores `?hlg-quality=low`. Never record audio in a check.
