/**
 * `halugraph-cloud workspaces …` (spec §13.1, §13.9): the running workspaces as wsd sees them, for the operator and
 * for `halugraph-workspaces.service`, whose `ExecStop=halugraph-cloud workspaces stop-all --timeout 30` stops every
 * workspace at host shutdown before wsd and dockerd (so the images are unmounted cleanly).
 *
 *   halugraph-cloud workspaces list [--json] [--config <file>]
 *   halugraph-cloud workspaces stop <login> [--config <file>]
 *   halugraph-cloud workspaces stop --outdated [--grace <dur>] [--config <file>]   (dur: 90s, 10m, 1h)
 *   halugraph-cloud workspaces stop-all [--timeout <seconds>] [--config <file>]
 *
 * Talks to wsd over its socket (`docker.wsd_socket`); the process backend has no wsd (its workspaces end with the
 * gateway) and is refused. Exit codes: 0 done, 1 failed, 2 usage.
 *
 * Run as root (D6): what needs root first (cloud.yaml), then the process drops to the data folder's owner for good
 * (`dropToDataOwner`: setgroups, setgid, setuid) before it touches data_dir — the profiles (logins) and the audit
 * records. Every stop leaves a host audit record (`hostAudit.ts`, written before the stop, its outcome after):
 * `workspace-stopped` with reason `admin` (stop <login>), `outdated` (stop --outdated, one per workspace) or
 * `shutdown` (stop-all); the gateway writes it into the audit log, and cancels the user's running operations when it
 * sees the workspace gone. A stop ends access, so it goes ahead when its record cannot be written (or the data
 * folder cannot be reached) — the failure goes to stderr (the journal), spec §13.10.
 */
import { dropToDataOwner, processPrivileges, type Owner, type PrivilegeOps } from '../auth/files';
import { beginHostAudit, type HostAuditEvent, type HostAuditTicket } from '../auth/hostAudit';
import type { Clock, CloudConfig, UserStore, WsdApi, WsdStatusRow } from '../contracts';
import { normalizeLogin } from '../../shared/cloudNames';

export const WORKSPACES_USAGE = `usage: halugraph-cloud workspaces <command> [--config <cloud.yaml>]

  list [--json]                       the running workspaces (user, address, version, memory, CPU)
  stop <login>                        stop one user's workspace
  stop --outdated [--grace <dur>]     stop the workspaces running an older version (after <dur>, e.g. 10m)
  stop-all [--timeout <seconds>]      stop every workspace (host shutdown; default timeout 30 s)

--config defaults to /etc/halugraph/cloud.yaml.`;

const DEFAULT_CONFIG = '/etc/halugraph/cloud.yaml';

export interface WorkspacesCliDeps {
  loadConfig?: (file: string) => Promise<CloudConfig>;
  wsd?: (config: CloudConfig) => Promise<WsdApi>;
  users?: (config: CloudConfig) => Promise<Pick<UserStore, 'get' | 'byLogin'>>;
  out?: (line: string) => void;
  err?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  clock?: Clock;
  /** The process's privilege calls (tests: a fake; null: never drop). Default: the real ones. */
  privileges?: PrivilegeOps | null;
}

/** The host audit event of every stop (the host CLI's records, `hostAudit.ts`). */
const STOPPED: HostAuditEvent = 'workspace-stopped';

/** "90s", "10m", "1h", "30" (seconds) → ms, or null. */
export function parseDuration(text: string): number | null {
  const m = /^(\d{1,6})(s|m|h)?$/.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  return n * (m[2] === 'h' ? 3_600_000 : m[2] === 'm' ? 60_000 : 1000);
}

type Parsed =
  | { cmd: 'help' }
  | { cmd: 'list'; config: string; json: boolean }
  | { cmd: 'stop'; config: string; login: string }
  | { cmd: 'stop-outdated'; config: string; graceMs: number }
  | { cmd: 'stop-all'; config: string; timeoutMs: number };

