# halugraph on ornio — operator runbook

How halugraph's cloud mode (spec §13) is installed and run on **ornio** (`ornio.nilware.io`: Ubuntu 24.04 aarch64,
Jetson kernel 6.8-tegra, Docker, Apache with other vhosts on 80/443), reached as `https://halugraph.com` through
Cloudflare, previews on `https://<id>.halugraph-preview.com`.

**Nothing is run on the host without its owner's approval of those exact commands.** Every block below that
needs root (or changes anything) is marked **Needs the host owner's approval.** Send the owner the block, run it
only after a yes, and paste the output back. The preflight is read-only. The owner also creates the GitHub App,
the DNS records, the Origin CA certificates and the Authenticated Origin Pulls certificate (steps 2 and 8).

| file | installed as | what |
|---|---|---|
| `cloud.yaml` | `/etc/halugraph/cloud.yaml` (root:halugraph 0640) | the configuration — exactly the block of spec §13.9; `app_id`, `app_slug` and `client_id` are filled in at install |
| `acl.yaml` | `/etc/halugraph/acl.yaml` (root:halugraph 0640) | who may sign in — the example of spec §13.3; replace with the real users |
| `acl-password.yaml` | not installed | the password file of the demo setup (`auth: password`) as the example of spec §13.3 "Password sign-in" shows it — what `halugraph-cloud acl passwd` writes into `/etc/halugraph/acl.yaml` ("Demo setup without GitHub" below); its hashes are placeholders, which make a file invalid |
| `auth-password/halugraph-gateway.service.d/auth-password.conf` | `/etc/systemd/system/halugraph-gateway.service.d/` (`auth: password` only) | drop-in: the gateway loads the session key only (no `github-client-secret`) |
| `auth-password/halugraph-wsd.service.d/auth-password.conf` | `/etc/systemd/system/halugraph-wsd.service.d/` (`auth: password` only) | drop-in: wsd loads no credential (no `github-app-key`) |
| `apache/halugraph.conf` | `/etc/apache2/sites-available/halugraph.conf` | the vhost of `halugraph.com` — exactly the block of spec §13.9 |
| `apache/halugraph-cf-ranges.conf` | `/etc/apache2/sites-available/halugraph.conf` instead of `halugraph.conf` (a demo) | the same vhost with Cloudflare's published address ranges as the origin check instead of Authenticated Origin Pulls, and previews on `*.halugraph.com` in the same vhost (`preview_same_site: true`): one Origin CA certificate for `halugraph.com, *.halugraph.com`; step 9 "A demo without Authenticated Origin Pulls" |
| `apache/halugraph-preview.conf` | `/etc/apache2/sites-available/halugraph-preview.conf` | the preview vhost: the same with `preview.halugraph-preview.com`, `*.halugraph-preview.com` and its own certificate |
| `systemd/halugraph-gateway.socket` | `/etc/systemd/system/` | `/run/halugraph/gateway.sock` (halugraph:www-data 0660): Apache → gateway |
| `systemd/halugraph-gateway.service` | `/etc/systemd/system/` | the gateway: user `halugraph` (not in the docker group), hardened, credentials `github-client-secret`, `session-key` (step 4) |
| `systemd/halugraph-wsd.service` | `/etc/systemd/system/` | wsd: root, no network listener, credential `github-app-key` (step 4), no mount-namespace options; its sockets `/run/halugraph-wsd/wsd.sock` (the gateway's) and `/run/halugraph-wsd/admin.sock` (root 0600: `users retire`, `volume …`, `doctor`) |
| `systemd/halugraph-workspaces.service` | `/etc/systemd/system/` | at shutdown stops every workspace before wsd and Docker |
| `systemd/halugraph-ws.slice` | `/etc/systemd/system/` | the cgroup of every workspace and job: `MemoryMax=22G`, `MemoryHigh=20G`, `CPUQuota=1000%`, `TasksMax=16384`, `IOWeight=50` |
| `release.sh` | run from the copied build | installs a release: checks the pins, asks wsd whether volume maintenance runs (refuses while it does; `--force`), copy, image build (every pin of `deploy/workspace/versions.env` as a `--build-arg`), smoke container, switch, restart, health check; `--rollback` |

`scripts/deploy-blocks.test.ts` (in the repository) checks that `cloud.yaml`, `acl.yaml`, `acl-password.yaml` and the
Apache vhost equal the spec's blocks, the units carry the spec's values, the password-mode drop-ins leave no GitHub
credential to load (opt-in `HALUGRAPH_TEST_SYSTEMD_USER=1`: also under a real systemd), every root block here is
marked, and `release.sh` works against stubs.

**A demo without GitHub?** Sign-in with passwords (`auth: password`) needs no GitHub App, no GitHub account and no
GitHub credential: follow the steps below with the changes of "Demo setup without GitHub (`auth: password`)" at the
end.

Conventions: the build is copied to `~/halugraph-build` on the host (step 5); every other path is the spec's
(§13.9 "Files on the host").

---

## 0. Preflight (read-only)

Answers the questions of spec §13.12 before anything is installed. Record the answers in §13.12's table.

As your own user (nothing needs root, nothing changes):

```sh
uname -a; cat /etc/os-release | head -4; nproc; free -g
df -h / /var/lib /srv /opt
findmnt -no SOURCE,FSTYPE,OPTIONS /
id; getent group docker
cat /etc/subuid /etc/subgid
getent passwd | awk -F: '$3 >= 2000000 && $3 < 3000000 { print }'      # must print nothing (uid range, spec §13.4)
getent passwd halugraph || echo 'no user halugraph yet'
command -v node && node --version                                      # /usr/bin/node must be Node >= 22
git --version; e2fsck -V 2>&1 | head -1; losetup --version; iptables --version
apache2 -v; apache2ctl -M 2>/dev/null | grep -E 'ssl|proxy|headers'
ls /etc/apache2/sites-enabled/
cat /sys/fs/cgroup/cgroup.controllers                                  # needs memory pids cpu io
systemctl is-active docker apache2
systemctl --type=service --state=running --no-pager | grep -E 'docker|containerd|apache|nvidia'
ip -4 -br addr; ip -4 route
curl -fsS https://api.ipify.org; echo                                  # the public address: behind NAT when it is not on an interface
ss -ltn | sort -u
```

As root, still read-only. **Needs the host owner's approval.**

```sh
sudo docker version --format 'server {{.Server.Version}} api {{.Server.APIVersion}}'
sudo docker info --format 'CgroupVersion={{.CgroupVersion}} CgroupDriver={{.CgroupDriver}} MemoryLimit={{.MemoryLimit}} SwapLimit={{.SwapLimit}} PidsLimit={{.PidsLimit}} CPUCfsQuota={{.CPUCfsQuota}} DefaultRuntime={{.DefaultRuntime}} LiveRestore={{.LiveRestoreEnabled}}'
sudo docker info --format '{{json .Runtimes}} {{json .SecurityOptions}}'
sudo docker ps --format '{{.Names}}  {{.Image}}  {{.Status}}'
sudo docker network ls
sudo cat /etc/docker/daemon.json
sudo runc --version
sudo aa-status --enabled && echo 'AppArmor enabled'
sudo iptables -S DOCKER-USER
sudo ip6tables -S FORWARD
sudo apache2ctl -S
sudo losetup -l
```

Expected (spec §13.4): Engine ≥ 25 (API ≥ 1.44); runc ≥ 1.2.8, 1.3.3 or 1.4; `CgroupVersion=2`, `CgroupDriver=systemd`,
MemoryLimit / SwapLimit / PidsLimit / CPUCfsQuota all `true` (otherwise limits are silently ignored — stop here);
AppArmor enabled; `runc` in the runtimes (on Jetson the default is often `nvidia` — halugraph always names `runc`);
nothing in `/etc/passwd` or `/etc/subuid` between 2000000 and 2999999; Apache 2.4.58 with ssl, proxy, proxy_http,
headers available. Write down the other containers (a `live-restore` change affects them) and whether the host is
behind NAT (then its public address goes into `firewall.extra_blocked`).

---

## 1. Packages and the `halugraph` system user

**Needs the host owner's approval.** Node 22 from NodeSource (signed repository; Ubuntu's own `nodejs` is too
old), the tools wsd runs, and the system user. `halugraph` is **not** added to the `docker` group.

