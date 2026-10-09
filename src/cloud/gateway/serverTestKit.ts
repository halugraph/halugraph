/**
 * Test-only kit for the gateway core's tests (server.test.ts, serverProxy.test.ts): fakes of `GatewayDeps` (a session
 * store keyed by cookie with `onEnded`, a workspace manager whose `ProjectTarget` points at a local fake supervisor), a
 * fake supervisor that checks the workspace key and can be made hostile, a UI build in a temp folder, and raw HTTP /
 * WebSocket helpers that set any Host header. *(M7, zip)* The fake workspace manager has the services extension's
 * `ready` / `withProjects` / `limitsFor` (`client`: the supervisor client `ready` answers, e.g. serviceFakes.ts'
 * `fakeSupervisor`), so a route module that needs the workspace runs behind the real core. *(spec §13.13)* The fake
 * supervisor also answers the site-archive route
 * (`FakeSupervisor.siteArchive`: an archive — honest or built hostile with `siteArchiveBytes` —, dripped, cut, reset,
 * under another content type, or a JSON refusal). *(installers)* `downloadsDir`, `downloadKeys` and `env` (the gateway's
 * downloads; the kit never passes the test process's own environment). *(featured)* `deps` over the kit's fakes, the
 * sweeps' intervals and the grace; `fakeSiteCards` (an in-memory card cache) and `pictureCard`. Never imported by
 * production code.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import type { CloudUsage } from '../../shared/types';
import type { ReleaseKey } from '../../shared/desktop';
import type { CloudLimits, CloudWorkspace } from '../../shared/cloudApi';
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
  type SiteCard,
  type SiteCardImage,
  type SiteCardSource,
  type SupervisorClient,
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

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  let c = 0xffffffff;
  for (const b of out.subarray(4, 8 + data.length)) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  out.writeUInt32BE((c ^ 0xffffffff) >>> 0, 8 + data.length);
  return out;
}

/**
 * *(spec §13.14)* A real, decodable RGB PNG of `width` × `height` for the og picture tests (editor.png 1200 × 630,
 * editor@2x.png 2400 × 1260): a dark field with a lighter band whose colour comes from `variant`, so two variants have
 * different bytes (and hashes). Small: rows of one colour deflate to almost nothing.
 */
