/**
 * The cloud gateway (spec §13.1–§13.3, §13.6, §13.7, §13.9): the unprivileged, internet-facing process. It never runs
 * user code; it reaches a workspace only over TCP to the address wsd returned, with the per-start workspace key.
 *
 * `startGateway` first checks the profiles (`UserStore.checkProfiles`, else a full `list()`): one this halugraph cannot
 * read — damaged, unreadable, a newer schema after a rollback — refuses the start, naming each file (spec §13.9). It
 * then listens (systemd socket fd 3, a unix socket or TCP; request headers ≤ 64 KiB), resolves a development
 * `public_url` / `preview_port` of port 0, builds the missing `GatewayDeps` from their factories (`idleIntervalMs` /
 * `usageIntervalMs` go to the default workspace manager), copies the UI build of this release (uiStatic.ts;
 * `config.version` is the release name `<version>-<sha7>`) and only then accepts requests (503 before). Every request
 * goes through one pipeline:
 *
 *   1. Host: the public host; `www.` + it → 301; `<16 × [a-z2-7]>.<preview_domain>` → previewHost.ts (preview access,
 *      spec §13.7: a request without the owner's preview cookie is answered before any lookup); *(spec §13.13, while
 *      publishing is on)* `<login>.<publish_domain>` (kind `site`) and the publish domain itself and its `www.` (kind
 *      `publish-apex`), with the preview port rule → siteHost.ts (no session is read there, no upgrade is accepted:
 *      404); else 421 with `Connection: close`.
 *   2. `parseCloudPath` (400 / 404 / 301) and the request checks of §13.3 (`checkPublicRequest`: OPTIONS 405,
 *      Service-Worker 403, exact Origin and JSON for mutating methods except `PUT …/api/assets`, Fetch Metadata);
 *      Origin / Fetch Metadata refusals are audited at most once a minute per session (or IPv6 /64, IPv4 address),
 *      a few a minute per network and 60 a minute in all for signed-out clients (a session's line stays out of that
 *      ceiling, with its own room — round 6), the rest counted into summary lines (refusalAudit.ts).
 *   3. The session (identity's cookie + `deps.sessions`), its user and the ACL decision — every request.
 *   4. Owner-only access to `/<login>/…`, decided before any workspace is contacted: another user (admins included)
 *      gets the same 404 page for every path; signed out: pages 302 to `/_/auth/login?return=`, API 401 JSON,
 *      upgrades 401.
 *   5. Routes: gateway-owned paths under `/_` (health, the preview hand-off `/_/preview-handoff` — previewHost.ts
 *      `handlePreviewHandoff`; the request checks let a frame navigation from any site reach exactly this path —,
 *      `/_/ui/<version>/…`, `/_/dash/…`, `/_/admin/`, the route modules), the dashboard at `/<login>/`, and the project scope `/<login>/<slug>/…`: the modules' project routes
 *      (`api/git/…`), the UI page at `/<login>/<slug>/` (§13.6 steps 1–3; a deeper extensionless path → 302 to it,
 *      query kept — the §5.4 rule, so the UI's base path is always the project's), `preview…` → 302 to the preview
 *      host, `api/shutdown` and `mcp` → 404, and the proxy (proxy.ts; WebSockets ws.ts) for `api/…`, `ws`,
 *      `ws/terminal/<id>`. A workspace's 401 becomes 502 and its WebSocket close codes 4000–4999 become 1011: "signed
 *      out" and the other 44xx codes are the gateway's own (policy.ts, ws.ts).
 *   6. The 507 gate (the user's volume `full`, or the host low on disk) for `PUT …/api/assets` and `POST …/api/compile`
 *      (the services gate their own routes; all answer `usage.ts` `usageGate`'s words); upload size on
 *      Content-Length; Sec-Fetch-Dest refusals.
 *   7. User activity (§13.4): a proxied request other than GET / HEAD, a client data frame on a terminal socket, a
 *      load of the project page; `noteWebSocket` counts proxied sockets.
 *
 * *(spec §13.14)* The public host's **public answers**: the landing page (`/` for everyone, signed in or not — never a
 * redirect; indexable, the share tags, the editor screenshot; answered before the session is read: it never depends on
 * it), and, matched by exact path after the `bad-request` / `redirect` cases of step 2 and before the session is read
 * (step 3), robots.txt, sitemap.xml, the icons and `/_/og/editor-<16 hex>.png` (publicFiles.ts; GET / HEAD from any
 * site — `RequestFacts.isPublicFile`). Every other answer of the public host is private: step 1 sets
 * `X-Robots-Tag: noindex, nofollow` on it (next to HSTS, the public host only — never `www.`, other hosts or preview
 * hosts, whose pages carry their own), and only the landing page (`Page.indexable`), the icons and the pictures remove
 * it. The link-preview pictures (`ogDir`: `<app>/og` from the bundle, none from the sources; `--og-dir`) are read once
 * at start; a refusal is logged (`gateway: no link-preview picture (…)`) and never stops the start. With `auth:
 * password` `/_/signin` is the dashboard template with the share tags right after its `<meta charset>` and the title
 * `Sign in — halugraph`, rewritten once (its inline-script hashes stay the dashboard template's; no downloads block).
 * *(installers, spec §13.14 Downloads)* The release's desktop packages (`downloadsDir`: `<app>/dist/downloads` from the
 * bundle — then also checked to be this release —, none from the sources; `--downloads-dir`), read and verified once
 * at start by `downloads.ts` (a refusal is logged, `gateway: no downloads (<reason>)`, and never stops the start): the
 * public files `/install.sh`, `/_/dl/latest.json(.sig)`, `/_/dl/<16 hex>/<name>` and the page `/_/download`, the landing
 * page's downloads section, and the data block `#hlg-downloads` in the dashboard and admin pages (right after their
 * `<meta charset>`; the account card links `/_/download` only then; their CSP hashes the final HTML) — never in the
 * sign-in page, which shows only the sign-in.
 *
 * *(spec §13.3 Sign-up with a CD-Key)* With `signup:` in cloud.yaml `GET /_/signup` is served like `/_/signin`, with its own title
 * and share tags; both carry `<meta name="halugraph-signup">` (open or closed, the storage of a new account), and the
 * landing page links the sign-up while it is open. Without `signup:` it is a 404 and the other pages are unchanged.
 *
 * With `auth: password` (spec §13.3 Password sign-in, §13.8): `GET /_/signin` is the dashboard build (its sign-in
 * screen, no session needed, the dashboard CSP — like `/_/admin/`); a browser already signed in (a session the ACL
 * admits) gets 302 to its account instead — `signedInLocation` of the `return`, as a completed sign-in redirects, with
 * `no-store`, `no-referrer` and nosniff, no audit line (spec §13.3 Already signed in); its `POST /_/auth/password`
 * (identity's route) gets the usual checks of step 2 (exact Origin, JSON, Fetch Metadata) and needs no session; the
 * landing page says "Sign in"; the GitHub user API is not built (every call answers 409 `not-available`); the default
 * modules leave out the gateway's git routes, so a project's `api/git/…` is proxied to its project server like any API
 * call (Push runs in the workspace with the user's own credentials).
 *
 * WebSockets are closed with 4401 when their session ends (logout, expiry, admin), 4403 when it is revoked, 4503 when
 * the workspace stops (`onStatus` of the default manager, else the upstream's close); every socket re-checks its session
 * every 60 s, and a side that answers none of two pings is cut (ws.ts). An upgrade still on its way (waiting for the
 * workspace or its handshake) is registered too (`PendingUpgrade`): ended meanwhile, it is refused (401 / 403 / 503)
 * or, when its 101 is already out, closed at once with the code. A terminal socket is audited by its id
 * (`terminal-opened` before the workspace is contacted — a failed write refuses it with 503 — and `terminal-closed`).
 * *(spec §13.13)* While publishing is on (`config.publish`), the site store (sites.ts, `GatewayDeps.sites`) is opened
 * at start and its sweep runs in the background once the gateway listens and every 60 s (`siteSweepIntervalMs`), fed
 * with `users.list()`; it never delays a request. *(featured, spec §13.16)* So are the card cache (siteCards.ts,
 * `GatewayDeps.cards`; `siteCardConcurrency` extractions at once) and the featured view (featuredView.ts,
 * `GatewayDeps.featured`), which siteHost.ts hands the apex to; the featured sweep (featuredSweep.ts) runs beside the
 * site sweep (`featuredSweepIntervalMs`, `featuredGraceMs`); a version the site sweep deletes is forgotten by the card
 * cache, and its events invalidate the view. The route modules invalidate the view after their writes.
 *
 * *(halugraph AI, spec §13.17)* While cloud.yaml has `ai:` the gateway builds the broker's control client
 * (aiClient.ts, `GatewayDeps.ai`; an injected one wins): docker → the control socket `/run/halugraph-ai/control.sock`;
 * the process backend → the in-process broker `halugraph-cloud dev` / the harness give (`aiTransport`), else none (off).
 * It syncs the running workspaces on every workspace status change (`onStatus`), on ACL changes, every 30 s and once
 * the gateway re-attached to the running workspaces at its start; `/me` and the admin overview read it. Nothing of it
 * ever rejects into the pipeline, and the gateway never handles model traffic. `close()` stops it without I/O.
 *
 * `close()` takes ≤ 3 s and never stops a workspace; in what is left of it the audit limiters (`request-refused`, and the
 * login lines of `loginStartAudit.ts`) first wait for their lines in flight (≤ 2 s), then write their last summaries;
 * the revocation work in flight (the ACL's line at start, a sweep) ends, and then the audit log writes what it still
 * holds (`auditIdle`), so within the budget no audit line is written after `close()` returns.
 */
