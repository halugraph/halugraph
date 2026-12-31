/**
 * The page's side of the check worker (docs/spec.md §15.3): one worker, one file at a time, the most wanted file first. A check that is replaced,
 * no longer wanted or over its time ends with its worker, because nothing else can end it. The next check starts a new one.
 */
import type { AttoAnswer, AttoRequest, AttoStop } from '../../../shared/atto/contract';
import type { FromWorker } from './checkWorker';

/** What is used of a `Worker` (tests give their own). */
export interface WorkerLike {
  onmessage: ((e: { data: FromWorker }) => void) | null;
  onerror: ((e: { message?: string; preventDefault?(): void }) => void) | null;
  postMessage(req: AttoRequest): void;
  terminate(): void;
}

export interface Check {
  /** `run` is given by the client. Made when the check starts, so that it has the newest `last` and `seen`. */
  request(): Omit<AttoRequest, 'run'>;
  budgetMs: number;
  onAnswer(a: Exclude<AttoAnswer, { kind: 'failed' }>): void;
  onStop(why: AttoStop): void;
}

export interface CheckClient {
  /** Check `file` as soon as it is its turn. Replaces a check of the same file, also one that runs. */
  check(file: string, check: Check): void;
  cancel(file: string): void;
  /** `rank` gives other answers now. */
  reorder(): void;
}

/** Time for the worker's own code to arrive. */
export const LOAD_MS = 30_000;

const startWorker = (): WorkerLike => new Worker(new URL('./checkWorker.ts', import.meta.url), { type: 'module' }) as unknown as WorkerLike;

/** `rank`: 0 is the file in front; larger numbers wait longer. */
export function createCheckClient(rank: (file: string) => number, makeWorker: () => WorkerLike = startWorker): CheckClient {
  const waiting = new Map<string, Check>();
  let running: { file: string; check: Check; run: number } | null = null;
  let worker: WorkerLike | null = null;
  let ready = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let runs = 0;

  const endWorker = () => {
    clearTimeout(timer);
    if (worker) {
      worker.onmessage = worker.onerror = null;
      worker.terminate();
    }
    worker = null;
    ready = false;
    running = null;
  };

  const stop = (why: AttoStop) => {
    const stopped = running?.check;
    endWorker();
    stopped?.onStop(why);
    next();
  };

  const send = () => {
    if (!running || !worker || !ready) return;
    clearTimeout(timer);
    timer = setTimeout(() => stop('time'), running.check.budgetMs);
    worker.postMessage({ run: running.run, ...running.check.request() });
  };

  const onMessage = (a: FromWorker) => {
    if (a.kind === 'ready') {
      ready = true;
      clearTimeout(timer);
      return send();
    }
    if (!running || a.run !== running.run) return;
    if (a.kind === 'failed') {
      console.warn('halugraph: the atto checker broke down', a.message);
      return stop('crash');
    }
    const { check } = running;
    if (a.kind === 'report') {
      clearTimeout(timer);
      running = null;
    }
    check.onAnswer(a);
    if (a.kind === 'report') next();
  };

  const load = () => {
    try {
      worker = makeWorker();
    } catch (e) {
      console.warn('halugraph: the atto checker could not start', e);
      return stop('crash');
    }
    worker.onmessage = (e) => onMessage(e.data);
    worker.onerror = (e) => {
      e.preventDefault?.();
      console.warn('halugraph: the atto checker broke down', e.message ?? '');
      stop('crash');
    };
    timer = setTimeout(() => stop('crash'), LOAD_MS);
  };

  const next = () => {
    if (running || !waiting.size) return;
    const [file, check] = [...waiting].reduce((a, b) => (rank(b[0]) < rank(a[0]) ? b : a));
    waiting.delete(file);
    running = { file, check, run: ++runs };
    if (worker) send();
    else load();
  };

  const reorder = () => {
    const now = running;
    if (now && [...waiting.keys()].some((f) => rank(f) < rank(now.file))) {
      if (ready) endWorker();
      else running = null;
      waiting.set(now.file, now.check);
    }
    next();
  };

  const drop = (file: string) => {
    waiting.delete(file);
    if (running?.file !== file) return;
    if (ready) endWorker();
    else running = null; // its code is still on the way: the next check can have it
  };

  return {
    check(file, check) {
      drop(file);
      waiting.set(file, check);
      reorder();
    },
    cancel(file) {
      drop(file);
      next();
    },
    reorder,
  };
}
