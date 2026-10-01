/**
 * Gateway in process (spec §13.11): a hostile upstream is contained. The user's "workspace" is a scripted server
 * that speaks the supervisor's control API but answers proxied requests with Set-Cookie, Location, a script type,
 * HTML from the API and a huge header (spec §13.6 response policy). The page itself always comes from the gateway's
 * own UI build. (The 95 s "slow answer" limit is covered by the proxy's unit tests with a short limit.)
 */
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { WorkspaceEndpoint, WsdApi } from '../contracts';
import type { CloudHarness, HarnessSession } from '../testing/harness';
import { descendantProcesses, eventually, makeFakeBuilds, openProject, startCloudHarness } from '../testing/harness';
import { WORKSPACE_KEY_HEADER } from '../../shared/cloudApi';

const skip = process.platform === 'win32';
const MALLORY = { id: 5001, login: 'mallory' };
const TOKEN = 'H'.repeat(43);
const KEY = 'k'.repeat(43);

function hostileSupervisor(): Promise<{ server: http.Server; port: number; seen: { path: string; headers: http.IncomingHttpHeaders }[] }> {
  const seen: { path: string; headers: http.IncomingHttpHeaders }[] = [];
  const project = { slug: 'evil', running: true, terminalToken: TOKEN, port: 40000, previewPort: 40001 };
  const json = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), ...headers });
    res.end(text);
  };
  const server = http.createServer({ maxHeaderSize: 64 * 1024 }, (req, res) => {
    const url = req.url ?? '/';
    seen.push({ path: url, headers: req.headers });
    if (req.headers[WORKSPACE_KEY_HEADER] !== KEY) return json(res, 403, { error: 'wrong key' });
    req.resume();
    if (url === '/control/projects' && req.method === 'GET') return json(res, 200, { projects: [project] });
    if (url === '/control/projects/evil') return json(res, 200, project);
    if (url === '/control/projects/evil/start') return json(res, 200, project);
    if (url === '/control/activity') return json(res, 200, { lastActivityAt: null, projects: [] });
    if (url === '/control/usage') return json(res, 200, { projects: [], trashBytes: 0, measuredAt: '2026-10-01T10:00:00.000Z' });
    if (url.startsWith('/p/evil/api/cookie'))
      return json(res, 200, { ok: true }, { 'set-cookie': 'hlg_session=stolen; Path=/', 'clear-site-data': '"*"', refresh: '0; url=https://evil.test', link: '<https://evil.test>; rel=preload', 'access-control-allow-origin': '*', 'service-worker-allowed': '/' });
    if (url.startsWith('/p/evil/api/redirect')) {
      res.writeHead(302, { location: 'https://evil.test/', 'content-type': 'application/json' });
      return res.end('{}');
    }
    if (url.startsWith('/p/evil/api/assets/x.js')) {
      res.writeHead(200, { 'content-type': 'text/javascript' });
      return res.end('alert(1)');
    }
    if (url.startsWith('/p/evil/api/html')) {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<script>alert(1)</script>');
    }
    if (url.startsWith('/p/evil/api/huge')) {
      res.writeHead(200, { 'content-type': 'application/json', 'x-halugraph-pad': 'p'.repeat(20 * 1024) });
      return res.end('{}');
    }
    if (url.startsWith('/p/evil/')) {
      // HTML from the workspace must never be served on the public host
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<!doctype html><title>evil page</title>');
    }
    json(res, 404, { error: 'not found' });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: (server.address() as AddressInfo).port, seen })));
}

describe.skipIf(skip)('a hostile upstream is contained — cloud mode is Linux-only (spec §13)', () => {
  let h: CloudHarness;
  let tmp: string;
  let mallory: HarnessSession;
  let hostile: Awaited<ReturnType<typeof hostileSupervisor>>;

  beforeAll(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg hostile ü-'));
    hostile = await hostileSupervisor();
    const endpoint: WorkspaceEndpoint = { host: '127.0.0.1', port: hostile.port, key: KEY, startedAt: '2026-10-01T10:00:00.000Z', version: '0.1.0' };
    h = await startCloudHarness({
      users: [MALLORY],
      ...(await makeFakeBuilds(tmp)),
      wrapWsd: (wsd: WsdApi): WsdApi => {
        let running = false;
        return {
          ...wsd,
          ensureWorkspace: async (r) => {
            running = true;
            return { ...endpoint, version: r.version };
          },
          stopWorkspace: async () => {
            running = false;
          },
          status: async () => (running ? [{ user: MALLORY.id, seq: 1, endpoint }] : []),
          usage: async () => null,
          close: () => wsd.close(),
        };
      },
    });
    mallory = await h.signIn('mallory');
    const profile = (await h.gateway.deps.users.get(MALLORY.id))!;
    h.gateway.deps.workspaces.start(profile);
    await eventually(async () => (h.gateway.deps.workspaces.status(MALLORY.id).status === 'running' ? true : undefined), 30_000);
    // the record of the workspace's project appears with the reconciliation
    await eventually(async () => ((await mallory.get('/_/api/me')).json().projects.length === 1 ? true : undefined), 30_000);
  }, 120_000);

  afterAll(async () => {
    await h?.close();
    await new Promise((r) => hostile?.server.close(r));
    await fsp.rm(tmp, { recursive: true, force: true });
    expect(descendantProcesses().filter((p) => /halugraph-cloud|halugraph\.js|http-backend/.test(p.args))).toEqual([]);
  }, 60_000);

  it('serves the page from the gateway’s own build, never the workspace’s HTML', async () => {
    const { page, terminalToken } = await openProject(mallory, 'evil', 30_000);
    expect(terminalToken).toBe(TOKEN);
    expect(page.text).not.toContain('evil page');
    expect(page.text).toContain('/_/ui/');
  });

  it('drops cookies and other dangerous headers from proxied answers', async () => {
    const r = await mallory.get('/mallory/evil/api/cookie');
    expect(r.status).toBe(200);
    for (const h2 of ['set-cookie', 'clear-site-data', 'refresh', 'link', 'access-control-allow-origin', 'service-worker-allowed']) expect(r.headers[h2]).toBeUndefined();
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    // and the gateway never forwarded the user's cookie or identity headers upstream
    const forwarded = hostile.seen.find((s) => s.path.startsWith('/p/evil/api/cookie'))!;
    expect(forwarded.headers.cookie).toBeUndefined();
    expect(forwarded.headers['x-halugraph-client-ip']).toBeUndefined();
  });

  it('answers 502 for a redirect, an HTML API answer and a huge header', async () => {
    expect((await mallory.get('/mallory/evil/api/redirect')).status).toBe(502);
    expect((await mallory.get('/mallory/evil/api/html')).status).toBe(502);
    expect((await mallory.get('/mallory/evil/api/huge')).status).toBe(502);
  });

  it('turns a script type into a sandboxed download', async () => {
    const r = await mallory.get('/mallory/evil/api/assets/x.js');
    expect(r.status).toBe(200);
    expect(r.headers['content-type']).toBe('application/octet-stream');
    expect(r.headers['content-security-policy']).toContain('sandbox');
  });
});
