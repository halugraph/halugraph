# PROCESS.md — how template work is done (`templates/`)

Follows the repo-wide [`../PROCESS.md`](../PROCESS.md); this adds what is specific to the template.

## Loop for every change

1. **Spec check** — `docs/spec.md` §2–§4, §6, §8 are binding. Deviations go into the spec (through its
   owner) in the same change.
2. **Red** — write the failing test first:
   - runtime behaviour → `runtime.test.ts` (Node, stubbed browser APIs) or `runtime-dom.test.ts` (jsdom);
   - the vite-app template (tsconfig, package.json, reference compile, what tsc accepts/rejects, the
     built app) → `vite-app.test.ts`;
   - the python client in `project/tools/cmd/` → `client/tests/test_*.py`;
   - a new/changed shell command in `process/compile.md` → the `CMD` table in `compile-procedure.test.ts`;
   - structure/content rules (files, node types, graphs, doc consistency) → `templates.test.ts`;
   - anything the real `src/shared` or the spec tables decide (YAML diagnostics, validator findings,
     canonical format, resolution, subgraph interfaces, spec §3.4/§4/§4.3/§6.1/§6.2) → `seed.test.ts`.
   Cover empty and malformed input, unicode and spaces in paths, repeats (idempotency), timing
   (microtasks, frames, timers) and the browser realities (user activation, permissions denied).
3. **Green** — implement. Keep `vg-runtime.ts` dependency-free, `any`-free and its API additive.
4. **Refactor** — then re-read what you changed **as its reader**: as a Claude Code agent that has only
   `AGENTS.md`, the procedures and a compile event; as an artist who never saw the code.
5. **Verify**
   ```bash
   npx vitest run templates/                     # all template tests (the slash excludes src/server/templates.test.ts)
   npx tsc --noEmit -p templates/tsconfig.json   # must print nothing
   PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s client/tests -p 'test_*.py'   # when tools/ changed
   ```
6. **Docs** — keep the pairs listed in `AGENTS.md` rule 7 in sync, update `README.md` here when the
   layout or the tests change, and add a CHANGELOG line.

## Content review checklist (before calling a change done)

- [ ] No contradiction between `project/AGENTS.md`, `process/*.md`, `tools/README.md`,
      `tools/doc/vibegraph-client.md`, the node texts and the spec (event table §6.2, client commands
      §6.1, server notifications §5.6, folders §8).
- [ ] Nothing the server already does is repeated by the agent (toasts on `compile done`, git commits).
- [ ] Every event outcome has an instruction: compile/cancel races (a compile cancelled while queued),
      `ask` answered / pending / cancelled, `wait` killed or failing, vibegraph stopped.
- [ ] Seeded graphs: `seed.test.ts` passes with no new `ALLOWED` entry (fix the content instead).
- [ ] Every command shown to the agent is runnable from the project root as written (tests cover this).
- [ ] Node texts: Web APIs named, data type per port, defaults and ranges, unwired/NaN/denied cases,
      what "done" means; no instance-specific behaviour.
- [ ] Examples: actions read like an artist wrote them; the comment explains the patch; layout is
      readable left → right.
- [ ] The runtime README documents every export and every behaviour a generated module relies on.
- [ ] Every code example the agent imitates (compile.md §4, the vite-app README) type-checks — the
      tests compile them verbatim; keep their first-line path comments.
- [ ] `project/AGENTS.md` stays lean (it is loaded into every agent session; a test caps its size) and
      its §8 table covers every command the agent normally needs.
- [ ] Write the module an agent would write for each node family you touched (DOM, audio, MIDI,
      speech, WebSocket/fetch, canvas/WebGL, typed arrays) into a scratch compile and type-check it:
      every cast or `TS…` error it needs is either fixed in the runtime's types or documented in
      `process/compile.md` §4.4 / Step 10 (with a test).
- [ ] Every error marker in the Step 10 tables is produced by a test, and the documented read-out
      (`grep -v '^    at ' …/build.log`) shows it.

## Manual end-to-end check (when the procedure or the runtime changed a lot)

The automated tests cannot run a real Claude Code agent. Once the server exists:

```bash
vibegraph init /tmp/vg-manual --name "manual check" --description "templates smoke test"
vibegraph /tmp/vg-manual                  # opens the UI
cd /tmp/vg-manual && claude               # say: Read AGENTS.md and strictly follow it.
```

Compile `examples/hello-button`, then `examples/synth` (audio unlock on the first click, also on a
phone or with touch emulation), then change one action and compile again (incremental reuse in
`plan.md`). Note anything the agent misunderstood and fix the text that misled it.

## Review log

