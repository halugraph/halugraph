#!/usr/bin/env node
/**
 * Visual QA of the cloud dashboard and admin page (src/dashboard, spec §13.2): screenshots in dark and light,
 * against a mocked gateway API, under the gateway's real Content-Security-Policy.
 *
 *   node scripts/screenshots-cloud.mjs <outDir> [--theme dark|light|both] [--size 1440x900,390x844,…]
 *                                              [--dash-dir <built dashboard>] [--only <regex>]
 *
 * Output: `<outDir>/<theme>-<W>x<H>/<nn>-<scene>.png` and `<outDir>/index.md` (a list of every file).
 *
 * How it works:
 * - The dashboard is built fresh with Vite into a temp folder (vite.dashboard.config.ts), unless `--dash-dir`
 *   names a build (e.g. dist/dashboard after `npm run build`).
 * - A small mock gateway (node:http, 127.0.0.1, an ephemeral port) serves the build at /_/dash/, the page at
 *   /alice/, /_/admin/ and *(auth: password)* /_/signin with the headers of src/cloud/gateway/csp.ts (`pageCsp` +
 *   `uiPageHeaders`), and answers /_/api/* from an in-memory fixture (mutations change it, so dialogs and operations
 *   behave) and POST /_/auth/password (alice / alice-demo signs in; `locked` → 429, `paused` → 503 cloud-acl-invalid,
 *   anything else → 401). The `password` variants are a deployment with `auth: password` (no GitHub). The fixture
 *   offers two project templates (spec §13.8); a create from one steps through the gateway's progress texts and ends
 *   done, or with the variants `template-hold` stays running and `template-fail` fails as an unreachable repository.
 *   *(spec §13.13)* Publishing is on (`me.publish`, publish domain halugraph.cc): neon-synth is published and the
 *   default, an orphan `old-demo` counts too; the publish / unpublish / default routes and the admin's Published sites
 *   (a host change, an orphan, a quarantined snapshot, a block) answer from the fixture; the variants `publish-problem`
 *   (blocked), `publish-fail` (outdated workspace) and `sites-damaged` show the other states.
 *   *(M7, zip; spec §13.15)* ⋮ → Download .zip… answers the check and the mint from the fixture (variants `zip-slow`:
 *   the workspace starting, `zip-agent`: agent files, left-out paths, Windows names and an omitted reflog, `zip-large`,
 *   `zip-nogit`, `zip-refused`: the day's budget used up); New project → Upload a .zip follows the operation through
 *   `uploadUrl` and the raw `PUT` (variants `upload-small`: a 1 MB limit, `upload-hold`: the upload never answers,
 *   `upload-unpack`, `upload-warn`: done with warnings — in the dialog, and after Hide in the Projects card —,
 *   `upload-fail`: a refusal in the gateway's words).
 *   *(featured, spec §13.16)* `me.publish.artist` and `POST /_/api/artist` (the shared rules of src/shared/featured.ts);
 *   the variant `featured` pins neon-synth (the hero, a text card) and has drum-machine published and waiting for
 *   approval; the admin's Published sites carry titles and shown names, and `featured` a Featured works card (bob's
 *   30 MB hero loading scripts from CDNs, three more shown, carol-sound's work whose owner lost access, gina's waiting
 *   for approval; unpinned: hank, who opted out, and ivy) with the pin / unpin routes and the card pictures
 *   (`card-picture`, PNGs made here); `featured-unknown` / `featured-damaged` show the card's other states.
 *   *(installers, spec §13.14 Downloads)* The mock also serves the gateway's own pages from src/cloud/gateway/pages.ts
 *   under their headers: the landing page `/` (scenes `landing`: without downloads, as today; `landing-downloads`:
 *   with them) and `/_/download` (`download-page`); the variants `downloads` / `password-downloads` put the gateway's
 *   `#hlg-downloads` data block into the dashboard and admin pages, never into `/_/signin`, as the gateway does
 *   (`dashboard-downloads`: the Workspace card's "Run halugraph on your computer"; `signin`: the password sign-in page
 *   of a release with downloads — the form alone).
 *   *(halugraph AI, spec §13.17)* The variants `ai`, `ai-used-up`, `ai-off` and `ai-unreachable` send `me.ai` (today's
 *   use, the reset; in `ai-used-up` the approved "used up" problem) and the admin overview's `ai` (the card: running and
 *   on; in `ai-off` off for the day with its reason, Google's last refusal and an input above the bound; in
 *   `ai-unreachable` the service not answering — the numbers 0, `me.ai` off) with each user's "AI today" (alice
 *   listening, carol-sound's running workspace not listening, dave without a budget): scenes `dashboard-ai`,
 *   `dashboard-ai-used-up`, `admin-ai`, `admin-ai-off`, `admin-ai-unreachable`, `dashboard-ai-unreachable`.
 *   *(spec §13.3 Sign-up with a CD-Key)* The variant `cdkeys` is a password deployment with `signup:`: `me.passwordChange` and
 *   `POST /_/api/account/password` (alice-demo is right) for `dashboard-password-card`, `GET /_/api/admin/cdkeys` and the
 *   Users table's key for `admin-cdkeys`; `cdkeys-problem` an accounts file that cannot be read. Without them the route is a
 *   404, as on a deployment without `signup:`: the one console error every admin scene may have.
 *   *(mobile first)* A size whose shorter side is at most 480 px is a phone (a finger, `isMobile`): the pages show their phone
 *   form, `go` opens the screen a scene is about, and `phone-audit.mjs` checks every picture for controls under 44 px, text
 *   fields under 16 px and anything wider than the screen; what it finds fails the run. Scenes `phone-screens`, `phone-always`.
 *   Pages are opened as http://hlg.localhost:<port>/… (Chromium resolves *.localhost to loopback).
 * - Every scene gets a fresh browser context (theme preset in localStorage) and a fresh fixture variant. A CSP
 *   violation, a console error or a page error fails the run (exit 1) — the dashboard must work under the
 *   gateway's policy.
 *
 * Requirements: `npx playwright install chromium`. Never contacts GitHub or any other host.
 */
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, normalize, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { register } from 'tsx/esm/api';
import { chromium } from '@playwright/test';
import { phoneAudit } from './phone-audit.mjs';

register();
/** A path in a gateway sentence (src/shared/zipText.ts `zipSpan`, the escaping left out: these names need none). */
const span = (p) => `\u2068${p}\u2069`;
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { inlineScriptHashes, pageCsp, uiPageHeaders } = await import(join(REPO, 'src', 'cloud', 'gateway', 'csp.ts'));
// (installers) the gateway's landing page, /_/download and the dashboard pages' data block (spec §13.14 Downloads)
const { downloadsPage, landingPage } = await import(join(REPO, 'src', 'cloud', 'gateway', 'pages.ts'));
const { downloadsDataBlock, signupMeta } = await import(join(REPO, 'src', 'cloud', 'gateway', 'site.ts'));
const { injectAfterCharset } = await import(join(REPO, 'src', 'cloud', 'gateway', 'uiStatic.ts'));
const { FAVICON_ICO_BASE64, SITE_ICON_SVG } = await import(join(REPO, 'src', 'cloud', 'gateway', 'siteIconData.ts'));
const { MACOS_PREVIEW } = await import(join(REPO, 'src', 'shared', 'desktop.ts'));
// (featured) the artist profile's rules, as the gateway applies them
const { FEATURED_REFUSAL_TEXT, artistNameProblem, homepageProblem, normalizeArtistName, normalizeHomepage } = await import(join(REPO, 'src', 'shared', 'featured.ts'));

const USAGE = `usage: node scripts/screenshots-cloud.mjs <outDir> [--theme dark|light|both] [--size 1440x900,390x844,…]
                                         [--dash-dir <built dashboard>] [--only <regex>]`;

function fail(message) {
  console.error(`screenshots-cloud: ${message}\n${USAGE}`);
  process.exit(1);
}

function parseArgs(argv) {
  const o = { outDir: null, themes: ['dark', 'light'], sizes: ['1440x900', '390x844', '360x740', '430x932', '844x390'], dashDir: null, only: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) fail(`${a} needs a value`);
      return v;
    };
    if (a === '--help' || a === '-h') {
      console.log(USAGE);
      process.exit(0);
    } else if (a === '--theme') {
      const t = val();
      if (!['dark', 'light', 'both'].includes(t)) fail(`--theme must be dark, light or both (got ${t})`);
      o.themes = t === 'both' ? ['dark', 'light'] : [t];
    } else if (a === '--size') {
      o.sizes = val().split(',').map((s) => s.trim()).filter(Boolean);
      for (const s of o.sizes) if (!/^\d{3,5}x\d{3,5}$/.test(s)) fail(`--size wants WxH[,WxH…] (got ${s})`);
    } else if (a === '--dash-dir') o.dashDir = resolve(val());
    else if (a === '--only') o.only = new RegExp(val(), 'i');
    else if (a.startsWith('--')) fail(`unknown option ${a}`);
    else if (!o.outDir) o.outDir = resolve(a);
    else fail(`unexpected argument ${a}`);
  }
  if (!o.outDir) fail('missing <outDir>');
  return o;
}

// ------------------------------------------------------------------------------------------- fixtures

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const NOW = Date.now();
const iso = (msAgo) => new Date(NOW - msAgo).toISOString();
const level = (r) => (r >= 0.98 ? 'full' : r >= 0.95 ? 'critical' : r >= 0.8 ? 'warn' : 'ok');
const usage = (ratio, quotaGb = 50) => ({ usedBytes: Math.round(ratio * quotaGb * GB), quotaBytes: quotaGb * GB, ratio, level: level(ratio), measuredAt: iso(60_000) });

function project(slug, extra = {}) {
  return {
    id: `p-${slug}`,
    slug,
    name: slug,
    createdAt: iso(86_400_000 * 9),
    url: `/alice/${slug}/`,
    previewBaseUrl: `https://k7q2mxe4d5b3fh6a.halugraph-preview.com/preview/`,
    running: false,
    sizeBytes: 140 * MB,
    compilesBytes: 38 * MB,
    ...extra,
  };
}

