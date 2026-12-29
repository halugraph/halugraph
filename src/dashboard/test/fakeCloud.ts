/**
 * An in-memory gateway for the dashboard's jsdom tests: every `CloudApi` method is a `vi.fn` over a small model
 * (projects, sessions, repositories, operations, the admin overview and audit log). `failNext(method, error)`
 * makes the next call of a method reject. Operations finish after `opPolls` polls (read at every poll: raise it to
 * hold an operation running, lower it to let it end).
 *
 * New project from a template (spec §13.8): `state.me.projectTemplates` (`makeTemplates()`) are the offered ones; a
 * create with `template` answers like the gateway — an id that is not offered → 400 `unknown-template`, a second one
 * while one runs → 409 `busy` — and its operation steps through "Starting your workspace…" → "Downloading the template
 * “<title>”…" → done (the new project) or, when `state.templateOutcome` is set, failed with that error.
 *
 * Publishing (spec §13.13): `state.me.publish` (`makePublish()`, absent = publishing off: every publishing route 404s)
 * is the source of truth for the sites; each project's `site` follows it (rename and trash too, as the gateway does).
 * `publishSite` answers the synchronous refusals (`PUBLISH_PROBLEMS`' codes, `too-many-sites`, `busy`) and steps
 * through "Starting your workspace…" → "Finding the build…" → "Copying files: …" → done (`operation.site` names the
 * build: `latest` resolves to `state.latestBuild`) or, with `state.publishOutcome`, failed with that error.
 * `state.adminSites` (`makeAdminSites()`; null = 404) backs the admin routes: an unpublish quarantines the row, a block
 * takes the owner's rows offline and lists the block.
 *
 * *(featured, spec §13.16)* `makePublish` carries an `artist` (`makeArtist`); `setArtist` checks the shared rules (400
 * `bad-request` with the rule's sentence), stores the normalised values and, turning `noFeature` on, takes every site's
 * `featured` away. `makeAdminSites` holds a Featured works card (alice's my-synth the hero, bob's drum-kit waiting for
 * approval); `makeFeaturedScene` a fuller one (a hero, shown works, an `access` pin about to be unpinned, a waiting one,
 * an opted-out owner, an unpinned work). `adminPinSite` / `adminUnpinSite` follow the API's rules (a new pin takes the
 * live build; `approve` approves it — also the build a pin holds already: *(lead decision D1)* that renews `approvedAt` /
 * `approvedBy` and clears `profileChanged` —, `at` alone moves in any state and never approves; `build` must be the live build
 * → 409 `build-changed`; on a work not pinned, `approve` or `at` without `build` → 409 `pins-changed` (the page thought
 * it pinned); 409 `feature-opt-out`, `not-served`, `too-many-pins`, 404 `not-published`, 400 `bad-request`
 * for `at` out of range, 503 `featured-unavailable` while damaged); the admin's Unpublish and Block unpin.
 *
 * Project archives (spec §13.15): `downloadCheck` answers `state.zipCheck(slug)` (`makeZipCheck`), `download` a link
 * under `/_/api/downloads/`; `state.downloadOutcome` makes the mint refuse with that error. A create with `upload` is
 * an operation of `source: 'upload'`: "Starting your workspace…", then (next poll) `uploadUrl` and "Waiting for the
 * upload…" until `uploadZip` sends the file to that route (`state.uploadHook(onProgress)` runs first: report progress,
 * hold the PUT), then "Unpacking and checking <file>…" → done after `opPolls` polls with `state.uploadWarnings`, or
 * failed with `state.uploadOutcome`; a second slow create while one runs → 409 `busy`; `bytes` over
 * `maxZipUploadBytes` → 413.
 *
 * *(spec §13.3 Sign-up with a CD-Key)* `changePassword` checks and sets `state.passwords` of `state.me.user.login` (a wrong
 * one: 403) and leaves only this browser's session; `state.cdKeys` (`makeCdKeys()`; null = 404, the default) backs `adminCdKeys`.
 *
 * *(assistants, spec §13.19)* `state.assistants` (`makeAssistants()`; null = 404, the default; `me.assistants` says so) backs the list and
 * Disconnect; ending a session takes the assistants it approved with it. `state.assistantRequest` (`makeAssistantRequest()`; null = gone)
 * is the consent page's: used once; a request that is not `fresh` needs the password of `state.passwords`.
 */
import type {
  AdminCdKeysResponse,
  AdminFeatured,
  AdminFeaturedPin,
  AdminOverviewResponse,
  AdminSiteRow,
  AdminSitesResponse,
  AuditEntry,
  CloudArtist,
  CloudAssistant,
  CloudAssistantRequest,
  CloudAssistantsResponse,
  CloudMeResponse,
  CloudOperation,
  CloudProject,
  CloudProjectTemplate,
  CloudPublishInfo,
  CloudSessionInfo,
  CloudSite,
  CloudZipCheckResponse,
  GithubReposResponse,
  PublishProblemCode,
} from '../../shared/cloudApi';
import { ZIP_DOWNLOAD_LIMITS } from '../../shared/zipRules';
import { routeRequest } from '../api';
import { PUBLISH_PROBLEM_TEXT } from '../../shared/cloudApi';
import type { Mock } from 'vitest';
import type { CloudUsage } from '../../shared/types';
import { publishLoginProblem, usageLevel } from '../../shared/cloudNames';
import { FEATURED_REFUSAL_TEXT, artistNameProblem, homepageProblem, normalizeArtistName, normalizeHomepage } from '../../shared/featured';
import { CloudApiError, type CloudApi } from '../api';
import type { DashEnv } from '../env';

const GB = 1024 ** 3;
const MB = 1024 ** 2;

export function makeUsage(ratio: number, quotaGb = 50): CloudUsage {
  return { usedBytes: Math.round(ratio * quotaGb * GB), quotaBytes: quotaGb * GB, ratio, level: usageLevel(ratio), measuredAt: '2026-10-01T11:59:00Z' };
}

export function makeProject(slug: string, extra: Partial<CloudProject> = {}): CloudProject {
  return {
    id: `id-${slug}`,
    slug,
    name: slug,
    createdAt: '2026-09-01T10:00:00Z',
    url: `https://halugraph.com/alice/${slug}/`,
    previewBaseUrl: `https://${'abcdefghijklmnop'}.halugraph-preview.com/preview/`,
    running: false,
    sizeBytes: 120 * 1024 ** 2,
    compilesBytes: 30 * 1024 ** 2,
    ...extra,
  };
}

