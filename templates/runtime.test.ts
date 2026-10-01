/**
 * Tests for hlg-runtime.ts — the tiny typed dataflow runtime every compiled halugraph app uses
 * (templates/project/process/templates/vite-app/src/hlg-runtime.ts). Node environment:
 * browser APIs (requestAnimationFrame, AudioContext, localStorage) are stubbed per test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BANG,
  HLG_RUNTIME_VERSION,
  clamp,
  createApp,
  createGraph,
  graphInput,
  graphOutput,
  isBang,
  lerp,
  mapRange,
  mtof,
  subgraph,
  toNumber,
} from './project/process/templates/vite-app/src/hlg-runtime.ts';

type Info = { from: string | null; port: string | null; slot: number; event: boolean };
type Ctx = {
  id: string;
  meta: Record<string, unknown>;
  app: ReturnType<typeof createApp>;
  graph: ReturnType<typeof createGraph>;
  emit: (port: string, value: unknown, opts?: { replay?: boolean }) => void;
  bang: (port: string) => void;
  lastValue: (port: string) => unknown;
  onDispose: (fn: () => void) => void;
  onFrame: (cb: (t: number, dt: number, frame: number) => void) => () => void;
};

/** A node factory that records everything it receives. */
function recorder(log: Array<[string, unknown, Info]>) {
  return (ctx: Ctx) => ({
    inputs: new Proxy(
      {},
      {
        get: (_t, port: string) => (value: unknown, info: Info) => log.push([`${ctx.id}.${port}`, value, info]),
        has: () => true,
      },
    ),
  });
}

/** A node that exposes its ctx so tests can emit from outside. */
function source() {
  let ctx!: Ctx;
  const factory = (c: Ctx) => {
    ctx = c;
    return {};
  };
  return { factory, emit: (port: string, v: unknown, o?: { replay?: boolean }) => ctx.emit(port, v, o), bang: (p: string) => ctx.bang(p), get ctx() { return ctx; } };
}

