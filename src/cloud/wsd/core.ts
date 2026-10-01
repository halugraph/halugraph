/**
 * wsd's verbs (spec §13.1) composed from the Docker client, the volume manager, the firewall, the run folders
 * and the job runner. `createWsdCore` returns a `WsdApi` (plus `retire`), so the socket server exposes exactly
 * this object and tests drive it directly against the fake Docker Engine and a recording command runner.
 *
 *   ensure_workspace  firewall (install + check, else stop everything and refuse) → per-user lock → reuse a
 *                     running container of the same version, else: clean leftovers, start the volume (create /
 *                     grow, e2fsck -p, losetup, mount), the network (own /28), the run folder (passwd, group, a
 *                     new key), the container; → the supervisor's address and key
 *   stop_workspace    stop (SIGTERM, 10 s, SIGKILL) and remove the container and its network, measure, unmount
 *
 * wsd remembers which user owns which workspace number (`<store>/wsd-state.json`, root 0600): a user keeps
 * one number and a number belongs to one user, whatever a caller sends. Limits are capped by `limits_max`.
 * wsd never connects to a workspace and never runs `docker exec`.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { LOGIN_RE } from '../../shared/cloudNames';
import type { Clock, CloudConfig, EnsureWorkspaceRequest, JobOutcome, JobRequest, VolumeUsage, WorkspaceEndpoint, WsdApi, WsdStatusRow } from '../contracts';
import {
  allocateSubnet,
  DockerError,
  isHostInSubnet,
  LABEL_SEQ,
  LABEL_VERSION,
  LABEL_WORKSPACE,
  SUPERVISOR_PORT,
  VERSION_RE,
  workspaceContainerName,
  workspaceContainerSpec,
  workspaceNetworkName,
  workspaceNetworkSpec,
  type ContainerInspect,
  type DockerClient,
} from './docker';
import type { Firewall } from './firewall';
import { JobRequestError, type JobRunner } from './jobs';
import { groupFile, newWorkspaceKey, passwdFile, WORKSPACE_KEY_RE } from './passwd';
import { WsdError } from './protocol';
import { keyedMutex } from './runner';
import { GIB, VolumeError, workspaceUid, type VolumeManager } from './volumes';

export interface WsdCore extends WsdApi {
  /** Stop the workspace and move its image to `retired/` (CLI only). */
  retire(user: number): Promise<string>;
  /** One firewall round: check; when something is missing, stop every workspace and reinstall. */
  firewallTick(): Promise<string[]>;
  /** Run `firewallTick` every `intervalMs` (spec: 60 s); returns the stop function. */
  startFirewallLoop(intervalMs?: number): () => void;
  /** Whether starts are refused because the firewall is incomplete. */
  refusing(): boolean;
}

export interface WsdCoreOptions {
  config: Pick<CloudConfig, 'docker' | 'store' | 'limits' | 'limitsMax' | 'version'>;
  clock: Clock;
  docker: DockerClient;
  volumes: VolumeManager;
  firewall: Firewall;
  /** null when no GitHub App key is configured (jobs then answer not-configured). */
  jobs: JobRunner | null;
  /** `/run/halugraph-wsd`: run folders are `<runDir>/ws/<n>`. */
  runDir: string;
  /** Default `<dirname(store.images)>/wsd-state.json`. */
  stateFile?: string;
  log?: (line: string) => void;
  random?: (n: number) => Uint8Array;
  /** chown the key file to root:<uid> (wsd runs as root; tests cannot). Default: when running as root. */
  chownKey?: boolean;
  /** Labels added to everything created (test runs: org.halugraph.test). */
  extraLabels?: Record<string, string>;
}

interface WsdState {
  schema: 1;
  users: Record<string, { seq: number; usage?: VolumeUsage }>;
}