function fixture(variant) {
  const me = {
    user: {
      id: 1001,
      login: 'alice',
      name: 'Alice Moreau',
      role: 'admin',
      limits: { quotaBytes: 50 * GB, cpus: 4, memoryBytes: 6 * GB, pids: 2048, maxProjects: 20, maxRunningProjects: 4, maxAttachmentBytes: 50 * MB, maxZipUploadBytes: (variant === 'upload-small' ? 1 : 95) * MB, downloadBytesPerDay: 10e9 },
    },
    workspace: { status: 'running', since: iso(42 * 60_000), version: '0.1.0' },
    usage: usage(0.31),
    projects: [
      project('neon-synth', { name: 'Neon synth ✨', running: true, sizeBytes: 612 * MB, compilesBytes: 220 * MB, target: { owner: 'alice', repo: 'neon-synth', htmlUrl: 'https://github.com/alice/neon-synth' } }),
      project('drum-machine', { name: 'Drum machine', running: true, sizeBytes: 2.4 * GB, compilesBytes: 1.1 * GB, target: { owner: 'alice', repo: 'drum-machine', htmlUrl: 'https://github.com/alice/drum-machine' } }),
      project('ideas-board', { name: 'Ideas board', sizeBytes: 48 * MB, compilesBytes: 0 }),
      project('a-very-long-project-name-for-layout-tests', { sizeBytes: 9 * MB, compilesBytes: 2 * MB }),
    ],
    trashBytes: 320 * MB,
    githubAuthorized: true,
    githubInstallUrl: 'https://github.com/apps/halugraph/installations/new',
    notices: [],
    // New project → Start from (spec §13.8): the dialog lists these after the built-in Empty project
    projectTemplates: [
      { id: 'haluworld', title: 'haluworld', description: 'Hello, world: a small halugraph project to start from.' },
      { id: 'synth-starter', title: 'Synth starter', description: 'One oscillator, one filter, one output — play it in the preview.' },
    ],
  };
  const sessions = [
    { id: 's1', createdAt: iso(3_600_000 * 5), lastUsedAt: iso(20_000), expiresAt: iso(-3 * 86_400_000), ip: '203.0.113.7', country: 'GR', userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36', current: true },
    { id: 's2', createdAt: iso(86_400_000 * 2), lastUsedAt: iso(3_600_000 * 7), expiresAt: iso(-2 * 86_400_000), ip: '198.51.100.4', country: 'DE', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1', current: false },
  ];
  const repos = [
    { id: 501, installationId: 77, owner: 'alice', repo: 'neon-synth', private: true, htmlUrl: 'https://github.com/alice/neon-synth' },
    { id: 502, installationId: 77, owner: 'alice', repo: 'drum-machine', private: true, htmlUrl: 'https://github.com/alice/drum-machine' },
    { id: 503, installationId: 78, owner: 'alice-studio', repo: 'Ideas_Board', private: false, htmlUrl: 'https://github.com/alice-studio/Ideas_Board' },
  ];
  const overview = {
    users: [
      { id: 1001, login: 'alice', role: 'admin', inAcl: true, workspace: me.workspace, usage: usage(0.31), projects: 4, lastLoginAt: iso(3_600_000 * 5) },
      { id: 1002, login: 'bob', role: 'user', inAcl: true, workspace: { status: 'stopped', since: iso(3_600_000 * 3), reason: 'idle' }, usage: usage(0.86), projects: 11, lastLoginAt: iso(86_400_000) },
      { id: 1003, login: 'carol-sound', role: 'user', inAcl: true, workspace: { status: 'starting', since: iso(5_000) }, usage: usage(0.04, 100), projects: 1, lastLoginAt: iso(60_000) },
      { id: 1004, login: 'dave', role: 'user', inAcl: false, workspace: { status: 'stopped', since: iso(86_400_000 * 3), reason: 'acl' }, usage: usage(0.5), projects: 3, lastLoginAt: iso(86_400_000 * 6) },
    ],
    acl: { ok: true, path: '/etc/halugraph/acl.yaml', loadedAt: iso(3_600_000), sha256: '9f2c4e1ab07d3e55c0c8a1f4e2b7d9c6a3e5f1b2c4d6e8f0a1b3c5d7e9f1a2b4', users: 3 },
    host: { diskFreeBytes: 812 * GB, memAvailableBytes: 17.4 * GB, loadAvg: [2.14, 1.62, 1.1], runningWorkspaces: 2, allocatedBytes: 200 * GB, budgetBytes: 600 * GB },
  };
  const events = ['login.succeeded', 'workspace.started', 'project.created', 'push', 'preview.rotated', 'workspace.stopped', 'login.refused', 'session.ended'];
  const audit = Array.from({ length: 23 }, (_, i) => ({
    ts: iso(i * 7 * 60_000),
    event: events[i % events.length],
    actor: i % 7 === 6 ? null : { id: 1001 + (i % 3), login: ['alice', 'bob', 'carol-sound'][i % 3] },
    ip: `203.0.113.${(i * 13) % 250}`,
    target: i % 2 ? ['neon-synth', 'drum-machine', 'bob'][i % 3] : undefined,
    result: events[i % events.length] === 'login.refused' ? 'refused' : 'ok',
    reason: events[i % events.length] === 'login.refused' ? 'cloud-acl-denied' : events[i % events.length] === 'workspace.stopped' ? 'idle' : undefined,
    prev: 'f'.repeat(64),
  }));
  if (variant === 'warn') {
    me.usage = usage(0.87);
    me.workspace = { status: 'running', since: iso(3_600_000 * 2), version: '0.0.9', outdated: true };
    me.notices = ['Maintenance on Sunday 06:00–06:30 UTC: workspaces restart once.'];
  }
  if (variant === 'full') {
    me.usage = usage(0.99);
    me.workspace = { status: 'stopped', since: iso(3_600_000), reason: 'idle' };
  }
  if (variant === 'empty') {
    me.projects = [];
    me.usage = null;
    me.trashBytes = 0;
    me.user.role = 'user';
    me.workspace = { status: 'stopped', since: iso(60_000) };
  }
  if (variant === 'unauthorized') me.githubAuthorized = false;
  const signup = variant === 'cdkeys' || variant === 'cdkeys-problem';
  if (signup || variant === 'password' || variant === 'password-empty' || variant === 'password-downloads') {
    // auth: password (spec §13.3): no GitHub App, no push targets; projects push to remotes of their own
    me.auth = 'password';
    me.githubAuthorized = false;
    me.githubInstallUrl = '';
    for (const p of me.projects) delete p.target;
    if (variant === 'password-empty') {
      me.projects = [];
      me.user.role = 'user';
    }
  }
  // publishing (spec §13.13): neon-synth is published and the default; an orphan whose project is gone
  const site = (slug, extra = {}) => ({
    projectId: `p-${slug}`,
    slug,
    url: `https://alice.halugraph.cc/${slug}/`,
    compile: '20261002-101500',
    publishedAt: iso(3_600_000 * 2),
    bytes: 14.2 * MB,
    files: 96,
    isDefault: false,
    ...extra,
  });
  me.publish = {
    domain: 'halugraph.cc',
    siteUrl: 'https://alice.halugraph.cc/',
    maxSites: 10,
    maxSiteBytes: 100 * MB,
    maxSiteFiles: 5000,
    usedBytes: 0,
    defaultProjectId: 'p-neon-synth',
    defaultTopNames: ['assets', 'index.html', 'ideas-board'],
    sites: [
      site('neon-synth', { isDefault: true, skipped: 3, shadowed: ['ideas-board'] }),
      site('old-demo', { projectId: 'p-gone', url: undefined, notServed: 'project-gone', compile: '20260920-080000', publishedAt: iso(86_400_000 * 12), bytes: 3.1 * MB, files: 14 }),
    ],
    // (featured, spec §13.16) no artist name yet: the GitHub name is shown
    artist: { shownName: 'Alice Moreau', noFeature: false },
  };
  if (variant === 'featured') {
    // neon-synth: the hero, shown as a text card; drum-machine: published and republished since (waiting)
    me.publish.sites[0].featured = { url: 'https://halugraph.cc/', hero: true, textCard: true };
    me.publish.sites.push(site('drum-machine', { compile: '20261002-111500', bytes: 31.4 * MB, files: 212, featured: { url: 'https://halugraph.cc/', waiting: true } }));
  }
  const served = (userId, login, projectId, slug, extra = {}) => ({ userId, login, projectId, slug, url: `https://${login}.halugraph.cc/${slug}/`, compile: '20261001-181500', publishedAt: iso(86_400_000), bytes: 6.2 * MB, files: 41, isDefault: false, state: 'served', ...extra });
  const adminSites = {
    sites: [
      { userId: 1001, login: 'alice', projectId: 'p-neon-synth', slug: 'neon-synth', url: 'https://alice.halugraph.cc/neon-synth/', compile: '20261002-101500', publishedAt: iso(3_600_000 * 2), bytes: 14.2 * MB, files: 96, isDefault: true, state: 'served', title: 'Neon synth ✨', artist: 'Alice Moreau', hasPicture: true },
      { userId: 1002, login: 'bob', projectId: 'b0b000000001', slug: 'drum-kit', url: 'https://bob.halugraph.cc/drum-kit/', compile: '20260930-090000', publishedAt: iso(86_400_000 * 2), bytes: 30 * MB, files: 310, isDefault: false, state: 'served', previousLogin: 'bobby', title: 'Drum kit — sixteen steps', artist: 'Bob Ferreira', hasPicture: true },
      { userId: 1002, login: 'bob', projectId: 'b0b000000002', slug: 'old-demo', compile: '20260901-090000', publishedAt: iso(86_400_000 * 31), bytes: 2 * MB, files: 9, isDefault: false, state: 'project-gone', artist: 'Bob Ferreira' },
      { userId: 1003, login: 'carol-sound', projectId: 'ca7000000001', slug: 'free-prizes', compile: '20260929-120000', publishedAt: iso(86_400_000 * 3), bytes: 1 * MB, files: 3, isDefault: true, state: 'quarantined', quarantinedUntil: iso(-86_400_000 * 27) },
      { userId: 1003, login: 'carol-sound', projectId: 'ca7000000002', slug: 'granular', compile: '20260928-140000', publishedAt: iso(86_400_000 * 4), bytes: 8.4 * MB, files: 52, isDefault: false, state: 'access', title: 'Granular clouds', artist: 'Carol', hasPicture: true },
      { userId: 1004, login: 'dave', projectId: 'da7e00000001', slug: 'landing', compile: '20260925-100000', publishedAt: iso(86_400_000 * 7), bytes: 5 * MB, files: 20, isDefault: false, state: 'blocked' },
      served(1005, 'erin', 'e41000000001', 'tiles', { title: 'Tiles that listen', artist: 'Erin Okafor', bytes: 2.1 * MB }),
      served(1006, 'frank', 'f4a000000001', 'noise-garden', { title: 'Noise garden', artist: 'Frank', hasPicture: true, bytes: 11.8 * MB }),
      served(1007, 'gina', '91aa00000001', 'bloom', { title: 'Bloom', artist: 'Gina Park', hasPicture: true, compile: '20261002-091000', publishedAt: iso(3_600_000 * 3) }),
      served(1008, 'hank', 'ba4c00000001', 'quiet-room', { title: 'Quiet room', artist: 'Hank', noFeature: true }),
      served(1009, 'ivy', '1e1000000001', 'aurora', { title: 'Aurora over the fjord', artist: 'Ivy Lund', hasPicture: true }),
    ],
    blocks: [{ userId: 1004, login: 'dave', by: 'alice', at: iso(86_400_000 * 2), reason: 'phishing reports from two visitors' }],
    totalBytes: 0,
    quarantinedBytes: 1 * MB,
    diskFreeBytes: 812 * GB,
    diskFreeInodes: 48_213_771,
    storage: 'ok',
  };
  adminSites.totalBytes = adminSites.sites.filter((r) => r.state !== 'quarantined').reduce((n, r) => n + r.bytes, 0);
  // (featured, spec §13.16) the Featured works card: a 30 MB hero that loads scripts from CDNs, three more shown, a pin
  // whose owner lost access (unpinned in 6 minutes unless that changes), one waiting for approval
  const pinOf = (r, extra = {}) => ({
    position: 0,
    userId: r.userId,
    login: r.login,
    projectId: r.projectId,
    slug: r.slug,
    ...(r.state === 'served' ? { url: r.url, bytes: r.bytes, compile: r.compile, publishedAt: r.publishedAt } : {}),
    artist: r.artist ?? r.login,
    title: r.title ?? r.slug,
    hasPicture: r.hasPicture === true,
    approvedCompile: r.compile,
    pinnedAt: iso(86_400_000 * 2),
    pinnedBy: 'alice',
    state: 'shown',
    ...extra,
  });
  const row = (slug) => adminSites.sites.find((r) => r.slug === slug);
  adminSites.featured = {
    url: 'https://halugraph.cc/',
    max: 50,
    live: true,
    storage: variant === 'featured-unknown' ? 'unknown' : variant === 'featured-damaged' ? 'damaged' : 'ok',
    waiting: 0,
    pins:
      variant === 'featured-damaged'
        ? []
        : [
            pinOf(row('drum-kit'), { homepage: 'https://bob-beats.example/works', scriptHosts: ['cdn.jsdelivr.net', 'unpkg.com'], approvedAt: iso(86_400_000), approvedBy: 'alice' }),
            pinOf(row('neon-synth'), { approvedAt: iso(3_600_000), approvedBy: 'bob', pinnedBy: 'halugraph-cloud (host)' }),
            pinOf(row('tiles'), { description: 'Tap the floor tiles: each one is a note, and the room remembers the tune.' }),
            pinOf(row('noise-garden'), { profileChanged: true, approvedAt: iso(86_400_000 * 2), approvedBy: 'alice' }),
            pinOf(row('granular'), { state: 'access', unpinAt: iso(-6 * 60_000) }),
            pinOf(row('bloom'), { state: 'changed', approvedCompile: '20260929-160000', approvedAt: iso(86_400_000 * 3), approvedBy: 'alice' }),
          ],
  };
  syncFeatured(adminSites);
  if (variant === 'publish-problem') {
    me.publish.problem = { code: 'blocked', text: 'The administrator turned publishing off for your account. Your published sites are offline.' };
    for (const x of me.publish.sites) {
      if (!x.url) continue;
      delete x.url;
      x.notServed = 'blocked';
    }
  }
  if (variant === 'sites-damaged') adminSites.storage = 'damaged';
  if (variant === 'empty') {
    me.publish.sites = [];
    delete me.publish.defaultProjectId;
    delete me.publish.defaultTopNames;
  }
  syncSites(me);
  if (variant === 'acl-invalid') {
    overview.acl = { ok: false, error: 'line 7:5: unknown key "quota" (did you mean quota_gb?)', path: '/etc/halugraph/acl.yaml', loadedAt: iso(30_000), sha256: 'c0ffee'.padEnd(64, '0'), users: 0 };
  }
  // (halugraph AI, spec §13.17) today's use on the dashboard; the admin's card and the Users table's "AI today"
  if (variant === 'ai' || variant.startsWith('ai-')) {
    const DAY = 86_400_000;
    const day = new Date(NOW).toISOString().slice(0, 10);
    const resetsAt = new Date((Math.floor(NOW / DAY) + 1) * DAY).toISOString();
    me.ai = { model: 'gemini-3.8-flash', usedMicroUsd: 420_000, budgetMicroUsd: 5_000_000, resetsAt };
    if (variant === 'ai-used-up') {
      me.ai.usedMicroUsd = 4_950_000;
      me.ai.problem = { code: 'budget-user', text: 'Your halugraph AI budget for today is used up; it resets at 00:00 UTC. You can still use your own AI.' };
    }
    overview.ai = {
      service: 'running',
      on: true,
      model: 'gemini-3.8-flash',
      day,
      usedMicroUsd: 3_100_000,
      budgetMicroUsd: 15_000_000,
      requests: 212,
      users: 4,
      chargedAsReserved: { requests: 3, microUsd: 390_000 },
      estimateBelowActual: 0,
    };
    const rowAi = { alice: { usedMicroUsd: me.ai.usedMicroUsd, budgetMicroUsd: 5_000_000, requests: 31, listening: true }, bob: { usedMicroUsd: 2_180_000, budgetMicroUsd: 5_000_000, requests: 117 }, 'carol-sound': { usedMicroUsd: 500_000, budgetMicroUsd: 7_500_000, requests: 64, listening: false } };
    for (const u of overview.users) if (rowAi[u.login]) u.ai = rowAi[u.login];
    if (variant === 'ai-off') {
      // running, but off for the day: no price for the model; Google refused the key earlier; an input above the bound
      Object.assign(overview.ai, { on: false, reason: `no price for gemini-3.8-flash on ${day}`, estimateBelowActual: 1 });
      overview.ai.upstreamProblem = { at: iso(23 * 60_000), text: "Google refused the site's key (403 PERMISSION_DENIED)" };
    }
    if (variant === 'ai-unreachable') {
      // the gateway cannot ask the service: off, the numbers 0
      Object.assign(overview.ai, { service: 'unreachable', on: false, reason: 'the halugraph AI service does not answer', usedMicroUsd: 0, requests: 0, users: 0, chargedAsReserved: { requests: 0, microUsd: 0 } });
      me.ai = { ...me.ai, usedMicroUsd: 0, budgetMicroUsd: 0, problem: { code: 'off', text: 'halugraph AI is off on this site right now. You can still use your own AI.' } };
      for (const u of overview.users) delete u.ai;
    }
  }
  // a create from a template: `hold` stays at "Downloading the template …", `fail` ends as an unreachable repository
  const templateMode = variant === 'template-hold' ? 'hold' : variant === 'template-fail' ? 'fail' : null;
  if (variant === 'zip-slow') me.workspace = { status: 'stopped', since: iso(3_600_000), reason: 'idle' };
  // (spec §13.3 Sign-up with a CD-Key) the Password card, and the admin's CD-Keys: a batch in use and an expired one
  let cdKeys = null;
  if (signup) {
    me.passwordChange = true;
    overview.users[1].cdKey = { batch: 'friends-1', n: 1 };
    overview.users[2].cdKey = { batch: 'friends-1', n: 2 };
    const used = { 1: { login: 'bob', userId: 1002, usedAt: iso(86_400_000 * 2) }, 2: { login: 'carol-sound', userId: 1003, usedAt: iso(3_600_000 * 5) }, 5: { login: 'a-login-of-thirty-nine-characters-in-all', usedAt: iso(60_000 * 12) } };
    cdKeys = {
      open: variant === 'cdkeys',
      ...(variant === 'cdkeys-problem' ? { problem: '/var/lib/halugraph/gateway/signup.json: not valid JSON' } : {}),
      batches:
        variant === 'cdkeys-problem'
          ? []
          : [
              { id: 'friends-1', note: 'friends', createdAt: iso(86_400_000 * 4), keys: Array.from({ length: 100 }, (_, i) => ({ n: i + 1, state: used[i + 1] ? 'used' : i === 3 ? 'revoked' : 'unused', ...used[i + 1] })) },
              { id: 'test-1', note: 'test', createdAt: iso(86_400_000 * 40), expiresAt: iso(86_400_000 * 10), keys: Array.from({ length: 5 }, (_, i) => ({ n: i + 1, state: 'expired' })) },
            ],
    };
    if (variant === 'cdkeys-problem') overview.acl.accountsProblem = cdKeys.problem;
  }
  const downloads = variant === 'downloads' || variant === 'password-downloads';
  return { me, sessions, repos, overview, audit, adminSites, cdKeys, ops: new Map(), opCounter: 0, templateMode, publishFail: variant === 'publish-fail', variant, downloads };
}

/** (featured) Positions, places, the waiting count, `live` and each row's `featured`, as the gateway computes them. */
function syncFeatured(all) {
  const f = all.featured;
  for (const r of all.sites) delete r.featured;
  if (!f) return;
  let place = 0;
  f.pins.forEach((pin, i) => {
    pin.position = i + 1;
    delete pin.place;
    if (pin.state === 'shown' && place < f.max) pin.place = ++place;
    const r = all.sites.find((x) => x.userId === pin.userId && x.projectId === pin.projectId && x.state !== 'quarantined');
    if (r) r.featured = pin.position;
  });
  f.waiting = f.pins.filter((x) => x.state === 'changed').length;
  f.live = f.storage === 'ok' && place > 0;
}

/** (featured) A 320×180 PNG with a diagonal gradient and soft rings, its colours seeded by `seed`: a card picture. */
function cardPng(seed) {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  const W = 320;
  const H = 180;
  const hue = (h % 360) / 360;
  const rgb = (hh, s, l) => {
    const f = (n) => {
      const k = (n + hh * 12) % 12;
      const a = s * Math.min(l, 1 - l);
      return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
    };
    return [f(0), f(8), f(4)];
  };
  const a = rgb(hue, 0.65, 0.32);
  const b = rgb((hue + 0.18) % 1, 0.7, 0.55);
  const cx = 60 + (h % 200);
  const cy = 40 + ((h >> 8) % 100);
  const raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y++) {
    raw[y * (W * 3 + 1)] = 0;
    for (let x = 0; x < W; x++) {
      const t = (x / W + y / H) / 2;
      const d = Math.hypot(x - cx, y - cy);
      const ring = Math.max(0, 1 - Math.abs((d % 34) - 17) / 6) * (d < 150 ? 0.35 : 0);
      const o = y * (W * 3 + 1) + 1 + x * 3;
      for (let c = 0; c < 3; c++) raw[o + c] = Math.min(255, Math.round(a[c] * (1 - t) + b[c] * t + ring * 120));
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** Each project's `site` from `me.publish.sites` (by project id; the address follows the slug), and the bytes used. */
function syncSites(me) {
  const pub = me.publish;
  if (!pub) return;
  pub.usedBytes = pub.sites.reduce((n, x) => n + x.bytes, 0);
  for (const p of me.projects) {
    const x = pub.sites.find((y) => y.projectId === p.id);
    if (!x) {
      delete p.site;
      continue;
    }
    x.slug = p.slug;
    if (x.url) x.url = `${pub.siteUrl}${p.slug}/`;
    p.site = { ...x };
  }
}

// ------------------------------------------------------------------------------------------- mock gateway

const MIME = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2' };

/** (installers) A release's downloads as the gateway shows them (`downloadsView`): realistic sizes, fixed checksums. */
const DL_RELEASE = '0.7.0-abc1234';
const dlFile = (kind, name, size) => {
  const sha256 = Array.from({ length: 64 }, (_, i) => '0123456789abcdef'[(i * 7 + name.length + size) % 16]).join('');
  return { kind, name, size, sha256, href: kind === 'install-sh' ? '/install.sh' : `/_/dl/${sha256.slice(0, 16)}/${name}` };
};
const DL_FILES = [
  dlFile('windows-setup', `halugraph-${DL_RELEASE}-windows-setup.exe`, 3_412_345),
  dlFile('windows', `halugraph-${DL_RELEASE}-windows.tar.gz`, 3_356_789),
  dlFile('macos', `halugraph-${DL_RELEASE}-macos.tar.gz`, 2_101_234),
  dlFile('linux', `halugraph-${DL_RELEASE}-linux.tar.gz`, 2_098_765),
  dlFile('install-sh', 'install.sh', 14_321),
];
const dlView = (publicUrl) => ({ release: DL_RELEASE, windows: { href: DL_FILES[0].href, size: DL_FILES[0].size }, installSh: `${publicUrl}/install.sh`, macosPreview: MACOS_PREVIEW, files: DL_FILES });
const dlBlock = (publicUrl) => ({ windows: { href: DL_FILES[0].href, size: DL_FILES[0].size }, installSh: `${publicUrl}/install.sh`, all: '/_/download', macosPreview: MACOS_PREVIEW });

function startMock(dashDir) {
  let state = fixture('default');
  let port = 0;
  const json = (res, status, body) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(text);
  };
  const readBody = (req) =>
    new Promise((r) => {
      let b = '';
      req.on('data', (d) => (b += d));
      req.on('end', () => {
        try {
          r(b ? JSON.parse(b) : {});
        } catch {
          r({});
        }
      });
    });
  const page = (res, path) => {
    const publicUrl = `http://hlg.localhost:${port}`;
    const raw = readFileSync(join(dashDir, 'index.html'), 'utf8');
    // (installers) the gateway's data block, as it adds it to the dashboard and admin pages when downloads exist — never
    // to the sign-in page, which shows only the sign-in (spec §13.14 The sign-in page)
    const withSignup = path === '/_/signup' ? injectAfterCharset(raw, signupMeta({ open: true, quotaGb: 5 })) : raw;
    const html = state.downloads && path !== '/_/signin' ? injectAfterCharset(raw, downloadsDataBlock(dlBlock(publicUrl))) : withSignup;
    // the gateway allows the template's inline script (the theme painter) by its hash, as here
    const csp = pageCsp({ publicUrl, previewDomain: 'hlgpv.localhost', previewPort: port, scriptPath: '/_/dash/', scriptHashes: inlineScriptHashes(html) });
    res.writeHead(200, { ...uiPageHeaders({ publicUrl }, csp), 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  };
  const api = async (req, res, path) => {
    const s = state;
    const method = req.method;
    let zm;
    // (M7, zip; spec §13.15) the raw .zip upload of a New project
    if (method === 'PUT' && (zm = /^\/_\/api\/operations\/([^/]+)\/upload$/.exec(path))) {
      if (req.headers['content-type'] !== 'application/zip') return json(res, 415, { error: 'a .zip only' });
      const e = s.ops.get(zm[1]);
      if (!e || !e.upload) return json(res, 404, { error: 'no such operation' });
      req.on('data', () => {});
      await new Promise((r) => req.on('end', r));
      if (s.variant === 'upload-hold') return; // never answers: the dialog stays at "Uploading …"
      e.sent = true;
      e.after = 0;
      return json(res, 200, { operation: { ...e.op, progress: `Unpacking and checking ${e.upload.file}…` } });
    }
    if (method === 'POST' && (zm = /^\/_\/api\/projects\/([^/]+)\/download\/check$/.exec(path))) {
      if (s.variant === 'zip-slow') return; // stays at "Starting your workspace…"
      const base = { file: `${zm[1]}-20261002-1200.zip`, tree: { entries: 143, bytes: 12_300_000 }, history: { entries: 2274, bytes: 35_740_000 }, limits: { entries: 200000, bytes: 2_000_000_000 } };
      if (s.variant === 'zip-agent')
        return json(res, 200, {
          ...base,
          reflogsOmitted: true,
          skipped: [
            { path: 'agents/compiles/app', why: 'nested-repository' },
            { path: 'run/audio.fifo', why: 'special-file' },
            { path: 'notes/odd\\name\u202e.txt', why: 'unsafe-name' },
          ],
          skippedCount: 3,
          windowsNames: 2,
          agentFiles: { changed: ['.claude/settings.json', '.claude/hooks/pre-tool.sh', '.mcp.json', 'opencode.json', 'tools/cmd/halugraph-client', 'process/compile.md'], count: 7 },
        });
      if (s.variant === 'zip-large') return json(res, 200, { ...base, tree: { entries: 18_204, bytes: 1_420_000_000 }, history: { entries: 61_877, bytes: 980_000_000 } });
      if (s.variant === 'zip-nogit') return json(res, 200, { ...base, history: null, historyProblem: 'nested' });
      return json(res, 200, base);
    }
    if (method === 'POST' && (zm = /^\/_\/api\/projects\/([^/]+)\/download$/.exec(path))) {
      if (s.variant === 'zip-refused') {
        res.setHeader('retry-after', '18000');
        return json(res, 429, { error: 'your downloads for today are used up (10 GB a day) — try again in 5 hours', code: 'cloud-rate-limited' });
      }
      return json(res, 200, { url: '/_/api/downloads/AbC-_0123456789abcdefghijABCDEFGHIJ0123456', file: `${zm[1]}-20261002-1200.zip` });
    }
    const body = ['POST', 'PUT', 'DELETE'].includes(method) ? await readBody(req) : null;
    if (body !== null && req.headers['content-type'] !== 'application/json') return json(res, 415, { error: 'JSON only' });
    let m;
    if (method === 'POST' && path === '/_/auth/password') {
      // (auth: password) the sign-in page's call; the real gateway also sets the session cookie
      if (body.login === 'alice' && body.password === 'alice-demo') return json(res, 200, { redirect: typeof body.return === 'string' ? body.return : '/alice/' });
      if (body.login === 'locked') {
        res.setHeader('retry-after', '300');
        return json(res, 429, { error: 'too many failed sign-ins', code: 'cloud-rate-limited' });
      }
      if (body.login === 'paused') return json(res, 503, { error: 'Sign-in is paused', hint: 'The list of users cannot be read right now — the administrator has been told. Try again later.', code: 'cloud-acl-invalid' });
      return json(res, 401, { error: 'Wrong login or password', code: 'cloud-password-wrong' });
    }
    if (method === 'GET' && path === '/_/api/me') return json(res, 200, s.me);
    if (method === 'GET' && path === '/_/api/sessions') return json(res, 200, { sessions: s.sessions });
    if (method === 'GET' && path === '/_/api/github/repos') return s.me.githubAuthorized ? json(res, 200, { repos: s.repos }) : json(res, 409, { error: 'halugraph needs your GitHub authorization again', code: 'auth-required' });
    if (method === 'GET' && path === '/_/api/admin/overview') return json(res, 200, s.overview);
    if (method === 'GET' && path === '/_/api/admin/cdkeys') return s.cdKeys ? json(res, 200, s.cdKeys) : json(res, 404, { error: 'not found' });
    if (method === 'POST' && path === '/_/api/account/password') {
      if (body.current !== 'alice-demo') return json(res, 403, { error: 'That is not your current password', code: 'cloud-password-wrong', field: 'current' });
      s.sessions = s.sessions.filter((x) => x.current);
      return json(res, 200, { ok: true });
    }
    if (method === 'GET' && path === '/_/api/admin/audit') {
      const before = Number(new URL(req.url, 'http://x').searchParams.get('before') ?? 0);
      const next = before + 10;
      return json(res, 200, { entries: s.audit.slice(before, next), ...(next < s.audit.length ? { next: String(next) } : {}) });
    }
    if (method === 'POST' && path === '/_/api/projects' && body.upload) {
      const op = { id: `op${++s.opCounter}`, kind: 'create', state: 'running', startedAt: new Date().toISOString(), progress: 'Starting your workspace…', source: 'upload' };
      s.ops.set(op.id, { op, slug: body.slug, polls: 0, upload: body.upload, sent: false, after: 0 });
      return json(res, 202, { operation: op });
    }
    if (method === 'POST' && path === '/_/api/projects') {
      const template = body.template == null ? null : (s.me.projectTemplates ?? []).find((t) => t.id === body.template);
      if (template === undefined) return json(res, 400, { error: 'that template is not offered here', hint: 'Reload the page and choose another one.', code: 'unknown-template' });
      const op = { id: `op${++s.opCounter}`, kind: body.fromRepoId ? 'import' : 'create', state: 'running', startedAt: new Date().toISOString(), progress: 'Starting your workspace…', ...(template ? { template: template.id } : {}) };
      s.ops.set(op.id, { op, slug: body.slug, polls: 0, template });
      return json(res, 202, { operation: op });
    }
    // publishing (spec §13.13)
    if (method === 'POST' && (m = /^\/_\/api\/projects\/([^/]+)\/publish$/.exec(path))) {
      const p = s.me.projects.find((x) => x.slug === m[1]);
      if (!p || !s.me.publish) return json(res, 404, { error: 'not found' });
      const op = { id: `op${++s.opCounter}`, kind: 'publish', state: 'running', startedAt: new Date().toISOString(), progress: 'Starting your workspace…' };
      s.ops.set(op.id, { op, slug: p.slug, polls: 0, publish: { projectId: p.id, compile: body.compile, makeDefault: body.makeDefault === true } });
      return json(res, 202, { operation: op });
    }
    if (method === 'POST' && (m = /^\/_\/api\/sites\/([^/]+)\/unpublish$/.exec(path))) {
      const pub = s.me.publish;
      if (!pub || !pub.sites.some((x) => x.projectId === m[1])) return json(res, 404, { error: 'you have no site of that project', code: 'not-published' });
      pub.sites = pub.sites.filter((x) => x.projectId !== m[1]);
      if (pub.defaultProjectId === m[1]) {
        delete pub.defaultProjectId;
        delete pub.defaultTopNames;
      }
      syncSites(s.me);
      return json(res, 200, { publish: pub });
    }
    if (method === 'POST' && path === '/_/api/sites/default') {
      const pub = s.me.publish;
      if (!pub) return json(res, 404, { error: 'not found' });
      for (const x of pub.sites) x.isDefault = x.projectId === body.projectId;
      if (body.projectId) pub.defaultProjectId = body.projectId;
      else delete pub.defaultProjectId;
      syncSites(s.me);
      return json(res, 200, { publish: pub });
    }
    if (method === 'GET' && path === '/_/api/admin/sites') return json(res, 200, s.adminSites);
    // (featured, spec §13.16) the artist profile, the pins, the card pictures
    if (method === 'POST' && path === '/_/api/artist') {
      const pub = s.me.publish;
      if (!pub) return json(res, 404, { error: 'not found' });
      const artist = { ...pub.artist };
      for (const [key, problemOf, normalize] of [['artistName', artistNameProblem, normalizeArtistName], ['homepage', homepageProblem, normalizeHomepage]]) {
        if (!(key in body)) continue;
        if (body[key] === null || String(body[key]).trim() === '') delete artist[key];
        else {
          const problem = problemOf(body[key]);
          if (problem) return json(res, 400, { error: `that ${key === 'homepage' ? 'homepage' : 'artist name'} cannot be used`, hint: problem, code: 'bad-request' });
          artist[key] = normalize(body[key]);
        }
      }
      if (typeof body.noFeature === 'boolean') {
        artist.noFeature = body.noFeature;
        if (body.noFeature) for (const x of pub.sites) delete x.featured;
      }
      artist.shownName = artist.artistName ?? s.me.user.name ?? s.me.user.login;
      pub.artist = artist;
      syncSites(s.me);
      return json(res, 200, { publish: pub });
    }
    if ((m = /^\/_\/api\/admin\/users\/(\d+)\/sites\/([^/]+)\/card-picture$/.exec(path))) {
      const r = s.adminSites.sites.find((x) => x.userId === Number(m[1]) && x.projectId === m[2]);
      if (!r || !r.hasPicture) return json(res, 404, { error: 'no picture' });
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'cross-origin-resource-policy': 'same-origin', 'content-security-policy': "default-src 'none'; sandbox", 'x-content-type-options': 'nosniff' });
      return res.end(cardPng(r.projectId));
    }
    if (method === 'POST' && (m = /^\/_\/api\/admin\/users\/(\d+)\/sites\/([^/]+)\/(pin|unpin)$/.exec(path))) {
      const f = s.adminSites.featured;
      const userId = Number(m[1]);
      const pinned = f.pins.find((x) => x.userId === userId && x.projectId === m[2]);
      const r = s.adminSites.sites.find((x) => x.userId === userId && x.projectId === m[2] && x.state !== 'quarantined');
      if (m[3] === 'unpin') f.pins = f.pins.filter((x) => x !== pinned);
      else if (!pinned) {
        if (!r) return json(res, 404, { error: 'that user has no site of that project', code: 'not-published' });
        if (r.noFeature) return json(res, 409, { error: FEATURED_REFUSAL_TEXT.optedOut(r.login), code: 'feature-opt-out' });
        if (body.build !== undefined && body.build !== r.compile) return json(res, 409, { error: FEATURED_REFUSAL_TEXT.buildChanged(r.login, r.slug), code: 'build-changed' });
        f.pins.splice((body.at ?? f.pins.length + 1) - 1, 0, { position: 0, userId, login: r.login, projectId: r.projectId, slug: r.slug, url: r.url, artist: r.artist ?? r.login, title: r.title ?? r.slug, hasPicture: r.hasPicture === true, bytes: r.bytes, compile: r.compile, publishedAt: r.publishedAt, approvedCompile: r.compile, pinnedAt: new Date().toISOString(), pinnedBy: 'alice', state: 'shown' });
      } else {
        // (D1) approving the build the pin holds renews the approval and clears "Artist profile changed since approved"
        if (body.approve) {
          if (body.build !== undefined && body.build !== r?.compile) return json(res, 409, { error: FEATURED_REFUSAL_TEXT.buildChanged(pinned.login, pinned.slug), code: 'build-changed' });
          Object.assign(pinned, { compile: r?.compile ?? pinned.compile, approvedCompile: r?.compile ?? pinned.compile, approvedAt: new Date().toISOString(), approvedBy: 'alice', state: 'shown' });
          delete pinned.profileChanged;
        }
        if (body.at !== undefined) {
          f.pins = f.pins.filter((x) => x !== pinned);
          f.pins.splice(body.at - 1, 0, pinned);
        }
      }
      syncFeatured(s.adminSites);
      return json(res, 200, s.adminSites);
    }
    if (method === 'POST' && (m = /^\/_\/api\/admin\/users\/(\d+)\/sites\/([^/]+)\/unpublish$/.exec(path))) {
      const row = s.adminSites.sites.find((x) => x.userId === Number(m[1]) && x.projectId === m[2] && x.state !== 'quarantined');
      if (!row) return json(res, 404, { error: 'no such site', code: 'not-published' });
      Object.assign(row, { state: 'quarantined', quarantinedUntil: iso(-86_400_000 * 30) });
      delete row.url;
      s.adminSites.quarantinedBytes += row.bytes;
      s.adminSites.featured.pins = s.adminSites.featured.pins.filter((x) => !(x.userId === row.userId && x.projectId === row.projectId));
      syncFeatured(s.adminSites);
      return json(res, 200, s.adminSites);
    }
    if (method === 'POST' && (m = /^\/_\/api\/admin\/users\/(\d+)\/publishing$/.exec(path))) {
      const userId = Number(m[1]);
      const login = s.adminSites.sites.find((x) => x.userId === userId)?.login ?? String(userId);
      s.adminSites.blocks = s.adminSites.blocks.filter((b) => b.userId !== userId);
      if (body.blocked) s.adminSites.blocks.push({ userId, login, by: 'alice', at: new Date().toISOString(), reason: body.reason ?? '' });
      for (const row of s.adminSites.sites) {
        if (row.userId !== userId || row.state === 'quarantined') continue;
        if (body.blocked && row.state === 'served') {
          row.state = 'blocked';
          delete row.url;
        } else if (!body.blocked && row.state === 'blocked') {
          row.state = 'served';
          row.url = `https://${row.login}.halugraph.cc/${row.slug}/`;
        }
      }
      if (body.blocked) s.adminSites.featured.pins = s.adminSites.featured.pins.filter((x) => x.userId !== userId);
      syncFeatured(s.adminSites);
      return json(res, 200, s.adminSites);
    }
    if (method === 'GET' && (m = /^\/_\/api\/operations\/([^/]+)$/.exec(path))) {
      const e = s.ops.get(m[1]);
      if (!e) return json(res, 404, { error: 'no such operation' });
      e.polls++;
      if (e.upload) {
        if (!e.sent) {
          if (e.polls < 2) return json(res, 200, { operation: { ...e.op, progress: 'Starting your workspace…' } });
          return json(res, 200, { operation: { ...e.op, progress: 'Waiting for the upload…', uploadUrl: `/_/api/operations/${e.op.id}/upload` } });
        }
        e.after++;
        if (e.after < 3 || s.variant === 'upload-unpack') return json(res, 200, { operation: { ...e.op, progress: `Unpacking and checking ${e.upload.file}…` } });
        if (s.variant === 'upload-fail') {
          // the gateway sets each path between U+2068 and U+2069 (zipSpan): the dashboard shows each as one monospace span
          const error = { code: 'zip-invalid', message: `the .zip has a symbolic link halugraph does not unpack: ${span('assets/sample.wav')} → ${span('../../../etc/passwd')} (it leaves the project)`, hint: 'Links in a project must point to files inside it.' };
          return json(res, 200, { operation: { ...e.op, state: 'failed', endedAt: new Date().toISOString(), progress: undefined, error } });
        }
        const p = project(e.slug, { name: e.slug });
        if (!s.me.projects.some((x) => x.slug === e.slug)) s.me.projects.push(p);
        const warnings =
          s.variant === 'upload-warn'
            ? [
                `3 agent files differ from halugraph's own: ${span('.claude/settings.json')}, ${span('.claude/hooks/pre-tool.sh')}, ${span('opencode.json')}. They decide what your agent may run without asking. Start an agent in this project only if you trust where the .zip came from.`,
                `${span('Samples/Kick.wav')} and ${span('samples/kick.wav')} differ only in letter case: on Windows and macOS only one of them can exist.`,
                "214 files the .zip's .gitignore ignores (or under node_modules) were not unpacked: halugraph never unpacks ignored files — reinstall dependencies with npm.",
              ]
            : undefined;
        return json(res, 200, { operation: { ...e.op, state: 'done', endedAt: new Date().toISOString(), progress: undefined, project: p, ...(warnings ? { warnings } : {}) } });
      }
      if (e.publish) {
        // the gateway's progress texts of a publish (spec §13.13 API)
        const progress = e.polls < 2 ? 'Starting your workspace…' : e.polls < 3 ? 'Finding the build…' : 'Copying files: 40 of 96 (6 of 14 MB)…';
        if (e.polls < 5) return json(res, 200, { operation: { ...e.op, progress } });
        if (s.publishFail) {
          const error = { code: 'outdated', message: 'your workspace runs an older halugraph', hint: 'Restart the workspace to publish.' };
          return json(res, 200, { operation: { ...e.op, state: 'failed', endedAt: new Date().toISOString(), progress: undefined, error } });
        }
        const pub = s.me.publish;
        const compile = e.publish.compile === 'latest' ? '20261002-112233' : e.publish.compile;
        const before = pub.sites.find((x) => x.projectId === e.publish.projectId);
        const x = { projectId: e.publish.projectId, slug: e.slug, url: `${pub.siteUrl}${e.slug}/`, compile, publishedAt: new Date().toISOString(), bytes: 9.6 * MB, files: 41, isDefault: before?.isDefault ?? false };
        pub.sites = [...pub.sites.filter((y) => y !== before), x];
        if (e.publish.makeDefault) {
          for (const y of pub.sites) y.isDefault = y === x;
          pub.defaultProjectId = x.projectId;
        }
        syncSites(s.me);
        const project = s.me.projects.find((y) => y.id === e.publish.projectId);
        return json(res, 200, { operation: { ...e.op, state: 'done', endedAt: new Date().toISOString(), progress: undefined, project, site: project?.site ?? x } });
      }
      if (e.template) {
        // the gateway's texts of a create from a template (spec §13.8)
        const progress = e.polls < 2 ? 'Starting your workspace…' : `Downloading the template “${e.template.title}”…`;
        if (s.templateMode === 'hold' || e.polls < 4) return json(res, 200, { operation: { ...e.op, progress } });
        if (s.templateMode === 'fail') {
          const error = {
            code: 'template-unavailable',
            message: `the template “${e.template.title}” could not be downloaded`,
            hint: 'Try again in a minute. If it keeps failing, tell the administrator — its repository may have moved or become private.',
          };
          return json(res, 200, { operation: { ...e.op, state: 'failed', endedAt: new Date().toISOString(), progress: undefined, error } });
        }
      }
      if (e.polls < 4) return json(res, 200, { operation: { ...e.op, progress: e.polls < 2 ? 'Starting your workspace…' : 'Creating the project…' } });
      const p = project(e.slug);
      if (!s.me.projects.some((x) => x.slug === e.slug)) s.me.projects.push(p);
      return json(res, 200, { operation: { ...e.op, state: 'done', project: p } });
    }
    if ((m = /^\/_\/api\/projects\/([^/]+)\/(rename|trash|stop|preview\/rotate|target)$/.exec(path))) {
      const p = s.me.projects.find((x) => x.slug === m[1]);
      if (!p) return json(res, 404, { error: 'no such project' });
      if (m[2] === 'stop') p.running = false;
      if (m[2] === 'rename') p.slug = body.to;
      if (m[2] === 'trash') {
        s.me.projects = s.me.projects.filter((x) => x !== p);
        if (s.me.publish) s.me.publish.sites = s.me.publish.sites.filter((x) => x.projectId !== p.id); // the trash unpublishes
      }
      syncSites(s.me);
      if (m[2] === 'preview/rotate') p.previewBaseUrl = 'https://r3w2n7m4q6p5x2ay.halugraph-preview.com/preview/';
      if (m[2] === 'target') {
        const r = s.repos.find((x) => x.id === body.repoId);
        if (r) p.target = { owner: r.owner, repo: r.repo, htmlUrl: r.htmlUrl };
        else delete p.target;
      }
      return json(res, 200, { project: p });
    }
    if (method === 'POST' && path === '/_/api/logout') return json(res, 200, { ok: true });
    if (method === 'POST') return json(res, 200, { ok: true });
    if (method === 'DELETE') return json(res, 200, { ok: true });
    return json(res, 404, { error: 'not found' });
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    try {
      if (path.startsWith('/__mock/reset')) {
        state = fixture(url.searchParams.get('variant') ?? 'default');
        return json(res, 200, { ok: true });
      }
      if (path.startsWith('/_/api/') || path === '/_/auth/password') return await api(req, res, path);
      if (path.startsWith('/_/dash/')) {
        const rel = normalize(decodeURIComponent(path.slice('/_/dash/'.length)));
        const file = join(dashDir, rel);
        if (!file.startsWith(dashDir + sep) || !existsSync(file) || !statSync(file).isFile()) {
          res.writeHead(404);
          return res.end();
        }
        res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'cache-control': 'public, max-age=31536000, immutable' });
        return res.end(readFileSync(file));
      }
      if (path === '/alice/' || path === '/_/admin/' || path === '/_/signin' || path === '/_/signup') return page(res, path);
      // (installers) the gateway's own public pages, rendered by pages.ts under their own headers
      const publicUrl = `http://hlg.localhost:${port}`;
      const ctx = { publicUrl, auth: state.me.auth === 'password' ? 'password' : 'github', version: DL_RELEASE, og: null, downloads: state.downloads ? dlView(publicUrl) : null };
      const send = (p) => {
        res.writeHead(p.status, { ...p.headers, 'content-length': String(Buffer.byteLength(p.body)) });
        return res.end(p.body);
      };
      if (path === '/') return send(landingPage(ctx));
      if (path === '/_/download' && ctx.downloads) return send(downloadsPage(ctx));
      if (path === '/favicon.svg') {
        res.writeHead(200, { 'content-type': 'image/svg+xml' });
        return res.end(SITE_ICON_SVG);
      }
      if (path === '/favicon.ico') {
        res.writeHead(200, { 'content-type': 'image/x-icon' });
        return res.end(Buffer.from(FAVICON_ICO_BASE64, 'base64'));
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    } catch (e) {
      json(res, 500, { error: String(e) });
    }
  });
  return new Promise((r) =>
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      r({ port, close: () => new Promise((c) => server.close(c)) });
    }),
  );
}