import { randomBytes } from 'node:crypto';
import fsp from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { WS_CLOSE_ACCESS_REMOVED, WS_CLOSE_SIGNED_OUT, WS_CLOSE_WORKSPACE_STOPPING } from '../../shared/api';
import { PREVIEW_HANDOFF_PATH, WORKSPACE_KEY_HEADER } from '../../shared/cloudApi';
import { normalizeLogin, parseCloudPath, previewHostId, type CloudPath } from '../../shared/cloudNames';
import { auditIdle } from '../auth/audit';
import type { RevocationHandle } from '../auth/revoke';
import { readCookie, sessionCookieName } from '../auth/cookies';
import { signedInLocation } from '../auth/loginRecords';
import { zipMiB } from '../../shared/zipRules';
import { CloudConfigError, cloudConfigProblem, DEFAULT_CONFIG_PATH, downloadBytesPerDay, loadCloudConfig, loadGatewaySecrets, resolveListenPort, zipUploadMaxBytes } from '../config';
import {
  WorkspaceUnavailable,
  type Clock,
  type CloudConfig,
  type GatewayDeps,
  type GatewayModule,
  type GatewayRoute,
  type GatewaySecrets,
  type GithubUserApi,
  type ProjectRecord,
  type SessionRecord,
  type UserProfile,
  type UserStore,
} from '../contracts';
import { appRoot, runningFromSource } from '../entry';
import { clientIp as clientIpFn } from './clientIp';
import { connectPageHeaders, inlineScriptHashes, keepsOpener, leadsToConnect, pageCsp, uiPageHeaders } from './csp';
import { accessRemovedPage, downloadsPage, errorPage, landingPage, notFoundPage, sendPage, workspaceUnavailablePage, type Page } from './pages';
import { checkPublicRequest, classifyProjectPath, forwardRequestHeaders, isMutating, isZipUploadPath, loggedPath, proxiedResponse, proxyPathProblem, refusedFetchDest, routeSegments, type ProjectPathKind } from './policy';
import { bindPreviewService, createPreviewService, handlePreviewHandoff, handlePreviewRequest } from './previewHost';
import { buildPublicFiles, defaultOgDir, publicFileFor, readOgImages, type OgImages, type PublicAnswer } from './publicFiles';
import { downloadsBlock, downloadsSource, downloadsView, readDownloads, trustedDownloadKeys, type Downloads } from './downloads';
import type { ReleaseKey } from '../../shared/desktop';
import { bodyLimitProblem, proxyHttp, UpstreamPool, type ProxyLimits } from './proxy';
import { startFeaturedSweeps } from './featuredSweep';
import { createSiteHost, siteHostKind, type SiteHost, type SiteHostKind } from './siteHost';
import { startSiteSweeps } from './sites';
import { githubNotAvailable, HttpError, MAX_JSON_BODY_BYTES, readJsonBody, sendError, sendHttpError, sendJson } from './respond';
import { createRefusalAudit, REFUSAL_CLOSE_WAIT_MS, type RefusalAuditStats } from './refusalAudit';
import { RouteTable } from './router';
import { downloadsDataBlock, NOINDEX, ogImagePath, shareTags, signupMeta } from './site';
import { createStaticFiles, injectAfterCharset, installUiBuilds, replaceTitle, rewriteRelativeUrls, type StaticFiles, type UiBuilds } from './uiStatic';
import { usageGate } from './usage';
import { createAiClient, socketTransport, type AiTransport } from './aiClient';
import { AI_CONTROL_SOCKET } from '../ai/protocol';
import { proxyWebSocket, rejectUpgrade, type ProxiedSocket, type WsLimits } from './ws';
import type { WorkspaceManagerExt } from './workspaces';
import { siteAi, siteOffer } from '../brandAgents';
import { brandedConfig, type BrandPack } from '../brandPack';
import { createAssistants, type AssistantService } from '../assistants/service';
import { siteBrand } from '../siteBrand';
import { brandAssets } from './brandAssets';
import { brandedHtml, pageBrand, type PageKind } from './brandHtml';

/** Request headers the gateway accepts (cookies tossed by a same-site preview cannot lock a user out, §13.3). */
export const MAX_REQUEST_HEADER_BYTES = 64 * 1024;
/** Open proxied WebSockets per session (spec §13.3). */
export const MAX_WEBSOCKETS_PER_SESSION = 32;
/** A project server's terminal token as the gateway accepts it (spec §13.6). */
export const TERMINAL_TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;
const MB = 1024 * 1024;

const systemClock: Clock = { now: () => Date.now() };
/** `/_/preview-handoff` as the gateway scope's rest. */
const PREVIEW_HANDOFF_REST = PREVIEW_HANDOFF_PATH.slice(2);
/** `close()`: the part of the close budget kept for the last audit summaries after their limiters' wait. */
const CLOSE_WRITE_MS = 400;
const OWN = siteBrand({ publicUrl: 'https://halugraph.com' });
/** *(spec §13.14)* The sign-in page's `<title>`: the one `SignInPage` sets (src/dashboard/SignInPage.tsx), so it never changes. */
export const SIGN_IN_PAGE_TITLE = OWN.text('signIn.title');
/** *(spec §13.3 Sign-up with a CD-Key)* The sign-up page's `<title>`, as `SignUpPage` sets it. */
export const SIGN_UP_PAGE_TITLE = OWN.text('signUp.title');

export interface GatewayLimits {
  proxy?: Partial<ProxyLimits>;
  ws?: Partial<WsLimits>;
  maxWebSocketsPerSession?: number;
  maxUpstreamSockets?: number;
  /** `close()`: how long open requests get before their connections are cut (default 2 s; the whole close ≤ 3 s). */
  shutdownGraceMs?: number;
}

export interface StartGatewayOptions {
  config: CloudConfig;
  secrets: GatewaySecrets;
  clock?: Clock;
  /** Injected dependencies; the missing ones are built from their factories. */
  deps?: Partial<GatewayDeps>;
  /** Route modules (default: auth, the dashboard API, git, admin). */
  modules?: GatewayModule[];
  /** The project UI build (default `<app>/dist/ui`; null: none — project pages answer 503). */
  uiDir?: string | null;
  /** The dashboard build (default `<app>/dist/dashboard`; null: none). */
  dashboardDir?: string | null;
  /**
   * *(spec §13.14)* The release's link-preview pictures, `editor.png` and `editor@2x.png` (default `<app>/og` from the
   * bundle, none from the sources; null: none). Read once at start; a refusal is logged and the gateway starts anyway.
   */
  ogDir?: string | null;
  /**
   * *(installers, spec §13.14 Downloads)* The release's desktop packages (`dist/downloads/`; default `<app>/dist/downloads`
   * from the bundle — then the manifest must be this release —, none from the sources; null: none). Read once at start;
   * a refusal is logged and the gateway starts anyway.
   */
  downloadsDir?: string | null;
  /** *(installers)* The keys the downloads' signature may be by (default `trustedDownloadKeys`; tests pass test keys). */
  downloadKeys?: readonly ReleaseKey[];
  /** *(installers)* The environment `trustedDownloadKeys` reads `HALUGRAPH_UPDATE_KEYS` from (default `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  log?: (line: string) => void;
  limits?: GatewayLimits;
  /** The default workspace manager's idle / reconcile loop (default 60 s; development and e2e: a fast idle test). */
  idleIntervalMs?: number;
  /** The default workspace manager's separate usage and host poll (default none: the idle loop polls usage). */
  usageIntervalMs?: number;
  /** *(spec §13.13)* The site store's background sweep (default 60 s). */
  siteSweepIntervalMs?: number;
  /** *(featured, spec §13.16)* The featured sweep's interval (default 60 s) and its unpin grace (default `FEATURED_UNPIN_GRACE_MS`). */
  featuredSweepIntervalMs?: number;
  featuredGraceMs?: number;
  /** Card extractions at once (default 4). */
  siteCardConcurrency?: number;
  /**
   * *(halugraph AI, spec §13.17)* The broker's control transport while cloud.yaml has `ai:` (aiClient.ts). Absent:
   * docker → the control socket (`AI_CONTROL_SOCKET`), the process backend → none (halugraph AI off). `halugraph-cloud
   * dev` and the harness give their in-process broker's `(line) => broker.control(line)`; null: none.
   */
  aiTransport?: AiTransport | null;
}

export interface GatewayHandle {
  /** The public URL (development: with the real port). */
  url: string;
  /** The TCP port (0 for a unix or systemd socket). */
  port: number;
  config: CloudConfig;
  deps: GatewayDeps;
  /** Close a user's proxied WebSockets with `code` → how many. */
  closeWebSockets(userId: number, code: number): number;
  /** Open proxied WebSockets (of one user, or all). */
  webSocketCount(userId?: number): number;
  /** How many `request-refused` minutes, summaries and writes the gateway holds (refusalAudit.ts; tests). */
  refusalStats(): RefusalAuditStats;
  close(): Promise<void>;
}

/**
 * The default route modules: auth, the dashboard API, the gateway's git routes (`auth: github` only — with
 * `auth: password` a project's `api/git/…` goes to its project server, spec §13.8), admin, publishing (both auth
 * kinds, spec §13.13; its routes exist only while publishing is on), *(featured)* Featured works (both auth kinds, spec
 * §13.16, featuredRoutes.ts; only while publishing is on) and *(M7, zip)* project archives (both auth kinds, spec
 * §13.15, zipRoutes.ts).
 */
export async function routeModulesFor(auth: CloudConfig['auth']): Promise<GatewayModule[]> {
  const [{ authRoutes }, { apiRoutes }, { gitRoutes }, { adminRoutes }, { publishRoutes }, { featuredRoutes }, { zipRoutes }] = await Promise.all([
    import('../auth/routes'),
    import('./apiRoutes'),
    import('./gitRoutes'),
    import('./adminRoutes'),
    import('./publishRoutes'),
    import('./featuredRoutes'),
    import('./zipRoutes'),
  ]);
  return auth === 'password'
    ? [authRoutes, apiRoutes, adminRoutes, publishRoutes, featuredRoutes, zipRoutes]
    : [authRoutes, apiRoutes, gitRoutes, adminRoutes, publishRoutes, featuredRoutes, zipRoutes];
}

/** `auth: password` has no GitHub App: every call of the GitHub user API answers 409 `not-available`. */
export function unavailableGithubUserApi(say?: (text: string) => string): GithubUserApi {
  const refuse = (): never => {
    throw githubNotAvailable(say);
  };
  return {
    authorizeUrl: refuse,
    exchangeCode: async () => refuse(),
    user: async () => refuse(),
    pushableRepos: async () => refuse(),
  };
}

interface BuiltDeps {
  deps: GatewayDeps;
  /** Closed by the gateway (it created them); `waitMs`: how long a closer may wait for its audit lines in flight. */
  closers: ((o?: { waitMs: number }) => unknown)[];
  aclInjected: boolean;
}

