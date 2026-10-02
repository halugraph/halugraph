/**
 * wsd's verbs (spec §13.1) composed from the Docker client, the volume manager, the firewall, the run folders
 * and the job runner. `createWsdCore` returns a `WsdApi` (plus the host-only verbs), so the socket server exposes
 * exactly this object and tests drive it directly against the fake Docker Engine and a recording command runner.
 *
 *   ensure_workspace  firewall (install + check, else stop everything and refuse) → per-user lock → reuse a
 *                     running container of the same version, else: clean leftovers, start the volume (create /
 *                     grow, e2fsck -p, losetup, mount), the network (own /28), the run folder (passwd, group, a
 *                     new key), the container; → the supervisor's address and key, and what happened to the
 *                     volume (`volume: {created?, grownToGb?}`, for the gateway's audit)
 *                     With bandwidth caps (`limits.netDownMbit` / `netUpMbit`, spec §13.4 Resources) the network is
 *                     labelled with them and the shaper installs them on `hlg<n>` before the container is created (a
 *                     start whose caps cannot be installed fails, cleaned up; one without caps removes a leftover IFB)
 *   stop_workspace    stop (SIGTERM, 10 s, SIGKILL) and remove the container and its network, measure, unmount
 *   host-only (admin.sock): grow, retire, volume_check, volume_shrink — "maintenance": they hold the user's lock,
 *                     and while one runs ensure_workspace for that number answers `maintenance` ("under
 *                     maintenance"); ping lists them (`maintenance` rows: release.sh asks before a restart)
 *   shutdown          (SIGTERM) new maintenance is refused, one still queued behind the lock is called off, and
 *                     the promise ends only when the running ones have — resize2fs must never be cut short
 *
 * wsd remembers which user owns which workspace number (`<store>/wsd-state.json`, root 0600): a user keeps
 * one number and a number belongs to one user, whatever a caller sends. The file fails closed: a damaged one
 * stops every new binding (stop and status still work, by the containers' labels); a missing one is rebuilt from
 * the workspace containers and networks, and an image whose owner is not on record is never handed to anyone.
 * Limits are capped by `limits_max`; when cloud.yaml sets `limits.net_*_mbit`, a start without that cap is refused
 * (never started uncapped). wsd never connects to a workspace and never runs `docker exec`.
 *
 * The 60 s loop: `firewallTick` (the names of `firewall.extra_blocked_hosts` looked up first, so a moved address is
 * repaired as drift in `HLG-HOSTS`), then `shapingTick` (every capped workspace network: check, reinstall what drifted
 * under the user's lock, stop the workspace when that fails — `cloud-net-limits-missing`).
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { LOGIN_RE } from '../../shared/cloudNames';
import type { Clock, CloudConfig, EnsureWorkspaceRequest, JobOutcome, JobRequest, VolumeUsage, WorkspaceEndpoint, WsdApi, WsdStatusRow } from '../contracts';
import { supervisorPublicHost } from '../workspace/home';
import type { BlockedHosts } from './blockedHosts';
import {
  allocateSubnet,
  DockerError,
  formatIpv4,
  isHostInSubnet,
  LABEL_JOB,
  LABEL_SEQ,
  LABEL_TEST,
  LABEL_VERSION,
  LABEL_WORKSPACE,
  parseCidr,
  SUPERVISOR_PORT,
  VERSION_RE,
  workspaceBridgeName,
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
import { WsdError, type MaintenanceRow, type VolumeCheckOutcome, type WsdEndpoint } from './protocol';
import { keyedMutex } from './runner';
import { shapingTargetOf, workspaceIfbName, type Shaper, type ShapingTarget } from './shaping';
import { GIB, isValidSeq, VolumeError, workspaceUid, type MaintenanceOptions, type VolumeManager } from './volumes';

export interface WsdCore extends WsdApi {
  /** The endpoint, plus what happened to the volume on this start (`{}` when nothing did). */
  ensureWorkspace(r: EnsureWorkspaceRequest, signal?: AbortSignal): Promise<WsdEndpoint>;
  /** admin: stop the workspace and move its image to `retired/`. */
  retire(user: number): Promise<string>;
  /** The version, and the maintenance under way (release.sh refuses to restart wsd while one runs). */
  ping(): Promise<{ version: string; maintenance: MaintenanceRow[] }>;
  /**
   * admin: `e2fsck -f -n` (look) or `-f -y` (repair) of a stopped workspace's image (`stop`: stop it first;
   * `hours`: the bound of the e2fsck, default the volume manager's long one).
   */
  volumeCheck(user: number, repair: boolean, stop?: boolean, hours?: number): Promise<VolumeCheckOutcome>;
  /** admin: the offline shrink of spec §13.5 (`stop`: stop the workspace first; `hours`: as for volumeCheck). */
  volumeShrink(user: number, gb: number, stop?: boolean, hours?: number): Promise<{ seq: number }>;
  /**
   * wsd stops (SIGTERM): refuse new maintenance, call off what still waits for its lock, and resolve once no
   * maintenance runs (logged: what it waits for). Everything else keeps working meanwhile.
   */
  shutdown(): Promise<void>;
  /** At wsd's start: kill and remove job containers an earlier wsd left (they cannot be resumed) → how many. */
  sweepJobs(): Promise<number>;
  /**
   * One firewall round: check; repair what drifted (reinstall); only when that fails, stop every workspace and
   * refuse starts. → what the check found.
   */
  firewallTick(): Promise<string[]>;
  /**
   * One round of the bandwidth caps (spec §13.4 Resources): every running workspace network wsd labelled with caps is
   * checked against them; drift is reinstalled (under the user's lock, nothing stops; a failed reinstall is tried once
   * more at once); a workspace whose caps cannot be reinstalled is stopped (`cloud-net-limits-missing` in the journal; it
   * never runs without them). → what the checks found.
   */
  shapingTick(): Promise<string[]>;
  /** Run `firewallTick`, then `shapingTick`, every `intervalMs` (spec: 60 s); returns the stop function. */
  startFirewallLoop(intervalMs?: number): () => void;
  /** Whether starts are refused because the firewall is incomplete. */
  refusing(): boolean;
}