const flushMicrotasks = () => new Promise<void>((r) => queueMicrotask(r));
const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('module surface', () => {
  it('exports a version and BANG', () => {
    expect(typeof HLG_RUNTIME_VERSION).toBe('string');
    expect(isBang(BANG)).toBe(true);
    expect(isBang({ bang: true })).toBe(false);
    expect(isBang(undefined)).toBe(false);
    expect(Object.isFrozen(BANG)).toBe(true);
  });

  it('every export is documented in the vite-app README (the agent reads that, not the source)', async () => {
    const runtime = await import('./project/process/templates/vite-app/src/hlg-runtime.ts');
    const fs = await import('node:fs');
    const readme = fs.readFileSync(new URL('./project/process/templates/vite-app/README.md', import.meta.url), 'utf8');
    expect(HLG_RUNTIME_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    // 1.1.0 added svg(), node-scoped frame/listener errors, touch activation; 2.0.0 is the TypeScript port
    // (same behaviour, typed API) — node modules of 1.x compiles are JavaScript and are not reused.
    expect(Number(HLG_RUNTIME_VERSION.split('.')[0])).toBeGreaterThanOrEqual(2);
    for (const name of Object.keys(runtime)) {
      if (name === 'HLG_RUNTIME_VERSION') continue;
      expect(readme, `README does not document ${name}`).toMatch(new RegExp(`\`${name}[(\`]`));
    }
  });

  it('every exported type is documented in the vite-app README, and the runtime has no `any`', async () => {
    const fs = await import('node:fs');
    const source = fs.readFileSync(new URL('./project/process/templates/vite-app/src/hlg-runtime.ts', import.meta.url), 'utf8');
    const readme = fs.readFileSync(new URL('./project/process/templates/vite-app/README.md', import.meta.url), 'utf8');
    const types = [...source.matchAll(/^export (?:type|interface) (\w+)/gm)].map((m) => m[1]);
    expect(types).toEqual(expect.arrayContaining(['NodeFactory', 'NodeContext', 'NodeInstance', 'AppServices', 'Graph', 'GraphFactory', 'DeliveryInfo', 'Bang']));
    for (const name of types) expect(readme, `README does not document the type ${name}`).toMatch(new RegExp(`\`${name}[<\`]`));
    // Generated code must not use `any`; neither does the runtime it imitates.
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    expect(code).not.toMatch(/\bany\b|@ts-(ignore|nocheck|expect-error)/);
  });

  it('every exported declaration and every member of an exported interface has TSDoc (editor hovers)', async () => {
    const fs = await import('node:fs');
    const lines = fs.readFileSync(new URL('./project/process/templates/vite-app/src/hlg-runtime.ts', import.meta.url), 'utf8').split('\n');
    const undocumented: string[] = [];
    const documented = (i: number) => {
      let j = i - 1;
      while (j >= 0 && lines[j].trim() === '') j--;
      return j >= 0 && lines[j].trim().endsWith('*/');
    };
    let inInterface: string | null = null;
    lines.forEach((line, i) => {
      const exported = /^export (?:const|function|type|interface) (\w+)/.exec(line);
      if (exported && !documented(i) && !(line.startsWith('export function') && lines[i - 1].startsWith('export function'))) undocumented.push(exported[1]);
      const iface = /^export interface (\w+)/.exec(line);
      if (iface) inInterface = iface[1];
      else if (inInterface && line === '}') inInterface = null;
      // members: two-space indented properties/methods (call signatures of an overloaded interface are documented on the interface)
      else if (inInterface && /^ {2}(readonly )?[A-Za-z_[]/.test(line) && !documented(i)) undocumented.push(`${inInterface}.${line.trim().replace(/^readonly /, '').split(/[(:<?]/)[0]}`);
    });
    expect(undocumented).toEqual([]);
  });
});

describe('createGraph: delivery', () => {
  it('delivers emitted values synchronously with source info', () => {
    const log: Array<[string, unknown, Info]> = [];
    const src = source();
    const g = createGraph({ name: 't' });
    g.add('a', src.factory).add('b', recorder(log));
    g.connect('a', 'out', 'b', 'in');
    src.emit('out', 42);
    expect(log).toEqual([['b.in', 42, { from: 'a', port: 'out', slot: 0, event: false }]]);
  });

  it('fans out to every connection in connect order', () => {
    const log: Array<[string, unknown, Info]> = [];
    const src = source();
    const g = createGraph();
    g.add('a', src.factory).add('b', recorder(log)).add('c', recorder(log));
    g.connect('a', 'out', 'c', 'x');
    g.connect('a', 'out', 'b', 'y');
    src.emit('out', 'v');
    expect(log.map((l) => l[0])).toEqual(['c.x', 'b.y']);
  });

  it('fans in with stable slots in connect order', () => {
    const log: Array<[string, unknown, Info]> = [];
    const s1 = source();
    const s2 = source();
    const g = createGraph();
    g.add('s1', s1.factory).add('s2', s2.factory).add('out', recorder(log));
    g.connect('s2', 'element', 'out', 'content');
    g.connect('s1', 'element', 'out', 'content');
    s1.emit('element', 'one');
    s2.emit('element', 'two');
    expect(log.map(([, v, i]) => [v, i.from, i.slot])).toEqual([
      ['one', 's1', 1],
      ['two', 's2', 0],
    ]);
  });

  it('replays the last value to late connections', () => {
    const log: Array<[string, unknown, Info]> = [];
    const src = source();
    const g = createGraph();
    g.add('a', src.factory).add('b', recorder(log));
    src.emit('out', 1);
    src.emit('out', 2);
    expect(log).toEqual([]);
    expect(g.lastValue('a', 'out')).toBe(2);
    g.connect('a', 'out', 'b', 'in');
    expect(log.map((l) => l[1])).toEqual([2]);
  });

  it('delivers falsy values (0, "", false, null) and replays them', () => {
    const log: Array<[string, unknown, Info]> = [];
    const src = source();
    const g = createGraph();
    g.add('a', src.factory).add('b', recorder(log));
    g.connect('a', 'out', 'b', 'in');
    for (const v of [0, '', false, null]) src.emit('out', v);
    expect(log.map((l) => l[1])).toEqual([0, '', false, null]);
    g.add('c', recorder(log));
    g.connect('a', 'out', 'c', 'in');
    expect(log.at(-1)?.[1]).toBe(null);
  });

  it('does not replay bangs or emits with replay:false', () => {
    const log: Array<[string, unknown, Info]> = [];
    const src = source();
    const g = createGraph();
    g.add('a', src.factory).add('b', recorder(log));
    g.connect('a', 'clicked', 'b', 'in');
    src.bang('clicked');
    expect(log).toHaveLength(1);
    expect(isBang(log[0][1])).toBe(true);
    expect(log[0][2].event).toBe(true);
    src.emit('once', 'x', { replay: false });
    g.add('c', recorder(log));
    g.connect('a', 'clicked', 'c', 'in');
    g.connect('a', 'once', 'c', 'in');
    expect(log).toHaveLength(1);
    expect(g.lastValue('a', 'clicked')).toBeUndefined();
  });

  it('ignores duplicate connections', () => {
    const log: Array<[string, unknown, Info]> = [];
    const src = source();
    const g = createGraph();
    g.add('a', src.factory).add('b', recorder(log));
    g.connect('a', 'out', 'b', 'in');
    g.connect('a', 'out', 'b', 'in');
    src.emit('out', 1);
    expect(log).toHaveLength(1);
  });

  it('disconnect stops delivery and reports whether a wire existed', () => {
    const log: Array<[string, unknown, Info]> = [];
    const src = source();
    const g = createGraph();
    g.add('a', src.factory).add('b', recorder(log));
    g.connect('a', 'out', 'b', 'in');
    expect(g.disconnect('a', 'out', 'b', 'in')).toBe(true);
    expect(g.disconnect('a', 'out', 'b', 'in')).toBe(false);
    src.emit('out', 1);
    expect(log).toEqual([]);
  });

  it('send() injects a value into a node input from outside', () => {
    const log: Array<[string, unknown, Info]> = [];
    const g = createGraph();
    g.add('b', recorder(log));
    g.send('b', 'in', 'hello');
    expect(log).toEqual([['b.in', 'hello', { from: null, port: null, slot: -1, event: false }]]);
  });

  it('handles unicode and spaces in port names', () => {
    const log: Array<[string, unknown, Info]> = [];
    const src = source();
    const g = createGraph();
    g.add('a', src.factory).add('b', recorder(log));
    g.connect('a', 'größe out', 'b', '入力 port');
    src.emit('größe out', '✨');
    expect(log[0][0]).toBe('b.入力 port');
    expect(log[0][1]).toBe('✨');
  });

  it('delivers a diamond synchronously (no false re-entrancy)', () => {
    const log: Array<[string, unknown, Info]> = [];
    const src = source();
    const g = createGraph();
    const relay = (ctx: Ctx) => ({ inputs: { in: (v: unknown) => ctx.emit('out', v) } });
    g.add('a', src.factory).add('b', relay).add('c', relay).add('d', recorder(log));
    g.connect('a', 'out', 'b', 'in');
    g.connect('a', 'out', 'c', 'in');
    g.connect('b', 'out', 'd', 'in');
    g.connect('c', 'out', 'd', 'in');
    src.emit('out', 7);
    expect(log.map((l) => [l[1], l[2].from])).toEqual([
      [7, 'b'],
      [7, 'c'],
    ]);
  });
});

describe('createGraph: re-entrancy and feedback', () => {
  it('defers re-entrant sends to a microtask instead of recursing', async () => {
    const seen: number[] = [];
    let depth = 0;
    let maxDepth = 0;
    const g = createGraph();
    g.add('loop', (ctx: Ctx) => ({
      inputs: {
        in: (v: number) => {
          depth++;
          maxDepth = Math.max(maxDepth, depth);
          seen.push(v);
          if (v < 5) ctx.emit('out', v + 1);
          depth--;
        },
      },
    }));
    g.connect('loop', 'out', 'loop', 'in');
    g.send('loop', 'in', 0);
    expect(seen).toEqual([0]);
    for (let i = 0; i < 10; i++) await flushMicrotasks();
    expect(seen).toEqual([0, 1, 2, 3, 4, 5]);
    expect(maxDepth).toBe(1);
  });

  it('handles a two-node cycle without stack overflow', async () => {
    const values: number[] = [];
    const g = createGraph();
    g.add('a', (ctx: Ctx) => ({ inputs: { in: (v: number) => { values.push(v); if (v < 20000) ctx.emit('out', v + 1); } } }));
    g.add('b', (ctx: Ctx) => ({ inputs: { in: (v: number) => ctx.emit('out', v + 1) } }));
    g.connect('a', 'out', 'b', 'in');
    g.connect('b', 'out', 'a', 'in');
    expect(() => g.send('a', 'in', 0)).not.toThrow();
    for (let i = 0; i < 50 && values.at(-1)! < 20000; i++) await tick();
    expect(values.at(-1)).toBe(20000);
    g.dispose();
  });

  it('an endless feedback loop does not starve the event loop and stops on dispose', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let count = 0;
    const g = createGraph({ maxDeferred: 100 });
    g.add('a', (ctx: Ctx) => ({ inputs: { in: (v: number) => { count++; ctx.emit('out', v + 1); } } }));
    g.connect('a', 'out', 'a', 'in');
    g.send('a', 'in', 0);
    let timerFired = false;
    setTimeout(() => (timerFired = true), 0);
    await tick(5);
    expect(timerFired).toBe(true);
    expect(count).toBeGreaterThan(100);
    expect(warn).toHaveBeenCalledTimes(1);
    g.dispose();
    const frozen = count;
    await tick(5);
    expect(count).toBe(frozen);
  });
});

describe('createGraph: lifecycle', () => {
  it('start() runs node starts once, in add order', () => {
    const order: string[] = [];
    const g = createGraph();
    for (const id of ['x', 'y', 'z']) g.add(id, () => ({ start: () => order.push(id) }));
    g.start();
    g.start();
    expect(order).toEqual(['x', 'y', 'z']);
    expect(g.started).toBe(true);
  });

  it('nodes added after start() are started immediately', () => {
    const order: string[] = [];
    const g = createGraph();
    g.start();
    g.add('late', () => ({ start: () => order.push('late') }));
    expect(order).toEqual(['late']);
  });

  it('dispose() runs disposers in reverse order once and silences the graph', () => {
    const order: string[] = [];
    const log: Array<[string, unknown, Info]> = [];
    const src = source();
    const g = createGraph();
    g.add('a', (ctx: Ctx) => {
      ctx.onDispose(() => order.push('a.onDispose'));
      return src.factory(ctx);
    });
    g.add('b', (ctx: Ctx) => ({ ...recorder(log)(ctx), dispose: () => order.push('b.dispose') }));
    g.add('c', () => ({ dispose: () => order.push('c.dispose') }));
    g.connect('a', 'out', 'b', 'in');
    g.start();
    g.dispose();
    g.dispose();
    expect(order).toEqual(['c.dispose', 'b.dispose', 'a.onDispose']);
    expect(g.disposed).toBe(true);
    src.emit('out', 1);
    g.send('b', 'in', 2);
    expect(log).toEqual([]);
    g.start();
  });

  it('dispose() drops deferred deliveries', async () => {
    const seen: number[] = [];
    const g = createGraph();
    g.add('loop', (ctx: Ctx) => ({ inputs: { in: (v: number) => { seen.push(v); ctx.emit('out', v + 1); } } }));
    g.connect('loop', 'out', 'loop', 'in');
    g.send('loop', 'in', 0);
    g.dispose();
    await tick();
    expect(seen).toEqual([0]);
  });

  it('factories may return nothing', () => {
    const g = createGraph();
    expect(() => g.add('empty', () => undefined)).not.toThrow();
    expect(() => g.start()).not.toThrow();
    expect(() => g.dispose()).not.toThrow();
  });

  it('ctx exposes id, meta, app, graph and lastValue', () => {
    const app = createApp({ name: 'ctx-test' });
    const g = createGraph({ app, name: 'main' });
    let seen!: Ctx;
    g.add('n1', (ctx: Ctx) => { seen = ctx; ctx.emit('v', 3); return {}; }, { type: 'ui/slider', action: 'A slider' });
    expect(seen.id).toBe('n1');
    expect(seen.meta).toEqual({ type: 'ui/slider', action: 'A slider' });
    expect(seen.app).toBe(app);
    expect(seen.graph).toBe(g);
    expect(seen.lastValue('v')).toBe(3);
    expect(g.app).toBe(app);
    expect(g.name).toBe('main');
    expect(g.nodeIds()).toEqual(['n1']);
  });
});

describe('createGraph: errors', () => {
  it('rejects duplicate ids and unknown nodes in connect', () => {
    const g = createGraph();
    g.add('a', () => ({}));
    expect(() => g.add('a', () => ({}))).toThrow(/duplicate node id "a"/);
    expect(() => g.connect('a', 'out', 'nope', 'in')).toThrow(/unknown node "nope"/);
    expect(() => g.connect('nope', 'out', 'a', 'in')).toThrow(/unknown node "nope"/);
    expect(() => g.add('', () => ({}))).toThrow(/id/);
    expect(() => g.add('x', 'not a function' as never)).toThrow(/factory/);
  });

  it('warns (once) when a wire targets an input without a handler', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const src = source();
    const g = createGraph();
    g.add('a', src.factory).add('b', () => ({ inputs: {} }));
    g.connect('a', 'out', 'b', 'missing');
    src.emit('out', 1);
    src.emit('out', 2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/b.*missing/);
  });

  it('a throwing handler is reported and does not stop other deliveries', () => {
    const errors: Array<[unknown, unknown]> = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    app.onError((err: unknown, context: unknown) => errors.push([err, context]));
    const log: Array<[string, unknown, Info]> = [];
    const src = source();
    const g = createGraph({ app });
    g.add('a', src.factory);
    g.add('bad', () => ({ inputs: { in: () => { throw new Error('boom'); } } }));
    g.add('good', recorder(log));
    g.connect('a', 'out', 'bad', 'in');
    g.connect('a', 'out', 'good', 'in');
    src.emit('out', 1);
    expect(log).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(String(errors[0][0])).toMatch(/boom/);
    expect(errors[0][1]).toMatchObject({ node: 'bad', port: 'in' });
  });

  it('a throwing factory or start() is reported; the rest of the graph still works', () => {
    const errors: unknown[] = [];
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    app.onError((err: unknown) => errors.push(err));
    const started: string[] = [];
    const g = createGraph({ app });
    g.add('broken', () => { throw new Error('factory failed'); });
    g.add('bad-start', () => ({ start: () => { throw new Error('start failed'); } }));
    g.add('ok', () => ({ start: () => started.push('ok') }));
    expect(() => g.connect('broken', 'out', 'ok', 'in')).not.toThrow();
    g.start();
    expect(started).toEqual(['ok']);
    expect(errors.map(String)).toEqual([expect.stringMatching(/factory failed/), expect.stringMatching(/start failed/)]);
  });
});

