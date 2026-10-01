/**
 * The in-process cloud harness (spec §13.11 "Gateway in process", `halugraph-cloud dev`): a fake GitHub (with
 * smart HTTP git through `createFakeGitHttp` and a test GitHub App key pair), a temporary data dir, an ACL file,
 * and a gateway with the `process` backend on `http://hlg.localhost:<port>` (previews on
 * `http://<id>.hlgpv.localhost:<port>`, a different site, like production). Everything binds 127.0.0.1; requests
 * from node connect to 127.0.0.1 and send the public Host header, so nothing depends on how `*.localhost` resolves.
 *
 * Helpers: `signIn(login)` runs the real login (gateway → fake GitHub `?login=` → callback) and returns a session
 * that sends requests as that user (exact Origin, JSON, Fetch Metadata for mutating calls); `request` sends raw
 * ones; `writeAcl` rewrites the ACL file; `seedRepo` puts a commit into a bare repository of the fake GitHub.
 *
 * Test-only (and `halugraph-cloud dev`): never imported by product code.
 */
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import v8 from 'node:v8';
import vm from 'node:vm';
import type { Clock, CloudConfig, GatewaySecrets, WsdApi } from '../contracts';
import { startGateway } from '../gateway/server';
import { createGithubApp } from '../wsd/githubApp';
import { createLocalWsd } from '../wsd/local';
import { devReleaseName } from '../config';
import { createFakeGitHttp } from './fakeGitHttp';
import { startFakeGithub, type FakeGithub, type FakeInstallation } from './fakeGithub';

export interface HarnessUser {
  id: number;
  login: string;
  name?: string;
}

export interface CloudHarnessOptions {
  users: HarnessUser[];
  /** Logins with `role: admin` (pinned by id in the ACL). */
  admins?: string[];
  /** Overrides of the generated configuration (top-level keys replace; nested objects are merged one level). */
  config?: Partial<CloudConfig>;
  uiDir?: string;
  dashboardDir?: string;
  /** App installations on the fake GitHub; each repository gets a bare repository on its smart HTTP. */
  installations?: FakeInstallation[];
  /** ACL entries beyond the plain users (e.g. limit overrides); default: every user, admins pinned by id. */
  aclYaml?: string;
  clock?: Clock;
  log?: (line: string) => void;
  /** Wraps the process backend's wsd (tests: fake usage numbers, a hostile workspace endpoint …). */
  wrapWsd?: (wsd: WsdApi) => WsdApi;
  /** The workspace manager's idle loop (default 60 s): e2e's idle test runs it every second (startGateway). */
  idleIntervalMs?: number;
  /** The workspace manager's separate usage poll (default none). */
  usageIntervalMs?: number;
}

export interface HarnessResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  text: string;
  json(): any;
}

export interface RequestOptions {
  method?: string;
  /** Path with query, e.g. "/_/api/me". */
  path: string;
  /** Host header (default the public host); use `previewHost(id)` for previews. */
  host?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** Cookie header value. */
  cookie?: string;
}

export interface HarnessSession {
  login: string;
  /** "name=value" of the session cookie. */
  cookie: string;
  request(o: Omit<RequestOptions, 'cookie'>): Promise<HarnessResponse>;
  get(p: string, headers?: Record<string, string>): Promise<HarnessResponse>;
  /** A mutating JSON request with the exact Origin and same-origin Fetch Metadata. */
  post(p: string, body?: unknown, headers?: Record<string, string>): Promise<HarnessResponse>;
  put(p: string, body?: unknown, headers?: Record<string, string>): Promise<HarnessResponse>;
  del(p: string, body?: unknown, headers?: Record<string, string>): Promise<HarnessResponse>;
}

type Gateway = Awaited<ReturnType<typeof startGateway>>;

