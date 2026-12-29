# src/cloud/wsd — the privileged daemon (M7, spec §13.1, §13.4, §13.5, §13.8, §13.9)

`halugraph-cloud wsd` is the only privileged part of cloud mode: root, **no network listener**, two unix sockets in
`/run/halugraph-wsd/` (folder `0751 root:halugraph`; *(halugraph AI)* it was `0750`) with a fixed set of verbs: `wsd.sock` (`0660`, the gateway's)
and `admin.sock` (`root:root 0600`, the CLI on the host). The host-only verbs — `grow`, `retire`, `volume_check`,
`volume_shrink` — exist on `admin.sock` only (`ADMIN_VERBS`); it serves every other verb too. It owns the Docker
Engine API, the loop-mounted home images, the firewall and the GitHub App key, and runs push / pull / import jobs.
The gateway (user `halugraph`, not in the docker group) asks it for everything host-side.

```
gateway ──JSON line (+ frames)──▶ server.ts ──▶ core.ts ──┬─ docker.ts ──HTTP over /var/run/docker.sock──▶ dockerd
   client.ts ◀── JSON line (+ bytes) ──┘                  ├─ volumes.ts ── fallocate / mkfs.ext4 / e2fsck / losetup / mount (runner.ts)
                                                          ├─ firewall.ts ── iptables / ip6tables (runner.ts) ◀── blockedHosts.ts (DNS)
                                                          ├─ shaping.ts ── tc / ip / nsenter: the caps on hlg<n> and on the workspace container's eth0 (its netns)
                                                          ├─ passwd.ts ── /run/halugraph-wsd/ws/<n>/{passwd,group,workspace.key}
                                                          └─ jobs.ts ── githubApp.ts (JWT, installation token) + a job container (docker attach)
```

Rules that hold everywhere here (spec §13 invariants):

* **Never a path, image name or Docker option from the caller.** Every argument is a number, an id wsd issued, or a
  login / branch / repository name checked against its rule (`protocol.ts`); paths derive from the workspace number
  only (`volumePaths`, `runFolder`).
* **Nothing privileged touches what a workspace controls.** Host-side work on user data is block-level (the image)
  and `statfs` only; wsd never opens a path inside a mounted volume, never connects to a workspace and never runs
  `docker exec`. For the uplink cap it enters a workspace container's **network** namespace only
  (`nsenter --net=<Docker's SandboxKey>` running the host's own `tc` / `ip`), and only once the netns proof says it is
  that workspace's — never its mount, pid or user namespace, never a program of its image.
* **No shell.** Every command is `execFile` with a fixed argv and an environment of `PATH` + `LC_ALL=C` only.
* **A user keeps one workspace number, a number belongs to one user** (`<store>/wsd-state.json`, root 0600), and
  limits are capped by `limits_max` — whatever the caller sends. The file fails closed: damaged → no new binding,
  start or job (stop and status still work, by the containers' labels); missing → rebuilt from the workspace
  containers' and networks' labels, and an image whose owner is not on record is never handed to anyone.
* **Host-only work holds the user's lock** (`maintain`): while `grow`, `retire`, `volume_check` or `volume_shrink`
  runs, `ensure_workspace` for that number answers `maintenance` ("your workspace is under maintenance") at once —
  its own code: `busy` means try-again-soon for another reason (no free /28, a mount still busy, the connection cap,
  wsd stopping) — and wsd never fscks, mounts or grows the image under it. `ping` lists the maintenance under way.
* **A stop never cuts maintenance short.** On SIGTERM (systemd sends it to wsd only: `KillMode=mixed`), SIGINT or an
  uncaught exception, wsd stops listening on `wsd.sock`; `admin.sock` stays and answers `ping` only (the maintenance
  rows and `stopping: true`, so release.sh, doctor and the operator see what it waits for); any other request line is
  refused (`busy`, "wsd is stopping"). It calls off maintenance still waiting for its lock and waits for the running
  one — logged: what it waits for — with the firewall loop still guarding; its CLI still gets the answer. Then jobs
  end (tokens revoked), both sockets close and the commands of requests still in flight get SIGTERM. A repair or
  shrink command is bounded by hours (default 24 h, `volume … --timeout <n>h`), never 120 min; the unit's
  `TimeoutStopSec=6h` bounds the wait of a unit stop — a host reboot / poweroff is forced after 30 min by systemd's
  shutdown targets (`JobTimeoutSec=30min`), so no reboot while ping lists maintenance. `release.sh` asks `ping`
  first and refuses while maintenance runs, while wsd stops and waits for some (`stopping: true` with rows), and when
  wsd does not answer while systemd says it is anything but inactive / failed. `shutdown` also lets workspace starts in
  flight and the caps round finish (≤ 300 s, then it logs what is still under way and goes on) and answers new starts
  `busy`: a release never cuts a start between its two caps.
* **The root daemon does not die of one bad promise** (`installCrashGuards`: an unhandled rejection is logged), and never leaves a job behind: at its
  start it removes job containers an earlier wsd left (`sweepJobs`, logged `job-interrupted`); when it stops it
  kills its running jobs, whose tokens are revoked (`JobRunner.stopAll`).
* **The token only travels on a job's stdin.** Never an argument, an environment variable, a label or a file.

## Modules

| file | what |
|---|---|
| `protocol.ts` | the socket protocol (version 3): one request per connection, one JSON line in (≤ 64 KiB), push input as frames `[u32 BE length][bytes]` ended by a zero frame (≤ 1 MiB each, ≤ 2 GiB in all; a truncated input never looks complete), one JSON line out (+ N bytes of bundle). `parseWsdRequest(line, scope)` (strict keys and ranges per verb; the `ADMIN_VERBS` only with scope `admin`; `hours` 1–168 on the volume verbs), `adminSocketPath`, `WsdEndpoint` / `VolumeEvents` / `VolumeCheckOutcome`, `MaintenanceRow` + `maintenanceRowsOf` (ping's rows, checked), `WsdError` / codes (`maintenance` ≠ `busy`), `framedInput`, `readExactly` |
| `server.ts` | `startWsd({socketPath, core, scope?, group?})` (gateway: 0660 + the folder 0751 root:<group> and its `ws/` 0711, also when they exist — *(halugraph AI, spec §13.17)* others may traverse to a run folder's `ai/`, never list —; admin: 0600 root:root, the folder untouched; refuses a live socket or a non-socket at the path; replaces a stale one; answers then closes; `stopListening()`: no new connection, a late line refused; `pingOnly()`: the socket stays, ping answers with `stopping: true`, everything else `busy`), `serveWsd` (the daemon's sequence: firewall — missing, or an install that throws → one tick —, `sweepJobs`, the first caps round begun (not awaited) before the sockets open, both sockets, the 60 s loop; on stop: `wsd.sock` stops listening and `admin.sock` answers ping only, `core.shutdown` (running maintenance, starts in flight, the caps round, the firewall round), loop, `jobs.stopAll`, connections, `commands.terminateAll`), `installCrashGuards`, `stopSignals` (SIGTERM / SIGINT → exit 0, an uncaught exception → the same stop, exit 1; a second signal is no kill), `githubAppKey(config, credDir, log)` (the `github-app-key` credential's PEM, or null: no jobs, `not-configured`; with `auth: password` a loaded key is ignored with one log line and never read — the inert `github:` block has no App, and `createGithubApp` would refuse app_id 0 and stop wsd), and `runWsd(argv)` (root, Linux, backend docker, the `halugraph` group, `githubAppKey`; SIGTERM never stops workspaces) |
| `client.ts` | `createWsdClient(socketPath, {connection?})` → `WsdApi` + `retire`, `volumeCheck`, `volumeShrink` (`{stop?, hours?}`; waits `volumeCallTimeoutMs`) on either socket; `ping` with the checked maintenance rows when wsd reports them (and `stopping: true` while wsd stops); `connectWsd` (a CLI connects as root, drops its privileges, then sends over that connection); validates answers (the volume events of `ensure_workspace`; a job's outcome like a job result line: `asJobResult` + `jobOutcomeOf` of `../job/protocol.ts`); a job request carries exactly the `JobRequest` fields (`sourceBranch` only when given); push bundles framed; pull / import bundles as a stream of exactly the announced size |
| `core.ts` | `createWsdCore(o)` → `WsdApi` + `ping` (with `maintenance`), `retire`, `volumeCheck`, `volumeShrink`, `shutdown`, `sweepJobs`, `firewallTick`, `startFirewallLoop`, `refusing`: the verbs composed (see below) |
| `docker.ts` | the Engine API client (API `/v1.44`; networks, containers, inspect, list by label, stats, attach with stdout / stderr demultiplexing, wait, logs size) and the pure builders `workspaceContainerSpec` / `jobContainerSpec` / `workspaceNetworkSpec` / `jobsNetworkSpec` (exactly the `docker run` of §13.4 / §13.8), `neverUsedProblems` (the never-used list as a check), `allocateSubnet` (a free /28 of `subnet_pool`, preferring block `n`) |
| `volumes.ts` | pure plans (exact argv) for create / check / attach / mount / unmount / grow / shrink, the allocation budget (`allocationProblem`), `shrinkProblem`, parsers (`losetup`, `dumpe2fs -h`), and `createVolumeManager` (the image opened with `O_NOFOLLOW` and required to be a root-owned 0600 regular file; a per-user lock; mount checks by `st_dev`; `statfs` usage; `checkOffline` / `shrink` bounded by `DEFAULT_MAINTENANCE_HOURS` (24 h) or the call's `timeoutMs`) |
| `firewall.ts` | `firewallPlan` (the rules of §13.4: the host addresses the blocked ranges do not cover — `hostAddresses()` skips Docker's names exactly: `docker0`, `br-<12 hex>`, `hlg<n>` / `hlgjobs`, `veth<hex>` (`SKIPPED_INTERFACE_RE`; `br-wan` keeps its rule) — plus `firewall.extra_blocked`; Docker's `FORWARD → DOCKER-USER` jump for every tool with rules in `DOCKER-USER`; the IPv6 forward drop first in `FORWARD` always and in ip6tables `DOCKER-USER` when it exists — at the top of ip6tables FORWARD the drop and Docker's jump may stand in either order, `mayFollow`; *(spec §13.4)* with blocked names `HLG-HOSTS`, one `-d <a>/32 -j DROP` per address, jumped to **first** in `HLG-FWD`, above the ESTABLISHED return), `createFirewall` → `install()` (takes the host-address snapshot — a listing that throws keeps the previous one, a first install throws —; idempotent; a chain is rebuilt behind a DROP-all guard verified with `-S` to be rule 1 before anything is deleted; every exit code checked, a failure keeps the guard and is reported; a jump's failure is dropped, and logged, when the final check finds that jump in place; `HLG-HOSTS` is synced without a guard: new drops first, then what must go, from the end) and `check()` (read-only, against the snapshot: `-C` per rule, rule counts, the terminal rule last, the jump to `HLG-HOSTS` first, the jumps first); `hostsChainProblems` (`HLG-HOSTS`'s listing in order against its addresses: wsd's check and doctor's), `hostsJumpFirst`; `jumpPlace` (first, or right below a `mayFollow` partner: the one placement test of `check()` and of `install()` after its insert); `everyHostIpv4` (doctor's probe targets) |
| `blockedHosts.ts` | *(spec §13.4)* `firewall.extra_blocked_hosts`: `normalizeBlockedHost` (the config's rule, ≤ `MAX_BLOCKED_HOSTS` 50), `sanitizeResolved` (dotted IPv4 only, never a range `HLG-FWD` already drops, the subnet pool or `docker.dns`), `classifyLookupError` (NXDOMAIN / NODATA = no record, anything else failed), `combineAnswers` (the host's resolver and each of `docker.dns`: any answer counts, the union; a resolver that failed meanwhile is named), `nextHostState` (fail closed: a failed lookup keeps the last addresses, past 24 h `stale`; an answer without a usable address is no record; no record blocks nothing once the last usable answer is 24 h old; at most `MAX_ADDRESSES_PER_HOST` 8, the rest `capped`; an address seen in the last 10 min stays), `lookupName` (each resolver bounded by `LOOKUP_TIMEOUT_MS`, then aborted), `createBlockedHosts` → `load` (the last-known set with when each address was last seen, `wsd-blocked-hosts.json` next to wsd-state.json, root 0600, re-sanitized), `refresh` (every name in parallel, single flight, never throws; a `blocked-host-changed` journal line per change), `addresses`, `report` (`BlockedHostRow`); `blockedHostRowsOf` (the client's check of `firewall_check`'s rows); `systemResolve4` (the host's resolver or the given servers, asked for `name.`, cancelled on abort) |
| `shaping.ts` | *(spec §13.4 Network speed)* the bandwidth caps: `downlinkInstallCommands` (exact argv on the bridge `hlg<n>`: a root and an ingress qdisc deleted first, its htb root `1:` default `1:20`, `1:10` unlimited `EXEMPT_MBIT` for the bridge's own address by source, `fq_codel` leaves) and `uplinkInstallCommands` (the same tree on the container's `eth0`, by destination, each command `nsenter --net=<Docker's SandboxKey> tc …` — only a key of Docker's shape — `UPLINK_METHOD = 'container-egress'`, no IFB, never a policer), the parsers of `tc … show` and `ip -j` (`parseQdiscs`, `parseHtbClasses`, `parseU32Filters`, `filterKinds`, `parseIpLinks`), `bridgeProblems` / `uplinkTreeProblems` (exact rates, exactly one filter into the unlimited class and no action on it, no filter of another kind, no ingress or clsact qdisc, no htb root on the bridge without a downlink cap), `uplinkNetnsOf` (a running container's namespace from Docker's inspect: its name, labels, only network, address, `SANDBOX_KEY_RE`) and `netnsProblems` (the proof: an nsfs file other than wsd's and init's own namespace, every link but `lo` / `eth0` down, `eth0` a veth holding exactly the container's address /28, peered with the bridge's only port), `shapingTargetOf` (a workspace network's labels `org.halugraph.net-down-mbit` / `-up-mbit`, its /28 and gateway), `createShaper({runner, netnsIdentity?})` → `installDown` / `installUp` (nothing runs in an unproved namespace) / `checkDown` / `checkUp` / `check`; `NET_MODULES` (doctor's preflight: `sch_htb`, `sch_fq_codel`, `cls_u32`) |
| `passwd.ts` | the run folder's `passwd` / `group` (root, nobody, `artist:x:<uid>:<uid>:<login>:/home/artist:/bin/bash`; `HOME_IN_CONTAINER` and `SHELL_IN_CONTAINER` are also the container's `HOME` and `SHELL`), `newWorkspaceKey` (32 random bytes, base64url), `cleanDisplayName` |
| `githubApp.ts` | `createGithubApp({appId, privateKeyPem, apiUrl, clock, fetch?})`: RS256 JWT (iat − 60 s, exp + 9 min), `appInfo` (`GET /app`), `verifyUserCanPush` (`GET /user` id = the user; the repository listed for the installation with `permissions.push`, all pages), `installationToken(installationId, repoId, access)` (one repository, `contents: write` for a push, `read` for a pull / import), `revoke` |
| `jobs.ts` | `jobRequestProblem` (ids, kind, branch, `sourceBranch` — push only, a valid branch name —, the user token's shape), `createJobRunner` (validation, one job per user and `max_concurrent_jobs`, verify → mint (read / write by kind) → run → revoke as soon as the result is in, the outcome by `jobOutcomeOf`, 10 min timeout, `stopAll`, logs without the token), `dockerJobTransport` (create → attach → wait (handled at once: a failing wait never becomes an unhandled rejection) → start; killed and removed afterwards; creates `hlg-jobs` on demand) and `processJobTransport` (process backend: `halugraph-cloud job --work-dir <temp>` in its own process group, an environment of PATH only) |
| `volumeCli.ts` | `halugraph-cloud volume check <login> [--repair] [--stop] [--timeout <n>h]` / `volume shrink <login> <gb> [--stop] [--timeout <n>h]`: root; connects to `admin.sock` and reads `acl.yaml`, then `dropToDataOwner` (setgroups / setgid / setuid to data_dir's owner) before it reads data_dir for the login's id — the ACL's `id:` wins, a profile that disagrees is refused; the ACL is read and parsed with `config.auth` (a password file readable by others is refused, as the gateway refuses it) and matched with `entryLogin` (with `auth: password` an entry names no id by design: the profile's 2^50 + n is used without a note — a GitHub profile, id below 2^50, kept from before a switch gets one: it is not the password user, `users rebind` to change); wsd does the work under the user's lock; `maintenance` / `busy` refusals with their hint |
| `runner.ts` | `CommandRunner`, `execRunner` (spawn, no shell, `COMMAND_ENV`, no stdin; output kept as its first and last MiB — never a kill for volume; on timeout SIGTERM, SIGKILL after 30 s; `terminateAll` — wsd's last step when it stops), `recordingRunner` (tests), `keyedMutex` |
| `local.ts` | **owned by the workspace area, described in [`../workspace/README.md`](../workspace/README.md#wsdlocalts--the-process-backends-wsd)**: `createLocalWsd` — the process backend's stand-in for wsd, in the gateway's process, with the same `WsdApi` verbs (supervisors and `halugraph-cloud job` as children; no isolation, `insecure_dev` only). Its jobs follow the same rules as `jobs.ts`: the same request checks (incl. `sourceBranch`), the same `JobWireRequest` line, the outcome by `jobOutcomeOf`. Tests: `local.test.ts` |
| `testHost.ts`, `testGithubApi.ts`, `testReal.ts` | test-only: a simulated host (loop devices, mounts), netfilter and tc (`fakeTc`: the host's own `eth0` and a network namespace per running container, linked to the fake Engine's SandboxKeys by `dockerSandboxes`); the GitHub calls wsd makes; helpers of the opt-in real suites (`guardedNetRunner`: refuses anything that could change the host's own network) |

## halugraph AI's `ai/` (spec §13.17; `core.ts`, `server.ts`)

At every fresh start `writeRunFolder` also makes `ws/<n>/ai/`. There `halugraph-ai.service` binds this workspace's
socket (`/run/halugraph/ai/gemini.sock` in the container, through the read-only run folder mount). It needs no mount of
its own and no `--ai-*` flag in the container's command; `docker.test.ts` pins the two mounts.

- **Owner and mode.** `halugraph-ai:<the workspace's gid> 0710`: the broker (the owner) binds its socket there,
  the container's user passes through it by its group — the workspace's gid, `uid_base + n`, the one `workspace.key`
  has — and every other host account (Apache's `www-data`, the gateway's user, though it is in group `halugraph-ai`)
  gets nothing, so no local account can take a user's `ai` bucket or a listener's connections. `gemini.sock` stays
  0666: the folder guards it. The uid of user `halugraph-ai` is read from the user database at every start
  (`passwdDatabase`, default `/etc/passwd`; `passwdUserId`: seven fields, the first line of the name, a uid above 0),
  so a user added while wsd runs counts at the next start. While the user does not exist (or the database cannot be
  read) there is **no** `ai/` folder — said once per wsd start; the forwarder answers its retried `unreachable` — and
  one left from an earlier start is closed (`root:root 0700`), never removed.
- **How it is made.** wsd only `lstat`s `ai` itself. Anything there that is not a folder (a link, a file, a socket) is
  unlinked, never followed. The folder is made closed (`mkdir 0700`) and opened `O_DIRECTORY | O_NOFOLLOW`, then:
  `fchmod 0700` → `fchown halugraph-ai:<gid>` (`chownAiDir`; only as root) → `fchmod 0710`, so a failed chown never
  leaves it open. `ws/<n>` stays root 0755: the broker owns `ai/` (it may change its mode or put links in it) but can
  never replace it. Like passwd / group / key, `ai/` is prepared only at a fresh start; a reused running container
  keeps its folder as it was.
- **What wsd never does.** Nothing inside `ai/` is ever listed, read, followed, connected to or removed by any verb
  at all: a stop removes only `ws/<n>/workspace.key` and leaves `ai/` with all inside it (links the broker put there —
  even one named `workspace.key` — are never followed); no verb removes a run folder (`core.test.ts` proves it for
  stop, stop-all and retire).
- **Failure.** A folder that cannot be prepared is logged (`wsd: workspace <n>: its ai/ folder could not be prepared
  …: no halugraph AI in it until its next start`); the start itself goes on.
- **The run folder.** At its start (scope `gateway`) `startWsd` makes `ws/` (non-recursive `mkdir 0711`) and chmods
  `/run/halugraph-wsd` 0751 and `ws/` 0711 before `wsd.sock` listens, also when they exist (an older wsd left `ws/`
  0700 under `UMask=0077`); `deploy/ornio/tmpfiles/halugraph.conf` makes both at boot with the same modes. The admin
  scope leaves both alone. Others may traverse to a run folder by number: `ws/<n>/` (0755) lists passwd, group,
  workspace.key (0640 root:<workspace gid>, unreadable) and ai (0710 halugraph-ai:<workspace gid>, closed to them):
  nothing else becomes reachable (spec §13.17 *What becomes reachable*).
- `core.ts` exports `AI_USER` (`halugraph-ai`), `AI_RUN_DIR` (`ai`), `AI_DIR_MODE` (0710; doctor's `ai-run-dir`
  expects it), `passwdUserId` and `groupId` (moved here from `server.ts`, which re-exports it for the `halugraph` group;
  a whole id below 2^32 − 1 only).

## The verbs (`core.ts`)

| verb | does |
|---|---|
| `ensure_workspace {user, seq, login, name?, limits, version}` | bind user ↔ seq; check limits against `limits_max` (the optional caps `netDownMbit` / `netUpMbit` too); install + check the firewall (missing, or an install that throws → tried again for a moment, then stop every workspace, refuse with `cloud-firewall-missing`; refused at once while another repair runs); under maintenance → `maintenance`; under the user's lock: reuse a running container of the same version (its caps checked first: drift reinstalled, else it is started again), else remove leftovers, start the volume (create with the budget check → `cloud-store-full`; grow to a higher quota; `e2fsck -p`, ≥ 4 → `cloud-volume-check-failed`; `losetup`; `mount`), the network `hlg-net-<n>` (labelled with the caps; the downlink installed on `hlg<n>` next), the run folder with a new key, the container `hlg-ws-<n>` (an absolute command; with an uplink cap, the uplink installed on its `eth0` inside its network namespace before the answer — `status` does not list it meanwhile; refused with `docker.runtime: runsc`) → `{ip, port: 7070, key, startedAt, version, volume: {created?, grownToGb?}}` (what the gateway audits as `volume-created` / `volume-grown`); any failure cleans up key, container, network and mount (the key first); answered `busy` once wsd is stopping |
| `stop_workspace {user, reason}` | stop (10 s) and remove the container and network, measure usage, unmount (3 tries 1 s apart), detach, drop the key; a user without a binding: the containers labelled with that user (never a test one); under maintenance (nothing runs): answers at once |
| `stop_all {reason}` | every container labelled `org.halugraph.workspace` and every bound volume still mounted, in parallel |
| `status` | running workspaces wsd bound (labels alone are not trusted), with memory and CPU — never a start under way, nor a capped workspace whose caps this wsd has not seen in place (it waits ≤ 10 s for the first round) |
| `usage {user}` | `statfs` of the mount; the last measurement when stopped; null without a volume |
| `ping` | `{version, protocol: 3, maintenance: [{seq, verb, since, running}], stopping?: true}` — `running: false` while it waits for the lock; `stopping: true` while wsd stops and waits for the maintenance listed (admin.sock then answers ping only) |
| `grow {user, gb}` | admin, maintenance: the budget check, `fallocate` / `truncate`, online `losetup -c` + `resize2fs` when mounted |
| `job {user, seq, kind, installationId, repoId, fullName, branch, sourceBranch?, userToken}` + frames | the firewall as for a start (incomplete → `cloud-firewall-missing`); see `jobs.ts` and "Push, pull and import" below |
| `firewall_check` | `{complete, missing[], blockedHosts?}` against the snapshot of the last install; `blockedHosts`: each name of `firewall.extra_blocked_hosts` (`BlockedHostRow`) |
| `retire {user}` | admin, maintenance: stop, then the image to `retired/<n>-<yyyymmddThhmmssZ>.img`; `not-found` when the workspace has no image |
| `volume_check {user, repair, stop?, hours?}` | admin, maintenance: refuse a running workspace (`busy`), or stop it first (`stop`); `e2fsck -f -n` / `-f -y`, bounded by `hours` (default 24) → `{seq, outcome, output}` |
| `volume_shrink {user, gb, stop?, hours?}` | admin, maintenance: the same; `e2fsck -f -p`, `dumpe2fs -h` (10 % to spare), `resize2fs` (each long one bounded by `hours`), `truncate` → `{seq}` |
| a second maintenance of the same number | `maintenance` ("under maintenance already"); after SIGTERM any new one → `busy` ("wsd is stopping") |

**At start** (`serveWsd`): the blocked names read back, then looked up — waited for at most `STARTUP_LOOKUP_MS` (2 s;
systemd gives `wsd.sock` about 10 s), else the first install takes the last-known set and a firewall round installs
the answer when it comes.

**The 60 s firewall round** (`firewallTick`): the blocked names looked up first (a moved address is then drift in
`HLG-HOSTS`, synced without a guard); check against the snapshot; anything off (a jump pushed down by Docker,
fail2ban or ufw; Docker's FORWARD jump gone; a chain with a missing or extra rule) → `install()` repairs it behind
the guard and nothing stops; only when that fails — or the check or the install throws — → the repair below.

**The repair of an incomplete firewall** (`repairFirewall`, for the round, a start and a job alike): Docker rewrites
`FORWARD` at every network creation, so one install can lose a race. `refusing` is set at once; `install()` runs again up
to `FIREWALL_TRIES` (3) times, the first at once, then `FIREWALL_TRY_GAP_MS` (1 s) apart, all within
`FIREWALL_REPAIR_MS` (5 s; a hanging try is not waited for longer); complete → starts go on, nothing stopped; else stop
every workspace and refuse starts until an install succeeds (fail closed). Single flight: whoever found it incomplete
meanwhile joins, a new start or job is refused at once without an install of its own. A start past its own check looks
again once its container exists and before it runs (`firewallAllowsStart`): it waits for the tries, and is refused and
cleaned up when they failed — `stopEverything` cannot see a start that has neither a container nor a mounted volume yet.
Job containers are not stopped (as before). The shutdown waits for a round or repair and the stop it ends in.

**The caps round** (`shapingTick`, after the firewall round every 60 s, and once at wsd's start — begun before the
sockets open; never two at once): every workspace network wsd labelled with caps (not a test one, not one whose start
is under way) is checked — its bridge, and while its container runs, the container's `eth0` after the netns proof (the
container is inspected every round: a SandboxKey is never cached; one that cannot be inspected is checked on its
bridge only that round); drift is reinstalled under the user's lock without a stop (a failed reinstall is tried once
more at once); a workspace whose caps still cannot be reinstalled — a failed proof included — is stopped
(`cloud-net-limits-missing`, reason `net-limits`): it never runs uncapped. With caps in cloud.yaml, `ensure_workspace`
refuses a request without them. The bridge's tree goes with the bridge, the uplink's with the container's namespace;
an earlier release's ingress redirect on a bridge is removed by the reinstall. Jobs run on `hlgjobs`, which is not
capped.

wsd's unit must keep no `RestrictNamespaces`, `CapabilityBoundingSet`, `SystemCallFilter` or `PrivateUsers`: the uplink
cap enters each workspace container's network namespace (`setns` needs CAP_SYS_ADMIN; `scripts/deploy-blocks.test.ts`
pins it).

## Push, pull and import (spec §13.8 steps 3–8)

* **Push** — the gateway bundles the current branch in the workspace and sends `job {kind:'push', …, branch}` + the
  bundle. **"Push as a new branch"**: `branch` is the new name (`halugraph/<yyyymmdd-hhmm>`) and `sourceBranch` the
  branch inside the bundle (the current one). The field travels gateway → `client.ts` (only when given) →
  `protocol.ts` (`parseWsdRequest`: an optional key of `job`) → `jobs.ts` / `local.ts` (`jobRequestProblem`:
  push only, `isValidBranchName`) → the job's stdin line `JobWireRequest {token, gitUrl, repo, branch,
  sourceBranch?, kind}` → `../job/job.ts`, which fetches `refs/heads/<sourceBranch>:refs/heads/<branch>` from the
  bundle, checks it with `git fsck --no-dangling --strict` and pushes `refs/heads/<branch>` (never forced).
* **Pull / import** — the job fetches from GitHub, fscks, and answers with the bundle; `JobOutcome.branch` is the
  branch it fetched: the one asked for, or — import with `branch: ''` — the default branch it found
  (`git ls-remote --symref`). `jobOutcomeOf` refuses a successful result that names no branch where one is needed
  or another branch than the one asked for (the bundle is then dropped), in `jobs.ts`, `local.ts` and `client.ts`.

The supervisor gets its identity for the first-start `~/.gitconfig` as flags (`--user-id`, `--login`, `--name`)
and its limit as `--max-running-projects`; the key file is `/run/halugraph/workspace.key` (root:<uid> 0640). With
`auth: password` it also gets `--public-host <host of public_url>` (`supervisorPublicHost` of `../workspace/home.ts`;
the container's `Cmd` in `docker.ts` — a host `parseHostName` refuses is refused before Docker is asked — and the
child's argv in `local.ts`), so a password user's `.gitconfig` (`<login>@<host>`, spec §13.4) is written at the
first start and the first project already commits as them. The workspace never gets the gateway's
`UV_THREADPOOL_SIZE` (the container's environment is fixed; `local.ts` passes only its allow list).

## Testing

```bash
npx vitest run src/cloud/wsd src/cloud/job src/cloud/doctor.test.ts src/cloud/testing/fakeGitHttp.test.ts src/cloud/testing/fakeDocker.test.ts scripts/deploy-blocks.test.ts
```

Everything runs without Docker, root or the network: the Docker side against `../testing/fakeDocker.ts` (a fake
Engine on a temporary unix socket recording every request), commands against a recording runner (`testHost.ts`
simulates loop devices, mounts and netfilter), GitHub against `testGithubApi.ts`, and jobs with real git in
temporary folders against `../testing/fakeGitHttp.ts` (git http-backend behind per-repository tokens) — including
the hostile-configuration test (a repository and an environment whose config, hooks, proxies, traces and askpass
would see the token; a git wrapper records every git's arguments and environment). The job path end to end:
`sourceBranch` from the client through the socket (`server.test.ts`) and the runner onto the job's stdin line, the
real job pushing the bundle's branch under the new name (`jobs.test.ts`); an import of `''` answered with the
default branch the job found (`trunk`), and outcomes that name no or another branch refused, in `jobs.ts`, the client
and `local.ts` (`local.test.ts`, run with the workspace tests).

Round-3 regressions (each mutation-checked): a held `e2fsck -f -y` / `resize2fs` (a gated fake host) while
`ensure_workspace` answers `busy` and touches nothing (`core.test.ts`); the host-only verbs refused on `wsd.sock`
and served on `admin.sock` 0600 (`server.test.ts`, `protocol.test.ts`); firewall drift (Docker re-inserting its
FORWARD jump, fail2ban at INPUT 1, bridge addresses appearing with every workspace) repaired without a stop, a
guard that cannot be inserted or is not rule 1 aborting before any delete, a failing append keeping the guard
(`firewall.test.ts`); a lost or damaged `wsd-state.json`; leftover job containers; a failing `docker wait`;
read-only tokens for pull / import; a runner that keeps 6 MiB of output and stops a command with SIGTERM first
(`runner.test.ts`).

Round-4 regressions (each mutation-checked): SIGTERM during a held `resize2fs` through `serveWsd` with a real core —
both sockets refuse new connections, nothing ends until the shrink did, the CLI still gets `{seq}`, then jobs and
commands end (`server.test.ts`); `core.shutdown` waiting for a running shrink, calling off a queued check, refusing
new maintenance; ping's rows; `maintenance` ≠ `busy` (`core.test.ts`, `protocol.test.ts`); a late request line
refused while stopping; an uncaught exception stopping like SIGTERM with exit 1; an install that throws at start
(`server.test.ts`); `install()` / `check()` that throw → every workspace stopped (`core.test.ts`); the previous
snapshot kept when the interface listing throws, Docker's names matched exactly (`br-wan` keeps its rule), the FORWARD
→ DOCKER-USER jump required and the IPv6 drop first in FORWARD (`firewall.test.ts`); the 24 h / `--timeout` bound of
repair and shrink (`volumes.test.ts`, `volumeCli.test.ts`); `terminateAll` (`runner.test.ts`); release.sh asking
wsd and refusing (`scripts/deploy-blocks.test.ts`); the mount folders narrowed at wsd's start (`prepare`,
`volumes.test.ts`, `server.test.ts`); the volume CLI preferring acl.yaml's id over a tampered profile
(`volumeCli.test.ts`).

Round-5 regressions (each mutation-checked): while wsd waits for maintenance during its stop, `admin.sock` stays and
answers ping only, with the rows and `stopping: true`, every other verb `busy`, gone once wsd is (`server.test.ts`,
also through `serveWsd` with a held `resize2fs`); release.sh refusing a wsd that stops on its own and waits for
maintenance, going on when it stops with none, and refusing a wsd that does not answer unless systemd says `inactive`
or `failed` (`scripts/deploy-blocks.test.ts`, a real `startWsd` in ping-only mode); Docker moving its ip6tables
FORWARD jump to the front right after the drop's repair insert: no failed repair, the kept drop never deleted, no
workspace stopped (`firewall.test.ts`, `core.test.ts`).

Firewall retry (spec §13.4; each mutation-checked; `testHost.ts` `racingDocker` puts a rule above the `FORWARD` jump between
wsd's insert and its listing): nothing stops, whether the rule is gone at the final check or stays until the next try;
disturbed at every try, everything stops; only the jump seen in place is dropped, never a chain's failure or a jump the
final check did not look at (`firewall.test.ts`); new starts and jobs refused during the tries, one repair and one stop
for all who found it, a hanging try bounded, a start past its check held or refused before its container runs, SIGTERM
during the tries, the real pauses (`core.test.ts`).

Password sign-in regressions (spec §13.3; each mutation-checked): under `auth: password` a left-over `github-app-key`
is ignored with one log line and never read, so wsd starts (`server.test.ts`, `githubAppKey`); `volume check|shrink`
parses the password file as one (`config.auth`) and takes the profile's id without the "names no id" note, while
`auth: github` still reads a GitHub ACL; it reads the file with its kind (a password file readable by others is
refused, as the gateway refuses it) and notes a GitHub profile (id below 2^50) holding the login (`volumeCli.test.ts`);
`--public-host` reaches the supervisor with `auth: password` only — the container's `Cmd` (`docker.test.ts`,
`core.test.ts`) and the process backend's child, whose real supervisor then writes `alice@<host>` into `~/.gitconfig`
at its start (`local.test.ts`); a gateway's `UV_THREADPOOL_SIZE` never reaches a workspace (`local.test.ts`, Linux
`/proc/<pid>/environ`).

Network caps and blocked names (spec §13.4; each mutation-checked): the blocked-hosts state machine (a failed lookup
never unblocks, also past 24 h; NXDOMAIN, or an answer without a usable address, within the 24 h hold; the sanitizer —
private ranges and `docker.dns` never blocked; at most 8 per name; an address seen in the last 10 min kept, also across
a restart; the union of the host's resolver and `docker.dns`; the state file read back after a restart with the
resolver down; single flight; a hanging lookup bounded and aborted) (`blockedHosts.test.ts`); `HLG-HOSTS` (its jump
first in `HLG-FWD`, a moved address synced in that chain alone and without a guard — the new drop before the stale one
goes, a current address dropped at every step —, foreign rules / a RETURN above a drop / a drop twice found and
removed, a resolved non-address left out and never a throw, a failed insert removing nothing) and the order of every
chain (the terminal rule last) (`firewall.test.ts`); the exact tc / nsenter argv, iproute2's text and JSON parsed,
each drift named — a foreign filter kind, an action on the steering filter, an ingress or clsact qdisc —, each refusal
of the netns proof (its kernel side also on this machine's own namespace), install / check against a fake tc host with
network namespaces and its own `eth0` (`testHost.ts` `fakeTc`, linked to the fake Engine's SandboxKeys)
(`shaping.test.ts`); the downlink installed after the network and before the container, the uplink after the
container started and before the answer, into the namespace of the container running now, refused above
`limits_max`, a start without the caps cloud.yaml sets refused, an uplink cap with runsc refused, a failed install
failing and cleaning up the start (its key first), a reused workspace's caps checked, the 60 s round re-inspecting the
container every time and reinstalling (once more on a failure) or stopping only that workspace, `status` hiding a
start under way and listing a capped workspace only once its caps were seen, a stopping wsd draining its starts, the
round looking the names up first (`core.test.ts`); `firewall_check`'s rows through the client, the names read back
and looked up before the first install, a hanging first lookup not holding the socket up, the first caps round before
the sockets open, the drain before `terminateAll` (`server.test.ts`); the optional caps of `ensure_workspace`
(`protocol.test.ts`); the guard runner of the root real suite (`testReal.test.ts`).

*(OpenCode)* The workspace image and the process backend (spec §13.4, §13.9, §13.11; each mutation-checked):
`workspaceImage.test.ts` — `OPENCODE_VERSION` is one of `OPENCODE_CHECKED_VERSIONS` (`src/server/terminal/agents.ts`:
a newer OpenCode needs a passing opt-in run before the pin moves), `opencode-ai` in the agents' `npm install` without
`--ignore-scripts`, the agents' step run under bash against fake `npm` / `claude` / `codex` / `opencode` (only exactly
the pin passes — not `v<pin>`, a 0.x, the placeholder of an install without its script or a failing exit — and the
probe's throw-away `HOME` is gone afterwards), `OPENCODE_DISABLE_AUTOUPDATE=1` in the final `ENV`;
`scripts/deploy-blocks.test.ts` — release.sh's smoke prints `opencode <version>` and `opencode autoupdate: off` and
stops the release without them; `local.test.ts` — the OpenCode guards (`WORKSPACE_ENV_PASSTHROUGH`) reach a
workspace, never a job, and a model sign-in (`*_API_KEY`, `OPENCODE_AUTH_CONTENT`) reaches neither.

*(plugins)* Claude Code's plugin seed of the image (spec §13.4 *Claude Code's plugins*, §13.11):
`workspaceImage.test.ts` — the two plugin pins equal to `templates/claude-plugins-catalog.json` (or both `none`), the
seed step's `COPY`s, `RUN` and `ENV` in place, the seed script's only downloads (one partial fetch per pin, then the two
`claude plugin marketplace add … --sparse .claude-plugin`), and the docs (spec, DEPLOY.md, the runbook, the image
README) against the scripts: the `claude plugins:` lines (seed ok, ok, the two none lines, each add's downloads line),
the allowlists, the git steps, the smoke's two sessions, one seed size, the adds' root files (also in the Dockerfile's
and the seed script's comments), the one file without a licence (exempt by name; the owner accepted the exemption on
2026-10-09), no doc or comment calling it pending, what a new home gets from `/etc/skel`, the pins as `versions.env` has
them.
`claudePluginsSeed.test.ts` — the check's licence classifier (the canonical Apache-2.0 / MIT texts word for word,
licence files by name); `deploy/workspace/claude-plugins-seed.sh` and `claude-plugins-check.cjs` run for real (bash,
node, git) against local repositories that mimic both upstreams (a pack hook keeps every pack they send) and a fake
`claude` that behaves as the measured 2.1.287 / 2.1.294: of each tip only the manifest's folder and the root's files and
of each pin only its allowlisted files in any pack of the build (the control: plain adds fetch them all, and the step
stops naming what they downloaded), the allowlisted files and blobs at the pins, the left-out skill's empty folder, both
`sparsePaths` records made plain (either alone: the install fails), the skeleton, and failures with their messages (a
licence file that is neither licence, a file without one, a skill or plugin under another licence, a frontmatter or
plugin manifest naming another, an add that downloads more, a HEAD off its pin, a remote, an excluded path or blob, the
cache folder's name, the left-out skill's folder, a registry from another source, the skeleton's registry); the session
mode (two sessions, the second without `CLAUDE_CODE_SYNC_PLUGIN_INSTALL`: a lost skeleton named as the cause; a hung
session and a process that escaped its group killed within the limit and its grace; no credential of the runner passed
on). Opt-in (`HALUGRAPH_TEST_CLAUDE=<claude> HALUGRAPH_TEST_CLAUDE_PLUGINS=1 HALUGRAPH_TEST_CLAUDE_SESSION=1`, Linux;
`HALUGRAPH_TEST_CLAUDE_PLUGINS_COMMIT_<MARKETPLACE>` for a pin bump): the real seed build from GitHub with the real
Claude Code, both modes of the check, a session's debug log without a missing skill path — offline in an empty network
namespace, never a model.

**Opt-in real suites** (spec §13.11; ornio only, run by the operator with the owner's approval). Each skips with
the reason in its title otherwise ("not in the docker group", "not root"):

```bash
HALUGRAPH_TEST_DOCKER=1 [HALUGRAPH_TEST_IMAGE_VERSION=<v>] npx vitest run src/cloud/wsd/docker.real.test.ts
sudo HALUGRAPH_TEST_LOOP=1 npx vitest run src/cloud/wsd/volumes.real.test.ts
HALUGRAPH_TEST_NET=1 npx vitest run src/cloud/wsd/net.real.test.ts          # the caps (the uplink inside a real container, every command through guardedNetRunner) and the blocked names: as root (sudo -E);
                                                                            # HALUGRAPH_TEST_TC_CAPTURE=<file>: tc's and ip's raw output for shaping.test.ts
```

They label everything `org.halugraph.test=<run id>`, use workspace numbers from 900000, and remove what they made.
