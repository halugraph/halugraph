# halugraph on ornio — operator runbook

How halugraph's cloud mode (spec §13) is installed and run on **ornio** (`ornio.nilware.io`: Ubuntu 24.04 aarch64,
Jetson kernel 6.8-tegra, Docker, Apache with other vhosts on 80/443), reached as `https://halugraph.com` through
Cloudflare, previews on `https://<id>.halugraph-preview.com`, published sites on `https://<login>.halugraph.cc`
(spec §13.13).

**Nothing is run on the host without its owner's approval of those exact commands.** Every block below that
needs root (or changes anything) is marked **Needs the host owner's approval.** Send the owner the block, run it
only after a yes, and paste the output back. The preflight is read-only. The owner also creates the GitHub App,
the DNS records, the Origin CA certificates and the Authenticated Origin Pulls certificate (steps 2 and 8), and for
published sites the `halugraph.cc` zone, its records and certificate, and its Public Suffix List request (steps 0
and 8).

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
| `apache/halugraph-publish.conf` | `/etc/apache2/sites-available/halugraph-publish.conf` | the published sites' vhost (spec §13.13): `halugraph.cc` and `*.halugraph.cc`, its own certificate, Authenticated Origin Pulls; no cookies either way, request bodies ≤ 64 KiB, no WebSocket, its own logs — exactly the first block of spec §13.13 |
| `apache/halugraph-publish-cf-ranges.conf` | `/etc/apache2/sites-available/halugraph-publish.conf` instead of `halugraph-publish.conf` (the demo) | the same with Cloudflare's address ranges as the origin check (the ranges of `halugraph-cf-ranges.conf`) — exactly the second block of spec §13.13 after its comment header; what ornio runs next to `halugraph-cf-ranges.conf` |
| `systemd/halugraph-gateway.socket` | `/etc/systemd/system/` | `/run/halugraph/gateway.sock` (halugraph:www-data 0660): Apache → gateway |
| `systemd/halugraph-gateway.service` | `/etc/systemd/system/` | the gateway: user `halugraph` (not in the docker group), hardened, credentials `github-client-secret`, `session-key` (step 4) |
| `systemd/halugraph-wsd.service` | `/etc/systemd/system/` | wsd: root, no network listener, credential `github-app-key` (step 4), no mount-namespace options; its sockets `/run/halugraph-wsd/wsd.sock` (the gateway's) and `/run/halugraph-wsd/admin.sock` (root 0600: `users retire`, `volume …`, `doctor`) |
| `systemd/halugraph-workspaces.service` | `/etc/systemd/system/` | at shutdown stops every workspace before wsd and Docker |
| `systemd/halugraph-ws.slice` | `/etc/systemd/system/` | the cgroup of every workspace and job: `MemoryMax=22G`, `MemoryHigh=20G`, `CPUQuota=1000%`, `TasksMax=16384`, `IOWeight=50` |
| `systemd/halugraph-ai.service` | `/etc/systemd/system/` (only when the owner turns halugraph AI on: "halugraph AI") | the halugraph AI broker (spec §13.17): user `halugraph-ai`, not in group `halugraph`; credentials `gemini-api-key` and a copy of `cloud.yaml`; its sockets in wsd's run folder (`ws/<n>/ai/gemini.sock`) and `/run/halugraph-ai/control.sock` (the gateway's); `LimitCORE=0`, `MemoryMax=1G`; exactly the block of spec §13.17 |
| `tmpfiles/halugraph.conf` | `/etc/tmpfiles.d/halugraph.conf` (with halugraph AI: "halugraph AI") | makes `/run/halugraph-wsd` (0751 root:halugraph) and its `ws/` at boot with wsd's own modes, before wsd and the broker start — exactly the block of spec §13.17 |
| `tmpfiles/halugraph-local.conf` | `/etc/tmpfiles.d/halugraph-local.conf` (only with `ai.local`: "A local model") | makes `/run/halugraph-local` (0770 halugraph-ai:halugraph-local) at boot, the folder of the tunnel's socket |
| `sshd/halugraph-local.conf` | `/etc/ssh/sshd_config.d/00-halugraph-local.conf` (only with `ai.local`) | sshd's rules for the tunnel's account `halugraph-local`: unix sockets only; no shell, no command, no TCP |
| `local-model/halugraph-tunnel.service` | `/etc/systemd/system/` **on the model computer** | the tunnel from the site's socket to the model server; `<SITE-SSH>` is yours to fill in |
| `local-model/model-server.conf` | `/etc/systemd/system/<MODEL-UNIT>.d/halugraph.conf` **on the model computer** | a drop-in for the model server's own unit: its own account, no network but the computer itself, a memory limit |
| `release.sh` | run from the copied build | installs a release: checks the pins, asks wsd whether volume maintenance runs (refuses while it does; `--force`), copy, image build (every pin of `deploy/workspace/versions.env` as a `--build-arg`), smoke container, switch, restart, health check; `--rollback` (first asks the target release's own doctor whether it can read `cloud.yaml` and `acl.yaml`; refuses a release that caps the uplink through an IFB while `net_up_mbit` is set) |

`scripts/deploy-blocks.test.ts` (in the repository) checks that `cloud.yaml`, `acl.yaml`, `acl-password.yaml` and the
Apache vhost equal the spec's blocks, the units carry the spec's values, the password-mode drop-ins leave no GitHub
credential to load (opt-in `HALUGRAPH_TEST_SYSTEMD_USER=1`: also under a real systemd), every root block here is
marked, and `release.sh` works against stubs. For published sites (spec §13.13) it also checks that both publish
vhosts equal the blocks of §13.13 and serve the shipped `publish_domain` (`halugraph.cc`, `*.halugraph.cc`), that every
ranges vhost lists the same Cloudflare ranges, that the shipped `cloud.yaml` parses with publishing on (and with the
access it names), what this runbook says about publishing, and that `release.sh --rollback` refuses a release whose
doctor cannot read the configuration or the ACL. For the network caps (spec §13.4) it checks the modules lines against
wsd's own list, the uplink steps below and the rollback's refusal of a release that caps the uplink through an IFB.
For halugraph AI (spec §13.17) it checks the broker's unit and the tmpfiles snippet against the spec's blocks (and the
snippet's modes against wsd's), that the gateway's unit has not changed, the shipped `ai:` block, what "halugraph AI"
below says, and that `release.sh` restarts the broker only where it is enabled and refuses a rollback that would leave
it without one.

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
tc -V                                                                  # iproute2: wsd caps each workspace's network with tc
for m in sch_htb sch_fq_codel cls_u32; do modprobe -n -q $m && echo "$m ok" || echo "$m MISSING"; done
nsenter --version                                                      # util-linux: the uplink cap runs tc inside each workspace's network namespace
sysctl net.ipv4.conf.all.accept_source_route                           # = 0: no source-routed packet past the uplink cap
getent ahostsv4 fg.nilware.io tkd.nilware.io                           # the blocked names, through the host's resolver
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

**The Public Suffix List (published sites, the owner, before publishing; spec §13.13).** Browsers group hosts into
sites by the Public Suffix List: until `halugraph.cc` is on it **and** that list has shipped in stable browsers
(months after the request), every user's host `<login>.halugraph.cc` is the same site — one user's site can set
cookies every other user's site receives, and one flagged page can get the whole domain flagged. So ask for the entry
first: hold `halugraph.cc` with more than two years left on its registration, add a TXT record `_psl.halugraph.cc`
naming the pull request, and open the pull request to the PSL's private section
(<https://github.com/publicsuffix/list>). Until it has shipped, `publishing: { access: acl }` (only ACL entries with
`publish: true`) is the safe setting; ornio runs `access: everyone` by the host owner's decision of 2026-10-02, and
`doctor` warns about it ("Publishing on a running install").

Expected (spec §13.4): Engine ≥ 25 (API ≥ 1.44); runc ≥ 1.2.8, 1.3.3 or 1.4; `CgroupVersion=2`, `CgroupDriver=systemd`,
MemoryLimit / SwapLimit / PidsLimit / CPUCfsQuota all `true` (otherwise limits are silently ignored — stop here);
AppArmor enabled; `runc` in the runtimes (on Jetson the default is often `nvidia` — halugraph always names `runc`);
nothing in `/etc/passwd` or `/etc/subuid` between 2000000 and 2999999; Apache 2.4.58 with ssl, proxy, proxy_http,
headers available; every module of the `for` line `ok` (the network caps of spec §13.4: HTB, fq_codel and the u32
classifier — without them a workspace with a network limit does not start; a kernel without one needs a kernel or
module package that has it), `nsenter` printing its util-linux version, `accept_source_route = 0`, and the blocked
names resolving (`getent` asks the host's resolver; wsd also asks `docker.dns`, 1.1.1.1 and 9.9.9.9, as the workspaces do). Write down the other containers
(a `live-restore` change affects them) and whether the host is behind NAT (then its public address goes into
`firewall.extra_blocked`).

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
| `halugraph-ai.service` | `LoadCredential=gemini-api-key:/etc/halugraph/credentials/gemini-api-key` — *(halugraph AI)* Google's Gemini API key; only the broker has it, written by the owner in "halugraph AI" (not here) |
| `halugraph-ai.service` | `LoadCredential=cloud.yaml:/etc/halugraph/cloud.yaml` — *(halugraph AI)* the broker's own copy of the configuration (readable by its user only; a change needs `systemctl restart halugraph-ai`) |

The session key also keys the audit chain (spec §13.10): replacing it starts a new chain (`audit verify` reports
the break at the replacement).

---

## 5. The build

On the development machine (no root): build and copy `bin dist deploy templates package.json` to the host.

```sh
npm ci && npm run build && npm run package    # (installers) npm run package needs makensis and zig 0.17.0 (DEPLOY.md)
npm run sign-release                          # (installers) the owner, at a terminal: the passphrase → dist/downloads/latest.json.sig
cat dist/build-info.json                      # the release name is <version>-<commit>
rsync -a --delete bin dist deploy templates package.json ornio.nilware.io:halugraph-build/
```

*(installers)* `npm run package` writes `dist/downloads/` (spec §14.9: the desktop packages, `install.sh` and an
unsigned `latest.json`); then the owner, at a terminal, runs `npm run sign-release`, which signs it with the release
key (agents never do; it refuses without a terminal). The rsync carries both. Before the first packaged release —
while `src/shared/releaseKeys.ts` lists no key — skip both and release with `--no-downloads` (step 7).

The workspace image is built from `deploy/workspace/Dockerfile` on the host by `release.sh` (step 7) — natively
for arm64, never pulled from a registry.

---

## 6. Configuration, units and the `halugraph-cloud` command

**Needs the host owner's approval.** Install the configuration (then fill in `app_id`, `app_slug`, `client_id`
from step 2 and the real users), the units (enabled, not started yet), and a
`halugraph-cloud` command for the operator.

`project_templates` lists what **New project → Start from** offers besides the Empty project (spec §13.8 New project
from a template). The shipped entry is **haluworld**, halugraph's public showcase
(`https://github.com/halugraph/haluworld.git`); delete its three lines to offer only the Empty project. A `repo`
that still holds a placeholder (`<…>`) keeps the gateway from starting (`"project_templates[0].repo" … still holds
a placeholder`; `halugraph-cloud doctor` says the same). List only repositories you trust: a project from a template is a copy of whatever the
repository holds when a user clicks Create. The workspaces fetch a template themselves (https only, through their
firewall), so the template's host must be reachable from them like GitHub is.

`publish_domain: halugraph.cc` and `publishing: { access: everyone }` turn **published sites** on (spec §13.13): a user's
Publish copies a build to `https://<login>.halugraph.cc/<slug>/`. `access: everyone` is ornio's, the host owner's
decision (every allowed user may publish unless their ACL entry says `publish: false`); the code's default, `acl`, lets
only ACL entries with `publish: true` publish. Sites need the `halugraph.cc` zone, its certificate and vhost (steps 8
and 9) and the Public Suffix List request (step 0); to leave publishing off, delete the `publish_domain` and
`publishing` lines (and the comment lines under them). On an install that already runs, add them in the order of
"Publishing on a running install" below — release first, configuration last.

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

`systemd/halugraph-ai.service` is not installed here: it comes with halugraph AI, once the owner turns it on ("halugraph
AI" below).

The admin's numeric GitHub id for `acl.yaml` (no login needed): `curl -fsS https://api.github.com/users/<login>`
(the `"id"` field). When the host is behind NAT, put its public address into `firewall.extra_blocked` in
`cloud.yaml`. `firewall.extra_blocked_hosts` names hosts the workspaces must not reach by DNS name — ornio's
`fg.nilware.io` (a dynamic address) and `tkd.nilware.io` (the home's own public address): wsd looks them up every 60 s
and drops their current addresses (spec §13.4). `limits.net_down_mbit` / `net_up_mbit` cap each workspace's network
(Mbit/s to / from it; ornio: 100 down and 20 up on its 1000 / 500 line; the editor and previews are not counted) —
`doctor`'s `probe:net-limits` (step 10) installs both on this host first; delete a key for no cap. On an install that
already runs, see "Network limits and blocked names on a running install" below.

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

**The pins of the workspace image.** `deploy/workspace/versions.env` pins every version that goes into
`halugraph-workspace` (the Ubuntu digest, Node and its checksums, Claude Code, Codex, OpenCode, Playwright, *(plugins)*
Claude Code's two plugin marketplaces). They are filled in in the repository: the Ubuntu digest, Node and its
checksums, Claude Code, Codex and Playwright by the first deployment, which looked them up on the host as below;
`OPENCODE_VERSION` and the plugin pins `CLAUDE_PLUGINS_OFFICIAL_COMMIT` and `CLAUDE_AGENT_SKILLS_COMMIT` from the start
(below). A pin changes only with a release; the image build and `release.sh` refuse an `UNSET` pin. To move one (or
for a file whose pins are `UNSET`), look it up on the host, as the file's header says, and write it into the copied
build's `~/halugraph-build/deploy/workspace/versions.env`.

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
npm view opencode-ai version                                        # the newest OpenCode: OPENCODE_VERSION stays as it is (below)
npm view @playwright/test version                                   # → PLAYWRIGHT_VERSION
npx --yes playwright@1.63.0 install --dry-run chromium firefox webkit   # that version: its browsers exist for this host (aarch64)
nano ~/halugraph-build/deploy/workspace/versions.env                # replace every UNSET: UBUNTU_DIGEST, NODE_VERSION, NODE_SHA256_ARM64, NODE_SHA256_X64, CLAUDE_CODE_VERSION, CODEX_VERSION, PLAYWRIGHT_VERSION
grep -n UNSET ~/halugraph-build/deploy/workspace/versions.env       # must print nothing
```

**OpenCode's pin** (`OPENCODE_VERSION`) is filled in already: it must be one of `OPENCODE_CHECKED_VERSIONS`
(`src/server/terminal/agents.ts`), the versions halugraph's opt-in suite passed with, and
`src/cloud/wsd/workspaceImage.test.ts` refuses any other. OpenCode ignores settings it does not know, so a version
that renamed one would silently lose halugraph's tools, its shell or its permissions. To move to a newer OpenCode
(`npm view opencode-ai version`), run the opt-in suite with that version first, on a development machine
(`HALUGRAPH_TEST_OPENCODE`; `templates/PROCESS.md` says how), then add it to `OPENCODE_CHECKED_VERSIONS` before you
change `OPENCODE_VERSION` — in the repository, like every pin.

*(plugins)* **Claude Code's plugin pins** (`CLAUDE_PLUGINS_OFFICIAL_COMMIT`, `CLAUDE_AGENT_SKILLS_COMMIT`) are filled in
already too: the commits of `anthropics/claude-plugins-official` and `anthropics/skills` recorded in
`templates/claude-plugins-catalog.json` (`src/cloud/wsd/workspaceImage.test.ts` requires the same values). The image
build turns them into Claude Code's read-only plugin seed `/opt/claude-plugins` (spec §13.4): `frontend-design` and the
eleven Apache-2.0 example skills with the two marketplaces' manifests, nothing else (1.9 MB, 195 files; the skills
marketplace's manifest is the one file without a licence, which Claude Code needs to register it and the check exempts
by name; the owner accepted the exemption on 2026-10-09). It needs github.com (one partial fetch per pin — its
trees, then its allowlisted files — and two
`claude plugin marketplace add --sparse .claude-plugin`, which bring only the manifest's folder and the root's files of
each default branch's tip, the step stops on anything more: no proprietary file reaches the host, not even for the
length of the build), and its last line is
`claude plugins: seed ok (2 plugins, 12 skills @ d182ca4 8a1541c; every licence Apache-2.0 or MIT)`; the smoke then
prints `claude plugins: ok (2 plugins, 20 skills @ d182ca4 8a1541c)`.

- **Bump a plugin marketplace pin** — on a development machine, never on the host. Run the opt-in checks with the new
  commit and the image's Claude Code (`CLAUDE_CODE_VERSION`, installed into a scratch prefix:
  `npm install --prefix <scratch> @anthropic-ai/claude-code@<version>`) first; they never call a model:

  ```sh
  HALUGRAPH_TEST_CLAUDE=<scratch>/node_modules/.bin/claude \
    HALUGRAPH_TEST_CLAUDE_PLUGINS=1 HALUGRAPH_TEST_CLAUDE_SESSION=1 \
    HALUGRAPH_TEST_CLAUDE_PLUGINS_COMMIT_ANTHROPIC_AGENT_SKILLS=<commit> \
    npx vitest run templates/claude-plugins.test.ts src/cloud/wsd/claudePluginsSeed.test.ts
  ```

  (`HALUGRAPH_TEST_CLAUDE_PLUGINS_COMMIT_CLAUDE_PLUGINS_OFFICIAL=<commit>` for the other marketplace;
  `templates/PROCESS.md` says more.) When they pass,
  change the catalogue (`commit`, and `imagePaths` / `imageExcludes` / `skills` / `skillLicenses` for what that commit
  holds — a new skill or a changed licence is the owner's licence decision first) and `versions.env` **together**, in
  one commit, then release. Run the same seed check at every `CLAUDE_CODE_VERSION` bump.
- **Ship without the seed**: set **both** pins to `none` (never empty — `release.sh` refuses an empty pin — and never
  one alone: the build and `release.sh` stop with *CLAUDE_PLUGINS_OFFICIAL_COMMIT (…) and CLAUDE_AGENT_SKILLS_COMMIT
  (…) … must both be commits (40 hex) or both none*). The image then has no seed, the build prints
  `claude plugins: none (no seed; both pins are "none")` and the smoke must print `claude plugins: none (no seed), 8
  skills`. Workspaces still work: sessions run with halugraph's skills (online, Claude Code would fetch the plugins into
  each home as on a computer — not measured). It is for an upstream that moved, broke its manifest or went private:
  `claude plugin marketplace add` reads the default branch's tip, so that fails the build even at a good pin.
- **The build fails on a licence** (`claude-plugins-check: <file>: a licence file that is not Apache-2.0 or MIT`,
  `… no Apache-2.0 or MIT licence file in its folder or above`, `… the skill <n> is under …, the catalogue says …`):
  the image would ship a file halugraph may not pass on. Never loosen the check or widen an allowlist to get past it —
  what the image may carry is the owner's licence decision (spec §13.4). Go back to the previous pins (catalogue and
  `versions.env` together), or ship without the seed (above). The other `claude-plugins-check: …` lines (a HEAD off
  its pin, an excluded file or blob, a cache folder of another name, a registry) mean the upstream or Claude Code
  changed under the pins: run the opt-in checks above on a development machine.

**What to measure** at the first release with the seed (spec §13.12's *(plugins)* rows; write the answers there): the
seed step's time and the size of `/opt/claude-plugins` (the build log; 1.9 MB, 195 files locally); the smoke's
`claude plugins: ok` line, run as `nobody` against the root-owned seed; in a new workspace, Claude Code's first session
started by **Start agent** — `/plugin` › Installed lists frontend-design and example-skills, **Errors** shows no plugin
error, and `ls ~/.claude/plugins` shows no `cache` or `marketplaces` after two sessions (a workspace does not set
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, which every local session had); a workspace whose home is older than the
seed (locally, offline, its first session loaded both plugins from the seed and left the home's earlier copies unused:
`cat ~/.claude/plugins/known_marketplaces.json` then names the seed's folders); `claude plugin install` of
`figma@claude-plugins-official` and of a plugin of another marketplace in a workspace (into `~/.claude/plugins/cache/`,
the seed untouched). In a workspace terminal,
`node /usr/local/share/halugraph/claude-plugins-check.cjs --project ~/projects/<a project>` runs the smoke's check as
that user.

Then put every value you changed into the repository's `deploy/workspace/versions.env` and commit it: step 5's
`rsync --delete` copies the repository's file, so the next build would bring the old value back. A pin changes only
with a release (edit the file, commit, build, release); `release.sh` passes every pin to the image build as a
`--build-arg`, and the Dockerfile checks each against its copy of the file.

**The release.** **Needs the host owner's approval.** `release.sh` checks the build and the pins, *(installers)* that
`dist/downloads/` is complete and signed — it runs the build's own `halugraph-cloud downloads --check` and stops on
"refused" (*dist/downloads/ would be refused: <reason> — run npm run package and npm run sign-release (DEPLOY.md)*) —,
copies it to `/opt/halugraph/releases/<version>-<sha7>/`, builds the workspace image natively (the first time 5–10
minutes), runs a smoke container (named, with `--init`; the host stops it after `SMOKE_LIMIT`, 15 minutes, and the
release with it: *the smoke container did not end within 900 s (stopped)*; the CLIs answer — OpenCode as
`opencode <version>`, version 1 or later, and `opencode autoupdate: off`, else the release stops —, a project is
created, *(plugins)* Claude Code loads the plugin seed in two sessions against a local stub, with and without
`CLAUDE_CODE_SYNC_PLUGIN_INSTALL` — `claude plugins: ok (2 plugins, 20 skills @ d182ca4 8a1541c)`, or with both pins
`none` `claude plugins: none (no seed), 8 skills`, else the release stops with *the image's Claude Code plugins do not
load from its seed* (with both `none`: *the image's Claude Code plugin check did not report "claude plugins: none (no
seed), <n> skills"*) and the check's `claude-plugins-check: …` lines above it —, Playwright's Chromium, Firefox and
WebKit each open a page), only then names it `halugraph-workspace:<version>-<sha7>`, switches `/opt/halugraph/current`,
(re)starts wsd and the gateway and checks that `/_/health` reports the release name. The release name `<version>-<sha7>`
is the version everything runs under: the image wsd starts, the workspace containers' label (an older one is
"outdated"), `data_dir/ui/<version>-<sha7>/` (never rewritten). Nothing is deleted.

```sh
sudo sh ~/halugraph-build/deploy/ornio/release.sh ~/halugraph-build
sudo systemctl start halugraph-workspaces.service
```

*(installers)* A release without desktop packages — every release before the first packaged one, or a cloud hotfix
— says so explicitly; `dist/downloads/` is then not copied, the landing page shows no downloads and `doctor`'s
`downloads` row warns. **Needs the host owner's approval.**

```sh
sudo sh ~/halugraph-build/deploy/ornio/release.sh --no-downloads ~/halugraph-build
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
what is left. It also waits for workspace starts in flight (at most 5 min; new starts are answered busy meanwhile), so
a start is never cut between its two network caps. While it waits, its admin socket still answers `ping` (the
maintenance under way and `stopping: true`) and refuses everything else. `release.sh` asks wsd first (before it copies anything, and again right before the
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
the next release. A gateway refuses keys it does not know, so before rolling back to a release from before
publishing (spec §13.13) or templates, first remove every key it does not know from `/etc/halugraph/cloud.yaml` —
`publish_domain` and `publishing`, `project_templates` — and every `publish:` line from the entries of
`/etc/halugraph/acl.yaml` (an older release's ACL parser refuses the key, and its gateway then denies **every** login
while `/_/health` still passes), with `sudoedit` (**Needs the host owner's approval.**). `release.sh --rollback`
checks both before anything changes: it runs the target release's own
`halugraph-cloud doctor --no-probe --json --config /etc/halugraph/cloud.yaml` and refuses to switch when that
release's configuration check or its ACL check fails (or is missing), naming the key. `/var/lib/halugraph/sites/` is
left as it is; setting `publish_domain` again later serves the same sites. *(featured)* `featured.json` and the
profiles' artist fields are left as they are: an older gateway ignores them, and the apex is a 302 again. A
`publishing.max_featured` line must be removed first, like `project_templates`. *(brands)* To a release from before
brands, remove `brand:`; a release that knows it but cannot use the brand pack is refused as well ("A brand of your
own"). A release from 0.1.0-3f75389 to the
last one before the container-egress uplink caps the uplink through an IFB device, which ornio's kernel lacks
(`grep -c hlgup /opt/halugraph/releases/<r>/dist/server/cloud.mjs` prints a non-zero count). `release.sh --rollback`
refuses one while `net_up_mbit` is set — in `limits` of `/etc/halugraph/cloud.yaml` or in an entry of
`/etc/halugraph/acl.yaml`; an ACL it cannot read refuses too: remove it first (that wsd would fail every start with an
uplink cap, and its 60 s round stops each running workspace started with one — `cloud-net-limits-missing`; they start
again without it). *(halugraph AI)* To a release from before halugraph AI: stop and disable `halugraph-ai.service`
(`sudo systemctl disable --now halugraph-ai`) and remove `ai:` from `cloud.yaml` and every `ai_daily_usd` from
`acl.yaml` first ("halugraph AI"); `release.sh --rollback` refuses while the unit is enabled and the target's bundle
names no `ai-broker`.

```sh
ls /opt/halugraph/releases
sudoedit /etc/halugraph/cloud.yaml            # only to a release from before a key: remove publish_domain, publishing, ai (or its models, cache_write), brand, …; to an IFB-era release: net_up_mbit
sudoedit /etc/halugraph/acl.yaml              # only to a release from before publishing: remove every publish: line (before halugraph AI: every ai_daily_usd:); to an IFB-era release: every net_up_mbit:
sudo sh /opt/halugraph/current/deploy/ornio/release.sh --rollback <version>-<sha7>
```

Each release keeps its own `og/`: after a rollback the gateway serves that release's picture (its URL comes back as
it was). *(installers)* The same for `dist/downloads/`: the rolled-back release serves its own packages and manifest
to new installs. Installed copies do **not** follow (their manifest `seq` is newer); to move them back, see DEPLOY.md
"A release" (`--resign`, an owner step).

---

## 8. Cloudflare, DNS and certificates (the owner, in the Cloudflare dashboard)

Both zones (`halugraph.com` and `halugraph-preview.com`, spec §13.7, §13.9; the third, `halugraph.cc` for published
sites, is at the end of this step):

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
  `not (http.host eq "halugraph.com" and (starts_with(http.request.uri.path, "/_/ui/") or starts_with(http.request.uri.path, "/_/dash/") or starts_with(http.request.uri.path, "/_/og/") or starts_with(http.request.uri.path, "/_/dl/")))`,
  and one in the preview zone for everything (`true`). The gateway marks only `/_/ui/…`, `/_/dash/…`, the editor
  screenshot `/_/og/…` and *(installers)* the desktop packages `/_/dl/<16 hex>/…` cacheable; `/_/og/` and
  `/_/dl/<16 hex>/` URLs name their content, so caching them is always safe (`doctor`'s `e2e-og` warns when the
  second fetch is not a `HIT`); `/_/dl/latest.json` is `no-store`, which Cloudflare honours. Until `/_/dl/` is in the
  rule, every download comes from ornio. *(installers)* Cloudflare's terms on large files: DEPLOY.md "Cloudflare's
  terms" (the packages are 2–4 MB; GitHub Releases or R2 if downloads grow).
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

**The publish zone `halugraph.cc`** (published sites, spec §13.13 Deployment; on a running install in the order of
"Publishing on a running install"). Every user's sites are `https://<login>.halugraph.cc/` (www. redirects; the apex
redirects until a work is featured — both to `https://halugraph.com/`; a featured apex is the Featured page, spec
§13.16), so this zone serves the apex and one wildcard level, `*.halugraph.cc`, and nothing else:

1. **The zone.** `halugraph.cc` registered with more than two years left (a Public Suffix List requirement, step 0);
   add the zone to the owner's Cloudflare account, set the registrar's nameservers to Cloudflare's, and wait until it
   is **Active**.
2. **SSL/TLS**: **Full (strict)**, Minimum TLS **1.2**, **Always Use HTTPS**. Universal SSL covers the apex and one
   wildcard level — exactly these hosts; its certificate for `*.halugraph.cc` can take up to 24 h after activation
   (SSL/TLS → Edge Certificates shows it Active).
3. **An Origin CA certificate** for `halugraph.cc, *.halugraph.cc`, saved as `origin-halugraph.cc.pem` and `.key` for
   step 9.
4. **Caching and features**: Browser Cache TTL **Respect Existing Headers**; a Cache Rule **bypass cache** for every
   request of the zone (`true`): a takedown must act at the next request, and the gateway's `no-cache` and 304s keep
   it cheap. **Off**: Rocket Loader, Email Obfuscation, Server-Side Excludes, Automatic HTTPS Rewrites, Early Hints,
   Speed Brain, Polish, Mirage, Cloudflare Fonts, Zaraz, Web Analytics' automatic setup, **Always Online** (it would
   keep serving an unpublished site from Cloudflare's archive), Bot Fight Mode and Browser Integrity Check; Security
   Level **Essentially Off**. **No challenge, rate-limiting or bot rule on this zone**: they set cookies
   (`__cf_bm`, `_cfuvid`, `cf_clearance`) on users' sites, which keep no cookies (every HTML page clears them with
   `Clear-Site-Data`, and `doctor`'s `e2e-publish-site` fails on a `set-cookie`), and they stop link-preview bots.
   Until the Public Suffix List entry has shipped, any cookie one site sets with `Domain=halugraph.cc` reaches every
   other user's site; a visitor whose requests grow too large from such cookies clears the cookies of `halugraph.cc`
   in the browser.
5. **Mail records** (the domain sends no mail, so nobody can send mail as it): null MX `MX 0 .`, SPF
   `TXT "v=spf1 -all"`, DMARC `_dmarc TXT "v=DMARC1; p=reject; sp=reject; adkim=s; aspf=s"`.
6. **Authenticated Origin Pulls** (only with `halugraph-publish.conf`): zone-level, with the same uploaded client
   certificate as the other zones. ornio's demo vhost `halugraph-publish-cf-ranges.conf` admits Cloudflare's address
   ranges instead.
7. **DNS — only after the operator enabled the vhost** (step 9): proxied (orange cloud) `A` (and `AAAA`) for the apex
   `halugraph.cc` and for `*`, to ornio's public address.
8. Optional: a CAA record (Cloudflare then adds the authorities Universal SSL uses; check that Edge Certificates stays
   Active).
9. **Monitoring**: add `halugraph.cc` to Google Search Console (Security issues), to hear of a Safe Browsing flag.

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

**The publish vhost** (published sites, spec §13.13). A vhost of its own, because one vhost presents one certificate:
`halugraph.cc` and `*.halugraph.cc` with the Origin CA certificate of step 8 (`origin-halugraph.cc.pem` / `.key`,
key root 0600). It is `halugraph.conf` with these differences: `Cookie` and `Authorization` are dropped before the
gateway and `Set-Cookie` never goes out (the gateway sends none on a site host; defence in depth), request bodies are at
most 64 KiB (sites take none), no WebSocket, and its own logs (`halugraph-publish-access.log`,
`halugraph-publish-error.log`), so public site traffic is kept apart. Methods are limited by the gateway (405), not by
Apache. Enable it **before** the owner adds the zone's DNS records (step 8, item 7). With Authenticated Origin Pulls
(`apache/halugraph-publish.conf`). **Needs the host owner's approval.**

```sh
sudo install -m 0644 -o root -g root /path/to/origin-halugraph.cc.pem /etc/halugraph/tls/
sudo install -m 0600 -o root -g root /path/to/origin-halugraph.cc.key /etc/halugraph/tls/
sudo install -m 0644 -o root -g root ~/halugraph-build/deploy/ornio/apache/halugraph-publish.conf /etc/apache2/sites-available/
sudo a2ensite halugraph-publish
sudo apache2ctl configtest
sudo systemctl reload apache2
```

Or, next to the demo above (what ornio runs), the variant that admits Cloudflare's address ranges — the same
`Require ip` lines as `halugraph-cf-ranges.conf` (update both when they change), installed under the same name.
**Needs the host owner's approval.**

```sh
sudo install -m 0644 -o root -g root /path/to/origin-halugraph.cc.pem /etc/halugraph/tls/
sudo install -m 0600 -o root -g root /path/to/origin-halugraph.cc.key /etc/halugraph/tls/
sudo install -m 0644 -o root -g root ~/halugraph-build/deploy/ornio/apache/halugraph-publish-cf-ranges.conf /etc/apache2/sites-available/halugraph-publish.conf
sudo a2ensite halugraph-publish
sudo apache2ctl configtest
sudo systemctl reload apache2
```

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
curl -fsS https://halugraph.com/install.sh | head -n 5                                  # (installers) the script; it names this release
curl -fsS https://halugraph.com/_/dl/latest.json; echo                                  # the manifest: seq, release, files, sizes
curl -fsS https://halugraph.com/_/dl/latest.json.sig                                    # ed25519 <key id> <signature>
U=$(curl -s https://halugraph.com/ | sed -n 's/.*href="\(\/_\/dl\/[0-9a-f]\{16\}\/[^"]*-windows-setup\.exe\)".*/\1/p' | head -n 1); echo "$U"
curl -sI "https://halugraph.com$U" | grep -iE '^(HTTP|content-type|content-length|cache-control|cf-cache-status)'   # 200, immutable; twice: HIT
```

*(installers)* A release made with `--no-downloads` answers 404 to these (and the landing page has no downloads);
installed copies count a 404 for `latest.json` as "nothing new" (spec §14.7 step 2), so their update checks do not fail.

Published sites (spec §13.13), read-only:

```sh
curl -sI https://halugraph.cc/ | grep -iE '^(HTTP|location|cache-control|clear-site-data|set-cookie|cf-ray)'   # 302 to https://halugraph.com/ while nothing is featured; with a pin: 200 text/html, cache-control: no-cache, clear-site-data, no set-cookie
curl -sI https://www.halugraph.cc/ | grep -iE '^(HTTP|location|cf-ray)'                                 # 302 to https://halugraph.com/, always
curl -sI https://halugraph.cc/_/featured/<hash>.png | grep -iE '^(HTTP|content-type|cdn-cache-control|cf-cache-status)'   # with a pinned picture: 200 image/png, cdn-cache-control: no-store (<hash>: the og:image of https://halugraph.cc/); twice: never HIT
curl -sI https://doctor.halugraph.cc/hlg-cache-probe.js | grep -iE '^(HTTP|cache-control|etag|cf-cache-status|set-cookie|x-content-type-options)'   # 200, no-cache, nosniff, no set-cookie; run it twice: the same etag, never HIT
curl -sI https://nobody-here.halugraph.cc/ | grep -iE '^(HTTP|cache-control|set-cookie)'             # 404 (the same page for every login), no set-cookie
curl -sv --connect-timeout 5 --resolve halugraph.cc:443:<the host's public address> https://halugraph.cc/ 2>&1 | grep -iE 'alert|certificate required|HTTP/'   # direct to the origin: 403 (the ranges vhost) or a failed handshake (Authenticated Origin Pulls)
```

Then, as root. **Needs the host owner's approval.**

```sh
sudo halugraph-cloud acl check
sudo halugraph-cloud doctor
sudo halugraph-cloud doctor --slow
sudo iptables -S HLG-IN; sudo iptables -S HLG-FWD; sudo iptables -S HLG-HOSTS
sudo docker ps --filter label=org.halugraph.workspace --format '{{.Names}} {{.Status}} {{.Image}}'
sudo docker network ls --filter label=org.halugraph.workspace --format '{{.Name}} {{.Labels}}'   # hlg-net-<n>: its caps as labels
sudo tc -s qdisc show dev hlg<n>; sudo tc -s class show dev hlg<n>       # a running workspace's downlink: htb 1:, 1:20 at the cap
sudo nsenter --net="$(sudo docker inspect -f '{{.NetworkSettings.SandboxKey}}' hlg-ws-<n>)" tc -s qdisc show dev eth0   # its uplink: htb 1: on the container's eth0
sudo nsenter --net="$(sudo docker inspect -f '{{.NetworkSettings.SandboxKey}}' hlg-ws-<n>)" tc -s class show dev eth0
```

(`nsenter`, not `docker exec`: the image has no iproute2, and wsd never execs.)

`doctor` exits 0 (all pass) or 2 (warnings only); every finding names its fix. It runs as root: its firewall
check asks wsd on `/run/halugraph-wsd/admin.sock` (wsd checks the rules against the host addresses it installed
them for), and its volume maintenance check asks wsd's `ping` there (a repair, shrink, grow or retire under way, or
wsd stopping, warns: no reboot or poweroff then). *(spec §13.14)* `og-file` checks the release's editor screenshot
(`og/source` `shot`, else a warning naming the release the picture comes from, with the `release.sh --og` fix; root,
0644 in 0755 folders); `e2e-public` checks the landing page as Cloudflare delivers it (indexable, no injected script,
its canonical and `og:image`), what robots.txt means for the link-preview bots, sitemap.xml and the `X-Robots-Tag` of a
private answer; `e2e-og` fetches the `og:image` twice (an immutable 1200 × 630 PNG, then a Cloudflare `HIT`); and
`e2e-preview` a random preview host's robots.txt (`Disallow: /`). *(spec §13.13, skipped while `publish_domain` is
unset)* `publish-config` names the access, how many users may publish, the sites and their size, and warns with
`access: everyone` (until `halugraph.cc` is on the Public Suffix List in stable browsers every user's site is one site —
expected on ornio, the host owner's decision) and for GitHub ACL entries without `id` (a GitHub rename picks the host);
`tls-publish` checks `origin-halugraph.cc.pem`; `aop-publish` that the publish vhost refuses a direct request **with its
own certificate** (a `default-ssl` catch-all answering for `halugraph.cc` fails); `e2e-publish-apex` the apex (302, the
Featured page, or 503) and `www.`'s 302 (*(featured)* with pins and no page it warns "N pins, none shown"; the page's
script hash must match its CSP, so a Cloudflare rewrite fails, and its picture must never be a `HIT`);
`e2e-publish-site` the probe host `doctor.halugraph.cc` twice (`no-cache`, the same ETag, never a `HIT`, no cookie);
`sites-dir` `/var/lib/halugraph/sites/` (halugraph 0700; `index.json`, `blocks.json` and `featured.json` read without
following a link, never printed; a missing index while snapshots exist fails, with `sites rebuild-index` as the fix; a
damaged `featured.json` fails, with "restore it, or delete it" as the fix) and the free space and inodes of
`/var/lib/halugraph`. Its probe workspace must fail to reach the host's addresses, the LAN gateway, another probe and port 25,
must reach `https://api.github.com`, and must show no `/dev/nv*`, `CapEff: 0`, `NoNewPrivs: 1`, `Seccomp: 2`, its
own uid and a read-only `/usr`. *(spec §13.4)* `blocked-hosts` lists each name of `firewall.extra_blocked_hosts` with
the addresses wsd drops and their age (fails when one is not in `HLG-HOSTS`, when `HLG-HOSTS` is out of order or holds
a rule that is not wsd's, or when `HLG-FWD` does not jump to it first; warns when a lookup failed — the last addresses
stay blocked —, a name blocks nothing, answers with more than 8 addresses, or doctor's own lookup gives an address
`HLG-HOSTS` does not drop yet: run doctor again in a minute); `net-modules` checks `tc`, the kernel modules and — for
an uplink cap — `nsenter`, `docker.runtime: runc`, `accept_source_route = 0` and a `docker.dns` off the host's
loopback, only what the configured caps need (cloud.yaml's `limits`, the ACL's overrides, the running workspaces'
labels; nothing while no cap is set anywhere); `net-limits` checks every running workspace's `hlg<n>` and its
container's `eth0` (inside the container's network namespace, after proving it is that workspace's) against its caps
(a workspace that started before a cap, or at another rate, warns per direction: restart it; an uplink missing within
30 s of the start warns: run doctor again); `probe:net-limits` installs and checks both trees on the probe workspace —
its own bridge and its target container's `eth0` — this host's real `tc`, read back by wsd's parser (a direction warns
while no cap of it is configured). The `tc -s` lines above show the same by hand: `qdisc htb 1: root`, `fq_codel 10:`
/ `20:` on `hlg<n>` and on `eth0` (no `ingress` or `clsact` qdisc), the class `1:20` at the cap (`rate 100Mbit` on
`hlg<n>`, `20Mbit` on `eth0`) with its `Sent … bytes` and `dropped` / `overlimits` counters, `1:10` at `10Gbit` (the
host ↔ workspace traffic).

**Other firewall tools.** wsd keeps its jumps first in `INPUT` and `DOCKER-USER`, Docker's own `-j DOCKER-USER`
first in `FORWARD` (without it nothing reaches `HLG-FWD`), and the IPv6 drop first in ip6tables `FORWARD` and in
ip6tables `DOCKER-USER` when that exists (there the drop and Docker's jump may lead `FORWARD` in either order).
fail2ban and ufw insert their own jumps at `INPUT` 1, and Docker re-inserts its `FORWARD` jump at every network
creation: wsd puts the jumps back first within 60 s **without**
stopping workspaces (the journal says `firewall drift repaired`), rebuilding a chain behind a temporary DROP-all
guard when a rule went missing. When it cannot (re)install a rule it refuses starts and tries again up to 3 times
within 5 s; the journal says `the firewall is incomplete: … — workspace starts are refused while it is tried again`,
then `the firewall is complete again; workspace starts are allowed`. That now and then is an unlucky moment while Docker
made a network (so is `the firewall's final check finds a jump in place that had failed a moment before`): nothing to do.
Often means another tool keeps writing to these chains: find it. Only when the tries fail too (someone holds the
xtables lock, a flush keeps happening) does it stop every workspace and refuse starts (`cloud-firewall-missing: … —
stopping every workspace`) until it can install them. So
`ufw reload` or a fail2ban restart is harmless; `iptables -F` or `ufw reset` on this host is not — run `doctor`
afterwards.

**Manual checklist** (spec §13.11), in a browser:

- [ ] Signed out, `https://halugraph.com/` shows what halugraph is, the editor screenshot and one **Sign in with
      GitHub** link, in the system's colour scheme from the first frame; the link pasted into Slack, X or Discord
      shows a card with the picture (spec §13.14).
- [ ] *(installers)* The landing page shows **Run it on your computer** first (Windows, macOS with its preview label,
      Linux), then "or", then the one sign-in link; **Download for Windows** downloads
      `halugraph-<R>-windows-setup.exe`; on a Linux machine, as an ordinary user, the one-liner installs,
      `halugraph check` lists the dependencies, and `halugraph uninstall --yes` removes it; `/_/download` lists every
      file with its SHA-256. In password mode `/_/signin` shows only the sign-in form (no downloads).
- [ ] *(installers)* The Windows installer and `halugraph.exe` of this release were submitted to Microsoft's
      false-positive form (https://www.microsoft.com/en-us/wdsi/filesubmission, "software developer").
- [ ] Sign in with GitHub as the admin; the dashboard shows "halugraph.com keeps no backups — Push or Download .zip is your backup."
- [ ] Signed in, `https://halugraph.com/` still shows the landing page (no redirect); its **Sign in** opens the dashboard
      at once (with `auth: password` so does `/_/signin`).
- [ ] `/_/admin/` shows the host, the ACL as loaded (valid, its SHA-256) and the audit log.
- [ ] A user who is not in the ACL is refused; an edit of `acl.yaml` takes effect at the next sign-in, without a
      restart; removing a signed-in user ends their session and stops their workspace within 15 s.
- [ ] Create a project, open it, edit and save; open a terminal tab.
- [ ] New project → Start from → haluworld (the real repository, cloned from GitHub inside the workspace): the dialog
      shows the progress, then "Created <name>"; the project opens; in its terminal `git remote` prints nothing and
      `git log` shows haluworld's history plus the `.hlg` commit; the first Push asks where to send it (the push
      target picker).
- [ ] Project archives (spec §13.15): the dashboard's ⋮ → **Download .zip…** and the project page's File → **Download
      project as .zip…** download `<slug>-<yyyymmdd>-<hhmm>.zip`; unpacked (`unzip`, or Explorer's **Extract all**
      below), `git status` shows the project's uncommitted changes and `.git/hooks` does not exist; New project → Start
      from → Upload a .zip with that file makes a copy with the same history and no remote (see "Project archives on a
      running install").
- [ ] Claude Code signs in inside the workspace (its sign-in URL, the code pasted back) and Codex with
      `codex login --device-auth`.
- [ ] OpenCode signs in inside the workspace with a device code: `opencode auth login` in a terminal tab (GitHub
      Copilot, or "ChatGPT Pro/Plus (headless)" with device-code login turned on in ChatGPT's settings); the
      launcher's hint goes away within about 10 s, and the next Start passes the prompt (`opencode --prompt …`).
- [ ] *(plugins)* In a new workspace, Claude Code started by **Start agent**: `/plugin` › Installed lists
      frontend-design and example-skills (from `/opt/claude-plugins`), **Errors** shows no plugin error;
      `claude plugin install code-review@claude-plugins-official` stops with "Source path does not exist"; after two
      sessions `ls ~/.claude/plugins` shows no `cache` or `marketplaces` (spec §13.12).
- [ ] *(plugins)* In a new workspace's terminal, `ls -A ~` shows `.bashrc`, `.profile`, `.bash_logout` and `.claude`
      among its entries (the image's `/etc/skel`, which no home got before this release; spec §13.4); the terminal
      starts bash (`echo $0` prints `/bin/bash`; before this release `/bin/sh`), and **Start agent** still finds the
      image's `claude` (`command -v claude`: `/usr/local/bin/claude`, unless the user installed their own into
      `~/.local/bin`). A workspace made before this release keeps its home as it was (spec §13.12); if it was running
      during the release, its tabs still show `/bin/sh` until **Restart workspace**, then `/bin/bash`.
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
- [ ] Published sites (spec §13.13): a compiled project → **Publish** → its site opens at
      `https://<login>.halugraph.cc/<slug>/`; Republish the latest build; make it the default (`https://<login>.halugraph.cc/`);
      a dashboard rename (the old path 404s, the new one serves, the default follows); stop the workspace: the site stays
      up; Unpublish (404 at once); an admin's Unpublish on `/_/admin/` (taken down, kept 30 days); Block publishing and
      Unblock (offline and back).
- [ ] *(featured)* **Pin.** Pin two works on the admin page's **Featured works** card: `https://halugraph.cc/` shows
      the first as the hero, running and silent; with reduced motion on (the OS setting) it shows its poster and a
      start control instead.
- [ ] *(featured)* **Layout.** With six or more works: two per row for places 2–5, three per row from place 6, one per
      row on a phone; the hero's strip and **More works ↓** are on the first screen; a wheel or a swipe on the strip
      scrolls the page.
- [ ] *(featured)* **One live work.** Start a card: the hero goes back to its poster; start another: the first goes
      back.
- [ ] *(featured)* **Controls.** ⓘ shows the work and the artist with the homepage link; ⛶ goes fullscreen (on an
      iPhone: full window); Tab from a running work reaches its strip.
- [ ] *(featured)* **Approval.** Republish a pinned work: it leaves the page, the admin card offers **Approve**, the
      owner's row says **Awaiting review at halugraph.cc**; **Approve** brings it back.
- [ ] *(featured)* **The owner's side.** **Featured at halugraph.cc** on the dashboard and in the project page's
      Publish dialog; **Don't feature my works** unpins the owner's works and disables **Pin** on the admin page.
- [ ] *(featured)* **Unpins.** Unpublish, an admin's Unpublish and Block publishing each unpin, with `featured-unpin`
      and the reason in the audit log; publishing again does not bring a work back.
- [ ] *(featured)* **Inside the frame.** A work that needs the camera or MIDI, or offers a download, says so or does
      nothing on the page: check it at its own address.
- [ ] *(featured)* **The last unpin.** `curl -sI https://halugraph.cc/` is a 302 again.

---

## Publishing on a running install

Published sites (spec §13.13) on an install that already runs, in this order — **release first, configuration last**:
a gateway older than publishing refuses `publish_domain` and `publishing` as unknown keys and would not start, so the
keys go in only once a release that knows them runs. Nothing is public before step 6.

**1. The release** (as in step 7). **Needs the host owner's approval.** Workspaces get the new supervisor at their next
start; until then their publishes end `outdated`, and the project page offers **Restart workspace**.

```sh
sudo sh ~/halugraph-build/deploy/ornio/release.sh ~/halugraph-build
```

**2. Room for the sites.** Published snapshots live on the gateway's disk, `/var/lib/halugraph/sites/` (not in the
users' images: up to `max_sites` × `max_site_mb` per user, 1000 MiB at the defaults). The free space must stay above
`store.host_min_free_gb` (100 GB) plus the sites you expect, and the free inodes above 2 × `max_site_files` + 10 000;
below either every publish answers 507 `sites-full`. **Needs the host owner's approval.** (Read-only.)

```sh
df -h /var/lib/halugraph
df -i /var/lib/halugraph
```

**3. The owner: the publish zone and its certificate** — step 8, "The publish zone `halugraph.cc`", items 1–6 (the zone,
SSL/TLS, the Origin CA certificate for `halugraph.cc, *.halugraph.cc`, caching and the features off, the mail records,
Authenticated Origin Pulls), and the Public Suffix List request (step 0). Not the DNS records yet.

**4. The vhost** (step 9, "The publish vhost"; ornio runs the ranges variant next to `halugraph-cf-ranges.conf`, the
other one is `apache/halugraph-publish.conf`). **Needs the host owner's approval.**

```sh
sudo install -m 0644 -o root -g root /path/to/origin-halugraph.cc.pem /etc/halugraph/tls/
sudo install -m 0600 -o root -g root /path/to/origin-halugraph.cc.key /etc/halugraph/tls/
sudo install -m 0644 -o root -g root ~/halugraph-build/deploy/ornio/apache/halugraph-publish-cf-ranges.conf /etc/apache2/sites-available/halugraph-publish.conf
sudo a2ensite halugraph-publish
sudo apache2ctl configtest
sudo systemctl reload apache2
```

**5. The owner: the DNS records** — step 8, item 7: proxied `A` (and `AAAA`) records for `halugraph.cc` and `*`.

**6. The configuration.** **Needs the host owner's approval.** Add the shipped `cloud.yaml`'s two lines after
`preview_same_site`: `publish_domain: halugraph.cc` and ornio's `publishing: { access: everyone }` — the host owner's
decision of 2026-10-02: every allowed user may publish unless their ACL entry says `publish: false` (with the comment
lines under it). With `access: acl` instead (the code's default), also put `publish: true` on each ACL entry that may
publish. Then restart the gateway: workspaces keep running, open pages reconnect.

```sh
sudoedit /etc/halugraph/cloud.yaml            # publish_domain: halugraph.cc and publishing: { access: everyone }
sudoedit /etc/halugraph/acl.yaml              # only with access: acl — publish: true on each entry that may publish
sudo halugraph-cloud acl check
sudo systemctl restart halugraph-gateway.service
```

**7. doctor.** **Needs the host owner's approval.** Every publishing finding passes, except that `publish-config`
warns with `access: everyone` ("until halugraph.cc is on the Public Suffix List in stable browsers, every user's site
is one site"): on ornio that warning is expected — the owner's decision — so doctor exits 2.

```sh
sudo halugraph-cloud doctor --no-probe
```

**8. The checks** — step 10's "Published sites" lines (read-only), then the checklist item "Published sites":

```sh
curl -sI https://halugraph.cc/ | grep -iE '^(HTTP|location|cf-ray)'                                     # 302 to https://halugraph.com/ while nothing is featured; with a pin: 200 text/html (spec §13.16)
curl -sI https://doctor.halugraph.cc/hlg-cache-probe.js | grep -iE '^(HTTP|cache-control|etag|cf-cache-status|set-cookie)'   # twice: 200, no-cache, the same etag, never HIT, no set-cookie
curl -sv --connect-timeout 5 --resolve halugraph.cc:443:<the host's public address> https://halugraph.cc/ 2>&1 | grep -iE 'alert|certificate required|HTTP/'   # 403 or a failed handshake
```

**Turning it off**: remove `publish_domain` (and `publishing`) from `cloud.yaml` and restart the gateway
(**Needs the host owner's approval.**): every host of `halugraph.cc` then answers 421, and `/var/lib/halugraph/sites/`
is kept — setting it again serves the same sites. A rollback to a release from before publishing needs the same edit
first, and every `publish:` line out of `acl.yaml` too ("Rollback", step 7).

---

## Featured works on a running install

Featured works (spec §13.16) come with the release: no vhost, systemd unit, Cloudflare or DNS change. The apex records
of `halugraph.cc` are proxied already (step 8, item 7), and the publish zone's Cache Rule, Rocket Loader, Email
Obfuscation and Zaraz are as step 8 sets them; never add a cache exception for the apex. `https://halugraph.cc/` keeps
its 302 until an administrator pins a work on the admin page's **Featured works** card (or `sites pin`, "Operating").
One optional key, `publishing.max_featured` (default 50, 0…200; 0 turns the page off and keeps the pins): leave it out
of `cloud.yaml` unless you need it, and remove it before a rollback to an older release ("Rollback", step 7). After the
release, `sudo halugraph-cloud doctor --no-probe` checks the apex (`e2e-publish-apex`: the 302, the Featured page, or a
503 warning) and `featured.json` (`sites-dir`); then step 10's apex lines and the checklist's *(featured)* items.

**What to measure** (spec §13.12's *(featured)* rows; write the answers there; nothing here needs root): through
Cloudflare, the time to the hero's poster and to its frame's `load` (desktop, and a phone on 4G), `cf-cache-status`,
a 304 on reload and the script hash unchanged; the bytes of a first visit with the largest pinned hero, and whether
`site` 429s or 503s show inside the hero while 12 pins load; one live work on a phone while switching cards ten times
quickly (memory, WebGL contexts); that the auto-started hero stays silent in Chrome, Safari and Firefox; whether an
auto-started hero takes focus, and the one-time focus return; ⛶ on iPad Safari, iPhone Safari (full window), Android
Chrome and a desktop; `history.back()` inside the hero; Safari frames the user host's 404 page; the link previews of
`https://halugraph.cc/` (X, Slack, Discord, WhatsApp, LinkedIn, Facebook); the page with 50 pins (its size, the
gateway's CPU per build, the time to make 50 cards after a restart); and the sizes of real `og-image.png` pictures
against the 4 MiB cap.

---

## Emergency takedown

When a published site must go **now** (phishing, malware, a legal demand), fastest first; the block is the one that
lasts:

* **At Cloudflare** (the owner; instant at the edge, nothing changes on the host): Security → WAF → Custom rules → a
  rule with the expression `(http.host eq "<login>.halugraph.cc")` and the action **Block**. Remove it once the site
  is blocked or unpublished in halugraph.
* **Every site at once**: the publish vhost off (`halugraph.com` and the previews keep working; `a2ensite` brings it
  back). **Needs the host owner's approval.**

```sh
sudo a2dissite halugraph-publish && sudo systemctl reload apache2
```

* **In halugraph, lasting** (what the admin page's **Block publishing** and **Unpublish** do; the gateway sees it
  within 1 s, and the next request gets 404): a block takes all of that user's sites offline (kept) and refuses their
  publishing until `sites unblock`; an unpublish takes one site down and keeps its copy 30 days as evidence (`--purge`:
  deleted at the next sweep — content that must not be kept). A takedown goes on even when its host-audit line cannot
  be written (it says so, and the system journal gets it). **Needs the host owner's approval.**

```sh
sudo halugraph-cloud sites block <login> --reason "phishing, report #123"
sudo halugraph-cloud sites unpublish <login> <slug> --reason "phishing, report #123"
sudo halugraph-cloud sites list
```

* *(featured, spec §13.16)* **A featured work stays on the apex** after a rule on `<login>.halugraph.cc` or
  `a2dissite`: its poster, title and description are served by `https://halugraph.cc/` itself. **Unpin** it first — the
  admin page's **Featured works** card (instant), or the command below — or unpublish / block it (both unpin). With no
  disk write possible, also block `(http.host eq "halugraph.cc")` at Cloudflare, like the rule above. Never add a
  Cloudflare cache exception for `halugraph.cc` or `/_/featured/`: an unpinned work's picture must be gone within 5
  minutes. **Needs the host owner's approval.**

```sh
sudo halugraph-cloud sites unpin <login> <slug>
sudo halugraph-cloud sites featured
```

---

## Network limits and blocked names on a running install

What it does (spec §13.4): every workspace gets at most `net_down_mbit` from the internet and `net_up_mbit` to it
(ornio: 100 Mbit/s down and 20 up on its 1000 / 500 line — the uplink once set, "The uplink cap" below), shaped with
`tc` on its bridge `hlg<n>` and, for the uplink, on its container's own `eth0` inside the container's network
namespace; the traffic between the host and a workspace — the editor, previews, downloads, publishing — is not
counted. And no workspace reaches the current addresses of `firewall.extra_blocked_hosts` (`fg.nilware.io`,
`tkd.nilware.io`): wsd looks them up every 60 s, follows a dynamic address that moves (one journal line
`blocked-host-changed` each time), and keeps the last addresses blocked while the lookups fail. **Release first**: a
release from before these keys refuses them.

Read-only, your own user — every module must say `ok`, `nsenter` print its version and `accept_source_route` be 0:

```sh
tc -V
for m in sch_htb sch_fq_codel cls_u32; do modprobe -n -q $m && echo "$m ok" || echo "$m MISSING"; done
nsenter --version
sysctl net.ipv4.conf.all.accept_source_route
getent ahostsv4 fg.nilware.io tkd.nilware.io
```

Before any cap is set, a real install and check: `doctor`'s probe workspace installs wsd's `tc` tree on its own bridge
and, for the uplink, inside its target container's network namespace, and reads both back with wsd's parser (the
parser's fixtures were written from iproute2's code, not captured on ornio — if ornio's `tc` / `ip` print differently,
every capped start would fail and the 60 s check would stop capped workspaces). `probe:net-limits` must pass (a
direction with no cap configured yet only warns). **Needs the host owner's approval.**

```sh
sudo halugraph-cloud doctor
```

For spec §13.11's open items, the raw output — the bridge's and, through `nsenter`, the container's — can be captured
into `shaping.test.ts`'s fixture with the net suite from a checkout of this release (`HALUGRAPH_TEST_NET=1
HALUGRAPH_TEST_TC_CAPTURE=<file>`, as root; it needs the workspace image) — the owner's call, not a step of this
install.

Then the configuration, and wsd and the gateway restarted (workspaces keep running).
**Needs the host owner's approval.** In `/etc/halugraph/cloud.yaml` add `extra_blocked_hosts: [fg.nilware.io, tkd.nilware.io]` to `firewall:`
(keep `extra_blocked`), `net_down_mbit: 100, net_up_mbit: 20` to `limits:` and `net_down_mbit: 1000, net_up_mbit: 500`
to `limits_max:` (as in `deploy/ornio/cloud.yaml`; an install that already runs `net_down_mbit`: "The uplink cap"
below); `doctor --no-probe` checks the file before the restart:

```sh
sudoedit /etc/halugraph/cloud.yaml
sudo halugraph-cloud doctor --no-probe
sudo systemctl restart halugraph-wsd.service halugraph-gateway.service
sudo halugraph-cloud doctor --no-probe
sudo iptables -S HLG-HOSTS
sudo journalctl -u halugraph-wsd --since -5min | grep -E 'blocked-host-changed|blocked host|network limits|cloud-net-limits-missing'
```

`doctor`'s `blocked-hosts`, `net-modules` and `net-limits` must pass; `iptables -S HLG-HOSTS` lists `-A HLG-HOSTS -d
<each address>/32 -j DROP` and last `-A HLG-HOSTS -j RETURN`, and `iptables -S HLG-FWD` starts with `-A HLG-FWD -j
HLG-HOSTS` (above its ESTABLISHED return: a connection opened before an address was blocked is cut too). An address
that moved stays blocked 10 min after it was last seen; `1.1.1.1` / `9.9.9.9` and private addresses are never blocked
(`ignores …` in `blocked-hosts`). A running workspace gets its caps at its **next start** (`net-limits` warns until then): **Restart
workspace** in the UI, its idle stop, or `sudo halugraph-cloud workspaces stop <login>`; then `sudo tc -s qdisc show dev
hlg<n>` and the `nsenter` lines of step 10. An ACL entry may give one user other caps (`net_down_mbit` / `net_up_mbit`,
within `limits_max`), also at that user's next start.

**The uplink cap** (from this release on). wsd caps the uplink on each workspace container's own `eth0`, inside the
container's network namespace, so ornio can run `net_up_mbit: 20` (the owner's 100 down / 20 up) although its kernel
has no IFB. **Release first.** Read-only, as your own user: the `for` line, `nsenter --version` and the `sysctl` line
above. Then the probe (it must pass for both trees), the edit (add `net_up_mbit: 20` to `limits:`, as in
`deploy/ornio/cloud.yaml`), the check of the file, both units restarted, a test start of your own workspace (stop it,
then open it in the browser), the journal (it must print nothing: it looks for failures only, not for the restart's own
`wsd: stopping: …` lines), `doctor` again (`net-limits` passes for your workspace; the others warn "without its uplink
limit" until they restart) and the class by hand (`rate 20Mbit`).
**Needs the host owner's approval.**

```sh
sudo halugraph-cloud doctor                      # net-modules passes; probe:net-limits passes for both trees
sudoedit /etc/halugraph/cloud.yaml               # limits: add net_up_mbit: 20 (as in deploy/ornio/cloud.yaml)
sudo halugraph-cloud doctor --no-probe           # the file parses; net-modules checks nsenter, source routing, docker.dns
sudo systemctl restart halugraph-wsd.service halugraph-gateway.service
sudo halugraph-cloud workspaces stop <your login>                       # then open your workspace in the browser
sudo journalctl -u halugraph-wsd --since -5min | grep -E 'cloud-net-limits-missing|network limits of workspace|without its network limits|could not be inspected|not listed yet|limits (check|round) failed|still under way'   # expect nothing
sudo halugraph-cloud doctor --no-probe           # net-limits passes for your workspace; the others warn "without its uplink limit"
sudo nsenter --net="$(sudo docker inspect -f '{{.NetworkSettings.SandboxKey}}' hlg-ws-<n>)" tc -s class show dev eth0   # class 1:20 rate 20Mbit
```

Restart both: the gateway sends the new cap, and wsd refuses a start without it only once it has read the file; wsd's
restart lets starts in flight finish (≤ 5 min). A running workspace gets the cap at its next start (Restart
workspace, its idle stop, or `sudo halugraph-cloud workspaces stop <login>`);
`sudo halugraph-cloud workspaces stop --outdated --grace 10m` restarts those still on the previous release's image with
both at once (the owner's call).

**Undo** (if the test start fails or users report trouble): remove `net_up_mbit` from `limits:` (and every
`net_up_mbit:` from `/etc/halugraph/acl.yaml`), check the file, restart both. Workspaces started with the cap keep it
until their next start (lifting it by hand is pointless: wsd's round puts the tree back while the network is labelled
with it). **Needs the host owner's approval.**

```sh
sudoedit /etc/halugraph/cloud.yaml               # remove net_up_mbit from limits (and every net_up_mbit: from /etc/halugraph/acl.yaml)
sudo halugraph-cloud doctor --no-probe
sudo systemctl restart halugraph-wsd.service halugraph-gateway.service
```

**Rollback** to a release without these keys: remove `extra_blocked_hosts` and the four `net_*_mbit` keys from
`cloud.yaml` and every `net_*_mbit` line from `acl.yaml` first (the older gateway and wsd refuse them;
`release.sh --rollback` checks it). The older wsd rebuilds `HLG-FWD` without the jump; `sudo iptables -F HLG-HOSTS &&
sudo iptables -X HLG-HOSTS` removes the chain. A capped workspace that keeps running keeps its caps until it stops
(the older wsd does not know them). To a release that caps the uplink through an IFB (step 7) remove `net_up_mbit`
first — `release.sh --rollback` refuses until you do. To lift a running workspace's caps by hand:
`sudo tc qdisc del dev hlg<n> root` (downlink) and
`sudo nsenter --net="$(sudo docker inspect -f '{{.NetworkSettings.SandboxKey}}' hlg-ws-<n>)" tc qdisc del dev eth0 root`
(uplink) — wsd's 60 s round puts them back while the workspace's network is labelled with them, so restart the
workspace without the cap instead.

## Project archives on a running install

Download .zip and New project → Start from → **Upload a .zip** (spec §13.15) come with the release: no package, unit,
vhost, credential or configuration. **Release first**: the two optional `limits` keys (`max_zip_upload_mb`, 1 … 95,
default 95; `download_gb_per_day`, 1 … 1000, default 10 — DEPLOY.md) are refused as unknown by an older release, so
they go into `cloud.yaml` only once this release runs, and out again before a rollback. A workspace started before the
release has no archive routes: its downloads and uploads end `outdated` ("your workspace runs an older halugraph …")
until the user restarts it from the dashboard.

**Checks by hand**, in a browser, as an ordinary user:

- [ ] A project with an exec script (`tools/cmd/halugraph-client`), a commit and an uncommitted edit → the dashboard's ⋮
      → Download .zip…: the dialog counts files and history, then **Download**; the file is `<slug>-<yyyymmdd>-<hhmm>.zip`.
      On Linux or macOS: `unzip <file> -d /tmp/p && cd /tmp/p/<stem> && git status && git log --oneline | head` — the
      same changes and commits as the workspace; `ls .git/hooks` fails (there are none); `git config --list --local`
      shows only the format keys, remotes and branches.
- [ ] **Windows, Explorer's Extract all** (the owner, once per release that touches `src/cloud/zip/`): right-click the
      downloaded `.zip` → **Extract all** into a short folder (`C:\p`); every file is there, also names with non-Latin
      letters; in Git Bash in `C:\p\<stem>`: `git config core.fileMode false`, then `git status` lists the same changes
      as the workspace (a link arrives as a small text file holding its target, which `core.symlinks=false` expects);
      `halugraph C:\p\<stem>` opens the project. `tar.exe -xf` is checked by the suite (`src/cloud/zip/unpack.test.ts`
      through `scripts/win-test.mjs`), Explorer only by hand.
- [ ] New project → Start from → Upload a .zip with that file (any name): "Uploading … %", then "Unpacking and
      checking …", then the project; History shows the commits; the first Push asks where to send it.
- [ ] A `.zip` whose `.claude/settings.json` was edited: the dialog ends with the agent-files warning; the project's
      Agent panel shows the note until **Hide this note**.

**What to measure** (spec §13.12's *(zip)* rows; write the answers into §13.12's table; nothing here needs root):

- a 95 MiB `PUT` from a home connection through Cloudflare (the dashboard's upload of a 95 MiB `.zip`): does
  Cloudflare buffer it before forwarding, and how long does it take (the 20-minute `PUT` deadline, the gateway's
  15-minute request timeout);
- whether the body reaches the origin with `Content-Length` or chunked (HTTP/2 to Cloudflare): the gateway's journal
  line of the `PUT`;
- an origin reset of a streaming download (stop the workspace mid-download from a second tab): does the browser report
  a failed download, or does Cloudflare / Apache end the response cleanly (then docs/user gains "open the .zip once");
- a download that pauses 100–120 s mid-stream (the first pass over a large project on a cold volume): cut by
  Cloudflare or not;
- time to the first byte and the throughput of a 2 GB download through Cloudflare and Apache;
- the supervisor's first pass over a 200 000-entry project on a cold loop-mounted volume (the check's 95 s);
- a delta-bomb `.zip` (the suite's `deltaBombPack`, `src/cloud/workspace/testZipFakes.ts`) uploaded into a real
  workspace: the capped git dies, the supervisor, the agent and the project servers live.

## halugraph AI

halugraph AI (spec §13.17) gives OpenCode in the workspaces Google's Gemini, paid for by the owner, through its own service,
`halugraph-ai.service` (user `halugraph-ai`), which holds Google's key. The gateway never handles model traffic, and its
unit does not change. A site without an `ai:` block in `/etc/halugraph/cloud.yaml` has no halugraph AI. halugraph.com has had it
since 2026-12-30, with `model: gemini-3.8-flash`; the shipped `cloud.yaml` lists two newer models. Steps 1 to 7 turn it on for the
first time; **From one model to two on a running site** is below them.
**The key is the owner's alone:** no agent writes, reads or uses it, and the first trial with the real key is the
owner's, at the owner's terminal. Every root block below is run by the owner, in this order.

**1. The release first** (step 7 above). Nothing changes until `ai:` is configured: wsd makes its run folder
traversable for the broker (`/run/halugraph-wsd` 0751, `/run/halugraph-wsd/ws` 0711: others may pass, not list). Each
workspace's `ai/` — where the broker binds its socket — and with it the workspace's forwarder come only once the user
`halugraph-ai` exists (step 4): wsd makes it at each workspace start, owned by that user with
the workspace's gid, 0710, so only the broker and the workspace's own user get in (not `www-data`, not the gateway's
user). A release older than halugraph AI refuses `ai:` and `ai_daily_usd`. `doctor`'s `ai-run-dir` warns for
workspaces started before step 4 until they restart.

**2. IPv6 first** (read-only, your own user). If `ip -6 route show default` prints nothing, ornio has no IPv6 route
to Google: write `upstream_ip: ipv4` in step 5 and restrict the key to ornio's IPv4 address in step 3 instead —
weaker, because every workspace leaves through that address too (`doctor`'s `ai-ipv6` fails with `ipv6` and no route).
The last line prints one of ornio's IPv6 addresses. Step 3 needs its network: the first four groups, then `::/64`
(`2001:db8:1:2:a1b2:c3d4:e5f6:1` → `2001:db8:1:2::/64`).

```sh
ip -6 route show default
getent ahostsv6 generativelanguage.googleapis.com
curl -6 -s https://ifconfig.co
```

**3. The owner, at Google** (AI Studio / Cloud Console, the paid project), in this order:

- **Billing: check the account's tier first.** The shipped `cloud.yaml` says `daily_usd_total: 25`: 25 × 31 = $775 a month at
  most. Tier 1 pauses the whole billing account at **$250 a month**, every project of it, and allows **$10 per 10 minutes**
  (past it Google answers 429, which halugraph AI passes on as its retried `upstream-rate`); Tier 2 at **$2,000**. On Tier 1
  write `daily_usd_total: 8` (8 × 31 = $248), or halugraph AI can stop for everyone before the month ends. The code's
  default is 15.
- **The key**: create it; API restriction → the Generative Language API; application restriction → IP addresses → the **/64
  network** of step 2, not the one address: the host's temporary IPv6 addresses change after some hours or days, and Google
  would then refuse the key. Workspaces cannot use it (they leave through the IPv4 address); other machines in the same network
  could. If the provider gives the line a new network, the restriction must follow.
- **Backstops**: a **monthly spend cap** a little above a full month at this budget and below the tier's own (with $775 for
  example $800; on Tier 1 at most $250), a **daily request quota of 5 000** ("GenerateContent requests per day") for each
  model, and **budget alerts at 50 / 90 / 100 %** of that month.
- AI Studio's "Logs and datasets" off for the project. Both models available to the project (its rate-limit page).

**4. The user, the tmpfiles snippet, the credential, the unit.** **Needs the host owner's approval.** The gateway's user
joins group `halugraph-ai` (the broker's control socket; it takes effect at the gateway's restart in step 5), while
`halugraph-ai` stays out of group `halugraph` (which reaches `wsd.sock`). The tmpfiles snippet makes wsd's run folder at
boot with wsd's own modes, before either unit starts. The key is pasted on stdin (paste it, Enter, Ctrl+D), never typed
as an argument; the file is root 0400 and only `halugraph-ai.service` loads it. The release's `halugraph-wsd.service`
goes in with the broker's unit (only its comment changed: the modes wsd sets now), so `release.sh` stops flagging it;
step 5's `daemon-reload` reads both, and wsd need not restart.

```sh
sudo useradd --system --user-group --home-dir /var/lib/halugraph-ai --no-create-home --shell /usr/sbin/nologin halugraph-ai
sudo usermod -aG halugraph-ai halugraph
sudo install -m 0644 /opt/halugraph/current/deploy/ornio/tmpfiles/halugraph.conf /etc/tmpfiles.d/halugraph.conf
sudo systemd-tmpfiles --create /etc/tmpfiles.d/halugraph.conf
sudo sh -c 'umask 077; cat > /etc/halugraph/credentials/gemini-api-key.new'    # paste the key, Enter, Ctrl+D
sudo chmod 0400 /etc/halugraph/credentials/gemini-api-key.new
sudo mv /etc/halugraph/credentials/gemini-api-key.new /etc/halugraph/credentials/gemini-api-key
sudo install -m 0644 /opt/halugraph/current/deploy/ornio/systemd/halugraph-ai.service /etc/systemd/system/halugraph-ai.service
sudo install -m 0644 /opt/halugraph/current/deploy/ornio/systemd/halugraph-wsd.service /etc/systemd/system/halugraph-wsd.service
```

**5. The configuration.** **Needs the host owner's approval.** Add the `ai:` block of `deploy/ornio/cloud.yaml` (spec
§13.9) to `/etc/halugraph/cloud.yaml`: `access: everyone`, `daily_usd_per_user: 10`, `daily_usd_total: 25` (step 3; 8 on
Tier 1), two `models`, `upstream_ip: ipv6` (or `ipv4`, step 2) and their prices. **Compare the prices with Google's page**
(https://aistudio.google.com/docs/pricing, paid tier, Standard, read 2026-12-30; USD per 1M tokens):

| model | input | output | cached input | cache write, from 2027-01-12 |
|---|---|---|---|---|
| Gemini Helium | 1.50 | 7.50 | 0.075 | 1.875 |
| Gemini 4 Carbon | 4.00 | 20.00 | 0.20 | 5.00 |

From 2027-01-12 Google bills cache writes at 1.25 times the input price on all Gemini 4 models, Gemini Helium included. So each
model has two lines:

- `{ model: gemini-helium, from: 2026-12-18, input: 1.50, output: 7.50, cached_input: 0.075 }`
- `{ model: gemini-helium, from: 2027-01-12, input: 1.50, output: 7.50, cached_input: 0.075, cache_write: 1.875 }`
- `{ model: gemini-4-carbon, from: 2026-12-01, input: 4.00, output: 20.00, cached_input: 0.20 }`
- `{ model: gemini-4-carbon, from: 2027-01-12, input: 4.00, output: 20.00, cached_input: 0.20, cache_write: 5.00 }`

When Google changes a price, add a line with the `model` and the new `from`. A site that keeps `gemini-3.8-flash` needs two lines
for it: 0.75 / 3.75 / 0.075 from 2026-09-02 and 1.50 / 7.50 / 0.15 from 2027-01-01; without the second the meter counts half the
real cost.

```sh
sudoedit /etc/halugraph/cloud.yaml               # the ai: block of deploy/ornio/cloud.yaml
```

**The preflight**, before users can reach the models. Only the owner runs it: it calls Google with the real key and costs a
little (at most about $0.20 for both models, which halugraph does not meter). Go on only if it says `pass` for each model;
the other answers are explained in "From one model to two on a running site". **Needs the host owner's approval.**

```sh
sudo halugraph-cloud ai preflight --key-file /etc/halugraph/credentials/gemini-api-key
```

Then **doctor before any restart**, the broker enabled and started, the gateway restarted (it picks up its new group;
workspaces keep running, open pages reconnect), and doctor again. **Needs the host owner's approval.**

```sh
sudo halugraph-cloud doctor --no-probe           # ai-config, cred:gemini-api-key, ai-groups, ai-run-dir, ai-ipv6: no fail
sudo systemctl daemon-reload
sudo systemctl enable --now halugraph-ai.service
sudo systemctl restart halugraph-gateway.service  # picks up the group membership
sudo halugraph-cloud doctor --no-probe           # ai-service, ai-broker: pass
```

The first doctor (before `enable --now`) has warnings and no failure: `ai-service` (inactive), `ai-broker` (does not
answer), `ai-groups` (the running gateway is not in group `halugraph-ai` yet) and possibly `ai-run-dir` for workspaces
started before step 4 (no `ai/` folder yet: they get it when they restart). Only `ai-config`, `cred:gemini-api-key`, `ai-groups`, `ai-run-dir` and `ai-ipv6` can fail.

Workspaces get halugraph AI at their next start; the dashboard's card and the Agent panel say "restart your workspace
to get it" until then.

**6. The facts of spec §13.12**, measured once, by hand, before the first trial (write the answers into §13.12's
table): the broker's state, the folders' modes, its listeners, Google's IPv6 address and route, a workspace's
`connect()` to its socket, and that no other host account gets one (`EACCES` for `www-data` and for `halugraph`, the
gateway's user). **Needs the host owner's approval.**

```sh
systemctl is-active halugraph-ai; sudo ls -la /run/halugraph-wsd /run/halugraph-wsd/ws /run/halugraph-wsd/ws/<n>/ai
grep gemini.sock /proc/net/unix; getent ahostsv6 generativelanguage.googleapis.com; ip -6 route show default
sudo docker exec -u <uid> hlg-ws-<n> node -e "require('net').connect('/run/halugraph/ai/gemini.sock').on('connect',()=>{console.log('ok');process.exit(0)}).on('error',e=>{console.log(e.code);process.exit(1)})"
for u in www-data halugraph; do sudo -u "$u" node -e "require('net').connect('/run/halugraph-wsd/ws/<n>/ai/gemini.sock').on('connect',()=>{console.log('REACHABLE');process.exit(1)}).on('error',e=>{console.log(e.code);process.exit(0)})"; done   # EACCES twice
```

**7. The owner's first trial** (the owner's own workspace, the real key):

- [ ] Restart your workspace; Agent panel: OpenCode → *Model for OpenCode* → **halugraph AI** → **Start**; the tab reads
      "OpenCode · halugraph AI".
- [ ] Ask it to read a picture of the project and to compile; the dashboard's halugraph AI card counts up.
- [ ] `journalctl -u halugraph-ai | grep 'ai: '` shows one line per request — amounts, never contents.
- [ ] Press Esc once in the middle of an answer and note its `charged-as-reserved` line; the admin page's halugraph AI
      card shows it, and its "input above the bound" stays 0.
- [ ] Compare with Google's console over a whole week, never per day: Google's days follow Pacific time, 7–8 h off UTC.
- [ ] If OpenCode shows "Gemini: Requests ending with a model turn …" or a function-response error, note it for spec
      §13.12, with what Google billed for the cancelled answer.

**From one model to two on a running site.** A release alone changes nothing: a site with a single `model:` stays as it is
until its owner does this. The running release must be 0.1.0-f748f3d or later (an older one refuses `models:`); choosing
a model in the Agent panel came later, with the release that ships this section.

**The old model stays in the list for now, as the last entry.** A project that is open keeps the old model's name until its workspace
restarts, and many have halugraph AI running, because it starts by itself. Without that entry their next step is refused ("halugraph AI
offers … only"), and only **Restart workspace**, which ends the user's terminals, helps. The last step below takes it out.

*The preflight, on a copy.* Users notice nothing. In the copy, replace `model:` and `thinking:` with

```yaml
  models:
    - { model: gemini-helium, thinking: medium }
    - { model: gemini-4-carbon, thinking: medium, note: "strongest reasoning" }
    - { model: gemini-3.8-flash, thinking: medium }     # the old one, until open projects have restarted
```

and add the four price lines of `deploy/ornio/cloud.yaml`. Keep the site's own budgets and **both** price lines of `gemini-3.8-flash`, from
2026-09-02 and from 2027-01-01 (step 5). **Compare the prices with Google's page first** (step 5). At Google, all three models must be
available to the project, each with its daily request quota (step 3). Only the owner runs the preflight: it uses the real key and costs at most
about $0.25 for the three. **Needs the host owner's approval.**

Best on or after 2027-01-01. The panel compares each model with the cheapest one, and until 2026-12-31 that is Gemini 3.8 Flash at half the
price: Gemini Helium would read "about 2×" and Gemini 4 Carbon "about 5.3×" as fast. From 2027-01-01 it is 1 and 2.7.

```sh
sudo install -m 0600 /etc/halugraph/cloud.yaml /root/cloud-new-models.yaml
sudoedit /root/cloud-new-models.yaml             # the three models instead of model: and thinking:, and the price lines
sudo halugraph-cloud ai preflight --key-file /etc/halugraph/credentials/gemini-api-key --config /root/cloud-new-models.yaml
```

It prints one line per model:

| it says | then |
|---|---|
| `pass` for each model | go on |
| Google requires ids on function calls and responses | stop: tool steps would fail with that model, and halugraph AI needs a change first |
| inconclusive, with Google's message | stop and read the message: a model the project may not use, a quota, the key's restriction |

*The switch.* Doctor reads the copy first: `ai-config` names the three models, each with today's price, and `ai-broker` warns that the
broker still runs the old one. `diff` shows changes in `ai:` only. The broker finishes the requests in flight (30 s at
most), then the gateway restarts; workspaces keep running and the day's spending goes on. The old file is kept once: a second run does
not overwrite it. **Needs the host owner's approval.**

```sh
sudo halugraph-cloud doctor --no-probe --config /root/cloud-new-models.yaml
sudo diff /etc/halugraph/cloud.yaml /root/cloud-new-models.yaml
sudo test -e /etc/halugraph/cloud.yaml.before-models || sudo cp -p /etc/halugraph/cloud.yaml /etc/halugraph/cloud.yaml.before-models
sudo install -o root -g halugraph -m 0640 /root/cloud-new-models.yaml /etc/halugraph/cloud.yaml
sudo systemctl restart halugraph-ai.service
sudo systemctl restart halugraph-gateway.service
sudo halugraph-cloud doctor --no-probe           # ai-config and ai-broker: pass, with the three models
```

Projects that are open go on with Gemini 3.8 Flash; after a restart of its workspace a project offers all three and starts with Gemini Helium.

*A look.* In your own workspace, after **Restart workspace**: the Agent panel offers the three models; let each new one read a file, read a
picture, run a command and compile. The journal's lines name the model, and the day's use has a `by model:` part. AI Studio's
Logs page must show none of these requests. After 2027-01-12 compare a week of Google's bill per model with these numbers.
**Needs the host owner's approval.**

```sh
journalctl -u halugraph-ai --since today | grep 'ai: '
sudo halugraph-cloud ai usage                    # today, UTC
```

*The old model goes*, some days later, when `ai usage` shows next to no `gemini-3.8-flash` any more. In a fresh copy take out its entry in
`models:`; its price lines may stay. Who still has it open is refused at the next step and offered **Restart workspace**.
**Needs the host owner's approval.**

```sh
sudo install -m 0600 /etc/halugraph/cloud.yaml /root/cloud-new-models.yaml
sudoedit /root/cloud-new-models.yaml             # without gemini-3.8-flash in models:
sudo halugraph-cloud doctor --no-probe --config /root/cloud-new-models.yaml
sudo diff /etc/halugraph/cloud.yaml /root/cloud-new-models.yaml
sudo install -o root -g halugraph -m 0640 /root/cloud-new-models.yaml /etc/halugraph/cloud.yaml
sudo systemctl restart halugraph-ai.service
sudo systemctl restart halugraph-gateway.service
sudo halugraph-cloud doctor --no-probe           # ai-config and ai-broker: pass, with both models
```

*Back to one model.* **This interrupts people:** every session on a model that is not in the old file is refused at its next step until its
workspace restarts. Without a hurry, do it as above instead: a copy with `gemini-3.8-flash` as the **first** entry (the default) and the other
two after it, and some days later a copy without those. At once: the old file and the same restarts. Doctor reads the old file first: it
needs today's price for its model (for `gemini-3.8-flash` the line from 2027-01-01). Remembered choices are dropped without a message.
**Needs the host owner's approval.**

```sh
sudo halugraph-cloud doctor --no-probe --config /etc/halugraph/cloud.yaml.before-models
sudo install -o root -g halugraph -m 0640 /etc/halugraph/cloud.yaml.before-models /etc/halugraph/cloud.yaml
sudo systemctl restart halugraph-ai.service
sudo systemctl restart halugraph-gateway.service
sudo halugraph-cloud doctor --no-probe
sudo rm /etc/halugraph/cloud.yaml.before-models  # it is the live file now; the next switch keeps a new one
```

**Rotating the key**: create the new key at Google (the same restrictions), write it with the `.new` + `mv` lines of
step 4, check, restart the broker, then revoke the old key at Google. **Needs the host owner's approval.**

```sh
sudo sh -c 'umask 077; cat > /etc/halugraph/credentials/gemini-api-key.new'    # paste the new key, Enter, Ctrl+D
sudo chmod 0400 /etc/halugraph/credentials/gemini-api-key.new
sudo mv /etc/halugraph/credentials/gemini-api-key.new /etc/halugraph/credentials/gemini-api-key
sudo halugraph-cloud doctor --no-probe
sudo systemctl restart halugraph-ai
```

**Turning it off.** For the day or longer: `daily_usd_per_user: 0` (`sudoedit`), then `sudo systemctl restart
halugraph-ai` — users see "halugraph AI is off on this site right now"; the card shows halugraph AI as off (Start off
for it) until the gateway restarts too (it reads `cloud.yaml` at its start), which hides the option. (Stopping the
unit instead gives them "halugraph AI cannot be reached right now", which OpenCode retries.) For good: disable and stop
the unit, revoke the key at Google, shred the file, remove `ai:`. **Needs the host owner's approval.**

```sh
sudoedit /etc/halugraph/cloud.yaml               # off for now: daily_usd_per_user: 0 — for good: remove the ai: block
sudo systemctl restart halugraph-ai              # off for now
sudo systemctl disable --now halugraph-ai        # for good, then revoke the key at Google
sudo shred -u /etc/halugraph/credentials/gemini-api-key
sudo systemctl restart halugraph-gateway.service # for good, once ai: is gone
```

**A damaged usage file.** The admin card and `doctor`'s `ai-usage` say so; halugraph AI stays closed for everyone until
00:00 UTC (the day's file starts used up: fail closed). To reopen the day at $0 — the operator's decision, recorded in
the audit log as `ai-usage-reset` — look first, then stop the broker, remove today's file (the damaged copy
`usage-<today>.damaged-<n>.json` stays) and start it. **Needs the host owner's approval.**

```sh
sudo halugraph-cloud ai usage --day <today>
sudo systemctl stop halugraph-ai
sudo rm /var/lib/halugraph-ai/usage-<today>.json
sudo systemctl start halugraph-ai
```

**Operating**: `sudo halugraph-cloud ai usage --day <YYYY-MM-DD> [--json]` (a day's totals and users, read-only);
`journalctl -u halugraph-ai` (one line per request, refusals summed up per minute); the admin page's halugraph AI card
and its "AI today" column; per-user budgets in `acl.yaml` (`ai_daily_usd: 0` turns it off for one user, `default` gives
the default — with `access: acl` only those entries get it).

**Rollback** to a release from before 0.1.0-f748f3d, which knows one model only: first write one `model:` instead of
`models:`, take `cache_write` out of the prices (put its rate into `input`) and use no `thinking` of `minimal` or `xhigh`; that
release refuses them, and `release.sh --rollback` says so.

**Rollback** to a release without halugraph AI: stop and disable `halugraph-ai.service`, then remove `ai:` and every
`ai_daily_usd` (from `cloud.yaml` and `acl.yaml`) first — that release refuses both: its gateway would not start, or
would deny every login. `release.sh --rollback` refuses while the unit is enabled and the target has no broker, and
asks the target's doctor about the rest ("Rollback", step 7 above). The older wsd sets its run folder back to 0750 at its
start (harmless without the broker).

---

## A local model

halugraph AI can offer one model that runs on a computer of yours beside the Gemini models (`ai.local`, spec §13.17 *The local model*). The
broker talks to it through a unix socket on the site, `/run/halugraph-local/llm.sock`, which that computer holds open with an SSH
tunnel. The computer signs in to the site; nothing signs in to the computer, and neither needs a new open port. It may be
off at any time: people then read that the model cannot be reached, and Gemini goes on.

Before you begin: halugraph AI runs (above), the site has a release that knows `ai.local`, the model computer reaches the site over SSH, and its
model server speaks OpenAI's chat API and answers `/ready`. **Steps 1 to 4 change nothing for users**; step 5 turns it on. To take it all out, do
the undos from step 5 back to step 1. Put your own values for:

| placeholder | what |
|---|---|
| `<MODEL-UNIT>` | the model server's systemd unit on the model computer, with `.service` |
| `<MODEL-USER>` | a new system account for it, for example `model-server` |
| `<MEMORY>` | a little above the ordinary memory the model server uses at its peak (step 1 shows how to read it) |
| `<SITE-SSH>` | the site's name for SSH: its own, not one behind Cloudflare |
| `<YOU>` | your login on the site |

**1. Model computer: a wall around the model server.** It will read other people's text and pictures, so it gets an account that owns nothing, a memory
limit and no network but the computer itself. **Other computers that use this server lose it.** Copy `deploy/ornio/local-model/` of the release to the model computer and work
in that folder. The new account needs all that the server used under yours, or it does not start:

* the program and the model's files, readable: where they are in your home, move them, for example to `/opt` and `/srv/models`, and change the unit's paths;
* a folder it may write to, if the server keeps data: the drop-in's `StateDirectory=` and `HOME` lines (its home is `/nonexistent` otherwise);
* the groups of the GPU's devices, if the unit does not name them: the drop-in's `SupplementaryGroups=` line.

For `<MEMORY>`, first use the server with a long request, then read its peak in bytes. The limit counts ordinary memory only. **Memory that a GPU driver holds is not counted**, even where
it is the computer's own RAM, so the limit does not promise that the computer never runs out.

```sh
systemctl show -p MemoryCurrent -p MemoryPeak <MODEL-UNIT>
```

Then the wall. **Needs the host owner's approval.**

```sh
sudo useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin <MODEL-USER>
sudo install -D -m 0644 model-server.conf /etc/systemd/system/<MODEL-UNIT>.d/halugraph.conf
sudoedit /etc/systemd/system/<MODEL-UNIT>.d/halugraph.conf    # fill in <MODEL-USER> (twice) and <MEMORY>; the lines with # if you need them
sudo systemctl daemon-reload
sudo systemctl restart <MODEL-UNIT>
```

*Check:* the unit is `active (running)` and stays so (else `journalctl -u <MODEL-UNIT>` names what the account cannot read or write; the undo brings the old state back), the account and a number for
`MemoryMax` (`infinity`: not filled in), the denied addresses, a server that is `ready` and listens on `127.0.0.1` only, and a last line that **fails** (it shows that this computer enforces
the network rule). While the model loads, `curl` may say that it could not connect: repeat it. **Needs the host owner's approval.**

```sh
systemctl status --no-pager <MODEL-UNIT>
systemctl show -p User -p MemoryMax -p IPAddressDeny -p IPAddressAllow <MODEL-UNIT>
curl -sS http://127.0.0.1:8080/ready; echo
ss -ltn 'sport = :8080'
sudo systemd-run -q --pipe --wait -p IPAddressDeny=any -p IPAddressAllow=localhost curl -sS --max-time 5 https://example.com
```

*Undo.* **Needs the host owner's approval.**

```sh
sudo rm /etc/systemd/system/<MODEL-UNIT>.d/halugraph.conf
sudo systemctl daemon-reload
sudo systemctl restart <MODEL-UNIT>
sudo userdel <MODEL-USER>
sudo rm -rf /var/lib/model-server                # only if you used the StateDirectory= line
```

**2. Model computer: the tunnel's account and key.** The key is the only secret, and it never leaves this computer. The tunnel must know the right site from its first
connection, so first print the site's own key **on the site**, not on the model computer. (SSH on another port than 22: write `[<SITE-SSH>]:<port>` there.)

```sh
awk '{print "<SITE-SSH>", $1, $2}' /etc/ssh/ssh_host_ed25519_key.pub
```

The rest **on the model computer**. **Needs the host owner's approval.**

```sh
sudo useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin halugraph-tunnel
sudo install -d -o root -g halugraph-tunnel -m 0750 /etc/halugraph-tunnel
sudo ssh-keygen -q -t ed25519 -N '' -C halugraph-tunnel -f /etc/halugraph-tunnel/key
sudo chown halugraph-tunnel: /etc/halugraph-tunnel/key
sudo chmod 0400 /etc/halugraph-tunnel/key
sudo sh -c 'cat > /etc/halugraph-tunnel/known_hosts'                          # paste the site's line, Enter, Ctrl+D
sudo chmod 0644 /etc/halugraph-tunnel/known_hosts
```

*Check:* the key is `-r--------`, the tunnel's. The last line is what step 3 needs. **Needs the host owner's approval.**

```sh
sudo ls -l /etc/halugraph-tunnel
sudo sed 's/^/restrict,port-forwarding /' /etc/halugraph-tunnel/key.pub
```

*Undo.* **Needs the host owner's approval.**

```sh
sudo rm -r /etc/halugraph-tunnel
sudo userdel halugraph-tunnel
```

**3. Site: the account, the folder, sshd.** The folder lets in the broker (its owner) and the tunnel's account (its group), and nobody else: **never put
another account into group `halugraph-local`**, the gateway's user least of all, or it reaches the model server without the broker's checks. The password `*` matches nothing; an
account that `useradd` leaves locked could be refused by sshd. **Keep this session open until a second one has signed in, after the reload.** **Needs the host owner's approval.**

```sh
sudo useradd --system --user-group --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin halugraph-local
sudo usermod -p '*' halugraph-local
sudo install -m 0644 /opt/halugraph/current/deploy/ornio/tmpfiles/halugraph-local.conf /etc/tmpfiles.d/halugraph-local.conf
sudo systemd-tmpfiles --create /etc/tmpfiles.d/halugraph-local.conf
sudo sh -c 'cat > /etc/ssh/halugraph-local.keys'                              # paste step 2's last line, Enter, Ctrl+D
sudo chmod 0644 /etc/ssh/halugraph-local.keys
sudo sshd -T -C user=<YOU>,host=x,addr=192.0.2.1 | sudo tee /root/sshd-before > /dev/null
sudo install -m 0644 /opt/halugraph/current/deploy/ornio/sshd/halugraph-local.conf /etc/ssh/sshd_config.d/00-halugraph-local.conf
```

*Check, before sshd reads it.* `sshd -t` and `diff` print nothing: the file is valid and changes nothing for you. The last command prints `maxsessions 0`, `permitlisten none`,
`allowtcpforwarding remote`, `allowstreamlocalforwarding remote`, `streamlocalbindmask 0111`, `streamlocalbindunlink yes`, `disableforwarding no` and the
keys' file. **If any of these is different, do not reload**: run the undo below and look in `/etc/ssh` for what sets it. (The file's name begins with `00-` because sshd takes the first `Match` block that
sets an option.) `allowusers` or `allowgroups` lines, if there are any, must let the account in: add it to the line that is there, and **never add a first such line**, which would lock
everybody else out. `denyusers` and `denygroups` must not name it. **Needs the host owner's approval.**

```sh
sudo sshd -t
sudo sshd -T -C user=<YOU>,host=x,addr=192.0.2.1 | sudo diff /root/sshd-before -
sudo sshd -T -C user=halugraph-local,host=x,addr=192.0.2.1 | grep -E '^(maxsessions|permitlisten|allow|deny|streamlocal|disableforwarding|authorizedkeysfile)'
```

Only then the reload. It ends no session. **Needs the host owner's approval.**

```sh
sudo systemctl reload ssh
sudo ls -ld /run/halugraph-local                 # drwxrwx--- halugraph-ai halugraph-local
```

**Now open a second SSH session to the site as `<YOU>`, and close the first one only when that worked.** If it does not, run the undo in the first one.

*Undo.* If step 4 is done, undo it first: a tunnel that goes on trying is refused every 10 seconds, and a guard such as fail2ban may then ban its address, which can be yours too. If `userdel` says that the
account is in use, repeat it after 10 seconds. **Needs the host owner's approval.**

```sh
sudo rm /etc/ssh/sshd_config.d/00-halugraph-local.conf /etc/ssh/halugraph-local.keys
sudo sshd -t && sudo systemctl reload ssh
sudo loginctl terminate-user halugraph-local    # "not logged in" is fine
sudo pkill -u halugraph-local
sudo rm -r /etc/tmpfiles.d/halugraph-local.conf /run/halugraph-local
sudo userdel halugraph-local
```

**4. Model computer: the tunnel.** In the folder of step 1. The unit starts at boot and tries again every 10 seconds for as long as it takes.
**Needs the host owner's approval.**

```sh
sudo install -m 0644 halugraph-tunnel.service /etc/systemd/system/halugraph-tunnel.service
sudoedit /etc/systemd/system/halugraph-tunnel.service         # fill in <SITE-SSH>; another SSH or model port if yours differ
sudo systemctl daemon-reload
sudo systemctl enable --now halugraph-tunnel.service
```

*Check, on the model computer:* `active`, and no error in the journal ("remote port forwarding failed" or "Permission denied": step 3; run this step's undo while you look, because a guard such as fail2ban may ban an address that is refused again and again). The last command must **fail** with "open failed": the key runs nothing on the site.
**Needs the host owner's approval.**

```sh
systemctl is-active halugraph-tunnel; journalctl -u halugraph-tunnel -n 20 --no-pager
sudo -u halugraph-tunnel ssh -F none -o BatchMode=yes -o IdentitiesOnly=yes -i /etc/halugraph-tunnel/key -o UserKnownHostsFile=/etc/halugraph-tunnel/known_hosts -p 22 halugraph-local@<SITE-SSH> id
```

*Check, on the site:* the socket is `srw-rw-rw- halugraph-local halugraph-local`, the broker's user gets the server's `ready`, and the other two get **"Permission denied"**
or "Could not connect". If one of them gets an answer, undo step 4, then step 3. **Needs the host owner's approval.**

```sh
sudo ls -la /run/halugraph-local
sudo -u halugraph-ai curl -sS --max-time 10 --unix-socket /run/halugraph-local/llm.sock http://localhost/ready; echo
for u in halugraph www-data; do sudo -u "$u" curl -sS --max-time 10 --unix-socket /run/halugraph-local/llm.sock http://localhost/ready; done
```

*Undo.* **Needs the host owner's approval.**

```sh
sudo systemctl disable --now halugraph-tunnel.service
sudo rm /etc/systemd/system/halugraph-tunnel.service
sudo systemctl daemon-reload
```

**5. Site: turn it on.** In a copy of `cloud.yaml`, add these lines at the end of the `ai:` block, with exactly these spaces, and fill them in: the name the server serves the model under, the name people see,
and at most the context size the server was started with.

```yaml
  local:
    model: <served name>
    name: "<what people see>"
    context_tokens: <number>
```

Doctor reads the copy first and may fail nothing; `ai-local` warns that the broker runs without `ai.local`, which is right until the restart.
**Restarting the broker also ends requests to Gemini that are not finished after 30 seconds**, so choose a quiet moment. Workspaces keep running.
**Needs the host owner's approval.**

```sh
sudo install -m 0600 /etc/halugraph/cloud.yaml /root/cloud-local-model.yaml
sudoedit /root/cloud-local-model.yaml            # the four lines above, at the end of ai:
sudo halugraph-cloud doctor --no-probe --config /root/cloud-local-model.yaml
sudo diff /etc/halugraph/cloud.yaml /root/cloud-local-model.yaml
sudo install -o root -g halugraph -m 0640 /root/cloud-local-model.yaml /etc/halugraph/cloud.yaml
sudo systemctl restart halugraph-ai.service      # Gemini requests get 30 s to finish
sudo systemctl restart halugraph-gateway.service
sudo halugraph-cloud doctor --no-probe           # ai-local: pass, "… ready"
```

*Check:* restart your own workspace; the Agent panel lists the model last. Let it read a file and run a command, then stop the tunnel: within a minute the panel says that the model
cannot be reached, and Gemini still answers. Start the tunnel again.

*Undo:* the same steps with a copy without the four lines; it restarts the broker too, with the same 30 seconds. Sessions on the local model are then refused. **Do this
before a rollback to a release from before `ai.local`**: that release refuses the key. **Needs the host owner's approval.**

```sh
sudo install -m 0600 /etc/halugraph/cloud.yaml /root/cloud-local-model.yaml
sudoedit /root/cloud-local-model.yaml            # take the four local: lines out
sudo halugraph-cloud doctor --no-probe --config /root/cloud-local-model.yaml
sudo install -o root -g halugraph -m 0640 /root/cloud-local-model.yaml /etc/halugraph/cloud.yaml
sudo systemctl restart halugraph-ai.service
sudo systemctl restart halugraph-gateway.service
```

**Afterwards.** Turn the model computer off whenever you like; `ai-local` then warns and never fails for it. When the network breaks, both ends notice within about a minute and the tunnel comes back by itself.

**If the tunnel's key is stolen**, its holder can take the socket over, read what people send to the local model and answer in its place. An answer can hold tool calls, so the holder can **run commands and change
files in the workspace of everybody who uses the local model**. The key itself gives no shell, no command, no file and no TCP connection on the site. sshd cannot tie it to the one socket: the
holder can also make sockets in other folders that the account may write to, such as `/tmp`; no part of halugraph uses those.

First stop your own tunnel on the model computer, so that it is not refused again and again. If you cannot reach that computer, go on without it. **Needs the host owner's approval.**

```sh
sudo systemctl stop halugraph-tunnel.service
```

On the site, at once: no key opens the account any more, and a tunnel that is open ends. **Needs the host owner's approval.**

```sh
sudo truncate -s 0 /etc/ssh/halugraph-local.keys
sudo pkill -u halugraph-local
```

Then have everybody who used the local model restart their workspace, which ends its sessions, and look through what those sessions changed and pushed.

A new key, on the model computer. The last line prints what the site needs. **Needs the host owner's approval.**

```sh
sudo rm /etc/halugraph-tunnel/key /etc/halugraph-tunnel/key.pub
sudo ssh-keygen -q -t ed25519 -N '' -C halugraph-tunnel -f /etc/halugraph-tunnel/key
sudo chown halugraph-tunnel: /etc/halugraph-tunnel/key
sudo chmod 0400 /etc/halugraph-tunnel/key
sudo sed 's/^/restrict,port-forwarding /' /etc/halugraph-tunnel/key.pub
```

On the site. **Needs the host owner's approval.**

```sh
sudo sh -c 'cat > /etc/ssh/halugraph-local.keys'                              # paste that line, Enter, Ctrl+D
```

On the model computer again, then step 4's checks. **Needs the host owner's approval.**

```sh
sudo systemctl start halugraph-tunnel.service
```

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
`acl-password.yaml`; `sudoedit` it for limits (`quota_gb` …; with `signup:` in `cloud.yaml`, `acl passwd` writes a new user's `quota_gb` itself) or comments — `acl passwd` refuses to edit a file that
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
- [ ] New project → Start from → haluworld (unless the entry was deleted): the dialog shows the progress, then "Created
      <name>"; the project opens; in its terminal `git remote` prints nothing and `git log` shows haluworld's history
      plus the `.hlg` commit; the first Push asks where to send it (a repository URL, as above).
- [ ] The dashboard says "halugraph.com keeps no backups — Push or Download .zip is your backup."; ⋮ → **Download
      .zip…** downloads the project; New project → Start from → Upload a .zip with that file makes a copy with the same
      history (with `auth: password` the only way back to a project is a Push remote or this `.zip`).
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

## Assistants

*(spec §13.19.)* Lets users connect their own assistant, such as Claude or ChatGPT, at `https://halugraph.com/_/mcp`. Off until
`cloud.yaml` says otherwise; it may be switched on with this release.

**Switch it on.** **Needs the host owner's approval.** Release first: an older gateway does not start with the key.

1. In Cloudflare, zone `halugraph.com` (the owner). The assistants' servers call `/_/mcp`, `/_/oauth/*` and `/.well-known/oauth-*`; they are programs, so what
   stops programs must not stand there:
   * Security → Bots: **Bot Fight Mode** off (as in step 8; on the free plan no rule can skip it). **Block AI bots** off, or not for these paths.
   * One **WAF custom rule**, first in the list, action **Skip** (all remaining custom rules, rate limiting rules, managed rules, Super Bot Fight Mode where the plan has it; under
     *More components* Browser Integrity Check and Security Level), for
     `http.host eq "halugraph.com" and (http.request.uri.path eq "/_/mcp" or starts_with(http.request.uri.path, "/_/oauth/") or starts_with(http.request.uri.path, "/.well-known/oauth-"))`.
     The gateway has limits of its own there (spec §13.19).
   * No cache: the bypass rule of step 8 already covers these paths. No redirect to another host, no Access policy, no "Under Attack" mode for them.
2. On the host:

   ```bash
   sudoedit /etc/halugraph/cloud.yaml                    # assistants: { clients: [claude, chatgpt] }
   sudo halugraph-cloud doctor --no-probe | grep -A1 ' configuration '   # must say PASS
   sudo systemctl restart halugraph-gateway              # only after that PASS; open project pages reconnect by themselves
   sudo halugraph-cloud doctor --no-probe | grep -A1 assistants:
   ```

   **Restart only when the configuration passes:** the gateway does not start with a mistake in this file, and the whole site stays down until it is corrected. The running gateway has not read the new line
   yet, so before the restart the checks named `assistants:` still fail; that is expected. To go back, remove the line and restart.

   After the restart the five checks (`assistants-metadata`, `assistants-mcp`, `assistants-sign-in`, `assistants-network`, `assistants-dir`) must pass. A failure of the first three names what answered instead of the gateway. `doctor` asks from this host:
   a rule against foreign networks or AI bots may still stop the assistants' servers, so step 3 is the real test.
3. Sign in, open **Connected assistants** on the dashboard (on a phone under **Settings**), copy the address and add it to an assistant as the card says; ask it "Which projects do I have?". When it
   does not connect: Cloudflare → Security → Events shows whether a rule stopped it, and `journalctl -u halugraph-gateway | grep assistants` what the gateway saw.

The shipped Apache files need no change: they pass `Authorization` on to the main site and wait 600 s. Another proxy in front must do both, and must not remove `WWW-Authenticate` or `Origin`.

**Switch it off.** Remove the `assistants:` block and restart the gateway: the addresses answer like any unknown one, and the card is gone. The connections stay on disk and work again when it is switched
on, which `doctor` says (`assistants-dir`). To end them for good, delete the folder as below. Users can disconnect theirs only while it is on; "Sign out everywhere" ends them always.

**Rollback to a release without assistants**, whenever `assistants:` was ever on. **Needs the host owner's approval.**

```bash
sudoedit /etc/halugraph/cloud.yaml                       # remove the assistants: block
sudo systemctl stop halugraph-gateway
sudo rm -r /var/lib/halugraph/gateway/assistants         # every assistant is disconnected; users connect again later
# then roll back as usual
```

Leaving the folder is not safe: the older gateway does not end a connection when a user is removed or changes their password.

## Sign-up with a CD-Key

*(spec §13.3 Sign-up with a CD-Key.)* People who have a CD-Key make their own account. Only with `auth: password`. The sign-up page is `/_/signup`; the landing page and the sign-in page link it while the sign-up is open.

**Room first.** Every row of `users list` counts its quota in `store.budget_gb`, also people no longer in `acl.yaml`; each unused key
needs `signup.quota_gb` more when it is used, on the disk too. **Needs the host owner's approval.**

```sh
sudo halugraph-cloud users list
sudo ls -l /var/lib/halugraph-store/images; df -h /var/lib/halugraph-store
```

**Leave `limits.quota_gb` as it is on a running deployment.** The shipped `cloud.yaml` says 5 for new deployments. Lowering it
shrinks nothing, and the gateway would count too little for everyone whose image is larger already.

**Turn it on**, after the release is installed. **Needs the host owner's approval.**

```sh
sudoedit /etc/halugraph/cloud.yaml                       # the signup: block of the shipped cloud.yaml, see below
sudo systemctl restart halugraph-gateway.service         # at most 3 s; workspaces keep running
sudo halugraph-cloud doctor --no-probe                   # signup-config, signup-store, signup-capacity
curl -s https://halugraph.com/_/signup | grep -o '<meta name="halugraph-signup"[^>]*>'   # open, and the storage of a new account
sudo halugraph-cloud cdkeys create --count 100 --note friends --out /root/cdkeys-friends.txt
```

Copy the block and take the first `# ` off each of its lines. `publish: false` and `reserved_logins` are still comments then: new
accounts publish as `publishing.access` says, unless you uncomment `publish: false` too. `doctor`'s `signup-config` line says what
a new account gets. Read it before you make the keys.

The file is new, readable by root only, and the only place the keys are ever written. Send it through a password manager or an
encrypted message, not plain mail or chat, then `sudo rm /root/cdkeys-friends.txt`. If it was lost or seen by others:
`sudo halugraph-cloud cdkeys revoke friends-1`, then make a new batch.

`/var/lib/halugraph/gateway/signup.json` is the only copy of these accounts' passwords: add it to whatever copies
`/etc/halugraph`.

| what | command |
|---|---|
| who used which key | `sudo halugraph-cloud cdkeys list friends-1`, or **CD-Keys** on the admin page (view only) |
| end unused keys (at once) | `sudo halugraph-cloud cdkeys revoke friends-1 [--key <n>]` |
| no new accounts | `open: false` under `signup:`, restart the gateway |
| a password somebody still knows | they change it themselves: **Password** on their dashboard |
| a forgotten password | `sudo halugraph-cloud users passwd <login>` (make sure who is asking: a key is no proof, others may have the list) |
| lock a person out | `sudo halugraph-cloud users revoke <login>`; only `users passwd` lets them in again. If `acl.yaml` has a password for them too, the command says so: remove that entry |
| delete an account and its data | `sudo halugraph-cloud users delete <login> --yes`, then `users retire <login>`; delete the file it names in `retired/` by hand. If they were let in again later through `acl.yaml`, run `users retire` again once that entry is gone: they have a new image |

**Repair signup.json.** When `doctor` fails `signup-store` because the file is damaged, `acl.yaml`'s users sign in as always, people who
signed up get "try again later". Go back to the state before the last write. **Needs the host owner's approval.**

```sh
sudo systemctl stop halugraph-gateway.socket halugraph-gateway.service
sudo cp -p /var/lib/halugraph/gateway/signup.json /var/lib/halugraph/gateway/signup.json.bad
sudo cp -p /var/lib/halugraph/gateway/signup.json.prev /var/lib/halugraph/gateway/signup.json
sudo halugraph-cloud doctor --no-probe
sudo systemctl start halugraph-gateway.socket halugraph-gateway.service
```

**The last change is lost.** Look at the newest `account-…`, `cdkeys-…` and `revoked` lines of the audit log and repeat a lost block,
password, deletion or revoke. If it was a new account, revoke its key (`--key <n>`) and give the person access with an
`acl.yaml` entry (below).

**`signup.lock`.** The lock of that file is taken over by itself when its process is gone, also after a power cut. If
sign-ups keep answering "try again in a moment" and a host command names the lock and a process number, look at that process:
`ps -p <number>`. If it is not halugraph, delete `/var/lib/halugraph/gateway/signup.lock`. A release from before sign-up does not
use this lock.

**Rollback to a release without sign-up.** Remove `signup:` from `cloud.yaml` first (`release.sh --rollback` names the key).
Signed-up people cannot sign in, their workspaces stop and their sites are offline; their data and `signup.json` stay, and
blocked people stay blocked when the block comes back. The older release counts `limits.quota_gb` for each of them, so it may
refuse a new user with "store full". For someone who must keep access, add an entry to `acl.yaml` first, then set its password.

```yaml
  - login: bob
    quota_gb: 5          # signup.quota_gb. Without this line the first start grows the volume to limits.quota_gb, for good
    ai_daily_usd: 1      # and publish:, as in signup:
```

**Needs the host owner's approval.**

```sh
sudo halugraph-cloud acl passwd bob
```

Back on the newer release, remove the entry: until then it wins over the account.

---

## A brand of your own

A site shows halugraph's name and look unless `cloud.yaml` names a **brand pack** (spec §13.18): a folder with `brand.yaml` and, if you want, a style
sheet, a font, a logo, icons and a picture. `src/cloud/testing/samplePack/` is a complete example. ornio's own site has none. The public pages, the
dashboard, the editor, the guide, the gateway's messages and what a workspace's own processes say follow the brand. The list "What keeps the name
halugraph" in spec §13.18 names the exceptions: the line about the program, commands, files, folders and branches, logs.
To look at a pack in the real pages first, on a development machine: `npm run dev:cloud -- --auth password --brand ./sample-brand` (after `npm run build`).

**1. Check the pack** (any machine with this release; no root):

```sh
halugraph-cloud brand check ./sample-brand --strict
```

**2. Install it** beside the releases, one folder for each version of the pack. The gateway reads it as another user, so root
owns it and everybody may read it (the AI broker is a third user). Not below `/home`, `/root` or `/tmp`: the services do not see those. **Needs the host owner's approval.**

```sh
sudo install -d -o root -g root -m 0755 /opt/sample-brand /opt/sample-brand/1
sudo install -o root -g root -m 0644 ./sample-brand/* /opt/sample-brand/1/
sudo ln -sfn 1 /opt/sample-brand/current
sudo halugraph-cloud brand check /opt/sample-brand/current --strict
```

**3. Switch it on:** add `brand: /opt/sample-brand/current` to `/etc/halugraph/cloud.yaml`, ask doctor, then restart the gateway and the AI
broker, which reads the pack too (only where it is enabled: the line below starts none). Workspaces keep running. **Needs the host owner's approval.**

```sh
sudo halugraph-cloud doctor --no-probe
systemctl is-enabled --quiet halugraph-ai.service && sudo systemctl restart halugraph-ai.service
sudo systemctl restart halugraph-gateway.service
```

A pack with a mistake that matters keeps the gateway from starting (`journalctl -u halugraph-gateway` says which), so do not restart while
doctor's `brand` row fails. **A new version of the pack** is step 2 with the next number, then doctor and the same restarts; back is the link to the old
number and the same restarts. **To take the brand off**, remove the line, then the same restarts. Do not leave the
broker out: it keeps the old list, so an AI of the site that the new list adds stays off. (One the new list drops is closed by the gateway in any case.)

**Which AIs the site offers.** `agents` in `brand.yaml`, in the order of the launcher, the first one preselected; without it all are offered:

```yaml
agents: [site, claude]      # site: the AI this site pays for (it still needs ai: in cloud.yaml); claude, codex, opencode: the user's own account
```

What to promise with it: your site offers and names only these AIs, and only they start from its buttons. A user who knows the terminal can run any
program there with their own account. Your site never pays for that. Without `site` in the list the paid AI is off for everybody, also for people with a
budget.

The AI broker reads the pack too, so after a change of the list restart both. Then look at doctor's `brand-agents` row: before the
restart it can fail with "the AI broker still runs with an older list". A running workspace keeps the old list for what it starts until it restarts, which
the launcher offers. **Needs the host owner's approval.**

```sh
systemctl is-enabled --quiet halugraph-ai.service && sudo systemctl restart halugraph-ai.service
sudo systemctl restart halugraph-gateway.service
sudo halugraph-cloud doctor --no-probe
```

**Rollback to a release from before brands:** remove `brand:` first. That release refuses the key, and its wsd and AI broker read the same file.

**A release that cannot use the pack** (a newer one may ask for a colour the pack lacks, an older one may not read its `format`): `release.sh` asks the
release's own doctor before it switches, forward and back, and stops with "cannot use the brand pack". A new release then stays installed; repair the pack
and run the `--rollback <release>` line it prints.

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
| grow a quota | raise `quota_gb` in `acl.yaml` (within `limits_max`); applies at the next workspace start. For an account made with a CD-Key add an entry `- login: <login>` with `quota_gb`, without a password |
| CD-Keys | `sudo halugraph-cloud cdkeys list [<batch>]`, `cdkeys create`, `cdkeys revoke <batch>` ("Sign-up with a CD-Key") |
| an account made with a CD-Key: new password, block, delete | `sudo halugraph-cloud users passwd <login>`; `users revoke <login>`; `users delete <login> --yes` |
| shrink an image | `sudo halugraph-cloud volume shrink <login> <gb> --stop` (data fits with 10 % to spare) |
| check an image | `sudo halugraph-cloud volume check <login> --stop` (`--repair`: `e2fsck -f -y`, up to hours on a big image; each long command is bounded by 24 h, `--timeout <n>h` for another bound) |
| what wsd is doing | `journalctl -u halugraph-wsd` (a stop that waits for volume maintenance says so) |
| audit chain | `sudo halugraph-cloud audit verify` |
| logs | `journalctl -u halugraph-gateway -u halugraph-wsd` (the audit log also in `/var/lib/halugraph/gateway/audit/`) |
| stop halugraph entirely | `sudo systemctl stop halugraph-gateway.socket halugraph-gateway.service` then `sudo systemctl stop halugraph-workspaces.service halugraph-wsd.service` (wsd's stop waits for a running repair / shrink, up to 6 h) |
| published sites (spec §13.13) | `sudo halugraph-cloud sites list [--json]` — every site with its owner, size and state |
| take a site down | `sudo halugraph-cloud sites unpublish <login> (<slug> \| --project <id> \| --all) --reason "…"` (kept 30 days as evidence; `--purge`: deleted at the next sweep) |
| stop a user's publishing | `sudo halugraph-cloud sites block <login> --reason "…"` (their sites offline, kept); `sudo halugraph-cloud sites unblock <login>` |
| a damaged or lost site index | `sudo halugraph-cloud sites rebuild-index` (a dry run: what it would write), then `--apply` (refused while `index.json` is valid, unless `--force`; quarantined copies, and copies that were unpublished or replaced, never come back — the dry run lists them —, defaults are not recoverable, `blocks.json` is never touched) |
| disk and inodes of the sites | `df -h /var/lib/halugraph; df -i /var/lib/halugraph` (`doctor`'s `sites-dir`; the admin page shows both) |
| Featured works | the admin page's **Featured works** card; `sudo halugraph-cloud sites featured \| pin \| unpin` (spec §13.16: `sites pin <login> <slug>` pins the live build, or approves it when the work is pinned — also the build already approved, which renews the approval; a pin whose site is gone only moves, with `--at`) |
| halugraph AI (spec §13.17) | `sudo halugraph-cloud ai usage --day <YYYY-MM-DD> [--json]` (a day's totals and users, read-only); `journalctl -u halugraph-ai`; off for one user: `ai_daily_usd: 0` in `acl.yaml`; for everyone: "halugraph AI", Turning it off |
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

**Backups are not part of M7.** Push or Download .zip is every user's backup; the dashboard says so ("halugraph.com
keeps no backups — Push or Download .zip is your backup."). Published sites
(`/var/lib/halugraph/sites/`) are not backed up either: they are copies of builds, which their owners can publish
again. To copy them consistently, stop the gateway first, or copy `index.json`, `blocks.json` and `featured.json` first,
then `v/` within 5 minutes (an old version is deleted 5 minutes after a republish); a restore also needs `users/` (sites
are keyed by user and project ids). *(featured)* a restored older `featured.json` can list pins removed since; the sweep
removes those of blocked, opted-out or unpublished works, and republished ones wait for **Approve** — look at the
Featured works card.
