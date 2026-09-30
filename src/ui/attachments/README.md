# src/ui/attachments — node attachments UI (M3, spec §12)

Everything the web UI does with attached files, except the graph canvas (`editors/graph`: badge,
thumbnails, drops on nodes / empty canvas) and the sketch pad (`sketch/`, owned and documented
separately). The shared model (content-address names, kinds, pure graph ops, validator
codes) is `src/shared/attachments.ts`; the upload / attach actions everyone calls are
`src/ui/state/attachments.ts`.

## Module map

| file | what |
|---|---|
| `../state/attachments.ts` | **the actions**: `assetUrl`, `uploadAsset`, `attachFiles` (one undo step, roles via `defaultAttachmentRole`), `replaceAttachmentFile`, `createNodesForFiles` (drop on empty canvas / paste as sticky), `filesFromDataTransfer`, `dragHasFiles`. Upload progress is tracked in `uploads.ts`, uploaded files are merged into `store.assets` at once (`noteAssets`). A file over `ProjectInfo.maxAttachmentBytes` is refused before uploading (the same 413 message + hint as the server's). Every upload is cancellable (an AbortController; a cancelled file is skipped without an error toast). `createNodesForFiles(…, { asReference: true })` sizes the sticky from the image (long side 320 px + padding, never upscaled). `attachFiles` / `createNodesForFiles` never reject (they notify); `uploadAsset` / `replaceAttachmentFile` reject. Each of `attachFiles` / `replaceAttachmentFile` / `createNodesForFiles` is an *asset gesture* (`store.beginAssetGesture()`): files that appear in `store.assets` while it runs are *pending* (`store.isPendingAsset(file)`) — never reported as `unused-asset`, never offered for clean-up — until its attach lands. Likewise a file the saved version (`base`) of an edited, on-disk graph still references is not `unused-asset` until that graph is saved without it (store validation; the same rule as Clean up and the server, whose graph files still use it) |
| `../api/client.ts` | `uploadAsset(blob, name, { onProgress, signal })` (raw bytes, `uploadContentType` rule: never a CORS-safelisted type; XHR when progress is wanted), `listAssets`, `cleanupAssets`, `assetFileUrl` |
| `AttachmentsHost.tsx` | **mount once in the app shell**: the viewer, the capture dialogs, the upload progress card, the sketch pad host, and the app-wide file drop guard |
| `fileDropGuard.ts` | `installFileDropGuard(window)`: window-level (bubble) `dragover` / `drop` listeners cancel OS file drags nobody cancelled, so a file dropped outside every target never makes the browser open it; a drop no attachment target took shows the hint *Drop files on a node or on the canvas* (not in dialogs or code editors). File drop targets call `claimFileDrop(e.nativeEvent)` (canvas, Inspector) — dockview cancels drags over its panels without taking the files, so `defaultPrevented` alone does not mean "taken". Text drags into fields and `<input type=file>` keep the browser default |
| `Viewer.tsx` | the viewer (`openAttachment` UI event): lightbox for images / sketches (`ImageStage.tsx`: wheel zoom at the pointer, drag pan, double-click fit ↔ 100 %, `+ - 0 1` keys), audio (waveform + player), video, PDF (iframe; the server sends `CSP: sandbox`, so Chromium may show it blank — "Open in new tab" / "Download" sit right above it), a missing file offers "Replace file…", text / CSV table / pretty JSON (`TextPreview.tsx`, first 1 MB), facts + download for the rest; ←/→ walk the node's attachments; follows renames, closes when the attachment goes |
| `capture/` | "Record audio" (`AudioRecorderDialog`: MediaRecorder WebM/Opus, live level meter, 5 min limit, review with name + description) and "Take photo" (`PhotoDialog`: webcam preview, shutter, retake, camera switch, JPEG); `captureState.ts` opens them (`openCapture(kind, graph, nodeId)`) and holds the pure helpers (MIME pick, file names, error messages, level) |
| `actions.ts` | commands: `attachmentTarget()` (one selected node), `runForSelected('file' \| 'audio' \| 'photo' \| 'sketch')`, `cleanupUnusedAttachments()` (files the server lists as unreferenced by saved graphs AND `unusedAssets` of the open graphs — the shared, NFC / case conservative rule — minus pending uploads; confirms, checks the open graphs AGAIN, then `POST /api/assets/cleanup` with that explicit list, one commit; refuses while uploads run; a 409 `<file> may still be used` / `is still used` or a 404 for one file leaves that file out and sends the rest again, the toast lists the kept files with the server's hint) — registered in `commands/builtin.ts` |
| `AttachmentThumb.tsx` | square preview: picture / first video frame / mini waveform / kind icon / broken file; `kindIcon`, `WaveformBars` |
| `waveform.ts` | peaks of an audio asset (decoded once per file — assets are immutable), `useWaveform` |
| `UploadProgress.tsx`, `uploads.ts` | in-flight uploads with byte progress; the card shows after 400 ms (Cancel), the Inspector shows per-node rows (✕); `cancelUpload(id)`, `cancelAllUploads()` |
| `exclusiveMedia.ts` | `useExclusiveMedia()` — a component's own `<audio>` / `<video>` (viewer players, the recorder's take) joins "one sound at a time" with the shared inline player |
| `pickFiles.ts` | the file picker from code (a temporary `<input type=file>`, `data-testid="attach-file-picker"`) |
| `duration.ts` | THE duration text for the Inspector, the canvas chips, the viewer and the recorder's take: `formatDuration` ("0.8 s" below a second, else "0:05", "1:02:03", rounded; "—" unknown) and `formatClock` (a running counter, whole seconds rounded down) |
| `model.ts` | formatting (`formatBytes`, `formatDuration` / `formatClock` re-exported from `duration.ts`, `typeLabel`, `metaLine`), `kindOf`, `namePastedFile` ("image.png" → "screenshot.png"), `parseCsv`, `prettyJson`, zoom maths, `useAssetInfo` / `useAssetMissing`, `BIG_ATTACHMENT_BYTES` (10 MB warning) |

The Inspector section itself is `panels/inspector/AttachmentsSection.tsx` (rows, role toggle, drop
zone, header buttons, `useAttachmentPaste` for Ctrl+V anywhere in the node view).

## Contracts for other areas

* Open the viewer: `emitUiEvent('openAttachment', { graph, nodeId, name })` (name case-insensitive).
* Open a capture dialog: `openCapture('audio' | 'photo', graph, nodeId)`; the sketch pad: `emitUiEvent('openSketch', …)` —
  with `name` of a sketch to edit it, or of any other picture to **draw over it** (a new `*.sketch.png` with the picture as
  its background; the picture stays). "Draw over it…" is in the viewer, the Inspector row menu and the canvas node menu.
* Show an asset: `assetUrl(file)`; facts: `store.assets[file]` (`null` = unknown, older server).
* Inline audio shares the canvas player (`editors/graph/audioPlayback.ts`, key `audioKey(graph, node, name)`),
  so one sound plays at a time and the canvas and Inspector show the same state. Own media elements use
  `useExclusiveMedia()`; starting a recording stops whatever plays.
* The Problems panel (`panels/problems/rows.tsx`) gives attachment problems an "Open" button (the viewer;
  `problemAttachment(d, docs)` finds the attachment by `Diagnostic.attachment`, else `file`, else the id's
  `attachment<i>`) and `unused-asset` a "Clean up…" button (`attachments.cleanup`).

## Testing

Unit tests (jsdom) fake `getUserMedia`, `MediaRecorder`, canvas `toBlob` and `Audio` (see
`capture/capture.test.tsx`, `panels/inspector/AttachmentsSection.test.tsx`). Real capture runs in
`e2e/attachments-capture.spec.ts` with Chromium's fake media devices
(`--use-fake-device-for-media-stream --use-fake-ui-for-media-stream`); `e2e/attachments.spec.ts` covers
picker, paste, roles, viewer and cleanup against a real server; `e2e/attachments-finish.spec.ts` the file drop guard,
one duration text, the canvas's missing-audio row, "Draw over it…", no unused-asset flash during a slow upload, cleanup
skipping a 409 file and graph focus on re-open; `e2e/attachments-flows.spec.ts` the
upload limit, cancelling, cleanup vs unsaved graphs, Problems actions, keyboard reorder, the PDF
fallback and one sound at a time.