export function makeMe(extra: Partial<CloudMeResponse> = {}): CloudMeResponse {
  return {
    user: {
      id: 1001,
      login: 'alice',
      name: 'Alice',
      role: 'user',
      limits: {
        quotaBytes: 50 * GB,
        cpus: 4,
        memoryBytes: 6 * GB,
        pids: 2048,
        maxProjects: 20,
        maxRunningProjects: 4,
        maxAttachmentBytes: 50 * 1024 ** 2,
        maxZipUploadBytes: 95 * MB,
        downloadBytesPerDay: 10_000_000_000,
      },
    },
    workspace: { status: 'running', since: '2026-10-01T11:00:00Z', version: '0.1.0' },
    usage: makeUsage(0.25),
    projects: [makeProject('my-synth', { running: true, target: { owner: 'alice', repo: 'my-synth', htmlUrl: 'https://github.com/alice/my-synth' } }), makeProject('ideas')],
    trashBytes: 200 * 1024 ** 2,
    githubAuthorized: true,
    githubInstallUrl: 'https://github.com/apps/halugraph/installations/new',
    notices: [],
    ...extra,
  };
}

/** Two templates as `GET /_/api/me` lists them (the gateway never sends their URLs). */
export function makeTemplates(): CloudProjectTemplate[] {
  return [
    { id: 'haluworld', title: 'haluworld', description: 'Hello, world: a small halugraph project to start from.' },
    { id: 'synth-starter', title: 'Synth starter', description: 'One oscillator, one filter, one output — play it in the preview.' },
  ];
}

/** The gateway's texts of a failed template create (design §3), for `state.templateOutcome`. */
export const TEMPLATE_UNAVAILABLE = {
  code: 'template-unavailable',
  message: 'the template “haluworld” could not be downloaded',
  hint: 'Try again in a minute. If it keeps failing, tell the administrator — its repository may have moved or become private.',
} as const;

export function makeSessions(): CloudSessionInfo[] {
  return [
    { id: 's-this', createdAt: '2026-10-01T09:00:00Z', lastUsedAt: '2026-10-01T11:59:30Z', expiresAt: '2026-10-04T11:59:30Z', ip: '203.0.113.7', country: 'GR', userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0', current: true },
    { id: 's-phone', createdAt: '2026-09-28T09:00:00Z', lastUsedAt: '2026-09-30T20:00:00Z', expiresAt: '2026-10-03T20:00:00Z', ip: '198.51.100.4', country: 'DE', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604.1', current: false },
  ];
}

/** Claude, connected an hour ago from the phone's session; ChatGPT, three weeks ago from this browser, looking only. */
export function makeAssistants(extra: Partial<CloudAssistantsResponse> = {}): CloudAssistantsResponse {
  const assistants: CloudAssistant[] = [
    { id: 'c-claude', client: 'claude', name: 'Claude', scopes: ['projects:read', 'projects:work'], connectedAt: '2026-10-01T11:00:00Z', lastUsedAt: '2026-10-01T11:58:00Z', browser: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) CriOS/140.0 Safari/604.1', expiresAt: '2026-10-31T11:58:00Z', approvedBy: 's-phone' },
    { id: 'c-chatgpt', client: 'chatgpt', name: 'ChatGPT', scopes: ['projects:read'], connectedAt: '2026-09-10T11:00:00Z', lastUsedAt: null, expiresAt: '2026-10-10T11:00:00Z', approvedBy: 's-this' },
  ];
  return { address: 'https://halugraph.com/_/mcp', assistants, max: 5, clients: ['claude', 'chatgpt'], ...extra };
}

export function makeAssistantRequest(extra: Partial<CloudAssistantRequest> = {}): CloudAssistantRequest {
  return { id: 'req-1', client: 'claude', name: 'Claude', returnHost: 'claude.ai', login: 'alice', scopes: ['projects:read', 'projects:work'], expiresAt: '2026-10-01T12:10:00Z', fresh: true, freshBy: 'password', ...extra };
}

export function makeRepos(): GithubReposResponse['repos'] {
  return [
    { id: 501, installationId: 77, owner: 'alice', repo: 'my-synth', private: true, htmlUrl: 'https://github.com/alice/my-synth' },
    { id: 502, installationId: 77, owner: 'alice', repo: 'Drum_Machine', private: false, htmlUrl: 'https://github.com/alice/Drum_Machine' },
  ];
}

export function makeOverview(): AdminOverviewResponse {
  return {
    users: [
      { id: 1001, login: 'alice', role: 'admin', inAcl: true, workspace: { status: 'running', since: '2026-10-01T11:00:00Z', version: '0.1.0' }, usage: makeUsage(0.25), projects: 2, lastLoginAt: '2026-10-01T09:00:00Z' },
      { id: 1002, login: 'bob', role: 'user', inAcl: true, workspace: { status: 'stopped', since: '2026-09-30T11:00:00Z', reason: 'idle' }, usage: makeUsage(0.9), projects: 7, lastLoginAt: '2026-09-29T09:00:00Z' },
      { id: 1003, login: 'carol', role: 'user', inAcl: false, workspace: { status: 'stopped', since: '2026-09-20T11:00:00Z', reason: 'acl' }, usage: null, projects: 0 },
    ],
    acl: { ok: true, path: '/etc/halugraph/acl.yaml', loadedAt: '2026-10-01T08:00:00Z', sha256: 'ab'.repeat(32), users: 2 },
    host: { diskFreeBytes: 820 * GB, memAvailableBytes: 18 * GB, loadAvg: [1.25, 0.8, 0.5], runningWorkspaces: 1, allocatedBytes: 100 * GB, budgetBytes: 600 * GB },
  };
}

export function makeAudit(n: number): AuditEntry[] {
  const out: AuditEntry[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      ts: new Date(Date.parse('2026-10-01T12:00:00Z') - i * 60_000).toISOString(),
      event: i % 2 === 0 ? 'login.succeeded' : 'workspace.started',
      actor: { id: 1001, login: 'alice' },
      ip: '203.0.113.7',
      target: i % 2 === 0 ? undefined : 'alice',
      result: 'ok',
      prev: 'f'.repeat(64),
    });
  }
  return out;
}

// ------------------------------------------------------------------------------------------- publishing (§13.13)

export const PUBLISH_DOMAIN = 'halugraph.cc';

/** A published site of alice's (served, not the default). */
export function makeSite(slug: string, extra: Partial<CloudSite> = {}): CloudSite {
  return {
    projectId: `id-${slug}`,
    slug,
    url: `https://alice.${PUBLISH_DOMAIN}/${slug}/`,
    compile: '20261001-101500',
    publishedAt: '2026-10-01T11:00:00Z',
    bytes: 12.4 * MB,
    files: 84,
    isDefault: false,
    ...extra,
  };
}

/** *(featured, spec §13.16)* The Featured page of the fake's publish domain. */
export const FEATURED_URL = `https://${PUBLISH_DOMAIN}/`;

/** *(featured)* alice's artist profile as `me.publish.artist` carries it (no artist name: her GitHub name is shown). */
export function makeArtist(extra: Partial<CloudArtist> = {}): CloudArtist {
  return { shownName: 'Alice', noFeature: false, ...extra };
}

