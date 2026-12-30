/**
 * `wsd`'s Docker side (spec §13.1, §13.4, §13.8): a small Docker Engine API client over the unix socket (plain
 * HTTP/1.1 with `socketPath`, API `/v1.44`; no client library, never the `docker` CLI, never `docker exec`), and
 * the pure builders of exactly the networks and containers of the spec.
 *
 *   workspace   hlg-ws-<n>    on hlg-net-<n> (bridge hlg<n>, a /28 from docker.subnet_pool, no ICC, IPv4 only)
 *   job         hlg-job-<n>-<k> on hlg-jobs (bridge hlgjobs)
 *
 * Everything Docker answers is checked before use (names, addresses inside the network's subnet).
 */
import http from 'node:http';
import type { Duplex } from 'node:stream';
import { PassThrough, Readable } from 'node:stream';
import { LOGIN_RE } from '../../shared/cloudNames';
import { parseHostName } from '../workspace/home';
import { cleanDisplayName, HOME_IN_CONTAINER, KEY_FILE_IN_CONTAINER, RUN_MOUNT, SHELL_IN_CONTAINER } from './passwd';

export const DOCKER_API_VERSION = '1.44';
export const DOCKER_SOCKET = '/var/run/docker.sock';
/** The supervisor's port inside every workspace (spec §13.1). */
export const SUPERVISOR_PORT = 7070;

export const LABEL_WORKSPACE = 'org.halugraph.workspace';
export const LABEL_VERSION = 'org.halugraph.version';
export const LABEL_SEQ = 'org.halugraph.seq';
export const LABEL_JOB = 'org.halugraph.job';
export const LABEL_NETWORK = 'org.halugraph.network';
/** A workspace network's bandwidth caps (spec §13.4 Resources), in Mbit/s, when it has them: what wsd's 60 s check holds the bridge to. */
export const LABEL_NET_DOWN = 'org.halugraph.net-down-mbit';
export const LABEL_NET_UP = 'org.halugraph.net-up-mbit';
/** Test runs label everything they create (spec §13.11). */
export const LABEL_TEST = 'org.halugraph.test';

export const JOBS_NETWORK = 'hlg-jobs';
export const JOBS_BRIDGE = 'hlgjobs';

export const workspaceContainerName = (seq: number) => `hlg-ws-${seq}`;
export const workspaceNetworkName = (seq: number) => `hlg-net-${seq}`;
export const workspaceBridgeName = (seq: number) => `hlg${seq}`;
export const jobContainerName = (seq: number, k: string) => `hlg-job-${seq}-${k}`;
export const workspaceImage = (version: string) => `halugraph-workspace:${version}`;

/** A halugraph version as used in image tags and labels. */
export const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;

// ---------------------------------------------------------------------------
// Specs (pure)
// ---------------------------------------------------------------------------

export interface NetworkSpec {
  Name: string;
  Driver: 'bridge';
  Internal: false;
  Attachable: false;
  EnableIPv6: false;
  IPAM: { Driver: 'default'; Config: { Subnet: string; Gateway: string }[] };
  Options: Record<string, string>;
  Labels: Record<string, string>;
}

export interface MountSpec {
  Type: 'bind';
  Source: string;
  Target: string;
  ReadOnly: boolean;
  BindOptions?: { Propagation: 'rprivate' };
}

export interface ContainerSpec {
  Image: string;
  Cmd: string[];
  User: string;
  Hostname?: string;
  Env: string[];
  Labels: Record<string, string>;
  StopTimeout: number;
  AttachStdin: boolean;
  AttachStdout: boolean;
  AttachStderr: boolean;
  OpenStdin: boolean;
  StdinOnce: boolean;
  Tty: false;
  NetworkDisabled?: false;
  HostConfig: {
    Runtime: string;
    CgroupParent: string;
    NetworkMode: string;
    Dns: string[];
    ReadonlyRootfs: true;
    Tmpfs: Record<string, string>;
    Mounts: MountSpec[];
    CapDrop: ['ALL'];
    SecurityOpt: string[];
    PidsLimit: number;
    Memory: number;
    MemorySwap: number;
    NanoCpus: number;
    ShmSize?: number;
    Ulimits?: { Name: string; Soft: number; Hard: number }[];
    OomScoreAdj?: number;
    Init?: true;
    RestartPolicy: { Name: 'no' };
    AutoRemove?: boolean;
    LogConfig: { Type: string; Config: Record<string, string> };
    Privileged: false;
    PublishAllPorts: false;
  };
  NetworkingConfig: { EndpointsConfig: Record<string, Record<string, never>> };
}

