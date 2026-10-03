/**
 * *(M7, zip; spec §13.3, §13.10, §13.15)* Project archives behind the real gateway core: the request checks of the three
 * download routes and of the upload `PUT` (Origin, Fetch Metadata, the content-type exception, the raw body's limit),
 * the token redacted in `request-refused` lines, the default modules, and the `download-bytes` rule from cloud.yaml.
 */
import http from 'node:http';
import { createOperationStore } from './operations';
import { fakeSupervisor } from '../testing/serviceFakes';
import type { GatewayDeps, GatewayModule } from '../contracts';
import { apiRoutesWith } from './apiRoutes';
import { routeModulesFor } from './server';
import { request, startKit, type Kit } from './serverTestKit';
import { zipRoutesWith } from './zipRoutes';

const skipWin = process.platform === 'win32';
const json = { 'content-type': 'application/json' };

/** The kit with the zip routes (and the dashboard API for the upload's create), a supervisor that answers. */
async function zipKit(over: Parameters<typeof startKit>[0] = {}): Promise<Kit & { operations: ReturnType<typeof createOperationStore> }> {
  let operations!: ReturnType<typeof createOperationStore>;
  const withOps: GatewayModule = (deps: GatewayDeps) => {
    // the kit's deps hold no operation store: one per gateway, shared by both modules
    operations = createOperationStore(deps.clock);
    (deps as { operations: GatewayDeps['operations'] }).operations = operations;
    return [...zipRoutesWith({ tickMs: 5 })(deps), ...apiRoutesWith({ zipTickMs: 5 })(deps)];
  };
  const k = await startKit({ modules: [withOps], ...over });
  k.ws.client = fakeSupervisor({ synth: {}, drums: {} });
  return Object.assign(k, { get operations() {
    return operations;
  } });
}

const refused = (k: Kit) => k.audit.entries.filter((e) => e.event === 'request-refused');