export function parseWorkspacesArgs(argv: readonly string[]): Parsed | string {
  const rest: string[] = [];
  let config = DEFAULT_CONFIG;
  let json = false;
  let outdated = false;
  let grace: number | null = null;
  let timeout: number | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') return { cmd: 'help' };
    if (a === '--config') {
      const v = argv[++i];
      if (!v) return '--config wants a file';
      config = v;
    } else if (a === '--json') json = true;
    else if (a === '--outdated') outdated = true;
    else if (a === '--grace') {
      const v = parseDuration(argv[++i] ?? '');
      if (v === null) return '--grace wants a duration such as 10m';
      grace = v;
    } else if (a === '--timeout') {
      const v = parseDuration(argv[++i] ?? '');
      if (v === null || v === 0) return '--timeout wants seconds (e.g. 30)';
      timeout = v;
    } else if (a.startsWith('-')) return `unknown option ${a}`;
    else rest.push(a);
  }
  const [cmd, ...args] = rest;
  if (cmd === undefined) return 'a command is required';
  if (cmd === 'list') {
    if (args.length > 0 || outdated || grace !== null || timeout !== null) return 'list takes only --json';
    return { cmd: 'list', config, json };
  }
  if (cmd === 'stop') {
    if (timeout !== null || json) return 'stop takes a login or --outdated [--grace <dur>]';
    if (outdated) {
      if (args.length > 0) return 'stop --outdated takes no login';
      return { cmd: 'stop-outdated', config, graceMs: grace ?? 0 };
    }
    if (grace !== null) return '--grace goes with --outdated';
    if (args.length !== 1) return 'stop wants one login';
    const login = normalizeLogin(args[0]);
    if (!login) return `"${args[0]}" is not a GitHub login`;
    return { cmd: 'stop', config, login };
  }
  if (cmd === 'stop-all') {
    if (args.length > 0 || outdated || grace !== null || json) return 'stop-all takes only --timeout';
    return { cmd: 'stop-all', config, timeoutMs: timeout ?? 30_000 };
  }
  return `unknown command ${cmd}`;
}

async function defaultWsd(config: CloudConfig): Promise<WsdApi> {
  const mod = (await import('../wsd/client')) as { createWsdClient: (socketPath: string) => WsdApi };
  return mod.createWsdClient(config.docker.wsdSocket);
}

async function defaultUsers(config: CloudConfig): Promise<Pick<UserStore, 'get' | 'byLogin'>> {
  const mod = await import('../auth/users');
  // reads profiles only; the clock is never consulted for reads
  return mod.createUserStore({ dataDir: config.dataDir, clock: { now: () => Date.now() } });
}

