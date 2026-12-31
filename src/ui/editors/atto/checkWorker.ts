/**
 * The check of an atto program, in a worker of its own (docs/spec.md §15.3): the shape first, then what the checker found. A check can take
 * very long and says nothing meanwhile, so the page ends the whole worker when the time is over (`checkClient.ts`).
 */
import { findTypes, readShape } from '../../../shared/atto/analyse';
import type { AttoAnswer, AttoRequest } from '../../../shared/atto/contract';

/** `ready`: the worker is loaded; the time of a check counts from here and not from the download. */
export type FromWorker = AttoAnswer | { kind: 'ready' };

/** All answers of one request, in order. */
export function answer(req: AttoRequest, send: (a: AttoAnswer) => void): void {
  try {
    const shape = readShape(req);
    send({ run: req.run, kind: 'shape', shape });
    send(findTypes(req, shape));
  } catch (e) {
    send({ run: req.run, kind: 'failed', message: e instanceof Error ? e.message : String(e) });
  }
}

/** The page's own types stand for the worker's: `self` has these two in both. */
interface WorkerScope {
  onmessage: ((e: { data: AttoRequest }) => void) | null;
  postMessage(message: FromWorker): void;
}

if (typeof document === 'undefined' && typeof self !== 'undefined') {
  const scope = self as unknown as WorkerScope;
  scope.onmessage = (e) => answer(e.data, (a) => scope.postMessage(a));
  scope.postMessage({ kind: 'ready' });
}
