/**
 * wsd's verbs (spec §13.1) composed from the Docker client, the volume manager, the firewall, the run folders
 * and the job runner. `createWsdCore` returns a `WsdApi` (plus the host-only verbs), so the socket server exposes
 * exactly this object and tests drive it directly against the fake Docker Engine and a recording command runner.
 *
 *   ensure_workspace  firewall (install + check, tried again for a moment, else stop everything and refuse) → per-user lock → reuse a
 *                     running container of the same version (its caps checked first: drift reinstalled, else it is
 *                     started again), else: clean leftovers, start the volume (create / grow, e2fsck -p, losetup,
 *                     mount), the network (own /28), the run folder (passwd, group, a new key), the container (an
 *                     absolute command); → the supervisor's address and key, and what happened to the volume
 *                     (`volume: {created?, grownToGb?}`, for the gateway's audit)
 *                     With bandwidth caps (`limits.netDownMbit` / `netUpMbit`, spec §13.4 Network speed) the network is
 *                     labelled with them; the shaper installs the downlink on `hlg<n>` before the container is created
 *                     and the uplink on the container's `eth0` (inside its network namespace, after the netns proof)
 *                     before the answer; a start whose caps cannot be installed fails and is cleaned up, its key first.
 *                     An uplink cap with `docker.runtime: runsc` is refused (`bad-request`) before anything is created.
 *   status            the running workspaces it started — never a start under way, nor a capped workspace whose caps
 *                     this wsd has not seen in place (the first caps round begins at wsd's start; `status` joins it for
 *                     at most `firstRoundWaitMs`, 10 s)
 *   stop_workspace    stop (SIGTERM, 10 s, SIGKILL) and remove the container and its network, measure, unmount
 *   host-only (admin.sock): grow, retire, volume_check, volume_shrink — "maintenance": they hold the user's lock,
 *                     and while one runs ensure_workspace for that number answers `maintenance` ("under
 *                     maintenance"); ping lists them (`maintenance` rows: release.sh asks before a restart)
 *   shutdown          (SIGTERM) new maintenance and new starts are refused (`busy`), one still queued behind the lock
 *                     is called off, and the promise ends only when the running maintenance has — resize2fs must never
 *                     be cut short — and the starts in flight and the caps round have (at most `drainMs`, 300 s: a
 *                     start cut short could leave a workspace without its uplink limit), and the firewall round or
 *                     repair under way (a stop it decided on is carried out); then no round of either begins
 *
 * An incomplete firewall (`repairFirewall`, spec §13.4): `install()` is tried again up to `FIREWALL_TRIES` times,
 * `FIREWALL_TRY_GAP_MS` apart (the first at once), and all of it within `FIREWALL_REPAIR_MS` — a try that hangs is not
 * waited for longer. One repair at a time: whoever found the firewall incomplete meanwhile (a start, a job, the 60 s
 * round) joins it. From its first moment `refusing` is set: a new start or job is refused at once, and a start already
 * past its own check waits right before its container would run. Only when the tries are used up does every workspace stop.
 *
 * The run folder (`<runDir>/ws/<n>`, root 0755, mounted read-only at `/run/halugraph`): `passwd`, `group` (0644), a new
 * `workspace.key` (0640 root:<workspace gid>) at every start, and *(halugraph AI, spec §13.17 Host layout)* `ai/`, where
 * `halugraph-ai.service` binds this workspace's socket: **halugraph-ai:<workspace gid> 0710** — the broker (the owner)
 * binds there, the container's user (the workspace's gid, the one `workspace.key` has) only passes through, and every
 * other host account (the gateway's user, Apache's) gets nothing. The uid of user `halugraph-ai` is read from the user
 * database at every start (a user added while wsd runs counts at the next start); while that user does not exist there
 * is NO `ai/` folder (said once per wsd start; the forwarder answers its retried `unreachable`), and one left from an
 * earlier start is closed (root:root 0700), never removed. wsd only ever `lstat`s `ai` itself: anything there that is
 * not a folder (a link, a file, a socket) is removed, never followed; the folder is opened `O_DIRECTORY | O_NOFOLLOW`
 * for its owner and mode; nothing inside it — the broker's own — is ever listed, read, followed or removed by any verb
 * at all: a stop removes only `ws/<n>/workspace.key` and leaves `ai/`; no verb removes a run folder. `ws/<n>` stays
 * root 0755, so the broker cannot replace its `ai/`. A folder that cannot be prepared leaves halugraph AI out of that
 * workspace (closed, logged), never the start. `ws/` itself is 0711: others may traverse it, list nothing.
 *
 * wsd remembers which user owns which workspace number (`<store>/wsd-state.json`, root 0600): a user keeps
 * one number and a number belongs to one user, whatever a caller sends. The file fails closed: a damaged one
 * stops every new binding (stop and status still work, by the containers' labels); a missing one is rebuilt from
 * the workspace containers and networks, and an image whose owner is not on record is never handed to anyone.
 * Limits are capped by `limits_max`; when cloud.yaml sets `limits.net_*_mbit`, a start without that cap is refused
 * (never started uncapped). wsd never connects to a workspace and never runs `docker exec`.
 *
 * The 60 s loop: `firewallTick` (the names of `firewall.extra_blocked_hosts` looked up first, so a moved address is
 * repaired as drift in `HLG-HOSTS`), then `shapingTick` — the caps round, also begun once at wsd's start before its
 * sockets open, never two at once: every capped workspace network whose start is not under way is checked (its bridge,
 * and while its container runs the container's `eth0` — the container inspected every round: a SandboxKey is never
 * cached), what drifted is reinstalled under the user's lock, and the workspace is stopped when that fails twice
 * (`cloud-net-limits-missing`; a failed netns proof counts as a missing cap, a Docker error as nothing).
 */
