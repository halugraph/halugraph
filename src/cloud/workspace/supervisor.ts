/**
 * The workspace supervisor — `halugraph-cloud workspace` (M7, spec §13.1, §13.4, §13.8). It runs inside a
 * workspace as the user (docker: `0.0.0.0:7070` in the container's own network namespace; process backend:
 * `127.0.0.1:0`, a child of the gateway) and is the gateway's only way into the workspace:
 *
 *   /control/*         the control API of `SupervisorClient` (src/cloud/contracts.ts; README.md lists the routes)
 *   /p/<slug>/…        → the project server, 127.0.0.1:<port>     (HTTP streaming and WebSocket upgrades)
 *   /pv/<slug>/…       → its preview listener, 127.0.0.1:<pport>  (HTTP only)
 *
 * Every request — upgrades included — must carry `x-halugraph-workspace-key` equal to the key read from
 * `--key-file` (never from the environment); the comparison is constant-time, and a wrong or missing key gets
 * 403 with the connection closed, before anything else is looked at.
 *
 * On SIGTERM (and `POST /control/shutdown`) every project server is stopped in parallel, then it exits.
 */
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { isValidSlug } from '../../shared/cloudNames';
import { detectRunningInstance } from '../../server/instance';
import type { Clock, SupervisorActivity, SupervisorProject } from '../contracts';
import { cloudCommand } from '../entry';
import { HttpError, readJsonBody, sendError, sendJson } from '../gateway/respond';
import { branchCommit, cloneBundle, openBundle, setTracking } from './gitOps';
import { identityFromEnv, parseIdentity, seedHome, type WorkspaceIdentity } from './home';
import { ProjectDirs, ProjectError } from './projects';
import {
  BUNDLE_CONTENT_TYPE,
  DEFAULT_MAX_RUNNING_PROJECTS,
  MAX_BUNDLE_BYTES,
  MAX_CONTROL_BODY_BYTES,
  MAX_RUNNING_PROJECTS_CAP,
  USAGE_MAX_AGE_MS,
  WORKSPACE_KEY_HEADER,
  asActivityResponse,
  asGitOperation,
  asGitPullResult,
  asGitRemoteInfo,
  asStartOptions,
  checkBranch,
  isSha,
  isValidWorkspaceKey,
  keyMatches,
  maxIso,
  parseListen,
  type SupervisorUsage,
} from './protocol';
import { proxyHttp, proxyUpgrade, writeRawResponse } from './proxy';
import { ProjectRunner, type CommandFor, type RunningProject } from './runner';
import { CachedMeasure, walkUsage } from './usage';
import { isInside } from '../../server/paths';
import crypto from 'node:crypto';

export interface SupervisorOptions {
  home: string;
  host: string;
  port: number;
  /** The workspace key (from `--key-file`). */
  key: string;
  clock?: Clock;
  log?: (line: string) => void;
  /** `--max-running-projects` (default 4); a start request may lower or raise it within 1…64. */
  maxRunningProjects?: number;
  /** For the first-start `.gitconfig` (spec §13.4). */
  identity?: WorkspaceIdentity | null;
  /** The skeleton copied into an empty home (default none; the CLI defaults to /etc/skel on Linux). */
  skelDir?: string | null;
  /** Base environment of project servers and git (default process.env); HOME is always the home. */
  env?: NodeJS.ProcessEnv;
  /** How a project server is started (default `cloudCommand`). */
  command?: CommandFor;
  readyTimeoutMs?: number;
  stopGraceMs?: number;
  /** Largest bundle accepted or produced (default 2 GiB; tests lower it). */
  maxBundleBytes?: number;
  /** Polling interval of the project server's pull operation (default 200 ms). */
  pollMs?: number;
  /** Called once `POST /control/shutdown` has been answered and everything stopped. */
  onShutdown?: () => void;
}

export interface RunningSupervisor {
  port: number;
  /** Stop every project server, then the listener. */
  close(): Promise<void>;
  closed: Promise<void>;
}

const systemClock: Clock = { now: () => Date.now() };

