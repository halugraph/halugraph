/**
 * `halugraph-cloud wsd` (spec §13.1): the root daemon. It listens only on `/run/halugraph-wsd/wsd.sock` (folder
 * 0750 root:halugraph, socket 0660), answers one request per connection with the verbs of `protocol.ts`, checks
 * the firewall at its start and every 60 s, and never stops workspaces when it stops (a restart keeps them).
 *
 * `startWsd` serves any `WsdCore` (tests drive it with fakes); `runWsd` builds the real one from cloud.yaml and
 * the `github-app-key` credential.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { cloudPlatformProblem } from '../../shared/cloudNames';
import type { Clock } from '../contracts';
import { MAX_BUNDLE_BYTES, readLine } from '../job/protocol';
import { createWsdCore, type WsdCore } from './core';
import { createDockerClient, DOCKER_SOCKET } from './docker';
import { createFirewall } from './firewall';
import { createGithubApp } from './githubApp';
import { createJobRunner, dockerJobTransport } from './jobs';
import { framedInput, MAX_REQUEST_LINE_BYTES, parseWsdRequest, WSD_PROTOCOL_VERSION, WsdError, type WsdRequest } from './protocol';
import { execRunner } from './runner';
import { createVolumeManager } from './volumes';

export interface WsdServerOptions {
  socketPath: string;
  core: WsdCore;
  /** gid that may connect (the `halugraph` group); the folder and the socket get it. Omitted in tests. */
  group?: number;
  log?: (line: string) => void;
  /** How long a client may take to send its request line (default 10 s). */
  lineTimeoutMs?: number;
  maxConnections?: number;
}

export interface RunningWsd {
  socketPath: string;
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
  const dir = path.dirname(o.socketPath);
  await fsp.mkdir(dir, { recursive: true, mode: 0o750 });
  await fsp.chmod(dir, 0o750);
  if (o.group !== undefined) await fsp.chown(dir, 0, o.group);
  const old = await fsp.lstat(o.socketPath).catch(() => null);
  if (old) {
    if (!old.isSocket()) throw new Error(`${o.socketPath} exists and is not a socket`);
    if (await socketAlive(o.socketPath)) throw new Error(`another wsd is listening on ${o.socketPath}`);
    await fsp.unlink(o.socketPath);
  }
  const sockets = new Set<net.Socket>();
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
    const parsed = parseWsdRequest(line);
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
        return reply(sock, { ok: true, ...(await c.ping()), protocol: WSD_PROTOCOL_VERSION });
      case 'ensure_workspace': {
        const { verb: _v, ...r } = req;
        void _v;
        const ep = await c.ensureWorkspace(r);
        return reply(sock, { ok: true, ip: ep.host, port: ep.port, key: ep.key, startedAt: ep.startedAt, version: ep.version });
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
        return reply(sock, { ok: true, complete: f.ok, missing: f.missing });
      }
      case 'retire':
        return reply(sock, { ok: true, retiredAs: path.basename(await c.retire(req.user)) });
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
  await fsp.chmod(o.socketPath, 0o660);
  if (o.group !== undefined) await fsp.chown(o.socketPath, 0, o.group);
  log(`wsd: listening on ${o.socketPath}`);
  return {
    socketPath: o.socketPath,
    async close() {
      const closed = new Promise<void>((r) => server.close(() => r()));
      for (const s of sockets) s.destroy();
      await closed;
      await fsp.rm(o.socketPath, { force: true }).catch(() => undefined);
    },
  };
}

/** The gid of `name` in an /etc/group text, or null. */
export function groupId(etcGroup: string, name: string): number | null {
  for (const line of etcGroup.split('\n')) {
    const [n, , gid] = line.split(':');
    if (n === name && /^\d+$/.test(gid ?? '')) return Number(gid);
  }
  return null;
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
  const clock: Clock = { now: () => Date.now() };
  try {
    const { loadCloudConfig } = await import('../config');
    const config = await loadCloudConfig(configPath);
    if (config.backend !== 'docker') throw new Error('wsd is only used with backend: docker (the process backend has an in-process stand-in)');
    const gid = groupId(await fsp.readFile('/etc/group', 'utf8'), 'halugraph');
    if (gid === null) throw new Error('the system group "halugraph" does not exist (see deploy/ornio/README.md)');
    let jobs = null;
    const credDir = env.CREDENTIALS_DIRECTORY;
    const keyFile = credDir ? path.join(credDir, 'github-app-key') : null;
    const docker = createDockerClient(DOCKER_SOCKET);
    if (!(await docker.ping())) throw new Error(`Docker does not answer on ${DOCKER_SOCKET}`);
    const runner = execRunner();
    if (keyFile && fs.existsSync(keyFile)) {
      const githubApp = createGithubApp({ appId: config.github.appId, privateKeyPem: await fsp.readFile(keyFile, 'utf8'), apiUrl: config.github.apiUrl, clock });
      jobs = createJobRunner({
        gitUrl: config.github.gitUrl,
        githubApp,
        transport: dockerJobTransport(docker, { version: config.version, runtime: config.docker.runtime, slice: config.docker.slice, dns: config.docker.dns, subnetPool: config.docker.subnetPool }, log),
        maxConcurrent: config.capacity.maxConcurrentJobs,
        clock,
        log,
      });
    } else {
      log('wsd: no github-app-key credential: push, pull and import are unavailable');
    }
    const volumes = createVolumeManager({ store: config.store, uidBase: config.docker.uidBase, runner, clock });
    const firewall = createFirewall({ runner, extraBlocked: config.firewall.extraBlocked });
    const core = createWsdCore({ config, clock, docker, volumes, firewall, jobs, runDir: path.dirname(config.docker.wsdSocket), log });
    const missing = await firewall.install();
    if (missing.length > 0) {
      log(`wsd: cloud-firewall-missing at start: ${missing.join('; ')}`);
      await core.firewallTick();
    }
    const server = await startWsd({ socketPath: config.docker.wsdSocket, core, group: gid, log });
    const stopLoop = core.startFirewallLoop(60_000);
    await new Promise<void>((resolve) => {
      process.once('SIGTERM', resolve);
      process.once('SIGINT', resolve);
    });
    stopLoop();
    await server.close();
    return 0;
  } catch (e) {
    process.stderr.write(`halugraph-cloud wsd: ${(e as Error).message}\n`);
    return 1;
  }
}