import fs from 'node:fs';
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
import { shapingTargetOf, uplinkNetnsOf, type Shaper, type ShapingTarget } from './shaping';
import { GIB, isValidSeq, VolumeError, workspaceUid, type MaintenanceOptions, type VolumeManager } from './volumes';

/** How often an incomplete firewall is installed again before every workspace is stopped (spec §13.4). */
export const FIREWALL_TRIES = 3;
/** The pause between two of these tries (the first comes at once). */
export const FIREWALL_TRY_GAP_MS = 1_000;
/** The bound of all tries together: then every workspace is stopped, also while a try still hangs (the xtables lock). */
export const FIREWALL_REPAIR_MS = 5_000;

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
   * wsd stops (SIGTERM): refuse new maintenance and new starts (`busy`), call off what still waits for its lock, and
   * resolve once no maintenance runs, and no start, caps round nor firewall round or repair is under way (those waited
   * for at most `drainMs`; logged: what it waits for); from then on no round begins. Everything else keeps working meanwhile.
   */
  shutdown(): Promise<void>;
  /** At wsd's start: kill and remove job containers an earlier wsd left (they cannot be resumed) → how many. */
  sweepJobs(): Promise<number>;
  /**
   * One firewall round: check; repair what drifted (reinstall, tried again for at most `FIREWALL_REPAIR_MS` with starts
   * refused); only when that fails, stop every workspace and keep refusing starts. → what the check found.
   */
  firewallTick(): Promise<string[]>;
  /**
   * One round of the bandwidth caps (spec §13.4 Network speed): every workspace network wsd labelled with caps (not one
   * whose start is under way) is checked against them — its bridge, and while its container runs the container's
   * `eth0` after the netns proof (inspected afresh); drift is reinstalled (under the user's lock, nothing stops; a failed
   * reinstall is tried once more at once); a workspace whose caps cannot be reinstalled is stopped
   * (`cloud-net-limits-missing` in the journal; it never runs without them). Not re-entrant: a caller while a round
   * runs gets that round's promise. → what the checks found.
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
  /**
   * tc on the workspace bridges and inside the workspace containers' network namespaces (shaping.ts). Without it a
   * start that asks for caps is refused (never started uncapped), and a capped workspace is never listed.
   */
  shaper?: Shaper;
  /** How long `status` waits for the first caps round before it leaves out a capped workspace not yet seen (default 10 s). */
  firstRoundWaitMs?: number;
  /** How long `shutdown` waits for the starts in flight and the caps round (default 300 s); running maintenance has no bound. */
  drainMs?: number;
  /** The pause between two tries at an incomplete firewall, and the bound of all (defaults `FIREWALL_TRY_GAP_MS`, `FIREWALL_REPAIR_MS`). */
  firewallTryGapMs?: number;
  firewallRepairMs?: number;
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
  /** *(halugraph AI)* The user database the uid of `halugraph-ai` is read from, at every start (default `/etc/passwd`). */
  passwdDatabase?: string;
  /**
   * *(halugraph AI)* How a run folder's `ai/` gets halugraph-ai:<workspace gid> (or root:root when closed) — default:
   * `fchown` when running as root, else nothing (tests cannot chown to another user, and record the call here).
   */
  chownAiDir?: (dir: fsp.FileHandle, uid: number, gid: number) => Promise<void>;
}

/** *(halugraph AI, spec §13.17)* The user of `halugraph-ai.service`: it owns a run folder's `ai/` and binds there. */
export const AI_USER = 'halugraph-ai';
/** *(halugraph AI)* The run folder's folder for the broker's socket (`/run/halugraph/ai/` in the container). */
export const AI_RUN_DIR = 'ai';
/** *(halugraph AI)* `ai/`'s mode: the owner (the broker) binds, the group (the workspace's gid) passes through. */
export const AI_DIR_MODE = 0o710;

/** The gid of `name` in an /etc/group text (a whole number below 2^32 − 1), or null. */
export function groupId(etcGroup: string, name: string): number | null {
  for (const line of etcGroup.split('\n')) {
    const [n, , gid] = line.split(':');
    if (n !== name || !/^\d{1,10}$/.test(gid ?? '')) continue;
    const id = Number(gid);
    if (id <= 4_294_967_294) return id;
  }
  return null;
}

/**
 * *(halugraph AI)* The uid of `name` in an /etc/passwd text — the first line of that name, as `getpwnam` reads the file:
 * seven fields, a whole uid above 0 and below 2^32 − 1 — or null (no such user, a malformed line, root).
 */
