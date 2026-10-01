/**
 * Child processes of cloud mode (spec §13.1): the supervisor's project servers and the process backend's
 * supervisors and jobs. A child announces itself with one JSON line on stdout (`{"ready":…}`), read by
 * `readJsonLine`; it is stopped gracefully first and then, with `killTree`, together with everything it
 * started (session, process group, descendants — the terminals' shells included).
 */
import type { ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';
import { listProcesses, signalAll, taskkillTree, treeMembers } from '../../server/terminal/killTree';

export interface ReadLineOptions {
  timeoutMs: number;
  /** Most bytes read before the line (default 64 KiB). */
  maxBytes?: number;
  signal?: AbortSignal;
}

/**
 * The first line of `stream` that parses as a JSON object, and the bytes that followed it in the same read
 * (the caller consumes the rest of the stream). Lines that are not a JSON object are skipped. Rejects when the
 * stream ends, on timeout, on abort, or after `maxBytes` without such a line. The stream is left paused.
 */
export function readJsonLine(stream: Readable, o: ReadLineOptions): Promise<{ value: Record<string, unknown>; rest: Buffer }> {
  const maxBytes = o.maxBytes ?? 64 * 1024;
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let total = 0;
    let settled = false;
    const finish = (err: Error | null, value?: Record<string, unknown>, rest?: Buffer): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('close', onEnd);
      stream.off('error', onError);
      o.signal?.removeEventListener('abort', onAbort);
      stream.pause();
      if (err) reject(err);
      else resolve({ value: value!, rest: rest! });
    };
    const onData = (chunk: Buffer): void => {
      total += chunk.length;
      buf = Buffer.concat([buf, chunk]);
      for (let nl = buf.indexOf(0x0a); nl >= 0; nl = buf.indexOf(0x0a)) {
        const line = buf.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim();
        buf = buf.subarray(nl + 1);
        if (!line.startsWith('{')) continue;
        try {
          const v = JSON.parse(line) as unknown;
          if (typeof v === 'object' && v !== null && !Array.isArray(v)) return finish(null, v as Record<string, unknown>, Buffer.from(buf));
        } catch {
          // not JSON: skip
        }
      }
      if (total > maxBytes) finish(new Error(`too much output before the ready line (${total} bytes)`));
    };
    const onEnd = (): void => finish(new Error('the output ended before the ready line'));
    const onError = (err: Error): void => finish(err);
    const onAbort = (): void => finish(new Error('aborted'));
    const timer = setTimeout(() => finish(new Error(`timed out after ${o.timeoutMs} ms waiting for the ready line`)), o.timeoutMs);
    timer.unref();
    if (o.signal?.aborted) return onAbort();
    o.signal?.addEventListener('abort', onAbort, { once: true });
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('close', onEnd);
    stream.on('error', onError);
    stream.resume();
  });
}

/** Resolves true once `child` has exited (at once when it already has), false after `ms`. */
export function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, ms);
    timer.unref();
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}

/** The pids of `pid`'s tree right now (itself first). */
export async function treeOf(pid: number): Promise<number[]> {
  return treeMembers(pid, await listProcesses());
}

/**
 * SIGKILL `pid`, its process group / session and every descendant (POSIX); `taskkill /T /F` on Windows.
 * `known` adds pids collected earlier (before a graceful stop re-parented them).
 */
export async function killTree(pid: number, known: readonly number[] = []): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1) return;
  if (process.platform === 'win32') return taskkillTree(pid);
  const members = new Set([...known, ...(await treeOf(pid))]);
  signalAll(members, 'SIGKILL', pid);
}