describe('subgraphs', () => {
  /** inner graph: frequency → (x2) → signal; gate passes through as bang-ish event */
  function doubler({ app }: { app: unknown }) {
    const g = createGraph({ app: app as never, name: 'lib/doubler' });
    g.add('frequency_in', graphInput('frequency'));
    g.add('gate_in', graphInput('gate'));
    g.add('double', (ctx: Ctx) => ({ inputs: { in: (v: number) => ctx.emit('out', v * 2) } }));
    g.add('signal_out', graphOutput('signal'));
    g.add('gate_out', graphOutput('trig'));
    g.connect('frequency_in', 'frequency', 'double', 'in');
    g.connect('double', 'out', 'signal_out', 'signal');
    g.connect('gate_in', 'gate', 'gate_out', 'trig');
    return g;
  }

  it('graphInput/graphOutput default port names are in/out', () => {
    const g = createGraph();
    g.add('i', graphInput());
    g.add('o', graphOutput());
    expect(g.interface).toEqual({ inputs: ['in'], outputs: ['out'] });
  });

  it('a graph exposes its interface in add order and supports input()/onOutput()', () => {
    const g = doubler({ app: createApp() });
    expect(g.interface).toEqual({ inputs: ['frequency', 'gate'], outputs: ['signal', 'trig'] });
    const out: Array<[string, unknown]> = [];
    const off = g.onOutput((name: string, value: unknown) => out.push([name, value]));
    g.input('frequency', 220);
    expect(out).toEqual([['signal', 440]]);
    off();
    g.input('frequency', 1);
    expect(out).toHaveLength(1);
    expect(g.input('unknown-port', 1)).toBe(0);
  });

  it.each([
    ['auto-detected graph factory', (f: typeof doubler) => f],
    ['explicit subgraph() wrapper', (f: typeof doubler) => subgraph(f)],
  ])('a graph factory works as a node (%s)', (_label, wrap) => {
    const log: Array<[string, unknown, Info]> = [];
    const src = source();
    const g = createGraph({ app: createApp() });
    g.add('src', src.factory);
    g.add('voice', wrap(doubler) as never, { type: 'subgraph', graph: 'lib/doubler' });
    g.add('sink', recorder(log));
    g.connect('src', 'hz', 'voice', 'frequency');
    g.connect('voice', 'signal', 'sink', 'in');
    src.emit('hz', 100);
    expect(log.map((l) => [l[1], l[2].from, l[2].port])).toEqual([[200, 'voice', 'signal']]);
  });

  it('instances are independent', () => {
    let instances = 0;
    const counterGraph = ({ app }: { app: unknown }) => {
      const g = createGraph({ app: app as never });
      g.add('in', graphInput('bump'));
      g.add('count', (ctx: Ctx) => { instances++; let n = 0; return { inputs: { in: () => ctx.emit('out', ++n) } }; });
      g.add('out', graphOutput('n'));
      g.connect('in', 'bump', 'count', 'in');
      g.connect('count', 'out', 'out', 'n');
      return g;
    };
    const log: Array<[string, unknown, Info]> = [];
    const g = createGraph();
    g.add('c1', counterGraph as never).add('c2', counterGraph as never).add('sink', recorder(log));
    g.connect('c1', 'n', 'sink', 'a');
    g.connect('c2', 'n', 'sink', 'b');
    g.send('c1', 'bump', BANG);
    g.send('c1', 'bump', BANG);
    g.send('c2', 'bump', BANG);
    expect(instances).toBe(2);
    expect(log.map((l) => [l[0], l[1]])).toEqual([
      ['sink.a', 1],
      ['sink.a', 2],
      ['sink.b', 1],
    ]);
  });

  it('nests three levels deep', () => {
    const inner = ({ app }: { app: unknown }) => {
      const g = createGraph({ app: app as never });
      g.add('i', graphInput('x'));
      g.add('inc', (ctx: Ctx) => ({ inputs: { in: (v: number) => ctx.emit('out', v + 1) } }));
      g.add('o', graphOutput('y'));
      g.connect('i', 'x', 'inc', 'in');
      g.connect('inc', 'out', 'o', 'y');
      return g;
    };
    const middle = ({ app }: { app: unknown }) => {
      const g = createGraph({ app: app as never });
      g.add('i', graphInput('x'));
      g.add('a', inner as never);
      g.add('b', inner as never);
      g.add('o', graphOutput('y'));
      g.connect('i', 'x', 'a', 'x');
      g.connect('a', 'y', 'b', 'x');
      g.connect('b', 'y', 'o', 'y');
      return g;
    };
    const log: Array<[string, unknown, Info]> = [];
    const g = createGraph();
    g.add('m', middle as never).add('sink', recorder(log));
    g.connect('m', 'y', 'sink', 'in');
    g.send('m', 'x', 10);
    expect(log.map((l) => l[1])).toEqual([12]);
  });

  it('starts and disposes inner graphs with the parent', () => {
    const events: string[] = [];
    const inner = ({ app }: { app: unknown }) => {
      const g = createGraph({ app: app as never });
      g.add('n', () => ({ start: () => events.push('start'), dispose: () => events.push('dispose') }));
      return g;
    };
    const g = createGraph();
    g.add('sub', inner as never);
    g.start();
    g.dispose();
    expect(events).toEqual(['start', 'dispose']);
  });

  it('keeps bangs as events across the boundary and replays values emitted during construction', () => {
    const eager = ({ app }: { app: unknown }) => {
      const g = createGraph({ app: app as never });
      g.add('init', (ctx: Ctx) => { ctx.emit('out', 'ready'); return {}; });
      g.add('o', graphOutput('status'));
      g.add('i', graphInput('trigger'));
      g.add('t', graphOutput('bang'));
      g.connect('init', 'out', 'o', 'status');
      g.connect('i', 'trigger', 't', 'bang');
      return g;
    };
    const log: Array<[string, unknown, Info]> = [];
    const g = createGraph();
    g.add('sub', eager as never).add('sink', recorder(log));
    g.connect('sub', 'status', 'sink', 'status');
    expect(log.map((l) => l[1])).toEqual(['ready']);
    g.connect('sub', 'bang', 'sink', 'bang');
    g.send('sub', 'trigger', BANG, { event: true });
    expect(log.at(-1)?.[2].event).toBe(true);
    g.add('late', recorder(log));
    const before = log.length;
    g.connect('sub', 'bang', 'late', 'in');
    expect(log.length).toBe(before);
  });
});

