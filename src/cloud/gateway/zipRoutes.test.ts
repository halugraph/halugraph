import http, { type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { CLOUD_ROUTES, DOWNLOAD_URL_PREFIX, ZIP_ROUTE_KEYS } from '../../shared/cloudApi';
import { ZIP_DOWNLOAD_LIMITS, ZIP_STEM_RE, ZIP_STREAM_LIMITS } from '../../shared/zipRules';
import { zipRefusalText } from '../../shared/zipText';
import { createRateLimiter } from '../auth/rateLimit';
import { ZipWorkspaceError, type ProjectRecord, type RateLimiter } from '../contracts';
import { fakeDeps, fakeSupervisor, generatedStream, heldStream, invokeRoute, profile, session, testConfig, type FakeSupervisor } from '../testing/serviceFakes';
import { apiRoutesWith } from './apiRoutes';
import { createOperationStore, servicesState } from './operations';
import { HttpError, sendError, sendHttpError } from './respond';
import { RouteTable } from './router';
import { retainedArrayBuffers, waitForStall } from '../testing/harness';
import { createWorkspaceManager } from './workspaces';
import { asZipCheck, zipRoutes, zipRoutesWith, type ZipRouteOptions } from './zipRoutes';

const GIB = 1024 ** 3;
const MIB = 1024 * 1024;
const skipWin = process.platform === 'win32';
const rec = (id: string, slug: string): ProjectRecord => ({ id, slug, previewId: 'p'.repeat(16), createdAt: '2026-09-01T00:00:00.000Z' });
/** The manual clock starts at 2026-10-01T10:00:00Z: the stem's stamp. */
const STAMP = '20261001-1000';

interface Setup {
  opts?: ZipRouteOptions;
  supervisor?: FakeSupervisor;
  /** The `download-bytes` budget in MB (default 10 000). */
  budgetMb?: number;
  /** A rate limiter without peek / charge (a test fake). */
  plainRate?: boolean;
}

function setup(o: Setup = {}) {
  const config = testConfig({ limits: { ...testConfig().limits, ...(o.budgetMb !== undefined ? { downloadGbPerDay: o.budgetMb / 1000 } : {}) } });
  const base = fakeDeps({
    config,
    users: [
      profile(1, 'alice', 1, [rec('aaaaaaaaaaaa', 'synth'), rec('bbbbbbbbbbbb', 'drums')]),
      profile(2, 'bob', 2, [rec('cccccccccccc', 'synth')]),
      profile(3, 'carol', 3, [rec('dddddddddddd', 'x')]),
      profile(4, 'dave', 4, [rec('eeeeeeeeeeee', 'y')]),
    ],
  });
  const supervisor = o.supervisor ?? fakeSupervisor({ synth: {}, drums: {}, x: {}, y: {} });
  const operations = createOperationStore(base.clock);
  const workspaces = createWorkspaceManager({
    config: base.config,
    clock: base.clock,
    wsd: base.wsd,
    users: base.users,
    audit: base.audit,
    log: base.log,
    acl: base.acl,
    operations,
    supervisorClient: () => supervisor,
    hostProbe: { memAvailableBytes: async () => 20 * GIB, diskFreeBytes: async () => 500 * GIB, loadAvg: () => [0, 0, 0] },
    pollIntervalMs: 0,
    readyTimeoutMs: 200,
    readyPollMs: 10,
  });
  const activity: number[] = [];
  const note = workspaces.noteUserActivity.bind(workspaces);
  workspaces.noteUserActivity = (id: number) => {
    activity.push(id);
    note(id);
  };
  const budget = o.budgetMb ?? 10_000;
  const limiter = createRateLimiter(base.clock, { rules: { 'download-bytes': { capacity: budget, refillPerSec: budget / 86_400 } } });
  const rateCalls: string[] = [];
  const rate: RateLimiter = o.plainRate
    ? { take: (b, k, cost) => (rateCalls.push(`take ${b} ${k} ${cost ?? 1}`), limiter.take(b, k, cost)) }
    : {
        take: (b, k, cost) => (rateCalls.push(`take ${b} ${k} ${cost ?? 1}`), limiter.take(b, k, cost)),
        peek: (b, k, cost) => (rateCalls.push(`peek ${b} ${k} ${cost ?? 1}`), limiter.peek(b, k, cost)),
        charge: (b, k, cost) => (rateCalls.push(`charge ${b} ${k} ${cost}`), limiter.charge(b, k, cost)),
      };
  const deps = { ...base, workspaces, operations, rate };
  const routes = zipRoutesWith({ tickMs: 5, ...o.opts })(deps);
  const all = [...routes, ...apiRoutesWith({ zipTickMs: 5 })(deps)];
  const user = async (id: number) => (await base.users.get(id))!;
  const call = async (method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, as = 1) => invokeRoute(all, { method, path, user: await user(as), body });
  /** What download-bytes holds now for a user (MB). */
  const budgetLeft = (id = 1) => limiter.charge('download-bytes', String(id), 0).left;
  const audits = () => base.audit.entries.filter((e) => e.event === 'project-downloaded').map((e) => `${e.target} ${e.result} ${e.reason ?? ''}`.trim());
  const mint = async (slug = 'synth', history = true, as = 1) => {
    const r = await call('POST', `/api/projects/${slug}/download`, { history }, as);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    return r.json as { url: string; file: string };
  };
  return { deps, base, routes, all, supervisor, operations, workspaces, activity, limiter, rateCalls, call, user, budgetLeft, audits, mint, clock: base.clock, config };
}

type T = ReturnType<typeof setup>;

/** The routes behind a real HTTP server (real sockets, backpressure, destroyed responses); `x-user` / `x-session` say who asks. */
async function serve(t: T) {
  const table = new RouteTable(t.all);
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url!, 'http://halugraph.test');
      const m = table.match('gateway', req.method!, url.pathname.replace(/^\/_/, ''));
      if (!m || !('route' in m)) {
        if (m && 'allowed' in m) return sendError(res, 405, 'not here', undefined, undefined, { allow: m.allowed.join(', ') });
        return sendError(res, 404, 'not found');
      }
      const uid = Number(req.headers['x-user'] ?? 1);
      const sid = String(req.headers['x-session'] ?? `s-${uid}`);
      const user = await t.user(uid);
      let body: unknown;
      if (m.route.body === 'json') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const text = Buffer.concat(chunks).toString('utf8');
        body = text === '' ? undefined : JSON.parse(text);
      }
      try {
        await m.route.handle({ req, res, url, requestId: 'r', clientIp: '203.0.113.9', session: { ...session(uid), publicId: sid }, user, body, params: m.params });
      } catch (e) {
        if (res.headersSent) res.destroy();
        else if (e instanceof HttpError) sendHttpError(res, e);
        else sendError(res, 500, String(e));
      }
    })();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close: async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

interface Download {
  status: Promise<{ status: number; headers: IncomingHttpHeaders }>;
  /** Resolves once the body ended (`ended`) or broke (`ended: false`). */
  done: Promise<{ received: number; ended: boolean; text: string }>;
  received(): number;
  pause(): void;
  resume(): void;
  destroy(): void;
}