/**
 * Network of workspace `seq`: own bridge `hlg<n>`, the /28 `subnet`, no inter-container traffic, IPv4 only. With
 * bandwidth caps (spec §13.4 Resources) it is labelled with them (`LABEL_NET_DOWN` / `LABEL_NET_UP`): the network lives
 * exactly as long as this start, so a changed limit applies at the next start, and wsd's 60 s check (also after a wsd
 * restart) knows what to hold the bridge to.
 */
export function workspaceNetworkSpec(p: { seq: number; user: number; subnet: string; extraLabels?: Record<string, string>; netDownMbit?: number; netUpMbit?: number }): NetworkSpec {
  const caps: Record<string, string> = {};
  if (p.netDownMbit !== undefined) caps[LABEL_NET_DOWN] = String(p.netDownMbit);
  if (p.netUpMbit !== undefined) caps[LABEL_NET_UP] = String(p.netUpMbit);
  return networkSpec(workspaceNetworkName(p.seq), workspaceBridgeName(p.seq), p.subnet, { [LABEL_NETWORK]: '1', [LABEL_WORKSPACE]: String(p.user), ...caps, ...p.extraLabels });
}

/** The jobs network (spec §13.8): bridge `hlgjobs`, so the `hlg+` firewall applies. */
export function jobsNetworkSpec(subnet: string, extraLabels: Record<string, string> = {}): NetworkSpec {
  return networkSpec(JOBS_NETWORK, JOBS_BRIDGE, subnet, { [LABEL_NETWORK]: '1', ...extraLabels });
}

function networkSpec(name: string, bridge: string, subnet: string, labels: Record<string, string>): NetworkSpec {
  const net = parseCidr(subnet);
  if (!net || net.bits !== 28) throw new Error(`not a /28: ${subnet}`);
  if (bridge.length > 15) throw new Error(`bridge name too long: ${bridge}`);
  return {
    Name: name,
    Driver: 'bridge',
    Internal: false,
    Attachable: false,
    EnableIPv6: false,
    IPAM: { Driver: 'default', Config: [{ Subnet: subnet, Gateway: formatIpv4(net.base + 1) }] },
    Options: {
      'com.docker.network.bridge.name': bridge,
      'com.docker.network.bridge.enable_icc': 'false',
      'com.docker.network.bridge.enable_ip_masquerade': 'true',
      'com.docker.network.enable_ipv6': 'false',
    },
    Labels: labels,
  };
}

export interface WorkspaceContainerInput {
  seq: number;
  /** GitHub id. */
  user: number;
  /** For the supervisor's first-start seeding of ~/.gitconfig (validated: LOGIN_RE). */
  login: string;
  /** GitHub display name (cleaned). */
  name?: string;
  /**
   * `--public-host`: a password user's `user.email` host (`auth: password`, `supervisorPublicHost`; spec §13.4),
   * validated with the supervisor's own `parseHostName`. Absent / null: none (GitHub users).
   */
  publicHost?: string | null;
  uid: number;
  maxRunningProjects: number;
  version: string;
  runtime: string;
  slice: string;
  dns: readonly string[];
  cpus: number;
  memoryBytes: number;
  pids: number;
  tmpBytes: number;
  /** `<store.mounts>/<n>` (the mounted image). */
  homeSource: string;
  /** `/run/halugraph-wsd/ws/<n>`. */
  runSource: string;
  extraLabels?: Record<string, string>;
}

/**
 * The workspace container's program (spec §13.4), absolute: the image's PATH starts with the user's `~/.local/bin`
 * (their `npm i -g`, on their volume); a `halugraph-cloud` or `node` of theirs there must never run instead of the
 * supervisor — it would run before the uplink cap is in place (spec §13.4 Network speed). The image unpacks Node to
 * `/usr/local` and copies the launcher to `/opt/halugraph/bin/` (deploy/workspace/Dockerfile); node is named here because
 * the launcher's `#!/usr/bin/env node` would look it up on the PATH. docker-init runs `Cmd[0]` without a PATH search.
 */
export const WORKSPACE_ENTRY = ['/usr/local/bin/node', '/opt/halugraph/bin/halugraph-cloud.js'] as const;

