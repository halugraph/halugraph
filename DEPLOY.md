# DEPLOY.md — how halugraph is deployed, and what it depends on

The entry point for deploying halugraph: what it needs, how a release reaches the hosts, and where the details
live. **Keep it current** (AGENTS.md rule): a change that adds or changes a dependency, a pin, a host package, a
config key, a domain, a certificate, a vhost, a unit or a release step updates this file in the same commit.

| what | where the details are |
|---|---|
| the cloud runbook (ornio: every step, the owner's approvals) | [deploy/ornio/README.md](deploy/ornio/README.md) |
| the workspace image and its pins | [deploy/workspace/README.md](deploy/workspace/README.md), [deploy/workspace/versions.env](deploy/workspace/versions.env) |
| the contracts (config keys, vhosts, units, release) | [docs/spec.md](docs/spec.md) §13.9 (configuration), §13.12 (deployment), §13.4 (the image) |
| local use for people | [docs/user/getting-started.md](docs/user/getting-started.md) |

## Local mode (one person, one machine)

* **Needs:** Node.js ≥ 22 (`package.json` `engines`), git; python ≥ 3.8 for the agent's command-line client
  (stdlib only); optionally Claude Code (`claude`) or Codex (`codex`) for the agent. Linux, macOS and Windows
  (spec §10).
* **Build:** `npm ci && npm run build` → `dist/` (`dist/ui`, `dist/dashboard`, `dist/server/cli.mjs`,
  `dist/server/cloud.mjs`, the PTY packages for six platforms in `dist/server/node_modules/`).
* **Run:** `bin/halugraph.js <project folder>` (Windows: `bin\halugraph.cmd`). Work-in-progress builds for trying
  out are made with `npm run wip` (`wip/<timestamp>/README.md` says how to run each).

## Dependencies

* **Runtime npm packages** (`package.json` `dependencies`, bundled into `dist/` by `npm run build`): express 5,
  ws, chokidar, yaml (server); React 19, MUI 9 (+ emotion), dockview-react, @xyflow/react, zustand, CodeMirror 6
  (+ @uiw/react-codemirror, lang-markdown, lang-yaml), xterm.js 6 + addons, react-markdown + remark-gfm (UI).
* **Optional:** `@lydell/node-pty` (terminals; else `node-pty`, else the python helper — spec §11).
* **Agent side, no dependencies:** `templates/project/tools/cmd/halugraph-client` (python stdlib) and the MCP relay
  `halugraph-mcp.mjs` (Node ≥ 18, no packages). They are frozen into every project: the server stays compatible.
* **Tests only:** vitest, Playwright (+ its browsers), `@modelcontextprotocol/client` (a test driver, never at
  runtime), TypeScript, Vite, esbuild.
* Adding a dependency needs a reason in the commit message (AGENTS.md).

## Cloud mode (halugraph.com on ornio)

**Live:** `https://halugraph.com` (password sign-in), previews on `https://<preview-id>.halugraph.com`, through
Cloudflare (proxied, SSL Full (strict)) to ornio.nilware.io. **In progress:** publishing finished builds to
`https://<login>.halugraph.cc/<project>/`, with the user's chosen default project at `https://<login>.halugraph.cc/`
(spec §13 "Publishing" once written; needs the owner's DNS — `halugraph.cc` and `*.halugraph.cc` — and an Origin CA
certificate for both).

* **Host (ornio):** Ubuntu 24.04 aarch64, Docker (runtime `runc`), Apache 2.4 (`ssl proxy proxy_http headers`),
  systemd, Node 22 from NodeSource, `e2fsprogs util-linux iptables git` (runbook step 1). halugraph's units:
  `halugraph-gateway.socket` / `.service` (user `halugraph`), `halugraph-wsd.service` (root), `halugraph-workspaces.service`,
  `halugraph-ws.slice`; password mode adds the drop-ins in `deploy/ornio/auth-password/`.
* **Cloudflare (the owner):** DNS `halugraph.com` and the preview names proxied to ornio; a Cloudflare Origin CA
  certificate per vhost in `/etc/halugraph/tls/`; the origin check is either Authenticated Origin Pulls
  (`apache/halugraph.conf`) or Cloudflare's address ranges (`apache/halugraph-cf-ranges.conf`, the one ornio runs).
  **No Cloudflare rule may cache a preview host** (no "Cache Everything", no Edge TTL that overrides the origin):
  previews open only for their owner, which rests on their `Cache-Control: private, no-store` — Cloudflare's cache key
  ignores cookies (spec §13.7 Preview access; runbook step 8, and step 10's checklist tests it).
* **Configuration:** `/etc/halugraph/cloud.yaml` (spec §13.9), `/etc/halugraph/acl.yaml` (the password file:
  `sudo halugraph-cloud acl passwd <login>`), credentials per runbook step 4.
* **Project templates** (spec §13.8 New project from a template): cloud.yaml `project_templates` lists what the
  dashboard's **New project → Template** offers besides the Empty project (≤ 20 `{id, title, description, repo,
  branch?}`, `repo` an `https://` git URL). The shipped example has **haluworld**,
  `https://github.com/halugraph/haluworld.git` (public: workspaces clone it without credentials). The running
  `/etc/halugraph/cloud.yaml` on ornio predates the key and needs nothing until a template is wanted. A new project
  from a template is cloned **inside the user's workspace**, so the workspaces need https egress to the template's
  host (GitHub: as for the agents); the repository is treated as untrusted (spec §13.8: no hooks, fsck, link checks,
  5 minutes, 512 MiB downloaded, 200 000 objects, 50 000 files and folders, 1 GiB of files — 1.5 GiB as checked out,
  watched while git writes —, one create from a template per user at a time). `halugraph-cloud dev` serves a local
  haluworld sample instead.
* **The workspace image** `halugraph-workspace:<version>-<sha7>`, built on the host from `deploy/workspace/Dockerfile`
  with the pins of `versions.env`: Ubuntu 24.04 by digest, Node 22.23.3 (sha256-checked), Claude Code 2.1.287,
  Codex 0.160.0, Playwright 1.63.0 with Chromium, Firefox and WebKit (`chromium` and `firefox` on the PATH: wrappers
  of Playwright's own browsers, resolved at build time, Chromium with `--no-sandbox`); git, python3, build-essential,
  ripgrep.

### A release

```sh
npm run build                                                    # dist/build-info.json names the commit
rsync -a --delete bin dist deploy templates package.json ornio:halugraph-build/
# on ornio, with the owner's approval (root):
sudo sh ~/halugraph-build/deploy/ornio/release.sh ~/halugraph-build   # image, smoke test, switch, restart, health
sudo halugraph-cloud doctor
```

`release.sh` builds the image, runs the smoke container (the CLIs answer, a project is created, each Playwright
browser opens a page, the `chromium` / `firefox` wrappers start) and only then switches `/opt/halugraph/current`; `--rollback` goes back. Running workspaces
keep the old image until they restart (**Restart workspace** in the UI, or `sudo halugraph-cloud workspaces stop
<login>`). A pin changes only with a release: edit `deploy/workspace/versions.env`, commit, build, release.

**Preview access** (spec §13.7) is on for every project as soon as a release that has it starts; workspaces still on
an older image tell their agents the public preview address (which answers them 401 and says that a project without
`hosted.localPreviewBaseUrl` needs its workspace restarted) until they restart. A rollback to a release from before
it reopens previews to anyone who has a link.

**Rule for every change:** nothing on the host is changed without the host owner's approval of the exact
commands; the runbook marks those blocks.