/** Serializes work per key (a project slug); several keys are taken in a fixed order. */
class KeyedLocks {
  private readonly tails = new Map<string, Promise<unknown>>();

  async run<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const sorted = [...new Set(keys)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const take = async (i: number): Promise<T> => {
      if (i === sorted.length) return fn();
      const key = sorted[i];
      const prev = this.tails.get(key) ?? Promise.resolve();
      let release!: () => void;
      const mine = new Promise<void>((r) => (release = r));
      const tail = prev.then(() => mine);
      this.tails.set(key, tail);
      await prev.catch(() => undefined);
      try {
        return await take(i + 1);
      } finally {
        release();
        if (this.tails.get(key) === tail) this.tails.delete(key);
      }
    };
    return take(0);
  }
}

/** JSON request to a project server on loopback (≤ `maxBytes` answer, JSON only). */
function localJson(port: number, method: string, urlPath: string, body: unknown, timeoutMs: number, maxBytes = 1024 * 1024): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = { host: `127.0.0.1:${port}`, accept: 'application/json' };
    if (text !== undefined) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(Buffer.byteLength(text));
    }
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers, agent: false, timeout: timeoutMs }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) {
          req.destroy(new Error('the project server answered too much'));
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        if (!/^application\/json\b/i.test(String(res.headers['content-type'] ?? ''))) return reject(new Error(`the project server answered ${res.statusCode} without JSON`));
        try {
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown });
        } catch {
          reject(new Error('the project server answered invalid JSON'));
        }
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('the project server did not answer in time')));
    req.on('error', reject);
    req.end(text);
  });
}

/** Save a request body to `file` (0600), at most `max` bytes (413 before or while reading). */
async function saveBody(req: IncomingMessage, file: string, max: number): Promise<number> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) throw new HttpError(413, `the bundle is larger than ${max} bytes`);
  const out = fs.createWriteStream(file, { mode: 0o600, flags: 'wx' });
  let n = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
      n += chunk.length;
      if (n > max) throw new HttpError(413, `the bundle is larger than ${max} bytes`);
      if (!out.write(chunk)) await once(out, 'drain');
    }
  } finally {
    out.end();
    await once(out, 'close').catch(() => undefined);
  }
  if (n === 0) throw new HttpError(400, 'the bundle is empty');
  return n;
}

function errorExtras(err: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const e = err as { running?: unknown; pid?: unknown };
  if (Array.isArray(e.running)) out.running = e.running;
  if (typeof e.pid === 'number') out.pid = e.pid;
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms).unref());
}

