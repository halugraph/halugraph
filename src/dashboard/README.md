# halugraph cloud dashboard (`src/dashboard`)

The pages of cloud mode that are not a project (spec §13.2, §13.3): the user's **dashboard** at `/<login>/`,
the **admin page** at `/_/admin/` and *(auth: password)* the **sign-in page** at `/_/signin`. A separate Vite entry (`vite.dashboard.config.ts`, base `/_/dash/`) built into
`dist/dashboard` by `scripts/build.mjs`; the gateway serves the files at `/_/dash/…` (immutable) and `index.html`
for both pages, under its CSP: scripts only from `/_/dash/`, **no inline script** (App.test.tsx and
scripts/build.test.ts check the source and the build). React 19 + MUI with the project UI's theme
(`src/ui/theme.ts`, dark and light; the choice shares the UI's `halugraph.theme` key).

The dashboard talks only to the gateway API `/_/api/…` (`CLOUD_ROUTES`, `src/shared/cloudApi.ts`) with JSON; the
browser sends `Origin` itself, the identity is the session cookie. It never reaches a workspace directly.

## What the pages do

| page | contents |
|---|---|
| `/<login>/` | projects (open, create — **Empty project** or a **Template**, spec §13.8 — **New project from GitHub**, rename, stop, preview link with copy and rotate (*only you* can open it, signed in — spec §13.7 Preview access), push target, move to the trash with the typed confirmation); running operations with their progress; storage (usage bar with the levels of §13.5, trash, Empty trash); the workspace (status, version, stop, restart, the "halugraph was updated" banner); sessions (IP, country, browser; end one, **Sign out everywhere**); what the operator can see and "no backups — Push is your backup"; Sign out |
| `/<login>/?target=<slug>` | the same with the push target picker of `<slug>` open on its repository list — where Push sends a project without a target (`GitRemoteInfo.github.targetUrl`, the gateway's `targetPickerUrl`) and where the GitHub re-authorization comes back to (`route.test.ts` runs both links through the gateway's own functions); a slug that is not a project (renamed, in the trash) says so in a toast |
| `/_/signin?return=<path>` | *(auth: password, spec §13.3 Password sign-in)* **Login**, **Password**, **Sign in** → `POST /_/auth/password` `{login, password, return?}` (`return` only when it is a same-site path, `returnFromSearch`), then the answer's `redirect` — through `safeRedirect` (a path on this site, never back to `/_/auth` or `/_/signin`; else `/`). 401 "Wrong login or password" (the login stays, the password is cleared and focused; never "signed out"), 429 / 503 say when to try again (`Retry-After`), 503 `cloud-acl-invalid` shows the gateway's words and hint; one attempt at a time. `GET /_/auth/login` sends the browser here in password mode |
| `/_/admin/` | host (disk, memory, load, running workspaces, storage allocated vs budget), the ACL as loaded (valid / the error), users (role, in the ACL, workspace, usage, projects, last sign-in; **Stop** and **End sessions**), the audit log with paging. No link into anyone's dashboard or projects |

Errors: a **401** sends the browser to `/_/auth/login?return=<this page>` (once, however many calls fail); a
**429** says when to try again (`Retry-After`); every other refusal shows the gateway's `error` and `hint`.
GitHub lists need the session's in-memory user token: without it (`githubAuthorized: false`, or a 409
`auth-required`) the dialogs offer **Authorize on GitHub** — the project page's Push says the same — (a new sign-in
that comes back to the picker).
Long actions (create, import, restart) answer 202 with an operation the page polls (`operations.ts`).

**New project → Template** (spec §13.8 New project from a template; `ProjectDialogs.tsx`, tested in
`ProjectDialogs.test.tsx`). The **Template** radio group shows only when `me.projectTemplates` lists templates:
**Empty project** first and checked (it sends no `template`; the dialog closes at once and the Projects card follows
the operation, as without templates), then each template — its title names the radio, its description describes it
(`aria-labelledby` / `aria-describedby`); the arrow keys choose. With a template chosen, a note says the copy keeps
the template's history and has no remote, and the description's help says an empty one keeps the template's.
**Create** sends `{slug, name?, description?, template}` and the dialog follows the operation itself:

| state | the dialog |
|---|---|
| running | inputs and **Create** off; a `role="status"` line (`data-testid="new-project-progress"`) with the gateway's progress ("Starting your workspace…", "Downloading the template “<title>”…") and a bar; **Hide** (focused, described by the progress) replaces **Cancel** |
| **Hide** / Escape / backdrop | the dialog closes and hands the operation to the Projects card (its line, then the toast); the dialog stops polling |
| done | the dialog closes; toast "Created <slug>" with **Open**; `/me` reloads |
| failed | the gateway's `message` and `hint` (never a text of the dashboard's own); fields and choice kept, focus on **Project name**; **Create** tries again |
| refused at once (400 `unknown-template`, 409 `busy`, 409 `exists`, 507 `full`) or a poll that fails | the error in the dialog, as above |

A chosen template that leaves the list (the page reloaded `/me`) falls back to **Empty project**: what is checked is
what is sent. Leaving the page stops the polling.

