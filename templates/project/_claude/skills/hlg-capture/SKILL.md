---
name: hlg-capture
description: "Capture in a halugraph app: PNG stills from 2D and WebGL canvases, video with sound, frame-exact export, downloads. Use to save a picture, record video or sound, export media, or process video/webcam frames."
---

# Capture and export in a halugraph app

No node type covers capture: it is a feature of a module the graph asks for (a button that saves a
picture, a record toggle). This skill is **how**. `process/compile.md` (its §7 and §8) and the node types
win where this skill differs; say so in `plan.md`. The App picture and the Step 11 checks are not this:
they use `tools/cmd/halugraph-picture.mjs` and the project's Playwright, never code in the app. A poster
or a print is also a feature of the app (a button that saves it), never a file the compile writes.

## Downloads

Start every download from a click or key handler (user activation): the preview runs in a frame on
another origin, and browsers block downloads there without one. The activation lasts only a few seconds.
Name files after the artwork and a timestamp (`<artwork>-20261003-181500.png`), never after unchecked user
text.

```ts
function download(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = ctx.app.h('a', { href: url, download: name });
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);   // a large file is still being read before that
}
```

## Stills

- **Take the still in the click handler, synchronously:** draw the frame (call the module's own render
  or draw function), then call `canvas.toBlob((b) => b && download(b, name), 'image/png')` right away.
  A WebGL drawing buffer is cleared once the browser shows it, and a flag checked in the next frame does
  nothing for a still artwork that has no frame callback. `preserveDrawingBuffer: true` is the other way
  (slower every frame; hlg-shaders).
- **A larger still** (print, poster): draw the artwork again at the larger size into an `OffscreenCanvas`
  (`convertToBlob({ type: 'image/png' })`) when the drawing code is resolution-independent
  (hlg-generative-art). Keep it at most 4096 px a side where you cannot test it (iOS Safari draws nothing
  into a canvas above about 16.7 megapixels), at most 8192 elsewhere, and say the size in `plan.md`.
  Encoding a large PNG can outlast the click's activation: show "Preparing…", then a second button
  ("Save poster") that downloads the ready blob.

## Recording video (real time)

```ts
let recording: { stop(byUser: boolean): void } | null = null;    // at most one at a time
let disposed = false;
function startRecording(): void {
  // MP4 first: it plays and seeks everywhere; MediaRecorder's WebM files carry no duration, and many players
  // cannot seek them (Firefox records only WebM: say so in plan.md)
  const types = ['video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  const mimeType = types.find((t) => MediaRecorder.isTypeSupported(t));
  if (!mimeType) { ctx.error('This browser cannot record video'); return; }
  const stream = canvas.captureStream(30);
  // sound: audio/dac puts its output node into ctx.app.state as `audio:master` (a protocol, in plan.md)
  const master = ctx.app.state.get<AudioNode>('audio:master');
  const tap = audio.createMediaStreamDestination();
  master?.connect(tap);
  for (const track of tap.stream.getAudioTracks()) stream.addTrack(track);
  const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 8_000_000 });
  let chunks: Blob[] = [];
  let byUser = false;
  // handler properties, not ctx.listen: its removers live until dispose and would keep every recording
  recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
  recorder.onstop = () => {
    const file = new Blob(chunks, { type: mimeType });
    chunks = [];
    for (const track of stream.getTracks()) track.stop();    // the canvas capture and the sound
    master?.disconnect(tap);
    recorder.ondataavailable = recorder.onstop = null;
    recording = null;
    if (disposed) return;
    const name = `${artwork}.${mimeType.startsWith('video/mp4') ? 'mp4' : 'webm'}`;
    if (byUser) download(file, name);   // still inside the click's activation
    else offerSave(file, name);         // stopped by the length cap: a "Save recording" button
  };
  recorder.start(1000);                 // a chunk a second: long recordings do not sit in one buffer
  recording = { stop(user) { byUser = user; if (recorder.state !== 'inactive') recorder.stop(); } };
}
// the record toggle: recording ? recording.stop(true) : startRecording(); the length cap: recording?.stop(false)
ctx.onDispose(() => { disposed = true; recording?.stop(false); });
```

- Sound: the audio/dac module owns the master bus; the recorder only taps it, through the documented
  `audio:master` protocol, and disconnects when it stops.
- **MediaRecorder is real time:** a frame the page drops is missing from the file. Cap the length (the
  action's, else a few minutes) and show that it records (a visible state, the graph's own toggle). A
  recording the cap stopped downloads only from a new click (no activation is left).
- The preview's frame does not allow screen capture (`getDisplayMedia`): record the canvas, never the
  screen.

## Frame-exact export (only when the action asks for it)

For "export a 4K video" or "60 frames per second without drops": encode frame by frame with WebCodecs
(`VideoEncoder`; Chromium, Firefox 130+, Safari 16.4+; feature-detect) and a muxer from npm:
**mediabunny** (its predecessors `mp4-muxer` and `webm-muxer` are deprecated). The artwork must then be
drawable at a given time, not only from the frame loop: its module exposes a `renderAt(seconds)` (a
protocol in `plan.md`), and the exporter steps it `1 / fps` at a time, waits for the encoder, and shows
progress, then offers the file with a "Save video" button. Read the API of the installed version in
`agents/compiles/node_modules/mediabunny/` (README and types) before you write it. Sound is mixed offline
with an `OfflineAudioContext` when the graph's audio can be rebuilt there; otherwise export picture only
and say so in `plan.md`.

## Video frames one by one

- Process each new frame of a `<video>` exactly once with `video.requestVideoFrameCallback((now, meta) =>
  …)` (Chromium, Safari 15.4+, Firefox 132+; re-register in the callback), falling back to a check of
  `video.currentTime` in `ctx.onFrame`.
- Upload or draw a frame only when `video.readyState >= 2`. A remote video needs `crossOrigin =
  'anonymous'` (media/video) or the canvas becomes unreadable; embedded attachments are same-origin.
- Webcam frames (media/webcam) follow the same rules; stop the tracks in `dispose()`.

## Checking it (Step 11)

Click the save button in the check and wait for Playwright's `download` event; assert the suggested file
name and that the file is not empty (`(await download.path())` and its size). For recording, start and stop
after a second and assert a download arrived. Never keep the files: they stay in Playwright's temporary
folder.