export function ogPng(width: number, height: number, variant = 0): Buffer {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const band = y >= height / 3 && y < (2 * height) / 3;
    const [r, g, b] = band ? [0x37, (0x94 + variant * 17) & 0xff, 0xff] : [0x1f, 0x1f, 0x1f];
    for (let x = 0; x < width; x++) raw.set([r, g, b], y * stride + 1 + x * 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

/** The first 16 hex digits of the SHA-256 of `bytes` (the og route's name for them). */
export function ogHash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}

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
  /**
   * *(M7, zip)* The supervisor client `ready` answers (the services extension the route modules use: `ready`,
   * `withProjects`, `limitsFor`); null → `ready` throws "starting".
   */
  client: SupervisorClient | null;
  ready(user: UserProfile, timeoutMs?: number): Promise<SupervisorClient>;
  withProjects<T>(userId: number, fn: (sync: () => Promise<null>) => Promise<T>): Promise<T>;
  limitsFor(user: UserProfile): CloudLimits;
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
    client: null,
    async ready(user: UserProfile) {
      w.calls.push(`ready ${user.id}`);
      if (!w.client) throw new WorkspaceUnavailable('starting', 'your workspace is starting', 2);
      return w.client;
    },
    withProjects: (_userId, fn) => fn(async () => null),
    limitsFor: () => ({ quotaBytes: 50 * 1024 ** 3, cpus: 4, memoryBytes: 6 * 1024 ** 3, pids: 2048, maxProjects: 20, maxRunningProjects: 4, maxAttachmentBytes: 50 * 1024 * 1024 }),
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

// ---------------------------------------------------------------------------
// *(featured, spec §13.16)* a fake card cache for the view's, the sweep's, the routes' and the server's tests
// ---------------------------------------------------------------------------

/** An in-memory `SiteCardSource`: the cards tests put in, slow ones that arrive later, and what was asked. */
export interface FakeSiteCards extends SiteCardSource {
  /** version → card (absent: `get` answers null). */
  cards: Map<string, SiteCard>;
  /** Versions not ready yet: `getAll` leaves them out (as after its budget); `arrive` makes them ready and late. */
  slow: Set<string>;
  /** Every `getAll` call. */
  asked: { versions: string[]; budgetMs: number }[];
  forgotten: string[];
  /** `get` and `getAll` throw this. */
  fail: Error | null;
  /** The card of a slow version is ready now: `onLate` callbacks hear of it. */
  arrive(version: string, card?: SiteCard): void;
}

export function fakeSiteCards(): FakeSiteCards {
  const late = new Set<(version: string) => void>();
  const c: FakeSiteCards = {
    cards: new Map(),
    slow: new Set(),
    asked: [],
    forgotten: [],
    fail: null,
    async get(version) {
      if (c.fail) throw c.fail;
      return c.slow.has(version) ? null : structuredClone(c.cards.get(version) ?? null);
    },
    async getAll(versions, budgetMs) {
      c.asked.push({ versions: [...versions], budgetMs });
      if (c.fail) throw c.fail;
      const out = new Map<string, SiteCard>();
      for (const v of versions) {
        const card = c.cards.get(v);
        if (card && !c.slow.has(v)) out.set(v, structuredClone(card));
      }
      return out;
    },
    onLate(cb) {
      late.add(cb);
      return () => late.delete(cb);
    },
    forget(version) {
      c.forgotten.push(version);
      c.cards.delete(version);
    },
    arrive(version, card) {
      c.slow.delete(version);
      if (card) c.cards.set(version, card);
      for (const cb of [...late]) cb(version);
    },
  };
  return c;
}

/** A card with a PNG picture for `version` (its ETag made from the version, so each version's picture differs). */
export function pictureCard(version: string, o: { title?: string; description?: string; width?: number; height?: number; size?: number; mime?: SiteCardImage['mime']; etag?: string; index?: number } = {}): SiteCard {
  const hex = createHash('sha256').update(`picture ${version}`).digest('hex').slice(0, 32);
  return {
    title: o.title ?? `Work ${version.slice(0, 6)}`,
    ...(o.description !== undefined ? { description: o.description } : {}),
    image: { path: 'og.png', index: o.index ?? 0, etag: o.etag ?? `"${hex}"`, mime: o.mime ?? 'image/png', width: o.width ?? 1200, height: o.height ?? 630, size: o.size ?? 2048, alt: 'A picture' },
  };
}

// ---------------------------------------------------------------------------
// site archives (spec §13.13 Wire format): honest and hostile ones, for the receiver's and the routes' tests
// ---------------------------------------------------------------------------

/** One file of a test archive: its path (text, or raw bytes for invalid UTF-8) and its body. */
export type ArchiveFile = [path: string | Buffer, body: Buffer | string];

export interface ArchiveSpec {
  compile?: string;
  files: ArchiveFile[];
  skipped?: number;
  /** Header fields to change (a lie), or the raw header line (without its "\n"). */
  header?: Partial<Record<'v' | 'compile' | 'files' | 'bytes' | 'pathBytes' | 'skipped', unknown>> & Record<string, unknown>;
  rawHeader?: Buffer | string;
  /** How it ends: the end marker (default), the abort frame (reason 1 unless given), or nothing. */
  end?: 'end' | 'abort' | 'none';
  abortReason?: number;
  /** Bytes after the end. */
  trailing?: Buffer;
  /** Cut the archive after this many bytes (a truncation). */
  cutAt?: number;
  /** A frame whose u16 path length is this (65534, 65535, 1025, 0 …) in place of the first file's. */
  pathLength?: number;
  /** The first file's declared size differs from its body by this much (+1: a byte too few follows). */
  sizeDelta?: number;
}

/** The bytes of a test archive (see `ArchiveSpec`). */
export function siteArchiveBytes(a: ArchiveSpec): Buffer {
  const files = a.files.map(([p, b]) => [Buffer.isBuffer(p) ? p : Buffer.from(p), Buffer.isBuffer(b) ? b : Buffer.from(b)] as const);
  const header = {
    v: 1,
    compile: a.compile ?? '20261001-100000',
    files: files.length,
    bytes: files.reduce((n, [, b]) => n + b.length, 0),
    pathBytes: files.reduce((n, [p]) => n + p.length, 0),
    skipped: a.skipped ?? 0,
    ...a.header,
  };
  const parts: Buffer[] = [Buffer.from(a.rawHeader ?? JSON.stringify(header)), Buffer.from('\n')];
  files.forEach(([p, b], i) => {
    const len = Buffer.alloc(2);
    len.writeUInt16BE(i === 0 && a.pathLength !== undefined ? a.pathLength : p.length);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(b.length + (i === 0 ? (a.sizeDelta ?? 0) : 0));
    parts.push(len, p, size, b);
  });
  if (a.end === 'abort') parts.push(Buffer.from([0xff, 0xff, a.abortReason ?? 1]));
  else if (a.end !== 'none') parts.push(Buffer.from([0, 0]));
  if (a.trailing) parts.push(a.trailing);
  const all = Buffer.concat(parts);
  return a.cutAt !== undefined ? all.subarray(0, a.cutAt) : all;
}

/**
 * How the fake supervisor answers `POST /control/projects/<slug>/site-archive`:
 * * `archive`: 200 `application/x-halugraph-site` with these bytes, written in `chunks` pieces (split points for the
 *   preview scan) every `dripMs` (a slow drip), then ended — or destroyed with `destroyAfter` (a reset);
 * * `json`: a refusal (status + body: a 404 without a code, a refusal whose `error` phishes …);
 * * `type`: the archive under another content type.
 */
export interface FakeSiteArchive {
  kind: 'archive' | 'json' | 'type';
  bytes?: Buffer;
  chunks?: number[];
  dripMs?: number;
  /** Destroy the response after writing everything (a reset instead of an end). */
  destroyAfter?: boolean;
  /** Never end the response after the bytes (a stall). */
  hang?: boolean;
  status?: number;
  body?: unknown;
  contentType?: string;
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
  /** *(spec §13.13)* The answer of `POST /control/projects/<slug>/site-archive` (default: a 404 without a code). */
  siteArchive: FakeSiteArchive | null;
  /** The JSON bodies of the site-archive requests seen. */
  siteArchiveRequests: { slug: string; body: unknown }[];
  close(): Promise<void>;
}

function answerSiteArchive(sup: FakeSupervisor, slug: string, req: IncomingMessage, res: ServerResponse): void {
  const chunks: Buffer[] = [];
  req.on('data', (c: Buffer) => chunks.push(c));
  req.on('end', () => {
    let body: unknown = null;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      // recorded as null
    }
    sup.siteArchiveRequests.push({ slug, body });
    const a = sup.siteArchive;
    if (!a) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":"not found"}');
      return;
    }
    if (a.kind === 'json') {
      res.writeHead(a.status ?? 422, { 'content-type': 'application/json' });
      res.end(JSON.stringify(a.body ?? {}));
      return;
    }
    res.writeHead(200, { 'content-type': a.kind === 'type' ? (a.contentType ?? 'application/octet-stream') : 'application/x-halugraph-site' });
    const bytes = a.bytes ?? Buffer.alloc(0);
    const cuts = [...(a.chunks ?? []), bytes.length].filter((n, i, all) => n > 0 && n <= bytes.length && (i === 0 || n > all[i - 1]));
    let at = 0;
    const next = (i: number): void => {
      if (res.destroyed) return;
      if (i >= cuts.length) {
        // (a moment later, so the headers and the bytes go out first: a reset, not a refused connection)
        if (a.destroyAfter) setTimeout(() => res.destroy(), 20);
        else if (!a.hang) res.end();
        return;
      }
      res.write(bytes.subarray(at, cuts[i]));
      at = cuts[i];
      if (a.dripMs) setTimeout(() => next(i + 1), a.dripMs);
      else next(i + 1);
    };
    next(0);
  });
}

