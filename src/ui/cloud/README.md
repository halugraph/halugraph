# The project UI behind the cloud gateway (`src/ui/cloud/`) — *(M7, spec §13.6; publishing §13.13; zip §13.15)*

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
| `hosted.ts` | `hostedOf(project)` (shape-checked, same object), `useHosted()`, `currentHosted()` (wording only), `useHostedPage()` (meta OR hosted: the preview sandbox), `signInHref()` (`/_/auth/login?return=<appBase>/`) / `dashboardHref({ target? })` (`/<login>/`, `?target=<slug>`) — built from the page only, never from `hosted.signInUrl` / `dashboardUrl` / `GitRemoteInfo.github.targetUrl`; `sameOriginHref`; *(auth: password)* `pushInWorkspace()` (Push runs in the workspace, no GitHub App: `hosted.push === 'workspace'` OR the gateway's own `me.auth === 'password'` — git/state.ts then drops a `github` part of `GitRemoteInfo`, git/flows.ts words the remote dialog for the workspace and never opens the target picker or an authorization link); `HOSTED_CODEX_LINE` (`codex --sandbox danger-full-access`, the manual Codex line of the connect card, tutorial step 10 and docs/user/cloud.md); *(Publishing)* `pageProject()` (`{login, slug}` of `/<login>/<slug>/…` with the gateway's `parseCloudPath` rule, from the page — the publish routes name this slug, never `hosted.project`) |
| `client.ts` | the gateway API at the origin root: `me()`, `restartWorkspace()`, `operation(id)` (`/_/api/…`, JSON, same-origin cookie); a 401 ends the session (the gateway's own answer: no confirmation needed); `operationOf`; *(spec §13.7 Preview access)* `previewHandoff({id, h, r})` (`POST /_/api/preview-handoff` → `{url}`, the Preview frame's completion): every refusal is a `PreviewHandoffError` whose `reason` tells `signed-out` (401), `not-found` (404), `rate-limited` (429) and `failed` (anything else, an answer without a string `url` included) apart; *(Publishing, spec §13.13)* `publish(slug, {compile, makeDefault?})` (202 → the operation; only those two keys are sent), `unpublishSite(projectId)`, `setDefaultSite(projectId \| null)` (both → `{publish}`), `rotatePreview(slug)` (the existing route, for a publish refused `preview-link`); *(zip, spec §13.15)* `downloadCheck(slug)` (`POST …/download/check {}`) and `download(slug, {history})` (only `history` is sent → `{url, file}`) — the `.zip` itself is never fetched |
| `usage.ts` | `useCloudMe` (`GET /_/api/me`), `refreshMe`, `startMePolling` (at once, then every 5 min; never after the session ended), `usageNotice` (80 % warn / 95 % critical / 98 % full, from the ratio), the critical toast once per page load; `isCloudMe` also shape-checks *(Publishing)* `publish` (`isCloudPublishInfo`) and every `projects[].site` (`isCloudSite`) — a malformed answer keeps the last good one |
| `restart.ts` | "halugraph was updated — Restart workspace": confirm (unsaved changes saved first), `POST /_/api/workspace/restart`, poll, reload; gives up after `RESTART_TIMEOUT_MS` (10 min) in all with `RESTART_TIMEOUT_TEXT` and **Reload**; nothing after the session ended |
| `CloudBanner.tsx` | under the menu bar: `cloud-outdated-banner`, `cloud-usage-banner` (`data-level`) |
| `SessionDialog.tsx` | *You were signed out* (**Sign in again** → `signInHref()`, from the page), *Your access was removed*, *Your workspace stopped — reload to start it* (`session-dialog`, `data-ended`); Close hides it, the status bar item `status-session` shows it again |
| `publish.ts` | *(Publishing, spec §13.13 "UI: the hosted project page")* the Publish store `usePublish` (dialog open, the chosen build, the not-published default switch, the running publish and its progress, the last failure, inline errors) and `PUBLISH_TEXT` (every sentence of the spec's UI section). `publishViewOf` / `usePublishView` / `currentPublishView`: from the gateway's `me.publish` only (never `HostedInfo`, whose `publishUrl` is the App node's) and `pageProject()` — null (no button, no command) off a hosted page, without `me.publish` or off a project page; `blocker` (session ended → `SESSION_END_TEXT[…].title`, `problem.text`, "Publishing…"), the tooltip, this project's site (by project id; an orphan with the slug is not it). `publishableBuilds` (succeeded, compile ids, newest first = `newestSucceeded`). Flows (never throw; `refreshMe()` after each; nothing after the session ended): `publishProject(id, makeDefault)` (the id shown — `latest` or a non-id is never sent; one at a time; the progress toast "Publishing <slug>…" keeps polling with the dialog closed; "Published <slug> at <url>" with **Open** (`safeHttpUrl`, `noopener`) and **Copy link**; a failure's message and hint with **Restart workspace** on `outdated` and **Rotate preview link** on `preview-link`; a 404 poll → "halugraph restarted during the publish — publish again."; `PUBLISH_TIMEOUT_MS` 30 min, 30 failed polls in a row), `unpublishSite` (confirmed through `showDialog`), `setDefaultSite(on)` (at once, errors inline), `rotatePreviewLink` (the dashboard's rotate sentence, confirmed). `publishVisible` / `publishEnabled` for the command `cloud.publish` |
| `PublishButton.tsx` | the toolbar's **Publish** (`publish-button`, `data-tour="publish"`, a globe; between Push and Compile): absent without a view; disabled with the reason as tooltip and accessible name; a spinner while a publish of this project runs |
| `PublishDialog.tsx` | `publish-dialog` (`data-state` `not-published` / `publishing` / `published`): not published — the intro, the shared-origin sentence, `publish-address`, `publish-build` (a native select: e2e uses `selectOption`), `publish-default` with "Also at …" / "Replaces <other> at …", the shadowing warning (`publish-shadow-warning`), the limits, `publish-submit`; publishing — `publish-progress`; a failure — `publish-failure` (`data-code`) with its action; published — `publish-address`, `publish-copy`, `publish-open`, `publish-facts`, the default switch (`publish-inline-error`), `publish-shadowed`, "A newer build (<id>) exists." and **Republish latest build**, `publish-unpublish`. URLs are text; opened only through `safeHttpUrl` |
| `install.ts` | `installCloud()` (bootstrap): `touchStorageScope()` (the 30-project cap) and, on a hosted page (the meta, or once the project is hosted), `startMePolling()` |
| `zipLoader.ts` | *(zip, spec §13.15)* the eager door to the lazy chunk `zip/`: `zipDownloadVisible()` (the command's visibility: the storage-scope meta OR `hosted`), `runDownloadZip()` (`cloud.downloadZip`: nothing locally; refused after the session ended; `import('./zip/downloadFlow')` on a hosted page), `useZipChunk` (`wanted`: `App.tsx` mounts `zip/ZipDownloadHost` with `React.lazy` only then). Nothing else imports `zip/` (a test spies on its modules: a local page never loads them) |
| `zip/text.ts` | *(zip)* the Download .zip dialog's words (`ZIP_TEXT`, the history problems, the skip reasons, the size line "143 files · 12.3 MB + history 2 274 files · 35.7 MB", too large, Windows names, the agent-files line with escaped paths and "and N more"), `zipFailure(e)` (a refusal as the dialog shows it: the gateway's phrase as a sentence with its hint; 504 = the check took too long; read by shape, so neither client is imported), `zipCheckOf` (shape check of the check). Pure; the dashboard imports it |
| `zip/ZipDownloadDialog.tsx` | *(zip)* the dialog both pages share (`zip-download-dialog`, `data-state` `checking` / `failed` / `ready` / `minting`; `zip-history`, `zip-size`, `zip-skipped`, `zip-windows-names`, `zip-too-large`, `zip-agent-files`, `zip-error`, `zip-download-button`): presentational — the check, the mint and the close are props, no store, no client (`src/dashboard/dashboardImports.test.ts`). `downloadHref(url, origin)` takes only `/_/api/downloads/<base64url token>` on the page's origin; `clickDownloadLink` clicks a detached `<a download>` (never `fetch` + Blob). A refusal stays in the dialog with the choice kept |
| `zip/downloadFlow.ts`, `zip/ZipDownloadHost.tsx` | *(zip)* File → Download project as .zip…: refused after the session ended; unsaved edits → "You have unsaved changes. The .zip holds what is saved." (**Cancel** · **Download saved files** · **Save and download**, Push's `saveFirst`); the dialog for `pageProject()` (never `hosted.project`), a new check per opening; the info toast "Downloading <file> — your browser saves it." `ZipDownloadHost` (default export) is what `App.tsx` loads lazily |

**After the session ended** the actions that would only fail are off: the status bar's **Start agent** and `↑N` are
gone, the Push and *(Publishing)* Publish buttons are disabled (their tooltips name why), the commands `git.push`,
`git.pull`, `cloud.restartWorkspace`, `cloud.publish` and `terminal.new` are disabled, and terminals, agent launches,
push, pull, the restart and *(Publishing)* publish, unpublish, the default switch and the preview-link rotation refuse
at their source (`refuseAfterSessionEnd`). Save stays: after signing in again in another tab, saving works
(docs/user/cloud.md).

Elsewhere in `src/ui` for cloud mode: `api/base.ts` (`appBase`: every URL under the page's base path),
`state/storageScope.ts` (`scopedKey`), `state/safeUrl.ts` (`safeHttpUrl`), the hosted wording of
`components/AgentConnectCard.tsx`, `tutorial/steps.ts` (step 10), `App.tsx` (load error), `layout/StatusBar.tsx`,
the preview sandbox (`panels/PreviewPanel.tsx` `HOSTED_PREVIEW_SANDBOX`, on when `useHostedPage()`), *(zip)* the
launcher's note about imported agent files (`launcher/`, hosted pages only) and tutorial step 10's sentence, the hosted
Preview frame's hand-off (`panels/preview/hostedFrame.ts`: `src` starts at the plain preview URL and stays on the
preview host; one completion per frame mount when a cross-site frame rests on `/_/preview-handoff`; spec §13.7 Preview
access — the workspace-local preview address a hosted project server publishes for its agent is never read in
`src/ui` or `src/dashboard`, a test scans for it), server strings in
Markdown (`state/mdText.ts` `mdInlineCode`, `components/InlineCodeText.tsx`), the cloud-only File menu items
(`cloud.publish`, *(zip)* `cloud.downloadZip`, `cloud.dashboard`, `cloud.restartWorkspace`, `Command.visible`), *(Publishing)* the menu bar's
`PublishButton` (`layout/MenuBar.tsx`), the status bar's `status-site` (`layout/StatusBar.tsx`: "Published", a globe,
the site URL) and `App.tsx` (mounts `PublishDialog`, and *(zip)* the lazy `zip/ZipDownloadHost` once wanted); `bootstrap.ts`
puts the Publish store on `window.__halugraph.publish`.

## Test

```bash
npx vitest run src/ui/cloud src/ui/api src/ui/state/storageScope.test.ts src/ui/state/storageKeys.test.ts
npx vitest run src/ui/cloud/zip src/ui/cloud/zipLoader.test.tsx src/dashboard/dashboardImports.test.ts   # (zip) the dialog, the flow, the lazy chunk
node scripts/screenshots.mjs <dir> --only '^cloud-states$'   # banners and the session dialog, staged, dark + light
node scripts/screenshots.mjs <dir> --only '^cloud-publish$'  # the Publish button, dialog and status item, staged (mocked /_/api), dark + light
```

The real thing (a gateway, the fake GitHub, workspaces as processes) is the e2e suite `e2e/cloud/*.spec.ts`
and `halugraph-cloud dev` (spec §13.11).
