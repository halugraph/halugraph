# DEPLOY.md — how halugraph is deployed, and what it depends on

The entry point for deploying halugraph: what it needs, how a release reaches the hosts, and where the details
live. **Keep it current** (AGENTS.md rule): a change that adds or changes a dependency, a pin, a host package, a
config key, a domain, a certificate, a vhost, a unit or a release step updates this file in the same commit.

| what | where the details are |
|---|---|
| the cloud runbook (ornio: every step, the owner's approvals) | [deploy/ornio/README.md](deploy/ornio/README.md) |
| the workspace image and its pins | [deploy/workspace/README.md](deploy/workspace/README.md), [deploy/workspace/versions.env](deploy/workspace/versions.env) |
| the contracts (config keys, vhosts, units, release) | [docs/spec.md](docs/spec.md) §13.9 (configuration, deployment, releases), §13.12 (facts to measure), §13.4 (the image), §13.13 (published sites: keys, vhosts, the owner's DNS, the order of the steps), §13.14 (the public pages and the release's editor screenshot) |
| the release's editor screenshot (link previews, the landing page) | [deploy/workspace/README.md](deploy/workspace/README.md) (`og-shot.mjs`), [deploy/ornio/README.md](deploy/ornio/README.md) step 7 |
| local use for people | [docs/user/getting-started.md](docs/user/getting-started.md) |

## Local mode (one person, one machine)

* **Needs:** Node.js ≥ 22 (`package.json` `engines`), git; python ≥ 3.8 for the agent's command-line client
  (stdlib only); optionally Claude Code (`claude`), Codex (`codex`) or OpenCode (`opencode`, npm `opencode-ai`) for
  the agent. Linux, macOS and Windows (spec §10).
* **Build:** `npm ci && npm run build` → `dist/` (`dist/ui`, `dist/dashboard`, `dist/server/cli.mjs`,
  `dist/server/cloud.mjs`, the PTY packages for six platforms in `dist/server/node_modules/`).
* **Run:** `bin/halugraph.js <project folder>` (Windows: `bin\halugraph.cmd`). Work-in-progress builds for trying
  out are made with `npm run wip` (`wip/<timestamp>/README.md` says how to run each).

## Dependencies

* **Runtime npm packages** (`package.json` `dependencies`, bundled into `dist/` by `npm run build`): express 5,
  ws, chokidar, yaml, mime-types 3 (server; the lookup express already uses, explicit so that published sites get
  the preview's content types, spec §13.13 — no new package); React 19, MUI 9 (+ emotion), dockview-react, @xyflow/react, zustand, CodeMirror 6
  (+ @uiw/react-codemirror, lang-markdown, lang-yaml), xterm.js 6 + addons, react-markdown + remark-gfm (UI).
* **Optional:** `@lydell/node-pty` (terminals; else `node-pty`, else the python helper — spec §11).
* **Agent side, no dependencies:** `templates/project/tools/cmd/halugraph-client` (python stdlib) and the MCP relay
  `halugraph-mcp.mjs` (Node ≥ 18, no packages). They are frozen into every project: the server stays compatible.
* **Tests only:** vitest, Playwright (+ its browsers), `@modelcontextprotocol/client` (a test driver, never at
  runtime), TypeScript, Vite, esbuild.
* Adding a dependency needs a reason in the commit message (AGENTS.md).

## Cloud mode (halugraph.com on ornio)

**Live:** `https://halugraph.com` (password sign-in), previews on `https://<preview-id>.halugraph.com`, through
Cloudflare (proxied, SSL Full (strict)) to ornio.nilware.io. **Built, not yet deployed:** publishing finished builds
to `https://<login>.halugraph.cc/<project>/`, with the user's chosen default project at `https://<login>.halugraph.cc/`
(spec §13.13). The code is in the release; on ornio it waits for the owner's steps (below) and stays off while
`/etc/halugraph/cloud.yaml` has no `publish_domain`.

* **Host (ornio):** Ubuntu 24.04 aarch64, Docker (runtime `runc`), Apache 2.4 (`ssl proxy proxy_http headers`),
  systemd, Node 22 from NodeSource, `e2fsprogs util-linux iptables git` (runbook step 1), `iproute2` (`tc`, `ip`) and
  the kernel modules of the network caps — `sch_htb sch_fq_codel sch_ingress cls_u32 act_mirred ifb` (ornio's kernel
  is 6.8-tegra: the runbook's preflight checks each with `modprobe -n`, `doctor` as `net-modules`). halugraph's units:
  `halugraph-gateway.socket` / `.service` (user `halugraph`), `halugraph-wsd.service` (root), `halugraph-workspaces.service`,
  `halugraph-ws.slice`; password mode adds the drop-ins in `deploy/ornio/auth-password/`.
* **Cloudflare (the owner):** DNS `halugraph.com` and the preview names proxied to ornio; a Cloudflare Origin CA
  certificate per vhost in `/etc/halugraph/tls/`; the origin check is either Authenticated Origin Pulls
  (`apache/halugraph.conf`) or Cloudflare's address ranges (`apache/halugraph-cf-ranges.conf`, the one ornio runs).
  **No Cloudflare rule may cache a preview host** (no "Cache Everything", no Edge TTL that overrides the origin):
  previews open only for their owner, which rests on their `Cache-Control: private, no-store` — Cloudflare's cache key
  ignores cookies (spec §13.7 Preview access; runbook step 8, and step 10's checklist tests it).
  The **cache rule** bypasses the cache for everything except `halugraph.com/_/ui/*`, `/_/dash/*` and `/_/og/*` (the
  editor screenshot: its URL names its content, so caching it is always safe). **Off:** the features that rewrite
  HTML (Rocket Loader, Email Obfuscation, Server-Side Excludes, Early Hints, Speed Brain, Always Online), Bot Fight
  Mode (it also challenges link-preview bots), and every feature that injects a script into the landing page — Web
  Analytics' automatic setup (the RUM beacon), Zaraz, JavaScript detections; `doctor`'s `e2e-public` fails when one of
  those is on. Cloudflare's managed robots.txt and AI-crawler settings are the owner's choice in both zones (`doctor`
  evaluates the robots.txt it gets; spec §13.14): the preview hosts answer `Disallow: /` and `Disallow: /*`, which is
  longer than the managed `Allow: /` and wins, so previews stay closed to crawlers also where they share the public
  host's zone (ornio: `*.halugraph.com`; `doctor`'s `e2e-preview` checks it).
* **Configuration:** `/etc/halugraph/cloud.yaml` (spec §13.9), `/etc/halugraph/acl.yaml` (the password file:
  `sudo halugraph-cloud acl passwd <login>`), credentials per runbook step 4.
* **Network limits and blocked names** (spec §13.4; runbook "Network limits and blocked names on a running install",
  root blocks need the owner's approval; **release first**, a release from before these keys refuses them):
  * `limits.net_down_mbit` / `net_up_mbit` — each workspace's bandwidth to / from it in Mbit/s (ornio: **100** down and no uplink cap — its Tegra kernel has no IFB, the uplink cap's
    device; its line is 1000 / 500; unset = no cap; `limits_max` 1000 / 500; ACL overrides `net_down_mbit` / `net_up_mbit` per
    user). wsd shapes the workspace's bridge `hlg<n>` with `tc` (HTB + fq_codel; the uplink through an IFB device
    `hlgup<n>`); the host ↔ workspace traffic (editor, previews, downloads, publishing — so also what previews and
    published sites serve) is not counted, jobs on `hlgjobs` are not capped, and there is no cap across workspaces. A
    changed limit applies at a workspace's next start; with a cap in cloud.yaml wsd refuses a start without it (restart
    the gateway after changing the caps). **Before setting a cap**, `sudo halugraph-cloud doctor`'s `probe:net-limits`
    must pass (wsd's tc tree on the probe's bridge, read back by wsd's parser — never captured on ornio yet). Check:
    `sudo tc -s qdisc show dev hlg<n>` / `hlgup<n>`, `doctor`'s `net-limits`. Never `ip link del hlgup<n>` under a
    running workspace (its uplink would be dropped entirely).
  * `firewall.extra_blocked_hosts` — DNS names no workspace may reach (ornio: `fg.nilware.io`, a dynamic address, and
    `tkd.nilware.io`, the home's public address, which also stays in `extra_blocked`). wsd looks them up every 60 s
    through the host's resolver and `docker.dns` and drops their current addresses (`iptables -S HLG-HOSTS`, jumped to
    first in `HLG-FWD`, so established connections are cut too); a failing lookup keeps the last ones (state in
    `/var/lib/halugraph-store/wsd-blocked-hosts.json`), a moved address stays 10 min, `docker.dns` and private
    addresses are never blocked, at most 8 per name. A hanging resolver delays wsd's start by 2 s at most. Check:
    `doctor`'s `blocked-hosts`.
  * Rollback to a release without them: remove the keys from `cloud.yaml` and `acl.yaml` first.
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
    `tls-publish`, `aop-publish`, `e2e-publish-apex`, `e2e-publish-site`, `sites-dir`).
  * **Rollback** to a release without publishing: remove `publish_domain` and `publishing` from `cloud.yaml`, and
    every `publish:` line from `acl.yaml` (an older gateway denies every login over that key), first;
    `release.sh --rollback` runs the target release's `doctor --no-probe --json` on the installed configuration and
    refuses to switch when its `config` or `acl` check fails. `sites/` stays as it is.
  * **Operating:** `halugraph-cloud sites list | unpublish <login> (<slug> | --project <id> | --all) [--purge] |
    block <login> --reason … | unblock <login> | rebuild-index [--apply]`; the admin page's **Published sites** card
    (unpublish with a reason: quarantined 30 days; block / unblock). **Emergency takedown** without touching the disk:
    a Cloudflare WAF custom rule blocking `<login>.halugraph.cc`, or `a2dissite halugraph-publish && systemctl reload
    apache2` for every site at once.
* **The workspace image** `halugraph-workspace:<version>-<sha7>`, built on the host from `deploy/workspace/Dockerfile`
  with the pins of `versions.env`: Ubuntu 24.04 by digest, Node 22.23.3 (sha256-checked), Claude Code 2.1.287,
  Codex 0.160.0, OpenCode 1.18.34 (npm `opencode-ai`, a version of `OPENCODE_CHECKED_VERSIONS`: a newer one needs a
  passing opt-in run first; its update check off, `OPENCODE_DISABLE_AUTOUPDATE=1`), Playwright 1.63.0 with
  Chromium, Firefox and WebKit (`chromium` and `firefox` on the PATH: wrappers of Playwright's own browsers, resolved
  at build time, Chromium with `--no-sandbox`); git, python3, build-essential, ripgrep.
* **Public pages** (spec §13.14): `https://halugraph.com/` signed out is an indexable landing page with link-preview
  tags and a picture of the editor; `/robots.txt`, `/sitemap.xml` and the icons are public; every other answer of the
  public host carries `X-Robots-Tag: noindex, nofollow`, and every preview host answers `/robots.txt` with
  `Disallow: /`. The picture is `<release>/og/editor.png` (+ `editor@2x.png` for high-density screens), served at
  `/_/og/editor-<16 hex of its SHA-256>.png`: each release takes it itself (below), so link previews follow the editor
  as it evolves. Nothing to configure; the gateway reads the release's `og/` at start.

### A release

```sh
npm run build                                                    # dist/build-info.json names the commit
rsync -a --delete bin dist deploy templates package.json ornio:halugraph-build/
# on ornio, with the owner's approval (root):
sudo sh ~/halugraph-build/deploy/ornio/release.sh ~/halugraph-build   # image, smoke test, switch, restart, health
sudo halugraph-cloud doctor
```

`release.sh` builds the image, runs the smoke container (the CLIs answer, a project is created, each Playwright
browser opens a page, the `chromium` / `firefox` wrappers start), takes the **editor screenshot** and only then
switches `/opt/halugraph/current`; `--rollback` goes back. Running workspaces
keep the old image until they restart (**Restart workspace** in the UI, or `sudo halugraph-cloud workspaces stop
<login>`). A pin changes only with a release: edit `deploy/workspace/versions.env`, commit, build, release.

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