**Preview link…** (spec §13.7 Preview access; `PreviewDialog`, tested in `ProjectDialogs.test.tsx` and
`DashboardPage.test.tsx`): a preview opens only for its owner, so the dialog says `PREVIEW_LINK_TEXT` — "Only you can
open this link — in a browser where you are signed in to halugraph (on a phone, sign in there first) …" — and never
"anyone with the link". Copy and **Open** use the project's `previewBaseUrl`; **Rotate link…** confirms with
`ROTATE_PREVIEW_TEXT` (the old link stops at once, open tabs too; a running project restarts). There is no "publish
it" sentence while the site has no publish domain (Publish adds it). A signed-out visitor of a preview comes back to
the hand-off after signing in: `safeRedirect` keeps the longest hand-off path (1887 characters) unchanged
(`route.test.ts`).

*(auth: password)* With `me.auth === 'password'` there is no GitHub App: **New project from GitHub**, the push target
column, **Push target…**, the `?target=<slug>` deep link and the GitHub authorization are hidden and GitHub is never
asked; the empty list says to clone a project in a terminal tab into `~/projects/<name>`, and **About your data**
says Push goes to a remote each project asks for, with a git sign-in kept in the workspace (spec §13.8).

## Files

| file | what |
|---|---|
| `index.html`, `main.tsx` | the page (no inline script; a stylesheet paints the background) and the entry |
| `App.tsx` | picks the page from the location (`route.ts`) inside the theme, environment and toasts |
| `route.ts` | `routeOf(pathname)` (dashboard, admin, *(auth: password)* `signin`), `targetFromSearch`, `signInUrl` (only same-site return paths), `authorizeUrl`, `newRepoUrl`; *(auth: password)* `safeRedirect`, `returnFromSearch` — pure |
| `SignInPage.tsx` | *(auth: password)* the sign-in page (`SIGN_IN_TEXT`) |
| `labels.ts` | `DASH_LABELS` (buttons, menu items, card titles), `TARGET_STEPS` (the push target picker's steps), `ONLY_SELECT` — the words `docs/user/cloud.md` quotes; `src/ui/panels/docs/cloud.test.ts` checks the guide quotes each one in bold — pure |
| `api.ts` | `createCloudApi({fetch, onSignedOut})`: one method per `CLOUD_ROUTES` entry, `CloudApiError` (status, hint, code, Retry-After, signedOut), `routeRequest`; *(auth: password)* `passwordSignIn` (its 401 is `WRONG_PASSWORD_TEXT`, never "signed out"), `waitText` |
| `operations.ts` | `pollOperation` (rides out transient failures, honours Retry-After, 404 → "no longer known", abortable) |
| `env.tsx` | `DashEnv` (api, navigate, location, clock, clipboard, intervals): `createEnv` / `browserEnv`, injected so tests need no browser |
| `format.ts` | bytes (GB = GiB), usage summary, relative times, workspace status words, `slugFromRepo` / `uniqueSlug` — pure |
| `themeMode.tsx`, `toast.tsx`, `components.tsx` | theme provider and toggle; one Snackbar; header, sections, usage bar, confirmation dialog |
| `DashboardPage.tsx`, `ProjectsCard.tsx`, `ProjectDialogs.tsx`, `GithubDialogs.tsx`, `AccountCards.tsx` | the dashboard |
| `AdminPage.tsx` | the admin page |
| `test/fakeCloud.ts` | an in-memory gateway (every `CloudApi` method a `vi.fn`, `failNext`, operations that finish after N polls) and fixtures; templates (`makeTemplates`, `state.templateOutcome` for a failed clone, `unknown-template` / `busy` as the gateway answers them) |

## Test

```bash
npx vitest run src/dashboard                       # jsdom: pages against the fake gateway, the API client, pure helpers
npx vitest run scripts/build.test.ts               # the real Vite build: one module script from /_/dash/, no inline script
node scripts/screenshots-cloud.mjs <private dir>   # dark + light pictures under the gateway's real CSP (fails on a violation)
node scripts/screenshots-cloud.mjs <dir> --only '^(signin|dashboard-password)'   # (auth: password) sign-in + no-GitHub dashboard
node scripts/screenshots-cloud.mjs <dir> --only '^new-project'   # New project: Template choice, cloning, a failed clone
npm run build:dashboard                            # dist/dashboard only
npm run dev:cloud                                  # the real thing: halugraph-cloud dev (fake GitHub, alice = admin, bob)
```

Words the user guide quotes (buttons, menu items, card titles, the picker's steps) come from `labels.ts`: rename one
there and update `docs/user/cloud.md` in the same change (`npx vitest run src/ui/panels/docs/cloud.test.ts`).

Rules: no inline scripts or event-handler attributes in `index.html`; no resource from another origin (fonts,
avatars — the CSP's `img-src` is `'self' data: blob:`, so users get an initial, not their GitHub avatar); every
API call goes through `api.ts`; external links get `rel="noopener noreferrer"`; the admin page never links into a
user. UI changes get a visual check in dark and light (`scripts/screenshots-cloud.mjs`, then look at the images).