```sh
sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg e2fsprogs util-linux iptables git
sudo install -d -m 0755 /etc/apt/keyrings
curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | sudo gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg
echo 'deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main' | sudo tee /etc/apt/sources.list.d/nodesource.list
sudo apt-get update
sudo apt-get install -y nodejs
sudo useradd --system --user-group --home-dir /var/lib/halugraph --no-create-home --shell /usr/sbin/nologin halugraph
id halugraph
```

`id halugraph` must not list `docker`.

---

## 2. The GitHub App (the owner, on github.com)

One App does login and push (spec §13.3). On <https://github.com/settings/apps/new>:

| setting | value |
|---|---|
| GitHub App name | `halugraph` (its URL slug becomes `app_slug`) |
| Homepage URL | `https://halugraph.com` |
| Callback URL | `https://halugraph.com/_/auth/callback` — exactly one |
| Expire user authorization tokens | **on** |
| Request user authorization (OAuth) during installation | **off** |
| Enable Device Flow | **off** |
| Webhook → Active | **off** |
| Repository permissions | **Contents: Read and write**, Metadata: Read-only; nothing else |
| Organization / account permissions | none |
| Where can this GitHub App be installed? | **Any account** |

After "Create GitHub App": note the **App ID** (`app_id`), the **Client ID** (`client_id`, `Iv23…`) and the slug
from the App's URL (`app_slug`). Then "Generate a new client secret" (copy it once — it is the
`github-client-secret` credential) and "Generate a private key" (a `.pem` download — the `github-app-key`
credential). Rotation later: create the new secret / key first, install it (step 4), restart the unit, then
delete the old one on GitHub.

---

## 3. Folders

**Needs the host owner's approval.** Owners and modes of spec §13.9.

```sh
sudo install -d -m 0755 -o root -g root /etc/halugraph
sudo install -d -m 0700 -o root -g root /etc/halugraph/credentials /etc/halugraph/tls
sudo install -d -m 0700 -o halugraph -g halugraph /var/lib/halugraph
sudo install -d -m 0700 -o halugraph -g halugraph /var/lib/halugraph/gateway /var/lib/halugraph/users /var/lib/halugraph/ui
sudo install -d -m 0700 -o root -g root /var/lib/halugraph-store /var/lib/halugraph-store/images /var/lib/halugraph-store/retired
sudo install -d -m 0700 -o root -g root /srv/halugraph /srv/halugraph/mnt
sudo install -d -m 0755 -o root -g root /opt/halugraph /opt/halugraph/releases
```

`/srv/halugraph` and its `mnt/` are `0700`: every user's volume is mounted there, and a volume's root is `0755`
(mkfs), so a traversable folder would let any host account (`www-data`, the other vhosts' code, service users)
read the users' homes. dockerd and runc bind-mount them as root. (An older install made them traversable: wsd
narrows `mnt/` at its next start; `doctor` fails until both are `0700`.)

**updatedb.** A nightly `updatedb` (plocate / mlocate) runs as root and would walk every mounted volume (spec §13,
invariant 1: no privileged process walks a user's files) and index their names. Add `/srv/halugraph/mnt` to
`PRUNEPATHS` (no `/etc/updatedb.conf`: no locate is installed, nothing to do).
**Needs the host owner's approval.**

```sh
test -f /etc/updatedb.conf && grep -n '^PRUNEPATHS' /etc/updatedb.conf
sudoedit /etc/updatedb.conf                   # PRUNEPATHS="… /srv/halugraph/mnt"
grep '^PRUNEPATHS' /etc/updatedb.conf | grep -q '/srv/halugraph/mnt' && echo 'updatedb skips the volumes'
```

---

## 4. Credentials

**Needs the host owner's approval.** Secrets are systemd credentials (`LoadCredential=`), never in `cloud.yaml`,
never in an environment variable, never logged. The client secret is pasted on stdin (type it, then Enter and
Ctrl+D); the session key is 32 random bytes; the App key is the downloaded PEM, deleted afterwards.

```sh
sudo sh -c 'umask 077; cat > /etc/halugraph/credentials/github-client-secret'
sudo sh -c 'umask 077; head -c 32 /dev/urandom > /etc/halugraph/credentials/session-key'
sudo install -m 0400 -o root -g root ~/Downloads/halugraph.*.private-key.pem /etc/halugraph/credentials/github-app-key
shred -u ~/Downloads/halugraph.*.private-key.pem
sudo chmod 0400 /etc/halugraph/credentials/github-client-secret /etc/halugraph/credentials/session-key
sudo ls -l /etc/halugraph/credentials
```

Which unit loads which credential (step 6 installs the units; `systemctl cat <unit>` shows the lines):

| unit | its `LoadCredential=` lines |
|---|---|
| `halugraph-gateway.service` | `LoadCredential=github-client-secret:/etc/halugraph/credentials/github-client-secret` |
| `halugraph-gateway.service` | `LoadCredential=session-key:/etc/halugraph/credentials/session-key` |
| `halugraph-wsd.service` | `LoadCredential=github-app-key:/etc/halugraph/credentials/github-app-key` — the App key signs the installation tokens of push / pull jobs; only wsd (root) has it |

The session key also keys the audit chain (spec §13.10): replacing it starts a new chain (`audit verify` reports
the break at the replacement).

---

## 5. The build

On the development machine (no root): build and copy `bin dist deploy templates package.json` to the host.

```sh
npm ci && npm run build
cat dist/build-info.json                      # the release name is <version>-<commit>
rsync -a --delete bin dist deploy templates package.json ornio.nilware.io:halugraph-build/
```

The workspace image is built from `deploy/workspace/Dockerfile` on the host by `release.sh` (step 7) — natively
for arm64, never pulled from a registry.

---

## 6. Configuration, units and the `halugraph-cloud` command

**Needs the host owner's approval.** Install the configuration (then fill in `app_id`, `app_slug`, `client_id`
from step 2 and the real users), the units (enabled, not started yet), and a
`halugraph-cloud` command for the operator.