/** alice's publishing info with these sites (`usedBytes` and the default follow them), *(featured)* with her artist. */
export function makePublish(sites: CloudSite[] = [], extra: Partial<CloudPublishInfo> = {}): CloudPublishInfo {
  const def = sites.find((x) => x.isDefault);
  return {
    domain: PUBLISH_DOMAIN,
    siteUrl: `https://alice.${PUBLISH_DOMAIN}/`,
    maxSites: 10,
    maxSiteBytes: 100 * MB,
    maxSiteFiles: 5000,
    usedBytes: sites.reduce((n, x) => n + x.bytes, 0),
    ...(def ? { defaultProjectId: def.projectId, defaultTopNames: ['assets', 'index.html', 'ideas'] } : {}),
    sites,
    artist: makeArtist(),
    ...extra,
  };
}

/** The problem codes of spec §13.13 "Who may publish", with the texts the gateway sends (the login one for `al_ice`). */
export const PUBLISH_PROBLEMS: Readonly<Record<PublishProblemCode, { code: PublishProblemCode; text: string }>> = {
  login: { code: 'login', text: publishLoginProblem('al_ice', PUBLISH_DOMAIN)! },
  'not-allowed': { code: 'not-allowed', text: PUBLISH_PROBLEM_TEXT['not-allowed'] },
  blocked: { code: 'blocked', text: PUBLISH_PROBLEM_TEXT.blocked },
};

/**
 * alice with publishing on: my-synth published and the default; `ideas` not published; an orphan `old-demo` (its
 * project is gone, not served). `problem`: that code's text, and every site not served for it (no `siteUrl` for `login`).
 */
export function makePublishedMe(o: { problem?: PublishProblemCode; extra?: Partial<CloudMeResponse> } = {}): CloudMeResponse {
  const sites = [
    makeSite('my-synth', { isDefault: true, compile: '20261001-101500', skipped: 2, shadowed: ['ideas'] }),
    makeSite('old-demo', { projectId: 'id-gone', url: undefined, notServed: 'project-gone', compile: '20260920-080000', publishedAt: '2026-09-20T08:05:00Z', bytes: 3 * MB, files: 12 }),
  ];
  for (const x of sites) {
    if (!o.problem || x.notServed === 'project-gone') continue;
    delete x.url;
    x.notServed = o.problem;
  }
  const publish = makePublish(sites, o.problem ? { problem: PUBLISH_PROBLEMS[o.problem], ...(o.problem === 'login' ? { siteUrl: undefined } : {}) } : {});
  const me = makeMe(o.extra);
  me.publish = publish;
  syncProjectSites(me);
  return me;
}

/** Each project's `site` from `me.publish.sites` (by project id; the slug and address follow the project). */
export function syncProjectSites(me: CloudMeResponse): void {
  const pub = me.publish;
  for (const p of me.projects) {
    const site = pub?.sites.find((x) => x.projectId === p.id);
    if (!site) {
      delete p.site;
      continue;
    }
    site.slug = p.slug;
    if (site.url !== undefined && pub?.siteUrl) site.url = `${pub.siteUrl}${p.slug}/`;
    p.site = JSON.parse(JSON.stringify(site)) as CloudSite;
  }
}

/**
 * The admin page's Published sites: served (one a host change), an orphan, a quarantined snapshot, a blocked owner;
 * *(featured)* the Featured works card: alice's my-synth the hero, bob's drum-kit pinned but republished since (waiting).
 */
export function makeAdminSites(): AdminSitesResponse {
  const all: AdminSitesResponse = {
    sites: [
      { userId: 1001, login: 'alice', projectId: 'id-my-synth', slug: 'my-synth', url: `https://alice.${PUBLISH_DOMAIN}/my-synth/`, compile: '20261001-101500', publishedAt: '2026-10-01T11:00:00Z', bytes: 12.4 * MB, files: 84, isDefault: true, state: 'served', artist: 'Alice', title: 'My synth', hasPicture: true },
      { userId: 1002, login: 'bob', projectId: 'b0b000000001', slug: 'drum-kit', url: `https://bob.${PUBLISH_DOMAIN}/drum-kit/`, compile: '20260930-090000', publishedAt: '2026-09-30T09:10:00Z', bytes: 48 * MB, files: 310, isDefault: false, state: 'served', previousLogin: 'bobby', artist: 'Bob Builder', title: 'Drum kit' },
      { userId: 1002, login: 'bob', projectId: 'b0b000000002', slug: 'old-demo', compile: '20260901-090000', publishedAt: '2026-09-01T09:10:00Z', bytes: 2 * MB, files: 9, isDefault: false, state: 'project-gone' },
      { userId: 1003, login: 'carol', projectId: 'ca7000000001', slug: 'free-prizes', compile: '20260929-120000', publishedAt: '2026-09-29T12:05:00Z', bytes: 1 * MB, files: 3, isDefault: true, state: 'quarantined', quarantinedUntil: '2026-10-31T12:00:00Z' },
      { userId: 1004, login: 'dave', projectId: 'da7e00000001', slug: 'landing', compile: '20260925-100000', publishedAt: '2026-09-25T10:05:00Z', bytes: 5 * MB, files: 20, isDefault: false, state: 'blocked' },
    ],
    blocks: [{ userId: 1004, login: 'dave', by: 'alice', at: '2026-09-30T10:00:00Z', reason: 'phishing reports' }],
    totalBytes: 67.4 * MB,
    quarantinedBytes: 1 * MB,
    diskFreeBytes: 812 * GB,
    diskFreeInodes: 48_000_000,
    storage: 'ok',
  };
  const [synth, drums] = all.sites;
  all.featured = makeFeatured([
    makePin(synth, { approvedAt: '2026-10-01T11:30:00Z', approvedBy: 'alice' }),
    makePin(drums, { state: 'changed', approvedCompile: '20260929-180000', approvedAt: '2026-09-29T19:00:00Z', approvedBy: 'alice' }),
  ]);
  syncFeatured(all);
  return all;
}

/** *(featured)* A pin of `row` (its live build approved, shown; `extra` changes that), positioned by `syncFeatured`. */
export function makePin(row: AdminSiteRow, extra: Partial<AdminFeaturedPin> = {}): AdminFeaturedPin {
  return {
    position: 0,
    userId: row.userId,
    login: row.login,
    projectId: row.projectId,
    slug: row.slug,
    ...(row.url ? { url: row.url } : {}),
    artist: row.artist ?? row.login,
    title: row.title ?? row.slug,
    hasPicture: row.hasPicture === true,
    bytes: row.bytes,
    compile: row.compile,
    publishedAt: row.publishedAt,
    approvedCompile: row.compile,
    pinnedAt: '2026-09-30T12:00:00Z',
    pinnedBy: 'alice',
    state: 'shown',
    ...extra,
  };
}