export async function startSupervisor(o: SupervisorOptions): Promise<RunningSupervisor> {
  if (!isValidWorkspaceKey(o.key)) throw new Error('the workspace key is missing or malformed');
  const clock = o.clock ?? systemClock;
  const log = o.log ?? (() => undefined);
  const home = path.resolve(o.home);
  const env: NodeJS.ProcessEnv = { ...(o.env ?? process.env), HOME: home };
  delete env.HALUGRAPH_USER_ID;
  delete env.HALUGRAPH_USER_LOGIN;
  delete env.HALUGRAPH_USER_NAME;
  const maxBundle = o.maxBundleBytes ?? MAX_BUNDLE_BYTES;
  const defaultLimit = Math.min(MAX_RUNNING_PROJECTS_CAP, Math.max(1, o.maxRunningProjects ?? DEFAULT_MAX_RUNNING_PROJECTS));
  const pollMs = o.pollMs ?? 200;

  await seedHome({ home, identity: o.identity ?? null, skelDir: o.skelDir ?? null });
  const dirs = new ProjectDirs({ home, clock, env });
  const runner = new ProjectRunner({ clock, log, env, command: o.command ?? ((sub) => cloudCommand(sub)), readyTimeoutMs: o.readyTimeoutMs, stopGraceMs: o.stopGraceMs });
  const locks = new KeyedLocks();
  let ownActivityAt: string | null = null;
  let shutdownRequested = false;
  const noteActivity = (): void => {
    ownActivityAt = new Date(clock.now()).toISOString();
  };

  await dirs.purgeTrash().catch((err: Error) => log(`supervisor: trash purge failed: ${err.message}`));
  const purgeTimer = setInterval(() => void dirs.purgeTrash().catch(() => undefined), 60 * 60 * 1000);
  purgeTimer.unref();

  const usage = new CachedMeasure<SupervisorUsage>(clock, USAGE_MAX_AGE_MS, async () => {
    const seen = new Set<string>();
    const projects: SupervisorUsage['projects'] = [];
    for (const p of await dirs.list()) {
      const compilesDir = path.join(p.root, 'agents', 'compiles');
      const real = await fsp.realpath(compilesDir).catch(() => null);
      const compiles = real && isInside(real, p.root) ? await walkUsage(compilesDir, seen) : { bytes: 0 };
      const rest = await walkUsage(p.root, seen);
      projects.push({ slug: p.slug, bytes: compiles.bytes + rest.bytes, compilesBytes: compiles.bytes });
    }
    const trash = await walkUsage(dirs.trashDir, seen);
    return { projects, trashBytes: trash.bytes, measuredAt: new Date(clock.now()).toISOString() };
  });

  const projectInfo = async (slug: string): Promise<SupervisorProject | null> => {
    const root = await dirs.resolve(slug);
    if (!root) return null;
    return toProject(slug, await dirs.readName(root), runner.get(slug));
  };
  const toProject = (slug: string, name: string | undefined, r: RunningProject | null): SupervisorProject => {
    const p: SupervisorProject = { slug, running: r !== null };
    if (name !== undefined) p.name = name;
    if (r) Object.assign(p, { port: r.port, previewPort: r.previewPort, terminalToken: r.terminalToken, startedAt: r.startedAt });
    return p;
  };
  const mustResolve = async (slug: string): Promise<string> => {
    const root = await dirs.resolve(slug);
    if (!root) throw new ProjectError(404, `no project named "${slug.slice(0, 60)}"`, 'not-found');
    return root;
  };
  /** 409 when a server started from a terminal runs for the project (spec §13.1). */
  const refuseIfRunningElsewhere = async (slug: string, root: string): Promise<void> => {
    if (runner.get(slug)) return;
    const { running } = await detectRunningInstance(root);
    if (running) {
      throw Object.assign(new ProjectError(409, `already running from a terminal (pid ${running.pid}) — stop it with \`halugraph stop ~/projects/${slug}\``, 'running-elsewhere'), { pid: running.pid });
    }
  };
  const mustRun = (slug: string): RunningProject => {
    const r = runner.get(slug);
    if (!r) throw new ProjectError(409, `the project "${slug}" is not running`, 'not-running', 'Open the project first.');
    return r;
  };
  const tmpDir = (): Promise<string> => fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-sv-'));

  // ---- routes ---------------------------------------------------------------

  type Handler = (req: IncomingMessage, res: ServerResponse, params: string[], url: URL) => Promise<void>;
  const routes: { method: string; re: RegExp; handle: Handler }[] = [];
  const route = (method: string, re: RegExp, handle: Handler): void => void routes.push({ method, re, handle });
  const json = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const body = await readJsonBody(req, MAX_CONTROL_BODY_BYTES);
    if (body === undefined) return {};
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, 'expected a JSON object');
    return body as Record<string, unknown>;
  };

  route('GET', /^\/control\/projects$/, async (_req, res) => {
    const list = await dirs.list();
    sendJson(res, 200, { projects: list.map((p) => toProject(p.slug, p.name, runner.get(p.slug))) });
  });

  route('POST', /^\/control\/projects$/, async (req, res) => {
    const b = await json(req);
    if (typeof b.slug !== 'string' || !isValidSlug(b.slug)) throw new ProjectError(400, 'invalid project name', 'bad-request');
    if (b.name !== undefined && (typeof b.name !== 'string' || b.name.length > 200)) throw new ProjectError(400, 'invalid name', 'bad-request');
    if (b.description !== undefined && (typeof b.description !== 'string' || b.description.length > 10_000)) throw new ProjectError(400, 'invalid description', 'bad-request');
    const slug = b.slug;
    await locks.run([slug], () => dirs.create(slug, { name: b.name as string | undefined, description: b.description as string | undefined }));
    noteActivity();
    usage.invalidate();
    sendJson(res, 200, await projectInfo(slug));
  });

  route('POST', /^\/control\/projects\/import$/, async (req, res, _p, url) => {
    const slug = url.searchParams.get('slug') ?? '';
    const branch = url.searchParams.get('branch') ?? '';
    if (!isValidSlug(slug)) throw new ProjectError(400, 'invalid project name', 'bad-request');
    if (!checkBranch(branch)) throw new ProjectError(400, 'invalid branch name', 'bad-request');
    const tmp = await tmpDir();
    try {
      const bundle = path.join(tmp, 'in.bundle');
      await saveBody(req, bundle, maxBundle);
      await locks.run([slug], async () => {
        const entry = dirs.entryPath(slug);
        const taken = async (): Promise<boolean> => fsp.lstat(entry).then(() => true, () => false);
        if (await taken()) throw new ProjectError(409, `a project named "${slug}" already exists`, 'exists', 'Choose another name.');
        await fsp.mkdir(dirs.projectsDir, { recursive: true });
        const staging = path.join(dirs.projectsDir, `.import-${slug}-${crypto.randomBytes(6).toString('hex')}`);
        await cloneBundle({ bundle, branch, dest: staging, env });
        try {
          if (await taken()) throw new ProjectError(409, `a project named "${slug}" already exists`, 'exists', 'Choose another name.');
          await fsp.rename(staging, entry);
        } catch (err) {
          await fsp.rm(staging, { recursive: true, force: true }).catch(() => undefined);
          throw err;
        }
      });
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
    noteActivity();
    usage.invalidate();
    sendJson(res, 200, await projectInfo(slug));
  });

  route('GET', /^\/control\/projects\/([^/]+)$/, async (_req, res, [slug]) => {
    const p = await projectInfo(slug);
    if (!p) throw new ProjectError(404, `no project named "${slug.slice(0, 60)}"`, 'not-found');
    sendJson(res, 200, p);
  });

  route('POST', /^\/control\/projects\/([^/]+)\/rename$/, async (req, res, [slug]) => {
    const b = await json(req);
    const to = b.to;
    if (typeof to !== 'string' || !isValidSlug(to)) throw new ProjectError(400, 'invalid new project name', 'bad-request');
    await locks.run([slug, to], async () => {
      const root = await mustResolve(slug);
      await refuseIfRunningElsewhere(slug, root);
      await runner.stop(slug);
      await dirs.rename(slug, to);
    });
    noteActivity();
    usage.invalidate();
    sendJson(res, 200, await projectInfo(to));
  });

  route('POST', /^\/control\/projects\/([^/]+)\/trash$/, async (_req, res, [slug]) => {
    const trashedAs = await locks.run([slug], async () => {
      const root = await mustResolve(slug);
      await refuseIfRunningElsewhere(slug, root);
      await runner.stop(slug);
      return dirs.trash(slug);
    });
    noteActivity();
    usage.invalidate();
    sendJson(res, 200, { trashedAs });
  });

  route('POST', /^\/control\/projects\/([^/]+)\/start$/, async (req, res, [slug]) => {
    const b = await json(req);
    const parsed = asStartOptions(b, slug);
    if (!parsed.ok) throw new ProjectError(400, parsed.error, 'bad-request');
    const opts = parsed.value;
    const r = await locks.run([slug], async () => {
      const root = await mustResolve(slug);
      return runner.start(slug, { root, publicOrigin: opts.publicOrigin, maxAttachmentMb: opts.maxAttachmentMb, hosted: opts.hosted, previewBaseUrl: opts.previewBaseUrl, codexSandbox: opts.codexSandbox }, opts.maxRunningProjects ?? defaultLimit);
    });
    sendJson(res, 200, toProject(slug, await dirs.readName(r.root), r));
  });

  route('POST', /^\/control\/projects\/([^/]+)\/stop$/, async (_req, res, [slug]) => {
    if (!isValidSlug(slug)) throw new ProjectError(400, 'invalid project name', 'bad-request');
    await locks.run([slug], () => runner.stop(slug));
    sendJson(res, 200, { ok: true });
  });

  route('GET', /^\/control\/projects\/([^/]+)\/git$/, async (_req, res, [slug]) => {
    await mustResolve(slug);
    const r = mustRun(slug);
    const { status, json: answer } = await localJson(r.port, 'GET', '/api/git/remote', undefined, 30_000);
    if (status !== 200) return void sendJson(res, status >= 400 && status < 500 ? status : 502, answer);
    const info = asGitRemoteInfo(answer);
    if (!info) throw new HttpError(502, 'the project server sent an invalid answer');
    sendJson(res, 200, info);
  });

  route('POST', /^\/control\/projects\/([^/]+)\/bundle$/, async (req, res, [slug]) => {
    const b = await json(req);
    if (!checkBranch(b.branch)) throw new ProjectError(400, 'invalid branch name', 'bad-request');
    const branch = b.branch;
    const root = await mustResolve(slug);
    if (!(await branchCommit(root, branch, env))) throw new ProjectError(404, `the project has no branch "${branch}"`, 'not-found');
    const bundle = openBundle(root, branch, env);
    res.on('close', () => {
      if (!res.writableFinished) bundle.kill();
    });
    const stream = bundle.stream;
    let sent = 0;
    let started = false;
    await new Promise<void>((resolve) => {
      stream.on('data', (chunk: Buffer) => {
        if (!started) {
          started = true;
          res.writeHead(200, { 'content-type': BUNDLE_CONTENT_TYPE, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        }
        sent += chunk.length;
        if (sent > maxBundle) {
          log(`supervisor: the bundle of ${slug} is larger than ${maxBundle} bytes; aborted`);
          bundle.kill();
          res.destroy();
          return;
        }
        if (!res.write(chunk)) {
          stream.pause();
          res.once('drain', () => stream.resume());
        }
      });
      stream.on('end', () => resolve());
      stream.on('close', () => resolve());
      stream.on('error', () => resolve());
    });
    const done = await bundle.done;
    if (res.destroyed) return;
    if (done.code !== 0) {
      if (started) return void res.destroy();
      throw new ProjectError(500, `git bundle failed: ${done.stderr.trim().split('\n').at(-1)?.slice(0, 300) ?? ''}`);
    }
    if (!started) throw new ProjectError(500, 'git bundle wrote nothing');
    res.end();
  });

  route('POST', /^\/control\/projects\/([^/]+)\/pull$/, async (req, res, [slug], url) => {
    const branch = url.searchParams.get('branch') ?? '';
    if (!checkBranch(branch)) throw new ProjectError(400, 'invalid branch name', 'bad-request');
    await mustResolve(slug);
    mustRun(slug);
    const tmp = await tmpDir();
    let gone = false;
    res.on('close', () => (gone = !res.writableFinished));
    /** The answer, sent only after the bundle is gone. */
    let answer: { status: number; body: unknown };
    try {
      const bundle = path.join(tmp, 'pull.bundle');
      await saveBody(req, bundle, maxBundle);
      const r = mustRun(slug);
      const started = await localJson(r.port, 'POST', '/api/git/pull', { bundle, branch }, 60_000);
      let op = asGitOperation(started.json);
      const direct = asGitPullResult(started.json);
      if (started.status >= 400) answer = { status: started.status < 500 ? started.status : 502, body: started.json };
      else if (direct && !op) answer = { status: 200, body: direct };
      else {
        if (!op) throw new HttpError(502, 'the project server sent an invalid answer');
        const deadline = clock.now() + 20 * 60_000;
        while (op.state === 'running' && !gone) {
          if (clock.now() > deadline) throw new ProjectError(504, 'the pull did not finish in time');
          await sleep(pollMs);
          const next = await localJson(r.port, 'GET', `/api/git/operations/${encodeURIComponent(op.id)}`, undefined, 30_000);
          const parsed = asGitOperation(next.json);
          if (next.status !== 200 || !parsed) throw new HttpError(502, 'the project server sent an invalid answer');
          op = parsed;
        }
        if (op.state === 'failed' || !op.result || !('merged' in op.result)) {
          const e = op.error ?? { code: 'failed' as const, message: 'the pull failed' };
          answer = { status: 409, body: { error: e.message, ...(e.hint ? { hint: e.hint } : {}), code: e.code } };
        } else answer = { status: 200, body: op.result };
      }
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
    if (!gone) sendJson(res, answer.status, answer.body);
  });

  route('POST', /^\/control\/projects\/([^/]+)\/tracking$/, async (req, res, [slug]) => {
    const b = await json(req);
    if (!checkBranch(b.branch)) throw new ProjectError(400, 'invalid branch name', 'bad-request');
    if (!isSha(b.sha)) throw new ProjectError(400, 'invalid commit sha', 'bad-request');
    const root = await mustResolve(slug);
    await setTracking(root, b.branch, b.sha, env);
    sendJson(res, 200, { ok: true });
  });

  route('GET', /^\/control\/activity$/, async (_req, res) => {
    const running = runner.list();
    const results = await Promise.all(
      running.map(async (r) => {
        try {
          const { status, json: answer } = await localJson(r.port, 'GET', '/api/activity', undefined, 5000, 64 * 1024);
          const activity = status === 200 ? asActivityResponse(answer) : null;
          return activity ? { slug: r.slug, activity } : null;
        } catch {
          return null;
        }
      }),
    );
    const projects = results.filter((p): p is SupervisorActivity['projects'][number] => p !== null);
    const nowIso = new Date(clock.now()).toISOString();
    const lastActivityAt = maxIso([ownActivityAt, ...projects.flatMap((p) => [p.activity.lastIoAt, p.activity.lastAgentActivityAt, p.activity.compileActive ? nowIso : null])]);
    sendJson(res, 200, { lastActivityAt, projects } satisfies SupervisorActivity);
  });

  route('GET', /^\/control\/usage$/, async (_req, res) => {
    sendJson(res, 200, await usage.get());
  });

  route('POST', /^\/control\/trash\/empty$/, async (_req, res) => {
    await dirs.emptyTrash();
    noteActivity();
    usage.invalidate();
    sendJson(res, 200, { ok: true });
  });

  route('POST', /^\/control\/shutdown$/, async (_req, res) => {
    shutdownRequested = true;
    sendJson(res, 200, { ok: true });
    res.once('finish', () => void close());
  });

  // ---- the listener ---------------------------------------------------------

  const forbidden = (res: ServerResponse): void => {
    const body = JSON.stringify({ error: 'forbidden' });
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), connection: 'close', 'cache-control': 'no-store' });
    res.end(body, () => res.socket?.destroy());
  };

  /** `/p/<slug>…` or `/pv/<slug>…` → [kind, slug, the upstream path with the query]. */
  const proxyTarget = (rawUrl: string): { kind: 'p' | 'pv'; slug: string; path: string } | null => {
    const m = /^\/(p|pv)\/([^/?#]+)(.*)$/s.exec(rawUrl);
    if (!m || !isValidSlug(m[2])) return null;
    let rest = m[3];
    if (rest === '' || rest.startsWith('?')) rest = `/${rest}`;
    if (!rest.startsWith('/')) return null;
    return { kind: m[1] as 'p' | 'pv', slug: m[2], path: rest };
  };

  const onRequest = (req: IncomingMessage, res: ServerResponse): void => {
    if (!keyMatches(o.key, req.headers[WORKSPACE_KEY_HEADER])) return forbidden(res);
    const rawUrl = req.url ?? '/';
    const target = proxyTarget(rawUrl);
    if (target) {
      const r = runner.get(target.slug);
      if (!r) return sendError(res, 503, `the project "${target.slug}" is not running`, undefined, 'not-running');
      return proxyHttp(req, res, target.kind === 'p' ? r.port : r.previewPort, target.path);
    }
    let url: URL;
    try {
      url = new URL(rawUrl, 'http://supervisor.invalid');
    } catch {
      return sendError(res, 400, 'bad request');
    }
    const method = req.method ?? 'GET';
    let pathMatched = false;
    for (const r of routes) {
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      pathMatched = true;
      if (r.method !== method) continue;
      void r.handle(req, res, m.slice(1), url).catch((err: unknown) => {
        if (res.headersSent) return void res.destroy();
        if (err instanceof ProjectError) return sendJson(res, err.status, { error: err.message, ...(err.hint ? { hint: err.hint } : {}), ...(err.code ? { code: err.code } : {}), ...errorExtras(err) }, err.status === 413 ? { connection: 'close' } : {});
        if (err instanceof HttpError) return sendError(res, err.status, err.message, err.hint, err.code, err.status === 413 ? { connection: 'close' } : {});
        log(`supervisor: ${req.method} ${url.pathname} failed: ${(err as Error)?.stack ?? String(err)}`);
        sendError(res, 500, 'the supervisor failed', (err as Error)?.message?.slice(0, 300));
      });
      return;
    }
    if (pathMatched) return sendError(res, 405, 'method not allowed');
    sendError(res, 404, 'not found');
  };

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    socket.on('error', () => socket.destroy());
    if (!keyMatches(o.key, req.headers[WORKSPACE_KEY_HEADER])) return writeRawResponse(socket, 403, 'Forbidden', JSON.stringify({ error: 'forbidden' }));
    const target = proxyTarget(req.url ?? '/');
    if (!target || target.kind !== 'p') return writeRawResponse(socket, 404, 'Not Found', JSON.stringify({ error: 'not found' }));
    const r = runner.get(target.slug);
    if (!r) return writeRawResponse(socket, 503, 'Service Unavailable', JSON.stringify({ error: `the project "${target.slug}" is not running` }));
    proxyUpgrade(req, socket, head, r.port, target.path);
  };

  const server = http.createServer({ requestTimeout: 0, headersTimeout: 60_000, maxHeaderSize: 64 * 1024 }, onRequest);
  server.on('upgrade', onUpgrade);
  server.on('clientError', (_err, socket) => socket.destroy());
  server.listen(o.port, o.host);
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : o.port;

  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));
  let closing: Promise<void> | null = null;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      clearInterval(purgeTimer);
      server.close();
      await runner.stopAll().catch((err: Error) => log(`supervisor: stopping project servers failed: ${err.message}`));
      server.closeIdleConnections();
      const force = setTimeout(() => server.closeAllConnections(), 2000);
      force.unref();
      await new Promise<void>((r) => {
        if (!server.listening) return r();
        server.once('close', () => r());
      }).catch(() => undefined);
      server.closeAllConnections();
      clearTimeout(force);
      if (shutdownRequested) o.onShutdown?.();
      resolveClosed();
    })();
    return closing;
  };
  return { port, close, closed };
}