`project_templates` lists what **New project → Template** offers besides the Empty project (spec §13.8 New project
from a template). The shipped entry is **haluworld**, halugraph's public showcase
(`https://github.com/halugraph/haluworld.git`); delete its three lines to offer only the Empty project. A `repo`
that still holds a placeholder (`<…>`) keeps the gateway from starting (`"project_templates[0].repo" … still holds
a placeholder`; `halugraph-cloud doctor` says the same). List only repositories you trust: a project from a template is a copy of whatever the
repository holds when a user clicks Create. The workspaces fetch a template themselves (https only, through their
firewall), so the template's host must be reachable from them like GitHub is.

```sh
sudo install -m 0640 -o root -g halugraph ~/halugraph-build/deploy/ornio/cloud.yaml /etc/halugraph/cloud.yaml
sudo install -m 0640 -o root -g halugraph ~/halugraph-build/deploy/ornio/acl.yaml /etc/halugraph/acl.yaml
sudoedit /etc/halugraph/cloud.yaml
sudoedit /etc/halugraph/acl.yaml
sudo install -m 0644 -o root -g root ~/halugraph-build/deploy/ornio/systemd/halugraph-ws.slice ~/halugraph-build/deploy/ornio/systemd/halugraph-gateway.socket ~/halugraph-build/deploy/ornio/systemd/halugraph-gateway.service ~/halugraph-build/deploy/ornio/systemd/halugraph-wsd.service ~/halugraph-build/deploy/ornio/systemd/halugraph-workspaces.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable halugraph-gateway.socket halugraph-gateway.service halugraph-wsd.service halugraph-workspaces.service
sudo ln -sfn /opt/halugraph/current/bin/halugraph-cloud.js /usr/local/bin/halugraph-cloud
```

The admin's numeric GitHub id for `acl.yaml` (no login needed): `curl -fsS https://api.github.com/users/<login>`
(the `"id"` field). When the host is behind NAT, put its public address into `firewall.extra_blocked` in
`cloud.yaml`.

**Docker `live-restore`** (recommended: a dockerd upgrade then does not stop every workspace; spec §13.4). It
changes how dockerd treats **every** container on the host, so check the other containers from the preflight
first. **Needs the host owner's approval.** Add `"live-restore": true` to the existing JSON object (create
`{ "live-restore": true }` when the file does not exist), validate, and reload (no restart; containers keep
running):

```sh
sudoedit /etc/docker/daemon.json
sudo dockerd --validate --config-file /etc/docker/daemon.json
sudo systemctl reload docker
sudo docker info --format 'LiveRestore={{.LiveRestoreEnabled}}'
```

---

## 7. The first release (and every later one)

**The pins of the workspace image (once).** `deploy/workspace/versions.env` pins every version that goes into
`halugraph-workspace` (the Ubuntu digest, Node and its checksums, Claude Code, Codex). In the repository they are
`UNSET` until this first deployment; the image build and `release.sh` refuse an `UNSET` pin. Look each one up on
the host, as the file's header says, and write it into the copied build's
`~/halugraph-build/deploy/workspace/versions.env`.

The Ubuntu digest needs Docker. **Needs the host owner's approval.** (`docker pull` downloads the public
`ubuntu:24.04` image; nothing else changes.)

```sh
sudo docker pull ubuntu:24.04
sudo docker image inspect --format '{{index .RepoDigests 0}}' ubuntu:24.04     # ubuntu@sha256:… → UBUNTU_DIGEST=sha256:…
```

The rest as your own user (read-only lookups in a temp folder, then the edit):

```sh
cd "$(mktemp -d)"
curl -fsS https://nodejs.org/dist/index.json | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>console.log(JSON.parse(s).find((r)=>r.version.startsWith("v22.")).version.slice(1)))'
                                                                    # → NODE_VERSION (the newest 22.x), e.g. 22.20.0
V=22.20.0                                                           # the NODE_VERSION just printed
curl -fsSO "https://nodejs.org/dist/v$V/SHASUMS256.txt" -O "https://nodejs.org/dist/v$V/SHASUMS256.txt.sig"
curl -fsSLo nodejs-keyring.kbx https://github.com/nodejs/release-keys/raw/HEAD/gpg-only-active-keys/pubring.kbx
gpgv --keyring ./nodejs-keyring.kbx SHASUMS256.txt.sig SHASUMS256.txt                # must say "Good signature"
grep " node-v$V-linux-arm64.tar.xz\$" SHASUMS256.txt                # → NODE_SHA256_ARM64 (the first column)
grep " node-v$V-linux-x64.tar.xz\$" SHASUMS256.txt                  # → NODE_SHA256_X64
npm view @anthropic-ai/claude-code version                          # → CLAUDE_CODE_VERSION
npm view @openai/codex version                                      # → CODEX_VERSION
npm view @playwright/test version                                   # → PLAYWRIGHT_VERSION
npx --yes playwright@1.63.0 install --dry-run chromium firefox webkit   # that version: its browsers exist for this host (aarch64)
nano ~/halugraph-build/deploy/workspace/versions.env                # replace every UNSET: UBUNTU_DIGEST, NODE_VERSION, NODE_SHA256_ARM64, NODE_SHA256_X64, CLAUDE_CODE_VERSION, CODEX_VERSION, PLAYWRIGHT_VERSION
grep -n UNSET ~/halugraph-build/deploy/workspace/versions.env       # must print nothing
```

Then put the same values into the repository's `deploy/workspace/versions.env` and commit them: step 5's
`rsync --delete` copies the repository's file, so the next build would bring `UNSET` back. From then on a pin
changes only with a release (edit the file, commit, build, release); `release.sh` passes every pin to the image
build as a `--build-arg`, and the Dockerfile checks each against its copy of the file.