/** *(featured)* The Featured works card around these pins (positions, places and counts follow `syncFeatured`). */
export function makeFeatured(pins: AdminFeaturedPin[], extra: Partial<AdminFeatured> = {}): AdminFeatured {
  return { url: FEATURED_URL, max: 50, live: false, storage: 'ok', waiting: 0, pins, ...extra };
}

/**
 * *(featured)* Positions 1…n in file order, places 1… for the shown pins (at most `max`), the waiting count, `live`,
 * and each site row's `featured` (its pin's position).
 */
export function syncFeatured(all: AdminSitesResponse): void {
  const f = all.featured;
  for (const r of all.sites) delete r.featured;
  if (!f) return;
  let place = 0;
  f.pins.forEach((pin, i) => {
    pin.position = i + 1;
    delete pin.place;
    if (pin.state === 'shown' && place < f.max) pin.place = ++place;
    const row = all.sites.find((r) => r.userId === pin.userId && r.projectId === pin.projectId && r.state !== 'quarantined');
    if (row) row.featured = pin.position;
  });
  f.waiting = f.pins.filter((x) => x.state === 'changed').length;
  f.live = f.storage === 'ok' && place > 0;
}

/**
 * *(featured)* A fuller Featured works card for the card's own tests: alice's hero (30 MiB, scripts from a CDN, a
 * homepage), bob's text card, carol's work whose owner lost access (unpinned at 12:06 unless that changes), dave's
 * republished work waiting for approval, erin's (profile changed since approved), frank's; unpinned: gina's work and
 * hank's (hank opted out).
 */
export function makeFeaturedScene(): AdminSitesResponse {
  const row = (userId: number, login: string, slug: string, extra: Partial<AdminSiteRow> = {}): AdminSiteRow => ({
    userId,
    login,
    projectId: `${userId.toString(16).padStart(4, '0')}00000${slug.length.toString(16).padStart(3, '0')}`,
    slug,
    url: `https://${login}.${PUBLISH_DOMAIN}/${slug}/`,
    compile: '20261001-101500',
    publishedAt: '2026-10-01T11:00:00Z',
    bytes: 4 * MB,
    files: 20,
    isDefault: false,
    state: 'served',
    ...extra,
  });
  const sites = [
    row(1001, 'alice', 'neon-synth', { title: 'Neon synth ✨', artist: 'Alice Moreau', hasPicture: true, bytes: 30 * MB }),
    row(1002, 'bob', 'drum-kit', { title: 'Drum kit', artist: 'bob' }),
    row(1003, 'carol', 'granular', { title: 'Granular clouds', artist: 'Carol', hasPicture: true, state: 'access', url: undefined }),
    row(1004, 'dave', 'landing', { title: 'Landing lights', artist: 'Dave', hasPicture: true, compile: '20261001-090000' }),
    row(1005, 'erin', 'tiles', { title: 'Tiles', artist: 'Erin', hasPicture: true }),
    row(1006, 'frank', 'noise', { title: 'Noise garden', artist: 'Frank', hasPicture: true }),
    row(1007, 'gina', 'bloom', { title: 'Bloom', artist: 'Gina Park', hasPicture: true }),
    row(1008, 'hank', 'quiet', { title: 'Quiet room', artist: 'Hank', noFeature: true }),
  ];
  for (const r of sites) if (r.url === undefined) delete r.url;
  const [alice, bob, carol, dave, erin, frank] = sites;
  const all: AdminSitesResponse = {
    sites,
    blocks: [],
    totalBytes: sites.reduce((n, r) => n + r.bytes, 0),
    quarantinedBytes: 0,
    diskFreeBytes: 812 * GB,
    diskFreeInodes: 48_000_000,
    storage: 'ok',
    featured: makeFeatured([
      makePin(alice, { homepage: 'https://alice.example/works', scriptHosts: ['cdn.jsdelivr.net'], approvedAt: '2026-10-01T11:30:00Z', approvedBy: 'alice' }),
      makePin(bob, { description: 'Eight pads and a sequencer.' }),
      makePin(carol, { state: 'access', unpinAt: '2026-10-01T12:06:00Z', bytes: undefined, compile: undefined, publishedAt: undefined }),
      makePin(dave, { state: 'changed', approvedCompile: '20260925-100000', approvedAt: '2026-09-25T11:00:00Z', approvedBy: 'alice' }),
      makePin(erin, { profileChanged: true, approvedAt: '2026-09-30T12:00:00Z', approvedBy: 'alice' }),
      makePin(frank),
    ]),
  };
  for (const pin of all.featured!.pins) for (const k of Object.keys(pin) as (keyof AdminFeaturedPin)[]) if (pin[k] === undefined) delete pin[k];
  syncFeatured(all);
  return all;
}

/**
 * *(spec §13.3 Sign-up with a CD-Key)* Two batches: friends-1 (4 keys: used by bob and by newcomer, who has not signed in; one
 * revoked) and an expired test-1.
 */
export function makeCdKeys(extra: Partial<AdminCdKeysResponse> = {}): AdminCdKeysResponse {
  return {
    open: true,
    batches: [
      {
        id: 'friends-1',
        note: 'friends',
        createdAt: '2026-09-20T10:00:00.000Z',
        keys: [
          { n: 1, state: 'used', login: 'bob', userId: 1002, usedAt: '2026-09-29T09:00:00.000Z' },
          { n: 2, state: 'used', login: 'newcomer', usedAt: '2026-10-01T11:00:00.000Z' },
          { n: 3, state: 'revoked' },
          { n: 4, state: 'unused' },
        ],
      },
      { id: 'test-1', note: 'test', createdAt: '2026-09-01T10:00:00.000Z', expiresAt: '2026-09-30T23:59:59.999Z', keys: [{ n: 1, state: 'expired' }] },
    ],
    ...extra,
  };
}

/** *(M7, zip)* What a download of `slug` would hold: files and history, nothing left out. */
export function makeZipCheck(slug: string, extra: Partial<CloudZipCheckResponse> = {}): CloudZipCheckResponse {
  return { file: `${slug}-20261002-1200.zip`, tree: { entries: 143, bytes: 12_300_000 }, history: { entries: 2274, bytes: 35_700_000 }, limits: { ...ZIP_DOWNLOAD_LIMITS }, ...extra };
}

type Methods = keyof CloudApi;

