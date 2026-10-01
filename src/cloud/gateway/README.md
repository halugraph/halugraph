# src/cloud/gateway — the cloud gateway (M7)

The unprivileged, internet-facing process of cloud mode (`halugraph-cloud gateway`, spec §13.1): login, the ACL,
sessions, the dashboard, the UI's static files, routing, the response policy, preview hosts, operations, rate limits
and the audit log. It runs as the system user `halugraph`, never runs user code, and reaches a workspace only over
TCP to the address `wsd` returned, with the per-start workspace key (`x-halugraph-workspace-key`). Everything a
workspace answers is untrusted.

Two build areas share this folder: the **core** (the request pipeline, policies, proxy, WebSockets, previews, pages,
UI files) and the **services** (workspaces, admission, idle, operations, the dashboard / git / admin API).

## Core files

| file | what |
|---|---|
| `server.ts` | `startGateway` / `runGateway`: listen (systemd fd 3, `unix:<path>`, TCP; request headers ≤ 64 KiB), default `GatewayDeps` from their factories, the pipeline (below), WebSocket registry and close codes, `close()` ≤ 3 s that never stops a workspace |
| `router.ts` | `RouteTable`: the route modules' `GatewayRoute`s; literal segments match like Express (any case, trailing slash, `%61` = `a`), params keep their case; HEAD → GET; 405 with `Allow` |
| `policy.ts` | `checkPublicRequest` (§13.3 request checks), `classifyProjectPath`, `proxyPathProblem`, the request / response header allowlists, `proxiedResponse` (3xx → invalid, API answers must be JSON, asset CSP, scripting types → `application/octet-stream`, forced headers), `previewResponseHeaders` |
| `csp.ts` | `pageCsp` (UI page / dashboard: scripts only from `<public_url>/_/ui/` or `/_/dash/` + the sha256 of each inline script), `inlineScriptHashes`, `uiPageHeaders`, `plainPageHeaders` (pages without script), `assetCsp`, HSTS only over https |
| `proxy.ts` | `proxyHttp` (streaming both ways, limits, abort propagation), `UpstreamPool` (one keep-alive agent per user: ≤ 128 sockets, idle 120 s), `bodyLimitProblem` (411 / 413 on Content-Length) |
| `ws.ts` | `proxyWebSocket`: checks the workspace's 101 (accept key, no extension, an offered subprotocol), `FrameRelay` parses frame boundaries only (no re-framing): 64 MiB frame limit (1009), pings every 30 s on both sides (their pongs swallowed), close codes 4401 / 4403 / 4503, session re-check every 60 s, client data frames → activity |
| `previewHost.ts` | `<preview-id>.<preview_domain>` (§13.7): GET / HEAD, 600 / min / IP, unknown id 404, asleep 503 + `Retry-After: 60` — never starts anything (`peekProject`) |
| `uiStatic.ts` | `installUiBuilds` (copy `dist/ui` → `data_dir/ui/<version>/`, keep 5 versions, `versions.json`), the UI page (relative URLs → `/_/ui/<version>/…`, terminal-token and storage-scope metas, escaped), `createStaticFiles` (regular files only, no dot files, never `.html`, immutable caching) |
| `pages.ts` | server-rendered pages without script: landing, starting (refresh 2 s), busy, full, 404, preview 404, asleep, too many projects, access removed, errors |
| `clientIp.ts` | `X-Halugraph-Client-IP` only from a unix-socket listener or a loopback peer, else `unknown` (rate limits and audit only) |
| `respond.ts` | (contract) JSON answers, `HttpError`, `readJsonBody` |
| `serverTestKit.ts` | test-only: fakes of `GatewayDeps` (cookie sessions with `onEnded`, a workspace manager with `onStatus`), a fake supervisor that checks the key, raw HTTP / WebSocket helpers with any Host |

## Services files

`workspaces.ts` (the `WorkspaceManager`), `admission.ts`, `idle.ts`, `usage.ts`, `operations.ts`, `apiRoutes.ts`
(`/_/api/…` of the dashboard), `gitRoutes.ts` (`…/api/git/…`), `adminRoutes.ts`, `workspacesCli.ts`.

## The pipeline (`server.ts`)

1. **Host.** The public host; `www.` + it → 301; `^[a-z2-7]{16}\.<preview_domain>$` (+ `preview_port` in
   development) → `previewHost.ts`; anything else → 421 with `Connection: close`.