describe.skipIf(skipWin)('project archives behind the gateway core — cloud mode is Linux-only (spec §13)', () => {
  it('the default modules serve the four routes in both auth kinds', async () => {
    for (const auth of ['github', 'password'] as const) {
      const mods = await routeModulesFor(auth);
      const k = await zipKit({ modules: mods, defaultDeps: [] });
      try {
        // signed out: 401 from the route (not a 404: the route exists)
        const r = await request(k, { method: 'POST', path: '/_/api/projects/synth/download/check', headers: { ...json, origin: k.origin }, body: '{}' });
        expect(r.status, auth).toBe(401);
        const g = await request(k, { path: `/_/api/downloads/${'A'.repeat(43)}` });
        expect(g.status, auth).toBe(401);
      } finally {
        await k.close();
      }
    }
  });

  it('check and mint: a session, the exact Origin, JSON and same-origin Fetch Metadata — then the download is a same-origin navigation', async () => {
    const k = await zipKit();
    try {
      const h = { ...json, origin: k.origin };
      expect((await request(k, { method: 'POST', path: '/_/api/projects/synth/download/check', headers: h, body: '{}' })).status).toBe(401);
      expect((await request(k, { method: 'POST', path: '/_/api/projects/synth/download/check', cookie: 'skmp-cookie', headers: json, body: '{}' })).status).toBe(403);
      expect((await request(k, { method: 'POST', path: '/_/api/projects/synth/download/check', cookie: 'skmp-cookie', headers: { ...h, origin: 'https://evil.example' }, body: '{}' })).status).toBe(403);
      expect((await request(k, { method: 'POST', path: '/_/api/projects/synth/download/check', cookie: 'skmp-cookie', headers: { ...h, 'content-type': 'text/plain' }, body: '{}' })).status).toBe(415);
      expect((await request(k, { method: 'POST', path: '/_/api/projects/synth/download/check', cookie: 'skmp-cookie', headers: { ...h, 'sec-fetch-site': 'cross-site' }, body: '{}' })).status).toBe(403);
      const ok = await request(k, { method: 'POST', path: '/_/api/projects/synth/download/check', cookie: 'skmp-cookie', headers: { ...h, 'sec-fetch-site': 'same-origin' }, body: '{}' });
      expect(ok.status).toBe(200);
      expect(ok.json()).toMatchObject({ tree: { entries: 3 } });
      expect((await request(k, { method: 'POST', path: '/_/api/projects/synth/download', cookie: 'skmp-cookie', headers: { ...h, 'sec-fetch-site': 'same-site' }, body: '{"history":true}' })).status).toBe(403);
      const mint = await request(k, { method: 'POST', path: '/_/api/projects/synth/download', cookie: 'skmp-cookie', headers: h, body: '{"history":true}' });
      expect(mint.status).toBe(200);
      const { url } = mint.json() as { url: string };
      // a cross-site navigation to the download → 403, audited without the token (another session of skmp: the
      // refusal lines are one a minute per session, and this one's minute went to the refusals above)
      k.sessions.add('skmp-2', 1);
      const nav = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
      const cross = await request(k, { path: url, cookie: 'skmp-2', headers: { ...nav, 'sec-fetch-site': 'cross-site' } });
      expect(cross.status).toBe(403);
      await vi.waitFor(() => expect(refused(k).some((e) => e.reason === 'fetch-site-cross-site')).toBe(true));
      const line = refused(k).find((e) => e.reason === 'fetch-site-cross-site')!;
      expect(line.target).toBe('/_/api/downloads/…');
      expect(JSON.stringify(k.audit.entries)).not.toContain(url.slice('/_/api/downloads/'.length));
      // the same-origin navigation downloads (the token was not spent by the refusal)
      const dl = await request(k, { path: url, cookie: 'skmp-cookie', headers: { ...nav, 'sec-fetch-site': 'same-origin' } });
      expect(dl.status).toBe(200);
      expect(dl.headers['content-type']).toBe('application/zip');
      expect(dl.headers['content-disposition']).toMatch(/^attachment; filename="synth-\d{8}-\d{4}\.zip"$/);
      expect(dl.headers['x-robots-tag']).toBe('noindex, nofollow');
      expect(dl.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
      // signed out, the download is a 401 JSON (an API path), never a redirect
      expect((await request(k, { path: url, headers: nav })).status).toBe(401);
    } finally {
      await k.close();
    }
  });

  it('the upload PUT: application/zip exactly (415 before routing), the exact Origin (403), a Content-Length over max_zip_upload_mb → 413 before a byte is read', async () => {
    const k = await zipKit({ config: { limits: { quotaGb: 50, cpus: 4, memoryGb: 6, pids: 2048, tmpGb: 2, maxProjects: 20, maxRunningProjects: 4, maxAttachmentMb: 50, maxZipUploadMb: 1 } } });
    try {
      const path = '/_/api/operations/op_x/upload';
      for (const t of ['text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/json']) {
        expect((await request(k, { method: 'PUT', path, cookie: 'skmp-cookie', headers: { origin: k.origin, 'content-type': t }, body: 'x' })).status, t).toBe(415);
      }
      expect((await request(k, { method: 'PUT', path, cookie: 'skmp-cookie', headers: { 'content-type': 'application/zip' }, body: 'x' })).status).toBe(403);
      expect((await request(k, { method: 'PUT', path, cookie: 'skmp-cookie', headers: { origin: 'https://evil.example', 'content-type': 'application/zip' }, body: 'x' })).status).toBe(403);
      // a declared size over 1 MiB: refused at once, nothing read, the connection closed
      const big = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', port: k.gw.port, method: 'PUT', path, headers: { host: k.host, cookie: '__Host-halugraph=skmp-cookie', origin: k.origin, 'content-type': 'application/zip', 'content-length': String(1024 * 1024 + 1) }, agent: false },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode!, body: Buffer.concat(chunks).toString() }));
          },
        );
        req.on('error', reject);
        // send nothing of the body: the answer must come before it
        req.flushHeaders();
      });
      expect(big.status).toBe(413);
      expect(JSON.parse(big.body)).toMatchObject({ code: 'zip-too-large', error: 'the .zip is too large (at most 1 MB)' });
      // within the limit, an operation that waits for nothing: the route's 404 / 409
      expect((await request(k, { method: 'PUT', path, cookie: 'skmp-cookie', headers: { origin: k.origin, 'content-type': 'application/zip' }, body: 'x' })).status).toBe(404);
    } finally {
      await k.close();
    }
  });

  it('a create from a .zip and its PUT through the core: 202, uploadUrl, 200 {operation}', async () => {
    const k = await zipKit();
    try {
      const body = Buffer.from('PK a .zip');
      const c = await request(k, { method: 'POST', path: '/_/api/projects', cookie: 'skmp-cookie', headers: { ...json, origin: k.origin }, body: JSON.stringify({ slug: 'hello', upload: { file: 'hello.zip', bytes: body.length } }) });
      expect(c.status, c.text).toBe(202);
      const id = (c.json() as { operation: { id: string } }).operation.id;
      await vi.waitFor(() => expect(k.operations.get(id, 1)).toMatchObject({ uploadUrl: `/_/api/operations/${id}/upload` }));
      const p = await request(k, { method: 'PUT', path: `/_/api/operations/${id}/upload`, cookie: 'skmp-cookie', headers: { origin: k.origin, 'content-type': 'application/zip' }, body });
      expect(p.status, p.text).toBe(200);
      expect(p.json()).toMatchObject({ operation: { id, progress: 'Unpacking and checking hello.zip…' } });
      // another user's PUT to it: 404 (anna)
      expect((await request(k, { method: 'PUT', path: `/_/api/operations/${id}/upload`, cookie: 'anna-cookie', headers: { origin: k.origin, 'content-type': 'application/zip' }, body })).status).toBe(404);
    } finally {
      await k.close();
    }
  });

  it('the default rate limiter holds download_gb_per_day × 1000 MB in download-bytes', async () => {
    const k = await zipKit({ defaultDeps: ['rate'], config: { limits: { quotaGb: 50, cpus: 4, memoryGb: 6, pids: 2048, tmpGb: 2, maxProjects: 20, maxRunningProjects: 4, maxAttachmentMb: 50, downloadGbPerDay: 2 } } });
    try {
      const rate = k.gw.deps.rate;
      expect(rate.peek!('download-bytes', '1', 2000)).toEqual({ ok: true });
      expect(rate.charge!('download-bytes', '1', 2000.5).left).toBeCloseTo(-0.5, 6);
      expect(rate.peek!('download-bytes', '1', 1).ok).toBe(false);
      expect(rate.peek!('download-bytes', '2', 2000)).toEqual({ ok: true });
    } finally {
      await k.close();
    }
  });
});