describe('createApp: services', () => {
  it('works without a DOM', () => {
    const app = createApp();
    expect(app.name).toBe('halugraph-app');
    expect(() => app.dispose()).not.toThrow();
  });

  it('state store: get/set/has/delete/subscribe with change detection', () => {
    const app = createApp();
    const seen: unknown[] = [];
    const off = app.state.subscribe('k', (v: unknown) => seen.push(v));
    expect(app.state.get('k')).toBeUndefined();
    expect(app.state.get('k', 'fallback')).toBe('fallback');
    app.state.set('k', 1);
    app.state.set('k', 1);
    app.state.set('k', NaN);
    app.state.set('k', NaN);
    expect(app.state.has('k')).toBe(true);
    app.state.delete('k');
    expect(app.state.has('k')).toBe(false);
    off();
    app.state.set('k', 2);
    expect(seen).toEqual([1, NaN, undefined]);
    expect(app.state.snapshot()).toEqual({ k: 2 });
  });

  it('storage falls back to memory without localStorage', () => {
    const app = createApp({ name: 'mem' });
    expect(app.storage.get('x', 'dflt')).toBe('dflt');
    app.storage.set('x', { a: [1, 'ü'] });
    expect(app.storage.get('x')).toEqual({ a: [1, 'ü'] });
    app.storage.remove('x');
    expect(app.storage.get('x', null)).toBe(null);
  });

  it('storage namespaces keys in localStorage and survives quota/parse errors', () => {
    const store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => { if (v.length > 1000) throw new Error('QuotaExceeded'); store.set(k, v); },
      removeItem: (k: string) => store.delete(k),
    });
    const app = createApp({ name: 'My App' });
    app.storage.set('score', 3);
    expect([...store.keys()]).toEqual(['hlgapp:My App:score']);
    expect(app.storage.get('score')).toBe(3);
    expect(() => app.storage.set('big', 'x'.repeat(2000))).not.toThrow();
    store.set('hlgapp:My App:broken', '{not json');
    expect(app.storage.get('broken', 'fb')).toBe('fb');
  });

  describe('onFrame', () => {
    let callbacks: Array<(t: number) => void>;
    beforeEach(() => {
      callbacks = [];
      vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => { callbacks.push(cb); return callbacks.length; });
      vi.stubGlobal('cancelAnimationFrame', () => {});
    });
    const runFrame = (t: number) => { const cbs = callbacks; callbacks = []; cbs.forEach((cb) => cb(t)); };

    it('runs one shared loop with time, dt (seconds) and frame index', () => {
      const app = createApp();
      const a: number[][] = [];
      const b: number[][] = [];
      app.onFrame((t: number, dt: number, f: number) => a.push([t, dt, f]));
      app.onFrame((t: number, dt: number, f: number) => b.push([t, dt, f]));
      expect(callbacks).toHaveLength(1);
      runFrame(1000);
      runFrame(1016);
      expect(a).toEqual([[1000, 0, 0], [1016, expect.closeTo(0.016, 6), 1]]);
      expect(b).toEqual(a);
    });

    it('stops requesting frames when nobody listens', () => {
      const app = createApp();
      const off = app.onFrame(() => {});
      runFrame(0);
      off();
      runFrame(16);
      expect(callbacks).toHaveLength(0);
    });

    it('reports a throwing frame callback and keeps going', () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const app = createApp();
      const errors: unknown[] = [];
      app.onError((e: unknown) => errors.push(e));
      let good = 0;
      app.onFrame(() => { throw new Error('frame boom'); });
      app.onFrame(() => good++);
      runFrame(0);
      runFrame(16);
      expect(good).toBe(2);
      expect(errors.length).toBeGreaterThanOrEqual(1);
    });

    it('ctx.onFrame unsubscribes when the graph is disposed', () => {
      const app = createApp();
      let frames = 0;
      const g = createGraph({ app });
      g.add('anim', (ctx: Ctx) => { ctx.onFrame(() => frames++); return {}; });
      runFrame(0);
      g.dispose();
      runFrame(16);
      expect(frames).toBe(1);
      expect(callbacks).toHaveLength(0);
    });

    it('app.dispose() stops the loop', () => {
      const app = createApp();
      let frames = 0;
      app.onFrame(() => frames++);
      app.dispose();
      runFrame(0);
      expect(frames).toBe(0);
    });
  });

  it('onFrame falls back to timers without requestAnimationFrame', async () => {
    vi.stubGlobal('requestAnimationFrame', undefined);
    const app = createApp();
    let frames = 0;
    const off = app.onFrame(() => frames++);
    await tick(60);
    off();
    expect(frames).toBeGreaterThan(0);
    const after = frames;
    await tick(40);
    expect(frames).toBe(after);
  });

  describe('audio', () => {
    class FakeAudioContext {
      static created = 0;
      state = 'suspended';
      closed = false;
      constructor() { FakeAudioContext.created++; }
      resume() { this.state = 'running'; return Promise.resolve(); }
      close() { this.closed = true; this.state = 'closed'; return Promise.resolve(); }
    }
    beforeEach(() => { FakeAudioContext.created = 0; });

    it('creates one shared AudioContext lazily', () => {
      vi.stubGlobal('AudioContext', FakeAudioContext);
      const app = createApp();
      expect(FakeAudioContext.created).toBe(0);
      const a = app.audioContext();
      expect(app.audioContext()).toBe(a);
      expect(FakeAudioContext.created).toBe(1);
    });

    it('falls back to webkitAudioContext and explains when Web Audio is missing', () => {
      vi.stubGlobal('AudioContext', undefined);
      vi.stubGlobal('webkitAudioContext', FakeAudioContext);
      expect(createApp().audioContext()).toBeInstanceOf(FakeAudioContext);
      vi.stubGlobal('webkitAudioContext', undefined);
      expect(() => createApp().audioContext()).toThrow(/Web Audio/);
    });

    it('unlockAudio resumes a suspended context; audioRunning reflects state', async () => {
      vi.stubGlobal('AudioContext', FakeAudioContext);
      const app = createApp();
      expect(app.audioRunning).toBe(false);
      await app.unlockAudio();
      expect(FakeAudioContext.created).toBe(0);
      app.audioContext();
      expect(app.audioRunning).toBe(false);
      await app.unlockAudio();
      expect(app.audioRunning).toBe(true);
    });

    it('a user gesture runs queued callbacks once and unlocks audio', async () => {
      vi.stubGlobal('AudioContext', FakeAudioContext);
      const app = createApp();
      const ctx = app.audioContext() as unknown as FakeAudioContext;
      const calls: string[] = [];
      app.onUserGesture(() => calls.push('first'));
      expect(app.hadUserGesture).toBe(false);
      app.notifyUserGesture();
      app.notifyUserGesture();
      app.onUserGesture(() => calls.push('after'));
      await flushMicrotasks();
      expect(calls).toEqual(['first', 'after']);
      expect(ctx.state).toBe('running');
      expect(app.hadUserGesture).toBe(true);
    });

    it('requireUserGesture resolves immediately once a gesture happened (no DOM needed)', async () => {
      const app = createApp();
      app.notifyUserGesture();
      await expect(app.requireUserGesture()).resolves.toBeUndefined();
    });

    it('dispose closes the AudioContext', () => {
      vi.stubGlobal('AudioContext', FakeAudioContext);
      const app = createApp();
      const ctx = app.audioContext() as unknown as FakeAudioContext;
      app.dispose();
      expect(ctx.closed).toBe(true);
    });
  });

  it('reportError logs, notifies listeners, and a listener can unsubscribe', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    const seen: unknown[] = [];
    const off = app.onError((e: unknown) => seen.push(e));
    app.reportError(new Error('x'), { node: 'n' });
    off();
    app.reportError('plain string');
    expect(seen).toHaveLength(1);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('a graph without an explicit app gets its own', () => {
    const g = createGraph();
    expect(g.app).toBeDefined();
    expect(typeof g.app.onFrame).toBe('function');
  });
});

