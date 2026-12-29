# halugraph-picture — reference

`tools/cmd/halugraph-picture.mjs` takes the pictures of an app's **link preview** (the App node,
`nodes/output.yaml`) and its icons: a screenshot of the built app, and the touch icon and the icons of the
installable app from `icon.svg`. It ships with
halugraph; never modify it. Node ≥ 18, no dependencies — run it with `node` from the project root
(`Bash(node *)` is pre-approved in `.claude/settings.json`).

It needs Playwright's `playwright` command on the PATH with its Chromium (halugraph.com workspaces have
both). When it is missing, the helper says so (exit 3) and you leave the picture out. **Never install
anything for it and never ask for permission for it: skip the picture instead.**

## Synopsis

```
node tools/cmd/halugraph-picture.mjs app <id>     [--wait <ms>] [--timeout <s>]
node tools/cmd/halugraph-picture.mjs icon <id>    [--wait <ms>] [--timeout <s>]
node tools/cmd/halugraph-picture.mjs remove <id>
node tools/cmd/halugraph-picture.mjs --help
```

| command | reads | writes |
|---|---|---|
| `app <id>` | the build `agents/compiles/build/<id>/` | `agents/compiles/<id>/app/public/og-image.png`, 1200 × 630 |
| `icon <id>` | `icon.svg` and `manifest.webmanifest` in `agents/compiles/<id>/app/public/` | there: `apple-touch-icon.png`, 180 × 180; with a manifest also `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`, and the manifest's `icons` |
| `remove <id>` | — | removes `agents/compiles/<id>/app/public/og-image.png` (a picture you rejected) |

| flag | meaning |
|---|---|
| `--wait <ms>` | how long the page runs before the screenshot: default `3000` for `app`, `300` for `icon` (at most `60000`) |
| `--timeout <s>` | the whole run, browser included: default `120` (1 … 3600); then everything is stopped (exit 6) |

`<id>` is the compile id (`20260928-181500`). The pictures go into the app's `public/`, so they ship
only with the **next** build (`process/compile.md` Step 11).

## What it does

1. Serves the folder on **127.0.0.1, port 0** (a free port the system picks — never a fixed one, so
   two runs never meet and nothing else is photographed): static files with their MIME types, no folder
   listing, nothing outside the folder. `icon` shows `icon.svg` at every size on one page of its own, on white and on
   black, so rounded corners stay transparent.
2. Has Playwright's `screenshot` command (viewport `<w>, <h>`, `--wait-for-timeout <ms>`) write the PNG into
   a temporary folder under `agents/tmp/` (on Windows `playwright.cmd`, through cmd.exe).
3. Checks the PNG: the right size, more than one colour (a blank page is refused).
   `icon`: cuts the icons out of it. The touch icon and the maskable one are opaque. An icon with its own background
   (flat or a gradient) fills them; phones cut the maskable one to a shape, so keep the motif in the middle 60 %. An icon
   without a background stands on the manifest's `background_color`, else white, in the maskable one at 80 %.
4. Moves it into `public/` — only then: **a failure never changes the app** (a picture already there stays).
5. Always stops its server and the screenshot's processes (the browser too): when done, on a failure, at
   `--timeout`, on Ctrl+C. The temporary folder is removed.

It never uses the public preview address (it may need a sign-in) and never the network.

## Output

Done (exit 0) — one JSON line on stdout:

```json
{"file":"agents/compiles/20260928-181500/app/public/og-image.png","width":1200,"height":630,"url":"http://127.0.0.1:41235/"}
```

`icon` also lists every PNG it wrote in `"files"`. In the manifest it replaces only its own entries (`icon.svg` and
the three PNGs); the rest stays.

`remove`: `{"file":"agents/compiles/20260928-181500/app/public/og-image.png","removed":true}` (`false`
when there was none).

Otherwise one JSON line on stderr, and nothing on stdout:

```json
{"error":"playwright is not on the PATH","hint":"no picture this time: leave it out (never install tools for it)"}
```

## Exit codes

| code | meaning | what you do |
|---|---|---|
| `0` | done | open the PNG (Read) and check it (the App node's approach) |
| `2` | usage: an unknown command or flag, a malformed compile id | fix the command |
| `3` | no `playwright` on the PATH, or no browser installed for it | no new picture: leave it out |
| `4` | nothing to take a picture of: no `build/<id>/index.html` (`app`), no `public/icon.svg` (`icon`), no app folder | build first (Step 9) / write `icon.svg` |
| `5` | the screenshot failed: the browser could not start or load the page, no PNG, a wrong size, a blank page or icon, or `manifest.webmanifest` is no JSON object | no new picture: leave it out |
| `6` | timeout: `--timeout` passed (everything was stopped) | no new picture: leave it out |

Anything else (`1` an unexpected error, `130` stopped by Ctrl+C or a signal) also means: no new picture.

No new picture after `icon` when `icon.svg` changed: the PNGs of the old icon must not ship. The App node's approach
(Installable) says which files to delete.

## Examples

```bash
node tools/cmd/halugraph-picture.mjs app 20260928-181500
node tools/cmd/halugraph-picture.mjs icon 20260928-181500
node tools/cmd/halugraph-picture.mjs remove 20260928-181500     # the picture showed the start overlay
```

## Troubleshooting

* **Exit 3 on your own computer** — Playwright is not installed there. That is fine: the app gets no
  screenshot (the link preview shows its title and description). The user may install Playwright and its
  Chromium if they want pictures — never you.
* **Exit 5 in Codex** — Codex's sandbox may block the local server or the browser. Leave the picture out;
  do not ask for more rights.
* **The picture shows "click to start", an error banner or an empty page** — the app needs a click or
  failed: `remove` it (no picture this time) rather than shipping it.
