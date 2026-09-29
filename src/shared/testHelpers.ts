/**
 * Test-only helpers for src/shared tests: a seeded PRNG, compact graph builders that write raw
 * (symmetric) links without using the graph ops under test, and an invariant checker.
 * Not exported from index.ts.
 */
import { formatLink, parseLink, resolvePortIndex } from './links';
import type { GraphDoc, GraphNode, Port, Side } from './types';

/** mulberry32: small, fast, deterministic PRNG. Returns floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Rng {
  next(): number;
  int(maxExclusive: number): number;
  pick<T>(items: readonly T[]): T;
  chance(p: number): boolean;
}

export function makeRng(seed: number): Rng {
  const next = mulberry32(seed);
  return {
    next,
    int: (max) => Math.floor(next() * max),
    pick: (items) => items[Math.floor(next() * items.length)],
    chance: (p) => next() < p,
  };
}

/** Build a node with named ports and empty connections. */
export function mkNode(
  id: string,
  type: string,
  inputs: string[] = [],
  outputs: string[] = [],
  rest: Partial<GraphNode> = {},
): GraphNode {
  return {
    id,
    type,
    action: '',
    inputs: inputs.map((name) => ({ name, connection: [] })),
    outputs: outputs.map((name) => ({ name, connection: [] })),
    ...rest,
  };
}

export function mkGraph(nodes: GraphNode[], description = ''): GraphDoc {
  return { description, nodes };
}

function portRef(graph: GraphDoc, ref: string, side: Side): { node: GraphNode; index: number } {
  const parsed = parseLink(ref);
  if (!parsed) throw new Error(`bad ref ${ref}`);
  const node = graph.nodes.find((n) => n.id === parsed.node);
  if (!node) throw new Error(`no node ${parsed.node}`);
  const ports = side === 'input' ? node.inputs : node.outputs;
  const index = resolvePortIndex(ports, parsed.port);
  if (index < 0) throw new Error(`no ${side} port ${ref}`);
  return { node, index };
}

/**
 * Add raw symmetric links (MUTATES the given graph; for fixtures only). Each pair is
 * [output "node.port|#i", input "node.port|#i"].
 */
export function rawWire(graph: GraphDoc, ...pairs: [string, string][]): GraphDoc {
  for (const [from, to] of pairs) {
    const src = portRef(graph, from, 'output');
    const dst = portRef(graph, to, 'input');
    src.node.outputs[src.index].connection.push(formatLink(dst.node.id, dst.node.inputs, dst.index));
    dst.node.inputs[dst.index].connection.push(formatLink(src.node.id, src.node.outputs, src.index));
  }
  return graph;
}

/** Deep clone (JSON data only). */
export function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Deep-freeze so accidental mutation of op inputs throws in strict mode. */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  }
  return value;
}

function portsOf(node: GraphNode, side: Side): Port[] {
  return side === 'input' ? node.inputs : node.outputs;
}

/** Resolve a link held by a port on `side` to the peer port (on the opposite side), or null. */
export function resolveRaw(
  graph: GraphDoc,
  link: string,
  side: Side,
): { node: GraphNode; index: number } | null {
  const parsed = parseLink(link);
  if (!parsed) return null;
  const node = graph.nodes.find((n) => n.id === parsed.node);
  if (!node) return null;
  const index = resolvePortIndex(portsOf(node, side === 'input' ? 'output' : 'input'), parsed.port);
  return index < 0 ? null : { node, index };
}

/**
 * Check graph invariants. Returns a list of human-readable problems (empty = OK):
 * unique node ids, symmetric links, no duplicate link strings in a port, and (optionally) every link
 * resolvable unless listed in `allowedDangling`.
 */
export function invariantProblems(graph: GraphDoc, allowedDangling?: Set<string>): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const node of graph.nodes) {
    if (seen.has(node.id)) problems.push(`duplicate id ${node.id}`);
    seen.add(node.id);
  }
  for (const node of graph.nodes) {
    for (const side of ['input', 'output'] as Side[]) {
      portsOf(node, side).forEach((port, index) => {
        if (new Set(port.connection).size !== port.connection.length) {
          problems.push(`duplicate link strings on ${node.id}.${side}${index}: ${JSON.stringify(port.connection)}`);
        }
        for (const link of port.connection) {
          const peer = resolveRaw(graph, link, side);
          if (!peer) {
            if (allowedDangling && !allowedDangling.has(link)) {
              problems.push(`unexpected dangling link ${JSON.stringify(link)} on ${node.id}.${side}${index}`);
            }
            continue;
          }
          const peerSide: Side = side === 'input' ? 'output' : 'input';
          const back = portsOf(peer.node, peerSide)[peer.index].connection.some((l) => {
            const r = resolveRaw(graph, l, peerSide);
            return r !== null && r.node === node && r.index === index;
          });
          if (!back) problems.push(`asymmetric link ${node.id}.${side}${index} -> ${link}`);
        }
      });
    }
  }
  return problems;
}

