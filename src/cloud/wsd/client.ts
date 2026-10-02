/**
 * The gateway's (and the CLI's) side of wsd's sockets (spec §13.1): `createWsdClient(socketPath)` is a `WsdApi`
 * over `protocol.ts` — one connection per call — on either socket: `wsd.sock` (the gateway) or `admin.sock`
 * (`adminSocketPath`, the CLI on the host; only it serves `retire`, `grow`, `volumeCheck`, `volumeShrink`). A CLI
 * that runs as root and drops its privileges before it reads data_dir connects first (`connectWsd`) and hands the
 * open connection over (`connection`): it carries the first request. A push's bundle goes out as frames ending with the end frame, so
 * an input that fails half-way never reaches GitHub; a pull / import bundle comes back as a stream of exactly the
 * announced size. A job request carries exactly the `JobRequest` fields (`sourceBranch` only when given); its outcome
 * is checked like a job's result line (`asJobResult` + `jobOutcomeOf`: a pull / import names the branch it fetched).
 * Refusals arrive as `WsdError` with wsd's code (`maintenance`, `busy`, `cloud-store-full`, `cloud-firewall-missing` …).
 * `ping` also returns the maintenance under way when wsd reports it (checked rows).
 */
import net from 'node:net';
import type { Readable } from 'node:stream';
import type { JobOutcome, JobRequest, VolumeUsage, WorkspaceEndpoint, WsdApi, WsdStatusRow } from '../contracts';
import { asJobResult, jobOutcomeOf, readLine, takeBytes } from '../job/protocol';
import { blockedHostRowsOf } from './blockedHosts';
import { END_FRAME, encodeFrame, isWsdErrorCode, maintenanceRowsOf, MAX_FRAME_BYTES, MAX_RESPONSE_LINE_BYTES, WsdError, type MaintenanceRow, type VolumeCheckOutcome, type VolumeEvents, type WsdEndpoint } from './protocol';
import { DEFAULT_MAINTENANCE_HOURS } from './volumes';

export { adminSocketPath } from './protocol';

/** The bound of one maintenance call (`hours`, wsd's long default without it). */
export interface VolumeCallOptions {
  stop?: boolean;
  /** The operator's bound of each long command, in whole hours (wsd's default: `DEFAULT_MAINTENANCE_HOURS`). */
  hours?: number;
}

export interface WsdClient extends WsdApi {
  /**
   * wsd's version and, when it reports it, the maintenance under way (checked rows); `stopping: true` while wsd
   * stops and waits for that maintenance (only admin.sock answers then).
   */
  ping(): Promise<{ version: string; maintenance?: MaintenanceRow[]; stopping?: true }>;
  /** The endpoint, plus what happened to the volume on this start (`volume`, checked; `{}` when nothing did). */
  ensureWorkspace(r: Parameters<WsdApi['ensureWorkspace']>[0], signal?: AbortSignal): Promise<WsdEndpoint>;
  /** admin.sock: stop the workspace and move its image to retired/; → the retired file's name. */
  retire(user: number): Promise<string>;
  /** admin.sock: e2fsck -f -n / -f -y of the stopped workspace's image (`stop`: wsd stops it first, under its lock). */
  volumeCheck(user: number, repair: boolean, o?: VolumeCallOptions): Promise<VolumeCheckOutcome>;
  /** admin.sock: the offline shrink (`stop`: wsd stops the workspace first, under its lock). */
  volumeShrink(user: number, gb: number, o?: VolumeCallOptions): Promise<{ seq: number }>;
}

/**
 * How long a volume call waits for wsd's answer: every long command of it (`commands`: a check has one, a shrink
 * two) may take the whole bound, plus an hour. wsd finishes the work even when this side gives up.
 */
export function volumeCallTimeoutMs(hours: number | undefined, commands: number): number {
  return ((hours ?? DEFAULT_MAINTENANCE_HOURS) * commands + 1) * 3600_000;
}

export interface WsdClientOptions {
  /** Default 2 min (ensure_workspace: 15 min — an e2fsck of a large image; job: 11 min; volume work: `volumeCallTimeoutMs`). */
  timeoutMs?: number;
  /** An open connection to the socket (`connectWsd`): the first request goes over it. */
  connection?: net.Socket;
}

/** A connection to wsd's socket, open (for a CLI that connects as root, then drops its privileges). */
export function connectWsd(socketPath: string, timeoutMs = 10_000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ path: socketPath, allowHalfOpen: true });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new WsdError('failed', `wsd did not accept a connection on ${socketPath} in time`));
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.removeAllListeners('error');
      sock.on('error', () => undefined);
      resolve(sock);
    });
    sock.once('error', (e) => {
      clearTimeout(timer);
      reject(new WsdError('failed', `wsd is not reachable on ${socketPath}: ${e.message}`));
    });
  });
}

