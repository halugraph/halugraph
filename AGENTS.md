# AGENTS.md — working on the halugraph codebase

You are working on **halugraph itself** (the tool), not on a halugraph *project*. (Projects get their own
AGENTS.md from `templates/project/AGENTS.md`.)

## Read first

1. `docs/spec.md` — the binding specification (formats, API, protocol, UI behaviour, diagnostic codes).
   If you change a contract, update the spec in the same change.
2. `src/shared/types.ts`, `src/shared/api.ts` — the typed contracts shared by server, UI and client.
3. `PROCESS.md` — how we work (TDD, parallel tests, milestones, reviews, wip builds).
   `DEPLOY.md` — how halugraph is deployed (local, cloud on ornio) and what it depends on.
4. `docs/architecture.md` — how the pieces fit.
5. The `README.md` / `AGENTS.md` / `PROCESS.md` of the folder you are changing (table below).

## Repository map

| path | what | read |
|---|---|---|
| `src/shared/` | isomorphic model: *(assistants, spec §13.19)* `assistants.ts` (the user's own assistant: its header, page-only questions), types, YAML io, links, graph ops, node attachments (`attachments.ts`: asset names / paths, ops, drop targets, unused assets), validation, resolution, JSON coercion, *(agent compiles)* `graphQuery.ts` `hasAppNode` (a graph with an App node), *(M7, publishing)* `sitePaths.ts` (a published file's path rule, collisions, refusal sentences) and `compileIds.ts` (compile ids, `newestSucceeded`), *(installers)* `desktop.ts` (spec §14's dependency table and texts, install paths, the update manifest and signature line, the files in `<B>`, the no-path constants) and `releaseKeys.ts` (`RELEASE_KEYS`), *(halugraph AI)* `halugraphAi.ts` (spec §13.17: the name, the refusal codes and texts, Google's error JSON, the meter in integers, UTC days), *(tracked prompts)* `conversation.ts` (spec §6.7: the Markdown format of the stored conversation, its limits) (no Node/DOM deps) | [README](src/shared/README.md) · [AGENTS](src/shared/AGENTS.md) · [PROCESS](src/shared/PROCESS.md) |
| `src/shared/atto/` | *(atto view, spec §15)* the model of the read-only view of atto programs: a copy of the language's checker (`core/`, **never edited here**: `node scripts/atto-core.mjs --from <checkout>`), shape, keys, changed types, examples. Its server part is `src/server/atto.ts`, its page `src/ui/state/atto.ts` and `src/ui/editors/atto/` | — |
| `src/server/` | Node server + CLI: init, store, git, watcher, instances, agent bridge, *(assistants, spec §13.19)* `brief.ts` (`GET /api/brief`), compiles, security, HTTP API (incl. *(M6)* `createAgentOps`, the agent operations shared with MCP; *(agent compiles)* `AgentOps.requestCompile` — `POST /api/compile/request`, the turn rule, replacing, the hosted disk gate seam; tests `agentCompile.test.ts`), *(agent compiles)* `projectManual.ts` (what a project's client and `AGENTS.md` can do: `CLIENT_VERSION`, `compile request`, `task`), *(background tasks, spec §6.6)* `tasks.ts` (the task board; the bridge owns it, tests `agentTasks.test.ts`), *(tracked prompts, spec §6.7)* `conversation.ts` (the one writer of `agents/conversation/`; the user's choice is in the clone's git config), WebSocket, the preview origin (`preview.ts`), attachment assets (`assets.ts`, `assetSniff.ts`, `assetRoutes.ts`), Windows / platform helpers (`platform.ts`, `staticGuard.ts`) | [README](src/server/README.md) · [AGENTS](src/server/AGENTS.md) · [PROCESS](src/server/PROCESS.md) |
| `src/server/mcp/` | *(M6)* the MCP transport (spec §6.5): the `/mcp` upgrade endpoint (TCP + agent socket / pipe), sessions, line framing, the hand-rolled protocol core (no SDK at runtime), the 29 tools (*(agent compiles)* `compile_request`, *(background tasks)* `task_*`, a consumer key per session) over the same bridge / store / compiles / `AgentOps` as the HTTP routes, resources, prompts, per-client wait caps; `testTransport.ts` for tests | [README](src/server/mcp/README.md) (rules: [server AGENTS](src/server/AGENTS.md) 37) |
| `src/server/terminal/` | *(M5)* integrated terminals and the agent launcher: PTY backends (`@lydell/node-pty` → `node-pty` → python helper), shells, sessions (replay, flow control, typed launch command), process-tree kill per OS + the Windows orphan sweep, the POSIX reaper, token, on / off config, REST + `/ws/terminal/<id>` routes, `agents.ts` (detect `claude` / `codex` / *(OpenCode)* `opencode` and whether OpenCode has a model, the per-shell launch line; *(halugraph AI)* `halugraphAi` from the hosted start options, the launcher script's line) | [README](src/server/terminal/README.md) (rules: [server AGENTS](src/server/AGENTS.md) 35–36) |
| `src/server/desktop/` | *(installers, spec §14)* desktop starts and installed copies: `install.ts` (install folders, installed copies, `install.json` / `current` / `release.json` / `update-state.json`, `installInfo`, `initRefusal`), `classify.ts` (the folder rules of §14.5, `projectContaining`), `picker.ts` / `dialogs.ts` (the folder picker and dialogs per OS), `shellEnv.ts` (the login shell's PATH), `flow.ts` (the desktop start), `detach.ts`, `idle.ts` (the 30-minute idle stop), `recent.ts` / `logs.ts`, `hooks.ts` (`DesktopHooks`, the CLI's seam), `commands.ts` (`check`, `update`, `uninstall`, `stop --all`), `deps.ts` (the dependency report), the updater (`update.ts`, `manifest.ts`, `versions.ts`, `unpack.ts`, `lock.ts`; test-only `updateTestKit.ts`), the start page (`startPage.ts`, `startPageHtml.ts`) | [README](src/server/desktop/README.md) (rules: [server AGENTS](src/server/AGENTS.md)) |
| `packaging/` | *(installers, spec §14)* the desktop packages' native and shell parts: `windows/` (`launcher.c` + `hlgcore.h` + `launcher.rc` → `halugraph.exe` with zig, the generated `texts.h`, `installer.nsi` + `requirements.nsh.in` / `render.mjs` for `makensis`, `halugraph.cmd`, the Git Bash `halugraph`, `pe.mjs` — the one PE reader, also used by `scripts/package.mjs` —, test-only `probe.c`, `coretest.c`, `testTools.ts`), `posix/` (`install.sh`, the launcher, `uninstall.sh`, `halugraph.desktop.in`), `macos/` (`Info.plist.in`, `app.sh.in`), `toolchain.json` (zig 0.17.0 pinned); tests `packaging/*.test.ts` + `windows/core.test.ts` (in `npm test`'s node project; included by `tsconfig.json`), test kit `posixTestKit.ts` | [README](packaging/README.md) · [windows](packaging/windows/README.md) |
| `src/ui/` | React web UI (MUI, dockview-react, @xyflow/react, zustand, CodeMirror): graph editor, Inspector, panels, node type editor, docs, tutorial, *(agent compiles)* `commands/agentCompiles.ts` (the toasts of a compile the agent requested: Cancel compile, the unsaved-edits warning, Save and compile again), *(tracked prompts, spec §7.5)* `panels/agent/ConversationStorage.tsx` (what is stored, above the message box), attachments (`attachments/`: viewer, capture, upload progress, drop guard; `attachments/sketch/`: the sketch pad, own README / PROCESS), *(M6)* how the agent is connected (`panels/agent/transport.tsx`: via MCP / via the command-line client), *(zip, cloud only)* the Download .zip dialog (`cloud/zip/`: a lazy chunk that only hosted pages import, `cloud/zipLoader.ts`) — built by Vite into `dist/ui` | [README](src/ui/README.md) · [AGENTS](src/ui/AGENTS.md) · [PROCESS](src/ui/PROCESS.md) · [attachments](src/ui/attachments/README.md) · [sketch pad](src/ui/attachments/sketch/README.md) |
| `src/ui/terminal/` | *(M5)* terminal tabs: the tab manager (`terminals.ts`, `openTerminal`, `launchAgentTerminal`), `TerminalView` (xterm.js 6, lazy chunk, modal key scope), connection (256 KiB input frames, reconnect, debounced resize), replay gate, keys, links, theme, token; *(spec §11.1 By touch)* swipes, the key row, paste (`touchInput.ts`, `gesture.ts`, `KeyRow.tsx`) | [README](src/ui/terminal/README.md) · [PROCESS](src/ui/terminal/PROCESS.md) |
| `src/ui/launcher/` | *(M5)* the agent launcher ("Start agent": Claude Code / Codex / Manual) in the Agent panel, Welcome, Preview, status bar and tutorial step 10; *(halugraph AI, spec §13.17)* OpenCode's **Model for OpenCode** (halugraph AI / Your own AI, remembered per project), the one-click rules, `AiStoppedNotice.tsx` ("Agent stopped": the toast and the Agent panel's notice), *(auto start)* `autoStart.ts` + `AutoStartNotice.tsx` (it starts by itself; Use my own AI) | [README](src/ui/launcher/README.md) |
| `src/cloud/` | *(M7)* cloud mode (spec §13): `contracts.ts` (the seams between the areas below), `cli.ts` (`halugraph-cloud`), `config.ts`, *(brands, spec §13.18)* `brandPack.ts`, `siteBrand.ts`, `brandCli.ts`, `brandAgents.ts` (a deployment's own name and look; a sentence that names halugraph goes through `siteBrand(config).say`; whoever acts on the paid AI asks `siteAi(config)`, never `config.ai`), `doctor.ts` (*(halugraph AI)* its eight `ai-*` checks: ai-config, ai-service, cred:gemini-api-key, ai-broker, ai-groups, ai-run-dir, ai-ipv6, ai-usage); `gateway/` (the unprivileged web front: routing, request / response policy, proxy, UI files, previews, workspaces, operations, dashboard / git / admin API; *(zip)* `zipRoutes.ts` — the download check, mint and token stream, the raw `.zip` upload, slots and the charged budget; the public pages of spec §13.14: `site.ts` — the texts, robots.txt / RFC 9309 `robotsVerdict`, sitemap, JSON-LD, share tags —, `publicFiles.ts` — the release's editor screenshot `/_/og/editor-<hash>.png`, the icons —, `siteIconData.ts` — generated by `scripts/site-icons.mjs`; *(installers, spec §13.14 Downloads)* `downloads.ts` — the desktop packages of `dist/downloads/`, verified by key id, `/_/dl/…`, `/_/download`, `halugraph-cloud downloads --check` —, test-only `downloadsTestKit.ts`); `auth/` (GitHub login, ACL, sessions, users, audit, rate limits; *(sign-up, spec §13.3)* `signupStore.ts` — the CD-Keys and the accounts made with them, `signup.json` —, `access.ts` — who may sign in, for the host commands —, `cdkeysCli.ts` — `halugraph-cloud cdkeys` —, `authContext.ts` with `signupRoutes.ts` — `POST /_/auth/signup` — and `accountRoutes.ts`); `workspace/` (the supervisor inside a workspace, the hosted project server entry; `siteArchive.ts`: a build's site archive; *(zip, spec §13.15)* `projectZip.ts` — Download .zip's listing, `.git` allowlist, rewritten `config` and stream —, `zipImport.ts` — New project from a `.zip`: layout, extraction, the history through `gitExec.ts` `cappedGit` —, `agentFiles.ts` + `agentFilesKnown.json` — agent files that differ from the template's, the record —; *(agent compiles, spec §13.5)* the supervisor's `PUT /control/disk` → a private `disk.json` on `/tmp`, `projectServer.ts`'s `agentCompileGate` (the disk state, else `statfs`), `src/cloud/integration/agentCompileDisk.test.ts`); *(zip)* `zip/` (the codec: `write.ts`, `read.ts` — every rule decided from the central directory and the local headers —, `extract.ts`, `names.ts`, `format.ts`, `crc32.ts`; test-only `testZips.ts` — the fixture catalogue —, `unpackOracle.ts` — Info-ZIP `unzip` / `tar.exe` —, `pythonOracle.ts`, `corpus/` — archives made on real Windows); `wsd/` (the root daemon: Docker Engine API, loop images, *(halugraph AI)* each run folder's `ai/` — halugraph-ai:<the workspace's gid> 0710, `core.ts` `passwdUserId` —, firewall — incl. the blocked host names, `blockedHosts.ts` —, the per-workspace bandwidth caps with tc, `shaping.ts`, GitHub App tokens, jobs; `local.ts` = the process backend); `job/` (push / pull / import inside a job container); *(halugraph AI, spec §13.17)* `ai/` (the broker `halugraph-cloud ai-broker` of `halugraph-ai.service`: `protocol.ts` — the control protocol, pure, shared with the gateway —, `scan.ts` — the request scanner and rewrite, pure —, `usage.ts`, `upstream.ts`, `broker.ts`, `requestParts.ts`, *(the local model)* `chatBody.ts` and `local.ts`, `control.ts`, `server.ts`, `usageCli.ts`), `aiKey.ts` (the workspace's derived halugraph AI key, the safety id), `aiAccess.ts` (budgets, the broker's state), `gateway/aiClient.ts` (sync, `/me`'s `ai`, the admin card, events → audit), `workspace/aiForward.ts` (the byte forwarder `127.0.0.1:7078`) and `workspace/aiOpencode.ts` (OpenCode's config and launcher); `testing/` (fake GitHub, fake Docker Engine, fake git HTTP, *(halugraph AI)* the fake Gemini `fakeGemini.ts` — the only upstream any test or `halugraph-cloud dev` reaches —, the in-process harness — *(featured)* `apexOrigin()` / `featuredSweepIntervalMs` —; *(OpenCode, plugins)* `opencodeGuards.ts` / `claudeGuards.ts`: the guards of every e2e and cloud test server); *published sites* (spec §13.13): `publishAccess.ts` (who may publish), `gateway/sites.ts` (the site store), `siteRouting.ts`, `siteHost.ts` (serving on `<login>.<publish_domain>`), `siteReceive.ts` (the hostile archive receiver), `publishRoutes.ts`, `siteViews.ts`, `sitesCli.ts` (`halugraph-cloud sites`); *featured works* (spec §13.16, *(featured)*): `gateway/featuredFile.ts` (the pure format of `sites/featured.json`, the pins' list operations), `siteCard.ts` (a work's card read from its snapshot's `index.html`: the linear head scanner, the picture's place and byte checks), `siteCards.ts` (the lazy per-version card cache), `featuredView.ts` (which pins are shown: the states, places, cards, pictures, `key`), `featuredSweep.ts` (the automatic unpins, the persisted graces), `featuredRoutes.ts` (`POST /_/api/artist`, the admin's pin / approve / move, unpin, card picture), `featuredPage.ts` (the Featured page, pure: the page, its constant script, share tags), `featuredHost.ts` (serving the apex `<publish_domain>`); the store's pins in `sites.ts`, `featuredPinState` in `siteRouting.ts`, `sites featured` / `pin` / `unpin` in `sitesCli.ts`; `integration/featured.test.ts`; *(assistants, spec §13.19)* `assistants/`: the user's own assistants — `clients.ts` (who may connect), `oauth.ts` (the sign-in), `store.ts` (tokens, theft), `service.ts` (`/_/mcp`, when access ends), `protocol.ts` (both generations of MCP, no SDK), `tools.ts` (the complete list; no tool deletes), `routes.ts` (the API of the user's page), `doctorChecks.ts`; test kit `testAssistants.ts`, `scripts/assistant-try.mjs`. Linux only | [README](src/cloud/README.md) · [gateway](src/cloud/gateway/README.md) · [ai](src/cloud/ai/README.md) · [zip](src/cloud/zip/README.md) · [assistants](src/cloud/assistants/README.md) · [auth](src/cloud/auth/README.md) · [workspace](src/cloud/workspace/README.md) · [wsd](src/cloud/wsd/README.md) · [job](src/cloud/job/README.md) · [integration](src/cloud/integration/README.md) · [spec §13](docs/spec.md#13-cloud-mode-m7--implemented-live-since-010-de9c6fb-2026-10-02) |
| `src/shared/brand.ts`, `src/shared/brandColors.ts`, `src/shared/pageBrand.ts`, `src/shared/brands/`, `src/shared/offeredAgents.ts` | *(brands, spec §13.18)* a brand's texts, colours and words, halugraph's own brand, and which AIs a site offers; pure. No client's name in this repository: the sample brand is `src/cloud/testing/samplePack/` | [README](src/shared/README.md) || `src/shared/cloudNames.ts`, `src/shared/cdKey.ts`, `src/shared/signupLogin.ts`, `src/shared/signupPassword.ts`, `src/shared/cloudApi.ts`, `src/shared/zipRules.ts`, `src/shared/zipText.ts` | *(M7)* pure cloud rules (slugs, logins, preview hosts, branch names, `parseCloudPath`, usage levels; *(agent compiles)* `diskRefusal`, the full / host-low texts the gateway and the hosted agent compile gate share), *(sign-up)* a CD-Key's form, which logins may sign up and the password rules, and the gateway's JSON API types (`/_/api/…`); *(zip, spec §13.15)* the project archives' limits, refusal / warning rules, file names (`zipStem`, `slugFromZipName`) and shape checks (`asZipRefusal`, `asAgentFilesInfo`), and the gateway's sentences for them | — |
| `src/dashboard/` | *(M7)* the cloud dashboard and admin page (React + MUI, the UI's theme; a separate Vite entry `vite.dashboard.config.ts` built into `dist/dashboard`, served at `/_/dash/`; *(zip)* ⋮ → Download .zip… with the UI's dialog, New project → Start from → Upload a .zip — `uploadZip.ts`, the raw `PUT` with progress; *(featured, spec §13.16)* `ArtistCard.tsx` (the Artist profile card: name, homepage, Don't feature my works) and `FeaturedCard.tsx` (the admin's Featured works card: Approve, moves, Unpin with Undo, the search with Pin; `pinRefusal`), the Featured chip on project rows, the pin toggles on the admin's Published sites rows); *(halugraph AI, spec §13.17)* the halugraph AI card (`AccountCards.tsx` `HalugraphAiCard`) and the admin's halugraph AI card and "AI today" column (`AdminPage.tsx`); *(sign-up)* `SignUpPage.tsx` (`/_/signup`); *(assistants, spec §13.19)* `ConnectPage.tsx` (`/_/connect`), `AssistantsCard.tsx`, `assistantsText.ts`; `src/cloud/dev.ts` = `halugraph-cloud dev` | [README](src/dashboard/README.md) || `LICENSE` | halugraph's license (MIT); every desktop package carries it with `THIRD_PARTY_NOTICES.txt` (spec §14.1) | — |
| `DEPLOY.md` | how to deploy halugraph and its dependencies (local mode, the cloud release on ornio, pins, owner steps); kept current by every change that touches them | — |
| `deploy/` | *(M7)* `workspace/` (the workspace image's Dockerfile + pinned `versions.env`; `og-shot.mjs`: the release's editor screenshot for link previews and the landing page, mounted read-only into the candidate image, also run locally — spec §13.14; *(plugins)* `claude-plugins-seed.sh` + `claude-plugins-check.cjs`: Claude Code's read-only plugin seed `/opt/claude-plugins` and its licence / session check, spec §13.4), `ornio/` (systemd units — *(halugraph AI)* `systemd/halugraph-ai.service`, the broker's, installed only when the owner turns it on —, *(halugraph AI)* `tmpfiles/halugraph.conf` (wsd's run folder at boot), *(the local model)* `tmpfiles/halugraph-local.conf` and `sshd/halugraph-local.conf` for the site, `local-model/` for the model's computer (the tunnel's unit, a drop-in for the model server), Apache vhosts — the public / preview one and *(publishing)* `halugraph-publish.conf` / `halugraph-publish-cf-ranges.conf` —, example `cloud.yaml` / `acl.yaml`, `release.sh`, the operator runbook `README.md`) — every root-level step needs the host owner's approval | [ornio runbook](deploy/ornio/README.md) · [workspace image](deploy/workspace/README.md) |
| `templates/project/` | files seeded into new projects (AGENTS.md, process/, tools/, nodes/, graphs/, assets/ …; *(plugins)* `_claude/settings.json` turns on two Claude Code plugins — frontend-design, example-skills — and denies global, Python and browser installs and the example skills' own files; `_claude/skills/` + `_codex/skills/`: halugraph's eight `hlg-` skills, byte-identical pairs, spec §2.1) — product content | [README](templates/README.md) · [AGENTS](templates/AGENTS.md) · [PROCESS](templates/PROCESS.md) |
| `templates/project/tools/cmd/halugraph-client` | the agent client (python ≥ 3.8, stdlib only; its first lines are its own sh launcher; *(agent compiles)* `CLIENT_VERSION` 0.2.0 adds `compile request`, 0.3.0 `task`) + `halugraph-client.cmd` (cmd.exe / PowerShell); its reference is `tools/doc/halugraph-client.md` | [client/tests/README](client/tests/README.md) |
| `templates/project/tools/cmd/halugraph-mcp.mjs` | *(M6)* the MCP relay (Node ≥ 18, no dependencies) the agent CLI starts from `.mcp.json` / `.codex/config.toml`: a byte pipe to `GET /mcp`, offline handshake, reconnect + replay; frozen in every project, so the server stays compatible with every relay; its reference is `tools/doc/halugraph-mcp.md`, the agent's loop AGENTS.md §13 | [templates/README](templates/README.md) · [templates/AGENTS](templates/AGENTS.md) |
| `templates/*.test.ts`, `templates/tsconfig.json`, `templates/example-assets.ts` | template tests (never inside `project/`, which is copied verbatim; *(M6)* `mcp-relay.test.ts` + `mcpRelayHarness.ts`: the relay against a fake halugraph; `mcp-template.test.ts`: the MCP config files against spec §6.5, opt-in real CLIs; *(OpenCode)* `opencode.test.ts` + `opencodeRules.ts` (OpenCode's matcher) + `opencodeFakeModel.ts`: `opencode.json` against spec §6.5 / §11.10, opt-in a real `opencode` with a fake model; *(manual split)* `manual.test.ts`: the template's AGENTS.md as the loop + an index of `process/` against spec §2.3 (its 13 headings an API, every "AGENTS.md §N" resolves, each agent's notes `process/agent-<agent>.md` and its loader), `manual-load.test.ts` + `claudeFakeApi.ts` (a scripted Messages API): opt-in, what the real CLIs load with fake models; *(plugins)* `claude-plugins.test.ts` + `claude-plugins-catalog.json` (the two default plugins at the commits they were checked at, with the Claude Code version): the plugin settings and deny rules against spec §2.1, compile.md §8 *Skills*, opt-in the real `claude` (settings, upstream, sessions) against `claudeFakeApi.ts`; `claudeTestEnv.ts`: the opt-in cases' allow-listed environment, a scratch home per case (`claudeTestHome`), the marketplace clones, the network namespace; `skills.test.ts`: the eight `hlg-` skills against spec §2.1 (both copies byte for byte), their computing snippets run, opt-in the three CLIs list each once); `example-assets.ts` regenerates the seeded example's `assets/` files deterministically (`npx tsx templates/example-assets.ts`) | [templates/README](templates/README.md) |
| `client/tests/` | python unittest suite for the client + `client-server.test.ts` (real server) | [README](client/tests/README.md) |
| `client/client.integration.test.ts` | every client command against an in-process server | — |
| `e2e/` | Playwright end-to-end tests (real server + real UI build + python client as the fake agent); `parent-watch.mjs` stops servers whose runner died (main thread only); the leftover guard fails a run that leaves processes behind (*(M6)* also processes recorded by pid: `recordProcess`); `project.ts` *(M6)* `hlg.restart()` (same project, world, env, port) and `prepareRun` (the global setup's folders); *(M6)* `transient.ts` (`recordTexts`: a text that shows only a moment, recorded in the page); `og-shot.spec.ts` (the release's editor screenshot script against a real server: sizes, not blank, every node, offline, no leftovers; its server gets `parent-watch.mjs` through `NODE_OPTIONS`); *(installers)* `desktop-start.spec.ts` (`halugraph --desktop` → the start page), `install-sh.spec.ts` (the real `install.sh` against `halugraph-cloud dev --downloads-dir`, an update, the replay check, uninstall), `cloud/cloud-downloads.spec.ts`; *(plugins)* `claude-plugins-tui.spec.ts` + `claude-plugins-tui.driver.ts` (opt-in: the real `claude` typed into a halugraph terminal of a new, untrusted project lists the project's plugins and skills in its first request, against the fake Messages API; the control without the variable); *(agent compiles)* `agent-requested-compile.spec.ts` (the python client asks for a compile while it handles a typed message: the toasts, refusals, unsaved edits, Cancel compile, replacing) and `mcp-requested-compile.spec.ts` (the same through the MCP relay); *(featured)* `cloud/cloud-featured.spec.ts` (the admin pins, approves and reorders; the owner's chip; Unpin / Undo; the owner's unpublish and opt-out; the apex 302 back) and `featured-page.spec.ts` + `featuredDemo.ts` (the Featured page in Chromium without a gateway: an in-process server for `featuredPage()` under its real headers, demo works; also serves `scripts/screenshots-featured.mjs`); *(halugraph AI)* `cloud/cloud-ai.spec.ts` (`startCloud({ ai })`: the broker in process against the fake Gemini, its control port; the card, the tab "OpenCode · halugraph AI", the dashboard and admin cards, Restart, the stopped notice mid-compile, a used-up budget) | [README](e2e/README.md) · [AGENTS](e2e/AGENTS.md) |
| `e2e/fake-agents/` | *(M5)* fake `claude` / `codex` / *(OpenCode)* `opencode` CLIs (Node + sh / `.cmd` wrappers) for the launcher tests: `startProject({ fakeAgents })` / `test.use({ fakeAgents })`; *(halugraph AI)* the fake `opencode` started with `OPENCODE_CONFIG` naming the `halugraph` provider sends what OpenCode would to it (tested in `client/tests/fake-agents.test.ts` against the fake Gemini); *(M6)* `mcp-agent.mjs` + `mcp-agent-driver.ts` (`startMcpAgent`; *(OpenCode)* `client: 'opencode'`): a scripted agent on the official MCP client that runs the compile loop through the project's relay (`mcp-compile-loop.spec.ts`; tested by `mcp-fake-agent.spec.ts`; *(agent compiles)* `--compile-on-message`: edit, `validate`, `compile_request`) | [README](e2e/fake-agents/README.md) |
| `docs/` | `spec.md`, `architecture.md`, user docs (`docs/user/*.md`, bundled into the UI) | — |
| `bin/halugraph.js`, `bin/halugraph.cmd` | launcher: bundled `dist/server/cli.mjs`, else the sources through tsx; the `.cmd` runs it from cmd.exe / PowerShell | — |
| `scripts/` | `build.mjs` (UI + server bundle; *(M5)* + the PTY packages for six platforms in `dist/server/node_modules/`, `--no-pty`; *(zip)* `build.test.ts` checks esbuild's metafile: `cli.mjs` has no `src/cloud/` input), `agent-files-known.mjs` (*(zip)* regenerates `src/cloud/workspace/agentFilesKnown.json`, the template's agent files as checked out since the rebrand; run when a template agent file changes), `dev.mjs` (dev mode; `viteTerminalToken.mjs` gives Vite's page the terminal token), `make-wip.mjs` (wip builds), `screenshots.mjs` (visual QA: every panel / state / tutorial step, dark + light, real server), `win-test.mjs` (run a command on real Windows from WSL), `test-py.mjs` (`npm run test:py`), `repo-hygiene.test.ts` (names, case collisions, line endings), `site-icons.mjs` (regenerates `src/cloud/gateway/siteIconData.ts`, halugraph.com's favicon / touch icon, from the mark with Playwright's Chromium; run by hand when the mark changes), *(featured)* `screenshots-featured.mjs` (visual QA of the Featured page: dark + light at 1600×1000, 900×1200, 390×844, through `e2e/featuredDemo.ts`), *(installers, spec §14.9)* `package.mjs` (`npm run package`: the desktop packages, `install.sh` and the unsigned manifest into `dist/downloads/`; zig and makensis from the PATH, never downloaded; test kit `packageTestKit.ts`), `sign-release.mjs` (`npm run sign-release`: the release key — encrypted — and the manifest's signature; **the owner at a terminal only**), `desktop-icons.mjs` (regenerates the generated `scripts/desktopIconData.mjs`, the app icons, from the favicon mark), `make-wip.mjs --test-key <file> [--update-set <dir>]` (a wip build with test-key-signed packages, and a second set laid out for a static server: the manual update check), `bin-entry.test.ts` (`bin/halugraph.js` loads on old Node) | — |
| `.gitattributes` | LF everywhere, CRLF for `*.cmd` / `*.bat`, binary media — checked by `scripts/repo-hygiene.test.ts` | — |
| `wip/<timestamp>/` | work-in-progress builds for the user to try (each has a README.md; index in `wip/README.md`) | — |

## Commands

```bash
npm test                          # vitest: projects "node" (shared/server/templates/client/scripts) + "ui" (jsdom), parallel
npx vitest run src/shared         # just one area
npx vitest run templates/         # the template tests (trailing slash: excludes src/server/templates.test.ts)
npx vitest run src/shared/atto src/server/atto.test.ts src/ui/state/atto.test.ts src/ui/editors/atto src/ui/layout/attoTabs.test.tsx   # atto programs (spec §15)
npm run test:py                   # python client tests (client/tests, unittest discover; scripts/test-py.mjs finds a working python)
npm run typecheck                 # tsc --noEmit for the repo AND for templates/tsconfig.json
npm run build                     # dist/ui (vite) + dist/server/cli.mjs (esbuild bundle)
npm run test:e2e                  # playwright; global setup builds the UI into a temp dir (no prior build needed)
npx playwright test e2e/x.spec.ts --workers=3 --output <private dir>   # one spec; own output dir (or PW_OUTPUT_DIR=<dir>)
npm run test:all                  # typecheck + test + test:py + build + test:e2e
npm run dev                       # server from source on .dev-project/ + Vite dev server with proxy (terminals work: the token plugin)
npm run wip -- --notes <file.md> --title "<title>"   # wip/<timestamp>/ with a README (see PROCESS.md)
node scripts/screenshots.mjs <outDir> [--theme dark|light|both] [--size 1600x1000,1280x800] [--only <regex>]
                                  # visual QA screenshots against a real server (builds the UI unless --ui-dir)
npx vitest run scripts/repo-hygiene.test.ts   # repository hygiene (case collisions, Windows names, line endings)
npx vitest run src/server/mcp templates/mcp-relay.test.ts templates/mcp-template.test.ts   # (M6) the MCP transport
HALUGRAPH_TEST_CLAUDE=$(command -v claude) HALUGRAPH_TEST_CODEX=<codex> npx vitest run templates/mcp-template.test.ts
                                  # opt-in: real claude / codex with a scratch home, no model (claude mcp list …)
HALUGRAPH_TEST_OPENCODE=<opencode> npx vitest run templates/opencode.test.ts
HALUGRAPH_TEST_OPENCODE=<opencode> npx playwright test e2e/opencode-tui.spec.ts --output <private dir>
                                  # opt-in (OpenCode): the real opencode against a scripted FAKE model, never a real one
HALUGRAPH_TEST_CLAUDE=$(command -v claude) [HALUGRAPH_TEST_CODEX=<codex>] [HALUGRAPH_TEST_OPENCODE=<opencode>] npx vitest run templates/manual-load.test.ts
                                  # (manual split) opt-in: what each real CLI loads of the manual (AGENTS.md + its own notes),
                                  #   scratch homes, fake models only, Linux: an empty network namespace (unshare -rn / bwrap)
npx vitest run templates/claude-plugins.test.ts templates/skills.test.ts src/ui/panels/docs/plugins.test.ts
                                  # (plugins) the plugin settings, deny rules, halugraph's skills and their docs (spec §2.1, §8)
HALUGRAPH_TEST_CLAUDE=$(command -v claude) HALUGRAPH_TEST_CLAUDE_PLUGINS=1 HALUGRAPH_TEST_CLAUDE_SESSION=1 HALUGRAPH_TEST_CODEX=<codex> HALUGRAPH_TEST_OPENCODE=<opencode> HALUGRAPH_TEST_SKILL_SNIPPETS=1 npx vitest run templates/claude-plugins.test.ts templates/skills.test.ts
                                  # (plugins) opt-in: the real CLIs in scratch homes against local stubs of the model APIs, never
                                  #   a model; _PLUGINS clones the two marketplaces and _SNIPPETS installs npm packages (network);
                                  #   a pin bump: HALUGRAPH_TEST_CLAUDE_PLUGINS_COMMIT_<MARKETPLACE>=<commit> (templates/PROCESS.md)
HALUGRAPH_TEST_CLAUDE=$(command -v claude) HALUGRAPH_TEST_CLAUDE_SESSION=1 [HALUGRAPH_TEST_CLAUDE_ONLINE=1] npx playwright test e2e/claude-plugins-tui.spec.ts --output <private dir>
                                  # (plugins) opt-in: the real claude in a halugraph terminal loads the project's plugins (a stub,
                                  #   never a model); run it at every Claude Code pin bump
HALUGRAPH_TEST_CLAUDE=<the image's claude> HALUGRAPH_TEST_CLAUDE_PLUGINS=1 HALUGRAPH_TEST_CLAUDE_SESSION=1 npx vitest run src/cloud/wsd/claudePluginsSeed.test.ts -t 'opt-in'
                                  # (plugins) opt-in, Linux: halugraph.com's real plugin seed build (spec §13.4) from GitHub with the
                                  #   image's Claude Code (CLAUDE_CODE_VERSION in a scratch prefix: npm install --prefix <scratch>
                                  #   @anthropic-ai/claude-code@<version>), the check's sessions offline against its stub, never a
                                  #   model; at a plugin pin bump (…_COMMIT_<MARKETPLACE>) and every CLAUDE_CODE_VERSION bump

# (M7) CLOUD MODE (spec §13; Linux only)
npm run dev:cloud                 # halugraph-cloud dev: fake GitHub + gateway (process backend) on http://hlg.localhost:<port>/ (alice = admin, bob)
npm run dev:cloud -- --auth password --signup   # (spec §13.3) passwords, an open sign-up page and three CD-Keys in the banner
npm run dev:cloud -- --auth password --brand src/cloud/testing/samplePack   # (brands, spec §13.18) the pages in a brand pack's name and look
npx playwright test e2e/cloud/cloud-brand.spec.ts e2e/cloud/cloud-brand-look.spec.ts e2e/cloud/cloud-brand-leaks.spec.ts --workers=4 --output <private dir>   # (brands) its AIs; its look from the first frame, laptop and phone, dark + light
npx playwright test e2e/cloud/cloud-signup.spec.ts --workers=4 --output <private dir>   # (sign-up) phone and laptop, dark + light, with pictures
npx playwright test e2e/cloud/cloud-dashboard-phone.spec.ts --workers=4 --output <private dir>   # (spec §13.6) the dashboard's phone form
npx playwright test e2e/phone.spec.ts e2e/cloud/cloud-phone.spec.ts --workers=4 --output <private dir>   # (spec §7.1) the editor's phone form, local and hosted
npx playwright test e2e/terminal-touch.spec.ts --workers=4 --output <private dir>   # (spec §11.1 By touch) the terminal with fingers
node deploy/workspace/og-shot.mjs --out /tmp/og && npm run dev:cloud -- --og-dir /tmp/og
                                  # (spec §13.14) the release's editor screenshot, taken locally (after npm run build), on the landing page
npx vitest run src/cloud          # gateway, identity, workspace, wsd, jobs, integration (process backend + fake GitHub)
npx vitest run src/cloud/assistants   # (assistants, spec §13.19) the sign-in, tokens, the end of access, the protocol, the tools (with a real project and the fake agent), the last note; no real assistant
npx playwright test e2e/cloud/cloud-assistant-connect.spec.ts --workers=4 --output <private dir>   # (assistants) agreeing and the account, with pictures
npm run dev:cloud -- --local-model   # (halugraph AI, spec §13.17) also offers a local model, against a fake model server
npm run dev:cloud -- --fake-agents   # (assistants) workspaces find only e2e/fake-agents; then npm run assistant:try -- <url> --talk plays a whole conversation
npm run assistant:try -- http://hlg.localhost:<port>   # (assistants) a small assistant against npm run dev:cloud (--password bob-demo with --auth password)
npx vitest run src/cloud/zip src/cloud/integration/zip.test.ts   # (zip, spec §13.15) the codec, and Download / Upload .zip end to end (needs Info-ZIP unzip)
npx vitest run src/shared/halugraphAi.test.ts src/cloud/aiKey.test.ts src/cloud/aiAccess.test.ts src/cloud/ai src/cloud/testing/fakeGemini.test.ts src/cloud/testing/fakeLocalModel.test.ts src/cloud/gateway/aiClient.test.ts src/cloud/gateway/serverAi.test.ts src/cloud/integration/ai.test.ts src/cloud/integration/aiModels.test.ts src/cloud/aiLocalCompat.test.ts
                                  # (halugraph AI, spec §13.17) the rules, the broker and the gateway end to end, against the fake Gemini
npx playwright test e2e/cloud/cloud-ai.spec.ts e2e/cloud/cloud-ai-autostart.spec.ts e2e/cloud/cloud-ai-local.spec.ts --workers=3 --output <private dir>   # (halugraph AI) in the browser, the fakes only; the local model with pictures
HALUGRAPH_TEST_OPENCODE=<opencode> npx vitest run src/cloud/integration/aiOpencode.test.ts
                                  # (halugraph AI) opt-in: the real OpenCode through the generated launcher, a scratch HOME,
                                  #   against the fake Gemini only — never a real model
node scripts/agent-files-known.mjs [--check]   # (zip) regenerate src/cloud/workspace/agentFilesKnown.json after a template agent file changed
node scripts/win-test.mjs --key <key> -- npx vitest run --project node src/cloud/zip/unpack.test.ts   # (zip) Windows tar.exe unpacks the writer's output
npm run build:dashboard           # dist/dashboard only (npm run build also bundles dist/server/cloud.mjs + the dashboard)
node scripts/screenshots-cloud.mjs <outDir>   # dashboard / admin screenshots, dark + light
npx vitest run src/shared/featured.test.ts src/cloud/gateway/featured* src/cloud/gateway/siteCard* src/cloud/gateway/sitesFeatured.test.ts src/cloud/integration/featured.test.ts
                                  # (featured, spec §13.16) the rules, the pins, cards, view, sweep, routes, apex; end to end
npx playwright test e2e/featured-page.spec.ts e2e/cloud/cloud-featured.spec.ts --workers=3 --output <private dir>
node scripts/screenshots-featured.mjs <outDir>   # (featured) the Featured page on the apex, dark + light, three sizes
# opt-in, ON ORNIO ONLY and only with the owner's approval (real Docker / root / network):
HALUGRAPH_TEST_DOCKER=1 [HALUGRAPH_TEST_IMAGE_VERSION=<v>] npx vitest run src/cloud/wsd/docker.real.test.ts
HALUGRAPH_TEST_LOOP=1 npx vitest run src/cloud/wsd/volumes.real.test.ts      # as root
HALUGRAPH_TEST_NET=1 npx vitest run src/cloud/wsd/net.real.test.ts

# (installers) DESKTOP PACKAGES (spec §14)
npx vitest run src/shared/desktop.test.ts src/server/desktop   # the shared rules (spec tables parsed), install folders, the folder rules
npx vitest run packaging scripts/package.test.ts scripts/sign-release.test.ts scripts/desktop-icons.test.ts   # the scripts, halugraph.exe (zig) and the installer (makensis): skips name a missing tool
npm run package -- --dist <tmp> --out <tmp> --allow-dirty --signing-key <test key>   # packages from a dist/; tests and wip: a TEST key only
npm run wip -- --notes <file.md> --title "<title>" --test-key <test key> [--update-set <second set>]
                                  # a wip build with test-key-signed packages (+ a second set for the manual update check)
npm run sign-release              # THE OWNER ONLY, at a terminal: signs dist/downloads/latest.json with the encrypted release key

# REAL WINDOWS from WSL (spec §10): syncs the tree to %USERPROFILE%\halugraph-win-<key>, npm ci with Windows Node
node scripts/win-test.mjs --key <key> -- npx vitest run src/server           # cmd.exe
node scripts/win-test.mjs --key <key> --shell bash -- 'templates/project/tools/cmd/halugraph-client --help'   # Git Bash
node scripts/win-test.mjs --key <key> -- npm run test:py                     # python client tests
node scripts/win-test.mjs --key <key> --playwright -- npx playwright test e2e/smoke.spec.ts --workers=2 --output test-results-<key>
```

Typecheck only your paths while others work in parallel:
`npx tsc --noEmit -p tsconfig.json 2>&1 | grep -E '<your paths>'` must print nothing.

## Rules

* **TDD.** Write the failing test first. Every module gets a sibling `*.test.ts(x)`; cover edge cases
  exhaustively (empty/malformed input, unicode, paths with spaces, concurrency, timeouts).
* Keep `src/shared` pure (no `node:*`, no DOM). Server code may use Node APIs; UI code must not.
* Never block the UI: long operations show progress but keep the app interactive.
* Mutating HTTP requests are JSON only (two exceptions: the raw attachment upload `PUT /api/assets`, which still
  refuses CORS-safelisted content types — spec §5.3 —, and *(M7, zip)* the gateway's raw `.zip` upload `PUT
  /_/api/operations/<id>/upload`, exactly `application/zip` — spec §13.15); never add CORS.
* **Deleting user files is conservative.** Anything that decides "unused, so delete" (attachment clean-up,
  untracked uploads at save) treats a file as used when in doubt: another Unicode form or letter case, a
  graph file that cannot be parsed, an upload still in flight (spec §12).
* Don't add dependencies casually; if you must, say why in the commit message.
* Tests must be parallel-safe: temp dirs via `fs.mkdtemp(os.tmpdir())`, ephemeral ports (`--port 0`),
  `HALUGRAPH_HOME` pointed at a temp dir, no shared global state. Nothing a test spawns may outlive it —
  not even a killed runner: spawn servers with `spawnNodeWatched` (`src/server/testSpawn.ts`; e2e: `launchServer`).
* **Seeded randomness only.** Randomized / property tests use `makeRng(seed)` from
  `src/shared/testHelpers.ts` and name the seed on failure — never `Math.random` in tests. Library code
  also avoids `Date.now` and `localeCompare` (guarded by `src/shared/index.test.ts`).
* **Load-robust performance budgets.** Measure with `cpuMs(fn, { runs })` from `src/shared/testHelpers.ts`
  (JIT warm-up, best of N on the thread CPU clock), never one `performance.now()` / `Date.now()` sample —
  that also counts time the test spends descheduled on a busy machine. Keep the budget itself tight.
  *(M4)* `cpuMs` repeats `fn` until the thread CPU clock moved at least 10 steps (Windows steps are
  15.6 ms), so `fn` must tolerate extra calls; in e2e measure the page's main-thread CPU (CDP `ThreadTime`)
  per event, never frame times (e2e/AGENTS.md).
* **Private Playwright output.** Several Playwright runs in one checkout delete each other's
  `test-results/`: always pass `--output <your dir>` (or set `PW_OUTPUT_DIR`).
* **Windows is first-class** (spec §10). Platform rules live in pure helpers that take a `platform`
  argument (`src/server/platform.ts`, `paths.ts`, `staticGuard.ts`, `src/shared/shellCommands.ts`,
  `names.ts` …) so both variants are tested on every OS. Verify behaviour that touches processes, files,
  paths, shells or git on real Windows with `scripts/win-test.mjs` (your own `--key`; never share one).
  A test that runs on one OS only names its reason in the title or a comment and has a counterpart on the
  other — never a silent skip. Traps: on Windows `python3` may be the Microsoft Store stub (tests use
  `pythonCommand()` / `findPython()`), `bash` on the PATH is WSL's (use Git Bash via `git --exec-path`),
  there is no SIGTERM (stop servers with `POST /api/shutdown`), never use `fs.cp` / `fs.cpSync` (Node 22
  loses non-ASCII paths there), remove temp folders with a bounded whole-tree retry (`removeTree` /
  `rmrf`), and take test ports from 20000–31999, never "ephemeral + 1".
* **Repository hygiene** (`scripts/repo-hygiene.test.ts` + `.gitattributes`): file and module names must
  differ in more than letter case (also across extensions: `Foo.tsx` vs `foo.ts`, `Foo/index.ts` vs
  `foo.ts`); no `< > : " | ? * \`, control characters, device names (`con`, `nul.txt`, `COM1` …) or a
  trailing dot / space in any path; paths under 200 characters; LF everywhere except `*.cmd` / `*.bat`
  (CRLF). Test fixtures build Windows-illegal names at runtime instead of committing them.
* **UI changes get a visual check** in dark AND light (`scripts/screenshots.mjs`, then look at the images).
* **The spec is tested.** `client/tests/test_spec.py` enforces the spec §6.1 command table against the
  python client, and `templates/seed.test.ts` parses spec §3.4, §4, §4.3, §6.1 and §6.2 against the seeded
  project. A change to those tables needs the matching client / template change **in the same commit**,
  and those sections must not gain other tables (spec §9.1).
  *(M4)* The Windows parts of `docs/user` quote the product word for word (`src/ui/panels/docs/windows.test.ts`:
  `agentStartLine` per shell, the connect card's `startAgentCommand` / `SHELL_INFO`, `portableNameProblem`,
  `fileAccessProblem`, `deniedPortProblem`): change one of them and update getting-started.md /
  troubleshooting.md in the same commit. `scripts/doc-commands.test.ts` requires documented
  `%USERPROFILE%` / `$env:USERPROFILE` arguments to be quoted (a user folder may contain a space).
* **Terminals are code execution** (spec §11). Every terminal / launcher route stays TCP-only, behind
  the token and the Host / Origin guard; the token goes only into UI pages served over TCP. A terminal (and
  its whole process tree) never outlives its session or the server — prove it with `ps` /
  `Win32_Process` in the test, on both OSes. **Never start a PTY from a `node -e` script**: node-pty's
  Windows output worker inherits `execArgv` (`-e`, `--import`), so test servers run from script files and
  preloads act on the main thread only (`isMainThread`). Test the launcher with the fake CLIs
  (`e2e/fake-agents/`), never by launching a real agent. *(M6)* A test server that starts shells runs with
  `HOME` = an empty temp world (the user's `~/.bashrc` can put a real `claude` first — it did once), and a
  launch test asks the session's shell where it finds the CLI before launching
  (`src/server/terminal/agents.test.ts` `shellFinds`). *(OpenCode)* Every test server also runs with the
  OpenCode guards and no `*_API_KEY` / `OPENCODE_*` of yours (`withOpencodeGuards`, e2e `worldEnv`): a real
  `opencode` without a model of yours would send the project to OpenCode Zen's free model. *(plugins)* Likewise the
  Claude guards (`withClaudeGuards`, `src/cloud/testing/claudeGuards.ts`, in e2e `worldEnv` and `e2e/cloud.ts`): no
  `ANTHROPIC_*`, `CLAUDE_*`, `CLAUDECODE`, `AWS_*`, `GOOGLE_*`, `CLOUD_ML_REGION` or `VERTEX_REGION_*` of yours
  reaches a test's `claude` (no sign-in, provider or Claude Code setting), plus `DISABLE_AUTOUPDATER=1`; the opt-in
  template cases build their environment from an allow list (`templates/claudeTestEnv.ts`) and talk to the fake
  Messages API (`templates/claudeFakeApi.ts`), never a model.
* **MCP is a second adapter** *(M6, spec §6.5; [server AGENTS](src/server/AGENTS.md) 37)*. Every MCP tool calls
  the function its HTTP route calls (`createAgentOps` for cross-module behaviour); agent-facing text lives in
  `instructions.ts` in both dialects (the `cli` texts never change for MCP, the `mcp` texts never name the
  client); an event or a dialog answer is never lost and never doubled. No MCP SDK at runtime
  (`@modelcontextprotocol/client` is a test driver). The relay is frozen in every project: keep negotiating
  every version of `MCP_PROTOCOL_VERSIONS`, keep the wire constants of `src/shared/api.ts` (the relay
  mirrors them, a template test compares), and answer `/mcp` with 503 only for “retry later” (shutting down, too many connections) — a relay
  reports any other refusal to the agent as “halugraph may be older than this relay”.
* **Load-robust e2e** *(M6)*. A text that stands only a moment is recorded in the page
  (`e2e/transient.ts` `recordTexts`), never polled; timing promises (debounce, undo bursts) are checked
  against the page's own timeline, never a fixed count; a race between an HTTP answer and the WebSocket is
  reproduced by holding the real answer (`page.route` + `route.fetch`). Hunt flakes with the full suite
  under a CPU burner.
* **Contracts are additive.** `types.ts` / `api.ts` only gain optional fields; new diagnostic codes go into
  the module header, the area README and spec Appendix A.
* Mutation-check review fixes: temporarily undo the fix (copy the file to your scratch dir — never use git
  for this, others share the working tree), watch the test fail, restore.
* **halugraph AI: never a real Gemini call or key** *(spec §13.17)* in a test or a tool run: every upstream is the fake
  Gemini (`src/cloud/testing/fakeGemini.ts`); no environment variable or cloud.yaml key carries a Gemini key (the
  harness and `halugraph-cloud dev` refuse to start with `GEMINI_API_KEY`, `GOOGLE_API_KEY` or
  `GOOGLE_GENERATIVE_AI_API_KEY` set); `createAiBroker` refuses a non-loopback origin unless `remoteUpstream`, which
  only `runAiBroker` sets; `halugraph-cloud ai preflight` calls Google with the real key, so only the owner runs it (tests give it the fake);
  no WebFetch / curl to Google's API. Likewise never a real model server for `ai.local`: only `src/cloud/testing/fakeLocalModel.ts`. The key is the owner's alone. "halugraph AI" is always
  written with a lower-case "halugraph".
* **Agents never sign releases** *(installers, spec §14.9)*. Never run `npm run sign-release` with the real key (it is
  encrypted, its passphrase is the owner's, and the tool refuses without a terminal); never read or copy
  `~/.config/halugraph/release-signing.key`; never add a key to `src/shared/releaseKeys.ts` that the owner did not
  print. Tests, integration runs and wip builds sign with a **test key** (`npm run package -- --signing-key <file>`,
  packages marked `channel: "test"`). Every test world sets `HALUGRAPH_NO_UPDATE=1`: no test contacts halugraph.com.
* **DEPLOY.md stays current.** A change that adds or changes a dependency (npm, host package, image pin), a
  config key, a domain, a certificate, a vhost, a systemd unit or a release step updates `DEPLOY.md` in the same
  commit (and the runbook `deploy/ornio/README.md` for the steps themselves).
* Keep docs current: README (user-facing overview), docs/user (how to use), docs/spec (contracts),
  the folder's README/AGENTS/PROCESS, CHANGELOG.md (what changed).
