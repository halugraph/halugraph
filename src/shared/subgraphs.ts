/**
 * Project-level subgraph call graph: who calls whom, reachability, users, cycles, dependencies.
 * Only calls to graphs that exist in the context are edges.
 */
import { SUBGRAPH_TYPE, type GraphDoc, type ProjectContext } from './types';
import { compareStrings, getOwn } from './util';

/** Upper bounds for cycle enumeration (elementary cycles can be exponential in dense graphs). */
const MAX_CYCLES = 1000;
const MAX_CYCLE_STEPS = 200_000;

/** Subgraph targets called by a graph, in node order (duplicates and empty names removed). */
export function subgraphTargets(graph: GraphDoc): string[] {
  const out: string[] = [];
  for (const n of graph.nodes) {
    const target = n.type === SUBGRAPH_TYPE && typeof n.graph === 'string' ? n.graph.trim() : '';
    if (target !== '' && !out.includes(target)) out.push(target);
  }
  return out;
}

export class CallGraph {
  /** Graph name → called existing graphs (node order). */
  readonly calls = new Map<string, string[]>();
  private readonly reach = new Map<string, Set<string>>();

  /** `override` replaces one graph's content (e.g. an unsaved in-memory edit). */
  constructor(ctx: ProjectContext, override?: { name: string; graph: GraphDoc }) {
    const names = Object.keys(ctx.graphs);
    if (override && !names.includes(override.name)) names.push(override.name);
    const exists = new Set(names);
    for (const name of names) {
      const graph = override && override.name === name ? override.graph : getOwn(ctx.graphs, name)!;
      this.calls.set(
        name,
        subgraphTargets(graph).filter((t) => exists.has(t)),
      );
    }
  }

  names(): string[] {
    return [...this.calls.keys()].sort(compareStrings);
  }

  /** Every graph reachable from `name` through one or more calls (may include `name` itself). */
  reachable(name: string): Set<string> {
    const cached = this.reach.get(name);
    if (cached) return cached;
    const seen = new Set<string>();
    const stack = [...(this.calls.get(name) ?? [])];
    while (stack.length) {
      const g = stack.pop()!;
      if (seen.has(g)) continue;
      seen.add(g);
      stack.push(...(this.calls.get(g) ?? []));
    }
    this.reach.set(name, seen);
    return seen;
  }

  /** Graphs that (transitively) call `name`, sorted. Includes `name` only when it is recursive. */
  users(name: string): string[] {
    return this.names().filter((g) => this.reachable(g).has(name));
  }

  /** Graphs directly called by any graph. */
  usedAsSubgraph(): Set<string> {
    const used = new Set<string>();
    for (const targets of this.calls.values()) for (const t of targets) used.add(t);
    return used;
  }

  /** Transitive dependencies of `name`: depth-first pre-order following node order, unique, excluding `name`. */
  dependencies(name: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>([name]);
    const visit = (g: string) => {
      for (const t of this.calls.get(g) ?? []) {
        if (seen.has(t)) continue;
        seen.add(t);
        out.push(t);
        visit(t);
      }
    };
    visit(name);
    return out;
  }

  /**
   * Elementary cycles, each starting at its smallest name and closed by repeating it; sorted.
   * Enumeration is bounded (MAX_CYCLES / MAX_CYCLE_STEPS) so pathological projects still terminate.
   */
  cycles(): string[][] {
    const names = this.names();
    const rank = new Map(names.map((n, i) => [n, i]));
    const cycles: string[][] = [];
    let steps = 0;
    for (const start of names) {
      const path: string[] = [start];
      const onPath = new Set<string>([start]);
      const dfs = (g: string): boolean => {
        for (const t of this.calls.get(g) ?? []) {
          if (++steps > MAX_CYCLE_STEPS || cycles.length >= MAX_CYCLES) return false;
          if (t === start) cycles.push([...path, start]);
          else if (rank.get(t)! > rank.get(start)! && !onPath.has(t)) {
            path.push(t);
            onPath.add(t);
            const ok = dfs(t);
            path.pop();
            onPath.delete(t);
            if (!ok) return false;
          }
        }
        return true;
      };
      if (!dfs(start)) break;
    }
    return cycles.sort(compareCycles);
  }
}

function compareCycles(a: string[], b: string[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const c = compareStrings(a[i], b[i]);
    if (c !== 0) return c;
  }
  return a.length - b.length;
}