export interface CloudHarness {
  /** "http://hlg.localhost:<port>" (no trailing slash). */
  url: string;
  port: number;
  /** "hlg.localhost:<port>" */
  host: string;
  config: CloudConfig;
  gateway: Gateway;
  github: FakeGithub;
  dataDir: string;
  aclPath: string;
  /** Root of the fake GitHub's bare repositories (`<root>/<owner>/<repo>.git`). */
  gitRoot: string;
  /** Environment for git commands of a test (clean global configuration). */
  gitEnv: NodeJS.ProcessEnv;
  previewHost(previewId: string): string;
  request(o: RequestOptions): Promise<HarnessResponse>;
  signIn(login: string): Promise<HarnessSession>;
  writeAcl(yaml: string): Promise<void>;
  /** Commit `files` on `branch` into the bare repository `owner/repo` (created when missing) → the commit sha. */
  seedRepo(fullName: string, files: Record<string, string>, branch?: string): Promise<string>;
  close(): Promise<void>;
}

const PREVIEW_DOMAIN = 'hlgpv.localhost';

/** A free TCP port on 127.0.0.1 (the gateway then listens on it; retried on EADDRINUSE). */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

export function defaultAclYaml(users: HarnessUser[], admins: string[]): string {
  const lines = ['version: 1', 'users:'];
  for (const u of users) {
    lines.push(`  - github: ${u.login}`, `    id: ${u.id}`);
    if (admins.includes(u.login)) lines.push('    role: admin');
  }
  if (users.length === 0) lines[1] = 'users: []';
  return lines.join('\n') + '\n';
}

function merge<T extends object>(base: T, over: Partial<T> | undefined): T {
  if (!over) return base;
  const out = { ...base } as Record<string, unknown>;
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = v !== null && typeof v === 'object' && !Array.isArray(v) && b !== null && typeof b === 'object' && !Array.isArray(b) ? { ...(b as object), ...(v as object) } : v;
  }
  return out as T;
}

export function harnessConfig(o: { port: number; dataDir: string; aclPath: string; githubUrl: string; overrides?: Partial<CloudConfig> }): CloudConfig {
  const base: CloudConfig = {
    publicUrl: `http://hlg.localhost:${o.port}`,
    previewDomain: PREVIEW_DOMAIN,
    previewSameSite: false,
    previewPort: o.port,
    listen: { kind: 'tcp', host: '127.0.0.1', port: o.port },
    dataDir: o.dataDir,
    aclPath: o.aclPath,
    insecureDev: true,
    github: { appId: 4242, appSlug: 'halugraph-dev', clientId: 'Iv1.harness', apiUrl: o.githubUrl, webUrl: o.githubUrl, gitUrl: o.githubUrl },
    backend: 'process',
    docker: {
      runtime: 'runc',
      subnetPool: '10.213.0.0/16',
      dns: ['1.1.1.1', '9.9.9.9'],
      slice: 'halugraph-ws.slice',
      uidBase: 2000000,
      codexSandbox: 'none',
      wsdSocket: path.join(o.dataDir, 'wsd.sock'),
    },
    store: { images: path.join(o.dataDir, 'images'), mounts: path.join(o.dataDir, 'mnt'), preallocate: true, budgetGb: 600, overcommit: 2, hostMinFreeGb: 0 },
    firewall: { extraBlocked: [] },
    limits: { quotaGb: 50, cpus: 4, memoryGb: 6, pids: 2048, tmpGb: 2, maxProjects: 20, maxRunningProjects: 4, maxAttachmentMb: 50 },
    limitsMax: { quotaGb: 200, cpus: 8, memoryGb: 12, pids: 8192, maxProjects: 100, maxRunningProjects: 8 },
    capacity: { maxRunningWorkspaces: 6, maxCommittedMemoryGb: 36, minMemAvailableGb: 0, maxConcurrentJobs: 2 },
    idle: { stopAfterMin: 30, unattendedMaxH: 8 },
    sessions: { idleHours: 72, absoluteDays: 14, perUser: 20 },
    // the release name from the sources (spec §13.9): what the gateway labels, starts and serves
    version: devReleaseName(),
  };
  return merge(base, o.overrides);
}

