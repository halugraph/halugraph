# src/cloud/wsd — the privileged daemon (M7, spec §13.1, §13.4, §13.5, §13.8, §13.9)

`halugraph-cloud wsd` is the only privileged part of cloud mode: root, **no network listener**, one unix socket
(`/run/halugraph-wsd/wsd.sock`, folder `0750 root:halugraph`, socket `0660`) with a fixed set of verbs. It owns the
Docker Engine API, the loop-mounted home images, the firewall and the GitHub App key, and runs push / pull / import
jobs. The gateway (user `halugraph`, not in the docker group) asks it for everything host-side.

```
gateway ──JSON line (+ frames)──▶ server.ts ──▶ core.ts ──┬─ docker.ts ──HTTP over /var/run/docker.sock──▶ dockerd
   client.ts ◀── JSON line (+ bytes) ──┘                  ├─ volumes.ts ── fallocate / mkfs.ext4 / e2fsck / losetup / mount (runner.ts)
                                                          ├─ firewall.ts ── iptables / ip6tables (runner.ts)
                                                          ├─ passwd.ts ── /run/halugraph-wsd/ws/<n>/{passwd,group,workspace.key}
                                                          └─ jobs.ts ── githubApp.ts (JWT, installation token) + a job container (docker attach)
```

Rules that hold everywhere here (spec §13 invariants):

* **Never a path, image name or Docker option from the caller.** Every argument is a number, an id wsd issued, or a
  login / branch / repository name checked against its rule (`protocol.ts`); paths derive from the workspace number
  only (`volumePaths`, `runFolder`).
* **Nothing privileged touches what a workspace controls.** Host-side work on user data is block-level (the image)
  and `statfs` only; wsd never opens a path inside a mounted volume, never connects to a workspace and never runs
  `docker exec`.
* **No shell.** Every command is `execFile` with a fixed argv and an environment of `PATH` + `LC_ALL=C` only.
* **A user keeps one workspace number, a number belongs to one user** (`<store>/wsd-state.json`, root 0600), and
  limits are capped by `limits_max` — whatever the caller sends.
* **The token only travels on a job's stdin.** Never an argument, an environment variable, a label or a file.

## Modules

