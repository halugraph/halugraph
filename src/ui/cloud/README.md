# The project UI behind the cloud gateway (`src/ui/cloud/`) — *(M7, spec §13.6)*

On halugraph.com the same UI is served by the gateway at `/<login>/<slug>/` (spec §13.2, §13.6). Everything here
is **inert in local mode**: it acts only when the page carries the `halugraph-storage-scope` meta or the
project's `ProjectInfo.hosted` is present, and the local server never sends a 401 or the close codes below.

**The workspace is untrusted.** `ProjectInfo.hosted`, every project API answer and every project socket pass
through the user's workspace, where code run by a compile can take the project server over. So (round 3,
findings 15 / 16 / 41): links out of the page are built from the page; the preview sandbox follows the gateway's
meta too (`useHostedPage`); a 401 / 4401 / 4403 from the project scope ends the session only when the gateway's
own `GET /_/api/me` agrees; on a hosted page a socket attempt that never opened asks the gateway as well (a
refused upgrade's 401 never reaches the page).

## Files

| file | what |
|---|---|
| `session.ts` | whether the cloud session ended and why: `reportSessionEnd('signed-out' \| 'access-removed' \| 'workspace-stopped')` (only upgrades; for the gateway's own answers), `confirmSessionEnd(suspected)` (a sign from the project scope: asks `GET /_/api/me` — coalesced — 401 → `suspected`, 403 → access removed, anything else → not ended), `sessionEndedByClose(code, opened)` (every socket after every close: 4503 → ended at once; 4401 / 4403, and a never-opened attempt on a hosted page → `confirmSessionEnd`; else false), `setSessionProbeForTests`, `sessionEnded()`, `onSessionEnded(fn)` (every loop subscribes: the UI WebSocket, terminal sockets, operation and usage polling), `setWorkspaceRestarting` (a restart's 4503 is expected), `SESSION_END_TEXT`, the dialog's hidden flag, `refuseAfterSessionEnd()` (an action that needs the workspace checks it: true → it does not run and the dialog shows again). No store import (the API client, sockets and store import it) |
| `hosted.ts` | `hostedOf(project)` (shape-checked, same object), `useHosted()`, `currentHosted()` (wording only), `useHostedPage()` (meta OR hosted: the preview sandbox), `signInHref()` (`/_/auth/login?return=<appBase>/`) / `dashboardHref({ target? })` (`/<login>/`, `?target=<slug>`) — built from the page only, never from `hosted.signInUrl` / `dashboardUrl` / `GitRemoteInfo.github.targetUrl`; `sameOriginHref`; *(auth: password)* `pushInWorkspace()` (Push runs in the workspace, no GitHub App: `hosted.push === 'workspace'` OR the gateway's own `me.auth === 'password'` — git/state.ts then drops a `github` part of `GitRemoteInfo`, git/flows.ts words the remote dialog for the workspace and never opens the target picker or an authorization link); `HOSTED_CODEX_LINE` (`codex --sandbox danger-full-access`, the manual Codex line of the connect card, tutorial step 10 and docs/user/cloud.md) |
| `client.ts` | the gateway API at the origin root: `me()`, `restartWorkspace()`, `operation(id)` (`/_/api/…`, JSON, same-origin cookie); a 401 ends the session (the gateway's own answer: no confirmation needed); `operationOf`; *(spec §13.7 Preview access)* `previewHandoff({id, h, r})` (`POST /_/api/preview-handoff` → `{url}`, the Preview frame's completion): every refusal is a `PreviewHandoffError` whose `reason` tells `signed-out` (401), `not-found` (404), `rate-limited` (429) and `failed` (anything else, an answer without a string `url` included) apart |
| `usage.ts` | `useCloudMe` (`GET /_/api/me`), `refreshMe`, `startMePolling` (at once, then every 5 min; never after the session ended), `usageNotice` (80 % warn / 95 % critical / 98 % full, from the ratio), the critical toast once per page load |
| `restart.ts` | "halugraph was updated — Restart workspace": confirm (unsaved changes saved first), `POST /_/api/workspace/restart`, poll, reload; gives up after `RESTART_TIMEOUT_MS` (10 min) in all with `RESTART_TIMEOUT_TEXT` and **Reload**; nothing after the session ended |
| `CloudBanner.tsx` | under the menu bar: `cloud-outdated-banner`, `cloud-usage-banner` (`data-level`) |
| `SessionDialog.tsx` | *You were signed out* (**Sign in again** → `signInHref()`, from the page), *Your access was removed*, *Your workspace stopped — reload to start it* (`session-dialog`, `data-ended`); Close hides it, the status bar item `status-session` shows it again |
| `install.ts` | `installCloud()` (bootstrap): `touchStorageScope()` (the 30-project cap) and, on a hosted page (the meta, or once the project is hosted), `startMePolling()` |

**After the session ended** the actions that would only fail are off: the status bar's **Start agent** and `↑N` are
gone, the Push button is disabled (its tooltip names why), the commands `git.push`, `git.pull`,
`cloud.restartWorkspace` and `terminal.new` are disabled, and terminals, agent launches, push, pull and the restart
refuse at their source (`refuseAfterSessionEnd`). Save stays: after signing in again in another tab, saving works
(docs/user/cloud.md).

Elsewhere in `src/ui` for cloud mode: `api/base.ts` (`appBase`: every URL under the page's base path),
`state/storageScope.ts` (`scopedKey`), `state/safeUrl.ts` (`safeHttpUrl`), the hosted wording of
`components/AgentConnectCard.tsx`, `tutorial/steps.ts` (step 10), `App.tsx` (load error), `layout/StatusBar.tsx`,
the preview sandbox (`panels/PreviewPanel.tsx` `HOSTED_PREVIEW_SANDBOX`, on when `useHostedPage()`), the hosted
Preview frame's hand-off (`panels/preview/hostedFrame.ts`: `src` starts at the plain preview URL and stays on the
preview host; one completion per frame mount when a cross-site frame rests on `/_/preview-handoff`; spec §13.7 Preview
access — the workspace-local preview address a hosted project server publishes for its agent is never read in
`src/ui` or `src/dashboard`, a test scans for it), server strings in
Markdown (`state/mdText.ts` `mdInlineCode`, `components/InlineCodeText.tsx`), the cloud-only File menu items
(`cloud.dashboard`, `cloud.restartWorkspace`, `Command.visible`).

## Test

```bash
npx vitest run src/ui/cloud src/ui/api src/ui/state/storageScope.test.ts src/ui/state/storageKeys.test.ts
node scripts/screenshots.mjs <dir> --only '^cloud-states$'   # banners and the session dialog, staged, dark + light
```

The real thing (a gateway, the fake GitHub, workspaces as processes) is the e2e suite `e2e/cloud/*.spec.ts`
and `halugraph-cloud dev` (spec §13.11).