// ------------------------------------------------------------------------------------------- scenes

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Each scene: [name, variant, path, action(page) → screenshots, options?]. `options.statuses`: HTTP statuses the scene
 * provokes on purpose (a wrong password's 401 …) — Chromium logs each as a console error, which is then not a problem.
 */
const ZIP_FILE = (size) => ({ name: 'Neon Synth-20261002-1200.zip', mimeType: 'application/zip', buffer: Buffer.alloc(size, 7) });
async function openZip(p, slug = 'neon-synth') {
  await p.getByRole('button', { name: `More actions for ${slug}` }).click();
  await p.getByRole('menuitem', { name: 'Download .zip…' }).click();
  const dlg = p.getByTestId('zip-download-dialog');
  await dlg.waitFor();
  return dlg;
}
/** (featured) The card's thumbnails are `loading="lazy"`: bring each into view, then wait until every one has loaded. */
async function loadThumbnails(p, card) {
  const imgs = card.locator('img');
  const n = await imgs.count();
  for (let i = 0; i < n; i++) await imgs.nth(i).scrollIntoViewIfNeeded();
  await p.waitForFunction(() => [...document.querySelectorAll('[data-testid="admin-featured"] img')].every((i) => i.complete && i.naturalWidth > 0));
}
async function openUpload(p, size = 3 * MB) {
  await p.getByRole('button', { name: 'New project', exact: true }).click();
  const dlg = p.getByRole('dialog', { name: 'New project' });
  await dlg.getByRole('radio', { name: 'Upload a .zip' }).check();
  await dlg.getByTestId('zip-file').setInputFiles(ZIP_FILE(size));
  return dlg;
}
/** *(mobile first)* In the phone form: open that screen of the bottom bar; nothing on a desktop, where every card is on the page. */
async function go(p, screen) {
  const tab = p.getByRole('navigation', { name: 'Screens' }).getByRole('button', { name: new RegExp(`^${screen}(,|$)`) });
  const { width, height } = p.viewportSize();
  if (Math.min(width, height) <= 480) await tab.waitFor();
  if ((await tab.count()) > 0) await tab.click();
}
const inPhoneForm = async (p) => (await p.getByRole('navigation', { name: 'Screens' }).count()) > 0;

const SCENES = [
  ['zip-menu', 'default', '/alice/', async (p, shot) => {
    await p.getByRole('button', { name: 'More actions for neon-synth' }).click();
    await p.getByRole('menuitem', { name: 'Download .zip…' }).waitFor();
    await shot();
  }],
  ['zip-download', 'default', '/alice/', async (p, shot) => {
    const dlg = await openZip(p);
    await p.locator('[data-testid="zip-download-dialog"][data-state="ready"]').waitFor();
    await shot();
  }],
  ['zip-download-starting', 'zip-slow', '/alice/', async (p, shot) => {
    await openZip(p, 'ideas-board');
    await shot();
  }],
  ['zip-download-agent-files', 'zip-agent', '/alice/', async (p, shot) => {
    await openZip(p);
    await p.locator('[data-testid="zip-download-dialog"][data-state="ready"]').waitFor();
    await shot();
    await p.getByTestId('zip-download-button').scrollIntoViewIfNeeded();
    await shot({ suffix: 'end' });
  }],
  ['zip-download-too-large', 'zip-large', '/alice/', async (p, shot) => {
    await openZip(p);
    await p.locator('[data-testid="zip-download-dialog"][data-state="ready"]').waitFor();
    await shot();
  }],
  ['zip-download-no-history', 'zip-nogit', '/alice/', async (p, shot) => {
    await openZip(p);
    await p.locator('[data-testid="zip-download-dialog"][data-state="ready"]').waitFor();
    await shot();
  }],
  ['zip-download-refused', 'zip-refused', '/alice/', async (p, shot) => {
    await openZip(p);
    await p.locator('[data-testid="zip-download-dialog"][data-state="ready"]').waitFor();
    await p.getByTestId('zip-download-button').click();
    await p.getByTestId('zip-error').waitFor();
    await shot();
  }, { statuses: [429] }],
  ['new-project-upload-chosen', 'default', '/alice/', async (p, shot) => {
    await openUpload(p);
    await shot();
  }],
  ['new-project-upload-too-large', 'upload-small', '/alice/', async (p, shot) => {
    await openUpload(p, Math.round(1.6 * MB));
    await p.getByTestId('zip-file-problem').waitFor();
    await shot();
  }],
  ['new-project-uploading', 'upload-hold', '/alice/', async (p, shot) => {
    const cdp = await p.context().newCDPSession(p);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 1_000_000 });
    const dlg = await openUpload(p, 6 * MB);
    await dlg.getByRole('button', { name: 'Create' }).click();
    await p.locator('[data-testid="new-project-progress"][data-phase="uploading"]').waitFor({ timeout: 15_000 });
    await p.waitForFunction(() => /Uploading .*… [1-9][0-9]? %/.test(document.querySelector('[data-testid="new-project-progress"]')?.textContent ?? ''), null, { timeout: 15_000 });
    await shot();
  }],
  ['new-project-upload-unpacking', 'upload-unpack', '/alice/', async (p, shot) => {
    const dlg = await openUpload(p);
    await dlg.getByRole('button', { name: 'Create' }).click();
    await p.locator('[data-testid="new-project-progress"][data-phase="unpacking"]').waitFor({ timeout: 15_000 });
    await shot();
  }],
  ['new-project-upload-warnings', 'upload-warn', '/alice/', async (p, shot) => {
    const dlg = await openUpload(p);
    await dlg.getByRole('button', { name: 'Create' }).click();
    await p.getByTestId('new-project-done').waitFor({ timeout: 15_000 });
    await shot();
  }],
  ['new-project-upload-warnings-hidden', 'upload-warn', '/alice/', async (p, shot) => {
    // Hide after the upload: the toast counts the warnings, the Projects card keeps them until Close
    const dlg = await openUpload(p);
    await dlg.getByRole('button', { name: 'Create' }).click();
    await p.locator('[data-testid="new-project-progress"][data-phase="unpacking"]').waitFor({ timeout: 15_000 });
    await dlg.getByRole('button', { name: 'Hide' }).click();
    await p.getByTestId('op-warnings').waitFor({ timeout: 15_000 });
    await p.getByTestId('toast').waitFor();
    await shot();
  }],
  ['new-project-upload-failed', 'upload-fail', '/alice/', async (p, shot) => {
    const dlg = await openUpload(p);
    await dlg.getByRole('button', { name: 'Create' }).click();
    await dlg.getByRole('alert').waitFor({ timeout: 15_000 });
    await shot();
  }],
  ['dashboard', 'default', '/alice/', async (p, shot) => shot({ fullPage: true })],
  // (mobile first) each screen of the phone form, and Back; on a desktop the Settings card
  ['phone-screens', 'warn', '/alice/', async (p, shot) => {
    if (!(await inPhoneForm(p))) return shot({ element: p.getByTestId('settings'), suffix: 'settings-card' });
    for (const screen of ['Workspace', 'Publishing', 'Settings']) {
      await go(p, screen);
      await shot({ fullPage: true, suffix: screen.toLowerCase() });
    }
    await p.goBack();
    await p.getByTestId('projects').waitFor();
    await p.getByRole('button', { name: 'New project', exact: true }).click();
    await p.getByRole('dialog', { name: 'New project' }).waitFor();
    await p.goBack();
    await p.getByRole('dialog', { name: 'New project' }).waitFor({ state: 'detached' });
    await shot({ suffix: 'after-back' });
  }],
  ['phone-always', 'default', '/alice/', async (p, shot) => {
    await go(p, 'Settings');
    await p.getByRole('radio', { name: 'Always' }).check();
    await p.getByRole('navigation', { name: 'Screens' }).waitFor();
    await go(p, 'Projects');
    await shot();
    await go(p, 'Settings');
    await p.getByRole('radio', { name: 'Never' }).check();
    await p.getByRole('navigation', { name: 'Screens' }).waitFor({ state: 'detached' });
    await shot({ suffix: 'never' });
  }, { phoneOff: true }],
  ['signup', 'cdkeys', '/_/signup', async (p, shot) => {
    await p.getByRole('heading', { name: 'Create your halugraph account' }).waitFor();
    await shot({ fullPage: true });
    await p.getByRole('button', { name: 'Create account' }).click();
    await shot({ fullPage: true, suffix: 'mistakes' });
  }],
  ['dashboard-warn-outdated', 'warn', '/alice/', async (p, shot) => shot({ fullPage: true })],
  ['dashboard-full-stopped', 'full', '/alice/', async (p, shot) => shot({ fullPage: true })],
  ['dashboard-empty', 'empty', '/alice/', async (p, shot) => shot({ fullPage: true })],
  [
    'new-project',
    'default',
    '/alice/',
    async (p, shot) => {
      await p.getByRole('button', { name: 'New project', exact: true }).click();
      const dlg = p.getByRole('dialog', { name: 'New project' });
      await dlg.getByRole('textbox', { name: 'Project name' }).fill('Bad Name');
      await shot();
      await dlg.getByRole('textbox', { name: 'Project name' }).fill('granular-pad');
      await dlg.getByRole('textbox', { name: 'Title (optional)' }).fill('Granular pad');
      await dlg.getByRole('button', { name: 'Create' }).click();
      await p.getByTestId('running-op').waitFor();
      await shot({ suffix: 'progress' });
      await p.getByTestId('toast').waitFor({ timeout: 15_000 });
      await shot({ suffix: 'done' });
    },
  ],
  [
    // New project → Start from (spec §13.8): the choice, the copy note; Create → the progress in the dialog; Hide → the card
    'new-project-template',
    'template-hold',
    '/alice/',
    async (p, shot) => {
      await p.getByRole('button', { name: 'New project', exact: true }).click();
      const dlg = p.getByRole('dialog', { name: 'New project' });
      await dlg.getByRole('textbox', { name: 'Project name' }).fill('hello-world');
      await dlg.getByRole('radio', { name: 'haluworld' }).check();
      await shot();
      await dlg.getByRole('button', { name: 'Create' }).click();
      await dlg.getByTestId('new-project-progress').getByText('Downloading the template “haluworld”…').waitFor({ timeout: 15_000 });
      await shot({ suffix: 'progress' });
      await dlg.getByRole('button', { name: 'Hide' }).click();
      await p.getByTestId('running-op').waitFor();
      await shot({ suffix: 'hidden' });
    },
  ],
  [
    'new-project-template-failed',
    'template-fail',
    '/alice/',
    async (p, shot) => {
      await p.getByRole('button', { name: 'New project', exact: true }).click();
      const dlg = p.getByRole('dialog', { name: 'New project' });
      await dlg.getByRole('textbox', { name: 'Project name' }).fill('hello-world');
      await dlg.getByRole('radio', { name: 'haluworld' }).check();
      await dlg.getByRole('textbox', { name: 'Title (optional)' }).fill('Hello, world');
      await dlg.getByRole('button', { name: 'Create' }).click();
      await dlg.getByRole('alert').waitFor({ timeout: 15_000 });
      await shot();
    },
  ],
  [
    'import',
    'default',
    '/alice/',
    async (p, shot) => {
      await p.getByRole('button', { name: 'New project from GitHub' }).click();
      const dlg = p.getByRole('dialog', { name: 'New project from GitHub' });
      await dlg.getByRole('radio', { name: /Ideas_Board/ }).click();
      await shot();
    },
  ],
  [
    'push-target',
    'default',
    '/alice/',
    async (p, shot) => {
      await p.getByTestId('project-row').filter({ hasText: 'Ideas board' }).getByRole('button', { name: 'Connect a repository' }).click().catch(async () => {
        // narrow layouts hide the target column: use the menu
        await p.getByRole('button', { name: 'More actions for ideas-board' }).click();
        await p.getByRole('menuitem', { name: 'Push target…' }).click();
      });
      const dlg = p.getByRole('dialog', { name: 'Push target of ideas-board' });
      await dlg.getByRole('radio').first().waitFor();
      await shot();
    },
  ],
  [
    'push-target-authorize',
    'unauthorized',
    '/alice/?target=ideas-board',
    async (p, shot) => {
      await p.getByRole('dialog', { name: 'Push target of ideas-board' }).waitFor();
      await shot();
    },
  ],
  [
    'push-target-bound',
    'default',
    '/alice/',
    async (p, shot) => {
      await p.getByRole('button', { name: 'More actions for neon-synth' }).click();
      await p.getByRole('menuitem', { name: 'Push target…' }).click();
      await p.getByRole('dialog', { name: 'Push target of neon-synth' }).waitFor();
      await shot();
    },
  ],
  [
    // the deep link (GitRemoteInfo.github.targetUrl, back from a re-authorization) opens on the repository list
    'push-target-deeplink',
    'default',
    '/alice/?target=neon-synth',
    async (p, shot) => {
      const dlg = p.getByRole('dialog', { name: 'Push target of neon-synth' });
      await dlg.getByRole('radio').first().waitFor();
      await shot();
    },
  ],
  [
    'push-target-deeplink-unknown',
    'default',
    '/alice/?target=gone-project',
    async (p, shot) => {
      await p.getByTestId('toast').waitFor();
      await shot();
    },
  ],
  [
    'preview-link',
    'default',
    '/alice/',
    async (p, shot) => {
      if (await inPhoneForm(p)) {
        await p.getByRole('button', { name: 'More actions for neon-synth' }).click();
        await p.getByRole('menuitem', { name: 'Preview link…' }).click();
      } else await p.getByRole('button', { name: 'Preview link of neon-synth' }).click();
      await p.getByRole('dialog', { name: 'Preview link of neon-synth' }).waitFor();
      await shot();
      await p.getByRole('button', { name: 'Rotate link…' }).click();
      await p.getByRole('dialog', { name: 'Rotate the preview link?' }).waitFor();
      await shot({ suffix: 'rotate' });
    },
  ],
  // (spec §13.13) publishing: the site dialog in both states, the progress and the result, unpublish, a problem, the card
  [
    'site-dialog',
    'default',
    '/alice/',
    async (p, shot) => {
      await p.getByRole('button', { name: 'More actions for neon-synth' }).click();
      await p.getByRole('menuitem', { name: 'Published site…' }).click();
      const dlg = p.getByRole('dialog', { name: 'Published site of neon-synth' });
      await dlg.waitFor();
      await shot();
      await dlg.getByTestId('site-unpublish').click();
      await p.getByRole('dialog', { name: 'Unpublish neon-synth?' }).waitFor();
      await shot({ suffix: 'unpublish' });
    },
  ],
  [
    'site-dialog-publish',
    'default',
    '/alice/',
    async (p, shot) => {
      await p.getByRole('button', { name: 'More actions for ideas-board' }).click();
      await p.getByRole('menuitem', { name: 'Published site…' }).click();
      const dlg = p.getByRole('dialog', { name: 'Publish ideas-board' });
      await dlg.waitFor();
      await shot();
      await dlg.getByRole('button', { name: 'Publish latest build' }).click();
      await dlg.getByTestId('site-progress').waitFor();
      await shot({ suffix: 'progress' });
      // done: the dialog names the build, and turns into the published one (its title changes with /me)
      const after = p.getByRole('dialog', { name: 'Published site of ideas-board' });
      await after.getByTestId('site-published').waitFor({ timeout: 15_000 });
      await shot({ suffix: 'done' });
    },
  ],
  [
    'site-dialog-failed',
    'publish-fail',
    '/alice/',
    async (p, shot) => {
      await p.getByRole('button', { name: 'More actions for neon-synth' }).click();
      await p.getByRole('menuitem', { name: 'Published site…' }).click();
      const dlg = p.getByRole('dialog', { name: 'Published site of neon-synth' });
      await dlg.getByRole('button', { name: 'Republish latest build' }).click();
      await dlg.getByRole('button', { name: 'Restart workspace' }).waitFor({ timeout: 15_000 });
      await shot();
    },
  ],
  [
    'site-dialog-problem',
    'publish-problem',
    '/alice/',
    async (p, shot) => {
      await shot({ fullPage: true, suffix: 'dashboard' });
      await p.getByRole('button', { name: 'More actions for ideas-board' }).click();
      await p.getByRole('menuitem', { name: 'Published site…' }).click();
      await p.getByRole('dialog', { name: 'Publish ideas-board' }).waitFor();
      await shot();
    },
  ],
  [
    'published-sites-card',
    'default',
    '/alice/',
    async (p, shot) => {
      await go(p, 'Publishing');
      const card = p.getByTestId('published-sites');
      await card.scrollIntoViewIfNeeded();
      await shot();
      await card.getByRole('button', { name: 'Unpublish old-demo' }).click();
      await p.getByRole('dialog', { name: 'Unpublish old-demo?' }).waitFor();
      await shot({ suffix: 'orphan' });
    },
  ],
  [
    'project-menu-and-trash',
    'default',
    '/alice/',
    async (p, shot) => {
      await p.getByRole('button', { name: 'More actions for drum-machine' }).click();
      await p.getByRole('menuitem', { name: 'Rename…' }).waitFor();
      await shot({ suffix: 'menu' });
      await p.getByRole('menuitem', { name: 'Move to trash…' }).click();
      const dlg = p.getByRole('dialog', { name: 'Move drum-machine to the trash' });
      await dlg.getByRole('textbox').fill('drum-mach');
      await shot({ suffix: 'trash' });
    },
  ],
  [
    'sign-out-everywhere',
    'default',
    '/alice/',
    async (p, shot) => {
      await go(p, 'Settings');
      await p.getByRole('button', { name: 'Sign out everywhere' }).click();
      await p.getByRole('dialog', { name: 'Sign out everywhere?' }).waitFor();
      await shot();
    },
  ],
  // (installers, spec §13.14 Downloads) the public pages without and with the release's downloads
  ['landing', 'default', '/', async (p, shot) => shot({ fullPage: true })],
  ['landing-downloads', 'downloads', '/', async (p, shot) => shot({ fullPage: true })],
  ['landing-downloads-password', 'password-downloads', '/', async (p, shot) => shot({ fullPage: true })],
  ['download-page', 'downloads', '/_/download', async (p, shot) => shot({ fullPage: true })],
  ['dashboard-downloads', 'downloads', '/alice/', async (p, shot) => {
    await go(p, 'Workspace');
    await shot({ fullPage: true });
  }],
  // (auth: password, spec §13.3) the sign-in page and the dashboard without GitHub; the sign-in page of a release with
  // downloads (spec §13.14): only the sign-in — the downloads are the landing page's
  [
    'signin',
    'password-downloads',
    '/_/signin?return=%2Falice%2Fneon-synth%2F',
    async (p, shot) => {
      await p.getByRole('heading', { name: 'Sign in to halugraph' }).waitFor();
      if ((await p.getByTestId('downloads').count()) !== 0 || (await p.locator('#hlg-downloads').count()) !== 0) throw new Error('the sign-in page shows downloads');
      await shot();
      await p.getByRole('textbox', { name: 'Login' }).fill('alice');
      await p.getByLabel('Password').fill('alice-demo');
      await shot({ suffix: 'filled' });
    },
  ],
  [
    'signin-wrong',
    'default',
    '/_/signin',
    async (p, shot) => {
      await p.getByRole('textbox', { name: 'Login' }).fill('alice');
      await p.getByLabel('Password').fill('not-it');
      await p.getByRole('button', { name: 'Sign in' }).click();
      await p.getByRole('alert').waitFor();
      await shot();
    },
    { statuses: [401] },
  ],
  [
    'signin-rate-limited',
    'default',
    '/_/signin',
    async (p, shot) => {
      await p.getByRole('textbox', { name: 'Login' }).fill('locked');
      await p.getByLabel('Password').fill('x');
      await p.getByLabel('Password').press('Enter');
      await p.getByRole('alert').waitFor();
      await shot();
    },
    { statuses: [429] },
  ],
  [
    'signin-paused',
    'default',
    '/_/signin',
    async (p, shot) => {
      await p.getByRole('textbox', { name: 'Login' }).fill('paused');
      await p.getByLabel('Password').fill('x');
      await p.getByRole('button', { name: 'Sign in' }).click();
      await p.getByRole('alert').waitFor();
      await shot();
    },
    { statuses: [503] },
  ],
  [
    // the whole way under the CSP: sign in, then the dashboard of a deployment without GitHub
    'signin-to-dashboard',
    'password',
    '/_/signin?return=%2Falice%2F',
    async (p, shot) => {
      await p.getByRole('textbox', { name: 'Login' }).fill('alice');
      await p.getByLabel('Password').fill('alice-demo');
      await p.getByRole('button', { name: 'Sign in' }).click();
      await p.waitForURL('**/alice/');
      await p.getByTestId('workspace').waitFor({ state: 'attached', timeout: 15_000 });
      await shot({ fullPage: true });
    },
  ],
  [
    'dashboard-password',
    'password',
    '/alice/',
    async (p, shot) => {
      await shot({ fullPage: true });
      await p.getByRole('button', { name: 'More actions for drum-machine' }).click();
      await p.getByRole('menuitem', { name: 'Rename…' }).waitFor();
      await shot({ suffix: 'menu' });
    },
  ],
  ['dashboard-password-empty', 'password-empty', '/alice/', async (p, shot) => shot({ fullPage: true })],
  // (spec §13.3 Sign-up with a CD-Key) the Password card (empty, a wrong password, done) and the admin's CD-Keys
  [
    'dashboard-password-card',
    'cdkeys',
    '/alice/',
    async (p, shot) => {
      await go(p, 'Settings');
      const card = p.getByTestId('password');
      await shot({ fullPage: true });
      await card.getByLabel('Current password').fill('not this one');
      await card.getByLabel('New password', { exact: true }).fill('nine char');
      await card.getByRole('button', { name: 'Show the new password' }).click();
      await card.getByRole('button', { name: 'Change password' }).click();
      await shot({ element: card, suffix: 'weak' });
      await card.getByRole('textbox', { name: 'New password' }).fill('another long password');
      await card.getByRole('button', { name: 'Change password' }).click();
      await card.getByText('That is not your current password').waitFor();
      await shot({ element: card, suffix: 'wrong' });
      await card.getByLabel('Current password').fill('alice-demo');
      await card.getByRole('button', { name: 'Change password' }).click();
      await card.getByRole('status').waitFor();
      await shot({ element: card, suffix: 'done' });
    },
    { statuses: [403] },
  ],
  [
    'admin-cdkeys',
    'cdkeys',
    '/_/admin/',
    async (p, shot) => {
      await go(p, 'Users');
      await p.getByTestId('admin-user').first().waitFor({ state: 'attached' });
      const card = p.getByTestId('admin-cdkeys');
      await shot({ fullPage: true });
      await card.getByRole('button', { name: /^friends-1/ }).click();
      await shot({ element: card, suffix: 'open' });
    },
  ],
  [
    'admin-cdkeys-problem',
    'cdkeys-problem',
    '/_/admin/',
    async (p, shot) => {
      await go(p, 'Users');
      await p.getByTestId('admin-user').first().waitFor({ state: 'attached' });
      await shot({ element: p.getByTestId('admin-cdkeys') });
      await shot({ fullPage: true, suffix: 'page' });
    },
  ],
  // (halugraph AI, spec §13.17) the dashboard's card (today's use, the reset; used up) and the admin's card and column
  [
    'dashboard-ai',
    'ai',
    '/alice/',
    async (p, shot) => {
      await go(p, 'Workspace');
      const card = p.getByTestId('halugraph-ai');
      await card.scrollIntoViewIfNeeded();
      await shot();
      await shot({ element: card, suffix: 'card' });
    },
  ],
  [
    'dashboard-ai-used-up',
    'ai-used-up',
    '/alice/',
    async (p, shot) => {
      await go(p, 'Workspace');
      const card = p.getByTestId('halugraph-ai');
      await card.scrollIntoViewIfNeeded();
      await shot();
      await shot({ element: card, suffix: 'card' });
    },
  ],
  [
    'admin-ai',
    'ai',
    '/_/admin/',
    async (p, shot) => {
      await p.getByTestId('admin-user').first().waitFor({ state: 'attached' });
      const card = p.getByTestId('admin-ai');
      await card.scrollIntoViewIfNeeded();
      await shot();
      await shot({ element: card, suffix: 'card' });
      await go(p, 'Users');
      await shot({ element: p.getByTestId('users'), suffix: 'users' });
    },
  ],
  [
    'admin-ai-off',
    'ai-off',
    '/_/admin/',
    async (p, shot) => {
      await p.getByTestId('admin-user').first().waitFor({ state: 'attached' });
      await shot({ element: p.getByTestId('admin-ai') });
    },
  ],
  [
    'admin-ai-unreachable',
    'ai-unreachable',
    '/_/admin/',
    async (p, shot) => {
      await p.getByTestId('admin-user').first().waitFor({ state: 'attached' });
      await shot({ element: p.getByTestId('admin-ai') });
    },
  ],
  [
    'dashboard-ai-unreachable',
    'ai-unreachable',
    '/alice/',
    async (p, shot) => {
      await go(p, 'Workspace');
      await shot({ element: p.getByTestId('halugraph-ai') });
    },
  ],
  [
    'admin',
    'default',
    '/_/admin/',
    async (p, shot) => {
      await p.getByTestId('admin-user').first().waitFor({ state: 'attached' });
      await p.getByTestId('audit-row').first().waitFor({ state: 'attached' });
      await shot({ fullPage: true });
      await go(p, 'Users');
      if (await inPhoneForm(p)) await shot({ fullPage: true, suffix: 'users' });
      await go(p, 'Audit log');
      await p.getByRole('button', { name: 'Load older' }).click();
      await p.waitForFunction(() => document.querySelectorAll('[data-testid="audit-row"]').length > 10);
      await shot({ fullPage: true, suffix: 'older' });
    },
  ],
  [
    'admin-sites',
    'default',
    '/_/admin/',
    async (p, shot) => {
      await go(p, 'Sites');
      // (spec §13.13) the admin's Published sites: a host change, an orphan, a quarantined snapshot, a block
      const card = p.getByTestId('admin-sites');
      await card.getByTestId('admin-site').first().waitFor();
      await card.scrollIntoViewIfNeeded();
      await shot();
      await card.getByRole('button', { name: 'Unpublish bob/drum-kit' }).click();
      const confirm = p.getByRole('dialog', { name: 'Unpublish https://bob.halugraph.cc/drum-kit/?' });
      await confirm.getByRole('textbox').fill('malware report from a visitor');
      await shot({ suffix: 'unpublish' });
      await confirm.getByRole('button', { name: 'Unpublish' }).click();
      await confirm.waitFor({ state: 'detached' });
      await card.getByRole('button', { name: 'Block publishing of bob' }).first().click();
      await p.getByRole('dialog', { name: 'Block bob?' }).waitFor();
      await shot({ suffix: 'block' });
    },
  ],
  [
    'admin-sites-damaged',
    'sites-damaged',
    '/_/admin/',
    async (p, shot) => {
      await go(p, 'Sites');
      const card = p.getByTestId('admin-sites');
      await card.getByRole('alert').waitFor();
      await card.scrollIntoViewIfNeeded();
      await shot();
    },
  ],
  // (featured, spec §13.16) the Artist profile card, the Featured chips, a featured work's site dialog, the admin's card
  [
    'artist-card',
    'featured',
    '/alice/',
    async (p, shot) => {
      await go(p, 'Publishing');
      const card = p.getByTestId('artist');
      await card.getByRole('textbox', { name: 'Homepage' }).fill('https://alice-moreau.example/works');
      await card.scrollIntoViewIfNeeded();
      await shot();
      await shot({ element: card, suffix: 'card' });
    },
  ],
  [
    'artist-card-error',
    'default',
    '/alice/',
    async (p, shot) => {
      await go(p, 'Publishing');
      const card = p.getByTestId('artist');
      await card.getByRole('textbox', { name: 'Artist name' }).fill('Security Team');
      await card.getByRole('textbox', { name: 'Homepage' }).fill('http://alice-moreau.example/');
      await card.scrollIntoViewIfNeeded();
      await shot({ element: card });
    },
  ],
  [
    'artist-optout-confirm',
    'featured',
    '/alice/',
    async (p, shot) => {
      await go(p, 'Publishing');
      await p.getByTestId('artist').getByRole('switch', { name: "Don't feature my works" }).click();
      await p.getByRole('dialog', { name: "Don't feature my works" }).waitFor();
      await shot();
    },
  ],
  [
    'projects-featured-chip',
    'featured',
    '/alice/',
    async (p, shot) => {
      await p.getByTestId('project-site-featured').nth(1).waitFor();
      await shot();
      await shot({ element: p.getByTestId('projects'), suffix: 'card' });
    },
  ],
  [
    'site-dialog-featured',
    'featured',
    '/alice/',
    async (p, shot) => {
      await p.getByRole('button', { name: 'More actions for neon-synth' }).click();
      await p.getByRole('menuitem', { name: 'Published site…' }).click();
      const dlg = p.getByRole('dialog', { name: 'Published site of neon-synth' });
      await dlg.getByTestId('site-featured').waitFor();
      await shot();
      await dlg.getByTestId('site-unpublish').click();
      await p.getByRole('dialog', { name: 'Unpublish neon-synth?' }).waitFor();
      await shot({ suffix: 'unpublish' });
    },
  ],
  [
    'admin-featured',
    'default',
    '/_/admin/',
    async (p, shot) => {
      await go(p, 'Sites');
      const card = p.getByTestId('admin-featured');
      await card.getByTestId('admin-featured-pin').first().waitFor();
      await loadThumbnails(p, card);
      await card.scrollIntoViewIfNeeded();
      await shot();
      await shot({ element: card, suffix: 'card' });
      // the Published sites rows: the pin toggles, titles and shown names
      await shot({ element: p.getByTestId('admin-sites'), suffix: 'sites' });
    },
  ],
  [
    'admin-featured-search',
    'default',
    '/_/admin/',
    async (p, shot) => {
      await go(p, 'Sites');
      const card = p.getByTestId('admin-featured');
      const search = card.getByRole('searchbox', { name: 'Find a published work' });
      await search.scrollIntoViewIfNeeded();
      await search.fill('room');
      const refused = card.getByRole('button', { name: 'Pin hank/quiet-room' }); // off (aria-disabled) but hoverable and focusable
      if (await inPhoneForm(p)) await refused.dispatchEvent('touchstart'); // a finger's tap lasts; Playwright's ends at once
      else await refused.hover();
      await p.getByRole('tooltip').waitFor();
      await shot();
      await search.fill('');
      await p.mouse.move(2, 2);
      await loadThumbnails(p, card);
      await shot({ element: card, suffix: 'all' });
    },
  ],
  [
    'admin-unpin-undo',
    'default',
    '/_/admin/',
    async (p, shot) => {
      await go(p, 'Sites');
      const card = p.getByTestId('admin-featured');
      await card.getByRole('button', { name: 'Unpin erin/tiles' }).click();
      await p.getByTestId('featured-undo').waitFor();
      await shot();
      await p.getByTestId('featured-undo').getByRole('button', { name: 'Undo' }).click();
      await card.locator('[data-testid="admin-featured-pin"][data-slug="tiles"]').waitFor();
      await p.getByTestId('toast').waitFor();
      await shot({ suffix: 'undone' });
    },
  ],
  [
    'admin-featured-unknown',
    'featured-unknown',
    '/_/admin/',
    async (p, shot) => {
      await go(p, 'Sites');
      const card = p.getByTestId('admin-featured');
      await card.getByRole('alert').waitFor();
      await card.scrollIntoViewIfNeeded();
      await shot();
    },
  ],
  [
    'admin-featured-damaged',
    'featured-damaged',
    '/_/admin/',
    async (p, shot) => {
      await go(p, 'Sites');
      const card = p.getByTestId('admin-featured');
      await card.getByRole('alert').waitFor();
      await card.scrollIntoViewIfNeeded();
      await shot();
    },
  ],
  [
    'admin-acl-invalid',
    'acl-invalid',
    '/_/admin/',
    async (p, shot) => {
      await p.getByTestId('acl').waitFor();
      await shot();
    },
  ],
  [
    'admin-stop-confirm',
    'default',
    '/_/admin/',
    async (p, shot) => {
      await go(p, 'Users');
      await p.getByRole('button', { name: 'Stop workspace of alice' }).click();
      await p.getByRole('dialog').waitFor();
      await shot();
    },
  ],
];

