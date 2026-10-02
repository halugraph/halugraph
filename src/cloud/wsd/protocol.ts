/**
 * wsd's socket protocol (spec §13.1): one request per connection, on two sockets in `/run/halugraph-wsd/`:
 * `wsd.sock` (root:halugraph 0660, the gateway's) and `admin.sock` (root:root 0600, the CLI on the host). The
 * host-only verbs (`ADMIN_VERBS`: grow, retire, volume_check, volume_shrink) are served on admin.sock only; it
 * serves every other verb too.
 *
 *   in    one JSON line `{verb, …args}` (≤ 64 KiB); for `job` with kind push, the bundle follows as frames
 *         `[u32 BE length][bytes]`, ended by a zero-length frame (≤ 1 MiB per frame, ≤ 2 GiB in all) — explicit
 *         framing, so a gateway that dies mid-bundle can never make wsd push a truncated one
 *   out   one JSON line `{ok:true, …}` or `{ok:false, error, code?}`; for a job whose result carries a bundle
 *         (`bundleBytes: N`) exactly N bytes follow; then wsd closes the connection
 *
 * Every argument is a number or an id wsd issued (or a login / branch / repository name checked against its
 * rule); the caller never passes a path, an image name or a Docker option. Answers:
 *
 *   ping              {ok, version, protocol, maintenance: [{seq, verb, since, running}], stopping?: true}
 *                     (what release.sh asks; `stopping: true` while wsd stops and waits for that maintenance —
 *                     admin.sock then answers ping only, every other request is `busy`)
 *   ensure_workspace  {ok, ip, port, key, startedAt, version, volume: {created?, grownToGb?}}
 *                     (its `limits` may carry `netDownMbit` / `netUpMbit`: whole Mbit/s 1–10000, absent = no cap)
 *   stop_workspace    {ok}
 *   stop_all          {ok}
 *   status            {ok, workspaces: WsdStatusRow[]}
 *   usage             {ok, usage: VolumeUsage | null}
 *   grow              {ok}                                          (admin)
 *   job               {ok, outcome: JobOutcome & {branch?}, bundleBytes?}
 *   firewall_check    {ok, complete, missing[], blockedHosts?: BlockedHostRow[]}   (blockedHosts: firewall.extra_blocked_hosts)
 *   retire            {ok, retiredAs}                               (admin)
 *   volume_check      {ok, seq, outcome: clean|repaired|failed, output}   (admin; {user, repair, stop?, hours?})
 *   volume_shrink     {ok, seq}                                     (admin; {user, gb, stop?, hours?})
 *
 * Refusal codes: `maintenance` — a host volume verb holds this workspace ("under maintenance"); `busy` — try again
 * soon for another reason (no free /28, a mount still busy, the connection cap, wsd stopping, a workspace running
 * under a host verb without --stop); `cloud-*` — the named condition; `failed` — anything else.
 */
import path from 'node:path';
import { Readable } from 'node:stream';
import { isValidLogin, LOGIN_RE } from '../../shared/cloudNames';
import type { EnsureWorkspaceRequest, JobRequest, WorkspaceEndpoint } from '../contracts';
import { VERSION_RE } from './docker';
import { jobRequestProblem } from './jobs';
import { MAX_NET_MBIT } from './shaping';
import { isValidSeq, MAX_MAINTENANCE_HOURS } from './volumes';

/**
 * 2: the admin socket and its verbs (volume_check, volume_shrink), the volume events of ensure_workspace.
 * 3: the `maintenance` refusal code, ping's `maintenance` rows, the volume verbs' `hours`.
 */
export const WSD_PROTOCOL_VERSION = 3;

/** The host-only verbs: served on admin.sock only (spec §13.1). */
export const ADMIN_VERBS: readonly string[] = ['grow', 'retire', 'volume_check', 'volume_shrink'];

/** Which socket a request came in on. */
export type WsdScope = 'gateway' | 'admin';

/** The admin socket next to wsd.sock: `/run/halugraph-wsd/admin.sock` (root:root 0600). */
export function adminSocketPath(wsdSocket: string): string {
  // wsd runs on Linux only: its paths are POSIX paths on every platform that handles them (also in tests on Windows)
  return path.posix.join(path.posix.dirname(wsdSocket), 'admin.sock');
}

/** What happened to the volume on an ensure_workspace (the gateway audits volume-created / volume-grown). */
export interface VolumeEvents {
  created?: boolean;
  /** The new size in GiB (the quota) when the image grew to a higher quota_gb. */
  grownToGb?: number;
}

