/**
 * Polling a gateway operation (`GET /_/api/operations/<id>`, spec §13.6, §13.8): project creation, import and the
 * workspace restart answer 202 at once; the dashboard polls until the operation is `done` or `failed`.
 */
import type { CloudOperation } from '../shared/cloudApi';
import { CloudApiError } from './api';

export interface PollOptions {
  /** Delay between polls (default 1 s). */
  intervalMs?: number;
  signal?: AbortSignal;
  onUpdate?: (op: CloudOperation) => void;
  /** Failures in a row before giving up (default 5). */
  maxFailures?: number;
  /** Injected in tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

class AbortedError extends Error {
  constructor() {
    super('aborted');
    this.name = 'AbortError';
  }
}

export function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AbortedError());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new AbortedError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * *(M7, zip; spec §13.15 Warnings)* A finished operation's warnings (the gateway's sentences, at most 20): what is not
 * a string is dropped.
 */
export function operationWarnings(op: CloudOperation): string[] {
  return Array.isArray(op.warnings) ? op.warnings.filter((w): w is string => typeof w === 'string').slice(0, 20) : [];
}

const TRANSIENT = new Set([0, 429, 502, 503, 504]);

export async function pollOperation(get: (id: string) => Promise<CloudOperation>, first: CloudOperation, o: PollOptions = {}): Promise<CloudOperation> {
  const interval = o.intervalMs ?? 1000;
  const sleep = o.sleep ?? sleepMs;
  const maxFailures = o.maxFailures ?? 5;
  let op = first;
  let failures = 0;
  let wait = interval;
  while (op.state === 'running') {
    await sleep(wait, o.signal);
    if (o.signal?.aborted) throw new AbortedError();
    wait = interval;
    try {
      op = await get(op.id);
      failures = 0;
      if (o.signal?.aborted) throw new AbortedError();
      o.onUpdate?.(op);
    } catch (e) {
      if (e instanceof AbortedError) throw e;
      if (e instanceof CloudApiError && e.status === 404) {
        return { ...op, state: 'failed', error: { code: 'gone', message: 'The operation is no longer known — reload the page to see where it got.' } };
      }
      const transient = e instanceof CloudApiError && TRANSIENT.has(e.status);
      failures++;
      if (!transient || failures >= maxFailures) throw e;
      if (e.retryAfterSec !== undefined) wait = Math.max(interval, e.retryAfterSec * 1000);
    }
  }
  return op;
}