/** Exactly the `docker run` of spec §13.4 as an Engine API body. */
export function workspaceContainerSpec(i: WorkspaceContainerInput): ContainerSpec {
  if (!VERSION_RE.test(i.version)) throw new Error(`not a version: ${i.version}`);
  if (!LOGIN_RE.test(i.login)) throw new Error(`not a login: ${JSON.stringify(i.login)}`);
  const name = cleanDisplayName(i.name);
  let publicHost: string | null = null;
  if (i.publicHost !== undefined && i.publicHost !== null) {
    // the supervisor refuses what parseHostName refuses (it would never start): refused here, before docker is asked
    publicHost = parseHostName(i.publicHost);
    if (publicHost === null) throw new Error(`not a public host name: ${JSON.stringify(i.publicHost)}`);
  }
  return {
    Image: workspaceImage(i.version),
    Cmd: [
      ...WORKSPACE_ENTRY,
      'workspace',
      '--listen',
      `0.0.0.0:${SUPERVISOR_PORT}`,
      '--key-file',
      KEY_FILE_IN_CONTAINER,
      '--max-running-projects',
      String(i.maxRunningProjects),
      '--user-id',
      String(i.user),
      '--login',
      i.login,
      ...(name ? ['--name', name] : []),
      ...(publicHost ? ['--public-host', publicHost] : []),
    ],
    User: `${i.uid}:${i.uid}`,
    Hostname: 'workspace',
    Env: [`HOME=${HOME_IN_CONTAINER}`, `SHELL=${SHELL_IN_CONTAINER}`, 'NVIDIA_VISIBLE_DEVICES=void'],
    Labels: { [LABEL_WORKSPACE]: String(i.user), [LABEL_VERSION]: i.version, [LABEL_SEQ]: String(i.seq), ...i.extraLabels },
    StopTimeout: 10,
    AttachStdin: false,
    AttachStdout: false,
    AttachStderr: false,
    OpenStdin: false,
    StdinOnce: false,
    Tty: false,
    HostConfig: {
      Runtime: i.runtime,
      CgroupParent: i.slice,
      NetworkMode: workspaceNetworkName(i.seq),
      Dns: [...i.dns],
      ReadonlyRootfs: true,
      Tmpfs: {
        // exec said out loud: Docker mounts a tmpfs noexec otherwise, and halugraph AI's launcher and OpenCode's own
        // libraries run from /tmp (the home volume allows it anyway)
        '/tmp': `rw,nosuid,nodev,exec,size=${i.tmpBytes},mode=1777`,
        '/run': 'rw,nosuid,nodev,noexec,size=16m,mode=0755',
      },
      Mounts: [
        { Type: 'bind', Source: i.homeSource, Target: HOME_IN_CONTAINER, ReadOnly: false, BindOptions: { Propagation: 'rprivate' } },
        { Type: 'bind', Source: i.runSource, Target: RUN_MOUNT, ReadOnly: true, BindOptions: { Propagation: 'rprivate' } },
      ],
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges=true', 'apparmor=docker-default'],
      PidsLimit: i.pids,
      Memory: i.memoryBytes,
      MemorySwap: i.memoryBytes,
      NanoCpus: Math.round(i.cpus * 1e9),
      ShmSize: 256 * 1024 * 1024,
      Ulimits: [
        { Name: 'nofile', Soft: 65536, Hard: 65536 },
        { Name: 'core', Soft: 0, Hard: 0 },
      ],
      OomScoreAdj: 500,
      Init: true,
      RestartPolicy: { Name: 'no' },
      LogConfig: { Type: 'local', Config: { 'max-size': '5m', 'max-file': '2' } },
      Privileged: false,
      PublishAllPorts: false,
    },
    NetworkingConfig: { EndpointsConfig: { [workspaceNetworkName(i.seq)]: {} } },
  };
}

export interface JobContainerInput {
  seq: number;
  user: number;
  version: string;
  runtime: string;
  slice: string;
  dns: readonly string[];
  extraLabels?: Record<string, string>;
}

/** The job's /work tmpfs: a 2 GiB bundle and the pack fetched from it fit side by side. */
export const JOB_TMPFS_BYTES = 4 * 1024 ** 3;
/** tmpfs pages are charged to the job's memory cgroup: the whole tmpfs + 2 GiB for git itself. */
export const JOB_MEMORY_BYTES = JOB_TMPFS_BYTES + 2 * 1024 ** 3;

/**
 * The job container of spec §13.8 step 5: nobody, no volume, a 4 GiB tmpfs at /work, stdin open for the request
 * line and the bundle. Nothing secret is in its configuration (the token arrives on stdin). Its memory limit counts
 * the tmpfs (`JOB_MEMORY_BYTES`).
 */
