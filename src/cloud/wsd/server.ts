/**
 * `halugraph-cloud wsd` (spec §13.1): the root daemon. No network listener; two unix sockets in
 * `/run/halugraph-wsd/` (folder 0751 root:halugraph): `wsd.sock` (0660 root:halugraph) for the gateway, and
 * `admin.sock` (0600 root:root) for the CLI on the host — the host-only verbs (grow, retire, volume_check,
 * volume_shrink) are served there only. One request per connection with the verbs of `protocol.ts`. It checks the
 * firewall at its start and every 60 s (the names of `firewall.extra_blocked_hosts` read back and looked up first,
 * spec §13.4), and every workspace's bandwidth caps (its bridge, and its container's `eth0` inside the container's
 * network namespace) once at its start — begun before the sockets open — and every 60 s after the firewall; removes the
 * job containers an earlier wsd left, and never stops workspaces when it stops (a restart keeps them).
 *
 * Stopping (SIGTERM — systemd sends it to wsd only, `KillMode=mixed` — SIGINT, or an uncaught exception): the
 * gateway socket stops listening; admin.sock stays and answers `ping` only (its maintenance rows and `stopping:
 * true`: what release.sh, doctor and the operator ask while wsd waits); any other request line is refused (`busy`,
 * "wsd is stopping"). A running volume repair / shrink / grow / retire is waited for (logged: what it waits for;
 * resize2fs must never be cut short; its CLI still gets its answer), and so are the workspace starts in flight and the
 * caps round and a firewall round or repair (at most 300 s: a start cut short could leave a workspace without its
 * uplink limit), with the firewall loop still guarding; then running jobs are killed (their tokens revoked), both sockets close, and the commands of
 * requests still in flight get SIGTERM.
 *
 * *(halugraph AI, spec §13.17 Host layout)* The folder is 0751 (was 0750) and its `ws/` 0711 — set when the gateway
 * socket starts, before it listens, also when they exist (tmpfiles makes both at boot; wsd's `UMask=0077` made `ws/`
 * 0700): others may traverse both — `halugraph-ai.service` reaches the `ai/` it owns in each run folder
 * (halugraph-ai:<workspace gid> 0710, core.ts) — and list neither.
 *
 * `startWsd` serves any `WsdCore` on one socket (tests drive it with fakes); `serveWsd` is the daemon's sequence
 * over its parts; `runWsd` builds the real parts from cloud.yaml and the `github-app-key` credential (`githubAppKey`:
 * with `auth: password` a loaded one is ignored — there is no App — and wsd runs no jobs).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { cloudPlatformProblem } from '../../shared/cloudNames';
import type { Clock, CloudConfig } from '../contracts';
import { MAX_BUNDLE_BYTES, readLine } from '../job/protocol';
import { createWsdCore, groupId, type WsdCore } from './core';
import { createDockerClient, DOCKER_SOCKET } from './docker';
import { BLOCKED_HOSTS_FILE, createBlockedHosts, systemResolve4, type BlockedHosts } from './blockedHosts';
import { createFirewall, type Firewall } from './firewall';
import { createShaper } from './shaping';
import { createGithubApp } from './githubApp';
import { createJobRunner, dockerJobTransport, type JobRunner } from './jobs';
import { adminSocketPath, framedInput, MAX_REQUEST_LINE_BYTES, parseWsdRequest, WSD_PROTOCOL_VERSION, WsdError, type WsdRequest, type WsdScope } from './protocol';
import { execRunner, type ExecRunner } from './runner';
import { createVolumeManager, type VolumeManager } from './volumes';

export interface WsdServerOptions {
  socketPath: string;
  core: WsdCore;
  /**
   * 'gateway' (default): wsd.sock, 0660, the folder 0751 root:<group> and its `ws/` 0711 (halugraph AI); the host-only
   * verbs do not exist there. 'admin': admin.sock, 0600 root:root, every verb; the folder is left as the gateway socket
   * made it.
   */
  scope?: WsdScope;
  /** gid that may connect to the gateway socket (the `halugraph` group); the folder and the socket get it. Omitted in tests. */
  group?: number;
  log?: (line: string) => void;
  /** How long a client may take to send its request line (default 10 s). */
  lineTimeoutMs?: number;
  maxConnections?: number;
}

