# DEPLOY.md — how halugraph is deployed, and what it depends on

The entry point for deploying halugraph: what it needs, how a release reaches the hosts, and where the details
live. **Keep it current** (AGENTS.md rule): a change that adds or changes a dependency, a pin, a host package, a
config key, a domain, a certificate, a vhost, a unit or a release step updates this file in the same commit.

| what | where the details are |
|---|---|
| the cloud runbook (ornio: every step, the owner's approvals) | [deploy/ornio/README.md](deploy/ornio/README.md) |
| the workspace image and its pins | [deploy/workspace/README.md](deploy/workspace/README.md), [deploy/workspace/versions.env](deploy/workspace/versions.env) |
| the contracts (config keys, vhosts, units, release) | [docs/spec.md](docs/spec.md) §13.9 (configuration, deployment, releases), §13.12 (facts to measure), §13.4 (the image), §13.13 (published sites: keys, vhosts, the owner's DNS, the order of the steps), §13.14 (the public pages and the release's editor screenshot), *(featured)* §13.16 the Featured page on the publish domain's apex |
| the release's editor screenshot (link previews, the landing page) | [deploy/workspace/README.md](deploy/workspace/README.md) (`og-shot.mjs`), [deploy/ornio/README.md](deploy/ornio/README.md) step 7 |
| *(installers)* the desktop packages (Windows installer, `install.sh`, updates) and how they are built and signed | [packaging/README.md](packaging/README.md), [docs/spec.md](docs/spec.md) §14 |
| local use for people | [docs/user/getting-started.md](docs/user/getting-started.md) |

## Local mode (one person, one machine)

* **Needs:** Node.js ≥ 22 (`package.json` `engines`), git; python ≥ 3.8 for the agent's command-line client
  (stdlib only); optionally Claude Code (`claude`), Codex (`codex`) or OpenCode (`opencode`, npm `opencode-ai`) for
  the agent. Linux, macOS and Windows (spec §10).
* **Build:** `npm ci && npm run build` → `dist/` (`dist/ui`, `dist/dashboard`, `dist/server/cli.mjs`,
  `dist/server/cloud.mjs`, the PTY packages for six platforms in `dist/server/node_modules/`).
* **Run:** `bin/halugraph.js <project folder>` (Windows: `bin\halugraph.cmd`). Work-in-progress builds for trying
  out are made with `npm run wip` (`wip/<timestamp>/README.md` says how to run each).
* *(installers)* **Desktop packages** (spec §14): halugraph.com serves, per release, a Windows installer
  (per user, no admin, Start menu + Desktop icon, user PATH, Apps & features uninstall) and the one-liner
  `curl -fsSL https://halugraph.com/install.sh | sh` for Linux and macOS (macOS: a preview until tested on a Mac;
  `~/.local/bin/halugraph`, an app-menu entry and desktop icon, `~/Applications/halugraph.app`). They contain
  halugraph only (about 2–3 MB each; budgets 3.9 MB for Windows — node-pty's bundled ConPTY included —, 2.6 MB for
  macOS and Linux) and install nothing else; Node.js ≥ 22, git and python ≥ 3.8 are checked and linked. Installed
  copies update themselves (at most daily, at a start, side by side, signed manifests with a rising `seq`;
  `halugraph update --off`). A wip build carries a **test-key** set (`npm run wip -- --test-key <key>`): its README
  says how to try it against `npm run dev:cloud -- --downloads-dir <dir>` with `HALUGRAPH_UPDATE_KEYS`.

## Dependencies

* **Runtime npm packages** (`package.json` `dependencies`, bundled into `dist/` by `npm run build`): express 5, ws,
  chokidar, yaml, mime-types 3 (server; the lookup express already uses, explicit so that published sites get the
  preview's content types, spec §13.13 — no new package); React 19, MUI 9 (+ emotion), dockview-react (pinned
  exactly to 8.3.1, its `dockview` / `dockview-core` too through `overrides`: `src/ui/layout/mainArea.ts` relies on
  their internals — upgrade the three together, only with that module's tests), @xyflow/react, zustand, CodeMirror 6
  (+ @uiw/react-codemirror, lang-markdown, lang-yaml), xterm.js 6 + addons, react-markdown + remark-gfm (UI).
* **Optional:** `@lydell/node-pty` (terminals; else `node-pty`, else the python helper — spec §11).
* **Agent side, no dependencies:** `templates/project/tools/cmd/halugraph-client` (python stdlib) and the MCP relay
  `halugraph-mcp.mjs` (Node ≥ 18, no packages). They are frozen into every project: the server stays compatible.
* *(plugins)* **Agent side, from Anthropic (Claude Code only, optional):** the template's `.claude/settings.json`
  turns on `frontend-design@claude-plugins-official` and `example-skills@anthropic-agent-skills` (spec §2.1), which
  Claude Code loads from its own copies of the marketplaces `anthropics/claude-plugins-official` (known to every
  Claude Code) and `anthropics/skills` (declared in the settings). Locally these are the user's copies, which follow
  Anthropic's updates; halugraph's terminals set `CLAUDE_CODE_SYNC_PLUGIN_INSTALL=1` so they load without an
  install (spec §11.2). On halugraph.com they are pinned in the workspace image instead (the plugin seed, below and
  spec §13.4). Compiles work without them. halugraph's own skills (`.claude/skills/`, `.codex/skills/`) are
  template files and need nothing.
* *(installers)* **Build machine only, for `npm run package`** (never on ornio) — nothing is downloaded by the
  build itself (`npm run build` before it fetches the six PTY prebuild packages from the npm registry, as always, or
  takes them from `HALUGRAPH_PTY_CACHE`):
  * **GNU tar ≥ 1.28 and gzip**: already on Ubuntu.
  * **NSIS ≥ 3.08** (`makensis`; the development machine has 3.10): Ubuntu `sudo apt install nsis` (a host package
    of the build machine — its owner approves it once), or without root: `apt-get download nsis nsis-common &&
    dpkg -x nsis_*.deb ~/.cache/nsis && dpkg -x nsis-common_*.deb ~/.cache/nsis`, then
    `HALUGRAPH_MAKENSIS=~/.cache/nsis/usr/bin/makensis NSISDIR=~/.cache/nsis/usr/share/nsis`.
  * **zig 0.17.0** (the Windows launcher `halugraph.exe`, C; pinned in `packaging/toolchain.json` with the tarball's
    URL `https://ziglang.org/download/0.17.0/zig-x86_64-linux-0.17.0.tar.xz` and SHA-256
    `1cbe9df9f27e6b78d14ccbca43b6703a404ef79ef1c463de901d7f088d4e2026`): the `zig` on the PATH when `zig version`
    says 0.17.0 (the development machine has it in `~/zig/`), else `HALUGRAPH_ZIG=<path>`. To install it without
    root: download the pinned tarball, check its SHA-256, unpack it into `~/zig/` and put that folder on the PATH.
  * `npm run package -- --only linux,macos` needs neither makensis nor zig (tests, a quick local try; never a
    release: the gateway serves only a set with all five files).
* *(installers)* **The release signing key** (spec §14.9) `~/.config/halugraph/release-signing.key` on the build
  machine: ed25519, encrypted PKCS#8 (`0600`), made once by the owner with `npm run sign-release -- --new-key` **at a
  terminal**, which prints a generated passphrase **once**, there only — keep it in a password manager — and the
  public key and key id for `src/shared/releaseKeys.ts` (committed; until then `RELEASE_KEYS` is empty and every
  `downloads --check` refuses). **Back the key file up offline** too: without key + passphrase no update reaches
  installed copies; a new key reaches them only through a release signed with the old one that lists both.
  **Only a person at a terminal signs** (`npm run sign-release` reads the passphrase from `/dev/tty` and refuses
  without one): **at every release** the owner runs it after `npm run package`; agents never do, and no environment
  variable or file carries the key's passphrase. Signed manifests are kept in `~/.config/halugraph/manifests/`
  (for `--resign`). Tests and wip builds sign with throwaway **test keys** (`--signing-key`, `channel: "test"`),
  which installed release copies never trust.
* *(installers)* No new npm dependency (ed25519, gzip and SHA-256 are Node built-ins; tar is the system's).
* **Tests only:** vitest, Playwright (+ its browsers), `@modelcontextprotocol/client` (a test driver, never at
  runtime), TypeScript, Vite, esbuild.
* Adding a dependency needs a reason in the commit message (AGENTS.md).

## Cloud mode (halugraph.com on ornio)

**Live:** `https://halugraph.com` (password sign-in), previews on `https://<preview-id>.halugraph.com`
(`preview_same_site`), through Cloudflare (proxied, SSL Full (strict)) to ornio.nilware.io. Published sites are live
on `https://<login>.halugraph.cc/<project>/`, with the user's chosen default project at
`https://<login>.halugraph.cc/` (spec §13.13; the owner set `publish_domain: halugraph.cc`). *(featured)* **Featured
works** are live too: administrators pin published works to `https://halugraph.cc/` itself, the Featured page (spec
§13.16). Nothing is pinned yet, so `https://halugraph.cc/` still redirects. The releases on ornio (each named
`<version>-<sha7>`):

| release | date | what went live |
|---|---|---|
| `0.1.0-de9c6fb` | 2026-10-02 | the first deployment of cloud mode (spec §13): `auth: password`, the Cloudflare proxy, previews on `*.halugraph.com` (`preview_same_site`) |
| `0.1.0-3f75389` | 2026-10-03 | published sites on `halugraph.cc` (spec §13.13), project archives (.zip, spec §13.15), the network caps |
| `0.1.0-547ebb3` | 2026-10-03 | the first release with the desktop packages (spec §14), signed by the owner (key id `6173ea065d7af2a0`) |
| `0.1.0-ff92939` | 2026-10-09 | agent compiles, the template's plugins and halugraph's skills, Claude Code's plugin seed in the workspace image (`release.sh` built the seed; the smoke passed), bash in workspace terminals, Featured works (spec §13.16; nothing pinned yet), the homepage and sign-in fixes |
| `0.1.0-78d1ae5` | 2026-12-29 | discussion first: the conversation has its own column (PR 1); background tasks (PR 2); the code of halugraph AI, still off, and the uplink cap without an IFB, both from 2026-10-11 |
| `0.1.0-3228b6f` | 2026-12-29 | compile cards start small (PR 3) |
| `0.1.0-743e512` | 2026-12-29 | stored conversations: the user decides what is kept with the project (PR 4) |
| `0.1.0-d967af4` | 2026-12-29 | sign-up with a CD-Key, 5 GB for new accounts (PR 5) |
| `0.1.0-aecdafc` | 2026-12-29 | the simple view, concept maps, saves that never overwrite a newer change (PR 6) |
| `0.1.0-3e69df5` | 2026-12-29 | wsd tries an incomplete firewall again before it stops every workspace (PR 7) |
| `0.1.0-8c7a019` | 2026-12-29 | graphs by default, change cards with Undo, a chat-first start (PR 8) |
| `0.1.0-430b477` | 2026-12-29 | phones: the page no longer scrolls behind the address bar (PR 9) |
| `0.1.0-fe1bfdb` | 2026-12-29 | new projects build installable apps that do not zoom on phones (PR 10) |
| `0.1.0-1ada575` | 2026-12-29 | brand packs in the server, and which AIs a brand offers (spec §13.18; PR 11) |
| `0.1.0-1565345` | 2026-12-29 | the phone layout of the dashboard, the editor, the graph and the terminal (PR 12) |
| `0.1.0-6cebb47` | 2026-12-29 | the user's own assistants: sign-in and the project side, switched off (spec §13.19; PR 13) |
| `0.1.0-bcd54b3` | 2026-12-29 | the assistants' tools, still switched off (PR 14) |
| `0.1.0-4aafd11` | 2026-12-29 | the brand in the dashboard, the editor and every sentence (PR 15) |
| `0.1.0-9121246` | 2026-12-29 | the page to connect an assistant, the account card, doctor's checks (PR 16); `assistants:` switched on that evening. halugraph AI turned on with this release on 2026-12-30 |
| `0.1.0-4fef1e0` | 2026-12-30 | programs run from `/tmp` in a workspace, so OpenCode with halugraph AI starts (PR 17) |
| `0.1.0-66236c5` | 2026-12-30 | Claude Code 2.1.358, Codex 0.180.0 and OpenCode 1.19.6 in the workspace image (PR 18) |
| `0.1.0-f748f3d` | 2026-12-30 | halugraph AI can list several Gemini models, a price for cache writes, `ai preflight` (PR 19); the site still has its one model |
| `0.1.0-6d20570` | 2026-12-30 | halugraph AI starts by itself, the terminal has a Hide button (PR 20) |
| `0.1.0-1fe3423` | 2026-12-30 | people choose the Gemini model; example configuration and runbook for Gemini Helium and Gemini 4 Carbon (PR 21). The site switched to the two models the same day |
| `0.1.0-fa9134f` | 2026-12-30 | "Agent connected" instead of the name of the program behind it, `sign-release` turns the echo off before it asks (PR 22) |
| `0.1.0-9ef8df6` | 2026-12-31 | read-only graph view of atto programs (PR 23) |
| `0.1.0-aa66eac` | 2026-12-31 | halugraph AI: the broker's half of a local model, not offered yet; request bodies in tiny pieces no longer cost gigabytes (PR 24) |
| `0.1.0-9ef8bc1` | 2026-12-31 | halugraph AI: people can choose a local model where the site has one (PR 25) |

* **Host (ornio):** Ubuntu 24.04 aarch64, Docker (runtime `runc`), Apache 2.4 (`ssl proxy proxy_http headers`),
  systemd, Node 22 from NodeSource, `e2fsprogs util-linux iptables git` (runbook step 1; util-linux's `nsenter` runs
  `tc` inside each workspace container's network namespace — the uplink cap), `iproute2` (`tc`, `ip`) and the kernel
  modules of the network caps — `sch_htb sch_fq_codel cls_u32` (ornio's kernel is 6.8-tegra: all three present; it has
  no IFB, which halugraph no longer needs; the runbook's preflight checks each with `modprobe -n`, `doctor` as
  `net-modules`); with an uplink cap the host must not forward source-routed packets
  (`net.ipv4.conf.all.accept_source_route = 0`, the default) and `docker.dns` must not be on its loopback (`doctor`
  checks both). halugraph's units:
  `halugraph-gateway.socket` / `.service` (user `halugraph`), `halugraph-wsd.service` (root), `halugraph-workspaces.service`,
  `halugraph-ws.slice`; password mode adds the drop-ins in `deploy/ornio/auth-password/`; *(halugraph AI)*
  `halugraph-ai.service` (user `halugraph-ai`) and `/etc/tmpfiles.d/halugraph.conf`, once the owner turns it on (below); *(a local model)*
  a second tmpfiles file and an sshd block, only with `ai.local`.
* **Cloudflare (the owner):** DNS `halugraph.com` and the preview names proxied to ornio; a Cloudflare Origin CA
  certificate per vhost in `/etc/halugraph/tls/`; the origin check is either Authenticated Origin Pulls
  (`apache/halugraph.conf`) or Cloudflare's address ranges (`apache/halugraph-cf-ranges.conf`, the one ornio runs).
  **No Cloudflare rule may cache a preview host** (no "Cache Everything", no Edge TTL that overrides the origin):
  previews open only for their owner, which rests on their `Cache-Control: private, no-store` — Cloudflare's cache key
  ignores cookies (spec §13.7 Preview access; runbook step 8, and step 10's checklist tests it).
  The **cache rule** bypasses the cache for everything except `halugraph.com/_/ui/*`, `/_/dash/*`, `/_/og/*` and
  *(installers)* `/_/dl/*` (the editor screenshot: its URL names its content, so caching it is always safe; the
  desktop packages: their URLs name their content too; the manifest and `install.sh` stay `no-store`). Until the
  owner adds `/_/dl/*`, every download comes from ornio (2–4 MB each). **Off:** the features that rewrite
  HTML (Rocket Loader, Email Obfuscation, Server-Side Excludes, Early Hints, Speed Brain, Always Online), Bot Fight
  Mode (it also challenges link-preview bots), and every feature that injects a script into the landing page — Web
  Analytics' automatic setup (the RUM beacon), Zaraz, JavaScript detections; `doctor`'s `e2e-public` fails when one of
  those is on. Cloudflare's managed robots.txt and AI-crawler settings are the owner's choice in both zones (`doctor`
  evaluates the robots.txt it gets; spec §13.14): the preview hosts answer `Disallow: /` and `Disallow: /*`, which is
  longer than the managed `Allow: /` and wins, so previews stay closed to crawlers also where they share the public
  host's zone (ornio: `*.halugraph.com`; `doctor`'s `e2e-preview` checks it).
* *(installers)* **Cloudflare's terms.** Its CDN terms for Free / Pro / Business (checked 2026-10-03) say that
  "Cloudflare offers specific Paid Services (e.g., the Developer Platform, Images, and Stream) that you must use in
  order to serve video and other large files via the CDN", and that it may restrict a site serving "a
  disproportionate percentage of pictures, audio files, or other large files". The packages are 2–4 MB, a few per
  release, downloaded rarely next to the pages: we judge this fine, and they are far below the 512 MB cacheable
  limit. **If downloads grow** (or Cloudflare objects): serve `/_/dl/<16 hex>/…` from GitHub Releases (if the
  repository becomes public) or an R2 bucket, and keep the manifest, `install.sh` and the page on halugraph.com — the
  manifest's SHA-256 values make the file host interchangeable. Re-check the terms when the plan changes.
* **Configuration:** `/etc/halugraph/cloud.yaml` (spec §13.9), `/etc/halugraph/acl.yaml` (the password file:
  `sudo halugraph-cloud acl passwd <login>`), credentials per runbook step 4.
* **Storage per user:** the shipped `cloud.yaml` says `limits.quota_gb: 5` (without the key: 50). For new deployments only: on
  a running one, leave the value as it is (images never shrink, and the store budget would count too little) and give
  people who sign up `signup.quota_gb`.
* **Sign-up with a CD-Key** (spec §13.3; runbook "Sign-up with a CD-Key"; needs the owner's approval; **release first**):
  * `signup:` in `cloud.yaml` (`auth: password` only), then a gateway restart. Off when absent.
  * Keys: `sudo halugraph-cloud cdkeys create`. People use them at `https://<site>/_/signup`, which the landing page links while
    `open` is true; `open: false` closes it.
  * People who signed up change their own password on the dashboard; admins see who used which key on the admin page.
  * **State to copy with `/etc/halugraph`:** `/var/lib/halugraph/gateway/signup.json`, the only copy of these accounts'
    passwords.
  * **Rollback** to a release without it: remove `signup:` first (an older gateway refuses the key). Signed-up people
    cannot sign in there; their data, the file and every block stay.
* **The user's own assistants** (spec §13.19; runbook "Assistants"; needs the owner's approval): `assistants: { clients: [claude, chatgpt] }` in
  `cloud.yaml`, then a gateway restart. Absent = off. **It may be switched on from this release on** (release first): the page where a user agrees, the list in the account and `doctor`'s `assistants-*` checks are there.
  * In front of the gateway nothing may cache, challenge, rate-limit or block `/_/mcp`, `/_/oauth/*` and `/.well-known/oauth-*`: the assistants' servers call them, not browsers. The runbook has the
    Cloudflare settings; the shipped Apache files need no change. The site needs an IPv4 address and port 443.
  * State: `/var/lib/halugraph/gateway/assistants/`, one file per connection (hashes only), and `notes/`, one file per user with a connection: the last reply and open question of their
    projects, deleted after 7 days or with the last connection. It is user text: no copy, and never into a ticket or a log. Users can connect again.
  * **Rollback** to a release without it: remove `assistants:` first **and delete that folder**. The older gateway would not end the
    connections of a user who loses access, and they would work again after the next update.
* **Brand** (spec §13.18; runbook "A brand of your own"; needs the owner's approval; **release first**): `brand: <folder>` in `cloud.yaml`, then a
  restart of the gateway **and**, where it is enabled, `halugraph-ai` (it reads the pack too); the same for a new version of the pack and for taking it off. Absent = halugraph. Check the pack before installing it: `halugraph-cloud brand check <folder> --strict`.
  * The gateway does not start with a pack it cannot use, so check first; `doctor` has a `brand` row, and `release.sh` does not switch to a release
    whose doctor fails it. Install the pack below `/opt`: the services do not see `/home`, `/root` or `/tmp`.
  * So far the pages of the gateway follow it; the dashboard and the editor do not yet.
  * `agents: [site, claude]` in the pack says which AIs the site offers, the first one preselected (`site`: the one the site pays for, which still needs
    `ai:`). Running workspaces follow at their next start; the launcher offers the restart. `doctor`: `brand-agents`.
  * **Rollback** to a release without it: remove `brand:` first (an older gateway, wsd and AI broker refuse the key).
* **Network limits and blocked names** (spec §13.4; runbook "Network limits and blocked names on a running install",
  root blocks need the owner's approval; **release first**, a release from before these keys refuses them):
  * `limits.net_down_mbit` / `net_up_mbit` — each workspace's bandwidth to / from it in Mbit/s (ornio: **100** down and
    **20** up — the uplink once the owner sets it after this release, runbook "The uplink cap"; its line is 1000 / 500;
    unset = no cap; `limits_max` 1000 / 500; ACL overrides `net_down_mbit` / `net_up_mbit` per user). wsd shapes the
    downlink on the workspace's bridge `hlg<n>` and the uplink on its container's `eth0`, inside the container's network
    namespace (`nsenter --net=<Docker's SandboxKey>`, after proving the namespace is that workspace's), both with `tc`
    (HTB + fq_codel); the uplink cap needs `docker.runtime: runc`. The host ↔ workspace traffic (editor, previews,
    downloads, publishing — so also what previews and published sites serve) is not counted, jobs on `hlgjobs` are not
    capped, and there is no cap across workspaces. A changed limit applies at a workspace's next start; with a cap in
    cloud.yaml wsd refuses a start without it (restart wsd and the gateway after changing the caps; a wsd restart lets
    starts in flight finish, ≤ 5 min). **Before setting a cap**, `sudo halugraph-cloud doctor`'s `probe:net-limits`
    must pass (both trees on the probe workspace, read back by wsd's parser — never captured on ornio yet). Check:
    `sudo tc -s qdisc show dev hlg<n>`,
    `sudo nsenter --net="$(sudo docker inspect -f '{{.NetworkSettings.SandboxKey}}' hlg-ws-<n>)" tc -s qdisc show dev eth0`,
    `doctor`'s `net-limits`.
  * `firewall.extra_blocked_hosts` — DNS names no workspace may reach (ornio: `fg.nilware.io`, a dynamic address, and
    `tkd.nilware.io`, the home's public address, which also stays in `extra_blocked`). wsd looks them up every 60 s
    through the host's resolver and `docker.dns` and drops their current addresses (`iptables -S HLG-HOSTS`, jumped to
    first in `HLG-FWD`, so established connections are cut too); a failing lookup keeps the last ones (state in
    `/var/lib/halugraph-store/wsd-blocked-hosts.json`), a moved address stays 10 min, `docker.dns` and private
    addresses are never blocked, at most 8 per name. A hanging resolver delays wsd's start by 2 s at most. Check:
    `doctor`'s `blocked-hosts`.
  * Rollback to a release without them: remove the keys from `cloud.yaml` and `acl.yaml` first. A release from
    0.1.0-3f75389 to the last one before the container-egress uplink caps the uplink through an IFB
    (`grep -c hlgup <release>/dist/server/cloud.mjs` is non-zero): `release.sh --rollback` refuses one while
    `net_up_mbit` is set (cloud.yaml's `limits`, the ACL; an ACL it cannot read refuses too) — remove it first; on
    ornio, which has no IFB, that wsd would fail every start with an uplink cap.
* **Project templates** (spec §13.8 New project from a template): cloud.yaml `project_templates` lists what the
  dashboard's **New project → Start from** offers besides the Empty project (≤ 20 `{id, title, description, repo,
  branch?}`, `repo` an `https://` git URL). The shipped example has **haluworld**,
  `https://github.com/halugraph/haluworld.git` (public: workspaces clone it without credentials). The running
  `/etc/halugraph/cloud.yaml` on ornio predates the key and needs nothing until a template is wanted. A new project
  from a template is cloned **inside the user's workspace**, so the workspaces need https egress to the template's
  host (GitHub: as for the agents); the repository is treated as untrusted (spec §13.8: no hooks, fsck, link checks,
  5 minutes, 512 MiB downloaded, 200 000 objects, 50 000 files and folders, 1 GiB of files — 1.5 GiB as checked out,
  watched while git writes —, one create from a template per user at a time). `halugraph-cloud dev` serves a local
  haluworld sample instead.
* **Project archives** *(M7, zip; spec §13.15)*: Download .zip and New project → Start from → **Upload a .zip**, in the
  cloud only. No new dependency, unit, vhost or credential; nothing to configure. Two **optional** `limits` keys of
  `cloud.yaml`, left out of the shipped example (absent = the default; site-wide — not ACL keys, not in `limits_max`):
  * `limits.max_zip_upload_mb` — the largest `.zip` New project accepts, whole MiB **1 … 95** (default **95**:
    Cloudflare refuses bodies over 100 MB); published to the dashboard as `maxZipUploadBytes`.
  * `limits.download_gb_per_day` — the Download .zip budget per user, whole GB **1 … 1000** (default **10**), refilled
    evenly over 24 hours and charged with the bytes actually sent (in memory: a gateway restart forgets it).

  Each download holds at most 200 000 entries and 2 GB; an upload at most 1 GiB unpacked (not configurable). Downloads
  stream through Apache and Cloudflare without a `Content-Length` (§13.12 lists what to measure on ornio first: a
  95 MiB `PUT` through Cloudflare, an origin reset mid-download, a 100–120 s pause). **Rollback** to a release without
  project archives: remove both keys from `cloud.yaml` first (an older gateway refuses them as unknown keys).
* **Published sites** (spec §13.13; runbook "Publishing on a running install", every root block needs the owner's
  approval). Order: **release first**, then the configuration (a gateway older than publishing refuses the keys).
  * **Step 0, the Public Suffix List:** a `_psl.halugraph.cc` TXT record naming the pull request, and the pull request
    to the PSL's private section. Until it has shipped in stable browsers every user's site is one site (cookie
    tossing, reputation); ornio still runs `publishing: { access: everyone }` by the owner's decision of 2026-10-02,
    and `doctor`'s `publish-config` warns about it (expected there).
  * **The owner, in Cloudflare:** the zone `halugraph.cc` (registrar nameservers, Active), SSL Full (strict), TLS ≥ 1.2,
    Always Use HTTPS; a Cache Rule bypassing the cache for every request and Browser Cache TTL "Respect Existing
    Headers"; off: Always Online, Rocket Loader, Email Obfuscation, Automatic HTTPS Rewrites, Bot Fight Mode, Browser
    Integrity Check and every challenge or bot rule (`__cf_bm` cookies), Security Level "Essentially Off"; null MX,
    SPF `v=spf1 -all`, DMARC reject; an Origin CA certificate for `halugraph.cc, *.halugraph.cc`; **after** the vhost
    is enabled, proxied `A` / `AAAA` records for the apex and `*`.
  * **On the host:** `/etc/halugraph/tls/origin-halugraph.cc.pem` (0644) and `.key` (0600); the vhost
    `deploy/ornio/apache/halugraph-publish-cf-ranges.conf` (ornio; `halugraph-publish.conf` is the Authenticated
    Origin Pulls variant) installed as `/etc/apache2/sites-available/halugraph-publish.conf`, `a2ensite
    halugraph-publish`; `df -h` / `df -i` of `/var/lib/halugraph` first (published sites live on the gateway's disk,
    `/var/lib/halugraph/sites/`, halugraph 0700, made by the gateway; not backed up — `users/` must come with a
    copy). No unit changes.
  * **Configuration:** cloud.yaml `publish_domain: halugraph.cc` and `publishing: { access: everyone }` (optional
    `max_sites` 10, `max_site_mb` 100, `max_site_files` 5000); the ACL's per-entry `publish: true | false` (with
    `access: acl` only `publish: true` entries may publish; with `everyone`, `publish: false` opts one out). Then
    `systemctl restart halugraph-gateway.service` and `halugraph-cloud doctor --no-probe` (`publish-config`,
    `tls-publish`, `aop-publish`, `e2e-publish-apex`, `e2e-publish-site`, `sites-dir`). *(featured)*
    `publishing.max_featured` (optional; default 50; 0 turns the apex page off and keeps the pins; a gateway older than
    this release refuses the key); `e2e-publish-apex` accepts the 302, the Featured page or a 503 warning, and checks
    `www.`'s 302; `sites-dir` reads `featured.json` too.
  * **Rollback** to a release without publishing: remove `publish_domain` and `publishing` from `cloud.yaml`, and
    every `publish:` line from `acl.yaml` (an older gateway denies every login over that key), first;
    `release.sh --rollback` runs the target release's `doctor --no-probe --json` on the installed configuration and
    refuses to switch when its `config` or `acl` check fails. `sites/` stays as it is.
  * **Operating:** `halugraph-cloud sites list | unpublish <login> (<slug> | --project <id> | --all) [--purge] |
    block <login> --reason … | unblock <login> | rebuild-index [--apply]`; the admin page's **Published sites** card
    (unpublish with a reason: quarantined 30 days; block / unblock). **Emergency takedown** without touching the disk: a
    Cloudflare WAF custom rule blocking `<login>.halugraph.cc`, or `a2dissite halugraph-publish && systemctl reload
    apache2` for every site at once; *(featured)* a featured work: unpin it too, or also block `http.host eq
    "halugraph.cc"` (its poster and texts are served by the apex itself).
  * *(featured)* **Featured works** (spec §13.16; runbook "Featured works on a running install"): no vhost, systemd
    unit, Cloudflare or DNS change — the apex records are proxied already; the zone's Cache Rule, Rocket Loader, Email
    Obfuscation and Zaraz are as step 4 of §13.13 Deployment requires, and no cache exception may ever be added for the
    apex or `/_/featured/`. The pins are `/var/lib/halugraph/sites/featured.json` (copied with `index.json` and
    `blocks.json`; never touched by `sites rebuild-index`). Operating: the admin page's **Featured works** card
    (**Approve** after a republish), `halugraph-cloud sites featured | pin | unpin`; unpublish, block, quarantine,
    retire and the owner's opt-out unpin at once; ACL and access changes unpin after 10 minutes. A rollback leaves
    `featured.json` and the profiles' artist fields as they are (an older gateway ignores them; the apex redirects
    again) — remove a `publishing.max_featured` line first.
* **halugraph AI** *(spec §13.17; runbook "halugraph AI"; every root block needs the owner's approval; **release
  first**: an older release refuses `ai:` and `ai_daily_usd`)*: Gemini for OpenCode in workspaces, paid by the owner,
  through its own service `halugraph-ai.service` (user `halugraph-ai`). **On at halugraph.com since 2026-12-30**, with the single
  `model: gemini-3.8-flash`, $10 per user and $25 in all a day.
  * **Models:** the shipped `cloud.yaml` lists two, `gemini-helium` (the default) and `gemini-4-carbon`; users choose one. A running site
    with a single `model:` stays as it is. Its owner changes it with the runbook's "From one model to two on a running site":
    `halugraph-cloud ai preflight` on a copy of `cloud.yaml` (only the owner: it uses the real key and costs up to about $0.25), with
    the old model as the last entry so that open projects go on, the prices, doctor, a restart of the broker and the gateway, a look, and the way back.
  * **Google (the owner):** a Gemini API key of the **paid** project. **Check the billing tier:** the shipped
    `daily_usd_total: 25` (with `daily_usd_per_user: 10`) is at most 25 × 31 = $775 a month. Tier 1 pauses all of the billing
    account's projects at $250 a month and allows $10 per 10 minutes; Tier 2 pauses them at $2,000. On Tier 1 write 8 (8 × 31 =
    $248). The code's default is 15. Restrict the key to the Generative Language API and to **the host's IPv6 network, its /64**, not one
    address, because temporary addresses change (`ai.upstream_ip: ipv6`; first `ip -6 route show default` — if it prints
    nothing, `ipv4` and ornio's IPv4 address, which workspaces share). A monthly spend cap a little above a full month and below the
    tier's own, a daily request quota of 5 000 for each model, budget alerts at 50 / 90 / 100 %; AI Studio's "Logs and datasets" off
    for the project.
  * **Host:** user and group `halugraph-ai` (`halugraph` a member, `halugraph-ai` not in group `halugraph`),
    `/etc/tmpfiles.d/halugraph.conf`, the credential `/etc/halugraph/credentials/gemini-api-key` (root 0400; the key is
    the owner's alone), the unit `halugraph-ai.service` (state in `/var/lib/halugraph-ai`, its control socket
    `/run/halugraph-ai/control.sock`), `ai:` in `cloud.yaml`, then `doctor --no-probe`, the unit enabled and the gateway
    restarted. Workspaces get halugraph AI at their next start. wsd's run folder is now 0751 and its `ws/` 0711 (every
    release from this one on); once user `halugraph-ai` exists, each workspace's `ws/<n>/ai/` is
    `halugraph-ai:<the workspace's gid> 0710` (only the broker and that workspace's user get in). The release's
    `halugraph-wsd.service` (its comment names these modes) is installed with the broker's unit.
  * **Off:** `daily_usd_per_user: 0` + `systemctl restart halugraph-ai` (users see "off"); for good: stop and disable
    the unit, revoke the key at Google, shred the file.
  * **Prices** (USD per 1M tokens as input / output / cached input, Google's paid Standard tier,
    https://aistudio.google.com/docs/pricing, read 2026-12-30): `gemini-helium` 1.50 / 7.50 / 0.075, `gemini-4-carbon` 4.00 / 20.00 /
    0.20. From 2027-01-12 cache writes cost 1.25 times the input price on all Gemini 4 models, Gemini Helium included: a second line per
    model with `cache_write` 1.875 and 5.00. `gemini-3.8-flash`, which halugraph.com runs, costs 0.75 / 3.75 / 0.075, and 1.50 / 7.50 / 0.15
    from 2027-01-01, which needs its own line. Any later change: an entry with its `model` and `from`. A listed model without a
    price today is not offered; doctor fails when none has one, and warns when a `cache_write` is missing or the newest entry
    is over a year old.
  * **A local model** *(spec §13.17 The local model; optional, in the shipped `cloud.yaml` only as comments)*: `ai.local` with `model`, `name` and
    `context_tokens`, a model on a computer of the operator's that the broker reaches through `/run/halugraph-local/llm.sock`. Runbook "A local model": on the
    host the account `halugraph-local`, `/etc/tmpfiles.d/halugraph-local.conf`, `/etc/ssh/sshd_config.d/00-halugraph-local.conf` and `/etc/ssh/halugraph-local.keys`; on the
    model's computer the account `halugraph-tunnel` with the only secret, its SSH key in `/etc/halugraph-tunnel/`, `halugraph-tunnel.service`, and a drop-in that gives the model server an account of its own,
    no network and a limit on its ordinary memory (what a GPU driver holds is not counted). Dependencies: OpenSSH at both ends (tried with 9.6p1 and 10.2p1), the site's SSH reachable from that computer, no new port.
    `ai.local` goes in last; adding or removing it restarts the broker, which also ends Gemini requests that are not done after 30 s. A release from before it refuses the key: remove it before a rollback.
  * **Rollback** to a release from before 0.1.0-f748f3d: one `model:` instead of `models:`, no `cache_write` (its rate goes into
    `input`), no `thinking` of `minimal` or `xhigh`, first.
  * **Rollback** to a release without halugraph AI: stop and disable `halugraph-ai.service`, remove `ai:` from
    `cloud.yaml` and `ai_daily_usd` from `acl.yaml` first (`release.sh --rollback` refuses otherwise). `release.sh`
    restarts `halugraph-ai.service` between wsd and the gateway where it is enabled, and notes an installed unit,
    drop-in or tmpfiles snippet that differs from the release's.
  * **Dependencies:** none new (Node's `https`); the Google endpoint `generativelanguage.googleapis.com:443` over IPv6
    (or IPv4) from the broker; tests and `halugraph-cloud dev` use only a fake Gemini on loopback.
* **The workspace image** `halugraph-workspace:<version>-<sha7>`, built on the host from `deploy/workspace/Dockerfile`
  with the pins of `versions.env`: Ubuntu 24.04 by digest, Node 22.23.3 (sha256-checked), Claude Code 2.1.358,
  Codex 0.180.0, OpenCode 1.19.6 (npm `opencode-ai`, a version of `OPENCODE_CHECKED_VERSIONS`: a newer one needs a
  passing opt-in run first; its update check off, `OPENCODE_DISABLE_AUTOUPDATE=1`), Playwright 1.63.0 with
  Chromium, Firefox and WebKit (`chromium` and `firefox` on the PATH: wrappers of Playwright's own browsers, resolved
  at build time, Chromium with `--no-sandbox`); git, python3, build-essential, ripgrep. `/etc/codex/config.toml`
  (`deploy/workspace/codex-config.toml`, spec §13.4) has `daemon_auto_start = false`, so that a home which ran an older
  Codex gets the pinned one.
  *(plugins)* **Claude Code's plugin seed** `/opt/claude-plugins` (spec §13.4; `deploy/workspace/claude-plugins-seed.sh`
  and `claude-plugins-check.cjs`): the two plugins the template turns on, read-only, at the pins
  `CLAUDE_PLUGINS_OFFICIAL_COMMIT` (`anthropics/claude-plugins-official`, `d182ca4`) and `CLAUDE_AGENT_SKILLS_COMMIT`
  (`anthropics/skills`, `8a1541c`) — the commits of `templates/claude-plugins-catalog.json`, filled in already —, as
  partial, sparse clones of the catalogue's `imagePaths` only: `frontend-design` and the eleven Apache-2.0 example
  skills with the two marketplaces' manifests (1.9 MB, 195 files). The image build needs **github.com** for it (one
  partial fetch per pin — its trees, then its allowlisted files — and two
  `claude plugin marketplace add --sparse .claude-plugin`, which bring only the manifest's folder and the root's files
  of each default branch's tip, the step stops on anything more: no proprietary file is ever downloaded) and **fails on
  any copied file whose licence is not Apache-2.0 or MIT** (the owner's licence decision: Apache-2.0 or MIT only,
  nothing proprietary; the one file without a licence, `anthropics/skills`' manifest `.claude-plugin/marketplace.json`,
  which Claude Code needs to register the marketplace, is the check's exemption by name; the owner accepted the
  exemption on 2026-10-09 — spec §13.4), on a HEAD off its pin or an excluded file or blob, naming the file. The
  release smoke runs the check again with two `claude -p` sessions against a local stub and requires
  `claude plugins: ok (2 plugins, 20 skills @ d182ca4 8a1541c)`. **Escape hatch:** both pins `none` (never empty; one
  alone stops the build) ships an image without the seed — the smoke then requires
  `claude plugins: none (no seed), 8 skills`. A pin moves only with the opt-in checks first, then the catalogue and
  `versions.env` together (deploy/ornio/README.md, step 7).
* **Public pages** (spec §13.14): `https://halugraph.com/` signed out is an indexable landing page with link-preview
  tags and a picture of the editor; `/robots.txt`, `/sitemap.xml` and the icons are public; every other answer of the
  public host carries `X-Robots-Tag: noindex, nofollow`, and every preview host answers `/robots.txt` with
  `Disallow: /`. The picture is `<release>/og/editor.png` (+ `editor@2x.png` for high-density screens), served at
  `/_/og/editor-<16 hex of its SHA-256>.png`: each release takes it itself (below), so link previews follow the editor
  as it evolves. Nothing to configure; the gateway reads the release's `og/` at start.
  *(installers)* The landing page starts with the downloads (then "or", then the sign-in), `/_/download` lists every
  file, `/install.sh` is the one-liner's script; the gateway reads the release's `dist/downloads/` at start (spec
  §13.14 Downloads), and serves none when it is missing or refused (`gateway: no downloads (<reason>)` in its
  journal) — nothing to configure; `doctor`'s `downloads` row and `release.sh` check it. Elsewhere:
  `halugraph-cloud gateway --downloads-dir <dir>`, and locally `npm run dev:cloud -- --downloads-dir <dir>` with a
  test-key set (`npm run package -- --out <dir> --signing-key <test key>`) and `HALUGRAPH_UPDATE_KEYS=<its public
  key>` — test keys count only from the sources or with `insecure_dev`, never in a bundled production gateway.

### A release

```sh
npm run build                                                    # dist/build-info.json names the commit
npm run package                                                  # (installers) dist/downloads/: packages, install.sh, unsigned latest.json
npm run sign-release                                             # (installers) YOU, at a terminal: the passphrase → latest.json.sig
rsync -a --delete bin dist deploy templates package.json ornio:halugraph-build/
# on ornio, with the owner's approval (root):
sudo sh ~/halugraph-build/deploy/ornio/release.sh ~/halugraph-build   # image, smoke test, switch, restart, health
sudo halugraph-cloud doctor
```

`release.sh` builds the image, runs the smoke container (stopped by the host after `SMOKE_LIMIT`, 15 minutes, and
the release with it; the CLIs answer, a project is created, *(plugins)* Claude
Code loads the plugin seed, each Playwright browser opens a page, the `chromium` / `firefox` wrappers start), takes
the **editor screenshot** and only then
switches `/opt/halugraph/current`; `--rollback` goes back (it refuses a release that cannot read the configuration or
the ACL, and one that caps the uplink through an IFB while `net_up_mbit` is set: **Network limits and blocked names**
above). Running workspaces
keep the old image until they restart (**Restart workspace** in the UI, or `sudo halugraph-cloud workspaces stop
<login>`). A pin changes only with a release: edit `deploy/workspace/versions.env`, commit, build, release.

*(installers)* **The desktop packages.** In its step 1 `release.sh` refuses a build without `dist/downloads/latest.json`,
`latest.json.sig` and the files they name, and runs the build's own `halugraph-cloud downloads --check
dist/downloads --release <name>` (through `bin/halugraph-cloud.js`, the gateway's reader with the keys built into that
release): a release never goes live with downloads its gateway would drop. It stops with *dist/downloads/ would be
refused: <reason> — run npm run package and npm run sign-release (DEPLOY.md)*. **`--no-downloads`** is the owner's
explicit way past this: `sudo sh ~/halugraph-build/deploy/ornio/release.sh --no-downloads ~/halugraph-build` releases
without `dist/downloads/` (not copied; the landing page shows no downloads, `doctor`'s `downloads` row warns, and
installed copies get a 404 for `/_/dl/latest.json`, which they count as "nothing new", not as a failed check — spec
§14.7 step 2) — every release before the first packaged one (while `RELEASE_KEYS` was empty every check refused), and
a cloud hotfix. The
first release with packages needs the build tools and the signing key of "Dependencies" above, the owner's manual
Windows check of a wip build (spec §14.10), and the owner's Cloudflare step (`/_/dl/*` in the cache rule's
exceptions). **After each release with packages**, submit the Windows installer and `halugraph.exe` to Microsoft's
false-positive form (https://www.microsoft.com/en-us/wdsi/filesubmission, "software developer", free for unsigned
files): every release's files are new to SmartScreen and Defender.
**A rollback** serves the older release's packages to new installs, but installed copies keep their newer
release (its manifest's `seq` is lower). To move desktops back too — rarely right —: `npm run sign-release --
--resign <R> --out <dir>` on the build machine (the owner, at a terminal), then the owner copies `<dir>/latest.json*`
into `/opt/halugraph/releases/<R>/dist/downloads/` before `release.sh --rollback <R>`.

**The editor screenshot** (spec §13.14 The release step): after the smoke test, `release.sh` runs the candidate image
twice more (the 1× and the 2× picture), offline, unprivileged and read-only, with only
`deploy/workspace/og-shot.mjs` mounted (read-only). It opens `examples/sketch-to-app` in the image's own editor and
Chromium, and the PNG comes back on stdout, capped, into the release's `og/` (`editor.png` 1200 × 630, `editor@2x.png`
2400 × 1260, `shot.json`, `source`). It takes a few seconds (the host allows 5 min, then 3 min for the 2× picture,
each with 30 s more to stop: at most 9 min). **A failed shot never stops a release**: the release says so and keeps
the previous release's picture (`og/source` = `previous <name>`), or has none (`none`) when no earlier release has
one; `sudo sh /opt/halugraph/current/deploy/ornio/release.sh --og <release>` takes it again for an installed release
(and restarts only the gateway when that release is current). `doctor` warns until a release holds its own picture.
Locally: `npm run build`, then `node deploy/workspace/og-shot.mjs --out /tmp/og` and
`halugraph-cloud dev --og-dir /tmp/og`. After a release with a new picture, Facebook's Sharing Debugger ("Scrape
again") and LinkedIn's Post Inspector refresh their cards at once; X and Slack refresh by themselves.

**Preview access** (spec §13.7) is on for every project as soon as a release that has it starts; workspaces still on
an older image tell their agents the public preview address (which answers them 401 and says that a project without
`hosted.localPreviewBaseUrl` needs its workspace restarted) until they restart. A rollback to a release from before
it reopens previews to anyone who has a link.

**Rule for every change:** nothing on the host is changed without the host owner's approval of the exact
commands; the runbook marks those blocks.
