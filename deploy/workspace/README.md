# deploy/workspace — the workspace image (spec §13.4)

`halugraph-workspace:<version>-<sha7>` is the image of every workspace container (`hlg-ws-<n>`) and every job
container (`hlg-job-<n>-<k>`); its tag is the release name, the `config.version` wsd starts it by (spec §13.9).
`deploy/ornio/release.sh` builds it natively on the host (arm64 on ornio) from a release folder as
`halugraph-workspace:candidate-<release>`, smoke-tests it and only then gives it the release name; it is never
pulled from a registry.

| file | what |
|---|---|
| `Dockerfile` | Ubuntu 24.04 by digest; git, python3 + venv, build-essential, ripgrep …; Node 22 from nodejs.org, checksum-verified per architecture; `claude`, `codex` and `opencode` (npm `opencode-ai`) at pinned versions (OpenCode with its install script, which puts the platform's native binary in place — never `--ignore-scripts`; the build checks that `opencode --version` prints exactly the pin, run with a throw-away `HOME`); Playwright (`@playwright/test` at `PLAYWRIGHT_VERSION`) with Chromium, Firefox and WebKit and their system libraries in `/opt/ms-playwright` (`PLAYWRIGHT_BROWSERS_PATH`, read-only, shared; `HALUGRAPH_PLAYWRIGHT_VERSION` tells a project which version finds them); `chromium` and `firefox` in `/usr/local/bin` (the wrappers below); `/etc/passwd` and `/etc/group` as symlinks into `/run/halugraph/` (wsd mounts the workspace's own); `ENV DISABLE_AUTOUPDATER=1 OPENCODE_DISABLE_AUTOUPDATE=1 NPM_CONFIG_PREFIX=/home/artist/.local PATH=/home/artist/.local/bin:…` (OpenCode's update check and notices off: a copy the user installs with `npm i -g` would update itself); halugraph's `bin/`, `dist/` and `templates/project/` at `/opt/halugraph` as the last layers |
| `playwright-check.cjs` | the browser check: Chromium, Firefox and WebKit each open a page, offline; `release.sh`'s smoke container runs it (no image whose browsers do not start is released), and in a workspace `node /usr/local/share/halugraph/playwright-check.cjs` |
| `chromium.sh` | `/usr/local/bin/chromium`: execs Playwright's own Chromium with `--no-sandbox` (a workspace has no user namespaces — doctor: `unshare -U` fails — so Chromium's sandbox cannot start; the container is the sandbox, and Playwright launches it the same way); the build replaces `@PLAYWRIGHT_EXECUTABLE@` with `chromium.executablePath()` of the image's `@playwright/test` and fails when that is missing. In a workspace: `chromium --headless --screenshot=shot.png <url>` |
| `firefox.sh` | `/usr/local/bin/firefox`: execs Playwright's own Firefox, no flag (its sandbox works without user namespaces; `--screenshot` runs headless by itself and wants a full path), resolved the same way. In a workspace: `firefox --screenshot "$PWD/shot.png" <url>` |
| `versions.env` | every pin: `UBUNTU_DIGEST`, `NODE_VERSION`, `NODE_SHA256_ARM64`, `NODE_SHA256_X64`, `CLAUDE_CODE_VERSION`, `CODEX_VERSION`, `OPENCODE_VERSION`, `PLAYWRIGHT_VERSION` — how to find each is in its header. `OPENCODE_VERSION` must be one of `OPENCODE_CHECKED_VERSIONS` (`src/server/terminal/agents.ts`: the versions the opt-in suite passed with, spec §6.5; the image test refuses any other), so a newer OpenCode needs that run before the pin moves |
| `og-shot.mjs` | the editor screenshot of a release (spec §13.14): halugraph.com's landing-page picture and link-preview `og:image`. **Not copied into the image**: `release.sh` mounts it read-only into two containers of the candidate image (step 4b) and runs `node /og/og-shot.mjs --stdout --scale 1` (then `2`). It starts the image's own halugraph on a fresh sample project in a temp world, opens `examples/sketch-to-app` in the dark editor (1600 × 840 CSS px, the Library, the Inspector and History, the App node selected, fitted) with the image's own Chromium, offline, checks what it shot and prints one PNG — 1200 × 630 at device scale 0.75, 2400 × 1260 at 1.5. One plain ES module, Node ≥ 22, no imports from the repository; Playwright is loaded at run time (`--playwright <folder>`, else the script's own folder, else the image's global copy) |