async function buildDeps(
  config: CloudConfig,
  secrets: GatewaySecrets,
  clock: Clock,
  log: (line: string) => void,
  given: Partial<GatewayDeps>,
  timers: { idleIntervalMs?: number; usageIntervalMs?: number; siteCardConcurrency?: number; featuredGraceMs?: number } = {},
): Promise<BuiltDeps> {
  const closers: ((o?: { waitMs: number }) => unknown)[] = [];
  const acl =
    given.acl ??
    (await (async () => {
      const { createAclSource } = await import('../auth/acl');
      const { createAccountsReader } = await import('../auth/signupStore');
      // (spec §13.3 Sign-up with a CD-Key) without signup: in cloud.yaml the accounts only count disk
      const a = createAclSource({ path: config.aclPath, config, clock, log, accounts: createAccountsReader(config.dataDir) });
      await a.reload();
      closers.push(() => a.close());
      return a;
    })());
  const users = given.users ?? (await import('../auth/users')).createUserStore({ dataDir: config.dataDir, clock });
  const sessions = given.sessions ?? (await import('../auth/sessions')).createSessionStore({ dataDir: config.dataDir, clock, config, log });
  const tokens = given.tokens ?? (await import('../auth/tokens')).createTokenVault(clock);
  // auth: password: no GitHub App, no client secret — nothing is built that could call GitHub (spec §13.3)
  const github = given.github ?? (config.auth === 'password' ? unavailableGithubUserApi(siteBrand(config).say) : (await import('../auth/github')).createGithubUserApi({ config, secrets }));
  const audit =
    given.audit ??
    (await (async () => {
      // login-started lines are bounded per network and in all, and so are the login-refused lines of strangers'
      // callbacks (loginStartAudit.ts); the summaries of the last minute are written at shutdown
      const a = (await import('../auth/loginStartAudit')).aggregateLoginStarts(
        (await import('../auth/audit')).createAuditLog({ dataDir: config.dataDir, key: secrets.sessionKey, clock, log }),
        { clock, log },
      );
      closers.push((c) => a.close(c));
      return a;
    })());
  // (M7, zip; spec §13.15) download-bytes holds limits.download_gb_per_day × 1000 MB, refilled evenly over 24 hours
  const rate =
    given.rate ??
    (await (async () => {
      const mb = downloadBytesPerDay(config.limits) / 1e6;
      return (await import('../auth/rateLimit')).createRateLimiter(clock, { rules: { 'download-bytes': { capacity: mb, refillPerSec: mb / 86_400 } } });
    })());
  const wsd =
    given.wsd ??
    (await (async () => {
      const w =
        config.backend === 'process'
          ? (await import('../wsd/local')).createLocalWsd({ config, clock, log })
          : (await import('../wsd/client')).createWsdClient(config.docker.wsdSocket);
      closers.push(() => w.close());
      return w;
    })());
  const operations = given.operations ?? (await import('./operations')).createOperationStore(clock);
  // published sites (spec §13.13): the store exists while publishing is on (data_dir/sites/, made here, 0700)
  const sites =
    given.sites ??
    (config.publish
      ? await (async () => {
          const s = await (await import('./sites')).openSiteStore({ dataDir: config.dataDir, clock, log, publish: config.publish });
          closers.push(() => s.close());
          return s;
        })()
      : undefined);
  // (featured, spec §13.16) the per-version card cache and the featured view exist with the store
  const publish = config.publish ?? null;
  const cards =
    given.cards ??
    (sites && publish
      ? (await import('./siteCards')).createSiteCards({ sites, clock, log, ...(timers.siteCardConcurrency !== undefined ? { concurrency: timers.siteCardConcurrency } : {}) })
      : undefined);
  const featured =
    given.featured ??
    (sites && cards && publish
      ? (await (async () => {
          const v = (await import('./featuredView')).createFeaturedView({ config: { ...config, publish }, sites, cards, users, acl, clock, log, ...(timers.featuredGraceMs !== undefined ? { graceMs: timers.featuredGraceMs } : {}) });
          closers.push(() => v.close());
          return v;
        })())
      : undefined);
  const workspaces =
    given.workspaces ??
    (await (async () => {
      const m = (await import('./workspaces')).createWorkspaceManager({
        config,
        clock,
        wsd,
        users,
        audit,
        log,
        acl,
        operations,
        // a blocked user's project servers start without HostedInfo.publishUrl (spec §13.13 HostedInfo.publishUrl)
        ...(sites ? { publishBlocked: (id: number) => sites.ofUser(id).block !== null } : {}),
        ...(timers.idleIntervalMs !== undefined ? { pollIntervalMs: timers.idleIntervalMs } : {}),
        ...(timers.usageIntervalMs !== undefined ? { usageIntervalMs: timers.usageIntervalMs } : {}),
      });
      closers.push(() => m.close());
      return m;
    })());
  const deps: GatewayDeps = { config, secrets, clock, acl, users, sessions, tokens, github, audit, rate, wsd, workspaces, operations, log, ...(sites ? { sites } : {}), ...(cards ? { cards } : {}), ...(featured ? { featured } : {}) };
  // (assistants, spec §13.19) always made: with the feature off, what ends a user's access still ends the connections made before
  deps.assistants = given.assistants ?? (await createAssistants(deps));
  return {
    deps,
    closers,
    aclInjected: given.acl !== undefined,
  };
}

/** Listen on the configured socket. */
async function listen(server: http.Server, config: CloudConfig): Promise<void> {
  const l = config.listen;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    const done = () => {
      server.removeListener('error', reject);
      resolve();
    };
    if (l.kind === 'systemd') {
      const fds = Number(process.env.LISTEN_FDS ?? '0');
      if (process.env.LISTEN_PID !== String(process.pid) || !(fds >= 1)) {
        reject(new CloudConfigError('listen: systemd, but no socket was passed (LISTEN_PID / LISTEN_FDS); start halugraph-gateway.socket'));
        return;
      }
      delete process.env.LISTEN_FDS;
      delete process.env.LISTEN_PID;
      delete process.env.LISTEN_FDNAMES;
      server.listen({ fd: 3 }, done);
    } else if (l.kind === 'unix') {
      void (async () => {
        try {
          const st = await fsp.lstat(l.path);
          // only ever remove a stale socket, never another kind of file
          if (st.isSocket()) await fsp.unlink(l.path);
        } catch {
          // nothing there
        }
        server.listen(l.path, done);
      })();
    } else {
      server.listen(l.port, l.host, done);
    }
  });
}

interface Who {
  cookie: string;
  session: SessionRecord;
  user: UserProfile;
  allowed: boolean;
  role: 'admin' | 'user' | null;
}

interface WsEntry {
  userId: number;
  sessionId: string;
  handle: ProxiedSocket;
}

/** An upgrade between its session check and its open socket (waiting for the workspace or its handshake). */
interface PendingUpgrade {
  userId: number;
  sessionId: string;
  /** Set when the socket must not open (its session ended, its access was removed, the workspace stops). */
  endedCode: number | null;
}

/** One problem of `UserStore.checkProfiles` as a line: a string, or `{file|path, problem|reason|message|error}`. */
export function describeProfileProblem(p: unknown): string {
  if (typeof p === 'string') return p;
  if (p instanceof Error) return p.message;
  if (p && typeof p === 'object') {
    const o = p as Record<string, unknown>;
    const file = [o.file, o.path].find((v): v is string => typeof v === 'string');
    const what = [o.problem, o.reason, o.message, o.error].find((v): v is string => typeof v === 'string');
    if (file !== undefined || what !== undefined) return `${file ?? '(a profile)'}: ${what ?? 'cannot be read'}`;
  }
  return String(p);
}

/**
 * The profiles this halugraph cannot read (damaged, unreadable, a newer schema — spec §13.9): the store's
 * `checkProfiles()` when it has one, else the `ProfileError` of a full `list()`.
 */
export async function profileProblems(users: UserStore): Promise<string[]> {
  const check = (users as { checkProfiles?: () => Promise<unknown> }).checkProfiles;
  if (typeof check === 'function') {
    const list = await check.call(users);
    return Array.isArray(list) ? list.map(describeProfileProblem) : [];
  }
  try {
    await users.list();
    return [];
  } catch (e) {
    if ((e as Error)?.name === 'ProfileError') return [(e as Error).message];
    throw e;
  }
}

/** *(brands, spec §13.18)* What is wrong with the pack the gateway starts with, in the log. */
function logBrand(pack: BrandPack, config: CloudConfig, log: (line: string) => void): void {
  const missing = pack.problems.filter((p) => p.kind === 'missing');
  for (const p of pack.problems) if (p.kind !== 'missing') log(`gateway: brand: ${p.key} ${p.message}`);
  if (missing.length > 0) log(`gateway: brand: ${missing.length} text(s), colour(s) or file(s) are not in the pack, so neutral ones stand in (halugraph-cloud brand check ${pack.dir})`);
  if (config.ai && siteAi(config) === null) log('gateway: brand: ai: in cloud.yaml is not used: the brand\'s agents do not list site');
}

