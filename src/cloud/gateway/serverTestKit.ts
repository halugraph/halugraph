/**
 * Test-only kit for the gateway core's tests (server.test.ts, serverProxy.test.ts): fakes of `GatewayDeps` (a session
 * store keyed by cookie with `onEnded`, a workspace manager whose `ProjectTarget` points at a local fake supervisor), a
 * fake supervisor that checks the workspace key and can be made hostile, a UI build in a temp folder, and raw HTTP /
 * WebSocket helpers that set any Host header. Never imported by production code.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { CloudUsage } from '../../shared/types';
import type { CloudWorkspace } from '../../shared/cloudApi';
import { fakeAcl, fakeGithubApi, memoryAudit, memoryTokens, memoryUserStore, profile } from '../testing/serviceFakes';
import {
  WorkspaceUnavailable,
  type Clock,
  type CloudConfig,
  type GatewayDeps,
  type GatewayModule,
  type ProjectRecord,
  type ProjectTarget,
  type RateBucket,
  type SessionEndReason,
  type SessionRecord,
  type SessionStore,
  type UserProfile,
  type WorkspaceManager,
} from '../contracts';
import { startGateway, type GatewayHandle, type GatewayLimits } from './server';

export const KEY = 'workspace-key-0123456789abcdef0123456789';
export const TOKEN = 'T'.repeat(20) + 'abcdefghijklmnopqrstuvw';

export const INDEX_HTML = `<!doctype html>
<html lang="en"><head><meta charset="UTF-8" /><title>halugraph</title>
<script>document.documentElement.style.background = '#1f1f1f';</script>
<script type="module" crossorigin src="./assets/index-abc.js"></script>
<link rel="stylesheet" crossorigin href="./assets/index-def.css">
</head><body><div id="root"></div></body></html>`;

export const DASH_HTML = `<!doctype html><html><head><title>dashboard</title><script>window.dash = 1;</script>
<script type="module" src="./assets/dash.js"></script></head><body></body></html>`;

export function cloudConfig(dataDir: string, over: Partial<CloudConfig> = {}): CloudConfig {
  return {
    publicUrl: 'https://halugraph.test',
    previewDomain: 'preview.test',
    previewSameSite: false,
    previewPort: null,
    listen: { kind: 'tcp', host: '127.0.0.1', port: 0 },
    dataDir,
    aclPath: path.join(dataDir, 'acl.yaml'),
    insecureDev: true,
    auth: 'github',
    // the process backend talks only to a loopback GitHub (spec §13.1)
    github: { appId: 1, appSlug: 'halugraph', clientId: 'Iv1.test', apiUrl: 'http://127.0.0.1:1', webUrl: 'http://127.0.0.1:1', gitUrl: 'http://127.0.0.1:1' },
    backend: 'process',
    docker: { runtime: 'runc', subnetPool: '10.213.0.0/16', dns: ['1.1.1.1'], slice: 'halugraph-ws.slice', uidBase: 2000000, codexSandbox: 'none', wsdSocket: '/nonexistent/wsd.sock' },
    store: { images: '/nonexistent/images', mounts: '/nonexistent/mnt', preallocate: true, budgetGb: 600, overcommit: 2, hostMinFreeGb: 100 },
    firewall: { extraBlocked: [] },
    limits: { quotaGb: 50, cpus: 4, memoryGb: 6, pids: 2048, tmpGb: 2, maxProjects: 20, maxRunningProjects: 4, maxAttachmentMb: 50 },
    limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 },
    capacity: { maxRunningWorkspaces: 6, maxCommittedMemoryGb: 36, minMemAvailableGb: 3, maxConcurrentJobs: 2 },
    idle: { stopAfterMin: 30, unattendedMaxH: 8 },
    sessions: { idleHours: 72, absoluteDays: 14, perUser: 20 },
    version: '0.7.0',
    ...over,
  };
}

export function project(id: string, slug: string, previewId: string): ProjectRecord {
  return { id, slug, previewId, createdAt: '2026-10-01T00:00:00.000Z' };
}

/**
 * Sessions keyed by cookie value; `end` fires `onEnded`. `calls` counts `get` and `peek` (preview access: a request
 * without a valid preview cookie reads no session; one with a cookie peeks at most once a minute per session).
 */
