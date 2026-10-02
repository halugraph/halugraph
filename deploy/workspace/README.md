# deploy/workspace — the workspace image (spec §13.4)

`halugraph-workspace:<version>-<sha7>` is the image of every workspace container (`hlg-ws-<n>`) and every job
container (`hlg-job-<n>-<k>`); its tag is the release name, the `config.version` wsd starts it by (spec §13.9).
`deploy/ornio/release.sh` builds it natively on the host (arm64 on ornio) from a release folder as
`halugraph-workspace:candidate-<release>`, smoke-tests it and only then gives it the release name; it is never
pulled from a registry.

| file | what |
|---|---|
| `Dockerfile` | Ubuntu 24.04 by digest; git, python3 + venv, build-essential, ripgrep …; Node 22 from nodejs.org, checksum-verified per architecture; `claude` and `codex` at pinned versions; Playwright (`@playwright/test` at `PLAYWRIGHT_VERSION`) with Chromium, Firefox and WebKit and their system libraries in `/opt/ms-playwright` (`PLAYWRIGHT_BROWSERS_PATH`, read-only, shared; `HALUGRAPH_PLAYWRIGHT_VERSION` tells a project which version finds them); `chromium` and `firefox` in `/usr/local/bin` (the wrappers below); `/etc/passwd` and `/etc/group` as symlinks into `/run/halugraph/` (wsd mounts the workspace's own); `ENV DISABLE_AUTOUPDATER=1 NPM_CONFIG_PREFIX=/home/artist/.local PATH=/home/artist/.local/bin:…`; halugraph's `bin/`, `dist/` and `templates/project/` at `/opt/halugraph` as the last layers |
| `playwright-check.cjs` | the browser check: Chromium, Firefox and WebKit each open a page, offline; `release.sh`'s smoke container runs it (no image whose browsers do not start is released), and in a workspace `node /usr/local/share/halugraph/playwright-check.cjs` |
| `chromium.sh` | `/usr/local/bin/chromium`: execs Playwright's own Chromium with `--no-sandbox` (a workspace has no user namespaces — doctor: `unshare -U` fails — so Chromium's sandbox cannot start; the container is the sandbox, and Playwright launches it the same way); the build replaces `@PLAYWRIGHT_EXECUTABLE@` with `chromium.executablePath()` of the image's `@playwright/test` and fails when that is missing. In a workspace: `chromium --headless --screenshot=shot.png <url>` |
| `firefox.sh` | `/usr/local/bin/firefox`: execs Playwright's own Firefox, no flag (its sandbox works without user namespaces; `--screenshot` runs headless by itself and wants a full path), resolved the same way. In a workspace: `firefox --screenshot "$PWD/shot.png" <url>` |
| `versions.env` | every pin: `UBUNTU_DIGEST`, `NODE_VERSION`, `NODE_SHA256_ARM64`, `NODE_SHA256_X64`, `CLAUDE_CODE_VERSION`, `CODEX_VERSION`, `PLAYWRIGHT_VERSION` — how to find each is in its header |

Build (the build arguments are the lines of `versions.env`; the build checks them against the file and refuses an
`UNSET` pin):

```bash
docker build -f deploy/workspace/Dockerfile \
  $(grep -E '^[A-Z0-9_]+=' deploy/workspace/versions.env | sed 's/^/--build-arg /') \
  -t halugraph-workspace:<version>-<sha7> <release folder>
```

The pins are `UNSET` in the repository until the first deployment fills them in from the host (spec §13.12); a
pin changes only with a release. Nothing in the image needs root at run time: containers run with the user's uid, a
read-only root, every capability dropped and `no-new-privileges` (spec §13.4).

The image cannot be built on a development machine without Docker; `src/cloud/wsd/workspaceImage.test.ts` checks
the files instead (every version comes from `versions.env`, nothing floats, Node is verified, the CLIs are pinned,
Playwright and its three browsers are there at the pinned version, the `chromium` / `firefox` wrappers are
resolved at build time from it — `--no-sandbox` for Chromium, nothing written into the home, nothing linked into
`~/.cache/ms-playwright` (another Playwright version pointed there still downloads its own) —, the environment and
symlinks are there, halugraph is the last layer); it also runs the wrappers against a fake browser, the build's
`executablePath()` resolution with the repository's `@playwright/test`, and the wrapper step itself (bash
`-euo pipefail`, fake browsers: every check in its loop stops the build). `release.sh`'s smoke container runs
`chromium --version` and `firefox --version` and releases no image whose wrappers do not start.