/** A browser's GET of a download (counts the bytes; keeps the first 64 KiB as text). */
function fetchDownload(port: number, path: string, o: { user?: number; session?: string; method?: string } = {}): Download {
  let received = 0;
  let res: http.IncomingMessage | null = null;
  let resolveStatus!: (v: { status: number; headers: IncomingHttpHeaders }) => void;
  const status = new Promise<{ status: number; headers: IncomingHttpHeaders }>((r) => (resolveStatus = r));
  const kept: Buffer[] = [];
  let keptBytes = 0;
  const req = http.request({ host: '127.0.0.1', port, path: `/_${path}`, method: o.method ?? 'GET', headers: { 'x-user': String(o.user ?? 1), ...(o.session ? { 'x-session': o.session } : {}) }, agent: false });
  const done = new Promise<{ received: number; ended: boolean; text: string }>((resolve) => {
    const finish = (ended: boolean) => resolve({ received, ended, text: Buffer.concat(kept).toString('utf8') });
    req.on('response', (r) => {
      res = r;
      resolveStatus({ status: r.statusCode!, headers: r.headers });
      r.on('data', (c: Buffer) => {
        received += c.length;
        if (keptBytes < 65536) {
          kept.push(c);
          keptBytes += c.length;
        }
      });
      r.on('end', () => finish(true));
      r.on('aborted', () => finish(false));
      r.on('error', () => finish(false));
      r.on('close', () => finish(r.complete));
    });
    req.on('error', () => finish(false));
  });
  req.end();
  return {
    status,
    done,
    received: () => received,
    pause: () => res?.pause(),
    resume: () => res?.resume(),
    destroy: () => req.destroy(),
  };
}

/** Wait (real time) until `cond` holds. */
async function until(cond: () => boolean, ms = 5000): Promise<void> {
  await vi.waitFor(() => expect(cond()).toBe(true), { timeout: ms, interval: 5 });
}

/** Let a few ticks of the watcher run (real time). */
const ticks = (n = 6) => new Promise((r) => setTimeout(r, n * 5 + 20));

describe('project archive routes: structure (spec §13.15 API)', () => {
  it('serves the ZIP_ROUTE_KEYS routes, auth user, scope gateway; the upload takes a raw body, the download none', () => {
    const t = setup();
    const have = t.routes.map((r) => `${r.method} /_${r.path.replace(/:(\w+)/g, '<$1>')}`).sort();
    expect(have).toEqual(ZIP_ROUTE_KEYS.map((k) => CLOUD_ROUTES[k]).sort());
    expect(t.routes.map((r) => [r.method, r.scope, r.auth, r.body])).toEqual([
      ['POST', 'gateway', 'user', 'json'],
      ['POST', 'gateway', 'user', 'json'],
      ['GET', 'gateway', 'user', 'none'],
      ['PUT', 'gateway', 'user', 'raw'],
    ]);
    expect(zipRoutes).toBeTypeOf('function');
    expect(DOWNLOAD_URL_PREFIX).toBe('/_/api/downloads/');
  });
});

describe('asZipCheck: the workspace\'s check is untrusted (spec §13.15)', () => {
  const good = { tree: { entries: 3, bytes: 300 }, history: { entries: 9, bytes: 900 }, limits: { entries: 1, bytes: 1 } };

  it('keeps the known fields of the right types; the limits are the gateway\'s own', () => {
    expect(asZipCheck(good)).toEqual({ tree: { entries: 3, bytes: 300 }, history: { entries: 9, bytes: 900 }, limits: { ...ZIP_DOWNLOAD_LIMITS } });
    expect(asZipCheck({ ...good, history: null, historyProblem: 'nested', reflogsOmitted: true, windowsNames: 2 })).toEqual({
      tree: { entries: 3, bytes: 300 },
      history: null,
      historyProblem: 'nested',
      reflogsOmitted: true,
      windowsNames: 2,
      limits: { ...ZIP_DOWNLOAD_LIMITS },
    });
  });

  it('drops unknown fields, wrong types, a configSecrets field (gone in r4), unknown problems and reasons', () => {
    const v = asZipCheck({ ...good, configSecrets: true, file: 'evil.zip', extra: 1, historyProblem: 'bogus', reflogsOmitted: 'yes', windowsNames: -1, agentFiles: { changed: 'x', count: 1 } });
    expect(v).toEqual({ tree: good.tree, history: good.history, limits: { ...ZIP_DOWNLOAD_LIMITS } });
  });

  it('refuses a check that is not one: no tree, sizes that are not safe whole numbers, a history of the wrong shape', () => {
    for (const bad of [null, 'x', [], {}, { tree: { entries: 1 } }, { tree: { entries: -1, bytes: 1 } }, { tree: { entries: 1.5, bytes: 1 } }, { tree: { entries: 2 ** 60, bytes: 1 } }, { tree: good.tree, history: 'x' }, { tree: good.tree, history: { entries: 'a', bytes: 1 } }]) {
      expect(asZipCheck(bad), JSON.stringify(bad)).toBeNull();
    }
    expect(asZipCheck({ tree: good.tree })).toMatchObject({ history: null });
  });

  it('skipped: at most 20 paths of at most 1024 characters with a known reason; skippedCount at least that many', () => {
    const skipped = Array.from({ length: 21 }, (_, i) => ({ path: `p${i}`, why: 'special-file' }));
    const v = asZipCheck({ ...good, skipped, skippedCount: 21 })!;
    expect(v.skipped).toHaveLength(20);
    expect(v.skippedCount).toBe(21);
    const w = asZipCheck({ ...good, skipped: [{ path: 'x'.repeat(1025), why: 'special-file' }, { path: 'ok', why: 'bogus' }, { path: 'fine', why: 'unsafe-name' }, 'junk'], skippedCount: 0 })!;
    expect(w.skipped).toEqual([{ path: 'fine', why: 'unsafe-name' }]);
    expect(w.skippedCount).toBe(1);
  });

  it('agentFiles through asAgentFilesInfo, only with a count above 0', () => {
    expect(asZipCheck({ ...good, agentFiles: { changed: ['.claude/settings.json'], count: 3, source: 'evil' } })!.agentFiles).toEqual({ changed: ['.claude/settings.json'], count: 3 });
    expect(asZipCheck({ ...good, agentFiles: { changed: [], count: 0 } })!.agentFiles).toBeUndefined();
    expect(asZipCheck({ ...good, agentFiles: { changed: Array.from({ length: 30 }, (_, i) => `p${i}`), count: 30 } })!.agentFiles!.changed).toHaveLength(20);
  });
});