/** Start the gateway (see the module header). */
export async function startGateway(o: StartGatewayOptions): Promise<GatewayHandle> {
  const configProblem = cloudConfigProblem(o.config);
  if (configProblem) throw new CloudConfigError(configProblem);
  const clock = o.clock ?? o.deps?.clock ?? systemClock;
  const log = o.log ?? o.deps?.log ?? ((line: string) => console.log(line));
  // a profile this halugraph cannot read (a rollback below a newer schema, a damaged file) refuses the start before
  // the gateway listens (spec §13.9): one such profile would otherwise break every login and the revocation sweep
  const users = o.deps?.users ?? (await import('../auth/users')).createUserStore({ dataDir: o.config.dataDir, clock });
  const problems = await profileProblems(users);
  if (problems.length > 0) {
    throw new CloudConfigError(
      [
        `${problems.length} user profile(s) cannot be read by this halugraph (${o.config.version}); the gateway does not start (spec §13.9):`,
        ...problems.map((p) => `  ${p}`),
        'A newer schema was written by a newer release: run that release again (or restore the file from before the upgrade). A damaged file: restore it.',
      ].join('\n'),
    );
  }
  const limits = o.limits ?? {};
  // (brands, spec §13.18) a pack that cannot be used refuses the start; everything else wrong with it is logged and left out
  const { config: branded, pack } = await brandedConfig(o.config);
  o = { ...o, config: branded };
  if (pack) logBrand(pack, branded, log);
  const words = siteBrand(o.config);
  const { say } = words;
  const branding = pack ? brandAssets(pack) : null;
  /** The brand in the pages of the two static builds; undefined: they stay as they were built. */
  const dress = (kind: PageKind) => {
    const look = words.brand.look;
    if (branding === null || look === null) return undefined;
    const page = pageBrand(words, look, branding.assets);
    return (html: string) => brandedHtml(html, kind, page, branding.assets);
  };
  const maxWsPerSession = limits.maxWebSocketsPerSession ?? MAX_WEBSOCKETS_PER_SESSION;
  let closing = false;
  const sockets = new Set<Duplex>();
  let handler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => sendError(res, 503, say('halugraph is starting'), undefined, undefined, { 'retry-after': '2' });
  let upgradeHandler: (req: IncomingMessage, socket: Duplex, head: Buffer) => void = (_req, socket) => rejectUpgrade(socket, 503, { error: say('halugraph is starting') });

  const server = http.createServer({ maxHeaderSize: MAX_REQUEST_HEADER_BYTES, requestTimeout: 15 * 60_000, headersTimeout: 60_000, keepAliveTimeout: 65_000 }, (req, res) => handler(req, res));
  server.on('upgrade', (req, socket, head) => upgradeHandler(req, socket, head));
  server.on('connection', (s: Socket) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  await listen(server, o.config);
  const addr = server.address();
  const listenerIsUnix = typeof addr === 'string' || addr === null;
  const port = addr !== null && typeof addr === 'object' ? addr.port : 0;
  const config = port ? resolveListenPort(o.config, port) : o.config;
  const publicUrl = config.publicUrl;
  const publicHost = new URL(publicUrl).host.toLowerCase();

  // a failure from here on closes the listener and whatever was created (no timer may keep the process alive)
  const undo: (() => unknown)[] = [
    () => {
      server.close();
      for (const s of sockets) s.destroy();
    },
  ];
  const failStart = async (e: unknown): Promise<never> => {
    for (const u of undo.reverse()) await Promise.resolve().then(u).catch(() => {});
    throw e;
  };
  const built = await buildDeps(config, o.secrets, clock, log, { ...o.deps, users, config, clock, log }, { idleIntervalMs: o.idleIntervalMs, usageIntervalMs: o.usageIntervalMs, siteCardConcurrency: o.siteCardConcurrency, featuredGraceMs: o.featuredGraceMs }).catch(failStart);
  undo.push(...built.closers);
  const deps = built.deps;
  const wx = deps.workspaces as Partial<WorkspaceManagerExt>;
  const assistants = deps.assistants as AssistantService | undefined;
  // (halugraph AI, spec §13.17) the broker's client while cloud.yaml has ai: (an injected one wins; the gateway closes only its own).
  // (brands, spec §13.18) not listed by the brand: nobody gets it (no deps.ai), but a broker that still runs with an older list is told
  // that no workspace may use it, so it closes its listeners, and its last events reach the audit log
  let ownAi: ReturnType<typeof createAiClient> | null = null;
  const listedAi = siteAi(config) !== null;
  const aiTransport = o.aiTransport !== undefined ? o.aiTransport : config.backend === 'docker' ? socketTransport(AI_CONTROL_SOCKET) : null;
  if (!deps.ai && config.ai && (listedAi || aiTransport)) {
    // paused until the start re-attached every running workspace (below): a partial state would make the broker cut
    // the requests of the workspaces not yet re-attached
    ownAi = createAiClient({ config, transport: aiTransport, users: deps.users, acl: deps.acl, workspaces: listedAi ? deps.workspaces : { runningEndpoints: () => [] }, audit: deps.audit, clock, log, paused: true });
    if (listedAi) deps.ai = ownAi;
    const made = ownAi;
    undo.push(() => made.close());
  }

  // the UI and dashboard builds
  const uiDir = o.uiDir === undefined ? path.join(appRoot(), 'dist', 'ui') : o.uiDir;
  let ui: UiBuilds | null = null;
  if (uiDir !== null) {
    try {
      ui = await installUiBuilds({ uiDir, dataDir: config.dataDir, version: config.version, clock, log, dress: dress('editor') });
    } catch (e) {
      if (o.uiDir !== undefined) await failStart(e);
      log(`gateway: no UI build (${(e as Error).message}); project pages answer 503`);
    }
  }
  const dashDir = o.dashboardDir === undefined ? path.join(appRoot(), 'dist', 'dashboard') : o.dashboardDir;
  const dashFiles: StaticFiles | null = dashDir === null ? null : createStaticFiles(dashDir);
  type DashTemplate = { html: string; hashes: string[] };
  let dashTemplate: Promise<DashTemplate | null> | null = null;
  /** The dashboard build's index.html with its URLs under `/_/dash/` (read once; again after a failed read). */
  const dashboardTemplate = () => {
    if (dashDir === null) return Promise.resolve(null);
    if (!dashTemplate) {
      dashTemplate = fsp
        .readFile(path.join(dashDir, 'index.html'), 'utf8')
        .then((raw) => {
          const own = rewriteRelativeUrls(raw, '/_/dash/');
          const html = dress('dashboard')?.(own) ?? own;
          return { html, hashes: inlineScriptHashes(html) };
        })
        .catch(() => {
          dashTemplate = null;
          return null;
        });
    }
    return dashTemplate;
  };

  // the link-preview pictures of this release (spec §13.14), read once; never a reason not to start
  const ogDir = o.ogDir === undefined ? defaultOgDir(appRoot(), runningFromSource()) : o.ogDir;
  let og: OgImages | null = null;
  if (pack) og = pack.og; // (brands) the release's picture shows halugraph: a brand without its own has none
  else if (ogDir !== null) {
    const read = await readOgImages(ogDir);
    if ('reason' in read) log(`gateway: no link-preview picture (${read.reason})`);
    else {
      og = read;
      if (read.x2Problem) log(`gateway: no 2× picture (${read.x2Problem})`);
    }
  }
  const publicBase = publicUrl.replace(/\/+$/, '');
  const ogUrls = og ? { url: `${publicBase}${ogImagePath(og.x1.hash)}`, ...(og.x2 ? { url2x: `${publicBase}${ogImagePath(og.x2.hash)}` } : {}) } : null;
  // (installers) the release's desktop packages (spec §13.14 Downloads), read once; never a reason not to start
  const fromSource = runningFromSource();
  const dlSource = downloadsSource({ given: o.downloadsDir, appRoot: appRoot(), fromSource, version: config.version });
  let downloads: Downloads | null = null;
  if (words.brand.downloads && dlSource.dir !== null) {
    let keys = o.downloadKeys;
    if (!keys) {
      const trusted = trustedDownloadKeys({ fromSource, insecureDev: config.insecureDev, env: o.env ?? process.env });
      if (trusted.problem) log(`gateway: ${trusted.problem}`);
      keys = trusted.keys;
    }
    const read = await readDownloads(dlSource.dir, { keys, ...(dlSource.release !== undefined ? { release: dlSource.release } : {}) });
    if (read.ok) downloads = read.downloads;
    else log(`gateway: no downloads (${read.reason})`);
  }
  // (spec §13.3 Sign-up with a CD-Key) only with auth: password (config.ts refuses the block otherwise)
  const signup = config.auth === 'password' ? (config.signup ?? null) : null;
  const pageCtx = { publicUrl, auth: config.auth, version: config.version, og: ogUrls, publish: Boolean(config.publish), downloads: downloads ? downloadsView(downloads, publicUrl) : null, signupOpen: signup?.open === true, brand: words, ...(branding ? { brandAssets: branding.assets } : {}) };
  const publicFiles = buildPublicFiles({
    publicUrl,
    auth: config.auth,
    og,
    downloads: downloads && pageCtx.downloads ? { downloads, page: downloadsPage({ ...pageCtx, downloads: pageCtx.downloads }) } : null,
    signup: signup !== null,
    brand: branding ? { words, answers: branding.answers } : null,
  });
  // (installers) the data block of the downloads (spec §13.14 The sign-in page), in the dashboard and admin pages (the
  // Workspace card's link) — never in the sign-in page, which shows only the sign-in
  const dlBlock = downloads ? downloadsDataBlock(downloadsBlock(downloads, publicUrl)) : null;
  /** The dashboard and admin pages: the template, with the data block right after its <meta charset> when downloads exist. */
  let dashPage: { from: DashTemplate; page: DashTemplate } | null = null;
  const dashboardPage = async (): Promise<DashTemplate | null> => {
    const t = await dashboardTemplate();
    if (!t) return null;
    if (dashPage?.from !== t) {
      const html = dlBlock ? injectAfterCharset(t.html, dlBlock) : t.html;
      dashPage = { from: t, page: { html, hashes: inlineScriptHashes(html) } };
    }
    return dashPage.page;
  };
  // auth: password — the sign-in page: the dashboard template with its own title and the share tags right after its
  // <meta charset> (nothing scripted, no downloads: it shows only the sign-in); its hashes are the final page's. The
  // sign-up page (spec §13.3) is made the same way; with signup: both say whether it is open
  const signedOutPage = (page: 'signin' | 'signup', title: string) => {
    const tags = [shareTags({ publicUrl, ogImageUrl: ogUrls?.url ?? null, page, brand: words }), ...(signup ? [signupMeta({ open: signup.open, quotaGb: signup.limits.quotaGb })] : [])].join('\n');
    let made: { from: DashTemplate; page: DashTemplate } | null = null;
    return async (): Promise<DashTemplate | null> => {
      const t = await dashboardTemplate();
      if (!t) return null;
      if (made?.from !== t) {
        const html = injectAfterCharset(replaceTitle(t.html, title), tags);
        made = { from: t, page: { html, hashes: inlineScriptHashes(html) } };
      }
      return made.page;
    };
  };
  const signInPage = signedOutPage('signin', words.text('signIn.title'));
  const signUpPage = signedOutPage('signup', words.text('signUp.title'));

  const modules = o.modules ?? (await routeModulesFor(config.auth).catch(failStart));
  let routes: RouteTable;
  try {
    routes = new RouteTable(modules.flatMap((m) => m(deps)));
  } catch (e) {
    return failStart(e);
  }
  const pool = new UpstreamPool({ maxSockets: limits.maxUpstreamSockets });

  // ------------------------------------------------------------------ WebSocket registry and close hooks
  const wsByUser = new Map<number, Set<WsEntry>>();
  const wsCountBySession = new Map<string, number>();
  const pendingUpgrades = new Set<PendingUpgrade>();
  const closeWhere = (pred: (e: Pick<WsEntry, 'userId' | 'sessionId'>) => boolean, code: number) => {
    let n = 0;
    for (const set of wsByUser.values())
      for (const e of set)
        if (pred(e) && !e.handle.closed) {
          e.handle.close(code, '');
          n++;
        }
    // an upgrade still on its way never opens (a logout in the middle of a slow workspace start, spec §13.3)
    for (const p of pendingUpgrades) if (p.endedCode === null && pred(p)) p.endedCode = code;
    return n;
  };
  const unsubscribers: (() => void)[] = [];
  unsubscribers.push(
    deps.sessions.onEnded((record, reason) => {
      closeWhere((e) => e.sessionId === record.publicId, reason === 'revoked' ? WS_CLOSE_ACCESS_REMOVED : WS_CLOSE_SIGNED_OUT);
    }),
  );
  if (typeof wx.onStatus === 'function') {
    unsubscribers.push(
      wx.onStatus((userId, w) => {
        // (halugraph AI) the broker listens for running workspaces only: every change is a sync (debounced, never throws;
        // the gateway's own client is paused until the start re-attached every running workspace)
        deps.ai?.requestSync();
        if (w.status === 'stopping' || w.status === 'stopped' || w.status === 'failed') {
          closeWhere((e) => e.userId === userId, WS_CLOSE_WORKSPACE_STOPPING);
          pool.drop(userId);
        }
      }),
    );
  }
  let stopRevocation: RevocationHandle | null = null;
  if (!built.aclInjected) {
    const { startRevocation } = await import('../auth/revoke').catch(failStart);
    stopRevocation = startRevocation(deps);
  }
  try {
    await deps.workspaces.reconcile();
  } catch (e) {
    log(`gateway: re-attaching to running workspaces failed: ${(e as Error).message}`);
  }
  // (halugraph AI) the broker learns the state of now — every running workspace re-attached: a restarted gateway, or a
  // broker that restarted meanwhile
  const aiNow = deps.ai ?? ownAi;
  aiNow?.resume?.();
  aiNow?.requestSync();
  if (ownAi) {
    const made = ownAi;
    unsubscribers.push(() => made.close());
  }

  // ------------------------------------------------------------------ helpers
  const noteActivity = (userId: number) => deps.workspaces.noteUserActivity(userId);
  // request-refused lines: one a minute per session or /64, a few per network, 60 a minute in all for signed-out
  // clients (a session's line stays out of it, round 6), a bounded queue; the rest are counted into summary lines
  // (refusalAudit.ts, round 5)
  const refusals = createRefusalAudit(deps.audit, { clock, log });
  const auditRefusal = (who: Who | null, ip: string, requestId: string, target: string, reason: string) =>
    refusals.refused({ session: who ? { publicId: who.session.publicId, actor: { id: who.user.id, login: who.user.login } } : null, ip, requestId, target, reason });
  // preview access (spec §13.7): one service per gateway start (its boot id, burned nonces, liveness), shared with the
  // completion route (apiRoutes.ts) through the deps; its preview-not-owner lines go through the same limiter
  const preview = createPreviewService({ config, sessionKey: o.secrets.sessionKey, clock, users: deps.users, sessions: deps.sessions, acl: deps.acl, rate: deps.rate, refusals, log });
  bindPreviewService(deps, preview);
  unsubscribers.push(() => preview.close());

  const resolveWho = async (req: IncomingMessage): Promise<Who | null> => {
    const cookie = readCookie(req, sessionCookieName(config));
    if (!cookie) return null;
    const session = await deps.sessions.get(cookie);
    if (!session) return null;
    const user = await deps.users.get(session.userId);
    if (!user) return null;
    const d = deps.acl.decide({ id: user.id, login: user.login });
    return { cookie, session, user, allowed: d.allowed, role: d.allowed ? d.role : null };
  };

  const signInLocation = (rawUrl: string) => `/_/auth/login?return=${encodeURIComponent(rawUrl)}`;
  const redirect = (res: ServerResponse, status: 301 | 302, location: string) => {
    res.writeHead(status, { location, 'cache-control': 'no-store', 'content-length': '0', 'x-content-type-options': 'nosniff' });
    res.end();
  };
  /** "Sign in" at a signed-in browser (`/_/signin`, spec §13.3): the headers of identity's sign-in redirects. */
  const toAccount = (res: ServerResponse, location: string) => {
    res.writeHead(302, { location, 'cache-control': 'no-store', 'content-length': '0', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
    res.end();
  };
  const isHead = (req: IncomingMessage) => req.method === 'HEAD';
  const notFound = (req: IncomingMessage, res: ServerResponse, ip: string, who: Who | null, json: boolean) => {
    if (!who) {
      const r = deps.rate.take('not-found', ip);
      if (!r.ok) {
        if (json) sendError(res, 429, 'too many requests', undefined, 'cloud-rate-limited', { 'retry-after': String(r.retryAfterSec) });
        else sendPage(res, errorPage(pageCtx, 429, 'Too many requests', 'Slow down a little.', { 'retry-after': String(r.retryAfterSec) }), isHead(req));
        return;
      }
    }
    if (json) sendError(res, 404, 'not found');
    else sendPage(res, notFoundPage(pageCtx), isHead(req));
  };
  const answer = (req: IncomingMessage, res: ServerResponse, json: boolean, status: number, title: string, message: string, headers: Record<string, string> = {}) => {
    if (json) sendError(res, status, message, undefined, undefined, headers);
    else sendPage(res, errorPage(pageCtx, status, title, message, headers), isHead(req));
  };
  const signedOut = (req: IncomingMessage, res: ServerResponse, json: boolean) => {
    if (!json && (req.method === 'GET' || req.method === 'HEAD')) redirect(res, 302, signInLocation(req.url ?? '/'));
    else sendError(res, 401, 'signed out', `Sign in again: ${publicUrl}/_/auth/login`);
  };
  const unavailableJson = (res: ServerResponse, e: WorkspaceUnavailable) => {
    const retry = e.retryAfterSec ?? (e.reason === 'starting' ? 2 : e.reason === 'busy' ? 15 : undefined);
    const headers: Record<string, string> = retry ? { 'retry-after': String(retry) } : {};
    const status = e.reason === 'full' || e.reason === 'store-full' ? 507 : e.reason === 'too-many-projects' || e.reason === 'running-elsewhere' ? 409 : 503;
    const message = e.reason === 'starting' ? 'your workspace is starting' : e.message;
    sendError(res, status, message, undefined, e.reason, headers);
  };
  const dashboardUrl = (login: string) => `/${login}/`;
  const findProject = (user: UserProfile, slug: string): ProjectRecord | null => Object.values(user.projects).find((p) => p.slug === slug) ?? null;
  const previewOrigin = (previewId: string) => {
    const u = new URL(publicUrl);
    return `${u.protocol}//${previewId}.${config.previewDomain}${config.previewPort ? `:${config.previewPort}` : ''}`;
  };

  /** The 507 gate of §13.5 (null when the request may go on); the same answers as the services' (usage.ts). */
  const fullProblem = (userId: number): HttpError | null => usageGate(deps.workspaces.usage(userId), deps.workspaces.hostLowOnDisk(), say);

  // ------------------------------------------------------------------ route modules
  const invoke = async (
    req: IncomingMessage,
    res: ServerResponse,
    route: GatewayRoute,
    params: Record<string, string>,
    ctx: { requestId: string; ip: string; who: Who | null; json: boolean; project?: ProjectRecord },
  ) => {
    const { who } = ctx;
    if (route.auth !== 'none') {
      if (!who) return signedOut(req, res, ctx.json);
      if (!who.allowed) return answer(req, res, true, 403, 'Your access was removed', 'your access was removed');
      if (route.auth === 'admin' && who.role !== 'admin') return notFound(req, res, ctx.ip, who, ctx.json);
    }
    if (who && ctx.json) {
      const r = deps.rate.take('api', who.session.publicId);
      if (!r.ok) return sendError(res, 429, 'too many requests', undefined, 'cloud-rate-limited', { 'retry-after': String(r.retryAfterSec) });
    }
    const mode = route.body ?? (isMutating(req.method) ? 'json' : 'none');
    let body: unknown;
    if (mode === 'json' && isMutating(req.method)) body = await readJsonBody(req, MAX_JSON_BODY_BYTES);
    await route.handle({
      req,
      res,
      url: new URL(req.url ?? '/', publicUrl),
      requestId: ctx.requestId,
      clientIp: ctx.ip,
      session: who?.session ?? null,
      user: who?.user ?? null,
      body,
      params,
      project: ctx.project,
    });
  };

  // ------------------------------------------------------------------ pages
  const sendUiPage = async (req: IncomingMessage, res: ServerResponse, who: Who, project: ProjectRecord) => {
    let target;
    try {
      target = await deps.workspaces.ensureProject(who.user, project);
    } catch (e) {
      if (e instanceof WorkspaceUnavailable) return sendPage(res, workspaceUnavailablePage(pageCtx, e, dashboardUrl(normalizeLogin(who.user.login) ?? who.user.login)), isHead(req));
      throw e;
    }
    if (!TERMINAL_TOKEN_RE.test(target.terminalToken)) {
      log(`gateway: user ${who.user.id}: the workspace sent an invalid terminal token`);
      return sendPage(res, errorPage(pageCtx, 502, 'Your workspace sent an invalid answer', 'Reload the page; if this stays, restart your workspace from the dashboard.'), isHead(req));
    }
    noteActivity(who.user.id);
    if (!ui) return sendPage(res, errorPage(pageCtx, 503, say('The halugraph UI is not installed'), 'The administrator has to build it (npm run build).'), isHead(req));
    const page = await ui.page(target.version, { terminalToken: target.terminalToken, storageScope: `${who.user.id}.${project.id}`, offer: siteOffer(config) });
    const csp = pageCsp({ ...config, scriptPath: `/_/ui/`, scriptHashes: page.scriptHashes });
    res.writeHead(200, { ...uiPageHeaders(config, csp), 'content-type': 'text/html; charset=utf-8', 'content-length': String(Buffer.byteLength(page.html)) });
    res.end(isHead(req) ? undefined : page.html);
  };

  const sendDashboard = async (req: IncomingMessage, res: ServerResponse, which: 'dashboard' | 'signin' | 'signup' | 'connect' = 'dashboard') => {
    const t = await (which === 'signin' ? signInPage() : which === 'signup' ? signUpPage() : dashboardPage());
    if (!t) return sendPage(res, errorPage(pageCtx, 503, 'The dashboard is not installed', 'The administrator has to build it (npm run build).'), isHead(req));
    const own = () => uiPageHeaders(config, pageCsp({ ...config, scriptPath: '/_/dash/', scriptHashes: t.hashes }));
    // (assistants, spec §13.19 The page) the sign-in on the way to the consent page, too, leaves the window that opened it alone
    const onTheWay = (which === 'signin' || which === 'signup') && assistants?.enabled === true && leadsToConnect(new URL(req.url ?? '/', publicUrl).searchParams.get('return'));
    const headers = which === 'connect' ? connectPageHeaders(config, t.hashes) : onTheWay ? keepsOpener(own()) : own();
    res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8', 'content-length': String(Buffer.byteLength(t.html)) });
    res.end(isHead(req) ? undefined : t.html);
  };

  // ------------------------------------------------------------------ the gateway scope (/_/…)
  const handleGatewayScope = async (req: IncomingMessage, res: ServerResponse, rest: string, ctx: { requestId: string; ip: string; who: Who | null }) => {
    const method = req.method ?? 'GET';
    const json = rest === '/api' || rest.startsWith('/api/');
    if ((rest === '/health' || rest === '/health/') && (method === 'GET' || method === 'HEAD')) return sendJson(res, 200, { ok: true, version: config.version });
    // the preview hand-off's main-site step (spec §13.7 Preview access): exactly this path
    if (rest === PREVIEW_HANDOFF_REST) return handlePreviewHandoff(req, res, ctx.who, { service: preview, ip: ctx.ip, requestId: ctx.requestId });
    if (rest.startsWith('/ui/')) {
      if (ui && (await ui.serve(req, res, rest.slice(3)))) return;
      return notFound(req, res, ctx.ip, ctx.who, false);
    }
    if (rest.startsWith('/dash/')) {
      if (dashFiles && (await dashFiles.serve(req, res, rest.slice(5)))) return;
      return notFound(req, res, ctx.ip, ctx.who, false);
    }
    if (rest === '/admin' || rest === '/admin/' || rest.startsWith('/admin/')) {
      const last = rest.split('/').pop() ?? '';
      if ((method !== 'GET' && method !== 'HEAD') || last.includes('.')) return notFound(req, res, ctx.ip, ctx.who, false);
      if (!ctx.who) return signedOut(req, res, false);
      if (!ctx.who.allowed || ctx.who.role !== 'admin') return notFound(req, res, ctx.ip, ctx.who, false);
      if (rest === '/admin') return redirect(res, 301, '/_/admin/');
      return sendDashboard(req, res);
    }
    // auth: password — the dashboard's sign-in screen (no session needed; it posts to POST /_/auth/password). A browser
    // already signed in (a session the ACL admits) goes to the account instead, as a completed sign-in would (spec §13.3)
    // — and the sign-up page, the same way, while cloud.yaml has signup: (closed too: the page says so)
    if (((rest === '/signin' && config.auth === 'password') || (rest === '/signup' && signup)) && (method === 'GET' || method === 'HEAD')) {
      if (ctx.who?.allowed) return toAccount(res, signedInLocation(new URL(req.url ?? '/', publicUrl).searchParams.get('return'), ctx.who.user.login));
      return sendDashboard(req, res, rest === '/signup' ? 'signup' : 'signin');
    }
    // (assistants, spec §13.19) where the user agrees to a connection
    if (rest === '/connect' && assistants?.enabled && (method === 'GET' || method === 'HEAD')) {
      if (!ctx.who) return signedOut(req, res, false);
      if (!ctx.who.allowed) return sendPage(res, accessRemovedPage(pageCtx), isHead(req));
      return sendDashboard(req, res, 'connect');
    }
    // (M7, zip; spec §13.15) the .zip upload: a Content-Length over max_zip_upload_mb is refused before a byte is read; a
    // body without one is counted by the route and cut at the size its operation announced (never above the limit)
    if (isZipUploadPath(method, rest)) {
      const declared = req.headers['content-length'];
      const max = zipUploadMaxBytes(config.limits);
      if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > max)) {
        res.setHeader('connection', 'close');
        return sendError(res, 413, `the .zip is too large (at most ${zipMiB(max)} MB)`, undefined, 'zip-too-large');
      }
    }
    const m = routes.match('gateway', method, rest);
    if (m && 'route' in m) return invoke(req, res, m.route, m.params, { ...ctx, json });
    if (m && 'allowed' in m) return sendError(res, 405, `${method} is not supported here`, undefined, undefined, { allow: m.allowed.join(', ') });
    return notFound(req, res, ctx.ip, ctx.who, json);
  };

  // ------------------------------------------------------------------ the project scope (/<login>/<slug>/…)
  const handleProject = async (req: IncomingMessage, res: ServerResponse, p: { login: string; slug: string; rest: string; query: string }, ctx: { requestId: string; ip: string; who: Who | null }) => {
    const method = req.method ?? 'GET';
    const problem = proxyPathProblem(p.rest);
    const kind: ProjectPathKind = problem ? 'api' : classifyProjectPath(method, p.rest);
    const json = kind !== 'page' && kind !== 'not-found' && kind !== 'preview';
    const { who } = ctx;
    // access first: nothing below contacts a workspace for anyone but the owner
    if (!who) return signedOut(req, res, json);
    if (!who.allowed) return json ? sendError(res, 403, 'your access was removed') : sendPage(res, accessRemovedPage(pageCtx), isHead(req));
    if (normalizeLogin(who.user.login) !== p.login) return sendPage(res, notFoundPage(pageCtx), isHead(req));
    const project = findProject(who.user, p.slug);
    if (!project) return sendPage(res, notFoundPage(pageCtx), isHead(req));
    if (problem) return sendError(res, 400, problem);

    const m = routes.match('project', method, p.rest);
    if (m && 'route' in m) return invoke(req, res, m.route, m.params, { ...ctx, json: true, project });
    if (m && 'allowed' in m) return sendError(res, 405, `${method} is not supported here`, undefined, undefined, { allow: m.allowed.join(', ') });
    switch (kind) {
      case 'git':
        // auth: password — Push runs in the workspace (spec §13.8): proxied like any API call
        if (config.auth === 'password') break;
        return sendError(res, 404, 'not found');
      case 'blocked':
        return sendError(res, 404, 'not found');
      case 'not-found':
        return sendPage(res, notFoundPage(pageCtx), isHead(req));
      case 'preview':
        return redirect(res, 302, `${previewOrigin(project.previewId)}${p.rest}${p.query}`);
      case 'page':
        if (method !== 'GET' && method !== 'HEAD') return sendError(res, 405, `${method} is not supported here`, undefined, undefined, { allow: 'GET, HEAD' });
        // a deeper path → the project root (the §5.4 rule): the UI's base path is the page's directory, so it must
        // only ever run at /<login>/<slug>/
        if (routeSegments(p.rest).length > 0) return redirect(res, 302, `/${p.login}/${p.slug}/${p.query}`);
        return sendUiPage(req, res, who, project);
      case 'ws':
      case 'terminal':
        return sendError(res, 426, 'this is a WebSocket endpoint', undefined, undefined, { upgrade: 'websocket' });
      default:
        break;
    }
    // api, asset, asset-upload → the workspace
    if (refusedFetchDest(req.headers)) return sendError(res, 403, 'this cannot be loaded as a script, style or worker');
    const limited = deps.rate.take('api', who.session.publicId);
    if (!limited.ok) return sendError(res, 429, 'too many requests', undefined, 'cloud-rate-limited', { 'retry-after': String(limited.retryAfterSec) });
    const segs = routeSegments(p.rest);
    const isCompile = method === 'POST' && segs.length === 2 && segs[0] === 'api' && segs[1] === 'compile';
    if (kind === 'asset-upload' || isCompile) {
      const full = fullProblem(who.user.id);
      if (full) return sendHttpError(res, full);
    }
    const tooBig = bodyLimitProblem(req, kind === 'asset-upload' ? Math.floor(config.limits.maxAttachmentMb * MB) : MAX_JSON_BODY_BYTES);
    if (tooBig) return sendError(res, tooBig.status, tooBig.error, tooBig.hint);
    let target;
    try {
      target = await deps.workspaces.ensureProject(who.user, project);
    } catch (e) {
      if (e instanceof WorkspaceUnavailable) return unavailableJson(res, e);
      throw e;
    }
    if (isMutating(method)) noteActivity(who.user.id);
    await proxyHttp({
      req,
      res,
      host: target.host,
      port: target.port,
      path: `${target.pathPrefix}${p.rest}${p.query}`,
      headers: { ...forwardRequestHeaders(req.headers, { upgrade: false }), host: publicHost, [WORKSPACE_KEY_HEADER]: target.key },
      agent: pool.agentFor(who.user.id),
      limits: limits.proxy,
      judge: (up) => proxiedResponse({ status: up.statusCode ?? 502, headers: up.headers, kind: kind === 'asset' ? 'asset' : 'api', method, publicUrl }),
      fail: (status, error) => sendError(res, status, error),
      log,
    });
  };

  // ------------------------------------------------------------------ published sites (spec §13.13)
  const publishOn = config.publish ?? null;
  const siteHost: SiteHost | null =
    publishOn && deps.sites
      ? createSiteHost({ config: { ...config, publish: publishOn }, sites: deps.sites, users: deps.users, acl: deps.acl, rate: deps.rate, clock, log, ...(deps.featured ? { featured: deps.featured } : {}), ...(branding ? { icons: branding.icons } : {}) })
      : null;

  // ------------------------------------------------------------------ the request pipeline
  type HostKind = { kind: 'public' } | { kind: 'www' } | { kind: 'preview'; id: string } | SiteHostKind | { kind: 'other' };
  const hostKind = (raw: string | undefined): HostKind => {
    const h = (raw ?? '').trim().toLowerCase();
    if (h === publicHost) return { kind: 'public' };
    if (h === `www.${publicHost}`) return { kind: 'www' };
    const id = previewHostId(h, config.previewDomain);
    if (id) {
      const colon = h.lastIndexOf(':');
      const port = colon >= 0 && !h.endsWith(']') ? h.slice(colon + 1) : '';
      if (port === (config.previewPort ? String(config.previewPort) : '')) return { kind: 'preview', id };
    }
    // a site host or the publish apex, with the preview port rule; a former publish domain is `other` (421)
    if (siteHost && publishOn) return siteHostKind(h, publishOn, config.previewPort) ?? { kind: 'other' };
    return { kind: 'other' };
  };

  const factsFor = (parsed: CloudPath, method: string, publicFile: boolean): { isApi: boolean; isPage: boolean; isAssetUpload: boolean; isZipUpload?: boolean; previewHandoff?: boolean; isPublicFile?: boolean } => {
    // robots.txt, sitemap.xml, the icons, the og picture: readable from any site (spec §13.14)
    if (publicFile) return { isApi: false, isPage: false, isAssetUpload: false, isPublicFile: true };
    switch (parsed.kind) {
      case 'gateway': {
        const api = parsed.rest === '/api' || parsed.rest.startsWith('/api/');
        // (M7, zip) the .zip upload: its type must be exactly application/zip (spec §13.3, §13.15)
        return { isApi: api, isPage: !api, isAssetUpload: false, isZipUpload: isZipUploadPath(method, parsed.rest), previewHandoff: parsed.rest === PREVIEW_HANDOFF_REST };
      }
      case 'project': {
        const k = proxyPathProblem(parsed.rest) ? 'api' : classifyProjectPath(method, parsed.rest);
        const api = k === 'api' || k === 'asset' || k === 'asset-upload' || k === 'git' || k === 'blocked';
        return { isApi: api, isPage: k === 'page' || k === 'preview' || k === 'not-found', isAssetUpload: k === 'asset-upload' };
      }
      default:
        return { isApi: false, isPage: true, isAssetUpload: false };
    }
  };

  /** A public file (spec §13.14): GET / HEAD only; its own headers decide the X-Robots-Tag (none on the icons and pictures). */
  const sendPublicFile = (req: IncomingMessage, res: ServerResponse, f: PublicAnswer) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, `${req.method} is not supported here`, undefined, undefined, { allow: 'GET, HEAD' });
    res.removeHeader('x-robots-tag');
    res.writeHead(f.status, { ...f.headers, 'content-length': String(f.body.length) });
    res.end(isHead(req) ? undefined : f.body);
  };

  const handlePublic = async (req: IncomingMessage, res: ServerResponse, requestId: string, ip: string) => {
    const raw = req.url ?? '';
    const method = req.method ?? 'GET';
    if (!raw.startsWith('/')) return sendError(res, 400, 'bad request');
    const q = raw.indexOf('?');
    const rawPath = q < 0 ? raw : raw.slice(0, q);
    const query = q < 0 ? '' : raw.slice(q);
    const parsed = parseCloudPath(rawPath);
    const publicFile = publicFileFor(rawPath, publicFiles);
    const facts = factsFor(parsed, method, publicFile !== null);
    // (assistants, spec §13.19 Request checks) the addresses an assistant's servers call: exactly these paths, their own checks, no cookie
    if (assistants?.enabled && (await assistants.handle({ req, res, path: rawPath, query: query.slice(1), requestId, ip, pages: { error: (status, title, message, headers) => sendPage(res, errorPage(pageCtx, status, title, message, headers), isHead(req)) } }))) return;
    const refusal = checkPublicRequest({ method, headers: req.headers, publicOrigin: publicUrl, upgrade: false, ...facts });
    if (refusal) {
      if (refusal.audit) auditRefusal(await resolveWho(req).catch(() => null), ip, requestId, loggedPath(rawPath).slice(0, 200), refusal.audit);
      return answer(req, res, facts.isApi || isMutating(method), refusal.status, 'Not allowed', say(refusal.error), refusal.status === 405 ? { allow: 'GET, HEAD, POST, PUT, DELETE' } : {});
    }
    if (parsed.kind === 'bad-request') return answer(req, res, facts.isApi, 400, 'Bad request', parsed.reason);
    if (parsed.kind === 'redirect') return redirect(res, 301, parsed.location + query);
    // the public files, before the session is read: a crawler's request never touches the session store
    if (publicFile) return sendPublicFile(req, res, publicFile);
    // the landing page (spec §13.14), before the session is read too: the same page for everyone, signed in or not —
    // never a redirect (its "Sign in" takes a signed-in browser to the account: identity's /_/auth/login)
    if (parsed.kind === 'root') {
      if (method !== 'GET' && method !== 'HEAD') return sendError(res, 405, `${method} is not supported here`, undefined, undefined, { allow: 'GET, HEAD' });
      return sendPage(res, landingPage(pageCtx), isHead(req));
    }
    const who = await resolveWho(req);
    const ctx = { requestId, ip, who };
    switch (parsed.kind) {
      case 'not-found':
        return notFound(req, res, ip, who, false);
      case 'gateway':
        return handleGatewayScope(req, res, parsed.rest, ctx);
      case 'dashboard':
        if (method !== 'GET' && method !== 'HEAD') return sendError(res, 405, `${method} is not supported here`, undefined, undefined, { allow: 'GET, HEAD' });
        if (!who) return signedOut(req, res, false);
        if (!who.allowed) return sendPage(res, accessRemovedPage(pageCtx), isHead(req));
        if (normalizeLogin(who.user.login) !== parsed.login) return sendPage(res, notFoundPage(pageCtx), isHead(req));
        return sendDashboard(req, res);
      case 'project':
        return handleProject(req, res, { login: parsed.login, slug: parsed.slug, rest: parsed.rest, query }, ctx);
    }
  };

  const handleError = (res: ServerResponse, e: unknown) => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (e instanceof HttpError) return sendHttpError(res, e);
    if (e instanceof WorkspaceUnavailable) return unavailableJson(res, e);
    log(`gateway: internal error: ${(e as Error)?.stack ?? String(e)}`);
    sendError(res, 500, 'internal error');
  };

  handler = (req, res) => {
    if (closing) {
      res.setHeader('connection', 'close');
      sendError(res, 503, say('halugraph is restarting'), undefined, undefined, { 'retry-after': '2' });
      return;
    }
    const requestId = randomBytes(8).toString('hex');
    const ip = clientIpOf(req);
    const host = hostKind(req.headers.host);
    let work: Promise<void>;
    if (host.kind === 'public') {
      if (publicUrl.startsWith('https:')) res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
      // default deny (spec §13.14 Private answers): only the landing page, the icons and the pictures remove it
      res.setHeader('x-robots-tag', NOINDEX);
      work = handlePublic(req, res, requestId, ip);
    } else if (host.kind === 'preview') {
      work = handlePreviewRequest(req, res, host.id, ip, { service: preview, workspaces: deps.workspaces, rate: deps.rate, pool, upstreamHost: publicHost, limits: limits.proxy, log });
    } else if ((host.kind === 'site' || host.kind === 'publish-apex') && siteHost) {
      // no session, no X-Robots-Tag: a published site is public (siteHost.ts makes every header)
      work = siteHost.handle(req, res, host, ip);
    } else if (host.kind === 'www') {
      const raw = req.url ?? '/';
      redirect(res, 301, `${publicUrl}${raw.startsWith('/') ? raw : '/'}`);
      return;
    } else {
      res.writeHead(421, { 'content-type': 'text/plain; charset=utf-8', connection: 'close', 'content-length': '20', 'cache-control': 'no-store' });
      res.end('misdirected request\n');
      return;
    }
    work.catch((e) => handleError(res, e));
  };

  const clientIpOf = (req: IncomingMessage) => clientIpFn(req, listenerIsUnix);

  // ------------------------------------------------------------------ WebSocket upgrades
  const handleUpgradeRequest = async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const host = hostKind(req.headers.host);
    if (host.kind === 'other') return rejectUpgrade(socket, 421, { error: 'misdirected request' });
    if (host.kind !== 'public') return rejectUpgrade(socket, 404, { error: 'not found' });
    if (String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket' || req.method !== 'GET') return rejectUpgrade(socket, 400, { error: 'only WebSocket upgrades' });
    const raw = req.url ?? '';
    if (!raw.startsWith('/')) return rejectUpgrade(socket, 400, { error: 'bad request' });
    const q = raw.indexOf('?');
    const rawPath = q < 0 ? raw : raw.slice(0, q);
    const query = q < 0 ? '' : raw.slice(q);
    const parsed = parseCloudPath(rawPath);
    const ip = clientIpOf(req);
    const requestId = randomBytes(8).toString('hex');
    const refusal = checkPublicRequest({ method: 'GET', headers: req.headers, publicOrigin: publicUrl, upgrade: true, isApi: false, isPage: false, isAssetUpload: false });
    if (refusal) {
      if (refusal.audit) auditRefusal(await resolveWho(req).catch(() => null), ip, requestId, loggedPath(rawPath).slice(0, 200), refusal.audit);
      return rejectUpgrade(socket, refusal.status, { error: say(refusal.error) });
    }
    if (parsed.kind !== 'project') return rejectUpgrade(socket, 404, { error: 'not found' });
    const who = await resolveWho(req);
    if (!who) return rejectUpgrade(socket, 401, { error: 'signed out' });
    if (!who.allowed) return rejectUpgrade(socket, 403, { error: 'your access was removed' });
    if (normalizeLogin(who.user.login) !== parsed.login) return rejectUpgrade(socket, 404, { error: 'not found' });
    const project = findProject(who.user, parsed.slug);
    if (!project) return rejectUpgrade(socket, 404, { error: 'not found' });
    if (proxyPathProblem(parsed.rest) || /[^\x21-\x7e]/.test(query)) return rejectUpgrade(socket, 400, { error: 'bad request' });
    const kind = classifyProjectPath('GET', parsed.rest);
    if (kind !== 'ws' && kind !== 'terminal') return rejectUpgrade(socket, 404, { error: 'not found' });
    const sid = who.session.publicId;
    const rate = deps.rate.take('ws', sid);
    if (!rate.ok) return rejectUpgrade(socket, 429, { error: 'too many connections' }, { 'Retry-After': String(rate.retryAfterSec) });
    if ((wsCountBySession.get(sid) ?? 0) >= maxWsPerSession) return rejectUpgrade(socket, 429, { error: `at most ${maxWsPerSession} connections per session` });
    // from here until the socket is open (or refused), a logout / revocation / workspace stop marks it (closeWhere)
    const pending: PendingUpgrade = { userId: who.user.id, sessionId: sid, endedCode: null };
    pendingUpgrades.add(pending);
    try {
      await upgradeToWorkspace(req, socket, head, { who, project, parsed, query, kind, ip, requestId, pending });
    } finally {
      pendingUpgrades.delete(pending);
    }
  };

  /** The refusal for an upgrade whose socket must not open (`PendingUpgrade.endedCode`). */
  const refuseEnded = (socket: Duplex, code: number) =>
    code === WS_CLOSE_SIGNED_OUT
      ? rejectUpgrade(socket, 401, { error: 'signed out' })
      : code === WS_CLOSE_ACCESS_REMOVED
        ? rejectUpgrade(socket, 403, { error: 'your access was removed' })
        : rejectUpgrade(socket, 503, { error: 'your workspace is stopping' }, { 'Retry-After': '2' });

  const upgradeToWorkspace = async (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    u: { who: Who; project: ProjectRecord; parsed: CloudPath & { kind: 'project' }; query: string; kind: ProjectPathKind; ip: string; requestId: string; pending: PendingUpgrade },
  ) => {
    const { who, project, parsed, query, kind, ip, requestId, pending } = u;
    const sid = who.session.publicId;
    let target;
    try {
      target = await deps.workspaces.ensureProject(who.user, project);
    } catch (e) {
      if (e instanceof WorkspaceUnavailable) {
        const retry = e.retryAfterSec ?? (e.reason === 'starting' ? 2 : 15);
        return rejectUpgrade(socket, 503, { error: e.reason === 'starting' ? 'your workspace is starting' : e.message, code: e.reason }, { 'Retry-After': String(retry) });
      }
      throw e;
    }
    if (socket.destroyed || closing) return;
    if (pending.endedCode !== null) return refuseEnded(socket, pending.endedCode);
    // a terminal is audited by its id only (spec §13.10): opened before the workspace is contacted — a failed write
    // refuses it — and closed when the socket ends (a failed write goes to the journal)
    const actor = { id: who.user.id, login: who.user.login };
    const terminalTarget = kind === 'terminal' ? `${project.slug}/terminal/${auditableId(routeSegments(parsed.rest)[2] ?? '')}` : null;
    let terminalOpened = false;
    const terminalClosed = (result: 'ok' | 'failed', reason?: string) => {
      if (terminalTarget === null) return;
      deps.audit
        .write({ event: 'terminal-closed', actor, ip, requestId, target: terminalTarget, result, ...(reason ? { reason } : {}) })
        .catch((e: Error) => log(`gateway: the audit log could not be written (terminal-closed): ${e.message}`));
    };
    if (terminalTarget !== null) {
      try {
        await deps.audit.write({ event: 'terminal-opened', actor, ip, requestId, target: terminalTarget, result: 'ok' });
      } catch (e) {
        log(`gateway: the audit log could not be written (terminal-opened): ${(e as Error).message}`);
        return rejectUpgrade(socket, 503, { error: say('halugraph cannot record this right now — try again later') }, { 'Retry-After': '10' });
      }
      if (socket.destroyed || closing) {
        terminalClosed('failed', 'the browser went away');
        return;
      }
      if (pending.endedCode !== null) {
        terminalClosed('failed', 'the session ended');
        return refuseEnded(socket, pending.endedCode);
      }
    }
    // counted from here (the handshake holds a slot too)
    wsCountBySession.set(sid, (wsCountBySession.get(sid) ?? 0) + 1);
    const userId = who.user.id;
    let entry: WsEntry | null = null;
    const cookie = who.cookie;
    await proxyWebSocket({
      req,
      socket,
      head,
      host: target.host,
      port: target.port,
      path: `${target.pathPrefix}${parsed.rest}${query}`,
      headers: { ...forwardRequestHeaders(req.headers, { upgrade: true }), host: publicHost, [WORKSPACE_KEY_HEADER]: target.key },
      limits: limits.ws,
      onClientData: kind === 'terminal' ? () => noteActivity(userId) : undefined,
      recheck: async () => {
        const s = await deps.sessions.get(cookie);
        if (!s) return WS_CLOSE_SIGNED_OUT;
        const u = await deps.users.get(s.userId);
        if (!u || !deps.acl.decide({ id: u.id, login: u.login }).allowed) return WS_CLOSE_ACCESS_REMOVED;
        return null;
      },
      upstreamClosed: () => {
        const st = deps.workspaces.status(userId).status;
        return st === 'running' ? null : WS_CLOSE_WORKSPACE_STOPPING;
      },
      onOpen: (handle) => {
        terminalOpened = true;
        entry = { userId, sessionId: sid, handle };
        let set = wsByUser.get(userId);
        if (!set) {
          set = new Set();
          wsByUser.set(userId, set);
        }
        set.add(entry);
        deps.workspaces.noteWebSocket(userId, 1);
        if (closing) handle.close(1001, '');
        // ended during the workspace's handshake: open for a moment, closed at once with the reason
        else if (pending.endedCode !== null) handle.close(pending.endedCode, '');
      },
      onEnd: () => {
        terminalClosed(terminalOpened ? 'ok' : 'failed', terminalOpened ? undefined : 'the workspace refused it');
        const n = (wsCountBySession.get(sid) ?? 1) - 1;
        if (n <= 0) wsCountBySession.delete(sid);
        else wsCountBySession.set(sid, n);
        if (entry) {
          const set = wsByUser.get(userId);
          set?.delete(entry);
          if (set && set.size === 0) wsByUser.delete(userId);
          deps.workspaces.noteWebSocket(userId, -1);
        }
      },
      log,
    });
  };

  upgradeHandler = (req, socket, head) => {
    if (closing) return rejectUpgrade(socket, 503, { error: say('halugraph is restarting') });
    handleUpgradeRequest(req, socket, head).catch((e) => {
      log(`gateway: upgrade failed: ${(e as Error)?.message ?? String(e)}`);
      rejectUpgrade(socket, 500, { error: 'internal error' });
    });
  };

  // the site store's sweep: in the background, once now that the gateway listens, then every 60 s; (featured) a
  // version it deletes leaves the card cache, and what it changes (a re-attach re-keys a pin) reaches the view
  if (publishOn && deps.sites) {
    const store = deps.sites;
    const sweepStore: typeof store = Object.assign(Object.create(store) as typeof store, {
      sweep: async (profiles: readonly UserProfile[]) => {
        const events = await store.sweep(profiles);
        for (const d of events.deleted) deps.cards?.forget(d.version);
        if (events.deleted.length + events.orphaned.length + events.reattached.length + events.hostChanged.length + (events.repinned?.length ?? 0) > 0) deps.featured?.invalidate();
        return events;
      },
    });
    const sweeps = startSiteSweeps({ sites: sweepStore, listProfiles: () => deps.users.list(), audit: deps.audit, publishDomain: publishOn.domain, log, intervalMs: o.siteSweepIntervalMs });
    unsubscribers.push(() => sweeps.stop());
    // (featured, spec §13.16 What unpins a work) beside it, the featured sweep
    if (deps.featured) {
      const featuredSweeps = startFeaturedSweeps({ view: deps.featured, sites: store, audit: deps.audit, clock, log, intervalMs: o.featuredSweepIntervalMs, graceMs: o.featuredGraceMs });
      unsubscribers.push(() => featuredSweeps.stop());
    }
  }

  let closed: Promise<void> | null = null;
  const close = () => (closed ??= shutdown());
  const shutdown = async () => {
    closing = true;
    const began = performance.now();
    const grace = limits.shutdownGraceMs ?? 2_000;
    closeWhere(() => true, 1001);
    const listenerClosed = new Promise<void>((r) => server.close(() => r()));
    server.closeIdleConnections();
    await waitAtMost(listenerClosed, grace);
    server.closeAllConnections();
    for (const s of sockets) s.destroy();
    pool.close();
    for (const u of unsubscribers) u();
    stopRevocation?.();
    // what is left of the 2.9 s, for the closers side by side: the audit limiters (request-refused here, the login
    // lines in the audit closer) first wait for their lines in flight (≤ 2 s, round 6), so their last summaries reach
    // the audit log rather than the journal, and keep CLOSE_WRITE_MS to write them. Meanwhile the revocation work in
    // flight ends (the ACL's line at start, a sweep); then the audit log writes what it still holds (terminal-closed,
    // those summaries): within the budget, no line is written after close() returns
    const left = Math.max(100, 2_900 - (performance.now() - began));
    const wait = { waitMs: Math.min(REFUSAL_CLOSE_WAIT_MS, Math.max(0, left - CLOSE_WRITE_MS)) };
    const closers = Promise.allSettled([refusals.close(wait), ...built.closers.map((c) => Promise.resolve().then(() => c(wait))), stopRevocation?.idle()]);
    await waitAtMost(closers.then(() => auditIdle(deps.audit)), left);
  };

  return {
    url: publicUrl,
    port,
    config,
    deps,
    refusalStats: () => refusals.stats(),
    closeWebSockets: (userId, code) => closeWhere((e) => e.userId === userId, code),
    webSocketCount: (userId) => {
      if (userId !== undefined) return wsByUser.get(userId)?.size ?? 0;
      let n = 0;
      for (const s of wsByUser.values()) n += s.size;
      return n;
    },
    close,
  };
}