export function jobContainerSpec(i: JobContainerInput): ContainerSpec {
  if (!VERSION_RE.test(i.version)) throw new Error(`not a version: ${i.version}`);
  return {
    Image: workspaceImage(i.version),
    Cmd: ['halugraph-cloud', 'job'],
    User: '65534:65534',
    Env: [],
    Labels: { [LABEL_JOB]: String(i.user), [LABEL_SEQ]: String(i.seq), [LABEL_VERSION]: i.version, ...i.extraLabels },
    StopTimeout: 5,
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    OpenStdin: true,
    StdinOnce: true,
    Tty: false,
    HostConfig: {
      Runtime: i.runtime,
      CgroupParent: i.slice,
      NetworkMode: JOBS_NETWORK,
      Dns: [...i.dns],
      ReadonlyRootfs: true,
      Tmpfs: { '/work': `rw,nosuid,nodev,size=${JOB_TMPFS_BYTES / 1024 ** 3}g` },
      Mounts: [],
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges=true', 'apparmor=docker-default'],
      PidsLimit: 128,
      Memory: JOB_MEMORY_BYTES,
      MemorySwap: JOB_MEMORY_BYTES,
      NanoCpus: 1e9,
      RestartPolicy: { Name: 'no' },
      AutoRemove: true,
      LogConfig: { Type: 'none', Config: {} },
      Privileged: false,
      PublishAllPorts: false,
    },
    NetworkingConfig: { EndpointsConfig: { [JOBS_NETWORK]: {} } },
  };
}

/**
 * What spec §13.4 says is never used, checked on any container body: privileged, devices, added capabilities,
 * host namespaces, unconfined seccomp / system paths, a Docker or other host socket, a mount inside
 * /home/artist, an unnamed runtime, a restart policy other than `no` (a container Docker restarted would get a new
 * network namespace without the uplink cap until wsd's next round, spec §13.4 Network speed). Returns the problems
 * (empty = fine). It flags; the tests hold both specs to it (it is not called at run time).
 */
export function neverUsedProblems(spec: unknown): string[] {
  const s = spec as { HostConfig?: Record<string, unknown>; Volumes?: unknown };
  const h = (s.HostConfig ?? {}) as Record<string, unknown>;
  const out: string[] = [];
  if (h.Privileged !== false) out.push('Privileged is not false');
  if ((h.RestartPolicy as { Name?: string } | null | undefined)?.Name !== 'no') out.push('RestartPolicy is not "no"');
  for (const k of ['Devices', 'DeviceRequests', 'DeviceCgroupRules', 'CapAdd', 'Binds', 'VolumesFrom', 'Links', 'PortBindings', 'ExtraHosts', 'Sysctls', 'UsernsMode', 'CgroupnsMode', 'Isolation', 'VolumeDriver']) {
    const v = h[k];
    if (v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0) && !(typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0) && v !== '') {
      out.push(`${k} is set`);
    }
  }
  if (s.Volumes !== undefined) out.push('Volumes is set');
  for (const k of ['NetworkMode', 'PidMode', 'IpcMode', 'UTSMode']) {
    const v = h[k];
    if (typeof v === 'string' && (v === 'host' || v.startsWith('container:'))) out.push(`${k} is ${v}`);
  }
  if (!Array.isArray(h.CapDrop) || !h.CapDrop.includes('ALL')) out.push('CapDrop does not include ALL');
  const sec = Array.isArray(h.SecurityOpt) ? (h.SecurityOpt as string[]) : [];
  if (!sec.includes('no-new-privileges=true')) out.push('no-new-privileges is not set');
  for (const opt of sec) {
    if (/unconfined/i.test(opt)) out.push(`SecurityOpt ${opt}`);
    if (/^label[:=]disable/i.test(opt)) out.push(`SecurityOpt ${opt}`);
  }
  if (typeof h.Runtime !== 'string' || h.Runtime === '') out.push('the runtime is not named');
  if (typeof h.Runtime === 'string' && /nvidia/i.test(h.Runtime)) out.push(`runtime ${h.Runtime}`);
  const mounts = Array.isArray(h.Mounts) ? (h.Mounts as MountSpec[]) : [];
  for (const m of mounts) {
    if (m.Type !== 'bind' && m.Type !== undefined) out.push(`mount type ${m.Type}`);
    const src = String(m.Source ?? '');
    if (/docker\.sock|containerd|\.sock$|^\/var\/run\b|^\/run\/(?!halugraph-wsd\/ws\/)/.test(src)) out.push(`host socket or run path mounted: ${src}`);
    if (src === '/' || /^\/(proc|sys|dev|etc|boot|root|usr|var\/lib\/docker)(\/|$)/.test(src)) out.push(`host system path mounted: ${src}`);
    const t = String(m.Target ?? '');
    if (t.startsWith(`${HOME_IN_CONTAINER}/`)) out.push(`mount target inside ${HOME_IN_CONTAINER}: ${t}`);
    if (m.Target === HOME_IN_CONTAINER && m.ReadOnly) out.push('home mounted read-only');
  }
  const tmpfs = (h.Tmpfs ?? {}) as Record<string, string>;
  for (const t of Object.keys(tmpfs)) if (t.startsWith(`${HOME_IN_CONTAINER}/`)) out.push(`tmpfs inside ${HOME_IN_CONTAINER}: ${t}`);
  if (h.ReadonlyRootfs !== true) out.push('the root filesystem is writable');
  return out;
}