export function createWsdCore(o: WsdCoreOptions): WsdCore {
  const { config, docker, volumes, firewall } = o;
  const log = o.log ?? (() => undefined);
  const stateFile = o.stateFile ?? path.join(path.dirname(config.store.images), 'wsd-state.json');
  const chownKey = o.chownKey ?? process.getuid?.() === 0;
  const fwLock = keyedMutex<'fw'>();
  const stateLock = keyedMutex<'state'>();
  let refusing = false;
  let state: WsdState | null = null;

  // ------------------------------------------------------------------ state
  async function loadState(): Promise<WsdState> {
    if (state) return state;
    try {
      const raw = JSON.parse(await fsp.readFile(stateFile, 'utf8')) as WsdState;
      if (raw?.schema !== 1 || typeof raw.users !== 'object') throw new Error('bad state');
      state = raw;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') log(`wsd: ${stateFile} is unreadable (${(e as Error).message}); starting with no bindings`);
      state = { schema: 1, users: {} };
    }
    return state;
  }
  async function saveState(): Promise<void> {
    const s = await loadState();
    await fsp.mkdir(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    const tmp = `${stateFile}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(s), { mode: 0o600 });
    await fsp.rename(tmp, stateFile);
  }
  /** Bind user ↔ seq (one each way, for good). */
  function bind(user: number, seq: number): Promise<void> {
    return stateLock('state', async () => {
      const s = await loadState();
      const mine = s.users[String(user)];
      if (mine && mine.seq !== seq) throw new WsdError('conflict', `user ${user} has workspace number ${mine.seq}, not ${seq}`);
      for (const [u, b] of Object.entries(s.users)) {
        if (b.seq === seq && u !== String(user)) throw new WsdError('conflict', `workspace number ${seq} belongs to another user`);
      }
      if (!mine) {
        s.users[String(user)] = { seq };
        await saveState();
      }
    });
  }
  async function seqOf(user: number): Promise<number | null> {
    const s = await loadState();
    return s.users[String(user)]?.seq ?? null;
  }
  async function rememberUsage(user: number, usage: VolumeUsage): Promise<void> {
    await stateLock('state', async () => {
      const s = await loadState();
      const b = s.users[String(user)];
      if (!b) return;
      b.usage = usage;
      await saveState();
    });
  }

  // ------------------------------------------------------------------ run folder
  const runFolder = (seq: number) => path.join(o.runDir, 'ws', String(seq));
  async function writeFileAtomic(file: string, content: string, mode: number, gid?: number): Promise<void> {
    const tmp = `${file}.tmp`;
    await fsp.rm(tmp, { force: true });
    await fsp.writeFile(tmp, content, { mode, flag: 'wx' });
    await fsp.chmod(tmp, mode);
    if (gid !== undefined) await fsp.chown(tmp, 0, gid);
    await fsp.rename(tmp, file);
  }
  async function writeRunFolder(seq: number, uid: number, login: string, key: string): Promise<void> {
    await fsp.mkdir(path.join(o.runDir, 'ws'), { recursive: true, mode: 0o755 });
    const dir = runFolder(seq);
    await fsp.mkdir(dir, { recursive: true, mode: 0o755 });
    await fsp.chmod(dir, 0o755);
    await writeFileAtomic(path.join(dir, 'passwd'), passwdFile(uid, login), 0o644);
    await writeFileAtomic(path.join(dir, 'group'), groupFile(uid, login), 0o644);
    await writeFileAtomic(path.join(dir, 'workspace.key'), key + '\n', 0o640, chownKey ? uid : undefined);
  }
  async function readKey(seq: number): Promise<string | null> {
    const k = (await fsp.readFile(path.join(runFolder(seq), 'workspace.key'), 'utf8').catch(() => '')).trim();
    return WORKSPACE_KEY_RE.test(k) ? k : null;
  }

  // ------------------------------------------------------------------ helpers
  const labelsOf = (c: ContainerInspect) => c.Config?.Labels ?? {};
  function endpointOf(c: ContainerInspect, seq: number, key: string, subnet: string | null): WorkspaceEndpoint {
    const ip = c.NetworkSettings?.Networks?.[workspaceNetworkName(seq)]?.IPAddress ?? '';
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) || (subnet !== null && !isHostInSubnet(ip, subnet))) {
      throw new WsdError('failed', `workspace ${seq} has no usable address on its network`);
    }
    const version = labelsOf(c)[LABEL_VERSION] ?? '';
    return { host: ip, port: SUPERVISOR_PORT, key, startedAt: c.State?.StartedAt ?? '', version };
  }
  async function networkSubnet(seq: number): Promise<string | null> {
    const n = await docker.inspectNetwork(workspaceNetworkName(seq));
    return n?.IPAM?.Config?.[0]?.Subnet ?? null;
  }

  function checkLimits(r: EnsureWorkspaceRequest): void {
    const m = config.limitsMax;
    const l = r.limits;
    const over: string[] = [];
    if (l.quotaBytes > m.quotaGb * GIB) over.push('quota');
    if (l.cpus > m.cpus) over.push('cpus');
    if (l.memoryBytes > m.memoryGb * GIB) over.push('memory');
    if (l.pids > m.pids) over.push('pids');
    if (l.maxRunningProjects > m.maxRunningProjects) over.push('running projects');
    if (l.tmpBytes > Math.max(config.limits.tmpGb * GIB, 0) || l.tmpBytes > l.memoryBytes) over.push('/tmp');
    if (over.length) throw new WsdError('bad-request', `limits above limits_max: ${over.join(', ')}`);
  }

  async function ensureFirewall(): Promise<void> {
    const missing = await fwLock('fw', () => firewall.install());
    if (missing.length === 0) {
      if (refusing) log('wsd: the firewall is complete again; workspace starts are allowed');
      refusing = false;
      return;
    }
    refusing = true;
    log(`wsd: cloud-firewall-missing: ${missing.join('; ')} — stopping every workspace`);
    await stopEverything('firewall');
    throw new WsdError('cloud-firewall-missing', `the workspace firewall is incomplete (${missing.length} rule(s) missing); every workspace was stopped`);
  }

  /** Stop + remove container and network, measure, unmount, drop the key. Idempotent. Caller holds the lock. */
  async function stopSeq(seq: number, user: number | null, reason: string): Promise<void> {
    const name = workspaceContainerName(seq);
    await docker.stopContainer(name, 10);
    await docker.removeContainer(name);
    await docker.removeNetwork(workspaceNetworkName(seq)).catch((e) => log(`wsd: removing ${workspaceNetworkName(seq)}: ${(e as Error).message}`));
    if (user !== null) {
      const usage = await volumes.usage(seq).catch(() => null);
      if (usage) await rememberUsage(user, usage);
    }
    await volumes.stop(seq);
    await fsp.rm(path.join(runFolder(seq), 'workspace.key'), { force: true });
    log(JSON.stringify({ event: 'workspace-stopped', seq, user, reason }));
  }

  async function stopEverything(reason: string): Promise<void> {
    const rows = await docker.listContainers(LABEL_WORKSPACE, true);
    const seqs = new Map<number, number | null>();
    for (const c of rows) {
      const seq = Number(c.Labels?.[LABEL_SEQ]);
      const user = Number(c.Labels?.[LABEL_WORKSPACE]);
      if (Number.isSafeInteger(seq) && seq > 0 && c.Names?.includes(`/${workspaceContainerName(seq)}`)) seqs.set(seq, Number.isSafeInteger(user) && user > 0 ? user : null);
    }
    // volumes left mounted without a container (a crash) are unmounted too
    const s = await loadState();
    for (const [u, b] of Object.entries(s.users)) if (!seqs.has(b.seq) && (await volumes.isMounted(b.seq).catch(() => false))) seqs.set(b.seq, Number(u));
    const results = await Promise.allSettled([...seqs].map(([seq, user]) => volumes.locked(seq, () => stopSeq(seq, user, reason))));
    for (const r of results) if (r.status === 'rejected') log(`wsd: stop failed: ${(r.reason as Error).message}`);
  }

  const mapVolumeError = (e: unknown): never => {
    if (e instanceof VolumeError) {
      if (e.code === 'cloud-store-full' || e.code === 'cloud-volume-check-failed') throw new WsdError(e.code, e.message);
      if (e.code === 'volume-busy') throw new WsdError('busy', e.message);
      throw new WsdError('failed', e.message);
    }
    throw e;
  };

  async function startSeq(r: EnsureWorkspaceRequest): Promise<WorkspaceEndpoint> {
    const seq = r.seq;
    const name = workspaceContainerName(seq);
    const net = workspaceNetworkName(seq);
    const existing = await docker.inspectContainer(name);
    if (existing?.State?.Running) {
      const labels = labelsOf(existing);
      const key = await readKey(seq);
      if (labels[LABEL_WORKSPACE] === String(r.user) && labels[LABEL_VERSION] === r.version && key) {
        return endpointOf(existing, seq, key, await networkSubnet(seq));
      }
    }
    // anything left over (stopped, other version, crash) goes first
    if (existing) {
      await docker.stopContainer(name, 10);
      await docker.removeContainer(name);
    }
    await docker.removeNetwork(net).catch(() => undefined);
    await fsp.rm(path.join(runFolder(seq), 'workspace.key'), { force: true });
    const uid = workspaceUid(config.docker.uidBase, seq);
    const vol = await volumes.start(seq, r.limits.quotaBytes).catch(mapVolumeError);
    if (vol.created) log(JSON.stringify({ event: 'volume-created', seq, user: r.user, bytes: r.limits.quotaBytes }));
    if (vol.grown) log(JSON.stringify({ event: 'volume-grown', seq, user: r.user, bytes: r.limits.quotaBytes }));
    try {
      const used = (await docker.listNetworks()).flatMap((n) => (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? '')).filter(Boolean);
      const subnet = allocateSubnet(config.docker.subnetPool, used, seq);
      if (!subnet) throw new WsdError('busy', 'docker.subnet_pool has no free /28');
      await docker.createNetwork(workspaceNetworkSpec({ seq, user: r.user, subnet, extraLabels: o.extraLabels }));
      const key = newWorkspaceKey(o.random);
      await writeRunFolder(seq, uid, r.login, key);
      const spec = workspaceContainerSpec({
        seq,
        user: r.user,
        login: r.login,
        name: r.name,
        uid,
        maxRunningProjects: r.limits.maxRunningProjects,
        version: r.version,
        runtime: config.docker.runtime,
        slice: config.docker.slice,
        dns: config.docker.dns,
        cpus: r.limits.cpus,
        memoryBytes: r.limits.memoryBytes,
        pids: r.limits.pids,
        tmpBytes: r.limits.tmpBytes,
        homeSource: vol.mount,
        runSource: runFolder(seq),
        extraLabels: o.extraLabels,
      });
      const id = await docker.createContainer(name, spec);
      await docker.startContainer(id);
      const info = await docker.inspectContainer(id);
      if (!info?.State?.Running) throw new WsdError('failed', `workspace ${seq} stopped right after it started`);
      const ep = endpointOf(info, seq, key, subnet);
      log(JSON.stringify({ event: 'workspace-started', seq, user: r.user, version: r.version }));
      return ep;
    } catch (e) {
      await docker.stopContainer(name, 10).catch(() => undefined);
      await docker.removeContainer(name).catch(() => undefined);
      await docker.removeNetwork(net).catch(() => undefined);
      await volumes.stop(seq).catch((err) => log(`wsd: cleaning up workspace ${seq}: ${(err as Error).message}`));
      if (e instanceof DockerError) throw new WsdError('failed', e.message);
      throw e;
    }
  }

  async function requireSeq(user: number): Promise<number> {
    const seq = await seqOf(user);
    if (seq === null) throw new WsdError('not-found', `user ${user} has no workspace`);
    return seq;
  }

  const core: WsdCore = {
    async ping() {
      return { version: config.version };
    },

    async ensureWorkspace(r) {
      if (!LOGIN_RE.test(r.login)) throw new WsdError('bad-request', 'invalid login');
      if (!VERSION_RE.test(r.version)) throw new WsdError('bad-request', 'invalid version');
      checkLimits(r);
      await bind(r.user, r.seq);
      await ensureFirewall();
      return volumes.locked(r.seq, () => startSeq(r));
    },

    async stopWorkspace(user, reason) {
      const seq = await seqOf(user);
      if (seq === null) return;
      await volumes.locked(seq, () => stopSeq(seq, user, reason)).catch(mapVolumeError);
    },

    async stopAll(reason) {
      await stopEverything(reason);
    },

    async status() {
      const rows = await docker.listContainers(LABEL_WORKSPACE, false);
      const out: WsdStatusRow[] = [];
      await Promise.all(
        rows.map(async (c) => {
          const seq = Number(c.Labels?.[LABEL_SEQ]);
          const user = Number(c.Labels?.[LABEL_WORKSPACE]);
          if (!Number.isSafeInteger(seq) || seq <= 0 || !Number.isSafeInteger(user) || user <= 0) return;
          if (!c.Names?.includes(`/${workspaceContainerName(seq)}`)) return;
          if ((await seqOf(user)) !== seq) return; // not a binding wsd made
          const info = await docker.inspectContainer(c.Id);
          const key = await readKey(seq);
          if (!info?.State?.Running || !key) return;
          let endpoint: WorkspaceEndpoint;
          try {
            endpoint = endpointOf(info, seq, key, await networkSubnet(seq));
          } catch {
            return;
          }
          const stats = await docker.stats(c.Id).catch(() => null);
          out.push({ user, seq, endpoint, ...(stats ? { memoryBytes: stats.memoryBytes, cpuPercent: stats.cpuPercent } : {}) });
        }),
      );
      return out.sort((a, b) => a.seq - b.seq);
    },

    async usage(user) {
      const seq = await seqOf(user);
      if (seq === null) return null;
      const live = await volumes.usage(seq).catch(() => null);
      if (live) {
        await rememberUsage(user, live);
        return live;
      }
      return (await loadState()).users[String(user)]?.usage ?? null;
    },

    async grow(user, gb) {
      const seq = await requireSeq(user);
      if (gb * GIB > config.limitsMax.quotaGb * GIB) throw new WsdError('bad-request', `${gb} GB is above limits_max.quota_gb`);
      await volumes.locked(seq, () => volumes.grow(seq, gb * GIB)).catch(mapVolumeError);
      log(JSON.stringify({ event: 'volume-grown', seq, user, gb }));
    },

    async job(r: JobRequest, input: Readable | null, signal?: AbortSignal): Promise<{ outcome: JobOutcome; bundle?: Readable }> {
      if (!o.jobs) throw new WsdError('not-configured', 'wsd has no GitHub App key (github-app-key credential)');
      await bind(r.user, r.seq);
      try {
        return await o.jobs.run(r, input, signal);
      } catch (e) {
        if (e instanceof JobRequestError) throw new WsdError('bad-request', e.message);
        throw e;
      }
    },

    async firewallCheck() {
      const missing = await fwLock('fw', () => firewall.check());
      return { ok: missing.length === 0, missing };
    },

    async retire(user) {
      const seq = await requireSeq(user);
      return volumes
        .locked(seq, async () => {
          await stopSeq(seq, user, 'retired');
          return volumes.retire(seq);
        })
        .catch(mapVolumeError);
    },

    async firewallTick() {
      const missing = await fwLock('fw', () => firewall.check());
      if (missing.length === 0) return [];
      refusing = true;
      log(`wsd: cloud-firewall-missing: ${missing.join('; ')} — stopping every workspace`);
      await stopEverything('firewall');
      const still = await fwLock('fw', () => firewall.install());
      if (still.length > 0) log(`wsd: the firewall could not be restored: ${still.join('; ')}`);
      return missing;
    },

    startFirewallLoop(intervalMs = 60_000) {
      let busy = false;
      const t = setInterval(() => {
        if (busy) return;
        busy = true;
        core
          .firewallTick()
          .catch((e) => log(`wsd: firewall check failed: ${(e as Error).message}`))
          .finally(() => {
            busy = false;
          });
      }, intervalMs);
      t.unref?.();
      return () => clearInterval(t);
    },

    refusing: () => refusing,

    close() {},
  };
  return core;
}