/** ensure_workspace's answer as the core and the client see it. */
export type WsdEndpoint = WorkspaceEndpoint & { volume?: VolumeEvents };

export interface VolumeCheckOutcome {
  seq: number;
  outcome: 'clean' | 'repaired' | 'failed';
  /** e2fsck's output (its start and end when long). */
  output: string;
}
/** A host-only verb under way (ping's `maintenance`): what release.sh waits for before it restarts wsd. */
export interface MaintenanceRow {
  seq: number;
  verb: 'grow' | 'retire' | 'volume_check' | 'volume_shrink';
  /** When it was asked for (ISO). */
  since: string;
  /** false while it waits for the user's lock (an earlier start or stop of the same workspace). */
  running: boolean;
}

const MAINTENANCE_VERBS: readonly string[] = ['grow', 'retire', 'volume_check', 'volume_shrink'];

/** ping's `maintenance`, checked: the valid rows, or null when the answer has none (a wsd that does not report it). */
export function maintenanceRowsOf(v: unknown): MaintenanceRow[] | null {
  if (!Array.isArray(v)) return null;
  const out: MaintenanceRow[] = [];
  for (const r of v as unknown[]) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    if (!isValidSeq(o.seq) || typeof o.verb !== 'string' || !MAINTENANCE_VERBS.includes(o.verb) || typeof o.since !== 'string' || o.since.length > 64 || typeof o.running !== 'boolean') continue;
    out.push({ seq: o.seq as number, verb: o.verb as MaintenanceRow['verb'], since: o.since, running: o.running });
  }
  return out;
}

export const MAX_REQUEST_LINE_BYTES = 64 * 1024;
export const MAX_RESPONSE_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_FRAME_BYTES = 1024 * 1024;

export type WsdErrorCode =
  | 'bad-request'
  | 'not-found'
  | 'conflict'
  | 'busy'
  | 'maintenance'
  | 'not-configured'
  | 'failed'
  | 'cloud-store-full'
  | 'cloud-volume-check-failed'
  | 'cloud-firewall-missing';

const ERROR_CODES: readonly WsdErrorCode[] = ['bad-request', 'not-found', 'conflict', 'busy', 'maintenance', 'not-configured', 'failed', 'cloud-store-full', 'cloud-volume-check-failed', 'cloud-firewall-missing'];

export class WsdError extends Error {
  constructor(
    readonly code: WsdErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WsdError';
  }
}

export function isWsdErrorCode(c: unknown): c is WsdErrorCode {
  return typeof c === 'string' && (ERROR_CODES as readonly string[]).includes(c);
}

export type WsdRequest =
  | { verb: 'ping' }
  | ({ verb: 'ensure_workspace' } & EnsureWorkspaceRequest)
  | { verb: 'stop_workspace'; user: number; reason: string }
  | { verb: 'stop_all'; reason: string }
  | { verb: 'status' }
  | { verb: 'usage'; user: number }
  | { verb: 'grow'; user: number; gb: number }
  | ({ verb: 'job' } & JobRequest)
  | { verb: 'firewall_check' }
  | { verb: 'retire'; user: number }
  | { verb: 'volume_check'; user: number; repair: boolean; stop?: boolean; hours?: number }
  | { verb: 'volume_shrink'; user: number; gb: number; stop?: boolean; hours?: number };

const REASON_RE = /^[a-z][a-z-]{0,31}$/;
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const LIMIT_RANGES: Record<string, [number, number, boolean]> = {
  // key: [min, max, integer]
  quotaBytes: [16 * MIB, 16 * 1024 * GIB, true],
  cpus: [0.1, 256, false],
  memoryBytes: [64 * MIB, 1024 * GIB, true],
  pids: [64, 1_000_000, true],
  maxProjects: [1, 10_000, true],
  maxRunningProjects: [1, 100, true],
  maxAttachmentBytes: [0, 100 * 1000 * 1000, true],
  tmpBytes: [MIB, 1024 * GIB, true],
};
/** Limits a request may leave out (spec §13.4 Resources: absent = no cap), in Mbit/s. */
const OPTIONAL_LIMIT_RANGES: Record<string, [number, number, boolean]> = {
  netDownMbit: [1, MAX_NET_MBIT, true],
  netUpMbit: [1, MAX_NET_MBIT, true],
};