2. **Path and request checks.** `parseCloudPath` (400 / 404 / 301), then `checkPublicRequest`: OPTIONS 405,
   `Service-Worker: script` 403, the exact Origin for mutating methods and upgrades, JSON for mutating methods except
   the raw upload `PUT …/api/assets` (any non-safelisted type), `Sec-Fetch-Site` other than `same-origin` only for a
   top-level GET navigation to a page. Origin / Fetch Metadata refusals are audited at most once a minute per session.
3. **Who.** The session cookie (`__Host-halugraph`, or `hlg_session` over http — identity's `cookies.ts`), the
   session, its user and the ACL decision, on every request.
4. **Access**, before any workspace is contacted: `/<login>/…` only for its owner — another user, admins included,
   gets the same 404 page for every path; signed out: pages 302 `/_/auth/login?return=<path>`, API 401
   `{error:'signed out'}`, upgrades 401; an account the ACL no longer admits: 403.
5. **Routes.**
   * `/_/health`, `/_/ui/<version>/…`, `/_/dash/…`, `/_/admin/` (admins), the modules' gateway routes (`/_/auth/…`,
     `/_/api/…`), else 404 (JSON under `/_/api/`).
   * `/<login>/`: the dashboard (`dist/dashboard/index.html` with its CSP).
   * `/<login>/<slug>/…`: the modules' project routes (`api/git/…`, never forwarded); `api/shutdown`, `mcp` → 404;
     `preview…` → 302 to the project's preview host; the UI page for `/` and deeper paths without an extension
     (`ensureProject` → the starting / busy / full / too-many-projects pages; terminal token checked against
     `^[A-Za-z0-9_-]{43}$`); `api/…` proxied; `ws`, `ws/terminal/<id>` upgraded.
6. **Before proxying.** No dot segment / encoded slash / empty segment anywhere in the path; `Sec-Fetch-Dest` script,
   style or worker → 403; the `api` rate limit per session; the 507 gate (`usage(user).level === 'full'` or
   `hostLowOnDisk()`) for `PUT …/api/assets` and `POST …/api/compile`; uploads ≤ `max_attachment_mb`, other bodies
   ≤ 10 MB, checked on Content-Length (no Content-Length with a body → 411).
7. **Activity** (§13.4): a proxied request other than GET / HEAD, a client data frame on a terminal socket, a load of
   the project page → `noteUserActivity`; proxied sockets → `noteWebSocket(±1)`.

WebSockets: at most 32 open per session (the `ws` rate bucket limits how fast they open); closed with 4401 when their
session ends (`sessions.onEnded`), 4403 when it was revoked, 4503 when the workspace stops (the manager's `onStatus`,
or the workspace closing the socket while its status is not `running`).

`close()` (≤ 3 s) closes the proxied WebSockets with 1001, the listener and the connections, and the dependencies the
gateway created itself (never injected ones). It never stops a workspace with the `docker` backend (wsd's client only
closes its socket); with the `process` backend the supervisors are the gateway's own child processes, and the local
wsd stops them so nothing outlives a development gateway or a test.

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
| session re-check on sockets | every 60 s | `recheckIntervalMs` |

`startGateway({ limits })` lowers them for tests.

## Development and tests

`startGateway` listens first; a development `public_url: http://hlg.localhost:0` / `preview_port: 0` with
`listen: 127.0.0.1:0` gets the real port (`resolveListenPort`), then the missing deps are built — so a harness can
start on a free port. `uiDir` / `dashboardDir` default to `<app>/dist/ui` and `<app>/dist/dashboard` (missing →
those pages answer 503); an explicit `uiDir` that is missing is a startup error.

```bash
npx vitest run src/cloud/gateway             # core and services (Linux / macOS)
npx vitest run src/cloud/gateway/server.test.ts src/cloud/gateway/serverProxy.test.ts   # the pipeline end to end with fakes
```

`server.test.ts` / `serverProxy.test.ts` run the real pipeline against `serverTestKit.ts`: a hostile fake supervisor
(Set-Cookie, Location, script types, huge headers, slow answers), a 2 MiB terminal paste through the WebSocket proxy
(seeded), a 50 MB upload over a unix-socket listener that must stall while the workspace does not read (bounded
memory), aborted clients aborting upstream, owner-only access without contacting the workspace manager.