export function cookieSessions(): SessionStore & { add(cookie: string, userId: number, expiresAt?: number): SessionRecord; byCookie: Map<string, SessionRecord>; calls: { get: number; peek: number } } {
  const byCookie = new Map<string, SessionRecord>();
  const listeners = new Set<(r: SessionRecord, why: SessionEndReason) => void>();
  const s = {
    byCookie,
    calls: { get: 0, peek: 0 },
    add(cookie: string, userId: number, expiresAt = Number.MAX_SAFE_INTEGER) {
      const r: SessionRecord = { publicId: `pub-${cookie}`, userId, createdAt: 0, lastUsedAt: 0, expiresAt };
      byCookie.set(cookie, r);
      return r;
    },
    async create(userId: number) {
      const r = s.add(`c${byCookie.size + 1}`, userId);
      return { cookieValue: `c${byCookie.size}`, record: r };
    },
    async get(cookie: string) {
      s.calls.get++;
      return byCookie.get(cookie) ?? null;
    },
    async peek(publicId: string) {
      s.calls.peek++;
      for (const r of byCookie.values()) if (r.publicId === publicId) return r;
      return null;
    },
    async end(publicId: string, reason: SessionEndReason) {
      for (const [c, r] of byCookie)
        if (r.publicId === publicId) {
          byCookie.delete(c);
          for (const l of listeners) l(r, reason);
        }
    },
    async endAllFor(userId: number, reason: SessionEndReason) {
      let n = 0;
      for (const [c, r] of byCookie)
        if (r.userId === userId) {
          byCookie.delete(c);
          n++;
          for (const l of listeners) l(r, reason);
        }
      return n;
    },
    async list(userId: number) {
      return [...byCookie.values()].filter((r) => r.userId === userId);
    },
    onEnded(cb: (r: SessionRecord, why: SessionEndReason) => void) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
  return s;
}

export interface FakeWorkspaces extends WorkspaceManager {
  calls: string[];
  activity: number[];
  sockets: [number, number][];
  stops: string[];
  target: ProjectTarget | null;
  unavailable: WorkspaceUnavailable | null;
  peek: ProjectTarget | null;
  usageOf: Map<number, CloudUsage>;
  lowDisk: boolean;
  statusOf: CloudWorkspace['status'];
  /** When set, `ensureProject` waits for it (a workspace that is slow to answer). */
  gate: Promise<void> | null;
  onStatus(cb: (userId: number, w: CloudWorkspace) => void): () => void;
  emitStatus(userId: number, status: CloudWorkspace['status']): void;
}

export function fakeWorkspaces(): FakeWorkspaces {
  const listeners = new Set<(userId: number, w: CloudWorkspace) => void>();
  const w: FakeWorkspaces = {
    calls: [],
    activity: [],
    sockets: [],
    stops: [],
    target: null,
    unavailable: null,
    peek: null,
    usageOf: new Map(),
    lowDisk: false,
    statusOf: 'running',
    gate: null,
    status: () => ({ status: w.statusOf, since: '2026-10-01T00:00:00.000Z' }),
    start: () => {
      throw new Error('not in these tests');
    },
    async ensureProject(user: UserProfile, p: ProjectRecord) {
      w.calls.push(`ensure ${user.id} ${p.slug}`);
      if (w.gate) await w.gate;
      if (w.unavailable) throw w.unavailable;
      if (!w.target) throw new Error('no target');
      return w.target;
    },
    peekProject(userId: number, slug: string) {
      w.calls.push(`peek ${userId} ${slug}`);
      return w.peek;
    },
    supervisor: () => null,
    noteUserActivity: (id: number) => void w.activity.push(id),
    noteWebSocket: (id: number, d: 1 | -1) => void w.sockets.push([id, d]),
    usage: (id: number) => w.usageOf.get(id) ?? null,
    hostLowOnDisk: () => w.lowDisk,
    async stop(id: number, reason: string) {
      w.stops.push(`${id} ${reason}`);
    },
    async reconcile() {
      w.calls.push('reconcile');
    },
    async close() {
      w.calls.push('close');
    },
    onStatus(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    emitStatus(userId, status) {
      for (const l of listeners) l(userId, { status, since: '2026-10-01T00:00:00.000Z' });
    },
  };
  return w;
}

/** A fake supervisor: checks the key, answers /p/<slug>/… and /pv/<slug>/…, and can be told how to answer. */
export interface FakeSupervisor {
  port: number;
  seen: { method: string; url: string; headers: IncomingHttpHeaders }[];
  closed: string[];
  wsReceived: Buffer[];
  wsSockets: WebSocket[];
  wsCloses: number[];
  /** Override the answer for a path (after the key check); return true when handled. */
  handlers: Map<string, (req: IncomingMessage, res: ServerResponse) => void>;
  close(): Promise<void>;
}

export async function startFakeSupervisor(key = KEY): Promise<FakeSupervisor> {
  const sup: FakeSupervisor = { port: 0, seen: [], closed: [], wsReceived: [], wsSockets: [], wsCloses: [], handlers: new Map(), close: async () => {} };
  const server = http.createServer((req, res) => {
    sup.seen.push({ method: req.method!, url: req.url!, headers: req.headers });
    res.on('close', () => {
      if (!res.writableFinished) sup.closed.push(req.url!);
    });
    if (req.headers['x-halugraph-workspace-key'] !== key) {
      res.writeHead(403, { 'content-type': 'application/json', connection: 'close' });
      res.end('{"error":"forbidden"}');
      req.socket.destroy();
      return;
    }
    const p = req.url!.split('?')[0];
    const h = sup.handlers.get(p);
    if (h) return h(req, res);
    if (p.startsWith('/pv/')) {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'x=y', 'service-worker-allowed': '/', 'x-build': 'b1' });
      res.end(`<p>preview ${req.url}</p>`);
      return;
    }
    if (p.endsWith('/api/upload') || p.endsWith('/api/assets')) {
      const hash = createHash('sha256');
      let n = 0;
      req.on('data', (c: Buffer) => {
        n += c.length;
        hash.update(c);
      });
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ bytes: n, sha: hash.digest('hex') }));
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, url: req.url, method: req.method }));
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 100 * 1024 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    sup.seen.push({ method: 'UPGRADE', url: req.url!, headers: req.headers });
    if (req.headers['x-halugraph-workspace-key'] !== key) {
      socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sup.wsSockets.push(ws);
      ws.on('message', (d: RawData, bin) => {
        const b = Buffer.isBuffer(d) ? d : Buffer.concat(d as Buffer[]);
        sup.wsReceived.push(b);
        ws.send(b, { binary: bin });
      });
      ws.on('close', (code) => sup.wsCloses.push(code));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  sup.port = (server.address() as AddressInfo).port;
  sup.close = async () => {
    for (const s of sup.wsSockets) s.terminate();
    wss.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  };
  return sup;
}