export async function startFakeSupervisor(key = KEY): Promise<FakeSupervisor> {
  const sup: FakeSupervisor = { port: 0, seen: [], closed: [], wsReceived: [], wsSockets: [], wsCloses: [], handlers: new Map(), siteArchive: null, siteArchiveRequests: [], close: async () => {} };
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
    const site = /^\/control\/projects\/([^/]+)\/site-archive$/.exec(p);
    if (site && req.method === 'POST') return answerSiteArchive(sup, site[1], req, res);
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
  /** *(spec §13.14)* The og pictures' folder (`editor.png`, `editor@2x.png`); default: none (as from the sources). */
  ogDir?: string | null;
  /** The dashboard build's index.html (default `DASH_HTML`; e.g. the real src/dashboard/index.html). */
  dashHtml?: string;
  /** *(installers, spec §13.14 Downloads)* The downloads folder (`downloadsTestKit.ts`); default: none (as from the sources). */
  downloadsDir?: string | null;
  /** *(installers)* The keys the downloads may be signed by (default: the gateway's `trustedDownloadKeys` of `env`). */
  downloadKeys?: readonly ReleaseKey[];
  /** *(installers)* The environment the gateway reads `HALUGRAPH_UPDATE_KEYS` from (default: none — never the test's own). */
  env?: Record<string, string | undefined>;
  /** *(featured)* Dependencies to inject over the kit's fakes (e.g. `sites`, `cards`, `featured`). */
  deps?: Partial<GatewayDeps>;
  /** *(featured)* The site sweep's and the featured sweep's intervals, the unpin grace and the card extractions at once. */
  siteSweepIntervalMs?: number;
  featuredSweepIntervalMs?: number;
  featuredGraceMs?: number;
  siteCardConcurrency?: number;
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
  await fs.writeFile(path.join(dash, 'index.html'), o.dashHtml ?? DASH_HTML);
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
    ...o.deps,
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
    ...(o.ogDir !== undefined ? { ogDir: o.ogDir } : {}),
    ...(o.downloadsDir !== undefined ? { downloadsDir: o.downloadsDir } : {}),
    ...(o.downloadKeys !== undefined ? { downloadKeys: o.downloadKeys } : {}),
    ...(o.siteSweepIntervalMs !== undefined ? { siteSweepIntervalMs: o.siteSweepIntervalMs } : {}),
    ...(o.featuredSweepIntervalMs !== undefined ? { featuredSweepIntervalMs: o.featuredSweepIntervalMs } : {}),
    ...(o.featuredGraceMs !== undefined ? { featuredGraceMs: o.featuredGraceMs } : {}),
    ...(o.siteCardConcurrency !== undefined ? { siteCardConcurrency: o.siteCardConcurrency } : {}),
    env: o.env ?? {},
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
