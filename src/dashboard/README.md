# halugraph cloud dashboard (`src/dashboard`)

The pages of cloud mode that are not a project (spec §13.2, §13.3): the user's **dashboard** at `/<login>/`,
the **admin page** at `/_/admin/` and *(auth: password)* the **sign-in page** at `/_/signin` and, with `signup:`, the **sign-up page** at `/_/signup`. A separate Vite entry (`vite.dashboard.config.ts`, base `/_/dash/`) built into
`dist/dashboard` by `scripts/build.mjs`; the gateway serves the files at `/_/dash/…` (immutable) and `index.html`
for both pages, under its CSP: scripts only from `/_/dash/`, **no inline script** (App.test.tsx and
scripts/build.test.ts check the source and the build). React 19 + MUI with the project UI's theme
(`src/ui/theme.ts`, dark and light; the choice shares the UI's `halugraph.theme` key).

The dashboard talks only to the gateway API `/_/api/…` (`CLOUD_ROUTES`, `src/shared/cloudApi.ts`) with JSON; the
browser sends `Origin` itself, the identity is the session cookie. It never reaches a workspace directly.

## What the pages do

| page | contents |
|---|---|
| `/<login>/` | projects (open, create — **Start from**: **Empty project**, a template, spec §13.8, or *(M7, zip)* **Upload a .zip**, spec §13.15 — **New project from GitHub**, rename, stop, preview link with copy and rotate (*only you* can open it, signed in — spec §13.7 Preview access), push target, *(M7, zip)* **Download .zip…**, move to the trash with the typed confirmation); running operations with their progress; storage (usage bar with the levels of §13.5, trash, Empty trash); the workspace (status, version, stop, restart, the "halugraph was updated" banner); sessions (IP, country, browser; end one, **Sign out everywhere**); what the operator can see and "no backups — Push or Download .zip is your backup"; Sign out. *(spec §13.13, while `me.publish` exists)* each published project's site link and **default** chip, **Published site…** (the site dialog), the **Published sites** card |
| `/<login>/?target=<slug>` | the same with the push target picker of `<slug>` open on its repository list — where Push sends a project without a target (`GitRemoteInfo.github.targetUrl`, the gateway's `targetPickerUrl`) and where the GitHub re-authorization comes back to (`route.test.ts` runs both links through the gateway's own functions); a slug that is not a project (renamed, in the trash) says so in a toast |
| `/_/signin?return=<path>` | *(auth: password, spec §13.3 Password sign-in)* **Login**, **Password**, **Sign in** → `POST /_/auth/password` `{login, password, return?}` (`return` only when it is a same-site path, `returnFromSearch`), then the answer's `redirect` — through `safeRedirect` (a path on this site, never back to `/_/auth` or `/_/signin`; else `/`). 401 "Wrong login or password" (the login stays, the password is cleared and focused; never "signed out"), 429 / 503 say when to try again (`Retry-After`), 503 `cloud-acl-invalid` shows the gateway's words and hint; one attempt at a time. `GET /_/auth/login` sends the browser here in password mode; a browser already signed in never sees the page (the gateway sends it to the account, spec §13.3). It shows only the sign-in: no downloads (the landing page and `/_/download` have them), Login focused |
| `/_/signup?return=<path>` | *(spec §13.3 Sign-up with a CD-Key; only with `signup:`)* **CD-Key**, **Login name**, **Password** → `POST /_/auth/signup`, then the answer's `redirect` through `safeRedirect`. The page checks the three itself first; a refusal stands under its field; closed: it says so. The sign-in page links it while it is open |
| `/_/admin/` | host (disk, memory, load, running workspaces, storage allocated vs budget), the ACL as loaded (valid / the error), users (role, in the ACL, workspace, usage, projects, last sign-in; **Stop** and **End sessions**), *(spec §13.13, while `GET /_/api/admin/sites` answers)* **Published sites** (every site and quarantined snapshot: link, owner and host change, size, files, published, default, state; the totals, `data_dir`'s free disk and inodes, damaged storage with its fix; **Unpublish** with a reason, **Block publishing** / **Unblock**), *(featured, spec §13.16, while the answer carries `featured`)* **Featured works** (the pins with **Approve**, **Move up** / **Move down** / **Move to…** / **Make hero**, **Unpin** with **Undo**; the search with **Pin**) and on each Published sites row a pin button (Pin / Unpin), the title and the shown name, the audit log with paging. No link into anyone's dashboard or projects — published URLs are public, so they are links (a new tab, `rel="noopener noreferrer"`) |

Errors: a **401** sends the browser to `/_/auth/login?return=<this page>` (once, however many calls fail); a
**429** says when to try again (`Retry-After`); every other refusal shows the gateway's `error` and `hint`.
GitHub lists need the session's in-memory user token: without it (`githubAuthorized: false`, or a 409
`auth-required`) the dialogs offer **Authorize on GitHub** — the project page's Push says the same — (a new sign-in
that comes back to the picker).
Long actions (create, import, restart) answer 202 with an operation the page polls (`operations.ts`).

