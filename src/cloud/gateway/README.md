# src/cloud/gateway — the cloud gateway (M7)

The unprivileged, internet-facing process of cloud mode (`halugraph-cloud gateway`, spec §13.1): login, the ACL,
sessions, the dashboard, the UI's static files, routing, the response policy, preview hosts, *(spec §13.13)* published
sites, *(spec §13.15)* project archives (Download .zip, New project from a .zip), operations, rate limits and the audit log. It runs as the system user `halugraph`, never runs user code, and reaches a workspace only over
TCP to the address `wsd` returned, with the per-start workspace key (`x-halugraph-workspace-key`). Everything a
workspace answers is untrusted.

Two build areas share this folder: the **core** (the request pipeline, policies, proxy, WebSockets, previews, pages,
UI files) and the **services** (workspaces, admission, idle, operations, the dashboard / git / admin API); *(spec
§13.13)* **published sites** (the site store, serving on the publish domain, the publish pipeline and its routes, the
`sites` host CLI) have their own section below.

Every file of the folder is listed below (sources, their sibling `*.test.ts`, and the test-only kits).

## Core files

| file | what |
|---|---|
| `server.ts` | `startGateway` / `runGateway`: refuses to start, before it listens, while a profile cannot be read by this halugraph (`UserStore.checkProfiles`, else a full `list()`: damaged, unreadable, a newer schema after a rollback — every file named, spec §13.9); listen (systemd fd 3, `unix:<path>`, TCP; request headers ≤ 64 KiB) only after `cloudConfigProblem` passed (the `process` backend: `insecure_dev`, loopback TCP, a loopback GitHub), default `GatewayDeps` from their factories (`idleIntervalMs` / `usageIntervalMs` → the workspace manager; its own audit log wrapped by `aggregateLoginStarts` — `login-started` bounded per network and in all, strangers' `login-refused` lines bounded too (round 6), the last summaries written at `close()`), the pipeline (below), WebSocket registry (also upgrades still on their way, `PendingUpgrade`) and close codes, the `request-refused` (through `refusalAudit.ts`; `refusalStats()` for tests) and `terminal-opened` / `terminal-closed` audit lines, `close()` ≤ 3 s that never stops a workspace (in what is left of it the audit limiters first wait for their lines in flight, ≤ 2 s, then write their last summaries — round 6); *(spec §13.14)* the release's editor screenshot read once at start (`ogDir`, `--og-dir`; default `defaultOgDir`), the public files before the session is read, the default `x-robots-tag` on the public host, the landing page's context (`version`, `og`, *(spec §13.13)* `publish`: "how 3" names Publish), the sign-in page's tags (the cached template rewritten once); *(installers, spec §13.14 Downloads)* the release's desktop packages read once at start (`downloadsDir`, `--downloads-dir`; default `downloadsSource`: `<app>/dist/downloads` from the bundle, checked to be this release, none from the sources; `downloadKeys` / `env` for `trustedDownloadKeys`; a refusal logs `gateway: no downloads (<reason>)` and never stops the start), their public files and `/_/download` (rendered once), the landing page's downloads section, the data block `#hlg-downloads` after the sign-in page's share tags and in the dashboard pages (each page's CSP hashes its final HTML); *(spec §13.13)* the host kinds `site` and `publish-apex` (`siteHost.ts`; the preview port rule; 421 while publishing is off), upgrades on them → 404, the site store opened at start while publishing is on (`GatewayDeps.sites`, `data_dir/sites/` 0700), its background sweep after listening and every 60 s (`siteSweepIntervalMs`; it never delays `/_/health`), and `publishBlocked` handed to the workspace manager (a blocked user's project servers start without `HostedInfo.publishUrl`) |
| `refusalAudit.ts` | `createRefusalAudit(audit)` (round 5): which Origin / Fetch Metadata refusals become `request-refused` lines — one a minute per session, or signed out per IPv6 /64 or IPv4 address (a client's repeats are neither written nor counted); at most 3 a minute per /56, 5 per /48 and 5 per IPv4 /24 (`REFUSAL_LINES_PER_NETWORK`), then one summary line per network and minute (`aggregated: N more refused request(s) from <network> in the minute from <time>`, `ip` the network); at most 60 lines of signed-out clients a minute in all (`REFUSAL_LINES_PER_MINUTE`), the rest in one global line (`aggregated: N more refused request(s) since <time>`, no `ip`); a session's line stays out of the 60 and has its own 16 in flight, untouched by strangers' lines or the backlog (round 6); at most 16 strangers' lines in flight and none queued while the audit log has more than 64 waiting (`auditBacklog`) — a refusal without room, a failed write and a summary without room are counted into the global line (the last free slot is kept for it); one LRU map of ≤ 10 000 keys; O(1) per refusal; summaries by the next refusal, one unref'd timer, `flush()`, `close({ waitMs })` — which first waits for the lines in flight (≤ 2 s, `REFUSAL_CLOSE_WAIT_MS`), and sends only what still has no room to the journal; options `event`, `noun`, `reasonPrefix`, `perClient: false` (the `login-refused` lines of strangers' callbacks, `../auth/loginStartAudit.ts`) |
| `router.ts` | `RouteTable`: the route modules' `GatewayRoute`s; literal segments match like Express (any case, trailing slash, `%61` = `a`), params keep their case; HEAD → GET; 405 with `Allow` |
| `policy.ts` | `checkPublicRequest` (§13.3 request checks; the audit reasons `origin-missing`, `origin-mismatch`, `fetch-site-<cross-site, same-site, none, other>`; the one frame navigation another site may make: GET `/_/preview-handoff`, mode `navigate`, dest `iframe` / `frame` — `RequestFacts.previewHandoff`), `classifyProjectPath`, `proxyPathProblem`, the request / response header allowlists, *(spec §13.14)* `RequestFacts.isPublicFile` (a GET / HEAD of a public file skips the `Sec-Fetch-Site` rule: another site may show the picture), `proxiedResponse` (`x-robots-tag: noindex, nofollow` forced over the workspace's, 3xx and 401 → invalid — "signed out" is the gateway's own answer —, API answers must be JSON, asset CSP, scripting types → `application/octet-stream`, forced headers; `privateCacheControl`: a workspace never makes an answer shared-cacheable — `public`, `s-maxage`, `proxy-revalidate` dropped, `private` added unless `no-store`), `previewResponseHeaders` (drops Set-Cookie, Service-Worker-Allowed and Clear-Site-Data; `private, no-store` and CORP `same-origin` replace the build's own, HSTS over https — spec §13.7 Preview access), `isOwnPreviewOrigin` (a preview page's own Origin: the public scheme + the Host sent), `decodeUnreserved` |
| `csp.ts` | `pageCsp` (UI page / dashboard: scripts only from `<public_url>/_/ui/` or `/_/dash/` + the sha256 of each inline script; frames from the preview hosts and `'self'` — the attachment viewer frames a PDF from `…/api/assets`, sandboxed by the asset CSP), `inlineScriptHashes`, `uiPageHeaders`, `plainPageHeaders` (pages without script), `assetCsp`, HSTS only over https; preview access (§13.7): `previewPolicyHeaders` (every preview-host answer: `private, no-store`, CORP, no-referrer, noindex, nosniff, HSTS), `previewPageHeaders` (the gateway's pages there: `PLAIN_PAGE_CSP` framed by `<public_url>`, no X-Frame-Options), `handoffPageHeaders` / `HANDOFF_PAGE_CSP` (the main site's hand-off pages: no script, `frame-ancestors 'self'`, SAMEORIGIN, private, no-referrer); *(spec §13.14)* `plainPageHeaders` carries `x-robots-tag: noindex, nofollow`, `PUBLIC_PAGE_CSP` / `publicPageHeaders` (the landing page: `plainPageHeaders` without `x-robots-tag`, images from `'self'`, no script); *(spec §13.13)* `sitePageHeaders` (the gateway's pages on site hosts: `PLAIN_PAGE_CSP`, CORP, DENY, the site host's HSTS, `strict-origin-when-cross-origin`), `siteFileHeaders` (published files), `publishApexHsts` (`includeSubDomains` on the apex and `www.`), `CLEAR_SITE_DATA` — none of them built on `plainPageHeaders`, so no `x-robots-tag` |
| `proxy.ts` | `proxyHttp` (streaming both ways, limits, abort propagation), `UpstreamPool` (one keep-alive agent per user: ≤ 128 sockets, idle 120 s), `bodyLimitProblem` (411 / 413 on Content-Length) |
| `ws.ts` | `proxyWebSocket`: checks the workspace's 101 (accept key, no extension, an offered subprotocol), `FrameRelay` parses frame boundaries only (no re-framing): 64 MiB frame limit (1009), pings every 30 s on both sides (their pongs swallowed), `Liveness`: a side that answers none of two pings (and sends nothing else) is cut — a dead browser does not hold a workspace socket, close codes 4401 / 4403 / 4503 (the range 4000–4999 is the gateway's: a workspace's close with such a code reaches the browser as 1011; a workspace's 401 to the handshake → 502), session re-check every 60 s, client data frames → activity |
| `previewHost.ts` | `<preview-id>.<preview_domain>` (§13.7), **for its owner only** (§13.7 Preview access; the order of checks below, "Preview access"): 600 / min / IP, the canonical host (301), GET / HEAD, the callback `/_/preview-auth`, the retiring service worker at any other path (`/_` included: an old build's worker registered there before `/_` was reserved is retired too), *(spec §13.14)* then `/robots.txt` → the fixed `PREVIEW_ROBOTS_TXT` (`Disallow: /` + `Disallow: /*`, `public, max-age=86400`) for every visitor, before any cookie or store, `/_` is the gateway's (the denied page `/_/preview-denied`, else 404), foreign subresources 401, the access cookie (else: a navigation → 302 to the hand-off with a signed state cookie, or 403 by the loop guard; a GET without Fetch Metadata → 401 linking to the hand-off; the rest → 401), sliding renewal, asleep 503 + `Retry-After: 60` — never starts anything (`peekProject`) —, the proxy (the page's own `Origin` dropped, any other passed on). `handlePreviewHandoff`: the main site's `GET /_/preview-handoff`. `createPreviewService` / `bindPreviewService` / `previewServiceFor(deps)`: one service per gateway (keys, boot id, burned nonces, liveness, the `request-refused` limiter), shared with the completion route; `PreviewService.handoff` is the owner check and the mint of both. Journal code `cloud-preview-token` (spec Appendix A.5): a refused callback, at most one line a minute per IPv6 /64 or IPv4 address, never a token, `h`, cookie or id |
| `previewAccess.ts` | preview access, the pure part (§13.7): keys derived from `session-key` (`derivePreviewKeys`), signed values (`signValue`: length and shape before any HMAC, the MAC's canonical spelling, constant time, a strict schema), tokens (single use from their first presentation, 60 s on the monotonic clock, the boot id), the state cookie and its done marker, the access cookie (`e = min(now + 12 h, the session's expiresAt)`, renewal under 6 h), liveness (one `SessionStore.peek` per session per 60 s, coalesced; `onEnded` wins; 15 min idle → dropped), `safePreviewPath`, `singleParams`, the Fetch Metadata predicates, `previewCookieValues` (more than 4 → none), `RETIRING_WORKER` |
| `uiStatic.ts` | `installUiBuilds` (copy `dist/ui` → `data_dir/ui/<version>/` — `<version>` is the release name `<version>-<sha7>`, and a folder once written is never rewritten: its files are cached as immutable —, keep 5 versions, `versions.json`; a `-dev` release (`isDevRelease`: from the sources) is rewritten when its build changed and served with `no-cache`), the UI page (relative URLs → `/_/ui/<version>/…`, terminal-token and storage-scope metas, escaped), `createStaticFiles` (regular files only, no dot files, never `.html`, immutable caching unless told otherwise); *(spec §13.14)* `injectAfterCharset` (tags right after the first `<meta charset…>`, else after `<head …>`, else at the start) and `replaceTitle` (the first `<title>` only) for the password-mode sign-in page |
| `pages.ts` | server-rendered pages without script: landing (*(spec §13.14)* `landingPage`: indexable, the share tags and the JSON-LD of `site.ts`, the editor screenshot with `srcset` when a 2× picture is installed, exactly one sign-in link with `rel="nofollow"`, the release name in the footer; *(installers)* with `LandingContext.downloads` (`DownloadsView`) the section **Run it on your computer** — Windows, macOS with its preview tag, Linux, in this fixed order, none highlighted; the needs line linked by `needsSegments`; the link to `/_/download` — and the "or" line before the sign-in link; without them the page as before), *(installers)* `downloadsPage` (`/_/download`: no script, `plainPageHeaders` + `PUBLIC_PAGE_CSP`; the section without its h2, what it needs — spec §14.2's rows with their OS notes —, updates, uninstall, the files with size and SHA-256, what the checksums protect; every word `DOWNLOADS_TEXT`), starting (refresh 2 s), busy, full, 404, preview 404, asleep, too many projects, access removed, errors; `PageContext.auth` — with `password` the landing page says "Sign in" and nothing names GitHub; preview access (§13.7): `asPreviewPage` (a preview host's headers), `previewSignInPage` (401 "Open this preview from halugraph": a link, and for agents the field `hosted.localPreviewBaseUrl` — or, a project without one, a workspace restart), `previewDeniedPage` (403 "This preview could not be opened": Try again, Open in a new tab), `PREVIEW_PAGE_TEXT` (the words of these pages that the user docs quote; `src/ui/panels/docs/cloud.test.ts`), `asHandoffPage` and `handoffFramePage` (401 "Opening the preview…") — the same for every id but the links that hold it; *(spec §13.13)* the site hosts' pages (`sitePageHeaders`, a "Published with halugraph" footer link): `siteNotFoundPage` (the same bytes for every owner case), `siteIndexPage` (the user index, `no-cache`), `siteErrorPage` (400, 405, 429, 503) |
| `site.ts` | *(spec §13.14)* the public pages' contract, pure (shared with `../doctor.ts`): `SITE_TITLE`, `SITE_DESCRIPTION`, `OG_IMAGE_ALT`, `LANDING_TEXT` (per sign-in kind; password mode never says GitHub), `landingHowText` / `LANDING_PUBLISH_CLAUSE` ("how 3" where the site publishes), `robotsTxt` (public host), `PREVIEW_ROBOTS_TXT` (every preview host), `robotsVerdict` (RFC 9309: merged groups, `*` / `$`, the longest match, Allow on a tie, percent-encoded; never throws, no regular expression from the file), `robotsSitemaps`, `sitemapXml`, `jsonLd` (one line, `<` `>` `&` U+2028 U+2029 escaped), `shareTags` (landing / sign-in head tags in the spec's order), `ogImagePath` / `OG_PATH_RE`, `OG_SIZES`, `OG_MAX_BYTES`, `OG_WARN_BYTES`, `NOINDEX`, `THEME_COLORS`; *(installers)* `downloadsDataBlock` (the sign-in page's `#hlg-downloads` block: a `DownloadsBlock` as one line of JSON, escaped like the JSON-LD); the lede names OpenCode |
| `publicFiles.ts` | *(spec §13.14)* `readOgImages(dir)` (`editor.png` 1200 × 630 ≤ 4 MiB, `editor@2x.png` 2400 × 1260 ≤ 8 MiB only beside it; regular files only, sized by `sniffAsset`, hashed: the first 16 hex of the SHA-256; else a reason), `defaultOgDir(appRoot, fromSource)` (`<app>/og` from the bundle, none from the sources), `publicFileFor(rawPath, og)` (exact paths only: robots.txt, sitemap.xml, the four icon paths, `/_/og/editor-<hash>.png`; another 16-hex name → a 302 to the current picture); *(installers)* `buildPublicFiles({…, downloads})`: `/install.sh` (inline text), `/_/dl/latest.json`, `/_/dl/latest.json.sig` (`no-store`), `/_/dl/<16 hex>/<name>` (an attachment, `immutable`), `/_/download` (the rendered page), all `noindex, nofollow`; any other `/_/dl/…` → 302 `/_/download`; without downloads none of them |
| `downloads.ts` | *(installers, spec §13.14 Downloads, §14.8)* `readDownloads(dir, {keys, release?})`: the folder accepted only as a whole — `latest.json` ≤ 64 KiB and `latest.json.sig` ≤ 1 KiB as regular files (lstat, `O_NOFOLLOW`), the signature line, its key among `keys` (else `signed with an unknown key <id>`), ed25519 over the exact bytes, `parseManifest` with all five kinds, this release (when asked), every file a regular file of its size and SHA-256, read into memory; `missing` when there is no folder (doctor warns); `trustedDownloadKeys` (`RELEASE_KEYS`, plus `HALUGRAPH_UPDATE_KEYS` only from the sources or with `insecure_dev`), `defaultDownloadsDir` / `downloadsSource`, `downloadPath`, the views `downloadsView` / `downloadsBlock`, `downloadsCheckLine` and `runDownloads` (`halugraph-cloud downloads --check <dir> [--release <R>]`: exit 0 / 1 / 2) |
| `downloadsTestKit.ts` | *(installers)* test-only: `testReleaseKey(seed)` (a deterministic ed25519 **test** key and its `ReleaseKey`), `writeTestDownloads(dir, o)` (the five files with deterministic bytes, the one-line manifest, its signature; edits before signing, another signer, unsigned), `REALISTIC_PACKAGE_SIZES`; used by the gateway, doctor and CLI tests, `e2e/cloud/cloud-downloads.spec.ts` |
| `siteIconData.ts` | *(spec §13.14)* generated by `scripts/site-icons.mjs` — do not edit: the halugraph mark as SVG, the 48 px ICO and the 180 px touch icon (base64); `siteIcon.test.ts` ties them to the data-URI favicon of `src/ui/index.html` and `src/dashboard/index.html` |
| `clientIp.ts` | `X-Halugraph-Client-IP` only from a unix-socket listener or a loopback peer, else `unknown` (rate limits and audit only) |
| `respond.ts` | (contract) JSON answers, `HttpError`, `readJsonBody`; `githubNotAvailable()` — the one 409 `not-available` ("GitHub is not connected on this server") of `auth: password` |
| `serverTestKit.ts` | test-only: fakes of `GatewayDeps` (cookie sessions with `onEnded`, `peek` and call counters — `calls.get` / `calls.peek` —, a workspace manager with `onStatus` and *(M7, zip)* the services extension `ready` / `withProjects` / `limitsFor` — `client`: the supervisor client `ready` answers), a fake supervisor that checks the key, raw HTTP / WebSocket helpers with any Host, an optional clock, `defaultDeps` (leave chosen deps to `startGateway`'s factories, e.g. the GitHub user API of the configured `auth`); *(spec §13.14)* `ogDir`, `dashHtml` (e.g. the real `src/dashboard/index.html`), `ogPng(width, height, variant)` (a real, decodable PNG fixture) and `ogHash`; *(spec §13.13)* `config: {publish}` gives the real site store as `kit.gw.deps.sites`; the fake supervisor's `site-archive` route (`FakeSupervisor.siteArchive`: an archive built with `siteArchiveBytes` — honest, or hostile: lying counts, a cut, trailing bytes, the abort frame, any path length, raw path bytes —, dripped, reset, stalled, another content type, or a JSON refusal; `siteArchiveRequests`) |

Core tests: `server.test.ts` (the pipeline, hosts, request checks — the hand-off's frame exception —, access, pages,
the core's audit lines), `serverProxy.test.ts` (proxying — previews with the owner's cookie —, the 507 gate with the
services' wording, upload limits, WebSockets, the bounded-memory upload), `previewHost.test.ts` (preview access in
process: the answers without a cookie — not an oracle, no store call —, the callback, the denied page, with a cookie —
ownPreview once, never byPreviewId, no Cookie or token upstream —, rotation, session ends, the loop guard, sliding
renewal, the hand-off and the completion through the pipeline; the handler's budget: 1000 warm requests ≤ 40 ms of
CPU with fakes), `previewAccess.test.ts` (tokens, cookies, states — a seeded property test, domain separation, the
monotonic clock, burning, the boot id —, `safePreviewPath`, the predicates, liveness), `localPreview.guard.test.ts`
(no source of `src/cloud` names `localPreviewBaseUrl`, but the 401 page's text for agents), `router.test.ts`, `policy.test.ts`, `csp.test.ts`, `proxy.test.ts`, `ws.test.ts` (incl. dead peers),
`uiStatic.test.ts`, `pages.test.ts`, *(installers)* `downloads.test.ts` (each refusal, growth, the keys, the views, `downloads --check`), *(spec §13.14)* `site.test.ts` (the texts, robots.txt, RFC 9309's examples and a seeded comparison with a reference matcher, Cloudflare's groups in front, sitemap, JSON-LD, share tags), `publicFiles.test.ts`, `siteIcon.test.ts` (the icons decode, their node colours match the mark), `clientIp.test.ts`, `refusalAudit.test.ts` (one /64 with fresh interface ids,
one /48 with fresh /64s, every network at once, minutes of seeded floods, a stuck or busy audit log: bounded lines,
keys, summaries and writes in flight; round 6: a signed-in refusal after an anonymous flood used up the minute, 16
stuck writes released during `close()`, the slot kept for the global line), `auditEvents.test.ts` (every `event:` the gateway writes is a name of spec
§13.10; every `workspace-refused` / `workspace-stopped` / `session-ended` reason one it lists, and every
`login-refused` reason a code of Appendix A.5 or a prefix it lists — the lists are parsed, whatever their wording).

## Services files

| file | what |
|---|---|
| `workspaces.ts` | `createWorkspaceManager` (the `WorkspaceManager` + `WorkspaceManagerExt`); `hostedInfoFor` / `startOptionsFor` (with `auth: password`: `push: 'workspace'` in both, §13.8; *(spec §13.13)* `publishUrl` — `publishUrlFor`, the slug path on the user's host — when `canPublish`: the manager's `mayPublish` with the ACL decision, `publishing.access` and `publishBlocked`, as the project server starts): starts through wsd after admission, the supervisor client of each workspace, project records ↔ the supervisor's list, project servers (running limit, least recently used; restarted after a GitHub rename so their hosted info names the new login), the idle / usage / reconcile loop (`tick`, `pollIntervalMs`; usage can also have its own `usageIntervalMs`), `hostLowOnDisk`, re-attaching after a restart; `operationScope`: a stop (the user's, idle, admin, a revocation) — or a workspace that went away (`gone`: stopped from the host CLI, crashed) — first cancels the user's running create / import / push / pull; a stop wsd could not do stays `failed` / `stop-failed` and the next stop retries it — so does a failed start whose clean-up stop failed (a start that failed after wsd may have started the container — the supervisor never answered, or wsd's answer was lost — is cleaned up with a stop; wsd's refusals start nothing and are not); wsd's `maintenance` on a start = "under maintenance" (a host volume verb holds the lock): busy page, retried after 60 s, audit reason `maintenance`; any other wsd `busy` (no free network, too many connections, a stuck mount) = the busy page ("halugraph is busy"), audit reason `capacity: wsd is busy`; audit `workspace-started` / `-stopped` / `-refused` (capacity, store, firewall, maintenance; `REFUSED_AUDIT_REASON`) / `-failed`, `volume-created` / `volume-grown` (wsd's `{volume}` in the start answer), `volume-check-failed`, `usage-threshold`. *(agent compiles, spec §13.5)* The disk push: `PUT /control/disk {level, usedBytes, quotaBytes, hostLow, measuredAt}` (`SupervisorClient.disk`; the volume part all null before the first measurement) after every usage poll, right after a start (after its first poll) and whenever `hostLowOnDisk()` flips (`refreshProbes`) — the agent's compile requests never pass the gateway, so the project server gates them from this (`../workspace/README.md`); one push at a time per workspace, one asked for while another waits merged into it (it sends the state of the moment it begins), never awaited by the loop; a 404 `outdated` (an older image) skips the pushes, logged once, until the workspace restarts; other failures are logged and the next poll pushes again |
| `admission.ts` | `decideAdmission` (pure): running workspaces, committed memory, MemAvailable, free disk, 2 starts at a time, one per user per 10 s |
| `idle.ts` | `idleDecision` (pure): `idle` / `unattended`; `chooseProjectToStop` (least recently used quiet project); the supervisor's activity answers parsed defensively |
| `usage.ts` | `toCloudUsage` (statfs → `CloudUsage`, levels), `usageGate` / `fullError` / `hostLowError`: the one wording of every 507 (core and services) — *(agent compiles)* `diskRefusal`'s of src/shared/cloudNames.ts (with `formatGb` and the texts), which the hosted project server's gate of the agent's compile requests uses too: byte-equal —, `createHostProbe` (MemAvailable, statfs of the store, load) |
| `operations.ts` | `createOperationStore` (owner-only, kept 1 h), `createJobSlots` (one transfer per user, `max_concurrent_jobs`), `servicesState` (slots, busy projects, last pushes; *(spec §13.13)* `publishing`: one publish per user with its project, operation and abort, `MAX_CONCURRENT_PUBLISHES` = 3 in all, the 5-minute cooldowns; *(M7, zip)* `uploads`: the creates from a `.zip` waiting for their `PUT`) |
| `apiRoutes.ts` | `/_/api/…` of the dashboard and the UI page (`CLOUD_ROUTES` except identity — logout, sessions, password sign-in — and admin; with `auth: password` GitHub repositories, targets and import answer 409 `not-available` before anything is read or audited, and `me` says `auth: 'password'` without install link, targets or `githubAuthorized`): me (with `projectTemplates`: the configured templates' id, title and description, never their URLs), projects (create / import as operations: the start audited before — a failed write refuses with 503 — the result when it ends; import sends branch `''` and uses `JobOutcome.branch`; *(spec §13.8)* a create from a template: `template` a configured id — not a string or with `fromRepoId` 400, not configured 400 `unknown-template` —, one per user at a time (409 `busy`), its name taken while it runs (a create, an import or a rename to it → 409 `exists` "… is being made from a template — choose another name"), the operation carries `template`, says "Downloading the template “<title>”…", calls the supervisor's `createFromTemplate` (`insecureHttp` only for an `http://` URL) outside the user's project lock and reconciles afterwards; `templateFailure` words every failure itself — `not-a-project`, `template-unavailable`, `template-too-large`, `template-invalid`, `timeout`, `full`, `outdated` (a supervisor without the route: 404 / 405 without a code), `exists`, `failed` — and the supervisor's message goes only to the journal, cleaned, ≤ 300 characters), rename, trash, stop, preview rotation, targets, trash, workspace stop / restart, operations, GitHub repositories; *(spec §13.13)* `me.publish` (`publishInfoOf`) and `site` on each project (`cloudProjectOf`), a trash unpublishes the project's site (reason `trash`), and rename and trash answer 409 `busy` while that project publishes; *(spec §13.7 Preview access)* the completion `POST /_/api/preview-handoff` `{id, h, r}` → `{url}` (the UI page finishes its Preview frame's hand-off: the gateway's own `PreviewService.handoff`, 400 / 404 `not-found` / 429 `cloud-rate-limited`); the audit helpers `auditOrRefuse`, `auditLater`, `auditEndingAccess` |
| `gitRoutes.ts` | `/<login>/<slug>/api/git/…` (§13.8; `auth: github` only — not registered with `auth: password`, where these paths go to the project server): remote info (`github.targetUrl` = `<public_url>/<login>/?target=<slug>`), push and pull through wsd jobs (start audited before, result after; cancelled by a stop; a pull's `dirty` is the project server's — untracked files do not count, §5.4), operations |
| `adminRoutes.ts` | `/_/api/admin/…`: overview (host numbers it could not read are `null`), audit tail, stop a workspace, end sessions (audited first; ending access never fails on an audit write); *(spec §13.13, only while publishing is on)* `adminSites` (every site and quarantined snapshot with its state and URL, the blocks, the totals, `data_dir`'s free space and inodes, the store's state), `adminUnpublishSite` (quarantined 30 days; aborts the owner's publish; goes ahead without its audit line), `adminPublishing` (block: goes ahead without its line; unblock: refused without it) |
| `workspacesCli.ts` | `halugraph-cloud workspaces list / stop / stop --outdated / stop-all` over wsd's socket; as root it drops to the data folder's owner (D6, `auth/files.ts` `dropToDataOwner`) before it touches data_dir; every stop leaves a host audit record (`workspace-stopped`, reason `admin` / `outdated` / `shutdown`; written before the stop, its outcome after) — a stop ends access, so it goes ahead when the record cannot be written |

Services tests: `workspaces.test.ts`, `admission.test.ts`, `idle.test.ts`, `usage.test.ts`, `operations.test.ts`,
`apiRoutes.test.ts`, `gitRoutes.test.ts`, `adminRoutes.test.ts`, `workspacesCli.test.ts`, all on the fakes of
[`../testing/serviceFakes.ts`](../testing/README.md).

## Published sites (spec §13.13)

| file | what |
|---|---|
| `sites.ts` | the site store (`openSiteStore` → `LocalSiteStore`): `data_dir/sites/` (`index.json`, `blocks.json`, `.lock`, `.staging/`, `v/<version>/`), the staging and the switch (epoch, block, `max_sites` and the project re-checked under the lock; fsyncs; any failure leaves no `v/` or staging; fault injection for tests), unpublish (quarantine 30 days, `--purge`), default, block / unblock, the damaged state (a lost or unreadable index deletes nothing; an empty `index.json` written at start, so a lost one is never mistaken for none), the marks `retired.json` / `quarantine.json` (written with the takedown, removed when its index write fails), every write checked by the store's own read check first, freshness (another process's change within 1 s), the manifest LRU (compact, single-flight), `totals()`; `startSiteSweeps` (the gateway's background sweep: retired, quarantined and leftover snapshots — deleted even when its index write fails on a full disk —, orphans re-attached by slug, host changes; audited `site-orphaned` / `site-reattached` / `site-host-changed`); `rebuildSiteIndex` (the CLI's `rebuild-index`, the replaced file kept as `index.json.bak-<time>`; never makes live a marked snapshot or one a valid previous index lists as retired or quarantined), `inspectSiteStorage` (read-only), `siteIndexTextProblem` / `siteBlocksTextProblem` (the store's own checks, which the doctor uses) |
| `siteRouting.ts` | pure: the request target (`parseSiteTarget`: bytes 0x21–0x7E, ≤ 4096 characters, ≤ 64 segments, fatal UTF-8, NFC, no dot segment), `routeSitePath` (a served slug first, then the default, else the index or a miss), `lookupSiteFile` (index.html, the folder redirect), `parseRange`, the conditionals, `siteContentType` (`mime-types`, the lookup the preview's `express.static` uses), `servedSites`, `shadowedNames`, `siteStateOf` |
| `siteHost.ts` | serving on site hosts (`createSiteHost`; the steps in its header): the apex redirect, the trailing-dot 301, the `site` and `site-bytes` buckets (per client and per network), the answer caps — 16 per client, 32 per network (429), `MAX_SITE_RESPONSES` = 128 in all (503) —, a body without progress for 30 s cut off, the owner from the login index, 404 / 503 alike for every owner case, files from the open descriptor, the doctor's probe `doctor.<d>/hlg-cache-probe.js`; never a cookie (a test greps the file) |
| `sitesCli.ts` | `halugraph-cloud sites list / unpublish / block / unblock / rebuild-index` (root: reads the ACL, then drops to the data folder's owner; host-audit records; a takedown goes on when its record cannot be written — warning + `logger -t halugraph-cloud`; `unblock` refused without its record; takedowns `by` = `halugraph-cloud (host)`) |
| `siteReceive.ts` | the hostile receiver of a site archive into a `SiteStaging` (the wire format, every rule, the preview-address scan across chunks (copy-free per chunk), the time rules (counted from the archive request), `interrupted` / `refused-content` / `changed` / `timeout` / `preview-link`); no `fs` or `path` import — only `staging.add` gets a received path (a test greps it) |
| `publishRoutes.ts` | the three user routes (`PUBLISH_ROUTE_KEYS`, `auth: 'user'`, scope `gateway`): publish (the synchronous checks, the `publish` bucket, the slots and cooldown (also after a long-held publish that failed), the disk gate with `statfs`, the start line; the operation: `workspaces.ready` — never `ensureProject` —, the archive, the receiver, the `ok` line before the switch, `commit`, `site-default-set` when it made the site the default), unpublish (always wins: aborts the user's publish), default; `diskFreeOf`, `publishRoutesWith` (tests) |
| `siteViews.ts` | the views the routes answer with (`CloudSite`, `CloudPublishInfo`, `AdminSiteRow`): served or why not, the effective default, `shadowed` / `defaultTopNames` from the default's manifest |
| `fakeSites.ts` | test-only: an in-memory `SiteStore` with the contract's rules and fault injection, for the routes' and the receiver's tests |
| `mime-types.d.ts` | the types of `mime-types` (the explicit dependency the content types come from) |

**Host kinds.** `site` (`<login>.<publish_domain>`, one label) and `publish-apex` (the publish domain and its `www.`),
beside `public`, `www`, `preview` and `other` (421, also any host under a publish domain while publishing is off).

**Codes.** Journal and audit: `cloud-sites-damaged` (an index or blocks file that cannot be read, or a lost index
with snapshots: nothing served, nothing deleted), `cloud-login-not-publishable`, `cloud-publish-not-allowed`,
`cloud-sites-full`, `cloud-site-refused: <rule> <escaped path>`, `cloud-site-too-large: <rule> <n> of <limit>`,
`cloud-site-preview-link` (spec Appendix A.5). API (`PUBLISH_ERROR_CODES`): `not-published`,
`login-not-publishable`, `publish-not-allowed`, `publish-blocked`, `too-many-sites`, `busy`, `sites-full`,
`sites-unavailable`, `audit-failed`; the operation's `nothing-built`, `no-such-build`, `too-large`, `refused-content`,
`preview-link`, `changed`, `interrupted`, `outdated`, `cancelled`, `timeout`, `failed` (and the workspace start's
own codes).

**Audit** (§13.10): `publish` (`<login>/<slug> (compile <id>)` or `(latest)`; `started`, then `ok` with the version
and the manifest's SHA-256 **before** the switch, or `refused` / `failed`; a switch failing after it adds `<code> after
the ok line`), `site-unpublished` (`user`, `trash`, `retired`, `admin[: <reason>]`, `cli[: <reason>]`),
`site-default-set`, `site-blocked`, `site-unblocked`, and the sweep's `site-orphaned`, `site-reattached`,
`site-host-changed`.

Tests: `sites.test.ts` (fault injection, epochs, sweeps, damaged and lost indexes, links and FIFOs, freshness,
re-attach, host changes, the `cpuMs` budgets on a 20 000-file manifest, `rebuildSiteIndex`), `siteRouting.test.ts`
(a seeded path fuzz, Range and conditionals, content types against a real `express.static`), `siteHost.test.ts`,
`serverSites.test.ts` (end to end through the kit: hosts, no upgrade, 421 while off, a host-CLI change within 1 s, a
hung sweep never delays `/_/health`, the landing page's "how 3"), `sitesCli.test.ts`, `siteReceive.test.ts` (every
hostile case, a seeded property test, bounded memory), `publishRoutes.test.ts`, `siteViews.test.ts`; the real thing
in `../integration/publish.test.ts` and `e2e/cloud/cloud-publish.spec.ts`.

## Project archives (spec §13.15, *(M7, zip)*)

| file | what |
|---|---|
| `zipRoutes.ts` | the four routes of `ZIP_ROUTE_KEYS` (`auth: 'user'`, scope `gateway`, both auth kinds; registered by `routeModulesFor`): the download **check** (`ready` 30 s, the workspace's `zipCheck` within 95 s, `asZipCheck` — known fields of the right types only, ≤ 20 skipped paths of ≤ 1024 characters, `agentFiles` through `asAgentFilesInfo`, the gateway's own limits —, kept per user and project id for 10 minutes, bounded); the **mint** (the kept check or one now, the limits in the gateway's words — `zipText.ts` —, the slots, `download-bytes` **peeked** for min(size in MB, capacity) and nothing taken, one `download` token, the audit start line `project-downloaded` before the token; a 43-character single-use token valid 60 s, bound to user, session, project id, `history` and the file name `<stem>.zip` from the gateway's UTC clock); the **download** `GET /_/api/downloads/<token>` (HEAD → 405; 404 "this download link has expired"; 2 streams per user, 6 in all, a full house keeps the token; the workspace's refusals before the first byte in the gateway's words; the exact headers, flushed at once; `streamZip`: the byte cap (2 GB + 512 MiB), silence 120 s only while the browser takes data, fewer than 32 MiB in a 10-minute period → `slow`, 6 h, `download-bytes` **charged** 64 MiB at a time as the bytes go out and the rest at the end — below zero cuts (`budget`) —, user activity every 60 s, every cut destroys the response; audit `done` / `cut` / `failed (…, upstream \| project changed)` — a rename or trash marks the project's live streams first, `markZipStreamsChanged` / `ServicesState.zipStreams` in `operations.ts`, since the workspace cuts them before the profile changes (also before the first byte, while the workspace still checks the history); a rename or trash the workspace refuses clears the marks it set, so a later unrelated failure reads `upstream`); the **upload** `PUT /_/api/operations/<id>/upload` (`body: 'raw'`: `application/zip` only, the user's operation, waiting — `ServicesState.uploads` —, a `Content-Length` equal to the announced size or none, the body counted on its way to `SupervisorClient.saveUpload`: past the size cut, short or silent for 120 s → `upload-failed`; the workspace full while it saves → 507 `full`; 200 `{operation}` once saved). Deadlines on `deps.clock`, checked every `tickMs`; `zipRoutesWith(opts)` lowers numbers for tests |
| `apiRoutes.ts` *(the create)* | `POST /_/api/projects {…, upload: {file, bytes}}`: the shape (400), the size against `max_zip_upload_mb` (413 `zip-too-large` in MiB, `zipMiB`), never with a template or an import (400), then the checks of every new project, **one slow create per user** — a template or a `.zip` (`slowCreates`: 409 `busy`; the name being made → 409 `exists`) —, the `upload` bucket (429), the start line `started (upload)`; the operation (`source: 'upload'`): `ready`, `zipProbe` (no zip routes → `outdated`, before `uploadUrl`), `uploadUrl` + "Waiting for the upload…" and its `UploadWaiter` in `ServicesState.uploads`, 20 minutes on the gateway's clock (`upload-missing`), "Uploading <file>…", "Unpacking and checking <file>…", `createFromZip`, the reconciliation, `warnings` (`zipWarningsText`); `zipFailure` words every failure by `code` + `rule` (audit `<code> (upload, <rule>)`, never a path or the file name; the workspace's text to the journal only); `NO_BACKUPS_NOTICE` is the owner's sentence; `me` adds `zipLimits` (cloud.yaml's two site-wide limits) to the user's limits — never to the ACL decision, which goes to wsd |
| `operations.ts` *(the seam)* | `UploadWaiter` and `servicesState().uploads` (P18): registered by the create, taken out by the `PUT` (a second `PUT` → 409 `not-waiting`) |
| `policy.ts` *(two facts)* | `isZipUploadPath` → `RequestFacts.isZipUpload`: the one other non-JSON mutating request, its type exactly `application/zip` (415); `loggedPath`: every spelling of `/_/api/downloads/<token>` written `/_/api/downloads/…` in `request-refused` lines |
| `server.ts` *(three lines)* | the `isZipUpload` fact, a `Content-Length` over `max_zip_upload_mb` on the upload refused with 413 before a byte is read, the default limiter's `download-bytes` rule from `download_gb_per_day` (× 1000 MB a day) |

Sentences: `src/shared/zipText.ts` (paths escaped and set between U+2068 … U+2069, `zipTextParts` splits them for a
monospace span; reasons only from fixed lists). Tests: `zipRoutes.test.ts` (the routes behind a real HTTP server:
headers, tokens, slots, the clock rules, the budget charged as sent — a check that says `bytes: 0` still pays —, the
`PUT` matrix, bounded memory for a 90 MiB upload), `serverZip.test.ts` (through the core: Origin, Fetch Metadata, the
content-type exception, the 413, the redacted refusal line, the default modules and limiter), `apiRoutes.test.ts` (the
create with an upload, every refusal's sentence, `upload-missing`, `cancelled`), `policy.test.ts`; the real thing in
`../integration/zip.test.ts` and `e2e/cloud/cloud-zip.spec.ts` (WP-5).

## The pipeline (`server.ts`)

1. **Host.** The public host (*(spec §13.14)* every answer gets `x-robots-tag: noindex, nofollow` here, next to HSTS; only the public files and the landing page remove it); `www.` + it → 301; `^[a-z2-7]{16}\.<preview_domain>$` (+ `preview_port` in
   development; any letter case, a trailing dot — `previewHost.ts` sends those to the canonical host) →
   `previewHost.ts` (Preview access, below); *(spec §13.13, while publishing is on)* `<login>.<publish_domain>` (one
   label, any case, a trailing dot, the preview port rule) → `siteHost.ts` kind `site`, the publish domain and its
   `www.` → kind `publish-apex` (302 to `public_url`) — neither reads the session; anything else → 421 with
   `Connection: close`.
2. **Path and request checks.** `parseCloudPath` (400 / 404 / 301; *(spec §13.14)* after its 400 and 301 the public files are answered by exact path — `publicFileFor`: robots.txt, sitemap.xml, the icons, the og picture; GET / HEAD, from memory, before the session is read), and `checkPublicRequest` before both (a public file is `RequestFacts.isPublicFile`): OPTIONS 405,
   `Service-Worker: script` 403, the exact Origin for mutating methods and upgrades, JSON for mutating methods except
   the raw upload `PUT …/api/assets` (any non-safelisted type), `Sec-Fetch-Site` other than `same-origin` only for a
   top-level GET navigation to a page — and a frame navigation (`iframe`, `frame`) to exactly `GET /_/preview-handoff`, and *(spec §13.14)* a GET / HEAD of a public file from any site. Origin / Fetch Metadata refusals are audited (`request-refused`) at most once a
   minute per session, or per IPv6 /64 or IPv4 address when signed out, a few a minute per network and 60 a minute in
   all for signed-out clients (a session's line stays out of that ceiling — round 6), with a bounded queue; the rest
   are counted into summary lines (`refusalAudit.ts`, round 5).
3. **Who.** The session cookie (`__Host-halugraph`, or `hlg_session` over http — identity's `cookies.ts`), the
   session, its user and the ACL decision, on every request.
4. **Access**, before any workspace is contacted: `/<login>/…` only for its owner — another user, admins included,
   gets the same 404 page for every path; signed out: pages 302 `/_/auth/login?return=<path>`, API 401
   `{error:'signed out'}`, upgrades 401; an account the ACL no longer admits: 403.
5. **Routes.**
   * `/_/health`, `/_/preview-handoff` (the hand-off, Preview access below), `/_/ui/<version>/…`, `/_/dash/…`,
     `/_/admin/` (admins), `/_/signin` (`auth: password` only: the
     dashboard build — its sign-in screen — for GET / HEAD, no session needed), the modules' gateway routes
     (`/_/auth/…`, `/_/api/…`), else 404 (JSON under `/_/api/`).
   * `/<login>/`: the dashboard (`dist/dashboard/index.html` with its CSP).
   * `/<login>/<slug>/…`: the modules' project routes (`api/git/…` with `auth: github`, never forwarded; with
     `auth: password` there are none and `api/git/…` is proxied); `api/shutdown`, `mcp` → 404;
     `preview…` → 302 to the project's preview host; the UI page for `/` (`ensureProject` → the starting / busy /
     full / too-many-projects pages; terminal token checked against `^[A-Za-z0-9_-]{43}$`); a deeper path without an
     extension → 302 to `/<login>/<slug>/` with the query (the §5.4 rule: the UI's base path is the page's
     directory, so it only ever runs at the project root); `api/…` proxied; `ws`, `ws/terminal/<id>` upgraded.
6. **Before proxying.** No dot segment / encoded slash / empty segment anywhere in the path; `Sec-Fetch-Dest` script,
   style or worker → 403; the `api` rate limit per session; the 507 gate (`usage.ts` `usageGate`: the user's volume
   `full` or `hostLowOnDisk()`, the same words as the services' 507s) for `PUT …/api/assets` and
   `POST …/api/compile` (*(agent compiles)* `…/api/compile/request` is not gated here: the project server gates it from
   the pushed disk state, as for the agent's own requests); uploads ≤ `max_attachment_mb`, other bodies ≤ 10 MB, checked on Content-Length (no
   Content-Length with a body → 411).
7. **Activity** (§13.4): a proxied request other than GET / HEAD, a client data frame on a terminal socket, a load of
   the project page → `noteUserActivity`; proxied sockets → `noteWebSocket(±1)`.

WebSockets: at most 32 open per session (the `ws` rate bucket limits how fast they open); closed with 4401 when their
session ends (`sessions.onEnded`), 4403 when it was revoked, 4503 when the workspace stops (the manager's `onStatus`,
or the workspace closing the socket while its status is not `running`); both sides closed when one answers none of two
pings (60 s). An upgrade waiting for the workspace (a slow start) or its handshake is registered as pending: a logout,
revocation or stop meanwhile refuses it (401 / 403 / 503) or closes it right after its 101. A workspace's own close
code in 4000–4999 reaches the browser as 1011, and its 401 answers as 502: only the gateway says "signed out",
"access removed" or "workspace stopping". A terminal socket (`ws/terminal/<id>`) is audited by its id: `terminal-opened` before the workspace is
contacted (a failed write refuses the upgrade with 503), `terminal-closed` when it ends (a failed write goes to the
journal).

`close()` (≤ 3 s) closes the proxied WebSockets with 1001, the listener and the connections, and the dependencies the
gateway created itself (never injected ones); within the same budget it waits for the revocation work in flight (the
ACL's line at start, a sweep) and then for the audit log to write what it still holds (`auditIdle`), so no audit line
is written after it returns (a test's temp folder can go). It never stops a workspace with the `docker` backend (wsd's
client only closes its socket); with the `process` backend the supervisors are the gateway's own child processes, and
the local wsd stops them so nothing outlives a development gateway or a test.

## Preview access (spec §13.7 Preview access)

A preview opens only in a browser signed in to halugraph as the project's owner; already signed in, the owner is never
asked again. A **hand-off** carries the main site's session to the preview host:

1. **Start** (preview host): a navigation without a valid access cookie → 302 to
   `<public_url>/_/preview-handoff?id&h&r` with a new **state cookie** (`__Host-halugraph-preview-state`, signed with
   `K_state`, 10 min); `h` = base64url(SHA-256(its value)), `r` = the path and query (`safePreviewPath`, ≤ 600).
2. **Hand-off** (main site, `handlePreviewHandoff`): not a navigation → 403; not GET → 405; bad or repeated
   parameters → 400; signed out → top level: 302 to sign-in with the hand-off as `return`, in a frame: the 401 frame
   page; access removed → 403; the `preview-handoff` bucket of the session (30 a minute) → 429; not the user's own
   project (admins included) → the preview 404 and a `request-refused` line `preview-not-owner` (the path only); the
   owner → 302 to `<the record's preview origin>/_/preview-auth?t&r` with a **token** bound to the preview, the user,
   the session and `h`. Its pages run no script (`PLAIN_PAGE_CSP` with `frame-ancestors 'self'`).
3. **Callback** (preview host): the token is redeemed (burned once its MAC, schema, boot id and expiry check out); a
   non-navigation → an empty 403; the state cookie must hash to `h`; the session alive; the owner and the ACL. Success →
   the **access cookie** (`__Host-halugraph-preview`, `{p, u, s, i, e}` signed with `K_cookie`, `Secure; HttpOnly;
   SameSite=None; Partitioned`, 12 h at most and never past the session) and a done marker (30 s) in place of the state,
   302 to `r`. Failure → 302 to `r` when a valid cookie is there already, else to `/_/preview-denied?r` and a journal
   line `cloud-preview-token: <reason>`.

The **completion** (`POST /_/api/preview-handoff`, apiRoutes.ts) is the hand-off for a cross-site Preview frame whose
hop 2 carried no session: the UI page reads `id`, `h`, `r` from its frame's URL and gets the callback URL to set as
the frame's `src` — useless anywhere else, since its token needs that frame's state cookie.

Every preview request then checks the cookie: format, MAC, schema, the Host's id, `e`, **liveness** (`previewAccess.ts`:
at most one `SessionStore.peek` per session per 60 s; `onEnded` ends it at once), `UserStore.ownPreview` (one `stat`,
no clone) and the ACL — no `byPreviewId`, no store at all without a valid cookie, so the answers are the same for
every well-formed id. Access ends with the session (logout, Sign out everywhere, an admin's End sessions, a revocation,
a password change), with a rotation (the old id is nobody's) and with the ACL. The **loop guard**: a navigation without
a valid cookie that brings a done marker under 30 s old, or more than 4 access cookies, gets the 403 page — a broken
cookie jar costs one round trip, never a redirect loop. The Cookie header never reaches a workspace, and neither does a
callback.

Over plain http (development: `*.localhost`) the cookies keep the https attributes (variant A of the spike: Chromium
keeps `Secure` and partitioned cookies on `http://*.localhost`); only their names lose `__Host-` (`hlg_preview`,
`hlg_preview_state`).

## Public pages and crawlers (spec §13.14)

halugraph.com has one public page, the landing page (`pages.ts` `landingPage`: no script but the JSON-LD data block,
`PUBLIC_PAGE_CSP`, indexable), and a few public files. Everything else on the public host says `noindex, nofollow`.

* **Public files** (`publicFiles.ts` `publicFileFor`, matched in `handlePublic` by exact path before the session is
  read, GET / HEAD, the query ignored): `/robots.txt` (`site.ts` `robotsTxt`: `Allow: /_/og/`, with `auth: password`
  also `Allow: /_/signin`, `Disallow: /_/`, the sitemap; `noindex`, 1 h), `/sitemap.xml` (the landing page and its
  picture; `noindex`, 1 h), `/favicon.svg`, `/favicon.ico`, `/apple-touch-icon.png`,
  `/apple-touch-icon-precomposed.png` (`siteIconData.ts`; 1 day, CORP `cross-origin`) and the editor screenshot
  `/_/og/editor-<16 hex>.png` (immutable, CORP `cross-origin`, no `x-robots-tag`; another 16-hex name → 302
  `no-store` to the current picture; no picture → the 404 page).
* **The default `X-Robots-Tag`** is set in the public host's branch only, so `www.`, other hosts and preview hosts
  (which have their own policy) are untouched; `proxiedResponse` forces it on workspace answers too.
* **The editor screenshot** is the release's `og/editor.png` (and `editor@2x.png`), made by `release.sh` with
  `deploy/workspace/og-shot.mjs`. The gateway reads `--og-dir <dir>` (`startGateway({ ogDir })`; from the bundle the
  default is `<app>/og`, from the sources there is none, so no local file changes a test) once at start; a file it
  refuses is logged (`gateway: no link-preview picture (<reason>)`, `gateway: no 2× picture (<reason>)`) and the pages
  then leave the picture out. `halugraph-cloud dev --og-dir <dir>` passes it through; `serverTestKit.ts` takes
  `ogDir` and builds real PNG fixtures of both sizes (`ogPng`, `ogHash`).
* **The sign-in page** (`auth: password`): the cached dashboard template is rewritten once for `/_/signin`
  (`replaceTitle` → `Sign in — halugraph`, `injectAfterCharset` → `shareTags({…, page: 'signin'})`); its script
  hashes stay those of `/<login>/`. The dashboard's `index.html` paints a stored theme choice with one inline script (no
  flash; without a stored choice its stylesheet's `prefers-color-scheme` decides), allowed by hash like the UI's.
* **Preview hosts** answer `/robots.txt` with `PREVIEW_ROBOTS_TXT` right after the service-worker step, before any
  cookie or store, the same for every id (`previewHost.ts`; `public, max-age=86400` — the one preview answer that is
  not `private, no-store`). It holds `Disallow: /` and `Disallow: /*`: the longer second rule outranks the
  `Allow: /` that Cloudflare's managed robots.txt puts in front, which would tie with `Disallow: /` alone.

The icons are generated, never drawn by hand: after a change of the mark (the data-URI favicon of `src/ui/index.html`
and `src/dashboard/index.html`), run

```bash
node scripts/site-icons.mjs [--out <file>]   # the mark rendered by the repository's Playwright Chromium → siteIconData.ts
```

and commit the regenerated `siteIconData.ts`; `siteIcon.test.ts` fails until then.

## Password sign-in (`auth: password`, spec §13.3, §13.8)

* `routeModulesFor(auth)` — the default modules: auth, the dashboard API, admin, and the git routes only with
  `auth: github`. So with `password` a project's `api/git/…` is classified `git` but proxied to the project server
  like any API call (all of step 6 applies: Origin, JSON, the rate limit, the response policy), and the project server
  pushes with the user's own credentials inside the workspace (`HostedInfo.push = 'workspace'`).
* `GET /_/signin` serves the dashboard build under the dashboard CSP (like `/_/admin/`, but for anyone): the sign-in
  screen. `GET /_/auth/login` (identity) sends a signed-out browser there with the validated return path.
* `POST /_/auth/password` (identity's route, `auth: 'none'`) gets the request checks of step 2 like every mutating
  request: the exact Origin, `Content-Type: application/json`, `Sec-Fetch-Site` same-origin (never a navigation) — so
  no other site, preview or form can post it; refusals are JSON.
* No GitHub user API is built (`unavailableGithubUserApi`: every call throws 409 `not-available`), no client secret
  is loaded (`config.ts`), and the configuration's `github:` block is the inert one unless cloud.yaml gives one.
* The landing page says "Sign in"; the access-removed page says "This account".
* libuv's thread pool: password checks run scrypt on it, and so does every asynchronous file operation of the
  gateway (each request's session read, the audit log, the UI's files). `bin/halugraph-cloud.js` asks for 8 threads
  (`UV_THREADPOOL_SIZE`, unless the environment sets it — before anything uses the pool, which is sized once) and
  `halugraph-gateway.service` sets the same, so the checker's few concurrent checks never hold every thread
  (`scripts/deploy-blocks.test.ts` counts the process's `libuv-worker` threads).

## Audit (spec §13.10)

The gateway writes these events (kebab-case, exactly as the spec lists them; `auditEvents.test.ts` checks every
`event:` literal against the spec): `request-refused` (also reason `preview-not-owner`: a signed-in hand-off or
completion for a preview id that is not the user's own — the path only), `terminal-opened` / `terminal-closed` (core);
`workspace-started` / `-stopped` / `-refused` / `-failed`, `volume-created` / `volume-grown` / `volume-check-failed`,
`usage-threshold`, `project-created` / `-renamed` /
`-trashed`, `trash-emptied`, `preview-rotated`, `target-bound` / `target-unbound`, `push` / `pull` / `import`,
`admin-stop-workspace` / `admin-end-sessions` (services), *(spec §13.13)* `publish`, `site-unpublished`,
`site-default-set`, `site-blocked`, `site-unblocked`, `site-orphaned`, `site-reattached`, `site-host-changed`
(published sites, above). Login, sessions, the ACL and revocation are identity's
(`../auth/`); `auditEvents.test.ts` checks identity's events and the host CLI's (`hostAudit.ts`) against the spec too.
The host CLI's stops (`workspacesCli.ts`) are recorded through `hostAudit.ts` as `workspace-stopped` with reason
`admin`, `outdated` or `shutdown`.

* A synchronous action is audited first; a failed write refuses it (503 `audit-failed`). Past 2000 lines waiting to
  be written the audit log fails a write at once (`AuditBusyError`, `../auth/audit.ts`), so that action is refused
  too; `request-refused` lines, and identity's aggregated `login-started` and strangers' `login-refused` lines, back
  off long before that and are counted instead (`refusalAudit.ts`, `../auth/loginStartAudit.ts`).
* A long operation (create, import, push, pull) writes its start (`reason: 'started'`) before it begins — a failed
  write refuses it with 503 and frees what it held — and its result when it ends (a failed write goes to the journal).
  A create from a template (spec §13.8) says which in every reason of its `project-created` lines: `started (template
  <id>)`, `done (template <id>)`, `<code> (template <id>)`, `cancelled (template <id>)`.
* Ending access (an admin ending sessions or stopping a workspace; the manager's `workspace-stopped`) never fails on an
  audit write: the action goes ahead, the failure goes to the journal.
* A stop of a user's workspace (the user, idle, an admin, a revocation) — or the workspace going away (`gone`: a host
  CLI stop, a crash) — cancels the user's running long operations (`operationScope`): their jobs are aborted, the
  operations fail (`cancelled`; for push / pull code `failed`), and their result line says `cancelled`.
* A start wsd refuses with `maintenance` (a host CLI volume verb holds the user's lock, D1) is `workspace-refused`
  with reason `maintenance`; the user sees "Your workspace is under maintenance — try again in a few minutes" (busy,
  60 s). Every other `busy` of wsd is the busy page and `workspace-refused` reason `capacity: wsd is busy` — never
  "maintenance" for an operator who ran no volume command (`auditEvents.test.ts` checks the reasons against §13.10).
* A start that failed once wsd may have started the container (no supervisor answer, an invalid or lost answer) is
  cleaned up with `stop_workspace`; when that fails too the workspace is `failed` / `stop-failed`, so the next stop —
  the revocation sweep's too — asks wsd again instead of leaving a container running.

## Limits (spec §13.6)

| limit | value | where |
|---|---|---|
| request headers | 64 KiB | `MAX_REQUEST_HEADER_BYTES` |
| connect to a workspace | 5 s → 502 | `DEFAULT_PROXY_LIMITS.connectTimeoutMs` |
| answer headers, from their first byte | 60 s → 502 | `headersTimeoutMs` |
| no answer after the request body arrived | 95 s → 504 JSON | `answerTimeoutMs` |
| answer headers size | 16 KiB → 502 | `maxResponseHeaderBytes` |
| answer body silent | 120 s → cut | `bodyIdleTimeoutMs` |
| upstream sockets per user | 128, idle 120 s | `UpstreamPool` |
| WebSocket frame | 64 MiB → 1009 | `MAX_FRAME_BYTES` |
| WebSocket pings | every 30 s each side | `DEFAULT_WS_LIMITS.pingIntervalMs` |
| WebSocket peer silent | two missed pongs (60 s) → both sockets closed | `Liveness` |
| session re-check on sockets | every 60 s | `recheckIntervalMs` |

`startGateway({ limits })` lowers them for tests.

## Development and tests

`startGateway` listens first; a development `public_url: http://hlg.localhost:0` / `preview_port: 0` with
`listen: 127.0.0.1:0` gets the real port (`resolveListenPort`), then the missing deps are built — so a harness can
start on a free port. `uiDir` / `dashboardDir` default to `<app>/dist/ui` and `<app>/dist/dashboard` (missing →
those pages answer 503); an explicit `uiDir` that is missing is a startup error. `idleIntervalMs` (the workspace
manager's idle / reconcile loop, default 60 s) and `usageIntervalMs` (a separate usage poll) make an idle test fast
(`startCloudHarness` passes them through; e2e's idle test runs the loop every second).

```bash
npx vitest run src/cloud/gateway             # core and services (Linux / macOS)
npx vitest run src/cloud/gateway/server.test.ts src/cloud/gateway/serverProxy.test.ts   # the pipeline end to end with fakes
```

`server.test.ts` / `serverProxy.test.ts` run the real pipeline against `serverTestKit.ts`: a hostile fake supervisor
(Set-Cookie, Location, script types, huge headers, slow answers), a 2 MiB terminal paste through the WebSocket proxy
(seeded), a 50 MB upload over a unix-socket listener that must stall while the workspace does not read (bounded
memory), aborted clients aborting upstream, owner-only access without contacting the workspace manager.

The bounded-memory test is load-robust (AGENTS.md): no time window decides. `waitForStall` (`../testing/harness.ts`)
waits until the browser's stream waits for 'drain' and no byte moves over several turns of the event loop (a merely
slow stream moves between two of them), and `retainedArrayBuffers` measures Buffers after a full GC — what the process
holds, not garbage left for the next GC. Checked 5 runs in a row and under a CPU burner (one busy loop per core).