// ---------------------------------------------------------------------------
// Subnets (pure)
// ---------------------------------------------------------------------------

export function parseCidr(cidr: string): { base: number; bits: number } | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(cidr.trim());
  if (!m) return null;
  const octets = m.slice(1, 5).map(Number);
  const bits = Number(m[5]);
  if (octets.some((o) => o > 255) || bits > 32) return null;
  const addr = octets.reduce((n, o) => n * 256 + o, 0);
  const size = 2 ** (32 - bits);
  if (addr % size !== 0) return null;
  return { base: addr, bits };
}

export function formatIpv4(n: number): string {
  return [24, 16, 8, 0].map((s) => Math.floor(n / 2 ** s) % 256).join('.');
}

export function parseIpv4(text: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  if (o.some((x) => x > 255)) return null;
  return o.reduce((n, x) => n * 256 + x, 0);
}

function overlaps(a: { base: number; bits: number }, b: { base: number; bits: number }): boolean {
  const aEnd = a.base + 2 ** (32 - a.bits);
  const bEnd = b.base + 2 ** (32 - b.bits);
  return a.base < bEnd && b.base < aEnd;
}

/**
 * A free /28 of `pool` that overlaps none of `used` (every Docker network's subnets), preferring block
 * `preferIndex` (a workspace's seq; the jobs network block 0), else the lowest free block. null when full.
 */
export function allocateSubnet(pool: string, used: readonly string[], preferIndex: number): string | null {
  const p = parseCidr(pool);
  if (!p || p.bits > 28) throw new Error(`docker.subnet_pool is not a network of /28 or larger: ${pool}`);
  const count = 2 ** (28 - p.bits);
  const taken = used.map(parseCidr).filter((u): u is { base: number; bits: number } => u !== null);
  const free = (i: number) => !taken.some((t) => overlaps(t, { base: p.base + i * 16, bits: 28 }));
  const order = [((preferIndex % count) + count) % count];
  for (let i = 0; i < count; i++) order.push(i);
  for (const i of order) if (free(i)) return `${formatIpv4(p.base + i * 16)}/28`;
  return null;
}

/** Whether `ip` is a host address of `subnet` (not the network, gateway or broadcast address). */
export function isHostInSubnet(ip: string, subnet: string): boolean {
  const n = parseIpv4(ip);
  const s = parseCidr(subnet);
  if (n === null || !s) return false;
  const size = 2 ** (32 - s.bits);
  return n > s.base + 1 && n < s.base + size - 1;
}

// ---------------------------------------------------------------------------
// The Engine API client
// ---------------------------------------------------------------------------

export class DockerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'DockerError';
  }
}

export interface ContainerInspect {
  Id: string;
  Name: string;
  Created?: string;
  State: { Status: string; Running: boolean; StartedAt?: string; ExitCode?: number; OOMKilled?: boolean };
  Config: { Labels?: Record<string, string> | null; Image?: string };
  HostConfig?: { Memory?: number };
  /** `SandboxKey`: the container's network namespace file, `/var/run/docker/netns/<12 hex>` while it runs (spec §13.4 Network speed). */
  NetworkSettings?: { Networks?: Record<string, { IPAddress?: string; NetworkID?: string }>; SandboxKey?: string };
}

export interface ContainerSummary {
  Id: string;
  Names: string[];
  Labels: Record<string, string> | null;
  State: string;
}

export interface NetworkSummary {
  Id: string;
  Name: string;
  Labels?: Record<string, string> | null;
  IPAM?: { Config?: { Subnet?: string; Gateway?: string }[] | null };
  Containers?: Record<string, unknown> | null;
}

export interface ContainerStats {
  memoryBytes: number;
  cpuPercent: number;
}