/** Every link that does not resolve (unknown node / port, wrong direction, malformed), as `node.side<index>: link`. */
export function danglingLinks(graph: GraphDoc): string[] {
  const out: string[] = [];
  for (const node of graph.nodes) {
    for (const side of ['input', 'output'] as Side[]) {
      portsOf(node, side).forEach((port, index) => {
        for (const link of port.connection) if (!resolveRaw(graph, link, side)) out.push(`${node.id}.${side}${index}: ${link}`);
      });
    }
  }
  return out;
}

/** Tricky strings for YAML round-trip tests. */
export const TRICKY_STRINGS: readonly string[] = [
  '',
  ' ',
  'yes',
  'no',
  'Yes',
  'NO',
  'on',
  'off',
  'y',
  'n',
  'true',
  'False',
  'null',
  'Null',
  '~',
  '123',
  '-7',
  '+3',
  '0x10',
  '0o17',
  '010',
  '1e3',
  '1.0',
  '.5',
  '.inf',
  '-.Inf',
  '.nan',
  '1_000',
  '12:30',
  '2026-09-28',
  '2026-09-28T18:00:00.000Z',
  '0.1.0',
  '#hash',
  'a #b',
  'a: b',
  'a:b',
  '- item',
  '? q',
  '[x]',
  '{a: 1}',
  '"quoted"',
  "it's",
  ' leading',
  'trailing ',
  '  both  ',
  '🎉 emoji',
  '日本語のテキスト',
  'mixed 日本 🎉 text',
  '&anchor',
  '*alias',
  '!tag',
  '%directive',
  '@at',
  '`tick',
  '|pipe',
  '>fold',
  '<<',
  '=',
  '---',
  '...',
  'back\\slash',
  'tab\there',
  'ctl\u0001char',
  'a\nb',
  'a\nb\n',
  'a\nb\n\n',
  '\n',
  '\n\n',
  'x\n   ',
  ' lead\nnext',
  'line\n  indented\n',
  'win\r\nlines',
  'multi\n\n\npara\n',
  '# heading\n\n- bullet\n- `code`\n',
  'Frequency slider, 50–2000 Hz, logarithmic feel',
  'a\n \nb',
  ' \n',
  '\t\n',
  'tab\n\tindent\n',
  'sep\u2028line',
  'para\u2029graph\nnext',
  'nel\u0085x',
  'bom\uFEFFx',
  'del\u007fx',
  'zero\u200bwidth',
  'rtl \u05e9\u05dc\u05d5\u05dd',
  'emoji \u{1F469}\u200D\u{1F4BB} zwj',
];

/** A per-thread CPU clock in microseconds (Node's `process.threadCpuUsage`), or null. */
export type ThreadCpuClock = (() => { user: number; system: number }) | null;

function nodeThreadCpuClock(): ThreadCpuClock {
  const proc = (globalThis as { process?: { threadCpuUsage?: () => { user: number; system: number } } }).process;
  return typeof proc?.threadCpuUsage === 'function' ? () => proc.threadCpuUsage!() : null;
}

/**
 * Milliseconds `fn` takes: one warm-up call (JIT), then the BEST of `runs` calls, measured with this
 * thread's CPU clock. Performance budgets use this instead of one wall-clock sample, so time the test
 * spends descheduled on a loaded machine (the whole suite, e2e runs, other engineers' runs) does not
 * count; only a real slowdown of `fn` does. Falls back to `performance.now()` (`clock: 'wall'`) where
 * the runtime has no thread CPU clock (`threadCpu: null` forces that, for tests).
 */
export function cpuMs<T>(
  fn: () => T,
  opts: { runs?: number; threadCpu?: ThreadCpuClock } = {},
): { ms: number; result: T; clock: 'thread-cpu' | 'wall' } {
  const runs = Math.max(1, opts.runs ?? 5);
  const cpu = opts.threadCpu === undefined ? nodeThreadCpuClock() : opts.threadCpu;
  const now = cpu
    ? () => {
        const u = cpu();
        return (u.user + u.system) / 1000;
      }
    : () => performance.now();
  let result = fn();
  let best = Infinity;
  for (let i = 0; i < runs; i++) {
    const start = now();
    result = fn();
    best = Math.min(best, now() - start);
  }
  return { ms: best, result, clock: cpu ? 'thread-cpu' : 'wall' };
}
