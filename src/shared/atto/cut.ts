/**
 * Makes the page's report from the core's (docs/spec.md §15.3): without what the shape has already, with a name for each use that holds
 * across versions, and cut in counts (`ATTO_LIMITS`), because a small program can have a report of many megabytes. Each cut leaves
 * a number behind that says how much is missing.
 */
import type { FnReport, LambdaReport, NeedReport, Report, Use } from './core/report';
import { ATTO_LIMITS, type AttoError, type AttoErrorCode, type AttoLambdaReport, type AttoNeed, type AttoReport, type AttoShape, type AttoUse } from './contract';
import { eachLine, eachPart, partsOf } from './shape';

export type AttoCuts = Pick<typeof ATTO_LIMITS, 'usePlaces' | 'needs' | 'steps' | 'errors' | 'letters'>;
type Numbers<T> = { [K in keyof T]: number };

/** Id → key of everything in a shape. */
export function keysOf(shape: AttoShape): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of shape.functions) {
    // Of two functions with one name the first counts, as for the checker.
    const add = (x: { id: string; key: string }) => void (out.has(x.id) || out.set(x.id, x.key));
    add(f);
    f.params.forEach(add);
    eachLine(f.body, (l) => {
      add(l);
      eachPart(partsOf(l), (p) => {
        add(p);
        p.params?.forEach(add);
      });
    });
  }
  return out;
}

/** A type with the keys of its lambdas in place of their ids, so that it reads the same in the next version. */
export function stableType(type: string, keys: ReadonlyMap<string, string>): string {
  return type.includes('lambda ') ? type.replace(/lambda (\w+#\d+)/g, (_, id: string) => `lambda ${keys.get(id) ?? id}`) : type;
}

export function cutReport(core: Report, shape: AttoShape, limits: Numbers<AttoCuts> = ATTO_LIMITS): AttoReport {
  const keys = keysOf(shape);
  let places = limits.usePlaces;
  let steps = limits.steps;
  const short = (text: string) => (text.length > limits.letters ? `${text.slice(0, limits.letters)}…` : text);

  const needs = (all: NeedReport[]): { needs: AttoNeed[]; moreNeeds: number } => {
    const out: AttoNeed[] = [];
    for (const n of all) {
      if (out.length >= limits.needs || n.trail.length > steps) break;
      steps -= n.trail.length;
      out.push({ node: n.node, line: n.line, column: n.column, text: short(n.text), trail: n.trail.map((s) => s.node), ports: n.ports });
    }
    return { needs: out, moreNeeds: all.length - out.length };
  };

  const uses = (node: string, all: Use[]): AttoUse[] => {
    const known = new Map<string, number>();
    return all.map((u) => {
      const name = `${keys.get(node) ?? node}(${u.args.map((t) => stableType(t, keys)).join(', ')}) ${stableType(u.result, keys)}${u.copies?.length ? ` with ${u.copies.map((t) => stableType(t, keys)).join(', ')}` : ''}`;
      const n = (known.get(name) ?? 0) + 1;
      known.set(name, n);
      const size = u.places.length + u.calls.length;
      const whole = size <= places;
      if (whole) places -= size;
      return {
        id: u.id,
        key: n > 1 ? `${name} ${n}` : name,
        args: u.args,
        result: u.result,
        from: new Set(u.callers.map((c) => c.node)).size,
        ...(whole ? { places: u.places, calls: u.calls, conversions: u.conversions } : {}),
      };
    });
  };

  const header = (x: FnReport | LambdaReport) => ({
    params: x.params,
    result: x.result,
    open: x.open,
    ...needs(x.needs),
    places: x.places,
    conversions: x.conversions,
    instances: uses(x.node, x.instances),
  });

  const there = shape.unit !== '';
  const errors: AttoError[] = [];
  for (const e of core.errors) {
    const size = e.trail.length + e.causes.length + (e.meets ? 1 : 0);
    if (errors.length >= limits.errors || size > steps) break;
    steps -= size;
    errors.push({ code: e.code as AttoErrorCode, text: short(e.text), node: e.node, line: e.line, column: e.column, trail: e.trail, causes: e.causes, ...(e.meets && { meets: e.meets }) });
  }
  return {
    functions: there ? core.functions.map((f) => ({ name: f.name, node: f.node, ok: f.ok, ...header(f) })) : [],
    lambdas: there ? core.lambdas.map((l): AttoLambdaReport => ({ node: l.node, line: l.line, column: l.column, ...header(l) })) : [],
    errors,
    moreErrors: core.errors.length - errors.length,
  };
}
