# deploy/workspace — the workspace image (spec §13.4)

`halugraph-workspace:<version>-<sha7>` is the image of every workspace container (`hlg-ws-<n>`) and every job
container (`hlg-job-<n>-<k>`); its tag is the release name, the `config.version` wsd starts it by (spec §13.9).
`deploy/ornio/release.sh` builds it natively on the host (arm64 on ornio) from a release folder as
`halugraph-workspace:candidate-<release>`, smoke-tests it and only then gives it the release name; it is never
pulled from a registry.

| file | what |
|---|---|
| `Dockerfile` | Ubuntu 24.04 by digest; git, python3 + venv, build-essential, ripgrep …; Node 22 from nodejs.org, checksum-verified per architecture; `claude`, `codex` and `opencode` (npm `opencode-ai`) at pinned versions (OpenCode with its install script, which puts the platform's native binary in place — never `--ignore-scripts`; the build checks that `opencode --version` prints exactly the pin, run with a throw-away `HOME`); Playwright (`@playwright/test` at `PLAYWRIGHT_VERSION`) with Chromium, Firefox and WebKit and their system libraries in `/opt/ms-playwright` (`PLAYWRIGHT_BROWSERS_PATH`, read-only, shared; `HALUGRAPH_PLAYWRIGHT_VERSION` tells a project which version finds them); `chromium` and `firefox` in `/usr/local/bin` (the wrappers below); *(plugins)* Claude Code's plugin seed `/opt/claude-plugins` with the home skeleton's `/etc/skel/.claude/plugins/known_marketplaces.json` (`claude-plugins-seed.sh` below), then `ENV CLAUDE_CODE_PLUGIN_SEED_DIR=/opt/claude-plugins CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1` (after that step: the build's own `claude` must not take the seed it is building for a seed); `/etc/passwd` and `/etc/group` as symlinks into `/run/halugraph/` (wsd mounts the workspace's own); `ENV DISABLE_AUTOUPDATER=1 OPENCODE_DISABLE_AUTOUPDATE=1 NPM_CONFIG_PREFIX=/home/artist/.local PATH=/home/artist/.local/bin:…` (OpenCode's update check and notices off: a copy the user installs with `npm i -g` would update itself); halugraph's `bin/`, `dist/` and `templates/project/` at `/opt/halugraph` as the last layers |
| `playwright-check.cjs` | the browser check: Chromium, Firefox and WebKit each open a page, offline; `release.sh`'s smoke container runs it (no image whose browsers do not start is released), and in a workspace `node /usr/local/share/halugraph/playwright-check.cjs` |
| `chromium.sh` | `/usr/local/bin/chromium`: execs Playwright's own Chromium with `--no-sandbox` (a workspace has no user namespaces — doctor: `unshare -U` fails — so Chromium's sandbox cannot start; the container is the sandbox, and Playwright launches it the same way); the build replaces `@PLAYWRIGHT_EXECUTABLE@` with `chromium.executablePath()` of the image's `@playwright/test` and fails when that is missing. In a workspace: `chromium --headless --screenshot=shot.png <url>` |
| `firefox.sh` | `/usr/local/bin/firefox`: execs Playwright's own Firefox, no flag (its sandbox works without user namespaces; `--screenshot` runs headless by itself and wants a full path), resolved the same way. In a workspace: `firefox --screenshot "$PWD/shot.png" <url>` |
| `claude-plugins-seed.sh` | *(plugins)* the image build's plugin seed step (bash, run as root by the Dockerfile with the seed folder, `/etc/skel`, the catalogue and both plugin pins): Claude Code's plugin seed `/opt/claude-plugins` — see *Claude Code's plugin seed* below |
| `claude-plugins-check.cjs` | *(plugins)* the seed's check (CommonJS, node built-ins only), copied to `/usr/local/share/halugraph/` with the catalogue: `--seed-only` ends the seed step (the static checks: the licence rule, the allowlist, pins, blobs, cache names, the left-out skills' empty folders, registries, the skeleton); without it, `release.sh`'s smoke runs it on a new project (the static checks, then two `claude -p` sessions — with and without `CLAUDE_CODE_SYNC_PLUGIN_INSTALL` — against a stub it serves on `127.0.0.1`, never a model). In a workspace: `node /usr/local/share/halugraph/claude-plugins-check.cjs --project <a project>` |
| `codex-config.toml` | `/etc/codex/config.toml`, Codex's system settings (spec §13.4): `daemon_auto_start = false` (the daemon runs a copy of Codex kept in the home, so a new pin would not reach a home that ran an older one) and `omit_skill_descriptions = false` (skills listed with their descriptions, also in older projects). The user's and a trusted project's settings win. At a `CODEX_VERSION` bump: `HALUGRAPH_TEST_CODEX=<codex at the pin> npx vitest run src/cloud/wsd/workspaceImage.test.ts` asks the real Codex whether it still knows both |
| `versions.env` | every pin: `UBUNTU_DIGEST`, `NODE_VERSION`, `NODE_SHA256_ARM64`, `NODE_SHA256_X64`, `CLAUDE_CODE_VERSION`, `CODEX_VERSION`, `OPENCODE_VERSION`, `PLAYWRIGHT_VERSION`, *(plugins)* `CLAUDE_PLUGINS_OFFICIAL_COMMIT`, `CLAUDE_AGENT_SKILLS_COMMIT` (the catalogue's commits, or `none` for both: no seed) — how to find each is in its header. `OPENCODE_VERSION` must be one of `OPENCODE_CHECKED_VERSIONS` (`src/server/terminal/agents.ts`: the versions the opt-in suite passed with, spec §6.5; the image test refuses any other), so a newer OpenCode needs that run before the pin moves |
| `og-shot.mjs` | the editor screenshot of a release (spec §13.14): halugraph.com's landing-page picture and link-preview `og:image`. **Not copied into the image**: `release.sh` mounts it read-only into two containers of the candidate image (step 4b) and runs `node /og/og-shot.mjs --stdout --scale 1` (then `2`). It starts the image's own halugraph on a fresh sample project in a temp world, opens `examples/sketch-to-app` in the dark editor (1600 × 840 CSS px, the Library, the Inspector and History, the App node selected, fitted) with the image's own Chromium, offline, checks what it shot and prints one PNG — 1200 × 630 at device scale 0.75, 2400 × 1260 at 1.5. One plain ES module, Node ≥ 22, no imports from the repository; Playwright is loaded at run time (`--playwright <folder>`, else the script's own folder, else the image's global copy) |

## Claude Code's plugin seed *(plugins, spec §13.4)*

The project template turns on two Claude Code plugins (spec §2.1): `frontend-design@claude-plugins-official` and
`example-skills@anthropic-agent-skills`. The image holds them in a read-only seed, `/opt/claude-plugins`, so a session
loads them from there (`CLAUDE_CODE_PLUGIN_SEED_DIR`) instead of cloning both marketplaces into every home.

- **Contents and pins.** Both marketplaces at the commits `CLAUDE_PLUGINS_OFFICIAL_COMMIT` and
  `CLAUDE_AGENT_SKILLS_COMMIT` (`versions.env`; the image test requires the commits of
  `templates/claude-plugins-catalog.json`), each a **partial, sparse clone** without a remote that holds only the
  catalogue's `imagePaths` minus its `imageExcludes`: of `anthropics/claude-plugins-official` its
  `.claude-plugin/marketplace.json`, `LICENSE` and `plugins/frontend-design`; of `anthropics/skills` its
  `.claude-plugin/marketplace.json` (the one file without a licence: `anthropics/skills` has none at its root or in
  `.claude-plugin/`, and Claude Code needs the manifest to register the marketplace; metadata, no code — spec §13.4) and
  the eleven Apache-2.0 example skills (algorithmic-art, brand-guidelines, canvas-design without its `canvas-fonts/` —
  SIL Open Font License —, frontend-design, internal-comms, mcp-builder, skill-creator, slack-gif-creator, theme-factory
  without its `theme-showcase.pdf` — it embeds fonts under the GPL and the Bitstream Vera licence, which the licence
  rule cannot see inside a PDF —, web-artifacts-builder without its `scripts/shadcn-components.tar.gz` — shadcn/ui's MIT
  sources without their notice, which the licence rule cannot see inside an archive —, webapp-testing). Not in the
  image: the rest of the official marketplace (a proprietary plugin, unlicensed third-party stubs, the other plugins),
  the document skills `docx` / `pdf` / `pptx` / `xlsx` (proprietary), `doc-coauthoring` (no licence), the newer skills,
  `spec/`, `template/`, `README.md`, `THIRD_PARTY_NOTICES.md`. Both plugins are installed into it:
  `cache/<marketplace>/<plugin>/<the pin's first 12 characters>/`, with an empty `skills/doc-coauthoring/` in
  example-skills' copy (its marketplace entry names it; without the folder every session reports a plugin error).
  Measured: 1.9 MB, 195 files.
- **The step** (`claude-plugins-seed.sh`, after the browser wrappers, under a throw-away `HOME`; every `claude` call
  with the step's own `CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL=1`,
  `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `DISABLE_AUTOUPDATER=1`, `DISABLE_TELEMETRY=1`,
  `DISABLE_ERROR_REPORTING=1` and no `CLAUDE_CODE_PLUGIN_SEED_DIR`). **No byte of a left-out skill or plugin is ever
  downloaded** — nothing of the proprietary skills or plugin reaches the build host: of each pin only its allowlisted
  files, of each default branch's tip only the manifest's folder and the root's files (`.gitignore`, `README.md`, the
  official `LICENSE`, the skills' `THIRD_PARTY_NOTICES.md`; none kept). First a partial clone of each pin, trees only
  (`git fetch --depth 1 --filter=blob:none`, no checkout; each `imagePaths` entry must be a file or a folder of it);
  then `claude plugin marketplace add <repo> --sparse .claude-plugin` of each (the only way to the reserved names; a
  partial cone clone of the default branch's tip), whose downloads the step reads back — anything outside the manifest's
  folder and the root's files stops the build, naming each file, and the files it did download are printed
  (`claude plugins: the add of <repo> downloaded these files of its tip (its clone is deleted): …`); `"sparsePaths"`
  removed from the seed's registry and from the build home's declaration (the recorded source is the plain one a plain
  `marketplace add` records, the state measured end to end; with only one of them changed Claude Code ignores the
  marketplace and the install fails); each add's clone replaced by the partial clone of the pin, checked out sparsely
  (`sparse-checkout --no-cone` with the allowlist: the checkout fetches those blobs and no other), then
  `remote remove origin`; `claude plugin install` of both, the left-out skills' empty folders, the home skeleton's
  `/etc/skel/.claude/plugins/known_marketplaces.json` (the seed's registry with `"autoUpdate": false` on each entry,
  readable by all: a new home's first session loads the plugins), `safe.directory` for both clones
  (`git config --system`), root-owned and `chmod -R a+rX,go-w`; last the check:
  `claude plugins: seed ok (2 plugins, 12 skills @ d182ca4 8a1541c; every licence Apache-2.0 or MIT)`.
- **The licence rule** (the build fails otherwise, naming the file): every licence file in the seed (a file that states
  terms: a name whose first word is `LICENSE(S)`, `LICENCE(S)`, `COPYING`, `COPYRIGHT(S)`, `UNLICENSE`, `EULA`, `TERMS`,
  `NOTICE(S)`, `PATENT(S)` or `LEGAL`, or that has an `OFL` / `LICENSE(S)` / `LICENCE(S)` / `COPYING` / `COPYRIGHT(S)` /
  `EULA` / `NOTICE(S)` word, split at CamelCase too: `ThirdPartyNotices.txt`, or any file in a `LICENSE(S)` /
  `LICENCE(S)` / `COPYING` / `NOTICES` folder, as REUSE's `LICENSES/<SPDX id>.txt`) is the Apache License 2.0 or the MIT
  License: the whole canonical text after nothing but title and copyright lines (each the notice alone:
  `Copyright 2024 Foo. Not for resale.` is none), and nothing after it (Apache's appendix aside) — a text with a
  condition added or a sentence taken out is neither, nor is the SIL Open Font License (it carries MIT's first phrase),
  a `NOTICE`, an EULA or a `COPYRIGHT` file; every file lies under such a licence in its folder or above (only a root's
  `.claude-plugin/marketplace.json` is exempt by name — the one file without a licence, above; the owner accepted the
  exemption on 2026-10-09); every skill folder is under the licence the catalogue records for it and every plugin folder
  under its `license`, and a `SKILL.md` frontmatter or a `plugin.json` names no other. Also: both HEADs are the pins,
  the clones have no remote or promisor setting, every file is allowlisted and the pin's own, the object stores hold no
  excluded blob (only one an included path shares, such as the empty file; read with `GIT_NO_LAZY_FETCH=1`), the cache
  folders are named as Claude Code names them, each holds the empty folder of a left-out skill and no other empty folder
  but Claude Code's `.in_use`, both registries name exactly the catalogue.
- **The escape hatch.** Both pins `none` in `versions.env` (never empty: `release.sh` refuses an empty pin): no seed and
  no skeleton registry, the build prints `claude plugins: none (no seed; both pins are "none")`; the `ENV` stays and is
  harmless (a session without the seed folder runs normally, with halugraph's skills and no plugins). One `none` alone
  stops the build (and `release.sh`).
- **The smoke** (`release.sh` step 4, nobody, `--network none`, `--read-only`, stopped by the host after `SMOKE_LIMIT`,
  900 s): `node /usr/local/share/halugraph/claude-plugins-check.cjs --project /tmp/smoke-project` runs the static
  checks, then `claude -p … --output-format stream-json --verbose` twice in the new project, each with a fresh home
  under `/tmp` seeded from `/etc/skel/.claude`, a dummy key, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` and
  `ANTHROPIC_BASE_URL` at its own stub on `127.0.0.1` — first with `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1`, then without it,
  which only the skeleton's registry makes list the plugins' skills (60 s each and 5 s of grace; then claude's process
  group and every process that still carries the session's marker variable are killed). Each init event must list both
  plugins from `/opt/claude-plugins/cache/` (Claude Code's `builtin` ones aside), the twelve plugin skills and the
  project's eight `hlg-` skills; afterwards the home's `~/.claude/plugins/cache` is absent or empty and the registry the
  session wrote equals the skeleton's. It prints `claude plugins: ok (2 plugins, 20 skills @ d182ca4 8a1541c)` — or,
  without a seed, `claude plugins: none (no seed), 8 skills` —, and `release.sh` requires that line for `versions.env`'s
  pins.
- **A pin bump**: run the opt-in checks with the new commit first (`templates/PROCESS.md`:
  `HALUGRAPH_TEST_CLAUDE_PLUGINS_COMMIT_<MARKETPLACE>` for `templates/claude-plugins.test.ts`, and the real seed
  build of `src/cloud/wsd/claudePluginsSeed.test.ts`), then change the catalogue and `versions.env` together.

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
- The Agent panel's conversation is an example (`SCENE_TALK` in the script), put into the page only: no agent runs, and the
  project gets no message. When the example graph changes, check that the words still fit it.
- The pixels differ between runs and machines (the commit in the status bar, the History date, the fonts installed):
  tests check the structure, never the bytes.

Build (the build arguments are the lines of `versions.env`; the build checks them against the file and refuses an
`UNSET` pin):

```bash
docker build -f deploy/workspace/Dockerfile \
  $(grep -E '^[A-Z0-9_]+=' deploy/workspace/versions.env | sed 's/^/--build-arg /') \
  -t halugraph-workspace:<version>-<sha7> <release folder>
```

The pins are filled in in the repository: the Ubuntu digest, Node and its checksums, Claude Code, Codex and
Playwright by the first deployment, which looked them up on the host (spec §13.12; the file's header says how);
`OPENCODE_VERSION`, a checked version, and *(plugins)* the two plugin pins, the catalogue's commits, from the start. A
pin changes only with a release. Nothing in the image needs root at run time: containers run with the user's uid, a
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
`claude` / `codex` / `opencode`: only exactly the pin passes, and the probe's `HOME` is gone afterwards). `release.sh`'s
smoke container runs `chromium --version` and `firefox --version` and releases no image whose wrappers do not start.

*(plugins)* `workspaceImage.test.ts` also checks the plugin seed step's place, its `RUN` and the `ENV` after it, the
script's downloads (one partial fetch per pin, the two `--sparse .claude-plugin` adds), and the pins equal to the
catalogue (or both `none`); `src/cloud/wsd/claudePluginsSeed.test.ts` runs `claude-plugins-seed.sh` and
`claude-plugins-check.cjs` for real against local git repositories that mimic both upstreams and a fake `claude` (the
licence classifier; the rules above and failures with their messages — the licence failures, an add that downloads more
than the manifest's folder and the root's files, a HEAD off its pin, a remote, an excluded path or blob, the cache
folder's name, the left-out skill's folder, the registries —, no proprietary blob in any pack the upstreams sent, the
escape hatch, the session mode with both sessions and a hung one killed); opt-in
(`HALUGRAPH_TEST_CLAUDE=<claude> HALUGRAPH_TEST_CLAUDE_PLUGINS=1 HALUGRAPH_TEST_CLAUDE_SESSION=1`) the real seed from
GitHub with the real Claude Code, its sessions offline in an empty network namespace against the check's stub, and a
session's debug log without a missing skill path.