const isId = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
/** The operator's bound of one maintenance command, in whole hours. */
const isHours = (n: unknown): n is number => isId(n) && n <= MAX_MAINTENANCE_HOURS;

function keysExactly(o: Record<string, unknown>, allowed: string[], optional: string[] = []): string | null {
  for (const k of Object.keys(o)) if (!allowed.includes(k) && !optional.includes(k)) return `unknown field ${JSON.stringify(k)}`;
  for (const k of allowed) if (!(k in o)) return `missing field ${JSON.stringify(k)}`;
  return null;
}

/**
 * Parse and validate one request line. On the gateway's socket (`scope` 'gateway', the default) the host-only
 * verbs do not exist.
 */
export function parseWsdRequest(line: string, scope: WsdScope = 'gateway'): { ok: true; request: WsdRequest } | { ok: false; error: string } {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return { ok: false, error: 'the request is not JSON' };
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'the request is not an object' };
  const o = v as Record<string, unknown>;
  const bad = (error: string) => ({ ok: false as const, error });
  const good = (request: WsdRequest) => ({ ok: true as const, request });
  if (scope !== 'admin' && typeof o.verb === 'string' && ADMIN_VERBS.includes(o.verb)) return bad(`unknown verb (${o.verb} is served on wsd's admin socket only)`);
  switch (o.verb) {
    case 'ping':
    case 'status':
    case 'firewall_check': {
      const e = keysExactly(o, ['verb']);
      return e ? bad(e) : good({ verb: o.verb });
    }
    case 'stop_all': {
      const e = keysExactly(o, ['verb', 'reason']);
      if (e) return bad(e);
      if (typeof o.reason !== 'string' || !REASON_RE.test(o.reason)) return bad('reason must be a short lower-case word');
      return good({ verb: 'stop_all', reason: o.reason });
    }
    case 'stop_workspace': {
      const e = keysExactly(o, ['verb', 'user', 'reason']);
      if (e) return bad(e);
      if (!isId(o.user)) return bad('user must be a GitHub id');
      if (typeof o.reason !== 'string' || !REASON_RE.test(o.reason)) return bad('reason must be a short lower-case word');
      return good({ verb: 'stop_workspace', user: o.user, reason: o.reason });
    }
    case 'usage':
    case 'retire': {
      const e = keysExactly(o, ['verb', 'user']);
      if (e) return bad(e);
      if (!isId(o.user)) return bad('user must be a GitHub id');
      return good({ verb: o.verb, user: o.user });
    }
    case 'grow': {
      const e = keysExactly(o, ['verb', 'user', 'gb']);
      if (e) return bad(e);
      if (!isId(o.user)) return bad('user must be a GitHub id');
      if (!isId(o.gb) || o.gb > 16 * 1024) return bad('gb must be a whole number of GB');
      return good({ verb: 'grow', user: o.user, gb: o.gb });
    }
    case 'volume_check': {
      const e = keysExactly(o, ['verb', 'user', 'repair'], ['stop', 'hours']);
      if (e) return bad(e);
      if (!isId(o.user)) return bad('user must be a GitHub id');
      if (typeof o.repair !== 'boolean') return bad('repair must be true or false');
      if (o.stop !== undefined && typeof o.stop !== 'boolean') return bad('stop must be true or false');
      if (o.hours !== undefined && !isHours(o.hours)) return bad(`hours must be a whole number from 1 to ${MAX_MAINTENANCE_HOURS}`);
      return good({ verb: 'volume_check', user: o.user, repair: o.repair, ...(o.stop === true ? { stop: true } : {}), ...(o.hours !== undefined ? { hours: o.hours } : {}) });
    }
    case 'volume_shrink': {
      const e = keysExactly(o, ['verb', 'user', 'gb'], ['stop', 'hours']);
      if (e) return bad(e);
      if (!isId(o.user)) return bad('user must be a GitHub id');
      if (!isId(o.gb) || o.gb > 16 * 1024) return bad('gb must be a whole number of GB');
      if (o.stop !== undefined && typeof o.stop !== 'boolean') return bad('stop must be true or false');
      if (o.hours !== undefined && !isHours(o.hours)) return bad(`hours must be a whole number from 1 to ${MAX_MAINTENANCE_HOURS}`);
      return good({ verb: 'volume_shrink', user: o.user, gb: o.gb, ...(o.stop === true ? { stop: true } : {}), ...(o.hours !== undefined ? { hours: o.hours } : {}) });
    }
    case 'ensure_workspace': {
      const e = keysExactly(o, ['verb', 'user', 'seq', 'login', 'limits', 'version'], ['name']);
      if (e) return bad(e);
      if (!isId(o.user)) return bad('user must be a GitHub id');
      if (!isValidSeq(o.seq)) return bad('seq must be a workspace number');
      if (typeof o.login !== 'string' || !LOGIN_RE.test(o.login) || !isValidLogin(o.login)) return bad('login is not a valid lower-case GitHub login');
      if (o.name !== undefined && (typeof o.name !== 'string' || o.name.length > 256)) return bad('name must be a short string');
      if (typeof o.version !== 'string' || !VERSION_RE.test(o.version)) return bad('version is not a valid version');
      const l = o.limits;
      if (!l || typeof l !== 'object' || Array.isArray(l)) return bad('limits must be an object');
      const lim = l as Record<string, unknown>;
      const le = keysExactly(lim, Object.keys(LIMIT_RANGES), Object.keys(OPTIONAL_LIMIT_RANGES));
      if (le) return bad(`limits: ${le}`);
      for (const [k, [min, max, int]] of [...Object.entries(LIMIT_RANGES), ...Object.entries(OPTIONAL_LIMIT_RANGES).filter(([key]) => key in lim)]) {
        const n = lim[k];
        if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max || (int && !Number.isSafeInteger(n))) return bad(`limits.${k} is out of range`);
      }
      const limits = lim as unknown as EnsureWorkspaceRequest['limits'];
      return good({ verb: 'ensure_workspace', user: o.user, seq: o.seq, login: o.login, ...(o.name !== undefined ? { name: o.name as string } : {}), limits: { ...limits }, version: o.version });
    }
    case 'job': {
      const e = keysExactly(o, ['verb', 'user', 'seq', 'kind', 'installationId', 'repoId', 'fullName', 'branch', 'userToken'], ['sourceBranch']);
      if (e) return bad(e);
      const { verb: _verb, ...rest } = o;
      void _verb;
      const p = jobRequestProblem(rest as unknown as JobRequest);
      if (p) return bad(p);
      return good({ verb: 'job', ...(rest as unknown as JobRequest) });
    }
    default:
      return bad('unknown verb');
  }
}

