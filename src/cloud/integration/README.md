# src/cloud/integration — the gateway in process (M7, spec §13.11)

End-to-end tests of cloud mode **without** Docker, root or the real GitHub: a real gateway (`startGateway`) with
the `process` backend (`src/cloud/wsd/local.ts`: the supervisor and the project servers are child processes,
`plain-dir` homes in a temp data dir), the fake GitHub (`src/cloud/testing/fakeGithub.ts`) with smart HTTP git
(`fakeGitHttp.ts`) and a test GitHub App key pair, all started by `startCloudHarness`
(`src/cloud/testing/harness.ts`). Requests go from node to `127.0.0.1:<port>` with the public Host header
`hlg.localhost:<port>`; previews use `<id>.hlgpv.localhost:<port>` (a different site, like production).

| file | covers (spec §13.11 "Gateway in process") |
|---|---|
| `login.test.ts` | login through the fake GitHub; a refused login; an ACL edit without a restart; an invalid ACL denies everyone (existing sessions keep the last valid ACL); signed-out answers (401 / login redirect); logout with `Clear-Site-Data`; revocation: sessions end and the workspace stops within 15 s, the data stays |
| `isolation.test.ts` | two users: the same 404 on each other's pages, API and WebSockets (admins included) without starting or contacting a workspace; the workspace key (403 without / with a wrong key); preview routing (asleep 503 + `Retry-After: 60`, never starts anything, unknown id 404, GET / HEAD only, no API on preview hosts, the preview response policy); a fetch and a WebSocket from a preview page refused |
| `project.test.ts` | project creation (operation), the starting page, the UI page from the gateway's own build with the terminal token and storage scope metas, the proxied API in hosted mode, `api/shutdown` / `mcp` never forwarded, `Sec-Fetch-Dest: script` refused, the terminal token through the gateway, a 2 MiB terminal paste byte-exact (seeded), a 50 MB upload streamed with bounded memory, an aborted upload aborts upstream, the quota 507 (uploads, compiles, new projects, pulls; never saves) |
| `hostile.test.ts` | a hostile upstream (a scripted "supervisor" behind `wrapWsd`): the page comes from the gateway, Set-Cookie / Clear-Site-Data / Refresh / Link / CORS headers dropped, no cookie forwarded upstream, a redirect / an HTML API answer / a huge header → 502, a script type → a sandboxed `application/octet-stream` |
| `lifecycle.test.ts` | idle stop (a 3 s idle setting, the loop driven by `tick()`), the supervisor's processes gone, "starting" → back on the next open; the dashboard's workspace stop / restart |
| `git.test.ts` | bind a target from the user's pushable repositories; push (up to date, rejected → pull and merge → push, push as a new branch); import (the repository becomes the target; `.hlg` missing → `not-a-project`, nothing left); the token boundary: a project `.git/config` with `credential.helper=!tee …`, `http.proxy`, `url.*.insteadOf` and a pre-push hook never runs or sees a token, and no `ghs_` / `ghu_` token is ever written in the home; a bundle with a corrupt object is refused by the job; branch names `+main`, `-f` refused before any job |
| `backend.test.ts` | the `process` backend refuses `https://api.github.com`, `insecure_dev: false` and a non-loopback listener (cloud.yaml and `startGateway`) |

Every file checks, after closing its harness, that no `halugraph-cloud` / `git http-backend` process is left below
the test process (`descendantProcesses`).

## Running

```bash
npx vitest run src/cloud/integration          # Linux / macOS; skipped on Windows ("cloud mode is Linux-only (spec §13)")
npx vitest run src/cloud/integration/git.test.ts
```

They need `git` on the PATH and the PTY packages (the terminal test). Each file starts its own harness on free
ports with its own temp data dir and `HALUGRAPH_HOME`; files run in parallel. Workspace starts from the sources
(tsx) take a few seconds, so tests have generous timeouts.

What stays for ornio (Docker, loop images, the firewall, a gateway / wsd restart keeping workspaces) is listed in
spec §13.11 "On ornio only".

## Known gaps (other areas)

* `git.test.ts` "pushes as a new branch": the gateway bundles the current branch and asks the job to push it under
  `halugraph/<yyyymmdd-hhmm>` (`sourceBranch`); this passes once `JobRequest.sourceBranch` (contracts) and the job's
  wire request (`src/cloud/job/protocol.ts`, `src/cloud/wsd/local.ts`) carry it.
* `backend.test.ts` "refuses to start a gateway with such a configuration": `startGateway` re-checks the `process`
  backend rules (insecure_dev, loopback listener, not `https://api.github.com`) only when cloud.yaml is parsed; a
  configuration object passed directly is not re-validated yet (gateway core).
