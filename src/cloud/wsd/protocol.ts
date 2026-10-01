/**
 * wsd's socket protocol (spec §13.1): one request per connection on `/run/halugraph-wsd/wsd.sock`.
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
 *   ping              {ok, version}
 *   ensure_workspace  {ok, ip, port, key, startedAt, version}
 *   stop_workspace    {ok}
 *   stop_all          {ok}
 *   status            {ok, workspaces: WsdStatusRow[]}
 *   usage             {ok, usage: VolumeUsage | null}
 *   grow              {ok}
 *   job               {ok, outcome: JobOutcome & {branch?}, bundleBytes?}
 *   firewall_check    {ok, complete, missing[]}
 *   retire            {ok, retiredAs}            (CLI only)
 */
import { Readable } from 'node:stream';
import { isValidLogin, LOGIN_RE } from '../../shared/cloudNames';
import type { EnsureWorkspaceRequest, JobRequest } from '../contracts';
import { VERSION_RE } from './docker';
import { jobRequestProblem } from './jobs';
import { isValidSeq } from './volumes';

export const WSD_PROTOCOL_VERSION = 1;
export const MAX_REQUEST_LINE_BYTES = 64 * 1024;
export const MAX_RESPONSE_LINE_BYTES = 4 * 1024 * 1024;
export const MAX_FRAME_BYTES = 1024 * 1024;

export type WsdErrorCode =
  | 'bad-request'
  | 'not-found'
  | 'conflict'
  | 'busy'
  | 'not-configured'
  | 'failed'
  | 'cloud-store-full'
  | 'cloud-volume-check-failed'
  | 'cloud-firewall-missing';

const ERROR_CODES: readonly WsdErrorCode[] = ['bad-request', 'not-found', 'conflict', 'busy', 'not-configured', 'failed', 'cloud-store-full', 'cloud-volume-check-failed', 'cloud-firewall-missing'];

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
  | { verb: 'retire'; user: number };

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

const isId = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;

function keysExactly(o: Record<string, unknown>, allowed: string[], optional: string[] = []): string | null {
  for (const k of Object.keys(o)) if (!allowed.includes(k) && !optional.includes(k)) return `unknown field ${JSON.stringify(k)}`;
  for (const k of allowed) if (!(k in o)) return `missing field ${JSON.stringify(k)}`;
  return null;
}

/** Parse and validate one request line. */
export function parseWsdRequest(line: string): { ok: true; request: WsdRequest } | { ok: false; error: string } {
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
      const le = keysExactly(lim, Object.keys(LIMIT_RANGES));
      if (le) return bad(`limits: ${le}`);
      for (const [k, [min, max, int]] of Object.entries(LIMIT_RANGES)) {
        const n = lim[k];
        if (typeof n !== 'number' || !Number.isFinite(n) || n < min || n > max || (int && !Number.isSafeInteger(n))) return bad(`limits.${k} is out of range`);
      }
      const limits = lim as unknown as EnsureWorkspaceRequest['limits'];
      return good({ verb: 'ensure_workspace', user: o.user, seq: o.seq, login: o.login, ...(o.name !== undefined ? { name: o.name as string } : {}), limits: { ...limits }, version: o.version });
    }
    case 'job': {
      const e = keysExactly(o, ['verb', 'user', 'seq', 'kind', 'installationId', 'repoId', 'fullName', 'branch', 'userToken']);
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
