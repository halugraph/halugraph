/**
 * A fake Docker Engine (spec §13.11) for wsd's tests: an HTTP server on a temporary unix socket that records
 * every request (method, path, query, JSON body) and keeps minimal state — networks (name conflicts, subnet
 * overlaps, active endpoints), containers (create → start → stop / kill / exit → remove, AutoRemove, label
 * filters, inspect, one-shot stats), `wait` and `attach` (a hijacked connection with Docker's stdout / stderr
 * multiplexing; the test scripts the "program" of an attached container with `onAttach`). Like Docker, every start gives
 * a container a new network namespace: its inspect's `SandboxKey` (`/var/run/docker/netns/<12 hex>` while it runs, `''`
 * otherwise) and an inode `netnsIno` from a counter per fake (`NETNS_INO_BASE` + n) — `dockerSandboxes`
 * (`../wsd/testHost.ts`) hands them to `fakeTc`.
 *
 * Test-only: never imported by product code. POSIX only (unix sockets).
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { Duplex } from 'node:stream';
import { PassThrough } from 'node:stream';
import { formatIpv4, muxFrame, parseCidr } from '../wsd/docker';

export interface FakeDockerRequest {
  method: string;
  /** Path without the API version prefix, e.g. "/containers/create". */
  path: string;
  /** The version prefix used, e.g. "v1.44" ("" when none). */
  version: string;
  query: Record<string, string>;
  body: unknown;
  headers: http.IncomingHttpHeaders;
}

export interface FakeNetwork {
  Id: string;
  Name: string;
  spec: Record<string, unknown>;
  subnet: string | null;
  nextHost: number;
}

export interface FakeContainer {
  Id: string;
  Name: string;
  spec: Record<string, unknown>;
  state: 'created' | 'running' | 'exited';
  exitCode: number;
  startedAt: string;
  ip: string | null;
  /** The attached connection (jobs). */
  socket: Duplex | null;
  /** What the test's program reads: the bytes the client wrote to the attached connection. */
  stdin: PassThrough;
  waiters: ((code: number) => void)[];
  /** The 12 hex of its sandbox while it runs (a new one at every start, like libnetwork's); null otherwise. */
  sandbox: string | null;
  /** Its network namespace's inode while it runs (`NETNS_INO_BASE` + a counter per fake: new at every start); null otherwise. */
  netnsIno: bigint | null;
}

export interface AttachContext {
  container: FakeContainer;
  stdin: PassThrough;
  stdout(data: Buffer | string): void;
  stderr(data: Buffer | string): void;
  /** The program ends: the stream closes, waiters resolve, AutoRemove removes the container. */
  exit(code: number): void;
}

export interface FakeDockerOptions {
  version?: Record<string, unknown>;
  info?: Record<string, unknown>;
  /** Images that exist (default: any image exists). */
  images?: string[];
  /** Called when an attached container starts. */
  onAttach?: (ctx: AttachContext) => void;
  /**
   * The SandboxKey a running container's inspect reports (called at each inspect), instead of
   * `/var/run/docker/netns/<sandbox>`: odd keys for the netns proof's tests (`default`, `/proc/1/ns/net`, `''` …).
   */
  sandboxKey?: (c: FakeContainer) => string;
}

export interface FakeDocker {
  socketPath: string;
  requests: FakeDockerRequest[];
  containers: Map<string, FakeContainer>;
  networks: Map<string, FakeNetwork>;
  options: FakeDockerOptions;
  /** The next request matching `method` and `pathRe` is answered with `status` and `body` instead. */
  failNext(method: string, pathRe: RegExp, status: number, body?: unknown): void;
  /** Requests of one method whose path matches. */
  find(method: string, pathRe: RegExp): FakeDockerRequest[];
  /** The SandboxKey `inspect` reports for `c` now: `''` unless it runs (honours `options.sandboxKey`). */
  sandboxKeyOf(c: FakeContainer): string;
  close(): Promise<void>;
}

/**
 * The first network namespace inode a fake hands out (then + 1 per start, per fake): disjoint from `fakeTc`'s host
 * namespace (`0xF0000000`), so no sandbox is ever taken for the host's own namespace by accident.
 */
export const NETNS_INO_BASE = 0xe0000001n;

export const FAKE_DOCKER_VERSION = {
  Version: '27.3.1',
  ApiVersion: '1.47',
  MinAPIVersion: '1.24',
  Os: 'linux',
  Arch: 'arm64',
  Components: [
    { Name: 'Engine', Version: '27.3.1' },
    { Name: 'containerd', Version: '1.7.22' },
    { Name: 'runc', Version: '1.2.8' },
    { Name: 'docker-init', Version: '0.19.0' },
  ],
};