describe('helpers', () => {
  it('clamp / lerp', () => {
    expect(clamp(5, 0, 1)).toBe(1);
    expect(clamp(-5, 0, 1)).toBe(0);
    expect(clamp(0.5, 0, 1)).toBe(0.5);
    expect(clamp(5, 1, 0)).toBe(1);
    expect(lerp(0, 10, 0.25)).toBe(2.5);
  });

  it('mapRange handles inverted and degenerate ranges', () => {
    expect(mapRange(5, 0, 10, 0, 100)).toBe(50);
    expect(mapRange(5, 0, 10, 100, 0)).toBe(50);
    expect(mapRange(0, 0, 10, 100, 0)).toBe(100);
    expect(mapRange(15, 0, 10, 0, 100)).toBe(150);
    expect(mapRange(15, 0, 10, 0, 100, true)).toBe(100);
    expect(mapRange(3, 2, 2, 7, 9)).toBe(7);
  });

  it('mtof converts MIDI notes to Hz', () => {
    expect(mtof(69)).toBe(440);
    expect(mtof(81)).toBeCloseTo(880, 6);
    expect(mtof(60)).toBeCloseTo(261.6256, 3);
  });

  it('toNumber coerces loosely with a fallback', () => {
    expect(toNumber('3.5')).toBe(3.5);
    expect(toNumber(' 7 ')).toBe(7);
    expect(toNumber('abc', 7)).toBe(7);
    expect(toNumber(NaN, 1)).toBe(1);
    expect(toNumber(Infinity, 2)).toBe(2);
    expect(toNumber(true)).toBe(1);
    expect(toNumber(false)).toBe(0);
    expect(toNumber(null, 4)).toBe(4);
    expect(toNumber(undefined)).toBe(0);
    expect(toNumber('', 9)).toBe(9);
    expect(toNumber(BANG, 5)).toBe(5);
  });
});