async function defaultLoadConfig(file: string): Promise<CloudConfig> {
  const mod = await import('../config');
  return mod.loadCloudConfig(file);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    p,
    new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function gib(bytes: number | undefined): string {
  return typeof bytes === 'number' && Number.isFinite(bytes) ? `${(bytes / 1024 ** 3).toFixed(1)} GiB` : '-';
}

export async function runWorkspacesCli(argv: readonly string[], deps: WorkspacesCliDeps = {}): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const err = deps.err ?? ((l: string) => console.error(l));
  const parsed = parseWorkspacesArgs(argv);
  if (typeof parsed === 'string') {
    err(`halugraph-cloud workspaces: ${parsed}\n${WORKSPACES_USAGE}`);
    return 2;
  }
  if (parsed.cmd === 'help') {
    out(WORKSPACES_USAGE);
    return 0;
  }
  let config: CloudConfig;
  try {
    config = await (deps.loadConfig ?? defaultLoadConfig)(parsed.config);
  } catch (e) {
    err(`halugraph-cloud workspaces: ${(e as Error).message}`);
    return 1;
  }
  if (config.backend !== 'docker') {
    err('halugraph-cloud workspaces: the process backend has no wsd — its workspaces end with the gateway (stop the gateway)');
    return 1;
  }
  let wsd: WsdApi;
  try {
    wsd = await (deps.wsd ?? defaultWsd)(config);
  } catch (e) {
    err(`halugraph-cloud workspaces: cannot reach wsd at ${config.docker.wsdSocket}: ${(e as Error).message}`);
    return 1;
  }
  const clock = deps.clock ?? { now: () => Date.now() };
  // D6: the data folder's owner, for good, before anything in data_dir is touched (a link the gateway user planted
  // there is then written through with the gateway user's rights only)
  let data: { ok: true; owner: Owner | null } | { ok: false; error: string };
  try {
    data = { ok: true, owner: await dropToDataOwner(config.dataDir, deps.privileges === undefined ? processPrivileges : deps.privileges) };
  } catch (e) {
    data = { ok: false, error: (e as Error).message };
  }
  /** The pending record of a stop; null (and a line on stderr) when it cannot be written — the stop goes ahead. */
  const record = async (target: string): Promise<HostAuditTicket | null> => {
    try {
      if (!data.ok) throw new Error(data.error);
      return await beginHostAudit(config.dataDir, { event: STOPPED, target }, clock, data.owner);
    } catch (e) {
      err(`halugraph-cloud workspaces: the audit record could not be written (${(e as Error).message}); the stop goes ahead`);
      return null;
    }
  };
  const finish = async (ticket: HostAuditTicket | null, result: 'ok' | 'failed', reason: string) => {
    if (!ticket) return;
    await ticket.finish({ result, reason }).catch((e: unknown) => err(`halugraph-cloud workspaces: the audit record's outcome could not be written (${(e as Error).message})`));
  };
  try {
    if (parsed.cmd === 'stop-all') {
      // how many, for the record (best effort: never holds up a host shutdown)
      const before = await withTimeout(
        wsd.status().catch(() => null),
        Math.min(5_000, Math.floor(parsed.timeoutMs / 3)),
      );
      const ticket = await record(Array.isArray(before) ? `every workspace (${before.length} running)` : 'every workspace');
      const r = await withTimeout(
        wsd.stopAll('shutdown').then(
          () => null,
          (e: unknown) => e as Error,
        ),
        parsed.timeoutMs,
      );
      if (r === 'timeout') {
        await finish(ticket, 'failed', `shutdown: did not finish within ${Math.round(parsed.timeoutMs / 1000)} s`);
        err(`halugraph-cloud workspaces: stop-all did not finish within ${Math.round(parsed.timeoutMs / 1000)} s`);
        return 1;
      }
      if (r !== null) {
        await finish(ticket, 'failed', `shutdown: ${r.message}`);
        throw r;
      }
      await finish(ticket, 'ok', 'shutdown');
      out('every workspace stopped');
      return 0;
    }
    if (!data.ok && parsed.cmd !== 'list') {
      err(`halugraph-cloud workspaces: ${data.error}`);
      return 1;
    }
    const users = data.ok ? await (deps.users ?? defaultUsers)(config) : null;
    if (parsed.cmd === 'stop') {
      const p = await users!.byLogin(parsed.login);
      if (!p) {
        err(`halugraph-cloud workspaces: no user ${parsed.login}`);
        return 1;
      }
      const ticket = await record(`${p.login} (${p.id})`);
      try {
        await wsd.stopWorkspace(p.id, 'admin');
      } catch (e) {
        await finish(ticket, 'failed', `admin: ${(e as Error).message}`);
        throw e;
      }
      await finish(ticket, 'ok', 'admin');
      out(`stopped the workspace of ${p.login} (${p.id})`);
      return 0;
    }
    const rows = await wsd.status();
    if (parsed.cmd === 'stop-outdated') {
      const outdated = rows.filter((r) => r.endpoint.version !== config.version);
      if (outdated.length === 0) {
        out('no outdated workspaces');
        return 0;
      }
      if (parsed.graceMs > 0) {
        out(`stopping ${outdated.length} outdated workspace(s) in ${Math.round(parsed.graceMs / 1000)} s`);
        await (deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(parsed.graceMs);
      }
      let failed = 0;
      for (const r of outdated) {
        const p = await users!.get(r.user).catch(() => null);
        const ticket = await record(`${p?.login ?? `user ${r.user}`} (${r.user})`);
        try {
          await wsd.stopWorkspace(r.user, 'outdated');
          await finish(ticket, 'ok', 'outdated');
          out(`stopped user ${r.user} (version ${r.endpoint.version})`);
        } catch (e) {
          failed++;
          await finish(ticket, 'failed', `outdated: ${(e as Error).message}`);
          err(`halugraph-cloud workspaces: stopping user ${r.user} failed: ${(e as Error).message}`);
        }
      }
      return failed > 0 ? 1 : 0;
    }
    if (!data.ok) err(`halugraph-cloud workspaces: logins unknown (${data.error})`);
    const named: (WsdStatusRow & { login: string | null })[] = [];
    for (const r of rows) {
      const p = users ? await users.get(r.user).catch(() => null) : null;
      named.push({ ...r, login: p?.login ?? null });
    }
    if (parsed.json) {
      out(
        JSON.stringify(
          named.map((r) => ({
            user: r.user,
            login: r.login,
            seq: r.seq,
            address: `${r.endpoint.host}:${r.endpoint.port}`,
            startedAt: r.endpoint.startedAt,
            version: r.endpoint.version,
            outdated: r.endpoint.version !== config.version,
            memoryBytes: r.memoryBytes ?? null,
            cpuPercent: r.cpuPercent ?? null,
          })),
        ),
      );
      return 0;
    }
    if (named.length === 0) {
      out('no workspaces are running');
      return 0;
    }
    out('LOGIN                ID           ADDRESS               STARTED                    VERSION      MEMORY      CPU');
    for (const r of named) {
      const version = r.endpoint.version + (r.endpoint.version !== config.version ? '*' : '');
      out(
        [
          (r.login ?? '?').padEnd(20),
          String(r.user).padEnd(12),
          `${r.endpoint.host}:${r.endpoint.port}`.padEnd(21),
          r.endpoint.startedAt.padEnd(26),
          version.padEnd(12),
          gib(r.memoryBytes).padEnd(11),
          typeof r.cpuPercent === 'number' ? `${r.cpuPercent.toFixed(0)} %` : '-',
        ].join(' '),
      );
    }
    if (named.some((r) => r.endpoint.version !== config.version)) out(`* older than this gateway (${config.version})`);
    return 0;
  } catch (e) {
    err(`halugraph-cloud workspaces: ${(e as Error).message}`);
    return 1;
  } finally {
    wsd.close();
  }
}