export const FAKE_DOCKER_INFO = {
  CgroupVersion: '2',
  CgroupDriver: 'systemd',
  MemoryLimit: true,
  SwapLimit: true,
  PidsLimit: true,
  CpuCfsQuota: true,
  CpuCfsPeriod: true,
  DefaultRuntime: 'runc',
  Runtimes: { runc: { path: 'runc' }, 'io.containerd.runc.v2': { path: 'runc' } },
  SecurityOptions: ['name=apparmor', 'name=seccomp,profile=builtin', 'name=cgroupns'],
  LiveRestoreEnabled: true,
  ServerVersion: '27.3.1',
  NCPU: 12,
  MemTotal: 29 * 1024 ** 3,
};

let counter = 0;
const hexId = () => {
  counter++;
  return (counter.toString(16).padStart(8, '0') + process.pid.toString(16).padStart(8, '0')).repeat(4);
};

export async function startFakeDocker(options: FakeDockerOptions = {}): Promise<FakeDocker> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'hlg-docker-'));
  const socketPath = path.join(dir, 'docker.sock');
  const requests: FakeDockerRequest[] = [];
  const containers = new Map<string, FakeContainer>();
  const networks = new Map<string, FakeNetwork>();
  const failures: { method: string; pathRe: RegExp; status: number; body: unknown }[] = [];
  const sockets = new Set<Duplex>();
  /** Network namespaces made by this fake (one per start). */
  let nsCount = 0;
  const sandboxKeyOf = (c: FakeContainer): string => (c.state === 'running' && c.sandbox !== null ? (options.sandboxKey?.(c) ?? `/var/run/docker/netns/${c.sandbox}`) : '');

  const findContainer = (ref: string): FakeContainer | null => {
    const name = ref.replace(/^\//, '');
    for (const c of containers.values()) if (c.Id === ref || c.Name === name || (ref.length >= 12 && c.Id.startsWith(ref))) return c;
    return null;
  };
  const findNetwork = (ref: string): FakeNetwork | null => {
    for (const n of networks.values()) if (n.Id === ref || n.Name === ref) return n;
    return null;
  };
  const labelsMatch = (labels: Record<string, string> | undefined, filters: string | undefined): boolean => {
    if (!filters) return true;
    const f = JSON.parse(filters) as { label?: string[] };
    for (const l of f.label ?? []) {
      const [k, ...v] = l.split('=');
      if (!labels || !(k in labels)) return false;
      if (v.length > 0 && labels[k] !== v.join('=')) return false;
    }
    return true;
  };
  const inspect = (c: FakeContainer) => {
    const spec = c.spec as { Labels?: Record<string, string>; Image?: string; HostConfig?: { Memory?: number; NetworkMode?: string } };
    const netName = spec.HostConfig?.NetworkMode ?? 'bridge';
    return {
      Id: c.Id,
      Name: `/${c.Name}`,
      State: { Status: c.state, Running: c.state === 'running', StartedAt: c.startedAt, ExitCode: c.exitCode, OOMKilled: false },
      Config: { Labels: spec.Labels ?? {}, Image: spec.Image },
      HostConfig: { Memory: spec.HostConfig?.Memory ?? 0 },
      NetworkSettings: { Networks: c.ip ? { [netName]: { IPAddress: c.ip, NetworkID: findNetwork(netName)?.Id ?? '' } } : {}, SandboxKey: sandboxKeyOf(c) },
    };
  };
  const exit = (c: FakeContainer, code: number) => {
    if (c.state !== 'running') return;
    c.state = 'exited';
    c.exitCode = code;
    c.ip = null;
    c.sandbox = null;
    c.netnsIno = null;
    if (c.socket) {
      c.socket.end();
      c.socket = null;
    }
    c.stdin.end();
    for (const w of c.waiters.splice(0)) w(code);
    if ((c.spec as { HostConfig?: { AutoRemove?: boolean } }).HostConfig?.AutoRemove) containers.delete(c.Id);
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://docker');
      const m = /^\/(v\d+\.\d+)(\/.*)$/.exec(url.pathname);
      const version = m ? m[1] : '';
      const p = m ? m[2] : url.pathname;
      const text = Buffer.concat(chunks).toString('utf8');
      let body: unknown = undefined;
      if (text !== '') {
        try {
          body = JSON.parse(text);
        } catch {
          body = text;
        }
      }
      const rec: FakeDockerRequest = { method: req.method ?? '', path: p, version, query: Object.fromEntries(url.searchParams), body, headers: req.headers };
      requests.push(rec);
      const send = (status: number, payload?: unknown) => {
        if (payload === undefined) {
          res.writeHead(status);
          res.end();
          return;
        }
        const out = JSON.stringify(payload);
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(out)) });
        res.end(out);
      };
      const fi = failures.findIndex((f) => f.method === rec.method && f.pathRe.test(p));
      if (fi >= 0) {
        const f = failures.splice(fi, 1)[0];
        return send(f.status, f.body ?? { message: 'injected failure' });
      }
      handle(rec, send);
    });
  });

  function handle(r: FakeDockerRequest, send: (status: number, payload?: unknown) => void): void {
    const { method, path: p, query } = r;
    let mm: RegExpExecArray | null;
    if (method === 'GET' && p === '/_ping') return send(200, 'OK');
    if (method === 'GET' && p === '/version') return send(200, options.version ?? FAKE_DOCKER_VERSION);
    if (method === 'GET' && p === '/info') return send(200, options.info ?? FAKE_DOCKER_INFO);
    if (method === 'POST' && p === '/networks/create') {
      const spec = r.body as { Name: string; IPAM?: { Config?: { Subnet?: string }[] }; Labels?: Record<string, string> };
      if (findNetwork(spec.Name)) return send(409, { message: `network with name ${spec.Name} already exists` });
      const subnet = spec.IPAM?.Config?.[0]?.Subnet ?? null;
      if (subnet) {
        const a = parseCidr(subnet);
        if (!a) return send(400, { message: `invalid subnet ${subnet}` });
        for (const n of networks.values()) {
          const b = n.subnet ? parseCidr(n.subnet) : null;
          if (b && a.base < b.base + 2 ** (32 - b.bits) && b.base < a.base + 2 ** (32 - a.bits)) return send(403, { message: 'Pool overlaps with other one on this address space' });
        }
      }
      const n: FakeNetwork = { Id: hexId(), Name: spec.Name, spec: spec as Record<string, unknown>, subnet, nextHost: 2 };
      networks.set(n.Id, n);
      return send(201, { Id: n.Id, Warning: '' });
    }
    if (method === 'GET' && p === '/networks') {
      return send(
        200,
        [...networks.values()]
          .filter((n) => labelsMatch((n.spec as { Labels?: Record<string, string> }).Labels, query.filters))
          .map((n) => ({ Id: n.Id, Name: n.Name, Labels: (n.spec as { Labels?: Record<string, string> }).Labels ?? {}, IPAM: { Config: n.subnet ? [{ Subnet: n.subnet }] : [] } })),
      );
    }
    if ((mm = /^\/networks\/([^/]+)$/.exec(p))) {
      const n = findNetwork(decodeURIComponent(mm[1]));
      if (method === 'GET') return n ? send(200, { Id: n.Id, Name: n.Name, Labels: (n.spec as { Labels?: Record<string, string> }).Labels ?? {}, IPAM: { Config: n.subnet ? [{ Subnet: n.subnet }] : [] } }) : send(404, { message: 'network not found' });
      if (method === 'DELETE') {
        if (!n) return send(404, { message: 'network not found' });
        for (const c of containers.values()) {
          if (c.state === 'running' && (c.spec as { HostConfig?: { NetworkMode?: string } }).HostConfig?.NetworkMode === n.Name) {
            return send(403, { message: `error while removing network: network ${n.Name} has active endpoints` });
          }
        }
        networks.delete(n.Id);
        return send(204);
      }
    }
    if (method === 'POST' && p === '/containers/create') {
      const name = query.name ?? '';
      if (name && findContainer(name)) return send(409, { message: `Conflict. The container name "/${name}" is already in use` });
      const spec = r.body as { Image?: string; HostConfig?: { NetworkMode?: string } };
      if (options.images && !options.images.includes(String(spec.Image))) return send(404, { message: `No such image: ${spec.Image}` });
      const net = spec.HostConfig?.NetworkMode;
      if (net && net !== 'bridge' && net !== 'none' && !findNetwork(net)) return send(404, { message: `network ${net} not found` });
      const c: FakeContainer = { Id: hexId(), Name: name || hexId().slice(0, 12), spec: spec as Record<string, unknown>, state: 'created', exitCode: 0, startedAt: '0001-01-01T00:00:00Z', ip: null, socket: null, stdin: new PassThrough(), waiters: [], sandbox: null, netnsIno: null };
      containers.set(c.Id, c);
      return send(201, { Id: c.Id, Warnings: [] });
    }
    if (method === 'GET' && p === '/containers/json') {
      const all = query.all === 'true' || query.all === '1';
      return send(
        200,
        [...containers.values()]
          .filter((c) => (all || c.state === 'running') && labelsMatch((c.spec as { Labels?: Record<string, string> }).Labels, query.filters))
          .map((c) => ({ Id: c.Id, Names: [`/${c.Name}`], Labels: (c.spec as { Labels?: Record<string, string> }).Labels ?? {}, State: c.state })),
      );
    }
    if ((mm = /^\/containers\/([^/]+)(?:\/(start|stop|kill|json|stats|wait))?$/.exec(p))) {
      const c = findContainer(decodeURIComponent(mm[1]));
      const verb = mm[2];
      if (!c) return send(404, { message: `No such container: ${mm[1]}` });
      if (method === 'POST' && verb === 'start') {
        if (c.state === 'running') return send(304);
        const netName = (c.spec as { HostConfig?: { NetworkMode?: string } }).HostConfig?.NetworkMode ?? 'bridge';
        const net = findNetwork(netName);
        if (net?.subnet) {
          const s = parseCidr(net.subnet)!;
          c.ip = formatIpv4(s.base + net.nextHost++);
        } else {
          c.ip = null;
        }
        c.state = 'running';
        // a new sandbox at every start (libnetwork: a new namespace, a new key), its inode from this fake's own counter
        c.sandbox = hexId().slice(0, 12);
        c.netnsIno = NETNS_INO_BASE + BigInt(nsCount++);
        c.startedAt = new Date(Date.UTC(2026, 9, 1, 12, 0, requests.length)).toISOString();
        const program = options.onAttach;
        if (c.socket && program) {
          const socket = c.socket;
          program({
            container: c,
            stdin: c.stdin,
            stdout: (d) => socket.writable && socket.write(muxFrame(1, Buffer.from(d))),
            stderr: (d) => socket.writable && socket.write(muxFrame(2, Buffer.from(d))),
            exit: (code) => exit(c, code),
          });
        }
        return send(204);
      }
      if (method === 'POST' && verb === 'stop') {
        if (c.state !== 'running') return send(304);
        exit(c, 143);
        return send(204);
      }
      if (method === 'POST' && verb === 'kill') {
        if (c.state !== 'running') return send(409, { message: `Container ${c.Id} is not running` });
        exit(c, 137);
        return send(204);
      }
      if (method === 'GET' && verb === 'json') return send(200, inspect(c));
      if (method === 'GET' && verb === 'stats') {
        if (c.state !== 'running') return send(200, { memory_stats: {}, cpu_stats: {}, precpu_stats: {} });
        return send(200, {
          memory_stats: { usage: 300 * 1024 * 1024, stats: { inactive_file: 100 * 1024 * 1024 } },
          cpu_stats: { cpu_usage: { total_usage: 2_000_000_000 }, system_cpu_usage: 20_000_000_000, online_cpus: 4 },
          precpu_stats: { cpu_usage: { total_usage: 1_000_000_000 }, system_cpu_usage: 10_000_000_000 },
        });
      }
      if (method === 'POST' && verb === 'wait') {
        if (c.state !== 'running' && query.condition !== 'next-exit') return send(200, { StatusCode: c.exitCode });
        c.waiters.push((code) => send(200, { StatusCode: code }));
        return;
      }
      if (method === 'DELETE' && verb === undefined) {
        if (c.state === 'running' && query.force !== 'true' && query.force !== '1') return send(409, { message: 'You cannot remove a running container' });
        exit(c, 137);
        containers.delete(c.Id);
        return send(204);
      }
    }
    return send(404, { message: `fake docker: no route for ${method} ${p}` });
  }

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://docker');
    const m = /^\/(v\d+\.\d+)?\/?containers\/([^/]+)\/attach$/.exec(url.pathname.replace(/^\/(v\d+\.\d+)/, '/$1'));
    const rec: FakeDockerRequest = { method: req.method ?? '', path: url.pathname.replace(/^\/v\d+\.\d+/, ''), version: /^\/(v\d+\.\d+)\//.exec(url.pathname)?.[1] ?? '', query: Object.fromEntries(url.searchParams), body: undefined, headers: req.headers };
    requests.push(rec);
    const c = m ? findContainer(decodeURIComponent(m[2])) : null;
    if (!c) {
      socket.end('HTTP/1.1 404 Not Found\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}');
      return;
    }
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.write('HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
    c.socket = socket;
    if (head.length > 0) c.stdin.write(head);
    socket.on('data', (d: Buffer) => c.stdin.write(d));
    socket.on('end', () => c.stdin.end());
    socket.on('error', () => undefined);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => resolve());
  });

  return {
    socketPath,
    requests,
    containers,
    networks,
    options,
    failNext(method, pathRe, status, body) {
      failures.push({ method, pathRe, status, body });
    },
    find: (method, pathRe) => requests.filter((r) => r.method === method && pathRe.test(r.path)),
    sandboxKeyOf,
    async close() {
      for (const s of sockets) s.destroy();
      for (const c of containers.values()) for (const w of c.waiters.splice(0)) w(137);
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
