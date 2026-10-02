# src/cloud/integration — the gateway in process (M7, spec §13.11)

End-to-end tests of cloud mode **without** Docker, root or the real GitHub (`password.test.ts`: without any GitHub —
`auth: password`): a real gateway (`startGateway`) with
the `process` backend (`src/cloud/wsd/local.ts`: the supervisor and the project servers are child processes,
`plain-dir` homes in a temp data dir), the fake GitHub (`src/cloud/testing/fakeGithub.ts`) with smart HTTP git
(`fakeGitHttp.ts`) and a test GitHub App key pair, all started by `startCloudHarness`
(`src/cloud/testing/harness.ts`). Requests go from node to `127.0.0.1:<port>` with the public Host header
`hlg.localhost:<port>`; previews use `<id>.hlgpv.localhost:<port>` (a different site, like production).

| file | covers (spec §13.11 "Gateway in process") |
|---|---|
| `login.test.ts` | login through the fake GitHub; a refused login; an ACL edit without a restart; an invalid ACL denies everyone (existing sessions keep the last valid ACL); signed-out answers (401 / login redirect); logout with `Clear-Site-Data`; revocation: sessions end and the workspace stops within 15 s, the data stays; a flood of login starts from one IPv6 /48 is audited with 5 lines a minute (the gateway's own audit log aggregates `login-started`) and users still sign in; a flood of refused cross-origin requests (fresh interface ids of one /64, fresh /64s of one /48) writes 1 + 5 `request-refused` lines to the real audit log, the rest one count (round 5) |
| `isolation.test.ts` | two users: the same 404 on each other's pages, API and WebSockets (admins included) without starting or contacting a workspace; the workspace key (403 without / with a wrong key); preview routing (without the owner's preview cookie the same 302 / 401 for a known and an unknown id; with it asleep 503 + `Retry-After: 60`, never starts anything, GET / HEAD only, no API on preview hosts, the preview response policy; a trailing-dot host → 301 to the canonical one; a build's module script and crossorigin style with the cookie); a fetch and a WebSocket from a preview page refused |
| `previewAccess.test.ts` | *(spec §13.7 Preview access)* in three setups — previews on another site, on the public host's own site (`previewSameSite`), ornio's password setup: the owner's hand-off (top level and in the Preview frame) → the build, every hop `no-referrer` and `private, no-store`; the completion (`POST /_/api/preview-handoff` with the frame's state); bob and an admin → the hand-off's 404; signed out → sign-in (GitHub, or `/_/signin` + `POST /_/auth/password`) → back to the hand-off → the build; a token minted for alice's state with bob's state cookie refused and burned; the `preview-handoff` bucket shared by hand-offs and completions (30); access ends with logout, Sign out everywhere, an admin's End sessions, a `users revoke` marker (≤ 5 s, GitHub setups), a password change in the ACL (≤ 15 s, password setup), a rotation (the old id's hand-off 404, the new one works); nothing leaks — no token, state hash or cookie in the gateway's journal or audit log, and a recording relay in front of the workspace never sees a Cookie or a callback |
| `project.test.ts` | project creation (operation), the starting page, the UI page from the gateway's own build with the terminal token and storage scope metas, the proxied API in hosted mode (`hosted.localPreviewBaseUrl`: the project server's own preview listener, `http://127.0.0.1:<port>/preview/`), `api/shutdown` / `mcp` never forwarded, `Sec-Fetch-Dest: script` refused, the terminal token through the gateway, a 2 MiB terminal paste byte-exact (seeded), a 50 MB upload streamed with bounded memory (the gateway reaches the workspace through `startPauseRelay`, which stops reading the upload: the browser must stall long before the end and the retained memory stay small — `waitForStall`, `retainedArrayBuffers`, no time window decides — then all of it arrives with the right SHA-256), an aborted upload aborts upstream, the quota 507 (uploads, compiles, new projects, pulls; never saves) |
| `hostile.test.ts` | a hostile upstream (a scripted "supervisor" behind `wrapWsd`): the page comes from the gateway, Set-Cookie / Clear-Site-Data / Refresh / Link / CORS headers dropped, no cookie forwarded upstream, a redirect / an HTML API answer / a huge header → 502, a script type → a sandboxed `application/octet-stream` |
| `lifecycle.test.ts` | idle stop (a 3 s idle setting, the loop driven by `tick()`), the supervisor's processes gone, "starting" → back on the next open; the dashboard's workspace stop / restart; `startGateway`'s `idleIntervalMs` (an idle workspace stops with nobody calling `tick()`) and `usageIntervalMs` (usage polled on its own) |
| `git.test.ts` | bind a target from the user's pushable repositories; push (up to date, rejected → pull and merge → push, push as a new branch); import (the repository becomes the target; `.hlg` missing → `not-a-project`, nothing left); the token boundary: a project `.git/config` with `credential.helper=!tee …`, `http.proxy`, `url.*.insteadOf` and a pre-push hook never runs or sees a token, and no `ghs_` / `ghu_` token is ever written in the home; a bundle with a corrupt object is refused by the job; branch names `+main`, `-f` refused before any job |
| `password.test.ts` | `auth: password` (§13.3 Password sign-in, §13.8 password mode): no GitHub at all (no fake GitHub, the inert `github:` block, no client secret); the landing page says "Sign in", `/_/auth/login` → `/_/signin?return=…` (foreign return paths dropped), the sign-in screen is the dashboard build; sign-in over HTTP → a new session, the return path, an id of the password range (2^50 + n) bound to the login; a wrong password, an unknown login, an entry without a hash and another letter case all get the same 401 "Wrong login or password" body, no cookie, audited `cloud-password-wrong` without the password; the 11th failure for a login → 429, then even the right password waits, other logins unaffected; the exact Origin / JSON / Fetch Metadata for `POST /_/auth/password`; an ACL password change at the next sign-in; GitHub-only routes → 409 `not-available`, `/_/auth/callback` → 404; Push inside the workspace: `api/git/*` reaches the project server (`no-remote`, the user adds a bare repository in a temp folder as the remote, push → the bare repository has the project's HEAD, `origin/main` tracked; no gateway job, no target); a user removed from the ACL is signed out and cannot sign in again |
| `templates.test.ts` | *(spec §13.8 New project from a template)* the harness serves templates over anonymous smart HTTP on loopback: `/_/api/me` lists them without URLs; `unknown-template` 400; a create from haluworld keeps the template's history and adds one `.hlg` commit as the user (the dialog's title), no remote, no remote-tracking refs or tags, no staging folder left, the project opens and its git has no remote; a template with no `.hlg` (`not-a-project`), a missing repository and a closed port (`template-unavailable`), a link to `/etc/passwd` (`template-invalid`) and 50 001 files (`template-too-large`) fail in the gateway's words and leave nothing behind (no folder, no `.template-*`, no git process); audited `started` / `<code> (template <id>)`; one at a time per user (409 `busy`); *(auth: password)* the first Push says `no-remote` |
| `backend.test.ts` | the `process` backend refuses a GitHub that is not on a loopback host (`https://api.github.com`, `api.github.com.` with a trailing dot, the real web login or git URL), `insecure_dev: false`, a non-loopback listener and a unix-socket listener — in cloud.yaml, and in `startGateway` itself with the named reason (`CloudConfigError`) before it listens (the port stays free, no socket file); the development settings do start |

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

## Load

The bounded-memory upload is checked 5 runs in a row and under a CPU burner (one busy loop per core): it measures what
matters — the stall while the workspace does not read and the memory the process holds — never a time sample or the
garbage a busy stream leaves for the next GC.