**The release.** **Needs the host owner's approval.** `release.sh` checks the build and the pins, copies it to
`/opt/halugraph/releases/<version>-<sha7>/`, builds the workspace image natively (the first time 5–10 minutes),
runs a smoke container (the CLIs answer, a project is created, Playwright's Chromium, Firefox and WebKit each open a
page), only then names it `halugraph-workspace:<version>-<sha7>`, switches
`/opt/halugraph/current`, (re)starts wsd and the gateway and checks that `/_/health` reports the release name.
The release name `<version>-<sha7>` is the version everything runs under: the image wsd starts, the workspace
containers' label (an older one is "outdated"), `data_dir/ui/<version>-<sha7>/` (never rewritten). Nothing is
deleted.

```sh
sudo sh ~/halugraph-build/deploy/ornio/release.sh ~/halugraph-build
sudo systemctl start halugraph-workspaces.service
```

Later releases are the same first line. Running workspaces keep their image until their next start (the UI offers
"Restart workspace"); `halugraph-cloud workspaces stop --outdated --grace 10m` moves them after a banner.

**The editor screenshot** (spec §13.14). Right after the smoke container, before the image gets its name, `release.sh`
takes the picture halugraph.com shows on its landing page and in link previews: two more containers of the candidate
image (the smoke container's restrictions plus `--init`, `--shm-size 256m` and the release's
`deploy/workspace/og-shot.mjs` mounted read-only; nothing on the host is writable from inside, and the host ends each
after 300 s / 180 s) open `examples/sketch-to-app` in the dark editor and print a 1200 × 630 and a 2400 × 1260 PNG on
stdout. They become the release's `og/editor.png` and `og/editor@2x.png`, with `og/shot.json` (what was shot: the
nodes, the zoom, the fonts actually used) and `og/source` (`shot`). The release prints:

```text
release: og: taking the editor screenshot (up to 9 min)
release: og: <the last 20 lines of each container's log, made printable>
release: og: editor screenshot taken (<bytes> bytes)
```

A failed or invalid shot never stops the release. It keeps the previous release's picture (`og/source` = `previous
<the release that took it>`) or goes without one (`none`), and says so:

```text
release: og: warning: no 2× picture — the landing page uses the 1200 × 630 one
release: og: warning: the picture is <bytes> bytes; WhatsApp shows no picture above about 300 KB
release: warning: the editor screenshot failed — link previews keep the picture of <name>
release: warning: the editor screenshot failed and no earlier release has one — link previews have no picture until a shot succeeds (release.sh --og <name>)
release: warning: the editor screenshot failed and the picture of <previous> could not be copied — link previews have no picture until a shot succeeds (release.sh --og <name>)
```

`doctor` warns until a release's own shot succeeds (`og-file`). To take the picture of an installed release again —
its own image and script; when it is the current release only the gateway restarts, otherwise nothing; a failure
changes nothing and exits 1. **Needs the host owner's approval.**

```sh
sudo sh /opt/halugraph/current/deploy/ornio/release.sh --og <version>-<sha7>
```

Look at the first release's picture (the landing page, or `/opt/halugraph/current/og/editor.png`): its font is
whatever the image has, named in `og/shot.json` (spec §13.12). The picture's URL names its content
(`/_/og/editor-<16 hex>.png`), so a new picture reaches link-preview caches when they read the page again. X and Slack
do that by themselves; after a release with a new picture you may refresh the others by hand (optional): Facebook's
Sharing Debugger ("Scrape again", https://developers.facebook.com/tools/debug/) and LinkedIn's Post Inspector
(https://www.linkedin.com/post-inspector/), each on `https://halugraph.com/`.

**Previews are private** (spec §13.7 Preview access): the gateway turns preview access on at once, for every project,
when a release that has it starts. Workspaces still on an older image tell their agents the public preview address,
which now answers an agent 401 (the page names the workspace-local address, `hosted.localPreviewBaseUrl`); they learn
the local address when they restart — the users' own **Restart workspace**, or, **with the host owner's approval**,
`sudo halugraph-cloud workspaces stop --outdated --grace 10m`.

**Volume maintenance and restarts.** A `volume check --repair` or `volume shrink` runs inside wsd, and a `resize2fs`
cut short corrupts the user's only copy of their data. So a stop of wsd (a release, `systemctl restart`,
`systemctl stop`) waits for it: systemd sends SIGTERM to wsd only (`KillMode=mixed`), wsd stops serving, says in the
journal what it waits for, and exits when the work is done — at most `TimeoutStopSec=6h`, after which systemd kills
what is left. While it waits, its admin socket still answers `ping` (the maintenance under way and `stopping: true`)
and refuses everything else. `release.sh` asks wsd first (before it copies anything, and again right before the
switch) and refuses while maintenance runs, naming it — also while wsd is stopping on its own (after a crash) and
waits for it, and when wsd does not answer while systemd says it is anything but `inactive` or `failed` (stopping,
starting, hung). Run it again when that is over, or pass `--force` to restart anyway (the restart then waits for the
work). A refusal at the switch leaves the new release installed: `release.sh --rollback <its name>` switches to it
later.

**A reboot or poweroff does not wait 6 hours.** systemd's `reboot.target` and `poweroff.target` force the shutdown
after 30 minutes (`JobTimeoutSec=30min`, `JobTimeoutAction=reboot-force` / `poweroff-force`) and then kill every
process left, `resize2fs` included. So do not reboot or power off while wsd's `ping` lists maintenance:
`sudo halugraph-cloud doctor` warns while it does (its "volume maintenance" finding, right after the firewall check,
asks `ping` on admin.sock and lists each row as `#<seq> <verb> since <time>` — "waiting for its lock" when it has not
started — with "do not reboot or power off the host now"; it warns too while wsd is stopping), and
`journalctl -u halugraph-wsd` shows a stop that waits. Cutting a repair short (`sudo systemctl kill halugraph-wsd`, or a forced shutdown) is the
operator's call — an interrupted shrink leaves the volume for `volume check <login> --repair`.

**Rollback** (the previous release and its image are still there). **Needs the host owner's approval.** Rolling
back to a release from before preview access reopens previews to anyone who has a link (capability URLs again) until
the next release.

```sh
ls /opt/halugraph/releases
sudo sh /opt/halugraph/current/deploy/ornio/release.sh --rollback <version>-<sha7>
```

Each release keeps its own `og/`: after a rollback the gateway serves that release's picture (its URL comes back as
it was).

---

## 8. Cloudflare, DNS and certificates (the owner, in the Cloudflare dashboard)

Both zones (`halugraph.com` and `halugraph-preview.com`, spec §13.7, §13.9):

* **DNS** (proxied, orange cloud): `halugraph.com` A (and AAAA if the host has IPv6) → ornio's public address;
  `www` CNAME → `halugraph.com`; in the preview zone a wildcard `*` A → the same address (Universal SSL covers one
  level, which is all previews use).