export interface DockerClient {
  ping(): Promise<boolean>;
  version(): Promise<{ Version: string; ApiVersion: string; Components?: { Name: string; Version: string }[] }>;
  info(): Promise<Record<string, unknown>>;
  createNetwork(spec: NetworkSpec): Promise<string>;
  /** false when it did not exist. */
  removeNetwork(nameOrId: string): Promise<boolean>;
  inspectNetwork(nameOrId: string): Promise<NetworkSummary | null>;
  listNetworks(label?: string): Promise<NetworkSummary[]>;
  createContainer(name: string, spec: ContainerSpec): Promise<string>;
  startContainer(id: string): Promise<void>;
  /** SIGTERM, then SIGKILL after `timeoutSec`; a container that is not running is fine. */
  stopContainer(id: string, timeoutSec: number): Promise<void>;
  killContainer(id: string): Promise<void>;
  /** force; false when it did not exist. */
  removeContainer(id: string): Promise<boolean>;
  inspectContainer(id: string): Promise<ContainerInspect | null>;
  listContainers(label: string, all?: boolean): Promise<ContainerSummary[]>;
  stats(id: string): Promise<ContainerStats | null>;
  /** Attach stdin / stdout / stderr (hijacked connection; non-TTY, so stdout and stderr are multiplexed). */
  attach(id: string): Promise<Duplex>;
  /** Resolves with the exit code once the container is no longer running. */
  wait(id: string, condition?: 'next-exit' | 'not-running'): Promise<number>;
  /** How many bytes of log the container kept (stdout + stderr, multiplexed), read up to `maxBytes`. */
  logsSize(id: string, maxBytes: number): Promise<number>;
}