/** A terminal id as the audit log shows it (the path segment is the client's: anything else is not repeated). */
function auditableId(id: string): string {
  return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : '(invalid id)';
}

/** Wait for `p`, but at most `ms` (an unref'd timer: never keeps the process alive). */
function waitAtMost(p: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref();
    p.then(
      () => {
        clearTimeout(t);
        resolve();
      },
      () => {
        clearTimeout(t);
        resolve();
      },
    );
  });
}

function usage(): string {
  return [
    'usage: halugraph-cloud gateway [--config <cloud.yaml>] [--ui-dir <dir>] [--dashboard-dir <dir>] [--og-dir <dir>] [--downloads-dir <dir>]',
    '',
    'The cloud gateway (spec §13.1): login, dashboard, the UI files, routing and the proxy to the workspaces.',
    `  --config <file>        cloud.yaml (default ${DEFAULT_CONFIG_PATH})`,
    '  --ui-dir <dir>         the project UI build (default <app>/dist/ui)',
    '  --dashboard-dir <dir>  the dashboard build (default <app>/dist/dashboard)',
    '  --og-dir <dir>         the link-preview pictures editor.png / editor@2x.png (default <app>/og; none from the sources)',
    '  --downloads-dir <dir>  the desktop packages and their signed latest.json (default <app>/dist/downloads; none from the sources)',
    'Secrets come from $CREDENTIALS_DIRECTORY (systemd LoadCredential=), never from the configuration.',
  ].join('\n');
}