export function targetFor(sup: FakeSupervisor, slug: string, over: Partial<ProjectTarget> = {}): ProjectTarget {
  return { host: '127.0.0.1', port: sup.port, key: KEY, pathPrefix: `/p/${slug}`, previewPathPrefix: `/pv/${slug}`, terminalToken: TOKEN, version: '0.7.0', ...over };
}

export interface Kit {
  dir: string;
  config: CloudConfig;
  gw: GatewayHandle;
  sup: FakeSupervisor;
  ws: FakeWorkspaces;
  sessions: ReturnType<typeof cookieSessions>;
  users: ReturnType<typeof memoryUserStore>;
  acl: ReturnType<typeof fakeAcl>;
  audit: ReturnType<typeof memoryAudit>;
  rateCalls: [RateBucket, string][];
  rateRefuse: Set<RateBucket>;
  logs: string[];
  host: string;
  origin: string;
  close(): Promise<void>;
}

export interface KitOptions {
  config?: Partial<CloudConfig>;
  modules?: GatewayModule[];
  limits?: GatewayLimits;
  /** Listen on a unix socket in the temp folder instead of TCP. */
  unix?: boolean;
  /** The gateway's clock (default the system's). */
  clock?: Clock;
  /** Leave these dependencies to startGateway's factories (e.g. `github`: the GitHub user API of the configured auth). */
  defaultDeps?: (keyof GatewayDeps)[];
}