describe.skipIf(skipWin)('POST /_/api/projects/<slug>/download/check — cloud mode is Linux-only (spec §13)', () => {
  it('starts the workspace (user activity) and answers the check with the gateway\'s file name and limits', async () => {
    const t = setup();
    const r = await t.call('POST', '/api/projects/synth/download/check', {});
    expect(r.status).toBe(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect(r.json).toEqual({ file: `synth-${STAMP}.zip`, tree: { entries: 3, bytes: 3000 }, history: { entries: 10, bytes: 5000 }, limits: { ...ZIP_DOWNLOAD_LIMITS } });
    expect(t.deps.wsd.ensures).toHaveLength(1);
    expect(t.activity).toContain(1);
    expect(t.supervisor.calls.filter((c) => c.method === 'zipCheck').map((c) => c.args)).toEqual([['synth']]);
  });

  it('404 for a project that is not the user\'s; 400 for an unknown field', async () => {
    const t = setup();
    expect((await t.call('POST', '/api/projects/nope/download/check', {})).status).toBe(404);
    expect((await t.call('POST', '/api/projects/drums/download/check', {}, 2)).status).toBe(404);
    expect((await t.call('POST', '/api/projects/synth/download/check', { history: true })).status).toBe(400);
  });

  it('503 outdated for a supervisor without the zip routes; 502 for an invalid answer; 504 after the deadline', async () => {
    const old = setup({ supervisor: fakeSupervisor({ synth: {} }, { preZip: true }) });
    const r = await old.call('POST', '/api/projects/synth/download/check', {});
    expect(r.status).toBe(503);
    expect(r.json.code).toBe('outdated');
    const t = setup({ opts: { checkTimeoutMs: 50 } });
    t.supervisor.hooks.zipCheck = async () => ({ tree: 'lots' });
    expect((await t.call('POST', '/api/projects/synth/download/check', {})).status).toBe(502);
    let aborted = false;
    t.supervisor.hooks.zipCheck = (_slug, signal) =>
      new Promise(() => {
        signal?.addEventListener('abort', () => (aborted = true));
      });
    const slow = await t.call('POST', '/api/projects/synth/download/check', {});
    expect(slow.status).toBe(504);
    expect(slow.json.error).toBe('Counting the files took too long — try again.');
    expect(aborted).toBe(true);
    // the workspace's own words never reach the user
    t.supervisor.hooks.zipCheck = async () => {
      throw Object.assign(new Error('<script>phish</script> call 555'), { status: 500 });
    };
    const bad = await t.call('POST', '/api/projects/synth/download/check', {});
    expect(bad.status).toBe(502);
    expect(JSON.stringify(bad.json)).not.toContain('phish');
  });

  it('503 "your workspace is starting — try again in a moment" when the workspace takes longer than the wait', async () => {
    const t = setup({ opts: { readyMs: 30 } });
    t.deps.wsd.hooks.ensure = () => new Promise(() => {});
    const r = await t.call('POST', '/api/projects/synth/download/check', {});
    expect(r.status).toBe(503);
    expect(r.json).toMatchObject({ error: 'your workspace is starting — try again in a moment', code: 'starting' });
    expect(r.headers['retry-after']).toBeDefined();
  });
});

describe.skipIf(skipWin)('POST /_/api/projects/<slug>/download — the mint (spec §13.15)', () => {
  it('answers {url, file}: url under /_/api/downloads/ with a 43-character token, file <slug ≤ 32>-<yyyymmdd>-<hhmm>.zip (UTC); audit start first', async () => {
    const t = setup();
    const r = await t.mint();
    expect(r.url).toMatch(/^\/_\/api\/downloads\/[A-Za-z0-9_-]{43}$/);
    expect(r.file).toBe(`synth-${STAMP}.zip`);
    expect(ZIP_STEM_RE.test(r.file.slice(0, -4))).toBe(true);
    expect(t.audits()).toEqual(['synth ok started (with history)']);
    await t.mint('synth', false);
    expect(t.audits()[1]).toBe('synth ok started (without history)');
  });

  it('the stem: the slug cut to 32 with every trailing "-" removed (also "--" at 31–32), the stamp in UTC', async () => {
    // "--" at characters 31–32: the cut keeps both, and both go
    const long = 'abcdefghijklmnopqrstuvwxyz0123--tail';
    expect(long.slice(30, 32)).toBe('--');
    const t = setup();
    await t.base.users.update(1, (p) => {
      p.projects.ffffffffffff = rec('ffffffffffff', long);
      return p;
    });
    t.supervisor.projectsBySlug.set(long, { running: false, token: 'x'.repeat(43) });
    t.clock.set(Date.parse('2026-12-31T23:59:59.999Z'));
    const r = await t.mint(long);
    expect(r.file).toBe('abcdefghijklmnopqrstuvwxyz0123-20261231-2359.zip');
  });

  it('reuses the user\'s check of the last 10 minutes (no second supervisor call); at 10 min + 1 ms, or after a gateway restart, it checks again', async () => {
    const t = setup();
    const checks = () => t.supervisor.calls.filter((c) => c.method === 'zipCheck').length;
    expect((await t.call('POST', '/api/projects/synth/download/check', {})).status).toBe(200);
    expect(checks()).toBe(1);
    t.clock.advance(ZIP_STREAM_LIMITS.checkReuseMs);
    await t.mint();
    expect(checks()).toBe(1);
    t.clock.advance(1);
    await t.mint();
    expect(checks()).toBe(2);
    // a gateway restart (a new module) forgets every kept check
    const again = zipRoutesWith({ tickMs: 5 })(t.deps);
    const r = await invokeRoute(again, { method: 'POST', path: '/api/projects/synth/download', user: await t.user(1), body: { history: true } });
    expect(r.status).toBe(200);
    expect(checks()).toBe(3);
    // another user's or another project's check is never reused
    await t.mint('drums');
    expect(checks()).toBe(4);
  });

  it('400 for a body that is not {history: boolean}; 404 for another user\'s project', async () => {
    const t = setup();
    for (const body of [{}, { history: 'yes' }, { history: true, x: 1 }, { history: null }]) expect((await t.call('POST', '/api/projects/synth/download', body)).status, JSON.stringify(body)).toBe(400);
    expect((await t.call('POST', '/api/projects/drums/download', { history: true }, 2)).status).toBe(404);
  });

  it('409 history-unavailable in the dialog\'s words, 409 zip-too-large from the check\'s numbers (the hint when it fits without)', async () => {
    const t = setup();
    t.supervisor.hooks.zipCheck = async () => ({ tree: { entries: 3, bytes: 3000 }, history: null, historyProblem: 'gitfile' });
    let r = await t.call('POST', '/api/projects/synth/download', { history: true });
    expect(r.status).toBe(409);
    expect(r.json).toMatchObject({ code: 'history-unavailable', error: "This project's history is stored outside its folder (a worktree or a submodule)." });
    expect((await t.call('POST', '/api/projects/drums/download', { history: false })).status).toBe(200);
    t.supervisor.hooks.zipCheck = async () => ({ tree: { entries: 3, bytes: 1_500_000_000 }, history: { entries: 5, bytes: 900_000_000 } });
    r = await t.call('POST', '/api/projects/x/download', { history: true }, 3);
    expect(r.status).toBe(409);
    expect(r.json).toEqual({ code: 'zip-too-large', error: 'the project with its history is 2.4 GB; a download holds at most 2 GB', hint: 'Without history it fits.' });
    expect((await t.call('POST', '/api/projects/x/download', { history: false }, 3)).status).toBe(200);
    t.supervisor.hooks.zipCheck = async () => ({ tree: { entries: 200_001, bytes: 10 }, history: null });
    r = await t.call('POST', '/api/projects/y/download', { history: false }, 4);
    expect(r.json).toMatchObject({ code: 'zip-too-large', error: 'the project has more than 200 000 files; a download holds at most 200 000' });
  });

  it('(review) git metadata too large for a history (the check\'s git-metadata): 409 zip-too-large with the git-metadata sentence, no size made up; without history it downloads', async () => {
    const t = setup();
    t.supervisor.hooks.zipCheck = async () => ({ tree: { entries: 3, bytes: 3000 }, history: null, historyProblem: 'git-metadata' });
    const r = await t.call('POST', '/api/projects/synth/download', { history: true });
    expect(r.status).toBe(409);
    expect(r.json).toEqual({ code: 'zip-too-large', error: "the project's git metadata (references, index and logs) is too large to download with its history", hint: 'Download it without history.' });
    expect(zipRefusalText({ code: 'zip-too-large', rule: 'git-metadata' }, {})).toEqual({ message: r.json.error, hint: r.json.hint });
    expect((await t.call('POST', '/api/projects/synth/download', { history: false })).status).toBe(200);
  });

  it('429 after 20 downloads in an hour (bucket download, Retry-After, the dialog\'s sentence)', async () => {
    const t = setup();
    for (let i = 0; i < 20; i++) await t.mint();
    const r = await t.call('POST', '/api/projects/synth/download', { history: true });
    expect(r.status).toBe(429);
    expect(r.json).toMatchObject({ code: 'cloud-rate-limited', error: 'Too many downloads — try again in 3 minutes.' });
    expect(r.headers['retry-after']).toBe('180');
  });

  it('429 when download-bytes holds less than the size (budget 1 GB, a 1.2 GB check, the bucket not full) — and no mint takes from it', async () => {
    const t = setup({ budgetMb: 1000 });
    t.supervisor.hooks.zipCheck = async () => ({ tree: { entries: 3, bytes: 700_000_000 }, history: { entries: 5, bytes: 500_000_000 } });
    // a passing mint takes nothing: the budget is checked, never taken
    await t.mint();
    expect(t.budgetLeft()).toBe(1000);
    t.limiter.charge('download-bytes', '1', 100);
    const r = await t.call('POST', '/api/projects/synth/download', { history: true });
    expect(r.status).toBe(429);
    expect(r.json).toMatchObject({ code: 'cloud-rate-limited', error: 'Your downloads for today are used up (1 GB a day) — try again in 3 hours.' });
    expect(Number(r.headers['retry-after'])).toBeGreaterThanOrEqual(8640);
    expect(Number(r.headers['retry-after'])).toBeLessThanOrEqual(8641);
    // a refused mint takes nothing either, and costs no download token
    expect(t.budgetLeft()).toBeCloseTo(900, 6);
    expect(t.rateCalls.filter((c) => c.startsWith('take download '))).toHaveLength(1);
    expect(t.rateCalls.filter((c) => c.startsWith('peek download-bytes 1 '))).toEqual(['peek download-bytes 1 1200', 'peek download-bytes 1 1200']);
    expect(t.rateCalls.filter((c) => c.startsWith('charge'))).toEqual([]);
    // without history it fits what is left
    expect((await t.call('POST', '/api/projects/synth/download', { history: false })).status).toBe(200);
  });

  it('a limiter without peek (a test fake): the mint passes the budget', async () => {
    const t = setup({ plainRate: true });
    expect((await t.call('POST', '/api/projects/synth/download', { history: true })).status).toBe(200);
  });

  it('a failing audit write refuses with 503 audit-failed and no token', async () => {
    const t = setup();
    t.base.audit.fail = true;
    const r = await t.call('POST', '/api/projects/synth/download', { history: true });
    expect(r.status).toBe(503);
    expect(r.json).toMatchObject({ code: 'audit-failed' });
    expect(r.json.url).toBeUndefined();
  });
});

describe.skipIf(skipWin)('GET /_/api/downloads/<token> — the download (spec §13.15)', () => {
  it('streams the workspace\'s .zip with the exact headers (attachment, nosniff, the sandbox CSP, no Content-Length); audit done with the bytes', async () => {
    const t = setup();
    const s = await serve(t);
    try {
      const { url, file } = await t.mint();
      const d = fetchDownload(s.port, url.slice(2));
      const st = await d.status;
      expect(st.status).toBe(200);
      expect(st.headers['content-type']).toBe('application/zip');
      expect(st.headers['content-disposition']).toBe(`attachment; filename="${file}"`);
      expect(st.headers['cache-control']).toBe('no-store');
      expect(st.headers['x-content-type-options']).toBe('nosniff');
      expect(st.headers['content-security-policy']).toBe("sandbox; default-src 'none'");
      expect(st.headers['content-length']).toBeUndefined();
      const out = await d.done;
      expect(out.ended).toBe(true);
      expect(out.text).toBe(`PK\u0003\u0004 synth-${STAMP}/ of synth with history`);
      expect(t.supervisor.zipRequests).toEqual([{ slug: 'synth', history: true, folder: `synth-${STAMP}` }]);
      await until(() => t.audits().length === 2);
      expect(t.audits()[1]).toBe(`synth ok done (with history, ${out.received} bytes)`);
      // the bytes sent are charged (the rest at the end)
      expect(t.budgetLeft()).toBeCloseTo(10_000 - out.received / 1e6, 6);
    } finally {
      await s.close();
    }
  });

  it('the token is single use, valid for 60 s (the gateway\'s clock), bound to the session and the user', async () => {
    const t = setup();
    const s = await serve(t);
    try {
      const a = await t.mint();
      expect((await fetchDownload(s.port, a.url.slice(2)).status).status).toBe(200);
      const again = fetchDownload(s.port, a.url.slice(2));
      expect((await again.status).status).toBe(404);
      expect((await again.done).text).toContain('this download link has expired');
      // another session of the same user, and another user: 404 — and the token stays usable by its own session
      const b = await t.mint();
      expect((await fetchDownload(s.port, b.url.slice(2), { session: 's-other' }).status).status).toBe(404);
      expect((await fetchDownload(s.port, b.url.slice(2), { user: 2 }).status).status).toBe(404);
      expect((await fetchDownload(s.port, b.url.slice(2)).status).status).toBe(200);
      // 60 s: just before works, at 60 s it expired
      const c = await t.mint();
      t.clock.advance(59_999);
      expect((await fetchDownload(s.port, c.url.slice(2)).status).status).toBe(200);
      const e = await t.mint();
      t.clock.advance(60_000);
      expect((await fetchDownload(s.port, e.url.slice(2)).status).status).toBe(404);
      // malformed and unknown tokens
      for (const bad of ['x', 'A'.repeat(43), 'A'.repeat(44), '%2e%2e']) expect((await fetchDownload(s.port, `/api/downloads/${bad}`).status).status, bad).toBe(404);
    } finally {
      await s.close();
    }
  });

  it('bound to the project id: a rename after the mint keeps working (the minted name stays), a trashed project → 404', async () => {
    const t = setup();
    const s = await serve(t);
    try {
      const a = await t.mint();
      await t.base.users.update(1, (p) => {
        p.projects.aaaaaaaaaaaa.slug = 'synth2';
        return p;
      });
      t.supervisor.projectsBySlug.set('synth2', { running: false, token: 'x'.repeat(43) });
      const d = fetchDownload(s.port, a.url.slice(2));
      expect((await d.status).headers['content-disposition']).toBe(`attachment; filename="synth-${STAMP}.zip"`);
      await d.done;
      expect(t.supervisor.zipRequests.at(-1)).toEqual({ slug: 'synth2', history: true, folder: `synth-${STAMP}` });
      const b = await t.mint('drums');
      await t.base.users.update(1, (p) => {
        delete p.projects.bbbbbbbbbbbb;
        return p;
      });
      expect((await fetchDownload(s.port, b.url.slice(2)).status).status).toBe(404);
    } finally {
      await s.close();
    }
  });

  it('HEAD and other methods → 405', async () => {
    const t = setup();
    const s = await serve(t);
    try {
      const a = await t.mint();
      const head = fetchDownload(s.port, a.url.slice(2), { method: 'HEAD' });
      expect((await head.status).status).toBe(405);
      expect((await fetchDownload(s.port, a.url.slice(2), { method: 'DELETE' }).status).status).toBe(405);
      // the token was not spent by them
      expect((await fetchDownload(s.port, a.url.slice(2)).status).status).toBe(200);
    } finally {
      await s.close();
    }
  });

  it('slots: a third stream of a user and a seventh in all → 409 busy without spending the token', async () => {
    const t = setup();
    const held: ReturnType<typeof heldStream>[] = [];
    t.supervisor.hooks.zip = async (_slug, _o, signal) => {
      const h = heldStream(signal);
      held.push(h);
      h.push(10);
      return h.stream;
    };
    const s = await serve(t);
    try {
      const open: Download[] = [];
      for (let i = 0; i < 2; i++) open.push(fetchDownload(s.port, (await t.mint('synth', true, 1)).url.slice(2), { user: 1 }));
      await Promise.all(open.map((d) => d.status));
      const third = await t.call('POST', '/api/projects/drums/download', { history: true });
      expect(third.status).toBe(409);
      expect(third.json).toMatchObject({ code: 'busy', error: 'another download is still running — try again when it is done' });
      // the mint passed earlier (a slot freed meanwhile): its token waits while the slots are full
      const early = await t.mint('synth', true, 2);
      for (const [u, slug] of [[2, 'synth'], [3, 'x'], [3, 'x'], [4, 'y']] as const) open.push(fetchDownload(s.port, (await t.mint(slug, true, u)).url.slice(2), { user: u }));
      await Promise.all(open.map((d) => d.status));
      expect(held).toHaveLength(6);
      const seventh = fetchDownload(s.port, early.url.slice(2), { user: 2 });
      expect((await seventh.status).status).toBe(409);
      expect((await seventh.done).text).toContain('halugraph is busy with other downloads');
      held[0].end();
      await open[0].done;
      await until(() => t.audits().some((a) => a.includes('done')));
      const later = fetchDownload(s.port, early.url.slice(2), { user: 2 });
      expect((await later.status).status).toBe(200);
      for (const h of held) h.end();
      held.at(-1)?.end();
    } finally {
      await s.close();
    }
  });

  it('a refusal of the workspace before the first byte is JSON in the gateway\'s words: outdated 503, busy 409, history-unavailable 409, another type 502', async () => {
    const t = setup();
    const s = await serve(t);
    try {
      const cases: [() => Promise<Readable>, number, string | undefined][] = [
        [async () => Promise.reject(new ZipWorkspaceError('outdated', 404)), 503, 'outdated'],
        [async () => Promise.reject(new ZipWorkspaceError('busy', 409)), 409, 'busy'],
        [async () => Promise.reject(new ZipWorkspaceError('history-unavailable', 409, { code: 'history-unavailable', rule: 'reftable' })), 409, 'history-unavailable'],
        [async () => Promise.reject(Object.assign(new Error('<b>evil words</b>'), { status: 500 })), 502, undefined],
        [async () => Object.assign(Readable.from([Buffer.from('<html>')]), { headers: { 'content-type': 'text/html' } }), 502, undefined],
      ];
      for (const [answer, status, code] of cases) {
        t.supervisor.hooks.zip = answer;
        const { url } = await t.mint();
        const d = fetchDownload(s.port, url.slice(2));
        expect((await d.status).status, String(code)).toBe(status);
        const body = await d.done;
        if (code) expect(JSON.parse(body.text).code).toBe(code);
        expect(body.text).not.toContain('evil');
        expect(body.text).not.toContain('<html>');
      }
      await until(() => t.audits().filter((a) => a.includes('failed (with history, upstream)')).length === 5);
    } finally {
      await s.close();
    }
  });

  it('an upstream cut mid-stream destroys the browser\'s response (no clean end): failed (…, upstream); after a rename: project changed', async () => {
    const t = setup();
    let h!: ReturnType<typeof heldStream>;
    t.supervisor.hooks.zip = async (_s, _o, signal) => {
      h = heldStream(signal);
      h.push(1000);
      return h.stream;
    };
    const s = await serve(t);
    try {
      let d = fetchDownload(s.port, (await t.mint()).url.slice(2));
      await d.status;
      await until(() => d.received() === 1000);
      h.fail();
      expect((await d.done).ended).toBe(false);
      await until(() => t.audits().includes('synth failed failed (with history, upstream)'));
      d = fetchDownload(s.port, (await t.mint()).url.slice(2));
      await d.status;
      await until(() => d.received() === 1000);
      await t.base.users.update(1, (p) => {
        p.projects.aaaaaaaaaaaa.slug = 'renamed';
        return p;
      });
      h.fail();
      expect((await d.done).ended).toBe(false);
      await until(() => t.audits().includes('synth failed failed (with history, project changed)'));
    } finally {
      await s.close();
    }
  });

  it('(C-F2) a rename or a trash mid-download in the real order — the workspace cuts the stream first, the profile changes afterwards — is audited failed (…, project changed)', async () => {
    for (const action of ['rename', 'trash'] as const) {
      const t = setup();
      let h!: ReturnType<typeof heldStream>;
      t.supervisor.hooks.zip = async (_s, _o, signal) => {
        h = heldStream(signal);
        h.push(1000);
        return h.stream;
      };
      // the supervisor's rename / trash routes abort the project's streams before they do the work (supervisor.ts)
      const cutFirst = async () => {
        h.fail();
        await until(() => t.audits().some((a) => a.startsWith('synth failed failed (with history,')));
      };
      const rename = t.supervisor.rename.bind(t.supervisor);
      const trash = t.supervisor.trash.bind(t.supervisor);
      t.supervisor.rename = async (slug, to) => (await cutFirst(), rename(slug, to));
      t.supervisor.trash = async (slug) => (await cutFirst(), trash(slug));
      const s = await serve(t);
      try {
        const d = fetchDownload(s.port, (await t.mint()).url.slice(2));
        await d.status;
        await until(() => d.received() === 1000);
        const r = action === 'rename' ? await t.call('POST', '/api/projects/synth/rename', { to: 'renamed' }) : await t.call('POST', '/api/projects/synth/trash', { confirm: 'synth' });
        expect([action, r.status]).toEqual([action, 200]);
        expect((await d.done).ended).toBe(false);
        expect([action, t.audits().filter((a) => a.includes('failed ('))]).toEqual([action, ['synth failed failed (with history, project changed)']]);
      } finally {
        await s.close();
      }
    }
  });

  it('a rename or a trash that fails clears the marks it set: a later, unrelated cut of the same download is audited failed (…, upstream)', async () => {
    for (const action of ['rename', 'trash'] as const) {
      const t = setup();
      let h!: ReturnType<typeof heldStream>;
      t.supervisor.hooks.zip = async (_s, _o, signal) => {
        h = heldStream(signal);
        h.push(1000);
        return h.stream;
      };
      // the workspace refuses (the project runs from a terminal) without cutting the download
      const refuse = async (): Promise<never> => {
        throw Object.assign(new Error('the project is running from a terminal'), { status: 409, code: 'running-elsewhere' });
      };
      t.supervisor.rename = refuse;
      t.supervisor.trash = refuse;
      const s = await serve(t);
      try {
        const d = fetchDownload(s.port, (await t.mint()).url.slice(2));
        await d.status;
        await until(() => d.received() === 1000);
        const r = action === 'rename' ? await t.call('POST', '/api/projects/synth/rename', { to: 'renamed' }) : await t.call('POST', '/api/projects/synth/trash', { confirm: 'synth' });
        expect([action, r.status]).toEqual([action, 409]);
        expect([...(servicesState(t.deps).zipStreams.get('aaaaaaaaaaaa') ?? [])].map((l) => l.changed)).toEqual([false]);
        h.fail();
        expect((await d.done).ended).toBe(false);
        await until(() => t.audits().some((a) => a.includes('failed (')));
        expect([action, t.audits().filter((a) => a.includes('failed ('))]).toEqual([action, ['synth failed failed (with history, upstream)']]);
      } finally {
        await s.close();
      }
    }
  });

  it('a failed rename clears only the marks it set: a download another rename marked first stays project changed', async () => {
    const t = setup();
    let h!: ReturnType<typeof heldStream>;
    t.supervisor.hooks.zip = async (_s, _o, signal) => {
      h = heldStream(signal);
      h.push(1000);
      return h.stream;
    };
    t.supervisor.rename = async () => {
      throw Object.assign(new Error('the project is running from a terminal'), { status: 409, code: 'running-elsewhere' });
    };
    const s = await serve(t);
    try {
      const d = fetchDownload(s.port, (await t.mint()).url.slice(2));
      await d.status;
      await until(() => d.received() === 1000);
      // marked already (another rename or trash on its way)
      const [live] = servicesState(t.deps).zipStreams.get('aaaaaaaaaaaa')!;
      live.changed = true;
      expect((await t.call('POST', '/api/projects/synth/rename', { to: 'renamed' })).status).toBe(409);
      expect(live.changed).toBe(true);
      h.fail();
      expect((await d.done).ended).toBe(false);
      await until(() => t.audits().some((a) => a.includes('failed (')));
      expect(t.audits().filter((a) => a.includes('failed ('))).toEqual(['synth failed failed (with history, project changed)']);
    } finally {
      await s.close();
    }
  });

  it('a rename or a trash that cuts a download before its first byte (the workspace still checking its history) is audited failed (…, project changed)', async () => {
    for (const action of ['rename', 'trash'] as const) {
      const t = setup();
      let cutIt!: () => void;
      let asked!: () => void;
      const waiting = new Promise<void>((r) => (asked = r));
      // the workspace holds the answer (its history check) until a rename or a trash cuts it: no headers ever
      t.supervisor.hooks.zip = (_s, _o, signal) =>
        new Promise<Readable>((_resolve, reject) => {
          cutIt = () => reject(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          asked();
        });
      const cutFirst = async () => {
        cutIt();
        await until(() => t.audits().some((a) => a.startsWith('synth failed failed (with history,')));
      };
      const rename = t.supervisor.rename.bind(t.supervisor);
      const trash = t.supervisor.trash.bind(t.supervisor);
      t.supervisor.rename = async (slug, to) => (await cutFirst(), rename(slug, to));
      t.supervisor.trash = async (slug) => (await cutFirst(), trash(slug));
      const s = await serve(t);
      try {
        const d = fetchDownload(s.port, (await t.mint()).url.slice(2));
        await waiting;
        const r = action === 'rename' ? await t.call('POST', '/api/projects/synth/rename', { to: 'renamed' }) : await t.call('POST', '/api/projects/synth/trash', { confirm: 'synth' });
        expect([action, r.status]).toEqual([action, 200]);
        expect((await d.status).status).toBe(502);
        await d.done;
        expect([action, t.audits().filter((a) => a.includes('failed ('))]).toEqual([action, ['synth failed failed (with history, project changed)']]);
      } finally {
        await s.close();
      }
    }
  });

  it('upstream past the byte cap (the content limit + the slack) → cut, failed (…, upstream)', async () => {
    const t = setup({ opts: { downloadLimits: { bytes: 1000 }, limits: { slackBytes: 2 * MIB } } });
    t.supervisor.hooks.zipCheck = async () => ({ tree: { entries: 1, bytes: 10 }, history: { entries: 1, bytes: 10 } });
    t.supervisor.hooks.zip = async (_s, _o, signal) => generatedStream(8 * MIB, { chunk: 64 * 1024, signal });
    const s = await serve(t);
    try {
      const d = fetchDownload(s.port, (await t.mint()).url.slice(2));
      const out = await d.done;
      expect(out.ended).toBe(false);
      expect(out.received).toBeLessThanOrEqual(2 * MIB + 1000);
      await until(() => t.audits().includes('synth failed failed (with history, upstream)'));
    } finally {
      await s.close();
    }
  });

  it('a browser that goes away: cut (…, browser), the workspace\'s stream stops', async () => {
    const t = setup();
    let h!: ReturnType<typeof heldStream>;
    t.supervisor.hooks.zip = async (_s, _o, signal) => {
      h = heldStream(signal);
      h.push(100);
      return h.stream;
    };
    const s = await serve(t);
    try {
      const d = fetchDownload(s.port, (await t.mint()).url.slice(2));
      await d.status;
      await until(() => d.received() === 100);
      d.destroy();
      await until(() => t.audits().includes('synth failed cut (with history, browser)'));
      expect(h.aborted).toBe(true);
    } finally {
      await s.close();
    }
  });
});

describe.skipIf(skipWin)('the stream rules with the gateway\'s clock (spec §13.15 The gateway does not parse the .zip, D16)', () => {
  async function held(t: T) {
    const box: { h?: ReturnType<typeof heldStream> } = {};
    t.supervisor.hooks.zip = async (_s, _o, signal) => {
      box.h = heldStream(signal);
      return box.h.stream;
    };
    const s = await serve(t);
    const d = fetchDownload(s.port, (await t.mint()).url.slice(2));
    await d.status;
    return { s, d, h: () => box.h! };
  }

  it('silence: upstream silent 120 s while the browser accepts data → cut (silent); 119 s is not', async () => {
    const t = setup();
    const { s, d, h } = await held(t);
    try {
      h().push(10);
      await until(() => d.received() === 10);
      t.clock.advance(ZIP_STREAM_LIMITS.silenceMs - 1000);
      await ticks();
      h().push(10);
      await until(() => d.received() === 20);
      t.clock.advance(ZIP_STREAM_LIMITS.silenceMs);
      expect((await d.done).ended).toBe(false);
      await until(() => t.audits().includes('synth failed cut (with history, silent)'));
      expect(h().aborted).toBe(true);
    } finally {
      await s.close();
    }
  });

  it('a browser paused for 5 minutes is not cut while the upstream waits on it; then the download completes', async () => {
    const t = setup();
    let produced = 0;
    t.supervisor.hooks.zip = async (_s, _o, signal) => generatedStream(256 * MIB, { signal, onRead: (n) => (produced = n) });
    const s = await serve(t);
    try {
      const d = fetchDownload(s.port, (await t.mint()).url.slice(2));
      await d.status;
      d.pause();
      // wait until backpressure holds the upstream: nothing produced for a while
      let last = -1;
      let still = 0;
      await vi.waitFor(
        () => {
          if (produced === last) still++;
          else still = 0;
          last = produced;
          expect(still).toBeGreaterThan(8);
        },
        { timeout: 10_000, interval: 20 },
      );
      expect(produced).toBeLessThan(256 * MIB);
      t.clock.advance(5 * 60_000);
      await ticks(10);
      expect(t.audits().some((a) => a.includes('cut'))).toBe(false);
      d.resume();
      const out = await d.done;
      expect(out).toMatchObject({ ended: true, received: 256 * MIB });
      await until(() => t.audits().includes(`synth ok done (with history, ${256 * MIB} bytes)`));
    } finally {
      await s.close();
    }
  }, 30_000);

  /** A browser that gets `mibPerMinute` each minute for `minutes` (the upstream never silent for 120 s). */
  async function trickle(t: T, x: Awaited<ReturnType<typeof held>>, mibPerMinute: number, minutes: number, from = 0): Promise<number> {
    let total = from;
    for (let i = 0; i < minutes; i++) {
      t.clock.advance(60_000);
      x.h().push(mibPerMinute * MIB);
      total += mibPerMinute * MIB;
      const want = total;
      await until(() => x.d.received() === want);
      await ticks(2);
    }
    return total;
  }

  it('the throughput floor: 30 MiB in a 10-minute period → cut (slow); 40 MiB is not, period after period', async () => {
    const slow = setup();
    const a = await held(slow);
    try {
      a.h().push(1);
      await until(() => a.d.received() === 1);
      // 3 MiB a minute: 1 byte + 27 MiB after nine minutes, 30 MiB at the tenth
      await trickle(slow, a, 3, 9, 1);
      expect(slow.audits().some((x) => x.includes('cut'))).toBe(false);
      slow.clock.advance(60_000);
      a.h().push(3 * MIB - 1);
      expect((await a.d.done).ended).toBe(false);
      await until(() => slow.audits().includes('synth failed cut (with history, slow)'));
    } finally {
      await a.s.close();
    }
    const fine = setup();
    const b = await held(fine);
    try {
      b.h().push(1);
      await until(() => b.d.received() === 1);
      // 4 MiB a minute, for three periods
      const total = await trickle(fine, b, 4, 30, 1);
      expect(fine.audits().some((x) => x.includes('cut'))).toBe(false);
      b.h().end();
      expect((await b.d.done).ended).toBe(true);
      await until(() => fine.audits().includes(`synth ok done (with history, ${total} bytes)`));
    } finally {
      await b.s.close();
    }
  }, 30_000);

  it('a download that ends within 10 minutes is never measured by the floor', async () => {
    const t = setup();
    const { s, d, h } = await held(t);
    try {
      h().push(MIB);
      t.clock.advance(ZIP_STREAM_LIMITS.floorWindowMs - 1);
      await ticks();
      h().end();
      expect((await d.done).ended).toBe(true);
      t.clock.advance(ZIP_STREAM_LIMITS.floorWindowMs);
      await ticks();
      expect(t.audits().at(-1)).toBe(`synth ok done (with history, ${MIB} bytes)`);
    } finally {
      await s.close();
    }
  });

  it('6 hours at most → cut (too long)', async () => {
    const t = setup();
    const { s, d, h } = await held(t);
    try {
      h().push(10);
      await until(() => d.received() === 10);
      t.clock.advance(ZIP_STREAM_LIMITS.maxMs);
      expect((await d.done).ended).toBe(false);
      await until(() => t.audits().includes('synth failed cut (with history, too long)'));
    } finally {
      await s.close();
    }
  });

  it('user activity every 60 s while a stream runs', async () => {
    const t = setup();
    const { s, d, h } = await held(t);
    try {
      h().push(10);
      await until(() => d.received() === 10);
      const before = t.activity.length;
      for (let i = 0; i < 3; i++) {
        t.clock.advance(ZIP_STREAM_LIMITS.activityMs);
        h().push(MIB);
        await ticks();
      }
      expect(t.activity.length - before).toBeGreaterThanOrEqual(3);
      h().end();
      await d.done;
    } finally {
      await s.close();
    }
  });
});

describe.skipIf(skipWin)('the budget is charged with the bytes sent, whatever the workspace reports (spec §13.15 Slots and budget, R4-5)', () => {
  it('a check that says bytes: 0 but a 1.5 GB stream against a 1 GB budget: charged per 64 MiB and cut within 64 MiB past it', async () => {
    const t = setup({ budgetMb: 1000 });
    t.supervisor.hooks.zipCheck = async () => ({ tree: { entries: 1, bytes: 0 }, history: { entries: 1, bytes: 0 } });
    t.supervisor.hooks.zip = async (_s, _o, signal) => generatedStream(1.5e9, { signal });
    const s = await serve(t);
    try {
      const d = fetchDownload(s.port, (await t.mint()).url.slice(2));
      const out = await d.done;
      expect(out.ended).toBe(false);
      await until(() => t.audits().includes('synth failed cut (with history, budget)'));
      const charges = t.rateCalls.filter((c) => c.startsWith('charge download-bytes 1 ')).map((c) => Number(c.split(' ').at(-1)));
      // 64 MiB (67.108864 MB) each, then the rest
      expect(charges.slice(0, -1).every((c) => c === 64 * MIB / 1e6)).toBe(true);
      const total = charges.reduce((a, b) => a + b, 0);
      expect(total).toBeGreaterThan(1000);
      expect(total).toBeLessThanOrEqual(1000 + 64 * MIB / 1e6 + 1e-6);
      expect(out.received).toBeLessThanOrEqual(1e9 + 64 * MIB);
      expect(t.budgetLeft()).toBeLessThan(0);
      // the debt is paid before the next mint passes
      expect((await t.call('POST', '/api/projects/synth/download', { history: true })).status).toBe(429);
    } finally {
      await s.close();
    }
  }, 60_000);

  it('a download cut after ~100 MB costs ~100 MB', async () => {
    const t = setup({ budgetMb: 1000 });
    t.supervisor.hooks.zip = async (_s, _o, signal) => generatedStream(1.5e9, { signal });
    const s = await serve(t);
    try {
      const d = fetchDownload(s.port, (await t.mint()).url.slice(2));
      await until(() => d.received() >= 100e6, 20_000);
      d.destroy();
      await until(() => t.audits().includes('synth failed cut (with history, browser)'));
      const spent = 1000 - t.budgetLeft();
      expect(spent).toBeGreaterThanOrEqual(100);
      expect(spent).toBeLessThan(100 + 64);
    } finally {
      await s.close();
    }
  }, 60_000);
});

describe('the RateLimiter contract for a fake (spec §13.15)', () => {
  it('a limiter without charge charges nothing (the stream still runs)', () => {
    const r: RateLimiter = { take: () => ({ ok: true }) };
    expect(r.charge).toBeUndefined();
  });
});


describe.skipIf(skipWin)('PUT /_/api/operations/<id>/upload — the .zip of a new project (spec §13.15 API step 2)', () => {
  const ZIP = Buffer.alloc(5000, 0x50);
  /** A create from a .zip waiting for its upload; the routes behind a real server. */
  async function waiting(t: T, bytes = ZIP.length, as = 1) {
    const r = await t.call('POST', '/api/projects', { slug: 'hello', upload: { file: 'hello.zip', bytes } }, as);
    expect(r.status, JSON.stringify(r.json)).toBe(202);
    const id = r.json.operation.id as string;
    await vi.waitFor(() => expect(t.operations.get(id, as)).toMatchObject({ uploadUrl: `/_/api/operations/${id}/upload` }), { timeout: 3000 });
    return id;
  }
  const opOf = (t: T, id: string, as = 1) => t.operations.get(id, as) as { state: string; error?: { code: string } } | null;
  const created = (t: T) => t.base.audit.entries.filter((a) => a.event === 'project-created').map((a) => `${a.result} ${a.reason}`);

  interface Put {
    response: Promise<{ status: number; json: unknown } | { error: string }>;
    req: http.ClientRequest;
  }
  /** A browser's PUT: `body` written in pieces; no Content-Length unless given (chunked); `end: false` leaves it open. */
  function put(port: number, id: string, body: Buffer[], o: { user?: number; type?: string | null; length?: number; end?: boolean } = {}): Put {
    const headers: Record<string, string> = { 'x-user': String(o.user ?? 1) };
    if (o.type !== null) headers['content-type'] = o.type ?? 'application/zip';
    if (o.length !== undefined) headers['content-length'] = String(o.length);
    const req = http.request({ host: '127.0.0.1', port, method: 'PUT', path: `/_/api/operations/${id}/upload`, headers, agent: false });
    const response = new Promise<{ status: number; json: unknown } | { error: string }>((resolve) => {
      req.on('response', (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode!, json: text ? JSON.parse(text) : undefined });
        });
        res.on('error', (e) => resolve({ error: e.message }));
      });
      req.on('error', (e) => resolve({ error: e.message }));
    });
    for (const b of body) req.write(b);
    if (o.end !== false) req.end();
    return { response, req };
  }

  it('the type: text/plain, a form type or none → 415 (the waiter stays); another user\'s operation → 404', async () => {
    const t = setup();
    const s = await serve(t);
    try {
      const id = await waiting(t);
      for (const type of ['text/plain', 'multipart/form-data; boundary=x', 'application/x-www-form-urlencoded', null]) {
        const r = await put(s.port, id, [ZIP], { type }).response;
        expect(r, String(type)).toMatchObject({ status: 415 });
      }
      expect(await put(s.port, id, [ZIP], { user: 2 }).response).toMatchObject({ status: 404 });
      expect(await put(s.port, 'op_unknown', [ZIP]).response).toMatchObject({ status: 404 });
      // still waiting: the right one goes through
      expect(await put(s.port, id, [ZIP]).response).toMatchObject({ status: 200 });
      await vi.waitFor(() => expect(opOf(t, id)?.state).toBe('done'));
    } finally {
      await s.close();
    }
  });

  it('an operation that waits for no upload → 409 not-waiting (a template create, a finished one, a second PUT)', async () => {
    const t = setup();
    const s = await serve(t);
    try {
      const plain = await t.call('POST', '/api/projects', { slug: 'plain' });
      expect(await put(s.port, plain.json.operation.id, [ZIP]).response).toMatchObject({ status: 409, json: { code: 'not-waiting' } });
      const id = await waiting(t);
      expect(await put(s.port, id, [ZIP]).response).toMatchObject({ status: 200 });
      expect(await put(s.port, id, [ZIP]).response).toMatchObject({ status: 409, json: { code: 'not-waiting' } });
    } finally {
      await s.close();
    }
  });

  it('no Content-Length and a chunked body of exactly the bytes → accepted; the operation then unpacks', async () => {
    const t = setup();
    const s = await serve(t);
    try {
      const id = await waiting(t);
      const r = await put(s.port, id, [ZIP.subarray(0, 1000), ZIP.subarray(1000, 4999), ZIP.subarray(4999)]).response;
      expect(r).toMatchObject({ status: 200, json: { operation: { id, progress: 'Unpacking and checking hello.zip…' } } });
      expect(t.supervisor.uploads).toMatchObject([{ bytes: 5000, sha256: createHash('sha256').update(ZIP).digest('hex') }]);
      await vi.waitFor(() => expect(opOf(t, id)?.state).toBe('done'));
    } finally {
      await s.close();
    }
  });

  it('a Content-Length other than the bytes → 400 before a byte is read (the waiter stays); equal → accepted', async () => {
    const t = setup();
    const s = await serve(t);
    try {
      const id = await waiting(t);
      expect(await put(s.port, id, [Buffer.alloc(4999)], { length: 4999 }).response).toMatchObject({ status: 400 });
      expect(t.supervisor.calls.filter((c) => c.method === 'saveUpload')).toEqual([]);
      expect(await put(s.port, id, [ZIP], { length: 5000 }).response).toMatchObject({ status: 200 });
    } finally {
      await s.close();
    }
  });

  it('a longer chunked body is cut; a chunked body short of the bytes → upload-failed; the name is free again', async () => {
    for (const body of [Buffer.alloc(9000), Buffer.alloc(4000)]) {
      const t = setup();
      // a lenient workspace that takes whatever comes: only the gateway's counting can refuse it
      t.supervisor.hooks.saveUpload = async (b, bytes) => {
        for await (const _ of b) void _;
        return { upload: 'upload-abcdef', bytes };
      };
      const s = await serve(t);
      try {
        const id = await waiting(t);
        const r = await put(s.port, id, [body]).response;
        if ('status' in r) expect([400, 413]).toContain(r.status);
        await vi.waitFor(() => expect(opOf(t, id)).toMatchObject({ state: 'failed', error: { code: 'upload-failed' } }));
        await vi.waitFor(() => expect(created(t).at(-1)).toBe('failed upload-failed (upload)'));
        expect(t.supervisor.calls.filter((c) => c.method === 'createFromZip')).toEqual([]);
        expect((await t.call('POST', '/api/projects', { slug: 'hello', upload: { file: 'hello.zip', bytes: 10 } })).status).toBe(202);
      } finally {
        await s.close();
      }
    }
  });

  it('(C-F5) the workspace full while it saves the body (507 full from saveUpload) → the PUT answers 507 full "your workspace is full", as the operation says; never upload-failed', async () => {
    const t = setup();
    t.supervisor.hooks.saveUpload = async (b) => {
      for await (const _ of b) void _;
      throw new ZipWorkspaceError('full', 507);
    };
    const s = await serve(t);
    try {
      const id = await waiting(t);
      const r = await put(s.port, id, [ZIP]).response;
      expect(r).toMatchObject({ status: 507, json: { code: 'full', error: 'your workspace is full' } });
      await vi.waitFor(() => expect(opOf(t, id)).toMatchObject({ state: 'failed', error: { code: 'full', message: 'your workspace is full' } }));
    } finally {
      await s.close();
    }
  });

  it('a body that breaks off → upload-failed', async () => {
    const t = setup();
    const s = await serve(t);
    try {
      const id = await waiting(t);
      const p = put(s.port, id, [ZIP.subarray(0, 2000)], { end: false });
      await vi.waitFor(() => expect(t.supervisor.calls.some((c) => c.method === 'saveUpload')).toBe(true));
      p.req.destroy();
      await vi.waitFor(() => expect(opOf(t, id)).toMatchObject({ state: 'failed', error: { code: 'upload-failed' } }));
    } finally {
      await s.close();
    }
  });

  it('a body silent for 120 s while the workspace takes data → upload-failed; user activity every 60 s while it is received', async () => {
    const t = setup();
    const s = await serve(t);
    try {
      const id = await waiting(t);
      const p = put(s.port, id, [ZIP.subarray(0, 2000)], { end: false });
      await vi.waitFor(() => expect(t.supervisor.calls.some((c) => c.method === 'saveUpload')).toBe(true));
      await ticks();
      const before = t.activity.length;
      t.clock.advance(ZIP_STREAM_LIMITS.activityMs);
      p.req.write(ZIP.subarray(2000, 2100));
      await ticks();
      expect(t.activity.length).toBeGreaterThan(before);
      expect(opOf(t, id)?.state).toBe('running');
      t.clock.advance(ZIP_STREAM_LIMITS.silenceMs);
      await vi.waitFor(() => expect(opOf(t, id)).toMatchObject({ state: 'failed', error: { code: 'upload-failed' } }));
      p.req.destroy();
    } finally {
      await s.close();
    }
  });

  it('memory stays bounded while a 90 MiB upload streams into a workspace that does not read yet (never buffered)', async () => {
    const SIZE = 90 * MIB;
    const t = setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const hash = createHash('sha256');
    t.supervisor.hooks.saveUpload = async (body) => {
      await gate;
      let n = 0;
      for await (const c of body) {
        n += (c as Buffer).length;
        hash.update(c as Buffer);
      }
      return { upload: 'upload-abcdef', bytes: n };
    };
    const s = await serve(t);
    try {
      const id = await waiting(t, SIZE);
      const chunk = Buffer.alloc(64 * 1024);
      for (let i = 0; i < chunk.length; i++) chunk[i] = (i * 7) & 0xff;
      const want = createHash('sha256');
      let sent = 0;
      const body = new Readable({
        read() {
          if (sent >= SIZE) return void this.push(null);
          sent += chunk.length;
          want.update(chunk);
          this.push(chunk);
        },
      });
      const base = await retainedArrayBuffers();
      const req = http.request({ host: '127.0.0.1', port: s.port, method: 'PUT', path: `/_/api/operations/${id}/upload`, headers: { 'x-user': '1', 'content-type': 'application/zip', 'content-length': String(SIZE) }, agent: false });
      const answer = new Promise<number>((resolve, reject) => {
        req.on('response', (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode!));
        });
        req.on('error', reject);
      });
      body.pipe(req);
      const stall = await waitForStall({ progress: () => sent, blocked: () => req.writableNeedDrain, limit: SIZE, timeoutMs: 30_000 });
      expect(stall, `the browser could send ${stall.progress} of ${SIZE} bytes without the workspace reading`).toMatchObject({ stalled: true });
      expect((await retainedArrayBuffers()) - base).toBeLessThan(8 * MIB);
      release();
      expect(await answer).toBe(200);
      expect(hash.digest('hex')).toBe(want.digest('hex'));
      expect((await retainedArrayBuffers()) - base).toBeLessThan(8 * MIB);
      await vi.waitFor(() => expect(opOf(t, id)?.state).toBe('done'));
    } finally {
      await s.close();
    }
  }, 60_000);

  it('the seam: the waiter is registered under the operation id while it waits, gone once the PUT took it', async () => {
    const t = setup();
    const s = await serve(t);
    try {
      const id = await waiting(t);
      const w = servicesState(t.deps).uploads.get(id);
      expect(w).toMatchObject({ userId: 1, bytes: ZIP.length, file: 'hello.zip' });
      await put(s.port, id, [ZIP]).response;
      expect(servicesState(t.deps).uploads.has(id)).toBe(false);
    } finally {
      await s.close();
    }
  });
});
