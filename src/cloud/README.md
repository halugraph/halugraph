# src/cloud — cloud mode (M7)

One halugraph deployment for many artists: GitHub sign-in, one isolated workspace per user, the same web UI as
locally. The binding specification is [`docs/spec.md` §13](../../docs/spec.md); the seams between the build areas are
[`contracts.ts`](contracts.ts) (server side) and [`../shared/cloudApi.ts`](../shared/cloudApi.ts) /
[`../shared/cloudNames.ts`](../shared/cloudNames.ts) (shared with the browser). Local mode (§5) does not use any of this.

Cloud mode runs on **Linux only** (the `process` backend also on macOS). On Windows `halugraph-cloud` exits 1 with
`cloudPlatformProblem` (tested on every OS); the cloud tests skip there with "cloud mode is Linux-only (spec §13)" in
their title.

## Entry points

| file | what |
|---|---|
| `../../bin/halugraph-cloud.js` | the launcher: `dist/server/cloud.mjs` when built, else these sources through tsx |
| `cli.ts` | `run(argv)`: `--help`, the platform check, dispatch by dynamic import (`DEFAULT_LOADERS`); unknown subcommand → exit 2 |
| `entry.ts` | `cloudCommand(sub)`: how cloud mode starts its own children (`node bin/halugraph-cloud.js <sub…>`); `appRoot`, `runningFromSource` |
| `config.ts` | `cloud.yaml` (§13.9): `parseCloudConfig` (pure, strict; `backend: process` only with `insecure_dev`, a loopback listen and a loopback GitHub — api, web and git URL; `insecure_dev` never with `backend: docker`), `loadCloudConfig` (its `version` is `releaseName()`: `<version>-<sha7>` from `dist/build-info.json` in the bundle, `<version>-dev` from the sources — the container label, the image tag wsd starts, `data_dir/ui/<name>/`, "outdated"), `resolveListenPort` (development port 0), `loadGatewaySecrets` (systemd credentials; `HALUGRAPH_DEV_*` only with `insecure_dev` — any of them set without it is a startup error), `isLoopbackHost` |
| `dev.ts` | `halugraph-cloud dev`: the fake GitHub and a `process` gateway on `hlg.localhost` |

| subcommand | module | runs as |
|---|---|---|
| `gateway` | `gateway/server.ts` `runGateway` | `halugraph` (no host privileges) |
| `wsd` | `wsd/server.ts` `runWsd` | root, unix socket only |
| `workspace` | `workspace/supervisor.ts` `runSupervisor` | the user, inside the container |
| `project-server` | `workspace/projectServer.ts` `runProjectServer` | the user, inside the container |
| `job` | `job/job.ts` `runJob` | a job container (one push / pull / import) |
| `doctor` | `doctor.ts` `runDoctor` | the operator |
| `acl`, `users`, `audit` | `auth/cli.ts` | root on the host |
| `workspaces` | `gateway/workspacesCli.ts` | root on the host |
| `volume` | `wsd/volumeCli.ts` | root on the host |
| `dev` | `dev.ts` `runDev` | a developer |

## Folders

| folder | area | what |
|---|---|---|
| [`gateway/`](gateway/README.md) | gateway core + services | the web front: request checks, routing, response policy, proxy, WebSockets, previews, UI files (core); workspaces, admission, idle, operations, the dashboard / git / admin API (services) |
| [`auth/`](auth/README.md) | identity | login, ACL, sessions, tokens, audit log, rate limits, revocation |
| [`workspace/`](workspace/README.md) | workspace | the supervisor, hosted project servers, the `process` backend (`wsd/local.ts`) |
| `wsd/`, `job/` | wsd | the privileged daemon (Docker Engine API, loop images, firewall, GitHub App key) and push / pull / import jobs |
| [`testing/`](testing/README.md) | all (owner per file) | fakes: GitHub, git smart HTTP, Docker Engine, the gateway's dependencies; the in-process harness and its load-robust measurements |
| [`integration/`](integration/README.md) | services | the gateway in process with the `process` backend and the fake GitHub |

## Rules

* Library code takes a `Clock` (never `Date.now`) and never uses `localeCompare`.
* Everything a workspace sends is attacker-controlled input (spec §13 invariant 1); no secret enters a workspace that
  is not the user's own (invariant 2); the gateway has no host privileges (invariant 3).
* No new npm dependencies: hand-rolled on `node:http` / `node:net` / `node:crypto` (+ `yaml`, `ws` in tests).
* Security checks get a mutation check (break it, watch the test fail, restore — never through git).

## Testing

```bash
npx vitest run src/cloud                      # everything (Linux / macOS)
npx vitest run src/cloud/cli.test.ts src/cloud/config.test.ts src/cloud/gateway   # entry points + gateway
npx vitest run src/cloud/integration          # the gateway in process with the process backend
npx vitest run src/cloud/testing              # the fakes and the harness
```

Tests that measure streaming or memory follow AGENTS.md "load-robust": they wait for a stall by backpressure and
measure retained memory after a GC (`testing/harness.ts` `waitForStall`, `retainedArrayBuffers`), never one time
sample; they are checked repeatedly and under a CPU burner.