* **SSL/TLS**: encryption mode **Full (strict)**; Edge Certificates → Minimum TLS **1.2**, **Always Use HTTPS** on.
* **Origin CA certificates** (SSL/TLS → Origin Server → Create certificate): one for `halugraph.com,
  www.halugraph.com`, one for `halugraph-preview.com, *.halugraph-preview.com`; save each PEM and key for step 9.
* **Authenticated Origin Pulls with an uploaded certificate** (zone level, both zones) — never Cloudflare's shared
  certificate, which any Cloudflare customer can present. On a trusted machine (not the host), make the origin-pull
  CA and a client certificate:

  ```sh
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 3650 -subj '/CN=halugraph origin-pull CA' -keyout aop-ca.key -out aop-ca.pem
  openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -subj '/CN=cloudflare origin pull for halugraph' -keyout aop-client.key -out aop-client.csr
  openssl x509 -req -in aop-client.csr -CA aop-ca.pem -CAkey aop-ca.key -CAcreateserial -days 825 -out aop-client.pem
  ```

  Upload `aop-client.pem` + `aop-client.key` to each zone (`POST /zones/<zone id>/origin_tls_client_auth` with
  `{"certificate": …, "private_key": …}`) and enable it (`PUT /zones/<zone id>/origin_tls_client_auth/settings`
  `{"enabled": true}`), then turn on SSL/TLS → Origin Server → Authenticated Origin Pulls. Only `aop-ca.pem` goes to
  the host; keep `aop-ca.key` offline. Apache's `SSLVerifyClient require` + `SSLVerifyDepth 1` then refuse every
  TLS connection that is not Cloudflare's, so `CF-Connecting-IP` can be trusted.
* **Network**: WebSockets **on**.
* **Off** (they rewrite HTML or break the CSP):
  Rocket Loader, Email Obfuscation, Server-Side Excludes, Early Hints, Speed Brain, Always Online, Bot Fight Mode (it
  also challenges the link-preview bots), and the features that inject scripts into pages: Web Analytics' automatic
  setup (the RUM beacon), Zaraz and JavaScript detections. `doctor`'s `e2e-public` notices any of them in the landing
  page (spec §13.14).
* **Cache Rules**: one rule "bypass cache" in `halugraph.com` for
  `not (http.host eq "halugraph.com" and (starts_with(http.request.uri.path, "/_/ui/") or starts_with(http.request.uri.path, "/_/dash/") or starts_with(http.request.uri.path, "/_/og/")))`,
  and one in the preview zone for everything (`true`). The gateway marks only `/_/ui/…`, `/_/dash/…` and the editor
  screenshot `/_/og/…` cacheable; `/_/og/` URLs name their content, so caching them is always safe (`doctor`'s `e2e-og`
  warns when the second fetch is not a `HIT`).
* **robots.txt and AI crawlers**: Cloudflare's managed robots.txt and its AI-crawler settings are the owner's choice
  in both zones (also when previews are `*.halugraph.com`, as on ornio's cf-ranges demo). Cloudflare puts its groups
  in front of halugraph's, which does not change what the file means: on `halugraph.com` for the landing page, the
  picture and `/_/` (`doctor` evaluates the file and names the extra lines); on a preview host the gateway's
  `Disallow: /*` is longer than Cloudflare's `Allow: /`, so every preview stays closed to crawlers (`doctor`'s
  `e2e-preview` checks it).
* **No rule that caches may match a preview host** — no "Cache Everything", no Edge Cache TTL that overrides the
  origin, no Page Rule or Cache Rule that caches `*.halugraph-preview.com` (or `*.halugraph.com` with previews on the
  main domain). A preview opens only for its owner (spec §13.7 Preview access); that rests on its
  `Cache-Control: private, no-store`, and Cloudflare's cache key ignores cookies, so a cached preview would reach
  anyone. The bypass rules above are the right ones (with previews on `*.halugraph.com`, the first one already bypasses
  them: their host is not `halugraph.com`). Step 10 checks it.
* Limits that shape halugraph: the free plan's 100 MB request body (`max_attachment_mb` ≤ 95) and 100 s response
  time (the gateway answers within 95 s).

---

## 9. Apache

**Needs the host owner's approval.** The two vhosts (spec §13.9), with the Origin CA certificates and the
origin-pull CA from step 8 in `/etc/halugraph/tls/` (`origin-halugraph.com.pem` / `.key`,
`origin-halugraph-preview.com.pem` / `.key`, `aop-ca.pem`; keys root 0600). `configtest` must pass before the
reload; the other vhosts are not touched.

```sh
sudo install -m 0644 -o root -g root /path/to/origin-halugraph.com.pem /path/to/origin-halugraph-preview.com.pem /path/to/aop-ca.pem /etc/halugraph/tls/
sudo install -m 0600 -o root -g root /path/to/origin-halugraph.com.key /path/to/origin-halugraph-preview.com.key /etc/halugraph/tls/
sudo a2enmod ssl proxy proxy_http headers
sudo install -m 0644 -o root -g root ~/halugraph-build/deploy/ornio/apache/halugraph.conf ~/halugraph-build/deploy/ornio/apache/halugraph-preview.conf /etc/apache2/sites-available/
sudo a2ensite halugraph halugraph-preview
sudo apache2ctl configtest
sudo systemctl reload apache2
```

**A demo without Authenticated Origin Pulls** (previews on `*.halugraph.com`). `apache/halugraph-cf-ranges.conf`
admits these names only from Cloudflare's published ranges (`https://www.cloudflare.com/ips-v4`, `/ips-v6`;
update its `Require ip` lines when they change): a request straight to the host's address gets 403, so
`CF-Connecting-IP` is Cloudflare's. It serves the previews too (`ServerAlias *.halugraph.com`; cloud.yaml
`preview_domain: halugraph.com`, `preview_same_site: true`), with one Origin CA certificate for `halugraph.com,
*.halugraph.com`. Weaker than Authenticated Origin Pulls only against other Cloudflare customers' traffic.
**Needs the host owner's approval.**

```sh
sudo install -m 0644 -o root -g root /path/to/origin-halugraph.com.pem /etc/halugraph/tls/
sudo install -m 0600 -o root -g root /path/to/origin-halugraph.com.key /etc/halugraph/tls/
sudo a2enmod ssl proxy proxy_http headers
sudo install -m 0644 -o root -g root ~/halugraph-build/deploy/ornio/apache/halugraph-cf-ranges.conf /etc/apache2/sites-available/halugraph.conf
sudo a2ensite halugraph
sudo apache2ctl configtest
sudo systemctl reload apache2
```

`ProxyPass … upgrade=websocket` needs no `proxy_wstunnel` on 2.4.58. `www-data` reaches the gateway through
`/run/halugraph/gateway.sock` (group www-data, 0660); other vhosts' code can too, which is acceptable because the
gateway takes identity from the session cookie alone.

---

## 10. Verify