// ---------------------------------------------------------------------------
// halugraph-cloud workspace
// ---------------------------------------------------------------------------

export const DEFAULT_KEY_FILE = '/run/halugraph/workspace.key';
export const DEFAULT_LISTEN = '0.0.0.0:7070';

export interface SupervisorArgs {
  listen: { host: string; port: number };
  keyFile: string;
  home: string;
  maxRunningProjects: number;
  identity: WorkspaceIdentity | null;
  skelDir: string | null;
  exitWithStdin: boolean;
}

const USAGE = `usage: halugraph-cloud workspace [--listen <host:port>] [--key-file <file>] [--home <dir>]
  [--max-running-projects <n>] [--user-id <id> --login <login> [--name <name>]] [--skel <dir> | --no-skel] [--exit-with-stdin]`;

/** Parse the flags of `halugraph-cloud workspace`; a string is the error. */
export function parseSupervisorArgs(argv: readonly string[], env: NodeJS.ProcessEnv): SupervisorArgs | string {
  const flags = new Map<string, string>();
  const bool = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--exit-with-stdin' || a === '--no-skel') {
      bool.add(a);
      continue;
    }
    if (!['--listen', '--key-file', '--home', '--max-running-projects', '--user-id', '--login', '--name', '--skel'].includes(a)) return `unknown argument: ${a}\n${USAGE}`;
    const v = argv[i + 1];
    if (v === undefined) return `${a} needs a value\n${USAGE}`;
    flags.set(a, v);
    i++;
  }
  const listen = parseListen(flags.get('--listen') ?? DEFAULT_LISTEN);
  if (!listen) return `invalid --listen (expected host:port)\n${USAGE}`;
  const maxRaw = flags.get('--max-running-projects');
  const max = maxRaw === undefined ? DEFAULT_MAX_RUNNING_PROJECTS : Number(maxRaw);
  if (!Number.isInteger(max) || max < 1 || max > MAX_RUNNING_PROJECTS_CAP) return `invalid --max-running-projects (1…${MAX_RUNNING_PROJECTS_CAP})`;
  let identity: WorkspaceIdentity | null = null;
  if (flags.has('--user-id') || flags.has('--login')) {
    identity = parseIdentity(flags.get('--user-id'), flags.get('--login'), flags.get('--name'));
    if (!identity) return 'invalid --user-id / --login';
  } else {
    identity = identityFromEnv(env);
  }
  const home = path.resolve(flags.get('--home') ?? (env.HOME || os.homedir()));
  const skelDir = bool.has('--no-skel') ? null : (flags.get('--skel') ?? (process.platform === 'linux' ? '/etc/skel' : null));
  return { listen, keyFile: flags.get('--key-file') ?? DEFAULT_KEY_FILE, home, maxRunningProjects: max, identity, skelDir, exitWithStdin: bool.has('--exit-with-stdin') };
}