export interface RunGatewayIo {
  env?: NodeJS.ProcessEnv;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  /** Resolves when the process is asked to stop (default: SIGTERM / SIGINT). */
  stopSignal?: Promise<void>;
}

/** `halugraph-cloud gateway …` → the exit code. */
export async function runGateway(argv: string[], io: RunGatewayIo = {}): Promise<number> {
  const out = io.stdout ?? ((l: string) => console.log(l));
  const err = io.stderr ?? ((l: string) => console.error(l));
  const env = io.env ?? process.env;
  let configPath = DEFAULT_CONFIG_PATH;
  let uiDir: string | undefined;
  let dashboardDir: string | undefined;
  let ogDir: string | undefined;
  let downloadsDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith('--')) throw new CloudConfigError(`${a} needs a value`);
      return v;
    };
    try {
      if (a === '--help' || a === '-h') {
        out(usage());
        return 0;
      } else if (a === '--config') configPath = value();
      else if (a.startsWith('--config=')) configPath = a.slice('--config='.length);
      else if (a === '--ui-dir') uiDir = value();
      else if (a === '--dashboard-dir') dashboardDir = value();
      else if (a === '--og-dir') ogDir = value();
      else if (a === '--downloads-dir') downloadsDir = value();
      else {
        err(`halugraph-cloud gateway: unknown option ${JSON.stringify(a)}`);
        err(usage());
        return 2;
      }
    } catch (e) {
      err(`halugraph-cloud gateway: ${(e as Error).message}`);
      return 2;
    }
  }
  let handle: GatewayHandle;
  try {
    const config = await loadCloudConfig(configPath);
    const secrets = await loadGatewaySecrets(config, env);
    // the dev secrets never reach a child process
    delete env.HALUGRAPH_DEV_GITHUB_CLIENT_SECRET;
    delete env.HALUGRAPH_DEV_SESSION_KEY;
    handle = await startGateway({ config, secrets, uiDir, dashboardDir, ...(ogDir !== undefined ? { ogDir } : {}), ...(downloadsDir !== undefined ? { downloadsDir } : {}), env, log: out });
    const where = config.listen.kind === 'tcp' ? `${config.listen.host}:${handle.port}` : config.listen.kind === 'unix' ? `unix:${config.listen.path}` : 'the systemd socket';
    out(`halugraph-cloud gateway ${config.version} listening on ${where} — ${handle.url}`);
  } catch (e) {
    err(`halugraph-cloud gateway: ${(e as Error).message}`);
    return 1;
  }
  const stop =
    io.stopSignal ??
    new Promise<void>((resolve) => {
      process.once('SIGTERM', () => resolve());
      process.once('SIGINT', () => resolve());
    });
  await stop;
  out('halugraph-cloud gateway: stopping (workspaces keep running)');
  await handle.close();
  return 0;
}