interface RequestOptions {
  query?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  /** Largest answer read (default 16 MiB). */
  maxBytes?: number;
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

function needId(id: string): string {
  if (!ID_RE.test(id)) throw new DockerError(400, `not a container or network id: ${JSON.stringify(id)}`);
  return encodeURIComponent(id);
}

export function createDockerClient(socketPath: string = DOCKER_SOCKET, o: { timeoutMs?: number } = {}): DockerClient {
  const base = `/v${DOCKER_API_VERSION}`;

  function request(method: string, p: string, ro: RequestOptions = {}): Promise<{ status: number; body: unknown }> {
    const qs = ro.query ? '?' + new URLSearchParams(ro.query).toString() : '';
    const payload = ro.body === undefined ? undefined : Buffer.from(JSON.stringify(ro.body));
    const maxBytes = ro.maxBytes ?? 16 * 1024 * 1024;
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          method,
          path: base + p + qs,
          headers: { host: 'docker', ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}) },
          timeout: ro.timeoutMs ?? o.timeoutMs ?? 60_000,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > maxBytes) {
              req.destroy(new DockerError(502, `Docker's answer to ${method} ${p} is too large`));
              return;
            }
            chunks.push(c);
          });
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let body: unknown = text;
            if (text !== '' && /json/.test(String(res.headers['content-type'] ?? ''))) {
              try {
                body = JSON.parse(text);
              } catch {
                return reject(new DockerError(502, `Docker sent invalid JSON for ${method} ${p}`));
              }
            }
            resolve({ status: res.statusCode ?? 0, body });
          });
          res.on('error', reject);
        },
      );
      req.on('timeout', () => req.destroy(new DockerError(504, `Docker did not answer ${method} ${p} in time`)));
      req.on('error', reject);
      req.end(payload);
    });
  }

  const message = (r: { status: number; body: unknown }, what: string) => {
    const m = r.body && typeof r.body === 'object' && 'message' in r.body ? String((r.body as { message: unknown }).message) : String(r.body ?? '');
    return new DockerError(r.status, `${what}: Docker answered ${r.status}${m ? ` (${m.slice(0, 300)})` : ''}`);
  };

  const expectOk = async (method: string, p: string, ro: RequestOptions, ok: number[], what: string) => {
    const r = await request(method, p, ro);
    if (!ok.includes(r.status)) throw message(r, what);
    return r;
  };

  return {
    async ping() {
      try {
        const r = await request('GET', '/_ping', { timeoutMs: 5000 });
        return r.status === 200;
      } catch {
        return false;
      }
    },
    async version() {
      return (await expectOk('GET', '/version', {}, [200], 'docker version')).body as Awaited<ReturnType<DockerClient['version']>>;
    },
    async info() {
      return (await expectOk('GET', '/info', {}, [200], 'docker info')).body as Record<string, unknown>;
    },
    async createNetwork(spec) {
      const r = await expectOk('POST', '/networks/create', { body: spec }, [200, 201], `create network ${spec.Name}`);
      const id = (r.body as { Id?: unknown }).Id;
      if (typeof id !== 'string') throw new DockerError(502, 'Docker did not return a network id');
      return id;
    },
    async removeNetwork(nameOrId) {
      const r = await expectOk('DELETE', `/networks/${needId(nameOrId)}`, {}, [200, 204, 404], `remove network ${nameOrId}`);
      return r.status !== 404;
    },
    async inspectNetwork(nameOrId) {
      const r = await expectOk('GET', `/networks/${needId(nameOrId)}`, {}, [200, 404], `inspect network ${nameOrId}`);
      return r.status === 404 ? null : (r.body as NetworkSummary);
    },
    async listNetworks(label) {
      const r = await expectOk('GET', '/networks', label ? { query: { filters: JSON.stringify({ label: [label] }) } } : {}, [200], 'list networks');
      return Array.isArray(r.body) ? (r.body as NetworkSummary[]) : [];
    },
    async createContainer(name, spec) {
      needId(name);
      const r = await expectOk('POST', '/containers/create', { query: { name }, body: spec }, [201], `create container ${name}`);
      const id = (r.body as { Id?: unknown }).Id;
      if (typeof id !== 'string' || !ID_RE.test(id)) throw new DockerError(502, 'Docker did not return a container id');
      return id;
    },
    async startContainer(id) {
      await expectOk('POST', `/containers/${needId(id)}/start`, {}, [204, 304], `start container ${id}`);
    },
    async stopContainer(id, timeoutSec) {
      await expectOk('POST', `/containers/${needId(id)}/stop`, { query: { t: String(timeoutSec) }, timeoutMs: (timeoutSec + 30) * 1000 }, [204, 304, 404], `stop container ${id}`);
    },
    async killContainer(id) {
      await expectOk('POST', `/containers/${needId(id)}/kill`, { query: { signal: 'SIGKILL' } }, [204, 404, 409], `kill container ${id}`);
    },
    async removeContainer(id) {
      const r = await expectOk('DELETE', `/containers/${needId(id)}`, { query: { force: 'true', v: 'false' } }, [204, 404, 409], `remove container ${id}`);
      return r.status === 204;
    },
    async inspectContainer(id) {
      const r = await expectOk('GET', `/containers/${needId(id)}/json`, {}, [200, 404], `inspect container ${id}`);
      return r.status === 404 ? null : (r.body as ContainerInspect);
    },
    async listContainers(label, all = true) {
      const r = await expectOk('GET', '/containers/json', { query: { all: all ? 'true' : 'false', filters: JSON.stringify({ label: [label] }) } }, [200], 'list containers');
      return Array.isArray(r.body) ? (r.body as ContainerSummary[]) : [];
    },
    async stats(id) {
      const r = await expectOk('GET', `/containers/${needId(id)}/stats`, { query: { stream: 'false' }, timeoutMs: 15_000 }, [200, 404, 409], `stats of ${id}`);
      if (r.status !== 200) return null;
      return statsFromEngine(r.body);
    },
    attach(id) {
      const p = `${base}/containers/${needId(id)}/attach?${new URLSearchParams({ stream: '1', stdin: '1', stdout: '1', stderr: '1' })}`;
      return new Promise<Duplex>((resolve, reject) => {
        const req = http.request({ socketPath, method: 'POST', path: p, headers: { host: 'docker', connection: 'Upgrade', upgrade: 'tcp' } });
        req.on('upgrade', (_res, socket, head) => {
          if (head.length > 0) socket.unshift(head);
          resolve(socket);
        });
        req.on('response', (res) => {
          res.resume();
          reject(new DockerError(res.statusCode ?? 0, `attach to ${id}: Docker answered ${res.statusCode} instead of upgrading`));
        });
        req.on('error', reject);
        req.end();
      });
    },
    logsSize(id, maxBytes) {
      const p = `${base}/containers/${needId(id)}/logs?${new URLSearchParams({ stdout: '1', stderr: '1' })}`;
      return new Promise<number>((resolve, reject) => {
        const req = http.request({ socketPath, method: 'GET', path: p, headers: { host: 'docker' }, timeout: 60_000 }, (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            return reject(new DockerError(res.statusCode ?? 0, `logs of ${id}: Docker answered ${res.statusCode}`));
          }
          let n = 0;
          res.on('data', (c: Buffer) => {
            n += c.length;
            if (n > maxBytes) {
              req.destroy();
              resolve(n);
            }
          });
          res.on('end', () => resolve(n));
          res.on('error', reject);
        });
        req.on('timeout', () => req.destroy(new DockerError(504, `logs of ${id}: no answer`)));
        req.on('error', (e) => reject(e));
        req.end();
      });
    },
    async wait(id, condition = 'not-running') {
      const r = await expectOk('POST', `/containers/${needId(id)}/wait`, { query: { condition }, timeoutMs: 24 * 3600_000 }, [200, 404], `wait for ${id}`);
      if (r.status === 404) return -1;
      const code = (r.body as { StatusCode?: unknown }).StatusCode;
      return typeof code === 'number' ? code : -1;
    },
  };
}