/** skmp (id 1, admin) with projects synth + drums; anna (id 2) with project synth; eve (3) is denied by the ACL. */
export async function startKit(o: KitOptions = {}): Promise<Kit> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hlg gw ü-'));
  const ui = path.join(dir, 'dist', 'ui');
  const dash = path.join(dir, 'dist', 'dashboard');
  await fs.mkdir(path.join(ui, 'assets'), { recursive: true });
  await fs.mkdir(path.join(dash, 'assets'), { recursive: true });
  await fs.writeFile(path.join(ui, 'index.html'), INDEX_HTML);
  await fs.writeFile(path.join(ui, 'assets', 'index-abc.js'), 'console.log("ui")');
  await fs.writeFile(path.join(ui, 'assets', 'index-def.css'), 'body{}');
  await fs.writeFile(path.join(dash, 'index.html'), DASH_HTML);
  await fs.writeFile(path.join(dash, 'assets', 'dash.js'), 'console.log("dash")');
  const sup = await startFakeSupervisor();
  const listen = o.unix ? { kind: 'unix' as const, path: path.join(dir, 'gw.sock') } : { kind: 'tcp' as const, host: '127.0.0.1', port: 0 };
  // the process backend needs a loopback TCP listener (spec §13.1); behind a unix socket the kit says docker (deps are fakes)
  const config = cloudConfig(path.join(dir, 'data'), { listen, ...(o.unix ? { backend: 'docker' as const } : {}), ...o.config });
  const users = memoryUserStore([
    profile(1, 'skmp', 1, [project('aaaaaaaaaaaa', 'synth', 'abcdefghijklmnop'), project('bbbbbbbbbbbb', 'drums', 'bbbbbbbbbbbbbbbb')]),
    profile(2, 'anna', 2, [project('cccccccccccc', 'synth', 'cccccccccccccccc')]),
    profile(3, 'eve', 3, [project('dddddddddddd', 'x', 'dddddddddddddddd')]),
  ]);
  const acl = fakeAcl(config, { admins: [1], denied: [3] });
  const sessions = cookieSessions();
  sessions.add('skmp-cookie', 1);
  sessions.add('anna-cookie', 2);
  sessions.add('eve-cookie', 3);
  const ws = fakeWorkspaces();
  ws.target = targetFor(sup, 'synth');
  ws.peek = targetFor(sup, 'synth');
  const audit = memoryAudit();
  const rateCalls: [RateBucket, string][] = [];
  const rateRefuse = new Set<RateBucket>();
  const logs: string[] = [];
  const deps: Partial<GatewayDeps> = {
    acl,
    users,
    sessions,
    tokens: memoryTokens(),
    github: fakeGithubApi(),
    audit,
    rate: {
      take: (bucket, key) => {
        rateCalls.push([bucket, key]);
        return rateRefuse.has(bucket) ? { ok: false, retryAfterSec: 7 } : { ok: true };
      },
    },
    wsd: {} as GatewayDeps['wsd'],
    workspaces: ws,
    operations: {} as GatewayDeps['operations'],
  };
  for (const name of o.defaultDeps ?? []) delete deps[name];
  const gw = await startGateway({
    config,
    secrets: { githubClientSecret: 's', sessionKey: new Uint8Array(32) },
    deps,
    modules: o.modules ?? [],
    uiDir: ui,
    dashboardDir: dash,
    log: (l) => logs.push(l),
    limits: o.limits,
    ...(o.clock ? { clock: o.clock } : {}),
  });
  const pub = new URL(gw.url);
  return {
    dir,
    config: gw.config,
    gw,
    sup,
    ws,
    sessions,
    users,
    acl,
    audit,
    rateCalls,
    rateRefuse,
    logs,
    host: pub.host,
    origin: gw.url,
    async close() {
      await gw.close();
      await sup.close();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}

export interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
  text: string;
  json(): unknown;
}

export interface Req {
  method?: string;
  path: string;
  host?: string;
  cookie?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}

/** One request to the kit's gateway (any Host header; the session cookie by name). */
export function request(k: Kit, r: Req): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: r.host ?? k.host, ...r.headers };
    if (r.cookie) headers.cookie = `${k.config.publicUrl.startsWith('https:') ? '__Host-halugraph' : 'hlg_session'}=${r.cookie}`;
    const target = k.config.listen.kind === 'unix' ? { socketPath: k.config.listen.path } : { host: '127.0.0.1', port: k.gw.port };
    const req = http.request({ ...target, method: r.method ?? 'GET', path: r.path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode!, headers: res.headers, body, text: body.toString('utf8'), json: () => JSON.parse(body.toString('utf8')) });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(r.body);
  });
}

/** Open a WebSocket through the gateway (resolves the socket, or rejects with `{status}`). */
export function openWs(k: Kit, p: { path: string; cookie?: string; origin?: string | null; host?: string; headers?: Record<string, string> }): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: p.host ?? k.host, ...p.headers };
    if (p.cookie) headers.cookie = `${k.config.publicUrl.startsWith('https:') ? '__Host-halugraph' : 'hlg_session'}=${p.cookie}`;
    const ws = new WebSocket(`ws://127.0.0.1:${k.gw.port}${p.path}`, {
      headers,
      origin: p.origin === null ? undefined : (p.origin ?? k.origin),
      maxPayload: 100 * 1024 * 1024,
      perMessageDeflate: true,
    });
    ws.once('open', () => resolve(ws));
    ws.once('error', () => {});
    ws.once('unexpected-response', (_req, res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => reject(Object.assign(new Error(`status ${res.statusCode}`), { status: res.statusCode, body: Buffer.concat(chunks).toString() })));
    });
  });
}

export function closedWith(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => ws.once('close', (code) => resolve(code)));
}
