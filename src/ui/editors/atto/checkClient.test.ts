import type { AttoAnswer, AttoRequest } from '../../../shared/atto/contract';
import { LOAD_MS, createCheckClient, type Check, type WorkerLike } from './checkClient';
import { answer } from './checkWorker';

class FakeWorker implements WorkerLike {
  onmessage: WorkerLike['onmessage'] = null;
  onerror: WorkerLike['onerror'] = null;
  got: AttoRequest[] = [];
  ended = false;
  postMessage(req: AttoRequest) {
    this.got.push(structuredClone(req));
  }
  terminate() {
    this.ended = true;
  }
  ready() {
    this.onmessage?.({ data: { kind: 'ready' } });
  }
  /** Really checks the last request. */
  work() {
    answer(this.got.at(-1)!, (a) => this.onmessage?.({ data: structuredClone(a) }));
  }
}

const program = (n: number) => `atto core 1\nunit t\n\nfn f(x)\n  return x + ${n}\n`;

function setup(rank: (f: string) => number = () => 0) {
  const workers: FakeWorker[] = [];
  const client = createCheckClient(rank, () => {
    workers.push(new FakeWorker());
    return workers.at(-1)!;
  });
  const log: string[] = [];
  const job = (name: string, n = 1): Check => ({
    budgetMs: 10_000,
    request: () => ({ version: `${n}`, text: program(n), last: null, seen: null }),
    onAnswer: (a: Exclude<AttoAnswer, { kind: 'failed' }>) => log.push(`${name} ${a.kind}`),
    onStop: (why) => log.push(`${name} ${why}`),
  });
  return { workers, client, log, job };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('one worker checks one file after the other: shape, then report', () => {
  const { workers, client, log, job } = setup();
  client.check('a', job('a'));
  client.check('b', job('b'));
  expect(workers).toHaveLength(1);
  expect(workers[0].got).toEqual([]);
  workers[0].ready();
  expect(workers[0].got).toHaveLength(1);
  workers[0].work();
  workers[0].work();
  expect(log).toEqual(['a shape', 'a report', 'b shape', 'b report']);
  expect(workers).toHaveLength(1);
  expect(workers[0].got.map((r) => r.run)).toEqual([1, 2]);
  vi.advanceTimersByTime(100_000);
  expect(log).toHaveLength(4);
});

it('over the time: the worker is ended, the file is told, the next file gets a new worker', () => {
  const { workers, client, log, job } = setup();
  client.check('slow', job('slow'));
  client.check('b', job('b'));
  // the download does not count
  vi.advanceTimersByTime(20_000);
  workers[0].ready();
  vi.advanceTimersByTime(9_999);
  expect(log).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(log).toEqual(['slow time']);
  expect(workers[0].ended).toBe(true);
  expect(workers[0].onmessage).toBeNull();
  workers[1].ready();
  workers[1].work();
  expect(log).toEqual(['slow time', 'b shape', 'b report']);
});

it('a newer text ends the check of the older one', () => {
  const { workers, client, log, job } = setup();
  client.check('a', job('old', 1));
  workers[0].ready();
  client.check('a', job('new', 2));
  expect(workers[0].ended).toBe(true);
  workers[1].ready();
  expect(workers[1].got[0].text).toBe(program(2));
  workers[1].work();
  expect(log).toEqual(['new shape', 'new report']);
});

it('a worker that is still loading is kept for the next check', () => {
  const { workers, client, log, job } = setup();
  client.check('a', job('a'));
  client.cancel('a');
  client.check('b', job('b'));
  expect(workers).toHaveLength(1);
  workers[0].ready();
  workers[0].work();
  expect(log).toEqual(['b shape', 'b report']);
});

it('the file on screen goes first, also before one that is being checked', () => {
  let front = 'a';
  const { workers, client, log, job } = setup((f) => (f === front ? 0 : 1));
  client.check('a', job('a'));
  workers[0].ready();
  client.check('b', job('b'));
  client.check('c', job('c'));
  front = 'c';
  client.reorder();
  expect(workers[0].ended).toBe(true);
  for (let i = 0; i < 3; i++) {
    if (i === 0) workers[1].ready();
    workers[1].work();
  }
  expect(log.filter((l) => l.endsWith('report'))[0]).toBe('c report');
  expect(log.filter((l) => l.endsWith('report')).sort()).toEqual(['a report', 'b report', 'c report']);
});

it('a checker that breaks down, does not load or cannot start is told as a crash', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { workers, client, log, job } = setup();
  client.check('a', job('a'));
  workers[0].ready();
  workers[0].onmessage?.({ data: { run: 1, kind: 'failed', message: 'stack' } });
  client.check('b', job('b'));
  workers[1].onerror?.({ message: 'blocked' });
  client.check('c', job('c'));
  vi.advanceTimersByTime(LOAD_MS);
  expect(log).toEqual(['a crash', 'b crash', 'c crash']);
  const none = createCheckClient(() => 0, () => {
    throw new Error('no workers here');
  });
  none.check('d', job('d'));
  expect(log.at(-1)).toBe('d crash');
  expect(warn).toHaveBeenCalled();
});

it('answers of a check that is no longer wanted are dropped', () => {
  const { workers, client, log, job } = setup();
  client.check('a', job('a'));
  workers[0].ready();
  const late = workers[0].onmessage;
  client.cancel('a');
  late?.({ data: { run: 1, kind: 'shape', shape: { unit: '', functions: [], wires: [], cut: 0 } } });
  expect(log).toEqual([]);
});

it('a text that the checker cannot take gives `failed` and no exception', () => {
  const out: AttoAnswer[] = [];
  answer({ run: 3, version: 'x', text: null as unknown as string, last: null, seen: null }, (a) => out.push(a));
  expect(out).toEqual([expect.objectContaining({ run: 3, kind: 'failed' })]);
});
