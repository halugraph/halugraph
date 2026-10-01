# The project UI behind the cloud gateway (`src/ui/cloud/`) — *(M7, spec §13.6)*

On halugraph.com the same UI is served by the gateway at `/<login>/<slug>/` (spec §13.2, §13.6). Everything here
is **inert in local mode**: it acts only when the page carries the `halugraph-storage-scope` meta or the
project's `ProjectInfo.hosted` is present, and the local server never sends a 401 or the close codes below.

## Files

| file | what |
|---|---|
| `session.ts` | whether the cloud session ended and why: `reportSessionEnd('signed-out' \| 'access-removed' \| 'workspace-stopped')` (only upgrades), `endSessionFromCloseCode(4401 \| 4403 \| 4503)`, `sessionEnded()`, `onSessionEnded(fn)` (every loop subscribes: the UI WebSocket, terminal sockets, operation and usage polling), `setWorkspaceRestarting` (a restart's 4503 is expected), `SESSION_END_TEXT`, the dialog's hidden flag. No store import (the API client, sockets and store import it) |
| `hosted.ts` | `hostedOf(project)` (shape-checked, same object), `useHosted()`, `currentHosted()`, `signInHref` / `dashboardHref` / `sameOriginHref` — links out of the page only on the page's own origin (the info comes from the untrusted workspace) |
| `client.ts` | the gateway API at the origin root: `me()`, `restartWorkspace()`, `operation(id)` (`/_/api/…`, JSON, same-origin cookie); a 401 ends the session; `operationOf` |
| `usage.ts` | `useCloudMe` (`GET /_/api/me`), `refreshMe`, `startMePolling` (at once, then every 5 min; never after the session ended), `usageNotice` (80 % warn / 95 % critical / 98 % full, from the ratio), the critical toast once per page load |
| `restart.ts` | "halugraph was updated — Restart workspace": confirm (unsaved changes saved first), `POST /_/api/workspace/restart`, poll, reload |
| `CloudBanner.tsx` | under the menu bar: `cloud-outdated-banner`, `cloud-usage-banner` (`data-level`) |
| `SessionDialog.tsx` | *You were signed out* (**Sign in again** → `hosted.signInUrl`), *Your access was removed*, *Your workspace stopped — reload to start it* (`session-dialog`, `data-ended`); Close hides it, the status bar item `status-session` shows it again |
| `install.ts` | `installCloud()` (bootstrap): `touchStorageScope()` (the 30-project cap) and, once the project is hosted, `startMePolling()` |

Elsewhere in `src/ui` for cloud mode: `api/base.ts` (`appBase`: every URL under the page's base path),
`state/storageScope.ts` (`scopedKey`), `state/safeUrl.ts` (`safeHttpUrl`), the hosted wording of
`components/AgentConnectCard.tsx`, `tutorial/steps.ts` (step 10), `App.tsx` (load error), `layout/StatusBar.tsx`,
the preview sandbox (`panels/PreviewPanel.tsx` `HOSTED_PREVIEW_SANDBOX`), the cloud-only File menu items
(`cloud.dashboard`, `cloud.restartWorkspace`, `Command.visible`).

## Test

```bash
npx vitest run src/ui/cloud src/ui/api src/ui/state/storageScope.test.ts src/ui/state/storageKeys.test.ts
node scripts/screenshots.mjs <dir> --only '^cloud-states$'   # banners and the session dialog, staged, dark + light
```

The real thing (a gateway, the fake GitHub, workspaces as processes) is the e2e suite `e2e/cloud/*.spec.ts`
and `halugraph-cloud dev` (spec §13.11).