| file | what |
|---|---|
| `protocol.ts` | the socket protocol: one request per connection, one JSON line in (≤ 64 KiB), push input as frames `[u32 BE length][bytes]` ended by a zero frame (≤ 1 MiB each, ≤ 2 GiB in all; a truncated input never looks complete), one JSON line out (+ N bytes of bundle). `parseWsdRequest` (strict keys and ranges per verb), `WsdError` / codes, `framedInput`, `readExactly` |
| `server.ts` | `startWsd({socketPath, core, group?})` (refuses a live socket or a non-socket at the path; replaces a stale one; answers then closes) and `runWsd(argv)` (root, Linux, backend docker, the `halugraph` group, the `github-app-key` credential, firewall at start and every 60 s; SIGTERM stops listening and never stops workspaces) |
| `client.ts` | `createWsdClient(socketPath)` → `WsdApi` + `retire`; validates answers; push bundles framed; pull / import bundles as a stream of exactly the announced size |
| `core.ts` | `createWsdCore(o)` → `WsdApi` + `retire`, `firewallTick`, `startFirewallLoop`, `refusing`: the verbs composed (see below) |
| `docker.ts` | the Engine API client (API `/v1.44`; networks, containers, inspect, list by label, stats, attach with stdout / stderr demultiplexing, wait, logs size) and the pure builders `workspaceContainerSpec` / `jobContainerSpec` / `workspaceNetworkSpec` / `jobsNetworkSpec` (exactly the `docker run` of §13.4 / §13.8), `neverUsedProblems` (the never-used list as a check), `allocateSubnet` (a free /28 of `subnet_pool`, preferring block `n`) |
| `volumes.ts` | pure plans (exact argv) for create / check / attach / mount / unmount / grow / shrink, the allocation budget (`allocationProblem`), `shrinkProblem`, parsers (`losetup`, `dumpe2fs -h`), and `createVolumeManager` (the image opened with `O_NOFOLLOW` and required to be a root-owned 0600 regular file; a per-user lock; mount checks by `st_dev`; `statfs` usage) |
| `firewall.ts` | `firewallPlan` (the rules of §13.4 with the host's IPv4 addresses and `firewall.extra_blocked`), `createFirewall` → `check()` (read-only: `-C` per rule, rule counts, our jumps first) and `install()` (idempotent; a chain is rebuilt behind a DROP-all guard, so it fails closed at every step) |
| `passwd.ts` | the run folder's `passwd` / `group` (root, nobody, `artist:x:<uid>:<uid>:<login>:/home/artist:/bin/bash`), `newWorkspaceKey` (32 random bytes, base64url), `cleanDisplayName` |
| `githubApp.ts` | `createGithubApp({appId, privateKeyPem, apiUrl, clock, fetch?})`: RS256 JWT (iat − 60 s, exp + 9 min), `appInfo` (`GET /app`), `verifyUserCanPush` (`GET /user` id = the user; the repository listed for the installation with `permissions.push`, all pages), `installationToken` (one repository, `contents: write`), `revoke` |
| `jobs.ts` | `createJobRunner` (validation, one job per user and `max_concurrent_jobs`, verify → mint → run → revoke as soon as the result is in, 10 min timeout, logs without the token), `dockerJobTransport` (create → attach → wait → start; killed and removed afterwards; creates `hlg-jobs` on demand) and `processJobTransport` (process backend: `halugraph-cloud job --work-dir <temp>` in its own process group, an environment of PATH only) |
| `volumeCli.ts` | `halugraph-cloud volume check <login> [--repair]` / `volume shrink <login> <gb>` (root, workspace stopped) |
| `runner.ts` | `CommandRunner`, `execRunner` (execFile, no shell, `COMMAND_ENV`, timeout, 4 MiB output), `recordingRunner` (tests), `keyedMutex` |
| `local.ts` | *(workspace area)* the process backend's in-process stand-in with the same verbs |
| `testHost.ts`, `testGithubApi.ts`, `testReal.ts` | test-only: a simulated host (loop devices, mounts) and netfilter; the GitHub calls wsd makes; helpers of the opt-in real suites |

## The verbs (`core.ts`)

| verb | does |
|---|---|
| `ensure_workspace {user, seq, login, name?, limits, version}` | bind user ↔ seq; check limits against `limits_max`; install + check the firewall (missing → stop every workspace, refuse with `cloud-firewall-missing`); under the user's lock: reuse a running container of the same version, else remove leftovers, start the volume (create with the budget check → `cloud-store-full`; grow to a higher quota; `e2fsck -p`, ≥ 4 → `cloud-volume-check-failed`; `losetup`; `mount`), the network `hlg-net-<n>`, the run folder with a new key, the container `hlg-ws-<n>` → `{ip, port: 7070, key, startedAt, version}`; any failure cleans up container, network and mount |
| `stop_workspace {user, reason}` | stop (10 s) and remove the container and network, measure usage, unmount (3 tries 1 s apart), detach, drop the key |
| `stop_all {reason}` | every container labelled `org.halugraph.workspace` and every bound volume still mounted, in parallel |
| `status` | running workspaces wsd bound (labels alone are not trusted), with memory and CPU |
| `usage {user}` | `statfs` of the mount; the last measurement when stopped; null without a volume |
| `grow {user, gb}` | the budget check, `fallocate` / `truncate`, online `losetup -c` + `resize2fs` when mounted |
| `job {…}` + frames | see `jobs.ts` |
| `firewall_check` | `{complete, missing[]}` |
| `retire {user}` | stop, then the image to `retired/<n>-<yyyymmddThhmmssZ>.img` (CLI only) |

The supervisor gets its identity for the first-start `~/.gitconfig` as flags (`--user-id`, `--login`, `--name`)
and its limit as `--max-running-projects`; the key file is `/run/halugraph/workspace.key` (root:<uid> 0640).

## Testing

```bash
npx vitest run src/cloud/wsd src/cloud/job src/cloud/doctor.test.ts src/cloud/testing/fakeGitHttp.test.ts
```

Everything runs without Docker, root or the network: the Docker side against `../testing/fakeDocker.ts` (a fake
Engine on a temporary unix socket recording every request), commands against a recording runner (`testHost.ts`
simulates loop devices, mounts and netfilter), GitHub against `testGithubApi.ts`, and jobs with real git in
temporary folders against `../testing/fakeGitHttp.ts` (git http-backend behind per-repository tokens) — including
the hostile-configuration test (a repository and an environment whose config, hooks, proxies, traces and askpass
would see the token; a git wrapper records every git's arguments and environment).

**Opt-in real suites** (spec §13.11; ornio only, run by the operator with the owner's approval). Each skips with
the reason in its title otherwise ("not in the docker group", "not root"):

```bash
HALUGRAPH_TEST_DOCKER=1 [HALUGRAPH_TEST_IMAGE_VERSION=<v>] npx vitest run src/cloud/wsd/docker.real.test.ts
sudo HALUGRAPH_TEST_LOOP=1 npx vitest run src/cloud/wsd/volumes.real.test.ts
HALUGRAPH_TEST_NET=1 npx vitest run src/cloud/wsd/net.real.test.ts
```

They label everything `org.halugraph.test=<run id>`, use workspace numbers from 900000, and remove what they made.
