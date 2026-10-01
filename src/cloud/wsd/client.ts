/**
 * The gateway's (and the CLI's) side of wsd's socket (spec §13.1): `createWsdClient(socketPath)` is a `WsdApi`
 * over `protocol.ts` — one connection per call. A push's bundle goes out as frames ending with the end frame, so
 * an input that fails half-way never reaches GitHub; a pull / import bundle comes back as a stream of exactly the
 * announced size. Refusals arrive as `WsdError` with wsd's code (`cloud-store-full`, `cloud-firewall-missing` …).
 */
import net from 'node:net';
import type { Readable } from 'node:stream';
import type { JobOutcome, JobRequest, VolumeUsage, WorkspaceEndpoint, WsdApi, WsdStatusRow } from '../contracts';
import { readLine, takeBytes } from '../job/protocol';
import { END_FRAME, encodeFrame, isWsdErrorCode, MAX_FRAME_BYTES, MAX_RESPONSE_LINE_BYTES, WsdError } from './protocol';

export interface WsdClient extends WsdApi {
  /** CLI only: stop the workspace and move its image to retired/; → the retired file's name. */
  retire(user: number): Promise<string>;
}

export interface WsdClientOptions {
  /** Default 2 min (ensure_workspace: 15 min — an e2fsck of a large image; job: 11 min). */
  timeoutMs?: number;
}

interface Exchange {
  line: Record<string, unknown>;
  sock: net.Socket;
}

export function createWsdClient(socketPath: string, o: WsdClientOptions = {}): WsdClient {
  function call(request: Record<string, unknown>, opts: { input?: Readable | null; timeoutMs?: number; signal?: AbortSignal; keepOpen?: boolean } = {}): Promise<Exchange> {
    return new Promise<Exchange>((resolve, reject) => {
      const sock = net.createConnection({ path: socketPath, allowHalfOpen: true });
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
      sock.once('connect', () => {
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
      });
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
      return { version: String(line.version ?? '') };
    },

    async ensureWorkspace(r, signal) {
      const { line } = await call({ verb: 'ensure_workspace', ...r }, { timeoutMs: o.timeoutMs ?? 15 * 60_000, signal });
      const ip = String(line.ip ?? '');
      const port = num(line.port);
      const key = String(line.key ?? '');
      if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) || port === null || port < 1 || port > 65535 || !/^[A-Za-z0-9_-]{43}$/.test(key)) throw new WsdError('failed', 'wsd sent an invalid workspace address');
      const ep: WorkspaceEndpoint = { host: ip, port, key, startedAt: String(line.startedAt ?? ''), version: String(line.version ?? '') };
      return ep;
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
      const { line, sock } = await call({ verb: 'job', ...r }, { input: r.kind === 'push' ? input : null, timeoutMs: 11 * 60_000, signal, keepOpen: true }).catch((e: unknown) => {
        input?.destroy();
        throw e;
      });
      const outcome = (line.outcome ?? { ok: false, code: 'failed', error: 'wsd sent no outcome' }) as JobOutcome;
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
      return { ok: line.complete === true, missing: Array.isArray(line.missing) ? line.missing.map(String) : [] };
    },

    async retire(user) {
      const { line } = await call({ verb: 'retire', user }, { timeoutMs: 10 * 60_000 });
      return String(line.retiredAs ?? '');
    },

    close() {},
  };
}