export interface RunningWsd {
  socketPath: string;
  /** wsd is stopping: no new connection (the socket file goes), and a line that still arrives is refused (busy). */
  stopListening(): Promise<void>;
  /**
   * wsd is stopping, but the socket stays: `ping` is answered (with `stopping: true`), every other request is
   * refused (busy) — while wsd waits for its maintenance, the operator can still see what it waits for.
   */
  pingOnly(): Promise<void>;
  /** The connections still open are cut, the socket file goes. */
  close(): Promise<void>;
}

/** Whether something answers on a unix socket. */
function socketAlive(p: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createConnection(p);
    s.once('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.once('error', () => resolve(false));
  });
}

export async function startWsd(o: WsdServerOptions): Promise<RunningWsd> {
  const log = o.log ?? (() => undefined);
  const scope: WsdScope = o.scope ?? 'gateway';
  const dir = path.dirname(o.socketPath);
  await fsp.mkdir(dir, { recursive: true, mode: 0o751 });
  if (scope === 'gateway') {
    // (halugraph AI) the broker's user (not in the group) traverses to the ws/<n>/ai/ it owns: 0751 and ws/ 0711,
    // before the socket listens — also when they exist (tmpfiles, or an older wsd's 0750 / 0700)
    await fsp.chmod(dir, 0o751);
    if (o.group !== undefined) await fsp.chown(dir, 0, o.group);
    const ws = path.join(dir, 'ws');
    await fsp.mkdir(ws, { mode: 0o711 }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'EEXIST') throw e;
    });
    await fsp.chmod(ws, 0o711);
  }
  const old = await fsp.lstat(o.socketPath).catch(() => null);
  if (old) {
    if (!old.isSocket()) throw new Error(`${o.socketPath} exists and is not a socket`);
    if (await socketAlive(o.socketPath)) throw new Error(`another wsd is listening on ${o.socketPath}`);
    await fsp.unlink(o.socketPath);
  }
  const sockets = new Set<net.Socket>();
  let stopping = false;
  /** While stopping, `ping` is still answered (admin.sock while wsd waits for its maintenance). */
  let answerPing = false;
  let closing: Promise<void> | null = null;
  /** The listener closes once; its promise ends when the last connection has. */
  const closeListener = () => (closing ??= new Promise<void>((r) => server.close(() => r())));
  const server = net.createServer({ allowHalfOpen: true }, (sock) => {
    if (sockets.size >= (o.maxConnections ?? 64)) {
      sock.end(JSON.stringify({ ok: false, code: 'busy', error: 'too many connections' }) + '\n', () => sock.destroy());
      return;
    }
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
    sock.on('error', () => undefined);
    void handle(sock).catch((e) => {
      log(`wsd: request failed: ${(e as Error).message}`);
      sock.destroy();
    });
  });

  async function handle(sock: net.Socket): Promise<void> {
    const timer = setTimeout(() => sock.destroy(), o.lineTimeoutMs ?? 10_000);
    let line: string | null;
    try {
      line = await readLine(sock, MAX_REQUEST_LINE_BYTES);
    } catch {
      clearTimeout(timer);
      return reply(sock, { ok: false, code: 'bad-request', error: 'the request line is too long' });
    }
    clearTimeout(timer);
    if (line === null) return void sock.destroy();
    const parsed = parseWsdRequest(line, scope);
    // stopping: nothing is served but, where it is still answered, ping (what wsd waits for)
    if (stopping && !(answerPing && parsed.ok && parsed.request.verb === 'ping')) return reply(sock, { ok: false, code: 'busy', error: 'wsd is stopping — try again in a moment' });
    if (!parsed.ok) return reply(sock, { ok: false, code: 'bad-request', error: parsed.error });
    const req = parsed.request;
    try {
      await dispatch(req, sock);
    } catch (e) {
      if (e instanceof WsdError) return reply(sock, { ok: false, code: e.code, error: e.message });
      log(`wsd: ${req.verb} failed: ${(e as Error).stack ?? (e as Error).message}`);
      return reply(sock, { ok: false, code: 'failed', error: `wsd could not ${req.verb.replace('_', ' ')}: ${(e as Error).message}` });
    }
  }

  async function dispatch(req: WsdRequest, sock: net.Socket): Promise<void> {
    const c = o.core;
    switch (req.verb) {
      case 'ping':
        // stopping: only while wsd stops (it then waits for the maintenance it lists); absent while it serves
        return reply(sock, { ok: true, ...(await c.ping()), protocol: WSD_PROTOCOL_VERSION, ...(stopping ? { stopping: true } : {}) });
      case 'ensure_workspace': {
        const { verb: _v, ...r } = req;
        void _v;
        const ep = await c.ensureWorkspace(r);
        // volume: what happened to the image on this start (the gateway audits volume-created / volume-grown)
        return reply(sock, { ok: true, ip: ep.host, port: ep.port, key: ep.key, startedAt: ep.startedAt, version: ep.version, volume: ep.volume ?? {} });
      }
      case 'stop_workspace':
        await c.stopWorkspace(req.user, req.reason);
        return reply(sock, { ok: true });
      case 'stop_all':
        await c.stopAll(req.reason);
        return reply(sock, { ok: true });
      case 'status':
        return reply(sock, { ok: true, workspaces: await c.status() });
      case 'usage':
        return reply(sock, { ok: true, usage: await c.usage(req.user) });
      case 'grow':
        await c.grow(req.user, req.gb);
        return reply(sock, { ok: true });
      case 'firewall_check': {
        const f = await c.firewallCheck();
        return reply(sock, { ok: true, complete: f.ok, missing: f.missing, ...(f.blockedHosts ? { blockedHosts: f.blockedHosts } : {}) });
      }
      case 'retire':
        return reply(sock, { ok: true, retiredAs: path.basename(await c.retire(req.user)) });
      case 'volume_check': {
        const r = await c.volumeCheck(req.user, req.repair, req.stop === true, req.hours);
        return reply(sock, { ok: true, seq: r.seq, outcome: r.outcome, output: r.output });
      }
      case 'volume_shrink':
        return reply(sock, { ok: true, seq: (await c.volumeShrink(req.user, req.gb, req.stop === true, req.hours)).seq });
      case 'job': {
        const { verb: _v, ...r } = req;
        void _v;
        const input = r.kind === 'push' ? framedInput(sock, MAX_BUNDLE_BYTES) : null;
        const ac = new AbortController();
        // the gateway went away before the answer: stop the job (the end of the request is not a reason)
        const onClose = () => ac.abort();
        sock.once('close', onClose);
        const res = (await c.job(r, input, ac.signal)) as Awaited<ReturnType<WsdCore['job']>> & { bundleBytes?: number };
        sock.off('close', onClose);
        if (res.bundle && res.bundleBytes !== undefined && res.outcome.ok) {
          sock.write(JSON.stringify({ ok: true, outcome: res.outcome, bundleBytes: res.bundleBytes }) + '\n');
          res.bundle.on('error', () => sock.destroy());
          sock.once('finish', () => sock.destroy());
          res.bundle.pipe(sock);
          return;
        }
        res.bundle?.destroy();
        return reply(sock, { ok: true, outcome: res.outcome });
      }
    }
  }

  /** The answer, then the connection closes (one request per connection; unread input is dropped). */
  function reply(sock: net.Socket, body: unknown): void {
    if (sock.destroyed) return;
    sock.end(JSON.stringify(body) + '\n', () => sock.destroy());
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.socketPath, () => resolve());
  });
  if (scope === 'admin') {
    await fsp.chmod(o.socketPath, 0o600);
    if (process.getuid?.() === 0) await fsp.chown(o.socketPath, 0, 0);
  } else {
    await fsp.chmod(o.socketPath, 0o660);
    if (o.group !== undefined) await fsp.chown(o.socketPath, 0, o.group);
  }
  log(`wsd: listening on ${o.socketPath} (${scope})`);
  let unlinked = false;
  const unlink = async () => {
    if (unlinked) return;
    unlinked = true;
    await fsp.rm(o.socketPath, { force: true }).catch(() => undefined);
  };
  return {
    socketPath: o.socketPath,
    async stopListening() {
      stopping = true;
      answerPing = false;
      void closeListener();
      await unlink();
    },
    async pingOnly() {
      stopping = true;
      answerPing = true;
    },
    async close() {
      stopping = true;
      answerPing = false;
      const closed = closeListener();
      for (const s of sockets) s.destroy();
      await closed;
      await unlink();
    },
  };
}