export interface FakeCloud {
  api: { [K in Methods]: Mock<CloudApi[K]> };
  state: {
    me: CloudMeResponse;
    sessions: CloudSessionInfo[];
    repos: GithubReposResponse['repos'];
    overview: AdminOverviewResponse;
    audit: AuditEntry[];
    auditPageSize: number;
    /** *(auth: password)* login → password of `passwordSignIn`. */
    passwords: Record<string, string>;
    /** Set: the next template creates fail with this error (the gateway's message / hint); null: they succeed. */
    templateOutcome: { code: string; message: string; hint?: string } | null;
    /** *(§13.13)* Set: publishes fail with this error; null: they succeed. */
    publishOutcome: { code: string; message: string; hint?: string } | null;
    /** The build `latest` resolves to. */
    latestBuild: string;
    /** The admin page's Published sites; null: publishing is off (the routes 404). */
    adminSites: AdminSitesResponse | null;
    /** *(spec §13.3)* The admin page's CD-Keys; null: no `signup:` (the route 404s). */
    cdKeys: AdminCdKeysResponse | null;
    /** *(assistants)* null: no `assistants:` (the routes 404). */
    assistants: CloudAssistantsResponse | null;
    /** *(assistants)* The consent page's request; null: gone. */
    assistantRequest: CloudAssistantRequest | null;
    /** *(M7, zip)* The download check of a project. */
    zipCheck: (slug: string) => CloudZipCheckResponse;
    /** *(M7, zip)* Set: the mint refuses with this error. */
    downloadOutcome: CloudApiError | null;
    /** *(M7, zip)* Set: uploads fail with this error once unpacked; null: they succeed. */
    uploadOutcome: { code: string; message: string; hint?: string } | null;
    /** *(M7, zip)* The warnings a successful upload ends with. */
    uploadWarnings: string[];
    /** *(M7, zip)* Runs inside `uploadZip` before it answers: report progress, hold the PUT. */
    uploadHook: ((onProgress: (loaded: number, total: number) => void) => Promise<void>) | null;
  };
  failNext(method: Methods, error: Error): void;
  /** Polls before an operation is done. */
  opPolls: number;
}

let previewCounter = 0;