async function main() {
  const o = parseArgs(process.argv.slice(2));
  let tempBuild = null;
  let dashDir = o.dashDir;
  if (!dashDir) {
    tempBuild = mkdtempSync(join(tmpdir(), 'hlg-dash-shots-'));
    const { build } = await import('vite');
    await build({ configFile: join(REPO, 'vite.dashboard.config.ts'), logLevel: 'warn', build: { outDir: join(tempBuild, 'dashboard'), emptyOutDir: true } });
    dashDir = join(tempBuild, 'dashboard');
  }
  if (!existsSync(join(dashDir, 'index.html'))) fail(`no dashboard build in ${dashDir}`);
  dashDir = resolve(dashDir);
  const mock = await startMock(dashDir);
  const browser = await chromium.launch();
  const problems = [];
  const files = [];
  let failed = 0;
  try {
    for (const theme of o.themes) {
      for (const size of o.sizes) {
        const [width, height] = size.split('x').map(Number);
        const dir = join(o.outDir, `${theme}-${size}`);
        mkdirSync(dir, { recursive: true });
        let n = 0;
        for (const [name, variant, path, act, sceneOpts = {}] of SCENES) {
          n++;
          if (o.only && !o.only.test(name)) continue;
          await fetch(`http://127.0.0.1:${mock.port}/__mock/reset?variant=${variant}`);
          // (mobile first) a phone's size is a phone: a finger, the viewport tag, a phone's screen
          const phone = Math.min(width, height) <= 480;
          const context = await browser.newContext({ viewport: { width, height }, screen: { width, height }, colorScheme: theme, deviceScaleFactor: 1, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
          await context.addInitScript((t) => {
            try {
              localStorage.setItem('halugraph.theme', t);
            } catch {
              // storage unavailable
            }
            document.addEventListener('securitypolicyviolation', (e) => console.error(`CSP violation: ${e.violatedDirective} ${e.blockedURI}`));
          }, theme);
          // a full-page picture changes the emulated screen and pointer for a moment; a real phone's never change
          if (phone) {
            await context.addInitScript(([w, h]) => {
              Object.defineProperties(window.screen, { width: { value: w }, height: { value: h } });
              const real = window.matchMedia.bind(window);
              window.matchMedia = (q) => (q === '(pointer: coarse)' ? { matches: true, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} } : real(q));
            }, [width, height]);
          }
          const page = await context.newPage();
          const expected = new RegExp(`^Failed to load resource: the server responded with a status of (${(sceneOpts.statuses ?? []).join('|') || 'none'}) `);
          page.on('console', (m) => {
            const noSignup = m.location().url.endsWith('/_/api/admin/cdkeys') && / 404 /.test(m.text()); // no `signup:`: no card
            if (m.type() === 'error' && !noSignup && !expected.test(m.text())) problems.push(`${theme}-${size} ${name}: console: ${m.text()}`);
          });
          page.on('pageerror', (e) => problems.push(`${theme}-${size} ${name}: page error: ${e.message}`));
          /** `opts.element`: a locator to picture alone (a tall card), else the viewport or `fullPage`. */
          const shot = async (opts = {}) => {
            await sleep(250); // transitions settle
            if (phone && !sceneOpts.phoneOff && (await page.locator('#root').count()) > 0) for (const p of await page.evaluate(phoneAudit)) problems.push(`${theme}-${size} ${name}${opts.suffix ? `-${opts.suffix}` : ''}: ${p}`);
            const file = join(dir, `${String(n).padStart(2, '0')}-${name}${opts.suffix ? `-${opts.suffix}` : ''}.png`);
            if (opts.element) {
              // the sticky header would cover the top of a card taller than the window
              await page.evaluate(() => document.querySelectorAll('header').forEach((h) => (h.style.position = 'static')));
              await opts.element.screenshot({ path: file });
              await page.evaluate(() => document.querySelectorAll('header').forEach((h) => (h.style.position = '')));
            } else await page.screenshot({ path: file, fullPage: opts.fullPage ?? false });
            files.push(file);
          };
          try {
            await page.goto(`http://hlg.localhost:${mock.port}${path}`, { waitUntil: 'networkidle' });
            if (path.startsWith('/alice/')) await page.getByTestId('workspace').waitFor({ state: 'attached', timeout: 15_000 }); // by test id: an open dialog hides the rest from ARIA
            await act(page, shot);
            console.log(`screenshots-cloud: ${theme}-${size} ${name} ✓`);
          } catch (e) {
            failed++;
            console.error(`screenshots-cloud: ${theme}-${size} ${name} failed: ${e.message.split('\n')[0]}`);
          } finally {
            await context.close();
          }
        }
      }
    }
  } finally {
    await browser.close();
    await mock.close();
    if (tempBuild) rmSync(tempBuild, { recursive: true, force: true });
  }
  writeFileSync(join(o.outDir, 'index.md'), `# halugraph cloud dashboard screenshots\n\n${files.map((f) => `- ${relative(o.outDir, f)}`).join('\n')}\n`);
  for (const p of problems) console.error(`screenshots-cloud: ${p}`);
  console.log(`screenshots-cloud: ${files.length} pictures in ${o.outDir}${failed ? `, ${failed} scene(s) failed` : ''}${problems.length ? `, ${problems.length} problem(s)` : ''}`);
  process.exit(failed || problems.length ? 1 : 0);
}

main().catch((e) => {
  console.error(`screenshots-cloud: ${e?.stack ?? e}`);
  process.exit(1);
});