/** The gid of `name` in an /etc/group text, or null (core.ts also reads user `halugraph-ai`'s uid at every start: `passwdUserId`). */
export { groupId };

/**
 * One bad promise must not take the root daemon down (every user's in-flight start, stop and job with it, and the
 * revocation of running jobs' tokens): an unhandled rejection is logged and wsd keeps serving.
 */
export function installCrashGuards(log: (line: string) => void, proc: { on(event: string, handler: (e: unknown) => void): unknown } = process): void {
  proc.on('unhandledRejection', (e) => log(`wsd: unhandled rejection: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`));
}

/**
 * When wsd stops: SIGTERM / SIGINT (exit 0), or an uncaught exception (exit 1 — its state is unknown, so it stops
 * serving at once, but like a SIGTERM it lets a running repair / shrink finish before it exits; systemd then
 * restarts it, which keeps the workspaces). A second signal is no kill: it is logged and ignored.
 */
export function stopSignals(log: (line: string) => void, proc: { on(event: string, handler: (e?: unknown) => void): unknown } = process): { until: Promise<void>; exitCode(): number } {
  installCrashGuards(log, proc);
  let stop!: () => void;
  const until = new Promise<void>((r) => (stop = r));
  let stopping = false;
  let code = 0;
  const begin = (why: string) => {
    if (stopping) return log(`wsd: ${why}: already stopping (it waits for running volume maintenance and workspace starts; journalctl -u halugraph-wsd)`);
    stopping = true;
    log(`wsd: ${why}: stopping`);
    stop();
  };
  proc.on('SIGTERM', () => begin('SIGTERM'));
  proc.on('SIGINT', () => begin('SIGINT'));
  proc.on('uncaughtException', (e) => {
    log(`wsd: uncaught exception: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    code = 1;
    begin('an uncaught exception');
  });
  return { until, exitCode: () => code };
}

/** How long wsd's start waits for the first lookup of `firewall.extra_blocked_hosts` before it goes on. */
export const STARTUP_LOOKUP_MS = 2_000;

export interface ServeWsdOptions {
  core: WsdCore;
  /** The image and mount folders, put in order at the start (`VolumeManager.prepare`). */
  volumes?: Pick<VolumeManager, 'prepare'>;
  firewall: Pick<Firewall, 'install'>;
  /**
   * `firewall.extra_blocked_hosts`: the last-known set read back, then every name looked up — the first install waits
   * for the answers at most `startupLookupMs`, else it goes on with the last-known set and the answers are installed by
   * a firewall round when they come (a hanging resolver must not keep wsd.sock away: systemd gives it about 10 s).
   */
  blockedHosts?: Pick<BlockedHosts, 'load' | 'refresh'>;
  /** How long the first lookup of the blocked names may hold the start up (default `STARTUP_LOOKUP_MS`). */
  startupLookupMs?: number;
  jobs: Pick<JobRunner, 'stopAll'> | null;
  /** The command runner: what still runs when wsd goes gets SIGTERM (after its maintenance ended). */
  commands?: Pick<ExecRunner, 'terminateAll'>;
  /** wsd.sock; admin.sock is next to it. */
  socketPath: string;
  group?: number;
  log: (line: string) => void;
  /** Resolves when wsd should stop (SIGTERM / SIGINT). */
  until: Promise<void>;
}

/**
 * The daemon's sequence: the blocked names (read back; looked up, waited for at most `startupLookupMs`), the firewall
 * (missing, or an install that throws → one tick: tried again for at most 5 s, else stop every workspace, refuse starts), the image and mount folders (root 0700), the job containers an earlier wsd left (killed and removed),
 * the first network limits round (begun, not awaited: `status` joins it), the gateway socket and the admin socket, the
 * 60 s firewall loop; then, once `until` resolves: the gateway socket stops listening and admin.sock answers ping only
 * (`stopping: true`; any other line is refused), running maintenance, the starts in flight and the caps round are
 * waited for (`core.shutdown`, logged; starts and the round at most 300 s) while the loop keeps guarding, then the loop
 * stops, running jobs are killed (their tokens revoked), both sockets close and the commands still running get SIGTERM.
 * Workspaces keep running.
 */
export async function serveWsd(o: ServeWsdOptions): Promise<void> {
  const { core, log } = o;
  let stopping = false;
  // the blocked names first: the last-known addresses (a resolver that is down at start still blocks them), then a
  // lookup — waited for a moment only: a hanging resolver must not keep the socket away (systemd's ExecStartPost gives
  // wsd.sock about 10 s, then restarts wsd, which would hang the same way); the answer comes in with a firewall round
  await o.blockedHosts?.load().catch((e: unknown) => log(`wsd: the blocked hosts could not be read back: ${(e as Error).message}`));
  // the start's own install runs outside core's firewall lock: a late answer's round waits for it (two installs at once
  // would rebuild the same chains, each deleting by rule number)
  let startInstalled: () => void = () => undefined;
  const installedAtStart = new Promise<void>((r) => (startInstalled = r));
  const firstLookup = o.blockedHosts?.refresh();
  if (firstLookup) {
    const ms = o.startupLookupMs ?? STARTUP_LOOKUP_MS;
    let timer: NodeJS.Timeout | undefined;
    const inTime = await Promise.race([firstLookup.then(() => true), new Promise<false>((r) => (timer = setTimeout(() => r(false), ms)))]);
    clearTimeout(timer);
    if (!inTime) {
      log(`wsd: the blocked names are still being looked up after ${ms} ms; wsd starts with the last-known addresses and installs the answer when it comes`);
      void firstLookup
        .then(async () => {
          await installedAtStart;
          if (!stopping) await core.firewallTick();
        })
        .catch((e: unknown) => log(`wsd: the firewall round after the first lookup failed: ${(e as Error).message}`));
    }
  }
  const missing = await o.firewall.install().catch((e: unknown) => [`the firewall could not be installed: ${(e as Error).message}`]);
  startInstalled();
  if (missing.length > 0) {
    log(`wsd: cloud-firewall-missing at start: ${missing.join('; ')}`);
    await core.firewallTick();
  }
  // an older install's 0711 mnt/ is narrowed now, not at the next workspace start
  await o.volumes?.prepare().catch((e: unknown) => log(`wsd: the mount folders are not as they must be (${(e as Error).message}); workspace starts fail until an operator fixes them (deploy/ornio/README.md)`));
  const swept = await core.sweepJobs().catch((e) => {
    log(`wsd: could not look for leftover jobs: ${(e as Error).message}`);
    return 0;
  });
  if (swept > 0) log(`wsd: removed ${swept} job container(s) of an earlier wsd (they cannot be resumed)`);
  // (spec §13.4) the first network limits round begins before the sockets open: a workspace a crashed wsd left mid-start
  // is repaired or stopped before it is listed; status() joins this round (≤ 10 s) for a capped workspace. Not awaited:
  // systemd gives wsd.sock about 10 s (one hung tc alone takes 15 s)
  void core.shapingTick().catch((e: unknown) => log(`wsd: the first network limits round failed: ${(e as Error).message}`));
  const gateway = await startWsd({ socketPath: o.socketPath, core, group: o.group, log, scope: 'gateway' });
  let admin: RunningWsd;
  try {
    admin = await startWsd({ socketPath: adminSocketPath(o.socketPath), core, log, scope: 'admin' });
  } catch (e) {
    await gateway.close();
    throw e;
  }
  const stopLoop = core.startFirewallLoop(60_000);
  await o.until;
  stopping = true;
  // admin.sock keeps answering ping (the maintenance rows, stopping: true): release.sh and doctor see what wsd waits for
  await Promise.all([gateway.stopListening(), admin.pingOnly()]);
  // resize2fs must never be cut short, nor a start before its uplink limit is in place (≤ 300 s): the connections in
  // flight stay open for their answers, the firewall loop keeps guarding; nothing below runs before
  await core.shutdown();
  stopLoop();
  await o.jobs?.stopAll(10_000);
  await Promise.all([gateway.close(), admin.close()]);
  const n = (await o.commands?.terminateAll()) ?? 0;
  if (n > 0) log(`wsd: stopped ${n} command(s) of requests still in flight`);
  log('wsd: stopped (workspaces keep running)');
}

/**
 * The GitHub App key wsd signs its jobs with (the `github-app-key` credential in `credDir`), or null: then wsd runs no
 * push, pull or import jobs (they answer `not-configured`). With `auth: password` (spec §13.3 Password sign-in) there
 * is no App — cloud.yaml's `github:` block is the inert one, which `createGithubApp` refuses (app_id 0) — so a
 * credential still loaded (a deployment switched from GitHub, a missing drop-in) is ignored with one log line and never
 * read, and wsd starts as usual: Push runs in the user's workspace.
 */
export async function githubAppKey(config: Pick<CloudConfig, 'auth'>, credDir: string | undefined, log: (line: string) => void): Promise<string | null> {
  const keyFile = credDir ? path.join(credDir, 'github-app-key') : null;
  const loaded = keyFile !== null && fs.existsSync(keyFile);
  if (config.auth === 'password') {
    log(loaded ? 'wsd: auth: password — the github-app-key credential is ignored (no GitHub App: jobs answer not-configured; Push runs in the workspace)' : 'wsd: auth: password — no GitHub App jobs (Push runs in the workspace)');
    return null;
  }
  if (!loaded) {
    log('wsd: no github-app-key credential: push, pull and import are unavailable');
    return null;
  }
  return await fsp.readFile(keyFile, 'utf8');
}

const USAGE = 'usage: halugraph-cloud wsd [--config <cloud.yaml>]';

/** `halugraph-cloud wsd` → exit code (runs until SIGTERM / SIGINT). */
export async function runWsd(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  let configPath = '/etc/halugraph/cloud.yaml';
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config' && argv[i + 1] !== undefined) configPath = argv[++i];
    else {
      process.stderr.write(`halugraph-cloud wsd: unknown argument ${JSON.stringify(argv[i])}\n${USAGE}\n`);
      return 2;
    }
  }
  const platform = cloudPlatformProblem(process.platform);
  if (platform || process.platform !== 'linux') {
    process.stderr.write(`${platform ?? 'halugraph-cloud wsd: wsd runs on Linux only (spec §13)'}\n`);
    return 1;
  }
  if (process.getuid?.() !== 0) {
    process.stderr.write('halugraph-cloud wsd: wsd must run as root (halugraph-wsd.service)\n');
    return 1;
  }
  const log = (line: string) => void process.stderr.write(line + '\n');
  const signals = stopSignals(log);
  const clock: Clock = { now: () => Date.now() };
  try {
    const { loadCloudConfig } = await import('../config');
    const config = await loadCloudConfig(configPath);
    if (config.backend !== 'docker') throw new Error('wsd is only used with backend: docker (the process backend has an in-process stand-in)');
    const gid = groupId(await fsp.readFile('/etc/group', 'utf8'), 'halugraph');
    if (gid === null) throw new Error('the system group "halugraph" does not exist (see deploy/ornio/README.md)');
    let jobs: JobRunner | null = null;
    const docker = createDockerClient(DOCKER_SOCKET);
    if (!(await docker.ping())) throw new Error(`Docker does not answer on ${DOCKER_SOCKET}`);
    const runner = execRunner();
    // auth: password: no App (a left-over github-app-key is ignored, never handed to createGithubApp with app_id 0)
    const appKey = await githubAppKey(config, env.CREDENTIALS_DIRECTORY, log);
    if (appKey !== null) {
      const githubApp = createGithubApp({ appId: config.github.appId, privateKeyPem: appKey, apiUrl: config.github.apiUrl, clock });
      jobs = createJobRunner({
        gitUrl: config.github.gitUrl,
        githubApp,
        transport: dockerJobTransport(docker, { version: config.version, runtime: config.docker.runtime, slice: config.docker.slice, dns: config.docker.dns, subnetPool: config.docker.subnetPool }, log),
        maxConcurrent: config.capacity.maxConcurrentJobs,
        clock,
        log,
      });
    }
    const volumes = createVolumeManager({ store: config.store, uidBase: config.docker.uidBase, runner, clock });
    // firewall.extra_blocked_hosts (spec §13.4): looked up through the host's resolver and docker.dns, the last-known set next to wsd-state.json
    const names = config.firewall.extraBlockedHosts ?? [];
    const blockedHosts =
      names.length > 0
        ? createBlockedHosts({
            names,
            subnetPool: config.docker.subnetPool,
            // the host's resolver, and each DNS server of the workspaces (what a workspace would get); never those servers
            resolve4: systemResolve4(),
            extraResolvers: config.docker.dns.map((ip) => ({ via: ip, resolve4: systemResolve4([ip]) })),
            neverBlock: config.docker.dns,
            stateFile: path.join(path.dirname(config.store.images), BLOCKED_HOSTS_FILE),
            clock,
            log,
          })
        : undefined;
    const firewall = createFirewall({ runner, extraBlocked: config.firewall.extraBlocked, blockedHosts, log });
    // the bandwidth caps (spec §13.4 Network speed): tc on each workspace bridge, and (nsenter) inside each workspace
    // container's network namespace
    const shaper = createShaper({ runner, log });
    const core = createWsdCore({ config, clock, docker, volumes, firewall, jobs, shaper, blockedHosts, runDir: path.dirname(config.docker.wsdSocket), log });
    await serveWsd({ core, volumes, firewall, blockedHosts, jobs, commands: runner, socketPath: config.docker.wsdSocket, group: gid, log, until: signals.until });
    // whatever still holds the event loop (a Docker keep-alive, a request's cleanup) does not keep wsd: it is done
    setTimeout(() => process.exit(signals.exitCode()), 5_000).unref();
    return signals.exitCode();
  } catch (e) {
    process.stderr.write(`halugraph-cloud wsd: ${(e as Error).message}\n`);
    return 1;
  }
}