**New project → Start from** (spec §13.8 New project from a template, *(M7, zip)* §13.15 New project from a .zip;
`ProjectDialogs.tsx`, tested in `ProjectDialogs.test.tsx`). The **Start from** radio group (it was **Template**) is
always shown: **Empty project** first and checked (it sends no `template`; the dialog closes at once and the Projects
card follows the operation), then each template of `me.projectTemplates`, then **Upload a .zip** — its title names
the radio, its description describes it (`aria-labelledby` / `aria-describedby`); the arrow keys choose. With a template chosen, a note says the copy keeps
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

*(M7, zip; spec §13.15)* **Upload a .zip** (described by `UPLOAD_ZIP_TEXT`, which ends with the trust sentence
`UPLOAD_TRUST_TEXT` "… upload only a .zip you trust"; while it is chosen that sentence also stands under the list,
`upload-trust`, since the list scrolls and may cut the description off): **Choose .zip…** (`<input type="file" accept=".zip,application/zip">`, `zip-file`) shows the file's escaped
name and size (`zip-file-name`) or why it cannot be sent (`zip-file-problem`, `zipFileProblem`: "Choose a .zip
file.", "This file is empty.", "This file is 120.3 MB; an upload can be at most 95 MB." — MiB written "MB", the file
rounded up, the limit `me.user.limits.maxZipUploadBytes`); an empty Project name (or one the file filled) is filled
from the file name (`slugFromZipName`); the Title and Description say "Leave it empty to keep the .zip's." **Create**
sends `{slug, name?, description?, upload: {file, bytes}}`, then `followZipUpload` (`uploadZip.ts`): the operation is
polled until it carries `uploadUrl` (taken only when it is this operation's `uploadZip` route), the file goes up
through `api.uploadZip` (an XHR `PUT`, `Content-Type: application/zip`, with progress), then the unpacking is polled.
`new-project-progress` (`data-phase` `starting` / `uploading` / `unpacking`): "Starting your workspace…" →
"Uploading <file>… 42 %" (a determinate bar) → "Unpacking and checking <file>…". **Hide** and Escape wait until the
bytes are sent ("Hide when the upload is done", `HIDE_AFTER_UPLOAD_TEXT`; leaving the page asks first). A failure
keeps the fields and the file; done with warnings keeps the dialog (`new-project-done`: "Created <slug>", the
gateway's sentences, **Open** · **Close**), done without warnings closes as for a template. Hidden after the upload,
the Projects card follows it: done with warnings, its toast counts them ("Created <slug> with 2 warnings — see
Projects") and the card keeps them at its top (`op-warnings`: "Created <slug>" and the sentences) until their
**Close** (`RunningOp.warnings`, `operationWarnings` in `operations.ts`). The gateway's sentences —
the warnings, an error's message and hint in `DialogError`, a toast — go through `SpanText` (`components.tsx`): each
path between U+2068 and U+2069 (`zipSpan`) is one monospace `code`, the isolates dropped (`zipTextParts`).

*(M7, zip)* **Download .zip…** (the project's ⋮ item): `ZipDownloadDialog` from `src/ui/cloud/zip/` — the project
page's own dialog, presentational — titled "Download <slug> as .zip", "Starting your workspace…" while `me` says the
workspace is not running, with `api.downloadCheck` / `api.download` (their 429 keeps the gateway's words); the toast
"Downloading <file> — your browser saves it." once the browser download started. The dashboard imports from `src/ui/`
only `theme`, `cloud/zip/ZipDownloadDialog` and `cloud/zip/text`, and those import no store or client
(`dashboardImports.test.ts`).

**Preview link…** (spec §13.7 Preview access; `PreviewDialog`, tested in `ProjectDialogs.test.tsx` and
`DashboardPage.test.tsx`): a preview opens only for its owner, so the dialog says `PREVIEW_LINK_TEXT` — "Only you can
open this link — in a browser where you are signed in to halugraph (on a phone, sign in there first) …" — and never
"anyone with the link". Copy and **Open** use the project's `previewBaseUrl`; **Rotate link…** confirms with
`ROTATE_PREVIEW_TEXT` (the old link stops at once, open tabs too; a running project restarts). While the site has a
publish domain the text goes on with `PUBLISH_INSTEAD_TEXT`, "To show an app to other people, publish it."; without
one there is no "publish it" sentence. A signed-out visitor of a preview comes back to
the hand-off after signing in: `safeRedirect` keeps the longest hand-off path (1887 characters) unchanged
(`route.test.ts`).

**Published sites** (spec §13.13 UI: the dashboard and the admin page; `me.publish` present = the site has a publish
domain, else nothing of this shows and no publishing route is called; tested in `DashboardPage.test.tsx` and
`AdminPage.test.tsx`):

| where | what |
|---|---|
| Projects card | a published project's row: its site link `<login>.<domain>/<slug>/` (`project-site-link`, a new tab, no opener; only an absolute http(s) URL becomes a link — `safeSiteUrl`) and a **default** chip, or "published site offline" (`project-site-offline`) while it is not served; the ⋮ item **Published site…** |
| site dialog (`SiteDialog`, `site-dialog`) | published: the address with **Copy link** / **Open**, the facts ("Build <id> · published … · N files, X MB · k hidden files left out"), the shadowed paths, **Make this my default site** (`site-default`, applied at once, errors inline), **Republish latest build** (sends `latest`), **Unpublish…** (`site-unpublish`, confirmed: "<url> stops working at once …"). Not published: the intro and one-origin sentences, the address it would have, the switch (sent as `makeDefault`), the shadowing warning, the limits, **Publish latest build**; at `maxSites` the "unpublish one first" sentence. With `me.publish.problem` its text replaces the publishing controls (Unpublish stays). A publish is followed in the dialog (`site-progress`; **Hide** hands it to the Projects card, whose toast names the build); the result names the build it published; a failure shows the gateway's message and hint — `outdated` adds **Restart workspace**, `preview-link` **Preview link…**, a forgotten operation says "halugraph restarted during the publish — publish again." |
| rename / trash dialogs | "Its published site moves to <new url>; …" / "Its published site <url> is taken down." |
| Preview link… | adds "To show an app to other people, publish it." (`PUBLISH_INSTEAD_TEXT`, spec §13.7) |
| **Published sites** card (`published-sites`) | the host (a new tab), "N of M sites · X MB" (orphans count), the default, the problem text, orphans ("<slug> — its project is gone (not served)") with **Unpublish…** |
| admin **Published sites** (`admin-sites`) | the table (`admin-site` rows), states "served", "access removed", "login can't publish", "not allowed", "blocked", "project gone", "taken down until <date>", "was <old login>"; **Unpublish** (`admin-site-unpublish`, a danger confirmation with an optional reason ≤ 200), **Block publishing** per owner and **Unblock** in the blocks list (`admin-site-block`); a 404 hides the card |

*(featured, spec §13.16 UI: the dashboard, the project page and the admin page; every sentence from
`src/shared/featured.ts` — `featuredLabel`, `featuredWaitingLabel`, `FEATURED_TEXT`, `FEATURED_REFUSAL_TEXT`,
`FEATURED_STATE_TEXT`; tested in `ArtistCard.test.tsx`, `FeaturedCard.test.tsx`, `DashboardPage.test.tsx`,
`ProjectDialogs.test.tsx` and `AdminPage.test.tsx`)*:

| where | what |
|---|---|
| Projects card | a featured work's site line gets a chip (`project-site-featured`): **Featured at <d>** while shown, **Awaiting review at <d>** while its new build waits; a link to the Featured page (`safeSiteUrl`, a new tab, no opener); the line wraps, below 600 px the chip has its own line. A rename answer that leaves `featured` out keeps the chip until the next `/me` |
| site dialog | `site-featured`: shown — `siteFeatured`, `siteHero` on the hero, `siteTextCard` for a text card, `siteRepublish`; waiting — `siteWaiting`. The unpublish confirmation and the trash dialog add `FEATURED_TEXT.unpublish`. `SITE_TEXT` gains nothing (it stays the project page's `PUBLISH_TEXT`) |
| **Artist profile** card (`ArtistCard.tsx`, `artist`, under Published sites while `me.publish.artist` is sent) | **Artist name** (its placeholder: what it falls back to — the GitHub name when it passes the rule, else the login) and **Homepage** with **Save**: problems inline by `artistNameProblem` / `homepageProblem`, only changed keys sent, `null` for a cleared field, the normalised answer shown; **Don't feature my works** saves on its own (`{noFeature}`) and, while works are featured or awaiting review, first asks with their count (`optOutConfirm`, **Turn on**). Errors in the card; while a request runs Save is off, the fields are read-only and the switch ignores changes (`aria-disabled`) — never `disabled`, so the focus stays |
| admin **Featured works** (`FeaturedCard.tsx`, `admin-featured`, under Published sites while `sites.featured` is sent) | "N shown of M" (M = `max_featured`) and "K waiting for approval", **Open <d>**, the apex's state ("Shown at <d>", "Not shown — <d> redirects to <P>", "halugraph can't tell now — <d> answers 503", the damaged `featured.json` with its fix); each pin (`admin-featured-pin`, `data-pin`, `data-slug`, `data-state`): the live build's thumbnail (`adminCardPictureUrl` with `?build=<compile>`: a new build is a new address, `img-src 'self'`) or "text card", position and **Hero**, the title linking to the work, "by <name> (<login>)" and the homepage (`homepageLabel`, `rel="noopener noreferrer nofollow ugc"`), size with "every visitor loads <size>" on a hero above 20 MiB, "Loads scripts from …", who pinned / approved it, "Artist profile changed since approved", a hidden pin's `FEATURED_STATE_TEXT` and "unpinned at <time> unless that changes", "waiting for approval: build <live> (approved: <approved>)"; **Approve** (`changed`, and *(D1)* a shown pin with `profileChanged`: `{approve: true, build}`; approving the held build renews the approval), **Move up**, **Move down**, **Move to…** (a position 1…n), **Make hero** (only `{at}`, any state, never approving), **Unpin** (no question; `UndoSnackbar` `featured-undo` offers **Undo**: `{at: former position, at most n+1, build: the approved compile}`, so a republished work's Undo is refused `build-changed`); below 600 px icon buttons with names. The search (`admin-featured-result`) over served, unpinned works by login, slug, shown name and title, each with its thumbnail and **Pin** (`{build}` with the live build), off (`aria-disabled`, focusable) with the refusal sentence as tooltip and description (`pinRefusal`: `featured.json` damaged, not served, opted out, turned off, at the limit); `adminPinHelp` beside it. One pin request at a time (the card's and the table's), the second click of a double click ignored (`repeatedClick`); buttons are never turned off while a request runs, so the focus stays — after the answer on the same action or the pin's nearest one that is on (`focusPinAction`, Unpin last), after Unpin on **Undo** (`UndoSnackbar`), after Undo back where the Unpin was, after a search's Pin on the search field |
| admin Published sites rows | with `featured`: a pin button first (`admin-site-pin`: **Pin** `{build}` / **Unpin** with Undo, named for what it does — no `aria-pressed`; one element, so the focus stays; a double click's second click ignored; off — `aria-disabled`, focusable — with `pinRefusal`'s sentence as tooltip and description), the title above the address, the shown name in the Owner cell (at most 220 px; Size never wraps); the **Unpublish** confirmation adds `adminPinned` (N = the pin's position, the number the card shows), **Block** lists every pin of the user (`admin-confirm-pins`) |

*(halugraph AI, spec §13.17)* While `me.ai` is sent (cloud.yaml has `ai:` and the user's budget is above 0), the
dashboard shows the **halugraph AI** card right after Storage (`HalugraphAiCard`, `AI_CARD_TEXT`, test id `halugraph-ai`, *(the local model)* its line `halugraph-ai-local`;
in `AccountCards.tsx`). It reads "Today: **$0.42** of $5.00 — resets at 00:00 UTC (in 5 h)." with a bar that shows the
use (never the remainder, `aiUsedPercent`) and stops at 100 % (`aria-valuetext` "$0.42 of $5.00"; error colour with a
problem, else warning from 80 %). Below it come the problem's text (`me.ai.problem`: used up, everyone's budget used up,
off), the model (with several in `me.ai.models` "Gemini Helium or Gemini 4 Carbon") and the site that pays, where to start it, and the restart hint. With a budget of 0 (the gateway could
not ask the service) only the problem is shown, never "$0.00 of $0.00". The admin page (`AdminPage.tsx`,
`ADMIN_AI_TEXT`) shows the **halugraph AI** card while the overview has `ai` (`admin-ai`, `data-service`, `data-on`). Its
Section title is "halugraph AI" (never a `Figure` label, which upper-cases: `AdminPage.test.tsx` checks that no element
holding it is upper-cased or capitalized, ancestors included). Its subtitle is the UTC day and an On / Off chip sits
beside it. The card says "Service running" or "Service does not answer (`systemctl status halugraph-ai`)"; then
"Off: <reason>" when the service runs but is off; the model, or with two or more in `ai.models` the use of each (`admin-ai-models`: it is use, not what users can choose); "Today (UTC): $3.10 of $15.00 · 212 requests · 4 users"
with a bar; "Charged as reserved: …" (a tooltip explains it); "Input above the bound: N" (above 0 is a warning: report
it); "Google, <time>: <text>"; and where per-user budgets are set. When the service does not answer, no totals are
shown (the gateway sends 0 for what it cannot know). There are no buttons. The Users table gets an **AI today** column
(`admin-user-ai`: "$0.42 / $5.00", the requests, "not listening" when a running workspace's row says
`listening: false`; "—" without a budget), shown only while `overview.ai` is present. `api.ts` drops a malformed `ai`
from `/me` (`cloudAiInfoOf`) and from the overview's card or a row (`adminAiOverviewOf`, `isAdminAiRow`), or a malformed list of models alone, and keeps the
rest of the answer. "halugraph AI" is always lower-case.

*(auth: password)* With `me.auth === 'password'` there is no GitHub App: **New project from GitHub**, the push target
column, **Push target…**, the `?target=<slug>` deep link and the GitHub authorization are hidden and GitHub is never
asked; the empty list says to clone a project in a terminal tab into `~/projects/<name>`, and **About your data**
says Push goes to a remote each project asks for, with a git sign-in kept in the workspace (spec §13.8).

## The phone form

*(Mobile first, spec §13.6 The dashboard on a phone.)* `usePhone()` says whether the page has its phone form: the **Phone layout**
setting of `src/shared/phoneLayout.ts`, chosen on the **Settings** card. Most of the form is a theme: `phoneTheme` moves every breakpoint out of reach (all is `xs`) and
gives buttons, fields, dialogs and tables their phone sizes, so a new card needs little of its own:

* a table cell gets `data-label="<its column>"` (rows become cards); a table of a few narrow columns gets `data-compact` and stays one;
* a small link that stands alone gets `data-thumb` (44 px to press);
* dialogs use `phone/Dialog.tsx`, menus `phone/ActionMenu.tsx`: Back closes both;
* a new dashboard or admin card goes into one of the screens in `DashboardPage.tsx` / `AdminPage.tsx`, with a key: both forms are one tree
  (`Slot`, `phoneCards`), so a resize keeps what somebody types;
* nothing may be told by hover only.

`scripts/screenshots-cloud.mjs` takes phone sizes by default and fails on what `scripts/phone-audit.mjs` finds.

## Files

| file | what |
|---|---|
| `index.html`, `main.tsx` | the page (no inline script; a stylesheet paints the background) and the entry |
| `App.tsx` | picks the page from the location (`route.ts`) inside the theme, environment and toasts |
| `route.ts` | `routeOf(pathname)` (dashboard, admin, *(auth: password)* `signin`, `signup`, *(assistants)* `connect`), `targetFromSearch`, `signInUrl` (only same-site return paths), `authorizeUrl`, `newRepoUrl`; *(auth: password)* `safeRedirect`, `returnFromSearch` — pure |
| `SignInPage.tsx` | *(auth: password)* the sign-in page (`SIGN_IN_TEXT`; `onlyHere`: it names its own host as the only one that asks for the password — spec §13.13, published sites live on another domain); *(spec §13.14)* only the sign-in card — no downloads, no "or" divider —, the Login field focused at the start |
| `SignUpPage.tsx`, `cdKeyInput.ts`, `signupMeta.ts` | *(spec §13.3 Sign-up with a CD-Key)* the sign-up page (`SIGN_UP_TEXT`, quoted by the user guide); the key field's dashes, caret and paste (pure); the page's `halugraph-signup` tag: open or closed, the storage |
| `Downloads.tsx` | *(installers, spec §13.14 Downloads)* `readDownloadsBlock` (the gateway's data block of the dashboard and admin pages, shape-checked by `parseDownloadsBlock`) and `DOWNLOAD_LINK_TEXT` (the Workspace card's link to `/_/download`, `AccountCards.tsx`); the sign-in page has no block and no downloads card |
| `labels.ts` | `DASH_LABELS` (buttons, menu items, card titles; *(§13.13)* the publishing ones), `TARGET_STEPS` (the push target picker's steps), `ONLY_SELECT` — the words `docs/user/cloud.md` quotes; `src/ui/panels/docs/cloud.test.ts` checks the guide quotes each one in bold — pure |
| `api.ts` | `createCloudApi({fetch, onSignedOut})`: one method per `CLOUD_ROUTES` entry but the Preview panel's hand-off, `CloudApiError` (status, hint, code, Retry-After, signedOut), `routeRequest`; *(auth: password)* `passwordSignIn` (its 401 is `WRONG_PASSWORD_TEXT`, never "signed out"), `signUp` (refusals keep the gateway's words, `code` and `field`), `waitText`; *(§13.13)* `publishSite`, `unpublishSite`, `setDefaultSite`, `adminSites`, `adminUnpublishSite`, `adminPublishing` (bodies with the contract's keys only, no empty reason; answers shape-checked); *(M7, zip)* `downloadCheck`, `download` (a 429 keeps the gateway's words), `uploadZip` (XHR, never fetched); *(featured, §13.16)* `setArtist` (only the keys given, `null` clears → `CloudPublishInfo`), `adminPinSite` (`at` a number, `approve` only `true`, `build` a text), `adminUnpinSite` (→ `AdminSitesResponse`), `adminCardPictureUrl` (the card-picture route's path for an `<img src>`, with `?build=<compile>` when given, never fetched) |
| `uploadZip.ts` | *(M7, zip)* `xhrUploadZip` (the raw `PUT` with progress; refusals as `CloudApiError`, 401 → signed out), `followZipUpload` (wait for `uploadUrl` → send → unpacking; phases for the dialog) |
| `operations.ts` | `pollOperation` (rides out transient failures, honours Retry-After, 404 → "no longer known", abortable) |
| `env.tsx` | `DashEnv` (api, navigate, location, clock, clipboard, intervals): `createEnv` / `browserEnv`, injected so tests need no browser |
| `format.ts` | bytes (GB = GiB), usage summary, relative times, workspace status words, `slugFromRepo` / `uniqueSlug`; *(§13.13)* `formatCount`, `safeSiteUrl`, `siteAddressText`, `siteAddressOf`, `siteFactsText` — pure |
| `themeMode.tsx`, `toast.tsx`, `components.tsx` | theme provider and toggle *(brands, spec §13.18: names, sentences, mark and theme come from `src/ui/brand.ts`)*; one Snackbar; header, sections, usage bar, confirmation dialog |
| `DashboardPage.tsx`, `ProjectsCard.tsx`, `ProjectDialogs.tsx`, `GithubDialogs.tsx`, `AccountCards.tsx` | the dashboard (*(§13.13)* `SiteDialog` / `SITE_TEXT` in `ProjectDialogs.tsx`, `PublishedSitesCard` in `AccountCards.tsx`; *(installers)* the Workspace card's link **Run halugraph on your computer** → `/_/download`, only while the gateway's downloads block is on the page; *(featured)* the Featured chip in `ProjectsCard.tsx`, the site dialog's / trash dialog's `FEATURED_TEXT` sentences; *(spec §13.3 Sign-up with a CD-Key)* `PasswordCard` in `AccountCards.tsx`, while `me.passwordChange` is sent) |
| `SettingsCard.tsx` | *(mobile first)* the **Phone layout** choice and **Allow zoom**; in the phone form also Admin and **Sign out**; `PhoneLayoutButton`, the header's way back from **Never** |
| `phone/` | *(mobile first)* `context.tsx` (`PhoneProvider`, `usePhone`), `theme.ts` (`phoneTheme`, bar heights, safe areas), `PhoneNav.tsx` (the bar, `Slot`, `phoneCards`), `ActionMenu.tsx` (menu or sheet), `Dialog.tsx`, `back.ts` and `keyboard.ts` (hooks over `src/shared/backStack.ts` and `visibleArea.ts`) |
| `ConnectPage.tsx` | *(assistants, spec §13.19)* the page of agreement at `/_/connect`: its states, the password again, the way back (`assistantRedirect` of `route.ts`), the 500 ms between the button's appearance and the first press it takes |
| `AssistantsCard.tsx` | *(assistants)* the **Connected assistants** card, `useAssistants` (asks only where `/me` says `assistants`), `AssistantNotices` (closed ones are remembered in this browser; several new connections share one) |
| `assistantsText.ts` | *(assistants)* every sentence of both, and the steps per assistant; quoted by the user guide |
| `siteName.ts` | `siteName()`: the site's name, in one place |
| `ArtistCard.tsx` | *(featured, §13.16)* the **Artist profile** card (`ARTIST_CARD_TEXT`) |
| `AdminPage.tsx` | the admin page (*(§13.13)* the Published sites card, `ADMIN_SITES_TEXT`; *(featured)* the pin toggles, the takedown confirmations' pins, Undo; *(spec §13.3 Sign-up with a CD-Key)* the view-only CD-Keys card, `ADMIN_CDKEYS_TEXT`, absent when `adminCdKeys` answers 404) |
| `FeaturedCard.tsx` | *(featured, §13.16)* the admin's **Featured works** card (`FEATURED_CARD_TEXT`, the spec's words), `pinRefusal`, `rowFeaturedState`, `featuredDomain`, `Thumbnail`, `UndoSnackbar` |
| `test/fakeCloud.ts` | an in-memory gateway (every `CloudApi` method a `vi.fn`, `failNext`, operations that finish after N polls) and fixtures; templates (`makeTemplates`, `state.templateOutcome` for a failed clone, `unknown-template` / `busy` as the gateway answers them); *(§13.13)* `makeSite`, `makePublish`, `makePublishedMe` (a default, an unpublished project, an orphan; each problem code), `PUBLISH_PROBLEMS`, `makeAdminSites` (served, a host change, an orphan, a quarantined snapshot, a block), `state.publishOutcome`, `state.latestBuild`, `state.adminSites` (null = publishing off); *(M7, zip)* `makeZipCheck`, `state.zipCheck`, `state.downloadOutcome`, creates with `upload` (`uploadUrl` on the second poll, `state.uploadHook` to report progress and hold the `PUT`, `state.uploadOutcome`, `state.uploadWarnings`); *(featured)* `makeArtist` (in `makePublish`), `setArtist` with the shared rules, `makeAdminSites`' Featured works card, `makeFeaturedScene` (a hero, shown works, an `access` pin, a waiting one, an opted-out owner), `makePin`, `makeFeatured`, `syncFeatured`; `adminPinSite` / `adminUnpinSite` with the API's rules and refusals; the admin's Unpublish and Block unpin |

## Test

```bash
npx vitest run src/dashboard                       # jsdom: pages against the fake gateway, the API client, pure helpers
npx vitest run scripts/build.test.ts               # the real Vite build: one module script from /_/dash/, no inline script
node scripts/screenshots-cloud.mjs <private dir>   # dark + light pictures under the gateway's real CSP (fails on a violation)
node scripts/screenshots-cloud.mjs <dir> --only '^(signin|dashboard-password)'   # (auth: password) sign-in + no-GitHub dashboard
node scripts/screenshots-cloud.mjs <dir> --only '^(dashboard-password-card|admin-cdkeys)'   # (§13.3 Sign-up with a CD-Key) both cards
node scripts/screenshots-cloud.mjs <dir> --only '^new-project'   # New project: Start from, cloning, a failed clone
node scripts/screenshots-cloud.mjs <dir> --only 'site|publish'   # (§13.13) site dialog, unpublish, Published sites card, admin sites
node scripts/screenshots-cloud.mjs <dir> --size 1600x1000,390x844 --only '^(dashboard-ai|admin-ai)'
                                  # (halugraph AI, §13.17) dashboard-ai, dashboard-ai-used-up, dashboard-ai-unreachable,
                                  #   admin-ai, admin-ai-off, admin-ai-unreachable
node scripts/screenshots-cloud.mjs <dir> --size 1600x1000,390x844 --only '^(artist|projects-featured|site-dialog-featured|admin-featured|admin-unpin|admin-sites$)'
                                                   # (featured, §13.16) the Artist profile card, the chips, the admin's Featured works
node scripts/screenshots-cloud.mjs <dir> --size 360x740 --theme dark --only '^(dashboard|phone)'   # the phone form
npx playwright test e2e/cloud/cloud-dashboard-phone.spec.ts --workers=4 --output <private dir>   # taps, Back, the setting, the audit
npm run build:dashboard                            # dist/dashboard only
npm run dev:cloud                                  # the real thing: halugraph-cloud dev (fake GitHub, alice = admin, bob)
```

Words the user guide quotes (buttons, menu items, card titles, the picker's steps) come from `labels.ts`: rename one
there and update `docs/user/cloud.md` in the same change (`npx vitest run src/ui/panels/docs/cloud.test.ts`).

Rules: no inline scripts or event-handler attributes in `index.html`; no resource from another origin (fonts,
avatars — the CSP's `img-src` is `'self' data: blob:`, so users get an initial, not their GitHub avatar); every
API call goes through `api.ts`; external links get `rel="noopener noreferrer"`; the admin page never links into a
user (published sites are public pages, not a user's: the admin page links them, in a new tab without opener or
referrer); a site URL becomes an `href` only through `safeSiteUrl` (absolute http(s)). UI changes get a visual check in dark and light (`scripts/screenshots-cloud.mjs`, then look at the images).