function parseSetCookies(h: http.IncomingHttpHeaders): Map<string, string> {
  const jar = new Map<string, string>();
  for (const line of h['set-cookie'] ?? []) {
    const first = line.split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) jar.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
  }
  return jar;
}

/** One HTTP request to 127.0.0.1:<port> with an explicit Host header. */
export function rawRequest(port: number, host: string, o: RequestOptions): Promise<HarnessResponse> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host, ...(o.headers ?? {}) };
    if (o.cookie) headers.cookie = o.cookie;
    if (o.body !== undefined) headers['content-length'] = String(Buffer.byteLength(o.body));
    const req = http.request({ host: '127.0.0.1', port, method: o.method ?? 'GET', path: o.path, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        const text = body.toString('utf8');
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, text, json: () => JSON.parse(text) });
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (o.body !== undefined) req.end(o.body);
    else req.end();
  });
}

/**
 * Processes below `pid` (POSIX `ps`), for "nothing is left running" checks; each with its command line.
 * Linux / macOS only (cloud mode is Linux-only, spec §13).
 */
export function descendantProcesses(pid: number = process.pid): { pid: number; ppid: number; args: string }[] {
  const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' });
  const rows = out
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3] }));
  const below = new Set<number>([pid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of rows) {
      if (!below.has(r.pid) && below.has(r.ppid)) {
        below.add(r.pid);
        grew = true;
      }
    }
  }
  return rows.filter((r) => r.pid !== pid && below.has(r.pid) && !/\bps -A -o\b/.test(r.args));
}