export function passwdUserId(etcPasswd: string, name: string): number | null {
  for (const line of etcPasswd.split('\n')) {
    const f = line.split(':');
    if (f[0] !== name) continue;
    if (f.length !== 7 || !/^\d{1,10}$/.test(f[2])) return null;
    const id = Number(f[2]);
    return id > 0 && id <= 4_294_967_294 ? id : null;
  }
  return null;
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
  const passwdDb = o.passwdDatabase ?? '/etc/passwd';
  const chownAiDir = o.chownAiDir ?? (process.getuid?.() === 0 ? (fh: fsp.FileHandle, uid: number, gid: number) => fh.chown(uid, gid) : null);
  /** (halugraph AI) what was said about the user database (once per message and wsd start). */
  const saidUser = new Set<string>();
  const fwLock = keyedMutex<'fw'>();
  const stateLock = keyedMutex<'state'>();
  let refusing = false;
  /**
   * The firewall repair under way: `tries` ends with the tries (what is still missing; never rejects), `done` when the
   * stop of every workspace that follows a failure has ended too. Null again as soon as the tries have ended.
   */
  let repair: { tries: Promise<string[]>; done: Promise<string[]> } | null = null;
  /** Firewall rounds and the checks of starts and jobs under way (the shutdown waits for them). */
  let firewallWork = 0;
  let state: WsdState | null = null;
  /** Why wsd-state.json cannot be trusted (damaged, unreadable): no new binding until an operator fixes it. */
  let stateDamage: string | null = null;
  let loading: Promise<WsdState> | null = null;
  /** Workspace numbers under maintenance (grow, retire, volume_check, volume_shrink): starts answer `maintenance`. */
  const maintenance = new Map<number, MaintenanceRow>();
  /** SIGTERM came: no new maintenance and no new start; `shutdown()` waits for the running ones. */
  let stopping = false;
  /** Called whenever a maintenance starts running or ends, a start ends, a caps round ends (the shutdown waits on it). */
  const changedWaiters = new Set<() => void>();
  const changed = () => {
    for (const f of [...changedWaiters]) f();
  };
  /** ensure_workspace calls under way (G9: the shutdown waits for them). */
  let startsInFlight = 0;
  /**
   * Workspace numbers whose start is under way, counted (two ensures of one number): set before the user's lock is
   * queued, so it covers the wait for the lock and the reuse check too. `status` never lists them; the caps round skips them.
   */
  const starting = new Map<number, number>();
  const markStarting = (seq: number) => void starting.set(seq, (starting.get(seq) ?? 0) + 1);
  const unmarkStarting = (seq: number) => {
    const n = (starting.get(seq) ?? 1) - 1;
    if (n > 0) starting.set(seq, n);
    else starting.delete(seq);
  };
  /**
   * The capped workspaces whose caps this wsd process has seen in place since their container started (G4): `status`
   * lists a capped workspace only when it is here.
   */
  const capsInPlace = new Set<number>();
  /** The caps round under way (one at a time), the first one this wsd ran, and whether rounds are over (shutdown). */
  let round: Promise<string[]> | null = null;
  let firstRound: Promise<string[]> | null = null;
  let roundsClosed = false;
  /** The capped workspaces `status` left out and said so (once each, until listed again). */
  const toldNotListed = new Set<number>();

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
    const ws = path.join(o.runDir, 'ws');
    await fsp.mkdir(ws, { recursive: true, mode: 0o711 });
    // (halugraph AI) others traverse ws/ to a workspace's ai/ (the broker's user); they list nothing — also when an
    // older wsd made it 0700 (UMask=0077)
    await fsp.chmod(ws, 0o711);
    const dir = runFolder(seq);
    await fsp.mkdir(dir, { recursive: true, mode: 0o755 });
    await fsp.chmod(dir, 0o755);
    await writeFileAtomic(path.join(dir, 'passwd'), passwdFile(uid, login), 0o644);
    await writeFileAtomic(path.join(dir, 'group'), groupFile(uid, login), 0o644);
    await writeFileAtomic(path.join(dir, 'workspace.key'), key + '\n', 0o640, chownKey ? uid : undefined);
    // (halugraph AI) ai/ gets the gid workspace.key has: the container's user passes through it to its socket
    await writeAiFolder(seq, uid);
  }
  /** (halugraph AI) Say `why` once per wsd start. */
  function sayOnce(why: string): void {
    if (saidUser.has(why)) return;
    saidUser.add(why);
    log(why);
  }
  /** (halugraph AI) The uid of user `halugraph-ai` now (null: none — or a database that cannot be read; said once). */
  async function aiUserId(): Promise<number | null> {
    let text: string;
    try {
      text = await fsp.readFile(passwdDb, 'utf8');
    } catch (e) {
      sayOnce(`wsd: the user database ${passwdDb} cannot be read (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}): workspaces start without halugraph AI (no ai/ folder in their run folders) until it can`);
      return null;
    }
    const uid = passwdUserId(text, AI_USER);
    if (uid === null) sayOnce(`wsd: no user ${AI_USER} in ${passwdDb}: workspaces start without halugraph AI (no ai/ folder in their run folders) until it exists`);
    return uid;
  }
  /**
   * (halugraph AI, spec §13.17 Host layout) `ws/<n>/ai/`: lstat only — not a folder (a link, a file, a socket) →
   * removed, never followed. With user `halugraph-ai`: made closed (0700); opened `O_DIRECTORY | O_NOFOLLOW`; `fchmod
   * 0700`, `fchown halugraph-ai:<gid>` (the workspace's gid), `fchmod 0710`. Without it: none is made, and one left
   * from an earlier start is closed (root:root 0700). Nothing inside it is touched. A failure leaves it closed (or as
   * it was) and is logged; the start goes on.
   */
  async function writeAiFolder(seq: number, gid: number): Promise<void> {
    const ai = path.join(runFolder(seq), AI_RUN_DIR);
    const owner = await aiUserId();
    try {
      const st = await fsp.lstat(ai).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return null;
        throw e;
      });
      if (st && !st.isDirectory()) await fsp.unlink(ai);
      if (owner === null && !st?.isDirectory()) return;
      if (owner !== null) {
        await fsp.mkdir(ai, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
          if (e.code !== 'EEXIST') throw e;
        });
      }
      const fh = await fsp.open(ai, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      try {
        await fh.chmod(0o700);
        if (owner === null) {
          // no broker can run: closed to everyone but root
          await chownAiDir?.(fh, 0, 0);
          return;
        }
        await chownAiDir?.(fh, owner, gid);
        await fh.chmod(AI_DIR_MODE);
      } finally {
        await fh.close();
      }
    } catch (e) {
      log(`wsd: workspace ${seq}: its ai/ folder could not be prepared (${(e as Error).message}): no halugraph AI in it until its next start`);
    }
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
    if (missing.length) {
      throw new WsdError('bad-request', `a start without the network limits cloud.yaml sets: ${missing.join(', ')} (restart halugraph-wsd and halugraph-gateway after changing limits.net_*_mbit: each reads cloud.yaml at its start)`);
    }
  }

  /** install() as a list of what is still missing: a throw (the host's addresses unlisted …) is "could not reinstall". */
  const installFirewall = (): Promise<string[]> => fwLock('fw', () => firewall.install()).catch((e: unknown) => [`the firewall could not be installed: ${(e as Error).message}`]);

  function firewallComplete(): void {
    if (refusing) log('wsd: the firewall is complete again; workspace starts are allowed');
    refusing = false;
  }

  /** The tries of `repairFirewall` → what the last one still missed (empty = complete). Never rejects. */
  async function tryFirewall(found: string[]): Promise<string[]> {
    const boundMs = o.firewallRepairMs ?? FIREWALL_REPAIR_MS;
    let missing = found;
    let over = false;
    let boundTimer: NodeJS.Timeout | undefined;
    const bound = new Promise<null>((resolve) => {
      boundTimer = setTimeout(() => {
        over = true;
        resolve(null);
      }, boundMs);
    });
    try {
      for (let n = 1; n <= FIREWALL_TRIES; n++) {
        if (n > 1) {
          let gap: NodeJS.Timeout | undefined;
          await Promise.race([new Promise<void>((resolve) => (gap = setTimeout(resolve, o.firewallTryGapMs ?? FIREWALL_TRY_GAP_MS))), bound]);
          clearTimeout(gap);
        }
        // a try that hangs is left to end by itself (under the firewall's lock); its result counts no more
        const still = over ? null : await Promise.race([installFirewall(), bound]);
        if (still === null) return [...missing, `not repaired within ${boundMs / 1000} s`];
        if (still.length === 0) return [];
        missing = still;
        log(`wsd: the firewall is still incomplete after try ${n} of ${FIREWALL_TRIES}: ${missing.join('; ')}`);
      }
      return missing;
    } finally {
      clearTimeout(boundTimer);
    }
  }

  /**
   * An install left the firewall incomplete: refuse starts from now on, try again for a moment (Docker may just have
   * made a network), and only then stop every workspace. Joins the repair under way. → what is still missing, once
   * every workspace is stopped (empty = complete, nothing was stopped).
   */
  function repairFirewall(missing: string[]): Promise<string[]> {
    if (repair) return repair.done;
    refusing = true;
    log(`wsd: the firewall is incomplete: ${missing.join('; ')} — workspace starts are refused while it is tried again`);
    const tries = tryFirewall(missing).then((still) => {
      // in one step: whoever waits for the tries sees the outcome, never a repair that is over
      repair = null;
      if (still.length === 0) firewallComplete();
      return still;
    });
    const done = tries.then(async (still) => {
      if (still.length > 0) {
        log(`wsd: cloud-firewall-missing: ${still.join('; ')} — stopping every workspace`);
        await stopEverything('firewall');
      }
      return still;
    });
    repair = { tries, done };
    return done;
  }

  /** Counted for the shutdown: a wsd that goes must not leave a repair, or the stop after it, half done. */
  async function firewallBusy<T>(fn: () => Promise<T>): Promise<T> {
    firewallWork++;
    try {
      return await fn();
    } finally {
      firewallWork--;
      changed();
    }
  }

  const ensureFirewall = (): Promise<void> =>
    firewallBusy(async () => {
      if (repair) throw new WsdError('cloud-firewall-missing', 'the workspace firewall is being repaired; try again in a moment');
      const found = await installFirewall();
      // a repair that began meanwhile decides, whatever this install saw
      if (found.length === 0 && !repair) return firewallComplete();
      const still = await repairFirewall(found);
      if (still.length > 0) throw new WsdError('cloud-firewall-missing', `the workspace firewall is incomplete (${still.length} rule(s) missing); every workspace was stopped`);
    });

  /**
   * Right before a created container would run: the firewall may have been found incomplete since this start's own check.
   * Waits for the tries (not for the stop, which needs this start's lock). Called once the container exists: a firewall
   * found incomplete after this look stops it too, because `stopEverything` lists it and waits for this start's lock.
   */
  async function firewallAllowsStart(): Promise<void> {
    while (repair) await repair.tries;
    if (refusing) throw new WsdError('cloud-firewall-missing', 'the workspace firewall became incomplete during the start; the workspace was not started');
  }

  /** Stop + remove container and network, measure, unmount, drop the key. Idempotent. Caller holds the lock. */
  async function stopSeq(seq: number, user: number | null, reason: string): Promise<void> {
    const name = workspaceContainerName(seq);
    await docker.stopContainer(name, 10);
    await docker.removeContainer(name);
    await docker.removeNetwork(workspaceNetworkName(seq)).catch((e) => log(`wsd: removing ${workspaceNetworkName(seq)}: ${(e as Error).message}`));
    // no shaper call: the downlink's tree went with the bridge, the uplink's with the container's namespace
    capsInPlace.delete(seq);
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
      if (e.code === 'volume-missing') throw new WsdError('not-found', e.message);
      throw new WsdError('failed', e.message);
    }
    throw e;
  };

  /** The caps of a start, as the network's labels. */
  const capsOf = (l: EnsureWorkspaceRequest['limits']) => ({
    ...(l.netDownMbit !== undefined ? { netDownMbit: l.netDownMbit } : {}),
    ...(l.netUpMbit !== undefined ? { netUpMbit: l.netUpMbit } : {}),
  });
  const capped = (t: ShapingTarget) => t.downMbit !== undefined || t.upMbit !== undefined;
  /**
   * The shaper's target of a start (bridge address = the /28's gateway), or null when the start has no cap. Throws
   * `failed` when caps are asked for and this wsd has no shaper (never started uncapped).
   */
  function capsTarget(seq: number, subnet: string, l: EnsureWorkspaceRequest['limits']): ShapingTarget | null {
    if (l.netDownMbit === undefined && l.netUpMbit === undefined) return null;
    if (!o.shaper) throw new WsdError('failed', 'this wsd cannot apply network limits (no shaper); the workspace was not started');
    const net = parseCidr(subnet);
    if (!net) throw new WsdError('failed', `workspace ${seq} has no usable subnet for its network limits`);
    return {
      seq,
      bridge: workspaceBridgeName(seq),
      hostAddress: formatIpv4(net.base + 1),
      ...(l.netDownMbit !== undefined ? { downMbit: l.netDownMbit } : {}),
      ...(l.netUpMbit !== undefined ? { upMbit: l.netUpMbit } : {}),
    };
  }
  /** A shaper call as a list of problems: a throw (a key or a target the shaper refuses) is one. */
  const problemsOf = (call: () => Promise<string[]>, onThrow: (message: string) => string = (m) => m): Promise<string[]> =>
    Promise.resolve()
      .then(call)
      .catch((e: unknown) => [onThrow((e as Error).message)]);
  /** Install one direction of a start's caps; `failed` (the start fails, cleaned up) when anything is off. */
  async function installOrFail(call: () => Promise<string[]>): Promise<void> {
    const problems = await problemsOf(call);
    if (problems.length > 0) throw new WsdError('failed', `the workspace's network limits could not be installed: ${problems.join('; ')}`);
  }

  /** A capped workspace network wsd made (`shapingTargetOf`). */
  type CapsTarget = NonNullable<ReturnType<typeof shapingTargetOf>>;
  /**
   * What became of the uplink in a check or a reinstall: `none` (no uplink cap), `container` (its container runs: checked
   * or installed, or the netns proof failed — a problem), `not running` (nothing to cap), `not inspected` (Docker
   * could not be asked: no evidence either way).
   */
  type Uplink = 'none' | 'container' | 'not running' | 'not inspected';
  interface CapsOutcome {
    problems: string[];
    uplink: Uplink;
    /** `not inspected`: Docker's error. */
    why?: string;
  }
  /** Outcomes after which the caps count as seen in place (with no problems). */
  const seenInPlace = (u: Uplink) => u === 'none' || u === 'container';
  /**
   * The container of a capped workspace, inspected now — a SandboxKey is never cached (Docker makes a new namespace at
   * every start) —, or why Docker could not be asked (logged).
   */
  async function containerNow(seq: number): Promise<{ c: ContainerInspect | null } | { why: string }> {
    try {
      return { c: await docker.inspectContainer(workspaceContainerName(seq)) };
    } catch (e) {
      const why = (e as Error).message;
      log(`wsd: ${workspaceContainerName(seq)} could not be inspected (${why}); its uplink is checked next round`);
      return { why };
    }
  }
  /**
   * Check a capped workspace's caps (read-only): its bridge, and while its container runs the container's `eth0` after
   * the netns proof. `c`: a running inspect the caller has (the reuse check), else inspected now. A failed proof is a
   * problem, never a skip.
   */
  async function capsProblems(shaper: Shaper, tg: CapsTarget, c?: ContainerInspect): Promise<CapsOutcome> {
    const t = tg.target;
    const checkFailed = (m: string) => `${t.bridge}: the check failed: ${m}`;
    const down = () => problemsOf(() => shaper.checkDown(t), checkFailed);
    if (t.upMbit === undefined) return { problems: await down(), uplink: 'none' };
    let info: ContainerInspect | null | undefined = c;
    if (info === undefined) {
      const now = await containerNow(t.seq);
      if ('why' in now) return { problems: await down(), uplink: 'not inspected', why: now.why };
      info = now.c;
    }
    if (info?.State?.Running !== true) return { problems: await down(), uplink: 'not running' };
    const u = uplinkNetnsOf(info, { seq: t.seq, user: tg.user, subnet: tg.subnet });
    if (!u.ok) return { problems: [...(await down()), u.problem], uplink: 'container' };
    return { problems: await problemsOf(() => shaper.check(t, u.ns), checkFailed), uplink: 'container' };
  }
  /**
   * Reinstall a capped workspace's caps: the bridge's tree, then — while its container runs (`c`, else inspected now,
   * under the user's lock) and only after the netns proof — the uplink's. → what is still off.
   */
  async function reinstall(shaper: Shaper, tg: CapsTarget, c?: ContainerInspect): Promise<CapsOutcome> {
    const t = tg.target;
    const down = await problemsOf(() => shaper.installDown(t));
    if (t.upMbit === undefined) return { problems: down, uplink: 'none' };
    let info: ContainerInspect | null | undefined = c;
    if (info === undefined) {
      const now = await containerNow(t.seq);
      if ('why' in now) return { problems: down, uplink: 'not inspected', why: now.why };
      info = now.c;
    }
    if (info?.State?.Running !== true) return { problems: down, uplink: 'not running' };
    const u = uplinkNetnsOf(info, { seq: t.seq, user: tg.user, subnet: tg.subnet });
    if (!u.ok) return { problems: [...down, u.problem], uplink: 'container' };
    const ns = u.ns;
    return { problems: [...down, ...(await problemsOf(() => shaper.installUp(t, ns)))], uplink: 'container' };
  }

  /**
   * G3: a running workspace of the same user and version is reused only with its caps in place (checked against its
   * network's labels, the uplink in the namespace of the container running now); drift is reinstalled (twice at most).
   * → its endpoint, or null: start it again (the leftover goes first; the fresh start installs or fails closed).
   */
  async function reuseChecked(seq: number, existing: ContainerInspect, key: string): Promise<WsdEndpoint | null> {
    const n = await docker.inspectNetwork(workspaceNetworkName(seq));
    const tg = n ? shapingTargetOf(n) : null;
    let problems: string[] = [];
    if (!tg) problems = [`${workspaceNetworkName(seq)}: not a workspace network wsd made`];
    else if (capped(tg.target)) {
      const shaper = o.shaper;
      if (!shaper) problems = ['this wsd cannot check network limits (no shaper)'];
      else {
        problems = (await capsProblems(shaper, tg, existing)).problems;
        if (problems.length > 0) {
          problems = (await reinstall(shaper, tg, existing)).problems;
          if (problems.length > 0) problems = (await reinstall(shaper, tg, existing)).problems;
        }
      }
    }
    if (problems.length === 0) {
      capsInPlace.add(seq);
      return { ...endpointOf(existing, seq, key, tg?.subnet ?? null), volume: {} };
    }
    log(`wsd: workspace ${seq} runs without its network limits in place (${problems.join('; ')}) — starting it again`);
    return null;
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
        const reused = await reuseChecked(seq, existing, key);
        if (reused) return reused;
      }
    }
    // a fresh start: whatever this wsd saw of the old container's caps no longer counts
    capsInPlace.delete(seq);
    // anything left over (stopped, other version, crash, caps not in place) goes first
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
      const target = capsTarget(seq, subnet, r.limits);
      const shaper = o.shaper;
      // the downlink on the new bridge, before the container exists (spec §13.4 Network speed)
      if (target && shaper) await installOrFail(() => shaper.installDown(target));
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
      await firewallAllowsStart();
      await docker.startContainer(id);
      const info = await docker.inspectContainer(id);
      if (!info?.State?.Running) throw new WsdError('failed', `workspace ${seq} stopped right after it started`);
      const ep = endpointOf(info, seq, key, subnet);
      // the uplink inside the container's own namespace, from this very inspect (the namespace of the container that
      // runs now), proved before anything runs in it — and before the answer: nobody can reach the workspace meanwhile
      if (target?.upMbit !== undefined && shaper) {
        const test = o.extraLabels?.[LABEL_TEST];
        const u = uplinkNetnsOf(info, { seq, user: r.user, subnet, ...(test !== undefined ? { test } : {}) });
        if (!u.ok) throw new WsdError('failed', `the workspace's network limits could not be installed: ${u.problem}`);
        const ns = u.ns;
        await installOrFail(() => shaper.installUp(target, ns));
      }
      capsInPlace.add(seq);
      log(JSON.stringify({ event: 'workspace-started', seq, user: r.user, version: r.version }));
      return { ...ep, volume };
    } catch (e) {
      // G8: the key first — if Docker then fails to stop or remove the container, it is never listed (no key) and the
      // caps round still checks its network (repaired or stopped)
      await fsp.rm(path.join(runFolder(seq), 'workspace.key'), { force: true }).catch((err: unknown) => log(`wsd: removing the key of workspace ${seq}: ${(err as Error).message}`));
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
        changed();
        return fn(seq);
      });
    } finally {
      maintenance.delete(seq);
      changed();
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

  const UPLINK_NEEDS_RUNC =
    'the uplink cap (net_up_mbit) needs docker.runtime: runc — gVisor (runsc) takes the container\'s address into its own network stack; remove net_up_mbit (cloud.yaml and the ACL) or use runc';

  /** Wait for the next `changed()` — or, when given, until `bound` resolves first. */
  const nextChange = (bound?: Promise<void>) =>
    new Promise<void>((resolve) => {
      const done = () => {
        changedWaiters.delete(done);
        resolve();
      };
      changedWaiters.add(done);
      void bound?.then(done);
    });

  /**
   * `status` of a capped workspace this wsd has not seen in place: join the first caps round (start it if none ran),
   * at most `firstRoundWaitMs` — whatever it has not verified by then stays out (fail closed).
   */
  async function firstRoundSettled(): Promise<void> {
    const p = firstRound ?? core.shapingTick();
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, o.firstRoundWaitMs ?? 10_000);
      timer.unref?.();
    });
    try {
      await Promise.race([p.then(
        () => undefined,
        () => undefined,
      ), bound]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** One caps round (`shapingTick`): never two at once. */
  async function runRound(shaper: Shaper): Promise<string[]> {
    const found: string[] = [];
    for (const n of await docker.listNetworks(LABEL_WORKSPACE)) {
      const first = shapingTargetOf(n);
      if (!first || !capped(first.target)) continue;
      const seq = first.target.seq;
      // a start under way installs (or fails) by itself; its seq is hidden from status meanwhile
      if (starting.has(seq)) continue;
      const c = await capsProblems(shaper, first);
      if (c.problems.length === 0) {
        if (seenInPlace(c.uplink)) capsInPlace.add(seq);
        continue;
      }
      found.push(...c.problems);
      // a start that began during the check (it is marked before it queues on the lock): not reinstalled behind it —
      // checked again here with no await before the lock is queued
      if (starting.has(seq)) continue;
      await volumes
        .locked(seq, async () => {
          // under the user's lock (a start or stop may have changed the network meanwhile): what is there now
          const now = await docker.inspectNetwork(workspaceNetworkName(seq));
          const cur = now ? shapingTargetOf(now) : null;
          if (!cur || !capped(cur.target)) return;
          const again = await capsProblems(shaper, cur);
          if (again.problems.length === 0) {
            if (seenInPlace(again.uplink)) capsInPlace.add(seq);
            return;
          }
          let r = await reinstall(shaper, cur);
          // one failure may pass (tc's timeout under load, EBUSY): tried once more at once before the workspace stops
          if (r.problems.length > 0) {
            log(`wsd: network limits of workspace ${seq}: the reinstall failed (${r.problems.join('; ')}); trying once more`);
            r = await reinstall(shaper, cur);
          }
          if (r.problems.length === 0) {
            if (seenInPlace(r.uplink)) {
              capsInPlace.add(seq);
              log(`wsd: network limits of workspace ${seq} repaired: ${again.problems.join('; ')}`);
            } else if (r.uplink === 'not running') {
              log(`wsd: network limits of workspace ${seq}: the downlink repaired (${again.problems.join('; ')}); its container stopped meanwhile`);
            } else {
              log(`wsd: network limits of workspace ${seq}: the downlink repaired (${again.problems.join('; ')}); the uplink not checked (Docker: ${r.why ?? 'unknown'}) — checked next round`);
            }
            return;
          }
          log(`wsd: cloud-net-limits-missing: workspace ${seq}: ${r.problems.join('; ')} — stopping it (a workspace never runs without its network limits)`);
          capsInPlace.delete(seq);
          await stopSeq(seq, cur.user, 'net-limits');
        })
        .catch((e: unknown) => log(`wsd: the network limits of workspace ${seq}: ${(e as Error).message}`));
    }
    return found;
  }

  const core: WsdCore = {
    async ping() {
      return { version: config.version, maintenance: [...maintenance.values()].map((r) => ({ ...r })).sort((a, b) => a.seq - b.seq) };
    },

    async shutdown() {
      stopping = true;
      // the starts in flight and the caps round are waited for at most drainMs; running maintenance without a bound
      const drainMs = o.drainMs ?? 300_000;
      let timer: NodeJS.Timeout | undefined;
      let boundHit = false;
      const bound = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          boundHit = true;
          resolve();
        }, drainMs);
        timer.unref?.();
      });
      let boundPassed = false;
      let saidMaintenance = '';
      let saidDrain = '';
      try {
        for (;;) {
          const running = [...maintenance.values()].filter((r) => r.running);
          const draining = [...(startsInFlight > 0 ? [`${startsInFlight} workspace start(s)`] : []), ...(round ? ['the network limits round'] : []), ...(firewallWork > 0 ? ['the firewall check'] : [])].join(' and ');
          if (boundHit && !boundPassed && draining) {
            log(`wsd: stopping: ${draining} still under way after ${drainMs / 1000} s — going on; the next wsd's first network limits round checks those workspaces before it lists them`);
            boundPassed = true;
          }
          const drain = !boundPassed && draining !== '';
          if (running.length === 0 && !drain) {
            // no round (caps, firewall) begins from now on (none runs between this and the loop's stop)
            roundsClosed = true;
            if (saidMaintenance) log('wsd: stopping: the maintenance is done');
            if (saidDrain && !boundPassed) log('wsd: stopping: the workspace starts, the firewall check and the network limits round are done');
            return;
          }
          const now = running.map(describeMaintenance).join(', ');
          if (now && now !== saidMaintenance) {
            // systemd's TimeoutStopSec (6 h) bounds a unit stop; a reboot / poweroff is forced after 30 min (the operator's call)
            log(`wsd: stopping: waiting for ${now} to finish (a resize2fs cut short would corrupt the volume); new requests are refused`);
            saidMaintenance = now;
          }
          if (drain && draining !== saidDrain) {
            log(`wsd: stopping: waiting for ${draining} to finish (a start cut short could leave a workspace without its uplink limit); new starts are refused`);
            saidDrain = draining;
          }
          await nextChange(drain ? bound : undefined);
        }
      } finally {
        clearTimeout(timer);
      }
    },

    async ensureWorkspace(r) {
      // G9: no await between this check and the count — shutdown() sees every start that may still run
      if (stopping) throw new WsdError('busy', STOPPING);
      startsInFlight++;
      try {
        if (!LOGIN_RE.test(r.login)) throw new WsdError('bad-request', 'invalid login');
        if (!VERSION_RE.test(r.version)) throw new WsdError('bad-request', 'invalid version');
        checkLimits(r);
        // G6: gVisor takes the container's address into its own network stack (the netns proof would fail, and an egress
        // qdisc would not see its packets): refused before anything is created
        if (r.limits.netUpMbit !== undefined && config.docker.runtime !== 'runc') throw new WsdError('bad-request', UPLINK_NEEDS_RUNC);
        await bind(r.user, r.seq);
        await ensureFirewall();
        // checked right before the lock is queued (no await in between): never wait behind maintenance
        if (maintenance.has(r.seq)) throw new WsdError('maintenance', UNDER_MAINTENANCE);
        // G2: marked before the lock is queued (no await in between): status and the caps round leave it alone while
        // it waits for the lock, reuses or starts
        markStarting(r.seq);
        try {
          return await volumes.locked(r.seq, async () => {
            if (maintenance.has(r.seq)) throw new WsdError('maintenance', UNDER_MAINTENANCE);
            return startSeq(r);
          });
        } finally {
          unmarkStarting(r.seq);
        }
      } finally {
        startsInFlight--;
        changed();
      }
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
          // G2: a start under way is never listed (its uplink may not be in place yet)
          if (starting.has(seq)) return;
          const info = await docker.inspectContainer(c.Id);
          const key = await readKey(seq);
          if (!info?.State?.Running || !key) return;
          const n = await docker.inspectNetwork(workspaceNetworkName(seq));
          const subnet = n?.IPAM?.Config?.[0]?.Subnet ?? null;
          const tg = n ? shapingTargetOf(n) : null;
          // G4: a capped workspace only once this wsd has seen its caps in place — joining the first round for a moment
          // (a workspace a crashed wsd left mid-start is repaired or stopped by it), else left out (fail closed)
          if (tg && capped(tg.target) && !capsInPlace.has(seq)) {
            await firstRoundSettled();
            if (!capsInPlace.has(seq) || starting.has(seq)) {
              if (!toldNotListed.has(seq)) {
                toldNotListed.add(seq);
                log(`wsd: workspace ${seq} is not listed yet: this wsd has not seen its network limits in place (its first check is still running, or Docker could not be asked)`);
              }
              return;
            }
          }
          let endpoint: WorkspaceEndpoint;
          try {
            endpoint = endpointOf(info, seq, key, subnet);
          } catch {
            return;
          }
          toldNotListed.delete(seq);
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
      if (roundsClosed) return [];
      return firewallBusy(async () => {
        // Drift (a jump pushed down by Docker, fail2ban or ufw; a chain with a missing or extra rule) is repaired
        // behind the guard without stopping anything; only a rule that cannot be (re)installed, tried again for a
        // moment (repairFirewall), stops every workspace.
        // a check or an install that throws fails closed: counted as missing, never just a line in the loop's log
        // the blocked names first (never throws): a moved address is then drift in HLG-HOSTS, repaired below
        await o.blockedHosts?.refresh().catch((e: unknown) => log(`wsd: the blocked hosts could not be looked up: ${(e as Error).message}`));
        const missing = await fwLock('fw', () => firewall.check()).catch((e: unknown) => [`the firewall could not be checked: ${(e as Error).message}`]);
        if (missing.length === 0) return [];
        // a repair under way (a start found it first) is joined, never doubled
        const found = repair ? missing : await installFirewall();
        if (found.length === 0 && !repair) firewallComplete();
        else if ((await repairFirewall(found)).length > 0) return missing;
        log(`wsd: firewall drift repaired: ${missing.join('; ')}`);
        return missing;
      });
    },

    shapingTick() {
      const shaper = o.shaper;
      if (roundsClosed || !shaper) return Promise.resolve([]);
      // not re-entrant: a second caller (the loop, status, the start's first round) joins the round under way
      if (round) return round;
      const r = runRound(shaper).finally(() => {
        round = null;
        changed();
      });
      round = r;
      firstRound ??= r;
      return r;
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