/** The volume events of an ensure_workspace answer, checked (anything else is dropped). */
function volumeEventsOf(v: unknown): VolumeEvents {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const o = v as Record<string, unknown>;
  return {
    ...(o.created === true ? { created: true } : {}),
    ...(typeof o.grownToGb === 'number' && Number.isFinite(o.grownToGb) && o.grownToGb > 0 ? { grownToGb: o.grownToGb } : {}),
  };
}

interface Exchange {
  line: Record<string, unknown>;
  sock: net.Socket;
}

export function createWsdClient(socketPath: string, o: WsdClientOptions = {}): WsdClient {
  let preopened = o.connection ?? null;
  function call(request: Record<string, unknown>, opts: { input?: Readable | null; timeoutMs?: number; signal?: AbortSignal; keepOpen?: boolean } = {}): Promise<Exchange> {
    return new Promise<Exchange>((resolve, reject) => {
      const given = preopened;
      preopened = null;
      const sock = given ?? net.createConnection({ path: socketPath, allowHalfOpen: true });
      let settled = false;
      const fail = (e: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        sock.destroy();
        reject(e);
      };
      const timer = setTimeout(() => fail(new WsdError('failed', `wsd did not answer ${String(request.verb)} in time`)), opts.timeoutMs ?? o.timeoutMs ?? 120_000);
      const onAbort = () => fail(new WsdError('failed', 'cancelled'));
      if (opts.signal?.aborted) return onAbort();
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      sock.on('error', (e) => fail(new WsdError('failed', `wsd is not reachable on ${socketPath}: ${e.message}`)));
      const onConnect = () => {
        sock.write(JSON.stringify(request) + '\n');
        if (opts.input) void pump(opts.input, sock);
        else if (!opts.keepOpen) sock.end();
        void (async () => {
          let text: string | null;
          try {
            text = await readLine(sock, MAX_RESPONSE_LINE_BYTES);
          } catch (e) {
            return fail(new WsdError('failed', `wsd sent an invalid answer: ${(e as Error).message}`));
          }
          if (text === null) return fail(new WsdError('failed', `wsd closed the connection without an answer to ${String(request.verb)}`));
          let line: Record<string, unknown>;
          try {
            line = JSON.parse(text) as Record<string, unknown>;
          } catch {
            return fail(new WsdError('failed', 'wsd sent an answer that is not JSON'));
          }
          if (!line || typeof line !== 'object') return fail(new WsdError('failed', 'wsd sent an invalid answer'));
          if (line.ok !== true) {
            return fail(new WsdError(isWsdErrorCode(line.code) ? line.code : 'failed', typeof line.error === 'string' ? line.error : 'wsd refused the request'));
          }
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (!opts.keepOpen) {
            opts.signal?.removeEventListener('abort', onAbort);
            sock.destroy();
          }
          resolve({ line, sock });
        })();
      };
      if (given && !given.connecting && !given.destroyed) onConnect();
      else sock.once('connect', onConnect);
    });
  }

  /** Frames of ≤ 1 MiB, then the end frame; an input error destroys the socket (no end frame = no push). */
  async function pump(input: Readable, sock: net.Socket): Promise<void> {
    try {
      for await (const chunk of input) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
        for (let i = 0; i < buf.length; i += MAX_FRAME_BYTES) {
          if (sock.destroyed) return;
          if (!sock.write(encodeFrame(buf.subarray(i, i + MAX_FRAME_BYTES)))) await new Promise<void>((r) => sock.once('drain', () => r()));
        }
      }
      if (!sock.destroyed) sock.end(END_FRAME);
    } catch {
      sock.destroy();
    }
  }

  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

  return {
    async ping() {
      const { line } = await call({ verb: 'ping' }, { timeoutMs: 10_000 });
      const maintenance = maintenanceRowsOf(line.maintenance);
      return { version: String(line.version ?? ''), ...(maintenance ? { maintenance } : {}), ...(line.stopping === true ? { stopping: true as const } : {}) };
    },

    async ensureWorkspace(r, signal) {
      const { line } = await call({ verb: 'ensure_workspace', ...r }, { timeoutMs: o.timeoutMs ?? 15 * 60_000, signal });
      const ip = String(line.ip ?? '');
      const port = num(line.port);
      const key = String(line.key ?? '');
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) || port === null || port < 1 || port > 65535 || !/^[A-Za-z0-9_-]{43}$/.test(key)) throw new WsdError('failed', 'wsd sent an invalid workspace address');
      const ep: WorkspaceEndpoint = { host: ip, port, key, startedAt: String(line.startedAt ?? ''), version: String(line.version ?? '') };
      return line.volume === undefined ? ep : { ...ep, volume: volumeEventsOf(line.volume) };
    },

    async stopWorkspace(user, reason) {
      await call({ verb: 'stop_workspace', user, reason }, { timeoutMs: 5 * 60_000 });
    },

    async stopAll(reason) {
      await call({ verb: 'stop_all', reason }, { timeoutMs: 10 * 60_000 });
    },

    async status() {
      const { line } = await call({ verb: 'status' });
      return Array.isArray(line.workspaces) ? (line.workspaces as WsdStatusRow[]) : [];
    },

    async usage(user) {
      const { line } = await call({ verb: 'usage', user });
      const u = line.usage as VolumeUsage | null;
      if (!u || typeof u !== 'object') return null;
      const vals = [u.bytesUsed, u.bytesTotal, u.inodesUsed, u.inodesTotal].map(num);
      if (vals.some((v) => v === null || v < 0)) return null;
      return { bytesUsed: u.bytesUsed, bytesTotal: u.bytesTotal, inodesUsed: u.inodesUsed, inodesTotal: u.inodesTotal };
    },

    async grow(user, gb) {
      await call({ verb: 'grow', user, gb }, { timeoutMs: 30 * 60_000 });
    },

    async job(r: JobRequest, input: Readable | null, signal?: AbortSignal): Promise<{ outcome: JobOutcome; bundle?: Readable }> {
      const request = {
        verb: 'job',
        user: r.user,
        seq: r.seq,
        kind: r.kind,
        installationId: r.installationId,
        repoId: r.repoId,
        fullName: r.fullName,
        branch: r.branch,
        ...(r.sourceBranch !== undefined ? { sourceBranch: r.sourceBranch } : {}),
        userToken: r.userToken,
      };
      const { line, sock } = await call(request, { input: r.kind === 'push' ? input : null, timeoutMs: 11 * 60_000, signal, keepOpen: true }).catch((e: unknown) => {
        input?.destroy();
        throw e;
      });
      const res = asJobResult(line.outcome);
      const outcome: JobOutcome = res ? jobOutcomeOf(r, res) : { ok: false, code: 'failed', error: 'wsd sent no valid outcome' };
      // a refused or failed job may not have read the bundle: end the caller's stream (its source stops)
      if (input && !input.readableEnded) input.destroy();
      const n = num(line.bundleBytes);
      if (outcome.ok && n !== null && n >= 0) {
        const bundle = takeBytes(sock, n);
        const done = () => sock.destroy();
        bundle.once('end', done);
        bundle.once('close', done);
        signal?.addEventListener('abort', () => bundle.destroy(new Error('cancelled')), { once: true });
        return { outcome, bundle };
      }
      sock.destroy();
      return { outcome };
    },

    async firewallCheck() {
      const { line } = await call({ verb: 'firewall_check' }, { timeoutMs: 60_000 });
      const blockedHosts = blockedHostRowsOf(line.blockedHosts);
      return { ok: line.complete === true, missing: Array.isArray(line.missing) ? line.missing.map(String) : [], ...(blockedHosts ? { blockedHosts } : {}) };
    },

    async retire(user) {
      const { line } = await call({ verb: 'retire', user }, { timeoutMs: 10 * 60_000 });
      return String(line.retiredAs ?? '');
    },

    async volumeCheck(user, repair, vo = {}) {
      // e2fsck -f -y of a large damaged image takes hours; wsd finishes it even if this side goes away
      const req = { verb: 'volume_check', user, repair, ...(vo.stop ? { stop: true } : {}), ...(vo.hours !== undefined ? { hours: vo.hours } : {}) };
      const { line } = await call(req, { timeoutMs: o.timeoutMs ?? volumeCallTimeoutMs(vo.hours, 1) });
      const outcome = line.outcome === 'clean' || line.outcome === 'repaired' || line.outcome === 'failed' ? line.outcome : null;
      const seq = num(line.seq);
      if (!outcome || seq === null) throw new WsdError('failed', 'wsd sent an invalid volume check result');
      return { seq, outcome, output: typeof line.output === 'string' ? line.output : '' };
    },

    async volumeShrink(user, gb, vo = {}) {
      const req = { verb: 'volume_shrink', user, gb, ...(vo.stop ? { stop: true } : {}), ...(vo.hours !== undefined ? { hours: vo.hours } : {}) };
      const { line } = await call(req, { timeoutMs: o.timeoutMs ?? volumeCallTimeoutMs(vo.hours, 2) });
      const seq = num(line.seq);
      if (seq === null) throw new WsdError('failed', 'wsd sent an invalid volume shrink result');
      return { seq };
    },

    close() {},
  };
}