/** A frame of the push input. */
export function encodeFrame(data: Buffer): Buffer {
  const h = Buffer.alloc(4);
  h.writeUInt32BE(data.length, 0);
  return Buffer.concat([h, data]);
}

export const END_FRAME = Buffer.alloc(4);

/**
 * Exactly `n` bytes from a paused stream, or null when it ends first. Reads whole buffered chunks (`read()`
 * without a size — `read(n)` for more than is buffered would re-emit 'readable' at once and spin the event loop)
 * and pushes back (`unshift`) what it read past `n`.
 */
export async function readExactly(stream: Readable, n: number): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  let have = 0;
  for (;;) {
    const chunk = stream.read() as Buffer | null;
    if (chunk !== null) {
      parts.push(chunk);
      have += chunk.length;
      if (have >= n) {
        const all = parts.length === 1 ? parts[0] : Buffer.concat(parts);
        if (all.length > n) stream.unshift(all.subarray(n));
        return all.subarray(0, n);
      }
      continue;
    }
    if (stream.readableEnded || stream.destroyed) return null;
    await new Promise<void>((resolve) => {
      const done = () => {
        for (const ev of ['readable', 'end', 'close', 'error']) stream.off(ev, done);
        resolve();
      };
      for (const ev of ['readable', 'end', 'close', 'error']) stream.on(ev, done);
    });
  }
}

/**
 * The push input of a `job` request: the payloads of the frames that follow the request line, up to the end
 * frame. Errors on a frame over 1 MiB, more than `maxTotal` bytes, or a stream that ends without the end frame.
 */
export function framedInput(stream: Readable, maxTotal: number): Readable {
  return Readable.from(
    (async function* () {
      let total = 0;
      for (;;) {
        const h = await readExactly(stream, 4);
        if (!h) throw new Error('the bundle ended without its end frame');
        const n = h.readUInt32BE(0);
        if (n === 0) return;
        if (n > MAX_FRAME_BYTES) throw new Error('a bundle frame is larger than 1 MiB');
        total += n;
        if (total > maxTotal) throw new Error('the bundle is too large');
        const data = await readExactly(stream, n);
        if (!data) throw new Error('the bundle ended inside a frame');
        yield data;
      }
    })(),
    { objectMode: false },
  );
}