export function makeFakeCloud(init: { me?: CloudMeResponse; sessions?: CloudSessionInfo[]; repos?: GithubReposResponse['repos'] } = {}): FakeCloud {
  const state: FakeCloud['state'] = {
    me: init.me ?? makeMe(),
    sessions: init.sessions ?? makeSessions(),
    repos: init.repos ?? makeRepos(),
    overview: makeOverview(),
    audit: makeAudit(7),
    auditPageSize: 3,
    passwords: { alice: 'alice-demo', bob: 'bob-demo' },
    templateOutcome: null,
    publishOutcome: null,
    latestBuild: '20261002-093000',
    adminSites: makeAdminSites(),
    cdKeys: null,
    assistants: null,
    assistantRequest: null,
    zipCheck: (slug) => makeZipCheck(slug),
    downloadOutcome: null,
    uploadOutcome: null,
    uploadWarnings: [],
    uploadHook: null,
  };
  const failures = new Map<Methods, Error>();
  /** *(M7, zip)* Creates from a `.zip`, by operation id: whether the file arrived, polls since. */
  const uploads = new Map<string, { slug: string; name?: string; file: string; polls: number; sent: boolean; after: number; end: CloudOperation | null }>();
  const ops = new Map<string, { op: CloudOperation; polls: number; finish: () => CloudOperation; progress?: (polls: number) => string }>();
  let opCounter = 0;
  /** The running create from a template (the gateway allows one per user, spec §13.8). */
  let templateRunning: string | null = null;
  /** The project id of the running publish (one per user, spec §13.13 Concurrency). */
  let publishRunning: string | null = null;
  const assistantsInfo = () => {
    if (!state.assistants) throw new CloudApiError(404, 'not found');
    return state.assistants;
  };
  const requestOf = (id: string) => {
    if (state.assistantRequest?.id !== id) throw new CloudApiError(404, 'This request has ended', 'Start again in your assistant.', 'assistant-request-gone');
    return state.assistantRequest;
  };
  const publishInfo = () => {
    if (!state.me.publish) throw new CloudApiError(404, 'not found');
    return state.me.publish;
  };
  const removeSite = (pub: CloudPublishInfo, projectId: string) => {
    const site = pub.sites.find((x) => x.projectId === projectId);
    if (!site) return null;
    pub.sites = pub.sites.filter((x) => x !== site);
    pub.usedBytes = pub.sites.reduce((n, x) => n + x.bytes, 0);
    if (pub.defaultProjectId === projectId) {
      delete pub.defaultProjectId;
      delete pub.defaultTopNames;
    }
    syncProjectSites(state.me);
    return site;
  };
  const setDefault = (pub: CloudPublishInfo, projectId: string | null) => {
    for (const x of pub.sites) x.isDefault = x.projectId === projectId;
    if (projectId === null) {
      delete pub.defaultProjectId;
      delete pub.defaultTopNames;
    } else {
      pub.defaultProjectId = projectId;
      pub.defaultTopNames = ['assets', 'index.html'];
    }
    syncProjectSites(state.me);
  };
  const adminSites = () => {
    if (!state.adminSites) throw new CloudApiError(404, 'not found');
    return state.adminSites;
  };
  const fake = { opPolls: 1 } as FakeCloud;
  const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  const findProject = (slug: string) => {
    const p = state.me.projects.find((x) => x.slug === slug);
    if (!p) throw new CloudApiError(404, `no project ${slug}`);
    return p;
  };
  const startOp = (
    kind: CloudOperation['kind'],
    finish: () => Partial<CloudOperation>,
    o: { progress?: (polls: number) => string; extra?: Partial<CloudOperation> } = {},
  ): CloudOperation => {
    const op: CloudOperation = { id: `op${++opCounter}`, kind, state: 'running', startedAt: '2026-10-01T12:00:00Z', progress: o.progress?.(0) ?? 'Starting…', ...o.extra };
    ops.set(op.id, { op, polls: 0, progress: o.progress, finish: () => ({ ...op, state: 'done', endedAt: '2026-10-01T12:00:05Z', progress: undefined, ...finish() }) });
    return clone(op);
  };

  /** *(M7, zip)* The upload operation's next state (`operation` polls and the `PUT`). */
  const uploadStep = (id: string): CloudOperation => {
    const u = uploads.get(id)!;
    const base = ops.get(id)!.op;
    if (u.end) return clone(u.end);
    if (!u.sent) {
      u.polls++;
      if (u.polls < 1) return clone({ ...base, progress: 'Starting your workspace…' });
      return clone({ ...base, progress: 'Waiting for the upload…', uploadUrl: routeRequest('uploadZip', { id }).path });
    }
    u.after++;
    if (u.after < fake.opPolls) return clone({ ...base, progress: `Unpacking and checking ${u.file}…` });
    templateRunning = null;
    if (state.uploadOutcome) u.end = { ...base, state: 'failed', endedAt: '2026-10-01T12:00:05Z', progress: undefined, error: { ...state.uploadOutcome } };
    else {
      const project = makeProject(u.slug, { name: u.name ?? u.slug, running: false });
      state.me.projects.push(project);
      u.end = { ...base, state: 'done', endedAt: '2026-10-01T12:00:05Z', progress: undefined, project, ...(state.uploadWarnings.length ? { warnings: [...state.uploadWarnings] } : {}) };
    }
    return clone(u.end);
  };

  const impl: CloudApi = {
    passwordSignIn: async (r) => {
      const login = r.login.toLowerCase();
      if (Object.hasOwn(state.passwords, login) && state.passwords[login] === r.password) return { redirect: r.return ?? `/${login}/` };
      throw new CloudApiError(401, 'Wrong login or password', undefined, 'cloud-password-wrong');
    },
    signUp: async (r) => {
      if (Object.hasOwn(state.passwords, r.login)) throw new CloudApiError(409, 'That login name is not available. Try another one.', undefined, 'cloud-login-taken', undefined, false, 'login');
      state.passwords[r.login] = r.password;
      return { redirect: r.return ?? `/${r.login}/` };
    },
    me: async () => clone(state.me),
    logout: async () => {},
    sessions: async () => ({ sessions: clone(state.sessions) }),
    endSession: async (id) => {
      state.sessions = state.sessions.filter((s) => s.id !== id);
      if (state.assistants) state.assistants.assistants = state.assistants.assistants.filter((a) => a.approvedBy !== id);
    },
    endAllSessions: async () => {
      state.sessions = [];
    },
    createProject: async (r) => {
      if (r.upload !== undefined && r.upload !== null) {
        if (r.template !== undefined && r.template !== null) throw new CloudApiError(400, 'choose a template or a .zip, not both');
        const max = state.me.user.limits.maxZipUploadBytes ?? 95 * MB;
        if (r.upload.bytes > max) throw new CloudApiError(413, `the file is too large`, undefined, 'zip-too-large');
        if (state.me.projects.some((p) => p.slug === r.slug)) throw new CloudApiError(409, `a project named ${r.slug} exists`);
        if (templateRunning !== null) throw new CloudApiError(409, 'another new project from a template or a .zip is still being made — wait for it to finish', undefined, 'busy');
        templateRunning = r.slug;
        const op = startOp('create', () => ({}), { progress: () => 'Starting your workspace…', extra: { source: 'upload' } });
        uploads.set(op.id, { slug: r.slug, name: r.name, file: r.upload.file, polls: -1, sent: false, after: 0, end: null });
        return op;
      }
      if (r.template !== undefined && r.template !== null) {
        const t = (state.me.projectTemplates ?? []).find((x) => x.id === r.template);
        if (!t) throw new CloudApiError(400, 'that template is not offered here', 'Reload the page and choose another one.', 'unknown-template');
      }
      if (state.me.projects.some((p) => p.slug === r.slug)) throw new CloudApiError(409, `a project named ${r.slug} exists`);
      if (r.template !== undefined && r.template !== null) {
        const t = (state.me.projectTemplates ?? []).find((x) => x.id === r.template)!;
        if (templateRunning !== null) throw new CloudApiError(409, 'another new project from a template is still being made — wait for it to finish', undefined, 'busy');
        templateRunning = r.slug;
        return startOp(
          'create',
          () => {
            templateRunning = null;
            const outcome = state.templateOutcome;
            if (outcome) return { state: 'failed', error: { ...outcome } };
            const project = makeProject(r.slug, { name: r.name ?? r.slug, running: false });
            state.me.projects.push(project);
            return { project };
          },
          { progress: (polls) => (polls < 1 ? 'Starting your workspace…' : `Downloading the template “${t.title}”…`), extra: { template: t.id } },
        );
      }
      return startOp(r.fromRepoId !== undefined ? 'import' : 'create', () => {
        const repo = state.repos.find((x) => x.id === r.fromRepoId);
        const project = makeProject(r.slug, { name: r.name ?? r.slug, running: false, ...(repo ? { target: { owner: repo.owner, repo: repo.repo, htmlUrl: repo.htmlUrl } } : {}) });
        state.me.projects.push(project);
        return { project };
      });
    },
    renameProject: async (slug, to) => {
      const p = findProject(slug);
      if (publishRunning === p.id) throw new CloudApiError(409, 'a publish of this project is running — wait for it to finish', undefined, 'busy');
      p.slug = to;
      p.url = `https://halugraph.com/alice/${to}/`;
      syncProjectSites(state.me);
      return clone(p);
    },
    trashProject: async (slug, confirm) => {
      if (confirm !== slug) throw new CloudApiError(400, 'type the project name to confirm');
      const p = findProject(slug);
      if (publishRunning === p.id) throw new CloudApiError(409, 'a publish of this project is running — wait for it to finish', undefined, 'busy');
      state.me.projects = state.me.projects.filter((x) => x.slug !== slug);
      // the trash unpublishes the project's site (spec §13.13 Access and takedown)
      if (state.me.publish) removeSite(state.me.publish, p.id);
    },
    stopProject: async (slug) => {
      findProject(slug).running = false;
    },
    rotatePreview: async (slug) => {
      const p = findProject(slug);
      p.previewBaseUrl = `https://rotated${String(++previewCounter).padStart(9, 'a').replace(/\d/g, 'q')}.halugraph-preview.com/preview/`;
      return clone(p);
    },
    setTarget: async (slug, repoId) => {
      const p = findProject(slug);
      if (repoId === null) delete p.target;
      else {
        const repo = state.repos.find((r) => r.id === repoId);
        if (!repo) throw new CloudApiError(404, 'no such repository');
        p.target = { owner: repo.owner, repo: repo.repo, htmlUrl: repo.htmlUrl };
      }
      return clone(p);
    },
    emptyTrash: async () => {
      state.me.trashBytes = 0;
    },
    stopWorkspace: async () => {
      state.me.workspace = { status: 'stopped', since: '2026-10-01T12:00:00Z', reason: 'user' };
    },
    restartWorkspace: async () =>
      startOp('restart', () => {
        state.me.workspace = { status: 'running', since: '2026-10-01T12:00:05Z', version: '0.2.0' };
        return {};
      }),
    operation: async (id) => {
      if (uploads.has(id)) return uploadStep(id);
      const entry = ops.get(id);
      if (!entry) throw new CloudApiError(404, 'no such operation');
      entry.polls++;
      if (entry.polls < fake.opPolls) return clone({ ...entry.op, progress: entry.progress?.(entry.polls) ?? `Working (${entry.polls})…` });
      const done = entry.finish();
      entry.finish = () => done;
      return clone(done);
    },
    githubRepos: async () => {
      if (!state.me.githubAuthorized) throw new CloudApiError(409, 'GitHub needs your permission again', undefined, 'auth-required');
      return clone(state.repos);
    },
    changePassword: async (r) => {
      const login = state.me.user.login;
      if (!state.me.passwordChange) throw new CloudApiError(409, 'Your password is set by the person who runs halugraph.com.', undefined, 'not-available');
      if (state.passwords[login] !== r.current) throw new CloudApiError(403, 'That is not your current password', undefined, 'cloud-password-wrong');
      state.passwords[login] = r.next;
      state.sessions = state.sessions.filter((s) => s.current);
    },
    adminCdKeys: async () => {
      if (!state.cdKeys) throw new CloudApiError(404, 'not found');
      return clone(state.cdKeys);
    },
    assistants: async () => clone(assistantsInfo()),
    disconnectAssistant: async (id) => {
      const info = assistantsInfo();
      if (!info.assistants.some((a) => a.id === id)) throw new CloudApiError(404, 'no such assistant');
      info.assistants = info.assistants.filter((a) => a.id !== id);
      return clone(info);
    },
    assistantRequest: async (id) => clone(requestOf(id)),
    approveAssistant: async (id, r) => {
      const q = requestOf(id);
      if (q.full) throw new CloudApiError(409, 'At most 5 assistants can be connected', undefined, 'assistant-limit');
      if (!q.fresh && (q.freshBy !== 'password' || r.current === undefined)) throw new CloudApiError(403, 'Your sign-in is older than 10 minutes', 'Enter your password.', 'assistant-sign-in-again');
      if (!q.fresh && state.passwords[q.login] !== r.current) throw new CloudApiError(403, 'That is not your current password', undefined, 'cloud-password-wrong', undefined, false, 'current');
      state.assistantRequest = null;
      return { redirect: `https://${q.returnHost}/api/mcp/auth_callback?code=c0de&state=s` };
    },
    refuseAssistant: async (id) => {
      const q = requestOf(id);
      state.assistantRequest = null;
      return { redirect: `https://${q.returnHost}/api/mcp/auth_callback?error=access_denied&state=s` };
    },
    adminOverview: async () => clone(state.overview),
    adminAudit: async (before) => {
      const start = before === undefined ? 0 : Number(before);
      const entries = state.audit.slice(start, start + state.auditPageSize);
      const nextStart = start + state.auditPageSize;
      return { entries: clone(entries), ...(nextStart < state.audit.length ? { next: String(nextStart) } : {}) };
    },
    adminStopWorkspace: async (id) => {
      const u = state.overview.users.find((x) => x.id === id);
      if (u) u.workspace = { status: 'stopped', since: '2026-10-01T12:00:00Z', reason: 'admin' };
    },
    adminEndSessions: async () => {},
    publishSite: async (slug, r) => {
      const pub = publishInfo();
      const p = findProject(slug);
      if (pub.problem) {
        const [status, code] = pub.problem.code === 'login' ? [409, 'login-not-publishable'] : pub.problem.code === 'blocked' ? [403, 'publish-blocked'] : [403, 'publish-not-allowed'];
        throw new CloudApiError(status, pub.problem.code === 'login' ? 'your login cannot be a web address' : 'you cannot publish', pub.problem.text, code);
      }
      if (publishRunning !== null) throw new CloudApiError(409, 'a publish of yours is running', undefined, 'busy');
      if (!pub.sites.some((x) => x.projectId === p.id) && pub.sites.length >= pub.maxSites) {
        throw new CloudApiError(409, `you have published ${pub.sites.length} projects (the most is ${pub.maxSites}) — unpublish one first`, undefined, 'too-many-sites');
      }
      publishRunning = p.id;
      const progress = (polls: number) => (polls < 1 ? 'Starting your workspace…' : polls < 2 ? 'Finding the build…' : 'Copying files: 40 of 84 (6 of 12 MB)…');
      return startOp(
        'publish',
        () => {
          publishRunning = null;
          if (state.publishOutcome) return { state: 'failed', error: { ...state.publishOutcome } };
          const compile = r.compile === 'latest' ? state.latestBuild : r.compile;
          const before = pub.sites.find((x) => x.projectId === p.id);
          const site = makeSite(p.slug, { projectId: p.id, url: `${pub.siteUrl}${p.slug}/`, compile, publishedAt: '2026-10-01T12:00:05Z', isDefault: before?.isDefault ?? false });
          pub.sites = [...pub.sites.filter((x) => x !== before), site];
          pub.usedBytes = pub.sites.reduce((n, x) => n + x.bytes, 0);
          if (r.makeDefault) setDefault(pub, p.id);
          syncProjectSites(state.me);
          return { project: clone(p), site: clone(p.site!) };
        },
        { progress },
      );
    },
    unpublishSite: async (projectId) => {
      const pub = publishInfo();
      if (!removeSite(pub, projectId)) throw new CloudApiError(404, 'you have no site of that project', undefined, 'not-published');
      return clone(pub);
    },
    setDefaultSite: async (projectId) => {
      const pub = publishInfo();
      if (projectId !== null && !pub.sites.some((x) => x.projectId === projectId && x.url !== undefined)) throw new CloudApiError(404, 'that site is not served', undefined, 'not-published');
      setDefault(pub, projectId);
      return clone(pub);
    },
    downloadCheck: async (slug) => {
      findProject(slug);
      return clone(state.zipCheck(slug));
    },
    download: async (slug) => {
      findProject(slug);
      if (state.downloadOutcome) throw state.downloadOutcome;
      return { url: '/_/api/downloads/AbC-_0123456789abcdefghijABCDEFGHIJ0123456', file: state.zipCheck(slug).file };
    },
    uploadZip: async (path, file, o = {}) => {
      const id = [...uploads.keys()].find((k) => routeRequest('uploadZip', { id: k }).path === path);
      if (id === undefined) throw new CloudApiError(404, 'no such operation');
      const u = uploads.get(id)!;
      if (u.sent || u.end) throw new CloudApiError(409, 'this operation does not wait for an upload', undefined, 'not-waiting');
      if (state.uploadHook) await state.uploadHook((loaded, total) => o.onProgress?.(loaded, total));
      else o.onProgress?.(file.size, file.size);
      u.sent = true;
      return clone({ ...ops.get(id)!.op, progress: `Unpacking and checking ${u.file}…` });
    },
    adminSites: async () => clone(adminSites()),
    adminUnpublishSite: async (userId, projectId) => {
      const all = adminSites();
      const row = all.sites.find((x) => x.userId === userId && x.projectId === projectId && x.state !== 'quarantined');
      if (!row) throw new CloudApiError(404, 'no such site', undefined, 'not-published');
      row.state = 'quarantined';
      row.quarantinedUntil = '2026-10-31T12:00:00Z';
      delete row.url;
      all.quarantinedBytes += row.bytes;
      // (featured) a takedown unpins (spec §13.16 What unpins a work)
      if (all.featured) all.featured.pins = all.featured.pins.filter((x) => !(x.userId === userId && x.projectId === projectId));
      syncFeatured(all);
      return clone(all);
    },
    adminPublishing: async (userId, blocked, reason) => {
      const all = adminSites();
      const login = all.sites.find((x) => x.userId === userId)?.login ?? state.overview.users.find((u) => u.id === userId)?.login ?? String(userId);
      all.blocks = all.blocks.filter((b) => b.userId !== userId);
      if (blocked) all.blocks.push({ userId, login, by: 'alice', at: '2026-10-01T12:00:00Z', reason: reason ?? '' });
      for (const row of all.sites) {
        if (row.userId !== userId || row.state === 'quarantined') continue;
        if (blocked && row.state === 'served') {
          row.state = 'blocked';
          delete row.url;
        } else if (!blocked && row.state === 'blocked') {
          row.state = 'served';
          row.url = `https://${row.login}.${PUBLISH_DOMAIN}/${row.slug}/`;
        }
      }
      // (featured) a block unpins every work of the user; an unblock brings none back
      if (blocked && all.featured) all.featured.pins = all.featured.pins.filter((x) => x.userId !== userId);
      syncFeatured(all);
      return clone(all);
    },
    setArtist: async (r) => {
      const pub = publishInfo();
      const artist: CloudArtist = { ...(pub.artist ?? makeArtist()) };
      if (r.artistName !== undefined) {
        if (r.artistName === null || r.artistName.trim() === '') delete artist.artistName;
        else {
          const problem = artistNameProblem(r.artistName);
          if (problem) throw new CloudApiError(400, 'that artist name cannot be used', problem, 'bad-request');
          artist.artistName = normalizeArtistName(r.artistName)!;
        }
      }
      if (r.homepage !== undefined) {
        if (r.homepage === null || r.homepage.trim() === '') delete artist.homepage;
        else {
          const problem = homepageProblem(r.homepage);
          if (problem) throw new CloudApiError(400, 'that homepage cannot be used', problem, 'bad-request');
          artist.homepage = normalizeHomepage(r.homepage)!;
        }
      }
      if (r.noFeature !== undefined) {
        artist.noFeature = r.noFeature;
        // turning it on unpins every work of the user (spec §13.16 The opt-out)
        if (r.noFeature) for (const x of pub.sites) delete x.featured;
      }
      const github = state.me.user.name ? normalizeArtistName(state.me.user.name) : null;
      artist.shownName = artist.artistName ?? github ?? state.me.user.login;
      pub.artist = artist;
      syncProjectSites(state.me);
      return clone(pub);
    },
    adminPinSite: async (userId, projectId, r) => {
      const all = adminSites();
      const f = all.featured;
      if (!f) throw new CloudApiError(404, 'not found');
      if (f.storage === 'damaged') throw new CloudApiError(503, 'featured.json is damaged', 'Repair it on the host (see the operator runbook).', 'featured-unavailable');
      const row = all.sites.find((x) => x.userId === userId && x.projectId === projectId && x.state !== 'quarantined');
      const pinned = f.pins.find((x) => x.userId === userId && x.projectId === projectId);
      const n = f.pins.length;
      const servable = () => {
        if (!row) throw new CloudApiError(404, 'that user has no site of that project', undefined, 'not-published');
        // as the gateway: a short error, the FEATURED_REFUSAL_TEXT sentence as the hint; rules 1–2 before the opt-out
        if (row.state !== 'served') throw new CloudApiError(409, "this work can't be featured", FEATURED_REFUSAL_TEXT.notServed(row.state === 'quarantined' ? 'not-published' : row.state), 'not-served');
        if (row.noFeature) throw new CloudApiError(409, "this work can't be featured", FEATURED_REFUSAL_TEXT.optedOut(row.login), 'feature-opt-out');
        if (r.build !== undefined && r.build !== row.compile) throw new CloudApiError(409, 'the live build is not the one shown', FEATURED_REFUSAL_TEXT.buildChanged(row.login, row.slug), 'build-changed');
        return row;
      };
      if (!pinned) {
        // a request from a page that thought it pinned (Move, Approve): never a new pin of the live build
        if (r.approve || (r.at !== undefined && r.build === undefined)) {
          throw new CloudApiError(409, 'the pins changed', FEATURED_REFUSAL_TEXT.pinsChanged(row?.login ?? String(userId), row?.slug ?? projectId), 'pins-changed');
        }
        const live = servable();
        const at = r.at ?? n + 1;
        if (!Number.isInteger(at) || at < 1 || at > n + 1) throw new CloudApiError(400, `at must be 1…${n + 1}`, undefined, 'bad-request');
        if (n >= f.max) throw new CloudApiError(409, 'no more works can be pinned', f.max === 0 ? FEATURED_REFUSAL_TEXT.turnedOff : FEATURED_REFUSAL_TEXT.tooMany(n, f.max), 'too-many-pins');
        f.pins.splice(at - 1, 0, makePin(live, { pinnedAt: '2026-10-01T12:00:00Z' }));
      } else {
        if (r.approve) {
          // (D1) approving the build the pin holds is an approval too: renewed, and the profile note goes
          const live = servable();
          Object.assign(pinned, { compile: live.compile, approvedCompile: live.compile, approvedAt: '2026-10-01T12:00:00Z', approvedBy: 'alice', state: 'shown' });
          delete pinned.profileChanged;
          delete pinned.unpinAt;
        }
        if (r.at !== undefined) {
          if (!Number.isInteger(r.at) || r.at < 1 || r.at > n) throw new CloudApiError(400, `at must be 1…${n}`, undefined, 'bad-request');
          f.pins = f.pins.filter((x) => x !== pinned);
          f.pins.splice(r.at - 1, 0, pinned);
        }
      }
      syncFeatured(all);
      return clone(all);
    },
    adminUnpinSite: async (userId, projectId) => {
      const all = adminSites();
      if (!all.featured) throw new CloudApiError(404, 'not found');
      if (all.featured.storage === 'damaged') throw new CloudApiError(503, 'featured.json is damaged', undefined, 'featured-unavailable');
      all.featured.pins = all.featured.pins.filter((x) => !(x.userId === userId && x.projectId === projectId));
      syncFeatured(all);
      return clone(all);
    },
  };

  const api: Record<string, unknown> = {};
  for (const name of Object.keys(impl) as Methods[]) {
    const real = impl[name] as (...a: unknown[]) => Promise<unknown>;
    api[name] = vi.fn(async (...args: unknown[]) => {
      const err = failures.get(name);
      if (err) {
        failures.delete(name);
        throw err;
      }
      return real(...args);
    });
  }
  fake.api = api as FakeCloud['api'];
  fake.state = state;
  fake.failNext = (method, error) => failures.set(method, error);
  return fake;
}

/** A test environment around a fake gateway: navigation and copies are recorded. */
export function makeTestEnv(fake: FakeCloud, extra: Partial<DashEnv> = {}): DashEnv & { navigated: string[]; replaced: string[]; copied: string[] } {
  const navigated: string[] = [];
  const replaced: string[] = [];
  const copied: string[] = [];
  return {
    api: fake.api,
    navigate: (url) => void navigated.push(url),
    replace: (url) => void replaced.push(url),
    location: { pathname: '/alice/', search: '', host: 'halugraph.com' },
    now: () => Date.parse('2026-10-01T12:00:00Z'),
    copy: async (text) => {
      copied.push(text);
      return true;
    },
    pollIntervalMs: 1,
    refreshIntervalMs: 0,
    navigated,
    replaced,
    copied,
    ...extra,
  };
}