/** Read the workspace key: a regular file of at most 1 KiB holding a base64url key. */
export async function readKeyFile(file: string): Promise<string> {
  const st = await fsp.stat(file);
  if (!st.isFile() || st.size > 1024) throw new Error(`${file} is not a key file`);
  const key = (await fsp.readFile(file, 'utf8')).trim();
  if (!isValidWorkspaceKey(key)) throw new Error(`${file} does not hold a valid workspace key`);
  return key;
}

/** `halugraph-cloud workspace …` → exit code. */
export async function runSupervisor(argv: readonly string[]): Promise<number> {
  const args = parseSupervisorArgs(argv, process.env);
  if (typeof args === 'string') {
    process.stderr.write(`halugraph-cloud workspace: ${args}\n`);
    return 2;
  }
  let key: string;
  try {
    key = await readKeyFile(args.keyFile);
  } catch (err) {
    process.stderr.write(`halugraph-cloud workspace: ${(err as Error).message}\n`);
    return 1;
  }
  const log = (line: string): void => void process.stderr.write(`${line}\n`);
  let sup: RunningSupervisor;
  let shutdownRequested!: () => void;
  const shutdown = new Promise<void>((r) => (shutdownRequested = r));
  try {
    sup = await startSupervisor({ home: args.home, host: args.listen.host, port: args.listen.port, key, log, maxRunningProjects: args.maxRunningProjects, identity: args.identity, skelDir: args.skelDir, onShutdown: () => shutdownRequested() });
  } catch (err) {
    process.stderr.write(`halugraph-cloud workspace: ${(err as Error).message}\n`);
    return 1;
  }
  process.stdout.write(`${JSON.stringify({ ready: { port: sup.port } })}\n`);
  const stop = (): void => void sup.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  const stdin = process.stdin;
  if (args.exitWithStdin) {
    stdin.on('end', stop);
    stdin.on('close', stop);
    stdin.on('error', stop);
    stdin.resume();
  }
  await Promise.race([sup.closed, shutdown.then(() => sup.closed)]);
  process.off('SIGTERM', stop);
  process.off('SIGINT', stop);
  if (args.exitWithStdin) stdin.destroy();
  // a handle nobody closed must not keep the process alive
  setTimeout(() => process.exit(0), 3000).unref();
  return 0;
}
