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

  /**
   * A virtual thread CPU clock that ticks like Windows' (GetThreadTimes: 15.625 ms steps, measured on the
   * M4 machine: 15000 / 16000 µs). `spend(ms)` is the CPU a call uses; reads only see whole ticks.
   */
  function coarseClock(tickMs = 15.625) {
    let t = 0;
    const clock = () => {
      const us = Math.floor(t / tickMs) * tickMs * 1000;
      return { user: us, system: 0 };
    };
    return { clock, spend: (ms: number) => void (t += ms), resolutionMs: tickMs };
  }

  it('warms up once, then measures `runs` times and returns the last result', () => {
    let calls = 0;
    const r = cpuMs(() => ++calls, { runs: 4 });
    expect(calls).toBeGreaterThanOrEqual(5);
    expect(r.result).toBe(calls);
    expect(r.ms).toBeGreaterThanOrEqual(0);
  });

  it('a call shorter than the clock\'s tick is repeated until the clock can measure it (Windows: 15.6 ms ticks)', () => {
    // the M4 Windows failure: 3 M loop iterations (~10 ms) measured 0 ms on GetThreadTimes' clock
    for (const cost of [0.3, 3, 10, 15, 40]) {
      const c = coarseClock();
      const r = cpuMs(() => c.spend(cost), { runs: 3, threadCpu: c.clock, resolutionMs: c.resolutionMs });
      expect(r.clock).toBe('thread-cpu');
      expect(r.ms, `a ${cost} ms call`).toBeGreaterThan(cost * 0.9);
      expect(r.ms, `a ${cost} ms call`).toBeLessThan(cost * 1.1 + 0.01);
    }
  });

  it('a regression is never hidden by a coarse clock (the best run of whole ticks used to read 0 or one tick)', () => {
    // 25 ms per call on a 15.6 ms clock read 15.6 on a lucky run: a 20 ms budget passed
    const c = coarseClock();
    expect(cpuMs(() => c.spend(25), { runs: 5, threadCpu: c.clock, resolutionMs: c.resolutionMs }).ms).toBeGreaterThan(20);
  });

  it('reports the best run, so one slow run (GC, an interrupt charged to the thread) does not fail a budget', () => {
    const c = coarseClock(0.001);
    let call = 0;
    // every call costs 5 ms, except a 200 ms stall in the second measured run (call 1 is the warm-up)
    const r = cpuMs(() => c.spend(++call === 3 ? 200 : 5), { runs: 5, threadCpu: c.clock, resolutionMs: c.resolutionMs });
    expect(call).toBe(6);
    expect(r.ms).toBeGreaterThan(4.5);
    expect(r.ms).toBeLessThan(5.5);
  });

  it('measures real work above zero on this machine\'s own clock', () => {
    expect(cpuMs(work, { runs: 2 }).ms).toBeGreaterThan(0);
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