**`og-shot.mjs` on a development machine** (the same script, the repository's Playwright and Chromium;
`e2e/og-shot.spec.ts` runs it so):

```bash
npm run build && node deploy/workspace/og-shot.mjs --out /tmp/og   # editor.png, editor@2x.png, shot.json (both scales, one server)
npm run dev:cloud -- --og-dir /tmp/og                             # the landing page of `halugraph-cloud dev` shows it
```

- `--out <dir>` writes `editor.png`, `editor@2x.png` and `shot.json` (the facts of the shot: nodes, zoom, canvas, the
  fonts actually used, blocked requests …), each as `<name>.tmp` then renamed; `--scale 1|2` takes only one.
- `--stdout` writes exactly one PNG of `--scale` (default 1) to stdout and nothing else; progress, errors and one line
  `og-shot: facts <JSON>` go to stderr (release.sh's mode: it caps both streams and checks the picture itself).
- Without `--url` it starts its own halugraph (`--halugraph`, default the repository's `bin/halugraph.js`, else
  `/opt/halugraph/bin/halugraph.js`; `--ui-dir` for another UI build) and always stops it — `POST /api/shutdown`, then
  the process tree (POSIX: its process group; Windows: `taskkill /T` only while it still runs, since a dead server's
  pid may be reused) — with its Chromium, and removes its temp world, also on a failure, its `--timeout-ms` (180 s)
  and Ctrl-C. Exit 0 written, 1 failed (`og-shot: <reason>`, no picture), 2 usage.
- The pixels differ between runs and machines (the commit in the status bar, the History date, the fonts installed):
  tests check the structure, never the bytes.

Build (the build arguments are the lines of `versions.env`; the build checks them against the file and refuses an
`UNSET` pin):

```bash
docker build -f deploy/workspace/Dockerfile \
  $(grep -E '^[A-Z0-9_]+=' deploy/workspace/versions.env | sed 's/^/--build-arg /') \
  -t halugraph-workspace:<version>-<sha7> <release folder>
```

The pins are `UNSET` in the repository until the first deployment fills them in from the host (spec §13.12) —
except `OPENCODE_VERSION`, a checked version from the start; a pin changes only with a release. Nothing in the image needs root at run time: containers run with the user's uid, a
read-only root, every capability dropped and `no-new-privileges` (spec §13.4).

The image cannot be built on a development machine without Docker; `src/cloud/wsd/workspaceImage.test.ts` checks
the files instead (every version comes from `versions.env`, nothing floats, Node is verified, the CLIs are pinned —
OpenCode at a checked version, with its install script and its version checked under a throw-away `HOME` —,
OpenCode's update check is off, Playwright and its three browsers are there at the pinned version, the `chromium` / `firefox` wrappers are
resolved at build time from it — `--no-sandbox` for Chromium, nothing written into the home, nothing linked into
`~/.cache/ms-playwright` (another Playwright version pointed there still downloads its own) —, the environment and
symlinks are there, halugraph is the last layer); it also runs the wrappers against a fake browser, the build's
`executablePath()` resolution with the repository's `@playwright/test`, the wrapper step itself (bash
`-euo pipefail`, fake browsers: every check in its loop stops the build), and the agents' step (bash, fake `npm` /
`claude` / `codex` / `opencode`: only exactly the pin passes, and the probe's `HOME` is gone afterwards). `release.sh`'s smoke container runs
`chromium --version` and `firefox --version` and releases no image whose wrappers do not start.