/** Memory (without the inactive page cache) and CPU % from one `stats?stream=false` answer. */
export function statsFromEngine(body: unknown): ContainerStats | null {
  const b = body as {
    memory_stats?: { usage?: number; stats?: { inactive_file?: number; total_inactive_file?: number } };
    cpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number; online_cpus?: number };
    precpu_stats?: { cpu_usage?: { total_usage?: number }; system_cpu_usage?: number };
  };
  if (!b || typeof b !== 'object') return null;
  const usage = Number(b.memory_stats?.usage ?? 0);
  const cache = Number(b.memory_stats?.stats?.inactive_file ?? b.memory_stats?.stats?.total_inactive_file ?? 0);
  const cpuDelta = Number(b.cpu_stats?.cpu_usage?.total_usage ?? 0) - Number(b.precpu_stats?.cpu_usage?.total_usage ?? 0);
  const sysDelta = Number(b.cpu_stats?.system_cpu_usage ?? 0) - Number(b.precpu_stats?.system_cpu_usage ?? 0);
  const cpus = Number(b.cpu_stats?.online_cpus ?? 1) || 1;
  const cpuPercent = sysDelta > 0 && cpuDelta > 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0;
  const memoryBytes = Math.max(0, usage - cache);
  if (!Number.isFinite(memoryBytes) || !Number.isFinite(cpuPercent)) return null;
  return { memoryBytes, cpuPercent: Math.round(cpuPercent * 10) / 10 };
}

/**
 * Split an attached non-TTY stream: frames of `[stream, 0, 0, 0, size (u32 BE)]` + payload; 1 = stdout,
 * 2 = stderr. `stdout` ends when the connection ends; a malformed or truncated frame destroys `stdout` with an
 * error (and `stderr` without one).
 */
export function demuxDockerStream(source: Readable): { stdout: PassThrough; stderr: PassThrough } {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let buf: Buffer = Buffer.alloc(0);
  let want: { stream: number; size: number } | null = null;
  // the error goes to stdout (what callers read); stderr just ends, so an unread stderr never throws
  const fail = (e: Error) => {
    stdout.destroy(e);
    stderr.destroy();
    source.destroy();
  };
  source.on('data', (chunk: Buffer) => {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    for (;;) {
      if (!want) {
        if (buf.length < 8) return;
        const stream = buf[0];
        if (stream > 2 || buf[1] !== 0 || buf[2] !== 0 || buf[3] !== 0) return fail(new Error('the attached stream is not a multiplexed Docker stream'));
        want = { stream, size: buf.readUInt32BE(4) };
        buf = buf.subarray(8);
      }
      if (buf.length < want.size) {
        if (want.size > 0 && buf.length > 0) {
          // pass partial payloads on without buffering a whole frame
          const part = buf;
          want = { ...want, size: want.size - part.length };
          buf = Buffer.alloc(0);
          const out = want.stream === 2 ? stderr : stdout;
          if (!out.write(part)) {
            source.pause();
            out.once('drain', () => source.resume());
          }
        }
        return;
      }
      const payload = buf.subarray(0, want.size);
      buf = buf.subarray(want.size);
      const out = want.stream === 2 ? stderr : stdout;
      want = null;
      if (payload.length > 0 && !out.write(payload)) {
        source.pause();
        out.once('drain', () => source.resume());
      }
    }
  });
  source.on('end', () => {
    if (want && want.size > 0) return fail(new Error('the attached stream ended inside a frame'));
    stdout.end();
    stderr.end();
  });
  source.on('error', (e) => fail(e));
  source.on('close', () => {
    for (const out of [stdout, stderr]) if (!out.destroyed && !out.writableEnded) out.end();
  });
  return { stdout, stderr };
}

/** One frame of a multiplexed stream (for fakes and tests). */
export function muxFrame(stream: 1 | 2, payload: Buffer): Buffer {
  const h = Buffer.alloc(8);
  h[0] = stream;
  h.writeUInt32BE(payload.length, 4);
  return Buffer.concat([h, payload]);
}

/** Drain a Readable into nothing (used to discard stderr while keeping flow control). */
export function discard(r: Readable): void {
  r.on('data', () => undefined);
  r.on('error', () => undefined);
}
