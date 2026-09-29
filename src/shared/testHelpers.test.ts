import { cpuMs, danglingLinks, invariantProblems, makeRng, mkGraph, mkNode, mulberry32, rawWire, resolveRaw } from './testHelpers';

describe('mulberry32 / makeRng', () => {
  it('is deterministic per seed and in [0, 1)', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const xs = Array.from({ length: 100 }, () => a());
    expect(xs).toEqual(Array.from({ length: 100 }, () => b()));
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
    expect(mulberry32(43)()).not.toBe(xs[0]);
  });

  it('int / pick / chance stay in range', () => {
    const rng = makeRng(7);
    for (let i = 0; i < 200; i++) {
      expect(rng.int(3)).toBeLessThan(3);
      expect(['a', 'b']).toContain(rng.pick(['a', 'b']));
      expect(rng.chance(0)).toBe(false);
    }
  });
});

describe('invariantProblems', () => {
  it('accepts a symmetric graph', () => {
    const g = rawWire(mkGraph([mkNode('a', 't', [], ['o']), mkNode('b', 't', ['i'], [])]), ['a.o', 'b.i']);
    expect(invariantProblems(g, new Set())).toEqual([]);
    expect(resolveRaw(g, 'b.i', 'output')?.index).toBe(0);
  });

  it('detects duplicate ids, asymmetric links, duplicate strings and unexpected dangling links', () => {
    const g = mkGraph([mkNode('a', 't', [], ['o']), mkNode('b', 't', ['i'], []), mkNode('a', 't')]);
    g.nodes[0].outputs[0].connection.push('b.i', 'b.i', 'ghost.x');
    const problems = invariantProblems(g, new Set());
    expect(problems.some((p) => p.startsWith('duplicate id'))).toBe(true);
    expect(problems.some((p) => p.startsWith('asymmetric'))).toBe(true);
    expect(problems.some((p) => p.startsWith('duplicate link strings'))).toBe(true);
    expect(problems.some((p) => p.startsWith('unexpected dangling'))).toBe(true);
    expect(invariantProblems(g, new Set(['ghost.x'])).some((p) => p.startsWith('unexpected dangling'))).toBe(false);
  });
});

describe('danglingLinks', () => {
  it('lists unresolvable links (unknown node or port, wrong direction, malformed) per occurrence', () => {
    const g = rawWire(mkGraph([mkNode('a', 't', ['i'], ['o']), mkNode('b', 't', ['i'], [])]), ['a.o', 'b.i']);
    expect(danglingLinks(g)).toEqual([]);
    g.nodes[0].outputs[0].connection.push('ghost.x', 'b.nope', 'b.#3', 'a.o', 'garbage');
    g.nodes[1].inputs[0].connection.push('ghost.x');
    expect(danglingLinks(g)).toEqual([
      'a.output0: ghost.x',
      'a.output0: b.nope',
      'a.output0: b.#3',
      'a.output0: a.o',
      'a.output0: garbage',
      'b.input0: ghost.x',
    ]);
  });
});

describe('cpuMs (performance budgets that hold on a loaded machine)', () => {
  const work = (): number => {
    let x = 0;
    for (let i = 0; i < 3_000_000; i++) x = (x + i * 7) % 1_000_003;
    return x;
  };
  /** Block this thread for `ms` without using CPU (what being descheduled looks like to a wall clock). */
  const block = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

  it('warms up once, then runs `runs` times and returns the last result', () => {
    let calls = 0;
    const r = cpuMs(() => ++calls, { runs: 4 });
    expect(calls).toBe(5);
    expect(r.result).toBe(5);
    expect(r.ms).toBeGreaterThanOrEqual(0);
  });

  it('reports the best run, so one slow (interrupted) run does not fail a budget', () => {
    let call = 0;
    const heavy = cpuMs(work, { runs: 1 }).ms;
    const mixed = cpuMs(() => (++call === 4 ? 0 : work()), { runs: 5 }).ms;
    expect(heavy).toBeGreaterThan(0);
    expect(mixed).toBeLessThan(heavy / 2);
  });

  const hasThreadClock = typeof (globalThis as { process?: { threadCpuUsage?: unknown } }).process?.threadCpuUsage === 'function';
  it.runIf(hasThreadClock)('does not count time the thread spends blocked or descheduled (thread CPU clock)', () => {
    const { ms, clock } = cpuMs(() => block(120), { runs: 1 });
    expect(clock).toBe('thread-cpu');
    expect(ms).toBeLessThan(60);
  });

  it('falls back to a wall clock where the runtime has no thread CPU clock', () => {
    const r = cpuMs(() => block(30), { runs: 2, threadCpu: null });
    expect(r.clock).toBe('wall');
    expect(r.ms).toBeGreaterThanOrEqual(25);
  });
});