async function removeTree(dir: string): Promise<void> {
  for (let i = 0; i < 20; i++) {
    try {
      await fsp.rm(dir, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

export async function startCloudHarness(o: CloudHarnessOptions): Promise<CloudHarness> {
  const log = o.log ?? (() => {});
  const ownTemp = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg cloud é-'));
  const dataDir = o.config?.dataDir ?? path.join(ownTemp, 'data');
  await fsp.mkdir(dataDir, { recursive: true });
  const aclPath = o.config?.aclPath ?? path.join(ownTemp, 'acl.yaml');
  const gitRoot = path.join(ownTemp, 'github');
  await fsp.mkdir(gitRoot, { recursive: true });
  const gitHome = path.join(ownTemp, 'git-home');
  await fsp.mkdir(gitHome, { recursive: true });
  const gitConfigFile = path.join(gitHome, '.gitconfig');
  await fsp.writeFile(gitConfigFile, '[user]\n\tname = Harness\n\temail = harness@example.invalid\n[init]\n\tdefaultBranch = main\n');
  const gitEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: gitHome,
    GIT_CONFIG_GLOBAL: gitConfigFile,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: fs.realpathSync(os.tmpdir()),
    LC_ALL: 'C',
  };
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  const admins = o.admins ?? [];
  await fsp.writeFile(aclPath, o.aclYaml ?? defaultAclYaml(o.users, admins), { mode: 0o600 });

  // the test GitHub App: wsd (here the local stand-in) signs JWTs with the private key, the fake GitHub checks them
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const appPrivatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const appPublicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const clientSecret = randomBytes(20).toString('hex');
  const appId = o.config?.github?.appId ?? 4242;
  const clientId = o.config?.github?.clientId ?? 'Iv1.harness';

  let github: FakeGithub | null = null;
  const gitHandler = createFakeGitHttp({ root: gitRoot, tokenRepo: (token) => github?.tokenRepo(token) ?? null });
  github = await startFakeGithub({
    users: o.users.map((u) => ({ id: u.id, login: u.login, ...(u.name !== undefined ? { name: u.name } : {}) })),
    clientId,
    clientSecret,
    appId,
    appSlug: o.config?.github?.appSlug ?? 'halugraph-dev',
    appPublicKeyPem: appPublicPem,
    installations: o.installations ?? [],
    gitHandler,
    ...(o.clock ? { clock: o.clock } : {}),
  });
  const gh = github;
  for (const inst of o.installations ?? []) {
    for (const r of inst.repos) {
      const bare = path.join(gitRoot, inst.account, `${r.name}.git`);
      await fsp.mkdir(path.dirname(bare), { recursive: true });
      git(path.dirname(bare), ['init', '--bare', '-q', `--initial-branch=${r.defaultBranch ?? 'main'}`, bare]);
    }
  }

  const secrets: GatewaySecrets = { githubClientSecret: clientSecret, sessionKey: new Uint8Array(randomBytes(32)) };
  const clock: Clock = o.clock ?? { now: () => Date.now() };

  let gateway: Gateway | null = null;
  let config: CloudConfig | null = null;
  let localWsd: ReturnType<typeof createLocalWsd> | null = null;
  let lastError: unknown = null;
  const fixedPort = o.config?.listen?.kind === 'tcp' && o.config.listen.port > 0 ? o.config.listen.port : null;
  for (let attempt = 0; attempt < 5 && !gateway; attempt++) {
    const port = fixedPort ?? (await freePort());
    config = harnessConfig({ port, dataDir, aclPath, githubUrl: gh.url, overrides: o.config });
    config.github = { ...config.github, apiUrl: gh.url, webUrl: gh.url, gitUrl: gh.url, appId, clientId };
    const githubApp = createGithubApp({ appId, privateKeyPem: appPrivatePem, apiUrl: gh.url, clock });
    const wsd = createLocalWsd({ config, clock, log, githubApp });
    localWsd = wsd;
    try {
      gateway = await startGateway({
        config,
        secrets,
        clock,
        deps: { wsd: o.wrapWsd ? o.wrapWsd(wsd) : wsd },
        ...(o.uiDir !== undefined ? { uiDir: o.uiDir } : {}),
        ...(o.dashboardDir !== undefined ? { dashboardDir: o.dashboardDir } : {}),
        ...(o.idleIntervalMs !== undefined ? { idleIntervalMs: o.idleIntervalMs } : {}),
        ...(o.usageIntervalMs !== undefined ? { usageIntervalMs: o.usageIntervalMs } : {}),
        log,
      });
    } catch (e) {
      lastError = e;
      wsd.close();
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || fixedPort !== null) break;
    }
  }
  if (!gateway || !config) {
    await gh.close();
    await removeTree(ownTemp);
    throw lastError instanceof Error ? lastError : new Error('the gateway did not start');
  }
  const gw = gateway;
  const cfg = config;
  const port = gw.port;
  const host = `hlg.localhost:${port}`;
  const url = `http://${host}`;

  const request = (r: RequestOptions) => rawRequest(port, r.host ?? host, r);

  async function signIn(login: string): Promise<HarnessSession> {
    const start = await request({ path: `/_/auth/login?return=${encodeURIComponent(`/${login}/`)}`, headers: { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
    if (start.status !== 302 || typeof start.headers.location !== 'string') throw new Error(`login start answered ${start.status}: ${start.text.slice(0, 300)}`);
    const jar = parseSetCookies(start.headers);
    const authorize = new URL(start.headers.location);
    authorize.searchParams.set('login', login);
    const gh2 = await rawRequest(Number(authorize.port), authorize.host, { path: authorize.pathname + authorize.search });
    if (gh2.status !== 302 || typeof gh2.headers.location !== 'string') throw new Error(`fake GitHub answered ${gh2.status}: ${gh2.text.slice(0, 300)}`);
    const callback = new URL(gh2.headers.location);
    const cookieHeader = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    const done = await rawRequest(port, callback.host, {
      path: callback.pathname + callback.search,
      cookie: cookieHeader,
      headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
    });
    const sessionJar = parseSetCookies(done.headers);
    const name = [...sessionJar.keys()].find((k) => k === 'hlg_session' || k === '__Host-halugraph');
    if (done.status !== 302 || !name) throw new Error(`login of ${login} was refused (${done.status}): ${done.text.slice(0, 300)}`);
    const cookie = `${name}=${sessionJar.get(name)}`;
    const send = (method: string, p: string, body: unknown, headers: Record<string, string> = {}) =>
      request({
        method,
        path: p,
        cookie,
        headers: { origin: url, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', ...headers },
        body: body === undefined ? '{}' : JSON.stringify(body),
      });
    return {
      login,
      cookie,
      request: (r) => request({ ...r, cookie }),
      get: (p, headers = {}) => request({ path: p, cookie, headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty', ...headers } }),
      post: (p, body, headers) => send('POST', p, body, headers),
      put: (p, body, headers) => send('PUT', p, body, headers),
      del: (p, body, headers) => send('DELETE', p, body, headers),
    };
  }

  async function seedRepo(fullName: string, files: Record<string, string>, branch = 'main'): Promise<string> {
    const [owner, repo] = fullName.split('/');
    const bare = path.join(gitRoot, owner, `${repo}.git`);
    if (!fs.existsSync(bare)) {
      await fsp.mkdir(path.dirname(bare), { recursive: true });
      git(path.dirname(bare), ['init', '--bare', '-q', bare]);
    }
    const work = await fsp.mkdtemp(path.join(ownTemp, 'seed-'));
    try {
      git(work, ['init', '-q', `--initial-branch=${branch}`]);
      for (const [file, content] of Object.entries(files)) {
        await fsp.mkdir(path.dirname(path.join(work, file)), { recursive: true });
        await fsp.writeFile(path.join(work, file), content);
      }
      git(work, ['add', '-A']);
      git(work, ['commit', '-q', '-m', 'seed']);
      git(work, ['push', '-q', '--force', bare, `HEAD:refs/heads/${branch}`]);
      return git(work, ['rev-parse', 'HEAD']);
    } finally {
      await removeTree(work);
    }
  }

  return {
    url,
    port,
    host,
    config: cfg,
    gateway: gw,
    github: gh,
    dataDir,
    aclPath,
    gitRoot,
    gitEnv,
    previewHost: (id) => `${id}.${PREVIEW_DOMAIN}:${port}`,
    request,
    signIn,
    writeAcl: (yaml) => fsp.writeFile(aclPath, yaml, { mode: 0o600 }),
    seedRepo,
    async close() {
      try {
        await gw.close();
      } finally {
        // the gateway closes the wsd it was given; this makes sure no workspace outlives the harness
        await localWsd?.shutdown().catch(() => undefined);
        await gh.close();
        // a --data-dir given by the caller (halugraph-cloud dev) is kept
        await removeTree(ownTemp);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// flow helpers for the integration tests
// ---------------------------------------------------------------------------

/** Poll `fn` until it returns a value other than undefined (or throws the last error after `timeoutMs`). */
export async function eventually<T>(fn: () => Promise<T | undefined>, timeoutMs = 90_000, intervalMs = 250): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  let last: unknown = null;
  for (;;) {
    try {
      const v = await fn();
      if (v !== undefined) return v;
    } catch (e) {
      last = e;
    }
    if (performance.now() > deadline) throw last instanceof Error ? last : new Error(`timed out after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/** Poll a gateway operation (`/_/api/operations/<id>` or a project's git operation path) until it ended. */
export async function finishedOperation(s: HarnessSession, path: string, timeoutMs = 120_000): Promise<any> {
  return eventually(async () => {
    const r = await s.get(path);
    if (r.status !== 200) throw new Error(`${path} answered ${r.status}: ${r.text.slice(0, 200)}`);
    const body = r.json();
    const op = body.operation ?? body;
    return op.state === 'running' ? undefined : op;
  }, timeoutMs);
}

/** POST /_/api/projects and wait for the operation → the CloudProject. */
export async function createProject(s: HarnessSession, slug: string, extra: Record<string, unknown> = {}): Promise<any> {
  const r = await s.post('/_/api/projects', { slug, ...extra });
  if (r.status !== 202) throw new Error(`creating ${slug} answered ${r.status}: ${r.text.slice(0, 300)}`);
  const op = await finishedOperation(s, `/_/api/operations/${r.json().operation.id}`);
  if (op.state !== 'done') throw new Error(`creating ${slug} failed: ${JSON.stringify(op.error)}`);
  return op.project;
}

/** Load `/<login>/<slug>/` until the UI page (not the starting page) arrives → the page and its terminal token. */
export async function openProject(s: HarnessSession, slug: string, timeoutMs = 120_000): Promise<{ page: HarnessResponse; terminalToken: string; storageScope: string }> {
  return eventually(async () => {
    const page = await s.request({ path: `/${s.login}/${slug}/`, headers: { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' } });
    const token = /<meta name="halugraph-terminal-token" content="([A-Za-z0-9_-]{43})"/.exec(page.text);
    const scope = /<meta name="halugraph-storage-scope" content="([^"]+)"/.exec(page.text);
    if (page.status === 200 && token && scope) return { page, terminalToken: token[1], storageScope: scope[1] };
    if (page.status !== 200 && page.status !== 503) throw new Error(`opening ${slug} answered ${page.status}: ${page.text.slice(0, 300)}`);
    return undefined;
  }, timeoutMs);
}

/** A minimal UI build (index.html with a relative module script) and dashboard build in `root` → their folders. */
export async function makeFakeBuilds(root: string): Promise<{ uiDir: string; dashboardDir: string }> {
  const uiDir = path.join(root, 'ui');
  const dashboardDir = path.join(root, 'dashboard');
  for (const [dir, title] of [
    [uiDir, 'halugraph'],
    [dashboardDir, 'halugraph dashboard'],
  ] as const) {
    await fsp.mkdir(path.join(dir, 'assets'), { recursive: true });
    await fsp.writeFile(
      path.join(dir, 'index.html'),
      `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><script type="module" crossorigin src="./assets/app.js"></script></head><body><div id="root"></div></body></html>\n`,
    );
    await fsp.writeFile(path.join(dir, 'assets', 'app.js'), 'export const app = 1;\n');
  }
  return { uiDir, dashboardDir };
}

/** A `lookup` for http / ws clients that resolves every name (e.g. `hlg.localhost`) to 127.0.0.1. */
export const loopbackLookup = ((_host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
  if (opts?.all) cb(null, [{ address: '127.0.0.1', family: 4 }]);
  else cb(null, '127.0.0.1', 4);
}) as never;

// ---------------------------------------------------------------------------
// load-robust measurements (bounded-memory streaming tests)
// ---------------------------------------------------------------------------

let gcFn: (() => void) | null = null;

/**
 * `process.memoryUsage().arrayBuffers` after full garbage collections: what this process *holds* in Buffers, not the
 * garbage a busy stream leaves until the next GC (that depends on GC timing, which changes under load). Turns on
 * `--expose-gc` at run time when the process was started without it.
 */
export async function retainedArrayBuffers(): Promise<number> {
  if (!gcFn) {
    const g = (globalThis as { gc?: () => void }).gc;
    if (typeof g === 'function') gcFn = g;
    else {
      v8.setFlagsFromString('--expose-gc');
      gcFn = vm.runInNewContext('gc') as () => void;
    }
  }
  // twice with a turn of the event loop between: buffers released by callbacks of the first round go in the second
  for (let i = 0; i < 2; i++) {
    gcFn();
    await new Promise((r) => setImmediate(r));
  }
  gcFn();
  return process.memoryUsage().arrayBuffers;
}

/**
 * Wait until a sender is held back by backpressure: `blocked()` (its stream waits for 'drain') stays true and
 * `progress()` does not move over `samples` consecutive checks. Every check runs in a later turn of the event loop,
 * after I/O was polled, so a stream that is only slow (a loaded machine) moves between two checks; no time window
 * decides. Ends early when `progress()` reaches `limit` (the sender was never held back); `timeoutMs` only bounds a
 * broken run.
 */
export async function waitForStall(o: { progress: () => number; blocked: () => boolean; limit: number; samples?: number; intervalMs?: number; timeoutMs?: number }): Promise<{ stalled: boolean; progress: number }> {
  const samples = o.samples ?? 6;
  const deadline = performance.now() + (o.timeoutMs ?? 120_000);
  let last = -1;
  let still = 0;
  for (;;) {
    const now = o.progress();
    if (now >= o.limit) return { stalled: false, progress: now };
    if (o.blocked() && now === last) still++;
    else still = 0;
    last = now;
    if (still >= samples) return { stalled: true, progress: now };
    if (performance.now() > deadline) return { stalled: false, progress: now };
    await new Promise((r) => setTimeout(r, o.intervalMs ?? 25));
    await new Promise((r) => setImmediate(r));
  }
}

export interface PauseRelay {
  /** The relay's port on 127.0.0.1 (give it to the gateway instead of the workspace's). */
  port: number;
  /** Where it forwards (the workspace's real address); connections before it is set are refused. */
  target: { host: string; port: number } | null;
  /**
   * The next connection on which the gateway sends `marker` (e.g. "PUT /p/<slug>/api/assets") stops being read right
   * after that chunk — a workspace that does not read — until `release()`. Resolves once it is held.
   */
  holdOn(marker: string): Promise<void>;
  release(): void;
  close(): Promise<void>;
}

/**
 * A transparent TCP relay between the gateway and a real workspace (`wrapWsd` points the gateway at it) that can stop
 * reading one request's body: the upstream of a streaming test, paused for real without stopping a process.
 */
export async function startPauseRelay(): Promise<PauseRelay> {
  const sockets = new Set<net.Socket>();
  const held = new Set<net.Socket>();
  const draining = new WeakSet<net.Socket>();
  let marker: Buffer | null = null;
  let onHeld: (() => void) | null = null;
  const relay: PauseRelay = {
    port: 0,
    target: null,
    holdOn(m) {
      marker = Buffer.from(m, 'latin1');
      return new Promise<void>((resolve) => (onHeld = resolve));
    },
    release() {
      marker = null;
      for (const s of [...held]) {
        held.delete(s);
        if (!draining.has(s)) s.resume();
      }
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    },
  };
  const server = net.createServer({ allowHalfOpen: true }, (down) => {
    sockets.add(down);
    down.on('close', () => sockets.delete(down));
    const t = relay.target;
    if (!t) {
      down.destroy();
      return;
    }
    const up = net.connect({ host: t.host, port: t.port, allowHalfOpen: true });
    sockets.add(up);
    up.on('close', () => sockets.delete(up));
    const kill = () => {
      down.destroy();
      up.destroy();
    };
    down.on('error', kill);
    up.on('error', kill);
    down.on('close', () => up.destroy());
    up.on('close', () => down.destroy());
    let tail = Buffer.alloc(0);
    down.on('data', (c: Buffer) => {
      let hit = false;
      if (marker) {
        const scan = Buffer.concat([tail, c]);
        hit = scan.includes(marker);
        tail = Buffer.from(scan.subarray(Math.max(0, scan.length - marker.length + 1)));
      }
      if (!up.write(c)) {
        draining.add(down);
        down.pause();
        up.once('drain', () => {
          draining.delete(down);
          if (!held.has(down)) down.resume();
        });
      }
      if (hit) {
        marker = null;
        held.add(down);
        down.pause();
        onHeld?.();
        onHeld = null;
      }
    });
    up.on('data', (c: Buffer) => {
      if (!down.write(c)) {
        up.pause();
        down.once('drain', () => up.resume());
      }
    });
    down.on('end', () => up.end());
    up.on('end', () => down.end());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  relay.port = (server.address() as net.AddressInfo).port;
  return relay;
}