export interface WsdCoreOptions {
  /** With `auth` and `publicUrl` (wsd has the whole cloud.yaml): `auth: password` gives supervisors `--public-host`. */
  config: Pick<CloudConfig, 'docker' | 'store' | 'limits' | 'limitsMax' | 'version'> & Partial<Pick<CloudConfig, 'auth' | 'publicUrl'>>;
  clock: Clock;
  docker: DockerClient;
  volumes: VolumeManager;
  firewall: Firewall;
  /** null when no GitHub App key is configured (jobs then answer not-configured). */
  jobs: Pick<JobRunner, 'run'> | null;
  /** tc on the workspace bridges (shaping.ts). Without it a start that asks for caps is refused (never started uncapped). */
  shaper?: Shaper;
  /** `firewall.extra_blocked_hosts` (blockedHosts.ts): looked up at the start of every firewall round, reported by firewall_check. */
  blockedHosts?: Pick<BlockedHosts, 'refresh' | 'report'>;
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

const isId = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

/** A volume check's output as it goes into one answer line: the start and, mostly, the end. */
function clipOutput(text: string): string {
  const max = 256 * 1024;
  if (text.length <= max) return text;
  return `${text.slice(0, 64 * 1024)}\n[… ${text.length - max} characters left out …]\n${text.slice(text.length - (max - 64 * 1024))}`;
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
  /** Why wsd-state.json cannot be trusted (damaged, unreadable): no new binding until an operator fixes it. */
  let stateDamage: string | null = null;
  let loading: Promise<WsdState> | null = null;
  /** Workspace numbers under maintenance (grow, retire, volume_check, volume_shrink): starts answer `maintenance`. */
  const maintenance = new Map<number, MaintenanceRow>();
  /** SIGTERM came: no new maintenance; `shutdown()` waits for the running ones. */
  let stopping = false;
  /** Called whenever a maintenance starts running or ends (the shutdown waits on it). */
  const maintenanceChanged = new Set<() => void>();
  const notifyMaintenance = () => {
    for (const f of [...maintenanceChanged]) f();
  };

  // ------------------------------------------------------------------ state
  function loadState(): Promise<WsdState> {
    if (state) return Promise.resolve(state);
    loading ??= readState().finally(() => {
      loading = null;
    });
    return loading;
  }
  async function readState(): Promise<WsdState> {
    let text: string;
    try {
      text = await fsp.readFile(stateFile, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
        state = await rebuildState();
        return state;
      }
      return damaged(`${stateFile} is unreadable (${(e as Error).message})`);
    }
    try {
      const raw = JSON.parse(text) as WsdState;
      if (raw?.schema !== 1 || !raw.users || typeof raw.users !== 'object' || Array.isArray(raw.users)) throw new Error('not a wsd state');
      for (const [u, b] of Object.entries(raw.users)) {
        if (!/^[1-9][0-9]*$/.test(u) || !isValidSeq(b?.seq)) throw new Error(`a bad binding for ${JSON.stringify(u)}`);
      }
      state = raw;
      return state;
    } catch (e) {
      return damaged(`${stateFile} is damaged (${(e as Error).message})`);
    }
  }
  function damaged(why: string): WsdState {
    stateDamage = why;
    log(`wsd: ${why}: no workspace starts and no jobs until an operator restores it (or removes it: wsd then rebuilds the bindings from the workspace containers); stop and status still work by the containers' labels`);
    state = { schema: 1, users: {} };
    return state;
  }
  /**
   * wsd-state.json is missing: the bindings of existing workspace containers and networks come back from their
   * labels (test ones excepted). An image without a binding then has no owner on record: `bind` refuses it.
   */
  async function rebuildState(): Promise<WsdState> {
    const s: WsdState = { schema: 1, users: {} };
    const claim = (user: number, seq: number, what: string) => {
      const mine = s.users[String(user)];
      const owner = Object.entries(s.users).find(([, b]) => b.seq === seq)?.[0];
      if ((mine && mine.seq !== seq) || (owner !== undefined && owner !== String(user))) {
        log(`wsd: ${what} ${seq} of user ${user} conflicts with another binding; left out`);
        return;
      }
      s.users[String(user)] = { seq };
    };
    for (const c of await docker.listContainers(LABEL_WORKSPACE, true)) {
      const l = c.Labels ?? {};
      const seq = Number(l[LABEL_SEQ]);
      const user = Number(l[LABEL_WORKSPACE]);
      if (l[LABEL_TEST] !== undefined || !isValidSeq(seq) || !isId(user) || !c.Names?.includes(`/${workspaceContainerName(seq)}`)) continue;
      claim(user, seq, 'container');
    }
    for (const n of await docker.listNetworks(LABEL_WORKSPACE)) {
      const l = n.Labels ?? {};
      const m = /^hlg-net-([1-9][0-9]*)$/.exec(n.Name);
      const user = Number(l[LABEL_WORKSPACE]);
      if (!m || l[LABEL_TEST] !== undefined || !isValidSeq(Number(m[1])) || !isId(user)) continue;
      claim(user, Number(m[1]), 'network');
    }
    const images = (await fsp.readdir(config.store.images).catch(() => [] as string[])).map((n) => /^([1-9][0-9]*)\.img$/.exec(n)?.[1]).filter((x): x is string => x !== undefined).map(Number);
    const bound = new Set(Object.values(s.users).map((b) => b.seq));
    const orphans = images.filter((n) => !bound.has(n)).sort((a, b) => a - b);
    if (Object.keys(s.users).length > 0 || images.length > 0) {
      log(
        `wsd: ${stateFile} is missing: ${Object.keys(s.users).length} binding(s) rebuilt from the workspace containers and networks` +
          (orphans.length ? `; the images ${orphans.join(', ')} have no owner on record and are refused until an operator restores the file` : ''),
      );
    }
    if (Object.keys(s.users).length > 0) await writeState(s);
    return s;
  }
  async function writeState(s: WsdState): Promise<void> {
    await fsp.mkdir(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    const tmp = `${stateFile}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(s), { mode: 0o600 });
    await fsp.rename(tmp, stateFile);
  }
  async function saveState(): Promise<void> {
    const s = await loadState();
    if (stateDamage) return; // never overwrite what the operator has to look at
    await writeState(s);
  }
  async function imageExists(seq: number): Promise<boolean> {
    try {
      await fsp.lstat(volumes.paths(seq).image);
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw e;
    }
  }
  /** Bind user ↔ seq (one each way, for good). */
  function bind(user: number, seq: number): Promise<void> {
    return stateLock('state', async () => {
      const s = await loadState();
      if (stateDamage) throw new WsdError('failed', `${stateDamage}; wsd starts no workspace and runs no job until an operator restores it`);
      const mine = s.users[String(user)];
      if (mine && mine.seq !== seq) throw new WsdError('conflict', `user ${user} has workspace number ${mine.seq}, not ${seq}`);
      for (const [u, b] of Object.entries(s.users)) {
        if (b.seq === seq && u !== String(user)) throw new WsdError('conflict', `workspace number ${seq} belongs to another user`);
      }
      if (!mine) {
        // an image whose owner is not on record (wsd-state.json was lost) is never handed to anyone
        if (await imageExists(seq)) throw new WsdError('conflict', `workspace number ${seq} has a volume but no owner on record (was wsd-state.json lost?); an operator must restore ${stateFile}`);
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
    // an unset cap is no cap; limits_max bounds a cap that is asked for
    if (l.netDownMbit !== undefined && m.netDownMbit !== undefined && l.netDownMbit > m.netDownMbit) over.push('network down');
    if (l.netUpMbit !== undefined && m.netUpMbit !== undefined && l.netUpMbit > m.netUpMbit) over.push('network up');
    if (l.tmpBytes > Math.max(config.limits.tmpGb * GIB, 0) || l.tmpBytes > l.memoryBytes) over.push('/tmp');
    if (over.length) throw new WsdError('bad-request', `limits above limits_max: ${over.join(', ')}`);
    // cloud.yaml caps every workspace: a request without a cap is refused, never started uncapped (cpus and memory are
    // bounded by limits_max whatever the gateway sends; for the network, a missing cap would be no cap — an older or a
    // misbehaving gateway). The ACL's overrides are numbers, so no legitimate request lacks one.
    const missing = [...(config.limits.netDownMbit !== undefined && l.netDownMbit === undefined ? ['down'] : []), ...(config.limits.netUpMbit !== undefined && l.netUpMbit === undefined ? ['up'] : [])];
    if (missing.length) throw new WsdError('bad-request', `a start without the network limits cloud.yaml sets: ${missing.join(', ')} (restart halugraph-gateway after changing limits.net_*_mbit)`);
  }

  /** install() as a list of what is still missing: a throw (the host's addresses unlisted …) is "could not reinstall". */
  const installFirewall = (): Promise<string[]> => fwLock('fw', () => firewall.install()).catch((e: unknown) => [`the firewall could not be installed: ${(e as Error).message}`]);

  async function ensureFirewall(): Promise<void> {
    const missing = await installFirewall();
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
    // the bridge's qdiscs went with the bridge; the uplink's IFB is a device of its own
    await o.shaper?.remove(seq).catch((e: unknown) => log(`wsd: removing ${workspaceIfbName(seq)}: ${(e as Error).message}`));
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
    const s = await loadState().catch(() => ({ schema: 1, users: {} }) as WsdState);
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

  /** The caps of a start: the network's labels and the shaper's target (bridge address = the /28's gateway). */
  const capsOf = (l: EnsureWorkspaceRequest['limits']) => ({
    ...(l.netDownMbit !== undefined ? { netDownMbit: l.netDownMbit } : {}),
    ...(l.netUpMbit !== undefined ? { netUpMbit: l.netUpMbit } : {}),
  });
  /**
   * Install the caps on the new bridge, before the container starts (it never runs uncapped); a start without caps
   * clears an IFB an earlier start may have left. Throws `failed` when they cannot be installed.
   */
  async function applyCaps(seq: number, subnet: string, l: EnsureWorkspaceRequest['limits']): Promise<void> {
    if (l.netDownMbit === undefined && l.netUpMbit === undefined) {
      await o.shaper?.remove(seq).catch(() => undefined);
      return;
    }
    if (!o.shaper) throw new WsdError('failed', 'this wsd cannot apply network limits (no shaper); the workspace was not started');
    const net = parseCidr(subnet);
    if (!net) throw new WsdError('failed', `workspace ${seq} has no usable subnet for its network limits`);
    const target: ShapingTarget = {
      seq,
      bridge: workspaceBridgeName(seq),
      ifb: workspaceIfbName(seq),
      hostAddress: formatIpv4(net.base + 1),
      ...(l.netDownMbit !== undefined ? { downMbit: l.netDownMbit } : {}),
      ...(l.netUpMbit !== undefined ? { upMbit: l.netUpMbit } : {}),
    };
    const problems = await o.shaper.install(target).catch((e: unknown) => [(e as Error).message]);
    if (problems.length > 0) throw new WsdError('failed', `the workspace's network limits could not be installed: ${problems.join('; ')}`);
  }

  async function startSeq(r: EnsureWorkspaceRequest): Promise<WsdEndpoint> {
    const seq = r.seq;
    const name = workspaceContainerName(seq);
    const net = workspaceNetworkName(seq);
    const existing = await docker.inspectContainer(name);
    if (existing?.State?.Running) {
      const labels = labelsOf(existing);
      const key = await readKey(seq);
      if (labels[LABEL_WORKSPACE] === String(r.user) && labels[LABEL_VERSION] === r.version && key) {
        return { ...endpointOf(existing, seq, key, await networkSubnet(seq)), volume: {} };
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
    // what the gateway audits (volume-created / volume-grown); a failed check is the cloud-volume-check-failed refusal
    const volume = { ...(vol.created ? { created: true } : {}), ...(vol.grown ? { grownToGb: r.limits.quotaBytes / GIB } : {}) };
    try {
      const used = (await docker.listNetworks()).flatMap((n) => (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? '')).filter(Boolean);
      const subnet = allocateSubnet(config.docker.subnetPool, used, seq);
      if (!subnet) throw new WsdError('busy', 'docker.subnet_pool has no free /28');
      await docker.createNetwork(workspaceNetworkSpec({ seq, user: r.user, subnet, extraLabels: o.extraLabels, ...capsOf(r.limits) }));
      await applyCaps(seq, subnet, r.limits);
      const key = newWorkspaceKey(o.random);
      await writeRunFolder(seq, uid, r.login, key);
      const spec = workspaceContainerSpec({
        seq,
        user: r.user,
        login: r.login,
        name: r.name,
        // auth: password — a password user's user.email host (spec §13.4): the .gitconfig is there at the first start
        publicHost: supervisorPublicHost(config),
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
      return { ...ep, volume };
    } catch (e) {
      await docker.stopContainer(name, 10).catch(() => undefined);
      await docker.removeContainer(name).catch(() => undefined);
      await docker.removeNetwork(net).catch(() => undefined);
      await o.shaper?.remove(seq).catch(() => undefined);
      await volumes.stop(seq).catch((err) => log(`wsd: cleaning up workspace ${seq}: ${(err as Error).message}`));
      if (e instanceof DockerError) throw new WsdError('failed', e.message);
      throw e;
    }
  }

  async function requireSeq(user: number): Promise<number> {
    const seq = await seqOf(user);
    if (seq === null) throw new WsdError(stateDamage ? 'failed' : 'not-found', stateDamage ? `${stateDamage}; an operator must restore it first` : `user ${user} has no workspace`);
    return seq;
  }

  const UNDER_MAINTENANCE = 'your workspace is under maintenance — try again in a few minutes';
  const STOPPING = 'wsd is stopping; run it again once wsd is back (systemctl status halugraph-wsd)';

  /**
   * A host-only volume verb: the number is marked "under maintenance" at once (ensure_workspace for it answers
   * `maintenance` instead of queueing behind it for an e2fsck's hours), then the work runs holding the user's lock.
   * Once wsd is stopping no maintenance begins: a new one is refused, and one that still waits for the lock is
   * called off when it gets it — before it touches anything.
   */
  async function maintain<T>(user: number, verb: MaintenanceRow['verb'], fn: (seq: number) => Promise<T>): Promise<T> {
    const seq = await requireSeq(user);
    // no await between these checks and the set: shutdown() sees every maintenance that may still run
    if (stopping) throw new WsdError('busy', STOPPING);
    if (maintenance.has(seq)) throw new WsdError('maintenance', `workspace ${seq} is under maintenance already`);
    const row: MaintenanceRow = { seq, verb, since: new Date(o.clock.now()).toISOString(), running: false };
    maintenance.set(seq, row);
    try {
      return await volumes.locked(seq, () => {
        if (stopping) throw new WsdError('busy', STOPPING);
        row.running = true;
        notifyMaintenance();
        return fn(seq);
      });
    } finally {
      maintenance.delete(seq);
      notifyMaintenance();
    }
  }

  const describeMaintenance = (r: MaintenanceRow) => `${r.verb} of workspace ${r.seq} (since ${r.since})`;

  /** The operator's bound of one maintenance command (none: the volume manager's long default). */
  const hoursOption = (hours: number | undefined): MaintenanceOptions => (hours !== undefined ? { timeoutMs: hours * 3600_000 } : {});

  /** Under the lock: refuse a running workspace, or stop it first (`stop`). */
  async function requireStopped(seq: number, user: number, stop: boolean): Promise<void> {
    const c = await docker.inspectContainer(workspaceContainerName(seq));
    const inUse = c?.State?.Running === true || (await volumes.isMounted(seq)) || (await volumes.attached(seq)).length > 0;
    if (!inUse) return;
    if (!stop) throw new WsdError('busy', `the workspace (number ${seq}) is running; stop it first (halugraph-cloud workspaces stop <login>), or pass --stop`);
    await stopSeq(seq, user, 'maintenance');
  }

  /** stop_workspace for a user wsd has no binding of (the state was lost or is damaged): by the containers' labels. */
  async function stopByLabel(user: number, reason: string): Promise<void> {
    for (const c of await docker.listContainers(`${LABEL_WORKSPACE}=${user}`, true)) {
      const l = c.Labels ?? {};
      const seq = Number(l[LABEL_SEQ]);
      if (l[LABEL_TEST] !== undefined || !isValidSeq(seq) || !c.Names?.includes(`/${workspaceContainerName(seq)}`)) continue;
      await volumes.locked(seq, () => stopSeq(seq, user, reason)).catch(mapVolumeError);
    }
  }

  const core: WsdCore = {
    async ping() {
      return { version: config.version, maintenance: [...maintenance.values()].map((r) => ({ ...r })).sort((a, b) => a.seq - b.seq) };
    },

    async shutdown() {
      stopping = true;
      let said = '';
      for (;;) {
        const running = [...maintenance.values()].filter((r) => r.running);
        if (running.length === 0) {
          if (said) log('wsd: stopping: the maintenance is done');
          return;
        }
        const now = running.map(describeMaintenance).join(', ');
        if (now !== said) {
          // systemd's TimeoutStopSec (6 h) bounds a unit stop; a reboot / poweroff is forced after 30 min (the operator's call)
          log(`wsd: stopping: waiting for ${now} to finish (a resize2fs cut short would corrupt the volume); new requests are refused`);
          said = now;
        }
        await new Promise<void>((resolve) => {
          const done = () => {
            maintenanceChanged.delete(done);
            resolve();
          };
          maintenanceChanged.add(done);
        });
      }
    },

    async ensureWorkspace(r) {
      if (!LOGIN_RE.test(r.login)) throw new WsdError('bad-request', 'invalid login');
      if (!VERSION_RE.test(r.version)) throw new WsdError('bad-request', 'invalid version');
      checkLimits(r);
      await bind(r.user, r.seq);
      await ensureFirewall();
      // checked right before the lock is queued (no await in between): never wait behind maintenance
      if (maintenance.has(r.seq)) throw new WsdError('maintenance', UNDER_MAINTENANCE);
      return volumes.locked(r.seq, async () => {
        if (maintenance.has(r.seq)) throw new WsdError('maintenance', UNDER_MAINTENANCE);
        return startSeq(r);
      });
    },

    async stopWorkspace(user, reason) {
      const seq = await seqOf(user);
      if (seq === null) return stopByLabel(user, reason);
      // under maintenance nothing runs (it needs the workspace stopped): answer at once instead of waiting for it
      if (maintenance.has(seq) && !(await docker.inspectContainer(workspaceContainerName(seq))) && !(await volumes.isMounted(seq))) return;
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
          const s = await loadState();
          const bound = s.users[String(user)]?.seq;
          if (bound !== seq) {
            // not a binding wsd made — unless its state is damaged: then a consistent label counts, so revocation
            // and idle stop still see the workspace
            const taken = Object.values(s.users).some((b) => b.seq === seq);
            if (!stateDamage || bound !== undefined || taken || c.Labels?.[LABEL_TEST] !== undefined) return;
          }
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
      if (gb * GIB > config.limitsMax.quotaGb * GIB) throw new WsdError('bad-request', `${gb} GB is above limits_max.quota_gb`);
      const seq = await maintain(user, 'grow', async (n) => {
        await volumes.grow(n, gb * GIB).catch(mapVolumeError);
        return n;
      });
      log(JSON.stringify({ event: 'volume-grown', seq, user, gb }));
    },

    async volumeCheck(user, repair, stop = false, hours) {
      return maintain(user, 'volume_check', async (seq) => {
        await requireStopped(seq, user, stop);
        const r = await volumes.checkOffline(seq, repair, hoursOption(hours)).catch(mapVolumeError);
        log(JSON.stringify({ event: repair ? 'volume-repair' : 'volume-check', seq, user, outcome: r.outcome }));
        return { seq, outcome: r.outcome, output: clipOutput(r.output) };
      });
    },

    async volumeShrink(user, gb, stop = false, hours) {
      return maintain(user, 'volume_shrink', async (seq) => {
        await requireStopped(seq, user, stop);
        await volumes.shrink(seq, gb * GIB, hoursOption(hours)).catch(mapVolumeError);
        log(JSON.stringify({ event: 'volume-shrunk', seq, user, gb }));
        return { seq };
      });
    },

    async sweepJobs() {
      let n = 0;
      for (const c of await docker.listContainers(LABEL_JOB, true)) {
        const l = c.Labels ?? {};
        if (l[LABEL_TEST] !== undefined) continue;
        // a job of an earlier wsd cannot be resumed: its result would reach nobody and nothing would be audited
        await docker.killContainer(c.Id).catch(() => undefined);
        await docker.removeContainer(c.Id).catch((e) => log(`wsd: could not remove the job ${c.Id}: ${(e as Error).message}`));
        n++;
        const user = Number(l[LABEL_JOB]);
        log(JSON.stringify({ event: 'job-interrupted', user: isId(user) ? user : null, container: (c.Names?.[0] ?? c.Id).replace(/^\//, ''), note: 'left by an earlier wsd; its installation token expires within the hour' }));
      }
      return n;
    },

    async job(r: JobRequest, input: Readable | null, signal?: AbortSignal): Promise<{ outcome: JobOutcome; bundle?: Readable }> {
      if (!o.jobs) throw new WsdError('not-configured', 'wsd has no GitHub App key (github-app-key credential)');
      await bind(r.user, r.seq);
      // jobs run on an hlg bridge too: the same firewall, the same refusal while it is incomplete
      await ensureFirewall();
      try {
        return await o.jobs.run(r, input, signal);
      } catch (e) {
        if (e instanceof JobRequestError) throw new WsdError('bad-request', e.message);
        throw e;
      }
    },

    async firewallCheck() {
      const missing = await fwLock('fw', () => firewall.check());
      return { ok: missing.length === 0, missing, ...(o.blockedHosts ? { blockedHosts: o.blockedHosts.report() } : {}) };
    },

    async retire(user) {
      return maintain(user, 'retire', async (seq) => {
        await stopSeq(seq, user, 'retired');
        return volumes.retire(seq).catch(mapVolumeError);
      });
    },

    async firewallTick() {
      // Drift (a jump pushed down by Docker, fail2ban or ufw; a chain with a missing or extra rule) is repaired
      // behind the guard without stopping anything; only a rule that cannot be (re)installed stops every workspace.
      // a check or an install that throws fails closed: counted as missing, never just a line in the loop's log
      // the blocked names first (never throws): a moved address is then drift in HLG-HOSTS, repaired below
      await o.blockedHosts?.refresh().catch((e: unknown) => log(`wsd: the blocked hosts could not be looked up: ${(e as Error).message}`));
      const missing = await fwLock('fw', () => firewall.check()).catch((e: unknown) => [`the firewall could not be checked: ${(e as Error).message}`]);
      if (missing.length === 0) return [];
      const still = await installFirewall();
      if (still.length === 0) {
        log(`wsd: firewall drift repaired: ${missing.join('; ')}`);
        if (refusing) log('wsd: the firewall is complete again; workspace starts are allowed');
        refusing = false;
        return missing;
      }
      refusing = true;
      log(`wsd: cloud-firewall-missing: ${still.join('; ')} — stopping every workspace`);
      await stopEverything('firewall');
      return missing;
    },

    async shapingTick() {
      const shaper = o.shaper;
      if (!shaper) return [];
      const found: string[] = [];
      const capped = (t: ShapingTarget) => t.downMbit !== undefined || t.upMbit !== undefined;
      const problemsOf = (t: ShapingTarget) => shaper.check(t).catch((e: unknown) => [`${t.bridge}: the check failed: ${(e as Error).message}`]);
      for (const n of await docker.listNetworks(LABEL_WORKSPACE)) {
        const first = shapingTargetOf(n);
        if (!first || !capped(first.target)) continue;
        const problems = await problemsOf(first.target);
        if (problems.length === 0) continue;
        found.push(...problems);
        const seq = first.target.seq;
        await volumes
          .locked(seq, async () => {
            // under the user's lock (a start or stop may have changed the network meanwhile): what is there now
            const now = await docker.inspectNetwork(workspaceNetworkName(seq));
            const cur = now ? shapingTargetOf(now) : null;
            if (!cur || !capped(cur.target) || (await problemsOf(cur.target)).length === 0) return;
            const reinstall = () => shaper.install(cur.target).catch((e: unknown) => [(e as Error).message]);
            let still = await reinstall();
            // one failure may pass (tc's timeout under load, EBUSY): tried once more at once before the workspace stops
            if (still.length > 0) {
              log(`wsd: network limits of workspace ${seq}: the reinstall failed (${still.join('; ')}); trying once more`);
              still = await reinstall();
            }
            if (still.length === 0) return log(`wsd: network limits of workspace ${seq} repaired: ${problems.join('; ')}`);
            log(`wsd: cloud-net-limits-missing: workspace ${seq}: ${still.join('; ')} — stopping it (a workspace never runs without its network limits)`);
            await stopSeq(seq, cur.user, 'net-limits');
          })
          .catch((e: unknown) => log(`wsd: the network limits of workspace ${seq}: ${(e as Error).message}`));
      }
      return found;
    },

    startFirewallLoop(intervalMs = 60_000) {
      let busy = false;
      const t = setInterval(() => {
        if (busy) return;
        busy = true;
        core
          .firewallTick()
          .catch((e) => log(`wsd: firewall check failed: ${(e as Error).message}`))
          .then(() => core.shapingTick())
          .catch((e) => log(`wsd: network limits check failed: ${(e as Error).message}`))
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