describe('review fixes: robustness', () => {
  class ResumableAudioContext {
    state = 'suspended';
    resumes = 0;
    resume() { this.resumes++; this.state = 'running'; return Promise.resolve(); }
    close() { this.state = 'closed'; return Promise.resolve(); }
  }

  it('an AudioContext created after the first gesture is resumed right away', async () => {
    vi.stubGlobal('AudioContext', ResumableAudioContext);
    const app = createApp();
    app.notifyUserGesture();
    const ctx = app.audioContext() as unknown as ResumableAudioContext;
    await flushMicrotasks();
    expect(ctx.resumes).toBe(1);
    expect(app.audioRunning).toBe(true);
  });

  it('later gestures resume a context the OS interrupted (iOS)', async () => {
    vi.stubGlobal('AudioContext', ResumableAudioContext);
    const app = createApp();
    const ctx = app.audioContext() as unknown as ResumableAudioContext;
    app.notifyUserGesture();
    await flushMicrotasks();
    ctx.state = 'interrupted';
    app.notifyUserGesture();
    await flushMicrotasks();
    expect(ctx.state).toBe('running');
    expect(ctx.resumes).toBe(2);
  });

  it('a context the app suspended on purpose (after it ran) is not resumed by later gestures', async () => {
    vi.stubGlobal('AudioContext', ResumableAudioContext);
    const app = createApp();
    const ctx = app.audioContext() as unknown as ResumableAudioContext;
    app.notifyUserGesture();
    await flushMicrotasks();
    expect(ctx.state).toBe('running');
    ctx.state = 'suspended'; // e.g. a "pause" toggle called audioContext().suspend()
    app.notifyUserGesture();
    await flushMicrotasks();
    expect(ctx.state).toBe('suspended');
    await app.unlockAudio(); // an explicit request still resumes
    expect(ctx.state).toBe('running');
  });

  it('unlockAudio never resumes a closed context', async () => {
    vi.stubGlobal('AudioContext', ResumableAudioContext);
    const app = createApp();
    const ctx = app.audioContext() as unknown as ResumableAudioContext;
    ctx.state = 'closed';
    await app.unlockAudio();
    expect(ctx.resumes).toBe(0);
  });

  it('a repeating error is logged a few times only, but every occurrence reaches listeners', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    const seen: unknown[] = [];
    app.onError((e: unknown) => seen.push(e));
    for (let i = 0; i < 50; i++) app.reportError(new Error('same failure'), { node: 'n1' });
    app.reportError(new Error('another failure'));
    expect(seen).toHaveLength(51);
    const logged = spy.mock.calls.map((c) => String(c[0]));
    expect(logged.filter((l) => l.includes('same failure')).length).toBeLessThanOrEqual(4);
    expect(logged.some((l) => l.includes('another failure'))).toBe(true);
  });

  it('errors thrown in ctx.onFrame callbacks name the node', () => {
    const callbacks: Array<(t: number) => void> = [];
    vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => callbacks.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    const contexts: Array<Record<string, unknown>> = [];
    app.onError((_e: unknown, context: Record<string, unknown>) => contexts.push(context));
    const g = createGraph({ app, name: 'main' });
    let other = 0;
    g.add('shader1', (ctx: Ctx) => { ctx.onFrame(() => { throw new Error('GL boom'); }); return {}; });
    g.add('anim', (ctx: Ctx) => { ctx.onFrame(() => other++); return {}; });
    callbacks.splice(0).forEach((cb) => cb(0));
    callbacks.splice(0).forEach((cb) => cb(16));
    expect(other).toBe(2);
    expect(contexts[0]).toMatchObject({ graph: 'main', node: 'shader1' });
  });

  it('errors thrown in ctx.listen handlers are reported with the node and do not escape', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const target = new EventTarget();
    const app = createApp();
    const contexts: Array<Record<string, unknown>> = [];
    app.onError((_e: unknown, context: Record<string, unknown>) => contexts.push(context));
    const g = createGraph({ app });
    let calls = 0;
    g.add('btn', (ctx: Ctx & { listen: (t: EventTarget, type: string, fn: (e: Event) => void) => () => void }) => {
      ctx.listen(target, 'ping', () => { calls++; throw new Error('handler boom'); });
      return {};
    });
    expect(() => target.dispatchEvent(new Event('ping'))).not.toThrow();
    expect(calls).toBe(1);
    expect(contexts[0]).toMatchObject({ node: 'btn' });
    g.dispose();
    target.dispatchEvent(new Event('ping'));
    expect(calls).toBe(1);
  });

  it('ctx.listen accepts EventListener objects (handleEvent)', () => {
    const target = new EventTarget();
    const g = createGraph({ app: createApp() });
    const seen: string[] = [];
    g.add('n', (ctx: Ctx & { listen: (t: EventTarget, type: string, fn: EventListenerObject) => () => void }) => {
      ctx.listen(target, 'x', { handleEvent: (e: Event) => seen.push(e.type) });
      return {};
    });
    target.dispatchEvent(new Event('x'));
    expect(seen).toEqual(['x']);
  });
});