Read-only checks first (your own user):

```sh
systemctl status halugraph-gateway.socket halugraph-gateway.service halugraph-wsd.service halugraph-workspaces.service --no-pager
journalctl -u halugraph-gateway -u halugraph-wsd -n 50 --no-pager
curl -fsS https://halugraph.com/_/health; echo
curl -sI https://halugraph.com/_/health | grep -iE '^(HTTP|cf-ray|cache-control)'
curl -sI https://halugraph.com/_/api/me | grep -iE '^(HTTP|cf-cache-status)'               # 401, never HIT
curl -sI https://abcdefghijklmnop.halugraph.com/preview/ | grep -iE '^(HTTP|cf-ray|cache-control|cf-cache-status)'          # previews on the main domain (ornio's cf-ranges demo): 401 (no preview cookie, the same for every id), private, no-store; never HIT
curl -sI https://abcdefghijklmnop.halugraph-preview.com/preview/ | grep -iE '^(HTTP|cf-ray|cache-control|cf-cache-status)'  # previews on a separate preview domain: the same
curl -sv --connect-timeout 5 --resolve halugraph.com:443:<the host's public address> https://halugraph.com/_/health 2>&1 | grep -iE 'alert|certificate required|HTTP/'   # direct to the origin: the handshake fails
```

The public pages (spec §13.14), read-only:

```sh
curl -sI https://halugraph.com/ | grep -iE '^(HTTP|x-robots-tag|cache-control)'          # 200, no-store, and no x-robots-tag (the landing page is indexable)
curl -sI https://halugraph.com/_/health | grep -i '^x-robots-tag'                          # noindex, nofollow (every private answer)
curl -s https://halugraph.com/robots.txt                                                   # halugraph's lines (Cloudflare's managed groups may come first)
OG=$(curl -s https://halugraph.com/ | sed -n 's/.*<meta property="og:image" content="\([^"]*\)".*/\1/p' | head -n 1); echo "$OG"   # https://halugraph.com/_/og/editor-<16 hex>.png
curl -sI "$OG" | grep -iE '^(HTTP|content-type|cache-control|cross-origin-resource-policy|x-robots-tag|cf-cache-status)'   # 200 image/png, immutable, cross-origin, no x-robots-tag; run it twice: HIT
curl -s https://abcdefghijklmnop.halugraph-preview.com/robots.txt                         # User-agent: * / Disallow: / / Disallow: /* (any id, no lookup; Cloudflare's managed groups may come first)
curl -s https://abcdefghijklmnop.halugraph.com/robots.txt                                 # the same with previews on the main domain (ornio's cf-ranges demo)
```

Then, as root. **Needs the host owner's approval.**

```sh
sudo halugraph-cloud acl check
sudo halugraph-cloud doctor
sudo halugraph-cloud doctor --slow
sudo iptables -S HLG-IN; sudo iptables -S HLG-FWD
sudo docker ps --filter label=org.halugraph.workspace --format '{{.Names}} {{.Status}} {{.Image}}'
```

`doctor` exits 0 (all pass) or 2 (warnings only); every finding names its fix. It runs as root: its firewall
check asks wsd on `/run/halugraph-wsd/admin.sock` (wsd checks the rules against the host addresses it installed
them for), and its volume maintenance check asks wsd's `ping` there (a repair, shrink, grow or retire under way, or
wsd stopping, warns: no reboot or poweroff then). *(spec §13.14)* `og-file` checks the release's editor screenshot
(`og/source` `shot`, else a warning naming the release the picture comes from, with the `release.sh --og` fix; root,
0644 in 0755 folders); `e2e-public` checks the landing page as Cloudflare delivers it (indexable, no injected script,
its canonical and `og:image`), what robots.txt means for the link-preview bots, sitemap.xml and the `X-Robots-Tag` of a
private answer; `e2e-og` fetches the `og:image` twice (an immutable 1200 × 630 PNG, then a Cloudflare `HIT`); and
`e2e-preview` a random preview host's robots.txt (`Disallow: /`). Its probe workspace must fail to reach the host's addresses, the LAN gateway, another probe and port 25,
must reach `https://api.github.com`, and must show no `/dev/nv*`, `CapEff: 0`, `NoNewPrivs: 1`, `Seccomp: 2`, its
own uid and a read-only `/usr`.

**Other firewall tools.** wsd keeps its jumps first in `INPUT` and `DOCKER-USER`, Docker's own `-j DOCKER-USER`
first in `FORWARD` (without it nothing reaches `HLG-FWD`), and the IPv6 drop first in ip6tables `FORWARD` and in
ip6tables `DOCKER-USER` when that exists (there the drop and Docker's jump may lead `FORWARD` in either order).
fail2ban and ufw insert their own jumps at `INPUT` 1, and Docker re-inserts its `FORWARD` jump at every network
creation: wsd puts the jumps back first within 60 s **without**
stopping workspaces (the journal says `firewall drift repaired`), rebuilding a chain behind a temporary DROP-all
guard when a rule went missing. Only when it cannot (re)install a rule (someone holds the xtables lock, a flush
keeps happening) does it stop every workspace and refuse starts (`cloud-firewall-missing`) until it can. So
`ufw reload` or a fail2ban restart is harmless; `iptables -F` or `ufw reset` on this host is not — run `doctor`
afterwards.

**Manual checklist** (spec §13.11), in a browser:

- [ ] Signed out, `https://halugraph.com/` shows what halugraph is, the editor screenshot and one **Sign in with
      GitHub** link, in the system's colour scheme from the first frame; the link pasted into Slack, X or Discord
      shows a card with the picture (spec §13.14).
- [ ] Sign in with GitHub as the admin; the dashboard shows "halugraph.com keeps no backups — Push is your backup".
- [ ] `/_/admin/` shows the host, the ACL as loaded (valid, its SHA-256) and the audit log.
- [ ] A user who is not in the ACL is refused; an edit of `acl.yaml` takes effect at the next sign-in, without a
      restart; removing a signed-in user ends their session and stops their workspace within 15 s.
- [ ] Create a project, open it, edit and save; open a terminal tab.
- [ ] New project → Template → haluworld (the real repository, cloned from GitHub inside the workspace): the dialog
      shows the progress, then "Created <name>"; the project opens; in its terminal `git remote` prints nothing and
      `git log` shows haluworld's history plus the `.hlg` commit; the first Push asks where to send it (the push
      target picker).
- [ ] Claude Code signs in inside the workspace (its sign-in URL, the code pasted back) and Codex with
      `codex login --device-auth`.
