# Push and pull (`src/ui/git/`) — *(M7, spec §13.8)*

Every project gets a **Push** button, locally and on halugraph.com. The server side is the same API in both
modes (`GET /api/git/remote`, `POST /api/git/remote` (local only), `POST /api/git/push`, `POST /api/git/pull`,
`GET /api/git/operations/<id>`; types in `src/shared/api.ts`); locally the project server runs git with the
user's own credentials (`src/server/gitRemote.ts`), in the cloud the gateway serves the routes itself and
pushes through a job with a short-lived GitHub App token (spec §13.8). *(auth: password)* A cloud without GitHub
App (`pushInWorkspace()`, `cloud/hosted.ts`: `hosted.push = 'workspace'` or the gateway's `me.auth = 'password'`)
pushes as locally, inside the workspace, with a git sign-in the user sets up there: the flows are the local ones.

## Files

| file | what |
|---|---|
| `model.ts` | pure: `parseGitOperation` / `isGitRemoteInfo` (server data is checked), `pushBlocker` (why Push cannot work at all: no git, no repository, no commit, no routes), `pushTarget` (`origin/main` or `owner/repo`), `uncommittedNote` ("3 changed files are not committed and are not pushed."), `nestedNote`, `aheadItem` (`↑N`), `pushResultText` / `pullResultText`, `remoteUrlProblem` (the server's URL rules, checked before sending) |
| `state.ts` | `useGit` (zustand: `info`, `error`, `running`), `refreshGitInfo()` (newest answer wins; a refusal clears `info`, a network failure keeps it; *(auth: password)* with `pushInWorkspace()` a `github` part of the answer — the workspace's — is dropped), `waitForOperation(op, onProgress)` (polls every `GIT_POLL_MS`; 404 → failed, 20 network errors in a row → `timeout`, cloud session ended → null), `installGitTracking()` (bootstrap: once loaded, after every `saved`, when HEAD moves), test helpers `setGitDepsForTests` / `resetGitForTests` |
| `flows.ts` | `pushFlow({ asNewBranch? })`, `pullFlow({ offerPush? })` — what a click does: busy / blocked notes; *(M7)* the remote info is read again right before deciding (a target bound or an authorization given in the dashboard tab counts without a reload); cloud: no target → the dashboard's picker (`dashboardHref({ target: true })`: `/<login>/?target=<slug>` from the page), no authorization → **Authorize on GitHub** (http(s) only); local: no remote → *Where should Push send this project?* → `POST /api/git/remote` (its last paragraph `REMOTE_SIGN_IN_TEXT`: `local`, or *(auth: password)* `workspace` — set up a token with `credential.helper store` or an SSH key in a terminal tab); *(auth: password)* `no-target` / `auth-required` never open the target picker or an authorization link there — the server words; unsaved edits → **Save and push** / **Push saved commits** (saving runs the `file.save` command); the nested warning once per page load; a progress toast that becomes the result; rejected → **Pull and merge** / **Push as a new branch**; *(M7)* once the cloud session ended nothing is sent (`refuseAfterSessionEnd`: the session dialog shows again); never throws; *(tracked prompts)* the question before the stored conversation goes to a destination not confirmed yet (`PUSH_CONVERSATION_KEY`: target, address and project folder), and another one when only earlier commits hold it (`conversation.committed` with no `files`) |
| `PushButton.tsx` | the toolbar button (`data-testid="push-button"`, `data-tour="push-button"`); disabled with the reason as its tooltip (`pushBlocker`, or *(M7)* the session end's title once the cloud session ended) |

Used elsewhere: the commands `git.push` / `git.pull` (`commands/builtin.ts`, File menu → Push), the status bar's
`↑N` / *Pushing…* (`layout/StatusBar.tsx`, test id `status-git`), the History panel's **PUSHED** mark
(`panels/HistoryPanel.tsx`, test id `history-pushed`), `window.__halugraph.git`.

## Rules

* Never build a force push: the UI only sends `{}` or `{ asNewBranch: true }`; the server never adds `+` or
  `--force`.
* URLs from the server are opened only when safe: `safeHttpUrl` (the gateway's authorization link, a pushed
  branch's page); the dashboard's target picker is built from the page (`dashboardHref({ target: true })`),
  never from `github.targetUrl`. A server string in a dialog's Markdown (the nested repository path) goes
  through `mdInlineCode`. In the cloud the rest of `GitRemoteInfo` passes through the user's own workspace.
* The UI never long-polls (the gateway cuts requests at 95 s): operations are polled.
* Words shown here are quoted in `docs/user/git-and-history.md` › Push and `docs/user/cloud.md`;
  `panels/docs/cloud.test.ts` pins them.

## Test

```bash
npx vitest run src/ui/git                       # model, state, flows (fake API, injected sleep / openUrl)
npx vitest run src/ui/layout/MenuBar.test.tsx src/ui/layout/StatusBar.test.tsx src/ui/panels/history src/ui/commands
node scripts/screenshots.mjs <dir> --only '^push$'   # the local push states against a real server, dark + light
```