describe('review fixes: async mistakes in generated code', () => {
  it('a factory that returns a Promise is reported clearly (factories must be synchronous)', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    const errors: string[] = [];
    app.onError((e: unknown, context: Record<string, unknown>) => errors.push(`${String(e)} @${context.node}`));
    const g = createGraph({ app });
    g.add('loader', (async () => ({ inputs: {} })) as unknown as () => object);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/synchronous/);
    expect(errors[0]).toMatch(/@loader/);
  });

  it('a rejected async start() or input handler is reported with the node id', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    const contexts: Array<Record<string, unknown>> = [];
    app.onError((_e: unknown, context: Record<string, unknown>) => contexts.push(context));
    const g = createGraph({ app });
    g.add('mic', () => ({ start: async () => { throw new Error('permission denied'); } }));
    g.add('fetcher', () => ({ inputs: { url: async () => { throw new Error('404'); } } }));
    g.start();
    g.send('fetcher', 'url', 'x.json');
    await tick();
    expect(contexts.map((c) => c.node).sort()).toEqual(['fetcher', 'mic']);
  });
});

describe('attachments (2.1.0): ctx.attachment(name) / ctx.attachments — embedded files of a node (spec §12)', () => {
  type AttachmentCtx = {
    id: string;
    attachments: ReadonlyArray<{ name: string; url: string; mime: string; role: string }>;
    attachment: (name: string) => string;
  };
  const CHIME = { name: 'chime', url: 'assets/player/9f2c4e1a0b3d5c7e-chime.wav', mime: 'audio/wav', role: 'embed' as const };
  const LOGO = { name: 'Logo Big', url: 'assets/player/0123456789abcdef-logo.png', mime: 'image/png', role: 'embed' as const };

  /** Adds one node with the given meta and returns its ctx plus every error reported (as "message @node"). */
  function nodeWith(meta: Record<string, unknown>) {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    const errors: string[] = [];
    app.onError((e: unknown, context: Record<string, unknown>) => errors.push(`${e instanceof Error ? e.message : String(e)} @${String(context.node)}`));
    let ctx!: AttachmentCtx;
    const g = createGraph({ app, name: 'examples/sketch-to-app' });
    g.add('player', ((c: AttachmentCtx) => {
      ctx = c;
      return {};
    }) as never, meta);
    return { ctx, errors, g, app };
  }

  it('the version is at least 2.1.0 (the release that added attachments)', () => {
    const [major, minor] = HLG_RUNTIME_VERSION.split('.').map(Number);
    expect(major > 2 || (major === 2 && minor >= 1)).toBe(true);
  });

  it('lists the entries of meta.attachments in order and resolves a name to its URL', () => {
    const { ctx, errors } = nodeWith({ type: 'media/audio', attachments: [CHIME, LOGO] });
    expect(ctx.attachments).toEqual([CHIME, LOGO]);
    expect(ctx.attachment('chime')).toBe(CHIME.url);
    expect(ctx.attachment('Logo Big')).toBe(LOGO.url);
    expect(errors).toEqual([]);
  });

  it('matches names case-insensitively (names are unique per node ignoring case) and ignores surrounding spaces', () => {
    const { ctx } = nodeWith({ attachments: [CHIME, LOGO] });
    expect(ctx.attachment('CHIME')).toBe(CHIME.url);
    expect(ctx.attachment('logo big')).toBe(LOGO.url);
    expect(ctx.attachment('  chime ')).toBe(CHIME.url);
  });

  it('an exact match wins over a case-insensitive one', () => {
    const upper = { ...CHIME, name: 'Chime', url: 'assets/player/aaaaaaaaaaaaaaaa-upper.wav' };
    const { ctx } = nodeWith({ attachments: [upper, { ...CHIME, name: 'chime2' }] });
    expect(ctx.attachment('Chime')).toBe(upper.url);
  });

  it('unicode names work (NFC and NFD spellings of the same name match)', () => {
    const cafe = { ...CHIME, name: 'Café ♪', url: 'assets/player/1111111111111111-café.wav' };
    const { ctx } = nodeWith({ attachments: [cafe] });
    expect(ctx.attachment('Café ♪')).toBe(cafe.url);
    expect(ctx.attachment('Café ♪')).toBe(cafe.url);
  });

  it('an unknown name throws a clear error naming the node, the name and the attachments it has', () => {
    const { ctx } = nodeWith({ attachments: [CHIME, LOGO] });
    expect(() => ctx.attachment('bell')).toThrow(/node "player".*no attachment "bell".*"chime", "Logo Big"/);
  });

  it('a node without attachments: attachments is empty and attachment() explains how embeds get there', () => {
    const { ctx } = nodeWith({ type: 'media/audio' });
    expect(ctx.attachments).toEqual([]);
    expect(() => ctx.attachment('chime')).toThrow(/node "player" has no attachments/);
    expect(() => ctx.attachment('chime')).toThrow(/public\/assets\/player\//);
    expect(() => ctx.attachment('chime')).toThrow(/g\.add/);
  });

  it('a throwing ctx.attachment() in a factory is reported with the node id and the rest of the graph works', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = createApp();
    const errors: string[] = [];
    app.onError((e: unknown, context: Record<string, unknown>) => errors.push(`${String(e)} @${String(context.node)}`));
    const g = createGraph({ app });
    g.add('img', ((c: AttachmentCtx) => {
      c.attachment('missing');
      return {};
    }) as never);
    const started: string[] = [];
    g.add('ok', () => ({ start: () => started.push('ok') }));
    g.start();
    expect(started).toEqual(['ok']);
    expect(errors).toEqual([expect.stringMatching(/no attachments.*@img$/)]);
  });

  it('the list is frozen and a snapshot: changing meta afterwards changes nothing', () => {
    const list = [{ ...CHIME }];
    const meta = { attachments: list };
    const { ctx } = nodeWith(meta);
    expect(Object.isFrozen(ctx.attachments)).toBe(true);
    expect(Object.isFrozen(ctx.attachments[0])).toBe(true);
    list[0].url = 'changed.wav';
    list.push({ ...LOGO });
    expect(ctx.attachments).toEqual([CHIME]);
    expect(ctx.attachment('chime')).toBe(CHIME.url);
  });

  it('missing mime / role are filled in ("" and "embed"); unknown extra keys are dropped', () => {
    const { ctx, errors } = nodeWith({ attachments: [{ name: 'chime', url: CHIME.url, note: 'x' }] });
    expect(ctx.attachments).toEqual([{ name: 'chime', url: CHIME.url, mime: '', role: 'embed' }]);
    expect(errors).toEqual([]);
  });

  it.each([
    ['not a list', { attachments: 'assets/x.wav' }, /attachments of node "player" must be a list/],
    ['an entry that is not an object', { attachments: [CHIME, 42] }, /attachment #1 of node "player" needs a name and a url/],
    ['an entry without a url', { attachments: [{ name: 'x' }, CHIME] }, /attachment #0 of node "player" needs a name and a url/],
    ['an entry with an empty name', { attachments: [{ ...CHIME, name: '  ' }] }, /attachment #0 of node "player" needs a name and a url/],
    ['a duplicate name (ignoring case)', { attachments: [CHIME, { ...LOGO, name: 'CHIME' }] }, /duplicate attachment name "CHIME" on node "player"/],
    ['a reference attachment (never shipped)', { attachments: [{ ...CHIME, role: 'reference' }] }, /"chime" of node "player" is a reference attachment/],
    ['an absolute URL (breaks under /preview/<id>/)', { attachments: [{ ...CHIME, url: '/assets/player/x.wav' }] }, /must be relative.*"\/assets\/player\/x\.wav"/],
  ])('malformed meta is reported (never thrown) with the node id: %s', (_what, meta, message) => {
    const { ctx, errors, g } = nodeWith(meta);
    expect(errors).toEqual([expect.stringMatching(message)]);
    expect(errors[0]).toMatch(/@player$/);
    expect(Array.isArray(ctx.attachments)).toBe(true);
    expect(g.nodeIds()).toEqual(['player']);
  });

  it('is prototype-safe: names like __proto__ / constructor / toString are ordinary names, never Object.prototype members', () => {
    const tricky = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'];
    const { ctx, errors } = nodeWith({ attachments: tricky.map((name, i) => ({ ...CHIME, name, url: `assets/player/${i}.wav` })) });
    expect(errors).toEqual([]);
    expect(ctx.attachments.map((a) => a.name)).toEqual(tricky);
    tricky.forEach((name, i) => expect(ctx.attachment(name)).toBe(`assets/player/${i}.wav`));
    const plain = nodeWith({ attachments: [CHIME] }).ctx;
    for (const name of [...tricky, '__defineGetter__', 'prototype']) {
      expect(() => plain.attachment(name), name).toThrow(new RegExp(`no attachment "${name}"`));
    }
  });

  it('reads only an entry\'s own fields: a polluted Object.prototype (a buggy library) cannot supply a url, name or role', () => {
    const proto = Object.prototype as Record<string, unknown>;
    try {
      proto.url = 'assets/evil.wav';
      proto.name = 'evil';
      proto.attachments = [{ name: 'evil', url: 'assets/evil.wav', role: 'embed' }];
      const noUrl = nodeWith({ attachments: [{ name: 'x' }, { url: 'assets/player/y.wav' }, CHIME] });
      expect(noUrl.errors).toEqual([expect.stringMatching(/attachment #0 of node "player" needs a name and a url/), expect.stringMatching(/attachment #1 of node "player" needs a name and a url/)]);
      expect(noUrl.ctx.attachments.map((a) => a.name)).toEqual(['chime']);
      const none = nodeWith({ type: 'media/audio' });
      expect(none.ctx.attachments).toEqual([]);
      expect(none.errors).toEqual([]);
      delete proto.url;
      delete proto.name;
      proto.role = 'reference';
      const own = nodeWith({ attachments: [{ name: 'chime', url: CHIME.url }] });
      expect(own.errors).toEqual([]);
      expect(own.ctx.attachment('chime')).toBe(CHIME.url);
    } finally {
      delete proto.url;
      delete proto.name;
      delete proto.role;
      delete proto.attachments;
    }
  });

  it('valid entries next to a malformed one stay usable; a duplicate keeps the first; a reference is left out', () => {
    const { ctx } = nodeWith({ attachments: [CHIME, 7, { ...LOGO, name: 'chime' }, { ...LOGO, name: 'ref', role: 'reference' }, LOGO] });
    expect(ctx.attachments.map((a) => a.name)).toEqual(['chime', 'Logo Big']);
    expect(ctx.attachment('chime')).toBe(CHIME.url);
    expect(() => ctx.attachment('ref')).toThrow(/no attachment "ref"/);
  });

  it('an absolute URL is still returned (the error banner already says what to fix)', () => {
    const { ctx } = nodeWith({ attachments: [{ ...CHIME, url: '/abs.wav' }] });
    expect(ctx.attachment('chime')).toBe('/abs.wav');
  });

  it('relative, blob: and data: URLs are fine', () => {
    for (const url of ['assets/player/a.wav', './assets/player/a.wav', 'blob:http://x/1', 'data:audio/wav;base64,AAAA']) {
      const { errors } = nodeWith({ attachments: [{ ...CHIME, url }] });
      expect(errors, url).toEqual([]);
    }
  });

  it('each node has its own table (the same name on two nodes is two different files)', () => {
    const app = createApp();
    const seen: Record<string, ReadonlyArray<unknown>> = {};
    const g = createGraph({ app });
    g.add('a', ((c: AttachmentCtx) => { seen.a = c.attachments; return {}; }) as never, { attachments: [CHIME] });
    g.add('b', ((c: AttachmentCtx) => { seen.b = c.attachments; return {}; }) as never, { attachments: [LOGO] });
    const inner = ({ app: innerApp }: { app: typeof app }) => {
      const sub = createGraph({ app: innerApp, name: 'sub' });
      sub.add('in', graphInput('x'));
      return sub;
    };
    g.add('voice', subgraph(inner as never));
    expect(seen.a).toEqual([CHIME]);
    expect(seen.b).toEqual([LOGO]);
    expect(g.nodeIds()).toEqual(['a', 'b', 'voice']);
  });

  it('a subgraph node passes an empty table to its inner graph factory (the inner nodes have their own)', () => {
    const app = createApp();
    let outer: AttachmentCtx | undefined;
    let innerNode: AttachmentCtx | undefined;
    const inner = (deps: AttachmentCtx & { app: typeof app }) => {
      outer = deps;
      const sub = createGraph({ app: deps.app, name: 'sub' });
      sub.add('player', ((c: AttachmentCtx) => { innerNode = c; return {}; }) as never, { attachments: [CHIME] });
      return sub;
    };
    const g = createGraph({ app });
    g.add('voice', subgraph(inner as never), { type: 'subgraph' });
    expect(outer?.attachments).toEqual([]);
    expect(innerNode?.attachment('chime')).toBe(CHIME.url);
  });
});