- [ ] A compile runs; its preview opens in the Preview panel and on a phone after signing in there; another account
      gets 404; rotating makes the old link 404; a hashed preview asset fetched without the cookie answers 401 with
      `cf-cache-status` DYNAMIC or BYPASS: in the browser that shows the build, copy a hashed asset's URL from the
      developer tools (`…/preview/<id>/assets/index-<hash>.js`), then
      `curl -s -o /dev/null -D - '<that URL>' | grep -iE '^(HTTP|cf-cache-status|cache-control)'` — 401, never 200,
      never HIT (spec §13.7 Preview access).
- [ ] Connect a real **private** repository (create, install the app on it only, pick it); Push; the commit is on
      GitHub; Pull and merge after an edit on GitHub; "New project from GitHub" imports it.
- [ ] Leave the project idle for `idle.stop_after_min`: the workspace stops; opening the project starts it again.
- [ ] `sudo systemctl restart halugraph-gateway halugraph-wsd` keeps workspaces and terminals running.

---

## Demo setup without GitHub (`auth: password`)

For a demo, halugraph signs users in with a login and a password instead of the GitHub App (spec §13.3 "Password
sign-in"): no GitHub App, no GitHub account, no client secret, no App key. The ACL file is also the password file:
each user is a `login` and a scrypt hash, made with `halugraph-cloud acl passwd`. What changes for users: the landing
page says "Sign in" and asks for the login and the password (a wrong one, or an unknown login, reads "Wrong login or
password"); "New project from GitHub" and push targets are not there; **Push runs inside the user's workspace with
their own git credentials** (spec §13.8): Push asks for a remote URL the first time, and the user sets up credentials
once in a terminal of the workspace — a token (`git config --global credential.helper store`, then one `git push`
from the terminal, which asks for it) or an SSH key (`ssh-keygen`, the public key added to GitHub, `ssh -T
git@github.com` once to accept the host key). Password sign-in is meant for demos: `halugraph-cloud doctor` says so in
a warning. Someone guessing a known login from one network locks only that network out of it for minutes (10 failed
attempts in 10 minutes per login from one IPv4 /24 or IPv6 /56); guesses from many networks together (100 failed
attempts in 10 minutes) lock the login for everyone for a while. A room behind one public address (a workshop) is not
locked out by its own sign-ins: each attempt takes one of the address's sign-in tokens (20 per 10 minutes), and a
successful sign-in gives it back — successful sign-ins are limited per login instead (20 in 10 minutes). A new
password signs that user out everywhere (below).

The steps above, with these changes:

| step | with `auth: password` |
|---|---|
| 0, 1, 3, 5, 7, 8, 9 | the same |
| 2. The GitHub App | skipped: no App |
| 4. Credentials | the session key only (below) |
| 6. Configuration, units … | `auth: password` in `cloud.yaml`, no ACL yet, and the two drop-ins (below) |
| after 7 | the users, with `acl passwd`, which creates the ACL (below) |
| 10. Verify | `doctor` exits 2 with the demo warning and skips the GitHub App checks; the checklist below |

**Instead of step 4: the session key.** **Needs the host owner's approval.** 32 random bytes; it keys the audit chain
(spec §13.10).

```sh
sudo sh -c 'umask 077; head -c 32 /dev/urandom > /etc/halugraph/credentials/session-key'
sudo chmod 0400 /etc/halugraph/credentials/session-key
sudo ls -l /etc/halugraph/credentials
```

**Units without GitHub credentials.** The units load the GitHub credentials (`halugraph-gateway.service`:
`github-client-secret`, `halugraph-wsd.service`: `github-app-key`, step 4), and a credential file that is missing
stops the unit that loads it (systemd: status 243/CREDENTIALS). So password mode adds a drop-in to each: an empty
`LoadCredential=` empties the unit's list, and the gateway's drop-in loads the session key again on its own; wsd then
loads no credential and runs no push, pull or import jobs (nothing needs them). The units themselves stay as shipped,
and a release never touches a drop-in.

| drop-in | installed as | the credentials then |
|---|---|---|
| `auth-password/halugraph-gateway.service.d/auth-password.conf` | `/etc/systemd/system/halugraph-gateway.service.d/auth-password.conf` | `session-key` only |
| `auth-password/halugraph-wsd.service.d/auth-password.conf` | `/etc/systemd/system/halugraph-wsd.service.d/auth-password.conf` | none |

**Instead of step 6: configuration and units.** **Needs the host owner's approval.** As step 6, except: in
`cloud.yaml` set `auth: password` and delete the `github:` block (its two lines — nothing else is left to fill
in); no
ACL is installed yet (`acl passwd` creates it after the first release; until then every sign-in is refused); and the
two drop-ins go in before the units start. The host of `public_url` is also the domain of each password user's git
e-mail address in their workspace (`alice@halugraph.com`), so with `auth: password` it must be letters, digits,
hyphens and dots (no `_`; the gateway refuses to start otherwise).

```sh
sudo install -m 0640 -o root -g halugraph ~/halugraph-build/deploy/ornio/cloud.yaml /etc/halugraph/cloud.yaml
sudoedit /etc/halugraph/cloud.yaml                # auth: password; delete the github: block
sudo install -m 0644 -o root -g root ~/halugraph-build/deploy/ornio/systemd/halugraph-ws.slice ~/halugraph-build/deploy/ornio/systemd/halugraph-gateway.socket ~/halugraph-build/deploy/ornio/systemd/halugraph-gateway.service ~/halugraph-build/deploy/ornio/systemd/halugraph-wsd.service ~/halugraph-build/deploy/ornio/systemd/halugraph-workspaces.service /etc/systemd/system/
sudo install -D -m 0644 -o root -g root ~/halugraph-build/deploy/ornio/auth-password/halugraph-gateway.service.d/auth-password.conf /etc/systemd/system/halugraph-gateway.service.d/auth-password.conf
sudo install -D -m 0644 -o root -g root ~/halugraph-build/deploy/ornio/auth-password/halugraph-wsd.service.d/auth-password.conf /etc/systemd/system/halugraph-wsd.service.d/auth-password.conf
sudo systemctl daemon-reload
systemctl cat halugraph-gateway.service halugraph-wsd.service | grep -E '^# /etc|^LoadCredential'
sudo systemctl enable halugraph-gateway.socket halugraph-gateway.service halugraph-wsd.service halugraph-workspaces.service
sudo ln -sfn /opt/halugraph/current/bin/halugraph-cloud.js /usr/local/bin/halugraph-cloud
```

`systemctl cat` must show each drop-in after its unit, the gateway's ending in `LoadCredential=` and
`LoadCredential=session-key:…`, wsd's in `LoadCredential=`. Docker's `live-restore` is the same as in step 6.

**After step 7: the users.** **Needs the host owner's approval.** `halugraph-cloud` exists once the first release
switched `/opt/halugraph/current`. `acl passwd` adds the user or sets the password: it asks twice without echo,
refuses fewer than 8 characters, keeps the file's comments and owner, writes it 0640 (narrowing a wider mode, which the gateway refuses for a
password file) and atomically; the first one
creates `/etc/halugraph/acl.yaml` (0640, owned like `cloud.yaml`: root:halugraph); `--role admin` makes an admin.
Logins are lower-case letters, digits and hyphens (they become URLs). The gateway re-reads the file at every sign-in
(no restart). Give each user their password by a way other than the demo itself. The file then looks like
`acl-password.yaml`; `sudoedit` it for limits (`quota_gb` …) or comments — `acl passwd` refuses to edit a file that
is invalid, so the placeholder hashes of `acl-password.yaml` are never copied in.

```sh
sudo halugraph-cloud acl passwd alice --role admin
sudo halugraph-cloud acl passwd bob
sudo halugraph-cloud acl check
```

`acl check` prints the users (never a hash) or the error with line:column. Later:

- **A new password** (forgotten, or leaked): `sudo halugraph-cloud acl passwd <login>` again. The new password ends
  that user's sessions within 15 s (audited as `session-ended`, reason `password-changed`), so a browser signed in with
  the old one is out; nothing else needs doing. If the old one leaked, also look at what runs in their workspace
  (`sudo halugraph-cloud workspaces stop <login>` stops it; their data stays).
- **A new user**: `sudo halugraph-cloud acl passwd <login>` with a new login.
- **Keep someone out**: remove (or comment out) their entry with `sudoedit /etc/halugraph/acl.yaml`. Within 15 s their
  sessions end and their workspace stops; their data stays, and the same login added again later gets it back.
  `sudo halugraph-cloud users revoke <login>` does the same without editing the file, and it stands until that user's
  own entry changes (a new password for them, or the entry removed and added back): another user's `acl passwd` — a
  new user, someone else's reset — never lifts it. To let a revoked user back in, give them a new password.

**Checklist** (instead of step 10's GitHub items), in a browser:

- [ ] `https://halugraph.com/` → "Sign in" → the login and a wrong password: "Wrong login or password"; the right one:
      the dashboard. There is no "New project from GitHub" and no push target.
- [ ] Create a project, open it; Push asks where to push: a repository URL (`https://github.com/<you>/<repo>.git` or
      `git@github.com:<you>/<repo>.git`) → it fails with a hint to set up the credentials in a terminal of the workspace
      (above) → after that, Push lands on GitHub.
- [ ] New project → Template → haluworld (unless the entry was deleted): the dialog shows the progress, then "Created
      <name>"; the project opens; in its terminal `git remote` prints nothing and `git log` shows haluworld's history
      plus the `.hlg` commit; the first Push asks where to send it (a repository URL, as above).
- [ ] A second user cannot see the first one's dashboard or projects (404).

**Switching to GitHub later.** **Needs the host owner's approval.** Do steps 2 and 4 (the App and its credentials),
remove the drop-ins, set `auth: github` and the `github:` block in `cloud.yaml` (as shipped, step 6), replace the ACL
with GitHub entries (`acl.yaml`), and restart. The password users' sessions end and their workspaces stop (a GitHub
entry never matches a password user); their data stays under their own numbers. A GitHub account whose login a
password user had is refused (`cloud-login-rebound`) until `sudo halugraph-cloud users rebind <login>`.

```sh
sudo rm /etc/systemd/system/halugraph-gateway.service.d/auth-password.conf /etc/systemd/system/halugraph-wsd.service.d/auth-password.conf
sudo systemctl daemon-reload
sudoedit /etc/halugraph/cloud.yaml                # auth: github and the github: block of step 6
sudo install -m 0640 -o root -g halugraph ~/halugraph-build/deploy/ornio/acl.yaml /etc/halugraph/acl.yaml
sudoedit /etc/halugraph/acl.yaml
sudo halugraph-cloud acl check
sudo systemctl restart halugraph-wsd.service halugraph-gateway.service
```

---

## Operating

| task | command (root ones need the host owner's approval) |
|---|---|
| who is running | `sudo halugraph-cloud workspaces list` |
| stop one user's workspace | `sudo halugraph-cloud workspaces stop <login>` |
| revoke a user now | edit `acl.yaml`, or `sudo halugraph-cloud users revoke <login>` (it stands until that user's own entry changes) |
| a new password (`auth: password`) | `sudo halugraph-cloud acl passwd <login>` (ends that user's sessions) |
| a renamed and reclaimed login | `sudo halugraph-cloud users rebind <login>` |
| retire a user (image to `retired/`) | `sudo halugraph-cloud users retire <login>` |
| grow a quota | raise `quota_gb` in `acl.yaml` (within `limits_max`); applies at the next workspace start |
| shrink an image | `sudo halugraph-cloud volume shrink <login> <gb> --stop` (data fits with 10 % to spare) |
| check an image | `sudo halugraph-cloud volume check <login> --stop` (`--repair`: `e2fsck -f -y`, up to hours on a big image; each long command is bounded by 24 h, `--timeout <n>h` for another bound) |
| what wsd is doing | `journalctl -u halugraph-wsd` (a stop that waits for volume maintenance says so) |
| audit chain | `sudo halugraph-cloud audit verify` |
| logs | `journalctl -u halugraph-gateway -u halugraph-wsd` (the audit log also in `/var/lib/halugraph/gateway/audit/`) |
| stop halugraph entirely | `sudo systemctl stop halugraph-gateway.socket halugraph-gateway.service` then `sudo systemctl stop halugraph-workspaces.service halugraph-wsd.service` (wsd's stop waits for a running repair / shrink, up to 6 h) |
| reboot the host | first `sudo halugraph-cloud doctor --no-probe`: not while its "volume maintenance" finding warns — it lists wsd's maintenance as `#<seq> <verb> since <time>` and says "do not reboot or power off the host now" (a reboot or poweroff is forced after 30 min, `resize2fs` too — "A reboot or poweroff does not wait 6 hours", step 7); reboot when it passes |

`users retire` and `volume …` are done by wsd itself, on its admin socket (`/run/halugraph-wsd/admin.sock`,
root only): wsd holds the user's lock for the whole check, repair or shrink, so the workspace cannot start under it —
the user sees "your workspace is under maintenance" until it is done. `--stop` has wsd stop a running workspace
first in the same step (without it a running workspace is refused). wsd finishes the work even if the command is
interrupted (Ctrl-C), and a restart of wsd waits for it (see "Volume maintenance and restarts" in step 7). The CLI
connects to wsd and reads `acl.yaml` as root, then drops to the data folder's owner before it reads
`/var/lib/halugraph` (to find the login's GitHub id). Where `acl.yaml` names the user's `id:`, that id wins and a
profile that says another one is refused (the gateway can write the data folder, not the ACL); without one the CLI
says the id came from the data folder.

**Backups are not part of M7.** Push is every user's backup; the dashboard says so.