- **M3 finish (fix-platform).** `data/file` accepts `*/*` last, next to its explicit patterns: the
  shared `nodeTypeForMime` no longer lets a catch-all claim a drop, so PDFs / markdown / text / zip still
  become reference comments while embedding any file in `data/file` raises no `attachment-role-mismatch`.
  `media/audio` lists only what HTML audio plays (MP3, WAV, OGG/Opus, WebM, FLAC, AAC/M4A): a `.mid`
  (`audio/midi`, explicit on `data/file`), AIFF or AMR drop now creates `data/file` instead of a player
  that stays silent, and embedding one in `media/audio` warns. `process/review.md` §2 splits
  `invalid-attachment-path` (not in the resolved graph at all — the resolver leaves it out) from
  `duplicate-attachment-name` (compared like `ctx.attachment`: trimmed, NFC, ignoring case); the
  node-authoring hint rule says when `*/*` is allowed. The sketch-to-app playback test waits for the play
  instead of sleeping 10 ms. Tests first (seed.test drop / default-role / role-warning cases,
  templates.test hint table and `*/*` rule, review.md rows); zero attachment diagnostics on the seed.

- **M3 attachments — adversarial review (templates).** Ran the agent side for real: a real server, the
  python client, `compile` event → `graph --resolved --compile` → the documented Step 7.3 `mkdir`/`cp`
  → tsc → vite `--base ./` → `compile done`, then the preview origin in Chromium: tapping the bell
  played `…/preview/<id>/assets/chime/<hash>-chime.wav` (206, `ended` after 0.8 s); the preview origin
  404s `/assets/…` itself. The sketch reads as intended with the Read tool, opens in the sketch pad
  (Edit sketch) and the chime plays in the Inspector, dark and light; the seeded project validates with
  no attachment warning. Findings (each test-first, mutation-checked): `data/csv` accepted
  `text/plain`, so dropping a note, `.glsl`, `.srt` or `.log` on the canvas made a CSV parser, and
  `data/file` accepted `application/zip` / `application/octet-stream`, so an Office document (zip) or
  any unknown file became a shipped embed — spec §12 says "anything else → a comment" (fonts and 3D
  models stay on `data/file`, noted for the spec); the runtime read an attachment entry's `name` /
  `url` / `role` and `meta.attachments` through the prototype chain, so a polluted `Object.prototype`
  could supply a URL or a role (own fields only now; `__proto__` / `constructor` names were already
  fine and are now tested). Added: `assets/README.md` for the artist (not an asset: no `<hash>-` name
  — the seed test's asset listing now filters with `isAssetPath` like the server); a seeded
  replacement test on the real example (new chime → Step 6 diffs name it → the sweep deletes the old
  embed → the build ships only the new one); compile.md now says the wiring files are always
  rewritten in a seeded compile (a replaced embed only changes its URL there), what to do with an
  embed whose file is missing, and how to hand an attachment URL to a Worker / AudioWorklet.

- **M3 attachments (templates).** The runtime gained `ctx.attachment(name)` / `ctx.attachments`
  (2.1.0, additive); the eight hinted node types say how an embed is used; `process/compile.md` covers
  references (Read tool on the snapshot, SVG as text, `ask` for undescribed decisive sounds) and
  embeds (`public/assets/<nodeId>/`, `g.add` meta, the stale sweep, Step 11 check), all run verbatim by
  `compile-procedure.test.ts` on the real example files. Findings while building it: the placeholder
  checks read every template file as text and a PNG's compressed bytes contain `{{` — binaries are
  now skipped (init copies them verbatim); `data/file` accepting `*/*` would have stolen every canvas
  drop from `data/json` (sorted first) and from the reference `comment`, so its `accepts` list is
  explicit; zlib's output is not stable across versions, so the example PNG uses its own DEFLATE to
  keep its content-addressed name; `AGENTS.md`'s size cap went from 17 000 to 18 000 bytes for the
  attachments bullet and the `assets/` ownership row.

- **M2 TypeScript template review.** Found by writing the modules an agent would write for midi-in,
  text/speech(-recognition), WebSocket, media queries, audio analysers and file inputs, and by breaking
  real builds: `ctx.listen` typed only element/window/document events (a MIDIInput handler annotated
  `MIDIMessageEvent` was rejected with TS2769 — fixed with `EventFor<T, K>`); SpeechRecognition is not in
  TypeScript's DOM types (§4.4 declaration pattern + Step 10 TS2339 row); received typed arrays are
  `ArrayBufferLike` (Step 10 row); `response.json()`/`JSON.parse`/`MessageEvent.data` leak `any` (§4.4);
  after a failed build `tail -n 5 build.log` shows only the stack trace (Step 9 now reads the log with
  `grep -v '^    at '`); the `[plugin vite:css…]` row was never produced (Vite 8 prints
  `[plugin vite:css-post] … [lightningcss minify]`, or `[plugin vite:css] … CssSyntaxError` with an
  `@import`); Step 11 checked `src=` but not `href=`; stale `src/….js` paths in the client's `error --help`
  and reference; the client's top-level help still said to read the long reference first; the vite-app
  README's graph example wired a node it never added; `npm run build` in an app folder wrote an
  unignored `app/dist/`; interface members without TSDoc.
